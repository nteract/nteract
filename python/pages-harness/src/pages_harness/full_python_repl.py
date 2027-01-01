"""Isolated full-Python execution backend (`polars`, `pandas`, `numpy`, `duckdb`, `matplotlib`).

Mirrors `MontyRepl`'s exact `execute(code) -> OutputManifest[]` contract so evals can
A/B `MontyRepl` (Monty + DuckDB `sql()`) against full-Python data-science libraries
(`polars`, `pandas`, `numpy`, `duckdb`, `pyarrow`, `matplotlib`) on identical tasks.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from pages_harness.monty_repl import MAX_STDOUT_CHARS, SourceBinding

FULL_PYTHON_TOOL_SCHEMA: dict[str, Any] = {
    "type": "function",
    "function": {
        "name": "run_python",
        "description": (
            "Execute Python 3 in a temporary subprocess (`python -I`, 20s timeout; trusted code "
            "only — not OS- or network-sandboxed) with installed packages such as `polars`, "
            "`pandas`, `numpy`, `duckdb`, `pyarrow`, `csv`, `json`, `statistics`, `math`, and "
            "`matplotlib`. Attached Page datasets are copied into "
            "`./data/<source_id>.parquet` (or `.csv`/`.json`). "
            "Print results cleanly to stdout; `display(...)` and open `matplotlib` figures are "
            "captured in execution order."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "code": {
                    "type": "string",
                    "description": (
                        "Python 3 code to execute; print computed results to stdout "
                        "or call display(...)."
                    ),
                },
            },
            "required": ["code"],
        },
    },
}

_MAX_CAPTURED_DISPLAYS = 16
_MAX_DISPLAYS_FILE_BYTES = 32 * 1024 * 1024

_FULL_PYTHON_RUNNER = """\
import base64
import io
import json
import linecache
import os
import sys
import traceback
import types

_MAX_DISPLAYS = 16
_MAX_IMAGE_BYTES = 8 * 1024 * 1024
_MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024
_MAX_TEXT = 16000
_IMAGE_MIMES = ("image/png", "image/jpeg", "image/webp")
_TEXT_MIMES = ("text/llm+plain", "text/markdown", "text/plain")
_events = []
_display_count = 0
_captured_image_bytes = 0


class _OrderedStream:
    def __init__(self, name):
        self._name = name
        self._written = 0
        self._truncated = False

    def write(self, s):
        if not isinstance(s, str):
            s = str(s)
        if not s:
            return 0
        if self._truncated:
            return len(s)
        room = _MAX_TEXT - self._written
        if len(s) > room:
            chunk = s[: max(0, room)] + "\\n...[truncated]"
            self._truncated = True
        else:
            chunk = s
        self._written += len(s)
        if _events and _events[-1]["type"] == "stream" and _events[-1]["name"] == self._name:
            _events[-1]["text"] += chunk
        else:
            _events.append({"type": "stream", "name": self._name, "text": chunk})
        return len(s)

    def flush(self):
        pass

    def isatty(self):
        return False


def _sniff_image_mime(raw):
    if raw.startswith(b"\\x89PNG\\r\\n\\x1a\\n"):
        return "image/png"
    if raw.startswith(b"\\xff\\xd8\\xff"):
        return "image/jpeg"
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp"
    return None


