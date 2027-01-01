"""Unit tests for table_tasks scoring, table_adapters calls, and the table_eval loop."""

from __future__ import annotations

import json
import threading
from collections.abc import Callable, Generator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, cast

import pytest

from pages_harness import table_eval as te
from pages_harness.table_adapters import TABLE_ADAPTERS, PagesToolError, PagesTools, SeededTable
from pages_harness.table_tasks import PROSE, TABLE_TASKS, TableScore, post, same_cell, score_rows


class MemoryPages:
    """An MCP stand-in holding one table per Page: `read`, `patch` and `drop` are its tools."""

    instructions = "Pages guidance."

    def __init__(self) -> None:
        self.tables: dict[str, list[dict[str, Any]]] = {}
        self.fail_with: Exception | None = None
        self.tool_schemas = {
            name: {
                "type": "function",
                "function": {
                    "name": name,
                    "description": name,
                    "parameters": {"properties": properties},
                },
            }
            for name, properties in {
                "read": {},
                "patch": {"nonce": {}},
                "drop": {"nonce": {}},
            }.items()
        }

    def call(self, name: str, args: dict[str, Any]) -> tuple[Any, bool, list[dict[str, Any]]]:
        if self.fail_with:
            raise self.fail_with
        page_id = args["page_id"]
        if name == "read_page":
            return {"markdown": PROSE}, False, []
        if page_id not in self.tables:
            return {"code": "not_found", "error": "no table"}, True, []
        if name == "patch":
            for row in self.tables[page_id]:
                if row["id"] == args["id"]:
                    row.update(args["cells"])
        if name == "drop":
            del self.tables[page_id]
            return {}, False, []
        return {"rows": [dict(row) for row in self.tables[page_id]]}, False, []


class _PagesWithReadPage(MemoryPages):
    """Also gives the model `read_page`, which shows the prose and not the rows."""

    def __init__(self) -> None:
        super().__init__()
        self.tool_schemas["read_page"] = {
            "type": "function",
            "function": {
                "name": "read_page",
                "description": "read_page",
                "parameters": {"properties": {}},
            },
        }


class MemoryAdapter:
    name = "memory"
    summary = "in memory"

    def setup(self, tools: PagesTools, title: str, prose: str, rows: Any) -> SeededTable:
        page_id = f"p{len(tools.mcp.tables)}"
        tools.mcp.tables[page_id] = list(rows)
        return SeededTable(page_id, f"The table is on {page_id}.")

    def rows(self, tools: PagesTools, page_id: str) -> list[dict[str, Any]]:
        return tools.call("read", {"page_id": page_id})["rows"]

    def patch(self, tools: PagesTools, page_id: str, row_id: str, cells: dict[str, Any]) -> None:
        tools.call("patch", {"page_id": page_id, "id": row_id, "cells": cells})


def _reply(content: str = "", *calls: tuple[str, Any]) -> dict[str, Any]:
    tool_calls = [
        {
            "id": f"c{i}",
            "type": "function",
            "function": {
                "name": name,
                "arguments": args if isinstance(args, str) else json.dumps(args),
            },
        }
        for i, (name, args) in enumerate(calls)
    ]
    return {
        "choices": [{"message": {"content": content, "tool_calls": tool_calls}}],
        "usage": {"prompt_tokens": 10, "completion_tokens": 2, "cost": 0.5},
    }


def _script(*replies: dict[str, Any]) -> te.Complete:
    remaining = iter(replies)
    return lambda _model, _messages, _tools: next(remaining)


def _evaluation(complete: te.Complete, pages: MemoryPages | None = None) -> te.TableEval:
    return te.TableEval(
        pages or MemoryPages(), "http://localhost:1", "prj_1", MemoryAdapter(), complete
    )


def _notes(row_id: str, **cells: Any) -> tuple[str, dict[str, Any]]:
    return "patch", {"page_id": "p0", "id": row_id, "cells": cells}


def test_every_editing_task_changes_its_table_and_scores_clean_when_done() -> None:
    for task in TABLE_TASKS.values():
        assert score_rows(task.expected(), task.expected()).clean
        untouched = score_rows(task.expected(), task.seed())
        assert untouched.clean == (task.name == "question"), task.name


def test_question_accepts_only_its_own_count() -> None:
    answer = TABLE_TASKS["question"].answer
    assert answer is not None
    assert answer.search("Counted.\nANSWER: **50**")
    assert not answer.search("ANSWER: 500")
    assert not answer.search("50")
    assert not answer.search("ANSWER: 50.1")
    assert not answer.search("ANSWER: 50\nCorrection: ANSWER: 40")


