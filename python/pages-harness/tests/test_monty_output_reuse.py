"""Opt-in access to returned values, distinct from reading a truncated stream."""

import copy
import json

import pytest

from pages_harness import (
    MontyExtension,
    MontyRepl,
    PagesToolDispatcher,
    SourceBinding,
    extract_json_result,
    format_repl_output,
)

QUERY = """sql("SELECT i, repeat('x', 60) AS label FROM range(1200) t(i)")"""


def test_default_stays_off():
    with MontyRepl({}) as repl:
        record = repl.execute(QUERY)
        assert "output_reuse" not in record and "rows = Out[" not in format_repl_output(record)
        assert repl.execute("Out[1]")["status"] == "error"
        assert repl.execute("out(1)")["status"] == "error"


def test_dispatcher_sample_and_reuse_preserve_manifest_and_limit():
    with MontyRepl({}, enable_output_reuse=True) as repl:
        tools = PagesToolDispatcher(None, "", "", set(), repl, preview_repl_output=True)
        text, error, _ = tools.dispatch("run_python", {"code": QUERY})
        assert not error
        assert "Rows returned: 1000" in text and "rows = Out[1]" in text
        assert "Fetch limits" in text and len(text) <= 8192
        original = copy.deepcopy(repl.history[0])
        assert len(extract_json_result(original)) == 1000
        record = repl.execute("rows = out(1); rows[0]['i'] = -2; sum(r['i'] for r in out(1))")
        assert extract_json_result(record) == 499500
        assert record["reused_outputs"] == [1]
        assert record["inputs"] == {}
        assert len(json.dumps(record)) < 2000
        assert repl.history[0] == original
        assert extract_json_result(repl.execute("out(1)[0]['i']")) == 0
        assert format_repl_output(json.loads(json.dumps(original))) == text


def test_scope_and_non_results():
    repl = MontyRepl({}, enable_output_reuse=True)
    with repl:
        assert extract_json_result(repl.execute("0")) == 0
        for code in ("print('hi')", "x = 1", "1/0", "{1, 2}"):
            rec = repl.execute(code)
            assert "output_reuse" not in rec
            assert "rows = Out[" not in format_repl_output(rec)
        for arg in ["0", "-1", "True", "1.0", "'1'", "2", "3", "4", "5", "999"]:
            failure = repl.execute(f"out({arg})")
            assert failure["status"] == "error"
            assert "reused_outputs" not in failure
        assert "returned no value" in format_repl_output(repl.execute("out(2)"))
        assert "failed" in format_repl_output(repl.execute("out(4)"))
        assert "no reusable JSON" in format_repl_output(repl.execute("out(5)"))
        assert extract_json_result(repl.execute("out(1)")) == 0
    with repl:
        assert repl.execute("out(1)")["status"] == "error"
        current = repl.execute("42")
        assert extract_json_result(repl.execute(f"out({current['execution_count']})")) == 42


def test_provenance_and_order(tmp_path):
    path = tmp_path / "names.csv"
    path.write_text("name\nKai\nRen\n")
    binding = SourceBinding("names", path, "text/csv", "7")
    with MontyRepl({"names": binding}, enable_output_reuse=True) as repl:
        repl.execute("load_source('names')")
        repl.execute("len(out(1))")
        result = repl.execute("out(2) + len(out(1))")
        assert result["source_revisions"] == {"names": "7"}
        assert result["reused_outputs"] == [1, 2]
        assert extract_json_result(result) == 4


def test_hint_only_on_sampled_tables_within_budget():
    with MontyRepl({}, enable_output_reuse=True) as repl:
        tiny = repl.execute("[{'n': 3}]")
        assert "rows = Out[" not in format_repl_output(tiny)
        mixed = repl.execute("print('hello'); " + QUERY)
        for budget in (0, 5, 80, 120, 512, 8192):
            text = format_repl_output(mixed, max_chars=budget)
            assert len(text) <= budget
            if budget >= 120:
                assert "hello" in text and "rows = Out[2]" in text
        assert "rows = Out[" not in format_repl_output(mixed, max_chars=100000)
        foreign = copy.deepcopy(mixed)
        foreign["outputs"][-1]["output_type"] = "display_data"
        assert "rows = Out[" not in format_repl_output(foreign)


def test_colliding_extension_is_not_silently_overridden():
    ext = MontyExtension("other", {"out": lambda n: n + 1})
    with MontyRepl({}, extensions=[ext]) as repl:
        assert extract_json_result(repl.execute("out(1)")) == 2
    with MontyRepl({}, extensions=[ext], enable_output_reuse=True) as repl:
        with pytest.raises(ValueError, match="collides"):
            repl.execute("out(1)")


