"""One adapter per Pages table design, so `table_eval` can seed, read and edit any of them.

An adapter only prepares and checks a trial. The model never sees it: the model gets the
build's own MCP tools and the neutral `where` sentence. Keep advice out of `where`, or the
designs stop being comparable.
"""

from __future__ import annotations

import csv
import io
import time
import uuid
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any, Protocol

from pages_harness.table_tasks import COLUMNS, Row


class PagesToolError(RuntimeError):
    """A tool call made by the harness itself was refused.

    `busy` means the host did not get to it.
    """

    def __init__(self, message: str, *, busy: bool = False) -> None:
        super().__init__(message)
        self.busy = busy


class PagesTools:
    """Calls Pages tools for an adapter and raises on a refusal."""

    def __init__(
        self, mcp: Any, project_id: str, *, sleep: Callable[[float], None] = time.sleep
    ) -> None:
        self.mcp = mcp
        self.project_id = project_id
        self._sleep = sleep
        # Scoped to this evaluation, never to the shared adapter singleton.
        self.live_ids: dict[str, str] = {}

    def call(self, name: str, args: dict[str, Any], *, attempts: int = 5) -> dict[str, Any]:
        """Call `name`.

        A busy host says how long to wait; the repeat has the same nonce, so it cannot apply twice.
        """
        for attempt in range(attempts):
            payload, is_error, _ = self.mcp.call(name, args)
            if not is_error and isinstance(payload, dict):
                return payload
            wait_ms = payload.get("retry_after_ms") if isinstance(payload, dict) else None
            busy = isinstance(wait_ms, (int, float))
            if not busy or attempt == attempts - 1:
                raise PagesToolError(f"{name}: {str(payload)[:600]}", busy=busy)
            self._sleep(wait_ms / 1000 * 2**attempt)
        raise AssertionError("unreachable")

    def write(self, name: str, args: dict[str, Any]) -> dict[str, Any]:
        return self.call(name, {**args, "nonce": uuid.uuid4().hex})

    def create_page(self, title: str, markdown: str) -> str:
        made = self.write(
            "create_page", {"title": title, "markdown": markdown, "project_id": self.project_id}
        )
        return str(made["page_id"])

    def edit_page(self, page_id: str, *operations: dict[str, Any]) -> dict[str, Any]:
        """Edit at the Page's current revision, reading it again if another writer got in first."""
        for attempt in range(4):
            revision = self.call("read_page", {"page_id": page_id, "include_content": False})[
                "revision"
            ]
            try:
                return self.write(
                    "edit_page",
                    {"page_id": page_id, "revision": revision, "operations": [*operations]},
                )
            except PagesToolError as error:
                if "stale_revision" not in str(error) or attempt == 3:
                    raise
        raise AssertionError("unreachable")


@dataclass(frozen=True)
class SeededTable:
    page_id: str
    where: str


class TableAdapter(Protocol):
    name: str
    summary: str

    def setup(self, tools: PagesTools, title: str, prose: str, rows: Sequence[Row]) -> SeededTable:
        """Create a Page holding `prose` and one table of `rows`."""
        ...

    def rows(self, tools: PagesTools, page_id: str) -> list[Row]:
        """Return the whole stored table, keyed by `COLUMNS` ids plus `id`."""
        ...

    def patch(self, tools: PagesTools, page_id: str, row_id: str, cells: Row) -> None:
        """Change some cells of one row, as another writer would."""
        ...


def _filled(row: Row) -> Row:
    return {key: value for key, value in row.items() if value is not None}


class TableDocumentAdapter:
    """A table in its own document, written by browsers and by `write_table`."""

    name = "table-document"
    summary = "table document written by browsers and write_table (nteract/nteract#5877)"
    table_id = "tracker"

    def setup(self, tools: PagesTools, title: str, prose: str, rows: Sequence[Row]) -> SeededTable:
        page_id = tools.create_page(title, prose)
        tools.write(
            "write_table",
            {
                "page_id": page_id,
                "table_id": self.table_id,
                "title": "Tracked posts",
                "columns": list(COLUMNS),
                "rows": list(rows),
            },
        )
        tools.edit_page(
            page_id,
            {"op": "insert_node", "type": "live-table", "attrs": {"table_id": self.table_id}},
        )
        return SeededTable(
            page_id,
            f'The Page is "{title}" (page_id {page_id}). Its table is titled "Tracked posts".',
        )

    def rows(self, tools: PagesTools, page_id: str) -> list[Row]:
        rows: list[Row] = []
        offset: int | None = 0
        while offset is not None:
            read = tools.call(
                "query_table",
                {"page_id": page_id, "table_id": self.table_id, "limit": 500, "offset": offset},
            )
            rows.extend(read["rows"])
            offset = read.get("next_offset")
        return rows

    def patch(self, tools: PagesTools, page_id: str, row_id: str, cells: Row) -> None:
        tools.write(
            "write_table",
            {"page_id": page_id, "table_id": self.table_id, "rows": [{"id": row_id, **cells}]},
        )