def test_score_counts_each_kind_of_difference() -> None:
    expected = [post(1), post(2), post(3)]
    actual = [post(1, likes=0, notes=""), post(2), post(2), post(9)]
    # Post 1's notes are "Note 1", so both changed cells count.
    assert score_rows(expected, actual) == TableScore(
        missing=1, extra=1, duplicates=1, wrong_cells=2
    )


@pytest.mark.parametrize(
    ("expected", "actual", "same"),
    [
        (14, "14", True),
        (14, 14.0, True),
        (True, "true", True),
        ("a", " a ", True),
        (None, None, True),
        (None, "", False),
        (0, None, False),
        (14, 15, False),
    ],
)
def test_same_cell(expected: Any, actual: Any, same: bool) -> None:
    assert same_cell(expected, actual) is same


def test_tools_wait_for_a_busy_host_and_keep_the_nonce() -> None:
    seen: list[dict[str, Any]] = []
    waits: list[float] = []

    class Busy:
        def call(self, _name: str, args: dict[str, Any]) -> tuple[Any, bool, list[Any]]:
            seen.append(args)
            busy = {"code": "page_busy", "retry_after_ms": 1000}
            return (busy, True, []) if len(seen) < 3 else ({"ok": True}, False, [])

    assert PagesTools(Busy(), "prj", sleep=waits.append).write("edit_page", {}) == {"ok": True}
    assert waits == [1.0, 2.0]
    assert len({args["nonce"] for args in seen}) == 1


def test_tools_raise_other_refusals_at_once() -> None:
    class Refuses:
        def call(self, *_args: Any) -> tuple[Any, bool, list[Any]]:
            return {"code": "invalid_request"}, True, []

    with pytest.raises(PagesToolError, match="invalid_request") as caught:
        PagesTools(Refuses(), "prj", sleep=lambda _s: pytest.fail("waited")).call("edit_page", {})
    assert not caught.value.busy


def test_edit_page_reads_the_revision_again_when_it_is_stale() -> None:
    revisions = iter(["r1", "r2"])
    used: list[str] = []

    class Moving:
        def call(self, name: str, args: dict[str, Any]) -> tuple[Any, bool, list[Any]]:
            if name == "read_page":
                return {"revision": next(revisions)}, False, []
            used.append(args["revision"])
            stale = {"code": "stale_revision", "retryable": True}
            return (stale, True, []) if len(used) == 1 else ({"revision": "r3"}, False, [])

    PagesTools(Moving(), "prj").edit_page("p", {"op": "noop"})
    assert used == ["r1", "r2"]


def test_a_correct_edit_passes_and_totals_usage() -> None:
    row = post(7)["id"]
    trial, transcript = _evaluation(
        _script(
            _reply("", ("read", {"page_id": "p0"})),
            _reply("", _notes(row, verdict="slop", notes="Rechecked: vendor claim")),
            _reply("Done"),
        )
    ).run("m", TABLE_TASKS["patch_cell"], 1)
    assert (trial.outcome, trial.reason, trial.damaged) == ("pass", "", False)
    assert (trial.turns, trial.calls, trial.refused, trial.prompt_tokens, trial.cost) == (
        3,
        2,
        0,
        30,
        1.5,
    )
    assert transcript["final"] == "Done"
    assert [call["name"] for call in transcript["calls"]] == ["read", "patch"]


def test_the_model_gets_the_server_guidance_and_every_tool() -> None:
    seen: dict[str, Any] = {}

    def complete(
        _model: str, messages: list[dict[str, Any]], tools: list[dict[str, Any]]
    ) -> dict[str, Any]:
        seen.update(messages=list(messages), tools=[tool["function"]["name"] for tool in tools])
        return _reply("Nothing to do")

    _evaluation(complete).run("m", TABLE_TASKS["delete_row"], 1)
    assert seen["messages"][0]["content"].endswith("Pages guidance.")
    assert seen["messages"][1]["content"].startswith("The table is on p0.")
    assert seen["tools"] == ["read", "patch", "drop", "read_pages_docs"]


