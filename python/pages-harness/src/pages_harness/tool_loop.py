"""Shared Pages MCP + MontyRepl tool schemas and per-trial tool dispatcher.

Framework-agnostic (plain OpenAI function-calling schemas + pure Python dispatch)
so OpenAI/Kilo Gateway evals, SFT teacher rollouts, Tinker GRPO trainers, and
future Cloudflare Worker or pydantic-ai runtimes share the exact same tool schemas,
workspace scoping rules, and OutputManifest[] contract.
"""

from __future__ import annotations

import json
import os
import threading
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from pages_harness.monty_repl import (
    RUN_PYTHON_TOOL_SCHEMA,
    RUN_PYTHON_WITH_RECORDS_TOOL_SCHEMA,
    MontyExtension,
    build_run_python_tool_schema,
)
from pages_harness.records import READ_RECORD_TOOL_SCHEMA, SEARCH_RECORDS_TOOL_SCHEMA, RecordLibrary
from pages_harness.render_inspect import (
    INSPECT_RENDER_LINK_TOOL_SCHEMA,
    HeadlessRenderVerifier,
    inspect_render_link,
)
from pages_harness.repl_output import (
    DEFAULT_MAX_REPL_IMAGE_BYTES,
    DEFAULT_MAX_REPL_IMAGES,
    DEFAULT_REPL_CHARS,
    _extract_repl_images_indexed,
    _strip_inline_images_for_json,
    format_repl_output,
)
from pages_harness.thread_presence import ThreadPresenceReporter

DEFAULT_WORKSPACE_MCP_TOOLS: tuple[str, ...] = (
    "list_pages",
    "search_pages",
    "read_page",
    "read_asset",
    "edit_page",
    "list_page_comments",
    "manage_page_comment",
)

NEUTRAL_ANALYST_SYSTEM = (
    "You are a helpful data and document analyst with access to nteract Pages tools "
    "and a sandboxed Python environment. Use the available tools to fulfill the user's request."
)

DEFAULT_USER_AGENT = "pages-harness/0.1"


def build_docs_tool_schema(origin: str) -> dict[str, Any]:
    """Build the OpenAI function schema for `read_pages_docs` bound to `origin`."""
    base = origin.rstrip("/")
    return {
        "type": "function",
        "function": {
            "name": "read_pages_docs",
            "description": (
                f"Fetch live nteract Pages documentation ({base}/llms.txt, "
                f"{base}/llms/views.txt, {base}/llms/libraries.txt, "
                f"{base}/llms/vega-lite.txt, etc.)."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "url": {
                        "type": "string",
                        "description": f"Full URL under {base}/llms.txt or {base}/llms/*",
                    },
                    "offset": {
                        "type": "integer",
                        "description": "Optional character offset (default 0)",
                    },
                    "max_chars": {
                        "type": "integer",
                        "description": "Optional max characters to return (default 14000)",
                    },
                },
            },
        },
    }


_LLMS_INDEX_LOCK = threading.Lock()
_LLMS_INDEX_CACHE: dict[tuple[str, str], tuple[str | None, str]] = {}


def _normalize_override_dir(llms_override_dir: Path | str | None) -> Path | None:
    if llms_override_dir is None:
        return None
    if isinstance(llms_override_dir, str) and not llms_override_dir.strip():
        return None
    return Path(llms_override_dir).expanduser().resolve()


def _validate_llms_target(
    origin: str, url: str | None
) -> tuple[str | None, str | None, str | None]:
    base = origin.rstrip("/")
    raw = (url or f"{base}/llms.txt").strip()
    target = f"{base}{raw}" if raw.startswith("/") else raw
    base_parts = urllib.parse.urlsplit(base)
    parts = urllib.parse.urlsplit(target)
    if parts.scheme != base_parts.scheme or parts.netloc.lower() != base_parts.netloc.lower():
        return None, None, f"Error: only {base}/llms.txt and /llms/* guides can be read."

    raw_path = parts.path
    decoded_path = urllib.parse.unquote(raw_path)
    if "\x00" in raw_path or "\x00" in decoded_path or "\\" in raw_path or "\\" in decoded_path:
        return (
            None,
            None,
            f"Error: invalid path {raw_path!r}; only {base}/llms.txt and /llms/* guides "
            "can be read.",
        )

    raw_segments = raw_path.split("/")
    decoded_segments = decoded_path.split("/")
    if (
        ".." in raw_segments
        or "." in raw_segments
        or ".." in decoded_segments
        or "." in decoded_segments
    ):
        return None, None, f"Error: path traversal is not allowed in {raw_path!r}."

    if "//" in decoded_path:
        return None, None, f"Error: only {base}/llms.txt and /llms/* guides can be read."

    if decoded_path != "/llms.txt" and not (
        decoded_path.startswith("/llms/")
        and len(decoded_path) > len("/llms/")
        and not decoded_path.endswith("/")
    ):
        return None, None, f"Error: only {base}/llms.txt and /llms/* guides can be read."

    return target, decoded_path, None


