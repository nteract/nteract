"""Dual-agent live voice-to-Page scribe built on `InlinePageTracker` and Automerge CRDT Pages.

Architecture (Thinking Machines *Interaction Models* split):
- Front-facing `VoiceTransport` (Phase 1: dual-stream mic + Zoom speaker capture via
  `ffmpeg` `avfoundation` + RMS silence gating + `google/gemini-3.8-flash` technical-glossary
  transcription; pluggable for Phase 2 Realtime APIs & Phase 3 native Interaction Models).
- Asynchronous `ScribeCoordinator`: maintains a bounded `ConversationRingBuffer`, polls
  `InlinePageTracker` `<page_delta>` so human edits always win, and drives a studious
  background Page Scribe (`claude-opus-5.5`, `pageling-1.1-small-taste` on Tinker Serving Beta,
  or `gemini-4-neon`) to synthesize Mermaid diagrams, decision tables, architecture plans,
  and open questions onto a live Quill Pub Page.
"""

from __future__ import annotations

import argparse
import base64
import contextlib
import json
import logging
import math
import os
import queue
import re
import shutil
import struct
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import deque
from collections.abc import Callable, Iterator, Sequence
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from dataclasses import dataclass, field
from datetime import datetime, timezone, tzinfo
from pathlib import Path
from typing import Any, Protocol, runtime_checkable
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pages_harness.http_mcp import StreamableHttpPagesMCP
from pages_harness.inline_page import InlinePageTracker
from pages_harness.monty_repl import MontyExtension, MontyRepl
from pages_harness.pages_oauth import (
    DEFAULT_OAUTH_PATH,
    default_pages_origin,
    load_or_login_pages_oauth,
    login_pages_oauth,
    refresh_oauth_token,
)
from pages_harness.thread_presence import ThreadPresenceReporter
from pages_harness.tool_loop import (
    DEFAULT_WORKSPACE_MCP_TOOLS,
    PagesToolDispatcher,
    build_assistant_turn_message,
    build_pageling_tools,
    extract_reasoning_tokens,
    fetch_pages_llms_index,
)

logger = logging.getLogger(__name__)

DEFAULT_GLOSSARY: tuple[str, ...] = (
    "Pages",
    "Pageling",
    "PageBench",
    "Inkling",
    "Automerge",
    "CRDT",
    "MCP",
    "MontyRepl",
    "PyodideRepl",
    "MontyExtension",
    "InlinePageTracker",
    "Parquet",
    "DuckDB",
    "Vega-Lite",
    "Observable Plot",
    "Mermaid",
)


def resolve_timezone(tz_name: str = "UTC") -> tuple[tzinfo | None, str]:
    """Resolve `'UTC'` (default), `'local'`, or an IANA zone name to a formatter zone and label."""
    raw = (tz_name or "UTC").strip()
    if not raw or raw.upper() == "UTC":
        return timezone.utc, "UTC"
    if raw.lower() == "local":
        # fromtimestamp(..., tz=None) applies the local offset at the event
        # time, including DST transitions during a meeting or replay.
        return None, "local"
    try:
        return ZoneInfo(raw), raw
    except ZoneInfoNotFoundError as exc:
        raise ValueError(
            f"Unknown timezone {raw!r}; pass 'UTC', 'local', or an IANA name "
            "like 'America/Los_Angeles'."
        ) from exc


def format_event_time(ts: float, tz: tzinfo | None = timezone.utc) -> str:
    """Format a Unix timestamp as `HH:MM:SS` in `tz`."""
    return datetime.fromtimestamp(ts, tz=tz).strftime("%H:%M:%S")


def resolve_glossary(spec: str = "") -> tuple[str, ...]:
    """Resolve `--glossary`: empty -> `DEFAULT_GLOSSARY`, `'none'` -> `()`,
    file path, or comma list.
    """
    raw = (spec or "").strip()
    if not raw:
        return DEFAULT_GLOSSARY
    if raw.lower() == "none":
        return ()
    path = Path(raw).expanduser()
    try:
        is_file = path.is_file()
    except OSError:
        is_file = False
    if is_file:
        terms: list[str] = []
        for line in path.read_text(encoding="utf-8").splitlines():
            stripped = line.strip()
            if not stripped or stripped.startswith("#"):
                continue
            for part in stripped.split(","):
                term = part.strip()
                if term:
                    terms.append(term)
        return tuple(dict.fromkeys(terms))
    return tuple(dict.fromkeys(t.strip() for t in raw.split(",") if t.strip()))


DEFAULT_WAKE_PHRASES: tuple[str, ...] = ("hey pageling", "hey scribe")
_EXPLICIT_CUE_RE = re.compile(
    r"\b(?:"
    r"put (?:that|this) in (?:the )?(?:diagram|table|page|doc|notes)"
    r"|capture (?:that|this) decision"
    r"|add (?:that|this) to (?:open questions|decisions|the plan)"
    r"|draw (?:a |the )?(?:diagram|flowchart|sequence)"
    r"|make (?:a |the )?(?:table|chart|diagram)"
    r"|update the (?:diagram|table|plan|page)"
    r")\b",
    re.IGNORECASE,
)

_HUMAN_EDIT_RULE = (
    "Use the MCP tool schema for edits. Check `<page_delta>` and preserve human "
    "corrections and active edits. "
    "Relocate or fold raw links and scratchpad notes into the right section only "
    "when a human asks or "
    "clearly marks them for filing. Leave ambiguous pastes in place. Remove only "
    "an unchanged duplicate "
    "after verifying that all links and details are integrated."
)

VOICE_SCRIBE_SYSTEM_PROMPT = (
    "You are a live Background Page Scribe listening to a real-time technical/policy conversation "
    "over a shared Automerge CRDT Page. Your job is NOT to dump raw transcripts. Your job is to "
    "distill spoken ideas into crisp, high-craft structured Page content:\n"
    "- Maintain clear, scannable sections (`## Decisions`, `## Live Architecture`, "
    "`## Trade-Offs`, "
    "`## Open Questions`). If the Page is blank on your first cycle, seed a minimal "
    "opening structure "
    "(e.g. Attendees or a brief topic heading) right away so readers see you are active.\n"
    "- NEVER append endlessly into a single giant bullet-list node (> 8 bullets per list). "
    "Start a new compact `### <Topic> (HH:MM)` subsection whenever a topic shifts or a "
    "list reaches "
    "8 bullets so every Automerge node stays small (< 3 KB).\n"
    "- Prefer fenced ```mermaid diagrams (sequence, flowchart, state) for system/process "
    "discussions "
    "and compact Markdown tables for decisions, owners, and trade-offs.\n"
    f"- {_HUMAN_EDIT_RULE}\n"
    "- Stay faithful to what was actually said; never invent decisions or owners not stated in the "
    "transcript. Do not use em-dashes; use colons, commas, or short sentences.\n"
    "- After finishing your edit(s), reply with a single concise 1-sentence receipt summarizing "
    "what you updated (e.g., 'Updated Decisions table and added sequence diagram for "
    "voice scribe.')."
)

VOICE_GARDENER_SYSTEM_PROMPT = (
    "You are a Page Gardener reviewing a live meeting Page written by a fast Voice Scribe. "
    "Your job is to reorganize and compact the Page without losing verified facts or "
    "clobbering active human edits:\n"
    "- Split any oversized bullet list (> 8 bullets or > 3 KB) into compact `### <Topic> (HH:MM)` "
    "subsections, Markdown tables, or fenced ```mermaid diagrams.\n"
    "- Deduplicate repeated points, tighten verbose bullets into crisp scannable statements, "
    "and fix "
    "ASR transcription errors using the technical glossary and stitched transcript "
    "(when provided).\n"
    f"- {_HUMAN_EDIT_RULE}\n"
    "- Stay faithful to what was actually said; never invent decisions, metrics, or owners. "
    "Do not use em-dashes; use colons, commas, or short sentences.\n"
    "- Finish with a single concise 1-sentence receipt summarizing what you reorganized "
    "or compacted."
)


@dataclass(frozen=True)
class TranscriptEvent:
    ts: float
    speaker: str
    text: str
    addressed_ai: bool = False
    explicit_cue: bool = False
    audio_path: str | None = None


@dataclass(frozen=True)
class ScribeReceipt:
    cycle: int
    ops_count: int
    summary: str
    wall_s: float
    tool_errors: int
    reasoning_tokens: int = 0


@runtime_checkable
class VoiceTransport(Protocol):
    """Pluggable front-facing voice/listener transport.

    Supports Phase 1 chunked, Phase 2 realtime, and Phase 3 TML transports.
    """

    def start(self) -> None: ...
    def stop(self) -> None: ...
    def events(self) -> Iterator[TranscriptEvent]: ...
    def inject_background_update(self, summary: str) -> None: ...


def detect_explicit_cue(
    text: str,
    wake_phrases: Sequence[str] = DEFAULT_WAKE_PHRASES,
) -> tuple[bool, bool]:
    """Return `(addressed_ai, explicit_cue)` for a transcript utterance."""
    low = (text or "").strip().lower()
    if not low:
        return False, False
    addressed = any(p.lower() in low for p in wake_phrases)
    cue = addressed or bool(_EXPLICIT_CUE_RE.search(low))
    return addressed, cue


def pcm16_rms_db(pcm_bytes: bytes) -> float:
    """Compute RMS level in dBFS for 16-bit signed little-endian PCM (-120.0 for silence)."""
    n_samples = len(pcm_bytes) // 2
    if n_samples == 0:
        return -120.0
    samples = struct.unpack(f"<{n_samples}h", pcm_bytes[: n_samples * 2])
    mean_sq = sum(s * s for s in samples) / n_samples
    if mean_sq <= 0:
        return -120.0
    rms = math.sqrt(mean_sq) / 32768.0
    return 20.0 * math.log10(max(rms, 1e-6))


def _pcm16_to_wav(pcm_bytes: bytes, sample_rate: int = 16000, channels: int = 1) -> bytes:
    """Wrap raw 16-bit PCM in a minimal RIFF WAV header."""
    data_size = len(pcm_bytes)
    byte_rate = sample_rate * channels * 2
    block_align = channels * 2
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + data_size,
        b"WAVE",
        b"fmt ",
        16,
        1,
        channels,
        sample_rate,
        byte_rate,
        block_align,
        16,
        b"data",
        data_size,
    )
    return header + pcm_bytes


