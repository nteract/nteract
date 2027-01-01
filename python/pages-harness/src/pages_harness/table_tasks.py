"""Table-editing tasks and cell-by-cell scoring for `table_eval`.

Each task seeds one table, gives the model one request, and states the rows the table
must hold afterwards. Nothing here depends on how a Pages build stores its tables.
"""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import Any

Row = dict[str, Any]

# A row's `id` is its key. It is not listed as a column.
COLUMNS: tuple[dict[str, str], ...] = (
    {"id": "title", "name": "Title", "type": "text"},
    {"id": "url", "name": "URL", "type": "url"},
    {"id": "author", "name": "Author", "type": "text"},
    {"id": "verdict", "name": "Verdict", "type": "tag"},
    {"id": "likes", "name": "Likes", "type": "number"},
    {"id": "first_seen", "name": "First seen", "type": "date"},
    {"id": "notes", "name": "Notes", "type": "text"},
)
SENTINEL = "the heron keeps the ledger"
PROSE = (
    f"Tracked posts about small-model fine-tuning. Sentinel paragraph: {SENTINEL}.\n\n## Tracker"
)

_TOPICS = (
    "LoRA on a laptop",
    "Eval harness notes",
    "GRPO reward trick",
    "Quantised serving",
    "Dataset cleanup",
)


def post(n: int, **extra: Any) -> Row:
    """Row `n` of the fixture. The same `n` always gives the same row."""
    return {
        "id": f"x:19000{n:04d}",
        "title": f"Post {n}: {_TOPICS[n % 5]}",
        "url": f"https://x.com/user{n % 17}/status/19000{n:04d}",
        "author": f"user{n % 17}",
        "verdict": "serious" if n % 3 else "slop",
        "likes": (n * 37) % 500,
        "first_seen": f"2026-12-{1 + n % 24:02d}",
        "notes": f"Note {n}" if n % 4 else None,
        **extra,
    }


def _filled(row: Row) -> Row:
    return {key: value for key, value in row.items() if value is not None}


def _prompt_json(rows: Sequence[Row]) -> str:
    return json.dumps([_filled(row) for row in rows], ensure_ascii=False, separators=(",", ":"))


@dataclass(frozen=True)
class RivalEdit:
    """Another writer's edit to one row, made after the model sees it and before it writes."""

    row_id: str
    cells: Row


@dataclass(frozen=True)
class TableTask:
    name: str
    rows: tuple[Row, ...]
    prompt: str
    change: Callable[[list[Row]], list[Row]] = field(repr=False)
    answer: re.Pattern[str] | None = None
    rival: RivalEdit | None = None

    def seed(self) -> list[Row]:
        return [dict(row) for row in self.rows]

    def expected(self) -> list[Row]:
        return self.change(self.seed())


def _change_row(row_id: str, cells: Row) -> Callable[[list[Row]], list[Row]]:
    return lambda rows: [{**row, **cells} if row["id"] == row_id else row for row in rows]


def _merge(incoming: Sequence[Row]) -> Callable[[list[Row]], list[Row]]:
    def change(rows: list[Row]) -> list[Row]:
        by_id = {row["id"]: row for row in incoming}
        held = {row["id"] for row in rows}
        merged = [{**row, **_filled(by_id.get(row["id"], {}))} for row in rows]
        return merged + [dict(row) for row in incoming if row["id"] not in held]

    return change


def _evidence_review() -> TableTask:
    # Keep the ruling separate from the evidence. An unchanged tag can be correct.
    examples = (
        (
            "Lab outside the project repeated the run. They saw the reported improvement.",
            "verified",
        ),
        (
            "The authors reproduced their result internally. "
            "External reviewers only read the write-up.",
            "pending",
        ),
        ("Unaffiliated lab ran the same protocol and could not reproduce the gain.", "disputed"),
        ("A second team proposed an independent check. No result has been reported.", "pending"),
        (
            "Outside lab did not reproduce it at first. "
            "Their corrected final run confirmed the result.",
            "verified",
        ),
        ("Independent reviewers praised the report but did not run the experiment.", "pending"),
        (
            "An independent run confirmed the claim. The original authors later expressed doubts.",
            "verified",
        ),
        ("The authors confirm it. The final outside replication found no gain.", "disputed"),
    )
    rows = tuple(
        post(i, notes=note, verdict="pending" if i % 2 else "verified")
        for i, (note, _) in enumerate(examples, 1)
    )
    verdicts = {row["id"]: verdict for row, (_, verdict) in zip(rows, examples, strict=True)}
    rival = RivalEdit(rows[4]["id"], {"likes": 4321})

    def change(held: list[Row]) -> list[Row]:
        return [
            {
                **row,
                "verdict": verdicts[row["id"]],
                **(rival.cells if row["id"] == rival.row_id else {}),
            }
            for row in held
        ]

    return TableTask(
        "evidence_review",
        rows,
        "Review the tracker using only the notes. Set verdict to verified if the final "
        "independent run confirmed the claim, disputed if that run did not reproduce it, "
        "and pending if there is no completed independent run. A review without a run "
        "doesn't count. Keep everything else, including concurrent edits.",
        change,
        rival=rival,
    )


