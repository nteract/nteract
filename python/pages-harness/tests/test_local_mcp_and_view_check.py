"""Unit tests for local_mcp, view_check, and llms_override_dir in tool_loop."""

from __future__ import annotations

import builtins
import json
import os
import shutil
import subprocess
import sys
import threading
import types
import urllib.parse
import urllib.request
from collections.abc import Generator
from contextlib import ExitStack, contextmanager
from datetime import timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest

import pages_harness
from pages_harness import (
    DEFAULT_AGENT_NAME,
    DEFAULT_MCP_DRIVER,
    OAuthMetadata,
    PagesMCP,
    PagesToolDispatcher,
    StreamableHttpPagesMCP,
    create_sandbox_project,
    default_local_mcp_bridge,
    ensure_check_view,
    fetch_pages_llms_index,
    read_pages_docs,
    register_oauth_client,
    run_check_view,
    sync_check_view_from_server,
)
from pages_harness import local_mcp as lm
from pages_harness import tool_loop as tl
from pages_harness import view_check as vc


@contextmanager
def _stub_http_server(
    routes: dict[str, tuple[int, str, bytes]],
) -> Generator[tuple[str, list[str]], None, None]:
    hits: list[str] = []

    class _Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            path = self.path.split("?", 1)[0]
            hits.append(path)
            if path in routes:
                status, ctype, body = routes[path]
                self.send_response(status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    port = int(server.server_address[1])
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{port}", hits
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5.0)


def _reset_view_check_state(monkeypatch: pytest.MonkeyPatch, cache_dir: Path) -> None:
    monkeypatch.setattr(vc, "CHECK_VIEW_DIR", cache_dir)
    monkeypatch.setattr(vc, "_ACTIVE_CHECK_VIEW_PATH", None)
    monkeypatch.setattr(vc, "_ACTIVE_CHECK_VIEW_KEY", None)
    monkeypatch.setattr(vc, "_ACTIVE_CHECK_VIEW_DIST_SIG", None)
    monkeypatch.setattr(vc, "_CHECK_VIEW_SYNCED_KEYS", set())


def test_public_exports_and_default_bridge() -> None:
    for sym in (
        "DEFAULT_AGENT_NAME",
        "DEFAULT_MCP_DRIVER",
        "PagesMCP",
        "default_local_mcp_bridge",
        "sync_check_view_from_server",
        "ensure_check_view",
        "run_check_view",
    ):
        assert hasattr(pages_harness, sym)
        assert sym in pages_harness.__all__

    assert DEFAULT_AGENT_NAME == "Pageling"
    assert DEFAULT_MCP_DRIVER == "Pages MCP"

    bridge = default_local_mcp_bridge()
    assert bridge.is_file()
    assert bridge.name == "_local_mcp_bridge.mjs"
    assert os.access(bridge, os.X_OK)


def test_resolve_stdio_command_falls_back_to_node_when_not_executable(tmp_path: Path) -> None:
    script = tmp_path / "bridge.mjs"
    script.write_text("console.log('hi');\n", encoding="utf-8")
    script.chmod(0o644)

    cmd, args = lm._resolve_stdio_command(script)
    assert Path(cmd).name.startswith("node")
    assert args == [str(script)]

    script.chmod(0o755)
    cmd2, args2 = lm._resolve_stdio_command(script)
    assert cmd2 == str(script)
    assert args2 == []


def test_pages_mcp_lazy_import_error_when_mcp_missing(monkeypatch: pytest.MonkeyPatch) -> None:
    real_import = builtins.__import__

    def _block_mcp(name: str, *args: Any, **kwargs: Any) -> Any:
        if name == "mcp" or name.startswith("mcp.") or name == "anyio" or name.startswith("anyio."):
            raise ImportError(f"blocked optional dep: {name}")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", _block_mcp)
    with ExitStack() as stack, pytest.raises(ImportError, match="pages-harness\\[mcp\\]"):
        PagesMCP(stack, origin="http://127.0.0.1:9999")