def stitch_wav_clips(wav_paths: Sequence[str | Path], *, sample_rate: int = 16000) -> bytes:
    """Concatenate 16-bit mono RIFF WAV clips (44-byte headers) into one continuous WAV.

    Used for Tier 2 re-transcription.
    """
    pcm = bytearray()
    for p in wav_paths:
        raw = Path(p).read_bytes()
        if len(raw) > 44 and raw[:4] == b"RIFF" and raw[8:12] == b"WAVE":
            pcm.extend(raw[44:])
    return _pcm16_to_wav(bytes(pcm), sample_rate=sample_rate)


def transcribe_wav_gemini(
    wav_bytes: bytes,
    *,
    api_url: str,
    api_key: str,
    org_id: str = "",
    model: str = "google/gemini-3.8-flash",
    glossary: Sequence[str] = DEFAULT_GLOSSARY,
    speaker_hint: str = "",
    reasoning_effort: str = "none",
    timeout_s: float = 30.0,
) -> str:
    """Transcribe a WAV audio chunk via Kilo Gateway / OpenAI-compatible `file` data URL."""
    b64 = base64.b64encode(wav_bytes).decode("ascii")
    glossary_str = ", ".join(glossary)
    prompt = (
        "Transcribe this spoken meeting audio verbatim as plain text "
        "(no timestamps, no commentary). "
        "Label distinct voices anonymously as `Speaker 1:`, `Speaker 2:`, etc. "
        "Do NOT guess or assume real names unless a person is explicitly named in the audio. "
        "Return an empty string if there is only background noise or silence."
    )
    if glossary_str:
        prompt += f" Technical glossary (preserve exact spelling): {glossary_str}."
    if speaker_hint:
        prompt += f" Audio channel hint: {speaker_hint}."

    payload: dict[str, Any] = {
        "model": model,
        "temperature": 0.0,
        "max_tokens": 512,
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": prompt},
                    {
                        "type": "file",
                        "file": {
                            "filename": "chunk.wav",
                            "file_data": f"data:audio/wav;base64,{b64}",
                        },
                    },
                ],
            }
        ],
    }
    if reasoning_effort:
        payload["reasoning_effort"] = reasoning_effort
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    }
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    if org_id:
        headers["X-KiloCode-OrganizationId"] = org_id

    req = urllib.request.Request(
        api_url,
        data=json.dumps(payload).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout_s) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    msg = ((data.get("choices") or [{}])[0].get("message")) or {}
    return str(msg.get("content") or "").strip()


def transcribe_wav_local(
    wav_bytes: bytes, *, voice_bin: str | None = None, timeout_s: float = 30.0
) -> str:
    """Transcribe a WAV audio chunk locally on Apple Silicon via the Rust `voice` CLI."""
    exe = voice_bin or shutil.which("voice") or str(Path.home() / ".cargo" / "bin" / "voice")
    if not Path(exe).is_file():
        raise FileNotFoundError(f"Local Rust `voice` CLI not found at {exe}")
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=True) as tf:
        tf.write(wav_bytes)
        tf.flush()
        res = subprocess.run(
            [exe, "-q", "transcribe", tf.name],
            capture_output=True,
            text=True,
            timeout=timeout_s,
            check=False,
        )
    if res.returncode != 0:
        raise RuntimeError(
            f"voice transcribe failed ({res.returncode}): {res.stderr.strip()[:200]}"
        )
    return res.stdout.strip()


class VadFrameAccumulator:
    """100ms-frame energy VAD endpointer that flushes on trailing pause instead of fixed waits."""

    def __init__(
        self,
        *,
        sample_rate: int = 16000,
        frame_ms: int = 100,
        silence_db: float = -42.0,
        pause_flush_s: float = 0.6,
        min_speech_s: float = 0.6,
        max_chunk_s: float = 6.0,
    ) -> None:
        self.frame_bytes = int(sample_rate * 2 * (frame_ms / 1000.0))
        self.silence_db = silence_db
        self.pause_frames = max(1, int(round(pause_flush_s / (frame_ms / 1000.0))))
        self.min_speech_frames = max(1, int(round(min_speech_s / (frame_ms / 1000.0))))
        self.max_frames = max(self.min_speech_frames, int(round(max_chunk_s / (frame_ms / 1000.0))))
        self._buf = bytearray()
        self._speech_frames = 0
        self._silent_tail = 0
        self._total_frames = 0

    def push_frame(self, pcm_frame: bytes) -> bytes | None:
        """Feed one 100ms PCM16 frame; return spoken PCM when an utterance ends."""
        is_speech = pcm16_rms_db(pcm_frame) >= self.silence_db
        if is_speech:
            self._buf.extend(pcm_frame)
            self._speech_frames += 1
            self._silent_tail = 0
            self._total_frames += 1
        elif self._speech_frames > 0:
            self._buf.extend(pcm_frame)
            self._silent_tail += 1
            self._total_frames += 1
        else:
            return None

        if self._total_frames >= self.max_frames or self._silent_tail >= self.pause_frames:
            return self.flush()
        return None

    def flush(self) -> bytes | None:
        out = bytes(self._buf) if self._speech_frames >= self.min_speech_frames else None
        self._buf.clear()
        self._speech_frames = 0
        self._silent_tail = 0
        self._total_frames = 0
        return out


