"""Per-dist auto-synced `/llms/check-view.mjs` static checker for nteract Pages views.

Fetches `/llms/check-view.mjs` from the active Pages server (`ephemeral_workerd` or remote
origin), caches it under `Path(tempfile.gettempdir()) / "pages-harness"` keyed by
`(src_origin, PAGES_DIST_DIR, build-receipt.json hash)` via atomic temp-file swaps, and
runs `node check-view-<key>.mjs --json` against candidate module/anywidget code and data.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.request
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from pages_harness.pages_oauth import DEFAULT_PAGES_ORIGIN, default_pages_origin

CHECK_VIEW_DIR = Path(tempfile.gettempdir()) / "pages-harness"
DEFAULT_DOCS_ORIGIN = DEFAULT_PAGES_ORIGIN
DEFAULT_USER_AGENT = "pages-harness/0.1"

_EXT_MAP: dict[str, str] = {
    "text/csv": ".csv",
    "application/json": ".json",
    "text/javascript": ".mjs",
    "text/css": ".css",
    "text/plain": ".txt",
    "application/vnd.apache.parquet": ".parquet",
}

_CHECK_VIEW_LOCK = threading.Lock()
_ACTIVE_CHECK_VIEW_PATH: Path | None = None
_ACTIVE_CHECK_VIEW_KEY: str | None = None
_ACTIVE_CHECK_VIEW_DIST_SIG: tuple[str, str] | None = None
_CHECK_VIEW_SYNCED_KEYS: set[str] = set()


def _default_docs_origin() -> str:
    env_docs = os.environ.get("INKLING_PAGES_DOCS_ORIGIN", "").strip()
    if env_docs:
        return env_docs.rstrip("/")
    return default_pages_origin()


def _dist_signature() -> tuple[str, str]:
    dist_dir = os.environ.get("PAGES_DIST_DIR", "").strip()
    receipt_hash = ""
    if dist_dir:
        receipt = Path(dist_dir) / "build-receipt.json"
        if receipt.is_file():
            try:
                receipt_hash = hashlib.sha256(receipt.read_bytes()).hexdigest()
            except OSError:
                receipt_hash = ""
    return dist_dir, receipt_hash


def _check_view_cache_key(src_origin: str) -> str:
    dist_dir, receipt_hash = _dist_signature()
    h = hashlib.sha256()
    h.update(src_origin.rstrip("/").encode("utf-8"))
    h.update(b"\x00")
    h.update(dist_dir.encode("utf-8"))
    h.update(b"\x00")
    h.update(receipt_hash.encode("utf-8"))
    return h.hexdigest()[:16]


def _check_view_path_for_key(key: str) -> Path:
    return CHECK_VIEW_DIR / f"check-view-{key}.mjs"


def ensure_check_view(
    *, refresh: bool = False, origin: str | None = None, timeout_s: float = 20.0
) -> Path:
    """Ensure a cached `check-view.mjs` matching the active origin and dist exists on disk."""
    global _ACTIVE_CHECK_VIEW_PATH, _ACTIVE_CHECK_VIEW_KEY, _ACTIVE_CHECK_VIEW_DIST_SIG

    with _CHECK_VIEW_LOCK:
        dist_sig = _dist_signature()
        if _ACTIVE_CHECK_VIEW_DIST_SIG is not None and dist_sig != _ACTIVE_CHECK_VIEW_DIST_SIG:
            _ACTIVE_CHECK_VIEW_PATH = None
            _ACTIVE_CHECK_VIEW_KEY = None
            _ACTIVE_CHECK_VIEW_DIST_SIG = None

        if (
            origin is None
            and not refresh
            and _ACTIVE_CHECK_VIEW_PATH is not None
            and _ACTIVE_CHECK_VIEW_PATH.exists()
        ):
            return _ACTIVE_CHECK_VIEW_PATH

        src_origin = (origin or _default_docs_origin()).rstrip("/")
        key = _check_view_cache_key(src_origin)
        if (
            not refresh
            and key == _ACTIVE_CHECK_VIEW_KEY
            and _ACTIVE_CHECK_VIEW_PATH is not None
            and _ACTIVE_CHECK_VIEW_PATH.exists()
        ):
            return _ACTIVE_CHECK_VIEW_PATH

        target = _check_view_path_for_key(key)
        if refresh or key not in _CHECK_VIEW_SYNCED_KEYS or not target.exists():
            target.parent.mkdir(parents=True, exist_ok=True)
            req = urllib.request.Request(
                f"{src_origin}/llms/check-view.mjs",
                headers={
                    "User-Agent": DEFAULT_USER_AGENT,
                    "Accept": "text/javascript,text/plain,*/*",
                },
            )
            with urllib.request.urlopen(req, timeout=timeout_s) as resp:
                payload = resp.read()
            tmp = target.with_name(f".{target.name}.tmp.{os.getpid()}.{threading.get_ident()}")
            try:
                tmp.write_bytes(payload)
                tmp.replace(target)
            except Exception:
                tmp.unlink(missing_ok=True)
                raise
            _CHECK_VIEW_SYNCED_KEYS.add(key)

        _ACTIVE_CHECK_VIEW_PATH = target
        _ACTIVE_CHECK_VIEW_KEY = key
        _ACTIVE_CHECK_VIEW_DIST_SIG = dist_sig
        return target


def sync_check_view_from_server(origin: str, *, force: bool = False) -> Path:
    """Sync `/llms/check-view.mjs` directly from a running Pages server instance."""
    return ensure_check_view(refresh=force, origin=origin)


def run_check_view(
    entry_code: str,
    data_files: Mapping[str, tuple[str | bytes, str]] | None = None,
    *,
    import_files: Mapping[str, str] | None = None,
    state: Mapping[str, Any] | None = None,
    anywidget: bool = False,
    origin: str | None = None,
    timeout_s: float = 20.0,
) -> dict[str, Any]:
    """Run the synced `check-view.mjs` checker on `entry_code` and return its parsed JSON report."""
    check_view = ensure_check_view(origin=origin)
    node = shutil.which("node") or "node"
    with tempfile.TemporaryDirectory(prefix="pages-harness-cv-") as tmpdir:
        tmp = Path(tmpdir)
        entry = tmp / "entry.mjs"
        entry.write_text(entry_code, encoding="utf-8")
        cmd = [node, str(check_view), str(entry), "--json"]
        if anywidget:
            cmd.append("--anywidget")
        if state is not None:
            if not isinstance(state, Mapping):
                return {
                    "ok": False,
                    "errors": [
                        f"Invalid check-view state: expected mapping, got {type(state).__name__}"
                    ],
                    "warnings": [],
                }
            if state:
                try:
                    state_json = json.dumps(dict(state), allow_nan=False)
                except (TypeError, ValueError) as exc:
                    return {
                        "ok": False,
                        "errors": [f"Invalid check-view state JSON: {exc}"],
                        "warnings": [],
                    }
                cmd.extend(["--state", state_json])

        for idx, (alias, (content, media_type)) in enumerate((data_files or {}).items()):
            ext = _EXT_MAP.get(media_type, ".txt")
            safe = re.sub(r"[^A-Za-z0-9_-]", "_", alias)
            fp = tmp / f"data_{idx}_{safe}{ext}"
            if isinstance(content, bytes):
                fp.write_bytes(content)
            else:
                fp.write_text(content, encoding="utf-8")
            cmd.extend(["--data", f"{alias}={fp}"])

        for idx, (alias, code) in enumerate((import_files or {}).items()):
            safe = re.sub(r"[^A-Za-z0-9_-]", "_", alias)
            fp = tmp / f"imp_{idx}_{safe}.mjs"
            fp.write_text(code, encoding="utf-8")
            cmd.extend(["--import", f"{alias}={fp}"])

        try:
            deadline = time.monotonic() + timeout_s
            # Node can exit 0 before draining stdout pipes under load (leaving stdout
            # empty or truncated mid-JSON); retry once within the shared timeout budget.
            for attempt in range(2):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise subprocess.TimeoutExpired(cmd, timeout_s)
                # A partial UTF-8 character at EOF must reach the JSON retry path.
                proc = subprocess.run(
                    cmd, capture_output=True, encoding="utf-8", errors="replace", timeout=remaining
                )
                out = proc.stdout.strip()
                if out:
                    try:
                        parsed = json.loads(out)
                    except ValueError:
                        if proc.returncode == 0 and attempt == 0:
                            continue
                        raise
                    if isinstance(parsed, dict):
                        return parsed
                    return {
                        "ok": False,
                        "errors": [f"Unexpected check-view JSON output: {out[:200]}"],
                        "warnings": [],
                    }
                if proc.returncode == 0 and attempt == 0:
                    continue
                break
            last_err = proc.stderr.strip()
            if proc.returncode == 0:
                return {
                    "ok": False,
                    "empty_exit_zero": True,
                    "errors": ["check-view exited 0 with empty stdout"],
                    "warnings": [last_err] if last_err else [],
                }
            return {
                "ok": False,
                "errors": [last_err or f"exit {proc.returncode}"],
                "warnings": [],
            }
        except subprocess.TimeoutExpired:
            return {
                "ok": False,
                "errors": [f"check-view timed out after {timeout_s:g}s"],
                "warnings": [],
            }
        except (OSError, subprocess.SubprocessError, ValueError) as exc:
            return {"ok": False, "errors": [str(exc)], "warnings": []}
