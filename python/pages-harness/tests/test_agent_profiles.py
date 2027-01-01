"""Unit tests for agent_profiles (nteract#5687 REST client, local image validation, and CLI)."""

from __future__ import annotations

import base64
import json
import struct
import threading
import zlib
from collections.abc import Generator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

import pages_harness
from pages_harness import (
    AGENT_AVATAR_MAX_BYTES,
    AGENT_AVATAR_MAX_DIMENSION,
    AgentProfileAPIError,
    AgentProfilesClient,
    InspectedAvatar,
    agent_profile_slug,
    inspect_avatar_bytes,
    normalize_agent_slug,
)
from pages_harness.agent_profiles import main as agents_cli_main

ONE_BY_ONE_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
)
ONE_BY_ONE_WEBP_VP8L = base64.b64decode("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=")
ONE_BY_ONE_JPEG = base64.b64decode(
    "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA="
)


def _png_chunk(chunk_type: bytes, payload: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + payload) & 0xFFFFFFFF
    return struct.pack(">I", len(payload)) + chunk_type + payload + struct.pack(">I", crc)


def _make_png(width: int, height: int, *, animated: bool = False) -> bytes:
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    chunks = [_png_chunk(b"IHDR", ihdr)]
    if animated:
        chunks.append(_png_chunk(b"acTL", struct.pack(">II", 2, 0)))
    chunks.append(_png_chunk(b"IDAT", zlib.compress(b"\x00\x00\x00\x00")))
    chunks.append(_png_chunk(b"IEND", b""))
    return b"\x89PNG\r\n\x1a\n" + b"".join(chunks)


def _make_webp_vp8x(width: int, height: int, *, animated: bool = False) -> bytes:
    flags = 0x02 if animated else 0x00
    w_m1 = width - 1
    h_m1 = height - 1
    vp8x_payload = bytes(
        [
            flags,
            0,
            0,
            0,
            w_m1 & 0xFF,
            (w_m1 >> 8) & 0xFF,
            (w_m1 >> 16) & 0xFF,
            h_m1 & 0xFF,
            (h_m1 >> 8) & 0xFF,
            (h_m1 >> 16) & 0xFF,
        ]
    )
    chunks = b"VP8X" + struct.pack("<I", len(vp8x_payload)) + vp8x_payload
    if animated:
        anim_payload = b"\x00" * 6
        chunks += b"ANIM" + struct.pack("<I", len(anim_payload)) + anim_payload
    riff_size = 4 + len(chunks)
    return b"RIFF" + struct.pack("<I", riff_size) + b"WEBP" + chunks


def _make_webp_vp8(width: int, height: int) -> bytes:
    payload = b"\x00\x00\x00\x9d\x01\x2a" + struct.pack("<HH", width, height)
    chunks = b"VP8 " + struct.pack("<I", len(payload)) + payload
    return b"RIFF" + struct.pack("<I", 4 + len(chunks)) + b"WEBP" + chunks


