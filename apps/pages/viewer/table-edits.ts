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
/** How long an operation waits for the synced copy to reach the host's. */
const CATCH_UP_MS = 10_000;
const BEHIND = "This table is still catching up. Try again in a moment.";

export const cellKey = (rowId: string, columnId: string) => `${rowId}\0${columnId}`;

export class TableEdits {
  /** Each cell with an edit that isn't confirmed and synced, by cellKey. */
  readonly cells$ = new Store<ReadonlyMap<string, CellState>>(new Map());
  /** Text typed into a cell whose row or column someone else deleted before it
   * was saved. The person copies it or dismisses it. */
  readonly lost$ = new Store<readonly string[]>([]);
  /** Whether an open editor holds text that isn't committed. */
  readonly typing$ = new Store(false);
  readonly #tableId: string;
  readonly #save: SaveTable;
  readonly #scheduler: SchedulerLike;
  readonly #timers = new Map<string, Subscription>();
  readonly #history = new TableHistory();
  /** The undo or redo a cell's write is part of, by cellKey. */
  readonly #replays = new Map<string, { direction: Direction; step: TableStep }>();
  readonly #sending = new Set<Promise<unknown>>();
  #operations: Promise<unknown> = Promise.resolve();
  /** The last mutation the host said it holds. */
  #confirmed = 0;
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
    return this.typing$.snapshot() || [...this.cells$.snapshot().values()].some(unsaved);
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

  /** Do `operation`, after any before it. Resolves to a sentence for the person
   * when it couldn't be done, or its note, or null. */
  perform(operation: TableOperation): Promise<{ done: boolean; message: string | null }> {
    return this.#queue(async () => {
      const problem = await this.#complete(operation);
      if (problem !== null) return { done: false, message: problem };
      const inverse = operation.inverse();
      if (inverse) this.#history.record({ type: "operation", operation: inverse });
      return { done: true, message: operation.note ?? null };
    });
  }

  /** Undo or redo the last edit the host confirmed. Resolves as `perform` does.
   * One that couldn't be done stays, to be tried again. */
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
      const problem = await this.#complete(step.operation);
      if (problem !== null) {
        this.#history.giveBack(direction, step);
        return problem;
      }
      const inverse = step.operation.inverse();
      if (inverse) this.#history.settle(direction, { type: "operation", operation: inverse });
      return step.operation.note ?? null;
    });
  }

  #queue<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#operations.then(work);
    this.#operations = next.catch(() => {});
    return next;
  }

  /** Send `operation`'s requests until none is left. Each is worked out from
   * the synced copy once that holds all the host has confirmed, and sent with
   * its count, so the host takes it only from the same table. Sending one again
   * after a lost answer is safe for the same reason. */
  async #complete(operation: TableOperation): Promise<string | null> {
    let tries = 0;
    let problem = BEHIND;
    while (tries < OPERATION_TRIES && !this.#closed) {
      const now = await this.#caughtUp();
      if (!now) return BEHIND;
      const request = operation.next(now);
      if (request === null || typeof request === "string") return request;
      const outcome = await this.#send({ ...request, if_seq: now.seq }).catch(
        (): TableSaveOutcome => ({ status: "retryable", message: "The table couldn't be saved." }),
      );
      if (outcome.status === "ok") {
        if (!operation.parts) return null;
        tries = 0;
        continue;
      }
      if (outcome.status === "refused") return outcome.message;
      tries++;
      if (outcome.status !== "retryable") continue;
      problem = outcome.message;
      await firstValueFrom(timer(Math.min(250 * 2 ** tries, 5_000), this.#scheduler));
    }
    return problem;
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

  /** Stop. A value still on its way, or behind one that is, is sent once more,
   * since nothing here will hold it. */
  close() {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#timers.values()) pending.unsubscribe();
    this.#timers.clear();
    for (const [key, state] of this.cells$.snapshot()) {
      const [rowId, columnId] = key.split("\0");
      // The value sent last may have landed. What follows builds on it.
      const send = (value: Cell, base: Cell) => this.#send(patch(rowId, columnId, value, base));
      const follow = (value: Cell, base: Cell) => () =>
        value === base ? undefined : send(value, base);
      if (state.name === "retrying")
        send(state.landed, state.base)
          .then(follow(state.message === undefined ? state.value : state.landed, state.landed))
          .catch(() => {});
      else if (state.name === "saving")
        Promise.allSettled(this.#sending)
          .then(() => send(state.value, state.base))
          .then(
            follow(
              state.queued && state.queued.message === undefined ? state.queued.value : state.value,
              state.value,
            ),
          )
          .catch(() => {});
    }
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
    this.#send(patch(rowId, columnId, after, before)).then(
      (outcome) => {
        const replay = this.#replays.get(key);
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
          if (replay) this.#history.giveBack(replay.direction, replay.step);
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
