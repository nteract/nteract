/**
 * A person's edits to one live table on this tab: the interpreter for
 * table-cell-machine.ts, one machine per edited cell. It outlives the widget
 * that draws the table (table-replicas.ts holds it for the session), so a table
 * scrolled away or redrawn keeps a write that hasn't been confirmed.
 *
 * Adding, renaming and deleting rows and columns go through `run`, which
 * resolves once the host answers. They aren't shown before then.
 */
import { asyncScheduler, timer } from "rxjs";
import type { SchedulerLike, Subscription } from "rxjs";
import type { RowInput, TableMutation } from "../shared/tables.ts";
import { Store } from "./store.ts";
import { IDLE, tableCellMachine, unsaved } from "./table-cell-machine.ts";
import type { Cell, CellEffect, CellEvent, CellState } from "./table-cell-machine.ts";

export type TableSaveOutcome =
  | { status: "ok"; seq: number }
  | { status: "changed"; current: Cell }
  | { status: "refused"; message: string }
  | { status: "retryable"; message: string };
export type SaveTable = (request: TableMutation) => Promise<TableSaveOutcome>;

export const cellKey = (rowId: string, columnId: string) => `${rowId}\0${columnId}`;

export class TableEdits {
  /** Each cell with an edit that isn't confirmed and synced, by cellKey. */
  readonly cells$ = new Store<ReadonlyMap<string, CellState>>(new Map());
  readonly #tableId: string;
  readonly #save: SaveTable;
  readonly #scheduler: SchedulerLike;
  readonly #timers = new Map<string, Subscription>();
  #synced = 0;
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
    return [...this.cells$.snapshot().values()].some(unsaved);
  }

  step(rowId: string, columnId: string, event: CellEvent) {
    if (this.#closed) return;
    const key = cellKey(rowId, columnId);
    const result = tableCellMachine.step(this.state(rowId, columnId), event);
    if (result.rejected) return;
    this.cells$.update((cells) => {
      const next = new Map(cells);
      if (result.state.name === "idle") next.delete(key);
      else next.set(key, result.state);
      return next;
    });
    for (const effect of result.effects) this.#run(rowId, columnId, effect);
  }

  /** The synced copy reached mutation `seq`. */
  synced(seq: number) {
    this.#synced = seq;
    for (const [key, state] of this.cells$.snapshot()) {
      if (state.name !== "settling" || seq < state.seq) continue;
      const [rowId, columnId] = key.split("\0");
      this.step(rowId, columnId, { type: "synced", seq });
    }
  }

  /** One request that isn't a cell edit. */
  run(request: Omit<TableMutation, "table_id">): Promise<TableSaveOutcome> {
    return this.#save({ table_id: this.#tableId, ...request });
  }

  close() {
    this.#closed = true;
    for (const pending of this.#timers.values()) pending.unsubscribe();
    this.#timers.clear();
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
          this.step(rowId, columnId, { type: "timer", attempt: effect.attempt });
        }),
      );
      return;
    }
    const row: RowInput = {
      row_id: rowId,
      cells: { [columnId]: effect.value },
      expected: { [columnId]: effect.expected },
    };
    this.run({ patch_rows: [row] }).then(
      (outcome) => {
        if (outcome.status === "ok")
          this.step(rowId, columnId, { type: "saved", seq: outcome.seq, synced: this.#synced });
        else if (outcome.status === "changed")
          this.step(rowId, columnId, { type: "changed", current: outcome.current });
        else if (outcome.status === "refused")
          this.step(rowId, columnId, { type: "refused", message: outcome.message });
        else this.step(rowId, columnId, { type: "failed" });
      },
      () => this.step(rowId, columnId, { type: "failed" }),
    );
  }
}
