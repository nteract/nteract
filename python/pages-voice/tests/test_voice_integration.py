"""Integration tests for `pages_voice` (gardener, endpoint routing, STT ordering, VAD, WAV)."""

from __future__ import annotations

import json
import struct
from pathlib import Path
from typing import Any

import pytest

from pages_voice import (
    VOICE_GARDENER_SYSTEM_PROMPT,
    VOICE_SCRIBE_SYSTEM_PROMPT,
    ConversationRingBuffer,
    DualStreamGeminiTransport,
    ReplayVoiceTransport,
    ScribeCoordinator,
    TranscriptEvent,
    VadFrameAccumulator,
    detect_explicit_cue,
    pcm16_rms_db,
    resolve_scribe_endpoint,
    run_gardener_pass,
    stitch_wav_clips,
)


def test_voice_scribe_prompt_anti_bloat_and_gardener_pass() -> None:
    assert "> 8 bullets" in VOICE_SCRIBE_SYSTEM_PROMPT
    assert "### <Topic> (HH:MM)" in VOICE_SCRIBE_SYSTEM_PROMPT
    assert "< 3 KB" in VOICE_SCRIBE_SYSTEM_PROMPT
    # Tool ops come from MCP schema / llms.txt; prompts should not hardcode a partial op list.
    for prompt in (VOICE_SCRIBE_SYSTEM_PROMPT, VOICE_GARDENER_SYSTEM_PROMPT):
        for op_name in ("replace_match", "insert_markdown", "replace_nodes", "delete_node"):
            assert op_name not in prompt
        assert "scratchpad" in prompt.lower()
        assert "Leave ambiguous pastes in place" in prompt
        assert "preserve human corrections and active edits" in prompt
    assert "blank" in VOICE_SCRIBE_SYSTEM_PROMPT.lower()

    class _FakeMCP:
        def __init__(self) -> None:
            self.rev = 1
            self.edits: list[dict[str, Any]] = []
            self.tool_schemas = {
                "edit_page": {
                    "type": "function",
                    "function": {
                        "name": "edit_page",
                        "description": "edit",
                        "parameters": {"type": "object", "properties": {}},
                    },
                }
            }

        def call(
            self, name: str, args: dict[str, Any]
        ) -> tuple[dict[str, Any], bool, list[dict[str, Any]]]:
            if name == "read_page":
                bullets = "\n".join(f"- Bullet {i}" for i in range(15))
                return (
                    {
                        "page_id": "pg_meet",
                        "title": "Long Meeting",
                        "revision": f"r{self.rev}",
                        "comment_revision": "c1",
                        "blocks": [{"markdown": f"## Notes\n{bullets}"}],
                        "outline": {"entries": [{"node_id": "n1", "type": "bulletList"}]},
                    },
                    False,
                    [],
                )
            if name == "read_page_changes":
                return (
                    {
                        "changed": False,
                        "current_revision": f"r{self.rev}",
                        "current_comment_revision": "c1",
                    },
                    False,
                    [],
                )
            if name == "edit_page":
                self.rev += 1
                self.edits.append(args)
                return ({"revision": f"r{self.rev}", "applied": True}, False, [])
            return ({"ok": True}, False, [])

    mcp = _FakeMCP()
    step = 0

    def _gardener_call(
        messages: list[dict[str, Any]], tools: list[dict[str, Any]]
    ) -> dict[str, Any]:
        del tools
        nonlocal step
        step += 1
        if step == 1:
            u_msg = messages[-1]["content"]
            assert "<open_page" in u_msg
            assert "<stitched_transcript>" in u_msg
            assert "MontyRepl" in u_msg
            return {
                "choices": [
                    {
                        "message": {
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "g_1",
                                    "type": "function",
                                    "function": {
                                        "name": "edit_page",
                                        "arguments": json.dumps(
                                            {
                                                "page_id": "pg_meet",
                                                "revision": "r1",
                                                "nonce": "g1",
                                                "operations": [
                                                    {
                                                        "op": "replace_nodes",
                                                        "node_id": "n1",
                                                        "markdown": (
                                                            "### OAuth Fix (10:15)\n\n"
                                                            "- Isolated token store."
                                                        ),
                                                    }
                                                ],
                                            }
                                        ),
                                    },
                                }
                            ],
                        }
                    }
                ]
            }
        return {
            "choices": [
                {"message": {"content": "Split 15-bullet list into compact topic subsections."}}
            ]
        }

    rcpt = run_gardener_pass(
        mcp=mcp,
        origin="http://localhost:9999",
        project_id="prj_1",
        page_id="pg_meet",
        gardener_call=_gardener_call,
        stitched_transcript="Speaker 1: MontyRepl and Automerge OAuth fix.",
        inline_llms=False,
    )
    assert rcpt.ops_count == 1
    assert rcpt.tool_errors == 0
    assert "subsections" in rcpt.summary
    assert len(mcp.edits) == 1

    # Also test ScribeCoordinator.run_gardener_pass convenience wrapper.
    step = 0
    transport = ReplayVoiceTransport(
        [TranscriptEvent(ts=1000.0, speaker="Room", text="Check MontyRepl.")]
    )
    coord = ScribeCoordinator(
        mcp=mcp,
        origin="http://localhost:9999",
        project_id="prj_1",
        page_id="pg_meet",
        scribe_call=lambda m, t: {"choices": [{"message": {"content": "ok"}}]},
        transport=transport,
        inline_llms=False,
    )
    coord.ring.append(TranscriptEvent(ts=1000.0, speaker="Room", text="Check MontyRepl."))
    rcpt2 = coord.run_gardener_pass(_gardener_call)
    assert rcpt2.ops_count == 1
    assert transport.background_updates[-1] == rcpt2.summary


