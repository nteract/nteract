"""Helpers to bind Page sources (local files or MCP `read_asset` downloads) for MontyRepl."""

from __future__ import annotations

import json
import re
import urllib.error
import urllib.request
import uuid
from http.client import HTTPException
from pathlib import Path
from typing import Any

from pages_harness.monty_repl import SourceBinding


def infer_media_type(path: Path) -> str:
    ext = path.suffix.lower()
    if ext == ".csv":
        return "text/csv"
    if ext == ".json":
        return "application/json"
    if ext in (".js", ".mjs"):
        return "text/javascript"
    if ext == ".parquet":
        return "application/vnd.apache.parquet"
    return "application/octet-stream"


def bind_local_files(paths: dict[str, Path], *, revision: str = "1") -> dict[str, SourceBinding]:
    """Build `SourceBinding`s from a `{source_id: Path}` map."""
    return {
        sid: SourceBinding(
            source_id=sid, path=p, media_type=infer_media_type(p), source_revision=revision
        )
        for sid, p in paths.items()
    }


def fetch_mcp_source(
    mcp: Any,
    page_id: str,
    source_id: str,
    dest_dir: Path,
    *,
    source_revision: str | None = None,
    user_agent: str = "pages-harness/0.1",
) -> SourceBinding:
    """Fetch a Page's named source via `read_asset(..., representation='download')`.

    Passes `source_revision` when provided (supported once nteract's pinned
    `read_asset` extension lands) and records the returned `source_revision` on
    the `SourceBinding` for execution-record auditability.
    """
    args: dict[str, Any] = {
        "page_id": page_id,
        "source_id": source_id,
        "representation": "download",
    }
    if source_revision is not None:
        args["source_revision"] = source_revision

    res, err, _ = mcp.call("read_asset", args)
    if err or not isinstance(res, dict) or not res.get("download_url"):
        raise RuntimeError(f"read_asset download failed for {source_id}: {res}")

    mime = str(res.get("mime_type") or "application/octet-stream")
    rev = str(res.get("source_revision") or source_revision or "1")
    ext = (
        ".csv"
        if mime == "text/csv"
        else ".json"
        if mime == "application/json"
        else ".parquet"
        if mime == "application/vnd.apache.parquet"
        else ".bin"
    )
    dest_dir.mkdir(parents=True, exist_ok=True)
    out_path = dest_dir / f"{source_id}_r{rev}{ext}"

    req = urllib.request.Request(res["download_url"], headers={"User-Agent": user_agent})
    with urllib.request.urlopen(req, timeout=30) as resp:
        out_path.write_bytes(resp.read())

    return SourceBinding(source_id=source_id, path=out_path, media_type=mime, source_revision=rev)


def extract_json_result(record: dict[str, Any]) -> Any:
    """Return the inline JSON payload from a MontyRepl `execute_result` output."""
    for out in record.get("outputs") or []:
        if out.get("output_type") == "execute_result":
            data = out.get("data") or {}
            if "application/json" in data and "inline" in data["application/json"]:
                return data["application/json"]["inline"]
    raise ValueError(f"No JSON execute_result in execution record {record.get('execution_id')}")


# Pages shared/sources.mjs limits inline text by UTF-8 bytes, not Python characters.
_INLINE_SOURCE_MAX_BYTES = 256 * 1024


def _upload_json_asset(mcp: Any, page_id: str, body: bytes) -> str:
    # Do not bind a source in this request. A create-only binding would bypass
    # edit_page's revision, source_revision and idempotency nonce.
    upload, err, _ = mcp.call(
        "create_page_asset_upload",
        {"page_id": page_id, "content_type": "application/json", "size": len(body)},
    )
    if err or not isinstance(upload, dict):
        code = upload.get("code") if isinstance(upload, dict) else None
        detail = (
            f" ({code})"
            if isinstance(code, str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", code)
            else ""
        )
        raise RuntimeError(f"Could not start the result asset upload{detail}")
    url = upload.get("upload_url")
    headers = upload.get("headers", {})
    if not isinstance(url, str) or not url.startswith(("https://", "http://")):
        raise RuntimeError("Missing or invalid result upload URL")
    if not isinstance(headers, dict) or not all(
        isinstance(k, str) and isinstance(v, str) for k, v in headers.items()
    ):
        raise RuntimeError("Invalid result upload headers")
    try:
        request = urllib.request.Request(url, data=body, headers=headers, method="POST")
        if not request.has_header("Content-type"):
            request.add_header("Content-Type", "application/json")
        with urllib.request.urlopen(request, timeout=30) as response:
            receipt = json.load(response)
    except urllib.error.HTTPError as exc:
        exc.close()
        raise RuntimeError(f"Result asset upload failed (HTTP {exc.code})") from None
    except (OSError, HTTPException, ValueError) as exc:
        # A signed URL may appear in transport exceptions. Keep it out of logs.
        raise RuntimeError(f"Result asset upload failed ({type(exc).__name__})") from None
    asset_id = receipt.get("asset_id") if isinstance(receipt, dict) else None
    if not isinstance(asset_id, str) or not re.fullmatch(r"[a-f0-9]{64}", asset_id):
        raise RuntimeError("Result upload returned no valid asset_id")
    return asset_id


def publish_result_source(
    mcp: Any,
    page_id: str,
    revision: str,
    source_id: str,
    record: dict[str, Any],
    *,
    name: str | None = None,
    source_revision: str | None = None,
    nonce: str | None = None,
) -> dict[str, Any]:
    """Publish a MontyRepl `execute_result` as a reactive Page JSON source via `set_source`."""
    payload = extract_json_result(record)
    op: dict[str, Any] = {
        "op": "set_source",
        "source_id": source_id,
        "name": name or source_id,
        "source_revision": source_revision,
    }
    text = json.dumps(payload, ensure_ascii=False, indent=2)
    body = text.encode("utf-8")
    if len(body) > _INLINE_SOURCE_MAX_BYTES:
        op["asset_id"] = _upload_json_asset(mcp, page_id, body)
    else:
        op.update(media_type="application/json", text=text)
    res, err, _ = mcp.call(
        "edit_page",
        {
            "page_id": page_id,
            "revision": revision,
            "nonce": nonce or f"pub-src-{uuid.uuid4().hex[:10]}",
            "operations": [op],
        },
    )
    if err or not isinstance(res, dict):
        raise RuntimeError(f"publish_result_source failed for {source_id}: {res}")
    return res
