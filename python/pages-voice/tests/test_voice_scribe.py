"""Live scribe regressions with synthetic audio and no model or device access."""

import json
import queue
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import Mock, patch

import pytest

from pages_voice import voice_scribe as voice

PCM = bytes(800)


def transport(**kwargs):
    return voice.DualStreamGeminiTransport([], transcribe_fn=lambda wav, speaker: speaker, **kwargs)


def test_recording_failure_keeps_both_transcripts(tmp_path: Path) -> None:
    tr = transport(save_audio_dir=tmp_path)
    with patch.object(Path, "write_bytes", side_effect=OSError("disk full")):
        tr._emit_pcm("Room", PCM)
    tr._emit_pcm("Remote", PCM)
    tr.stop()
    first, second = tr.events()
    assert first.text == "Room" and first.audio_path is None
    assert second.text == "Remote" and second.audio_path
    assert tr._next_emit_seq == 3 and not tr._completed


@pytest.mark.parametrize("failure", ["encode", "launch"])
def test_failed_clip_retires_slot_and_capture_continues(failure: str) -> None:
    tr = transport()
    target = (voice, "_pcm16_to_wav") if failure == "encode" else (threading.Thread, "start")
    with patch.object(*target, side_effect=RuntimeError(failure)):
        tr._emit_pcm("Room", PCM, background=failure == "launch")
    tr._emit_pcm("Remote", PCM)
    assert tr._q.get_nowait().text == "Remote"
    assert tr._next_emit_seq == 3 and not tr._completed


def test_concurrent_publishers_enqueue_in_order(monkeypatch: pytest.MonkeyPatch) -> None:
    tr = transport()
    paused, resume, attempted = threading.Event(), threading.Event(), threading.Event()
    put = tr._q.put

    def delayed(event):
        if event.text == "1":
            paused.set()
            resume.wait(3)
        put(event)

    def publish(seq):
        if seq == 2:
            attempted.set()
        tr._publish_ordered(seq, voice.TranscriptEvent(seq, "Room", str(seq)))

    monkeypatch.setattr(tr._q, "put", delayed)
    first = threading.Thread(target=publish, args=(1,))
    second = threading.Thread(target=publish, args=(2,))
    first.start()
    assert paused.wait(2)
    second.start()
    assert attempted.wait(2)
    second.join(0.1)  # Give a publisher outside the lock a chance to overtake.
    resume.set()
    first.join(2)
    second.join(2)
    assert [tr._q.get_nowait().text for _ in range(2)] == ["1", "2"]


def test_stop_expires_missing_clip_and_rejects_late_results() -> None:
    tr = transport()
    tr._allocate_seq()
    tr._allocate_seq()
    tr._publish_ordered(2, voice.TranscriptEvent(2, "Remote", "done"))
    tr.stop(timeout_s=0)
    tr._publish_ordered(1, voice.TranscriptEvent(1, "Room", "late"))
    tr._emit_pcm("Room", PCM)
    tr.stop()
    assert [ev.text for ev in tr.events()] == ["done"]
    assert tr._q.empty() and not tr._completed
    assert tr._next_emit_seq == 3


def test_stop_waits_for_inflight_speech_before_sentinel() -> None:
    draining = threading.Event()

    def transcribe(wav, speaker):
        if speaker == "Room":
            assert draining.wait(3)
        return speaker

    tr = voice.DualStreamGeminiTransport([], transcribe_fn=transcribe)
    tr._emit_pcm("Room", PCM, background=True)
    tr._emit_pcm("Remote", PCM)
    wait = tr._clips.wait

    def release_on_wait(timeout):
        draining.set()
        return wait(timeout)

    with patch.object(tr._clips, "wait", release_on_wait):
        tr.stop(timeout_s=2)
    assert [ev.text for ev in tr.events()] == ["Room", "Remote"]
    assert tr._q.empty() and not tr._completed


