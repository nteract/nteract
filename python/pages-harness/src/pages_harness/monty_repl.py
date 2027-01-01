"""Stateful Monty v1.x REPL wired to Chalkling Page sources.

Emits immutable execution records using nteract's `OutputManifest[]` envelope
(`src/components/isolated/output-manifest.ts`) plus audit fields (`runtime`,
`source`, `inputs`, `source_revisions`, `status`, `created_at`) so local GRPO
rollouts and Pages R2 execution artifacts share one exact schema.
"""

from __future__ import annotations

import ast
import csv
import json
import re
import uuid
from collections.abc import Callable, Sequence
from contextlib import suppress
from dataclasses import dataclass, field
from datetime import date, datetime, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any

import pydantic_monty as pm

MAX_INLINE_CSV_ROWS = 5_000
MAX_STDOUT_CHARS = 16_000
MAX_OUTPUT_READS_PER_CELL = 32

RUN_PYTHON_TOOL_SCHEMA: dict[str, Any] = {
    "type": "function",
    "function": {
        "name": "run_python",
        "description": (
            "Run Python in a fast stateful sandboxed REPL with read-only access to the Page's "
            "attached CSV/Parquet/JSON sources via host functions:\n"
            "- `list_sources()` -> list of attached source_ids\n"
            "- `source_schema(source_id)` -> `{rows, columns, media_type}` metadata "
            "without loading all rows\n"
            "- `load_source(source_id)` -> list of row dicts "
            "(CSV/Parquet, <=5000 rows, strings preserve leading zeros) "
            "or parsed JSON object\n"
            "- `query_source(source_id, column, value, exact=True, limit=200)` -> "
            "host-side filtered rows "
            "for large CSV/Parquet tables (e.g. 106k-row parcel lookups)\n"
            "- `sql(query, limit=1000)` -> run a read-only in-memory DuckDB `SELECT` / `WITH` "
            "query across all "
            "attached CSV/Parquet/JSON-array sources and return `list[dict]`. "
            "Hyphenated source_ids are also "
            "registered with underscores (e.g. `dept-budgets` -> `dept_budgets`). "
            "Prefer `sql()` for joins, "
            "aggregations, percentiles (`MEDIAN`, `PERCENTILE_CONT`), "
            "and window functions in one call.\n"
            "Use this for exact cent-level sums, joins, and sensitivity math. "
            "Variables persist across calls in the same session."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "code": {
                    "type": "string",
                    "description": "Python snippet to execute in the stateful Monty session.",
                },
            },
            "required": ["code"],
        },
    },
}


@dataclass(frozen=True)
class SourceBinding:
    source_id: str
    path: Path
    media_type: str
    source_revision: str = "1"


def _py_scalar(val: Any) -> Any:
    if isinstance(val, (datetime, date)):
        return val.isoformat()
    if isinstance(val, Decimal):
        return float(val)
    if isinstance(val, bytes):
        return val.decode("utf-8", errors="replace")
    return val


def _sql_ident_alias(source_id: str) -> str:
    alias = re.sub(r"[^A-Za-z0-9_]", "_", source_id)
    if alias and alias[0].isdigit():
        alias = f"t_{alias}"
    return alias


def _validate_read_only_sql(query: str) -> str:
    cleaned = query.strip()
    if not cleaned:
        raise ValueError("SQL query must not be empty.")
    # Strip trailing semicolon, reject multi-statement queries
    no_trailing = cleaned.rstrip(";").strip()
    # Remove single-quoted string literals before checking for internal semicolons
    without_strings = re.sub(r"'(?:''|[^'])*'", "''", no_trailing)
    if ";" in without_strings:
        raise ValueError("Only a single SQL statement is allowed.")
    # Strip leading SQL comments to inspect opening keyword
    head = re.sub(r"^(?:\s*--[^\n]*\n|\s*/\*.*?\*/)*\s*", "", without_strings, flags=re.S)
    m = re.match(r"^([A-Za-z]+)", head)
    kw = m.group(1).upper() if m else ""
    if kw not in ("SELECT", "WITH", "DESCRIBE", "SHOW", "SUMMARIZE"):
        raise ValueError(
            "Only read-only SELECT/WITH/DESCRIBE/SHOW/SUMMARIZE queries are permitted "
            f"(got {kw or 'unknown'})."
        )
    return no_trailing