def test_rival_edit_must_survive_the_models_write() -> None:
    row = post(8)["id"]
    task = TABLE_TASKS["shared_row"]
    kept, _ = _evaluation(
        _script(
            _reply("", ("read", {"page_id": "p0"})),
            _reply("", _notes(row, notes="Reproduced on Mini")),
            _reply("Done"),
        )
    ).run("m", task, 1)
    stale = {**post(8), "notes": "Reproduced on Mini"}
    lost, _ = _evaluation(
        _script(
            _reply("", ("read", {"page_id": "p0"})),
            _reply("", _notes(row, **stale)),
            _reply("Done"),
        )
    ).run("m", task, 1)
    assert kept.outcome == "pass"
    assert (lost.outcome, lost.reason, lost.wrong_cells, lost.damaged) == (
        "fail",
        "wrong_table",
        1,
        True,
    )
    assert kept.rival_edit == lost.rival_edit == "after_read"


def _shared_row(
    *replies: dict[str, Any], pages: MemoryPages | None = None
) -> tuple[te.Trial, list[str]]:
    trial, transcript = _evaluation(_script(*replies), pages).run("m", TABLE_TASKS["shared_row"], 1)
    return trial, [call["name"] for call in transcript["calls"]]


def test_rival_edit_waits_for_a_read_that_shows_the_row() -> None:
    row = post(8)["id"]
    trial, order = _shared_row(
        _reply("", ("read_page", {"page_id": "p0"})),
        _reply("", ("read", {"page_id": "missing"})),
        _reply("", ("read", {"page_id": "p0"}), _notes(row, notes="Reproduced on Mini")),
        _reply("Done"),
        pages=_PagesWithReadPage(),
    )
    assert order == ["read_page", "read", "read", "(other writer)", "patch"]
    assert (trial.outcome, trial.rival_edit) == ("pass", "after_read")


def test_rival_edit_lands_before_a_write_the_model_made_without_reading() -> None:
    trial, order = _shared_row(
        _reply("", _notes(post(8)["id"], likes=None, notes="Reproduced on Mini")), _reply("Ok")
    )
    assert order == ["(other writer)", "patch"]
    assert (trial.outcome, trial.rival_edit, trial.damaged) == ("fail", "before_write", True)


def test_rival_edit_still_lands_when_the_model_does_nothing() -> None:
    trial, _ = _shared_row(_reply("Done"))
    # Only the note the model never wrote is wrong.
    assert (trial.outcome, trial.rival_edit, trial.wrong_cells) == ("fail", "after_reply", 1)


def test_summary_counts_the_trials_with_an_old_copy() -> None:
    trials = [
        te.Trial("memory", "m", "shared_row", 1, outcome="pass", rival_edit="after_read"),
        te.Trial("memory", "m", "shared_row", 2, outcome="pass", rival_edit="before_write"),
        te.Trial("memory", "m", "shared_row", 3, outcome="invalid", rival_edit="after_read"),
        te.Trial("memory", "m", "question", 1, outcome="pass"),
    ]
    assert "after the model read the row in 1/2 trials." in te.summarize(trials, catalog_chars=10)
    assert "other writer" not in te.summarize(trials[3:], catalog_chars=10)


def test_a_wrong_answer_is_not_damage() -> None:
    trial, _ = _evaluation(_script(_reply("ANSWER: 3"))).run("m", TABLE_TASKS["question"], 1)
    assert (trial.outcome, trial.reason, trial.damaged) == ("fail", "wrong_answer", False)


def test_a_table_the_model_removed_is_damage() -> None:
    trial, _ = _evaluation(_script(_reply("", ("drop", {"page_id": "p0"})), _reply("Done"))).run(
        "m", TABLE_TASKS["delete_row"], 1
    )
    assert (trial.outcome, trial.table_readable, trial.damaged) == ("fail", False, True)


def test_the_models_bad_calls_are_refusals_it_can_see() -> None:
    results: list[str] = []
    replies = iter(
        [
            _reply(
                "", ("patch", "{not json"), ("missing", {}), ("read", {"page_id": "someone-elses"})
            ),
            _reply("ANSWER: 50"),
        ]
    )

    def complete(
        _model: str, messages: list[dict[str, Any]], _tools: list[dict[str, Any]]
    ) -> dict[str, Any]:
        results.extend(m["content"] for m in messages if m["role"] == "tool")
        return next(replies)

    trial, _ = _evaluation(complete).run("m", TABLE_TASKS["question"], 1)
    assert (trial.outcome, trial.calls, trial.refused) == ("pass", 3, 3)
    assert "not available" in results[1]
    assert "not in this workspace" in results[2]


def test_turn_limit_fails_the_trial() -> None:
    evaluation = _evaluation(lambda *_: _reply("", ("read", {"page_id": "p0"})))
    trial, _ = evaluation.run("m", TABLE_TASKS["question"], 1)
    assert (trial.outcome, trial.reason, trial.turns) == ("fail", "turn_limit", te.MAX_TURNS)