def test_live_worker_rechecks_debounce_on_quiet_ticks_and_flushes_on_stop() -> None:
    coord = voice.ScribeCoordinator(
        mcp=Mock(tool_schemas=[]),
        origin="https://example.com",
        project_id="",
        page_id="page",
        scribe_call=Mock(),
        transport=transport(),
        inline_llms=False,
        min_new_chars=160,
        debounce_s=12,
    )
    coord._last_cycle_ts = 100
    cycles = []
    inbox = Mock()
    clock = Mock(wraps=voice.time)
    # Simulate the actual get() timeouts without sleeping or relying on thread scheduling.
    steps = iter(
        [
            (101, "ok"),
            (102, queue.Empty),
            (103, "x" * 158),
            (104, queue.Empty),
            (112, queue.Empty),
            (113, "hey scribe"),
            (114, "last"),
            (130, queue.Empty),
            (131, None),
        ]
    )

    def get(timeout):
        now, text = next(steps)
        clock.time.return_value = now
        if text is queue.Empty:
            raise queue.Empty
        if text is None:
            return None
        return voice.TranscriptEvent(now, "Room", text, explicit_cue=text == "hey scribe")

    def run():
        coord._last_cycle_ts = clock.time()
        cycles.append((clock.time(), coord.ring.consume_pending_text()))

    inbox.get.side_effect = get
    inbox.qsize.return_value = 0
    with patch.object(voice, "time", clock):
        voice._scribe_worker(coord, inbox, threading.Event(), run)
    assert [t for t, _ in cycles] == [112, 113, 131]
    assert "ok" in cycles[0][1] and "x" * 158 in cycles[0][1]
    assert "hey scribe" in cycles[1][1]
    assert "last" in cycles[2][1]


def test_live_cli_interrupt_drains_stt_and_vad_tail_before_final_cycle(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    # Two sealed clips, then 600 ms still in VAD when Ctrl+C stops capture.
    frames = iter([10] * 10 + [20] * 10 + [30] * 6)
    blocked, terminated, second, tail = (threading.Event() for _ in range(4))

    def read(size):
        value = next(frames, None)
        if value is not None:
            return bytes([value]) * size
        blocked.set()
        assert terminated.wait(3)
        return b""

    def transcribe(wav, **kwargs):
        assert kwargs["glossary"] == ("Inkling", "Quill")
        if wav[-1] == 10:
            assert tail.wait(3)  # First clip stays in flight until capture stops.
            return "original"
        if wav[-1] == 20:
            second.set()
            return "correction"
        tail.set()
        return "closing words"

    def interrupt(*args, **kwargs):
        assert blocked.wait(2) and second.wait(2)
        raise KeyboardInterrupt

    log = tmp_path / "transcript-page.jsonl"
    calls = []

    def scribe(messages, tools):
        logged = [json.loads(line)["text"] for line in log.read_text().splitlines()]
        calls.append((logged, messages[0]["content"], messages[-1]["content"]))
        return {"choices": [{"message": {"content": "Filed."}}]}

    proc = Mock()
    proc.stdout.read.side_effect = read
    proc.terminate.side_effect = terminated.set
    mcp = Mock(tool_schemas=[])
    mcp.call.return_value = ({"page_id": "page", "revision": "r1", "blocks": []}, False, [])
    monkeypatch.setattr(voice.subprocess, "Popen", Mock(return_value=proc))
    monkeypatch.setattr(voice, "_load_kilo_auth", lambda path: ("fake", "org"))
    monkeypatch.setattr(voice, "StreamableHttpPagesMCP", Mock(return_value=mcp))
    monkeypatch.setattr(voice, "fetch_pages_llms_index", lambda origin: "")
    monkeypatch.setattr(voice, "make_openai_scribe_call", Mock(return_value=scribe))
    monkeypatch.setattr(voice, "transcribe_wav_gemini", transcribe)
    monkeypatch.setattr(voice, "wait", interrupt)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "pages-voice-scribe",
            "--page-id",
            "page",
            "--pages-token",
            "fake",
            "--remote-device",
            "",
            "--chunk-s",
            "1",
            "--log-dir",
            str(tmp_path),
            "--no-save-audio",
            "--tz",
            "America/Los_Angeles",
            "--glossary",
            "Inkling,Quill",
            "--min-new-chars",
            "1",
        ],
    )
    with patch.object(voice.time, "time", return_value=1797481320.0):
        voice.main()

    [(logged, system, prompt)] = calls
    assert "<meeting_glossary>\nInkling, Quill\n</meeting_glossary>" in system
    assert "[20:22:00] Room: original" in capsys.readouterr().out
    assert "[20:22:00] Room: original" in prompt
    assert json.loads(log.read_text().splitlines()[0])["ts"] == 1797481320.0
    assert logged == ["original", "correction", "closing words"]
    transcript = prompt.split("<new_transcript>")[1]
    assert (
        transcript.index("original")
        < transcript.index("correction")
        < transcript.index("closing words")
    )
    assert "Leave ambiguous pastes in place" in prompt
    assert json.loads((tmp_path / "receipts-page.jsonl").read_text())["summary"] == "Filed."


