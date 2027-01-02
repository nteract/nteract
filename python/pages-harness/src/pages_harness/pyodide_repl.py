"""Pyodide (Python-in-Wasm) REPL aligned with nteract's ``@nteract/pyodide-runtime``.

Two execution backends are supported behind the same ``ExecutionRecord`` /
``OutputManifest[]`` contract as :class:`pages_harness.monty_repl.MontyRepl`:

- ``backend="workerd"`` (default under ``backend="auto"`` when ``workerd`` and
  built ``packages/pyodide-runtime/dist/session.js`` are available and no
  synchronous ``MontyExtension`` host RPC callbacks are registered): runs
  ``@nteract/pyodide-runtime``'s exact production bundle inside a native
  ``workerd`` V8 isolate with ``globalOutbound = "deny-network"`` (zero network,
  zero host filesystem, pinned Pyodide 0.29.4 + IPython + NumPy + pandas +
  Matplotlib + PyArrow + ``nteract_kernel_launcher``).
- ``backend="node"`` (used when ``extensions`` are supplied for synchronous
  ``MontyExtension`` host RPC, or when ``workerd`` / built ``dist/session.js``
  are unavailable): spawns ``_pyodide_worker.mjs``, which boots the same
  ``packages/pyodide-runtime/runtime/session.py`` IPython engine +
  ``validateExecutionResult`` when present in the workspace, falling back to a
  self-contained Pyodide REPL when installed outside the ``nteract`` monorepo.
  Note that the Node backend exposes Node's host environment via ``js`` globals
  and requires OS/container isolation for untrusted code.
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import json
import os
import re
import select
import shutil
import signal
import socket
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
from collections.abc import Callable, Mapping, Sequence
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal

from pages_harness.ephemeral_workerd import _workerd_env, find_workerd_bin
from pages_harness.monty_repl import MontyExtension, SourceBinding

_WORKER_SCRIPT = Path(__file__).with_name("_pyodide_worker.mjs")
_MAX_STDOUT_CHARS = 32_768
_MAX_VALIDATED_OUTPUTS = 1001
_MAX_MIME_ENTRIES = 64
_MAX_MIME_LEN = 256
_MIME_RE = re.compile(r"[\w.+-]+/[\w.+-]+", re.ASCII)
_TRACEBACK_MIME = "application/vnd.nteract.traceback+json"
_WIDGET_VIEW_MIME = "application/vnd.jupyter.widget-view+json"
_WORKERD_MOUNT_CHUNK_BYTES = 1024 * 1024
# Mirrors @nteract/pyodide-runtime's 129 MiB host-side response cap.
_MAX_WORKERD_RESPONSE_BYTES = 129 * 1024 * 1024
_LOOPBACK_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

BackendKind = Literal["auto", "workerd", "node"]

PYODIDE_TOOL_SCHEMA: dict[str, Any] = {
    "type": "function",
    "function": {
        "name": "run_python",
        "description": (
            "Execute Python code in a persistent IPython-in-Pyodide (Wasm) session with "
            "NumPy, pandas, PyArrow, and Matplotlib preloaded. Page datasets are mounted "
            "read-only at `/home/pyodide/data/<source_id>.<ext>` (cwd is `/home/pyodide`, "
            "so `./data/<source_id>.parquet` works). Helpers in scope: `list_sources()`, "
            "`source_schema(source_id)`, `display(...)`, and `DATA_DIR`. Variables persist "
            "across calls; end with an expression to inspect a result, or draw with "
            "Matplotlib to auto-capture PNG figures."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "code": {
                    "type": "string",
                    "description": (
                        "Python code to run in the persistent IPython/Pyodide session. "
                        "Use `print(...)` for summaries, end with an expression to return "
                        "a value, or plot with `matplotlib.pyplot`."
                    ),
                }
            },
            "required": ["code"],
        },
    },
}


def build_pyodide_tool_schema(extensions: Sequence[MontyExtension] = ()) -> dict[str, Any]:
    """Build the Pyodide ``run_python`` OpenAI tool schema with injected extension docs appended."""
    base_desc = str(PYODIDE_TOOL_SCHEMA["function"]["description"])
    extra_docs = [ext.doc.strip() for ext in extensions if ext.doc and ext.doc.strip()]
    desc = f"{base_desc} Extra host functions: {' '.join(extra_docs)}" if extra_docs else base_desc
    return {
        "type": "function",
        "function": {
            "name": "run_python",
            "description": desc,
            "parameters": PYODIDE_TOOL_SCHEMA["function"]["parameters"],
        },
    }


def find_pyodide_runtime_dir(
    explicit_dir: str | Path | None = None,
    *,
    require_workerd_bundle: bool = False,
) -> Path | None:
    """Locate ``packages/pyodide-runtime`` with built assets, or return ``None``."""
    candidates: list[Path] = []
    if explicit_dir is not None:
        candidates.append(Path(explicit_dir).expanduser())
    env_dir = os.environ.get("PYODIDE_RUNTIME_DIR", "").strip()
    if env_dir:
        candidates.append(Path(env_dir).expanduser())
    # In-repo path: python/pages-harness/src/pages_harness/pyodide_repl.py -> repo root
    here = Path(__file__).resolve()
    if len(here.parents) >= 5:
        candidates.append(here.parents[4] / "packages" / "pyodide-runtime")
    candidates.extend(
        [
            Path.cwd() / "packages" / "pyodide-runtime",
            Path.cwd().parent / "nteract" / "packages" / "pyodide-runtime",
            Path.home() / "projects" / "nteract" / "packages" / "pyodide-runtime",
        ]
    )
    seen: set[Path] = set()
    for cand in candidates:
        resolved = cand.resolve()
        if resolved in seen:
            continue
        seen.add(resolved)
        has_base = (
            (resolved / "runtime" / "session.py").is_file()
            and (resolved / "dist" / "packages.json").is_file()
            and (resolved / "dist" / "bootstrap.json").is_file()
            and (resolved / ".scratch" / "packages").is_dir()
        )
        if not has_base:
            continue
        if require_workerd_bundle and not (
            (resolved / "dist" / "session.js").is_file()
            and (resolved / "dist" / "pyodide.asm.wasm").is_file()
            and (resolved / "dist" / "sentinel.wasm").is_file()
        ):
            continue
        return resolved
    return None


def _validate_mime_bundle(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict) or len(value) > _MAX_MIME_ENTRIES:
        raise ValueError("Invalid Python MIME bundle")
    reconstructed: dict[str, Any] = {}
    for mime, payload in value.items():
        if not isinstance(mime, str) or len(mime) > _MAX_MIME_LEN or not _MIME_RE.fullmatch(mime):
            raise ValueError("Invalid output MIME type")
        if (
            mime.startswith("application/vnd.nteract.") and mime != _TRACEBACK_MIME
        ) or mime == _WIDGET_VIEW_MIME:
            raise ValueError("Runtime-owned output references are not allowed from guest Python")
        reconstructed[mime] = payload
    return reconstructed


def validate_execution_result(
    value: Any,
    execution_id: str,
    *,
    cell_id: str | None = None,
    source_hash: str | None = None,
) -> dict[str, Any]:
    """Validate and reconstruct a guest execution result.

    Mirrors ``packages/pyodide-runtime/src/execution-result.ts``
    (``validateExecutionResult``): checks provenance, execution count, output
    cap, MIME types, and blocks guest-forged ``application/vnd.nteract.*``
    blob/widget references.
    """
    if not isinstance(value, dict):
        raise ValueError("Invalid Python execution result")
    if value.get("execution_id") != execution_id:
        raise ValueError("Invalid Python execution result: execution_id mismatch")
    if cell_id is not None and value.get("cell_id") != cell_id:
        raise ValueError("Invalid Python execution result: cell_id mismatch")
    if source_hash is not None and value.get("source_hash") != source_hash:
        raise ValueError("Invalid Python execution result: source_hash mismatch")
    success = value.get("success")
    if not isinstance(success, bool):
        raise ValueError("Invalid Python execution result: success must be bool")
    exec_count = value.get("execution_count")
    if (
        isinstance(exec_count, bool)
        or not isinstance(exec_count, int)
        or not 1 <= exec_count <= 2**53 - 1
    ):
        raise ValueError("Invalid Python execution result: invalid execution_count")
    raw_outputs = value.get("outputs")
    if not isinstance(raw_outputs, list) or len(raw_outputs) > _MAX_VALIDATED_OUTPUTS:
        raise ValueError("Invalid Python execution result: invalid outputs list")

    outputs: list[dict[str, Any]] = []
    for item in raw_outputs:
        if not isinstance(item, dict):
            raise ValueError("Invalid Python output")
        otype = item.get("output_type")
        if otype == "stream":
            name = item.get("name")
            text = item.get("text")
            if name not in ("stdout", "stderr"):
                raise ValueError("Invalid stream name")
            if not isinstance(text, str):
                raise ValueError("Expected Python output text")
            outputs.append({"output_type": "stream", "name": name, "text": text})
        elif otype == "error":
            ename = item.get("ename")
            evalue = item.get("evalue")
            tb = item.get("traceback")
            if (
                not isinstance(ename, str)
                or not isinstance(evalue, str)
                or not isinstance(tb, list)
                or not all(isinstance(line, str) for line in tb)
            ):
                raise ValueError("Invalid Python error output")
            outputs.append(
                {
                    "output_type": "error",
                    "ename": ename,
                    "evalue": evalue,
                    "traceback": list(tb),
                }
            )
        elif otype == "clear_output":
            wait = item.get("wait")
            if not isinstance(wait, bool):
                raise ValueError("Invalid clear_output wait flag")
            outputs.append({"output_type": "clear_output", "wait": wait})
        elif otype in ("display_data", "update_display_data", "execute_result"):
            meta = item.get("metadata")
            if meta is None:
                meta_clean: dict[str, Any] = {}
            elif isinstance(meta, dict):
                meta_clean = dict(meta)
            else:
                raise ValueError("Invalid Python output metadata")
            rec: dict[str, Any] = {
                "output_type": otype,
                "data": _validate_mime_bundle(item.get("data")),
                "metadata": meta_clean,
            }
            if otype == "execute_result":
                rec["execution_count"] = exec_count
            transient = item.get("transient")
            if isinstance(transient, dict) and "display_id" in transient:
                display_id = transient["display_id"]
                if not isinstance(display_id, str):
                    raise ValueError("Invalid display_id")
                rec["transient"] = {"display_id": display_id}
            if otype == "update_display_data" and not rec.get("transient", {}).get("display_id"):
                raise ValueError("Display update needs a display ID")
            outputs.append(rec)
        else:
            raise ValueError(f"Unsupported Python output type: {otype!r}")

    out: dict[str, Any] = {
        "execution_id": execution_id,
        "execution_count": exec_count,
        "success": success,
        "outputs": outputs,
    }
    if cell_id is not None:
        out["cell_id"] = cell_id
    if source_hash is not None:
        out["source_hash"] = source_hash
    return out


def execution_result_to_outputs(
    validated: Mapping[str, Any],
    *,
    execution_count: int | None = None,
) -> list[dict[str, Any]]:
    """Convert a validated ``@nteract/pyodide-runtime`` result into ``OutputManifest[]``."""
    count = (
        execution_count
        if execution_count is not None
        else int(validated.get("execution_count") or 1)
    )
    manifests: list[dict[str, Any]] = []
    for item in validated.get("outputs") or []:
        otype = item.get("output_type")
        out_id = f"out_{uuid.uuid4().hex[:12]}"
        if otype == "stream":
            text = str(item.get("text") or "")
            if len(text) > _MAX_STDOUT_CHARS:
                text = text[:_MAX_STDOUT_CHARS] + "\n... [truncated]"
            manifests.append(
                {
                    "output_id": out_id,
                    "output_type": "stream",
                    "name": item["name"],
                    "text": {"inline": text},
                }
            )
        elif otype == "error":
            manifests.append(
                {
                    "output_id": out_id,
                    "output_type": "error",
                    "ename": item["ename"],
                    "evalue": item["evalue"],
                    "traceback": {"inline": json.dumps(item["traceback"])},
                }
            )
        elif otype == "clear_output":
            manifests.append(
                {
                    "output_id": out_id,
                    "output_type": "clear_output",
                    "wait": bool(item.get("wait", False)),
                }
            )
        elif otype in ("display_data", "update_display_data", "execute_result"):
            raw_data = item.get("data") or {}
            if otype == "display_data" and _TRACEBACK_MIME in raw_data:
                tb_payload = raw_data[_TRACEBACK_MIME]
                if isinstance(tb_payload, dict):
                    ename = str(tb_payload.get("ename") or "Error")
                    evalue = str(tb_payload.get("evalue") or "")
                    tb_text = str(
                        tb_payload.get("text") or tb_payload.get("raw_text") or f"{ename}: {evalue}"
                    )
                    tb_lines = tb_text.splitlines(keepends=True) or [f"{ename}: {evalue}\n"]
                    manifests.append(
                        {
                            "output_id": out_id,
                            "output_type": "error",
                            "ename": ename,
                            "evalue": evalue,
                            "traceback": {"inline": json.dumps(tb_lines)},
                            "nteract_traceback": tb_payload,
                        }
                    )
                    continue
            wrapped_data = {mime: {"inline": val} for mime, val in raw_data.items()}
            entry: dict[str, Any] = {
                "output_id": out_id,
                "output_type": otype,
                "data": wrapped_data,
                "metadata": dict(item.get("metadata") or {}),
            }
            if otype == "execute_result":
                entry["execution_count"] = count
            if "transient" in item:
                entry["transient"] = dict(item["transient"])
            manifests.append(entry)
    return manifests


def _free_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _capnp_str(value: str) -> str:
    return json.dumps(value)


def _build_workerd_setup_code(sources: Mapping[str, dict[str, str]]) -> str:
    """Return Python setup code that configures ``shell.user_ns`` inside ``workerd``."""
    sources_json = json.dumps(sources)
    return f"""
