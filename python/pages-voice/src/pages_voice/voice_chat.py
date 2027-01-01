"""Turn-taking voice conversation loop with a live Pages document (`pages-voice-chat`).

Pairs the local Rust `voice` CLI (`voice converse` / `voice say` / `voice listen`,
Apple Silicon Kokoro TTS + Whisper STT) with a Kilo Gateway LLM and live Pages MCP
tools (`InlinePageTracker` + `PagesToolDispatcher`).

Flow per turn:
1. Poll `InlinePageTracker` for any human/agent edits made to the Page since the last turn.
2. Model speaks its concise reply aloud and immediately listens via `voice converse`.
3. User's spoken utterance is sent to the model with live Page context + MCP edit/comment tools.
4. Model executes any requested Page edits/comments and speaks a crisp 2-4 sentence reply.
"""

from __future__ import annotations

import argparse
import base64
import io
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.parse
import wave
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from pages_harness.http_mcp import StreamableHttpPagesMCP
from pages_harness.inline_page import InlinePageTracker
from pages_harness.pages_oauth import (
    DEFAULT_OAUTH_PATH,
    default_pages_origin,
    load_or_login_pages_oauth,
    refresh_oauth_token,
)
from pages_harness.tool_loop import (
    PagesToolDispatcher,
    build_assistant_turn_message,
    build_pageling_tools,
    extract_reasoning_tokens,
)
from pages_voice.voice_scribe import (
    VadFrameAccumulator,
    _load_kilo_auth,
    _read_kilo_mcp_auth_readonly,
    _reload_kilo_mcp_token_readonly,
    make_openai_scribe_call,
)

VOICE_CHAT_MCP_TOOLS: tuple[str, ...] = (
    "read_page",
    "read_page_changes",
    "edit_page",
    "list_page_comments",
    "manage_page_comment",
)

VOICE_CHAT_MODEL_PRESETS: dict[str, str] = {
    "flash": "google/gemini-3-flash-preview",
    "flash38": "google/gemini-3.8-flash",
    "neon": "google/gemini-4-neon",
    "opus": "anthropic/claude-opus-5.5",
    "astra": "openai/gpt-6.3-astra",
}

VOICE_CHAT_SYSTEM_PROMPT = (
    "You are a live voice collaborator conversing with a human about a shared Pages document.\n"
    "\n"
    "Rules for spoken conversation:\n"
    "1. Keep every spoken reply concise (2 to 4 natural sentences, under ~70 words) unless "
    "the user explicitly asks for a longer readout.\n"
    "2. Speak in plain conversational prose. Never read raw URLs, UUIDs, node IDs, markdown "
    "syntax, backticks, or table pipes aloud.\n"
    "3. You have live Pages MCP tools (`read_page`, `edit_page`, `list_page_comments`, "
    "`manage_page_comment`). When the user asks you to edit the Page, add a section, fix a "
    "number, or reply to a comment, execute the tool call first and then briefly confirm what "
    "you changed out loud.\n"
    "4. Always use the latest `revision` shown in the inline Page snapshot or delta before "
    "calling `edit_page`. Generate a unique `nonce` per write.\n"
    "5. Stay grounded in what is actually on the Page and what the user says; if something "
    "isn't on the Page, say so briefly.\n"
)

_EXIT_PHRASES = frozenset(
    {
        "goodbye",
        "good bye",
        "bye",
        "bye bye",
        "stop listening",
        "end session",
        "end conversation",
        "exit",
        "quit",
    }
)

_PAGE_URL_RE = re.compile(
    r"^(https?://[^/]+)/p/([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?:/.*)?$"
)


def parse_page_target(target: str, default_origin: str | None = None) -> tuple[str, str]:
    """Parse either a bare page UUID or a full Page URL into `(origin, page_id)`."""
    raw = target.strip()
    m = _PAGE_URL_RE.match(raw)
    if m:
        return m.group(1).rstrip("/"), m.group(2)
    origin = default_origin if default_origin is not None else default_pages_origin()
    return origin.rstrip("/"), raw