def test_worker_drains_queued_backlog_into_single_cycle() -> None:
    coord = voice.ScribeCoordinator(
        mcp=Mock(tool_schemas=[]),
        origin="https://example.com",
        project_id="",
        page_id="page",
        scribe_call=Mock(),
        transport=transport(),
        inline_llms=False,
        min_new_chars=50,
        debounce_s=12,
    )
    coord._last_cycle_ts = 100.0
    inbox: queue.Queue[voice.TranscriptEvent | None] = queue.Queue()
    for i in range(10):
        inbox.put(voice.TranscriptEvent(120.0 + i, "Room", f"utterance {i} " + ("a" * 30)))

    cycles: list[str] = []

    def run() -> None:
        coord._last_cycle_ts = 140.0
        cycles.append(coord.ring.consume_pending_text())
        if len(cycles) == 1:
            # Queue two trailing utterances plus sentinel while cycle 1 is running.
            inbox.put(voice.TranscriptEvent(141.0, "Room", "tail one"))
            inbox.put(voice.TranscriptEvent(142.0, "Room", "tail two"))
            inbox.put(None)

    with patch.object(voice.time, "time", return_value=135.0):
        voice._scribe_worker(coord, inbox, threading.Event(), run)

    assert len(cycles) == 2
    for i in range(10):
        assert f"utterance {i}" in cycles[0]
    assert "tail one" in cycles[1] and "tail two" in cycles[1]


def test_worker_preserves_mid_burst_explicit_cue() -> None:
    coord = voice.ScribeCoordinator(
        mcp=Mock(tool_schemas=[]),
        origin="https://example.com",
        project_id="",
        page_id="page",
        scribe_call=Mock(),
        transport=transport(),
        inline_llms=False,
        min_new_chars=500,
        debounce_s=60,
    )
    coord._last_cycle_ts = 100.0
    inbox: queue.Queue[voice.TranscriptEvent | None] = queue.Queue()
    inbox.put(voice.TranscriptEvent(101.0, "Room", "short a"))
    inbox.put(voice.TranscriptEvent(102.0, "Room", "hey scribe capture that", explicit_cue=True))
    inbox.put(voice.TranscriptEvent(103.0, "Room", "short b"))

    cycles: list[str] = []

    def run() -> None:
        cycles.append(coord.ring.consume_pending_text())
        inbox.put(None)

    with patch.object(voice.time, "time", return_value=104.0):
        voice._scribe_worker(coord, inbox, threading.Event(), run)

    assert len(cycles) == 1
    assert "short a" in cycles[0] and "hey scribe" in cycles[0] and "short b" in cycles[0]


def test_ring_buffer_preserves_unread_pending_events_during_burst_drain() -> None:
    ring = voice.ConversationRingBuffer(max_verbatim_chars=200)
    # Seed consumed history first.
    for i in range(3):
        ring.append(voice.TranscriptEvent(1000.0 + i, "Room", f"old-{i} " + ("x" * 30)))
    ring.consume_pending_text()

    # Now append a burst of unread events exceeding max_verbatim_chars (200)
    # but under hard cap (400).
    for i in range(6):
        ring.append(voice.TranscriptEvent(1010.0 + i, "Room", f"new-{i} " + ("y" * 30)))

    pending_text = ring.consume_pending_text()
    for i in range(6):
        assert f"new-{i}" in pending_text
    assert ring.compacted_summary  # Old consumed history compacted instead of unread burst.


def test_worker_splits_oversized_backlog_without_losing_unread_speech() -> None:
    coord = Mock(ring=voice.ConversationRingBuffer())
    inbox = queue.Queue()
    for i in range(60):
        inbox.put(
            voice.TranscriptEvent(i, "Room", f"event-{i:02} " + "x" * 1000, explicit_cue=i == 0)
        )
    inbox.put(None)
    stopping = threading.Event()
    stopping.set()
    cycles = []
    voice._scribe_worker(
        coord, inbox, stopping, lambda: cycles.append(coord.ring.consume_pending_text())
    )
    assert len(cycles) == 2
    assert all(len(text) <= 48000 for text in cycles)
    assert [line.split()[2] for text in cycles for line in text.splitlines()] == [
        f"event-{i:02}" for i in range(60)
    ]


def test_ring_preserves_positional_summary() -> None:
    ring = voice.ConversationRingBuffer(24000, "earlier notes")
    ring.append(voice.TranscriptEvent(0, "Room", "hello"))
    assert ring.compacted_summary == "earlier notes"
    assert ring.consume_pending_text() == "[00:00:00] Room: hello"


