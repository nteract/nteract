"""Unit tests for standalone Pages OAuth 2.1, StreamableHttpPagesMCP 401 recovery,
and ephemeral_celld.
"""

from __future__ import annotations

import email.message
import io
import json
import os
import stat
import urllib.error
import urllib.parse
from pathlib import Path
from typing import Any

import pytest

from pages_harness import (
    EphemeralCelld,
    StreamableHttpPagesMCP,
    discover_oauth_metadata,
    ephemeral_celld,
    find_dist_dir,
    generate_pkce_pair,
    load_oauth_store,
    load_or_login_pages_oauth,
    pkce_s256_challenge,
    refresh_oauth_token,
    save_oauth_store,
)
from pages_harness.ephemeral_celld import _pick_free_port


class _FakeHTTPResponse:
    def __init__(
        self,
        payload: dict[str, Any] | bytes,
        *,
        status: int = 200,
        headers: dict[str, str] | None = None,
    ) -> None:
        self.status = status
        self._raw = payload if isinstance(payload, bytes) else json.dumps(payload).encode("utf-8")
        self.headers = headers or {"Content-Type": "application/json"}

    def read(self) -> bytes:
        return self._raw

    def __enter__(self) -> _FakeHTTPResponse:
        return self

    def __exit__(self, *args: object) -> None:
        return None


def test_pkce_s256_challenge_rfc7636_and_pair_generation() -> None:
    # RFC 7636 Appendix B test vector
    verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
    expected = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
    assert pkce_s256_challenge(verifier) == expected

    gen_verifier, gen_challenge = generate_pkce_pair()
    assert 43 <= len(gen_verifier) <= 128
    assert "=" not in gen_challenge
    assert pkce_s256_challenge(gen_verifier) == gen_challenge


def test_oauth_atomic_save_load_0600(tmp_path: Path) -> None:
    oauth_file = tmp_path / "nested" / "oauth.json"
    payload = {
        "https://draft.quill.pub": {
            "origin": "https://draft.quill.pub",
            "server_url": "https://draft.quill.pub/mcp",
            "client_id": "cid_1",
            "access_token": "tok_a",
            "refresh_token": "ref_a",
        }
    }
    saved = save_oauth_store(payload, oauth_file)
    assert saved == oauth_file
    assert stat.S_IMODE(oauth_file.stat().st_mode) == 0o600
    assert load_oauth_store(oauth_file) == payload
    # No stray temp files left behind
    assert [p.name for p in oauth_file.parent.iterdir()] == ["oauth.json"]