def _encode_image(raw, fallback_mime):
    global _captured_image_bytes
    if isinstance(raw, (bytes, bytearray, memoryview)):
        data = bytes(raw)
        if not data:
            return None
        if (
            len(data) > _MAX_IMAGE_BYTES
            or _captured_image_bytes + len(data) > _MAX_TOTAL_IMAGE_BYTES
        ):
            return ("text/plain", f"[image omitted: {len(data)} bytes exceeds capture cap]")
        mime = _sniff_image_mime(data) or fallback_mime
        _captured_image_bytes += len(data)
        return (mime, base64.b64encode(data).decode("ascii"))
    if isinstance(raw, str):
        text = raw.strip()
        if text.startswith("data:") and ";base64," in text[:64]:
            text = text.split(";base64,", 1)[1]
        clean = "".join(text.split())
        if not clean:
            return None
        try:
            decoded = base64.b64decode(clean, validate=True)
        except Exception:
            return None
        if (
            len(decoded) > _MAX_IMAGE_BYTES
            or _captured_image_bytes + len(decoded) > _MAX_TOTAL_IMAGE_BYTES
        ):
            return ("text/plain", f"[image omitted: {len(decoded)} bytes exceeds capture cap]")
        mime = _sniff_image_mime(decoded)
        if mime is None:
            return None
        _captured_image_bytes += len(decoded)
        return (mime, clean)
    return None


def _try_json(val):
    if val is None:
        return None
    if isinstance(val, (bool, int, float, str, list, dict)):
        try:
            # Deep-snapshot at call time so later mutations cannot alter emitted displays.
            return json.loads(json.dumps(val, allow_nan=False))
        except Exception:
            return None
    return None


def _resolve_mpl_figure(obj):
    if callable(getattr(obj, "get_figure", None)):
        try:
            cand = obj.get_figure(root=True)
        except TypeError:
            cand = obj.get_figure()
        if cand is not None and callable(getattr(cand, "savefig", None)):
            return cand
    inner = getattr(obj, "figure", None)
    if inner is not None and callable(getattr(inner, "savefig", None)):
        return inner
    if callable(getattr(obj, "savefig", None)):
        return obj
    return None


def _figure_to_display(fig):
    buf = io.BytesIO()
    fig.savefig(buf, format="png", bbox_inches="tight")
    raw = buf.getvalue()
    plt = sys.modules.get("matplotlib.pyplot")
    if plt is not None:
        try:
            plt.close(fig)
        except Exception:
            pass
    encoded = _encode_image(raw, "image/png")
    if encoded is None:
        return None
    mime, val = encoded
    return {mime: {"inline": val}}


def _serialize_display(obj):
    if isinstance(obj, (bytes, bytearray, memoryview)):
        raw = bytes(obj)
        mime = _sniff_image_mime(raw)
        if mime is not None:
            encoded = _encode_image(raw, mime)
            if encoded is not None:
                return {encoded[0]: {"inline": encoded[1]}}

    fig = _resolve_mpl_figure(obj)
    if fig is not None:
        out = _figure_to_display(fig)
        if out is not None:
            return out

    if callable(getattr(obj, "_repr_mimebundle_", None)):
        try:
            bundle = obj._repr_mimebundle_()
            if isinstance(bundle, tuple) and bundle:
                bundle = bundle[0]
            if isinstance(bundle, dict):
                data = {}
                for mime in _IMAGE_MIMES:
                    if mime in bundle and bundle[mime] is not None:
                        encoded = _encode_image(bundle[mime], mime)
                        if encoded is not None:
                            data[encoded[0]] = {"inline": encoded[1]}
                for mime in _TEXT_MIMES:
                    if isinstance(bundle.get(mime), str):
                        data[mime] = {"inline": bundle[mime][:_MAX_TEXT]}
                if "application/json" in bundle:
                    j = _try_json(bundle["application/json"])
                    if j is not None:
                        data["application/json"] = {"inline": j}
                if data:
                    return data
        except Exception:
            pass

    for attr, mime in (("_repr_png_", "image/png"), ("_repr_jpeg_", "image/jpeg")):
        fn = getattr(obj, attr, None)
        if callable(fn):
            try:
                encoded = _encode_image(fn(), mime)
                if encoded is not None:
                    return {encoded[0]: {"inline": encoded[1]}}
            except Exception:
                pass

    data = {"text/plain": {"inline": repr(obj)[:_MAX_TEXT]}}
    j = _try_json(obj)
    if j is not None:
        data["application/json"] = {"inline": j}
    return data


