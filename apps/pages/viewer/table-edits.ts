/**
 * A person's edits to one live table on this tab: the interpreter for
 * table-cell-machine.ts, one machine per edited cell. It outlives the widget
 * that draws the table (table-replicas.ts holds it for the session), so a table
 * scrolled away or redrawn keeps a write that hasn't been confirmed.
 *
 * Adding, renaming and deleting rows and columns are operations
 * (table-history.ts) that `perform` sees through, one at a time. They aren't
 * shown before the host confirms them. Confirmed edits of both kinds go into
 * the table's history, for `replay` to undo and redo.
 */
import { BehaviorSubject, asyncScheduler, filter, firstValueFrom, map, merge, timer } from "rxjs";
import type { SchedulerLike, Subscription } from "rxjs";
import {
  cellText,
  type RowInput,
  type TableMutation,
  type TableSnapshot,
} from "../shared/tables.ts";
import { Store } from "./store.ts";
import { IDLE, tableCellMachine, unsaved } from "./table-cell-machine.ts";
import type { Cell, CellEffect, CellEvent, CellState } from "./table-cell-machine.ts";
import {
  TableHistory,
  type Direction,
  type TableOperation,
  type TableRequest,
  type TableStep,
} from "./table-history.ts";

export type TableSaveOutcome =
  | { status: "ok"; seq: number }
  /** The cell held `current`, not what the edit expected. */
  | { status: "changed"; current: Cell }
  /** The table was at `seq`, not the edit's `if_seq`. */
  | { status: "moved"; seq: number }
  | { status: "refused"; message: string }
  | { status: "retryable"; message: string };
export type TableEdit = TableMutation & { if_seq?: number };
export type SaveTable = (request: TableEdit) => Promise<TableSaveOutcome>;

/** How often one request of an operation is sent again, after no answer or after
 * the table moved, before the person hears about it. */
const OPERATION_TRIES = 8;
/** And how often it is worked out again because the table had moved. */
const OPERATION_MOVES = 25;
/** How long an operation given up on is watched for having landed after all. */
const LATE_MS = 120_000;
/** How long an operation waits for the synced copy to reach the host's. */
const CATCH_UP_MS = 10_000;
const BEHIND = "This table is still catching up. Try again in a moment.";
const BUSY = "Other people are changing this table right now. Try again in a moment.";

export const cellKey = (rowId: string, columnId: string) => `${rowId}\0${columnId}`;

export class TableEdits {
  /** Each cell with an edit that isn't confirmed and synced, by cellKey. */
  readonly cells$ = new Store<ReadonlyMap<string, CellState>>(new Map());
  /** Text typed into a cell whose row or column someone else deleted before it
   * was saved. The person copies it or dismisses it. */
  readonly lost$ = new Store<readonly string[]>([]);
  /** Whether an open editor holds text that isn't committed. */
  readonly typing$ = new Store(false);
  /** Whether an operation on rows or columns is part-way. */
  readonly working$ = new Store(false);
  readonly #tableId: string;
  readonly #save: SaveTable;
  readonly #scheduler: SchedulerLike;
  readonly #timers = new Map<string, Subscription>();
  readonly #history = new TableHistory();
  /** The undo or redo a cell's write is part of, by cellKey. */
  readonly #replays = new Map<string, { direction: Direction; step: TableStep }>();
  readonly #sending = new Set<Promise<unknown>>();
  /** The write in flight for a cell, by cellKey. */
  readonly #inFlight = new Map<string, Promise<TableSaveOutcome>>();
  /** Operations of which a request may have landed unheard. */
  readonly #doubtful = new WeakSet<TableOperation>();
  #operations: Promise<unknown> = Promise.resolve();
  /** The last mutation the host said it holds. */
  #confirmed = 0;
  /** The mutations known to be this tab's. */
  readonly #own = new Set<number>();
  readonly #table$ = new BehaviorSubject<TableSnapshot | undefined>(undefined);
  #rows: ReadonlySet<string> = new Set();
  #closed = false;