@contextmanager
def _stub_agents_server(
    *,
    valid_token: str = "tok-1",
    refreshed_token: str = "tok-2",
) -> Generator[tuple[str, dict[str, Any]], None, None]:
    state: dict[str, Any] = {
        "valid_token": valid_token,
        "refreshed_token": refreshed_token,
        "profiles": {},
        "avatars": {},
        "requests": [],
        "avatar_seq": 0,
    }

    class _Handler(BaseHTTPRequestHandler):
        def _send_json(self, status: int, payload: dict[str, Any]) -> None:
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _check_auth(self) -> bool:
            auth = self.headers.get("Authorization") or ""
            expected = f"Bearer {state['valid_token']}"
            if auth != expected:
                self._send_json(401, {"error": "Unauthorized", "code": "unauthorized"})
                return False
            return True

        def _record(self, method: str, body: bytes) -> None:
            state["requests"].append(
                {
                    "method": method,
                    "path": self.path,
                    "content_type": self.headers.get("Content-Type") or "",
                    "auth": self.headers.get("Authorization") or "",
                    "body": body,
                }
            )

        def do_GET(self) -> None:  # noqa: N802
            self._record("GET", b"")
            if not self._check_auth():
                return
            if self.path == "/api/agents":
                agents = [state["profiles"][k] for k in sorted(state["profiles"])]
                self._send_json(200, {"agents": agents})
                return
            self._send_json(404, {"error": "Not found", "code": "not_found"})

        def do_PUT(self) -> None:  # noqa: N802
            length = int(self.headers.get("Content-Length") or "0")
            body = self.rfile.read(length) if length else b""
            self._record("PUT", body)
            if not self._check_auth():
                return
            if self.path.startswith("/api/agents/") and self.path.endswith("/avatar"):
                slug = self.path[len("/api/agents/") : -len("/avatar")]
                existing = state["profiles"].get(slug)
                if not existing:
                    self._send_json(
                        404,
                        {"error": f"Agent profile {slug!r} not found", "code": "agent_not_found"},
                    )
                    return
                state["avatar_seq"] += 1
                avatar_id = f"av_{state['avatar_seq']:022d}"
                state["avatars"][avatar_id] = (self.headers.get("Content-Type"), body)
                existing["avatar_url"] = f"/api/agent-avatars/{avatar_id}"
                existing["updated_at"] = "2026-12-13T17:30:00.000Z"
                self._send_json(200, {"agent": dict(existing)})
                return
            if self.path.startswith("/api/agents/"):
                slug = self.path[len("/api/agents/") :]
                parsed = json.loads(body.decode("utf-8")) if body else {}
                existing = state["profiles"].get(slug)
                created = existing is None
                profile = (
                    dict(existing)
                    if existing
                    else {
                        "slug": slug,
                        "display_name": slug,
                        "icon": None,
                        "avatar_url": None,
                        "updated_at": "2026-12-13T17:30:00.000Z",
                    }
                )
                if "display_name" in parsed:
                    profile["display_name"] = parsed["display_name"]
                if "icon" in parsed:
                    profile["icon"] = parsed["icon"]
                state["profiles"][slug] = profile
                self._send_json(201 if created else 200, {"agent": dict(profile)})
                return
            self._send_json(404, {"error": "Not found", "code": "not_found"})

        def do_DELETE(self) -> None:  # noqa: N802
            self._record("DELETE", b"")
            if not self._check_auth():
                return
            if self.path.startswith("/api/agents/") and self.path.endswith("/avatar"):
                slug = self.path[len("/api/agents/") : -len("/avatar")]
                existing = state["profiles"].get(slug)
                if not existing:
                    self._send_json(
                        404,
                        {"error": f"Agent profile {slug!r} not found", "code": "agent_not_found"},
                    )
                    return
                existing["avatar_url"] = None
                self._send_json(200, {"agent": dict(existing)})
                return
            if self.path.startswith("/api/agents/"):
                slug = self.path[len("/api/agents/") :]
                if slug not in state["profiles"]:
                    self._send_json(
                        404,
                        {"error": f"Agent profile {slug!r} not found", "code": "agent_not_found"},
                    )
                    return
                del state["profiles"][slug]
                self._send_json(200, {"deleted": True, "slug": slug})
                return
            self._send_json(404, {"error": "Not found", "code": "not_found"})

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    port = int(server.server_address[1])
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{port}", state
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5.0)


def test_public_exports() -> None:
    for sym in (
        "AGENT_AVATAR_MAX_BYTES",
        "AGENT_AVATAR_MAX_DIMENSION",
        "AGENT_DISPLAY_NAME_MAX",
        "AGENT_PROFILE_LIMIT",
        "AGENT_SLUG_MAX",
        "AgentProfileAPIError",
        "AgentProfilesClient",
        "InspectedAvatar",
        "agent_profile_slug",
        "inspect_avatar_bytes",
        "normalize_agent_slug",
    ):
        assert hasattr(pages_harness, sym)
        assert sym in pages_harness.__all__