class DualStreamGeminiTransport:
    """Phase 1 dual-speaker capture (local mic + Zoom loopback) with 100ms-frame VAD endpointing."""

    def __init__(
        self,
        streams: Sequence[tuple[str, str]],
        *,
        transcribe_fn: Callable[[bytes, str], str],
        chunk_s: float = 6.0,
        pause_flush_s: float = 0.6,
        min_speech_s: float = 0.6,
        sample_rate: int = 16000,
        silence_db: float = -42.0,
        wake_phrases: Sequence[str] = DEFAULT_WAKE_PHRASES,
        save_audio_dir: Path | None = None,
        ffmpeg_bin: str = "ffmpeg",
        reconnect_backoff_s: float = 1.0,
        max_reconnect_backoff_s: float = 5.0,
    ) -> None:
        self.streams = list(streams)  # list of (speaker_label, avfoundation_audio_index e.g. ":1")
        self._transcribe_fn = transcribe_fn
        self.chunk_s = chunk_s
        self.pause_flush_s = pause_flush_s
        self.min_speech_s = min_speech_s
        self.sample_rate = sample_rate
        self.silence_db = silence_db
        self.wake_phrases = tuple(wake_phrases)
        self.save_audio_dir = Path(save_audio_dir) if save_audio_dir is not None else None
        if self.save_audio_dir is not None:
            try:
                self.save_audio_dir.mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                logger.warning("Audio recording disabled: %s", exc)
                self.save_audio_dir = None
        self.ffmpeg_bin = ffmpeg_bin
        self.reconnect_backoff_s = max(0.05, float(reconnect_backoff_s))
        self.max_reconnect_backoff_s = max(self.reconnect_backoff_s, float(max_reconnect_backoff_s))

        self._q: queue.Queue[TranscriptEvent | None] = queue.Queue()
        self._stop = threading.Event()
        self._threads: list[threading.Thread] = []
        self._procs_lock = threading.Lock()
        self._procs: list[subprocess.Popen[bytes]] = []
        self._active_streams = 0
        self._clips = threading.Condition()
        self._closed = False
        self._clip_seq = 0
        self._next_emit_seq = 1
        self._completed: dict[int, TranscriptEvent | None] = {}
        self.background_updates: list[str] = []

    def _allocate_seq(self) -> tuple[int, float] | None:
        # Order by utterance seal time, before dispatching concurrent STT.
        with self._clips:
            if self._closed:
                return None
            self._clip_seq += 1
            return self._clip_seq, time.time()

    def _publish_ordered(self, seq: int, ev: TranscriptEvent | None) -> None:
        with self._clips:
            if self._closed or seq < self._next_emit_seq or seq in self._completed:
                return
            self._completed[seq] = ev
            # The unbounded queue put is part of the ordered commit.
            while self._next_emit_seq in self._completed:
                item = self._completed.pop(self._next_emit_seq)
                self._next_emit_seq += 1
                if item is not None:
                    self._q.put(item)
            self._clips.notify_all()

    def _emit_pcm(self, speaker: str, pcm_bytes: bytes, *, background: bool = False) -> None:
        slot = self._allocate_seq()
        if slot is None:
            return
        seq, captured_ts = slot
        if not background:
            self._transcribe_clip(speaker, pcm_bytes, seq, captured_ts)
            return
        try:
            threading.Thread(
                target=self._transcribe_clip,
                args=(speaker, pcm_bytes, seq, captured_ts),
                daemon=True,
            ).start()
        except Exception as exc:
            self._publish_ordered(seq, None)
            logger.warning("Could not start transcription for clip %d: %s", seq, exc)

    def _transcribe_clip(
        self, speaker: str, pcm_bytes: bytes, seq: int, captured_ts: float
    ) -> None:
        event: TranscriptEvent | None = None
        try:
            wav = _pcm16_to_wav(pcm_bytes, sample_rate=self.sample_rate)
            audio_path: str | None = None
            if self.save_audio_dir is not None:
                safe_spk = re.sub(r"[^a-zA-Z0-9_-]+", "_", speaker).strip("_") or "audio"
                clip_file = self.save_audio_dir / f"{seq:04d}-{safe_spk}-{int(captured_ts)}.wav"
                try:
                    clip_file.write_bytes(wav)
                    audio_path = str(clip_file)
                except Exception as exc:
                    logger.warning("Could not record clip %d: %s", seq, exc)
            text = self._transcribe_fn(wav, speaker).strip()
            if text:
                addressed, cue = detect_explicit_cue(text, self.wake_phrases)
                event = TranscriptEvent(
                    ts=captured_ts,
                    speaker=speaker,
                    text=text,
                    addressed_ai=addressed,
                    explicit_cue=cue,
                    audio_path=audio_path,
                )
        except Exception as exc:
            logger.warning("Transcription failed for clip %d (%s)", seq, type(exc).__name__)
        finally:
            self._publish_ordered(seq, event)

    @staticmethod
    def _drain_stderr(stream: Any, tail: deque[str]) -> None:
        """Drain ffmpeg stderr in bounded chunks so warnings never fill the pipe buffer."""
        if stream is None:
            return
        buf = ""
        reader = getattr(stream, "read1", stream.read)
        try:
            while True:
                chunk = reader(4096)
                if not isinstance(chunk, (bytes, bytearray)) or not chunk:
                    break
                buf += chunk.decode("utf-8", errors="replace").replace("\r", "\n")
                while "\n" in buf:
                    line, buf = buf.split("\n", 1)
                    line = line.strip()
                    if line:
                        tail.append(line[:300])
                if len(buf) > 1024:
                    tail.append(buf[:300].strip())
                    buf = ""
            if buf.strip():
                tail.append(buf.strip()[:300])
        except Exception:  # noqa: BLE001
            pass

    def _capture_loop(self, speaker: str, device_spec: str) -> None:
        cmd = [
            self.ffmpeg_bin,
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "avfoundation",
            "-i",
            device_spec,
            "-ac",
            "1",
            "-ar",
            str(self.sample_rate),
            "-f",
            "s16le",
            "pipe:1",
        ]
        backoff = self.reconnect_backoff_s
        while not self._stop.is_set():
            vad = VadFrameAccumulator(
                sample_rate=self.sample_rate,
                frame_ms=100,
                silence_db=self.silence_db,
                pause_flush_s=self.pause_flush_s,
                min_speech_s=self.min_speech_s,
                max_chunk_s=self.chunk_s,
            )
            started_at = time.monotonic()
            saw_audio = False
            stderr_tail: deque[str] = deque(maxlen=20)
            try:
                proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            except FileNotFoundError as exc:
                logger.error("ffmpeg binary not found for %s (%s): %s", speaker, device_spec, exc)
                self._mark_stream_ended()
                return
            except OSError as exc:
                logger.warning("Failed to start ffmpeg for %s (%s): %s", speaker, device_spec, exc)
                if self._stop.wait(timeout=backoff):
                    return
                backoff = min(self.max_reconnect_backoff_s, backoff * 2.0)
                continue
            with self._procs_lock:
                self._procs.append(proc)
            stderr_thread = threading.Thread(
                target=self._drain_stderr,
                args=(proc.stderr, stderr_tail),
                daemon=True,
            )
            stderr_thread.start()
            assert proc.stdout is not None
            try:
                while not self._stop.is_set():
                    frame = bytearray()
                    while len(frame) < vad.frame_bytes and not self._stop.is_set():
                        part = proc.stdout.read(vad.frame_bytes - len(frame))
                        if not part:
                            break
                        frame.extend(part)
                    if len(frame) < vad.frame_bytes:
                        break
                    saw_audio = True
                    utterance = vad.push_frame(bytes(frame))
                    if utterance:
                        self._emit_pcm(speaker, utterance, background=True)
            finally:
                tail = vad.flush()
                if tail:
                    self._emit_pcm(speaker, tail, background=True)
                try:
                    proc.terminate()
                    proc.wait(timeout=2.0)
                except Exception:  # noqa: BLE001
                    try:
                        proc.kill()
                        proc.wait(timeout=1.0)
                    except Exception:  # noqa: BLE001
                        pass
                stderr_thread.join(timeout=0.5)
                if proc.stdout is not None:
                    with contextlib.suppress(Exception):
                        proc.stdout.close()
                if proc.stderr is not None and not stderr_thread.is_alive():
                    with contextlib.suppress(Exception):
                        proc.stderr.close()
                with self._procs_lock:
                    if proc in self._procs:
                        self._procs.remove(proc)

            if self._stop.is_set():
                return
            if saw_audio or (time.monotonic() - started_at) >= 10.0:
                backoff = self.reconnect_backoff_s
            tail_msg = " | ".join(list(stderr_tail)[-3:])
            logger.warning(
                "ffmpeg capture for %s (%s) exited (code=%s)%s; reconnecting in %.1fs",
                speaker,
                device_spec,
                proc.returncode,
                f": {tail_msg}" if tail_msg else "",
                backoff,
            )
            if self._stop.wait(timeout=backoff):
                return
            backoff = min(self.max_reconnect_backoff_s, backoff * 2.0)

    def _mark_stream_ended(self) -> None:
        with self._procs_lock:
            self._active_streams = max(0, self._active_streams - 1)
            none_left = self._active_streams == 0
        if none_left and not self._stop.is_set():
            self._q.put(None)

    def start(self) -> None:
        self._stop.clear()
        with self._procs_lock:
            self._active_streams = len(self.streams)
        for speaker, dev in self.streams:
            t = threading.Thread(target=self._capture_loop, args=(speaker, dev), daemon=True)
            t.start()
            self._threads.append(t)

    def stop(self, *, timeout_s: float = 30.0) -> None:
        """Stop capture and settle reserved clips within one shared deadline."""
        deadline = time.monotonic() + timeout_s
        self._stop.set()
        with self._procs_lock:
            procs = list(self._procs)
        for proc in procs:
            with contextlib.suppress(Exception):
                proc.terminate()
        # Unblock a pipe read even if ffmpeg ignores termination. Leave time
        # for capture's finally block to dispatch the last VAD buffer.
        grace = min(deadline, time.monotonic() + 2.0)
        for t in self._threads:
            t.join(timeout=max(0.0, grace - time.monotonic()))
        if any(t.is_alive() for t in self._threads):
            with self._procs_lock:
                procs = list(self._procs)
            for proc in procs:
                with contextlib.suppress(OSError):
                    proc.kill()
            for t in self._threads:
                t.join(timeout=max(0.0, deadline - time.monotonic()))

        with self._clips:
            self._clips.wait_for(
                lambda: self._closed or self._next_emit_seq > self._clip_seq,
                timeout=max(0.0, deadline - time.monotonic()),
            )
            if self._closed:
                return
            # A slow worker can hold back later completed clips. Expire only
            # missing slots, then fence late workers before ending the stream.
            self._closed = True
            missing = self._clip_seq - self._next_emit_seq + 1 - len(self._completed)
            if missing > 0:
                logger.warning("Timed out waiting for %d audio clip(s)", missing)
            for seq in sorted(self._completed):
                item = self._completed[seq]
                if item is not None:
                    self._q.put(item)
            self._completed.clear()
            self._next_emit_seq = self._clip_seq + 1
            self._q.put(None)
            self._clips.notify_all()

    def events(self) -> Iterator[TranscriptEvent]:
        while True:
            ev = self._q.get()
            if ev is None:
                break
            yield ev

    def inject_background_update(self, summary: str) -> None:
        self.background_updates.append(summary)


class ReplayVoiceTransport:
    """Deterministic transcript replay transport for offline testing & Phase 3 replay benchmarks."""

    def __init__(self, items: Sequence[TranscriptEvent], *, delay_s: float = 0.0) -> None:
        self._items = list(items)
        self._delay_s = delay_s
        self.background_updates: list[str] = []

    def start(self) -> None:
        return None

    def stop(self) -> None:
        return None

    def events(self) -> Iterator[TranscriptEvent]:
        for ev in self._items:
            if self._delay_s > 0:
                time.sleep(self._delay_s)
            yield ev

    def inject_background_update(self, summary: str) -> None:
        self.background_updates.append(summary)


@dataclass
class ConversationRingBuffer:
    """Bounded rolling transcript buffer (recent verbatim window + compacted older summary)."""

    max_verbatim_chars: int = 24000
    tz: tzinfo | None = field(default=timezone.utc, kw_only=True)
    compacted_summary: str = ""
    entries: list[TranscriptEvent] = field(default_factory=list)
    _cursor: int = 0

    @property
    def pending_limit(self) -> int:
        return self.max_verbatim_chars * 2

    def append(self, ev: TranscriptEvent) -> None:
        self.extend([ev])

    def extend(self, events: Sequence[TranscriptEvent]) -> None:
        self.entries.extend(events)
        self._compact_if_needed()

    def batches(self, events: Sequence[TranscriptEvent]) -> Iterator[Sequence[TranscriptEvent]]:
        """Fit each burst into the unread budget, keeping individual utterances whole."""
        start = size = 0
        for index, ev in enumerate(events):
            length = len(self._format_event(ev)) + 1
            if size and size + length > self.pending_limit:
                yield events[start:index]
                start, size = index, 0
            size += length
        if size:
            yield events[start:]

    def _format_event(self, ev: TranscriptEvent) -> str:
        ts_str = format_event_time(ev.ts, self.tz)
        return f"[{ts_str}] {ev.speaker}: {ev.text}"

    def _compact_if_needed(self) -> None:
        total = sum(len(self._format_event(e)) + 1 for e in self.entries)
        if total <= self.max_verbatim_chars or len(self.entries) <= 4:
            return
        dropped: list[str] = []
        # Keep unconsumed pending entries intact through burst drains; only spill
        # unread entries if a single pending backlog exceeds twice the verbatim budget.
        hard_cap = self.pending_limit
        while len(self.entries) > 4 and (
            (total > self.max_verbatim_chars and self._cursor > 0) or total > hard_cap
        ):
            old = self.entries.pop(0)
            line = self._format_event(old)
            total -= len(line) + 1
            dropped.append(line)
            if self._cursor > 0:
                self._cursor -= 1
        if dropped:
            snippet = " | ".join(dropped)[:1200]
            self.compacted_summary = (
                f"{self.compacted_summary}\n- Earlier: {snippet}"
                if self.compacted_summary
                else f"- Earlier: {snippet}"
            )[-4000:]

    def pending_events(self) -> list[TranscriptEvent]:
        return self.entries[self._cursor :]

    def pending_char_count(self) -> int:
        return sum(len(e.text) for e in self.entries[self._cursor :])

    def consume_pending_text(self) -> str:
        pending = sorted(self.entries[self._cursor :], key=lambda e: e.ts)
        self._cursor = len(self.entries)
        return "\n".join(self._format_event(e) for e in pending)

    def recent_consumed_text(self, *, max_chars: int = 2000) -> str:
        """Return the tail of already-consumed entries for continuity across context resets."""
        if self._cursor <= 0 or max_chars <= 0:
            return ""
        consumed = self.entries[: self._cursor]
        lines: list[str] = []
        total = 0
        for ev in reversed(consumed):
            line = self._format_event(ev)
            if lines and total + len(line) + 1 > max_chars:
                break
            lines.append(line)
            total += len(line) + 1
        lines.reverse()
        return "\n".join(lines)

    def render_context(self, new_transcript: str, *, recent_transcript: str = "") -> str:
        parts: list[str] = []
        if self.compacted_summary:
            parts.append(
                f"<earlier_meeting_summary>\n{self.compacted_summary}\n</earlier_meeting_summary>"
            )
        if recent_transcript:
            parts.append(f"<recent_transcript>\n{recent_transcript}\n</recent_transcript>")
        parts.append(f"<new_transcript>\n{new_transcript}\n</new_transcript>")
        return "\n\n".join(parts)