@pytest.mark.skipif(not hasattr(time, "tzset"), reason="requires POSIX timezone switching")
def test_local_replay_uses_offset_at_event_time(monkeypatch: pytest.MonkeyPatch) -> None:
    try:
        with monkeypatch.context() as patch_env:
            patch_env.setenv("TZ", "America/Los_Angeles")
            time.tzset()
            tz, label = voice.resolve_timezone("local")
            assert label
            winter = datetime(2026, 1, 15, 15, tzinfo=timezone.utc).timestamp()
            summer = datetime(2026, 7, 15, 15, tzinfo=timezone.utc).timestamp()
            assert voice.format_event_time(winter, tz) == "07:00:00"
            assert voice.format_event_time(summer, tz) == "08:00:00"
    finally:
        time.tzset()


def test_timezone_resolution_and_formatting() -> None:
    utc_tz, utc_label = voice.resolve_timezone("UTC")
    assert utc_label == "UTC"
    assert voice.format_event_time(0.0, utc_tz) == "00:00:00"

    la_tz, la_label = voice.resolve_timezone("America/Los_Angeles")
    assert la_label == "America/Los_Angeles"
    # 2026-12-17T04:22:00Z is 20:22:00 PST (UTC-8).
    ring = voice.ConversationRingBuffer(tz=la_tz)
    ring.append(voice.TranscriptEvent(1797481320.0, "Room", "hello"))
    assert ring.consume_pending_text().startswith("[20:22:00] Room: hello")

    with pytest.raises(ValueError, match="Unknown timezone"):
        voice.resolve_timezone("Mars/Olympus_Mons")


def test_glossary_resolution_and_wiring(tmp_path: Path) -> None:
    assert voice.resolve_glossary("") == voice.DEFAULT_GLOSSARY
    assert voice.resolve_glossary("none") == ()
    assert voice.resolve_glossary("Kris Munro, Jim Monreal, AB 218, Kris Munro") == (
        "Kris Munro",
        "Jim Monreal",
        "AB 218",
    )

    glossary_file = tmp_path / "sccs.txt"
    glossary_file.write_text(
        "# SCCS terms\n\nKris Munro\nJim Monreal, Sam Rolens\nLCFF\n", encoding="utf-8"
    )
    assert voice.resolve_glossary(str(glossary_file)) == (
        "Kris Munro",
        "Jim Monreal",
        "Sam Rolens",
        "LCFF",
    )

    coord = voice.ScribeCoordinator(
        mcp=Mock(tool_schemas=[]),
        origin="https://example.com",
        project_id="",
        page_id="page",
        scribe_call=Mock(),
        transport=transport(),
        inline_llms=False,
        glossary=("Kris Munro", "AB 218"),
    )
    assert (
        "<meeting_glossary>\nKris Munro, AB 218\n</meeting_glossary>"
        in coord._messages[0]["content"]
    )

    coord.mcp.call.return_value = ({"page_id": "page", "revision": "r1", "blocks": []}, False, [])
    gardener = Mock(return_value={"choices": [{"message": {"content": "Done"}}]})
    coord.run_gardener_pass(gardener)
    assert (
        "<technical_glossary>\nKris Munro, AB 218\n</technical_glossary>"
        in gardener.call_args.args[0][1]["content"]
    )
    coord.run_gardener_pass(gardener, glossary=())
    assert "<technical_glossary>" not in gardener.call_args.args[0][1]["content"]

    seen_prompts: list[str] = []

    def fake_urlopen(req, timeout=30):
        body = json.loads(req.data.decode("utf-8"))
        seen_prompts.append(body["messages"][0]["content"][0]["text"])
        resp = Mock()
        resp.__enter__ = Mock(return_value=resp)
        resp.__exit__ = Mock(return_value=False)
        resp.read.return_value = json.dumps({"choices": [{"message": {"content": "ok"}}]}).encode(
            "utf-8"
        )
        return resp

    with patch.object(voice.urllib.request, "urlopen", side_effect=fake_urlopen):
        voice.transcribe_wav_gemini(
            b"RIFF", api_url="https://example.com", api_key="k", glossary=()
        )
        voice.transcribe_wav_gemini(
            b"RIFF", api_url="https://example.com", api_key="k", glossary=("AB 218",)
        )

    assert "Technical glossary" not in seen_prompts[0]
    assert "Technical glossary (preserve exact spelling): AB 218." in seen_prompts[1]


