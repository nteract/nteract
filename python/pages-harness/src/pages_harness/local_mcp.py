"""Thread-safe local stdio MCP client for isolated `ephemeral_workerd` Pages servers.

Pairs the bundled Node stdio OAuth bridge (`_local_mcp_bridge.mjs`) with a blocking
`anyio` portal around an `mcp` stdio client. `anyio` and `mcp` are imported lazily inside
`PagesMCP.__init__` so importing `pages_harness` never requires the optional `mcp` extra.
"""

from __future__ import annotations

import json
import os
import shutil
import threading
from collections.abc import Mapping, Sequence
from contextlib import ExitStack
from datetime import timedelta
from pathlib import Path
from typing import Any

DEFAULT_LOCAL_ORIGIN = "http://localhost:9896"
DEFAULT_AGENT_NAME = "Pageling"
DEFAULT_AGENT_ICON = "feather"
DEFAULT_MCP_DRIVER = "Pages MCP"


def _resolve_agent_icon(
    agent_icon: str | None = None,
    env: Mapping[str, str] | None = None,
) -> str:
    """Resolve `X-Pages-Agent-Icon` (curated Lucide persona glyph from nteract#5679).

    Pass `agent_icon=""` explicitly to suppress the header.
    """
    if agent_icon is not None:
        return agent_icon.strip()
    source = os.environ if env is None else env
    if "PAGES_AGENT_ICON" in source:
        return source["PAGES_AGENT_ICON"].strip()
    return DEFAULT_AGENT_ICON


def _resolve_agent_name(
    agent_name: str | None = None,
    agent: str | None = None,
    env: Mapping[str, str] | None = None,
) -> str:
    source = os.environ if env is None else env
    for candidate in (
        agent_name,
        agent,
        source.get("PAGES_AGENT_NAME"),
        source.get("PAGES_AGENT"),
    ):
        if candidate is not None:
            cleaned = candidate.strip()
            if cleaned:
                return cleaned
    return DEFAULT_AGENT_NAME


def _resolve_mcp_driver(
    driver: str | None = None,
    env: Mapping[str, str] | None = None,
) -> str:
    source = os.environ if env is None else env
    for candidate in (
        driver,
        source.get("PAGES_MCP_DRIVER"),
        source.get("PAGES_DRIVER"),
    ):
        if candidate is not None:
            cleaned = candidate.strip()
            if cleaned:
                return cleaned
    return DEFAULT_MCP_DRIVER


def default_local_mcp_bridge() -> Path:
    """Return the bundled Node stdio bridge script path."""
    return Path(__file__).resolve().with_name("_local_mcp_bridge.mjs")


def _resolve_stdio_command(mcp_cmd: str | os.PathLike[str] | None) -> tuple[str, list[str]]:
    raw_cmd = str(default_local_mcp_bridge()) if mcp_cmd is None else os.fspath(mcp_cmd)
    cmd_path = Path(raw_cmd)
    if (
        cmd_path.suffix in {".mjs", ".js"}
        and cmd_path.is_file()
        and not os.access(cmd_path, os.X_OK)
    ):
        return shutil.which("node") or "node", [str(cmd_path)]
    return raw_cmd, []


def _parse_call_tool_result(res: Any) -> tuple[Any, bool, list[dict[str, Any]]]:
    is_err = bool(getattr(res, "is_error", False) or getattr(res, "isError", False))
    images: list[dict[str, Any]] = []
    content = getattr(res, "content", None) or []
    for block in content:
        if getattr(block, "type", None) == "image" and getattr(block, "data", None):
            mime = (
                getattr(block, "mimeType", None) or getattr(block, "mime_type", None) or "image/png"
            )
            images.append(
                {
                    "type": "image_url",
                    "image_url": {"url": f"data:{mime};base64,{block.data}"},
                }
            )

    structured = getattr(res, "structured_content", None)
    if structured is None:
        structured = getattr(res, "structuredContent", None)

    payload: Any
    if structured is not None:
        payload = structured
    else:
        parts = [getattr(b, "text", "") for b in content if getattr(b, "text", None)]
        text = "\n".join(parts)
        try:
            payload = json.loads(text)
        except ValueError:
            payload = text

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