def _read_llms_override(llms_override_dir: Path | str | None, normalized_path: str) -> str | None:
    root = _normalize_override_dir(llms_override_dir)
    if root is None or not root.is_dir():
        return None

    if normalized_path == "/llms.txt":
        candidates = [root / "llms.txt"]
    elif normalized_path.startswith("/llms/"):
        sub = normalized_path[len("/llms/") :]
        candidates = [root / sub, root / "llms" / sub]
    else:
        return None

    for cand in candidates:
        resolved = cand.resolve()
        if not resolved.is_relative_to(root):
            raise ValueError(f"override path {normalized_path!r} escapes llms_override_dir")
        if resolved.is_file():
            return resolved.read_text(encoding="utf-8", errors="replace")
    return None


def fetch_pages_llms_index(
    origin: str,
    *,
    timeout_s: float = 20.0,
    force_refresh: bool = False,
    llms_override_dir: Path | str | None = None,
) -> str:
    """Fetch `{origin}/llms.txt` with thread-safe, dist-aware ETag caching.

    - When `llms_override_dir` contains `llms.txt`, returns that local file directly.
    - Keyed by `(origin, os.environ.get("PAGES_DIST_DIR", ""))` so switching
      ephemeral `workerd` release builds on a reused port never serves stale docs.
    - When `force_refresh=True` and an ETag/Last-Modified was cached, sends
      `If-None-Match` so HTTP 304 reuses the cached body without re-downloading.
    """
    override = _read_llms_override(llms_override_dir, "/llms.txt")
    if override is not None:
        return override

    base = origin.rstrip("/")
    cache_key = (base, os.environ.get("PAGES_DIST_DIR", ""))
    url = f"{base}/llms.txt"
    with _LLMS_INDEX_LOCK:
        cached_etag, cached_text = _LLMS_INDEX_CACHE.get(cache_key, (None, ""))
    if cached_text and not force_refresh:
        return cached_text
    headers = {"User-Agent": DEFAULT_USER_AGENT}
    if cached_etag:
        headers["If-None-Match"] = cached_etag
    try:
        req = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            text = resp.read().decode("utf-8", errors="replace")
            etag = resp.headers.get("ETag") or resp.headers.get("Last-Modified")
            with _LLMS_INDEX_LOCK:
                _LLMS_INDEX_CACHE[cache_key] = (etag, text)
            return text
    except urllib.error.HTTPError as exc:
        if exc.code == 304 and cached_text:
            return cached_text
        raise


def read_pages_docs(
    origin: str,
    url: str | None = None,
    offset: int = 0,
    max_chars: int = 14000,
    timeout_s: float = 20.0,
    llms_override_dir: Path | str | None = None,
) -> str:
    """Fetch `/llms.txt` or `/llms/*` from `llms_override_dir` (when present) or live `origin`."""
    target, normalized_path, err = _validate_llms_target(origin, url)
    if err is not None or target is None or normalized_path is None:
        return err or f"Error: only {origin.rstrip('/')}/llms.txt and /llms/* guides can be read."

    try:
        text = _read_llms_override(llms_override_dir, normalized_path)
    except (OSError, ValueError) as exc:
        return f"Error: {exc}"

    if text is None:
        try:
            req = urllib.request.Request(target, headers={"User-Agent": DEFAULT_USER_AGENT})
            with urllib.request.urlopen(req, timeout=timeout_s) as resp:
                text = resp.read().decode("utf-8", errors="replace")
        except Exception as exc:
            return f"Error: {exc}"

    off = max(0, int(offset or 0))
    lim = max(1000, min(40000, int(max_chars or 14000)))
    chunk = text[off : off + lim]
    if off + lim < len(text):
        chunk += f"\n\n[truncated; total_chars={len(text)}, next_offset={off + lim}]"
    return chunk