def _install_fake_mcp_modules(monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    captured: dict[str, Any] = {}

    class _FakeServerParams:
        def __init__(self, command: str, args: list[str], env: dict[str, str]) -> None:
            self.command = command
            self.args = args
            self.env = env
            captured["params"] = self

    class _FakeImpl:
        def __init__(self, name: str, version: str) -> None:
            self.name = name
            self.version = version

    class _FakeClient:
        def __init__(self, params: Any, read_timeout_seconds: float, client_info: Any) -> None:
            captured["timeout"] = read_timeout_seconds
            captured["client_info"] = client_info
            self.calls: list[tuple[str, dict[str, Any]]] = []

        async def list_tools(self, cursor: str | None = None) -> Any:
            if cursor is None:
                return SimpleNamespace(
                    tools=[
                        SimpleNamespace(
                            name="read_page",
                            description="Read a Page",
                            input_schema={
                                "type": "object",
                                "properties": {"page_id": {"type": "string"}},
                            },
                        )
                    ],
                    next_cursor="page-2",
                )
            return SimpleNamespace(
                tools=[
                    SimpleNamespace(
                        name="edit_page",
                        description="Edit a Page",
                        inputSchema={
                            "type": "object",
                            "properties": {"operations": {"type": "array"}},
                        },
                    )
                ],
                next_cursor=None,
            )

        async def call_tool(self, name: str, args: dict[str, Any]) -> Any:
            self.calls.append((name, args))
            if name == "read_page":
                return SimpleNamespace(
                    is_error=False,
                    structured_content={"page_id": "pg_1", "revision": "r1"},
                    content=[SimpleNamespace(type="image", data="AAAA", mimeType="image/webp")],
                )
            if name == "edit_page":
                return SimpleNamespace(
                    isError=False,
                    structuredContent=None,
                    content=[
                        SimpleNamespace(
                            type="text",
                            text=json.dumps(
                                {"code": "conflict", "message": "stale revision", "applied": False}
                            ),
                        )
                    ],
                )
            return SimpleNamespace(
                is_error=True,
                structured_content=None,
                content=[SimpleNamespace(type="text", text="boom")],
            )

    class _FakePortal:
        def __enter__(self) -> _FakePortal:
            return self

        def __exit__(self, *args: object) -> None:
            return None

        @contextmanager
        def wrap_async_context_manager(self, cm: Any) -> Generator[Any, None, None]:
            yield cm

        def call(self, fn: Any, *args: Any) -> Any:
            import asyncio

            return asyncio.run(fn(*args))

    fake_mcp = types.ModuleType("mcp")
    fake_mcp.Client = _FakeClient  # type: ignore[attr-defined]
    fake_mcp.Implementation = _FakeImpl  # type: ignore[attr-defined]
    fake_mcp.StdioServerParameters = _FakeServerParams  # type: ignore[attr-defined]

    fake_anyio = types.ModuleType("anyio")
    fake_anyio_ft = types.ModuleType("anyio.from_thread")
    fake_anyio_ft.start_blocking_portal = lambda: _FakePortal()  # type: ignore[attr-defined]
    fake_anyio.from_thread = fake_anyio_ft  # type: ignore[attr-defined]

    monkeypatch.setitem(sys.modules, "mcp", fake_mcp)
    monkeypatch.setitem(sys.modules, "anyio", fake_anyio)
    monkeypatch.setitem(sys.modules, "anyio.from_thread", fake_anyio_ft)
    return captured


def _clear_identity_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for var in (
        "PAGES_AGENT_NAME",
        "PAGES_AGENT",
        "PAGES_AGENT_ICON",
        "PAGES_MCP_DRIVER",
        "PAGES_DRIVER",
    ):
        monkeypatch.delenv(var, raising=False)


def test_pages_mcp_v1_session_uses_timedelta(monkeypatch: pytest.MonkeyPatch) -> None:
    _install_fake_mcp_modules(monkeypatch)
    sdk = sys.modules["mcp"]
    monkeypatch.delattr(sdk, "Client")

    class Session:
        def __init__(
            self, reader: Any, writer: Any, *, read_timeout_seconds: timedelta, client_info: Any
        ) -> None:
            assert read_timeout_seconds == timedelta(seconds=2.5)

        async def initialize(self) -> Any:
            return SimpleNamespace(instructions="v1 ready")

        async def list_tools(self, cursor: str | None = None) -> Any:
            return SimpleNamespace(tools=[])

    monkeypatch.setattr(sdk, "ClientSession", Session, raising=False)
    monkeypatch.setitem(sys.modules, "mcp.types", sdk)
    monkeypatch.setitem(
        sys.modules, "mcp.client.stdio", SimpleNamespace(stdio_client=lambda params: (None, None))
    )
    with ExitStack() as stack:
        client = PagesMCP(stack, origin="http://127.0.0.1:43210", read_timeout_seconds=2.5)
        assert client.instructions == "v1 ready"


def test_pages_mcp_client_contract_and_result_parsing(monkeypatch: pytest.MonkeyPatch) -> None:
    _clear_identity_env(monkeypatch)
    captured = _install_fake_mcp_modules(monkeypatch)

    with ExitStack() as stack:
        client = PagesMCP(stack, origin="http://127.0.0.1:43210/", read_timeout_seconds=2.5)
        assert captured["timeout"] == 2.5
        assert captured["params"].command == str(default_local_mcp_bridge())
        assert captured["params"].env["PAGES_ORIGIN"] == "http://127.0.0.1:43210"
        assert set(client.tools) == {"read_page", "edit_page"}
        assert client.tools is client.tool_schemas

        payload, is_err, imgs = client.call("read_page", {"page_id": "pg_1"})
        assert is_err is False
        assert payload == {"page_id": "pg_1", "revision": "r1"}
        assert imgs == [{"type": "image_url", "image_url": {"url": "data:image/webp;base64,AAAA"}}]

        err_payload, is_err2, imgs2 = client.call("edit_page", {"page_id": "pg_1"})
        assert is_err2 is True
        assert err_payload["code"] == "conflict"
        assert imgs2 == []

        raw_payload, is_err3, _ = client.call("unknown", {})
        assert is_err3 is True
        assert raw_payload == "boom"


def test_pages_mcp_neutral_default_identity_and_overrides(monkeypatch: pytest.MonkeyPatch) -> None:
    _clear_identity_env(monkeypatch)
    captured = _install_fake_mcp_modules(monkeypatch)

    # 1. Neutral defaults with zero Bench/pages-harness leaks
    with ExitStack() as stack:
        client = PagesMCP(stack, origin="http://127.0.0.1:43210")
        env = captured["params"].env
        client_info = captured["client_info"]

        assert client.agent_name == "Pageling"
        assert client.driver == "Pages MCP"
        assert client.client_name == "Pages MCP"
        assert env["PAGES_AGENT_NAME"] == "Pageling"
        assert env["PAGES_AGENT"] == "Pageling"
        assert env["PAGES_MCP_DRIVER"] == "Pages MCP"
        assert env["PAGES_DRIVER"] == "Pages MCP"
        assert client_info.name == "Pages MCP"

        for val in (
            client.agent_name,
            client.driver,
            client.client_name,
            client_info.name,
            env["PAGES_AGENT_NAME"],
            env["PAGES_AGENT"],
            env["PAGES_MCP_DRIVER"],
            env["PAGES_DRIVER"],
        ):
            lowered = val.lower()
            assert "bench" not in lowered
            assert "pages-harness" not in lowered

    # 2. Environment variable overrides
    monkeypatch.setenv("PAGES_AGENT_NAME", "Editorial Assistant")
    monkeypatch.setenv("PAGES_MCP_DRIVER", "Quill Client")
    with ExitStack() as stack:
        client_env = PagesMCP(stack, origin="http://127.0.0.1:43210")
        env = captured["params"].env
        assert client_env.agent_name == "Editorial Assistant"
        assert client_env.driver == "Quill Client"
        assert client_env.client_name == "Quill Client"
        assert captured["client_info"].name == "Quill Client"
        assert env["PAGES_AGENT_NAME"] == "Editorial Assistant"
        assert env["PAGES_AGENT"] == "Editorial Assistant"
        assert env["PAGES_MCP_DRIVER"] == "Quill Client"
        assert env["PAGES_DRIVER"] == "Quill Client"

    # 3. Explicit agent_name/driver/client_name kwargs beat env vars
    with ExitStack() as stack:
        client_kw = PagesMCP(
            stack,
            origin="http://127.0.0.1:43210",
            agent_name="Researcher",
            driver="Desktop MCP",
            client_name="Desktop Client",
        )
        env = captured["params"].env
        assert client_kw.agent_name == "Researcher"
        assert client_kw.driver == "Desktop MCP"
        assert client_kw.client_name == "Desktop Client"
        assert captured["client_info"].name == "Desktop Client"
        assert env["PAGES_AGENT_NAME"] == "Researcher"
        assert env["PAGES_AGENT"] == "Researcher"
        assert env["PAGES_MCP_DRIVER"] == "Desktop MCP"
        assert env["PAGES_DRIVER"] == "Desktop MCP"

    # 4. Legacy agent= kwarg remains supported and agent_name= takes precedence
    _clear_identity_env(monkeypatch)
    with ExitStack() as stack:
        client_legacy = PagesMCP(stack, origin="http://127.0.0.1:43210", agent="Legacy Bot")
        assert client_legacy.agent_name == "Legacy Bot"
        assert captured["params"].env["PAGES_AGENT_NAME"] == "Legacy Bot"
    with ExitStack() as stack:
        client_prec = PagesMCP(
            stack, origin="http://127.0.0.1:43210", agent_name="Primary Bot", agent="Legacy Bot"
        )
        assert client_prec.agent_name == "Primary Bot"

    # 5. extra_env overrides propagate cleanly to both env and client_info
    with ExitStack() as stack:
        client_extra = PagesMCP(
            stack,
            origin="http://127.0.0.1:43210",
            extra_env={"PAGES_AGENT_NAME": "Extra Agent", "PAGES_MCP_DRIVER": "Extra Driver"},
        )
        assert client_extra.agent_name == "Extra Agent"
        assert client_extra.driver == "Extra Driver"
        assert captured["client_info"].name == "Extra Driver"


def _write_stub_mcp_sdk(root: Path) -> Path:
    root_pkg = root / "package.json"
    root_pkg.write_text(
        json.dumps({"name": "stub-mcp-sdk-host", "private": True}), encoding="utf-8"
    )
    sdk_dir = root / "node_modules" / "@modelcontextprotocol" / "sdk"
    (sdk_dir / "client").mkdir(parents=True)
    (sdk_dir / "server").mkdir(parents=True)
    (sdk_dir / "package.json").write_text(
        json.dumps({"name": "@modelcontextprotocol/sdk", "type": "module"}),
        encoding="utf-8",
    )
    (sdk_dir / "client" / "index.js").write_text(
        """
export class Client {
  constructor(info) {
    this.info = info;
    globalThis.__capturedClientInfo = info;
  }
  async connect(transport) {
    await transport.probe();
  }
  getServerCapabilities() { return {}; }
  getInstructions() { return ''; }
  async close() {}
}
""".lstrip(),
        encoding="utf-8",
    )
    (sdk_dir / "client" / "streamableHttp.js").write_text(
        """
export class StreamableHTTPClientTransport {
  constructor(url, opts) {
    this.url = url;
    this.fetch = opts.fetch;
  }
  async probe() {
    const resp = await this.fetch(this.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ probe: true }),
    });
    await resp.text();
  }
}
""".lstrip(),
        encoding="utf-8",
    )
    (sdk_dir / "server" / "index.js").write_text(
        """
export class Server {
  constructor(info, opts) {
    this.info = info;
    this.opts = opts;
  }
  setRequestHandler() {}
  async connect() {
    process.stdout.write(JSON.stringify({
      clientInfo: globalThis.__capturedClientInfo,
      serverInfo: this.info,
    }) + '\\n');
    process.exit(0);
  }
}
""".lstrip(),
        encoding="utf-8",
    )
    (sdk_dir / "server" / "stdio.js").write_text(
        "export class StdioServerTransport {}\n", encoding="utf-8"
    )
    (sdk_dir / "types.js").write_text("export default {};\n", encoding="utf-8")
    return root_pkg


def _write_stub_mcp_v2_packages(root: Path) -> Path:
    root.mkdir(parents=True, exist_ok=True)
    root_pkg = root / "package.json"
    root_pkg.write_text(json.dumps({"name": "stub-mcp-v2-host", "private": True}), encoding="utf-8")
    client_dir = root / "node_modules" / "@modelcontextprotocol" / "client"
    server_dir = root / "node_modules" / "@modelcontextprotocol" / "server"
    client_dir.mkdir(parents=True)
    server_dir.mkdir(parents=True)
    (client_dir / "package.json").write_text(
        json.dumps(
            {
                "name": "@modelcontextprotocol/client",
                "type": "module",
                "exports": {".": "./index.js"},
            }
        ),
        encoding="utf-8",
    )
    (client_dir / "index.js").write_text(
        """
export class Client {
  constructor(info) {
    this.info = info;
    globalThis.__capturedClientInfo = info;
  }
  async connect(transport) {
    await transport.probe();
  }
  getServerCapabilities() { return { tools: {}, resources: {}, prompts: {} }; }
  getInstructions() { return 'v2 instructions'; }
  async request(message, opts) {
    return { proxiedMethod: message.method, timeout: opts?.timeout };
  }
  async close() {}
}
export class StreamableHTTPClientTransport {
  constructor(url, opts) {
    this.url = url;
    this.fetch = opts.fetch;
  }
  async probe() {
    const resp = await this.fetch(this.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ probe: 'v2' }),
    });
    await resp.text();
  }
}
""".lstrip(),
        encoding="utf-8",
    )
    (server_dir / "package.json").write_text(
        json.dumps(
            {
                "name": "@modelcontextprotocol/server",
                "type": "module",
                "exports": {".": "./index.js", "./stdio": "./stdio.js"},
            }
        ),
        encoding="utf-8",
    )
    (server_dir / "index.js").write_text(
        """
export class Server {
  constructor(info, opts) {
    this.info = info;
    this.opts = opts;
    this.handlers = {};
  }
  setRequestHandler(method, handler) {
    this.handlers[method] = handler;
  }
  async connect() {
    const listRes = await this.handlers['tools/list']({ method: 'tools/list', params: {} });
    const tplRes = await this.handlers['resources/templates/list']({
      method: 'resources/templates/list',
      params: {},
    });
    const promptRes = await this.handlers['prompts/get']({ method: 'prompts/get', params: {} });
    process.stdout.write(JSON.stringify({
      mode: 'v2',
      methods: Object.keys(this.handlers),
      instructions: this.opts?.instructions,
      listRes,
      tplRes,
      promptRes,
      clientInfo: globalThis.__capturedClientInfo,
    }) + '\\n');
    process.exit(0);
  }
}
""".lstrip(),
        encoding="utf-8",
    )
    (server_dir / "stdio.js").write_text("export class StdioServerTransport {}\n", encoding="utf-8")
    return root_pkg


def test_local_mcp_bridge_neutral_identity_and_env_overrides(tmp_path: Path) -> None:
    bridge = default_local_mcp_bridge()
    source = bridge.read_text(encoding="utf-8")
    lowered_source = source.lower()
    assert "local bench" not in lowered_source
    assert "pages-local-bench" not in lowered_source
    assert "pages-harness" not in lowered_source
    assert "bench" not in lowered_source

    node_bin = shutil.which("node")
    if not node_bin:
        pytest.skip("node not installed")

    sdk_pkg = _write_stub_mcp_sdk(tmp_path)
    mcp_headers_seen: list[dict[str, str]] = []
    oauth_state: dict[str, str] = {}

    class _BridgeAuthStub(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path == "/api/auth/login":
                self.send_response(200)
                self.send_header("Set-Cookie", "session=ok; Path=/")
                self.send_header("Content-Type", "text/plain")
                self.end_headers()
                self.wfile.write(b"ok")
                return
            if parsed.path == "/oauth/authorize":
                qs = urllib.parse.parse_qs(parsed.query)
                oauth_state["state"] = (qs.get("state") or [""])[0]
                html_body = (
                    b'<form><input name="consent_id" value="cid_1">'
                    b'<input name="csrf_token" value="csrf_1"></form>'
                )
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(html_body)))
                self.end_headers()
                self.wfile.write(html_body)
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self) -> None:  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            length = int(self.headers.get("Content-Length", "0"))
            if length > 0:
                self.rfile.read(length)
            if parsed.path == "/oauth/authorize":
                st = oauth_state.get("state", "")
                self.send_response(302)
                self.send_header("Location", f"/oauth/test/callback?code=code_1&state={st}")
                self.end_headers()
                return
            if parsed.path == "/oauth/token":
                body = json.dumps({"access_token": "tok_1", "refresh_token": "ref_1"}).encode(
                    "utf-8"
                )
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if parsed.path == "/mcp":
                mcp_headers_seen.append({k.lower(): v for k, v in self.headers.items()})
                body = b'{"ok":true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), _BridgeAuthStub)
    port = int(server.server_address[1])
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        base_env = {
            k: v
            for k, v in os.environ.items()
            if k not in {"PAGES_AGENT_NAME", "PAGES_AGENT", "PAGES_MCP_DRIVER", "PAGES_DRIVER"}
        }
        base_env["PAGES_ORIGIN"] = f"http://127.0.0.1:{port}"
        base_env["PAGES_SDK_PACKAGE"] = str(sdk_pkg)

        # 1. Default invocation -> Pageling / Pages MCP, zero Bench/harness leaks
        proc_default = subprocess.run(
            [node_bin, str(bridge)],
            env=base_env,
            capture_output=True,
            text=True,
            check=True,
            timeout=15,
        )
        info_default = json.loads(proc_default.stdout.strip())
        assert info_default["clientInfo"] == {"name": "Pageling", "version": "1.0.0"}
        assert info_default["serverInfo"] == {"name": "pages-mcp", "version": "1.0.0"}
        assert mcp_headers_seen[-1]["x-pages-agent"] == "Pageling"
        assert mcp_headers_seen[-1]["x-pages-driver"] == "Pages MCP"

        # 2. PAGES_AGENT_NAME + PAGES_MCP_DRIVER override defaults and legacy vars
        custom_env = dict(base_env)
        custom_env["PAGES_AGENT_NAME"] = "Custom Reviewer"
        custom_env["PAGES_AGENT"] = "Ignored Legacy Agent"
        custom_env["PAGES_MCP_DRIVER"] = "Custom MCP"
        custom_env["PAGES_DRIVER"] = "Ignored Legacy Driver"
        proc_custom = subprocess.run(
            [node_bin, str(bridge)],
            env=custom_env,
            capture_output=True,
            text=True,
            check=True,
            timeout=15,
        )
        info_custom = json.loads(proc_custom.stdout.strip())
        assert info_custom["clientInfo"] == {"name": "Custom Reviewer", "version": "1.0.0"}
        assert mcp_headers_seen[-1]["x-pages-agent"] == "Custom Reviewer"
        assert mcp_headers_seen[-1]["x-pages-driver"] == "Custom MCP"

        # 3. MCP v2 (@modelcontextprotocol/client + @modelcontextprotocol/server)
        #    via relative PAGES_SDK_PACKAGE
        _write_stub_mcp_v2_packages(tmp_path / "v2")
        v2_env = dict(base_env)
        v2_env["PAGES_SDK_PACKAGE"] = "v2/package.json"
        proc_v2 = subprocess.run(
            [node_bin, str(bridge)],
            cwd=tmp_path,
            env=v2_env,
            capture_output=True,
            text=True,
            check=True,
            timeout=15,
        )
        info_v2 = json.loads(proc_v2.stdout.strip().splitlines()[-1])
        assert info_v2["mode"] == "v2"
        assert set(info_v2["methods"]) == {
            "tools/list",
            "tools/call",
            "resources/list",
            "resources/read",
            "resources/templates/list",
            "prompts/list",
            "prompts/get",
        }
        assert info_v2["instructions"] == "v2 instructions"
        assert info_v2["listRes"] == {"proxiedMethod": "tools/list", "timeout": 120000}
        assert info_v2["tplRes"] == {"proxiedMethod": "resources/templates/list", "timeout": 120000}
        assert info_v2["promptRes"] == {"proxiedMethod": "prompts/get", "timeout": 120000}

        # 4. Broken explicit PAGES_SDK_PACKAGE fails loudly (never silently switches checkouts)
        bad_env = dict(base_env)
        bad_env["PAGES_SDK_PACKAGE"] = str(tmp_path / "missing-package.json")
        proc_bad = subprocess.run(
            [node_bin, str(bridge)],
            env=bad_env,
            capture_output=True,
            text=True,
            check=False,
            timeout=15,
        )
        assert proc_bad.returncode != 0
        assert "PAGES_SDK_PACKAGE" in proc_bad.stderr
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5.0)