class PagesMCP:
    """Thread-safe stdio MCP client wrapper for local Pages `ephemeral_workerd` instances."""

    def __init__(
        self,
        stack: ExitStack,
        mcp_cmd: str | os.PathLike[str] | None = None,
        origin: str | None = None,
        *,
        exposed_tools: Sequence[str] | None = None,
        agent_name: str | None = None,
        agent: str | None = None,
        agent_icon: str | None = None,
        driver: str | None = None,
        read_timeout_seconds: float = 120.0,
        client_name: str | None = None,
        client_version: str = "0.1.0",
        extra_env: Mapping[str, str] | None = None,
    ) -> None:
        try:
            import mcp as _mcp
            from anyio.from_thread import start_blocking_portal
            from mcp import StdioServerParameters
        except ImportError as exc:
            raise ImportError(
                "PagesMCP requires the optional `mcp` extra (`mcp>=1.2`, `anyio>=4.6`). "
                "Install with `pip install 'pages-harness[mcp]'` or `uv run --extra mcp`."
            ) from exc

        self._lock = threading.Lock()
        env = dict(os.environ)
        if extra_env:
            env.update(extra_env)

        resolved_origin = (origin or env.get("PAGES_ORIGIN") or DEFAULT_LOCAL_ORIGIN).rstrip("/")
        self.origin = resolved_origin

        resolved_agent = _resolve_agent_name(agent_name=agent_name, agent=agent, env=env)
        resolved_icon = _resolve_agent_icon(agent_icon=agent_icon, env=env)
        resolved_driver = _resolve_mcp_driver(driver=driver, env=env)
        resolved_client_name = (client_name or "").strip() or resolved_driver

        self.agent_name = resolved_agent
        self.agent_icon = resolved_icon
        self.driver = resolved_driver
        self.client_name = resolved_client_name

        env["PAGES_ORIGIN"] = resolved_origin
        env["PAGES_AGENT_NAME"] = resolved_agent
        env["PAGES_AGENT"] = resolved_agent
        env["PAGES_AGENT_ICON"] = resolved_icon
        env["PAGES_MCP_DRIVER"] = resolved_driver
        env["PAGES_DRIVER"] = resolved_driver

        command, cmd_args = _resolve_stdio_command(mcp_cmd)
        server_params = StdioServerParameters(command=command, args=cmd_args, env=env)

        self.portal: Any = stack.enter_context(start_blocking_portal())
        greeting: Any
        if hasattr(_mcp, "Client"):
            client_cls = _mcp.Client
            impl_cls = _mcp.Implementation
            self.client: Any = stack.enter_context(
                self.portal.wrap_async_context_manager(
                    client_cls(
                        server_params,
                        read_timeout_seconds=read_timeout_seconds,
                        client_info=impl_cls(name=resolved_client_name, version=client_version),
                    )
                )
            )
            greeting = self.client
        else:
            from mcp.client.stdio import stdio_client
            from mcp.types import Implementation

            # Only SDK v1 uses this path. Its ClientSession takes a timedelta,
            # unlike the same-named class in v2, where we use Client above.
            session_cls = getattr(_mcp, "ClientSession", None)
            if session_cls is None:
                raise ImportError("The installed mcp SDK exposes neither Client nor ClientSession")
            read_stream, write_stream = stack.enter_context(
                self.portal.wrap_async_context_manager(stdio_client(server_params))
            )
            self.client = stack.enter_context(
                self.portal.wrap_async_context_manager(
                    session_cls(
                        read_stream,
                        write_stream,
                        read_timeout_seconds=timedelta(seconds=read_timeout_seconds),
                        client_info=Implementation(
                            name=resolved_client_name, version=client_version
                        ),
                    )
                )
            )
            greeting = self.portal.call(self.client.initialize)

        # The guidance a real MCP host puts in the model's system prompt.
        self.instructions: str = getattr(greeting, "instructions", None) or ""

        raw_tools = self.portal.call(self._list_tools)
        allowed = set(exposed_tools) if exposed_tools is not None else None
        self.tool_schemas: dict[str, dict[str, Any]] = {}
        for tool in raw_tools:
            t_name = getattr(tool, "name", None)
            if not t_name:
                continue
            name_str = str(t_name)
            if allowed is not None and name_str not in allowed:
                continue
            schema = getattr(tool, "input_schema", None)
            if schema is None:
                schema = getattr(tool, "inputSchema", None)
            self.tool_schemas[name_str] = {
                "type": "function",
                "function": {
                    "name": name_str,
                    "description": getattr(tool, "description", None) or name_str,
                    "parameters": schema or {"type": "object", "properties": {}},
                },
            }
        self.tools: dict[str, dict[str, Any]] = self.tool_schemas

    async def _list_tools(self) -> list[Any]:
        tools: list[Any] = []
        cursor: str | None = None
        while True:
            page = await self.client.list_tools(cursor=cursor)
            tools.extend(getattr(page, "tools", None) or [])
            next_cursor = getattr(page, "next_cursor", None)
            if next_cursor is None:
                next_cursor = getattr(page, "nextCursor", None)
            if next_cursor is None:
                return tools
            cursor = next_cursor

    def call(
        self, name: str, args: dict[str, Any] | None = None
    ) -> tuple[Any, bool, list[dict[str, Any]]]:
        with self._lock:
            res = self.portal.call(self.client.call_tool, name, args or {})
        return _parse_call_tool_result(res)