def build_pageling_tools(
    mcp_tool_schemas: dict[str, dict[str, Any]],
    origin: str,
    exposed_mcp_tools: Sequence[str] = DEFAULT_WORKSPACE_MCP_TOOLS,
    include_python: bool = True,
    include_docs: bool = True,
    include_records: bool = False,
    records_in_monty: bool = False,
    monty_extensions: Sequence[MontyExtension] = (),
    include_render_inspect: bool = False,
) -> list[dict[str, Any]]:
    """Assemble the canonical OpenAI tool list for a Pageling rollout."""
    tools: list[dict[str, Any]] = []
    if include_docs:
        tools.append(build_docs_tool_schema(origin))
    if include_python:
        if monty_extensions:
            tools.append(build_run_python_tool_schema(monty_extensions))
        else:
            tools.append(
                RUN_PYTHON_WITH_RECORDS_TOOL_SCHEMA if records_in_monty else RUN_PYTHON_TOOL_SCHEMA
            )
    has_records_ext = records_in_monty or any(e.name == "records" for e in monty_extensions)
    if include_records and not has_records_ext:
        tools.append(SEARCH_RECORDS_TOOL_SCHEMA)
        tools.append(READ_RECORD_TOOL_SCHEMA)
    for name in exposed_mcp_tools:
        if name in mcp_tool_schemas:
            tools.append(mcp_tool_schemas[name])
    if include_render_inspect:
        tools.append(INSPECT_RENDER_LINK_TOOL_SCHEMA)
    return tools


@dataclass
class ToolDispatchStats:
    tool_calls: int = 0
    tool_errors: int = 0
    both_id_errs: int = 0
    read_asset_calls: int = 0
    used_cursor: bool = False
    used_image_read: bool = False
    used_workspace_tool: bool = False
    python_calls: int = 0
    docs_calls: int = 0
    record_calls: int = 0
    render_inspect_calls: int = 0
    ops_used: list[str] = field(default_factory=list)
    captured_sources: dict[str, dict[str, str]] = field(default_factory=dict)