  constructor({
    tableId,
    save,
    scheduler = asyncScheduler,
  }: {
    tableId: string;
    save: SaveTable;
    scheduler?: SchedulerLike;
  }) {
    this.#tableId = tableId;
    this.#save = save;
    this.#scheduler = scheduler;
  }

  state(rowId: string, columnId: string): CellState {
    return this.cells$.snapshot().get(cellKey(rowId, columnId)) ?? IDLE;
  }

  /** Whether any value exists only in this tab. */
  get unsaved(): boolean {
    return (
      this.typing$.snapshot() ||
      this.working$.snapshot() ||
      [...this.cells$.snapshot().values()].some(unsaved)
    );
  }

  step(rowId: string, columnId: string, event: CellEvent) {
    if (this.#closed) return;
    const key = cellKey(rowId, columnId);
    // The person's own next edit isn't part of the undo that is on its way.
    if (event.type === "commit" || event.type === "invalid") this.#replays.delete(key);
    this.#step(rowId, columnId, event);
  }

  #step(rowId: string, columnId: string, event: CellEvent) {
    if (this.#closed) return;
    if ((event.type === "commit" || event.type === "invalid") && this.#gone(rowId, columnId)) {
      this.#lose(event.value);
      return;
    }
    const result = tableCellMachine.step(this.state(rowId, columnId), event);
    if (result.rejected) return;
    this.#set(cellKey(rowId, columnId), result.state);
    for (const effect of result.effects) this.#run(rowId, columnId, effect);
  }

  /** The synced copy holds `table`. An edit it has caught up with is done, and
   * one to a row or column it no longer has can't be saved. */
  synced(table: TableSnapshot) {
    this.#rows = new Set(table.rows.map(({ id }) => id));
    this.#table$.next(table);
    for (const [key, state] of this.cells$.snapshot()) {
      const [rowId, columnId] = key.split("\0");
      if (this.#gone(rowId, columnId)) {
        this.#timers.get(key)?.unsubscribe();
        this.#timers.delete(key);
        this.#replays.delete(key);
        this.#set(key, IDLE);
        if (unsaved(state) && "value" in state)
          this.#lose(state.name === "saving" && state.queued ? state.queued.value : state.value);
      } else if (state.name === "settling" && table.seq >= state.seq)
        this.#step(rowId, columnId, { type: "synced", seq: table.seq });
    }
  }

  /** Send one request as it is. */
  run(request: TableRequest): Promise<TableSaveOutcome> {
    return this.#send(request);
  }

  /** Do `operation`, after any before it. `recorded` says whether there is
   * something of it to undo, and `message` why it couldn't be done, or its
   * note. */
  perform(
    operation: TableOperation,
  ): Promise<{ done: boolean; recorded: boolean; message: string | null }> {
    return this.#queue(async () => {
      const { problem, late } = await this.#complete(operation);
      const record = () => {
        const inverse = operation.inverse();
        if (inverse) this.#history.record({ type: "operation", operation: inverse });
        return !!inverse;
      };
      if (problem === null)
        return { done: true, recorded: record(), message: operation.note ?? null };
      if (late !== null) void this.#landed(operation, late, record);
      return { done: false, recorded: false, message: problem };
    });
  }

  /** Undo or redo the last edit the host confirmed. Resolves as `perform` does.
   * One that couldn't be sent stays, to be tried again. One that no longer
   * applies goes, so the one before it can be undone. */
  replay(direction: Direction): Promise<string | null> {
    return this.#queue(async () => {
      // An edit made a moment ago counts once its answer is in.
      await Promise.allSettled(this.#sending);
      const step = this.#closed ? undefined : this.#history.take(direction);
      if (!step) return null;
      if (step.type === "cell") {
        const { rowId, columnId } = step;
        if (this.#gone(rowId, columnId)) return "That cell's row or column has been deleted.";
        const { name } = this.state(rowId, columnId);
        if (name !== "idle" && name !== "settling") {
          this.#history.giveBack(direction, step);
          return "That cell has an edit to settle first.";
        }
        this.#replays.set(cellKey(rowId, columnId), { direction, step });
        const [from, to] =
          direction === "undo" ? [step.after, step.before] : [step.before, step.after];
        // Settling, the cell holds `from` already: the machine builds on that.
        this.#step(rowId, columnId, { type: "commit", value: to, base: from });
        return null;
      }
      const { problem, again, late } = await this.#complete(step.operation);
      const settle = () => {
        const inverse = step.operation.inverse();
        if (inverse) this.#history.settle(direction, { type: "operation", operation: inverse });
      };
      if (problem !== null) {
        if (again) this.#history.giveBack(direction, step);
        else if (late !== null) void this.#landed(step.operation, late, settle);
        return problem;
      }
      settle();
      return step.operation.note ?? null;
    });
  }

  #queue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#operations.then(async () => {
      this.working$.update(() => true);
      try {
        return await work();
      } finally {
        this.working$.update(() => false);
      }
    });
    this.#operations = next.catch(() => {});
    return next;
  }

  /** Send `operation`'s requests until none is left. Each is worked out from
   * the synced copy once that holds all the host has confirmed, and sent with
   * its count, so the host takes it only from the same table. Sending one again
   * after a lost answer is safe for the same reason. Resolves to a null
   * `problem` once done; otherwise `again` says whether trying later may help,
   * and `late` the count of the table that a request which may have landed
   * unheard was sent for. */
  async #complete(
    operation: TableOperation,
  ): Promise<{ problem: string | null; again: boolean; late: number | null }> {
    let tries = 0;
    let moves = 0;
    let late: number | null = null;
    let problem = BEHIND;
    const over = (problem: string | null) => ({ problem, again: false, late });
    while (tries < OPERATION_TRIES && moves < OPERATION_MOVES && !this.#closed) {
      const now = await this.#caughtUp();
      if (!now) return { problem: BEHIND, again: true, late };
      const request = operation.next(now);
      if (request === null || typeof request === "string") return over(request);
      const outcome = await this.#send({ ...request, if_seq: now.seq }).catch(
        (): TableSaveOutcome => ({ status: "retryable", message: "The table couldn't be saved." }),
      );
      if (outcome.status === "refused") return over(outcome.message);
      if (outcome.status === "ok") {
        if (!operation.parts) return over(null);
        tries = moves = 0;
        late = null;
      } else if (outcome.status === "retryable") {
        tries++;
        late = now.seq;
        this.#doubtful.add(operation);
        problem = outcome.message;
        await this.#wait(Math.min(250 * 2 ** tries, 5_000));
      } else {
        moves++;
        // Unless an earlier try may be what moved it.
        if (!this.#doubtful.has(operation)) operation.missed?.();
        problem = BUSY;
        await this.#wait(20 * moves);
      }
    }
    return { problem, again: true, late };
  }

  #wait(ms: number) {
    return firstValueFrom(timer(ms, this.#scheduler));
  }

  /** Record an operation given up on if it turns out to have landed. Sent for
   * the table at count `late`, it can only be the mutation after that, so one of
   * this tab's own there means it didn't. One of several parts goes on when it
   * is undone. */
  async #landed(operation: TableOperation, late: number, record: () => void) {
    if (operation.parts) return;
    const table = await firstValueFrom(
      merge(
        this.#table$.pipe(filter((table) => !!table && table.seq > late)),
        timer(LATE_MS, this.#scheduler).pipe(map(() => undefined)),
      ),
    );
    if (!table) return;
    // After any operation under way, whose answer may not be in.
    await this.#queue(async () => {
      if (!this.#own.has(late + 1) && operation.next(table) === null) record();
    });
  }

  /** The synced table, once it holds every mutation the host has confirmed.
   * Undefined if that takes too long. */
  #caughtUp(): Promise<TableSnapshot | undefined> {
    return firstValueFrom(
      merge(
        this.#table$.pipe(filter((table) => !!table && table.seq >= this.#confirmed)),
        timer(CATCH_UP_MS, this.#scheduler).pipe(map(() => undefined)),
      ),
    );
  }

  dismissLost() {
    this.lost$.update(() => []);
  }

  /** Stop. Nothing here will hold a value whose write goes unanswered, or one
   * typed behind it, so those are sent once more. */
  close() {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#timers.values()) pending.unsubscribe();
    this.#timers.clear();
    for (const [key, state] of this.cells$.snapshot())
      if (state.name === "retrying" || state.name === "saving")
        void this.#finish(key, state).catch(() => {});
  }

  async #finish(key: string, state: Extract<CellState, { name: "retrying" | "saving" }>) {
    const [rowId, columnId] = key.split("\0");
    const send = (value: Cell, base: Cell) => this.#send(patch(rowId, columnId, value, base));
    const sent = state.name === "retrying" ? state.landed : state.value;
    const last = state.name === "retrying" ? state : state.queued;
    let outcome = await this.#inFlight.get(key)?.catch(() => undefined);
    if (!outcome || outcome.status === "retryable") outcome = await send(sent, state.base);
    if (outcome.status === "ok" && last && last.message === undefined && last.value !== sent)
      await send(last.value, sent);
  }

  #gone(rowId: string, columnId: string) {
    const table = this.#table$.value;
    return !!table && !(this.#rows.has(rowId) && table.columns.some(({ id }) => id === columnId));
  }

  #lose(value: Cell) {
    if (value !== null) this.lost$.update((lost) => [...lost, cellText(value)]);
  }

  #set(key: string, state: CellState) {
    this.cells$.update((cells) => {
      const next = new Map(cells);
      if (state.name === "idle") next.delete(key);
      else next.set(key, state);
      return next;
    });
  }

  #send(request: TableRequest & { if_seq?: number }): Promise<TableSaveOutcome> {
    const sending = this.#save({ table_id: this.#tableId, ...request });
    this.#sending.add(sending);
    sending.then(
      (outcome) => {
        this.#sending.delete(sending);
        if ("seq" in outcome) this.#confirmed = Math.max(this.#confirmed, outcome.seq);
        if (outcome.status === "ok") this.#own.add(outcome.seq);
      },
      () => this.#sending.delete(sending),
    );
    return sending;
  }

  #run(rowId: string, columnId: string, effect: CellEffect) {
    const key = cellKey(rowId, columnId);
    this.#timers.get(key)?.unsubscribe();
    this.#timers.delete(key);
    if (effect.type === "schedule") {
      this.#timers.set(
        key,
        timer(effect.delay, this.#scheduler).subscribe(() => {
          this.#timers.delete(key);
          this.#step(rowId, columnId, { type: "timer", attempt: effect.attempt });
        }),
      );
      return;
    }
    const { value: after, expected: before } = effect;
    const sending = this.#send(patch(rowId, columnId, after, before));
    this.#inFlight.set(key, sending);
    const answered = () => {
      if (this.#inFlight.get(key) === sending) this.#inFlight.delete(key);
    };
    sending.then(answered, answered);
    sending.then(
      (outcome) => {
        const replay = this.#replays.get(key);
        // An undo the host refuses is over: the cell says why, and the next
        // undo goes on to the edit before it.
        if (outcome.status !== "retryable") this.#replays.delete(key);
        if (outcome.status === "ok") {
          if (replay) this.#history.settle(replay.direction, replay.step);
          else if (after !== before)
            this.#history.record({ type: "cell", rowId, columnId, before, after });
          this.#step(rowId, columnId, {
            type: "saved",
            seq: outcome.seq,
            synced: this.#table$.value?.seq ?? 0,
          });
        } else if (outcome.status === "changed")
          this.#step(rowId, columnId, { type: "changed", current: outcome.current });
        else if (outcome.status === "refused") {
          this.#step(rowId, columnId, { type: "refused", message: outcome.message });
        } else this.#step(rowId, columnId, { type: "failed" });
      },
      () => this.#step(rowId, columnId, { type: "failed" }),
    );
  }
}

function patch(rowId: string, columnId: string, value: Cell, expected: Cell): TableRequest {
  const row: RowInput = {
    row_id: rowId,
    cells: { [columnId]: value },
    expected: { [columnId]: expected },
  };
  return { patch_rows: [row] };
}
