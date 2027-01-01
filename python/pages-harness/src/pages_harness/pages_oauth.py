"""Standalone MCP OAuth 2.1 + PKCE + Dynamic Client Registration for Quill Pub Pages.

Stores credentials in `~/.config/pages-harness/oauth.json` (mode `0600`, atomic temp-file
rename under `fcntl.flock`, keyed by normalized origin such as `https://draft.quill.pub`).

Never reads or mutates `~/.local/share/kilo/mcp-auth.json`, preventing refresh-token
rotation collisions with running Kilo sessions.
"""

from __future__ import annotations

import base64
import fcntl
import hashlib
import html
import json
import os
import secrets
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from collections.abc import Generator
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

DEFAULT_OAUTH_PATH = Path.home() / ".config" / "pages-harness" / "oauth.json"
DEFAULT_PAGES_ORIGIN = "https://pages.kiloapps.io"
DEFAULT_USER_AGENT = "pages-harness/0.1.0"
DEFAULT_CLIENT_ID = "https://img.runt.run/oauth/pages-harness/client.json"
DEFAULT_CLIENT_NAME = "Pages MCP"
DEFAULT_REDIRECT_PORT = 19877
DEFAULT_REDIRECT_PATH = "/oauth/callback"
DEFAULT_SCOPES = "pages:read pages:write offline_access"


def default_pages_origin() -> str:
    """Return the default Pages origin (`PAGES_ORIGIN` env var or `DEFAULT_PAGES_ORIGIN`)."""
    raw = os.environ.get("PAGES_ORIGIN", "").strip()
    return normalize_origin(raw) if raw else DEFAULT_PAGES_ORIGIN


def _resolve_oauth_client_name(client_name: str | None = None) -> str:
    for candidate in (
        client_name,
        os.environ.get("PAGES_MCP_DRIVER"),
        os.environ.get("PAGES_DRIVER"),
    ):
        if candidate is not None:
            cleaned = candidate.strip()
            if cleaned:
                return cleaned
    return DEFAULT_CLIENT_NAME


@dataclass(frozen=True)
class OAuthMetadata:
    origin: str
    resource: str
    issuer: str
    authorization_endpoint: str
    token_endpoint: str
    registration_endpoint: str
    scopes_supported: tuple[str, ...] = ()
    client_id_metadata_document_supported: bool = False


def normalize_origin(origin: str) -> str:
    """Return canonical `scheme://netloc` origin string without trailing slash or path."""
    raw = origin.strip()
    if not raw:
        raise ValueError("origin must not be empty")
    parsed = urllib.parse.urlparse(raw)
    if not parsed.scheme or not parsed.netloc:
        raise ValueError(f"Invalid origin URL: {origin!r}")
    return f"{parsed.scheme.lower()}://{parsed.netloc}"


def pkce_s256_challenge(verifier: str) -> str:
    """Compute RFC 7636 PKCE `S256` code_challenge for `verifier`."""
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


def generate_pkce_pair() -> tuple[str, str]:
    """Generate a `(code_verifier, code_challenge)` pair for PKCE `S256`."""
    verifier = secrets.token_urlsafe(64)
    return verifier, pkce_s256_challenge(verifier)