class PagesToolDispatcher:
    """Workspace-scoped tool dispatcher shared across evals, SFT, and Tinker GRPO."""

    def __init__(
        self,
        mcp: Any,
        origin: str,
        project_id: str,
        allowed_pages: set[str],
        repl: Any = None,
        exposed_mcp_tools: Sequence[str] = DEFAULT_WORKSPACE_MCP_TOOLS,
        max_tool_output_chars: int | None = None,
        max_docs_calls: int | None = None,
        docs_fetcher: Callable[..., str] = read_pages_docs,
        record_library: RecordLibrary | None = None,
        presence: ThreadPresenceReporter | None = None,
        enable_render_inspect: bool = False,
        render_verifier: HeadlessRenderVerifier | None = None,
        render_inspect_screenshots: bool = False,
        llms_override_dir: Path | str | None = None,
        preview_repl_output: bool = False,
        attach_repl_images: bool = False,
        max_repl_images: int = DEFAULT_MAX_REPL_IMAGES,
        max_repl_image_bytes: int = DEFAULT_MAX_REPL_IMAGE_BYTES,
    ) -> None:
        self.mcp = mcp
        self.origin = origin
        self.project_id = project_id
        self.allowed_pages = set(allowed_pages)
        self.repl = repl
        self.preview_repl_output = preview_repl_output
        self.attach_repl_images = bool(attach_repl_images)
        self.max_repl_images = int(max_repl_images)
        self.max_repl_image_bytes = int(max_repl_image_bytes)
        self.exposed_mcp_tools = set(exposed_mcp_tools)
        self.max_tool_output_chars = max_tool_output_chars
        self.max_docs_calls = max_docs_calls
        self._docs_fetcher = docs_fetcher
        self.record_library = record_library
        self.presence = presence
        self.enable_render_inspect = bool(enable_render_inspect)
        self.render_verifier = render_verifier
        self.render_inspect_screenshots = bool(render_inspect_screenshots)
        self.llms_override_dir = _normalize_override_dir(llms_override_dir)
        self.stats = ToolDispatchStats()

    def _clip(self, text: str) -> str:
        if (
            self.max_tool_output_chars
            and self.max_tool_output_chars > 0
            and len(text) > self.max_tool_output_chars
        ):
            return text[: self.max_tool_output_chars]
        return text

    def dispatch(
        self, name: str, raw_args: str | dict[str, Any] | None
    ) -> tuple[str, bool, list[dict[str, Any]]]:
        """Execute one tool call. Returns `(content_str, is_error, attached_images)`."""
        self.stats.tool_calls += 1
        try:
            args = json.loads(raw_args) if isinstance(raw_args, str) else (raw_args or {})
            if not isinstance(args, dict):
                raise ValueError("arguments must be a JSON object")
        except ValueError as exc:
            self.stats.tool_errors += 1
            return json.dumps({"error": str(exc)}), True, []

        if self.presence is not None:
            self.presence.on_tool_start(name, args)

        try:
            return self._dispatch_parsed(name, args)
        finally:
            if self.presence is not None and name not in (
                "manage_page_comment",
                "reply_page_comment",
            ):
                self.presence.report("thinking")

    def _dispatch_parsed(
        self, name: str, args: dict[str, Any]
    ) -> tuple[str, bool, list[dict[str, Any]]]:
        if name == "read_pages_docs":
            if self.max_docs_calls is not None and self.stats.docs_calls >= self.max_docs_calls:
                self.stats.tool_errors += 1
                return (
                    (
                        "Error: read_pages_docs limit reached "
                        f"({self.max_docs_calls}/{self.max_docs_calls}). "
                        "Proceed using the documentation already retrieved."
                    ),
                    True,
                    [],
                )
            self.stats.docs_calls += 1
            docs_kwargs: dict[str, Any] = {
                "url": args.get("url"),
                "offset": args.get("offset", 0),
                "max_chars": args.get("max_chars", 14000),
            }
            if self.llms_override_dir is not None:
                docs_kwargs["llms_override_dir"] = self.llms_override_dir
            out = self._docs_fetcher(self.origin, **docs_kwargs)
            is_err = out.startswith("Error: ")
            if is_err:
                self.stats.tool_errors += 1
            return self._clip(out), is_err, []

        if name == "run_python":
            if self.repl is None:
                self.stats.tool_errors += 1
                return json.dumps({"error": "run_python is not enabled for this trial"}), True, []
            self.stats.python_calls += 1
            rec = self.repl.execute(str(args.get("code") or ""))
            self.stats.record_calls += int(rec.get("record_calls") or 0)
            is_err = rec.get("status") not in ("ok", "done")
            if is_err:
                self.stats.tool_errors += 1
            if self.attach_repl_images:
                imgs, attached_keys = _extract_repl_images_indexed(
                    rec,
                    max_images=self.max_repl_images,
                    max_total_bytes=self.max_repl_image_bytes,
                )
            else:
                imgs, attached_keys = [], set()
            if self.preview_repl_output:
                raw_limit = self.max_tool_output_chars
                limit = (
                    min(raw_limit, DEFAULT_REPL_CHARS)
                    if raw_limit and raw_limit > 0
                    else DEFAULT_REPL_CHARS
                )
                return format_repl_output(rec, max_chars=limit), is_err, imgs
            raw_outputs = rec.get("outputs") or []
            tool_out = {
                "status": rec.get("status"),
                "outputs": _strip_inline_images_for_json(raw_outputs, attached_keys),
                "source_revisions": rec.get("source_revisions") or {},
            }
            return self._clip(json.dumps(tool_out, ensure_ascii=False)), is_err, imgs

        if name in ("search_records", "read_record"):
            if self.record_library is None:
                self.stats.tool_errors += 1
                return json.dumps({"error": f"{name} is not enabled for this trial"}), True, []
            self.stats.record_calls += 1
            if name == "search_records":
                hits = self.record_library.search(
                    str(args.get("query") or ""),
                    fiscal_year=args.get("fiscal_year"),
                    agency=args.get("agency"),
                    limit=int(args.get("limit") or 8),
                )
                return self._clip(json.dumps({"hits": hits}, ensure_ascii=False)), False, []
            doc_id = str(args.get("doc_id") or "")
            page_no = int(args.get("page") or 0)
            res = self.record_library.read_page(
                doc_id, page_no, max_chars=int(args.get("max_chars") or 12000)
            )
            is_err = "error" in res
            if is_err:
                self.stats.tool_errors += 1
            return self._clip(json.dumps(res, ensure_ascii=False)), is_err, []

        if name == "inspect_render_link":
            if not self.enable_render_inspect:
                self.stats.tool_errors += 1
                return (
                    json.dumps({"error": "inspect_render_link is not enabled for this trial"}),
                    True,
                    [],
                )
            url = str(args.get("url") or "").strip()
            page_id = str(args.get("page_id") or "").strip()
            view_id = str(args.get("view_id") or "").strip()
            if not url:
                if not page_id:
                    self.stats.tool_errors += 1
                    return (
                        json.dumps({"ok": False, "error": "page_id or url is required"}),
                        True,
                        [],
                    )
                if page_id not in self.allowed_pages:
                    self.stats.tool_errors += 1
                    return (
                        json.dumps(
                            {"ok": False, "error": f"page_id {page_id!r} not in this workspace"}
                        ),
                        True,
                        [],
                    )
                self.stats.render_inspect_calls += 1
                read_args: dict[str, Any] = {"page_id": page_id, "render": "link"}
                if view_id:
                    read_args["view_id"] = view_id
                try:
                    link_res, link_err, *_ = self.mcp.call("read_page", read_args)
                except Exception as exc:
                    self.stats.tool_errors += 1
                    return (
                        self._clip(
                            json.dumps(
                                {"ok": False, "error": f"failed to mint render link: {exc}"},
                                ensure_ascii=False,
                            )
                        ),
                        True,
                        [],
                    )
                minted_url = link_res.get("url") if isinstance(link_res, dict) else None
                if link_err or not isinstance(minted_url, str) or not minted_url.strip():
                    self.stats.tool_errors += 1
                    if isinstance(link_res, dict) and link_res.get("error"):
                        detail = str(link_res["error"])
                    elif link_err:
                        detail = str(link_res)
                    else:
                        detail = f"read_page(render='link') returned no url: {link_res}"
                    return (
                        self._clip(
                            json.dumps(
                                {"ok": False, "error": f"failed to mint render link: {detail}"},
                                ensure_ascii=False,
                            )
                        ),
                        True,
                        [],
                    )
                url = minted_url.strip()
            else:
                self.stats.render_inspect_calls += 1
            req_shot = True if args.get("screenshot") is None else bool(args.get("screenshot"))
            want_screenshot = bool(self.render_inspect_screenshots and req_shot)
            theme_arg = args.get("theme")
            theme = (
                theme_arg if isinstance(theme_arg, str) and theme_arg in ("light", "dark") else None
            )
            try:
                payload, imgs = inspect_render_link(
                    url,
                    allowed_origin=self.origin,
                    screenshot=want_screenshot,
                    theme=theme,
                    verifier=self.render_verifier,
                )
            except Exception as exc:
                self.stats.tool_errors += 1
                return (
                    self._clip(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False)),
                    True,
                    [],
                )
            is_err = not bool(payload.get("ok"))
            if is_err:
                self.stats.tool_errors += 1
            return self._clip(json.dumps(payload, ensure_ascii=False)), is_err, list(imgs or [])

        if name not in self.exposed_mcp_tools:
            self.stats.tool_errors += 1
            return json.dumps({"error": f"tool {name!r} not available"}), True, []

        if name in ("list_pages", "search_pages"):
            self.stats.used_workspace_tool = True
            args = {**args, "project_id": self.project_id}
        else:
            if args.get("page_id") and args.get("project_id"):
                self.stats.tool_errors += 1
                self.stats.both_id_errs += 1
                return json.dumps({"error": "Pass page_id or project_id, never both."}), True, []
            pid_arg = args.get("page_id")
            prj_arg = args.get("project_id")
            if prj_arg and prj_arg != self.project_id:
                self.stats.tool_errors += 1
                return json.dumps({"error": "project_id out of scope"}), True, []
            if pid_arg and pid_arg not in self.allowed_pages:
                self.stats.tool_errors += 1
                return json.dumps({"error": f"page_id {pid_arg!r} not in this workspace"}), True, []

        if name == "read_asset":
            self.stats.read_asset_calls += 1
            if args.get("cursor"):
                self.stats.used_cursor = True
            if args.get("asset_id"):
                self.stats.used_image_read = True
        elif name == "read_page" and args.get("include_images"):
            self.stats.used_image_read = True
        elif name == "edit_page":
            for op in args.get("operations") or []:
                if isinstance(op, dict):
                    if op.get("op"):
                        self.stats.ops_used.append(str(op["op"]))
                    if (
                        op.get("op") == "set_source"
                        and op.get("source_id")
                        and isinstance(op.get("text"), str)
                    ):
                        self.stats.captured_sources[op["source_id"]] = {
                            "text": op["text"],
                            "media_type": str(op.get("media_type", "text/plain")),
                        }

        payload, is_err, imgs = self.mcp.call(name, args)
        if is_err:
            self.stats.tool_errors += 1
        out_str = (
            json.dumps(payload, ensure_ascii=False) if not isinstance(payload, str) else payload
        )
        return self._clip(out_str), bool(is_err), list(imgs or [])


