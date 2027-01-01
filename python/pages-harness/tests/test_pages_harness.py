"""Self-contained unit tests for pages-harness (MontyRepl + OutputManifest + bindings)."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest

from pages_harness import MontyRepl, bind_local_files, extract_json_result


def _pyodide_available() -> bool:
    if not shutil.which("node"):
        return False
    env_path = os.environ.get("PYODIDE_MODULE_PATH", "").strip()
    if env_path and Path(env_path).expanduser().is_file():
        return True
    home = Path.home()
    cwd = Path.cwd()
    here = Path(__file__).resolve()
    mono = here.parents[3] if len(here.parents) >= 4 else None
    cands: list[Path] = []
    if mono is not None and (mono / "packages" / "pyodide-runtime").is_dir():
        cands.append(
            mono / "packages" / "pyodide-runtime" / "node_modules" / "pyodide" / "pyodide.mjs"
        )
    cands.extend(
        [
            cwd / "packages" / "pyodide-runtime" / "node_modules" / "pyodide" / "pyodide.mjs",
            cwd / "node_modules" / "pyodide" / "pyodide.mjs",
            cwd.parent
            / "nteract"
            / "packages"
            / "pyodide-runtime"
            / "node_modules"
            / "pyodide"
            / "pyodide.mjs",
            cwd.parent / "nteract" / "node_modules" / "pyodide" / "pyodide.mjs",
            home
            / "projects"
            / "nteract"
            / "packages"
            / "pyodide-runtime"
            / "node_modules"
            / "pyodide"
            / "pyodide.mjs",
            home / "projects" / "nteract" / "node_modules" / "pyodide" / "pyodide.mjs",
        ]
    )
    for cand in cands:
        if cand.is_file():
            return True
    probe = subprocess.run(
        [
            "node",
            "-e",
            "import('pyodide').then(() => process.exit(0)).catch(() => process.exit(1))",
        ],
        capture_output=True,
        check=False,
    )
    return probe.returncode == 0


def _json_result(rec: dict) -> Any:
    return extract_json_result(rec)


def test_monty_stateful_manifest_and_source_revisions(tmp_path: Path) -> None:
    csv_path = tmp_path / "ledger.csv"
    csv_path.write_text("code,amount\n001031,125.50\n001027,74.50\n", encoding="utf-8")
    json_path = tmp_path / "meta.json"
    json_path.write_text(json.dumps({"001031": {"share": 0.25}}), encoding="utf-8")

    bindings = bind_local_files({"ledger": csv_path, "meta": json_path}, revision="3")

    with MontyRepl(bindings, page_id="p_demo") as repl:
        r1 = repl.execute(
            """
rows = load_source("ledger")
total = sum(float(r["amount"]) for r in rows)
print(f"rows={len(rows)}")
{"codes": [r["code"] for r in rows], "total": total}
"""
        )
        assert r1["status"] == "done"
        assert r1["execution_count"] == 1
        assert r1["source_revisions"] == {"ledger": "3"}
        assert r1["outputs"][0]["output_type"] == "stream"
        assert r1["outputs"][0]["text"]["inline"] == "rows=2\n"
        assert _json_result(r1) == {"codes": ["001031", "001027"], "total": 200.0}

        # State persists across calls and host-side query_source works
        r2 = repl.execute(
            """
hit = query_source("ledger", "code", "001031")[0]
meta = load_source("meta")
{"prev_total": total, "share": meta[hit["code"]]["share"]}
"""
        )
        assert r2["status"] == "done"
        assert r2["execution_count"] == 2
        assert r2["source_revisions"] == {"ledger": "3", "meta": "3"}
        assert _json_result(r2) == {"prev_total": 200.0, "share": 0.25}


def test_monty_error_output_manifest(tmp_path: Path) -> None:
    bindings = bind_local_files({})
    with MontyRepl(bindings) as repl:
        r = repl.execute('load_source("missing")')
        assert r["status"] == "error"
        assert r["outputs"][0]["output_type"] == "error"
        assert "missing" in r["outputs"][0]["evalue"]


def test_monty_parquet_load_schema_and_query(tmp_path: Path) -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq

    pq_path = tmp_path / "metrics.parquet"
    tbl = pa.table(
        {
            "region": ["north", "south", "north"],
            "revenue": [100.25, 250.50, 49.75],
        }
    )
    pq.write_table(tbl, pq_path)

    bindings = bind_local_files({"metrics": pq_path}, revision="2")
    with MontyRepl(bindings, page_id="p_pq") as repl:
        rec = repl.execute(
            """