def test_slug_normalization_and_folding() -> None:
    assert normalize_agent_slug("voice-scribe") == "voice-scribe"
    assert normalize_agent_slug("  Chalkie-1  ") == "chalkie-1"
    assert agent_profile_slug("Voice Scribe") == "voice-scribe"
    assert agent_profile_slug("my__cool_agent") == "my-cool-agent"
    assert agent_profile_slug("../bad") is None

    with pytest.raises(ValueError, match="did you mean 'voice-scribe'"):
        normalize_agent_slug("Voice Scribe")
    with pytest.raises(ValueError, match="Invalid agent slug"):
        normalize_agent_slug("-leading-hyphen")
    with pytest.raises(ValueError, match="Invalid agent slug"):
        normalize_agent_slug("a" * 65)


def test_inspect_avatar_bytes_valid_and_rejected_cases() -> None:
    assert inspect_avatar_bytes(ONE_BY_ONE_PNG) == InspectedAvatar(
        "image/png", 1, 1, len(ONE_BY_ONE_PNG)
    )
    max_png = _make_png(AGENT_AVATAR_MAX_DIMENSION, AGENT_AVATAR_MAX_DIMENSION)
    assert inspect_avatar_bytes(max_png).width == 256

    assert inspect_avatar_bytes(ONE_BY_ONE_WEBP_VP8L) == InspectedAvatar(
        "image/webp", 1, 1, len(ONE_BY_ONE_WEBP_VP8L)
    )
    vp8_webp = _make_webp_vp8(128, 96)
    assert inspect_avatar_bytes(vp8_webp) == InspectedAvatar("image/webp", 128, 96, len(vp8_webp))
    vp8x_webp = _make_webp_vp8x(256, 256)
    assert inspect_avatar_bytes(vp8x_webp) == InspectedAvatar(
        "image/webp", 256, 256, len(vp8x_webp)
    )

    with pytest.raises(ValueError, match="empty"):
        inspect_avatar_bytes(b"")
    with pytest.raises(ValueError, match="65536 bytes"):
        inspect_avatar_bytes(ONE_BY_ONE_PNG + b"\x00" * AGENT_AVATAR_MAX_BYTES)
    with pytest.raises(ValueError, match="static PNG or WebP"):
        inspect_avatar_bytes(ONE_BY_ONE_JPEG)
    with pytest.raises(ValueError, match="static PNG or WebP"):
        inspect_avatar_bytes(b"<svg xmlns='http://www.w3.org/2000/svg'></svg>")
    with pytest.raises(ValueError, match="256x256"):
        inspect_avatar_bytes(_make_png(257, 128))
    with pytest.raises(ValueError, match="256x256"):
        inspect_avatar_bytes(_make_webp_vp8x(128, 257))
    with pytest.raises(ValueError, match="Animated PNG"):
        inspect_avatar_bytes(_make_png(64, 64, animated=True))
    with pytest.raises(ValueError, match="Animated WebP"):
        inspect_avatar_bytes(_make_webp_vp8x(64, 64, animated=True))