def build_assistant_turn_message(msg: Mapping[str, Any]) -> dict[str, Any]:
    """Build an OpenAI-compatible assistant message preserving reasoning fields across tool rounds.

    Mirrors whichever of `reasoning_content` / `reasoning` is populated onto both keys so
    Kilo Gateway, Tinker Serving Beta, MTPLX, and OpenAI-compatible providers never drop
    thinking traces mid-loop.
    """
    assistant_msg: dict[str, Any] = {
        "role": "assistant",
        "content": msg.get("content") or "",
    }
    tool_calls = msg.get("tool_calls") or []
    if tool_calls:
        assistant_msg["tool_calls"] = tool_calls

    rc = msg.get("reasoning_content")
    r = msg.get("reasoning")
    rc_str = rc if isinstance(rc, str) and rc else ""
    r_str = r if isinstance(r, str) and r else ""
    if rc_str or r_str:
        assistant_msg["reasoning_content"] = rc_str or r_str
        assistant_msg["reasoning"] = r_str or rc_str

    details = msg.get("reasoning_details")
    if details:
        assistant_msg["reasoning_details"] = details

    return assistant_msg


def _non_negative_int(val: Any) -> int | None:
    if isinstance(val, bool):
        return None
    if isinstance(val, int):
        return val if val >= 0 else None
    if isinstance(val, float) and val.is_integer() and val >= 0:
        return int(val)
    return None


