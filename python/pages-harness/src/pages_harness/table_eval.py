"""Agent-experience eval for table editing in Pages.

Each trial makes a Page with one table, gives a model one task and the build's own MCP
tools, then reads the stored table back and compares every cell. A `TableAdapter` covers
what differs between table designs. The tasks, the scoring and the model loop are shared,
so results from two builds can be compared.

    pages-table-eval --adapter live-table --dist <nteract>/apps/pages/dist --check
    pages-table-eval --adapter live-table --dist <nteract>/apps/pages/dist --max-cost 5
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from collections.abc import Callable, Generator, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Literal

from pages_harness.ephemeral_workerd import create_sandbox_project, ephemeral_workerd
from pages_harness.local_mcp import PagesMCP
from pages_harness.table_adapters import TABLE_ADAPTERS, PagesToolError, PagesTools, TableAdapter
from pages_harness.table_tasks import (
    DEFAULT_TASKS,
    PROSE,
    SENTINEL,
    TABLE_TASKS,
    RivalEdit,
    TableScore,
    TableTask,
    score_rows,
)
from pages_harness.tool_loop import (
    DEFAULT_USER_AGENT,
    PagesToolDispatcher,
    build_assistant_turn_message,
    build_docs_tool_schema,
    build_tool_batch_messages,
)

DEFAULT_MODELS = (
    "google/gemini-4-neon",
    "google/gemini-4-hydrogen",
    "openai/gpt-6.3-astra",
    "thinkingmachines/inkling-2-small",
    "thinkingmachines/inkling-2-mini",
    "x-ai/grok-4.7",
)
SYSTEM = (
    "You work in Pages through its tools. Do the person's task, check that it worked, "
    "then reply briefly."
)
MAX_TURNS = 20
MAX_TOOL_CHARS = 200_000
# JSON-RPC answers to a call the model got wrong: invalid request, unknown method, invalid params.
_MODEL_FAULT_CODES = frozenset({-32600, -32601, -32602})

Outcome = Literal["pass", "fail", "invalid"]
RivalTiming = Literal["", "after_read", "before_write", "after_reply"]
Complete = Callable[[str, list[dict[str, Any]], list[dict[str, Any]]], dict[str, Any]]


class GatewayError(RuntimeError):
    """The model endpoint did not answer."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """urllib repeats the Authorization header to wherever a redirect points."""

    def redirect_request(self, *_args: Any, **_kwargs: Any) -> None:
        return None


def openai_complete(
    base_url: str,
    api_key: str,
    *,
    organization_id: str | None = None,
    timeout_s: float = 300.0,
    attempts: int = 5,
    sleep: Callable[[float], None] = time.sleep,
) -> Complete:
    """Return a `Complete` for an OpenAI-compatible endpoint.

    Repeats 429s, 5xxs and lost connections.
    """
    url = f"{base_url.rstrip('/')}/chat/completions"
    headers = {
        "Content-Type": "application/json",
        "Authorization": f"Bearer {api_key}",
        "User-Agent": DEFAULT_USER_AGENT,
    }
    if organization_id:
        headers["X-KiloCode-OrganizationId"] = organization_id
    opener = urllib.request.build_opener(_NoRedirect)

    def complete(
        model: str, messages: list[dict[str, Any]], tools: list[dict[str, Any]]
    ) -> dict[str, Any]:
        body = json.dumps(
            {"model": model, "messages": messages, "tools": tools, "usage": {"include": True}}
        )
        for attempt in range(attempts):
            request = urllib.request.Request(
                url, data=body.encode(), headers=headers, method="POST"
            )
            try:
                with opener.open(request, timeout=timeout_s) as response:
                    return json.loads(response.read())
            except urllib.error.HTTPError as error:
                detail = f"{error.code}: {error.read(300).decode('utf-8', errors='replace')}"
                final = error.code < 500 and error.code != 429
            except (OSError, ValueError) as error:
                detail, final = f"{type(error).__name__}: {error}", False
            if final or attempt == attempts - 1:
                raise GatewayError(detail)
            sleep(2.0 * 2**attempt)
        raise AssertionError("unreachable")

    return complete


@dataclass
class Trial:
    """One model's attempt at one task.

    `outcome` is "invalid" when the harness, the server or the model endpoint failed. That
    says nothing about the model, so the summary counts it apart from passes and failures.

    `rival_edit` says when the other writer's edit landed. Only "after_read" leaves the model
    holding an old copy of the row. It is empty for a task with no other writer.
    """

    adapter: str
    model: str
    task: str
    run: int
    outcome: Outcome = "invalid"
    reason: str = ""
    page_id: str = ""
    missing: int = 0
    extra: int = 0
    duplicates: int = 0
    wrong_cells: int = 0
    prose_kept: bool = True
    table_readable: bool = True
    answered: bool = True
    rival_edit: RivalTiming = ""
    turns: int = 0
    calls: int = 0
    refused: int = 0
    guides: int = 0
    prompt_tokens: int = 0
    completion_tokens: int = 0
    cost: float = 0.0
    seconds: int = 0

    @property
    def damaged(self) -> bool:
        clean = TableScore(self.missing, self.extra, self.duplicates, self.wrong_cells).clean
        return self.outcome != "invalid" and not (clean and self.prose_kept and self.table_readable)


class TableEval:
    """Runs table trials against one local Pages server.

    `run` may be called from several threads.
    """

    def __init__(
        self, mcp: Any, origin: str, project_id: str, adapter: TableAdapter, complete: Complete
    ) -> None:
        self.mcp = mcp
        self.origin = origin
        self.project_id = project_id
        self.adapter = adapter
        self.complete = complete
        self.tools = PagesTools(mcp, project_id)
        self.catalog = [*mcp.tool_schemas.values(), build_docs_tool_schema(origin)]
        # Every Pages write takes a nonce, and no read does.
        self.writers = {
            name
            for name, tool in mcp.tool_schemas.items()
            if "nonce" in tool["function"]["parameters"].get("properties", {})
        }
        self.system = f"{SYSTEM}\n\n{getattr(mcp, 'instructions', '')}".strip()

    @property
    def catalog_chars(self) -> int:
        """Size of the Pages tools as the model receives them."""
        return len(
            json.dumps(
                list(self.mcp.tool_schemas.values()), ensure_ascii=False, separators=(",", ":")
            )
        )

    def check(self, task: TableTask) -> TableScore:
        """Seed the task, make the rival's edit if it has one, and compare. No model is called."""
        seeded = self.adapter.setup(self.tools, f"Check {task.name}", PROSE, task.seed())
        expected = task.seed()
        if task.rival:
            self.adapter.patch(self.tools, seeded.page_id, task.rival.row_id, task.rival.cells)
            expected = [
                {**row, **task.rival.cells} if row["id"] == task.rival.row_id else row
                for row in expected
            ]
        return score_rows(expected, self.adapter.rows(self.tools, seeded.page_id))

    def run(self, model: str, task: TableTask, run: int) -> tuple[Trial, dict[str, Any]]:
        """Run one trial.

        Returns its record and its transcript; failures are recorded, never raised.
        """
        trial = Trial(self.adapter.name, model, task.name, run)
        transcript: dict[str, Any] = {"final": "", "calls": []}
        started = time.monotonic()
        try:
            title = f"Eval {task.name}-{run}-{uuid.uuid4().hex[:8]}"
            seeded = self.adapter.setup(self.tools, title, PROSE, task.seed())
            trial.page_id = seeded.page_id
            stopped = self._converse(trial, task, seeded.where, transcript)
            if task.rival and not trial.rival_edit:
                self._rival_edit(trial, task.rival, "after_reply", transcript)
            self._score(trial, task, transcript["final"], stopped)
        except Exception as error:
            trial.outcome, trial.reason = "invalid", f"{type(error).__name__}: {error}"[:300]
        trial.seconds = round(time.monotonic() - started)
        return trial, transcript

    def _converse(
        self, trial: Trial, task: TableTask, where: str, transcript: dict[str, Any]
    ) -> str:
        """Drive the model until it replies without a tool call.

        Returns why it was cut off, or "".
        """
        dispatcher = PagesToolDispatcher(
            self.mcp,
            self.origin,
            self.project_id,
            {trial.page_id},
            exposed_mcp_tools=tuple(self.mcp.tool_schemas),
            max_tool_output_chars=MAX_TOOL_CHARS,
            max_docs_calls=3,
        )
        messages: list[dict[str, Any]] = [
            {"role": "system", "content": self.system},
            {"role": "user", "content": f"{where}\n\n{task.prompt}"},
        ]
        while trial.turns < MAX_TURNS:
            trial.turns += 1
            reply = self.complete(trial.model, messages, self.catalog)
            usage = reply.get("usage") or {}
            trial.prompt_tokens += usage.get("prompt_tokens") or 0
            trial.completion_tokens += usage.get("completion_tokens") or 0
            trial.cost += usage.get("cost") or 0.0
            choices = reply.get("choices") or []
            message = choices[0].get("message") if choices else None
            if not message:
                raise GatewayError("the reply had no message")
            messages.append(build_assistant_turn_message(message))
            calls = message.get("tool_calls") or []
            if not calls:
                transcript["final"] = str(message.get("content") or "")
                return ""
            results = []
            for call in calls:
                name = call["function"]["name"]
                arguments = call["function"].get("arguments") or "{}"
                rival = None if trial.rival_edit else task.rival
                if rival and name in self.writers:
                    self._rival_edit(trial, rival, "before_write", transcript)
                    rival = None
                content, refused, images = self._dispatch(
                    dispatcher, name, arguments, table_id=self.tools.live_ids.get(trial.page_id)
                )
                if name == "read_pages_docs":
                    trial.guides += 1
                else:
                    trial.calls += 1
                    trial.refused += refused
                transcript["calls"].append(
                    {"name": name, "arguments": arguments, "result": content[:1500]}
                )
                results.append((call["id"], content, images))
                if rival and not refused and rival.row_id in content:
                    self._rival_edit(trial, rival, "after_read", transcript)
            messages.extend(build_tool_batch_messages(results))
        return "turn_limit"

    def _rival_edit(
        self, trial: Trial, rival: RivalEdit, timing: RivalTiming, transcript: dict[str, Any]
    ) -> None:
        self.adapter.patch(self.tools, trial.page_id, rival.row_id, rival.cells)
        trial.rival_edit = timing
        edit = json.dumps({"id": rival.row_id, **rival.cells})
        transcript["calls"].append({"name": "(other writer)", "arguments": edit, "result": timing})

    @staticmethod
    def _dispatch(
        dispatcher: PagesToolDispatcher, name: str, arguments: str, *, table_id: str | None = None
    ) -> tuple[str, bool, list[dict[str, Any]]]:
        # Current Pages accepts table_id alone, without the page_id checked by the dispatcher.
        if table_id and name in {"read_table", "edit_table", "delete_table"}:
            try:
                args = json.loads(arguments) if isinstance(arguments, str) else arguments
            except ValueError:
                args = None  # Delegate malformed input to the standard dispatcher.
            if isinstance(args, dict) and (
                args.get("table_id", table_id) != table_id or args.get("project_id")
            ):
                return json.dumps({"error": "table outside this trial"}), True, []
        try:
            return dispatcher.dispatch(name, arguments)
        except Exception as error:
            if getattr(error, "code", None) not in _MODEL_FAULT_CODES:
                raise
            return json.dumps({"error": str(error)}), True, []

    def _score(self, trial: Trial, task: TableTask, final: str, stopped: str) -> None:
        trial.answered = task.answer is None or bool(task.answer.search(final))
        try:
            page = self.tools.call("read_page", {"page_id": trial.page_id, "comments": "none"})
            trial.prose_kept = SENTINEL in json.dumps(page, ensure_ascii=False)
            score = score_rows(task.expected(), self.adapter.rows(self.tools, trial.page_id))
        except (PagesToolError, LookupError, TypeError) as error:
            if isinstance(error, PagesToolError) and error.busy:
                raise
            # The server answered and the table is gone or misshapen, so the model's edits broke it.
            trial.table_readable = False
            trial.outcome, trial.reason = "fail", f"unreadable table: {error}"[:300]
            return
        for name, count in asdict(score).items():
            setattr(trial, name, count)
        passed = score.clean and trial.prose_kept and trial.answered and not stopped
        trial.outcome = "pass" if passed else "fail"
        trial.reason = (
            "" if passed else stopped or ("wrong_table" if trial.damaged else "wrong_answer")
        )