def test_transcribe_wav_gemini_sets_reasoning_effort_none_by_default() -> None:
    seen_bodies: list[dict] = []

    def fake_urlopen(req, timeout=30):
        seen_bodies.append(json.loads(req.data.decode("utf-8")))
        resp = Mock()
        resp.__enter__ = Mock(return_value=resp)
        resp.__exit__ = Mock(return_value=False)
        resp.read.return_value = json.dumps(
            {"choices": [{"message": {"content": "Speaker 1: hello"}}]}
        ).encode("utf-8")
        return resp

    with patch.object(voice.urllib.request, "urlopen", side_effect=fake_urlopen):
        voice.transcribe_wav_gemini(b"RIFF", api_url="https://example.com", api_key="k")
        voice.transcribe_wav_gemini(
            b"RIFF", api_url="https://example.com", api_key="k", reasoning_effort=""
        )

    assert seen_bodies[0]["reasoning_effort"] == "none"
    assert "reasoning_effort" not in seen_bodies[1]


def test_coordinator_rolling_context_reset_by_cycles_chars_and_failure_fallback() -> None:
    # 1. Cycle-based reset + <recent_transcript> continuity + Gardener forced reset
    rev_cycle = iter(["r1", "r2", "r3", "r4"])

    def mcp_cycle(name: str, args: dict):
        del args
        if name == "read_page":
            return (
                {
                    "page_id": "page",
                    "revision": next(rev_cycle),
                    "blocks": [{"markdown": "## Notes"}],
                },
                False,
                [],
            )
        return {"revision": "r1", "changes": []}, False, []

    seen_lens: list[int] = []
    seen_last_user: list[str] = []

    def scribe_call(messages: list[dict], tools: list[dict]) -> dict:
        del tools
        seen_lens.append(len(messages))
        seen_last_user.append(str(messages[-1]["content"]))
        return {"choices": [{"message": {"content": "Updated notes."}}]}

    coord = voice.ScribeCoordinator(
        mcp=Mock(tool_schemas=[], call=Mock(side_effect=mcp_cycle)),
        origin="https://example.com",
        project_id="",
        page_id="page",
        scribe_call=scribe_call,
        transport=transport(),
        inline_llms=False,
        reset_every_cycles=2,
        max_context_chars=0,
    )
    sys_msg = coord._messages[0]

    for i in range(3):
        coord.ring.append(
            voice.TranscriptEvent(
                ts=float(i + 1), speaker="Room", text=f"Substantive update #{i + 1}"
            )
        )
        coord.run_scribe_cycle()

    # Cycle 1: [sys, u1] (2); Cycle 2: [sys, u1, a1, u2] (4);
    # Cycle 3 resets -> [sys, u3_with_open_page] (2)
    assert seen_lens == [2, 4, 2]
    assert coord.context_resets == 1
    assert coord._messages[0] is sys_msg
    assert "<open_page" in seen_last_user[0]
    assert "<open_page" not in seen_last_user[1]
    assert "<open_page" in seen_last_user[2]
    assert "<recent_transcript>" in seen_last_user[2]
    assert "Substantive update #2" in seen_last_user[2]

    # Gardener pass forces a fresh <open_page> snapshot on the very next scribe cycle
    coord.run_gardener_pass(
        lambda msgs, tools: {"choices": [{"message": {"content": "Gardened."}}]}
    )
    coord.ring.append(voice.TranscriptEvent(ts=4.0, speaker="Room", text="After gardener"))
    coord.run_scribe_cycle()
    assert coord.context_resets == 2
    assert seen_lens[-1] == 2
    assert "<open_page" in seen_last_user[-1]

    # 2. Size-based reset measures growth since reset (a large initial Page
    # does NOT reset every cycle)
    large_body = "x" * 1000
    rev_chars = iter(["r1", "r2"])

    def mcp_chars(name: str, args: dict):
        del args
        if name == "read_page":
            return (
                {
                    "page_id": "page",
                    "revision": next(rev_chars),
                    "blocks": [{"markdown": large_body}],
                },
                False,
                [],
            )
        return {"revision": "r1", "changes": []}, False, []

    replies = iter(["short", "y" * 400, "done"])
    coord2 = voice.ScribeCoordinator(
        mcp=Mock(tool_schemas=[], call=Mock(side_effect=mcp_chars)),
        origin="https://example.com",
        project_id="",
        page_id="page",
        scribe_call=lambda msgs, tools: {"choices": [{"message": {"content": next(replies)}}]},
        transport=transport(),
        inline_llms=False,
        reset_every_cycles=0,
        max_context_chars=300,
    )
    coord2.ring.append(voice.TranscriptEvent(ts=1.0, speaker="Room", text="Turn 1"))
    coord2.run_scribe_cycle()
    coord2.ring.append(
        voice.TranscriptEvent(
            ts=2.0, speaker="Room", text="Turn 2 (no reset yet despite 1000-char page)"
        )
    )
    coord2.run_scribe_cycle()
    assert coord2.context_resets == 0
    coord2.ring.append(
        voice.TranscriptEvent(ts=3.0, speaker="Room", text="Turn 3 (growth >= 300 triggers reset)")
    )
    coord2.run_scribe_cycle()
    assert coord2.context_resets == 1
    assert len(coord2._messages) == 3  # [sys, fresh_open_page_user, assistant]

    # 3. Failed read_page on reset cycle falls back to delta (even if
    # poll_delta raises), applies cooldown, then retries
    read_calls = 0

    def mcp_flaky(name: str, args: dict):
        nonlocal read_calls
        del args
        if name == "read_page":
            read_calls += 1
            if read_calls == 2:
                return {"error": "timeout"}, True, []
            return {"page_id": "page", "revision": f"r{read_calls}", "blocks": []}, False, []
        if read_calls == 2:
            raise OSError("transient network blip")
        return {"revision": "r1", "changes": []}, False, []

    sent_texts: list[str] = []
    coord3 = voice.ScribeCoordinator(
        mcp=Mock(tool_schemas=[], call=Mock(side_effect=mcp_flaky)),
        origin="https://example.com",
        project_id="",
        page_id="page",
        scribe_call=lambda msgs, tools: (
            sent_texts.append(str(msgs[-1]["content"])),
            {"choices": [{"message": {"content": "ok"}}]},
        )[1],
        transport=transport(),
        inline_llms=False,
        reset_every_cycles=1,
        max_context_chars=0,
    )
    coord3.ring.append(voice.TranscriptEvent(ts=1.0, speaker="Room", text="alpha"))
    coord3.run_scribe_cycle()
    coord3.ring.append(voice.TranscriptEvent(ts=2.0, speaker="Room", text="must not be dropped"))
    rcpt2 = coord3.run_scribe_cycle()
    assert rcpt2 is not None
    assert "must not be dropped" in sent_texts[1]
    assert coord3.context_resets == 0
    # Next 2 cycles skip read_page due to cooldown; 3rd cycle retries and succeeds
    for idx in range(3):
        coord3.ring.append(
            voice.TranscriptEvent(ts=float(3 + idx), speaker="Room", text=f"after-{idx}")
        )
        coord3.run_scribe_cycle()
    assert coord3.context_resets == 1

    # 4. Mid-loop exception rolls back dangling assistant tool_calls and
    # re-queues failed batch into <new_transcript>
    calls = 0
    recovery_prompts: list[str] = []

    def flaky_scribe(msgs: list[dict], tools: list[dict]) -> dict:
        nonlocal calls
        del tools
        calls += 1
        recovery_prompts.append(str(msgs[-1]["content"]))
        if calls == 1:
            return {"choices": [{"message": {"content": "ok"}}]}
        if calls == 2:
            # Missing 'id' triggers KeyError after appending assistant message with tool_calls
            return {
                "choices": [
                    {
                        "message": {
                            "content": "",
                            "tool_calls": [{"function": {"name": "read_page", "arguments": "{}"}}],
                        }
                    }
                ]
            }
        return {"choices": [{"message": {"content": "recovered"}}]}

    rb_seq = 0

    def mcp_rb(name: str, args: dict):
        nonlocal rb_seq
        del args
        if name == "read_page":
            rb_seq += 1
            return {"page_id": "page", "revision": f"r{rb_seq}", "blocks": []}, False, []
        return {"revision": "r1", "changes": []}, False, []

    coord4 = voice.ScribeCoordinator(
        mcp=Mock(tool_schemas=[], call=Mock(side_effect=mcp_rb)),
        origin="https://example.com",
        project_id="",
        page_id="page",
        scribe_call=flaky_scribe,
        transport=transport(),
        inline_llms=False,
        reset_every_cycles=0,
        max_context_chars=0,
    )
    coord4.ring.append(voice.TranscriptEvent(ts=1.0, speaker="Room", text="c1"))
    coord4.run_scribe_cycle()
    saved = len(coord4._messages)
    coord4.ring.append(voice.TranscriptEvent(ts=2.0, speaker="Room", text="c2-important-speech"))
    with pytest.raises(KeyError):
        coord4.run_scribe_cycle()
    assert len(coord4._messages) == saved
    coord4.ring.append(voice.TranscriptEvent(ts=3.0, speaker="Room", text="c3"))
    rcpt3 = coord4.run_scribe_cycle()
    assert rcpt3 is not None and rcpt3.summary == "recovered"
    assert coord4.context_resets == 1
    new_block = recovery_prompts[-1].split("<new_transcript>", 1)[1]
    assert "c2-important-speech" in new_block and "c3" in new_block


