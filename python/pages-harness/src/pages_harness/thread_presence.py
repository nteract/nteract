"""Fail-open ephemeral comment-thread activity reporter for Pages `/api/tools`.

Matches nteract Pages' `report_comment_activity` operation:
- `POST {origin}/api/tools` with `{"operation": "report_comment_activity", "arguments": {...}}`
- `state`: `"thinking" | "searching" | "computing" | "typing" | "idle"`
- `message`: optional plain-text detail (<= 100 chars, no control chars)
- Principal identity is always derived server-side from the authenticated session.
"""

from __future__ import annotations

import contextlib
import json
import re
import threading
import urllib.error
import urllib.request
from collections.abc import Callable
from typing import Any

THREAD_ACTIVITY_STATES: tuple[str, ...] = (
    "thinking",
    "searching",
    "computing",
    "typing",
    "idle",
)
MAX_MESSAGE_LENGTH = 100
DEFAULT_HEARTBEAT_SECONDS = 25.0  # well under host staleMs=45_000

_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]+")
_SQL_FROM_RE = re.compile(r"\b(?:from|join)\s+([a-zA-Z0-9_\"`-]+)", re.IGNORECASE)


def sanitize_activity_message(message: str | None) -> str | None:
    """Normalize a status detail to <= 100 plain-text chars without control chars."""
    if not isinstance(message, str):
        return None
    cleaned = _CONTROL_RE.sub(" ", message).strip()
    cleaned = re.sub(r"\s+", " ", cleaned)
    if not cleaned:
        return None
    if len(cleaned) > MAX_MESSAGE_LENGTH:
        cleaned = cleaned[: MAX_MESSAGE_LENGTH - 1].rstrip() + "…"
    return cleaned


def activity_for_tool_call(
    tool_name: str,
    raw_args: dict[str, Any] | str | None = None,
) -> tuple[str, str | None]:
    """Map an agent tool call to a Pages `(state, message)` pair."""
    args: dict[str, Any] = {}
    if isinstance(raw_args, dict):
        args = raw_args
    elif isinstance(raw_args, str) and raw_args.strip():
        try:
            parsed = json.loads(raw_args)
            if isinstance(parsed, dict):
                args = parsed
        except ValueError:
            args = {}

    if tool_name == "run_python":
        code = str(args.get("code") or "")
        m = _SQL_FROM_RE.search(code)
        if m:
            table = m.group(1).strip('"`')
            return "computing", sanitize_activity_message(f"querying {table}")
        return "computing", "running analysis"

    if tool_name == "search_records":
        q = str(args.get("query") or "").strip()
        msg = f"searching {q}" if q else "searching records"
        return "searching", sanitize_activity_message(msg)

    if tool_name == "read_record":
        doc_id = str(args.get("doc_id") or "").strip()
        msg = f"reading {doc_id}" if doc_id else "reading record"
        return "searching", sanitize_activity_message(msg)

    if tool_name == "read_asset":
        sid = str(args.get("source_id") or args.get("asset_id") or "").strip()
        msg = f"reading {sid}" if sid else "reading dataset"
        return "searching", sanitize_activity_message(msg)

    if tool_name in ("manage_page_comment", "reply_page_comment"):
        action = str(args.get("action") or "reply").strip().lower()
        if tool_name == "reply_page_comment" or action in ("reply", "add", "edit"):
            return "typing", "writing reply"
        return "thinking", None

    if tool_name == "inspect_render_link":
        return "computing", "inspecting rendered view"

    return "thinking", None


