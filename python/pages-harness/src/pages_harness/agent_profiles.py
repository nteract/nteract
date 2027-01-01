"""Client and CLI for Pages registered agent profiles and R2 custom avatars (nteract#5687).

Talks to the authenticated Pages REST routes:
- ``GET /api/agents``
- ``PUT /api/agents/:slug``
- ``DELETE /api/agents/:slug``
- ``PUT /api/agents/:slug/avatar``
- ``DELETE /api/agents/:slug/avatar``

Validates static PNG/WebP avatars locally (``<= 64 KiB``, ``<= 256x256`` px, non-animated)
before uploading so invalid files fail fast with zero network mutations.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import struct
import sys
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from pages_harness.pages_oauth import (
    DEFAULT_OAUTH_PATH,
    DEFAULT_USER_AGENT,
    default_pages_origin,
    load_or_login_pages_oauth,
    normalize_origin,
    refresh_oauth_token,
)

AGENT_AVATAR_MAX_BYTES = 64 * 1024
AGENT_AVATAR_MAX_DIMENSION = 256
AGENT_PROFILE_LIMIT = 20
AGENT_SLUG_MAX = 64
AGENT_DISPLAY_NAME_MAX = 80

_SLUG_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$")
_CONTROL_OR_BIDI_RE = re.compile(
    r"[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]"
)
_PNG_SIG = b"\x89PNG\r\n\x1a\n"


class _UnsetType:
    """Sentinel distinguishing an omitted optional field from explicit ``None``."""


_UNSET = _UnsetType()


@dataclass(frozen=True)
class InspectedAvatar:
    """Validated metadata for a static PNG or WebP avatar image."""

    mime_type: str
    width: int
    height: int
    size_bytes: int


class AgentProfileAPIError(RuntimeError):
    """HTTP error returned by the Pages ``/api/agents`` routes."""

    def __init__(self, status: int, message: str, *, code: str = "") -> None:
        self.status = status
        self.code = code
        self.message = message
        detail = f"HTTP {status}" + (f" ({code})" if code else "") + f": {message}"
        super().__init__(detail)


def normalize_agent_slug(value: str) -> str:
    """Validate and return a canonical ``/api/agents/:slug`` identifier."""
    if not isinstance(value, str):
        raise ValueError("Agent slug must be a string")
    cleaned = value.strip().lower()
    if not _SLUG_RE.match(cleaned):
        suggestion = agent_profile_slug(value)
        hint = f" (did you mean {suggestion!r}?)" if suggestion and suggestion != cleaned else ""
        raise ValueError(
            f"Invalid agent slug {value!r}: must be 1-{AGENT_SLUG_MAX} lowercase letters, "
            f"digits, or internal hyphens{hint}"
        )
    return cleaned


def agent_profile_slug(label: str) -> str | None:
    """Fold a free-form ``X-Pages-Agent`` label into its canonical profile slug, or ``None``."""
    if not isinstance(label, str):
        return None
    folded = re.sub(r"[\s_]+", "-", label.strip().lower())
    folded = re.sub(r"-+", "-", folded).strip("-")
    return folded if _SLUG_RE.match(folded) else None


def _validate_display_name(display_name: str) -> str:
    if not isinstance(display_name, str) or _CONTROL_OR_BIDI_RE.search(display_name):
        raise ValueError(
            f"display_name must be a non-empty string (at most {AGENT_DISPLAY_NAME_MAX} bytes) "
            "with no control characters"
        )
    trimmed = display_name.strip()
    if not trimmed or len(trimmed.encode("utf-8")) > AGENT_DISPLAY_NAME_MAX:
        raise ValueError(
            f"display_name must be a non-empty string (at most {AGENT_DISPLAY_NAME_MAX} bytes)"
        )
    return trimmed


def _inspect_png(data: bytes) -> InspectedAvatar:
    if len(data) < 33:
        raise ValueError("Truncated PNG image")
    first_len = struct.unpack(">I", data[8:12])[0]
    first_type = data[12:16]
    if first_type != b"IHDR" or first_len != 13:
        raise ValueError("Invalid PNG image: missing IHDR header")
    width, height = struct.unpack(">II", data[16:24])

    offset = 8
    seen_idat = False
    while offset + 12 <= len(data):
        chunk_len = struct.unpack(">I", data[offset : offset + 4])[0]
        chunk_type = data[offset + 4 : offset + 8]
        chunk_end = offset + 12 + chunk_len
        if chunk_end > len(data):
            raise ValueError("Truncated PNG chunk")
        if chunk_type == b"acTL" and not seen_idat:
            raise ValueError(
                "Animated PNG (APNG) avatars are not supported; upload a static PNG or WebP"
            )
        if chunk_type == b"IDAT":
            seen_idat = True
        offset = chunk_end
        if chunk_type == b"IEND":
            break

    return _check_dimensions("image/png", width, height, len(data))


def _inspect_webp(data: bytes) -> InspectedAvatar:
    if len(data) < 16:
        raise ValueError("Truncated WebP image")
    width: int | None = None
    height: int | None = None
    offset = 12
    while offset + 8 <= len(data):
        tag = data[offset : offset + 4]
        size = struct.unpack("<I", data[offset + 4 : offset + 8])[0]
        payload_start = offset + 8
        payload_end = payload_start + size
        if payload_end > len(data):
            raise ValueError("Truncated WebP chunk")

        if tag in (b"ANIM", b"ANMF"):
            raise ValueError("Animated WebP avatars are not supported; upload a static PNG or WebP")

        if tag == b"VP8X":
            if size < 10:
                raise ValueError("Invalid WebP VP8X chunk")
            flags = data[payload_start]
            if flags & 0x02:
                raise ValueError(
                    "Animated WebP avatars are not supported; upload a static PNG or WebP"
                )
            w = 1 + (
                data[payload_start + 4]
                | (data[payload_start + 5] << 8)
                | (data[payload_start + 6] << 16)
            )
            h = 1 + (
                data[payload_start + 7]
                | (data[payload_start + 8] << 8)
                | (data[payload_start + 9] << 16)
            )
            if width is None:
                width, height = w, h
        elif tag == b"VP8 " and width is None:
            if size < 10:
                raise ValueError("Invalid WebP VP8 chunk")
            if (data[payload_start] & 1) != 0 or data[
                payload_start + 3 : payload_start + 6
            ] != b"\x9d\x01\x2a":
                raise ValueError("Invalid WebP VP8 keyframe")
            width = struct.unpack("<H", data[payload_start + 6 : payload_start + 8])[0] & 0x3FFF
            height = struct.unpack("<H", data[payload_start + 8 : payload_start + 10])[0] & 0x3FFF
        elif tag == b"VP8L" and width is None:
            if size < 5 or data[payload_start] != 0x2F:
                raise ValueError("Invalid WebP VP8L chunk")
            bits = struct.unpack("<I", data[payload_start + 1 : payload_start + 5])[0]
            width = (bits & 0x3FFF) + 1
            height = ((bits >> 14) & 0x3FFF) + 1

        offset = payload_end + (size & 1)

    if width is None or height is None:
        raise ValueError("Invalid WebP image: missing dimension header")
    return _check_dimensions("image/webp", width, height, len(data))


def _check_dimensions(mime_type: str, width: int, height: int, size_bytes: int) -> InspectedAvatar:
    if width <= 0 or height <= 0:
        raise ValueError(f"Invalid avatar dimensions: {width}x{height}")
    if width > AGENT_AVATAR_MAX_DIMENSION or height > AGENT_AVATAR_MAX_DIMENSION:
        raise ValueError(
            f"Agent avatars must be at most "
            f"{AGENT_AVATAR_MAX_DIMENSION}x{AGENT_AVATAR_MAX_DIMENSION} "
            f"pixels (got {width}x{height})"
        )
    return InspectedAvatar(mime_type=mime_type, width=width, height=height, size_bytes=size_bytes)


def inspect_avatar_bytes(data: bytes) -> InspectedAvatar:
    """Validate raw bytes against Pages' static PNG/WebP avatar limits."""
    if not data:
        raise ValueError("Avatar image is empty; upload a static PNG or WebP image")
    if len(data) > AGENT_AVATAR_MAX_BYTES:
        raise ValueError(
            f"Agent avatars must be at most {AGENT_AVATAR_MAX_BYTES} bytes (got {len(data)} bytes)"
        )
    if data.startswith(_PNG_SIG):
        return _inspect_png(data)
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return _inspect_webp(data)
    raise ValueError("Agent avatars must be static PNG or WebP images")


