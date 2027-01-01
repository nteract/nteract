"""Zero-dependency stdlib Streamable-HTTP MCP client for live Pages servers.

Talks to any authenticated Pages MCP endpoint (e.g. `https://pages.kiloapps.io/mcp`,
`https://pages-dev.kiloapps.io/mcp`, `https://draft.quill.pub/mcp`, or an ephemeral
`workerd` instance) with thread-safe single-flight OAuth 401 refresh, MCP session 404
recovery, incremental SSE parsing, and contract parity with `PagesMCP`.
"""

from __future__ import annotations

import json
import threading
import urllib.error
import urllib.request
from collections.abc import Callable, Sequence
from typing import Any

from pages_harness.local_mcp import (
    _resolve_agent_icon,
    _resolve_agent_name,
    _resolve_mcp_driver,
)
from pages_harness.pages_oauth import DEFAULT_USER_AGENT

MCP_PROTOCOL_VERSION = "2025-03-26"
SUPPORTED_MCP_PROTOCOL_VERSIONS = frozenset(
    {
        "2024-11-05",
        "2025-03-26",
        "2025-06-18",
        "2025-11-25",
        "2026-07-28",
    }
)
DEFAULT_MAX_TOOL_PAGES = 100


class _SessionRotatedError(Exception):
    """Internal signal that a session rotated before replaying a cursor-bound request."""


def _parse_http_tool_result(res: dict[str, Any]) -> tuple[Any, bool, list[dict[str, Any]]]:
    """Parse an MCP `tools/call` result dict into `(payload, is_err, image_url_blocks)`.

    Matches `local_mcp._parse_call_tool_result`: prefers `structuredContent`, otherwise
    parses joined text blocks (returning `""` for image-only responses so raw base64 is
    never duplicated in text), and flags Pages-style `{code, message}` refusal dicts when
    `applied is not True`.
    """
    is_err = bool(res.get("isError") or res.get("is_error"))
    images: list[dict[str, Any]] = []
    content = res.get("content") or []
    texts: list[str] = []
    if isinstance(content, list):
        for block in content:
            if not isinstance(block, dict):
                continue
            btype = block.get("type")
            if btype == "image" and block.get("data"):
                mime = block.get("mimeType") or block.get("mime_type") or "image/png"
                images.append(
                    {
                        "type": "image_url",
                        "image_url": {"url": f"data:{mime};base64,{block['data']}"},
                    }
                )
            elif btype == "text" and isinstance(block.get("text"), str) and block["text"]:
                texts.append(block["text"])

    structured = res.get("structuredContent")
    if structured is None:
        structured = res.get("structured_content")

    payload: Any
    if structured is not None:
        payload = structured
    else:
        joined = "\n".join(texts)
        try:
            payload = json.loads(joined) if joined else ""
        except ValueError:
            payload = joined

    if isinstance(payload, dict) and (
        payload.get("error")
        or (
            isinstance(payload.get("code"), str)
            and payload.get("code")
            and isinstance(payload.get("message"), str)
            and payload.get("applied") is not True
        )
    ):
        is_err = True
    return payload, is_err, images


def _iter_sse_events(resp: Any) -> Any:
    """Yield decoded SSE event payloads incrementally without waiting for persistent stream EOF."""
    data_lines: list[str] = []
    readline = getattr(resp, "readline", None)
    if callable(readline):
        while True:
            raw_line = readline()
            if not raw_line:
                break
            line = (
                raw_line.decode("utf-8", errors="replace")
                if isinstance(raw_line, (bytes, bytearray))
                else str(raw_line)
            )
            line = line.rstrip("\r\n")
            if line == "":
                if data_lines:
                    yield "\n".join(data_lines)
                    data_lines = []
                continue
            if line.startswith("data:"):
                val = line[5:]
                if val.startswith(" "):
                    val = val[1:]
                data_lines.append(val)
    else:
        raw = resp.read()
        text = (
            raw.decode("utf-8", errors="replace")
            if isinstance(raw, (bytes, bytearray))
            else str(raw)
        )
        for line in text.splitlines():
            if line == "":
                if data_lines:
                    yield "\n".join(data_lines)
                    data_lines = []
                continue
            if line.startswith("data:"):
                val = line[5:]
                if val.startswith(" "):
                    val = val[1:]
                data_lines.append(val)
    if data_lines:
        yield "\n".join(data_lines)


def _match_jsonrpc_message(obj: Any, expected_id: int) -> dict[str, Any] | None:
    if isinstance(obj, dict) and obj.get("id") == expected_id:
        return obj
    if isinstance(obj, list):
        for item in obj:
            if isinstance(item, dict) and item.get("id") == expected_id:
                return item
    return None