def test_oauth_streamable_http_and_sandbox_neutral_defaults(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _clear_identity_env(monkeypatch)

    # 1. OAuth DCR client_name defaults to Pages MCP and respects PAGES_MCP_DRIVER
    seen_dcr_payloads: list[dict[str, Any]] = []

    class _FakeResp:
        def __init__(self, body: dict[str, Any]) -> None:
            self._raw = json.dumps(body).encode("utf-8")
            self.headers = {"Content-Type": "application/json", "Mcp-Session-Id": "s1"}

        def read(self) -> bytes:
            return self._raw

        def __enter__(self) -> _FakeResp:
            return self

        def __exit__(self, *args: object) -> None:
            return None

    def _fake_dcr(req: Any, timeout: float = 15.0) -> _FakeResp:
        del timeout
        seen_dcr_payloads.append(json.loads(req.data.decode("utf-8")))
        return _FakeResp({"client_id": "cid_neutral"})

    monkeypatch.setattr("urllib.request.urlopen", _fake_dcr)
    meta = OAuthMetadata(
        origin="https://draft.quill.pub",
        resource="https://draft.quill.pub/mcp",
        issuer="https://draft.quill.pub",
        authorization_endpoint="https://draft.quill.pub/oauth/authorize",
        token_endpoint="https://draft.quill.pub/oauth/token",
        registration_endpoint="https://draft.quill.pub/oauth/register",
    )
    register_oauth_client(meta, "http://127.0.0.1:19877/callback")
    assert seen_dcr_payloads[-1]["client_name"] == "Pages MCP"

    monkeypatch.setenv("PAGES_MCP_DRIVER", "Quill Desktop")
    register_oauth_client(meta, "http://127.0.0.1:19877/callback")
    assert seen_dcr_payloads[-1]["client_name"] == "Quill Desktop"

    # 2. StreamableHttpPagesMCP driver defaults to Pages MCP (no pages-harness leak)
    _clear_identity_env(monkeypatch)
    seen_mcp_headers: list[dict[str, str]] = []

    def _fake_streamable(req: Any, timeout: float = 60.0) -> _FakeResp:
        del timeout
        seen_mcp_headers.append({k.lower(): v for k, v in req.header_items()})
        body = json.loads(req.data.decode("utf-8"))
        if body["method"] == "initialize":
            return _FakeResp({"jsonrpc": "2.0", "id": body["id"], "result": {}})
        if body["method"] == "notifications/initialized":
            return _FakeResp({})
        return _FakeResp({"jsonrpc": "2.0", "id": body["id"], "result": {"tools": []}})

    monkeypatch.setattr("urllib.request.urlopen", _fake_streamable)
    StreamableHttpPagesMCP("https://draft.quill.pub/mcp", "tok_test")
    assert seen_mcp_headers[0]["x-pages-driver"] == "Pages MCP"
    assert "pages-harness" not in seen_mcp_headers[0]["x-pages-driver"].lower()

    # 3. create_sandbox_project uses neutral default title
    seen_project_args: list[dict[str, Any]] = []

    class _StubProjectMCP:
        def call(
            self, name: str, args: dict[str, Any]
        ) -> tuple[dict[str, Any], bool, list[dict[str, Any]]]:
            assert name == "manage_project"
            seen_project_args.append(args)
            return {"project_id": "prj_1"}, False, []

    assert create_sandbox_project(_StubProjectMCP()) == "prj_1"
    default_title = seen_project_args[0]["title"]
    assert default_title == "Workspace"
    assert "eval" not in default_title.lower()
    assert "bench" not in default_title.lower()


def test_view_check_cache_key_varies_by_origin_dist_and_receipt(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    dist_a = tmp_path / "dist-a"
    dist_b = tmp_path / "dist-b"
    dist_a.mkdir()
    dist_b.mkdir()
    receipt_a = dist_a / "build-receipt.json"
    receipt_a.write_text('{"sha":"aaa111"}\n', encoding="utf-8")

    monkeypatch.setenv("PAGES_DIST_DIR", str(dist_a))
    k_origin1 = vc._check_view_cache_key("http://127.0.0.1:10001")
    k_origin2 = vc._check_view_cache_key("http://127.0.0.1:10002")
    assert k_origin1 != k_origin2
    # Trailing slash normalization produces identical key
    assert k_origin1 == vc._check_view_cache_key("http://127.0.0.1:10001/")

    # Changing PAGES_DIST_DIR changes the key
    monkeypatch.setenv("PAGES_DIST_DIR", str(dist_b))
    k_dist_b = vc._check_view_cache_key("http://127.0.0.1:10001")
    assert k_dist_b != k_origin1

    # Changing build-receipt.json inside the same PAGES_DIST_DIR changes the key
    monkeypatch.setenv("PAGES_DIST_DIR", str(dist_a))
    receipt_a.write_text('{"sha":"bbb222"}\n', encoding="utf-8")
    k_receipt_v2 = vc._check_view_cache_key("http://127.0.0.1:10001")
    assert k_receipt_v2 != k_origin1


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_sync_check_view_atomic_and_run_check_view_json(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    cache_dir = tmp_path / "cache"
    dist_dir = tmp_path / "dist"
    dist_dir.mkdir()
    receipt = dist_dir / "build-receipt.json"
    receipt.write_text('{"build":"v1"}\n', encoding="utf-8")
    monkeypatch.setenv("PAGES_DIST_DIR", str(dist_dir))
    _reset_view_check_state(monkeypatch, cache_dir)

    stub_checker_js = """
import fs from 'node:fs';
const args = process.argv.slice(2);
const entryPath = args[0];
const code = fs.readFileSync(entryPath, 'utf8');
const hasAnywidget = args.includes('--anywidget');
const dataArgs = [];
const importArgs = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--data') dataArgs.push(args[i + 1]);
  if (args[i] === '--import') importArgs.push(args[i + 1]);
}
const ok = !code.includes('BAD_VIEW');
const out = {
  ok,
  errors: ok ? [] : ['found BAD_VIEW marker'],
  warnings: [],
  anywidget: hasAnywidget,
  dataCount: dataArgs.length,
  importCount: importArgs.length,
};
process.stdout.write(JSON.stringify(out));
""".lstrip().encode("utf-8")

    routes = {
        "/llms/check-view.mjs": (200, "text/javascript; charset=utf-8", stub_checker_js),
    }
    with _stub_http_server(routes) as (origin, hits):
        synced = sync_check_view_from_server(origin)
        assert synced.is_file()
        assert synced.parent == cache_dir
        assert hits == ["/llms/check-view.mjs"]
        # Atomic swap leaves no temp files behind
        assert [p.name for p in cache_dir.iterdir()] == [synced.name]

        # Cached follow-up via origin=None reuses active synced script without HTTP
        again = ensure_check_view()
        assert again == synced
        assert len(hits) == 1

        # force=True re-fetches cleanly
        refreshed = sync_check_view_from_server(origin, force=True)
        assert refreshed == synced
        assert len(hits) == 2

        # run_check_view executes synced script and parses JSON report (str + bytes data + imports)
        res_ok = run_check_view(
            "export function render({ el }) { el.textContent = 'ok'; }",
            data_files={
                "metrics": ("k,v\na,1\n", "text/csv"),
                "raw_pq": (b"PAR1stub", "application/vnd.apache.parquet"),
            },
            import_files={"helpers": "export const x = 1;"},
            anywidget=True,
        )
        assert res_ok == {
            "ok": True,
            "errors": [],
            "warnings": [],
            "anywidget": True,
            "dataCount": 2,
            "importCount": 1,
        }

        res_bad = run_check_view("export function render() { return BAD_VIEW; }")
        assert res_bad["ok"] is False
        assert res_bad["errors"] == ["found BAD_VIEW marker"]

        # Updating build-receipt.json invalidates active cache and produces a new key
        receipt.write_text('{"build":"v2"}\n', encoding="utf-8")
        synced_v2 = sync_check_view_from_server(origin)
        assert synced_v2 != synced
        assert synced_v2.is_file()
        assert len(hits) == 3


def test_llms_override_dir_precedence_traversal_and_http_fallback(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(tl, "_LLMS_INDEX_CACHE", {})

    override_dir = tmp_path / "llms-overrides"
    override_dir.mkdir()
    (override_dir / "llms.txt").write_text("# Local Override Index\n", encoding="utf-8")
    (override_dir / "views.txt").write_text(
        "# Local Views Guide\n" + ("x" * 1200), encoding="utf-8"
    )

    secret_file = tmp_path / "secret.txt"
    secret_file.write_text("TOP_SECRET", encoding="utf-8")
    escape_link = override_dir / "escape.txt"
    escape_link.symlink_to(secret_file)

    routes = {
        "/llms.txt": (200, "text/plain; charset=utf-8", b"# Live HTTP Index\n"),
        "/llms/views.txt": (200, "text/plain; charset=utf-8", b"# Live HTTP Views\n"),
        "/llms/editing.txt": (200, "text/plain; charset=utf-8", b"# Live HTTP Editing Guide\n"),
    }
    with _stub_http_server(routes) as (origin, hits):
        # 1. fetch_pages_llms_index serves local llms.txt without hitting HTTP
        assert (
            fetch_pages_llms_index(origin, llms_override_dir=override_dir)
            == "# Local Override Index\n"
        )
        assert hits == []

        # 2. read_pages_docs serves /llms.txt and /llms/views.txt from disk
        #    (relative & absolute URLs)
        assert (
            read_pages_docs(origin, "/llms.txt", llms_override_dir=override_dir)
            == "# Local Override Index\n"
        )
        assert (
            read_pages_docs(origin, None, llms_override_dir=override_dir)
            == "# Local Override Index\n"
        )
        views_chunk = read_pages_docs(
            origin,
            f"{origin}/llms/views.txt",
            offset=0,
            max_chars=1000,
            llms_override_dir=override_dir,
        )
        assert views_chunk.startswith("# Local Views Guide\n")
        assert "[truncated; total_chars=" in views_chunk
        assert hits == []

        # 3. Missing local guide falls back cleanly to live HTTP
        editing = read_pages_docs(origin, "/llms/editing.txt", llms_override_dir=override_dir)
        assert editing == "# Live HTTP Editing Guide\n"
        assert hits == ["/llms/editing.txt"]

        # 4. Path traversal and symlink escape are blocked without leaking
        #    secret_file or calling HTTP
        for bad_url in (
            "/llms/../secret.txt",
            f"{origin}/llms/../secret.txt",
            "/llms/../../etc/passwd",
            "/llms/%2e%2e/secret.txt",
            "/llms/..%2fsecret.txt",
            "/llms/escape.txt",
            "https://evil.example/llms/views.txt",
        ):
            res = read_pages_docs(origin, bad_url, llms_override_dir=override_dir)
            assert res.startswith("Error:"), f"expected Error for {bad_url!r}, got {res!r}"
            assert "TOP_SECRET" not in res
        assert hits == ["/llms/editing.txt"]

        # 5. PagesToolDispatcher forwards llms_override_dir cleanly
        class _StubMCP:
            def call(
                self, name: str, args: dict[str, Any]
            ) -> tuple[dict[str, Any], bool, list[dict[str, Any]]]:
                return {}, False, []

        dispatcher = PagesToolDispatcher(
            mcp=_StubMCP(),
            origin=origin,
            project_id="prj_1",
            allowed_pages={"pg_1"},
            llms_override_dir=override_dir,
        )
        d1, e1, _ = dispatcher.dispatch("read_pages_docs", {"url": "/llms.txt"})
        assert e1 is False
        assert d1 == "# Local Override Index\n"

        d2, e2, _ = dispatcher.dispatch("read_pages_docs", {"url": "/llms/editing.txt"})
        assert e2 is False
        assert d2 == "# Live HTTP Editing Guide\n"

        d3, e3, _ = dispatcher.dispatch("read_pages_docs", {"url": "/llms/../secret.txt"})
        assert e3 is True
        assert d3.startswith("Error:")

        # 6. Empty override dir falls back to live HTTP for fetch_pages_llms_index
        empty_dir = tmp_path / "empty-overrides"
        empty_dir.mkdir()
        assert fetch_pages_llms_index(origin, llms_override_dir=empty_dir) == "# Live HTTP Index\n"
        assert "/llms.txt" in hits


def test_agent_icon_header_resolution_and_overrides(monkeypatch: pytest.MonkeyPatch) -> None:
    from pages_harness import DEFAULT_AGENT_ICON, StreamableHttpPagesMCP
    from pages_harness.local_mcp import _resolve_agent_icon

    _clear_identity_env(monkeypatch)
    assert DEFAULT_AGENT_ICON == "feather"
    assert _resolve_agent_icon(env={}) == "feather"
    assert _resolve_agent_icon(env={"PAGES_AGENT_ICON": "graduation-cap"}) == "graduation-cap"
    assert (
        _resolve_agent_icon(agent_icon="mic", env={"PAGES_AGENT_ICON": "graduation-cap"}) == "mic"
    )
    assert _resolve_agent_icon(agent_icon="", env={"PAGES_AGENT_ICON": "graduation-cap"}) == ""

    seen_headers: list[dict[str, str]] = []
    seen_bodies: list[dict[str, Any]] = []

    class _FakeResp:
        def __init__(self, body: bytes) -> None:
            self._body = body
            self.headers = {"Content-Type": "application/json", "Mcp-Session-Id": "sid-1"}

        def read(self) -> bytes:
            return self._body

        def __enter__(self) -> _FakeResp:
            return self

        def __exit__(self, *args: object) -> bool:
            return False

    def fake_urlopen(req: urllib.request.Request, timeout: float = 60.0) -> _FakeResp:
        del timeout
        seen_headers.append({k.lower(): v for k, v in req.header_items()})
        raw = req.data or b"{}"
        body = json.loads(raw.decode("utf-8") if isinstance(raw, bytes) else str(raw))
        seen_bodies.append(body)
        if body["method"] == "notifications/initialized":
            return _FakeResp(b"")
        return _FakeResp(
            json.dumps({"jsonrpc": "2.0", "id": body["id"], "result": {"tools": []}}).encode(
                "utf-8"
            )
        )

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)

    StreamableHttpPagesMCP("https://draft.quill.pub/mcp", "tok-1")
    assert seen_headers[0].get("x-pages-agent") == "Pageling"
    assert seen_headers[0].get("x-pages-agent-icon") == "feather"
    assert seen_bodies[0]["params"]["clientInfo"]["name"] == "Pages MCP"

    seen_headers.clear()
    seen_bodies.clear()
    StreamableHttpPagesMCP(
        "https://draft.quill.pub/mcp",
        "tok-1",
        agent="Voice Chat",
        agent_icon="audio-lines",
        client_name="Voice Client",
    )
    assert seen_headers[0].get("x-pages-agent") == "Voice Chat"
    assert seen_headers[0].get("x-pages-agent-icon") == "audio-lines"
    assert seen_bodies[0]["params"]["clientInfo"]["name"] == "Voice Client"

    seen_headers.clear()
    StreamableHttpPagesMCP("https://draft.quill.pub/mcp", "tok-1", agent_icon="")
    assert "x-pages-agent-icon" not in seen_headers[0]


def test_streamable_http_mcp_parity_instructions_pagination_and_images(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import email.message
    import io
    import threading
    import urllib.error

    from pages_harness import StreamableHttpPagesMCP as ExportedHTTPMCP
    from pages_harness.http_mcp import StreamableHttpPagesMCP

    assert ExportedHTTPMCP is StreamableHttpPagesMCP
    _clear_identity_env(monkeypatch)

    class _FakeResp:
        def __init__(
            self,
            payload: dict[str, Any] | bytes,
            *,
            ctype: str = "application/json",
            sid: str = "sid-parity",
        ) -> None:
            self._buf = io.BytesIO(
                payload if isinstance(payload, bytes) else json.dumps(payload).encode("utf-8")
            )
            self.headers = {"Content-Type": ctype, "Mcp-Session-Id": sid}

        def read(self) -> bytes:
            return self._buf.read()

        def readline(self) -> bytes:
            return self._buf.readline()

        def __enter__(self) -> _FakeResp:
            return self

        def __exit__(self, *args: object) -> bool:
            return False

    list_cursors: list[str | None] = []
    methods_seen: list[str] = []

    def fake_urlopen(req: urllib.request.Request, timeout: float = 60.0) -> _FakeResp:
        del timeout
        raw = req.data or b"{}"
        body = json.loads(raw.decode("utf-8") if isinstance(raw, bytes) else str(raw))
        method = body["method"]
        methods_seen.append(method)
        params = body.get("params") or {}
        if method == "initialize":
            return _FakeResp(
                {
                    "jsonrpc": "2.0",
                    "id": body["id"],
                    "result": {
                        "protocolVersion": "2025-03-26",
                        "instructions": "Use edit_page with nonces.",
                    },
                }
            )
        if method == "notifications/initialized":
            assert "id" not in body
            return _FakeResp(b"")
        if method == "tools/list":
            cur = params.get("cursor")
            list_cursors.append(cur)
            if cur is None:
                return _FakeResp(
                    {
                        "jsonrpc": "2.0",
                        "id": body["id"],
                        "result": {
                            "tools": [
                                {
                                    "name": "read_page",
                                    "description": "Read",
                                    "inputSchema": {"type": "object"},
                                },
                                {
                                    "name": "delete_page",
                                    "description": "Delete",
                                    "inputSchema": {"type": "object"},
                                },
                            ],
                            "next_cursor": "page-2",
                        },
                    }
                )
            return _FakeResp(
                {
                    "jsonrpc": "2.0",
                    "id": body["id"],
                    "result": {
                        "tools": [
                            {
                                "name": "edit_page",
                                "description": "Edit",
                                "inputSchema": {"type": "object"},
                            }
                        ],
                    },
                }
            )
        if method == "tools/call":
            tname = params["name"]
            if tname == "read_page":
                # Multi-line SSE event with a trailing notification that must not
                # overwrite the matched response
                resp_lines = json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "id": body["id"],
                        "result": {
                            "content": [
                                {
                                    "type": "text",
                                    "text": json.dumps({"page_id": "p1", "revision": "r3"}),
                                },
                                {"type": "image", "data": "iVBORw0KGgo=", "mimeType": "image/png"},
                            ],
                        },
                    },
                    indent=2,
                ).splitlines()
                multiline_data = "\n".join(f"data: {ln}" for ln in resp_lines)
                sse = (
                    "event: message\n"
                    'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n'
                    f"event: message\n{multiline_data}\n\n"
                    "event: message\n"
                    'data: {"jsonrpc":"2.0","method":"notifications/message","params":{}}\n\n'
                ).encode()
                return _FakeResp(sse, ctype="text/event-stream")
            if tname == "image_only":
                return _FakeResp(
                    {
                        "jsonrpc": "2.0",
                        "id": body["id"],
                        "result": {
                            "content": [{"type": "image", "data": "AAAA", "mimeType": "image/png"}]
                        },
                    }
                )
            if tname == "applied_ok":
                return _FakeResp(
                    {
                        "jsonrpc": "2.0",
                        "id": body["id"],
                        "result": {
                            "structuredContent": {
                                "code": "rebased",
                                "message": "ok",
                                "applied": True,
                            }
                        },
                    }
                )
            if tname == "explicit_err":
                return _FakeResp(
                    {
                        "jsonrpc": "2.0",
                        "id": body["id"],
                        "result": {
                            "isError": True,
                            "content": [{"type": "text", "text": "denied"}],
                        },
                    }
                )
            if tname == "sse_missing_id":
                sse_only_notif = (
                    b'data: {"jsonrpc":"2.0","method":"notifications/message","params":{}}\n\n'
                )
                return _FakeResp(sse_only_notif, ctype="text/event-stream")
            return _FakeResp(
                {
                    "jsonrpc": "2.0",
                    "id": body["id"],
                    "result": {
                        "structuredContent": {
                            "code": "revision_conflict",
                            "message": "stale rev",
                            "applied": False,
                        },
                    },
                }
            )
        raise AssertionError(f"unexpected method {method}")

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)

    mcp = StreamableHttpPagesMCP(
        "https://pages.kiloapps.io/mcp",
        "tok-1",
        exposed_tools=("read_page", "edit_page"),
    )
    assert methods_seen[:3] == ["initialize", "notifications/initialized", "tools/list"]
    assert mcp.instructions == "Use edit_page with nonces."
    assert list_cursors == [None, "page-2"]
    assert set(mcp.tool_schemas) == {"read_page", "edit_page"}
    assert mcp.tools is mcp.tool_schemas

    # Multi-line SSE + trailing notification + mixed text/image
    payload, is_err, images = mcp.call("read_page")
    assert not is_err
    assert payload == {"page_id": "p1", "revision": "r3"}
    assert images == [
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,iVBORw0KGgo="}}
    ]

    # Image-only result matches PagesMCP: empty string payload (no base64 duplication) + image block
    img_payload, img_err, img_blocks = mcp.call("image_only")
    assert not img_err and img_payload == ""
    assert img_blocks == [{"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}}]

    # applied=True with code+message is NOT an error; explicit isError=True IS an error;
    # SSE without response id fails
    ok_payload, ok_err, _ = mcp.call("applied_ok")
    assert not ok_err and ok_payload["applied"] is True
    _, exp_err, _ = mcp.call("explicit_err")
    assert exp_err is True
    miss_payload, miss_err, _ = mcp.call("sse_missing_id")
    assert miss_err is True and "without a JSON-RPC response" in miss_payload["error"]

    err_payload, err_flag, err_imgs = mcp.call("edit_page", {"page_id": "p1"})
    assert err_flag is True
    assert err_payload["code"] == "revision_conflict"
    assert err_imgs == []

    # Cycle detection (A -> B -> A) and non-string cursor rejection
    def fake_cycle(req: urllib.request.Request, timeout: float = 60.0) -> _FakeResp:
        del timeout
        body = json.loads((req.data or b"{}").decode("utf-8"))
        m = body["method"]
        if m == "initialize":
            return _FakeResp({"jsonrpc": "2.0", "id": body["id"], "result": {}})
        if m == "notifications/initialized":
            return _FakeResp(b"")
        cur = (body.get("params") or {}).get("cursor")
        nxt = "A" if cur is None else ("B" if cur == "A" else "A")
        return _FakeResp(
            {"jsonrpc": "2.0", "id": body["id"], "result": {"tools": [], "nextCursor": nxt}}
        )

    monkeypatch.setattr(urllib.request, "urlopen", fake_cycle)
    with pytest.raises(RuntimeError, match="cursor cycle"):
        StreamableHttpPagesMCP("https://pages.kiloapps.io/mcp", "tok-1")

    def fake_init_err(req: urllib.request.Request, timeout: float = 60.0) -> _FakeResp:
        del timeout
        body = json.loads((req.data or b"{}").decode("utf-8"))
        return _FakeResp(
            {"jsonrpc": "2.0", "id": body["id"], "error": {"code": -32600, "message": "bad init"}}
        )

    monkeypatch.setattr(urllib.request, "urlopen", fake_init_err)
    with pytest.raises(RuntimeError, match="MCP initialize failed"):
        StreamableHttpPagesMCP("https://pages.kiloapps.io/mcp", "tok-1")

    # HTTP 404 expired session recovers by re-handshaking WITHOUT calling refresh_token_fn,
    # and concurrent 401 refresh serializes to a single refresh with updated instructions.
    state: dict[str, Any] = {
        "sid_seq": 0,
        "refreshes": 0,
        "token": "tok-old",
        "force_404": True,
    }
    barrier = threading.Barrier(2)

    def fake_recovery(req: urllib.request.Request, timeout: float = 60.0) -> _FakeResp:
        del timeout
        body = json.loads((req.data or b"{}").decode("utf-8"))
        m = body["method"]
        auth = req.headers.get("Authorization", "")
        if m == "initialize":
            state["sid_seq"] += 1
            sid = f"sid-{state['sid_seq']}"
            return _FakeResp(
                {"jsonrpc": "2.0", "id": body["id"], "result": {"instructions": f"instr-{sid}"}},
                sid=sid,
            )
        if m == "notifications/initialized":
            return _FakeResp(b"", sid=f"sid-{state['sid_seq']}")
        if m == "tools/list":
            return _FakeResp(
                {"jsonrpc": "2.0", "id": body["id"], "result": {"tools": []}},
                sid=f"sid-{state['sid_seq']}",
            )
        if m == "tools/call":
            if state["force_404"]:
                state["force_404"] = False
                raise urllib.error.HTTPError(
                    req.full_url,
                    404,
                    "Session expired",
                    email.message.Message(),
                    io.BytesIO(b"gone"),
                )
            if auth != "Bearer tok-new":
                raise urllib.error.HTTPError(
                    req.full_url, 401, "Expired", email.message.Message(), io.BytesIO(b"expired")
                )
            return _FakeResp(
                {
                    "jsonrpc": "2.0",
                    "id": body["id"],
                    "result": {
                        "content": [
                            {
                                "type": "text",
                                "text": json.dumps(
                                    {
                                        "sid": req.headers.get("Mcp-session-id")
                                        or req.headers.get("Mcp-Session-Id")
                                    }
                                ),
                            }
                        ]
                    },
                },
                sid=f"sid-{state['sid_seq']}",
            )
        raise AssertionError(f"unexpected {m}")

    def _refresh_once() -> str:
        state["refreshes"] += 1
        return "tok-new"

    monkeypatch.setattr(urllib.request, "urlopen", fake_recovery)
    rec_mcp = StreamableHttpPagesMCP(
        "https://pages.kiloapps.io/mcp", "tok-old", refresh_token_fn=_refresh_once
    )
    # 404 recovery establishes sid-2 without touching OAuth refresh, then hits 401
    # and refreshes once -> sid-3
    p404, e404, _ = rec_mcp.call("ping")
    # On 404 it re-handshakes to sid-2 (0 refreshes), then retries ping which gets 401.
    # Let's test 404 cleanly with tok-new first, then concurrent 401!
    assert e404 is True  # retry after 404 hit 401 because token was tok-old

    state["sid_seq"] = 0
    state["refreshes"] = 0
    state["force_404"] = True
    rec404 = StreamableHttpPagesMCP(
        "https://pages.kiloapps.io/mcp", "tok-new", refresh_token_fn=_refresh_once
    )
    p_ok, e_ok, _ = rec404.call("ping")
    assert not e_ok and p_ok == {"sid": "sid-2"}
    assert state["refreshes"] == 0
    assert rec404.instructions == "instr-sid-2"

    # Concurrent 401: two threads call simultaneously; RLock serializes refresh
    # so refresh_token_fn runs once
    state["sid_seq"] = 0
    state["refreshes"] = 0
    state["force_404"] = False
    conc_mcp = StreamableHttpPagesMCP(
        "https://pages.kiloapps.io/mcp", "tok-old", refresh_token_fn=_refresh_once
    )
    results: list[tuple[Any, bool]] = []

    def _worker() -> None:
        barrier.wait()
        p, err, _ = conc_mcp.call("ping")
        results.append((p, err))

    t1 = threading.Thread(target=_worker)
    t2 = threading.Thread(target=_worker)
    t1.start()
    t2.start()
    t1.join(timeout=5.0)
    t2.join(timeout=5.0)
    assert len(results) == 2
    assert all(not err and p == {"sid": "sid-2"} for p, err in results)
    assert state["refreshes"] == 1
    assert conc_mcp.instructions == "instr-sid-2"

    # Strict JSON response ID matching (missing or wrong id is rejected)
    def fake_bad_ids(req: urllib.request.Request, timeout: float = 60.0) -> _FakeResp:
        del timeout
        body = json.loads((req.data or b"{}").decode("utf-8"))
        m = body["method"]
        if m == "initialize":
            return _FakeResp(
                {"jsonrpc": "2.0", "id": body["id"], "result": {"protocolVersion": "2025-06-18"}}
            )
        if m == "notifications/initialized":
            return _FakeResp(b"")
        if m == "tools/list":
            # Verify negotiated MCP-Protocol-Version header is sent post-handshake
            hdrs = {k.lower(): v for k, v in req.header_items()}
            assert hdrs.get("mcp-protocol-version") == "2025-06-18"
            return _FakeResp({"jsonrpc": "2.0", "id": body["id"], "result": {"tools": []}})
        if (body.get("params") or {}).get("name") == "no_id":
            return _FakeResp(
                {"jsonrpc": "2.0", "result": {"content": [{"type": "text", "text": "ok"}]}}
            )
        return _FakeResp(
            {"jsonrpc": "2.0", "id": 99999, "result": {"content": [{"type": "text", "text": "ok"}]}}
        )

    monkeypatch.setattr(urllib.request, "urlopen", fake_bad_ids)
    strict_mcp = StreamableHttpPagesMCP("https://pages.kiloapps.io/mcp", "tok-1")
    p_noid, e_noid, _ = strict_mcp.call("no_id")
    assert e_noid is True and "id mismatch" in p_noid["error"]
    p_wrong, e_wrong, _ = strict_mcp.call("wrong_id")
    assert e_wrong is True and "id mismatch" in p_wrong["error"]

    # Unsupported protocolVersion rejected
    monkeypatch.setattr(
        urllib.request,
        "urlopen",
        lambda req, timeout=60.0: _FakeResp(
            {
                "jsonrpc": "2.0",
                "id": json.loads((req.data or b"{}").decode("utf-8"))["id"],
                "result": {"protocolVersion": "1999-01-01"},
            }
        ),
    )
    with pytest.raises(RuntimeError, match="Unsupported MCP protocolVersion"):
        StreamableHttpPagesMCP("https://pages.kiloapps.io/mcp", "tok-1")

    # Non-string cursor and max_tool_pages limit rejected
    def fake_nonstring_cursor(req: urllib.request.Request, timeout: float = 60.0) -> _FakeResp:
        del timeout
        body = json.loads((req.data or b"{}").decode("utf-8"))
        m = body["method"]
        if m == "initialize":
            return _FakeResp({"jsonrpc": "2.0", "id": body["id"], "result": {}})
        if m == "notifications/initialized":
            return _FakeResp(b"")
        return _FakeResp(
            {"jsonrpc": "2.0", "id": body["id"], "result": {"tools": [], "nextCursor": 123}}
        )

    monkeypatch.setattr(urllib.request, "urlopen", fake_nonstring_cursor)
    with pytest.raises(RuntimeError, match="non-string nextCursor"):
        StreamableHttpPagesMCP("https://pages.kiloapps.io/mcp", "tok-1")

    def fake_many_pages(req: urllib.request.Request, timeout: float = 60.0) -> _FakeResp:
        del timeout
        body = json.loads((req.data or b"{}").decode("utf-8"))
        m = body["method"]
        if m == "initialize":
            return _FakeResp({"jsonrpc": "2.0", "id": body["id"], "result": {}})
        if m == "notifications/initialized":
            return _FakeResp(b"")
        cur = (body.get("params") or {}).get("cursor") or "0"
        return _FakeResp(
            {"jsonrpc": "2.0", "id": body["id"], "result": {"tools": [], "nextCursor": f"{cur}+"}}
        )

    monkeypatch.setattr(urllib.request, "urlopen", fake_many_pages)
    with pytest.raises(RuntimeError, match="max_tool_pages=2"):
        StreamableHttpPagesMCP("https://pages.kiloapps.io/mcp", "tok-1", max_tool_pages=2)

    # Mid-pagination 404 rotation restarts from page 1 WITHOUT replaying the stale cursor
    rot_cursors: list[tuple[str | None, str | None]] = []
    rot_state = {"sid": 0, "rotated": False}

    def fake_mid_pag_rotation(req: urllib.request.Request, timeout: float = 60.0) -> _FakeResp:
        del timeout
        body = json.loads((req.data or b"{}").decode("utf-8"))
        m = body["method"]
        sid = req.headers.get("Mcp-session-id") or req.headers.get("Mcp-Session-Id")
        if m == "initialize":
            rot_state["sid"] += 1
            return _FakeResp(
                {"jsonrpc": "2.0", "id": body["id"], "result": {}}, sid=f"rot-{rot_state['sid']}"
            )
        if m == "notifications/initialized":
            return _FakeResp(b"", sid=f"rot-{rot_state['sid']}")
        cur = (body.get("params") or {}).get("cursor")
        rot_cursors.append((sid, cur))
        if cur == "c1" and not rot_state["rotated"]:
            rot_state["rotated"] = True
            raise urllib.error.HTTPError(
                req.full_url, 404, "Expired", email.message.Message(), io.BytesIO(b"gone")
            )
        if cur is None and sid == "rot-1":
            return _FakeResp(
                {
                    "jsonrpc": "2.0",
                    "id": body["id"],
                    "result": {"tools": [{"name": "a"}], "nextCursor": "c1"},
                },
                sid="rot-1",
            )
        assert cur is None and sid == "rot-2", f"stale cursor replayed: {(sid, cur)}"
        return _FakeResp(
            {"jsonrpc": "2.0", "id": body["id"], "result": {"tools": [{"name": "fresh_tool"}]}},
            sid="rot-2",
        )

    monkeypatch.setattr(urllib.request, "urlopen", fake_mid_pag_rotation)
    rot_mcp = StreamableHttpPagesMCP("https://pages.kiloapps.io/mcp", "tok-1")
    assert set(rot_mcp.tool_schemas) == {"fresh_tool"}
    assert rot_cursors == [("rot-1", None), ("rot-1", "c1"), ("rot-2", None)]

    # Failed replacement handshake leaves _handshake_ready=False and recovers on the next call
    flaky_state = {"inits": 0, "calls": 0}

    def fake_failed_reinit(req: urllib.request.Request, timeout: float = 60.0) -> _FakeResp:
        del timeout
        body = json.loads((req.data or b"{}").decode("utf-8"))
        m = body["method"]
        sid = req.headers.get("Mcp-session-id") or req.headers.get("Mcp-Session-Id")
        if m == "initialize":
            flaky_state["inits"] += 1
            if flaky_state["inits"] == 2:
                raise urllib.error.HTTPError(
                    req.full_url, 503, "Unavailable", email.message.Message(), io.BytesIO(b"down")
                )
            return _FakeResp(
                {"jsonrpc": "2.0", "id": body["id"], "result": {}}, sid=f"s-{flaky_state['inits']}"
            )
        if m == "notifications/initialized":
            return _FakeResp(b"", sid=f"s-{flaky_state['inits']}")
        if m == "tools/list":
            return _FakeResp(
                {"jsonrpc": "2.0", "id": body["id"], "result": {"tools": []}},
                sid=f"s-{flaky_state['inits']}",
            )
        if m == "tools/call":
            flaky_state["calls"] += 1
            if flaky_state["calls"] == 1:
                raise urllib.error.HTTPError(
                    req.full_url, 404, "Expired", email.message.Message(), io.BytesIO(b"gone")
                )
            assert sid == "s-3"
            return _FakeResp(
                {
                    "jsonrpc": "2.0",
                    "id": body["id"],
                    "result": {"content": [{"type": "text", "text": '"recovered"'}]},
                },
                sid="s-3",
            )
        raise AssertionError(f"unexpected {m}")

    monkeypatch.setattr(urllib.request, "urlopen", fake_failed_reinit)
    flaky_mcp = StreamableHttpPagesMCP("https://pages.kiloapps.io/mcp", "tok-1")
    _, e1, _ = flaky_mcp.call("ping")
    assert e1 is True  # 404 triggered reinit, which transiently 503'd
    p2, e2, _ = flaky_mcp.call("ping")
    assert not e2 and p2 == "recovered"


def test_run_check_view_retries_once_on_empty_exit_zero_and_flags_persistent_drain(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import subprocess

    from pages_harness import view_check

    fake_checker = tmp_path / "check-view.mjs"
    fake_checker.write_text("// stub\n", encoding="utf-8")
    monkeypatch.setattr(view_check, "ensure_check_view", lambda origin=None: fake_checker)

    # Case 1: transient empty exit 0 on attempt 1, valid JSON on retry attempt 2
    attempts_1: list[int] = []

    def _flaky_run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        attempts_1.append(1)
        if len(attempts_1) == 1:
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
        return subprocess.CompletedProcess(
            cmd, 0, stdout='{"ok": true, "errors": [], "warnings": []}', stderr=""
        )

    monkeypatch.setattr(subprocess, "run", _flaky_run)
    res1 = view_check.run_check_view("export function render() {}")
    assert res1 == {"ok": True, "errors": [], "warnings": []}
    assert len(attempts_1) == 2

    # Case 2: persistent empty exit 0 with Node stderr warning still retries
    # and flags empty_exit_zero=True
    attempts_2: list[int] = []

    def _always_empty_zero(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        attempts_2.append(1)
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="ExperimentalWarning: fetch")

    monkeypatch.setattr(subprocess, "run", _always_empty_zero)
    res2 = view_check.run_check_view("export function render() {}")
    assert res2["ok"] is False
    assert res2.get("empty_exit_zero") is True
    assert res2["warnings"] == ["ExperimentalWarning: fetch"]
    assert len(attempts_2) == 2

    # Case 3: truncated JSON on exit 0 retries once and recovers
    attempts_trunc: list[int] = []

    def _truncated_then_ok(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        attempts_trunc.append(1)
        if len(attempts_trunc) == 1:
            return subprocess.CompletedProcess(cmd, 0, stdout='{"ok": true, "err', stderr="")
        return subprocess.CompletedProcess(
            cmd, 0, stdout='{"ok": true, "errors": [], "warnings": []}', stderr=""
        )

    monkeypatch.setattr(subprocess, "run", _truncated_then_ok)
    res_trunc = view_check.run_check_view("export function render() {}")
    assert res_trunc == {"ok": True, "errors": [], "warnings": []}
    assert len(attempts_trunc) == 2

    # Case 4: non-dict JSON returns structured error without retry
    monkeypatch.setattr(
        subprocess,
        "run",
        lambda cmd, **kw: subprocess.CompletedProcess(cmd, 0, stdout="[1, 2, 3]", stderr=""),
    )
    res_nondict = view_check.run_check_view("export function render() {}")
    assert res_nondict["ok"] is False
    assert "Unexpected check-view JSON output" in res_nondict["errors"][0]

    # Case 5: empty exit 0 followed by non-zero failure returns the non-zero error
    attempts_mixed: list[int] = []

    def _empty_then_nonzero(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        attempts_mixed.append(1)
        if len(attempts_mixed) == 1:
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
        return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="ReferenceError: x")

    monkeypatch.setattr(subprocess, "run", _empty_then_nonzero)
    res_mixed = view_check.run_check_view("export function render() {}")
    assert res_mixed["ok"] is False
    assert "empty_exit_zero" not in res_mixed
    assert res_mixed["errors"] == ["ReferenceError: x"]

    # Case 6: TimeoutExpired returns structured error
    def _raise_timeout(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        raise subprocess.TimeoutExpired(cmd, 1.0)

    monkeypatch.setattr(subprocess, "run", _raise_timeout)
    res_to = view_check.run_check_view("export function render() {}", timeout_s=1.0)
    assert res_to["ok"] is False
    assert "timed out" in res_to["errors"][0].lower()

    # Case 7: non-zero exit does not retry and does not set empty_exit_zero
    attempts_3: list[int] = []

    def _nonzero_fail(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        attempts_3.append(1)
        return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="SyntaxError: bad token")

    monkeypatch.setattr(subprocess, "run", _nonzero_fail)
    res3 = view_check.run_check_view("export function render() {}")
    assert res3["ok"] is False
    assert "empty_exit_zero" not in res3
    assert res3["errors"] == ["SyntaxError: bad token"]
    assert len(attempts_3) == 1


@pytest.mark.parametrize("elapsed", [0.025, 0.051])
def test_check_view_retry_shares_short_timeout(
    monkeypatch: pytest.MonkeyPatch, elapsed: float
) -> None:
    monkeypatch.setattr(vc, "ensure_check_view", lambda **kw: Path("check-view.mjs"))
    ticks = iter([1.0, 1.0, 1.0 + elapsed])
    monkeypatch.setattr(vc, "time", SimpleNamespace(monotonic=lambda: next(ticks)))
    budgets: list[float] = []

    def empty_run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        budgets.append(kwargs["timeout"])
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(subprocess, "run", empty_run)
    result = run_check_view("", timeout_s=0.05)
    assert result["ok"] is False
    if elapsed < 0.05:
        assert budgets == pytest.approx([0.05, 0.05 - elapsed])
        assert result["empty_exit_zero"] is True
    else:
        assert budgets == pytest.approx([0.05])
        assert "timed out" in result["errors"][0]
        assert "empty_exit_zero" not in result


@pytest.mark.skipif(shutil.which("node") is None, reason="node not installed")
def test_check_view_retries_truncated_utf8(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    checker = tmp_path / "check-view.mjs"
    checker.write_text(
        """
import fs from 'node:fs';
const marker = process.argv[2] + '.retry';
if (!fs.existsSync(marker)) {
  fs.writeFileSync(marker, '');
  process.stdout.write(Buffer.from('{"warning":"é').subarray(0, -1));
} else {
  console.log(JSON.stringify({ok: true}));
}
""",
        encoding="utf-8",
    )
    monkeypatch.setattr(vc, "ensure_check_view", lambda **kw: checker)
    assert run_check_view("") == {"ok": True}


def test_check_view_forwards_state_flag(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(vc, "ensure_check_view", lambda **kw: Path("check-view.mjs"))
    seen: list[list[str]] = []

    def fake_run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        seen.append(list(cmd))
        return subprocess.CompletedProcess(cmd, 0, stdout='{"ok": true}', stderr="")

    monkeypatch.setattr(subprocess, "run", fake_run)

    assert run_check_view(
        "export function render() {}", state={"threshold": 0.5, "label": "ok"}
    ) == {"ok": True}
    assert "--state" in seen[0]
    idx = seen[0].index("--state")
    assert json.loads(seen[0][idx + 1]) == {"threshold": 0.5, "label": "ok"}

    assert run_check_view("export function render() {}", state=None) == {"ok": True}
    assert "--state" not in seen[1]

    # Empty dict omits --state; invalid mapping / NaN / non-serializable values
    # return structured errors.
    assert run_check_view("export function render() {}", state={}) == {"ok": True}
    assert "--state" not in seen[2]

    bad_type = run_check_view("export function render() {}", state=cast(Any, [1, 2]))
    assert bad_type["ok"] is False and "expected mapping" in bad_type["errors"][0]

    bad_nan = run_check_view("export function render() {}", state={"x": float("nan")})
    assert bad_nan["ok"] is False and "Invalid check-view state JSON" in bad_nan["errors"][0]

    bad_obj = run_check_view("export function render() {}", state={"x": object()})
    assert bad_obj["ok"] is False and "Invalid check-view state JSON" in bad_obj["errors"][0]

    # Timeout errors must not leak the serialized --state payload.
    def timeout_run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        raise subprocess.TimeoutExpired(cmd, 1.0)

    monkeypatch.setattr(subprocess, "run", timeout_run)
    timed_out = run_check_view(
        "export function render() {}", state={"secret": "do-not-leak-me"}, timeout_s=1.0
    )
    assert timed_out["ok"] is False
    assert "timed out" in timed_out["errors"][0]
    assert "do-not-leak-me" not in timed_out["errors"][0]