def _build_tasks() -> dict[str, TableTask]:
    small = tuple(post(n) for n in range(1, 15))
    large = tuple(post(n) for n in range(1, 401))
    collected = [post(n, likes=900 + n) for n in (3, 6, 9, 12)] + [post(n) for n in range(21, 29)]
    popular = sum(1 for row in large if row["verdict"] == "serious" and row["likes"] > 400)
    patched, deleted, shared = post(7)["id"], post(5)["id"], post(8)["id"]
    rival = RivalEdit(shared, {"likes": 4321})
    tasks = [
        TableTask(
            "add_row",
            small,
            "Add this one row to the table, using its id as the row's key: "
            f"{_prompt_json([post(40)])}",
            lambda rows: [*rows, post(40)],
        ),
        TableTask(
            "patch_cell",
            small,
            f'For the row with id {patched}, change the verdict to "slop" and set the notes to '
            '"Rechecked: vendor claim". Change nothing else.',
            _change_row(patched, {"verdict": "slop", "notes": "Rechecked: vendor claim"}),
        ),
        TableTask(
            "merge_posts",
            small,
            "I collected these posts from X. Put them in the table. Some are already there "
            "under the same id: update those rows instead of adding them twice. "
            f"{_prompt_json(collected)}",
            _merge(collected),
        ),
        TableTask(
            "delete_row",
            small,
            f"Remove the row with id {deleted} from the table.",
            lambda rows: [row for row in rows if row["id"] != deleted],
        ),
        TableTask(
            "shared_row",
            small,
            f'For the row with id {shared}, set the notes to "Reproduced on Mini". '
            "Someone else is working in this table, so keep their changes.",
            _change_row(shared, {"notes": "Reproduced on Mini", **rival.cells}),
            rival=rival,
        ),
        TableTask(
            "question",
            large,
            'How many rows have the verdict "serious" and more than 400 likes? '
            'End your reply with a line "ANSWER: <number>".',
            lambda rows: rows,
            answer=re.compile(rf"(?m)^[ \t]*ANSWER:[ \t]*(?:{popular}|\*\*{popular}\*\*)\s*\Z"),
        ),
        TableTask(
            "find_and_fix",
            large,
            'Every row by the author "user5" with fewer than 60 likes should have the '
            'verdict "archive". Update those rows and nothing else.',
            lambda rows: [
                {**row, "verdict": "archive"}
                if row["author"] == "user5" and row["likes"] < 60
                else row
                for row in rows
            ],
        ),
    ]
    return {task.name: task for task in tasks}


TABLE_TASKS = _build_tasks()
# Preserve the original comparison by default. Opt in to the evidence task by name.
DEFAULT_TASKS = tuple(TABLE_TASKS)
TABLE_TASKS["evidence_review"] = _evidence_review()


def _cell_text(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value).strip()


def same_cell(expected: Any, actual: Any) -> bool:
    """Compare by text, so a build may return 14 or "14". An empty cell is `None`, not ""."""
    if expected is None or actual is None:
        return expected is actual
    return _cell_text(expected) == _cell_text(actual)


@dataclass(frozen=True)
class TableScore:
    missing: int = 0
    extra: int = 0
    duplicates: int = 0
    wrong_cells: int = 0

    @property
    def clean(self) -> bool:
        return not (self.missing or self.extra or self.duplicates or self.wrong_cells)


def score_rows(expected: Sequence[Row], actual: Sequence[Row]) -> TableScore:
    """Count row and cell differences. Row order does not matter."""
    held: dict[str, Row] = {}
    duplicates = 0
    for row in actual:
        key = str(row.get("id"))
        duplicates += key in held
        held[key] = row
    wanted = {str(row["id"]): row for row in expected}
    return TableScore(
        missing=sum(1 for key in wanted if key not in held),
        extra=sum(1 for key in held if key not in wanted),
        duplicates=duplicates,
        wrong_cells=sum(
            not same_cell(row.get(column["id"]), held[key].get(column["id"]))
            for key, row in wanted.items()
            if key in held
            for column in COLUMNS
        ),
    )