def _fetch_json(url: str, *, timeout_s: float = 15.0) -> dict[str, Any] | None:
    req = urllib.request.Request(
        url,
        headers={
            "Accept": "application/json",
            "User-Agent": DEFAULT_USER_AGENT,
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
        data = json.loads(raw)
        return data if isinstance(data, dict) else None
    except (urllib.error.URLError, TimeoutError, ValueError, OSError):
        return None


def discover_oauth_metadata(origin: str, *, timeout_s: float = 15.0) -> OAuthMetadata:
    """Discover OAuth 2.1 endpoints via RFC 9728 + RFC 8414 with `{origin}/oauth/*` fallbacks."""
    norm_origin = normalize_origin(origin)
    resource = f"{norm_origin}/mcp"
    auth_base = norm_origin

    protected = _fetch_json(
        f"{norm_origin}/.well-known/oauth-protected-resource", timeout_s=timeout_s
    )
    if protected:
        if isinstance(protected.get("resource"), str) and protected["resource"].strip():
            resource = protected["resource"].strip()
        auth_servers = protected.get("authorization_servers")
        if isinstance(auth_servers, list) and auth_servers and isinstance(auth_servers[0], str):
            auth_base = auth_servers[0].strip().rstrip("/")

    server_meta = _fetch_json(
        f"{auth_base}/.well-known/oauth-authorization-server", timeout_s=timeout_s
    )
    if server_meta is None and auth_base != norm_origin:
        server_meta = _fetch_json(
            f"{norm_origin}/.well-known/oauth-authorization-server", timeout_s=timeout_s
        )
    meta = server_meta or {}

    issuer = str(meta.get("issuer") or auth_base).rstrip("/")
    auth_ep = str(meta.get("authorization_endpoint") or f"{auth_base}/oauth/authorize")
    token_ep = str(meta.get("token_endpoint") or f"{auth_base}/oauth/token")
    cimd = bool(meta.get("client_id_metadata_document_supported"))
    if server_meta is not None:
        reg_ep = str(meta.get("registration_endpoint") or "")
    else:
        reg_ep = f"{auth_base}/oauth/register"
    scopes_raw = meta.get("scopes_supported")
    scopes = tuple(str(s) for s in scopes_raw) if isinstance(scopes_raw, list) else ()

    return OAuthMetadata(
        origin=norm_origin,
        resource=resource,
        issuer=issuer,
        authorization_endpoint=auth_ep,
        token_endpoint=token_ep,
        registration_endpoint=reg_ep,
        scopes_supported=scopes,
        client_id_metadata_document_supported=cimd,
    )


def register_oauth_client(
    metadata: OAuthMetadata,
    redirect_uri: str,
    *,
    client_name: str | None = None,
    timeout_s: float = 15.0,
) -> dict[str, Any]:
    """Perform RFC 7591 Dynamic Client Registration for a public PKCE loopback client."""
    resolved_client_name = _resolve_oauth_client_name(client_name)
    payload = {
        "client_name": resolved_client_name,
        "redirect_uris": [redirect_uri],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
    }
    req = urllib.request.Request(
        metadata.registration_endpoint,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": DEFAULT_USER_AGENT,
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout_s) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    if not isinstance(data, dict) or not data.get("client_id"):
        raise RuntimeError(f"Dynamic client registration did not return client_id: {data}")
    return data


def _resolve_token_path(token_path: Path | str | None) -> Path:
    if token_path is None:
        return DEFAULT_OAUTH_PATH.expanduser()
    return Path(token_path).expanduser()


@contextmanager
def _oauth_file_lock(path: Path) -> Generator[None, None, None]:
    """Acquire an exclusive advisory lock on a sibling `.lock` file across atomic renames."""
    path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = path.with_name(f"{path.name}.lock")
    fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)


def load_oauth_store(token_path: Path | str | None = None) -> dict[str, Any]:
    """Load the JSON OAuth store from `token_path` (returns `{}` if missing)."""
    path = _resolve_token_path(token_path)
    if not path.is_file():
        return {}
    raw = path.read_text(encoding="utf-8")
    if not raw.strip():
        return {}
    data = json.loads(raw)
    return data if isinstance(data, dict) else {}


def save_oauth_store(data: dict[str, Any], token_path: Path | str | None = None) -> Path:
    """Atomically persist `data` to `token_path` with mode `0600` via temp-file rename."""
    path = _resolve_token_path(token_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = (json.dumps(data, indent=2, sort_keys=True) + "\n").encode("utf-8")

    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    tmp_path = Path(tmp_name)
    try:
        os.chmod(tmp_path, 0o600)
        with os.fdopen(fd, "wb") as fout:
            fout.write(payload)
            fout.flush()
            os.fsync(fout.fileno())
        os.replace(tmp_path, path)
        os.chmod(path, 0o600)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise
    return path


def _post_token_form(
    token_endpoint: str, form_fields: dict[str, str], *, timeout_s: float = 20.0
) -> dict[str, Any]:
    encoded = urllib.parse.urlencode(form_fields).encode("utf-8")
    req = urllib.request.Request(
        token_endpoint,
        data=encoded,
        headers={
            "Content-Type": "application/x-www-form-urlencoded",
            "Accept": "application/json",
            "User-Agent": DEFAULT_USER_AGENT,
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout_s) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    if not isinstance(data, dict):
        raise RuntimeError(f"Unexpected token endpoint response: {data!r}")
    return data


def _compute_expires_at(tok_resp: dict[str, Any], now: float) -> float | None:
    expires_in = tok_resp.get("expires_in")
    if expires_in is None:
        return None
    try:
        return now + float(expires_in)
    except (TypeError, ValueError):
        return None


def login_pages_oauth(
    origin: str,
    *,
    token_path: Path | str | None = None,
    client_id: str | None = None,
    client_name: str | None = None,
    redirect_port: int | None = None,
    redirect_path: str | None = None,
    open_browser: bool = True,
    timeout_s: float = 180.0,
    scope: str = DEFAULT_SCOPES,
) -> dict[str, Any]:
    """Run interactive OAuth 2.1 + PKCE login (CIMD or DCR) via loopback and persist tokens."""
    norm_origin = normalize_origin(origin)
    path = _resolve_token_path(token_path)
    meta = discover_oauth_metadata(norm_origin)
    resolved_client_name = _resolve_oauth_client_name(client_name)

    use_cimd = (
        bool(client_id)
        or meta.client_id_metadata_document_supported
        or not meta.registration_endpoint
    )
    cb_path = redirect_path or (DEFAULT_REDIRECT_PATH if use_cimd else "/callback")
    bind_port = (
        redirect_port if redirect_port is not None else (DEFAULT_REDIRECT_PORT if use_cimd else 0)
    )

    verifier, challenge = generate_pkce_pair()
    state = secrets.token_urlsafe(24)
    result: dict[str, str] = {}
    done = threading.Event()

    class _CallbackHandler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path != cb_path:
                self.send_response(404)
                self.end_headers()
                return
            qs = urllib.parse.parse_qs(parsed.query)
            err = (qs.get("error") or [""])[0]
            err_desc = (qs.get("error_description") or [""])[0]
            code = (qs.get("code") or [""])[0]
            got_state = (qs.get("state") or [""])[0]

            if err:
                result["error"] = f"{err}: {err_desc}".strip(": ")
                status_code = 400
                body = (
                    "<html><body><h2>Authorization failed</h2>"
                    f"<p>{html.escape(result['error'])}</p></body></html>"
                )
            elif got_state != state:
                result["error"] = "OAuth state mismatch"
                status_code = 400
                body = (
                    "<html><body><h2>Authorization failed</h2><p>State mismatch.</p></body></html>"
                )
            elif not code:
                result["error"] = "Missing authorization code"
                status_code = 400
                body = "<html><body><h2>Authorization failed</h2><p>Missing code.</p></body></html>"
            else:
                result["code"] = code
                status_code = 200
                body = (
                    f"<html><body><h2>{html.escape(resolved_client_name)} authorized</h2>"
                    "<p>You may close this tab.</p></body></html>"
                )

            self.send_response(status_code)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(body.encode("utf-8"))
            done.set()

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            pass

    server = ThreadingHTTPServer(("127.0.0.1", bind_port), _CallbackHandler)
    port = int(server.server_address[1])
    redirect_uri = f"http://127.0.0.1:{port}{cb_path}"
    srv_thread = threading.Thread(target=server.serve_forever, daemon=True)
    srv_thread.start()

    try:
        if use_cimd:
            resolved_client_id = client_id or DEFAULT_CLIENT_ID
            client_secret = ""
        else:
            client = register_oauth_client(meta, redirect_uri, client_name=resolved_client_name)
            resolved_client_id = str(client["client_id"])
            client_secret = str(client.get("client_secret") or "")

        params: dict[str, str] = {
            "response_type": "code",
            "client_id": resolved_client_id,
            "redirect_uri": redirect_uri,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
            "state": state,
            "resource": meta.resource,
        }
        if scope:
            params["scope"] = scope
        auth_url = f"{meta.authorization_endpoint}?{urllib.parse.urlencode(params)}"
        print(f"Authorize {resolved_client_name} at:\n  {auth_url}", flush=True)
        if open_browser:
            with suppress(Exception):
                webbrowser.open(auth_url)

        if not done.wait(timeout=timeout_s):
            raise TimeoutError(f"Timed out waiting for OAuth callback after {timeout_s:.0f}s")
        if "error" in result:
            raise RuntimeError(f"OAuth authorization failed: {result['error']}")

        form: dict[str, str] = {
            "grant_type": "authorization_code",
            "code": result["code"],
            "redirect_uri": redirect_uri,
            "client_id": resolved_client_id,
            "code_verifier": verifier,
            "resource": meta.resource,
        }
        if client_secret:
            form["client_secret"] = client_secret
        tok_resp = _post_token_form(meta.token_endpoint, form)
        access_token = str(tok_resp.get("access_token") or "")
        if not access_token:
            raise RuntimeError(f"Token exchange did not return access_token: {tok_resp}")

        now = time.time()
        entry: dict[str, Any] = {
            "origin": norm_origin,
            "server_url": meta.resource,
            "client_id": resolved_client_id,
            "client_secret": client_secret,
            "authorization_endpoint": meta.authorization_endpoint,
            "token_endpoint": meta.token_endpoint,
            "registration_endpoint": meta.registration_endpoint,
            "access_token": access_token,
            "refresh_token": str(tok_resp.get("refresh_token") or ""),
            "token_type": str(tok_resp.get("token_type") or "Bearer"),
            "scope": str(tok_resp.get("scope") or scope),
            "expires_at": _compute_expires_at(tok_resp, now),
            "updated_at": now,
        }
        with _oauth_file_lock(path):
            store = load_oauth_store(path)
            store[norm_origin] = entry
            save_oauth_store(store, path)
        return entry
    finally:
        server.shutdown()
        server.server_close()


def refresh_oauth_token(
    origin: str,
    current_token: str = "",
    *,
    token_path: Path | str | None = None,
    timeout_s: float = 20.0,
) -> str:
    """Refresh the OAuth access token for `origin` under a file lock.

    Reloads `oauth.json` first: if another `pages-harness` process already rotated the
    token (`disk_token != current_token`), returns the disk token without calling the
    token endpoint. Otherwise exchanges `refresh_token` and atomically persists BOTH
    the new `access_token` and rotated `refresh_token` back to `oauth.json`.
    """
    norm_origin = normalize_origin(origin)
    path = _resolve_token_path(token_path)

    with _oauth_file_lock(path):
        store = load_oauth_store(path)
        entry = store.get(norm_origin)
        if not isinstance(entry, dict):
            return ""
        disk_tok = str(entry.get("access_token") or "")
        if disk_tok and current_token and disk_tok != current_token:
            return disk_tok

        refresh_tok = str(entry.get("refresh_token") or "")
        client_id = str(entry.get("client_id") or "")
        if not refresh_tok or not client_id:
            return "" if disk_tok == current_token else disk_tok

        token_endpoint = str(entry.get("token_endpoint") or f"{norm_origin}/oauth/token")
        server_url = str(entry.get("server_url") or f"{norm_origin}/mcp")
        form: dict[str, str] = {
            "grant_type": "refresh_token",
            "refresh_token": refresh_tok,
            "client_id": client_id,
            "resource": server_url,
        }
        client_secret = str(entry.get("client_secret") or "")
        if client_secret:
            form["client_secret"] = client_secret

        try:
            tok_resp = _post_token_form(token_endpoint, form, timeout_s=timeout_s)
        except Exception:  # noqa: BLE001
            return ""

        new_access = str(tok_resp.get("access_token") or "")
        if not new_access:
            return ""

        now = time.time()
        updated = dict(entry)
        updated["access_token"] = new_access
        new_refresh = str(tok_resp.get("refresh_token") or "")
        if new_refresh:
            updated["refresh_token"] = new_refresh
        if "scope" in tok_resp and tok_resp["scope"]:
            updated["scope"] = str(tok_resp["scope"])
        if "token_type" in tok_resp and tok_resp["token_type"]:
            updated["token_type"] = str(tok_resp["token_type"])
        exp = _compute_expires_at(tok_resp, now)
        if exp is not None:
            updated["expires_at"] = exp
        updated["updated_at"] = now

        store[norm_origin] = updated
        save_oauth_store(store, path)
        return new_access


def load_or_login_pages_oauth(
    origin: str,
    *,
    token_path: Path | str | None = None,
    interactive: bool = True,
    force_login: bool = False,
    open_browser: bool = True,
) -> tuple[str, str]:
    """Return `(mcp_server_url, access_token)` from `oauth.json`, refreshing or logging in."""
    norm_origin = normalize_origin(origin)
    path = _resolve_token_path(token_path)

    if not force_login:
        store = load_oauth_store(path)
        entry = store.get(norm_origin)
        if isinstance(entry, dict):
            server_url = str(entry.get("server_url") or f"{norm_origin}/mcp")
            access_token = str(entry.get("access_token") or "")
            expires_at = entry.get("expires_at")
            is_expired = False
            if expires_at is not None:
                try:
                    is_expired = time.time() >= float(expires_at) - 30.0
                except (TypeError, ValueError):
                    is_expired = False
            if is_expired and entry.get("refresh_token"):
                fresh = refresh_oauth_token(
                    norm_origin, current_token=access_token, token_path=path
                )
                if fresh:
                    return server_url, fresh
            if access_token and not is_expired:
                return server_url, access_token

    if interactive or force_login:
        entry = login_pages_oauth(norm_origin, token_path=path, open_browser=open_browser)
        return str(entry["server_url"]), str(entry["access_token"])

    raise RuntimeError(
        f"No valid OAuth token for {norm_origin} in {path}. "
        f"Run `pages-agents list --login --origin {norm_origin}` or pass `--pages-token`."
    )