class StreamableHttpPagesMCP:
    """Thread-safe stdlib Streamable-HTTP MCP client for remote or local Pages endpoints."""

    def __init__(
        self,
        server_url: str,
        access_token: str,
        *,
        refresh_token_fn: Callable[[], str] | None = None,
        exposed_tools: Sequence[str] | None = None,
        agent_name: str | None = None,
        agent: str | None = None,
        agent_icon: str | None = None,
        driver: str | None = None,
        client_name: str | None = None,
        client_version: str = "0.1.0",
        user_agent: str = DEFAULT_USER_AGENT,
        timeout_s: float = 60.0,
        max_tool_pages: int = DEFAULT_MAX_TOOL_PAGES,
    ) -> None:
        self.server_url = server_url
        self._token = access_token
        self._refresh_token_fn = refresh_token_fn
        self._exposed_tools = set(exposed_tools) if exposed_tools is not None else None
        self.agent_name = _resolve_agent_name(agent_name=agent_name, agent=agent)
        self._agent = self.agent_name
        self.agent_icon = _resolve_agent_icon(agent_icon)
        self._agent_icon = self.agent_icon
        self.driver = _resolve_mcp_driver(driver)
        self._driver = self.driver
        self.client_name = (client_name or "").strip() or self.driver
        self.client_version = client_version
        self._user_agent = user_agent
        self._timeout_s = timeout_s
        self._max_tool_pages = max(1, int(max_tool_pages))
        self._session_id: str | None = None
        self._handshake_ready = False
        self._session_generation = 0
        self._req_id = 0
        # RLock serializes the complete RPC + refresh/reinit lifecycle across threads.
        self._lock = threading.RLock()
        self.protocol_version: str = MCP_PROTOCOL_VERSION
        self.instructions: str = ""
        self.tool_schemas: dict[str, dict[str, Any]] = {}
        self.tools: dict[str, dict[str, Any]] = self.tool_schemas
        self._initialize()

    def _build_headers(self, *, include_protocol_version: bool = True) -> dict[str, str]:
        headers = {
            "Authorization": f"Bearer {self._token}",
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "User-Agent": self._user_agent,
            "X-Pages-Agent": self._agent,
            "X-Pages-Driver": self._driver,
        }
        if self._agent_icon:
            headers["X-Pages-Agent-Icon"] = self._agent_icon
        if self._session_id:
            headers["Mcp-Session-Id"] = self._session_id
        if include_protocol_version and self.protocol_version >= "2025-06-18":
            headers["MCP-Protocol-Version"] = self.protocol_version
        return headers

    def _post_rpc(
        self,
        body: dict[str, Any],
        *,
        expected_id: int | None,
        include_protocol_version: bool = True,
    ) -> dict[str, Any]:
        req = urllib.request.Request(
            self.server_url,
            data=json.dumps(body).encode("utf-8"),
            headers=self._build_headers(include_protocol_version=include_protocol_version),
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=self._timeout_s) as resp:
            sid = resp.headers.get("Mcp-Session-Id")
            if sid:
                self._session_id = sid
            if expected_id is None:
                # Notifications (e.g. notifications/initialized) commonly return
                # HTTP 202 with an empty body.
                resp.read()
                return {}
            ctype = (resp.headers.get("Content-Type") or "").lower()
            if "text/event-stream" in ctype:
                for event_payload in _iter_sse_events(resp):
                    if not event_payload.strip():
                        continue
                    try:
                        parsed = json.loads(event_payload)
                    except ValueError as exc:
                        raise RuntimeError(f"Malformed JSON in MCP SSE event: {exc}") from exc
                    matched = _match_jsonrpc_message(parsed, expected_id)
                    if matched is not None:
                        return matched
                raise RuntimeError(
                    f"MCP SSE stream ended without a JSON-RPC response for id={expected_id}"
                )
            raw = resp.read().decode("utf-8", errors="replace")
            if not raw.strip():
                raise RuntimeError(f"Empty MCP HTTP response for id={expected_id}")
            try:
                parsed = json.loads(raw)
            except ValueError as exc:
                raise RuntimeError(f"Malformed JSON in MCP HTTP response: {exc}") from exc
            matched = _match_jsonrpc_message(parsed, expected_id)
            if matched is None:
                raise RuntimeError(f"MCP HTTP response id mismatch (expected id={expected_id})")
            return matched

    def _handshake(self, *, allow_refresh: bool = True) -> None:
        """Run `initialize` + `notifications/initialized` and mark session ready."""
        self._handshake_ready = False
        self._session_id = None
        init_resp = self._rpc(
            "initialize",
            {
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": self.client_name, "version": self.client_version},
            },
            _allow_refresh=allow_refresh,
            _allow_session_retry=False,
        )
        if "error" in init_resp:
            raise RuntimeError(f"MCP initialize failed: {init_resp['error']}")
        init_result = init_resp.get("result")
        if not isinstance(init_result, dict):
            raise RuntimeError(f"MCP initialize returned invalid result: {init_result!r}")
        proto = init_result.get("protocolVersion")
        if proto is not None:
            if not isinstance(proto, str) or proto.strip() not in SUPPORTED_MCP_PROTOCOL_VERSIONS:
                raise RuntimeError(f"Unsupported MCP protocolVersion: {proto!r}")
            self.protocol_version = proto.strip()
        instr = init_result.get("instructions")
        self.instructions = instr if isinstance(instr, str) else ""

        # Complete the MCP handshake with an ID-less notifications/initialized notification.
        self._post_rpc(
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            expected_id=None,
            include_protocol_version=True,
        )
        self._session_generation += 1
        self._handshake_ready = True

    def _rpc(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        *,
        _allow_refresh: bool = True,
        _allow_session_retry: bool = True,
        _replay_after_rotation: bool = True,
    ) -> dict[str, Any]:
        with self._lock:
            if method != "initialize" and not self._handshake_ready:
                self._handshake(allow_refresh=_allow_refresh)
            self._req_id += 1
            rid = self._req_id
            body: dict[str, Any] = {"jsonrpc": "2.0", "id": rid, "method": method}
            if params is not None:
                body["params"] = params
            had_session = self._session_id is not None
            try:
                return self._post_rpc(
                    body,
                    expected_id=rid,
                    include_protocol_version=(method != "initialize"),
                )
            except urllib.error.HTTPError as exc:
                if exc.code == 401 and _allow_refresh and self._refresh_token_fn is not None:
                    fresh = self._refresh_token_fn()
                    if fresh:
                        self._token = fresh
                        self._session_id = None
                        self._handshake_ready = False
                        if method != "initialize":
                            self._handshake(allow_refresh=False)
                            if not _replay_after_rotation:
                                raise _SessionRotatedError from exc
                        return self._post_rpc(
                            body,
                            expected_id=rid,
                            include_protocol_version=(method != "initialize"),
                        )
                if (
                    exc.code == 404
                    and had_session
                    and _allow_session_retry
                    and method != "initialize"
                ):
                    # MCP Streamable HTTP: 404 for an existing session requires
                    # establishing a new session.
                    self._session_id = None
                    self._handshake_ready = False
                    self._handshake(allow_refresh=False)
                    if not _replay_after_rotation:
                        raise _SessionRotatedError from exc
                    return self._post_rpc(
                        body,
                        expected_id=rid,
                        include_protocol_version=True,
                    )
                raise

    def _discover_tools(self) -> dict[str, dict[str, Any]]:
        for attempt in range(2):
            schemas: dict[str, dict[str, Any]] = {}
            cursor: str | None = None
            seen_cursors: set[str] = set()
            pages = 0
            restarted = False
            while True:
                pages += 1
                if pages > self._max_tool_pages:
                    raise RuntimeError(
                        f"MCP tools/list exceeded max_tool_pages={self._max_tool_pages}"
                    )
                params: dict[str, Any] = {"cursor": cursor} if cursor is not None else {}
                try:
                    listed = self._rpc(
                        "tools/list",
                        params,
                        _replay_after_rotation=(cursor is None),
                    )
                except _SessionRotatedError:
                    # Session rotated mid-pagination; restart from page 1
                    # without replaying stale cursor.
                    restarted = True
                    break
                if "error" in listed:
                    raise RuntimeError(f"MCP tools/list failed: {listed['error']}")
                result = listed.get("result")
                if not isinstance(result, dict):
                    raise RuntimeError(f"MCP tools/list returned invalid result: {result!r}")
                tools = result.get("tools") or []
                for t in tools:
                    if not isinstance(t, dict) or not t.get("name"):
                        continue
                    name_str = str(t["name"])
                    if self._exposed_tools is not None and name_str not in self._exposed_tools:
                        continue
                    schemas[name_str] = {
                        "type": "function",
                        "function": {
                            "name": name_str,
                            "description": str(t.get("description") or ""),
                            "parameters": t.get("inputSchema")
                            or {"type": "object", "properties": {}},
                        },
                    }
                next_cursor = result.get("nextCursor")
                if next_cursor is None:
                    next_cursor = result.get("next_cursor")
                if next_cursor is None or next_cursor == "":
                    return schemas
                if not isinstance(next_cursor, str):
                    raise RuntimeError(
                        f"MCP tools/list returned non-string nextCursor: {next_cursor!r}"
                    )
                if next_cursor in seen_cursors:
                    raise RuntimeError(f"MCP tools/list cursor cycle detected: {next_cursor!r}")
                seen_cursors.add(next_cursor)
                cursor = next_cursor
            if restarted and attempt == 0:
                continue
            raise RuntimeError("MCP tools/list failed to stabilize across session rotation")
        raise RuntimeError("MCP tools/list discovery failed")

    def _initialize(self) -> None:
        with self._lock:
            self._handshake(allow_refresh=True)
            schemas = self._discover_tools()
            self.tool_schemas = schemas
            self.tools = self.tool_schemas

    def call(
        self,
        name: str,
        arguments: dict[str, Any] | None = None,
    ) -> tuple[Any, bool, list[dict[str, Any]]]:
        try:
            resp = self._rpc("tools/call", {"name": name, "arguments": arguments or {}})
        except Exception as exc:  # noqa: BLE001
            return {"error": str(exc)}, True, []
        if "error" in resp:
            return resp["error"], True, []
        res = resp.get("result")
        if not isinstance(res, dict):
            return {"error": f"Invalid MCP tools/call result: {res!r}"}, True, []
        return _parse_http_tool_result(res)
