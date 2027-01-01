"""Generic real-world SQL / Parquet benchmark loader for Pages harnesses.

Supports standardized multi-table analytical tasks from BIRD-SQL, Spider 2.0,
DABStep, or custom Parquet/CSV/SQLite corpora. Converts `.sqlite` databases to
typed `.parquet` tables so every task runs identically in both `MontyRepl`
(DuckDB `sql()`) and `PyodideRepl` (`pandas` / `pyarrow`).
"""

from __future__ import annotations

import json
import re
import sqlite3
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq

from pages_harness.mcp_sources import bind_local_files
from pages_harness.monty_repl import SourceBinding

_NUM_RE = re.compile(r"[-+]?\$?\d[\d,]*(?:\.\d+)?%?")


@dataclass(frozen=True)
class SqlBenchTask:
    task_id: str
    dataset: str  # e.g. "bird-sql" | "spider2" | "dabstep" | "custom"
    question: str
    tables: dict[str, Path]  # logical table name -> local .parquet or .csv path
    expected_answer: str | float | list[str]
    verifier_kind: str = "numeric"  # "numeric" | "exact" | "substring" | "row_set"
    tolerance: float = 0.01
    metadata: dict[str, Any] = field(default_factory=dict)


def _safe_table_id(name: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9_]+", "_", name.strip()).strip("_").lower()
    return cleaned or "table"


def export_sqlite_to_parquet(sqlite_path: str | Path, out_dir: str | Path) -> dict[str, Path]:
    """Export all user tables from a SQLite DB (e.g. BIRD-SQL / Spider 2.0) to Parquet files."""
    src = Path(sqlite_path)
    dst_dir = Path(out_dir)
    dst_dir.mkdir(parents=True, exist_ok=True)
    exported: dict[str, Path] = {}

    con = sqlite3.connect(f"file:{src}?mode=ro", uri=True)
    try:
        cur = con.cursor()
        tables = [
            row[0]
            for row in cur.execute(
                "SELECT name FROM sqlite_master "
                "WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
            ).fetchall()
        ]
        for tname in tables:
            quoted = '"' + tname.replace('"', '""') + '"'
            rows = cur.execute(f"SELECT * FROM {quoted}").fetchall()
            cols = [desc[0] for desc in (cur.description or [])]
            if not cols:
                continue
            col_data: dict[str, list[Any]] = {c: [] for c in cols}
            for row in rows:
                for c, val in zip(cols, row, strict=True):
                    col_data[c].append(val)
            arrays: list[pa.Array] = []
            for c in cols:
                vals = col_data[c]
                try:
                    arrays.append(pa.array(vals))
                except (pa.ArrowInvalid, pa.ArrowTypeError):
                    arrays.append(
                        pa.array([None if v is None else str(v) for v in vals], type=pa.string())
                    )
            pa_table = pa.Table.from_arrays(arrays, names=cols)
            tid = _safe_table_id(tname)
            out_path = dst_dir / f"{tid}.parquet"
            pq.write_table(pa_table, out_path, compression="zstd")
            exported[tid] = out_path
    finally:
        con.close()
    return exported


def load_sql_tasks_jsonl(
    manifest_path: str | Path,
    *,
    data_root: str | Path | None = None,
) -> list[SqlBenchTask]:
    """Load standardized SQL/Parquet benchmark tasks from a JSONL manifest.

    Each JSONL row has:
      - `task_id` (str), `dataset` (str), `question` (str)
      - `tables` (dict[table_name -> rel_or_abs_path]) OR `sqlite_path`
        (+ optional `parquet_cache_dir`)
      - `expected_answer` (str | float | list[str])
      - optional `verifier_kind` ("numeric" | "exact" | "substring" | "row_set"),
        `tolerance` (float), `metadata` (dict)
    """
    mpath = Path(manifest_path)
    root = Path(data_root) if data_root is not None else mpath.parent
    tasks: list[SqlBenchTask] = []

    for line in mpath.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        tables: dict[str, Path] = {}
        if row.get("tables"):
            for tname, rel in row["tables"].items():
                p = Path(rel)
                tables[str(tname)] = p if p.is_absolute() else (root / p)
        elif row.get("sqlite_path"):
            sp = Path(row["sqlite_path"])
            sp = sp if sp.is_absolute() else (root / sp)
            cache = Path(row.get("parquet_cache_dir") or (sp.parent / f"{sp.stem}_parquet"))
            cache = cache if cache.is_absolute() else (root / cache)
            tables = export_sqlite_to_parquet(sp, cache)

        tasks.append(
            SqlBenchTask(
                task_id=str(row["task_id"]),
                dataset=str(row.get("dataset") or "custom"),
                question=str(row["question"]),
                tables=tables,
                expected_answer=row["expected_answer"],
                verifier_kind=str(row.get("verifier_kind") or "numeric"),
                tolerance=float(row.get("tolerance", 0.01)),
                metadata=dict(row.get("metadata") or {}),
            )
        )
    return tasks


def bind_sql_task(task: SqlBenchTask, *, revision: str = "1") -> dict[str, SourceBinding]:
    """Bind all tables of a `SqlBenchTask` for `MontyRepl` (`sql()`) or `PyodideRepl`."""
    return bind_local_files(task.tables, revision=revision)


def _extract_numbers(text: str) -> list[float]:
    nums: list[float] = []
    for raw in _NUM_RE.findall(text):
        cleaned = raw.replace("$", "").replace(",", "").replace("%", "")
        try:
            nums.append(float(cleaned))
        except ValueError:
            continue
    return nums


def verify_sql_answer(response_text: str, task: SqlBenchTask) -> tuple[bool, str]:
    """Deterministically verify an agent's final response against a `SqlBenchTask`."""
    text = (response_text or "").strip()
    if not text:
        return False, "empty response"

    kind = task.verifier_kind.lower()
    if kind == "numeric":
        if isinstance(task.expected_answer, list):
            return False, "numeric verifier requires scalar expected_answer"
        target = float(task.expected_answer)
        found = _extract_numbers(text)
        for val in found:
            if abs(val - target) <= task.tolerance:
                return True, f"matched {val} within +/-{task.tolerance} of {target}"
        return False, f"expected numeric {target} (+/-{task.tolerance}); found {found[:8]}"

    if kind == "exact":
        exp = str(task.expected_answer).strip().lower()
        ok = text.lower() == exp
        return ok, "exact match" if ok else f"expected exact {exp!r}"

    if kind == "substring":
        exp = str(task.expected_answer).strip()
        ok = exp.lower() in text.lower()
        return ok, f"found {exp!r}" if ok else f"missing expected substring {exp!r}"

    if kind == "row_set":
        expected_items = (
            [str(x) for x in task.expected_answer]
            if isinstance(task.expected_answer, list)
            else [str(task.expected_answer)]
        )
        low = text.lower()
        missing = [item for item in expected_items if item.lower() not in low]
        return (
            not missing,
            "matched all expected row values" if not missing else f"missing values: {missing}",
        )

    return False, f"unknown verifier_kind {task.verifier_kind!r}"
