"""KV-cache-friendly inline Page snapshot + `read_page_changes` delta streaming.

Instead of forcing an agent to spend 1–2 tool rounds calling `read_page` and
`list_page_comments` on the currently open Page — and without mutating the system
prompt (which would bust KV prefix caching) — `InlinePageTracker`:

  1. Keeps the system prompt 100% static.
  2. Inlines a compact `<open_page>` snapshot (revision, outline node_ids,
     markdown, sources/views, open comments) into the first user message.
  3. Appends compact `<page_delta>` updates via `read_page_changes(since_revision=...)`
     on subsequent turns whenever the human or agent modifies the Page.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any


def _format_outline(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
    compact = []
    for e in entries:
        row: dict[str, Any] = {"node_id": e.get("node_id"), "type": e.get("type")}
        if e.get("heading"):
            row["heading"] = e["heading"]
        if e.get("items"):
            row["items"] = [
                it.get("node_id") for it in e["items"] if isinstance(it, dict) and it.get("node_id")
            ]
        if e.get("rows"):
            row["rows"] = [
                r.get("node_id") for r in e["rows"] if isinstance(r, dict) and r.get("node_id")
            ]
        if isinstance(e.get("attrs"), dict) and e["attrs"]:
            row["attrs"] = e["attrs"]
        if isinstance(e.get("summary"), dict) and e["summary"]:
            row["summary"] = e["summary"]
        if "channels" in e:
            row["channels"] = e["channels"]
        if "omitted" in e:
            row["omitted"] = e["omitted"]
        compact.append(row)
    return compact


def _format_node_text(node: dict[str, Any]) -> str:
    if isinstance(node.get("annotated_markdown"), str):
        return node["annotated_markdown"]
    if isinstance(node.get("markdown"), str):
        return node["markdown"]
    ntype = node.get("type")
    raw_attrs = node.get("attrs")
    attrs: dict[str, Any] = raw_attrs if isinstance(raw_attrs, dict) else {}
    if ntype == "view":
        vid = attrs.get("view_id") or ""
        raw_summary = node.get("summary")
        summary: dict[str, Any] = raw_summary if isinstance(raw_summary, dict) else {}
        title = summary.get("title")
        parts = [f"View: {vid}"]
        if title:
            parts.append(str(title))
        if isinstance(node.get("channels"), dict):
            parts.append(f"channels={json.dumps(node['channels'], ensure_ascii=False)}")
        elif node.get("omitted"):
            parts.append(f"omitted={node['omitted']}")
        return "[" + " | ".join(parts) + "]"
    if ntype == "dataframe":
        raw_binding = attrs.get("binding")
        binding: dict[str, Any] = raw_binding if isinstance(raw_binding, dict) else {}
        ref = binding.get("source_id") or attrs.get("asset_id") or ""
        title = attrs.get("title") or ref
        return f"[Dataframe: {title} | {ref}]" if ref and title != ref else f"[Dataframe: {title}]"
    return ""


def format_open_page_snapshot(page: dict[str, Any]) -> str:
    """Format a `read_page` payload into a compact inline `<open_page>` block."""
    pid = page.get("page_id") or ""
    rev = page.get("revision") or ""
    crev = page.get("comment_revision") or ""
    url = page.get("url") or ""
    title = page.get("title") or ""
    nodes = page.get("nodes")
    if isinstance(nodes, list):
        parts = [text for n in nodes if isinstance(n, dict) and (text := _format_node_text(n))]
        full_md = "\n\n".join(parts)
        raw_outline = ((page.get("outline") or {}).get("entries")) or nodes
        outline_entries = _format_outline([e for e in raw_outline if isinstance(e, dict)])
    else:
        blocks = page.get("blocks") or []
        full_md = "\n\n".join(str(b.get("markdown") or "") for b in blocks)
        outline_entries = _format_outline(((page.get("outline") or {}).get("entries")) or [])

    meta: dict[str, Any] = {
        "page_id": pid,
        "title": title,
        "url": url,
        "revision": rev,
        "comment_revision": crev,
        "outline": outline_entries,
    }
    if page.get("state_seq") is not None:
        meta["state_seq"] = page["state_seq"]
    if page.get("sources"):
        meta["sources"] = page["sources"]
    if page.get("views"):
        meta["views"] = page["views"]
    if page.get("comments"):
        meta["open_comments"] = page["comments"]

    return (
        f'<open_page page_id="{pid}" revision="{rev}" comment_revision="{crev}">\n'
        f"Metadata (use outline[].node_id for surgical edits):\n"
        f"{json.dumps(meta, ensure_ascii=False)}\n\n"
        f"Markdown:\n{full_md}\n"
        f"</open_page>"
    )


@dataclass
class InlinePageTracker:
    """Tracks the open Page's revision and emits KV-cache-friendly deltas."""

    mcp: Any
    page_id: str
    last_revision: str = ""
    last_comment_revision: str = ""

    def snapshot(self) -> str:
        """Fetch initial full snapshot of the open Page and record its revision."""
        page, is_err, _ = self.mcp.call(
            "read_page",
            {"page_id": self.page_id, "comments": "open", "sources": True, "views": True},
        )
        if is_err or not isinstance(page, dict):
            raise RuntimeError(f"Failed to snapshot open page {self.page_id}: {page}")
        self.last_revision = str(page.get("revision") or "")
        self.last_comment_revision = str(page.get("comment_revision") or "")
        return format_open_page_snapshot(page)

    def format_initial_user_message(self, user_prompt: str) -> str:
        """Build turn-1 user message with the open Page inlined (system prompt stays static)."""
        snap = self.snapshot()
        return f"{snap}\n\nUser request:\n{user_prompt}"

    def poll_delta(self) -> str | None:
        """Fetch compact delta since last observed revision; returns None if unchanged."""
        if not self.last_revision:
            return None
        args: dict[str, Any] = {
            "page_id": self.page_id,
            "since_revision": self.last_revision,
            "comments": "all",
        }
        if self.last_comment_revision:
            args["since_comment_revision"] = self.last_comment_revision
        delta, is_err, _ = self.mcp.call("read_page_changes", args)
        if is_err or not isinstance(delta, dict):
            return None

        cur_rev = str(delta.get("current_revision") or delta.get("revision") or self.last_revision)
        cur_crev = str(
            delta.get("current_comment_revision")
            or delta.get("comment_revision")
            or self.last_comment_revision
        )
        changed = (
            (cur_rev != self.last_revision)
            or (cur_crev != self.last_comment_revision)
            or bool(delta.get("changed"))
        )
        if not changed:
            return None

        prev_rev = self.last_revision
        self.last_revision = cur_rev
        self.last_comment_revision = cur_crev
        return (
            f'<page_delta page_id="{self.page_id}" since="{prev_rev}" '
            f'current="{cur_rev}" comment_revision="{cur_crev}">\n'
            f"{json.dumps(delta, ensure_ascii=False)}\n"
            f"</page_delta>"
        )