meta = source_schema("metrics")
all_rows = load_source("metrics")
north = query_source("metrics", "region", "north")
{
    "rows": meta["rows"],
    "cols": meta["columns"],
    "total": sum(r["revenue"] for r in all_rows),
    "north_total": sum(r["revenue"] for r in north),
}
"""
        )
        assert rec["status"] == "done", rec["outputs"]
        assert rec["source_revisions"] == {"metrics": "2"}
        assert _json_result(rec) == {
            "rows": 3,
            "cols": ["region", "revenue"],
            "total": 400.5,
            "north_total": 150.0,
        }


class _FakeMCP:
    def __init__(self) -> None:
        self.calls: list[tuple[str, dict]] = []

    def call(self, name: str, args: dict):
        self.calls.append((name, args))
        return {"ok": True, "tool": name, "args": args}, False, []


def test_pages_tool_dispatcher_scoping_and_monty_done_status(tmp_path: Path) -> None:
    from pages_harness import PagesToolDispatcher, build_pageling_tools

    csv_path = tmp_path / "items.csv"
    csv_path.write_text("k,v\na,10\nb,20\n", encoding="utf-8")
    bindings = bind_local_files({"items": csv_path}, revision="1")
    mcp = _FakeMCP()

    tools = build_pageling_tools(
        {"read_page": {"type": "function", "function": {"name": "read_page"}}},
        "http://localhost:9999",
    )
    tool_names = [t["function"]["name"] for t in tools]
    assert tool_names == ["read_pages_docs", "run_python", "read_page"]

    with MontyRepl(bindings, page_id="p_1") as repl:
        disp = PagesToolDispatcher(
            mcp=mcp,
            origin="http://localhost:9999",
            project_id="prj_1",
            allowed_pages={"p_1"},
            repl=repl,
            docs_fetcher=lambda origin, **kw: f"docs from {origin}",
        )

        # Successful MontyRepl status="done" must NOT count as a tool error
        out, is_err, _ = disp.dispatch(
            "run_python", {"code": "sum(int(r['v']) for r in load_source('items'))"}
        )
        assert not is_err
        assert json.loads(out)["status"] == "done"
        assert disp.stats.python_calls == 1
        assert disp.stats.tool_errors == 0

        # Both page_id and project_id rejected cleanly
        _, is_err, _ = disp.dispatch("read_page", {"page_id": "p_1", "project_id": "prj_1"})
        assert is_err
        assert disp.stats.both_id_errs == 1

        # Out-of-scope page rejected
        _, is_err, _ = disp.dispatch("read_page", {"page_id": "p_other"})
        assert is_err

        # list_pages pinned to trial project_id
        _, is_err, _ = disp.dispatch("list_pages", {"project_id": "prj_other"})
        assert not is_err
        assert mcp.calls[-1] == ("list_pages", {"project_id": "prj_1"})
        assert disp.stats.used_workspace_tool

        # set_source captured cleanly
        _, is_err, _ = disp.dispatch(
            "edit_page",
            {
                "page_id": "p_1",
                "operations": [
                    {
                        "op": "set_source",
                        "source_id": "s1",
                        "text": "x,y\n1,2\n",
                        "media_type": "text/csv",
                    }
                ],
            },
        )
        assert not is_err
        assert disp.stats.captured_sources["s1"]["text"] == "x,y\n1,2\n"
        assert disp.stats.ops_used == ["set_source"]

        # Docs fetcher wired cleanly
        doc_out, is_err, _ = disp.dispatch("read_pages_docs", {})
        assert not is_err
        assert doc_out == "docs from http://localhost:9999"
        assert disp.stats.docs_calls == 1


def test_inline_page_tracker_snapshot_and_deltas() -> None:
    from pages_harness import InlinePageTracker

    class _DeltaMCP:
        def __init__(self) -> None:
            self.step = 0

        def call(self, name: str, args: dict):
            if name == "read_page":
                return (
                    {
                        "page_id": "p_42",
                        "title": "Design Doc",
                        "url": "http://localhost:9896/p/p_42/Design-Doc",
                        "revision": "r10",
                        "comment_revision": "c2",
                        "outline": {"entries": [{"node_id": "1@a", "type": "paragraph"}]},
                        "blocks": [{"markdown": "Hello world."}],
                        "comments": [],
                    },
                    False,
                    [],
                )
            if name == "read_page_changes":
                self.step += 1
                if self.step == 1:
                    return (
                        {
                            "current_revision": "r10",
                            "current_comment_revision": "c2",
                            "changed": False,
                        },
                        False,
                        [],
                    )
                return (
                    {
                        "current_revision": "r11",
                        "current_comment_revision": "c2",
                        "changed": True,
                        "changes": [{"node_id": "1@a", "markdown": "Hello brave world."}],
                    },
                    False,
                    [],
                )
            raise AssertionError(f"unexpected tool {name}")

    tracker = InlinePageTracker(mcp=_DeltaMCP(), page_id="p_42")
    msg = tracker.format_initial_user_message("Fix any typos.")
    assert '<open_page page_id="p_42" revision="r10"' in msg
    assert "Hello world." in msg
    assert "Fix any typos." in msg
    assert tracker.last_revision == "r10"

    # Unchanged poll returns None (zero wasted context tokens)
    assert tracker.poll_delta() is None
    # Changed poll returns compact <page_delta> and advances revision
    delta = tracker.poll_delta()
    assert delta is not None
    assert '<page_delta page_id="p_42" since="r10" current="r11"' in delta
    assert "Hello brave world." in delta
    assert tracker.last_revision == "r11"


def test_format_open_page_snapshot_supports_default_annotated_nodes() -> None:
    from pages_harness.inline_page import format_open_page_snapshot

    annotated = 'Drop <Stat channel="perf.drop" /> <!-- display: "27%" -->.'
    snap = format_open_page_snapshot(
        {
            "page_id": "p_live",
            "title": "Perf",
            "url": "http://localhost:9896/p/p_live/Perf",
            "revision": "r4",
            "comment_revision": "c1",
            "state_seq": 2,
            "nodes": [
                {"node_id": "1@a", "type": "paragraph", "annotated_markdown": annotated},
                {
                    "node_id": "2@a",
                    "type": "view",
                    "attrs": {"view_id": "picker"},
                    "summary": {"title": "Picker", "media_type": "text/javascript"},
                    "channels": {"perf.drop": 0.27},
                },
                {
                    "node_id": "3@a",
                    "type": "view",
                    "attrs": {"view_id": "chart"},
                    "summary": {"title": "Chart", "media_type": "text/javascript"},
                    "omitted": "budget",
                },
                {
                    "node_id": "4@a",
                    "type": "dataframe",
                    "attrs": {"binding": {"source_id": "tbl_1"}, "title": "Metrics"},
                },
            ],
        }
    )
    assert '<!-- display: "27%" -->' in snap
    assert '"node_id": "1@a"' in snap
    assert '"state_seq": 2' in snap
    assert '"omitted": "budget"' in snap
    assert '[View: picker | Picker | channels={"perf.drop": 0.27}]' in snap
    assert "[View: chart | Chart | omitted=budget]" in snap
    assert "[Dataframe: Metrics | tbl_1]" in snap


def test_live_table_adapter_supports_annotated_nodes_readback() -> None:
    from typing import Any, cast

    from pages_harness.table_adapters import COLUMNS, LiveTableAdapter

    class FakeTools:
        live_ids = {"p_live": "tbl_live"}

        def call(self, name: str, args: dict) -> dict:
            if name == "read_page":
                return {
                    "page_id": args["page_id"],
                    "nodes": [
                        {
                            "node_id": "1@a",
                            "type": "dataframe",
                            "attrs": {"binding": {"source_id": "tbl_live"}},
                        }
                    ],
                }
            assert name == "read_table" and args["table_id"] == "tbl_live"
            return {
                "columns": [
                    {"column_id": c["id"], "name": c["name"], "type": c["type"]} for c in COLUMNS
                ],
                "rows": [],
            }

    assert LiveTableAdapter().rows(cast(Any, FakeTools()), "p_live") == []


def test_record_library_search_and_read(tmp_path: Path) -> None:
    from pages_harness import READ_RECORD_TOOL_SCHEMA, SEARCH_RECORDS_TOOL_SCHEMA, RecordLibrary

    assert "page_count" in SEARCH_RECORDS_TOOL_SCHEMA["function"]["description"]
    assert "page_count" in READ_RECORD_TOOL_SCHEMA["function"]["description"]

    (tmp_path / "pages").mkdir()
    (tmp_path / "catalog.jsonl").write_text(
        json.dumps(
            {
                "doc_id": "hcd-fy2526-housing-report",
                "agency": "HCD",
                "fiscal_year": "FY 2025-26",
                "report_stage": "Annual Progress",
                "title": "HCD FY 2025-26 Annual Progress Report",
                "source_url": "https://example.org/apr.pdf",
                "page_count": 99,  # Deliberately stale vs 2 actual pages
            }
        )
        + "\n"
        + json.dumps(
            {
                "doc_id": "dof-fy2526-single-page-memo",
                "agency": "DOF",
                "fiscal_year": "FY 2025-26",
                "report_stage": "Memo",
                "title": "DOF Single-Page Reserve Memo",
                "source_url": "https://example.org/memo.pdf",
            }
        )
        + "\n"
        + json.dumps(
            {
                "doc_id": "cde-fy2526-gapped-extract",
                "agency": "CDE",
                "fiscal_year": "FY 2025-26",
                "report_stage": "Extract",
                "title": "CDE Sparse Page Extract",
                "source_url": "https://example.org/sparse.pdf",
            }
        )
        + "\n"
        + json.dumps(
            {
                "doc_id": "dof-fy2526-missing-pages",
                "agency": "DOF",
                "fiscal_year": "FY 2025-26",
                "report_stage": "Pending",
                "title": "DOF Unextracted Record",
                "source_url": "https://example.org/missing.pdf",
                "page_count": 40,
            }
        )
        + "\n",
        encoding="utf-8",
    )
    (tmp_path / "pages" / "hcd-fy2526-housing-report.jsonl").write_text(
        json.dumps(
            {
                "doc_id": "hcd-fy2526-housing-report",
                "page": 1,
                "sheet": None,
                "text": "Cover summary",
            }
        )
        + "\n"
        + json.dumps(
            {
                "doc_id": "hcd-fy2526-housing-report",
                "page": 2,
                "sheet": "RHNA",
                "text": "Regional housing allocation target and reserve 21.61%",
            }
        )
        + "\n",
        encoding="utf-8",
    )
    (tmp_path / "pages" / "dof-fy2526-single-page-memo.jsonl").write_text(
        json.dumps(
            {
                "doc_id": "dof-fy2526-single-page-memo",
                "page": 1,
                "sheet": None,
                "text": "Single-page reserve allocation target 14.50%",
            }
        )
        + "\n",
        encoding="utf-8",
    )
    (tmp_path / "pages" / "cde-fy2526-gapped-extract.jsonl").write_text(
        json.dumps(
            {
                "doc_id": "cde-fy2526-gapped-extract",
                "page": 1,
                "sheet": None,
                "text": "Sparse intro",
            }
        )
        + "\n"
        + json.dumps(
            {
                "doc_id": "cde-fy2526-gapped-extract",
                "page": 3,
                "sheet": None,
                "text": "Sparse budget reserve 8.25%",
            }
        )
        + "\n"
        + json.dumps(
            {
                "doc_id": "cde-fy2526-gapped-extract",
                "page": 9,
                "sheet": None,
                "text": "Sparse appendix",
            }
        )
        + "\n",
        encoding="utf-8",
    )

    lib = RecordLibrary(tmp_path)
    docs_by_id = {d["doc_id"]: d for d in lib.list_documents()}
    assert docs_by_id["hcd-fy2526-housing-report"]["page_count"] == 2
    assert "available_pages" not in docs_by_id["hcd-fy2526-housing-report"]
    assert docs_by_id["dof-fy2526-single-page-memo"]["page_count"] == 1
    assert docs_by_id["cde-fy2526-gapped-extract"]["page_count"] == 3
    assert docs_by_id["cde-fy2526-gapped-extract"]["available_pages"] == [1, 3, 9]
    assert docs_by_id["dof-fy2526-missing-pages"]["page_count"] == 0

    # Multi-page doc: actual len(pages) == 2 overrides stale catalog page_count
    hits = lib.search("housing allocation 21.61", fiscal_year="FY 2025-26", agency="HCD")
    assert len(hits) == 1
    assert hits[0]["doc_id"] == "hcd-fy2526-housing-report"
    assert hits[0]["page"] == 2
    assert hits[0]["page_count"] == 2
    assert "available_pages" not in hits[0]

    page = lib.read_page("hcd-fy2526-housing-report", 2)
    assert page["page_count"] == 2
    assert page["report_stage"] == "Annual Progress"
    assert "21.61%" in page["text"]
    err_99 = lib.read_page("hcd-fy2526-housing-report", 99)
    assert "error" in err_99 and err_99["page_count"] == 2

    # Single-page doc (omitted catalog page_count): search(), read_page(), and
    # out-of-range error all report page_count == 1
    one_hits = lib.search("reserve allocation 14.50", fiscal_year="FY 2025-26", agency="DOF")
    assert len(one_hits) == 1
    assert one_hits[0]["doc_id"] == "dof-fy2526-single-page-memo"
    assert one_hits[0]["page"] == 1
    assert one_hits[0]["page_count"] == 1

    one_page = lib.read_page("dof-fy2526-single-page-memo", 1)
    assert one_page["page"] == 1
    assert one_page["page_count"] == 1
    assert "14.50%" in one_page["text"]
    err_p2 = lib.read_page("dof-fy2526-single-page-memo", 2)
    assert "error" in err_p2 and err_p2["page_count"] == 1

    # Gapped/sparse pages expose available_pages alongside page_count
    gapped_hits = lib.search("sparse budget 8.25", agency="CDE")
    assert len(gapped_hits) == 1
    assert gapped_hits[0]["page_count"] == 3
    assert gapped_hits[0]["available_pages"] == [1, 3, 9]
    gapped_page = lib.read_page("cde-fy2526-gapped-extract", 9)
    assert gapped_page["page_count"] == 3
    assert gapped_page["available_pages"] == [1, 3, 9]
    gapped_err = lib.read_page("cde-fy2526-gapped-extract", 2)
    assert "error" in gapped_err and gapped_err["available_pages"] == [1, 3, 9]

    # Missing pages file yields 0 pages cleanly
    missing_err = lib.read_page("dof-fy2526-missing-pages", 1)
    assert "error" in missing_err and missing_err["page_count"] == 0

    from pages_harness import PagesToolDispatcher, build_pageling_tools

    tools = build_pageling_tools(
        {}, "http://localhost:9999", exposed_mcp_tools=(), include_records=True
    )
    tool_names = [t["function"]["name"] for t in tools]
    assert "search_records" in tool_names and "read_record" in tool_names

    disp = PagesToolDispatcher(
        mcp=None,
        origin="http://localhost:9999",
        project_id="prj_1",
        allowed_pages=set(),
        record_library=lib,
        exposed_mcp_tools=(),
    )
    out_s, is_err_s, _ = disp.dispatch("search_records", {"query": "housing allocation"})
    parsed_s = json.loads(out_s)
    assert (
        not is_err_s
        and parsed_s["hits"][0]["doc_id"] == "hcd-fy2526-housing-report"
        and parsed_s["hits"][0]["page_count"] == 2
    )
    out_r, is_err_r, _ = disp.dispatch(
        "read_record", {"doc_id": "hcd-fy2526-housing-report", "page": 2}
    )
    assert not is_err_r and json.loads(out_r)["page_count"] == 2 and "21.61%" in out_r
    out_err, is_err_oob, _ = disp.dispatch(
        "read_record", {"doc_id": "dof-fy2526-single-page-memo", "page": 2}
    )
    assert is_err_oob and json.loads(out_err)["page_count"] == 1
    assert disp.stats.record_calls == 3


def test_monty_repl_duckdb_sql_joins_and_security(tmp_path: Path) -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq

    bud_pq = tmp_path / "dept-budgets.parquet"
    pq.write_table(
        pa.Table.from_pylist(
            [
                {"acct": "FAC-1", "dept": "Facilities", "budget": 100.0},
                {"acct": "FAC-2", "dept": "Facilities", "budget": 200.0},
                {"acct": "TRN-1", "dept": "Transport", "budget": 150.0},
            ]
        ),
        bud_pq,
    )
    act_csv = tmp_path / "dept-actuals.csv"
    act_csv.write_text("acct,actual\nFAC-1,120\nFAC-2,240\nTRN-1,140\n", encoding="utf-8")

    bindings = bind_local_files({"dept-budgets": bud_pq, "dept-actuals": act_csv}, revision="4")
    with MontyRepl(bindings, page_id="p_sql") as repl:
        # 1-call cross-format Parquet + CSV JOIN + GROUP BY + MEDIAN via underscore alias
        rec = repl.execute(
            "rows = sql('''\n"
            "  SELECT b.dept, SUM(b.budget) AS bud, SUM(a.actual) AS act,\n"
            "         MEDIAN(a.actual) AS med_act\n"
            "  FROM dept_budgets b\n"
            "  JOIN dept_actuals a ON b.acct = a.acct\n"
            "  GROUP BY b.dept\n"
            "  ORDER BY act DESC\n"
            "''')\n"
            "rows"
        )
        assert rec["status"] == "done"
        assert rec["source_revisions"] == {"dept-budgets": "4", "dept-actuals": "4"}
        res = _json_result(rec)
        assert res[0]["dept"] == "Facilities"
        assert res[0]["bud"] == 300.0
        assert res[0]["act"] == 360.0
        assert res[0]["med_act"] == 180.0

        # Security: DDL, multi-statement, and external file reads must all fail
        for bad in (
            "sql('DROP TABLE dept_budgets')",
            "sql('SELECT 1; SELECT 2')",
            "sql(\"SELECT * FROM read_csv('/etc/passwd')\")",
        ):
            bad_rec = repl.execute(bad)
            assert bad_rec["status"] == "error", f"Expected error for {bad}"


def test_full_python_repl_output_manifest_and_isolation(tmp_path: Path) -> None:
    from pages_harness import FullPythonRepl

    csv_path = tmp_path / "sales.csv"
    csv_path.write_text("region,amt\nNorth,10\nNorth,25\nSouth,40\n", encoding="utf-8")
    bindings = bind_local_files({"sales": csv_path}, revision="2")

    with FullPythonRepl(bindings, page_id="p_py") as repl:
        rec = repl.execute(
            "import csv, json\n"
            "rows = list(csv.DictReader(open('./data/sales.csv')))\n"
            "print(json.dumps({'total': sum(int(r['amt']) for r in rows)}))\n"
        )
        assert rec["status"] == "done"
        assert rec["runtime"]["kind"] == "full_python"
        assert rec["source_revisions"] == {"sales": "2"}
        stdout = next(o["text"]["inline"] for o in rec["outputs"] if o["output_type"] == "stream")
        assert json.loads(stdout)["total"] == 75

        bad = repl.execute("1 / 0")
        assert bad["status"] == "error"
        assert any(o["output_type"] == "error" for o in bad["outputs"])


@pytest.mark.skipif(
    not _pyodide_available(),
    reason="pyodide npm package not installed; set PYODIDE_MODULE_PATH or npm install pyodide",
)
def test_pyodide_repl_stateful_parquet_and_output_manifest(tmp_path: Path) -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq

    from pages_harness import PyodideRepl

    pq_path = tmp_path / "metrics.parquet"
    pq.write_table(
        pa.table({"dept": ["Ops", "Ops", "Art"], "spend": [120.5, 79.5, 50.0]}),
        pq_path,
    )
    bindings = bind_local_files({"metrics": pq_path}, revision="5")

    with PyodideRepl(bindings, page_id="p_wasm", cache_dir="/tmp/pyodide-cache") as repl:
        r1 = repl.execute(
            "import pandas as pd\n"
            "df = pd.read_parquet('./data/metrics.parquet')\n"
            "ops_total = float(df[df['dept'] == 'Ops']['spend'].sum())\n"
            "print(f'rows={len(df)}')\n"
            "{'sources': list_sources(), 'rows': source_schema('metrics')['rows'], "
            "'ops_total': ops_total}\n"
        )
        assert r1["status"] == "done", r1["outputs"]
        assert r1["runtime"]["kind"] == "pyodide"
        assert r1["source_revisions"] == {"metrics": "5"}
        assert any(
            o["output_type"] == "stream" and "rows=3" in o["text"]["inline"] for o in r1["outputs"]
        )
        assert _json_result(r1) == {"sources": ["metrics"], "rows": 3, "ops_total": 200.0}

        # Persistent namespace across calls + semicolon suppression
        r2 = repl.execute("ops_total + 50.0")
        assert r2["status"] == "done"
        assert r2["execution_count"] == 2
        assert _json_result(r2) == 250.0

        r3 = repl.execute("ops_total + 1;")
        assert r3["status"] == "done"
        assert not any(o["output_type"] == "execute_result" for o in r3["outputs"])

        # Structured error OutputManifest
        bad = repl.execute("1 / 0")
        assert bad["status"] == "error"
        err = next(o for o in bad["outputs"] if o["output_type"] == "error")
        assert err["ename"] == "ZeroDivisionError"


def test_thread_presence_reporter_and_dispatcher_transitions(tmp_path: Path) -> None:
    from pages_harness import (
        MontyRepl,
        PagesToolDispatcher,
        SourceBinding,
        ThreadPresenceReporter,
        activity_for_tool_call,
        sanitize_activity_message,
    )

    # Message sanitization: strips control chars & caps at 100 chars
    assert (
        sanitize_activity_message("  querying\x00\n  metrics_table  ") == "querying metrics_table"
    )
    long_msg = sanitize_activity_message("x" * 140)
    assert long_msg is not None and len(long_msg) == 100 and long_msg.endswith("…")
    assert sanitize_activity_message("   \n\t  ") is None

    # Tool-call state mapping
    assert activity_for_tool_call("run_python", {"code": "sql('SELECT * FROM dept_budgets')"}) == (
        "computing",
        "querying dept_budgets",
    )
    assert activity_for_tool_call("search_records", {"query": "reserve policy"}) == (
        "searching",
        "searching reserve policy",
    )
    assert activity_for_tool_call(
        "manage_page_comment", {"action": "reply", "thread_id": "t1"}
    ) == (
        "typing",
        "writing reply",
    )

    # End-to-end dispatcher + ThreadPresenceReporter lifecycle
    sent: list[dict] = []

    def fake_transport(payload: dict) -> int:
        sent.append(payload)
        return 200

    csv_path = tmp_path / "metrics.csv"
    csv_path.write_text("dept,spend\nOps,100\n", encoding="utf-8")
    bindings = {"metrics": SourceBinding("metrics", csv_path, "text/csv", "1")}

    class StubMCP:
        def call(self, name: str, args: dict) -> tuple[dict, bool, list]:
            return {"ok": True, "tool": name}, False, []

    with MontyRepl(bindings, page_id="pg_1") as repl:
        with ThreadPresenceReporter(
            "http://localhost:9999",
            page_id="pg_1",
            thread_id="thr_1",
            transport=fake_transport,
            heartbeat_s=None,
        ) as presence:
            dispatcher = PagesToolDispatcher(
                mcp=StubMCP(),
                origin="http://localhost:9999",
                project_id="prj_1",
                allowed_pages={"pg_1"},
                repl=repl,
                exposed_mcp_tools=("manage_page_comment",),
                presence=presence,
            )
            dispatcher.dispatch("run_python", {"code": "sql('SELECT SUM(spend) FROM metrics')"})
            dispatcher.dispatch(
                "manage_page_comment",
                {"action": "reply", "page_id": "pg_1", "thread_id": "thr_1", "body": "Done"},
            )

    assert [p["operation"] for p in sent] == ["report_comment_activity"] * len(sent)
    states = [(p["arguments"]["state"], p["arguments"].get("message")) for p in sent]
    assert states == [
        ("thinking", None),
        ("computing", "querying metrics"),
        ("thinking", None),
        ("typing", "writing reply"),
        ("idle", None),
    ]

    # Fail-open on older server returning 404
    calls = 0

    def unsupported_transport(_: dict) -> int:
        nonlocal calls
        calls += 1
        return 404

    rep = ThreadPresenceReporter(
        "http://localhost:9999",
        page_id="pg_1",
        thread_id="thr_2",
        transport=unsupported_transport,
        heartbeat_s=None,
    )
    assert rep.report("thinking") is False
    assert rep.disabled is True
    assert rep.live is False
    assert rep.last_status == 404
    assert rep.report("typing", "writing reply") is False
    assert calls == 1

    # Fail-open disable on 403 (e.g. MCP-only token before server enables /api/tools)
    rep_403 = ThreadPresenceReporter(
        "http://localhost:9999",
        page_id="pg_1",
        thread_id="thr_3",
        transport=lambda _: 403,
        heartbeat_s=None,
    )
    assert rep_403.report("thinking") is False
    assert rep_403.disabled is True
    assert rep_403.live is False
    assert rep_403.last_status == 403

    # 401 triggers refresh_headers once and recovers to live=True
    attempts = 0
    refreshed = 0

    def flaky_401(_: dict) -> int:
        nonlocal attempts
        attempts += 1
        return 401 if attempts == 1 else 200

    def do_refresh() -> dict[str, str]:
        nonlocal refreshed
        refreshed += 1
        return {"Authorization": "Bearer fresh_token"}

    rep_401 = ThreadPresenceReporter(
        "http://localhost:9999",
        page_id="pg_1",
        thread_id="thr_4",
        transport=flaky_401,
        refresh_headers=do_refresh,
        heartbeat_s=None,
    )
    assert rep_401.report("computing", "querying metrics") is True
    assert refreshed == 1
    assert attempts == 2
    assert rep_401.live is True
    assert rep_401.last_status == 200


def test_sql_dataset_loader_sqlite_to_parquet_and_verifier(tmp_path: Path) -> None:
    import sqlite3

    from pages_harness import bind_sql_task, load_sql_tasks_jsonl, verify_sql_answer

    db_path = tmp_path / "mini_bird.sqlite"
    con = sqlite3.connect(db_path)
    try:
        con.execute("CREATE TABLE agencies (code TEXT, name TEXT)")
        con.execute("CREATE TABLE grants (code TEXT, amount REAL)")
        con.executemany("INSERT INTO agencies VALUES (?, ?)", [("001", "North"), ("002", "South")])
        con.executemany(
            "INSERT INTO grants VALUES (?, ?)", [("001", 125.50), ("001", 74.50), ("002", 50.00)]
        )
        con.commit()
    finally:
        con.close()

    manifest = tmp_path / "tasks.jsonl"
    manifest.write_text(
        json.dumps(
            {
                "task_id": "BIRD_SYN_01",
                "dataset": "bird-sql",
                "question": "Total grant amount for agency 001?",
                "sqlite_path": "mini_bird.sqlite",
                "expected_answer": 200.0,
                "verifier_kind": "numeric",
                "tolerance": 0.01,
            }
        )
        + "\n",
        encoding="utf-8",
    )

    tasks = load_sql_tasks_jsonl(manifest)
    assert len(tasks) == 1
    task = tasks[0]
    assert set(task.tables.keys()) == {"agencies", "grants"}
    bindings = bind_sql_task(task)

    with MontyRepl(bindings, page_id="pg_sql") as repl:
        rec = repl.execute(
            '\nsql("SELECT a.name, SUM(g.amount) AS total FROM agencies a '
            "JOIN grants g ON a.code = g.code WHERE a.code = '001' "
            'GROUP BY a.name")\n'
        )
        assert rec["status"] == "done", rec
        rows = _json_result(rec)
        assert rows == [{"name": "North", "total": 200.0}]

    ok, _ = verify_sql_answer("Agency North received $200.00 in total grants.", task)
    assert ok is True
    bad, _ = verify_sql_answer("Agency North received $150.00.", task)
    assert bad is False


def test_monty_opt_in_code_mode_records_isolation(tmp_path: Path) -> None:
    from pages_harness import PagesToolDispatcher, RecordLibrary, build_pageling_tools

    # Build tiny synthetic RecordLibrary + CSV table
    pages_dir = tmp_path / "pages"
    pages_dir.mkdir()
    (tmp_path / "catalog.jsonl").write_text(
        json.dumps(
            {
                "doc_id": "syn-policy-2026",
                "title": "Synthetic Reserve Policy",
                "agency": "TEST",
                "fiscal_year": "2025-26",
                "source_url": "https://example.org/policy.pdf",
                "page_count": 1,
            }
        )
        + "\n",
        encoding="utf-8",
    )
    (pages_dir / "syn-policy-2026.jsonl").write_text(
        json.dumps(
            {"page": 1, "text": "Board policy requires a 10% reserve target for FY 2025-26."}
        )
        + "\n",
        encoding="utf-8",
    )
    csv_path = tmp_path / "balances.csv"
    csv_path.write_text("fund,balance\n01,500\n17,120\n", encoding="utf-8")
    bindings = bind_local_files({"balances": csv_path})
    lib = RecordLibrary(tmp_path)

    # 1. Default MontyRepl (Pinkling clean mode): search_records must NOT be exposed
    with MontyRepl(bindings) as clean_repl:
        err_rec = clean_repl.execute("search_records('reserve')")
        assert err_rec["status"] == "error"
        assert "record_calls" not in err_rec

    # 2. Opt-in Code Mode: search + read + DuckDB SQL in ONE single execute() call
    class StubMCP:
        def call(self, name: str, args: dict) -> tuple[dict, bool, list]:
            return {}, False, []

    with MontyRepl(bindings, record_library=lib) as code_repl:
        dispatcher = PagesToolDispatcher(
            mcp=StubMCP(),
            origin="http://localhost:9999",
            project_id="prj_1",
            allowed_pages={"pg_1"},
            repl=code_repl,
            exposed_mcp_tools=(),
        )
        out_str, is_err, _ = dispatcher.dispatch(
            "run_python",
            {
                "code": (
                    "hits = search_records('reserve target', agency='TEST')\n"
                    "doc = read_record(hits[0]['doc_id'], hits[0]['page'])\n"
                    "tot = sql('SELECT SUM(balance) AS s FROM balances')[0]['s']\n"
                    "{'url': doc['source_url'], 'total': tot, 'has_10pct': '10%' in doc['text']}"
                )
            },
        )
        assert not is_err, out_str
        payload = json.loads(out_str)
        val = extract_json_result(payload)
        assert val == {"url": "https://example.org/policy.pdf", "total": 620, "has_10pct": True}
        assert dispatcher.stats.record_calls == 2

    # 3. build_pageling_tools records_in_monty=True omits separate JSON record tools
    tools_code = build_pageling_tools(
        {}, "http://localhost:9999", include_records=True, records_in_monty=True
    )
    names_code = [t["function"]["name"] for t in tools_code]
    assert "run_python" in names_code
    assert "search_records" not in names_code
    assert "read_record" not in names_code


def test_monty_composable_extensions_injection(tmp_path: Path) -> None:
    from pages_harness import MontyExtension, RecordLibrary, build_pageling_tools, records_extension

    pages_dir = tmp_path / "pages"
    pages_dir.mkdir()
    (tmp_path / "catalog.jsonl").write_text(
        json.dumps(
            {
                "doc_id": "doc1",
                "title": "Policy",
                "agency": "A",
                "fiscal_year": "2025-26",
                "page_count": 1,
            }
        )
        + "\n",
        encoding="utf-8",
    )
    (pages_dir / "doc1.jsonl").write_text(
        json.dumps({"page": 1, "text": "Reserve target is 10%."}) + "\n", encoding="utf-8"
    )
    lib = RecordLibrary(tmp_path)

    custom_ext = MontyExtension(
        name="custom_math",
        functions={"pct_of": lambda amt, rate: round(float(amt) * float(rate), 2)},
        doc="pct_of(amt, rate) computes a percentage.",
        counter_key="math_calls",
    )
    exts = [records_extension(lib), custom_ext]

    with MontyRepl({}, extensions=exts) as repl:
        rec = repl.execute(
            "hits = search_records('Reserve')\n"
            "{'doc': hits[0]['doc_id'], 'reserve': pct_of(1000, 0.10)}"
        )
        assert rec["status"] == "done", rec
        assert _json_result(rec) == {"doc": "doc1", "reserve": 100.0}
        assert rec["record_calls"] == 1
        assert rec["math_calls"] == 1

    tools = build_pageling_tools(
        {}, "http://localhost:9999", include_records=True, monty_extensions=exts
    )
    py_tool = next(t for t in tools if t["function"]["name"] == "run_python")
    assert "pct_of(amt, rate)" in py_tool["function"]["description"]
    assert "search_records(" in py_tool["function"]["description"]
    assert not any(t["function"]["name"] == "search_records" for t in tools)


@pytest.mark.skipif(
    not _pyodide_available(),
    reason="pyodide npm package not installed; set PYODIDE_MODULE_PATH or npm install pyodide",
)
def test_pyodide_repl_monty_extension_parity(tmp_path: Path) -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq

    from pages_harness import (
        MontyExtension,
        PyodideRepl,
        RecordLibrary,
        build_pyodide_tool_schema,
        records_extension,
    )

    pages_dir = tmp_path / "pages"
    pages_dir.mkdir()
    (tmp_path / "catalog.jsonl").write_text(
        json.dumps(
            {
                "doc_id": "py-doc-1",
                "title": "Pyodide Synthetic Policy",
                "agency": "TEST",
                "fiscal_year": "2025-26",
                "source_url": "https://example.org/py-policy.pdf",
                "page_count": 1,
            }
        )
        + "\n",
        encoding="utf-8",
    )
    (pages_dir / "py-doc-1.jsonl").write_text(
        json.dumps({"page": 1, "text": "Reserve cap is 10% for FY 2025-26."}) + "\n",
        encoding="utf-8",
    )
    pq_path = tmp_path / "budgets.parquet"
    pq.write_table(pa.table({"fund": ["01", "17"], "amount": [1000.0, 250.0]}), pq_path)

    lib = RecordLibrary(tmp_path)

    def pct_of(amt: float, rate: float) -> float:
        if rate < 0:
            raise ValueError("negative rate not allowed")
        return round(float(amt) * float(rate), 2)

    custom_ext = MontyExtension(
        name="custom_math",
        functions={"pct_of": pct_of},
        doc="pct_of(amt, rate) computes a percentage.",
        counter_key="math_calls",
    )
    exts = [records_extension(lib), custom_ext]

    schema = build_pyodide_tool_schema(exts)
    assert "pct_of(amt, rate)" in schema["function"]["description"]
    assert "search_records(" in schema["function"]["description"]

    bindings = bind_local_files({"budgets": pq_path})
    with PyodideRepl(bindings, extensions=exts, preload=("numpy", "pandas", "pyarrow")) as repl:
        rec = repl.execute(
            """