def _sniff_avatar_mime(data: bytes) -> str:
    if data.startswith(_PNG_SIG):
        return "image/png"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return "application/octet-stream"


def _read_image_bytes(image: Path | str | bytes) -> bytes:
    if isinstance(image, bytes):
        return image
    path = Path(image).expanduser()
    if not path.is_file():
        raise FileNotFoundError(f"Avatar file not found: {path}")
    return path.read_bytes()


class AgentProfilesClient:
    """Authenticated HTTP client for ``/api/agents`` and ``/api/agents/:slug/avatar``."""

    def __init__(
        self,
        origin: str,
        token: str,
        *,
        refresh_token_fn: Callable[[], str] | None = None,
        timeout_s: float = 20.0,
    ) -> None:
        self.origin = normalize_origin(origin)
        self.token = token
        self._refresh_token_fn = refresh_token_fn
        self.timeout_s = timeout_s

    def _request(
        self,
        method: str,
        path: str,
        *,
        body: bytes | None = None,
        content_type: str | None = None,
        _retried: bool = False,
    ) -> dict[str, Any]:
        headers: dict[str, str] = {
            "Accept": "application/json",
            "Authorization": f"Bearer {self.token}",
            "User-Agent": DEFAULT_USER_AGENT,
        }
        if content_type is not None:
            headers["Content-Type"] = content_type
        req = urllib.request.Request(
            f"{self.origin}{path}",
            data=body,
            headers=headers,
            method=method,
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout_s) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as exc:
            if exc.code == 401 and not _retried and self._refresh_token_fn is not None:
                fresh = self._refresh_token_fn()
                if fresh and fresh != self.token:
                    self.token = fresh
                    return self._request(
                        method,
                        path,
                        body=body,
                        content_type=content_type,
                        _retried=True,
                    )
            err_body = ""
            with suppress(Exception):
                err_body = exc.read().decode("utf-8", errors="replace")
            code = ""
            message = err_body.strip() or exc.reason or f"HTTP {exc.code}"
            try:
                parsed = json.loads(err_body)
                if isinstance(parsed, dict):
                    code = str(parsed.get("code") or "")
                    message = str(parsed.get("error") or parsed.get("message") or message)
            except ValueError:
                pass
            raise AgentProfileAPIError(exc.code, message, code=code) from exc

        if not raw.strip():
            return {}
        data = json.loads(raw)
        if not isinstance(data, dict):
            raise RuntimeError(f"Unexpected JSON response from {method} {path}: {data!r}")
        return data

    def list_agents(self) -> list[dict[str, Any]]:
        """List all registered agent profiles for the authenticated account."""
        data = self._request("GET", "/api/agents")
        agents = data.get("agents")
        return list(agents) if isinstance(agents, list) else []

    def upsert_agent(
        self,
        slug: str,
        *,
        display_name: str | None = None,
        icon: str | None | _UnsetType = _UNSET,
    ) -> dict[str, Any]:
        """Create or update an agent profile via ``PUT /api/agents/:slug``."""
        norm_slug = normalize_agent_slug(slug)
        payload: dict[str, Any] = {}
        if display_name is not None:
            payload["display_name"] = _validate_display_name(display_name)
        if not isinstance(icon, _UnsetType):
            payload["icon"] = icon
        encoded = json.dumps(payload).encode("utf-8")
        data = self._request(
            "PUT",
            f"/api/agents/{urllib.parse.quote(norm_slug, safe='')}",
            body=encoded,
            content_type="application/json",
        )
        agent = data.get("agent")
        return agent if isinstance(agent, dict) else data

    def upload_avatar(
        self,
        slug: str,
        image: Path | str | bytes,
        *,
        validate: bool = True,
    ) -> dict[str, Any]:
        """Upload a static PNG or WebP avatar via ``PUT /api/agents/:slug/avatar``."""
        norm_slug = normalize_agent_slug(slug)
        raw = _read_image_bytes(image)
        mime_type = inspect_avatar_bytes(raw).mime_type if validate else _sniff_avatar_mime(raw)
        data = self._request(
            "PUT",
            f"/api/agents/{urllib.parse.quote(norm_slug, safe='')}/avatar",
            body=raw,
            content_type=mime_type,
        )
        agent = data.get("agent")
        return agent if isinstance(agent, dict) else data

    def register_agent(
        self,
        slug: str,
        *,
        display_name: str | None = None,
        icon: str | None | _UnsetType = _UNSET,
        avatar: Path | str | bytes | None = None,
        validate: bool = True,
    ) -> dict[str, Any]:
        """Upsert an agent profile and optionally upload its custom avatar.

        Validates the avatar bytes locally before issuing ``PUT /api/agents/:slug`` so a
        bad file path or oversized image fails before mutating server state.
        """
        norm_slug = normalize_agent_slug(slug)
        avatar_bytes: bytes | None = None
        if avatar is not None:
            avatar_bytes = _read_image_bytes(avatar)
            if validate:
                inspect_avatar_bytes(avatar_bytes)
        profile = self.upsert_agent(norm_slug, display_name=display_name, icon=icon)
        if avatar_bytes is not None:
            profile = self.upload_avatar(norm_slug, avatar_bytes, validate=validate)
        return profile

    def delete_avatar(self, slug: str) -> dict[str, Any]:
        """Remove an agent's custom avatar via ``DELETE /api/agents/:slug/avatar``."""
        norm_slug = normalize_agent_slug(slug)
        data = self._request(
            "DELETE",
            f"/api/agents/{urllib.parse.quote(norm_slug, safe='')}/avatar",
        )
        agent = data.get("agent")
        return agent if isinstance(agent, dict) else data

    def delete_agent(self, slug: str) -> dict[str, Any]:
        """Delete an agent profile and its R2 avatar via ``DELETE /api/agents/:slug``."""
        norm_slug = normalize_agent_slug(slug)
        return self._request(
            "DELETE",
            f"/api/agents/{urllib.parse.quote(norm_slug, safe='')}",
        )