def test_ffmpeg_stderr_drain_auto_reconnect_and_fast_fail(tmp_path: Path) -> None:
    """Verify heavy stderr never deadlocks ffmpeg, reconnects on exit, and fails fast if missing."""
    import struct
    import sys

    # Build a fake ffmpeg script (invoked via #!/bin/sh wrapper to avoid shebang
    # length/space limits):
    # Run 1: dumps >100 KB to stderr (exceeding 64 KB macOS pipe buffer) and exits with code 1.
    # Run 2: writes 0.8s of loud PCM speech + 0.8s of silence to stdout, then
    # waits until terminated.
    state_file = tmp_path / "run_count.txt"
    loud_frame = struct.pack("<1600h", *([8000] * 1600))  # 100ms @ 16kHz (~ -12 dBFS)
    quiet_frame = b"\x00" * 3200
    fake_py = tmp_path / "fake_ffmpeg.py"
    fake_py.write_text(
        f"""import pathlib, sys, time

state = pathlib.Path({str(state_file)!r})
n = int(state.read_text()) + 1 if state.exists() else 1
state.write_text(str(n))
if n == 1:
    sys.stderr.write(("avfoundation warning line\\n") * 5000)
    sys.stderr.flush()
    sys.exit(1)
sys.stdout.buffer.write({loud_frame!r} * 8 + {quiet_frame!r} * 8)
sys.stdout.buffer.flush()
time.sleep(30)
""",
        encoding="utf-8",
    )
    fake_sh = tmp_path / "fake_ffmpeg.sh"
    fake_sh.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{fake_py}" "$@"\n', encoding="utf-8")
    fake_sh.chmod(0o755)

    t = voice.DualStreamGeminiTransport(
        streams=[("Room", ":1")],
        transcribe_fn=lambda wav, spk: "recovered after coreaudio hiccup",
        ffmpeg_bin=str(fake_sh),
        reconnect_backoff_s=0.05,
        max_reconnect_backoff_s=0.1,
    )
    t.start()
    try:
        ev = t._q.get(timeout=5.0)
        assert ev is not None
        assert ev.text == "recovered after coreaudio hiccup"
        assert int(state_file.read_text()) == 2
    finally:
        t.stop(timeout_s=5.0)
    assert not any(th.is_alive() for th in t._threads)
    assert t._procs == []
    assert t._q.get(timeout=1.0) is None

    # Missing ffmpeg binary fails fast AND terminates events() without hanging
    t_missing = voice.DualStreamGeminiTransport(
        streams=[("Room", ":1")],
        transcribe_fn=lambda wav, spk: "",
        ffmpeg_bin=str(tmp_path / "does-not-exist-ffmpeg"),
        reconnect_backoff_s=5.0,
    )
    t0 = time.monotonic()
    t_missing.start()
    assert list(t_missing.events()) == []
    for th in t_missing._threads:
        th.join(timeout=2.0)
    assert not any(th.is_alive() for th in t_missing._threads)
    assert time.monotonic() - t0 < 1.5
    t_missing.stop(timeout_s=1.0)