class ThreadPresenceReporter:
    """Context-managed, fail-open reporter for Pages `report_comment_activity`.

    Usage:
        with ThreadPresenceReporter(
            origin, page_id=pid, thread_id=tid, headers=auth_headers
        ) as presence:
            presence.on_tool_start("run_python", {"code": "sql('select * from metrics')"})
            ...
    """

    def __init__(
        self,
        origin: str,
        *,
        thread_id: str,
        page_id: str | None = None,
        project_id: str | None = None,
        headers: dict[str, str] | None = None,
        refresh_headers: Callable[[], dict[str, str]] | None = None,
        transport: Callable[[dict[str, Any]], int] | None = None,
        heartbeat_s: float | None = DEFAULT_HEARTBEAT_SECONDS,
        initial_state: str | None = "thinking",
        timeout_s: float = 5.0,
    ) -> None:
        if bool(page_id) == bool(project_id):
            raise ValueError("Pass exactly one of page_id or project_id")
        self.origin = origin.rstrip("/")
        self.thread_id = thread_id
        self.page_id = page_id
        self.project_id = project_id
        self._headers = dict(headers or {})
        self._refresh_headers = refresh_headers
        self._transport = transport
        self._heartbeat_s = heartbeat_s
        self._initial_state = initial_state
        self._timeout_s = timeout_s

        self._lock = threading.Lock()
        self._disabled = False
        self._last_status: int | None = None
        self._last_error: str | None = None
        self._active_state: str | None = None
        self._active_message: str | None = None
        self._stop_event = threading.Event()
        self._hb_thread: threading.Thread | None = None

    @property
    def disabled(self) -> bool:
        return self._disabled

    @property
    def last_status(self) -> int | None:
        return self._last_status

    @property
    def last_error(self) -> str | None:
        return self._last_error

    @property
    def live(self) -> bool:
        """True only after at least one 2xx response and not disabled."""
        return (
            not self._disabled and self._last_status is not None and 200 <= self._last_status < 300
        )

    def _build_payload(self, state: str, message: str | None = None) -> dict[str, Any]:
        if state not in THREAD_ACTIVITY_STATES:
            raise ValueError(f"Unsupported activity state: {state!r}")
        arguments: dict[str, Any] = {
            "thread_id": self.thread_id,
            "state": state,
        }
        if self.page_id:
            arguments["page_id"] = self.page_id
        else:
            arguments["project_id"] = self.project_id
        if state != "idle":
            clean = sanitize_activity_message(message)
            if clean:
                arguments["message"] = clean
        return {"operation": "report_comment_activity", "arguments": arguments}

    def _post(self, payload: dict[str, Any]) -> tuple[int, str | None]:
        if self._transport is not None:
            status = int(self._transport(payload))
            return status, None if 200 <= status < 300 else f"HTTP {status}"
        req_headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            **self._headers,
        }
        req = urllib.request.Request(
            f"{self.origin}/api/tools",
            data=json.dumps(payload).encode("utf-8"),
            headers=req_headers,
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=self._timeout_s) as resp:
                resp.read()
                return int(getattr(resp, "status", 200)), None
        except urllib.error.HTTPError as exc:
            body = ""
            with contextlib.suppress(Exception):
                body = exc.read().decode("utf-8", "replace")[:200]
            return int(exc.code), f"HTTP {exc.code}: {body}" if body else f"HTTP {exc.code}"
        except Exception as exc:
            return 0, str(exc)

    def report(self, state: str, message: str | None = None) -> bool:
        """Send one activity update. Fail-open: returns False without raising on error."""
        with self._lock:
            if self._disabled:
                return False
            payload = self._build_payload(state, message)
            status, err = self._post(payload)
            if status == 401 and self._refresh_headers is not None:
                try:
                    self._headers = dict(self._refresh_headers())
                    status, err = self._post(payload)
                except Exception as exc:
                    err = f"refresh_headers failed: {exc}"
            self._last_status = status
            self._last_error = err
            if status in (400, 403, 404, 405, 501):
                # Unsupported operation or unauthorized credential:
                # disable silently so we don't spam.
                self._disabled = True
                return False
            if 200 <= status < 300:
                if state == "idle":
                    self._active_state = None
                    self._active_message = None
                else:
                    self._active_state = state
                    self._active_message = payload["arguments"].get("message")
                return True
            return False

    def clear(self) -> bool:
        """Clear activity immediately by sending state='idle'."""
        return self.report("idle")

    def on_tool_start(self, tool_name: str, raw_args: dict[str, Any] | str | None = None) -> bool:
        """Report activity corresponding to a starting (or streaming) tool call."""
        state, message = activity_for_tool_call(tool_name, raw_args)
        return self.report(state, message)

    def _heartbeat_loop(self) -> None:
        assert self._heartbeat_s is not None
        while not self._stop_event.wait(self._heartbeat_s):
            with self._lock:
                if self._disabled or not self._active_state:
                    continue
                state = self._active_state
                msg = self._active_message
            self.report(state, msg)

    def __enter__(self) -> ThreadPresenceReporter:
        if self._initial_state:
            self.report(self._initial_state)
        if self._heartbeat_s and self._heartbeat_s > 0 and not self._disabled:
            self._stop_event.clear()
            self._hb_thread = threading.Thread(target=self._heartbeat_loop, daemon=True)
            self._hb_thread.start()
        return self

    def __exit__(self, *_: Any) -> None:
        self._stop_event.set()
        if self._hb_thread is not None:
            self._hb_thread.join(timeout=1.0)
            self._hb_thread = None
        with contextlib.suppress(Exception):
            self.clear()