def test_agent_profiles_client_full_lifecycle_and_fail_fast(tmp_path: Path) -> None:
    png_file = tmp_path / "voice-scribe.png"
    png_file.write_bytes(ONE_BY_ONE_PNG)
    jpeg_file = tmp_path / "bad.jpg"
    jpeg_file.write_bytes(ONE_BY_ONE_JPEG)

    with _stub_agents_server() as (origin, state):
        client = AgentProfilesClient(origin, "tok-1")

        # Invalid avatar fails locally with zero network requests.
        with pytest.raises(ValueError, match="static PNG or WebP"):
            client.register_agent(
                "voice-scribe", display_name="Voice Scribe", icon="mic", avatar=jpeg_file
            )
        assert state["requests"] == []

        # Register profile + upload PNG avatar.
        profile = client.register_agent(
            "voice-scribe",
            display_name="Voice Scribe",
            icon="mic",
            avatar=png_file,
        )
        assert profile["slug"] == "voice-scribe"
        assert profile["display_name"] == "Voice Scribe"
        assert profile["icon"] == "mic"
        assert profile["avatar_url"].startswith("/api/agent-avatars/av_")
        assert state["requests"][1]["content_type"] == "image/png"
        assert state["requests"][1]["body"] == ONE_BY_ONE_PNG

        # Omitting icon preserves existing icon; explicit icon=None clears it.
        updated = client.upsert_agent("voice-scribe", display_name="Voice Scribe Live")
        assert updated["icon"] == "mic"
        cleared = client.upsert_agent("voice-scribe", icon=None)
        assert cleared["icon"] is None

        # List, delete avatar, delete profile, and verify structured 404.
        listed = client.list_agents()
        assert [a["slug"] for a in listed] == ["voice-scribe"]

        no_avatar = client.delete_avatar("voice-scribe")
        assert no_avatar["avatar_url"] is None

        deleted = client.delete_agent("voice-scribe")
        assert deleted == {"deleted": True, "slug": "voice-scribe"}

        with pytest.raises(AgentProfileAPIError) as exc_info:
            client.delete_agent("voice-scribe")
        assert exc_info.value.status == 404
        assert exc_info.value.code == "agent_not_found"


def test_agent_profiles_client_refreshes_once_on_401() -> None:
    with _stub_agents_server(valid_token="fresh-tok") as (origin, state):
        refreshes = 0

        def _refresh() -> str:
            nonlocal refreshes
            refreshes += 1
            return "fresh-tok"

        client = AgentProfilesClient(origin, "stale-tok", refresh_token_fn=_refresh)
        agents = client.list_agents()
        assert agents == []
        assert refreshes == 1
        assert client.token == "fresh-tok"
        assert [r["auth"] for r in state["requests"]] == ["Bearer stale-tok", "Bearer fresh-tok"]


def test_pages_agents_cli_roundtrip(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    webp_file = tmp_path / "chalkie.webp"
    webp_file.write_bytes(ONE_BY_ONE_WEBP_VP8L)

    with _stub_agents_server(valid_token="cli-tok") as (origin, _state):
        rc = agents_cli_main(
            [
                "set",
                "chalkie",
                "--name",
                "Chalkie",
                "--icon",
                "graduation-cap",
                "--avatar",
                str(webp_file),
                "--origin",
                origin,
                "--pages-token",
                "cli-tok",
                "--json",
            ]
        )
        assert rc == 0
        payload = json.loads(capsys.readouterr().out)
        assert payload["agent"]["slug"] == "chalkie"
        assert payload["agent"]["display_name"] == "Chalkie"
        assert payload["agent"]["avatar_url"].startswith("/api/agent-avatars/av_")

        rc = agents_cli_main(["list", "--origin", origin, "--pages-token", "cli-tok"])
        assert rc == 0
        out = capsys.readouterr().out
        assert "chalkie\tChalkie\ticon=graduation-cap" in out
        assert f"avatar={origin}/api/agent-avatars/av_" in out

        rc = agents_cli_main(
            ["delete-avatar", "chalkie", "--origin", origin, "--pages-token", "cli-tok"]
        )
        assert rc == 0
        assert "avatar=-" in capsys.readouterr().out

        rc = agents_cli_main(["delete", "chalkie", "--origin", origin, "--pages-token", "cli-tok"])
        assert rc == 0
        assert "Deleted agent profile chalkie." in capsys.readouterr().out

        rc = agents_cli_main(["delete", "chalkie", "--origin", origin, "--pages-token", "cli-tok"])
        assert rc == 1
        assert "agent_not_found" in capsys.readouterr().err