def _json_safe(val: Any) -> Any:
    try:
        json.dumps(val)
        return val
    except (TypeError, ValueError):
        return repr(val)


RUN_PYTHON_WITH_RECORDS_TOOL_SCHEMA: dict[str, Any] = {
    "type": "function",
    "function": {
        "name": "run_python",
        "description": (
            "Execute Python inside the sandboxed stateful Monty REPL "
            "(variables persist across calls) "
            "with BOTH tabular data AND public-records search/retrieval built in. Host functions: "
            "list_sources(), source_schema(source_id), load_source(source_id, limit=2000), "
            "query_source(source_id, where=None, columns=None, limit=200), "
            "sql(query, limit=2000) "
            "(read-only in-memory DuckDB over bound Parquet/CSV/JSON sources), "
            "search_records(query, fiscal_year=None, agency=None, limit=8), "
            "read_record(doc_id, page, max_chars=12000), and list_records(agency=None) "
            "(results include page_count, plus available_pages when page numbers have gaps; "
            "do not request pages past the final page). "
            "Combine search, page reads, and SQL joins in a single Python turn and "
            "print only distilled facts."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "code": {
                    "type": "string",
                    "description": "Python code to execute in the persistent Monty session.",
                },
            },
            "required": ["code"],
        },
    },
}


@dataclass(frozen=True)
class MontyExtension:
    """Composable host-function bundle injected into `MontyRepl` without kwarg sprawl."""

    name: str
    functions: dict[str, Callable[..., Any]]
    doc: str = ""
    counter_key: str | None = None


def build_run_python_tool_schema(extensions: Sequence[MontyExtension] = ()) -> dict[str, Any]:
    """Build the `run_python` OpenAI tool schema with injected extension docs appended."""
    base_desc = str(RUN_PYTHON_TOOL_SCHEMA["function"]["description"])
    extra_docs = [ext.doc.strip() for ext in extensions if ext.doc and ext.doc.strip()]
    desc = f"{base_desc} Extra host functions: {' '.join(extra_docs)}" if extra_docs else base_desc
    return {
        "type": "function",
        "function": {
            "name": "run_python",
            "description": desc,
            "parameters": RUN_PYTHON_TOOL_SCHEMA["function"]["parameters"],
        },
    }


# Monty cannot suspend for a host call in __getitem__. Lower just the common
# Out[1] / Out[n] read to a normal call. Keep the submitted source in history.
# The guest helper preserves normal reads if code binds its own Out variable.
_OUT_HELPER = """
def __pages_read_out(obj, index, history=Out):
    return history(index) if obj is history else obj[index]
"""


def _output_reads(code: str) -> str:
    """Lower simple Out[n] loads. Monty still parses and executes the actual cell."""
    if "Out" not in code or len(code) > 16_384:
        return code
    code = code.removeprefix("\ufeff")
    try:
        tree = ast.parse(code)
    except (SyntaxError, ValueError, RecursionError, UnicodeError):
        return code  # Leave syntax diagnostics to Monty.
    # The AST uses UTF-8 byte offsets. Keep every other byte, including
    # comments, whitespace and string literals, exactly as submitted.
    lines = code.encode().splitlines(keepends=True)
    edits = []
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Subscript)
            and isinstance(node.ctx, ast.Load)
            and isinstance(node.value, ast.Name)
            and node.value.id == "Out"
            and (
                isinstance(node.slice, (ast.Name, ast.Constant))
                or (
                    isinstance(node.slice, ast.UnaryOp)
                    and isinstance(node.slice.op, (ast.USub, ast.UAdd))
                    and isinstance(node.slice.operand, ast.Constant)
                )
            )
            and node.lineno == node.end_lineno
            and node.end_col_offset is not None
        ):
            row = node.lineno - 1
            index = lines[row][node.slice.col_offset : node.slice.end_col_offset]
            edits.append((row, node.col_offset, node.end_col_offset, index))
    for row, start, end, index in sorted(edits, reverse=True):
        lines[row] = (
            lines[row][:start] + b"__pages_read_out(Out, " + index + b")" + lines[row][end:]
        )
    return b"".join(lines).decode()