class HostTableAdapter:
    """A table in its own document that only the Page host writes, through `edit_table`."""

    name = "host-table"
    summary = "table document written by the Page host through edit_table (nteract/nteract#5874)"
    table_id = "posts"

    def setup(self, tools: PagesTools, title: str, prose: str, rows: Sequence[Row]) -> SeededTable:
        page_id = tools.create_page(title, prose)
        tools.write(
            "edit_table",
            {
                "page_id": page_id,
                "table_id": self.table_id,
                "title": "Posts",
                "columns": [
                    {"column_id": c["id"], "name": c["name"], "type": c["type"]} for c in COLUMNS
                ],
                "upsert_rows": [
                    {
                        "row_id": row["id"],
                        "cells": {k: v for k, v in _filled(row).items() if k != "id"},
                    }
                    for row in rows
                ],
            },
        )
        tools.edit_page(
            page_id,
            {"op": "insert_node", "type": "live-table", "attrs": {"table_id": self.table_id}},
        )
        return SeededTable(
            page_id, f'The Page {page_id} holds a live table with the table_id "{self.table_id}".'
        )

    def rows(self, tools: PagesTools, page_id: str) -> list[Row]:
        rows: list[Row] = []
        offset: int | None = 0
        while offset is not None:
            read = tools.call(
                "read_table",
                {"page_id": page_id, "table_id": self.table_id, "limit": 1000, "offset": offset},
            )
            rows.extend({"id": row["row_id"], **row["cells"]} for row in read["rows"])
            offset = read.get("next_offset")
        return rows

    def patch(self, tools: PagesTools, page_id: str, row_id: str, cells: Row) -> None:
        tools.write(
            "edit_table",
            {
                "page_id": page_id,
                "table_id": self.table_id,
                "patch_rows": [{"row_id": row_id, "cells": cells}],
            },
        )


class LiveTableAdapter:
    """Live tables in shipped Pages. The server allocates the ID, the Page binds to it."""

    name = "live-table"
    summary = "Live Table via edit_table and a dataframe binding (nteract/nteract#5905)"

    def setup(self, tools: PagesTools, title: str, prose: str, rows: Sequence[Row]) -> SeededTable:
        page_id = tools.create_page(title, prose)
        made = tools.write(
            "edit_table",
            {
                "page_id": page_id,
                "title": "Posts",
                "columns": [
                    {"column_id": c["id"], "name": c["name"], "type": c["type"]} for c in COLUMNS
                ],
                "upsert_rows": [
                    {
                        "row_id": row["id"],
                        "cells": {k: v for k, v in _filled(row).items() if k != "id"},
                    }
                    for row in rows
                ],
            },
        )
        table_id = made["table_id"]
        tools.edit_page(
            page_id,
            {
                "op": "insert_node",
                "type": "dataframe",
                "attrs": {"binding": {"source_id": table_id}},
            },
        )
        tools.live_ids[page_id] = table_id
        return SeededTable(
            page_id, f'The Page {page_id} holds a live table with the table_id "{table_id}".'
        )

    def rows(self, tools: PagesTools, page_id: str) -> list[Row]:
        table_id = tools.live_ids[page_id]
        # A table can outlive its block. A detached or substituted table is not a successful edit.
        page = tools.call("read_page", {"page_id": page_id, "comments": "none"})
        entries = page.get("nodes") or (page.get("outline") or {}).get("entries") or []
        frames = [e for e in entries if e["type"] == "dataframe"]
        if len(frames) != 1 or frames[0]["attrs"]["binding"].get("source_id") != table_id:
            raise PagesToolError("The Page no longer shows the original table exactly once")
        rows: list[Row] = []
        offset = 0
        while True:
            batch = tools.call("read_table", {"table_id": table_id, "limit": 250, "offset": offset})
            columns = [(c["column_id"], c["name"], c["type"]) for c in batch["columns"]]
            if columns != [(c["id"], c["name"], c["type"]) for c in COLUMNS]:
                raise PagesToolError("The original column definitions changed")
            rows.extend({**row["cells"], "id": row["row_id"]} for row in batch["rows"])
            following = batch.get("next_offset")
            if following is None:
                return rows
            if following <= offset:
                raise RuntimeError("read_table did not advance")
            offset = following

    def patch(self, tools: PagesTools, page_id: str, row_id: str, cells: Row) -> None:
        tools.write(
            "edit_table",
            {
                "table_id": tools.live_ids[page_id],
                "patch_rows": [{"row_id": row_id, "cells": cells}],
            },
        )