def test_resolve_scribe_endpoint_local_tinker_and_overrides(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for var in (
        "PAGES_SCRIBE_BASE_URL",
        "PAGES_SCRIBE_MODEL",
        "PAGES_SCRIBE_API_KEY",
        "MTPLX_BASE_URL",
        "MTPLX_MODEL",
        "TINKER_MODEL",
        "TINKER_API_KEY",
        "OPENAI_API_KEY",
    ):
        monkeypatch.delenv(var, raising=False)

    # Local preset defaults to loopback + reasoning_effort='none' for instant mode.
    url, model, key, org, eff = resolve_scribe_endpoint(
        "local",
        url_override="http://127.0.0.1:8080/v1",
        model_override="inkling-mini-instant",
    )
    assert url == "http://127.0.0.1:8080/v1/chat/completions"
    assert model == "inkling-mini-instant"
    assert key == ""
    assert org == ""
    assert eff == "none"

    # Pageling/Tinker preset requires explicit or env-configured model.
    with pytest.raises(RuntimeError, match="PAGES_SCRIBE_MODEL"):
        resolve_scribe_endpoint("pageling")

    monkeypatch.setenv("TINKER_MODEL", "tinker://example/weights/mini")
    monkeypatch.setenv("TINKER_API_KEY", "tk-test")
    url2, model2, key2, org2, eff2 = resolve_scribe_endpoint("pageling")
    assert url2.endswith("/chat/completions")
    assert model2 == "tinker://example/weights/mini"
    assert key2 == "tk-test"
    assert org2 == ""
    assert eff2 == "low"

    # Custom non-loopback endpoint never forwards Kilo credentials implicitly.
    with pytest.raises(RuntimeError, match="Explicit API key required"):
        resolve_scribe_endpoint(
            "opus",
            url_override="https://custom.example.com/v1",
            model_override="custom-model",
            kilo_token="k-secret",
            kilo_org="org-1",
        )

    # Kilo preset routes with kilo token/org.
    url3, model3, key3, org3, eff3 = resolve_scribe_endpoint(
        "opus", kilo_token="k-tok", kilo_org="org-1", effort="medium"
    )
    assert "api.kilo.ai" in url3
    assert model3 == "anthropic/claude-opus-5.5"
    assert key3 == "k-tok"
    assert org3 == "org-1"
    assert eff3 == "medium"


def test_voice_scribe_stt_reordering_and_ring_chronological_sort(tmp_path: Path) -> None:
    transport = DualStreamGeminiTransport(
        streams=[("Room", ":1")],
        transcribe_fn=lambda wav, spk: "",
        save_audio_dir=tmp_path,
    )
    ev1 = TranscriptEvent(ts=100.0, speaker="Room", text="first utterance")
    ev3 = TranscriptEvent(ts=104.0, speaker="Room", text="third utterance")
    transport._publish_ordered(3, ev3)
    assert transport._q.empty()
    transport._publish_ordered(2, None)  # failed/empty middle chunk must not stall
    assert transport._q.empty()
    transport._publish_ordered(1, ev1)

    emitted = [transport._q.get_nowait(), transport._q.get_nowait()]
    assert [e.text for e in emitted if e is not None] == ["first utterance", "third utterance"]

    ring = ConversationRingBuffer()
    ring.append(TranscriptEvent(ts=205.0, speaker="Remote", text="later line"))
    ring.append(TranscriptEvent(ts=201.0, speaker="Room", text="earlier line"))
    text = ring.consume_pending_text()
    assert text.index("earlier line") < text.index("later line")


def test_voice_scribe_coordinator_inline_deltas_and_replay() -> None:
    # 1. RMS silence gating
    silent = b"\x00\x00" * 100
    loud = struct.pack("<100h", *([12000, -12000] * 50))
    assert pcm16_rms_db(silent) < -90.0
    assert pcm16_rms_db(loud) > -15.0

    # 2. Explicit cue & wake phrase detection
    assert detect_explicit_cue("Let's put that in the diagram right now.") == (False, True)
    assert detect_explicit_cue("Hey Pageling, capture that decision.") == (True, True)
    assert detect_explicit_cue("Sounds good, what about lunch?") == (False, False)

    # 3. Ring buffer compaction
    ring = ConversationRingBuffer(max_verbatim_chars=120)
    for i in range(10):
        ring.append(
            TranscriptEvent(
                ts=1000.0 + i,
                speaker="Alice",
                text=f"Utterance number {i} about architecture",
            )
        )
    assert len(ring.entries) >= 4
    assert "Earlier:" in ring.compacted_summary

    # 4. End-to-end ScribeCoordinator with ReplayVoiceTransport + InlinePageTracker
    class FakePageMCP:
        def __init__(self) -> None:
            self.rev = 1
            self.edits: list[dict[str, Any]] = []
            self.tool_schemas = {
                "read_page": {
                    "type": "function",
                    "function": {
                        "name": "read_page",
                        "description": "read",
                        "parameters": {"type": "object", "properties": {}},
                    },
                },
                "edit_page": {
                    "type": "function",
                    "function": {
                        "name": "edit_page",
                        "description": "edit",
                        "parameters": {"type": "object", "properties": {}},
                    },
                },
            }

        def call(self, name: str, args: dict[str, Any]) -> tuple[dict[str, Any], bool, list[Any]]:
            if name == "read_page":
                return (
                    {
                        "page_id": "pg_voice",
                        "title": "Live Architecture Session",
                        "revision": f"r{self.rev}",
                        "comment_revision": "c1",
                        "blocks": [{"markdown": "## Decisions\n\nInitial note."}],
                        "outline": {
                            "entries": [
                                {"node_id": "n1", "type": "heading", "heading": "Decisions"}
                            ]
                        },
                    },
                    False,
                    [],
                )
            if name == "read_page_changes":
                changes = (
                    [{"node_id": "n_human", "change": "updated", "markdown": "Human edited note."}]
                    if self.rev > 1
                    else []
                )
                return (
                    {
                        "changed": self.rev > 1,
                        "current_revision": f"r{self.rev}",
                        "current_comment_revision": "c1",
                        "changes": changes,
                    },
                    False,
                    [],
                )
            if name == "edit_page":
                self.rev += 1
                self.edits.append(args)
                return {"revision": f"r{self.rev}", "applied": True}, False, []
            return {"ok": True}, False, []

    mcp = FakePageMCP()
    events = [
        TranscriptEvent(
            ts=1000.0,
            speaker="Alice",
            text="Let's split the voice listener and background scribe.",
        ),
        TranscriptEvent(
            ts=1008.0,
            speaker="Bob",
            text="Yes, put that in the diagram so we can review it.",
            explicit_cue=True,
        ),
    ]
    transport = ReplayVoiceTransport(events)
    calls = 0

    def fake_scribe(messages: list[dict[str, Any]], tools: list[dict[str, Any]]) -> dict[str, Any]:
        del tools
        nonlocal calls
        calls += 1
        if calls == 1:
            u_text = messages[-1]["content"]
            assert "<open_page" in u_text
            assert "Alice:" in u_text and "Bob:" in u_text
            return {
                "choices": [
                    {
                        "message": {
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "tc_1",
                                    "type": "function",
                                    "function": {
                                        "name": "edit_page",
                                        "arguments": json.dumps(
                                            {
                                                "page_id": "pg_voice",
                                                "revision": "r1",
                                                "nonce": "v1",
                                                "operations": [
                                                    {
                                                        "op": "insert_markdown",
                                                        "markdown": (
                                                            "```mermaid\nflowchart LR\n"
                                                            "  Voice-->Scribe\n```"
                                                        ),
                                                    }
                                                ],
                                            }
                                        ),
                                    },
                                }
                            ],
                        }
                    }
                ]
            }
        return {"choices": [{"message": {"content": "Added dual-agent Mermaid flowchart."}}]}

    coord = ScribeCoordinator(
        mcp=mcp,
        origin="http://localhost:9999",
        project_id="prj_1",
        page_id="pg_voice",
        scribe_call=fake_scribe,
        transport=transport,
        inline_llms=False,
    )
    receipts = coord.run_until_stopped()
    assert len(receipts) == 1
    assert receipts[0].ops_count == 1
    assert receipts[0].summary == "Added dual-agent Mermaid flowchart."
    assert transport.background_updates == ["Added dual-agent Mermaid flowchart."]
    assert len(mcp.edits) == 1


