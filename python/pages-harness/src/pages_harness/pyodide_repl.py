"""Pyodide (WebAssembly Python) execution backend emitting `OutputManifest[]`.

Runs a persistent Node + Pyodide 0.29+ worker per session, copying Page datasets
into Emscripten MEMFS (`/home/pyodide/data/<source_id>.<ext>`). Because the Node
worker initializes Pyodide with default `jsglobals`, MEMFS alone is not a security
boundary against untrusted code; run inside an external OS/container sandbox for
untrusted workloads (or use `MontyRepl`). Mirrors `nteract`'s `@nteract/pyodide-runtime`
semantics (persistent namespace, trailing-expression `execute_result`, automatic
inline Matplotlib PNG capture, structured tracebacks) and `MontyRepl`'s exact
`execute(code) -> OutputManifest[]` envelope so evals can A/B `PyodideRepl`
against `MontyRepl` (`Monty + DuckDB sql()`) cleanly.
"""

from __future__ import annotations

import contextlib
import json
import os
import select
import shutil
import subprocess
import time
import uuid
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from pages_harness.monty_repl import MAX_STDOUT_CHARS, MontyExtension, SourceBinding, _json_safe

PYODIDE_TOOL_SCHEMA: dict[str, Any] = {
    "type": "function",
    "function": {
        "name": "run_python",
        "description": (
            "Execute Python 3 in a persistent Pyodide WebAssembly worker with "
            "`pandas`, `numpy`, `pyarrow`, `scipy`, `matplotlib`, `csv`, `json`, `statistics`, "
            "and `math` available (30s timeout, persistent variables across calls; requires "
            "external OS/container isolation for untrusted code). "
            "All attached Page datasets are copied into MEMFS under "
            "`./data/<source_id>.parquet` (or `.csv`/`.json`). "
            "Helpers `list_sources()`, `source_schema(source_id)`, and `display(...)` "
            "are preloaded. "
            "Print results cleanly to stdout, return a final expression, or call `display(...)` / "
            "import `matplotlib.pyplot` for inline images."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "code": {
                    "type": "string",
                    "description": "Python 3 code to execute in the persistent Pyodide sandbox.",
                },
            },
            "required": ["code"],
        },
    },
}


def build_pyodide_tool_schema(extensions: Sequence[MontyExtension] = ()) -> dict[str, Any]:
    """Build the Pyodide `run_python` OpenAI tool schema with injected extension docs appended."""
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


def _find_node() -> str:
    node = shutil.which("node")
    if not node:
        raise RuntimeError("`node` not found in PATH; PyodideRepl requires Node.js >= 20.")
    return node


def _readline_timeout(proc: subprocess.Popen[str], timeout_s: float) -> str:
    assert proc.stdout is not None
    fd = proc.stdout.fileno()
    deadline = time.monotonic() + timeout_s
    buf = ""
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError(f"Pyodide worker timed out after {timeout_s:.1f}s")
        ready, _, _ = select.select([fd], [], [], min(remaining, 0.25))
        if not ready:
            if proc.poll() is not None:
                stderr_tail = ""
                if proc.stderr is not None:
                    with contextlib.suppress(Exception):
                        stderr_tail = proc.stderr.read()[-1500:]
                raise RuntimeError(
                    f"Pyodide worker exited unexpectedly (code={proc.returncode}): {stderr_tail}"
                )
            continue
        chunk = os.read(fd, 65536).decode("utf-8", errors="replace")
        if not chunk:
            stderr_tail = ""
            if proc.stderr is not None:
                with contextlib.suppress(Exception):
                    stderr_tail = proc.stderr.read()[-1500:]
            raise RuntimeError(f"Pyodide worker closed stdout unexpectedly: {stderr_tail}")
        buf += chunk
        if "\n" in buf:
            line, _ = buf.split("\n", 1)
            return line


def _write_all(fd: int, data: bytes) -> None:
    view = memoryview(data)
    written = 0
    while written < len(data):
        n = os.write(fd, view[written:])
        if n <= 0:
            raise OSError("Short write on Pyodide RPC response pipe")
        written += n