def is_exit_utterance(text: str) -> bool:
    """Return True when the spoken utterance is a clean exit command."""
    norm = re.sub(r"[^a-z\s]", "", text.lower()).strip()
    norm = re.sub(r"\s+", " ", norm)
    return norm in _EXIT_PHRASES


def strip_for_speech(text: str) -> str:
    """Clean markdown/URLs/code blocks so TTS sounds natural."""
    out = re.sub(r"```[\s\S]*?```", " ", text)
    out = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", out)
    out = re.sub(r"<https?://[^>]+>", "", out)
    out = re.sub(r"https?://\S+", "", out)
    out = re.sub(r"`([^`]+)`", r"\1", out)
    out = re.sub(r"[*_~#>]+", " ", out)
    out = re.sub(r"\s+", " ", out).strip()
    return out


def resolve_kilo_gateway_auth(
    profile: str = "kilo", auth_path: Path | None = None
) -> tuple[str, str, str]:
    """Resolve `(api_url, api_key, org_id)` for Kilo Gateway or an explicit OpenAI-compatible URL.

    Provider credentials never cross boundaries:
    - `KILO_GATEWAY_API_KEY` targets `KILO_GATEWAY_BASE_URL` (default Kilo Gateway).
    - `OPENAI_API_KEY` is only used when `OPENAI_BASE_URL` is also set.
    - Otherwise falls back to Kilo `auth.json` (`auth_path` or `~/.local/share/kilo/auth.json`).
    """
    del profile
    kilo_key = os.environ.get("KILO_GATEWAY_API_KEY", "").strip()
    kilo_base = (
        os.environ.get("KILO_GATEWAY_BASE_URL", "").strip() or "https://ai-gateway.kilo.ai/api/v1"
    )
    kilo_org = os.environ.get("KILO_ORGANIZATION_ID", "").strip()
    if kilo_key:
        return f"{kilo_base.rstrip('/')}/chat/completions", kilo_key, kilo_org

    openai_base = os.environ.get("OPENAI_BASE_URL", "").strip()
    openai_key = os.environ.get("OPENAI_API_KEY", "").strip()
    if openai_base:
        if not openai_key and urllib.parse.urlparse(openai_base).hostname not in {
            "127.0.0.1",
            "localhost",
            "::1",
        }:
            raise RuntimeError("OPENAI_API_KEY is required when OPENAI_BASE_URL is non-loopback.")
        base = openai_base.rstrip("/")
        url = base if base.endswith("/chat/completions") else f"{base}/chat/completions"
        return url, openai_key, ""

    key, org = _load_kilo_auth(auth_path)
    if not key:
        target = auth_path or (Path.home() / ".local" / "share" / "kilo" / "auth.json")
        raise RuntimeError(
            f"No Kilo Gateway key found in {target}. "
            "Set KILO_GATEWAY_API_KEY, pass --kilo-auth <path>, "
            "or set OPENAI_BASE_URL + OPENAI_API_KEY."
        )
    return f"{kilo_base.rstrip('/')}/chat/completions", key, org


def pcm16_to_wav_bytes(pcm: bytes, sample_rate: int = 16000) -> bytes:
    """Wrap raw 16-bit mono signed PCM bytes in a standard WAV header."""
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm)
    return buf.getvalue()