class KeyedInlineAdapter:
    """A table in the Page body whose rows are addressed by a key column."""

    name = "keyed-inline"
    summary = "inline Page table with a key column (nteract/nteract#5876)"
    key = "ID"
    chunk = 200

    def setup(self, tools: PagesTools, title: str, prose: str, rows: Sequence[Row]) -> SeededTable:
        names = [self.key, *(c["name"] for c in COLUMNS)]
        header = f"| {' | '.join(names)} |\n|{' --- |' * len(names)}"
        page_id = tools.create_page(title, f"{prose}\n\n{header}")
        outline = tools.call(
            "read_page", {"page_id": page_id, "include_content": False, "outline": "nodes"}
        )
        node_id = next(
            entry["node_id"] for entry in outline["outline"]["entries"] if entry["type"] == "table"
        )
        for at in range(0, len(rows), self.chunk):
            operation: dict[str, Any] = {
                "op": "upsert_rows",
                "node_id": node_id,
                "rows": [self._named(row) for row in rows[at : at + self.chunk]],
            }
            if at == 0:
                operation["key"] = self.key
            tools.edit_page(page_id, operation)
        return SeededTable(
            page_id,
            f'The Page "{title}" (page_id {page_id}) holds a table under the heading "Tracker".',
        )

    def _named(self, row: Row) -> Row:
        names = {"id": self.key, **{c["id"]: c["name"] for c in COLUMNS}}
        return {names[key]: value for key, value in _filled(row).items()}

    def rows(self, tools: PagesTools, page_id: str) -> list[Row]:
        rows: list[Row] = []
        offset: int | None = 0
        while offset is not None:
            table = tools.call(
                "read_page", {"page_id": page_id, "rows": {"offset": offset, "limit": 200}}
            )["table"]
            for row in table["rows"]:
                rows.append(
                    {
                        "id": self._text(row.get(self.key)),
                        **{c["id"]: self._text(row.get(c["name"])) for c in COLUMNS},
                    }
                )
            offset = table.get("next_offset")
        return rows

    @staticmethod
    def _text(value: Any) -> Any:
        return value.get("md") if isinstance(value, dict) else value

    def patch(self, tools: PagesTools, page_id: str, row_id: str, cells: Row) -> None:
        node_id = tools.call("read_page", {"page_id": page_id, "rows": {"limit": 1}})["table"][
            "node_id"
        ]
        tools.edit_page(
            page_id,
            {
                "op": "patch_rows",
                "node_id": node_id,
                "rows": [self._named({"id": row_id, **cells})],
            },
        )


class KeyedSourceAdapter:
    """A named CSV source with a key column, shown through a dataframe node."""

    name = "keyed-source"
    summary = "named source with a key column (nteract/nteract#5875)"
    source_id = "posts"

    def setup(self, tools: PagesTools, title: str, prose: str, rows: Sequence[Row]) -> SeededTable:
        page_id = tools.create_page(title, prose)
        text = io.StringIO()
        writer = csv.DictWriter(text, ["id", *(c["id"] for c in COLUMNS)], lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)
        tools.edit_page(
            page_id,
            {
                "op": "set_source",
                "source_id": self.source_id,
                "name": "Posts",
                "text": text.getvalue().removesuffix("\n"),
                "media_type": "text/csv",
                "key": "id",
            },
        )
        tools.edit_page(
            page_id,
            {
                "op": "insert_node",
                "type": "dataframe",
                "attrs": {"binding": {"source_id": self.source_id}, "media_type": "text/csv"},
            },
        )
        return SeededTable(
            page_id,
            f'The Page with page_id {page_id}, titled "{title}", has a table named "Posts".',
        )

    def rows(self, tools: PagesTools, page_id: str) -> list[Row]:
        rows: list[Row] = []
        after: str | None = None
        while True:
            window: dict[str, Any] = {"limit": 1000}
            if after:
                window["after"] = after
            source = tools.call(
                "read_page", {"page_id": page_id, "source_id": self.source_id, "rows": window}
            )["source"]
            rows.extend(source["rows"])
            after = source.get("next_after")
            if not after:
                return rows

    def patch(self, tools: PagesTools, page_id: str, row_id: str, cells: Row) -> None:
        tools.edit_page(
            page_id,
            {"op": "patch_rows", "source_id": self.source_id, "rows": [{"id": row_id, **cells}]},
        )


TABLE_ADAPTERS: dict[str, TableAdapter] = {
    adapter.name: adapter
    for adapter in (
        TableDocumentAdapter(),
        HostTableAdapter(),
        KeyedInlineAdapter(),
        KeyedSourceAdapter(),
        LiveTableAdapter(),
    )
}