def test_vad_frame_accumulator_flushes_on_pause() -> None:
    vad = VadFrameAccumulator(
        sample_rate=16000,
        frame_ms=100,
        silence_db=-42.0,
        pause_flush_s=0.3,
        min_speech_s=0.4,
        max_chunk_s=3.0,
    )
    silent = b"\x00\x00" * (vad.frame_bytes // 2)
    loud = struct.pack(f"<{vad.frame_bytes // 2}h", *([8000, -8000] * (vad.frame_bytes // 4)))

    assert vad.push_frame(silent) is None
    assert vad.push_frame(silent) is None
    for _ in range(5):
        assert vad.push_frame(loud) is None
    assert vad.push_frame(silent) is None
    assert vad.push_frame(silent) is None
    out = vad.push_frame(silent)
    assert out is not None and len(out) == 8 * vad.frame_bytes


def test_voice_scribe_default_wav_recording_and_stitching(tmp_path: Path) -> None:
    audio_dir = tmp_path / "audio"
    tr = DualStreamGeminiTransport(
        [],
        transcribe_fn=lambda wav, spk: f"heard {len(wav)} bytes on {spk}",
        save_audio_dir=audio_dir,
    )
    pcm1 = struct.pack("<160h", *([4000, -4000] * 80))
    pcm2 = struct.pack("<160h", *([6000, -6000] * 80))
    tr._emit_pcm("Room", pcm1)
    tr._emit_pcm("Room", pcm2)

    ev1 = tr._q.get(timeout=1.0)
    ev2 = tr._q.get(timeout=1.0)
    assert ev1 is not None and ev1.audio_path and Path(ev1.audio_path).is_file()
    assert ev2 is not None and ev2.audio_path and Path(ev2.audio_path).is_file()

    stitched = stitch_wav_clips([ev1.audio_path, ev2.audio_path])
    assert stitched[:4] == b"RIFF" and stitched[8:12] == b"WAVE"
    assert len(stitched) == 44 + len(pcm1) + len(pcm2)