def record_vad_wav_turn(
    *,
    mic_device: str = ":1",
    sample_rate: int = 16000,
    pause_flush_s: float = 1.0,
    max_turn_s: float = 25.0,
    idle_timeout_s: float = 45.0,
) -> bytes:
    """Capture one spoken turn from `ffmpeg` (avfoundation) into 16 kHz WAV bytes using VAD."""
    ffmpeg = shutil.which("ffmpeg") or "ffmpeg"
    cmd = [
        ffmpeg,
        "-nostdin",
        "-loglevel",
        "error",
        "-f",
        "avfoundation",
        "-i",
        mic_device,
        "-ac",
        "1",
        "-ar",
        str(sample_rate),
        "-f",
        "s16le",
        "pipe:1",
    ]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    vad = VadFrameAccumulator(
        sample_rate=sample_rate,
        frame_ms=100,
        pause_flush_s=pause_flush_s,
        max_chunk_s=max_turn_s,
    )
    frame_bytes = int(sample_rate * 0.1) * 2  # 100 ms frames
    t0 = time.monotonic()
    try:
        assert proc.stdout is not None
        while True:
            if time.monotonic() - t0 > idle_timeout_s:
                return b""
            chunk = proc.stdout.read(frame_bytes)
            if not chunk:
                return b""
            flushed = vad.push_frame(chunk)
            if flushed:
                return pcm16_to_wav_bytes(flushed, sample_rate=sample_rate)
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=2.0)
        except subprocess.TimeoutExpired:
            proc.kill()


@dataclass
class VoiceCliIO:
    """Thin wrapper over the local Rust `voice` CLI (`converse`, `say`, `listen`)."""

    voice_bin: str = ""
    voice_name: str = "af_heart"
    speed: float = 1.0
    subs: tuple[str, ...] = ("nteract=enteract",)

    def __post_init__(self) -> None:
        if not self.voice_bin:
            found = shutil.which("voice")
            if found:
                self.voice_bin = found
            else:
                cargo_voice = Path.home() / ".cargo" / "bin" / "voice"
                self.voice_bin = str(cargo_voice) if cargo_voice.is_file() else "voice"

    def _common_args(self) -> list[str]:
        args = ["-q", "-v", self.voice_name, "-s", str(self.speed), "--markdown"]
        for sub in self.subs:
            args.extend(["--sub", sub])
        return args

    def say(self, text: str) -> None:
        spoken = strip_for_speech(text)
        if not spoken:
            return
        cmd = [self.voice_bin, "say", *self._common_args(), spoken]
        subprocess.run(cmd, check=False)

    def listen(self) -> str:
        cmd = [self.voice_bin, "listen", "-q"]
        res = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if res.returncode != 0:
            err = (res.stderr or "").strip()
            raise RuntimeError(f"`voice listen` failed ({res.returncode}): {err}")
        return (res.stdout or "").strip()

    def converse(self, text: str) -> str:
        """Speak `text` aloud and immediately listen for the user's reply in one shot."""
        spoken = strip_for_speech(text)
        if not spoken:
            return self.listen()
        cmd = [self.voice_bin, "converse", *self._common_args(), spoken]
        res = subprocess.run(cmd, capture_output=True, text=True, check=False)
        if res.returncode != 0:
            err = (res.stderr or "").strip()
            raise RuntimeError(f"`voice converse` failed ({res.returncode}): {err}")
        return (res.stdout or "").strip()