def _pages_harness_bootstrap():
    import base64, csv, json, math, os
    from pathlib import Path
    from IPython.core.formatters import BaseFormatter
    from IPython.display import display as ipython_display

    os.makedirs("/home/pyodide/data", exist_ok=True)
    os.chdir("/home/pyodide")
    sources = json.loads({sources_json!r})

    def list_sources():
        return sorted(sources.keys())

    def source_schema(source_id):
        info = sources.get(source_id)
        if info is None:
            avail = sorted(sources.keys())
            raise KeyError(f"Unknown source_id {{source_id!r}}. Available: {{avail}}")
        path = info["guest_path"]
        ext = info["ext"]
        if ext == ".parquet":
            import pyarrow.parquet as pq
            pf = pq.ParquetFile(path)
            schema = pf.schema_arrow
            return {{
                "source_id": source_id,
                "path": path,
                "format": "parquet",
                "rows": int(pf.metadata.num_rows),
                "columns": [{{"name": f.name, "type": str(f.type)}} for f in schema],
            }}
        if ext == ".csv":
            with open(path, newline="", encoding="utf-8") as fh:
                reader = csv.reader(fh)
                header = next(reader, [])
                nrows = sum(1 for _ in reader)
            return {{
                "source_id": source_id,
                "path": path,
                "format": "csv",
                "rows": nrows,
                "columns": [{{"name": c, "type": "string"}} for c in header],
            }}
        return {{
            "source_id": source_id,
            "path": path,
            "format": ext.lstrip("."),
            "bytes": Path(path).stat().st_size,
        }}

    def _to_jsonable(val, depth=0):
        if depth > 6:
            return None
        if val is None or isinstance(val, (bool, int, str)):
            return val
        if isinstance(val, float):
            return val if math.isfinite(val) else None
        if hasattr(val, "item") and callable(val.item):
            try:
                return _to_jsonable(val.item(), depth + 1)
            except Exception:
                return None
        if isinstance(val, (list, tuple)):
            if len(val) > 500:
                return None
            out = []
            for item in val:
                conv = _to_jsonable(item, depth + 1)
                if conv is None and item is not None:
                    return None
                out.append(conv)
            return out
        if isinstance(val, dict):
            if len(val) > 500:
                return None
            out = {{}}
            for k, v in val.items():
                if not isinstance(k, (str, int, float, bool)):
                    return None
                conv = _to_jsonable(v, depth + 1)
                if conv is None and v is not None:
                    return None
                out[str(k)] = conv
            return out
        return None

    def _sniff_raster(raw, target_mime):
        if not isinstance(raw, (bytes, bytearray)):
            return None
        b = bytes(raw)
        if target_mime == "image/png" and b.startswith(b"\\x89PNG\\r\\n\\x1a\\n"):
            return base64.b64encode(b).decode("ascii")
        if target_mime == "image/jpeg" and b.startswith(b"\\xff\\xd8"):
            return base64.b64encode(b).decode("ascii")
        if target_mime == "image/webp" and len(b) >= 12 and b[:4] == b"RIFF" and b[8:12] == b"WEBP":
            return base64.b64encode(b).decode("ascii")
        return None

    from traitlets import Unicode as _Unicode

    class _JsonValueFormatter(BaseFormatter):
        format_type = _Unicode("application/json")
        _return_type = (dict, list, int, float, bool)

        def __call__(self, obj):
            if not self.enabled or isinstance(obj, (str, bytes, bytearray)):
                return None
            if isinstance(obj, (dict, list, tuple, int, float, bool)):
                return _to_jsonable(obj)
            if hasattr(obj, "_repr_json_") and callable(obj._repr_json_):
                return obj._repr_json_()
            return None

    class _RasterBytesFormatter(BaseFormatter):
        _return_type = (bytes, str)

        def __init__(self, mime, base_formatter=None, **kwargs):
            super().__init__(**kwargs)
            self.format_type = mime
            self._base_formatter = base_formatter

        def __call__(self, obj):
            if not self.enabled:
                return None
            if isinstance(obj, (bytes, bytearray)):
                return _sniff_raster(obj, self.format_type)
            if self._base_formatter is not None:
                return self._base_formatter(obj)
            return None

    ip = get_ipython()
    df = ip.display_formatter
    df.formatters["application/json"] = _JsonValueFormatter(parent=df)
    for mime in ("image/png", "image/jpeg", "image/webp"):
        df.formatters[mime] = _RasterBytesFormatter(
            mime, base_formatter=df.formatters.get(mime), parent=df
        )

    ip.user_ns["list_sources"] = list_sources
    ip.user_ns["source_schema"] = source_schema
    ip.user_ns["DATA_DIR"] = "/home/pyodide/data"
    ip.user_ns["display"] = ipython_display
    ip.user_ns["In"][:] = [""]
    ip.user_ns["Out"].clear()
    hm = getattr(ip, "history_manager", None)
    if hm is not None:
        hm.input_hist_parsed[:] = [""]
        hm.input_hist_raw[:] = [""]
        hm.output_hist.clear()
        hm.db_input_cache.clear()
        hm._i00 = ""
        hm._i = ""
        hm._ii = ""
        hm._iii = ""
    for _k in [
        k
        for k in list(ip.user_ns)
        if k.startswith("_") and (k[1:].isdigit() or (k.startswith("_i") and k[2:].isdigit()))
    ]:
        ip.user_ns.pop(_k, None)
    for _k in ("_", "__", "___", "_i", "_ii", "_iii"):
        if _k in ip.user_ns:
            ip.user_ns[_k] = ""
    ip.execution_count = 0
    import sys as _pages_sys
    print(_pages_sys.version.split()[0])