def _display(*objs):
    global _display_count
    for obj in objs:
        if _display_count >= _MAX_DISPLAYS:
            return
        _display_count += 1
        _events.append({"type": "display_data", "data": _serialize_display(obj)})


def _flush_matplotlib():
    global _display_count
    plt = sys.modules.get("matplotlib.pyplot")
    if plt is None:
        return
    try:
        for num in list(plt.get_fignums()):
            if _display_count >= _MAX_DISPLAYS:
                break
            fig = plt.figure(num)
            out = _figure_to_display(fig)
            if out is not None:
                _display_count += 1
                _events.append({"type": "display_data", "data": out})
    except Exception:
        pass


def _main():
    script_path = sys.argv[1]
    events_path = sys.argv[2]
    with open(script_path, "r", encoding="utf-8") as f:
        source = f.read()
    sys.argv = ["<cell>"]
    linecache.cache["<cell>"] = (len(source), None, source.splitlines(keepends=True), "<cell>")
    user_main = types.ModuleType("__main__")
    user_main.__dict__["display"] = _display
    sys.modules["__main__"] = user_main
    orig_stdout, orig_stderr = sys.stdout, sys.stderr
    sys.stdout = _OrderedStream("stdout")
    sys.stderr = _OrderedStream("stderr")
    exit_code = 0
    try:
        exec(compile(source, "<cell>", "exec"), user_main.__dict__)
    except SystemExit as exc:
        if exc.code is None or exc.code == 0:
            exit_code = 0
        elif isinstance(exc.code, int):
            exit_code = exc.code
        else:
            orig_stderr.write(f"{exc.code}\\n")
            exit_code = 1
    except BaseException as exc:
        tb = exc.__traceback__.tb_next if exc.__traceback__ is not None else None
        traceback.print_exception(type(exc), exc, tb, file=orig_stderr)
        exit_code = 1
    finally:
        sys.stdout = orig_stdout
        sys.stderr = orig_stderr
        _flush_matplotlib()
        if _events:
            tmp_path = events_path + ".tmp"
            try:
                with open(tmp_path, "w", encoding="utf-8") as out:
                    json.dump(_events, out, ensure_ascii=True)
                os.replace(tmp_path, events_path)
            except Exception:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass
    sys.exit(exit_code)