def extract_reasoning_tokens(resp: Mapping[str, Any] | None) -> int:
    """Return reasoning token count from an OpenAI-compatible response, or 0 if absent."""
    if not isinstance(resp, Mapping):
        return 0
    usage = resp.get("usage")
    if not isinstance(usage, Mapping):
        return 0
    for details_key in ("completion_tokens_details", "output_tokens_details"):
        details = usage.get(details_key)
        if isinstance(details, Mapping) and "reasoning_tokens" in details:
            n = _non_negative_int(details.get("reasoning_tokens"))
            if n is not None:
                return n
    flat = _non_negative_int(usage.get("reasoning_tokens"))
    return flat if flat is not None else 0


def build_tool_batch_messages(
    results: Sequence[tuple[str, str, Sequence[Mapping[str, Any]]]],
    *,
    image_mode: Literal["user_followup", "tool_content", "drop"] = "user_followup",
    followup_text: str = "Attached images from tool output:",
) -> list[dict[str, Any]]:
    """Convert one assistant turn's `(tool_call_id, content, images)` batch into chat messages.

    - `user_followup` (default): emits all `role: "tool"` replies contiguously, followed by a
      single `role: "user"` multimodal message carrying attached `image_url` blocks (with
      per-call attribution when multiple calls return images). Works across OpenAI Chat
      Completions, Anthropic, Gemini, Inkling, and local MTPLX endpoints.
    - `tool_content`: embeds `image_url` blocks directly inside each `role: "tool"` content
      array (for providers/APIs that accept multimodal tool messages; note OpenAI Chat
      Completions only accepts text parts inside `role: "tool"`).
    - `drop`: emits text-only `role: "tool"` replies (for text-only models).
    """
    if image_mode not in ("user_followup", "tool_content", "drop"):
        raise ValueError(
            f"Unknown image_mode {image_mode!r}; expected 'user_followup', "
            "'tool_content', or 'drop'"
        )
    out: list[dict[str, Any]] = []
    followup_groups: list[tuple[str, list[dict[str, Any]]]] = []
    for tool_call_id, content, images in results:
        img_list = [dict(img) for img in images] if images else []
        if image_mode == "tool_content" and img_list:
            out.append(
                {
                    "role": "tool",
                    "tool_call_id": tool_call_id,
                    "content": [{"type": "text", "text": content}, *img_list],
                }
            )
        else:
            tool_text = (
                content.replace('"[image attached]"', '"[image omitted]"')
                if image_mode == "drop" and img_list
                else content
            )
            out.append(
                {
                    "role": "tool",
                    "tool_call_id": tool_call_id,
                    "content": tool_text,
                }
            )
            if image_mode == "user_followup" and img_list:
                followup_groups.append((tool_call_id, img_list))
    if followup_groups:
        parts: list[dict[str, Any]] = [{"type": "text", "text": followup_text}]
        multi = len(followup_groups) > 1
        for tid, group_imgs in followup_groups:
            if multi:
                parts.append({"type": "text", "text": f"From {tid}:"})
            parts.extend(group_imgs)
        out.append({"role": "user", "content": parts})
    return out