_pages_harness_bootstrap()
del _pages_harness_bootstrap
"""


def _source_extension(binding: SourceBinding) -> str:
    suffix = Path(binding.path).suffix.lower()
    if suffix:
        return suffix
    if "parquet" in binding.media_type:
        return ".parquet"
    return ".csv" if "csv" in binding.media_type else ".json"


class PyodideRepl:
    """Persistent IPython/Pyodide REPL aligned with ``@nteract/pyodide-runtime``.

    Parameters
    ----------
    sources (or bindings):
        Mapping of ``source_id`` -> :class:`SourceBinding`. Each bound file is
        copied into the Pyodide MEMFS at ``/home/pyodide/data/<source_id>.<ext>``
        before the first execution.
    page_id:
        Logical Page identifier stamped on returned ``ExecutionRecord`` objects.
    preload:
        Pyodide packages preloaded in the standalone out-of-repo fallback worker.
        Ignored when running the pinned ``@nteract/pyodide-runtime`` closure
        (which already ships IPython, NumPy, pandas, Matplotlib, and PyArrow).
    timeout_s:
        Wall-clock timeout per ``execute()`` call. On timeout the isolate/worker
        is killed and restarted on the next call.
    cache_dir:
        Optional package cache directory passed to Pyodide in Node mode.
    node_bin:
        Path to the ``node`` executable (defaults to ``shutil.which("node")``).
    workerd_bin:
        Path to the ``workerd`` executable (defaults to :func:`find_workerd_bin`).
    pyodide_runtime_dir:
        Path to ``packages/pyodide-runtime`` (auto-discovered in the ``nteract``
        monorepo when omitted).
    backend:
        - ``"auto"`` (default): uses native ``workerd`` when ``extensions`` is
          empty and both ``workerd`` and built ``packages/pyodide-runtime/dist/session.js``
          are available; otherwise falls back to ``"node"``.
        - ``"workerd"``: requires native ``workerd`` + built ``@nteract/pyodide-runtime``
          (disallows synchronous ``extensions``).
        - ``"node"``: forces ``_pyodide_worker.mjs`` (using ``runtime/session.py``
          when ``packages/pyodide-runtime`` is built).
    extensions:
        Optional :class:`MontyExtension` instances whose host callbacks are
        exposed as synchronous functions in Python via Node host RPC pipes.
    """

    def __init__(
        self,
        sources: Mapping[str, SourceBinding] | None = None,
        page_id: str = "local",
        extensions: Sequence[MontyExtension] = (),
        timeout_s: float = 30.0,
        boot_timeout_s: float = 90.0,
        preload: Sequence[str] = ("numpy", "pandas", "pyarrow"),
        cache_dir: str | Path | None = None,
        history: list[dict[str, Any]] | None = None,
        *,
        bindings: Mapping[str, SourceBinding] | None = None,
        node_bin: str | None = None,
        workerd_bin: str | Path | None = None,
        pyodide_runtime_dir: str | Path | None = None,
        backend: BackendKind = "auto",
        startup_timeout_s: float | None = None,
    ) -> None:
        if backend not in ("auto", "workerd", "node"):
            raise ValueError(f"Unknown PyodideRepl backend {backend!r}")
        if backend == "workerd" and extensions:
            raise ValueError(
                "workerd backend does not support synchronous MontyExtension host RPC; "
                "use backend='node' or omit extensions."
            )
        if (sources is None) == (bindings is None):
            raise TypeError("Provide exactly one of sources or bindings")
        self.sources = dict(sources if sources is not None else bindings or {})
        self.bindings = self.sources
        self.history = history if history is not None else []
        self.extensions = tuple(extensions)
        self.page_id = page_id
        self.preload = tuple(preload)
        self.timeout_s = float(timeout_s)
        self.boot_timeout_s = float(
            boot_timeout_s if startup_timeout_s is None else startup_timeout_s
        )
        self.startup_timeout_s = self.boot_timeout_s
        self.cache_dir = str(Path(cache_dir).expanduser()) if cache_dir is not None else None
        self.node_bin = node_bin or shutil.which("node") or "node"
        self._explicit_workerd_bin = Path(workerd_bin).expanduser() if workerd_bin else None
        self._explicit_runtime_dir = (
            Path(pyodide_runtime_dir).expanduser() if pyodide_runtime_dir else None
        )
        self.requested_backend: BackendKind = backend
        self.active_backend: Literal["workerd", "node"] = "node"
        self.active_engine: str = "unknown"
        self._extensions = self.extensions
        self._host_functions: dict[str, Callable[..., Any]] = {}
        self._fn_counter_key: dict[str, str] = {}
        self._counter_keys: tuple[str, ...] = tuple(
            dict.fromkeys(ext.counter_key for ext in self._extensions if ext.counter_key)
        )
        self._active_counters: dict[str, int] = {}
        for ext in self._extensions:
            for name, fn in ext.functions.items():
                if name in ("list_sources", "source_schema") or name in self._host_functions:
                    raise ValueError(f"Duplicate extension function name: {name!r}")
                self._host_functions[name] = fn
                if ext.counter_key:
                    self._fn_counter_key[name] = ext.counter_key
        self._exec_count = len(self.history)
        self._proc: subprocess.Popen[str] | None = None
        self._workerd_dir: tempfile.TemporaryDirectory[str] | None = None
        self._workerd_port: int | None = None
        self._workerd_instance_id: str | None = None
        self._workerd_stderr_lines: list[str] = []
        self._rpc_req_r: int | None = None
        self._rpc_req_w: int | None = None
        self._rpc_res_r: int | None = None
        self._rpc_res_w: int | None = None
        self._rpc_thread: threading.Thread | None = None
        self._pyodide_version = "unknown"
        self._python_version = "unknown"
        self._stderr_lines: list[str] = []

    def __enter__(self) -> PyodideRepl:
        self._ensure_started()
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def close(self) -> None:
        self._kill_worker()

    def _resolve_backend(self) -> tuple[Literal["workerd", "node"], Path | None, Path | None]:
        def node_backend() -> tuple[Literal["node"], None, Path | None]:
            return "node", None, find_pyodide_runtime_dir(self._explicit_runtime_dir)

        if self.requested_backend == "node" or self._host_functions:
            return node_backend()

        workerd_path = self._explicit_workerd_bin
        if workerd_path is None:
            try:
                workerd_path = Path(find_workerd_bin())
            except FileNotFoundError:
                if os.environ.get("WORKERD_BIN", "").strip():
                    raise  # An invalid explicit pin must not silently select Node.
                if self.requested_backend == "auto":
                    return node_backend()
                raise RuntimeError("workerd backend requested but workerd was not found") from None
        if not workerd_path.is_file():
            raise FileNotFoundError(f"Missing workerd binary: {workerd_path}")
        runtime = find_pyodide_runtime_dir(self._explicit_runtime_dir, require_workerd_bundle=True)
        if runtime is not None:
            return "workerd", workerd_path, runtime
        if self.requested_backend == "workerd":
            raise RuntimeError(
                "workerd backend requested but built packages/pyodide-runtime/dist/session.js "
                "was not found; run `pnpm --filter @nteract/pyodide-runtime build` or set "
                "PYODIDE_RUNTIME_DIR."
            )
        return node_backend()

    def _drain_stderr(self, proc: subprocess.Popen[str], sink: list[str]) -> None:
        assert proc.stderr is not None
        for line in proc.stderr:
            sink.append(line.rstrip())
            if len(sink) > 200:
                del sink[:100]

    def _serve_rpc(self, req_r: int, res_w: int) -> None:
        buf = b""
        try:
            while True:
                while b"\n" not in buf:
                    chunk = os.read(req_r, 65536)
                    if not chunk:
                        return
                    buf += chunk
                raw_line, buf = buf.split(b"\n", 1)
                if not raw_line.strip():
                    continue
                try:
                    req = json.loads(raw_line.decode("utf-8"))
                    fn_name = str(req["fn"])
                    args = req.get("args") or []
                    kwargs = req.get("kwargs") or {}
                    fn = self._host_functions.get(fn_name)
                    if fn is None:
                        resp: dict[str, Any] = {
                            "ok": False,
                            "error": f"Unknown host function: {fn_name}",
                        }
                    else:
                        ckey = self._fn_counter_key.get(fn_name)
                        if ckey is not None:
                            self._active_counters[ckey] = self._active_counters.get(ckey, 0) + 1
                        result = fn(*args, **kwargs)
                        resp = {"ok": True, "result": result}
                except BaseException as exc:
                    resp = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
                payload = (json.dumps(resp, default=str) + "\n").encode("utf-8")
                view = memoryview(payload)
                written = 0
                while written < len(payload):
                    n = os.write(res_w, view[written:])
                    if n <= 0:
                        return
                    written += n
        except OSError:
            return

    def _close_rpc_pipes(self) -> None:
        for attr in ("_rpc_req_r", "_rpc_req_w", "_rpc_res_r", "_rpc_res_w"):
            fd = getattr(self, attr)
            if fd is not None:
                with contextlib.suppress(OSError):
                    os.close(fd)
                setattr(self, attr, None)
        if self._rpc_thread is not None:
            self._rpc_thread.join(timeout=1.0)
            self._rpc_thread = None

    def _kill_worker(self) -> None:
        proc = self._proc
        self._proc = None
        if proc is not None:
            pgid = (
                proc.pid
                if self.active_backend == "workerd"
                and os.name != "nt"
                and isinstance(proc.pid, int)
                and proc.pid > 1
                else None
            )
            try:
                if self.active_backend == "node" and proc.stdin and not proc.stdin.closed:
                    with contextlib.suppress(OSError):
                        proc.stdin.write(json.dumps({"op": "quit"}) + "\n")
                        proc.stdin.flush()
                if pgid is not None:
                    try:
                        os.killpg(pgid, signal.SIGTERM)
                    except ProcessLookupError:
                        pass
                    except OSError:
                        proc.terminate()
                else:
                    proc.terminate()
                proc.wait(timeout=2.0)
            except Exception:
                with contextlib.suppress(Exception):
                    if pgid is not None:
                        try:
                            os.killpg(pgid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                        except OSError:
                            proc.kill()
                    else:
                        proc.kill()
                    proc.wait(timeout=2.0)
        self._close_rpc_pipes()
        if self._workerd_dir is not None:
            with contextlib.suppress(Exception):
                self._workerd_dir.cleanup()
            self._workerd_dir = None
        self._workerd_port = None
        self._workerd_instance_id = None

    def _workerd_post_execute(
        self,
        source: str,
        *,
        execution_id: str,
        cell_id: str,
        timeout_s: float,
    ) -> dict[str, Any]:
        assert self._workerd_port is not None
        body = json.dumps(
            {
                "source": source,
                "execution_id": execution_id,
                "cell_id": cell_id,
            }
        ).encode("utf-8")
        req = urllib.request.Request(
            f"http://127.0.0.1:{self._workerd_port}/execute",
            data=body,
            headers={"content-type": "application/json"},
            method="POST",
        )
        with _LOOPBACK_OPENER.open(req, timeout=timeout_s) as resp:
            if resp.status != 200:
                raise RuntimeError(f"workerd /execute returned HTTP {resp.status}")
            raw = resp.read(_MAX_WORKERD_RESPONSE_BYTES + 1)
            if len(raw) > _MAX_WORKERD_RESPONSE_BYTES:
                raise RuntimeError("Python output limit exceeded")
            return json.loads(raw.decode("utf-8"))

    def _start_workerd(self, workerd_bin: Path, runtime_dir: Path) -> None:
        dist_dir = runtime_dir / "dist"
        packages_dir = runtime_dir / ".scratch" / "packages"
        port = _free_loopback_port()
        tmp_dir = tempfile.TemporaryDirectory(prefix="pages-pyodide-workerd-")
        tmp_path = Path(tmp_dir.name)
        os.symlink(dist_dir, tmp_path / "dist")

        wasm_files = sorted(p.name for p in dist_dir.glob("*.wasm"))
        modules = ['    (name = "session.js", esModule = embed "dist/session.js")']
        for name in wasm_files:
            embed_path = _capnp_str("dist/" + name)
            modules.append(f"    (name = {_capnp_str(name)}, wasm = embed {embed_path})")
        modules_block = ",\n".join(modules)

        capnp = f"""using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .pyodideWorker),
    (name = "packages", disk = (path = {_capnp_str(str(packages_dir))}, writable = false)),
    (name = "deny-network", network = (allow = [])),
  ],
  sockets = [
    (name = "http", address = "127.0.0.1:{port}", http = (), service = "main"),
  ],
);