_main()
"""


@dataclass
class FullPythonRepl:
    """Isolated subprocess Python backend emitting `OutputManifest[]` records."""

    sources: dict[str, SourceBinding]
    page_id: str = "local"
    timeout_s: float = 20.0
    history: list[dict[str, Any]] = field(default_factory=list)
    _tmpdir: Path | None = field(default=None, init=False, repr=False)
    _ctrldir: Path | None = field(default=None, init=False, repr=False)
    _mounted: dict[str, Path] = field(default_factory=dict, init=False, repr=False)

    def __enter__(self) -> FullPythonRepl:
        self._tmpdir = Path(tempfile.mkdtemp(prefix="pages-fullpy-"))
        self._ctrldir = Path(tempfile.mkdtemp(prefix="pages-fullpy-ctrl-"))
        data_dir = self._tmpdir / "data"
        data_dir.mkdir(exist_ok=True)
        for sid, b in self.sources.items():
            ext = b.path.suffix.lower() or (
                ".parquet"
                if "parquet" in b.media_type
                else (".csv" if "csv" in b.media_type else ".json")
            )
            dst = data_dir / f"{sid}{ext}"
            shutil.copy2(b.path, dst)
            self._mounted[sid] = dst
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if self._tmpdir is not None:
            shutil.rmtree(self._tmpdir, ignore_errors=True)
            self._tmpdir = None
        if self._ctrldir is not None:
            shutil.rmtree(self._ctrldir, ignore_errors=True)
            self._ctrldir = None
        self._mounted.clear()

    def execute(self, code: str, *, inputs: dict[str, Any] | None = None) -> dict[str, Any]:
        if self._tmpdir is None or self._ctrldir is None:
            raise RuntimeError(
                "FullPythonRepl must be used inside a `with FullPythonRepl(...)` block."
            )

        clean_env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": str(self._tmpdir),
            "TMPDIR": str(self._tmpdir),
            "PYTHONDONTWRITEBYTECODE": "1",
            "MPLBACKEND": "Agg",
            "DATA_DIR": str(self._tmpdir / "data"),
        }
        status = "done"
        raw_stdout = ""
        err_name: str | None = None
        err_val: str | None = None
        events: list[dict[str, Any]] = []
        run_tag = uuid.uuid4().hex[:12]
        script_path = self._ctrldir / f"cell_{run_tag}.py"
        events_path = self._ctrldir / f"events_{run_tag}.json"
        try:
            script_path.write_text(code, encoding="utf-8")
            proc = subprocess.run(
                [
                    sys.executable,
                    "-I",
                    "-c",
                    _FULL_PYTHON_RUNNER,
                    str(script_path),
                    str(events_path),
                ],
                cwd=self._tmpdir,
                env=clean_env,
                capture_output=True,
                text=True,
                timeout=self.timeout_s,
            )
            raw_stdout = proc.stdout
            if proc.returncode != 0:
                status = "error"
                err_name = "PythonRuntimeError"
                err_val = (proc.stderr or f"Exited with code {proc.returncode}")[-2000:]
            if events_path.is_file():
                try:
                    with events_path.open("r", encoding="utf-8") as ef:
                        raw_text = ef.read(_MAX_DISPLAYS_FILE_BYTES + 1)
                    if len(raw_text) <= _MAX_DISPLAYS_FILE_BYTES:
                        raw_events = json.loads(raw_text)
                        if isinstance(raw_events, list):
                            events = [e for e in raw_events if isinstance(e, dict)]
                except (OSError, ValueError):
                    pass
        except subprocess.TimeoutExpired:
            status = "error"
            err_name = "TimeoutError"
            err_val = f"Python execution timed out after {self.timeout_s:.0f}s."
        finally:
            script_path.unlink(missing_ok=True)
            events_path.unlink(missing_ok=True)
            (self._ctrldir / f"events_{run_tag}.json.tmp").unlink(missing_ok=True)

        if len(raw_stdout) > MAX_STDOUT_CHARS:
            raw_stdout = raw_stdout[:MAX_STDOUT_CHARS] + "\n...[truncated]"

        touched = {
            sid: b.source_revision
            for sid, b in self.sources.items()
            if sid in code or sid.replace("-", "_") in code
        } or {sid: b.source_revision for sid, b in self.sources.items()}

        outputs: list[dict[str, Any]] = []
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
            elif ev_type == "display_data" and display_emitted < _MAX_CAPTURED_DISPLAYS:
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
        if raw_stdout:
            outputs.append(
                {
                    "output_id": f"out_{uuid.uuid4().hex[:12]}",
                    "output_type": "stream",
                    "name": "stdout",
                    "text": {"inline": raw_stdout},
                }
            )
        if err_name is not None:
            outputs.append(
                {
                    "output_id": f"out_{uuid.uuid4().hex[:12]}",
                    "output_type": "error",
                    "ename": err_name,
                    "evalue": err_val or "",
                    "traceback": {"inline": json.dumps([f"{err_name}: {err_val}"])},
                }
            )

        record: dict[str, Any] = {
            "execution_id": f"exec_{uuid.uuid4().hex[:16]}",
            "execution_count": len(self.history) + 1,
            "runtime": {"kind": "full_python", "version": sys.version.split()[0]},
            "source": {"page_id": self.page_id},
            "code": code,
            "inputs": inputs or {},
            "source_revisions": touched,
            "status": status,
            "outputs": outputs,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
        self.history.append(record)
        return record