def _format_agent_line(agent: dict[str, Any], *, origin: str) -> str:
    slug = str(agent.get("slug") or "")
    name = str(agent.get("display_name") or slug)
    icon = agent.get("icon") or "-"
    avatar_url = agent.get("avatar_url")
    avatar_display = (
        f"{origin}{avatar_url}"
        if isinstance(avatar_url, str) and avatar_url.startswith("/")
        else (avatar_url or "-")
    )
    return f"{slug}\t{name}\ticon={icon}\tavatar={avatar_display}"


def _build_client_from_args(args: argparse.Namespace) -> AgentProfilesClient:
    origin = normalize_origin(args.origin)
    explicit_token = (args.pages_token or os.environ.get("PAGES_TOKEN") or "").strip()
    if explicit_token:
        return AgentProfilesClient(origin, explicit_token)

    _, token = load_or_login_pages_oauth(
        origin,
        token_path=args.oauth_file,
        interactive=True,
        force_login=bool(args.login),
        open_browser=not bool(args.no_browser),
    )
    tok_ref = [token]

    def _refresh() -> str:
        fresh = refresh_oauth_token(origin, current_token=tok_ref[0], token_path=args.oauth_file)
        if fresh:
            tok_ref[0] = fresh
        return fresh

    return AgentProfilesClient(origin, token, refresh_token_fn=_refresh)