SPEAK_TOOL_SCHEMA: dict[str, Any] = {
    "type": "function",
    "function": {
        "name": "speak",
        "description": (
            "Emit a brief spoken audio response asynchronously "
            "(1-2 natural sentences max, plain speech) "
            "while you continue editing the Page in parallel. "
            "Returns immediately without blocking. "
            "Only call when directly addressed, asked a question, "
            "or briefly confirming a major edit; "
            "stay silent on routine note-taking."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "text": {
                    "type": "string",
                    "description": (
                        "Short plain-English sentence(s) to speak aloud (no URLs or markdown)."
                    ),
                },
                "interrupt": {
                    "type": "boolean",
                    "description": (
                        "If true, stop any currently playing utterance first (default false)."
                    ),
                },
            },
            "required": ["text"],
        },
    },
}


class AsyncSpeaker:
    """Non-blocking background TTS worker using the local Rust `voice say` CLI.

    `speak()` enqueues text and returns immediately so model inference and Page
    edits continue in parallel during audio playback. Strictly opt-in
    (`--experimental-speak`, best with headphones) with instant barge-in via `interrupt()`.
    """

    def __init__(
        self,
        *,
        voice_bin: str = "",
        voice_name: str = "af_heart",
        speed: float = 1.15,
        subs: tuple[str, ...] = ("nteract=enteract",),
    ) -> None:
        if not voice_bin:
            found = shutil.which("voice")
            if found:
                voice_bin = found
            else:
                cargo_voice = Path.home() / ".cargo" / "bin" / "voice"
                voice_bin = str(cargo_voice) if cargo_voice.is_file() else "voice"
        self.voice_bin = voice_bin
        self.voice_name = voice_name
        self.speed = speed
        self.subs = subs
        self._q: queue.Queue[str | None] = queue.Queue()
        self._stop = threading.Event()
        self._proc_lock = threading.Lock()
        self._proc: subprocess.Popen[bytes] | None = None
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def _build_cmd(self, text: str) -> list[str]:
        cmd = [
            self.voice_bin,
            "say",
            "-q",
            "-v",
            self.voice_name,
            "-s",
            str(self.speed),
            "--markdown",
        ]
        for sub in self.subs:
            cmd.extend(["--sub", sub])
        cmd.append(text)
        return cmd

    def _run(self) -> None:
        while not self._stop.is_set():
            text = self._q.get()
            if text is None or self._stop.is_set():
                break
            try:
                proc = subprocess.Popen(
                    self._build_cmd(text),
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                with self._proc_lock:
                    self._proc = proc
                proc.wait()
            except Exception:  # noqa: BLE001
                pass
            finally:
                with self._proc_lock:
                    self._proc = None

    def interrupt(self) -> bool:
        """Stop any in-flight utterance and drain queued speech immediately."""
        interrupted = False
        while True:
            try:
                self._q.get_nowait()
                interrupted = True
            except queue.Empty:
                break
        with self._proc_lock:
            proc = self._proc
        if proc is not None and proc.poll() is None:
            interrupted = True
            with contextlib.suppress(Exception):
                proc.terminate()
        return interrupted

    def speak(self, text: str, *, interrupt: bool = False) -> dict[str, Any]:
        """Enqueue `text` for async playback and return immediately."""
        cleaned = re.sub(r"https?://\S+", "", text).strip()
        if not cleaned:
            return {"queued": False, "reason": "empty"}
        did_interrupt = self.interrupt() if interrupt else False
        self.start()
        self._q.put(cleaned)
        return {"queued": True, "interrupted": did_interrupt, "queue_depth": self._q.qsize()}

    def stop(self) -> None:
        self._stop.set()
        self.interrupt()
        self._q.put(None)
        if self._thread is not None:
            self._thread.join(timeout=2.0)


class ScribeCoordinator:
    """Coordinate live transcript events with an async background Page Scribe.

    Uses `InlinePageTracker` to track edits and deltas on the shared Page.
    """

    def __init__(
        self,
        *,
        mcp: Any,
        origin: str,
        project_id: str,
        page_id: str,
        scribe_call: Callable[[list[dict[str, Any]], list[dict[str, Any]]], dict[str, Any]],
        transport: VoiceTransport,
        repl: MontyRepl | None = None,
        monty_extensions: Sequence[MontyExtension] = (),
        presence: ThreadPresenceReporter | None = None,
        inline_llms: bool = True,
        debounce_s: float = 20.0,
        min_new_chars: int = 120,
        max_turns_per_cycle: int = 8,
        exposed_mcp_tools: Sequence[str] = DEFAULT_WORKSPACE_MCP_TOOLS,
        speaker: AsyncSpeaker | None = None,
        tz: tzinfo | None = timezone.utc,
        glossary: Sequence[str] = DEFAULT_GLOSSARY,
        max_context_chars: int = 80_000,
        reset_every_cycles: int = 25,
    ) -> None:
        self.mcp = mcp
        self.origin = origin
        self.project_id = project_id
        self.page_id = page_id
        self._scribe_call = scribe_call
        self.transport = transport
        self.repl = repl
        self.monty_extensions = tuple(monty_extensions)
        self.presence = presence
        self.debounce_s = debounce_s
        self.min_new_chars = min_new_chars
        self.max_turns_per_cycle = max_turns_per_cycle
        self.speaker = speaker
        self.tz = tz
        self.glossary = tuple(glossary)
        self.max_context_chars = max(0, int(max_context_chars))
        self.reset_every_cycles = max(0, int(reset_every_cycles))

        self.tracker = InlinePageTracker(mcp, page_id)
        self.ring = ConversationRingBuffer(tz=tz)
        self.receipts: list[ScribeReceipt] = []
        self._last_cycle_ts = 0.0
        self._cycle_num = 0
        self._cycles_since_reset = 0
        self._reset_base_chars = 0
        self._force_reset = False
        self._reset_cooldown = 0
        self._last_requeued_batch: tuple[tuple[float, str], ...] | None = None
        self.context_resets = 0

        # Build static KV-cached system prompt (optionally embedding the compact 8.6 KB /llms.txt)
        sys_prompt = VOICE_SCRIBE_SYSTEM_PROMPT
        if self.glossary and self.glossary != DEFAULT_GLOSSARY:
            sys_prompt = (
                f"{sys_prompt}\n\n"
                f"<meeting_glossary>\n{', '.join(self.glossary)}\n</meeting_glossary>"
            )
        if speaker is not None:
            sys_prompt = (
                f"{sys_prompt}\n\n"
                "EXPERIMENTAL AUDIO OUTPUT (`speak` tool): You have an optional non-blocking "
                "`speak(text, interrupt=False)` tool. "
                "It plays audio in the background while you continue editing the Page. "
                "Use it sparingly (1-2 brief sentences) "
                "only when directly addressed or asked a question; "
                "stay silent on routine note-taking."
            )
        if inline_llms:
            try:
                llms_idx = fetch_pages_llms_index(origin)
                if llms_idx.strip():
                    sys_prompt = (
                        f"{sys_prompt}\n\n"
                        f"<pages_llms_index>\n{llms_idx.strip()}\n</pages_llms_index>"
                    )
            except Exception:  # noqa: BLE001
                pass
        self._messages: list[dict[str, Any]] = [{"role": "system", "content": sys_prompt}]
        self._tools = build_pageling_tools(
            mcp.tool_schemas,
            origin,
            exposed_mcp_tools=exposed_mcp_tools,
            include_python=repl is not None,
            include_docs=not inline_llms,
            monty_extensions=self.monty_extensions,
        )
        if speaker is not None:
            self._tools = [*self._tools, SPEAK_TOOL_SCHEMA]
        self._dispatcher = PagesToolDispatcher(
            mcp=mcp,
            origin=origin,
            project_id=project_id,
            allowed_pages={page_id},
            repl=repl,
            exposed_mcp_tools=exposed_mcp_tools,
            max_tool_output_chars=6000,
            max_docs_calls=3,
            presence=presence,
        )

    def should_trigger(
        self, latest: TranscriptEvent, now: float | None = None, *, queued_chars: int = 0
    ) -> bool:
        t_now = time.time() if now is None else now
        if latest.explicit_cue:
            return True
        elapsed = t_now - self._last_cycle_ts if self._last_cycle_ts > 0 else self.debounce_s
        return (
            self.ring.pending_char_count() + queued_chars >= self.min_new_chars
            and elapsed >= self.debounce_s
        )

    def _context_chars(self) -> int:
        total = 0
        for msg in self._messages[1:]:
            content = msg.get("content")
            if isinstance(content, str):
                total += len(content)
            # Count mirrored reasoning/reasoning_content once.
            rtxt = msg.get("reasoning_content") or msg.get("reasoning")
            if isinstance(rtxt, str):
                total += len(rtxt)
            tcalls = msg.get("tool_calls")
            if isinstance(tcalls, list):
                for tc in tcalls:
                    fn = tc.get("function") if isinstance(tc, dict) else None
                    if isinstance(fn, dict):
                        total += len(str(fn.get("name") or "")) + len(
                            str(fn.get("arguments") or "")
                        )
        return total

    def _needs_context_reset(self) -> bool:
        if len(self._messages) <= 1:
            return False
        if self._reset_cooldown > 0:
            return False
        if self._force_reset:
            return True
        if self.reset_every_cycles > 0 and self._cycles_since_reset >= self.reset_every_cycles:
            return True
        growth = max(0, self._context_chars() - self._reset_base_chars)
        return bool(self.max_context_chars > 0 and growth >= self.max_context_chars)

    def _safe_poll_delta(self) -> str | None:
        try:
            return self.tracker.poll_delta()
        except Exception as exc:  # noqa: BLE001
            logger.warning("poll_delta failed (%s); continuing without delta", exc)
            return None

    def run_scribe_cycle(self) -> ScribeReceipt | None:
        recent_before = self.ring.recent_consumed_text()
        pending_entries = self.ring.pending_events()
        new_transcript = self.ring.consume_pending_text()
        if not new_transcript.strip():
            return None
        batch_key = tuple((e.ts, e.text) for e in pending_entries)
        t0 = time.perf_counter()
        self._cycle_num += 1
        self._last_cycle_ts = time.time()

        instruction = (
            f"Update page `{self.page_id}` based on the new spoken transcript below. "
            "Synthesize structured content (Mermaid diagrams, decision tables, "
            "architecture bullets, "
            f"or open questions). {_HUMAN_EDIT_RULE} Finish with a 1-sentence receipt."
        )
        did_reset = False
        if len(self._messages) <= 1:
            ctx = self.ring.render_context(new_transcript, recent_transcript=recent_before)
            user_msg = self.tracker.format_initial_user_message(f"{instruction}\n\n{ctx}")
            self._force_reset = False
            self._reset_cooldown = 0
            did_reset = True
        elif self._needs_context_reset():
            # Fetch a fresh <open_page> snapshot before resetting history. If read_page fails,
            # fall back to the delta path with cooldown so this cycle's transcript is never dropped.
            ctx_reset = self.ring.render_context(new_transcript, recent_transcript=recent_before)
            try:
                user_msg = self.tracker.format_initial_user_message(f"{instruction}\n\n{ctx_reset}")
            except Exception as exc:  # noqa: BLE001
                logger.warning(
                    "Rolling context reset read_page failed (%s); continuing with delta", exc
                )
                self._reset_cooldown = 2
                ctx = self.ring.render_context(new_transcript)
                delta = self._safe_poll_delta()
                delta_block = f"{delta}\n\n" if delta else ""
                user_msg = f"{delta_block}{instruction}\n\n{ctx}"
            else:
                self._messages = [self._messages[0]]
                self._cycles_since_reset = 0
                self._force_reset = False
                self._reset_cooldown = 0
                self.context_resets += 1
                did_reset = True
        else:
            if self._reset_cooldown > 0:
                self._reset_cooldown -= 1
            ctx = self.ring.render_context(new_transcript)
            delta = self._safe_poll_delta()
            delta_block = f"{delta}\n\n" if delta else ""
            user_msg = f"{delta_block}{instruction}\n\n{ctx}"

        saved_len = len(self._messages)
        self._messages.append({"role": "user", "content": user_msg})
        if did_reset:
            self._reset_base_chars = self._context_chars()
        before_ops = len(self._dispatcher.stats.ops_used)
        before_errs = self._dispatcher.stats.tool_errors
        reasoning_tokens = 0
        final_summary = ""

        if self.presence is not None:
            self.presence.report("thinking", "synthesizing live transcript")
        try:
            for _ in range(self.max_turns_per_cycle):
                resp = self._scribe_call(self._messages, self._tools)
                reasoning_tokens += extract_reasoning_tokens(resp)
                msg = ((resp.get("choices") or [{}])[0].get("message")) or {}
                amsg = build_assistant_turn_message(msg)
                tcalls = amsg.get("tool_calls") or []
                self._messages.append(amsg)
                if not tcalls:
                    final_summary = str(amsg["content"]).strip()
                    break
                for tc in tcalls:
                    fn = tc.get("function") or {}
                    fn_name = str(fn.get("name") or "")
                    raw_args = fn.get("arguments")
                    if fn_name == "speak" and self.speaker is not None:
                        try:
                            s_args = (
                                json.loads(raw_args)
                                if isinstance(raw_args, str)
                                else dict(raw_args or {})
                            )
                        except json.JSONDecodeError:
                            s_args = {}
                        speak_res = self.speaker.speak(
                            str(s_args.get("text") or ""),
                            interrupt=bool(s_args.get("interrupt", False)),
                        )
                        out_str = json.dumps(speak_res, ensure_ascii=False)
                    else:
                        out_str, _, _ = self._dispatcher.dispatch(fn_name, raw_args)
                    delta = self._safe_poll_delta()
                    if delta:
                        out_str = f"{out_str}\n{delta}"
                    self._messages.append(
                        {"role": "tool", "tool_call_id": tc["id"], "content": out_str}
                    )
        except Exception:
            # Roll back partial turns so history never retains dangling assistant tool_calls,
            # and re-queue this batch once so transient model errors never drop speech.
            del self._messages[saved_len:]
            self._force_reset = True
            self._reset_cooldown = 0
            if batch_key and batch_key != self._last_requeued_batch:
                self.ring._cursor = max(0, len(self.ring.entries) - len(pending_entries))
                self._last_requeued_batch = batch_key
            raise
        finally:
            if self.presence is not None:
                self.presence.clear()

        self._last_requeued_batch = None
        self._cycles_since_reset += 1

        ops_count = len(self._dispatcher.stats.ops_used) - before_ops
        errs = self._dispatcher.stats.tool_errors - before_errs
        summary = final_summary or f"Applied {ops_count} page edit(s)."
        receipt = ScribeReceipt(
            cycle=self._cycle_num,
            ops_count=ops_count,
            summary=summary,
            wall_s=round(time.perf_counter() - t0, 2),
            tool_errors=errs,
            reasoning_tokens=reasoning_tokens,
        )
        self.receipts.append(receipt)
        self.transport.inject_background_update(summary)
        return receipt

    def run_gardener_pass(
        self,
        gardener_call: Callable[[list[dict[str, Any]], list[dict[str, Any]]], dict[str, Any]],
        *,
        stitched_transcript: str = "",
        glossary: Sequence[str] | None = None,
        max_turns: int | None = None,
    ) -> ScribeReceipt:
        """Run a higher-craft Gardener pass over this Page and sync the local tracker."""
        transcript_text = stitched_transcript
        if not transcript_text:
            parts: list[str] = []
            if self.ring.compacted_summary:
                parts.append(self.ring.compacted_summary)
            if self.ring.entries:
                parts.append("\n".join(self.ring._format_event(e) for e in self.ring.entries))
            transcript_text = "\n\n".join(p for p in parts if p)
        effective_glossary = self.glossary if glossary is None else glossary
        self._cycle_num += 1
        receipt = run_gardener_pass(
            mcp=self.mcp,
            origin=self.origin,
            project_id=self.project_id,
            page_id=self.page_id,
            gardener_call=gardener_call,
            stitched_transcript=transcript_text,
            glossary=effective_glossary,
            presence=self.presence,
            inline_llms=False,
            max_turns=max_turns or self.max_turns_per_cycle,
            cycle=self._cycle_num,
        )
        # Gardener may restructure node IDs; refresh <open_page> on the next scribe cycle.
        self._force_reset = True
        self._safe_poll_delta()
        self.receipts.append(receipt)
        self.transport.inject_background_update(receipt.summary)
        return receipt

    def run_until_stopped(self) -> list[ScribeReceipt]:
        self.transport.start()
        try:
            for ev in self.transport.events():
                self.ring.append(ev)
                if self.should_trigger(ev):
                    self.run_scribe_cycle()
            # Flush any remaining spoken lines cleanly at end of stream
            if self.ring.pending_events():
                self.run_scribe_cycle()
        finally:
            self.transport.stop()
        return self.receipts


def run_gardener_pass(
    *,
    mcp: Any,
    origin: str,
    project_id: str,
    page_id: str,
    gardener_call: Callable[[list[dict[str, Any]], list[dict[str, Any]]], dict[str, Any]],
    stitched_transcript: str = "",
    glossary: Sequence[str] = DEFAULT_GLOSSARY,
    presence: ThreadPresenceReporter | None = None,
    inline_llms: bool = True,
    max_turns: int = 8,
    exposed_mcp_tools: Sequence[str] = DEFAULT_WORKSPACE_MCP_TOOLS,
    cycle: int = 0,
) -> ScribeReceipt:
    """Run a single Gardener pass to compact sections, deduplicate, and fix ASR terms."""
    t0 = time.perf_counter()
    tracker = InlinePageTracker(mcp, page_id)

    sys_prompt = VOICE_GARDENER_SYSTEM_PROMPT
    if inline_llms:
        try:
            llms_idx = fetch_pages_llms_index(origin)
            if llms_idx.strip():
                sys_prompt = (
                    f"{sys_prompt}\n\n<pages_llms_index>\n{llms_idx.strip()}\n</pages_llms_index>"
                )
        except Exception:  # noqa: BLE001
            pass

    tools = build_pageling_tools(
        getattr(mcp, "tool_schemas", {}),
        origin,
        exposed_mcp_tools=exposed_mcp_tools,
        include_python=False,
        include_docs=not inline_llms,
    )
    dispatcher = PagesToolDispatcher(
        mcp=mcp,
        origin=origin,
        project_id=project_id,
        allowed_pages={page_id},
        repl=None,
        exposed_mcp_tools=exposed_mcp_tools,
        max_tool_output_chars=6000,
        max_docs_calls=3,
        presence=presence,
    )

    prompt_parts = [
        f"Review and garden page `{page_id}`. Reorganize verbose or oversized bullet lists "
        "(> 8 bullets or > 3 KB) "
        "into crisp `### <Topic> (HH:MM)` subsections or tables, deduplicate repeated points, "
        "and fix ASR terms "
        f"using the glossary and stitched transcript below. {_HUMAN_EDIT_RULE} "
        "Finish with a 1-sentence receipt."
    ]
    if glossary:
        prompt_parts.append(f"<technical_glossary>\n{', '.join(glossary)}\n</technical_glossary>")
    if stitched_transcript.strip():
        prompt_parts.append(
            f"<stitched_transcript>\n{stitched_transcript.strip()}\n</stitched_transcript>"
        )

    user_msg = tracker.format_initial_user_message("\n\n".join(prompt_parts))
    messages: list[dict[str, Any]] = [
        {"role": "system", "content": sys_prompt},
        {"role": "user", "content": user_msg},
    ]

    final_summary = ""
    reasoning_tokens = 0
    if presence is not None:
        presence.report("thinking", "gardening meeting page")
    try:
        for _ in range(max_turns):
            resp = gardener_call(messages, tools)
            reasoning_tokens += extract_reasoning_tokens(resp)
            msg = ((resp.get("choices") or [{}])[0].get("message")) or {}
            amsg = build_assistant_turn_message(msg)
            tcalls = amsg.get("tool_calls") or []
            messages.append(amsg)
            if not tcalls:
                final_summary = str(amsg["content"]).strip()
                break
            for tc in tcalls:
                fn = tc.get("function") or {}
                out_str, _, _ = dispatcher.dispatch(fn.get("name", ""), fn.get("arguments"))
                delta = tracker.poll_delta()
                if delta:
                    out_str = f"{out_str}\n{delta}"
                messages.append({"role": "tool", "tool_call_id": tc["id"], "content": out_str})
    finally:
        if presence is not None:
            presence.clear()

    ops_count = len(dispatcher.stats.ops_used)
    summary = final_summary or f"Gardened page with {ops_count} edit(s)."
    return ScribeReceipt(
        cycle=cycle,
        ops_count=ops_count,
        summary=summary,
        wall_s=round(time.perf_counter() - t0, 2),
        tool_errors=dispatcher.stats.tool_errors,
        reasoning_tokens=reasoning_tokens,
    )


def list_avfoundation_audio_devices(ffmpeg_bin: str = "ffmpeg") -> str:
    """List macOS AVFoundation audio input devices (e.g. ZoomAudioDevice, MacBook mic)."""
    res = subprocess.run(
        [ffmpeg_bin, "-f", "avfoundation", "-list_devices", "true", "-i", ""],
        capture_output=True,
        text=True,
        check=False,
    )
    lines = res.stderr.splitlines()
    out: list[str] = []
    in_audio = False
    for line in lines:
        if "AVFoundation audio devices:" in line:
            in_audio = True
        if in_audio and line.startswith("[AVFoundation"):
            out.append(line)
    return "\n".join(out) if out else res.stderr[-600:]


def make_openai_scribe_call(
    *,
    api_url: str,
    api_key: str,
    model: str,
    org_id: str = "",
    reasoning_effort: str = "medium",
    max_tokens: int = 4096,
    timeout_s: float = 120.0,
) -> Callable[[list[dict[str, Any]], list[dict[str, Any]]], dict[str, Any]]:
    """Create a `scribe_call(messages, tools)` closure for Kilo Gateway or Tinker Serving Beta."""

    # Astra requires at least low effort and does not accept custom temperature.
    is_astra = model in {"openai/gpt-6.3-astra", "gpt-6.3-astra"}
    if is_astra and reasoning_effort == "none":
        reasoning_effort = "low"

    def _call(messages: list[dict[str, Any]], tools: list[dict[str, Any]]) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "model": model,
            "messages": messages,
            "tools": tools,
            "max_tokens": max_tokens,
        }
        if not is_astra:
            payload["temperature"] = 0.2
        if reasoning_effort:
            payload["reasoning_effort"] = reasoning_effort
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        }
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"
        if org_id:
            headers["X-KiloCode-OrganizationId"] = org_id
        req = urllib.request.Request(
            api_url,
            data=json.dumps(payload).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            return json.loads(resp.read().decode("utf-8"))

    return _call


def _load_kilo_auth(auth_path: Path | None = None) -> tuple[str, str]:
    env_org = os.environ.get("KILO_ORGANIZATION_ID", "").strip()
    if auth_path is not None:
        p = auth_path.expanduser()
        if not p.is_file():
            return "", ""
        data = json.loads(p.read_text("utf-8"))
        kilo = data.get("kilo") or {}
        key = str(kilo.get("access") or "").strip()
        org = str(kilo.get("accountId") or kilo.get("orgId") or "").strip()
        return key, org or (env_org if key else "")

    env_key = (
        os.environ.get("KILO_GATEWAY_API_KEY", "").strip()
        or os.environ.get("KILO_API_KEY", "").strip()
    )
    if env_key:
        return env_key, env_org

    p = Path.home() / ".local" / "share" / "kilo" / "auth.json"
    if not p.is_file():
        return "", ""
    data = json.loads(p.read_text("utf-8"))
    kilo = data.get("kilo") or {}
    key = str(kilo.get("access") or "").strip()
    org = str(kilo.get("accountId") or kilo.get("orgId") or "").strip()
    return key, org or (env_org if key else "")


def _read_kilo_mcp_auth_readonly(server_key: str = "pages") -> tuple[str, str]:
    """Opt-in read-only fallback for `~/.local/share/kilo/mcp-auth.json` (never mutates)."""
    p = Path.home() / ".local" / "share" / "kilo" / "mcp-auth.json"
    if not p.is_file():
        raise RuntimeError(f"Missing {p}; run with --login or pass --pages-token explicitly.")
    data = json.loads(p.read_text("utf-8"))
    entry = data.get(server_key) or {}
    tok = str((entry.get("tokens") or {}).get("accessToken") or "")
    url = str(entry.get("serverUrl") or f"{default_pages_origin()}/mcp")
    if not tok:
        raise RuntimeError(f"No accessToken for {server_key!r} in {p}")
    return url, tok


def _reload_kilo_mcp_token_readonly(server_key: str = "pages", current_token: str = "") -> str:
    """Read-only reload of `~/.local/share/kilo/mcp-auth.json`; never rotates refreshToken."""
    p = Path.home() / ".local" / "share" / "kilo" / "mcp-auth.json"
    if not p.is_file():
        return ""
    try:
        data = json.loads(p.read_text("utf-8"))
    except (OSError, ValueError):
        return ""
    entry = data.get(server_key) or {}
    disk_tok = str((entry.get("tokens") or {}).get("accessToken") or "")
    if disk_tok and disk_tok != current_token:
        return disk_tok
    return ""


KILO_GATEWAY_CHAT_URL = "https://api.kilo.ai/api/gateway/chat/completions"
TINKER_SERVING_CHAT_URL = "https://serving.thinkingmachines.dev/prod/oai/api/v1/chat/completions"
DEFAULT_LOCAL_CHAT_URL = "http://127.0.0.1:8000/v1/chat/completions"

SCRIBE_PRESETS: dict[str, tuple[str, str, str]] = {
    "opus": (KILO_GATEWAY_CHAT_URL, "anthropic/claude-opus-5.5", "kilo"),
    "neon": (KILO_GATEWAY_CHAT_URL, "google/gemini-4-neon", "kilo"),
    "flash": (KILO_GATEWAY_CHAT_URL, "google/gemini-3.8-flash", "kilo"),
    "local": (DEFAULT_LOCAL_CHAT_URL, "", "local"),
    "pageling": (TINKER_SERVING_CHAT_URL, "", "tinker"),
}


def _normalize_chat_completions_url(raw_url: str) -> str:
    url = raw_url.strip().rstrip("/")
    if not url:
        return ""
    if url.endswith("/chat/completions"):
        return url
    return f"{url}/chat/completions"


def _is_loopback_url(url: str) -> bool:
    return urllib.parse.urlparse(url).hostname in {"127.0.0.1", "localhost", "::1"}


def _is_kilo_gateway_url(url: str) -> bool:
    parsed = urllib.parse.urlparse(url)
    return parsed.scheme == "https" and parsed.hostname in {
        "api.kilo.ai",
        "ai-gateway.kilo.ai",
    }


def resolve_scribe_endpoint(
    preset: str = "opus",
    *,
    model_override: str = "",
    url_override: str = "",
    api_key_override: str = "",
    effort: str | None = None,
    kilo_token: str = "",
    kilo_org: str = "",
    env_prefix: str = "PAGES_SCRIBE",
) -> tuple[str, str, str, str, str]:
    """Resolve `(api_url, model_id, api_key, org_id, reasoning_effort)` for a scribe/gardener call.

    Env fallbacks (when CLI flags are omitted):
    - `{env_prefix}_BASE_URL` / `{env_prefix}_MODEL` / `{env_prefix}_API_KEY`
      (`PAGES_SCRIBE_*` for the scribe, `PAGES_GARDENER_*` for the gardener)
    - `MTPLX_BASE_URL` / `MTPLX_MODEL` (for `--scribe local`)
    - `TINKER_MODEL` / `TINKER_API_KEY` (for `--scribe pageling`)
    """
    if preset not in SCRIBE_PRESETS:
        raise ValueError(
            f"Unknown scribe preset {preset!r}; expected one of {tuple(SCRIBE_PRESETS)}"
        )
    base_url, default_model, provider = SCRIBE_PRESETS[preset]
    flag_prefix = "--gardener" if env_prefix == "PAGES_GARDENER" else "--scribe"

    env_url = os.environ.get(f"{env_prefix}_BASE_URL", "").strip()
    env_model = os.environ.get(f"{env_prefix}_MODEL", "").strip()
    env_key = os.environ.get(f"{env_prefix}_API_KEY", "").strip()

    chosen_url = url_override.strip() or env_url
    if not chosen_url and provider == "local":
        chosen_url = os.environ.get("MTPLX_BASE_URL", "").strip()
    api_url = _normalize_chat_completions_url(chosen_url) if chosen_url else base_url

    chosen_model = model_override.strip() or env_model
    if not chosen_model:
        if provider == "local":
            chosen_model = os.environ.get("MTPLX_MODEL", "").strip() or "default"
        elif provider == "tinker":
            chosen_model = os.environ.get("TINKER_MODEL", "").strip()
        else:
            chosen_model = default_model

    if not chosen_model:
        raise RuntimeError(
            f"No model configured for {flag_prefix} {preset}. "
            f"Pass {flag_prefix}-model <model> or set {env_prefix}_MODEL (or TINKER_MODEL)."
        )

    explicit_key = api_key_override.strip() or env_key
    if explicit_key:
        api_key, org_id = explicit_key, ""
    elif provider == "tinker" and not chosen_url:
        api_key = os.environ.get("TINKER_API_KEY", "").strip()
        org_id = ""
        if not api_key:
            raise RuntimeError(
                f"TINKER_API_KEY env var (or {flag_prefix}-api-key) required "
                f"for {flag_prefix} pageling"
            )
    elif _is_loopback_url(api_url):
        api_key = os.environ.get("OPENAI_API_KEY", "").strip()
        org_id = ""
    elif _is_kilo_gateway_url(api_url):
        api_key, org_id = kilo_token.strip(), kilo_org.strip()
        if not api_key:
            raise RuntimeError(
                f"Kilo Gateway API key required for {api_url!r}: "
                "set KILO_GATEWAY_API_KEY (or KILO_API_KEY), pass --kilo-auth <path>, "
                f"or pass {flag_prefix}-api-key / {env_prefix}_API_KEY."
            )
    else:
        api_key = os.environ.get("OPENAI_API_KEY", "").strip()
        org_id = ""
        if not api_key:
            raise RuntimeError(
                f"Explicit API key required for custom non-loopback endpoint {api_url!r}: "
                f"pass {flag_prefix}-api-key or set {env_prefix}_API_KEY / OPENAI_API_KEY."
            )

    if effort is not None and effort.strip() != "":
        resolved_effort = effort.strip()
    elif provider == "local":
        resolved_effort = "none"
    else:
        resolved_effort = "low"

    return api_url, chosen_model, api_key, org_id, resolved_effort


def resolve_gardener_endpoint(
    gardener_model: str,
    *,
    url_override: str = "",
    api_key_override: str = "",
    effort: str = "medium",
    kilo_token: str = "",
    kilo_org: str = "",
) -> tuple[str, str, str, str, str]:
    """Resolve gardener endpoint without inheriting `PAGES_SCRIBE_*` env vars."""
    gm_raw = gardener_model.strip()
    if gm_raw in SCRIBE_PRESETS:
        return resolve_scribe_endpoint(
            gm_raw,
            url_override=url_override,
            api_key_override=api_key_override,
            effort=effort,
            kilo_token=kilo_token,
            kilo_org=kilo_org,
            env_prefix="PAGES_GARDENER",
        )
    return resolve_scribe_endpoint(
        "opus",
        model_override=gm_raw,
        url_override=url_override,
        api_key_override=api_key_override,
        effort=effort,
        kilo_token=kilo_token,
        kilo_org=kilo_org,
        env_prefix="PAGES_GARDENER",
    )


def _scribe_worker(
    coord: ScribeCoordinator,
    inbox: queue.Queue[TranscriptEvent | None],
    stopping: threading.Event,
    run_cycle: Callable[[], None],
) -> None:
    """Own the ring and all cycles, including the final flush after the reader drains."""
    pending: list[TranscriptEvent] = []
    queued_chars = 0
    explicit_cue = False
    while True:
        finished = False
        try:
            ev = inbox.get(timeout=1.0)
        except queue.Empty:
            # Speech may have crossed the threshold during debounce and gone quiet.
            pass
        else:
            # Include the backlog already waiting, without chasing a live producer.
            remaining = inbox.qsize()
            while ev is not None:
                pending.append(ev)
                queued_chars += len(ev.text)
                explicit_cue |= ev.explicit_cue
                if not remaining:
                    break
                ev = inbox.get_nowait()
                remaining -= 1
            finished = ev is None

        if not finished:
            if not pending or stopping.is_set():
                continue
            if not explicit_cue and not coord.should_trigger(
                pending[-1], queued_chars=queued_chars
            ):
                continue

        # Split only after a trigger or shutdown so compaction cannot discard
        # unread speech while the worker is waiting for debounce.
        for batch in coord.ring.batches(pending):
            coord.ring.extend(batch)
            run_cycle()
        if finished:
            return
        pending.clear()
        queued_chars = 0
        explicit_cue = False


def main() -> None:
    parser = argparse.ArgumentParser(description="Live dual-agent voice-to-Page scribe.")
    parser.add_argument(
        "--list-devices", action="store_true", help="List macOS AVFoundation audio devices and exit"
    )
    parser.add_argument(
        "--login",
        action="store_true",
        help="Run standalone OAuth 2.1 + PKCE login for --origin and store token in --oauth-file",
    )
    parser.add_argument(
        "--oauth-file",
        type=Path,
        default=None,
        help=f"Path to standalone OAuth store (default {DEFAULT_OAUTH_PATH})",
    )
    parser.add_argument(
        "--unsafe-kilo-mcp-auth",
        action="store_true",
        help=(
            "Opt-in read-only fallback to ~/.local/share/kilo/mcp-auth.json "
            "(never exchanges refresh tokens)"
        ),
    )
    parser.add_argument("--page-id", help="Target Pages Page ID to update live")
    parser.add_argument("--project-id", default="", help="Optional Project ID")
    parser.add_argument(
        "--origin",
        default=default_pages_origin(),
        help="Pages origin URL (default: PAGES_ORIGIN env var or https://pages.kiloapps.io)",
    )
    parser.add_argument(
        "--mcp-server-key",
        default="pages",
        help="Key in ~/.local/share/kilo/mcp-auth.json (only with --unsafe-kilo-mcp-auth)",
    )
    parser.add_argument(
        "--pages-token", default="", help="Optional explicit Pages MCP Bearer token"
    )
    parser.add_argument(
        "--scribe",
        choices=tuple(SCRIBE_PRESETS),
        default="opus",
        help=(
            "Background Scribe preset (opus, neon, flash, "
            "local for MTPLX/OpenAI loopback, pageling for Tinker)"
        ),
    )
    parser.add_argument(
        "--scribe-url",
        default="",
        help="Optional OpenAI-compatible chat/completions URL override (or PAGES_SCRIBE_BASE_URL)",
    )
    parser.add_argument(
        "--scribe-model",
        default="",
        help="Optional explicit scribe model ID override (or PAGES_SCRIBE_MODEL)",
    )
    parser.add_argument(
        "--scribe-api-key",
        default="",
        help="Optional explicit scribe API key override (or PAGES_SCRIBE_API_KEY)",
    )
    parser.add_argument(
        "--gardener-model",
        default="",
        help=(
            "Optional heavier model preset (opus/neon/flash) or model ID "
            "for periodic/final Page tidy & chart sweeps"
        ),
    )
    parser.add_argument(
        "--gardener-url",
        default="",
        help="Optional OpenAI-compatible URL for --gardener-model (or PAGES_GARDENER_BASE_URL)",
    )
    parser.add_argument(
        "--gardener-api-key",
        default="",
        help="Optional explicit API key for --gardener-model (or PAGES_GARDENER_API_KEY)",
    )
    parser.add_argument(
        "--gardener-effort",
        default="medium",
        help="Reasoning effort for --gardener-model (default medium)",
    )
    parser.add_argument(
        "--gardener-every",
        type=int,
        default=0,
        help=(
            "Run gardener sweep every N scribe cycles "
            "(0 = final sweep on stop only when --gardener-model is set)"
        ),
    )
    parser.add_argument(
        "--kilo-auth",
        type=Path,
        help="Optional alternate Kilo auth.json (e.g. ~/.local/share/kilo/auth.json)",
    )
    parser.add_argument(
        "--stt",
        choices=("gemini", "local"),
        default="gemini",
        help="STT backend: gemini (3.8 Flash diarized) or local (Apple Silicon Rust `voice` CLI)",
    )
    parser.add_argument(
        "--effort",
        default="",
        help=(
            "Reasoning effort for scribe model "
            "(default: 'none' for --scribe local, 'low' otherwise)"
        ),
    )
    parser.add_argument(
        "--mic-device", default=":1", help="AVFoundation audio device for local mic (default :1)"
    )
    parser.add_argument(
        "--remote-device",
        default=":0",
        help="AVFoundation audio device for Zoom/remote speaker (default :0, '' to disable)",
    )
    parser.add_argument(
        "--mic-speaker",
        default="Room",
        help=(
            "Channel label for local mic (default Room; voices diarized anonymously as Speaker 1/2)"
        ),
    )
    parser.add_argument(
        "--remote-speaker",
        default="Remote",
        help="Channel label for remote Zoom audio (default Remote)",
    )
    parser.add_argument(
        "--chunk-s",
        type=float,
        default=6.0,
        help="Max utterance chunk length in seconds (flushes early on pause)",
    )
    parser.add_argument(
        "--pause-flush-s",
        type=float,
        default=0.6,
        help="Trailing silence seconds to flush utterance immediately",
    )
    parser.add_argument(
        "--debounce-s", type=float, default=12.0, help="Seconds between non-cue scribe cycles"
    )
    parser.add_argument(
        "--min-new-chars",
        type=int,
        default=160,
        help="Min transcript chars to trigger scribe (default 160)",
    )
    parser.add_argument(
        "--silence-db", type=float, default=-42.0, help="VAD speech threshold in dBFS"
    )
    parser.add_argument(
        "--replay-transcript", type=Path, help="Offline JSONL transcript replay file"
    )
    parser.add_argument(
        "--no-save-audio",
        action="store_true",
        help="Disable default WAV clip recording under --log-dir",
    )
    parser.add_argument(
        "--log-dir",
        type=Path,
        default=Path("runs/voice-scribe"),
        help="Directory for transcript, receipts & WAV audio logs",
    )
    parser.add_argument(
        "--experimental-speak",
        action="store_true",
        help=(
            "Experimental (best with headphones): "
            "expose non-blocking `speak` TTS tool to the Scribe"
        ),
    )
    parser.add_argument(
        "--voice",
        default="af_heart",
        help="Local `voice say` voice for --experimental-speak (default af_heart)",
    )
    parser.add_argument(
        "--speed",
        type=float,
        default=1.15,
        help="Speech speed for --experimental-speak (default 1.15)",
    )
    parser.add_argument(
        "--no-barge-in",
        action="store_true",
        help="Do not interrupt --experimental-speak playback when new human speech arrives",
    )
    parser.add_argument(
        "--agent-icon",
        default="mic",
        help="Curated Lucide persona icon for X-Pages-Agent-Icon (default mic; '' to omit)",
    )
    parser.add_argument(
        "--tz",
        default="UTC",
        help=(
            "Timezone for transcript timestamps and logs: 'UTC' (default), 'local', "
            "or an IANA zone like 'America/Los_Angeles'"
        ),
    )
    parser.add_argument(
        "--glossary",
        default="",
        help=(
            "Custom domain glossary: file path, comma-separated terms, "
            "or 'none' to disable the default glossary"
        ),
    )
    args = parser.parse_args()

    try:
        tz, tz_label = resolve_timezone(args.tz)
    except ValueError as exc:
        parser.error(str(exc))
    try:
        glossary = resolve_glossary(args.glossary)
    except (OSError, UnicodeError, RuntimeError) as exc:
        parser.error(f"Cannot load glossary: {exc}")

    if args.list_devices:
        print(list_avfoundation_audio_devices())
        return
    if args.login and not args.page_id:
        entry = login_pages_oauth(args.origin, token_path=args.oauth_file)
        store_path = (args.oauth_file or DEFAULT_OAUTH_PATH).expanduser()
        print(f"Saved OAuth credentials for {entry['origin']} to {store_path}")
        return
    if not args.page_id:
        parser.error("Pass --page-id <id> (or --login / --list-devices).")

    kilo_tok, kilo_org = _load_kilo_auth(args.kilo_auth)

    api_url, model_id, scribe_key, scribe_org, scribe_effort = resolve_scribe_endpoint(
        args.scribe,
        model_override=args.scribe_model,
        url_override=args.scribe_url,
        api_key_override=args.scribe_api_key,
        effort=args.effort or None,
        kilo_token=kilo_tok,
        kilo_org=kilo_org,
    )

    gardener_call: Callable[[list[dict[str, Any]], list[dict[str, Any]]], dict[str, Any]] | None = (
        None
    )
    gardener_model_id = ""
    if args.gardener_model.strip():
        g_url, g_model, g_key, g_org, g_eff = resolve_gardener_endpoint(
            args.gardener_model,
            url_override=args.gardener_url,
            api_key_override=args.gardener_api_key,
            effort=args.gardener_effort,
            kilo_token=kilo_tok,
            kilo_org=kilo_org,
        )
        gardener_model_id = g_model
        gardener_call = make_openai_scribe_call(
            api_url=g_url,
            api_key=g_key,
            model=g_model,
            org_id=g_org,
            reasoning_effort=g_eff,
        )

    if not args.replay_transcript and args.stt == "gemini" and not kilo_tok:
        raise RuntimeError(
            "Kilo Gateway API key required for --stt gemini: "
            "set KILO_GATEWAY_API_KEY (or KILO_API_KEY), pass --kilo-auth <path>, "
            "or use --stt local."
        )

    refresh_fn: Callable[[], str] | None = None
    if args.pages_token:
        mcp_url, pages_tok = f"{args.origin.rstrip('/')}/mcp", args.pages_token
    elif args.unsafe_kilo_mcp_auth:
        mcp_url, pages_tok = _read_kilo_mcp_auth_readonly(args.mcp_server_key)
        tok_ref = [pages_tok]

        def _refresh_kilo_ro() -> str:
            fresh = _reload_kilo_mcp_token_readonly(args.mcp_server_key, tok_ref[0])
            if fresh:
                tok_ref[0] = fresh
            return fresh

        refresh_fn = _refresh_kilo_ro
    else:
        mcp_url, pages_tok = load_or_login_pages_oauth(
            args.origin,
            token_path=args.oauth_file,
            interactive=True,
            force_login=args.login,
        )
        tok_ref = [pages_tok]

        def _refresh_standalone() -> str:
            fresh = refresh_oauth_token(
                args.origin, current_token=tok_ref[0], token_path=args.oauth_file
            )
            if fresh:
                tok_ref[0] = fresh
            return fresh

        refresh_fn = _refresh_standalone

    mcp = StreamableHttpPagesMCP(
        mcp_url,
        pages_tok,
        refresh_token_fn=refresh_fn,
        agent="Voice Scribe",
        agent_icon=args.agent_icon,
    )
    scribe_call = make_openai_scribe_call(
        api_url=api_url,
        api_key=scribe_key,
        model=model_id,
        org_id=scribe_org,
        reasoning_effort=scribe_effort,
    )

    args.log_dir.mkdir(parents=True, exist_ok=True)
    transcript_log = args.log_dir / f"transcript-{args.page_id[:8]}.jsonl"
    receipt_log = args.log_dir / f"receipts-{args.page_id[:8]}.jsonl"

    if args.replay_transcript:
        events = [
            TranscriptEvent(
                ts=float(r.get("ts", time.time())),
                speaker=str(r.get("speaker", "Speaker")),
                text=str(r.get("text", "")),
                addressed_ai=bool(r.get("addressed_ai", False)),
                explicit_cue=bool(r.get("explicit_cue", False)),
            )
            for r in (
                json.loads(line)
                for line in args.replay_transcript.read_text("utf-8").splitlines()
                if line.strip()
            )
        ]
        transport: VoiceTransport = ReplayVoiceTransport(events)
    else:
        streams: list[tuple[str, str]] = [(args.mic_speaker, args.mic_device)]
        if args.remote_device.strip():
            streams.append((args.remote_speaker, args.remote_device))

        def _transcribe(wav: bytes, speaker: str) -> str:
            if args.stt == "local":
                return transcribe_wav_local(wav)
            return transcribe_wav_gemini(
                wav,
                api_url="https://api.kilo.ai/api/gateway/chat/completions",
                api_key=kilo_tok,
                org_id=kilo_org,
                glossary=glossary,
                speaker_hint=speaker,
            )

        audio_dir = None if args.no_save_audio else (args.log_dir / f"audio-{args.page_id[:8]}")
        transport = DualStreamGeminiTransport(
            streams,
            transcribe_fn=_transcribe,
            chunk_s=args.chunk_s,
            pause_flush_s=args.pause_flush_s,
            silence_db=args.silence_db,
            save_audio_dir=audio_dir,
        )

    speaker: AsyncSpeaker | None = None
    if args.experimental_speak:
        speaker = AsyncSpeaker(voice_name=args.voice, speed=args.speed)
        speaker.start()

    coord = ScribeCoordinator(
        mcp=mcp,
        origin=args.origin,
        project_id=args.project_id,
        page_id=args.page_id,
        scribe_call=scribe_call,
        transport=transport,
        debounce_s=args.debounce_s,
        min_new_chars=args.min_new_chars,
        speaker=speaker,
        tz=tz,
        glossary=glossary,
    )

    print(f"=== Live Voice Scribe -> {args.origin.rstrip('/')}/p/{args.page_id} ===", flush=True)
    gardener_banner = (
        f" | Gardener: {gardener_model_id} ({args.gardener_effort})" if gardener_call else ""
    )
    print(
        f"STT: {args.stt} (VAD flush={args.pause_flush_s}s, max={args.chunk_s}s) "
        f"| Scribe: {model_id} ({scribe_effort}){gardener_banner} | TZ: {tz_label}",
        flush=True,
    )
    print(f"Logs: {transcript_log} & {receipt_log}", flush=True)
    print("Listening (async background scribe; Ctrl+C to flush & stop)...\n", flush=True)

    inbox: queue.Queue[TranscriptEvent | None] = queue.Queue()
    stopping = threading.Event()
    gardener_every = max(0, int(args.gardener_every))
    scribe_cycles = 0

    def _run_gardener(label: str) -> None:
        if gardener_call is None:
            return
        try:
            grcpt = coord.run_gardener_pass(gardener_call)
            print(
                f"  --> [gardener {label}] {grcpt.summary} "
                f"({grcpt.ops_count} ops, {grcpt.tool_errors} errs, {grcpt.wall_s}s)",
                flush=True,
            )
            with receipt_log.open("a", encoding="utf-8") as fout:
                fout.write(
                    json.dumps({"role": "gardener", **grcpt.__dict__}, ensure_ascii=False) + "\n"
                )
        except Exception as exc:  # noqa: BLE001
            print(f"  --> [gardener err] {type(exc).__name__}: {exc}", flush=True)

    def _run_cycle() -> None:
        nonlocal scribe_cycles
        try:
            rcpt = coord.run_scribe_cycle()
        except Exception as exc:  # noqa: BLE001
            print(f"  --> [scribe err] {type(exc).__name__}: {exc}", flush=True)
            rcpt = None
        if rcpt is not None:
            scribe_cycles += 1
            print(
                f"  --> [scribe #{rcpt.cycle}] {rcpt.summary} "
                f"({rcpt.ops_count} ops, {rcpt.tool_errors} errs, {rcpt.wall_s}s)",
                flush=True,
            )
            with receipt_log.open("a", encoding="utf-8") as fout:
                fout.write(json.dumps(rcpt.__dict__, ensure_ascii=False) + "\n")
            if not stopping.is_set() and gardener_every > 0 and scribe_cycles % gardener_every == 0:
                _run_gardener(f"cycle #{rcpt.cycle}")

    def _read_transcript() -> None:
        for ev in transport.events():
            ts_str = format_event_time(ev.ts, tz)
            cue_tag = " [CUE]" if ev.explicit_cue else ""
            print(f"[{ts_str}] {ev.speaker}{cue_tag}: {ev.text}", flush=True)
            if speaker is not None and not args.no_barge_in and ev.text.strip():
                speaker.interrupt()
            with transcript_log.open("a", encoding="utf-8") as fout:
                fout.write(json.dumps(ev.__dict__, ensure_ascii=False) + "\n")
            inbox.put(ev)

    # Ctrl+C interrupts only the supervisor, never a queue-to-log handoff or
    # a scribe cycle. Keep the same reader alive through the transport sentinel.
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            worker = pool.submit(_scribe_worker, coord, inbox, stopping, _run_cycle)
            try:
                reader = pool.submit(_read_transcript)
                try:
                    transport.start()
                    wait([reader, worker], return_when=FIRST_COMPLETED)
                except KeyboardInterrupt:
                    print("\nFlushing final transcript chunk...", flush=True)
                finally:
                    stopping.set()
                    transport.stop()
                    reader.result()
            finally:
                inbox.put(None)
                worker.result()
    finally:
        if speaker is not None:
            speaker.stop()
        if gardener_call is not None:
            _run_gardener("final")
        print("Voice scribe stopped.", flush=True)


if __name__ == "__main__":
    main()