def _wait_exec_with_rpc(
    proc: subprocess.Popen[str],
    timeout_s: float,
    *,
    rpc_req_fd: int | None,
    rpc_res_fd: int | None,
    rpc_dispatch: Callable[[str, list[Any], dict[str, Any]], Any] | None,
) -> str:
    """Wait for the NDJSON exec result on `proc.stdout` while servicing host-RPC calls."""
    assert proc.stdout is not None
    stdout_fd = proc.stdout.fileno()
    deadline = time.monotonic() + timeout_s
    stdout_buf = bytearray()
    rpc_buf = bytearray()

    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError(f"Pyodide worker timed out after {timeout_s:.1f}s")
        watch = [stdout_fd]
        if rpc_req_fd is not None:
            watch.append(rpc_req_fd)
        ready, _, _ = select.select(watch, [], [], min(remaining, 0.25))
        if not ready:
            if proc.poll() is not None:
                stderr_tail = ""
                if proc.stderr is not None:
                    with contextlib.suppress(Exception):
                        stderr_tail = proc.stderr.read()[-1500:]
                raise RuntimeError(
                    f"Pyodide worker exited unexpectedly (code={proc.returncode}): {stderr_tail}"
                )
            continue

        if rpc_req_fd is not None and rpc_req_fd in ready:
            chunk = os.read(rpc_req_fd, 65536)
            if chunk:
                rpc_buf.extend(chunk)
                while b"\n" in rpc_buf:
                    nl = rpc_buf.index(b"\n")
                    raw_line = bytes(rpc_buf[:nl]).decode("utf-8", errors="replace")
                    del rpc_buf[: nl + 1]
                    if not raw_line.strip():
                        continue
                    assert rpc_res_fd is not None and rpc_dispatch is not None
                    try:
                        req = json.loads(raw_line)
                        val = rpc_dispatch(
                            str(req.get("fn") or ""),
                            list(req.get("args") or []),
                            dict(req.get("kwargs") or {}),
                        )
                        resp_bytes = (
                            json.dumps({"ok": True, "result": _json_safe(val)}) + "\n"
                        ).encode("utf-8")
                    except Exception as exc:  # noqa: BLE001
                        resp_bytes = (
                            json.dumps(
                                {"ok": False, "ename": type(exc).__name__, "evalue": str(exc)}
                            )
                            + "\n"
                        ).encode("utf-8")
                    _write_all(rpc_res_fd, resp_bytes)

        if stdout_fd in ready:
            chunk = os.read(stdout_fd, 65536)
            if not chunk:
                stderr_tail = ""
                if proc.stderr is not None:
                    with contextlib.suppress(Exception):
                        stderr_tail = proc.stderr.read()[-1500:]
                raise RuntimeError(f"Pyodide worker closed stdout unexpectedly: {stderr_tail}")
            stdout_buf.extend(chunk)
            if b"\n" in stdout_buf:
                nl = stdout_buf.index(b"\n")
                return bytes(stdout_buf[:nl]).decode("utf-8", errors="replace")