import pandas as pd
df = pd.read_parquet("./data/budgets.parquet")
hits = search_records("Reserve cap", agency="TEST")
doc = read_record(hits[0]["doc_id"], hits[0]["page"])
total = float(df["amount"].sum())
{"url": doc["source_url"], "total": total, "ten_pct": pct_of(total, 0.10)}
"""
        )
        assert rec["status"] == "done", rec
        assert _json_result(rec) == {
            "url": "https://example.org/py-policy.pdf",
            "total": 1250.0,
            "ten_pct": 125.0,
        }
        assert rec["record_calls"] == 2
        assert rec["math_calls"] == 1

        # Host exception propagates cleanly without crashing or desyncing the persistent worker
        err_rec = repl.execute("pct_of(100, -0.5)")
        assert err_rec["status"] == "error"
        err_out = next(o for o in err_rec["outputs"] if o["output_type"] == "error")
        assert "negative rate not allowed" in err_out["evalue"]

        # Persistent namespace survives host RPC error
        ok2 = repl.execute("total + 50")
        assert ok2["status"] == "done"
        assert _json_result(ok2) == 1300.0


def test_docs_loop_guard_in_dispatcher() -> None:
    from pages_harness import PagesToolDispatcher

    class StubMCP:
        def call(self, name: str, args: dict) -> tuple[dict, bool, list]:
            return {}, False, []

    fetched = 0

    def fake_docs(origin: str, **_: Any) -> str:
        nonlocal fetched
        fetched += 1
        return f"doc-chunk-{fetched}"

    dispatcher = PagesToolDispatcher(
        mcp=StubMCP(),
        origin="http://localhost:9999",
        project_id="prj_1",
        allowed_pages={"pg_1"},
        max_docs_calls=2,
        docs_fetcher=fake_docs,
    )
    o1, e1, _ = dispatcher.dispatch("read_pages_docs", {})
    o2, e2, _ = dispatcher.dispatch("read_pages_docs", {"url": "/llms/views.txt"})
    o3, e3, _ = dispatcher.dispatch("read_pages_docs", {"url": "/llms/editing.txt"})
    assert (o1, e1) == ("doc-chunk-1", False)
    assert (o2, e2) == ("doc-chunk-2", False)
    assert e3 is True and "limit reached (2/2)" in o3
    assert fetched == 2
    assert dispatcher.stats.docs_calls == 2
    assert dispatcher.stats.tool_errors == 1