@dataclass
class MontyRepl:
    sources: dict[str, SourceBinding]
    page_id: str = "local"
    extensions: Sequence[MontyExtension] = field(default_factory=tuple)
    record_library: Any = None
    history: list[dict[str, Any]] = field(default_factory=list)
    enable_output_reuse: bool = field(default=False, kw_only=True)
    _session_start: int = field(default=0, init=False, repr=False)
    _pool: Any = field(default=None, init=False, repr=False)
    _session: Any = field(default=None, init=False, repr=False)
    _csv_cache: dict[str, list[dict[str, str]]] = field(
        default_factory=dict, init=False, repr=False
    )
    _json_cache: dict[str, Any] = field(default_factory=dict, init=False, repr=False)
    _duck_con: Any = field(default=None, init=False, repr=False)
    _duck_tables: dict[str, SourceBinding] = field(default_factory=dict, init=False, repr=False)

    def __enter__(self) -> MontyRepl:
        # A new checkout must not be able to read records from a previous session.
        self._session_start = len(self.history)
        self._pool = pm.Monty()
        self._pool.__enter__()
        self._session = self._pool.checkout()
        self._session.__enter__()
        if self.enable_output_reuse:
            try:
                # Capture Monty's external-function identity, never result values.
                self._session.feed_run(
                    _OUT_HELPER, external_lookup={"Out": lambda n: None}, skip_type_check=True
                )
            except BaseException:
                self.__exit__(None, None, None)
                raise
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if self._duck_con is not None:
            with suppress(Exception):
                self._duck_con.close()
            self._duck_con = None
            self._duck_tables.clear()
        if self._session is not None:
            self._session.__exit__(exc_type, exc, tb)
            self._session = None
        if self._pool is not None:
            self._pool.__exit__(exc_type, exc, tb)
            self._pool = None

    def _get_binding(self, source_id: str) -> SourceBinding:
        if source_id not in self.sources:
            raise KeyError(f"Unknown source_id {source_id!r}. Available: {sorted(self.sources)}")
        return self.sources[source_id]

    def _is_csv(self, b: SourceBinding) -> bool:
        return b.media_type == "text/csv" or b.path.suffix.lower() == ".csv"

    def _is_parquet(self, b: SourceBinding) -> bool:
        return (
            b.media_type == "application/vnd.apache.parquet" or b.path.suffix.lower() == ".parquet"
        )

    def _read_table_rows(self, binding: SourceBinding) -> list[dict[str, Any]]:
        if binding.source_id not in self._csv_cache:
            if self._is_parquet(binding):
                import pyarrow.parquet as pq  # noqa: PLC0415

                tbl = pq.read_table(binding.path)
                self._csv_cache[binding.source_id] = [
                    {k: _py_scalar(v) for k, v in row.items()} for row in tbl.to_pylist()
                ]
            else:
                with binding.path.open("r", encoding="utf-8", newline="") as f:
                    self._csv_cache[binding.source_id] = list(csv.DictReader(f))
        return self._csv_cache[binding.source_id]

    def _read_json_obj(self, binding: SourceBinding) -> Any:
        if binding.source_id not in self._json_cache:
            self._json_cache[binding.source_id] = json.loads(
                binding.path.read_text(encoding="utf-8")
            )
        return self._json_cache[binding.source_id]

    def _ensure_duckdb(self) -> Any:
        if self._duck_con is not None:
            return self._duck_con
        import duckdb  # noqa: PLC0415
        import pyarrow as pa  # noqa: PLC0415
        import pyarrow.csv as pacsv  # noqa: PLC0415
        import pyarrow.parquet as pq  # noqa: PLC0415

        # Pre-load tables on the host before opening the locked-down in-memory DuckDB connection
        loaded: list[tuple[SourceBinding, pa.Table]] = []
        for b in self.sources.values():
            if self._is_parquet(b):
                loaded.append((b, pq.read_table(b.path)))
            elif self._is_csv(b):
                loaded.append((b, pacsv.read_csv(b.path)))
            else:
                obj = self._read_json_obj(b)
                if isinstance(obj, list) and obj and all(isinstance(x, dict) for x in obj):
                    loaded.append((b, pa.Table.from_pylist(obj)))

        con = duckdb.connect(":memory:", config={"enable_external_access": "false"})
        for b, tbl in loaded:
            con.register(b.source_id, tbl)
            self._duck_tables[b.source_id] = b
            alias = _sql_ident_alias(b.source_id)
            if alias and alias != b.source_id and alias not in self._duck_tables:
                con.register(alias, tbl)
                self._duck_tables[alias] = b
        self._duck_con = con
        return con

    def execute(self, code: str, *, inputs: dict[str, Any] | None = None) -> dict[str, Any]:
        if self._session is None:
            raise RuntimeError("MontyRepl must be used inside a `with MontyRepl(...)` block.")

        touched: dict[str, str] = {}
        reused: set[int] = set()
        output_reads = 0

        def out(n: int) -> Any:
            """Return a prior inline result through Monty's host/guest value boundary."""
            nonlocal output_reads
            if type(n) is not int or not self._session_start < n <= len(self.history):
                raise ValueError("Use Out[n] with an earlier execution number in this session.")
            record = self.history[n - 1]
            if record.get("execution_count") != n:
                raise ValueError(f"Missing execution {n} in this session.")
            if record["status"] == "error":
                raise ValueError(f"Execution {n} failed and has no reusable result.")
            for output in record["outputs"]:
                if output["output_type"] == "execute_result":
                    if not record.get("output_reuse"):
                        raise ValueError(f"Execution {n} has no reusable JSON value.")
                    # Each successful host lookup marshals a fresh copy, even
                    # when a loop requests only one row from the same table.
                    if output_reads >= MAX_OUTPUT_READS_PER_CELL:
                        raise ValueError(
                            f"Limit of {MAX_OUTPUT_READS_PER_CELL} output reads per cell. "
                            f"Bind rows = Out[{n}] once before the loop."
                        )
                    output_reads += 1
                    reused.add(n)
                    touched.update(record["source_revisions"])
                    return output["data"]["application/json"]["inline"]
            raise ValueError(f"Execution {n} returned no value. End the cell with an expression.")

        def list_sources() -> list[str]:
            return sorted(self.sources)

        def source_schema(source_id: str) -> dict[str, Any]:
            b = self._get_binding(source_id)
            touched[b.source_id] = b.source_revision
            if self._is_parquet(b):
                import pyarrow.parquet as pq  # noqa: PLC0415

                pf = pq.ParquetFile(b.path)
                return {
                    "source_id": b.source_id,
                    "media_type": b.media_type,
                    "rows": pf.metadata.num_rows,
                    "columns": list(pf.schema_arrow.names),
                }
            if self._is_csv(b):
                rows = self._read_table_rows(b)
                cols = list(rows[0].keys()) if rows else []
                return {
                    "source_id": b.source_id,
                    "media_type": b.media_type,
                    "rows": len(rows),
                    "columns": cols,
                }
            obj = self._read_json_obj(b)
            return {
                "source_id": b.source_id,
                "media_type": b.media_type,
                "type": type(obj).__name__,
                "len": len(obj) if isinstance(obj, (dict, list)) else None,
            }

        def load_source(source_id: str) -> Any:
            b = self._get_binding(source_id)
            touched[b.source_id] = b.source_revision
            if self._is_csv(b) or self._is_parquet(b):
                rows = self._read_table_rows(b)
                if len(rows) > MAX_INLINE_CSV_ROWS:
                    raise ValueError(
                        f"Source {source_id!r} has {len(rows)} rows (> {MAX_INLINE_CSV_ROWS}). "
                        "Use query_source(source_id, column, value) to filter on the host."
                    )
                return rows
            return self._read_json_obj(b)

        def query_source(
            source_id: str,
            column: str,
            value: str,
            exact: bool = True,
            limit: int = 200,
        ) -> list[dict[str, Any]]:
            b = self._get_binding(source_id)
            touched[b.source_id] = b.source_revision
            rows = self._read_table_rows(b)
            needle = str(value).lower()
            out: list[dict[str, Any]] = []
            for r in rows:
                cell = str(r.get(column, ""))
                matched = (cell.lower() == needle) if exact else (needle in cell.lower())
                if matched:
                    out.append(r)
                    if len(out) >= max(1, min(limit, 1000)):
                        break
            return out

        def sql(query: str, limit: int = 1000) -> list[dict[str, Any]]:
            stmt = _validate_read_only_sql(query)
            con = self._ensure_duckdb()
            q_lower = stmt.lower()
            matched_any = False
            for tname, b in self._duck_tables.items():
                if tname.lower() in q_lower:
                    touched[b.source_id] = b.source_revision
                    matched_any = True
            if not matched_any:
                for b in self.sources.values():
                    touched[b.source_id] = b.source_revision

            rel = con.execute(stmt)
            cols = [d[0] for d in (rel.description or [])]
            cap = max(1, min(int(limit), MAX_INLINE_CSV_ROWS))
            fetched = rel.fetchmany(cap)
            return [{c: _py_scalar(v) for c, v in zip(cols, row, strict=True)} for row in fetched]

        stdout_col = pm.CollectString()
        result: Any = None
        raw_res: Any = None
        err_name: str | None = None
        err_val: str | None = None
        counters: dict[str, int] = {}

        ext_lookup: dict[str, Any] = {
            "list_sources": list_sources,
            "source_schema": source_schema,
            "load_source": load_source,
            "query_source": query_source,
            "sql": sql,
        }
        if self.enable_output_reuse:
            ext_lookup["out"] = ext_lookup["Out"] = out
        active_extensions: list[MontyExtension] = list(self.extensions)
        if self.record_library is not None and not any(
            e.name == "records" for e in active_extensions
        ):
            from pages_harness.records import records_extension  # noqa: PLC0415

            active_extensions.append(records_extension(self.record_library))

        for ext in active_extensions:
            ckey = ext.counter_key
            if ckey:
                counters.setdefault(ckey, 0)
            for fname, fn in ext.functions.items():
                if fname in ext_lookup:
                    raise ValueError(
                        f"MontyExtension {ext.name!r} collides with existing "
                        f"host function {fname!r}"
                    )
                if ckey:

                    def _counted(
                        *f_args: Any, _fn: Callable[..., Any] = fn, _ck: str = ckey, **f_kwargs: Any
                    ) -> Any:
                        counters[_ck] += 1
                        return _fn(*f_args, **f_kwargs)

                    ext_lookup[fname] = _counted
                else:
                    ext_lookup[fname] = fn

        try:
            raw_res = self._session.feed_run(
                _output_reads(code) if self.enable_output_reuse else code,
                inputs=inputs,
                external_lookup=ext_lookup,
                print_callback=stdout_col,
                skip_type_check=True,
            )
            result = _json_safe(raw_res)
        except Exception as exc:  # noqa: BLE001
            err_name = type(exc).__name__
            err_val = str(exc)

        stdout_text = stdout_col.output
        if len(stdout_text) > MAX_STDOUT_CHARS:
            stdout_text = stdout_text[:MAX_STDOUT_CHARS] + "\n...[truncated]"

        exec_count = len(self.history) + 1
        outputs: list[dict[str, Any]] = []
        if stdout_text:
            outputs.append(
                {
                    "output_id": f"out_{uuid.uuid4().hex[:12]}",
                    "output_type": "stream",
                    "name": "stdout",
                    "text": {"inline": stdout_text},
                }
            )
        if err_name is not None:
            outputs.append(
                {
                    "output_id": f"out_{uuid.uuid4().hex[:12]}",
                    "output_type": "error",
                    "ename": err_name,
                    "evalue": err_val or "",
                    "traceback": {"inline": json.dumps([f"{err_name}: {err_val}"])},
                }
            )
        elif result is not None:
            outputs.append(
                {
                    "output_id": f"out_{uuid.uuid4().hex[:12]}",
                    "output_type": "execute_result",
                    "execution_count": exec_count,
                    "data": {
                        "application/json": {"inline": result},
                        "text/plain": {"inline": repr(result)},
                    },
                }
            )

        record: dict[str, Any] = {
            "execution_id": f"exec_{uuid.uuid4().hex[:16]}",
            "execution_count": exec_count,
            "runtime": f"monty-{pm.__version__}",
            "code": code,
            "inputs": inputs or {},
            "source_revisions": touched,
            "status": "error" if err_name is not None else "done",
            "created_at": datetime.now(timezone.utc).isoformat(),
            "outputs": outputs,
        }
        if self.enable_output_reuse:
            # Do not offer the repr fallback as if it were the original value.
            if err_name is None and result is not None and result is raw_res:
                record["output_reuse"] = True
            if reused:
                record["reused_outputs"] = sorted(reused)
        for ckey, count in counters.items():
            record[ckey] = count
        self.history.append(record)
        return record