class PageVoiceChatSession:
    """Stateful conversational loop over a live Page with inline CRDT deltas + MCP tools."""

    def __init__(
        self,
        *,
        mcp: Any,
        origin: str,
        page_id: str,
        model_fn: Callable[[list[dict[str, Any]], list[dict[str, Any]]], dict[str, Any]],
        max_tool_rounds: int = 6,
        max_history_messages: int = 24,
        log_path: Path | None = None,
    ) -> None:
        self.mcp = mcp
        self.origin = origin.rstrip("/")
        self.page_id = page_id
        self.model_fn = model_fn
        self.max_tool_rounds = max_tool_rounds
        self.max_history_messages = max_history_messages
        self.log_path = log_path
        self.tracker = InlinePageTracker(mcp, page_id=page_id)
        raw_schemas = getattr(mcp, "tool_schemas", None)
        if raw_schemas is None and hasattr(mcp, "tools_by_name"):
            raw_schemas = mcp.tools_by_name()
        self.tools = build_pageling_tools(
            raw_schemas or {},
            self.origin,
            exposed_mcp_tools=VOICE_CHAT_MCP_TOOLS,
            include_python=False,
            include_docs=False,
        )
        self.dispatcher = PagesToolDispatcher(
            mcp=mcp,
            origin=self.origin,
            project_id="",
            allowed_pages={page_id},
            exposed_mcp_tools=VOICE_CHAT_MCP_TOOLS,
        )
        self.messages: list[dict[str, Any]] = [
            {"role": "system", "content": VOICE_CHAT_SYSTEM_PROMPT}
        ]
        self.page_title: str = ""
        self.turn_count: int = 0

    def bootstrap_opening(self, custom_opening: str = "") -> str:
        """Load the initial Page snapshot into context and produce a short spoken opener."""
        snap = self.tracker.snapshot()
        m = re.search(r'"title"\s*:\s*"([^"]+)"', snap) or re.search(r'title="([^"]+)"', snap)
        self.page_title = m.group(1) if m else "this page"
        self.messages.append({"role": "user", "content": f"Current Page snapshot:\n{snap}"})
        if custom_opening:
            self.messages.append({"role": "assistant", "content": custom_opening})
            return custom_opening
        opener = f"I have {self.page_title} open. What would you like to discuss or update?"
        self.messages.append({"role": "assistant", "content": opener})
        return opener

    def _trim_history(self) -> None:
        # Keep system prompt + initial snapshot (first 2 messages) plus the recent tail.
        if len(self.messages) <= self.max_history_messages + 2:
            return
        head = self.messages[:2]
        tail = self.messages[-self.max_history_messages :]
        # Avoid starting the tail on an orphaned tool result message.
        while tail and tail[0].get("role") == "tool":
            tail = tail[1:]
        self.messages = head + tail

    def _append_log(self, record: dict[str, Any]) -> None:
        if self.log_path is None:
            return
        self.log_path.parent.mkdir(parents=True, exist_ok=True)
        with self.log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(record, ensure_ascii=False) + "\n")

    def handle_user_turn(self, user_text: str) -> tuple[str, int, int]:
        """Run one text-transcribed conversational turn (with optional live Page tool calls)."""
        delta = self.tracker.poll_delta()
        if delta:
            content: Any = f"Page updated since last turn:\n{delta}\n\nUser says: {user_text}"
        else:
            content = f"User says: {user_text}"
        return self._run_turn(content=content, user_log_label=user_text)

    def handle_user_audio_turn(
        self, wav_bytes: bytes, *, audio_format: str = "wav"
    ) -> tuple[str, int, int]:
        """Run one native-audio conversational turn (`file` data-URI WAV straight to the model).

        Uses `{"type": "file", "file": {"filename": ...,
        "file_data": "data:audio/wav;base64,..."}}`, which works across
        `google/gemini-4-neon` and `google/gemini-3.8-flash` on Kilo Gateway.
        """
        delta = self.tracker.poll_delta()
        prefix = f"Page updated since last turn:\n{delta}\n\n" if delta else ""
        prompt = (
            f"{prefix}Listen to the user's spoken audio clip below and reply concisely in 2-4 "
            "spoken sentences. "
            "If they ask to edit or comment on the Page, call the Pages tools first. "
            "If they say goodbye or ask to end the session, reply with `[END_SESSION]` "
            "followed by a short farewell."
        )
        b64 = base64.b64encode(wav_bytes).decode("ascii")
        content: list[dict[str, Any]] = [
            {"type": "text", "text": prompt},
            {
                "type": "file",
                "file": {
                    "filename": f"turn.{audio_format}",
                    "file_data": f"data:audio/{audio_format};base64,{b64}",
                },
            },
        ]
        return self._run_turn(content=content, user_log_label=f"<audio:{len(wav_bytes)}B>")

    def _run_turn(self, *, content: Any, user_log_label: str) -> tuple[str, int, int]:
        self.turn_count += 1
        t0 = time.monotonic()
        self.messages.append({"role": "user", "content": content})

        tool_calls_made = 0
        tool_errors = 0
        reasoning_tokens = 0
        reply = ""

        for _ in range(self.max_tool_rounds):
            resp = self.model_fn(self.messages, self.tools)
            reasoning_tokens += extract_reasoning_tokens(resp)
            msg = ((resp.get("choices") or [{}])[0]).get("message") or {}
            assistant_msg = build_assistant_turn_message(msg)
            tool_calls = assistant_msg.get("tool_calls") or []
            self.messages.append(assistant_msg)

            if not tool_calls:
                reply = str(msg.get("content") or "").strip()
                break

            for tc in tool_calls:
                fn = tc.get("function") or {}
                name = str(fn.get("name") or "")
                raw_args = fn.get("arguments") or "{}"
                try:
                    args = json.loads(raw_args) if isinstance(raw_args, str) else dict(raw_args)
                except json.JSONDecodeError:
                    args = {}
                out, is_err, _ = self.dispatcher.dispatch(name, args)
                tool_calls_made += 1
                if is_err:
                    tool_errors += 1
                self.messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": str(tc.get("id") or f"call_{tool_calls_made}"),
                        "content": out[:6000],
                    }
                )
        else:
            reply = "I finished updating the page. What would you like to look at next?"

        if not reply:
            reply = "Done. What next?"

        self._trim_history()
        self._append_log(
            {
                "turn": self.turn_count,
                "ts": time.time(),
                "wall_s": round(time.monotonic() - t0, 2),
                "user": user_log_label,
                "assistant": reply,
                "tool_calls": tool_calls_made,
                "tool_errors": tool_errors,
                "reasoning_tokens": reasoning_tokens,
                "revision": self.tracker.last_revision,
            }
        )
        return reply, tool_calls_made, tool_errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="pages-voice-chat",
        description=(
            "Turn-taking voice conversation loop with a live Pages document "
            "(speak -> listen -> edit -> speak)."
        ),
    )
    parser.add_argument(
        "page", help="Page UUID or full Page URL (e.g. https://pages.kiloapps.io/p/<uuid>/...)"
    )
    parser.add_argument(
        "--origin",
        default="",
        help="Override Pages origin (auto-detected from URL, default PAGES_ORIGIN or https://pages.kiloapps.io)",
    )
    parser.add_argument(
        "--oauth-file", type=Path, default=DEFAULT_OAUTH_PATH, help="Standalone OAuth store path"
    )
    parser.add_argument(
        "--unsafe-kilo-mcp-auth",
        action="store_true",
        help="Opt-in read-only fallback to ~/.local/share/kilo/mcp-auth.json",
    )
    parser.add_argument(
        "--mcp-server-key",
        default="pages",
        help="Key in mcp-auth.json when using --unsafe-kilo-mcp-auth",
    )
    parser.add_argument(
        "--pages-token", default="", help="Optional explicit Pages MCP Bearer token"
    )
    parser.add_argument(
        "--kilo-auth",
        type=Path,
        default=None,
        help="Explicit Kilo auth.json path (default: ~/.local/share/kilo/auth.json)",
    )
    parser.add_argument(
        "--model",
        default="flash",
        help=f"Model preset ({', '.join(VOICE_CHAT_MODEL_PRESETS)}) or full Kilo Gateway model ID "
        f"(default: flash = {VOICE_CHAT_MODEL_PRESETS['flash']})",
    )
    parser.add_argument(
        "--effort",
        default="low",
        help=(
            "Reasoning effort (none, low, medium, high, or '' to omit; default: low). "
            "Astra uses low for none."
        ),
    )
    parser.add_argument(
        "--max-tokens",
        type=int,
        default=4096,
        help="Max completion tokens per model round (default: 4096)",
    )
    parser.add_argument(
        "--voice", default="af_heart", help="Local `voice` CLI voice name (default: af_heart)"
    )
    parser.add_argument(
        "--speed", type=float, default=1.0, help="Speech speed factor (default: 1.0)"
    )
    parser.add_argument(
        "--native-audio",
        action="store_true",
        help=(
            "Send raw 16 kHz WAV turns directly as `input_audio` to the model "
            "(e.g. --model neon or flash) instead of local Whisper STT"
        ),
    )
    parser.add_argument(
        "--mic-device",
        default=":1",
        help="avfoundation mic device for --native-audio (default: :1)",
    )
    parser.add_argument(
        "--silence-s",
        type=float,
        default=1.0,
        help="Pause duration to end a turn in --native-audio mode (default: 1.0)",
    )
    parser.add_argument("--opening", default="", help="Optional custom opening greeting")
    parser.add_argument(
        "--text-only",
        action="store_true",
        help="Type in terminal instead of using mic/speaker (for testing)",
    )
    parser.add_argument(
        "--agent-icon",
        default="audio-lines",
        help="Curated Lucide persona icon for X-Pages-Agent-Icon (default audio-lines; '' to omit)",
    )
    parser.add_argument(
        "--run-dir",
        type=Path,
        default=Path("runs/voice-chat"),
        help="Directory for JSONL conversation logs",
    )
    args = parser.parse_args(argv)
    if args.max_tokens <= 0:
        parser.error("--max-tokens must be a positive integer")

    default_origin = args.origin or default_pages_origin()
    origin, page_id = parse_page_target(args.page, default_origin=default_origin)
    if args.origin:
        origin = args.origin.rstrip("/")

    # Pages MCP auth (isolated CIMD OAuth by default)
    refresh_fn: Callable[[], str] | None = None
    if args.pages_token:
        mcp_url, pages_tok = f"{origin}/mcp", args.pages_token
    elif args.unsafe_kilo_mcp_auth:
        mcp_url, pages_tok = _read_kilo_mcp_auth_readonly(args.mcp_server_key)
        tok_ref = [pages_tok]

        def _refresh_ro() -> str:
            fresh = _reload_kilo_mcp_token_readonly(args.mcp_server_key, tok_ref[0])
            if fresh:
                tok_ref[0] = fresh
            return fresh

        refresh_fn = _refresh_ro
    else:
        mcp_url, pages_tok = load_or_login_pages_oauth(
            origin, token_path=args.oauth_file, interactive=True
        )
        tok_ref = [pages_tok]

        def _refresh_own() -> str:
            fresh = refresh_oauth_token(
                origin, current_token=tok_ref[0], token_path=args.oauth_file
            )
            if fresh:
                tok_ref[0] = fresh
            return fresh

        refresh_fn = _refresh_own

    api_url, api_key, org_id = resolve_kilo_gateway_auth(auth_path=args.kilo_auth)
    model_id = VOICE_CHAT_MODEL_PRESETS.get(args.model, args.model)
    model_fn = make_openai_scribe_call(
        api_url=api_url,
        api_key=api_key,
        model=model_id,
        reasoning_effort=args.effort,
        org_id=org_id,
        max_tokens=args.max_tokens,
    )

    mcp = StreamableHttpPagesMCP(
        mcp_url,
        pages_tok,
        refresh_token_fn=refresh_fn,
        agent="Voice Chat",
        agent_icon=args.agent_icon,
    )
    log_path = args.run_dir / f"chat-{page_id[:8]}.jsonl"
    session = PageVoiceChatSession(
        mcp=mcp,
        origin=origin,
        page_id=page_id,
        model_fn=model_fn,
        log_path=log_path,
    )

    voice_io = None if args.text_only else VoiceCliIO(voice_name=args.voice, speed=args.speed)
    mode_label = (
        "native-audio (WAV -> model)" if args.native_audio else "local-stt (voice converse)"
    )
    print(
        f"[voice-chat] Connected to {origin}/p/{page_id} | model={model_id} | mode={mode_label}",
        flush=True,
    )
    if not args.text_only:
        print(
            f"[voice-chat] Using local voice CLI ({args.voice}, {args.speed}x) — "
            "say 'goodbye' or press Ctrl-C to stop",
            flush=True,
        )

    audio_dir = args.run_dir / f"audio-{page_id[:8]}"
    next_spoken = session.bootstrap_opening(custom_opening=args.opening)
    try:
        while True:
            print(f"\n[assistant] {next_spoken}", flush=True)
            if args.text_only:
                try:
                    user_text = input("\n[you] ").strip()
                except EOFError:
                    break
                if not user_text:
                    next_spoken = "I didn't catch that. Go ahead whenever you're ready."
                    continue
                if is_exit_utterance(user_text):
                    print("[assistant] Sounds good, ending our session now.", flush=True)
                    break
                t0 = time.monotonic()
                reply, n_tools, n_errs = session.handle_user_turn(user_text)
                dt = time.monotonic() - t0
                print(
                    f"[voice-chat] turn #{session.turn_count} ({dt:.1f}s, "
                    f"tools={n_tools}, errs={n_errs}, rev={session.tracker.last_revision})",
                    flush=True,
                )
                next_spoken = reply
                continue

            assert voice_io is not None
            if args.native_audio:
                voice_io.say(next_spoken)
                print(f"[voice-chat] listening on {args.mic_device}...", flush=True)
                wav_bytes = record_vad_wav_turn(
                    mic_device=args.mic_device,
                    pause_flush_s=args.silence_s,
                )
                if not wav_bytes:
                    next_spoken = "I didn't hear anything. Go ahead whenever you're ready."
                    continue
                audio_dir.mkdir(parents=True, exist_ok=True)
                clip_path = audio_dir / f"turn-{session.turn_count + 1:03d}.wav"
                clip_path.write_bytes(wav_bytes)
                print(
                    f"[you] <audio {len(wav_bytes) / 1024:.1f} KB -> {clip_path.name}>", flush=True
                )
                t0 = time.monotonic()
                reply, n_tools, n_errs = session.handle_user_audio_turn(wav_bytes)
                dt = time.monotonic() - t0
                print(
                    f"[voice-chat] turn #{session.turn_count} ({dt:.1f}s, "
                    f"tools={n_tools}, errs={n_errs}, rev={session.tracker.last_revision})",
                    flush=True,
                )
                if "[END_SESSION]" in reply:
                    farewell = (
                        reply.replace("[END_SESSION]", "").strip()
                        or "Sounds good, ending our session now."
                    )
                    print(f"[assistant] {farewell}", flush=True)
                    voice_io.say(farewell)
                    break
                next_spoken = reply
            else:
                user_text = voice_io.converse(next_spoken)
                if not user_text:
                    next_spoken = "I didn't catch that. Go ahead whenever you're ready."
                    continue
                print(f"[you] {user_text}", flush=True)
                if is_exit_utterance(user_text):
                    farewell = "Sounds good, ending our session now."
                    print(f"[assistant] {farewell}", flush=True)
                    voice_io.say(farewell)
                    break
                t0 = time.monotonic()
                reply, n_tools, n_errs = session.handle_user_turn(user_text)
                dt = time.monotonic() - t0
                print(
                    f"[voice-chat] turn #{session.turn_count} ({dt:.1f}s, "
                    f"tools={n_tools}, errs={n_errs}, rev={session.tracker.last_revision})",
                    flush=True,
                )
                next_spoken = reply
    except KeyboardInterrupt:
        print("\n[voice-chat] Stopped.", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
