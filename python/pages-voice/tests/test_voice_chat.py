"""Offline unit tests for `pages_voice.voice_chat` (turn-taking converse loop)."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from typing import Any

import pytest

from pages_voice.voice_chat import (
    PageVoiceChatSession,
    VoiceCliIO,
    is_exit_utterance,
    parse_page_target,
    pcm16_to_wav_bytes,
    strip_for_speech,
)


def test_parse_page_target_url_and_uuid(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("PAGES_ORIGIN", raising=False)
    origin, pid = parse_page_target(
        "https://pages.kiloapps.io/p/00000000-0000-4000-8000-000000000001/Example-Page"
    )
    assert origin == "https://pages.kiloapps.io"
    assert pid == "00000000-0000-4000-8000-000000000001"

    origin2, pid2 = parse_page_target("00000000-0000-4000-8000-000000000002")
    assert origin2 == "https://pages.kiloapps.io"
    assert pid2 == "00000000-0000-4000-8000-000000000002"

    monkeypatch.setenv("PAGES_ORIGIN", "https://draft.quill.pub/")
    origin3, pid3 = parse_page_target("00000000-0000-4000-8000-000000000002")
    assert origin3 == "https://draft.quill.pub"
    assert pid3 == "00000000-0000-4000-8000-000000000002"


def test_strip_for_speech_and_exit_detection() -> None:
    cleaned = strip_for_speech(
        "Updated **[Section 2](https://draft.quill.pub/p/123)** with `foo_bar`.\n"
        "```python\nx = 1\n```\nSee https://example.com"
    )
    assert "https://" not in cleaned
    assert "x = 1" not in cleaned
    assert "Section 2" in cleaned and "foo bar" in cleaned

    assert is_exit_utterance("Goodbye!") is True
    assert is_exit_utterance("stop listening.") is True
    assert is_exit_utterance("Can you add a goodbye section?") is False


def test_voice_cli_io_converse_command(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[list[str]] = []

    def fake_run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        del kwargs
        seen.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout="Let's rename section two.\n", stderr="")

    monkeypatch.setattr(subprocess, "run", fake_run)
    io_cli = VoiceCliIO(voice_bin="/usr/local/bin/voice", voice_name="am_adam", speed=1.1)
    heard = io_cli.converse("Ready to discuss **nteract**?")
    assert heard == "Let's rename section two."
    assert seen[0][:4] == ["/usr/local/bin/voice", "converse", "-q", "-v"]
    assert "am_adam" in seen[0]
    assert "--sub" in seen[0] and "nteract=enteract" in seen[0]


def test_page_voice_chat_session_tool_call_and_reply(tmp_path: Path) -> None:
    class _FakeMCP:
        def __init__(self) -> None:
            self.rev = "r1"
            self.edits: list[dict[str, Any]] = []

        def tools_by_name(self) -> dict[str, dict[str, Any]]:
            return {
                "read_page": {
                    "name": "read_page",
                    "description": "read",
                    "inputSchema": {"type": "object", "properties": {}},
                },
                "read_page_changes": {
                    "name": "read_page_changes",
                    "description": "delta",
                    "inputSchema": {"type": "object", "properties": {}},
                },
                "edit_page": {
                    "name": "edit_page",
                    "description": "edit",
                    "inputSchema": {"type": "object", "properties": {}},
                },
                "list_page_comments": {
                    "name": "list_page_comments",
                    "description": "comments",
                    "inputSchema": {"type": "object", "properties": {}},
                },
                "manage_page_comment": {
                    "name": "manage_page_comment",
                    "description": "comment",
                    "inputSchema": {"type": "object", "properties": {}},
                },
            }

        def call(
            self, name: str, arguments: dict[str, Any]
        ) -> tuple[dict[str, Any], bool, list[Any]]:
            if name == "read_page":
                return (
                    {
                        "page_id": "p1",
                        "title": "Strategy Memo",
                        "revision": self.rev,
                        "blocks": [{"nodes": ["n1"], "markdown": "Initial draft."}],
                    },
                    False,
                    [],
                )
            if name == "read_page_changes":
                return {"revision": self.rev, "changes": []}, False, []
            if name == "edit_page":
                self.rev = "r2"
                self.edits.append(arguments)
                return {"revision": "r2", "applied": True}, False, []
            return {}, False, []

    calls = {"n": 0}

    def fake_model(messages: list[dict[str, Any]], tools: list[dict[str, Any]]) -> dict[str, Any]:
        del messages, tools
        calls["n"] += 1
        if calls["n"] == 1:
            return {
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "tc_1",
                                    "type": "function",
                                    "function": {
                                        "name": "edit_page",
                                        "arguments": json.dumps(
                                            {
                                                "page_id": "p1",
                                                "revision": "r1",
                                                "nonce": "n-1",
                                                "operations": [
                                                    {
                                                        "op": "insert_markdown",
                                                        "markdown": "## New Point",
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
                {
                    "message": {
                        "role": "assistant",
                        "content": "Added the new point to Strategy Memo.",
                    }
                }
            ]
        }

    mcp = _FakeMCP()
    log_file = tmp_path / "chat.jsonl"
    sess = PageVoiceChatSession(
        mcp=mcp,
        origin="https://draft.quill.pub",
        page_id="p1",
        model_fn=fake_model,
        log_path=log_file,
    )
    opener = sess.bootstrap_opening()
    assert "Strategy Memo" in opener

    reply, n_tools, n_errs = sess.handle_user_turn("Add a new point at the bottom.")
    assert reply == "Added the new point to Strategy Memo."
    assert n_tools == 1 and n_errs == 0
    assert len(mcp.edits) == 1
    assert log_file.is_file()


def test_page_voice_chat_native_audio_turn(tmp_path: Path) -> None:
    class _FakeMCP:
        def tools_by_name(self) -> dict[str, dict[str, Any]]:
            return {
                "read_page": {
                    "name": "read_page",
                    "description": "read",
                    "inputSchema": {"type": "object", "properties": {}},
                },
                "read_page_changes": {
                    "name": "read_page_changes",
                    "description": "delta",
                    "inputSchema": {"type": "object", "properties": {}},
                },
                "edit_page": {
                    "name": "edit_page",
                    "description": "edit",
                    "inputSchema": {"type": "object", "properties": {}},
                },
                "list_page_comments": {
                    "name": "list_page_comments",
                    "description": "comments",
                    "inputSchema": {"type": "object", "properties": {}},
                },
                "manage_page_comment": {
                    "name": "manage_page_comment",
                    "description": "comment",
                    "inputSchema": {"type": "object", "properties": {}},
                },
            }

        def call(
            self, name: str, arguments: dict[str, Any]
        ) -> tuple[dict[str, Any], bool, list[Any]]:
            del arguments
            if name == "read_page":
                return (
                    {"page_id": "p1", "title": "Audio Test", "revision": "r1", "blocks": []},
                    False,
                    [],
                )
            return {"revision": "r1", "changes": []}, False, []

    seen_contents: list[Any] = []

    def fake_model(messages: list[dict[str, Any]], tools: list[dict[str, Any]]) -> dict[str, Any]:
        del tools
        seen_contents.append(messages[-1]["content"])
        return {
            "choices": [{"message": {"role": "assistant", "content": "Heard you loud and clear."}}]
        }

    wav = pcm16_to_wav_bytes(b"\x00\x00" * 1600, sample_rate=16000)
    assert wav[:4] == b"RIFF"

    sess = PageVoiceChatSession(
        mcp=_FakeMCP(),
        origin="https://draft.quill.pub",
        page_id="p1",
        model_fn=fake_model,
        log_path=tmp_path / "audio_chat.jsonl",
    )
    sess.bootstrap_opening()
    reply, n_tools, n_errs = sess.handle_user_audio_turn(wav)
    assert reply == "Heard you loud and clear."
    assert n_tools == 0 and n_errs == 0
    parts = seen_contents[0]
    assert isinstance(parts, list)
    assert any(
        p.get("type") == "file"
        and str((p.get("file") or {}).get("file_data", "")).startswith("data:audio/wav;base64,")
        for p in parts
    )


def test_scribe_coordinator_optional_async_speak_tool(monkeypatch: pytest.MonkeyPatch) -> None:
    from pages_voice.voice_scribe import (
        AsyncSpeaker,
        ReplayVoiceTransport,
        ScribeCoordinator,
        TranscriptEvent,
    )

    class _FakeMCP:
        tool_schemas: dict[str, dict[str, Any]] = {
            "read_page": {
                "type": "function",
                "function": {
                    "name": "read_page",
                    "description": "r",
                    "parameters": {"type": "object", "properties": {}},
                },
            },
            "read_page_changes": {
                "type": "function",
                "function": {
                    "name": "read_page_changes",
                    "description": "d",
                    "parameters": {"type": "object", "properties": {}},
                },
            },
            "edit_page": {
                "type": "function",
                "function": {
                    "name": "edit_page",
                    "description": "e",
                    "parameters": {"type": "object", "properties": {}},
                },
            },
        }

        def call(
            self, name: str, arguments: dict[str, Any]
        ) -> tuple[dict[str, Any], bool, list[Any]]:
            del arguments
            if name == "read_page":
                return (
                    {"page_id": "p1", "title": "Live Sync", "revision": "r1", "blocks": []},
                    False,
                    [],
                )
            return {"revision": "r1", "changes": []}, False, []

    # 1. Default ScribeCoordinator stays silent (no speak tool exposed)
    silent_coord = ScribeCoordinator(
        mcp=_FakeMCP(),
        origin="https://draft.quill.pub",
        project_id="",
        page_id="p1",
        scribe_call=lambda m, t: {"choices": [{"message": {"content": "ok"}}]},
        transport=ReplayVoiceTransport([]),
        inline_llms=False,
    )
    assert "speak" not in [t["function"]["name"] for t in silent_coord._tools]

    # 2. Opt-in AsyncSpeaker exposes non-blocking `speak` tool and supports barge-in interrupt
    import threading

    spoken_cmds: list[list[str]] = []
    started = threading.Event()

    class _FakePopen:
        def __init__(self, cmd: list[str], **kwargs: Any) -> None:
            del kwargs
            spoken_cmds.append(cmd)
            started.set()
            self.terminated = False

        def poll(self) -> int | None:
            return None if not self.terminated else 0

        def terminate(self) -> None:
            self.terminated = True

        def wait(self) -> int:
            return 0

    monkeypatch.setattr(subprocess, "Popen", _FakePopen)
    speaker = AsyncSpeaker(voice_bin="/usr/local/bin/voice", voice_name="am_adam", speed=1.2)

    calls = {"n": 0}

    def scribe_with_speak(
        messages: list[dict[str, Any]], tools: list[dict[str, Any]]
    ) -> dict[str, Any]:
        del messages, tools
        calls["n"] += 1
        if calls["n"] == 1:
            return {
                "choices": [
                    {
                        "message": {
                            "content": "",
                            "tool_calls": [
                                {
                                    "id": "tc_speak",
                                    "type": "function",
                                    "function": {
                                        "name": "speak",
                                        "arguments": json.dumps(
                                            {"text": "Updating the section now."}
                                        ),
                                    },
                                }
                            ],
                        }
                    }
                ]
            }
        return {"choices": [{"message": {"content": "Spoke and continued."}}]}

    coord = ScribeCoordinator(
        mcp=_FakeMCP(),
        origin="https://draft.quill.pub",
        project_id="",
        page_id="p1",
        scribe_call=scribe_with_speak,
        transport=ReplayVoiceTransport([]),
        inline_llms=False,
        speaker=speaker,
    )
    assert "speak" in [t["function"]["name"] for t in coord._tools]
    coord.ring.append(
        TranscriptEvent(
            ts=1.0, speaker="Room", text="Hey scribe, update the section.", explicit_cue=True
        )
    )
    rcpt = coord.run_scribe_cycle()
    assert rcpt is not None and rcpt.summary == "Spoke and continued."
    assert started.wait(timeout=2.0)
    speaker.stop()
    assert spoken_cmds and "Updating the section now." in spoken_cmds[0]


def test_build_assistant_turn_message_and_extract_reasoning_tokens() -> None:
    from pages_harness import build_assistant_turn_message, extract_reasoning_tokens

    # Mirrors reasoning_content -> both keys
    m1 = build_assistant_turn_message({"content": None, "reasoning_content": "plan step 1"})
    assert m1 == {
        "role": "assistant",
        "content": "",
        "reasoning_content": "plan step 1",
        "reasoning": "plan step 1",
    }

    # Mirrors reasoning -> both keys and preserves reasoning_details
    m2 = build_assistant_turn_message(
        {
            "content": "ok",
            "reasoning": "trace",
            "reasoning_details": [{"type": "thinking", "text": "trace"}],
        }
    )
    assert m2["reasoning_content"] == "trace"
    assert m2["reasoning"] == "trace"
    assert m2["reasoning_details"] == [{"type": "thinking", "text": "trace"}]

    # Preserves distinct values when both are populated, plus tool_calls, and
    # ignores non-string reasoning
    m3 = build_assistant_turn_message(
        {
            "content": "",
            "reasoning_content": "rc",
            "reasoning": "r",
            "tool_calls": [
                {
                    "id": "c1",
                    "type": "function",
                    "function": {"name": "read_page", "arguments": "{}"},
                }
            ],
        }
    )
    assert m3["reasoning_content"] == "rc"
    assert m3["reasoning"] == "r"
    assert len(m3["tool_calls"]) == 1

    m4 = build_assistant_turn_message(
        {"content": "hi", "reasoning": 123, "reasoning_content": None}
    )
    assert "reasoning" not in m4 and "reasoning_content" not in m4

    # Extracts reasoning tokens across OpenAI / Responses / flat MTPLX usage shapes
    assert (
        extract_reasoning_tokens(
            {"usage": {"completion_tokens_details": {"reasoning_tokens": 409}}}
        )
        == 409
    )
    assert (
        extract_reasoning_tokens({"usage": {"output_tokens_details": {"reasoning_tokens": 18}}})
        == 18
    )
    assert extract_reasoning_tokens({"usage": {"reasoning_tokens": 77}}) == 77
    assert extract_reasoning_tokens({"usage": {"reasoning_tokens": 120.0}}) == 120
    # Explicit nested 0 does not fall through to a flat fallback
    assert (
        extract_reasoning_tokens(
            {
                "usage": {
                    "completion_tokens_details": {"reasoning_tokens": 0},
                    "reasoning_tokens": 99,
                }
            }
        )
        == 0
    )
    assert (
        extract_reasoning_tokens(
            {"usage": {"completion_tokens_details": {"reasoning_tokens": True}}}
        )
        == 0
    )
    assert extract_reasoning_tokens({"usage": {}}) == 0
    assert extract_reasoning_tokens(None) == 0


def test_voice_chat_mirrors_reasoning_and_logs_reasoning_tokens(tmp_path: Path) -> None:
    class _FakeMCP:
        def tools_by_name(self) -> dict[str, dict[str, Any]]:
            return {
                "read_page": {
                    "name": "read_page",
                    "description": "read",
                    "inputSchema": {"type": "object", "properties": {}},
                },
                "read_page_changes": {
                    "name": "read_page_changes",
                    "description": "delta",
                    "inputSchema": {"type": "object", "properties": {}},
                },
                "edit_page": {
                    "name": "edit_page",
                    "description": "edit",
                    "inputSchema": {"type": "object", "properties": {}},
                },
                "list_page_comments": {
                    "name": "list_page_comments",
                    "description": "comments",
                    "inputSchema": {"type": "object", "properties": {}},
                },
                "manage_page_comment": {
                    "name": "manage_page_comment",
                    "description": "comment",
                    "inputSchema": {"type": "object", "properties": {}},
                },
            }

        def call(
            self, name: str, arguments: dict[str, Any]
        ) -> tuple[dict[str, Any], bool, list[Any]]:
            del arguments
            if name == "read_page":
                return (
                    {"page_id": "p1", "title": "Reasoning Test", "revision": "r1", "blocks": []},
                    False,
                    [],
                )
            return {"revision": "r2", "applied": True}, False, []

    seen_history: list[list[dict[str, Any]]] = []

    def fake_model(messages: list[dict[str, Any]], tools: list[dict[str, Any]]) -> dict[str, Any]:
        del tools
        seen_history.append([dict(m) for m in messages])
        if len(seen_history) == 1:
            return {
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": "",
                            "reasoning": "Need to call edit_page first.",
                            "tool_calls": [
                                {
                                    "id": "tc_1",
                                    "type": "function",
                                    "function": {
                                        "name": "edit_page",
                                        "arguments": json.dumps(
                                            {
                                                "page_id": "p1",
                                                "revision": "r1",
                                                "nonce": "n1",
                                                "operations": [],
                                            }
                                        ),
                                    },
                                }
                            ],
                        }
                    }
                ],
                "usage": {"completion_tokens_details": {"reasoning_tokens": 120}},
            }
        return {
            "choices": [{"message": {"role": "assistant", "content": "Done."}}],
            "usage": {"completion_tokens_details": {"reasoning_tokens": 45}},
        }

    log_file = tmp_path / "chat.jsonl"
    sess = PageVoiceChatSession(
        mcp=_FakeMCP(),
        origin="https://pages.kiloapps.io",
        page_id="p1",
        model_fn=fake_model,
        log_path=log_file,
    )
    sess.bootstrap_opening()
    reply, n_tools, n_errs = sess.handle_user_turn("Update it.")
    assert reply == "Done."
    assert n_tools == 1 and n_errs == 0

    # Second model call saw BOTH reasoning and reasoning_content on the prior assistant turn
    prior_assistant = [m for m in seen_history[1] if m.get("role") == "assistant"][-1]
    assert prior_assistant["reasoning"] == "Need to call edit_page first."
    assert prior_assistant["reasoning_content"] == "Need to call edit_page first."

    # Turn log preserves revision AND accumulated reasoning_tokens across both rounds (120 + 45)
    entry = json.loads(log_file.read_text(encoding="utf-8").strip().splitlines()[-1])
    assert entry["reasoning_tokens"] == 165
    assert entry["revision"] == "r2"


def test_voice_chat_cli_defaults_max_tokens_4096_and_preserves_effort_none(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import pages_voice.voice_chat as vc

    captured_kwargs: dict[str, Any] = {}

    def _fake_make_call(**kwargs: Any) -> Any:
        captured_kwargs.update(kwargs)
        return lambda messages, tools: {"choices": [{"message": {"content": "ok"}}]}

    class _FakeMCP:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def tools_by_name(self) -> dict[str, dict[str, Any]]:
            return {
                "read_page": {
                    "name": "read_page",
                    "description": "r",
                    "inputSchema": {"type": "object", "properties": {}},
                }
            }

        def call(
            self, name: str, arguments: dict[str, Any]
        ) -> tuple[dict[str, Any], bool, list[Any]]:
            del name, arguments
            return {"page_id": "p1", "title": "T", "revision": "r1", "blocks": []}, False, []

    monkeypatch.setattr(vc, "make_openai_scribe_call", _fake_make_call)
    monkeypatch.setattr(vc, "StreamableHttpPagesMCP", _FakeMCP)
    monkeypatch.setattr(
        vc,
        "resolve_kilo_gateway_auth",
        lambda **kw: ("http://127.0.0.1:8000/v1/chat/completions", "k", ""),
    )
    monkeypatch.setattr("builtins.input", lambda prompt="": "goodbye")

    vc.main(
        [
            "00000000-0000-4000-8000-000000000001",
            "--pages-token",
            "tok",
            "--effort",
            "none",
            "--text-only",
            "--run-dir",
            str(tmp_path),
        ]
    )
    assert captured_kwargs["max_tokens"] == 4096
    assert captured_kwargs["reasoning_effort"] == "none"

    captured_kwargs.clear()
    vc.main(
        [
            "00000000-0000-4000-8000-000000000001",
            "--pages-token",
            "tok",
            "--effort",
            "",
            "--max-tokens",
            "8192",
            "--text-only",
            "--run-dir",
            str(tmp_path),
        ]
    )
    assert captured_kwargs["max_tokens"] == 8192
    assert captured_kwargs["reasoning_effort"] == ""

    with pytest.raises(SystemExit):
        vc.main(
            [
                "00000000-0000-4000-8000-000000000001",
                "--pages-token",
                "tok",
                "--max-tokens",
                "0",
                "--text-only",
                "--run-dir",
                str(tmp_path),
            ]
        )


def test_scribe_receipt_tracks_reasoning_tokens() -> None:
    from pages_voice.voice_scribe import ReplayVoiceTransport, ScribeCoordinator, TranscriptEvent

    class _FakeMCP:
        tool_schemas = [
            {
                "name": "read_page",
                "description": "read",
                "inputSchema": {"type": "object", "properties": {}},
            },
            {
                "name": "read_page_changes",
                "description": "delta",
                "inputSchema": {"type": "object", "properties": {}},
            },
            {
                "name": "edit_page",
                "description": "edit",
                "inputSchema": {"type": "object", "properties": {}},
            },
        ]

        def call(
            self, name: str, arguments: dict[str, Any]
        ) -> tuple[dict[str, Any], bool, list[Any]]:
            del arguments
            if name == "read_page":
                return (
                    {"page_id": "p1", "title": "Notes", "revision": "r1", "blocks": []},
                    False,
                    [],
                )
            return {"revision": "r1", "changes": []}, False, []

    def _scribe_call(messages: list[dict[str, Any]], tools: list[dict[str, Any]]) -> dict[str, Any]:
        del messages, tools
        return {
            "choices": [{"message": {"content": "Logged.", "reasoning_content": "Short thought."}}],
            "usage": {"reasoning_tokens": 18},
        }

    coord = ScribeCoordinator(
        mcp=_FakeMCP(),
        origin="https://pages.kiloapps.io",
        project_id="",
        page_id="p1",
        scribe_call=_scribe_call,
        transport=ReplayVoiceTransport([]),
        inline_llms=False,
    )
    coord.ring.append(
        TranscriptEvent(
            ts=1.0, speaker="Room", text="Hey scribe, log this decision.", explicit_cue=True
        )
    )
    rcpt = coord.run_scribe_cycle()
    assert rcpt is not None
    assert rcpt.reasoning_tokens == 18

    grcpt = coord.run_gardener_pass(
        lambda msgs, tools: {
            "choices": [{"message": {"content": "Tidied.", "reasoning": "Reviewing structure."}}],
            "usage": {"completion_tokens_details": {"reasoning_tokens": 210}},
        }
    )
    assert grcpt.reasoning_tokens == 210


@pytest.mark.parametrize(
    ("preset", "effort", "expected"),
    [
        ("astra", "none", "low"),
        ("astra", "high", "high"),
        ("astra", "", None),
        ("flash", "none", "none"),
        ("flash38", "none", "none"),
        ("neon", "none", "none"),
        ("opus", "none", "none"),
        ("local", "none", "none"),
        ("local", "", None),
    ],
)
def test_model_request_effort(
    monkeypatch: pytest.MonkeyPatch,
    preset: str,
    effort: str,
    expected: str | None,
) -> None:
    import io

    from pages_voice.voice_chat import VOICE_CHAT_MODEL_PRESETS, make_openai_scribe_call

    payload: dict[str, Any] = {}

    def capture(req: Any, **kwargs: Any) -> io.BytesIO:
        payload.update(json.loads(req.data))
        return io.BytesIO(b'{"choices": []}')

    monkeypatch.setattr("urllib.request.urlopen", capture)
    call = make_openai_scribe_call(
        api_url="https://example.invalid/chat/completions",
        api_key="",
        model=VOICE_CHAT_MODEL_PRESETS.get(preset, preset),
        reasoning_effort=effort,
    )
    call([], [])
    if expected is None:
        assert "reasoning_effort" not in payload
    else:
        assert payload["reasoning_effort"] == expected
    if preset == "astra":
        assert "temperature" not in payload
    else:
        assert payload["temperature"] == 0.2


def test_resolve_kilo_gateway_auth_enforces_provider_boundaries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from pages_voice import resolve_kilo_gateway_auth

    for var in (
        "KILO_GATEWAY_API_KEY",
        "KILO_GATEWAY_BASE_URL",
        "KILO_ORGANIZATION_ID",
        "OPENAI_API_KEY",
        "OPENAI_BASE_URL",
    ):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))

    # OPENAI_API_KEY alone is NEVER forwarded to Kilo Gateway.
    monkeypatch.setenv("OPENAI_API_KEY", "sk-openai-only")
    with pytest.raises(RuntimeError, match="No Kilo Gateway key found"):
        resolve_kilo_gateway_auth()

    # OPENAI_BASE_URL + OPENAI_API_KEY targets the custom OpenAI endpoint cleanly.
    monkeypatch.setenv("OPENAI_BASE_URL", "https://api.openai.com/v1")
    url, key, org = resolve_kilo_gateway_auth()
    assert url == "https://api.openai.com/v1/chat/completions"
    assert key == "sk-openai-only"
    assert org == ""

    # KILO_GATEWAY_API_KEY takes precedence for Kilo Gateway.
    monkeypatch.setenv("KILO_GATEWAY_API_KEY", "kg-key")
    monkeypatch.setenv("KILO_ORGANIZATION_ID", "org-7")
    url2, key2, org2 = resolve_kilo_gateway_auth()
    assert url2 == "https://ai-gateway.kilo.ai/api/v1/chat/completions"
    assert key2 == "kg-key"
    assert org2 == "org-7"
