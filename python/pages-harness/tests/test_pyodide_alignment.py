"""Tests for PyodideRepl alignment with @nteract/pyodide-runtime on workerd and Node."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import signal
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

import pytest

from pages_harness import (
    MontyExtension,
    PyodideRepl,
    bind_local_files,
    execution_result_to_outputs,
    extract_json_result,
    find_pyodide_runtime_dir,
    find_workerd_bin,
    format_repl_output,
    validate_execution_result,
)

_TRACEBACK_MIME = "application/vnd.nteract.traceback+json"


def _source_hash(code: str) -> str:
    return "sha256:" + hashlib.sha256(code.encode("utf-8")).hexdigest()


def test_validate_execution_result_enforces_provenance_and_trust_boundary() -> None:
    code = "1 + 1"
    s_hash = _source_hash(code)
    valid_payload = {
        "execution_id": "exec-1",
        "cell_id": "cell-1",
        "source_hash": s_hash,
        "execution_count": 1,
        "success": True,
        "extra_untrusted_field": "dropped",
        "outputs": [
            {"output_type": "stream", "name": "stdout", "text": "hi\n", "extra": 1},
            {
                "output_type": "display_data",
                "data": {"text/plain": "2", "application/json": 2},
                "metadata": {},
                "transient": {"display_id": "d1", "extra": "ignored"},
            },
            {
                "output_type": "update_display_data",
                "data": {"text/plain": "3"},
                "metadata": {},
                "transient": {"display_id": "d1"},
            },
            {"output_type": "clear_output", "wait": True},
            {
                "output_type": "execute_result",
                "execution_count": 999,  # overwritten by validated execution_count
                "data": {"text/plain": "2", "application/json": 2},
                "metadata": {},
            },
        ],
    }

    res = validate_execution_result(valid_payload, "exec-1", cell_id="cell-1", source_hash=s_hash)
    assert "extra_untrusted_field" not in res
    assert res["outputs"][0] == {"output_type": "stream", "name": "stdout", "text": "hi\n"}
    assert res["outputs"][1]["transient"] == {"display_id": "d1"}
    assert res["outputs"][4]["execution_count"] == 1

    # Provenance mismatches fail closed.
    with pytest.raises(ValueError, match="execution_id"):
        validate_execution_result(valid_payload, "wrong-exec", cell_id="cell-1", source_hash=s_hash)
    with pytest.raises(ValueError, match="cell_id"):
        validate_execution_result(valid_payload, "exec-1", cell_id="wrong-cell", source_hash=s_hash)
    with pytest.raises(ValueError, match="source_hash"):
        validate_execution_result(valid_payload, "exec-1", cell_id="cell-1", source_hash="sha256:0")

    # Guest-forged runtime-owned MIME types are rejected; traceback MIME is allowed.
    forged = {
        **valid_payload,
        "outputs": [
            {
                "output_type": "display_data",
                "data": {"application/vnd.nteract.blob-ref+json": {"id": "forged"}},
                "metadata": {},
            }
        ],
    }
    with pytest.raises(ValueError, match="Runtime-owned"):
        validate_execution_result(forged, "exec-1", cell_id="cell-1", source_hash=s_hash)

    forged_widget = {
        **valid_payload,
        "outputs": [
            {
                "output_type": "display_data",
                "data": {"application/vnd.jupyter.widget-view+json": {"model_id": "x"}},
                "metadata": {},
            }
        ],
    }
    with pytest.raises(ValueError, match="Runtime-owned"):
        validate_execution_result(forged_widget, "exec-1", cell_id="cell-1", source_hash=s_hash)

    allowed_tb = {
        **valid_payload,
        "success": False,
        "outputs": [
            {
                "output_type": "display_data",
                "data": {
                    _TRACEBACK_MIME: {
                        "ename": "ZeroDivisionError",
                        "evalue": "division by zero",
                        "text": "ZeroDivisionError: division by zero\n",
                        "frames": [],
                    }
                },
                "metadata": {},
            }
        ],
    }
    validated_tb = validate_execution_result(
        allowed_tb, "exec-1", cell_id="cell-1", source_hash=s_hash
    )
    manifests = execution_result_to_outputs(validated_tb, execution_count=1)
    assert len(manifests) == 1
    assert manifests[0]["output_type"] == "error"
    assert manifests[0]["ename"] == "ZeroDivisionError"
    assert manifests[0]["evalue"] == "division by zero"
    assert manifests[0]["nteract_traceback"]["ename"] == "ZeroDivisionError"


def test_pyodide_repl_backend_argument_validation() -> None:
    ext = MontyExtension(name="noop", functions={"noop": lambda: 1}, doc="noop()")
    invalid_backend: Any = "celld"
    with pytest.raises(ValueError, match="Unknown PyodideRepl backend"):
        PyodideRepl({}, backend=invalid_backend)
    with pytest.raises(ValueError, match="workerd backend does not support synchronous"):
        PyodideRepl({}, backend="workerd", extensions=[ext])


_REQUIRE_WORKERD = os.environ.get("PYODIDE_REQUIRE_WORKERD") == "1"


def _has_workerd_pyodide() -> bool:
    try:
        find_workerd_bin()
    except FileNotFoundError:
        return False
    return find_pyodide_runtime_dir(require_workerd_bundle=True) is not None


def test_optional_workerd_discovery(monkeypatch):
    def unavailable():
        raise FileNotFoundError("missing workerd")

    monkeypatch.setattr("pages_harness.pyodide_repl.find_workerd_bin", unavailable)
    monkeypatch.delenv("WORKERD_BIN", raising=False)
    assert PyodideRepl({})._resolve_backend()[0] == "node"
    with pytest.raises(RuntimeError, match="workerd was not found"):
        PyodideRepl({}, backend="workerd")._resolve_backend()
    monkeypatch.setenv("WORKERD_BIN", "/missing/workerd")
    assert PyodideRepl({}, backend="node")._resolve_backend()[0] == "node"
    with pytest.raises(FileNotFoundError):
        PyodideRepl({})._resolve_backend()


def _has_node_pyodide_runtime() -> bool:
    return (
        shutil.which("node") is not None
        and find_pyodide_runtime_dir(require_workerd_bundle=False) is not None
    )


@pytest.mark.skipif(
    not _REQUIRE_WORKERD and not _has_workerd_pyodide(),
    reason="requires native workerd binary and built packages/pyodide-runtime/dist/session.js",
)
def test_pyodide_repl_workerd_backend_ipython_arrow_matplotlib_and_network_isolation(
    tmp_path: Path,
) -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq

    pq_path = tmp_path / "sales.parquet"
    pq.write_table(pa.table({"region": ["West", "East"], "rev": [100.0, 250.0]}), pq_path)
    bindings = bind_local_files({"sales": pq_path}, revision="9")

    with PyodideRepl(bindings, page_id="p_workerd", backend="workerd", timeout_s=20.0) as repl:
        # 1. Real IPython: top-level await + pandas + Arrow IPC + mounted Parquet + clean namespace
        r1 = repl.execute(
            "import asyncio, pandas as pd\n"
            "assert '_pages_py_ver' not in globals(), 'bootstrap leaked internal temp'\n"
            "assert Out == {}, f'bootstrap polluted Out: {Out!r}'\n"
            "assert len(In) == 2, f'unexpected initial In: {In!r}'\n"
            "assert _i == '' and _ii == '' and _iii == '', (_i, _ii, _iii)\n"
            "assert [k for k in globals() if k.startswith('_i') and k[2:].isdigit()] == ['_i1']\n"
            "assert ('b64' + 'decode') not in _i1\n"
            "assert ('_pages_harness_' + 'bootstrap') not in _i1\n"
            "await asyncio.sleep(0)\n"
            "df = pd.read_parquet('./data/sales.parquet')\n"
            "print('loaded', list_sources())\n"
            "df"
        )
        assert r1["status"] == "done", r1["outputs"]
        assert r1["runtime"]["backend"] == "workerd"
        assert r1["runtime"]["isolated"] is True
        assert r1["runtime"]["engine"] == "ipython"
        assert r1["runtime"]["python_version"].startswith("3.")
        assert r1["execution_count"] == 1
        assert r1["source_revisions"] == {"sales": "9"}
        exec_results = [o for o in r1["outputs"] if o["output_type"] == "execute_result"]
        assert exec_results, r1["outputs"]
        assert "application/vnd.apache.arrow.stream" in exec_results[-1]["data"]
        assert "text/html" in exec_results[-1]["data"]

        # 2. Matplotlib inline capture + repl_output preview
        r2 = repl.execute(
            "import matplotlib.pyplot as plt\nplt.plot([1, 2, 3], [2, 4, 6])\nplt.title('workerd');"
        )
        assert r2["status"] == "done", r2["outputs"]
        assert any(
            o["output_type"] == "display_data" and "image/png" in o.get("data", {})
            for o in r2["outputs"]
        )
        preview = format_repl_output(r2)
        assert "PNG images in execution record: 1" in preview

        # 3. Hard workerd network isolation (globalOutbound = deny-network)
        r3 = repl.execute("import js\nawait js.fetch('https://example.com')")
        assert r3["status"] == "error"
        assert any(o["output_type"] == "error" for o in r3["outputs"])

        # 4. Persistent state survives errors
        r4 = repl.execute("float(df['rev'].sum())")
        assert r4["status"] == "done"
        assert extract_json_result(r4) == 350.0


@pytest.mark.skipif(
    not _REQUIRE_WORKERD and not _has_node_pyodide_runtime(),
    reason="requires node and built packages/pyodide-runtime assets",
)
def test_pyodide_repl_node_backend_uses_shared_ipython_session_with_host_rpc() -> None:
    calls: list[tuple[Any, ...]] = []

    def add_host(a: int, b: int) -> int:
        calls.append((a, b))
        return int(a) + int(b)

    ext = MontyExtension(
        name="adder",
        functions={"add_host": add_host},
        doc="add_host(a, b) adds two ints on the host.",
        counter_key="adder_calls",
    )

    with PyodideRepl({}, page_id="p_node_ip", backend="node", extensions=[ext]) as repl:
        rec = repl.execute(
            "import asyncio, pandas as pd\n"
            "await asyncio.sleep(0)\n"
            "total = add_host(20, 22)\n"
            "print('sum=', total)\n"
            "{'total': total, 'has_in': isinstance(In, list)}"
        )
        assert rec["status"] == "done", rec["outputs"]
        assert rec["runtime"]["backend"] == "node"
        assert rec["runtime"]["isolated"] is False
        assert rec["runtime"]["engine"] == "ipython"
        assert rec["adder_calls"] == 1
        assert calls == [(20, 22)]
        assert extract_json_result(rec) == {"total": 42, "has_in": True}


@pytest.mark.parametrize("backend", ["workerd", "node"])
def test_rejected_guest_output_is_a_tool_error(monkeypatch, backend):
    repl = PyodideRepl({}, backend=backend)
    repl.active_backend = backend
    monkeypatch.setattr(repl, "_ensure_started", lambda: None)

    def invalid(_source, *, execution_id, cell_id, timeout_s):
        return {
            "execution_id": execution_id,
            "cell_id": cell_id,
            "execution_count": 1,
            "success": True,
            "source_hash": _source_hash("code"),
            "outputs": [
                {"output_type": "update_display_data", "data": {}, "transient": {"display_id": ""}}
            ],
        }

    monkeypatch.setattr(repl, "_workerd_post_execute", invalid)
    monkeypatch.setattr(
        repl,
        "_send_node_request",
        lambda msg, timeout_s: {
            "ok": True,
            "engine": "ipython",
            "result": invalid(
                msg["code"],
                execution_id=msg["execution_id"],
                cell_id=msg["cell_id"],
                timeout_s=timeout_s,
            ),
        },
    )
    result = repl.execute("code")
    assert result["status"] == "error"
    assert result["outputs"][0]["evalue"] == "Display update needs a display ID"


def test_failed_setup_discards_partial_session(monkeypatch):
    repl = PyodideRepl({}, backend="workerd")
    monkeypatch.setattr(repl, "_resolve_backend", lambda: ("workerd", Path("bin"), Path("runtime")))

    def start(*args):
        repl._workerd_port = 12345
        raise OSError("mount failed")

    monkeypatch.setattr(repl, "_start_workerd", start)
    with pytest.raises(OSError, match="mount failed"):
        repl.execute("1")
    assert repl._workerd_port is None


def test_original_execution_envelope_and_source_names(monkeypatch, tmp_path):
    from pages_harness.monty_repl import SourceBinding
    from pages_harness.pyodide_repl import _source_extension

    source = SourceBinding("daily", tmp_path / "daily", "text/csv")
    assert _source_extension(source) == ".csv"
    assert _source_extension(SourceBinding("daily", tmp_path / "data.CSV", "text/csv")) == ".csv"
    history = [{"execution_count": 1}]
    repl = PyodideRepl(sources={"daily": source}, page_id="p", history=history, boot_timeout_s=20)
    assert repl.startup_timeout_s == 20
    assert repl.sources == repl.bindings == {"daily": source}
    monkeypatch.setattr(repl, "_ensure_started", lambda: None)
    monkeypatch.setattr(
        repl, "_send_node_request", lambda *args, **kwargs: {"ok": False, "error": "rejected"}
    )
    record = repl.execute("42", inputs={"foo": 1})
    assert record["execution_count"] == 2 and history[-1] is record
    assert record["code"] == "42" and record["inputs"] == {"foo": 1}
    assert record["source"] == {"page_id": "p"} and record["created_at"]
    ext = MontyExtension(name="collision", functions={"source_schema": lambda: 1}, doc="")
    with pytest.raises(ValueError, match="source_schema"):
        PyodideRepl({}, extensions=[ext])


def test_workerd_spawn_sanitizes_env_kills_process_group_and_bounds_response(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import pages_harness.pyodide_repl as pr

    runtime_dir = tmp_path / "pyodide-runtime"
    (runtime_dir / "dist").mkdir(parents=True)
    (runtime_dir / ".scratch" / "packages").mkdir(parents=True)
    (runtime_dir / "dist" / "session.js").write_text("export default {};\n", encoding="utf-8")
    (runtime_dir / "dist" / "pyodide.asm.wasm").write_bytes(b"\x00asm\x01\x00\x00\x00")
    (runtime_dir / "dist" / "sentinel.wasm").write_bytes(b"\x00asm\x01\x00\x00\x00")
    (runtime_dir / "runtime-lock.json").write_text(json.dumps({"pyodide": "0.29.4"}), "utf-8")
    fake_bin = tmp_path / "workerd"
    fake_bin.write_text("#!/bin/sh\n", encoding="utf-8")

    monkeypatch.setenv("OPENAI_API_KEY", "sk-secret-must-not-leak")
    monkeypatch.setenv("PAGES_TOKEN", "tok-secret-must-not-leak")

    popen_calls: list[dict[str, Any]] = []
    fake_proc = MagicMock()
    fake_proc.pid = 42424
    fake_proc.poll.return_value = None
    fake_proc.stderr = iter(())

    def fake_popen(_argv: list[str], **kwargs: Any) -> MagicMock:
        popen_calls.append(dict(kwargs))
        return fake_proc

    def fake_open(req: Any, timeout: float = 10.0) -> MagicMock:
        resp = MagicMock()
        resp.status = 200
        resp.__enter__.return_value = resp
        resp.__exit__.return_value = None
        url = req if isinstance(req, str) else req.full_url
        if url.endswith("/ready"):
            payload = json.dumps({"instanceId": "inst-1", "linearMemory": 1024, "included": []})
        else:
            payload = json.dumps(
                {
                    "execution_id": "setup_bootstrap",
                    "cell_id": "setup_bootstrap",
                    "execution_count": 1,
                    "success": True,
                    "outputs": [{"output_type": "stream", "name": "stdout", "text": "3.13.2\n"}],
                }
            )
        resp.read.return_value = payload.encode("utf-8")
        return resp

    killpg = MagicMock()
    monkeypatch.setattr(pr.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(pr._LOOPBACK_OPENER, "open", fake_open)
    if os.name != "nt":
        monkeypatch.setattr(pr.os, "killpg", killpg)

    repl = PyodideRepl({}, backend="workerd", workerd_bin=fake_bin, pyodide_runtime_dir=runtime_dir)
    repl._start_workerd(fake_bin, runtime_dir)
    assert repl._python_version == "3.13.2"
    assert len(popen_calls) == 1
    passed_env = popen_calls[0]["env"]
    assert "OPENAI_API_KEY" not in passed_env
    assert "PAGES_TOKEN" not in passed_env
    if os.name != "nt":
        assert popen_calls[0]["start_new_session"] is True

    # Host-side response size cap rejects oversized guest payloads before JSON decode.
    monkeypatch.setattr(pr, "_MAX_WORKERD_RESPONSE_BYTES", 32)
    with pytest.raises(RuntimeError, match="Python output limit exceeded"):
        repl._workerd_post_execute("1", execution_id="e1", cell_id="c1", timeout_s=5.0)

    repl.close()
    if os.name != "nt":
        killpg.assert_called_once_with(42424, signal.SIGTERM)