def test_resolve_scribe_and_gardener_credential_isolation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for var in (
        "PAGES_SCRIBE_BASE_URL",
        "PAGES_SCRIBE_MODEL",
        "PAGES_SCRIBE_API_KEY",
        "PAGES_GARDENER_BASE_URL",
        "PAGES_GARDENER_MODEL",
        "PAGES_GARDENER_API_KEY",
        "MTPLX_BASE_URL",
        "MTPLX_MODEL",
        "TINKER_MODEL",
        "TINKER_API_KEY",
        "OPENAI_API_KEY",
        "KILO_GATEWAY_API_KEY",
        "KILO_API_KEY",
        "KILO_ORGANIZATION_ID",
    ):
        monkeypatch.delenv(var, raising=False)

    # 1. --scribe local with a non-loopback --scribe-url or MTPLX_BASE_URL requires an API key.
    with pytest.raises(RuntimeError, match="Explicit API key required"):
        voice.resolve_scribe_endpoint(
            "local",
            url_override="https://custom.example.com/v1",
            model_override="m1",
            kilo_token="k-secret",
        )
    monkeypatch.setenv("MTPLX_BASE_URL", "https://remote-mtplx.example.com/v1")
    with pytest.raises(RuntimeError, match="Explicit API key required"):
        voice.resolve_scribe_endpoint("local", kilo_token="k-secret")
    monkeypatch.delenv("MTPLX_BASE_URL")

    # Lookalike or non-HTTPS Kilo URLs never receive kilo_token.
    for bad_url in ("https://api.kilo.ai.evil.com/v1", "http://api.kilo.ai/api/gateway"):
        with pytest.raises(RuntimeError, match="Explicit API key required"):
            voice.resolve_scribe_endpoint(
                "opus", url_override=bad_url, kilo_token="k-secret", kilo_org="org-1"
            )

    # Kilo preset fails fast when kilo_token is missing (never forwards OPENAI_API_KEY).
    monkeypatch.setenv("OPENAI_API_KEY", "sk-openai-only")
    with pytest.raises(RuntimeError, match="Kilo Gateway API key required"):
        voice.resolve_scribe_endpoint("opus", kilo_token="")
    monkeypatch.delenv("OPENAI_API_KEY")

    # 2. Gardener never inherits PAGES_SCRIBE_API_KEY / BASE_URL / MODEL.
    monkeypatch.setenv("PAGES_SCRIBE_API_KEY", "scribe-only-secret")
    monkeypatch.setenv("PAGES_SCRIBE_BASE_URL", "https://scribe.example.com/v1")
    monkeypatch.setenv("PAGES_SCRIBE_MODEL", "scribe-only-model")

    with pytest.raises(RuntimeError, match="Explicit API key required"):
        voice.resolve_gardener_endpoint(
            "opus",
            url_override="https://gardener.example.com/v1",
            kilo_token="k-secret",
            kilo_org="org-1",
        )

    g_url, g_model, g_key, g_org, g_eff = voice.resolve_gardener_endpoint(
        "neon", kilo_token="k-tok", kilo_org="org-2", effort="high"
    )
    assert g_url == voice.KILO_GATEWAY_CHAT_URL
    assert g_model == "google/gemini-4-neon"
    assert g_key == "k-tok"
    assert g_org == "org-2"
    assert g_eff == "high"

    g_url2, g_model2, g_key2, g_org2, _ = voice.resolve_gardener_endpoint(
        "custom-gardener",
        url_override="https://gardener.example.com/v1",
        api_key_override="gardener-secret",
        kilo_token="k-tok",
    )
    assert g_url2 == "https://gardener.example.com/v1/chat/completions"
    assert g_model2 == "custom-gardener"
    assert g_key2 == "gardener-secret"
    assert g_org2 == ""

    # 3. _load_kilo_auth honors KILO_GATEWAY_API_KEY + KILO_ORGANIZATION_ID and explicit auth_path.
    monkeypatch.setenv("HOME", str(tmp_path))
    assert voice._load_kilo_auth() == ("", "")

    monkeypatch.setenv("KILO_GATEWAY_API_KEY", "kg-env-key")
    monkeypatch.setenv("KILO_ORGANIZATION_ID", "org-env")
    assert voice._load_kilo_auth() == ("kg-env-key", "org-env")

    custom_auth = tmp_path / "custom-auth.json"
    custom_auth.write_text(
        json.dumps({"kilo": {"access": "file-tok", "accountId": "file-org"}}), encoding="utf-8"
    )
    assert voice._load_kilo_auth(custom_auth) == ("file-tok", "file-org")
    assert voice._load_kilo_auth(tmp_path / "missing-auth.json") == ("", "")


def test_main_validates_gemini_stt_credentials_before_starting_capture(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for var in ("KILO_GATEWAY_API_KEY", "KILO_API_KEY", "KILO_ORGANIZATION_ID"):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))

    popen = Mock()
    monkeypatch.setattr(voice.subprocess, "Popen", popen)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "pages-voice-scribe",
            "--page-id",
            "page-1234",
            "--pages-token",
            "fake-pages-tok",
            "--scribe",
            "local",
            "--stt",
            "gemini",
            "--log-dir",
            str(tmp_path),
        ],
    )
    with pytest.raises(RuntimeError, match="Kilo Gateway API key required for --stt gemini"):
        voice.main()
    popen.assert_not_called()