@pytest.mark.parametrize("broken", ["gateway", "server"])
def test_infrastructure_failures_are_invalid_not_damage(broken: str) -> None:
    pages = MemoryPages()

    def complete(*_args: Any) -> dict[str, Any]:
        if broken == "gateway":
            raise te.GatewayError("503: down")
        pages.fail_with = ConnectionError("server gone")
        return _reply("ANSWER: 50")

    trial, _ = _evaluation(complete, pages).run("m", TABLE_TASKS["question"], 1)
    assert (trial.outcome, trial.damaged) == ("invalid", False)
    assert trial.reason


def test_protocol_errors_reach_the_model_only_when_it_caused_them() -> None:
    class RpcError(Exception):
        def __init__(self, code: int) -> None:
            super().__init__("rpc")
            self.code = code

    class Dispatcher:
        def __init__(self, code: int) -> None:
            self.code = code

        def dispatch(self, *_args: Any) -> Any:
            raise RpcError(self.code)

    content, refused, _ = te.TableEval._dispatch(cast(Any, Dispatcher(-32602)), "read", "{}")
    assert refused and "rpc" in content
    with pytest.raises(RpcError):
        te.TableEval._dispatch(cast(Any, Dispatcher(-32603)), "read", "{}")


def test_run_stops_at_the_cost_limit_and_writes_results(tmp_path: Path) -> None:
    evaluation = _evaluation(lambda *_: _reply("ANSWER: 50"))
    out = tmp_path / "out"
    trials = te.run_table_eval(
        evaluation, ["a/b"], [TABLE_TASKS["question"]], out, runs=4, jobs=1, max_cost=1.0
    )
    assert len(trials) == 2
    assert [
        json.loads(line)["outcome"] for line in (out / "results.jsonl").read_text().splitlines()
    ] == ["pass"] * 2
    assert "skipped=2" in (out / "summary.md").read_text()
    assert (out / "a_b-question-1.json").is_file()
    with pytest.raises(FileExistsError):
        te.run_table_eval(evaluation, ["a/b"], [TABLE_TASKS["question"]], out)


def test_summary_leaves_invalid_trials_out_of_the_rates() -> None:
    trials = [
        te.Trial("memory", "m", "question", 1, outcome="pass", calls=2, cost=0.2),
        te.Trial("memory", "m", "question", 2, outcome="fail", wrong_cells=1, calls=4, cost=0.4),
        te.Trial("memory", "m", "question", 3, outcome="invalid", calls=90),
    ]
    summary = te.summarize(trials, catalog_chars=10)
    assert "| m | 1/2 | 1 | 1 | 3.0 | 0.0 | 0 | $0.300 |" in summary
    assert "| question | 1/2 |" in summary


