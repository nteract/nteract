/**
 * A person's edits to one live table on this tab: the interpreter for
 * table-cell-machine.ts, one machine per edited cell. It outlives the widget
 * that draws the table (table-replicas.ts holds it for the session), so a table
 * scrolled away or redrawn keeps a write that hasn't been confirmed.
 *
 * Adding, renaming and deleting rows and columns go through `run`, which
 * resolves once the host answers. They aren't shown before then.
 *
 * Confirmed edits go into the table's history (table-history.ts), and `undo`
 * and `redo` send them back the same ways.
 */
import { asyncScheduler, timer } from "rxjs";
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
import { TableHistory, type TableRequest, type TableStep } from "./table-history.ts";

export type TableSaveOutcome =
  | { status: "ok"; seq: number }
  | { status: "changed"; current: Cell }
  | { status: "refused"; message: string }
  | { status: "retryable"; message: string };
export type SaveTable = (request: TableMutation) => Promise<TableSaveOutcome>;
type Direction = "undo" | "redo";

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
  #replaying: Promise<unknown> = Promise.resolve();
  #table: TableSnapshot | undefined;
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
    this.#table = table;
    this.#rows = new Set(table.rows.map(({ id }) => id));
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

  /** One request that isn't a cell edit. `record` makes it something to undo. */
  async run(request: TableRequest, record?: TableStep): Promise<TableSaveOutcome> {
    const outcome = await this.#send(request);
    if (record && outcome.status === "ok") this.#history.record(record);
    return outcome;
  }

  /** Undo or redo the last edit the host confirmed. Resolves to a sentence for
   * the person when it couldn't, or null. A step that wasn't sent is dropped. */
  replay(direction: Direction): Promise<string | null> {
    const next = this.#replaying.then(async () => {
      // An edit made a moment ago counts once its answer is in.
      await Promise.allSettled(this.#sending);
      const step = this.#history.take(direction);
      const table = this.#table;
      if (!step || !table || this.#closed) return null;
      if (step.type === "cell") {
        const { rowId, columnId } = step;
        if (this.#gone(rowId, columnId)) return "That cell's row or column has been deleted.";
        if (this.state(rowId, columnId).name === "conflict") return null;
        this.#replays.set(cellKey(rowId, columnId), { direction, step });
        const [from, to] =
          direction === "undo" ? [step.after, step.before] : [step.before, step.after];
        this.#step(rowId, columnId, { type: "commit", value: to, base: from });
        return null;
      }
      const plan = direction === "undo" ? step.back(table) : step.forward(table);
      if (typeof plan === "string") return plan;
      for (const request of plan) {
        const outcome = await this.#send(request);
        if (outcome.status !== "ok")
          return "message" in outcome ? outcome.message : "Someone changed that first.";
      }
      this.#history.settle(direction, step);
      return null;
    });
    this.#replaying = next.catch(() => {});
    return next;
  }

  dismissLost() {
    this.lost$.update(() => []);
  }

  /** Stop. A write that is waiting to be retried goes out once more, since
   * nothing here will hold it. */
  close() {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#timers.values()) pending.unsubscribe();
    this.#timers.clear();
    for (const [key, state] of this.cells$.snapshot()) {
      if (state.name !== "retrying" || state.message !== undefined) continue;
      const [rowId, columnId] = key.split("\0");
      // Either value may be there: the last one sent, or what it replaced.
      this.#send(patch(rowId, columnId, state.landed, state.base)).then(
        () =>
          state.value === state.landed
            ? undefined
            : this.#send(patch(rowId, columnId, state.value, state.landed)),
        () => {},
      );
    }
  }

  #gone(rowId: string, columnId: string) {
    const table = this.#table;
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

  #send(request: TableRequest): Promise<TableSaveOutcome> {
    const sending = this.#save({ table_id: this.#tableId, ...request });
    this.#sending.add(sending);
    const sent = () => this.#sending.delete(sending);
    sending.then(sent, sent);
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
            synced: this.#table?.seq ?? 0,
          });
        } else if (outcome.status === "changed")
          this.#step(rowId, columnId, { type: "changed", current: outcome.current });
        else if (outcome.status === "refused")
          this.#step(rowId, columnId, { type: "refused", message: outcome.message });
        else this.#step(rowId, columnId, { type: "failed" });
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