def test_oauth_refresh_disk_reload_before_network(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    oauth_file = tmp_path / "oauth.json"
    save_oauth_store(
        {
            "https://draft.quill.pub": {
                "origin": "https://draft.quill.pub",
                "server_url": "https://draft.quill.pub/mcp",
                "client_id": "cid_1",
                "token_endpoint": "https://draft.quill.pub/oauth/token",
                "access_token": "tok_already_rotated_by_sibling",
                "refresh_token": "ref_2",
            }
        },
        oauth_file,
    )

    def _boom(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError(
            "network must not be called when disk token already differs from current_token"
        )

    monkeypatch.setattr("urllib.request.urlopen", _boom)

    fresh = refresh_oauth_token(
        "https://draft.quill.pub", current_token="tok_old", token_path=oauth_file
    )
    assert fresh == "tok_already_rotated_by_sibling"


def test_oauth_refresh_rotates_and_persists_both_tokens_without_touching_kilo(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Set up a fake HOME containing Kilo's mcp-auth.json to prove it is untouched
    fake_home = tmp_path / "home"
    kilo_mcp_auth = fake_home / ".local" / "share" / "kilo" / "mcp-auth.json"
    kilo_mcp_auth.parent.mkdir(parents=True, exist_ok=True)
    kilo_original = json.dumps(
        {"pages": {"tokens": {"accessToken": "kilo_tok", "refreshToken": "kilo_ref"}}}
    )
    kilo_mcp_auth.write_text(kilo_original, encoding="utf-8")
    monkeypatch.setenv("HOME", str(fake_home))

    oauth_file = tmp_path / "oauth.json"
    save_oauth_store(
        {
            "https://draft.quill.pub": {
                "origin": "https://draft.quill.pub",
                "server_url": "https://draft.quill.pub/mcp",
                "client_id": "cid_harness",
                "token_endpoint": "https://draft.quill.pub/oauth/token",
                "access_token": "tok_v1",
                "refresh_token": "ref_v1",
            }
        },
        oauth_file,
    )

    seen_forms: list[dict[str, list[str]]] = []

    def _fake_urlopen(req: Any, timeout: float = 20.0) -> _FakeHTTPResponse:
        assert req.full_url == "https://draft.quill.pub/oauth/token"
        seen_forms.append(urllib.parse.parse_qs(req.data.decode("utf-8")))
        return _FakeHTTPResponse(
            {
                "access_token": "tok_v2",
                "refresh_token": "ref_v2",
                "expires_in": 3600,
                "token_type": "Bearer",
            }
        )

    monkeypatch.setattr("urllib.request.urlopen", _fake_urlopen)

    fresh = refresh_oauth_token(
        "https://draft.quill.pub", current_token="tok_v1", token_path=oauth_file
    )
    assert fresh == "tok_v2"
    assert len(seen_forms) == 1
    assert seen_forms[0]["grant_type"] == ["refresh_token"]
    assert seen_forms[0]["refresh_token"] == ["ref_v1"]
    assert seen_forms[0]["client_id"] == ["cid_harness"]

    persisted = load_oauth_store(oauth_file)["https://draft.quill.pub"]
    assert persisted["access_token"] == "tok_v2"
    assert persisted["refresh_token"] == "ref_v2"
    assert stat.S_IMODE(oauth_file.stat().st_mode) == 0o600

    # Kilo's mcp-auth.json must remain byte-for-byte identical
    assert kilo_mcp_auth.read_text(encoding="utf-8") == kilo_original


def test_oauth_discovery_and_fallback_and_non_interactive_load(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _fake_discover(req: Any, timeout: float = 15.0) -> _FakeHTTPResponse:
        if req.full_url.endswith("/.well-known/oauth-protected-resource"):
            return _FakeHTTPResponse(
                {
                    "resource": "https://draft.quill.pub/mcp",
                    "authorization_servers": ["https://auth.quill.pub"],
                }
            )
        if req.full_url == "https://auth.quill.pub/.well-known/oauth-authorization-server":
            return _FakeHTTPResponse(
                {
                    "issuer": "https://auth.quill.pub",
                    "authorization_endpoint": "https://auth.quill.pub/authorize",
                    "token_endpoint": "https://auth.quill.pub/token",
                    "registration_endpoint": "https://auth.quill.pub/register",
                    "scopes_supported": ["pages:read", "pages:write"],
                }
            )
        raise urllib.error.URLError("not found")

    monkeypatch.setattr("urllib.request.urlopen", _fake_discover)
    meta = discover_oauth_metadata("https://draft.quill.pub/")
    assert meta.origin == "https://draft.quill.pub"
    assert meta.resource == "https://draft.quill.pub/mcp"
    assert meta.token_endpoint == "https://auth.quill.pub/token"
    assert meta.registration_endpoint == "https://auth.quill.pub/register"
    assert meta.scopes_supported == ("pages:read", "pages:write")

    # Fallback when .well-known endpoints are unavailable
    monkeypatch.setattr(
        "urllib.request.urlopen",
        lambda *a, **kw: (_ for _ in ()).throw(urllib.error.URLError("404")),
    )
    fb = discover_oauth_metadata("https://draft.quill.pub")
    assert fb.authorization_endpoint == "https://draft.quill.pub/oauth/authorize"
    assert fb.token_endpoint == "https://draft.quill.pub/oauth/token"
    assert fb.registration_endpoint == "https://draft.quill.pub/oauth/register"

    # Non-interactive load fails cleanly when missing, succeeds when stored
    oauth_file = tmp_path / "oauth.json"
    with pytest.raises(RuntimeError, match="--login"):
        load_or_login_pages_oauth(
            "https://draft.quill.pub", token_path=oauth_file, interactive=False
        )

    save_oauth_store(
        {
            "https://draft.quill.pub": {
                "server_url": "https://draft.quill.pub/mcp",
                "access_token": "stored_tok",
            }
        },
        oauth_file,
    )
    assert load_or_login_pages_oauth(
        "https://draft.quill.pub", token_path=oauth_file, interactive=False
    ) == (
        "https://draft.quill.pub/mcp",
        "stored_tok",
    )


def test_streamable_http_mcp_401_refreshes_reinitializes_and_retries(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    requests_log: list[tuple[str, str, str | None]] = []
    init_count = 0
    call_attempts = 0

    def _fake_urlopen(req: Any, timeout: float = 60.0) -> _FakeHTTPResponse:
        nonlocal init_count, call_attempts
        body = json.loads(req.data.decode("utf-8"))
        method = body["method"]
        auth = req.headers.get("Authorization", "")
        sid = req.headers.get("Mcp-session-id") or req.headers.get("Mcp-Session-Id")
        requests_log.append((method, auth, sid))

        if method == "initialize":
            init_count += 1
            return _FakeHTTPResponse(
                {"jsonrpc": "2.0", "id": body["id"], "result": {"protocolVersion": "2025-03-26"}},
                headers={
                    "Content-Type": "application/json",
                    "Mcp-Session-Id": f"sess-{init_count}",
                },
            )
        if method == "notifications/initialized":
            assert "id" not in body
            return _FakeHTTPResponse(b"", headers={"Content-Type": "application/json"})
        if method == "tools/list":
            return _FakeHTTPResponse(
                {
                    "jsonrpc": "2.0",
                    "id": body["id"],
                    "result": {
                        "tools": [
                            {
                                "name": "read_page",
                                "description": "Read",
                                "inputSchema": {"type": "object"},
                            }
                        ]
                    },
                }
            )
        if method == "tools/call":
            call_attempts += 1
            if call_attempts == 1:
                raise urllib.error.HTTPError(
                    req.full_url,
                    401,
                    "Unauthorized",
                    hdrs=email.message.Message(),
                    fp=io.BytesIO(b"token expired"),
                )
            assert auth == "Bearer tok_fresh"
            assert sid == "sess-2"
            return _FakeHTTPResponse(
                {
                    "jsonrpc": "2.0",
                    "id": body["id"],
                    "result": {"content": [{"type": "text", "text": json.dumps({"ok": True})}]},
                }
            )
        raise AssertionError(f"unexpected method {method}")

    monkeypatch.setattr("urllib.request.urlopen", _fake_urlopen)

    refreshes = 0

    def _refresh() -> str:
        nonlocal refreshes
        refreshes += 1
        return "tok_fresh"

    mcp = StreamableHttpPagesMCP(
        "https://draft.quill.pub/mcp",
        "tok_initial",
        refresh_token_fn=_refresh,
    )
    assert "read_page" in mcp.tool_schemas

    res, is_err, _ = mcp.call("read_page", {"page_id": "p1"})
    assert not is_err
    assert res == {"ok": True}
    assert refreshes == 1
    assert init_count == 2
    assert requests_log == [
        ("initialize", "Bearer tok_initial", None),
        ("notifications/initialized", "Bearer tok_initial", "sess-1"),
        ("tools/list", "Bearer tok_initial", "sess-1"),
        ("tools/call", "Bearer tok_initial", "sess-1"),
        ("initialize", "Bearer tok_fresh", None),
        ("notifications/initialized", "Bearer tok_fresh", "sess-2"),
        ("tools/call", "Bearer tok_fresh", "sess-2"),
    ]


def test_streamable_http_mcp_401_on_initialize_no_infinite_recursion(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    attempts = 0

    def _fake_urlopen(req: Any, timeout: float = 60.0) -> _FakeHTTPResponse:
        nonlocal attempts
        body = json.loads(req.data.decode("utf-8"))
        method = body["method"]
        auth = req.headers.get("Authorization", "")
        if method == "initialize":
            attempts += 1
            if attempts == 1:
                raise urllib.error.HTTPError(
                    req.full_url,
                    401,
                    "Unauthorized",
                    hdrs=email.message.Message(),
                    fp=io.BytesIO(b"expired"),
                )
            assert auth == "Bearer tok_fresh"
            return _FakeHTTPResponse(
                {"jsonrpc": "2.0", "id": body["id"], "result": {}},
                headers={"Content-Type": "application/json", "Mcp-Session-Id": "sess-fresh"},
            )
        if method == "notifications/initialized":
            assert "id" not in body
            return _FakeHTTPResponse(b"", headers={"Content-Type": "application/json"})
        if method == "tools/list":
            return _FakeHTTPResponse({"jsonrpc": "2.0", "id": body["id"], "result": {"tools": []}})
        raise AssertionError(f"unexpected {method}")

    monkeypatch.setattr("urllib.request.urlopen", _fake_urlopen)

    mcp = StreamableHttpPagesMCP(
        "https://draft.quill.pub/mcp",
        "tok_stale",
        refresh_token_fn=lambda: "tok_fresh",
    )
    assert attempts == 2
    assert mcp._session_id == "sess-fresh"


def test_ephemeral_celld_port_discovery_args_env_and_cleanup(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 1. Free port allocation
    port = _pick_free_port()
    assert isinstance(port, int) and 1 <= port <= 65535

    # 2. find_dist_dir validation & PAGES_DIST_DIR env support
    bad_dir = tmp_path / "empty_dist"
    bad_dir.mkdir()
    with pytest.raises(FileNotFoundError):
        find_dist_dir(bad_dir)

    dist_dir = tmp_path / "pages_dist"
    dist_dir.mkdir()
    (dist_dir / "index.js").write_text("export default {};\n", encoding="utf-8")
    (dist_dir / "wrangler.json").write_text(
        json.dumps(
            {
                "name": "pages-test",
                "observability": {"enabled": True},
                "preview_urls": True,
            }
        ),
        encoding="utf-8",
    )
    assert find_dist_dir(dist_dir) == dist_dir.resolve()
    monkeypatch.setenv("PAGES_DIST_DIR", str(dist_dir))
    assert find_dist_dir() == dist_dir.resolve()

    # 3. Mock celld binary + subprocess.Popen + /health probe
    fake_celld_bin = tmp_path / "celld"
    fake_celld_bin.write_text("#!/bin/sh\n", encoding="utf-8")
    os.chmod(fake_celld_bin, 0o755)
    monkeypatch.setenv("PAGES_RUNTIME", "celld")
    monkeypatch.setattr(
        "shutil.which", lambda name: str(fake_celld_bin) if name == "celld" else None
    )

    captured: dict[str, Any] = {}

    class _FakeProc:
        def __init__(self, cmd: list[str], stdout: Any, stderr: Any, env: dict[str, str]) -> None:
            captured["cmd"] = cmd
            captured["env"] = env
            captured["proc"] = self
            self.returncode: int | None = None
            self.terminated = False
            self.waited = False

        def poll(self) -> int | None:
            return self.returncode

        def terminate(self) -> None:
            self.terminated = True
            self.returncode = 0

        def wait(self, timeout: float | None = None) -> int:
            self.waited = True
            return 0

        def kill(self) -> None:
            self.returncode = -9

    monkeypatch.setattr("subprocess.Popen", _FakeProc)

    health_calls: list[str] = []

    def _fake_health(url: str, timeout: float = 1.5) -> _FakeHTTPResponse:
        health_calls.append(url)
        return _FakeHTTPResponse(b"ok", status=200)

    monkeypatch.setattr("urllib.request.urlopen", _fake_health)

    workdir_seen: Path | None = None
    with ephemeral_celld(dist_dir=dist_dir, port=43210, startup_timeout_s=5.0) as srv:
        assert isinstance(srv, EphemeralCelld)
        assert srv.port == 43210
        assert srv.origin == "http://localhost:43210"
        assert srv.workdir.is_dir()
        workdir_seen = srv.workdir

        dist_copy = srv.workdir / "dist"
        assert captured["cmd"] == [
            str(fake_celld_bin),
            "dev",
            str(dist_copy),
            "--host",
            "127.0.0.1",
            "--port",
            "43210",
            "--no-watch",
            "--clean",
        ]
        assert captured["env"]["RUST_LOG"] == "warn"
        assert health_calls == ["http://localhost:43210/health"]

        # Verify wrangler.json had deploy-only keys stripped and defaults added
        wrangler_cfg = json.loads((dist_copy / "wrangler.json").read_text(encoding="utf-8"))
        assert "observability" not in wrangler_cfg
        assert "preview_urls" not in wrangler_cfg
        assert "d1_databases" in wrangler_cfg

        # Verify .dev.vars permissions and origin
        dev_vars = dist_copy / ".dev.vars"
        assert stat.S_IMODE(dev_vars.stat().st_mode) == 0o600
        dev_vars_text = dev_vars.read_text(encoding="utf-8")
        assert "NOTEBOOK_CLOUD_PUBLIC_ORIGIN=http://localhost:43210" in dev_vars_text
        assert "NOTEBOOK_CLOUD_OIDC_ISSUER=http://localhost:43210/dev/oidc" in dev_vars_text

    # Cleanup on context exit
    fake_proc: _FakeProc = captured["proc"]
    assert fake_proc.terminated is True
    assert fake_proc.waited is True
    assert workdir_seen is not None and not workdir_seen.exists()


def test_fetch_pages_llms_index_etag_revalidation_and_dist_key(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import urllib.request
    from email.message import Message

    from pages_harness import tool_loop

    tool_loop._LLMS_INDEX_CACHE.clear()
    seen_headers: list[dict[str, str]] = []

    class _Resp:
        def __init__(self, body: bytes, etag: str) -> None:
            self._body = body
            self.headers = {"ETag": etag}

        def read(self) -> bytes:
            return self._body

        def __enter__(self) -> _Resp:
            return self

        def __exit__(self, *args: object) -> bool:
            return False

    calls = {"n": 0}

    def fake_urlopen(req: urllib.request.Request, timeout: float = 20.0) -> _Resp:
        del timeout
        calls["n"] += 1
        seen_headers.append(dict(req.header_items()))
        if calls["n"] == 1:
            return _Resp(b"llms-v1", '"etag-1"')
        if calls["n"] == 2:
            raise urllib.error.HTTPError(
                req.full_url, 304, "Not Modified", Message(), io.BytesIO(b"")
            )
        return _Resp(b"llms-v2", '"etag-2"')

    monkeypatch.setattr(tool_loop.urllib.request, "urlopen", fake_urlopen)
    monkeypatch.setenv("PAGES_DIST_DIR", "/tmp/dist-a")

    assert tool_loop.fetch_pages_llms_index("http://localhost:9999") == "llms-v1"
    # Default call hits cache with zero network calls
    assert tool_loop.fetch_pages_llms_index("http://localhost:9999") == "llms-v1"
    assert calls["n"] == 1

    # force_refresh sends If-None-Match and reuses cached body on HTTP 304
    assert (
        tool_loop.fetch_pages_llms_index("http://localhost:9999", force_refresh=True) == "llms-v1"
    )
    assert calls["n"] == 2
    assert seen_headers[1].get("If-none-match") == '"etag-1"'

    # Switching PAGES_DIST_DIR on the same origin fetches fresh content
    monkeypatch.setenv("PAGES_DIST_DIR", "/tmp/dist-b")
    assert tool_loop.fetch_pages_llms_index("http://localhost:9999") == "llms-v2"
    assert calls["n"] == 3
    assert "If-none-match" not in seen_headers[2]


def test_default_pages_origin_and_portable_discovery(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from pages_harness import DEFAULT_PAGES_ORIGIN, default_pages_origin
    from pages_harness.ephemeral_celld import _find_celld_bin

    monkeypatch.delenv("PAGES_ORIGIN", raising=False)
    assert DEFAULT_PAGES_ORIGIN == "https://pages.kiloapps.io"
    assert default_pages_origin() == "https://pages.kiloapps.io"

    monkeypatch.setenv("PAGES_ORIGIN", "https://draft.quill.pub/some/path")
    assert default_pages_origin() == "https://draft.quill.pub"

    # CELLD_BIN explicit override works without PATH lookup
    custom_celld = tmp_path / "my-celld"
    custom_celld.write_text("#!/bin/sh\n", encoding="utf-8")
    monkeypatch.setenv("CELLD_BIN", str(custom_celld))
    assert _find_celld_bin() == str(custom_celld)

    monkeypatch.setenv("CELLD_BIN", str(tmp_path / "missing-celld"))
    with pytest.raises(FileNotFoundError, match="CELLD_BIN"):
        _find_celld_bin()

    # No hardcoded personal macOS /Users/<user> paths in src/
    src_root = Path(__file__).resolve().parent.parent / "src"
    for src_file in src_root.rglob("*"):
        if src_file.is_file() and src_file.suffix in {
            ".py",
            ".mjs",
            ".js",
            ".ts",
            ".json",
            ".toml",
            ".md",
        }:
            assert "/Users/" not in src_file.read_text(encoding="utf-8"), str(src_file)