def _add_common_flags(parser: argparse.ArgumentParser, *, suppress_defaults: bool = False) -> None:
    d = argparse.SUPPRESS if suppress_defaults else None
    parser.add_argument(
        "--origin",
        default=d if suppress_defaults else default_pages_origin(),
        help="Pages origin URL (default: PAGES_ORIGIN env var or https://pages.kiloapps.io)",
    )
    parser.add_argument(
        "--oauth-file",
        type=Path,
        default=d if suppress_defaults else DEFAULT_OAUTH_PATH,
        help="Standalone OAuth token store path",
    )
    parser.add_argument(
        "--pages-token",
        default=d if suppress_defaults else "",
        help=(
            "Explicit Pages Bearer token or API key (overrides OAuth store; also reads PAGES_TOKEN)"
        ),
    )
    parser.add_argument(
        "--login",
        action="store_true",
        default=d if suppress_defaults else False,
        help="Force interactive OAuth login before running the command",
    )
    parser.add_argument(
        "--no-browser",
        action="store_true",
        default=d if suppress_defaults else False,
        help="Print the OAuth authorization URL without opening a browser",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        default=d if suppress_defaults else False,
        help="Print raw JSON output",
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="pages-agents",
        description="Manage registered Pages agent profiles and custom R2 avatars (nteract#5687).",
    )
    _add_common_flags(parser, suppress_defaults=False)

    sub = parser.add_subparsers(dest="command", required=True)

    p_list = sub.add_parser("list", help="List registered agent profiles")
    _add_common_flags(p_list, suppress_defaults=True)

    p_set = sub.add_parser(
        "set", help="Create or update an agent profile (and optionally upload its avatar)"
    )
    _add_common_flags(p_set, suppress_defaults=True)
    p_set.add_argument("slug", help="Canonical agent slug (e.g. data-analyst, pageling)")
    p_set.add_argument(
        "--name", dest="display_name", default=None, help="Display name (<= 80 UTF-8 bytes)"
    )
    icon_group = p_set.add_mutually_exclusive_group()
    icon_group.add_argument(
        "--icon", default=None, help="Curated Lucide fallback icon name (e.g. mic, feather)"
    )
    icon_group.add_argument(
        "--clear-icon", action="store_true", help="Clear the stored fallback icon"
    )
    p_set.add_argument(
        "--avatar",
        type=Path,
        default=None,
        help="Static PNG or WebP avatar (<= 64 KiB, <= 256x256)",
    )

    p_up = sub.add_parser(
        "upload-avatar", help="Upload a static PNG or WebP avatar for an agent profile"
    )
    _add_common_flags(p_up, suppress_defaults=True)
    p_up.add_argument("slug", help="Canonical agent slug")
    p_up.add_argument(
        "file", type=Path, help="Path to static PNG or WebP image (<= 64 KiB, <= 256x256)"
    )
    p_up.add_argument(
        "--create",
        action="store_true",
        help="Create the agent profile with PUT /api/agents/:slug first if it does not exist",
    )
    p_up.add_argument(
        "--name",
        dest="display_name",
        default=None,
        help="Optional display name when used with --create",
    )
    p_up.add_argument("--icon", default=None, help="Optional fallback icon when used with --create")

    p_del_av = sub.add_parser("delete-avatar", help="Remove an agent's custom R2 avatar")
    _add_common_flags(p_del_av, suppress_defaults=True)
    p_del_av.add_argument("slug", help="Canonical agent slug")

    p_del = sub.add_parser("delete", help="Delete an agent profile and its R2 avatar")
    _add_common_flags(p_del, suppress_defaults=True)
    p_del.add_argument("slug", help="Canonical agent slug")

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    try:
        client = _build_client_from_args(args)
        if args.command == "list":
            agents = client.list_agents()
            if args.json:
                print(json.dumps({"agents": agents}, indent=2))
            elif not agents:
                print("No registered agent profiles.")
            else:
                for agent in agents:
                    print(_format_agent_line(agent, origin=client.origin))
            return 0

        if args.command == "set":
            icon_arg: str | None | _UnsetType = _UNSET
            if args.clear_icon:
                icon_arg = None
            elif args.icon is not None:
                icon_arg = args.icon
            agent = client.register_agent(
                args.slug,
                display_name=args.display_name,
                icon=icon_arg,
                avatar=args.avatar,
            )
            if args.json:
                print(json.dumps({"agent": agent}, indent=2))
            else:
                print(_format_agent_line(agent, origin=client.origin))
            return 0

        if args.command == "upload-avatar":
            if args.create or args.display_name is not None or args.icon is not None:
                icon_val: str | None | _UnsetType = args.icon if args.icon is not None else _UNSET
                agent = client.register_agent(
                    args.slug,
                    display_name=args.display_name,
                    icon=icon_val,
                    avatar=args.file,
                )
            else:
                agent = client.upload_avatar(args.slug, args.file)
            if args.json:
                print(json.dumps({"agent": agent}, indent=2))
            else:
                print(_format_agent_line(agent, origin=client.origin))
            return 0

        if args.command == "delete-avatar":
            agent = client.delete_avatar(args.slug)
            if args.json:
                print(json.dumps({"agent": agent}, indent=2))
            else:
                print(_format_agent_line(agent, origin=client.origin))
            return 0

        if args.command == "delete":
            result = client.delete_agent(args.slug)
            if args.json:
                print(json.dumps(result, indent=2))
            else:
                print(f"Deleted agent profile {result.get('slug', args.slug)}.")
            return 0

        parser.error(f"Unknown command: {args.command}")
        return 2
    except (ValueError, FileNotFoundError, AgentProfileAPIError, RuntimeError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