const pyodideWorker :Workerd.Worker = (
  modules = [
{modules_block}
  ],
  bindings = [
    (name = "PACKAGES", service = "packages"),
    (name = "UNSAFE_EVAL", unsafeEval = void),
  ],
  globalOutbound = "deny-network",
  compatibilityDate = "2026-09-21",
  compatibilityFlags = ["python_workers"],
);
"""
        cfg_path = tmp_path / "pyodide.capnp"
        cfg_path.write_text(capnp, encoding="utf-8")

        self._workerd_stderr_lines = []
        proc = subprocess.Popen(
            [str(workerd_bin), "serve", "--experimental", str(cfg_path)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
            env=_workerd_env(),
            start_new_session=(os.name != "nt"),
        )
        self._proc = proc
        self._workerd_dir = tmp_dir
        self._workerd_port = port
        self.active_backend = "workerd"
        self.active_engine = "ipython"
        threading.Thread(
            target=self._drain_stderr,
            args=(proc, self._workerd_stderr_lines),
            daemon=True,
        ).start()

        deadline = time.monotonic() + self.startup_timeout_s
        ready_payload: dict[str, Any] | None = None
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                err_tail = "\n".join(self._workerd_stderr_lines[-20:])
                self._kill_worker()
                raise RuntimeError(
                    f"workerd Pyodide worker exited early (rc={proc.returncode}): {err_tail}"
                )
            try:
                remaining = max(1.0, deadline - time.monotonic())
                with _LOOPBACK_OPENER.open(
                    f"http://127.0.0.1:{port}/ready",
                    timeout=min(self.startup_timeout_s, remaining),
                ) as resp:
                    if resp.status == 200:
                        ready_payload = json.loads(resp.read().decode("utf-8"))
                        break
            except Exception:
                time.sleep(0.2)

        if ready_payload is None:
            err_tail = "\n".join(self._workerd_stderr_lines[-20:])
            self._kill_worker()
            raise RuntimeError(f"workerd Pyodide worker failed to become ready: {err_tail}")

        self._workerd_instance_id = str(ready_payload.get("instanceId") or "")
        lock_path = runtime_dir / "runtime-lock.json"
        if lock_path.is_file():
            try:
                lock_data = json.loads(lock_path.read_text("utf-8"))
                self._pyodide_version = str(lock_data.get("pyodide") or "unknown")
            except Exception:
                self._pyodide_version = "unknown"
        else:
            self._pyodide_version = "unknown"

        # Mount SourceBinding files into /home/pyodide/data inside MEMFS.
        source_meta: dict[str, dict[str, str]] = {}
        mount_idx = 0
        for sid, b in self.bindings.items():
            ext = _source_extension(b)
            guest_path = f"/home/pyodide/data/{sid}{ext}"
            raw = Path(b.path).read_bytes()
            mode = "wb"
            for offset in range(0, max(1, len(raw)), _WORKERD_MOUNT_CHUNK_BYTES):
                chunk_b64 = base64.b64encode(
                    raw[offset : offset + _WORKERD_MOUNT_CHUNK_BYTES]
                ).decode("ascii")
                mount_idx += 1
                mount_code = (
                    "import base64 as _b64, os as _os\n"
                    "_os.makedirs('/home/pyodide/data', exist_ok=True)\n"
                    f"with open({guest_path!r}, {mode!r}) as _f:\n"
                    f"    _f.write(_b64.b64decode({chunk_b64!r}))\n"
                    "del _b64, _os, _f\n"
                )
                eid = f"setup_mount_{mount_idx}"
                cid = f"setup_mount_{mount_idx}"
                res = self._workerd_post_execute(
                    mount_code,
                    execution_id=eid,
                    cell_id=cid,
                    timeout_s=self.startup_timeout_s,
                )
                if not res.get("success"):
                    self._kill_worker()
                    raise RuntimeError(f"Failed to mount source {sid!r} into workerd: {res}")
                mode = "ab"
            source_meta[sid] = {
                "guest_path": guest_path,
                "ext": ext,
                "media_type": b.media_type,
            }

        setup_code = _build_workerd_setup_code(source_meta)
        setup_res = self._workerd_post_execute(
            setup_code,
            execution_id="setup_bootstrap",
            cell_id="setup_bootstrap",
            timeout_s=self.startup_timeout_s,
        )
        if not setup_res.get("success"):
            self._kill_worker()
            raise RuntimeError(f"workerd Pyodide bootstrap failed: {setup_res}")
        for out in setup_res.get("outputs") or []:
            if out.get("output_type") == "stream" and out.get("name") == "stdout":
                ver = str(out.get("text") or "").strip().splitlines()
                if ver:
                    self._python_version = ver[-1].strip()
                    break

    def _start_node(self, runtime_dir: Path | None) -> None:
        self._stderr_lines = []
        env = dict(os.environ)
        pass_fds: tuple[int, ...] = ()
        if self._host_functions:
            req_r, req_w = os.pipe()
            res_r, res_w = os.pipe()
            os.set_inheritable(req_w, True)
            os.set_inheritable(res_r, True)
            self._rpc_req_r, self._rpc_req_w = req_r, req_w
            self._rpc_res_r, self._rpc_res_w = res_r, res_w
            env["PYODIDE_RPC_OUT_FD"] = str(req_w)
            env["PYODIDE_RPC_IN_FD"] = str(res_r)
            pass_fds = (req_w, res_r)

        proc = subprocess.Popen(
            [self.node_bin, str(_WORKER_SCRIPT)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
            env=env,
            pass_fds=pass_fds,
        )
        if self._host_functions:
            assert self._rpc_req_w is not None and self._rpc_res_r is not None
            assert self._rpc_req_r is not None and self._rpc_res_w is not None
            os.close(self._rpc_req_w)
            os.close(self._rpc_res_r)
            self._rpc_req_w = None
            self._rpc_res_r = None
            self._rpc_thread = threading.Thread(
                target=self._serve_rpc,
                args=(self._rpc_req_r, self._rpc_res_w),
                daemon=True,
            )
            self._rpc_thread.start()
        self._proc = proc
        self.active_backend = "node"
        threading.Thread(
            target=self._drain_stderr,
            args=(proc, self._stderr_lines),
            daemon=True,
        ).start()

        sources_payload = [
            {
                "source_id": sid,
                "path": str(b.path),
                "ext": _source_extension(b),
                "media_type": b.media_type,
            }
            for sid, b in self.bindings.items()
        ]
        init_msg: dict[str, Any] = {
            "op": "init",
            "preload": list(self.preload),
            "cache_dir": self.cache_dir,
            "sources": sources_payload,
            "host_functions": sorted(self._host_functions.keys()),
        }
        if runtime_dir is not None:
            init_msg["pyodide_runtime_dir"] = str(runtime_dir)
        resp = self._send_node_request(init_msg, timeout_s=self.startup_timeout_s)
        if not resp.get("ok"):
            err = resp.get("error") or "\n".join(self._stderr_lines[-20:])
            self._kill_worker()
            raise RuntimeError(f"Pyodide worker failed to initialize: {err}")
        self._pyodide_version = str(resp.get("pyodide_version") or "unknown")
        self._python_version = str(resp.get("python_version") or "unknown")
        self.active_engine = str(resp.get("engine") or "fallback")

    def _ensure_started(self) -> None:
        if self._proc is not None and self._proc.poll() is None:
            return
        self._kill_worker()
        backend, workerd_bin, runtime_dir = self._resolve_backend()
        try:
            if backend == "workerd":
                assert workerd_bin is not None and runtime_dir is not None
                self._start_workerd(workerd_bin, runtime_dir)
            else:
                self._start_node(runtime_dir)
        except BaseException:
            # A failed mount or handshake must never leave a half-initialized session.
            self._kill_worker()
            raise

    def _send_node_request(self, payload: dict[str, Any], *, timeout_s: float) -> dict[str, Any]:
        proc = self._proc
        if proc is None or proc.stdin is None or proc.stdout is None:
            raise RuntimeError("Pyodide worker is not running")
        proc.stdin.write(json.dumps(payload) + "\n")
        proc.stdin.flush()

        fd = proc.stdout.fileno()
        deadline = time.monotonic() + timeout_s
        buf = b""
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(f"Pyodide execution exceeded {timeout_s:.1f}s timeout")
            ready, _, _ = select.select([fd], [], [], min(remaining, 0.25))
            if ready:
                chunk = os.read(fd, 65536)
                if not chunk:
                    err_tail = "\n".join(self._stderr_lines[-20:])
                    raise RuntimeError(
                        f"Pyodide worker exited unexpectedly (rc={proc.poll()}): {err_tail}"
                    )
                buf += chunk
                if b"\n" in buf:
                    line = buf.split(b"\n", 1)[0].decode("utf-8", errors="replace")
                    return json.loads(line)
            elif proc.poll() is not None:
                err_tail = "\n".join(self._stderr_lines[-20:])
                raise RuntimeError(f"Pyodide worker exited (rc={proc.poll()}): {err_tail}")

    def _runtime_metadata(self) -> dict[str, Any]:
        meta: dict[str, Any] = {
            "kind": "pyodide",
            "backend": self.active_backend,
            "engine": self.active_engine,
            "isolated": self.active_backend == "workerd",
            "version": self._pyodide_version,
            "python_version": self._python_version,
        }
        if self._workerd_instance_id:
            meta["instance_id"] = self._workerd_instance_id
        return meta

    def _build_record_from_legacy(
        self,
        *,
        execution_id: str,
        exec_count: int,
        code_sha256: str,
        duration_ms: int,
        raw: dict[str, Any],
    ) -> dict[str, Any]:
        outputs: list[dict[str, Any]] = []
        for ev in raw.get("events") or []:
            etype = ev.get("type")
            if etype == "stream":
                text = str(ev.get("text") or "")
                if len(text) > _MAX_STDOUT_CHARS:
                    text = text[:_MAX_STDOUT_CHARS] + "\n... [truncated]"
                outputs.append(
                    {
                        "output_id": f"out_{uuid.uuid4().hex[:12]}",
                        "output_type": "stream",
                        "name": "stderr" if ev.get("name") == "stderr" else "stdout",
                        "text": {"inline": text},
                    }
                )
            elif etype == "display_data":
                raw_data = ev.get("data") or {}
                if isinstance(raw_data, dict) and raw_data:
                    outputs.append(
                        {
                            "output_id": f"out_{uuid.uuid4().hex[:12]}",
                            "output_type": "display_data",
                            "data": {k: {"inline": v} for k, v in raw_data.items()},
                            "metadata": {},
                        }
                    )
        if raw.get("result_repr") is not None:
            data: dict[str, Any] = {"text/plain": {"inline": str(raw["result_repr"])}}
            if raw.get("result_json") is not None:
                data["application/json"] = {"inline": raw["result_json"]}
            outputs.append(
                {
                    "output_id": f"out_{uuid.uuid4().hex[:12]}",
                    "output_type": "execute_result",
                    "execution_count": exec_count,
                    "data": data,
                    "metadata": {},
                }
            )
        status = raw.get("status", "done")
        if status == "error":
            tb = raw.get("traceback") or [f"{raw.get('ename', 'Error')}: {raw.get('evalue', '')}"]
            outputs.append(
                {
                    "output_id": f"out_{uuid.uuid4().hex[:12]}",
                    "output_type": "error",
                    "ename": str(raw.get("ename") or "Error"),
                    "evalue": str(raw.get("evalue") or ""),
                    "traceback": {"inline": json.dumps(tb)},
                }
            )

        return {
            "execution_id": execution_id,
            "page_id": self.page_id,
            "execution_count": exec_count,
            "status": status,
            "outputs": outputs,
            "runtime": self._runtime_metadata(),
            "source_revisions": {sid: b.source_revision for sid, b in self.bindings.items()},
            "duration_ms": duration_ms,
            "code_sha256": code_sha256,
        }

    def execute(self, code: str, *, inputs: dict[str, Any] | None = None) -> dict[str, Any]:
        """Keep the Pages execution envelope and history across both backends."""
        record = self._execute(code)
        record.update(
            source={"page_id": self.page_id},
            code=code,
            inputs=inputs or {},
            created_at=datetime.now(timezone.utc).isoformat(),
        )
        self.history.append(record)
        return record

    def _execute(self, code: str) -> dict[str, Any]:
        self._ensure_started()
        self._exec_count += 1
        exec_count = self._exec_count
        execution_id = f"exec_{uuid.uuid4().hex[:12]}"
        cell_id = f"cell_{exec_count}"
        code_sha256 = hashlib.sha256(code.encode("utf-8")).hexdigest()
        t0 = time.monotonic()

        self._active_counters = {k: 0 for k in self._counter_keys}
        if self.active_backend == "workerd":
            try:
                raw_resp = self._workerd_post_execute(
                    code,
                    execution_id=execution_id,
                    cell_id=cell_id,
                    timeout_s=self.timeout_s,
                )
            except TimeoutError as exc:
                self._kill_worker()
                return self._timeout_record(
                    execution_id, exec_count, code_sha256, t0, str(exc) or "Timeout"
                )
            except urllib.error.URLError as exc:
                if isinstance(exc.reason, TimeoutError):
                    self._kill_worker()
                    return self._timeout_record(
                        execution_id,
                        exec_count,
                        code_sha256,
                        t0,
                        f"Pyodide execution exceeded {self.timeout_s:.1f}s timeout",
                    )
                self._kill_worker()
                return self._error_record(
                    execution_id, exec_count, code_sha256, t0, "RuntimeError", str(exc)
                )
            except Exception as exc:
                self._kill_worker()
                return self._error_record(
                    execution_id, exec_count, code_sha256, t0, type(exc).__name__, str(exc)
                )

            return self._ipython_record(
                raw_resp, execution_id, cell_id, exec_count, code_sha256, t0
            )

        # Node backend
        try:
            resp = self._send_node_request(
                {
                    "op": "exec",
                    "code": code,
                    "execution_id": execution_id,
                    "cell_id": cell_id,
                },
                timeout_s=self.timeout_s,
            )
        except TimeoutError as exc:
            self._kill_worker()
            return self._timeout_record(execution_id, exec_count, code_sha256, t0, str(exc))
        except Exception as exc:
            self._kill_worker()
            return self._error_record(
                execution_id, exec_count, code_sha256, t0, type(exc).__name__, str(exc)
            )

        duration_ms = int((time.monotonic() - t0) * 1000)
        if not resp.get("ok"):
            err_msg = str(resp.get("error") or "Pyodide worker error")
            return self._error_record(
                execution_id, exec_count, code_sha256, t0, "RuntimeError", err_msg
            )

        if resp.get("engine") == "ipython":
            return self._ipython_record(
                resp.get("result"), execution_id, cell_id, exec_count, code_sha256, t0
            )

        legacy_rec = self._build_record_from_legacy(
            execution_id=execution_id,
            exec_count=exec_count,
            code_sha256=code_sha256,
            duration_ms=duration_ms,
            raw=resp["result"],
        )
        for ckey in self._counter_keys:
            legacy_rec[ckey] = self._active_counters.get(ckey, 0)
        return legacy_rec

    def _ipython_record(
        self,
        raw: Any,
        execution_id: str,
        cell_id: str,
        exec_count: int,
        code_sha256: str,
        t0: float,
    ) -> dict[str, Any]:
        try:
            validated = validate_execution_result(
                raw, execution_id, cell_id=cell_id, source_hash=f"sha256:{code_sha256}"
            )
            outputs = execution_result_to_outputs(validated, execution_count=exec_count)
        except ValueError as exc:
            return self._error_record(
                execution_id, exec_count, code_sha256, t0, "RuntimeError", str(exc)
            )
        duration_ms = int((time.monotonic() - t0) * 1000)
        rec: dict[str, Any] = {
            "execution_id": execution_id,
            "page_id": self.page_id,
            "execution_count": exec_count,
            "status": "done" if validated["success"] else "error",
            "outputs": outputs,
            "runtime": self._runtime_metadata(),
            "source_revisions": {sid: b.source_revision for sid, b in self.bindings.items()},
            "duration_ms": duration_ms,
            "code_sha256": code_sha256,
        }
        for ckey in self._counter_keys:
            rec[ckey] = self._active_counters.get(ckey, 0)
        return rec

    def _timeout_record(
        self,
        execution_id: str,
        exec_count: int,
        code_sha256: str,
        t0: float,
        msg: str,
    ) -> dict[str, Any]:
        rec: dict[str, Any] = {
            "execution_id": execution_id,
            "page_id": self.page_id,
            "execution_count": exec_count,
            "status": "timeout",
            "outputs": [
                {
                    "output_id": f"out_{uuid.uuid4().hex[:12]}",
                    "output_type": "error",
                    "ename": "TimeoutError",
                    "evalue": msg,
                    "traceback": {"inline": json.dumps([f"TimeoutError: {msg}"])},
                }
            ],
            "runtime": self._runtime_metadata(),
            "source_revisions": {sid: b.source_revision for sid, b in self.bindings.items()},
            "duration_ms": int((time.monotonic() - t0) * 1000),
            "code_sha256": code_sha256,
        }
        for ckey in self._counter_keys:
            rec[ckey] = self._active_counters.get(ckey, 0)
        return rec

    def _error_record(
        self,
        execution_id: str,
        exec_count: int,
        code_sha256: str,
        t0: float,
        ename: str,
        msg: str,
    ) -> dict[str, Any]:
        rec: dict[str, Any] = {
            "execution_id": execution_id,
            "page_id": self.page_id,
            "execution_count": exec_count,
            "status": "error",
            "outputs": [
                {
                    "output_id": f"out_{uuid.uuid4().hex[:12]}",
                    "output_type": "error",
                    "ename": ename,
                    "evalue": msg,
                    "traceback": {"inline": json.dumps([f"{ename}: {msg}"])},
                }
            ],
            "runtime": self._runtime_metadata(),
            "source_revisions": {sid: b.source_revision for sid, b in self.bindings.items()},
            "duration_ms": int((time.monotonic() - t0) * 1000),
            "code_sha256": code_sha256,
        }
        for ckey in self._counter_keys:
            rec[ckey] = self._active_counters.get(ckey, 0)
        return rec

    def format_tool_result(self, record: dict[str, Any], *, max_chars: int = 8192) -> str:
        """Render an ``ExecutionRecord`` into bounded text for a model tool result."""
        from pages_harness.repl_output import format_repl_output

        return format_repl_output(record, max_chars=max_chars)