def test_single_long_cell_can_be_recovered_without_clipping():
    with MontyRepl({}, enable_output_reuse=True) as repl:
        record = repl.execute("[{'long': 'a' * 9000}]")
        assert "Out[1] to reuse 1 returned row." in format_repl_output(record)
        assert extract_json_result(repl.execute("len(out(1)[0]['long'])")) == 9000


def test_out_reads_are_lazy_and_preserve_code():
    with MontyRepl({}, enable_output_reuse=True) as repl:
        first = repl.execute(QUERY)
        before = copy.deepcopy(first)
        code = "n=1; out = []; rows = Out[n]; rows[0]['i'] = -9; sum(r['i'] for r in Out[1])"
        result = repl.execute(code)
        assert extract_json_result(result) == 499500, result
        assert result["code"] == code and result["reused_outputs"] == [1]
        assert first == before
        assert extract_json_result(repl.execute("Out [1][1]['i'] + Out[2]")) == 499501
        assert repl.execute("Out[0]")["status"] == "error"
        assert repl.execute("Out[99]")["status"] == "error"
        assert repl.execute("Out[True]")["status"] == "error"
        assert "reused_outputs" not in repl.execute("if False:\n    Out[1]")


def test_out_syntax_respects_strings_comments_and_user_variables():
    with MontyRepl({}, enable_output_reuse=True) as repl:
        repl.execute("42")
        r = repl.execute("'Out[1]' # Out[2]")
        assert "reused_outputs" not in r and extract_json_result(r) == "Out[1]"
        assert extract_json_result(repl.execute("def get(Out): return Out[1]\nget([2, 3])")) == 3
        assert extract_json_result(repl.execute("Out = {1: 2}; Out[1] = 4; Out[1]")) == 4
        assert extract_json_result(repl.execute("Out[1] + out(1)")) == 46


def test_out_write_targets_in_user_code():
    with MontyRepl({}, enable_output_reuse=True) as repl:
        assert extract_json_result(repl.execute("Out={}; Out[1], n = 3, 4; Out[1]")) == 3
        assert extract_json_result(repl.execute("Out[1]: int = 5; Out[1]")) == 5
        assert extract_json_result(repl.execute("for Out[1] in [8]: pass\nOut[1]")) == 8
        assert "reused_outputs" not in repl.history[-1]


def test_out_lookup_session_boundaries_and_source_positions():
    repl = MontyRepl({}, enable_output_reuse=True)
    with repl:
        repl.execute("5")
        code = "label = '🐍 Out[3]'\n'λ'; Out[1] + Out[1] # Out[10]"
        rec = repl.execute(code)
        assert extract_json_result(rec) == 10
        assert rec["code"] == code and rec["reused_outputs"] == [1]
        assert repl.execute("print(0)")["status"] == "done"
        assert "returned no value" in format_repl_output(repl.execute("Out[3]"))
        assert "failed" in format_repl_output(repl.execute("Out[4]"))
    with repl:
        assert repl.execute("Out[1]")["status"] == "error"
        assert "this session" in format_repl_output(repl.history[-1])
    with MontyRepl({}) as default:
        default.execute("5")
        assert default.execute("Out[1]")["status"] == "error"


@pytest.mark.parametrize("newline", ["\n", "\r", "\r\n"])
def test_out_load_preserves_newline_positions(newline):
    with MontyRepl({}, enable_output_reuse=True) as repl:
        repl.execute("42")
        code = f"label = '🐍'{newline}Out[1] + 3{newline}"
        rec = repl.execute(code)
        assert extract_json_result(rec) == 45
        assert rec["code"] == code


def test_signed_index_and_bom():
    with MontyRepl({}, enable_output_reuse=True) as repl:
        repl.execute("42")
        assert extract_json_result(repl.execute("\ufeffOut[1]")) == 42
        assert "earlier execution number" in format_repl_output(repl.execute("Out[-1]"))
        assert extract_json_result(repl.execute("Out = [8, 7]; Out[-1]")) == 7


def test_repeated_reads_are_bounded_per_cell_and_recoverable():
    from pages_harness.monty_repl import MAX_OUTPUT_READS_PER_CELL

    with MontyRepl({}, enable_output_reuse=True) as repl:
        repl.execute("[1, 2, 3]")
        n = MAX_OUTPUT_READS_PER_CELL
        assert extract_json_result(repl.execute(f"sum(Out[1][0] for i in range({n}))")) == n
        failed = repl.execute(f"sum(out(1)[0] for i in range({n + 1}))")
        assert failed["status"] == "error" and "rows = Out[1]" in format_repl_output(failed)
        assert extract_json_result(repl.execute("rows = Out[1]; sum(rows)")) == 6