@dataclass
class PyodideRepl:
    """Persistent jailed Pyodide backend emitting nteract `OutputManifest[]` records."""

    sources: dict[str, SourceBinding]
    page_id: str = "local"
    extensions: Sequence[MontyExtension] = field(default_factory=tuple)
    timeout_s: float = 30.0
    boot_timeout_s: float = 90.0
    preload: tuple[str, ...] = ("numpy", "pandas", "pyarrow")
    cache_dir: str | None = None
    history: list[dict[str, Any]] = field(default_factory=list)
    _proc: subprocess.Popen[str] | None = field(default=None, init=False, repr=False)
    _rpc_req_r: int | None = field(default=None, init=False, repr=False)
    _rpc_res_w: int | None = field(default=None, init=False, repr=False)
    _ext_registry: dict[str, tuple[Callable[..., Any], str | None]] = field(
        default_factory=dict, init=False, repr=False
    )
    _pyodide_version: str = field(default="unknown", init=False, repr=False)
    _python_version: str = field(default="unknown", init=False, repr=False)

    def _build_ext_registry(self) -> dict[str, tuple[Callable[..., Any], str | None]]:
        reserved = {"list_sources", "source_schema"}
        reg: dict[str, tuple[Callable[..., Any], str | None]] = {}
        for ext in self.extensions:
            for fname, fn in ext.functions.items():
                if fname in reserved or fname in reg:
                    raise ValueError(
                        f"MontyExtension {ext.name!r} collides with existing "
                        f"host function {fname!r}"
                    )
                reg[fname] = (fn, ext.counter_key)
        return reg

    def _start_worker(self) -> None:
        worker_js = Path(__file__).with_name("_pyodide_worker.mjs")
        if not worker_js.is_file():
            raise FileNotFoundError(f"Missing Pyodide worker script: {worker_js}")
        node = _find_node()
        self._ext_registry = self._build_ext_registry()

        env = dict(os.environ)
        pass_fds: tuple[int, ...] = ()
        child_close_fds: list[int] = []
        if self._ext_registry:
            req_r, req_w = os.pipe()
            res_r, res_w = os.pipe()
            self._rpc_req_r = req_r
            self._rpc_res_w = res_w
            env["PYODIDE_RPC_IN_FD"] = str(res_r)
            env["PYODIDE_RPC_OUT_FD"] = str(req_w)
            pass_fds = (res_r, req_w)
            child_close_fds = [res_r, req_w]

        try:
            self._proc = subprocess.Popen(
                [node, str(worker_js)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                bufsize=1,
                env=env,
                pass_fds=pass_fds,
            )
        finally:
            for fd in child_close_fds:
                with contextlib.suppress(OSError):
                    os.close(fd)

        src_payload = []
        for sid, b in self.sources.items():
            ext = b.path.suffix.lower() or (
                ".parquet"
                if "parquet" in b.media_type
                else (".csv" if "csv" in b.media_type else ".json")
            )
            src_payload.append(
                {
                    "source_id": sid,
                    "ext": ext,
                    "media_type": b.media_type,
                    "path": str(b.path),
                }
            )
        init_req: dict[str, Any] = {
            "op": "init",
            "sources": src_payload,
            "preload": list(self.preload),
            "host_functions": sorted(self._ext_registry.keys()),
        }
        if self.cache_dir:
            init_req["cache_dir"] = self.cache_dir
        assert self._proc.stdin is not None
        self._proc.stdin.write(json.dumps(init_req) + "\n")
        self._proc.stdin.flush()
        resp = json.loads(_readline_timeout(self._proc, self.boot_timeout_s))
        if not resp.get("ok"):
            raise RuntimeError(f"Pyodide worker init failed: {resp.get('error')}")
        self._pyodide_version = str(resp.get("pyodide_version", "unknown"))
        self._python_version = str(resp.get("python_version", "unknown"))

    def _stop_worker(self) -> None:
        proc = self._proc
        self._proc = None
        for attr in ("_rpc_req_r", "_rpc_res_w"):
            fd = getattr(self, attr)
            setattr(self, attr, None)
            if fd is not None:
                with contextlib.suppress(OSError):
                    os.close(fd)
        if proc is None:
            return
        try:
            if proc.stdin and not proc.stdin.closed:
                proc.stdin.write('{"op":"quit"}\n')
                proc.stdin.flush()
                proc.stdin.close()
        except Exception:
            pass
        try:
            proc.wait(timeout=2.0)
        except Exception:
            proc.kill()
            proc.wait(timeout=2.0)

    def __enter__(self) -> PyodideRepl:
        self._start_worker()
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self._stop_worker()

    def execute(self, code: str, *, inputs: dict[str, Any] | None = None) -> dict[str, Any]:
        if self._proc is None:
            raise RuntimeError("PyodideRepl must be used inside a `with PyodideRepl(...)` block.")

        status = "done"
        stdout_text = ""
        stderr_text = ""
        result_repr: str | None = None
        result_json: Any = None
        events: list[dict[str, Any]] = []
        displays: list[dict[str, Any]] = []
        images: list[str] = []
        err_name: str | None = None
        err_val: str | None = None
        tb_lines: list[str] | None = None

        counters: dict[str, int] = {}
        for _, ckey in self._ext_registry.values():
            if ckey:
                counters.setdefault(ckey, 0)

        def _dispatch_rpc(fn_name: str, args: list[Any], kwargs: dict[str, Any]) -> Any:
            if fn_name not in self._ext_registry:
                raise KeyError(f"Unknown host function {fn_name!r}")
            fn, ckey = self._ext_registry[fn_name]
            if ckey:
                counters[ckey] += 1
            return fn(*args, **kwargs)

        try:
            assert self._proc.stdin is not None
            self._proc.stdin.write(json.dumps({"op": "exec", "code": code}) + "\n")
            self._proc.stdin.flush()
            resp = json.loads(
                _wait_exec_with_rpc(
                    self._proc,
                    self.timeout_s,
                    rpc_req_fd=self._rpc_req_r,
                    rpc_res_fd=self._rpc_res_w,
                    rpc_dispatch=_dispatch_rpc if self._ext_registry else None,
                )
            )
            if not resp.get("ok"):
                status = "error"
                err_name = "PyodideWorkerError"
                err_val = str(resp.get("error", "Unknown worker error"))[-2000:]
            else:
                res = resp["result"]
                status = str(res.get("status", "done"))
                stdout_text = str(res.get("stdout") or "")
                stderr_text = str(res.get("stderr") or "")
                result_repr = res.get("result_repr")
                result_json = res.get("result_json")
                events = [e for e in (res.get("events") or []) if isinstance(e, dict)]
                displays = [d for d in (res.get("displays") or []) if isinstance(d, dict)][:16]
                images = [str(x) for x in (res.get("images") or [])][:16]
                err_name = res.get("ename")
                err_val = res.get("evalue")
                tb_lines = res.get("traceback")
        except TimeoutError:
            status = "error"
            err_name = "TimeoutError"
            err_val = (
                f"Pyodide execution timed out after {self.timeout_s:.0f}s (interpreter restarted)."
            )
            self._stop_worker()
            self._start_worker()
        except Exception as exc:
            status = "error"
            err_name = type(exc).__name__
            err_val = str(exc)[-2000:]
            self._stop_worker()
            self._start_worker()

        if len(stdout_text) > MAX_STDOUT_CHARS:
            stdout_text = stdout_text[:MAX_STDOUT_CHARS] + "\n...[truncated]"
        if len(stderr_text) > MAX_STDOUT_CHARS:
            stderr_text = stderr_text[:MAX_STDOUT_CHARS] + "\n...[truncated]"

        touched = {
            sid: b.source_revision
            for sid, b in self.sources.items()
            if sid in code or sid.replace("-", "_") in code
        } or {sid: b.source_revision for sid, b in self.sources.items()}

        exec_count = len(self.history) + 1
        outputs: list[dict[str, Any]] = []
        if events:
            display_emitted = 0
            for ev in events:
                ev_type = ev.get("type")
                if ev_type == "stream":
                    text = ev.get("text")
                    name = ev.get("name")
                    if isinstance(text, str) and text and name in ("stdout", "stderr"):
                        outputs.append(
                            {
                                "output_id": f"out_{uuid.uuid4().hex[:12]}",
                                "output_type": "stream",
                                "name": name,
                                "text": {"inline": text},
                            }
                        )
                elif ev_type == "display_data" and display_emitted < 16:
                    data = ev.get("data")
                    if isinstance(data, dict):
                        display_emitted += 1
                        outputs.append(
                            {
                                "output_id": f"out_{uuid.uuid4().hex[:12]}",
                                "output_type": "display_data",
                                "data": data,
                                "metadata": {},
                            }
                        )
        else:
            if stdout_text:
                outputs.append(
                    {
                        "output_id": f"out_{uuid.uuid4().hex[:12]}",
                        "output_type": "stream",
                        "name": "stdout",
                        "text": {"inline": stdout_text},
                    }
                )
            if stderr_text:
                outputs.append(
                    {
                        "output_id": f"out_{uuid.uuid4().hex[:12]}",
                        "output_type": "stream",
                        "name": "stderr",
                        "text": {"inline": stderr_text},
                    }
                )
            for disp_data in displays:
                outputs.append(
                    {
                        "output_id": f"out_{uuid.uuid4().hex[:12]}",
                        "output_type": "display_data",
                        "data": disp_data,
                        "metadata": {},
                    }
                )
            for img_b64 in images:
                outputs.append(
                    {
                        "output_id": f"out_{uuid.uuid4().hex[:12]}",
                        "output_type": "display_data",
                        "data": {"image/png": {"inline": img_b64}},
                        "metadata": {},
                    }
                )
        if result_repr is not None:
            data: dict[str, Any] = {"text/plain": {"inline": result_repr[:MAX_STDOUT_CHARS]}}
            if result_json is not None:
                data["application/json"] = {"inline": result_json}
            outputs.append(
                {
                    "output_id": f"out_{uuid.uuid4().hex[:12]}",
                    "output_type": "execute_result",
                    "execution_count": exec_count,
                    "data": data,
                    "metadata": {},
                }
            )
        if err_name is not None:
            outputs.append(
                {
                    "output_id": f"out_{uuid.uuid4().hex[:12]}",
                    "output_type": "error",
                    "ename": err_name,
                    "evalue": err_val or "",
                    "traceback": {"inline": json.dumps(tb_lines or [f"{err_name}: {err_val}"])},
                }
            )

        record: dict[str, Any] = {
            "execution_id": f"exec_{uuid.uuid4().hex[:16]}",
            "execution_count": exec_count,
            "runtime": {
                "kind": "pyodide",
                "version": self._pyodide_version,
                "python_version": self._python_version,
            },
            "source": {"page_id": self.page_id},
            "code": code,
            "inputs": inputs or {},
            "source_revisions": touched,
            "status": status,
            "outputs": outputs,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
        for ckey, count in counters.items():
            record[ckey] = count
        self.history.append(record)
        return record