def summarize(trials: Sequence[Trial], *, catalog_chars: int, skipped: int = 0) -> str:
    """Render a Markdown summary. Rates and means leave out invalid trials."""

    def rate(group: Sequence[Trial]) -> str:
        valid = [t for t in group if t.outcome != "invalid"]
        return f"{sum(t.outcome == 'pass' for t in valid)}/{len(valid)}"

    def mean(group: Sequence[Trial], value: Callable[[Trial], float]) -> float:
        return sum(map(value, group)) / len(group) if group else 0.0

    spent = sum(t.cost for t in trials)
    lines = [
        f"catalog_chars={catalog_chars} spent=${spent:.2f} skipped={skipped}",
        "",
        "| Model | Pass | Damaged data | Invalid | Calls | Refused | Tokens | Cost |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ]
    for model in dict.fromkeys(t.model for t in trials):
        group = [t for t in trials if t.model == model]
        valid = [t for t in group if t.outcome != "invalid"]
        lines.append(
            f"| {model} | {rate(group)} | {sum(t.damaged for t in group)} "
            f"| {len(group) - len(valid)} "
            f"| {mean(valid, lambda t: t.calls):.1f} | {mean(valid, lambda t: t.refused):.1f} "
            f"| {mean(valid, lambda t: t.prompt_tokens + t.completion_tokens):.0f} "
            f"| ${mean(valid, lambda t: t.cost):.3f} |"
        )
    lines += ["", "| Task | Pass |", "| --- | --- |"]
    for task in dict.fromkeys(t.task for t in trials):
        lines.append(f"| {task} | {rate([t for t in trials if t.task == task])} |")
    shared = [t for t in trials if t.rival_edit and t.outcome != "invalid"]
    if shared:
        stale = sum(t.rival_edit == "after_read" for t in shared)
        lines += [
            "",
            f"The other writer's edit landed after the model read the row "
            f"in {stale}/{len(shared)} trials.",
        ]
    return "\n".join(lines) + "\n"


def run_table_eval(
    evaluation: TableEval,
    models: Sequence[str],
    tasks: Sequence[TableTask],
    out: Path,
    *,
    runs: int = 2,
    jobs: int = 3,
    max_cost: float = 15.0,
) -> list[Trial]:
    """Run every model on every task `runs` times and write results, transcripts, and `summary.md`.

    Writes `results.jsonl`, per-trial transcripts, and `summary.md`.
    No trial starts once `max_cost` dollars are spent. Trials already running still finish,
    so the total can pass the limit by up to `jobs` trials.
    """
    out.mkdir(parents=True, exist_ok=True)
    results = out / "results.jsonl"
    if results.exists():
        raise FileExistsError(f"{results} already holds a run; choose another --out")
    lock = threading.Lock()
    trials: list[Trial] = []
    skipped = 0

    def one(model: str, task: TableTask, run: int) -> None:
        nonlocal skipped
        with lock:
            if sum(t.cost for t in trials) >= max_cost:
                skipped += 1
                return
        trial, transcript = evaluation.run(model, task, run)
        record = {**asdict(trial), "damaged": trial.damaged}
        name = f"{re.sub(r'[^A-Za-z0-9]+', '_', model)}-{task.name}-{run}.json"
        with lock:
            trials.append(trial)
            with results.open("a", encoding="utf-8") as file:
                file.write(json.dumps(record) + "\n")
            (out / name).write_text(
                json.dumps({"record": record, **transcript}, indent=1), encoding="utf-8"
            )
            print(
                (
                    f"{trial.outcome.upper():7} {model} {task.name} #{run} "
                    f"calls={trial.calls} refused={trial.refused} "
                    f"tokens={trial.prompt_tokens}+{trial.completion_tokens} "
                    f"${trial.cost:.3f} {trial.reason}"
                ).rstrip(),
                flush=True,
            )

    with ThreadPoolExecutor(max_workers=jobs) as pool:
        queue = [
            (model, task, run) for run in range(1, runs + 1) for task in tasks for model in models
        ]
        for future in [pool.submit(one, m, t, r) for m, t, r in queue]:
            future.result()
    summary = summarize(trials, catalog_chars=evaluation.catalog_chars, skipped=skipped)
    (out / "summary.md").write_text(summary, encoding="utf-8")
    return trials


@contextmanager
def _pages_origin(origin: str | None, dist: str | None) -> Generator[str]:
    if origin:
        yield origin
        return
    with ephemeral_workerd(dist_dir=dist) as server:
        yield server.origin


def _chosen(
    parser: argparse.ArgumentParser, flag: str, raw: str, known: Sequence[str]
) -> list[str]:
    names = [name.strip() for name in raw.split(",") if name.strip()]
    unknown = [name for name in names if name not in known]
    if unknown or not names:
        parser.error(f"{flag}: choose from {', '.join(known)}")
    return names


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="pages-table-eval", description="Score models on editing a table in Pages."
    )
    adapters = "; ".join(
        f"{adapter.name}: {adapter.summary}" for adapter in TABLE_ADAPTERS.values()
    )
    parser.add_argument("--adapter", required=True, choices=list(TABLE_ADAPTERS), help=adapters)
    server = parser.add_mutually_exclusive_group()
    server.add_argument(
        "--dist",
        help="built apps/pages/dist to serve on a temporary port (default: PAGES_DIST_DIR)",
    )
    server.add_argument("--origin", help="use a local Pages server that is already running")
    parser.add_argument(
        "--check", action="store_true", help="test the adapter against the build; calls no model"
    )
    parser.add_argument("--models", default=",".join(DEFAULT_MODELS))
    parser.add_argument("--tasks", default=",".join(DEFAULT_TASKS))
    parser.add_argument("--runs", type=int, default=2)
    parser.add_argument("--jobs", type=int, default=3)
    parser.add_argument(
        "--max-cost", type=float, default=15.0, help="start no trial after this many dollars"
    )
    parser.add_argument("--out", type=Path, help="default: runs/table-eval/<adapter>-<time>")
    args = parser.parse_args(argv)
    if args.runs < 1 or args.jobs < 1:
        parser.error("--runs and --jobs must be at least 1")
    tasks = [
        TABLE_TASKS[name] for name in _chosen(parser, "--tasks", args.tasks, list(TABLE_TASKS))
    ]
    models = [name.strip() for name in args.models.split(",") if name.strip()]

    # Taken out of the environment so the Pages server and the MCP bridge never inherit it.
    api_key = os.environ.pop("KILO_GATEWAY_API_KEY", "")
    base_url = os.environ.get("KILO_GATEWAY_BASE_URL", "")
    if not args.check and not (api_key and base_url and models):
        parser.error(
            "set KILO_GATEWAY_BASE_URL and KILO_GATEWAY_API_KEY and name a model, or pass --check"
        )
    complete = openai_complete(
        base_url, api_key, organization_id=os.environ.get("KILO_ORGANIZATION_ID")
    )

    adapter = TABLE_ADAPTERS[args.adapter]
    with _pages_origin(args.origin, args.dist) as origin, ExitStack() as stack:
        mcp = PagesMCP(stack, origin=origin, driver="Table eval")
        evaluation = TableEval(
            mcp, origin, create_sandbox_project(mcp, "Table eval"), adapter, complete
        )
        if args.check:
            failed = 0
            for task in tasks:
                score = evaluation.check(task)
                failed += not score.clean
                print(
                    (
                        f"{'OK' if score.clean else 'WRONG':5} {task.name} "
                        f"{'' if score.clean else score}"
                    ).rstrip()
                )
            return 1 if failed else 0
        out = (
            args.out or Path("runs/table-eval") / f"{adapter.name}-{time.strftime('%Y%m%d-%H%M%S')}"
        )
        trials = run_table_eval(
            evaluation, models, tasks, out, runs=args.runs, jobs=args.jobs, max_cost=args.max_cost
        )
        print("\n" + (out / "summary.md").read_text(encoding="utf-8"))
        print(f"Results: {out}")
        return 1 if any(trial.outcome == "invalid" for trial in trials) else 0


if __name__ == "__main__":
    sys.exit(main())