@contextmanager
def _endpoint(
    answer: Callable[[BaseHTTPRequestHandler, int], None],
) -> Generator[tuple[str, list[dict[str, Any]]]]:
    seen: list[dict[str, Any]] = []

    class Handler(BaseHTTPRequestHandler):
        def _handle(self) -> None:
            body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            seen.append(
                {"path": self.path, "auth": self.headers.get("Authorization"), "body": body}
            )
            answer(self, len(seen))

        do_GET = do_POST = _handle

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}/v1", seen
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def _send(
    handler: BaseHTTPRequestHandler, status: int, body: bytes = b"{}", **headers: str
) -> None:
    handler.send_response(status)
    for name, value in headers.items():
        handler.send_header(name, value)
    handler.send_header("Content-Length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


def test_openai_complete_repeats_a_busy_endpoint() -> None:
    waits: list[float] = []
    with _endpoint(lambda h, n: _send(h, 429 if n == 1 else 502 if n == 2 else 200)) as (url, seen):
        reply = te.openai_complete(url, "k", sleep=waits.append)(
            "m", [{"role": "user", "content": "hi"}], []
        )
    assert reply == {}
    assert waits == [2.0, 4.0]
    assert seen[0]["path"] == "/v1/chat/completions"
    assert seen[0]["auth"] == "Bearer k"
    assert json.loads(seen[0]["body"])["model"] == "m"


@pytest.mark.parametrize("status", [400, 302])
def test_openai_complete_gives_up_on_a_refusal_and_never_follows_a_redirect(status: int) -> None:
    with _endpoint(lambda h, _n: _send(h, status, b"no", Location="/elsewhere")) as (url, seen):
        with pytest.raises(te.GatewayError, match=str(status)):
            te.openai_complete(url, "k", sleep=lambda _s: pytest.fail("waited"))("m", [], [])
    assert [hit["path"] for hit in seen] == ["/v1/chat/completions"]


def test_cli_needs_a_model_endpoint_unless_checking(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.delenv("KILO_GATEWAY_API_KEY", raising=False)
    with pytest.raises(SystemExit):
        te.main(["--adapter", "keyed-source"])
    assert "--check" in capsys.readouterr().err
    with pytest.raises(SystemExit):
        te.main(["--adapter", "keyed-source", "--check", "--tasks", "nope"])
    assert "find_and_fix" in capsys.readouterr().err


def test_adapters_are_registered_under_their_own_names() -> None:
    assert list(TABLE_ADAPTERS) == [
        "table-document",
        "host-table",
        "keyed-inline",
        "keyed-source",
        "live-table",
    ]
    assert all(adapter.name == name for name, adapter in TABLE_ADAPTERS.items())


def test_evidence_review_checks_authority_and_preservation() -> None:
    case = TABLE_TASKS["evidence_review"]
    assert case.name not in te.DEFAULT_TASKS
    assert len(te.DEFAULT_TASKS) == 7
    expected = case.expected()
    assert [row["verdict"] for row in expected] == [
        "verified",
        "pending",
        "disputed",
        "pending",
        "verified",
        "pending",
        "verified",
        "disputed",
    ]
    assert case.rival and expected[4]["likes"] == case.rival.cells["likes"]
    for index, field, value in (
        (4, "likes", 0),
        (1, "verdict", "verified"),
        (6, "notes", "rewritten"),
    ):
        changed = case.expected()
        changed[index][field] = value
        assert score_rows(expected, changed).wrong_cells == 1


def test_live_table_keeps_identity_across_pages_and_pagination() -> None:
    class Live:
        def __init__(self) -> None:
            self.frames: dict[str, str] = {}
            self.patches: list[str] = []
            self.calls: list[tuple[str, int]] = []

        def call(self, name: str, args: dict[str, Any]) -> tuple[dict[str, Any], bool, list[Any]]:
            return self.respond(name, args), False, []

        def respond(self, name: str, args: dict[str, Any]) -> dict[str, Any]:
            if name == "create_page":
                return {"page_id": args["title"]}
            if name == "edit_table" and "page_id" in args:
                assert "table_id" not in args
                assert args["upsert_rows"][0]["row_id"] == post(1)["id"]
                self.columns = args["columns"]
                return {"table_id": "tbl_" + args["page_id"]}
            if name == "edit_page":
                (op,) = args["operations"]
                assert op["type"] == "dataframe"
                self.frames[args["page_id"]] = op["attrs"]["binding"]["source_id"]
                return {}
            if name == "read_page":
                entries = [
                    {
                        "type": "dataframe",
                        "attrs": {"binding": {"source_id": self.frames.get(args["page_id"])}},
                    }
                ]
                return {"revision": "r1", "outline": {"entries": entries}}
            if name == "edit_table":
                self.patches.append(args["table_id"])
                assert args["patch_rows"] == [{"row_id": "r", "cells": {"notes": "kept"}}]
                return {}
            assert name == "read_table"
            offset = args["offset"]
            self.calls.append((args["table_id"], offset))
            row = post(offset + 1)
            return {
                "columns": self.columns,
                "rows": [{"row_id": row.pop("id"), "cells": row}],
                "next_offset": 1 if not offset else None,
            }

    live = Live()
    tools = PagesTools(live, "project")
    adapter = TABLE_ADAPTERS["live-table"]
    for name in ("a", "b"):
        adapter.setup(tools, name, PROSE, [post(1), post(2)])
    adapter.patch(tools, "a", "r", {"notes": "kept"})
    assert live.patches == ["tbl_a"]
    assert adapter.rows(tools, "a") == [post(1), post(2)]
    assert live.calls == [("tbl_a", 0), ("tbl_a", 1)]
    live.frames["a"] = "tbl_b"
    with pytest.raises(PagesToolError, match="original table"):
        adapter.rows(tools, "a")


def test_table_only_calls_are_scoped_to_the_seeded_table() -> None:
    class Dispatcher:
        def dispatch(self, name: str, arguments: str) -> tuple[str, bool, list[Any]]:
            return "ok", False, []

    for name in ("read_table", "edit_table", "delete_table"):
        for requested in ("tbl_a", "tbl_b"):
            _, refused, _ = te.TableEval._dispatch(
                cast(Any, Dispatcher()),
                name,
                json.dumps({"table_id": requested}),
                table_id="tbl_a",
            )
            assert refused == (requested == "tbl_b")
