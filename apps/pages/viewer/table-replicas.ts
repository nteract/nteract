/**
 * A Page's live tables on this tab. Each is one read-only document found by the
 * id it derives from the Page and the table id (host-doc-replica.ts, as a view
 * is), beside this person's edits to it (table-edits.ts).
 *
 * A Page holds at most TABLE_LIMITS.tables, so every named table keeps its
 * document open for the session; there is no slot to wait for.
 */
import { combineLatest, distinctUntilChanged, map, shareReplay } from "rxjs";
import type { Observable } from "rxjs";
import { readTable, type RowCache } from "../model/table-doc.ts";
import { validTableId, type TableSnapshot } from "../shared/tables.ts";
import { reloadGate } from "./build-freshness.ts";
import { HostDocReplica } from "./host-doc-replica.ts";
import type { HostDocReplicaOptions } from "./host-doc-replica.ts";
import { TableEdits, type SaveTable } from "./table-edits.ts";

export type TableProjection =
  | { status: "pending" }
  | { status: "ready"; table: TableSnapshot }
  | { status: "unavailable"; sentence: string };
export type HeldTable = { table$: Observable<TableProjection>; edits: TableEdits };

const PENDING: TableProjection = Object.freeze({ status: "pending" });
const unavailable = (sentence: string): TableProjection =>
  Object.freeze({ status: "unavailable", sentence });
const MISSING = unavailable("This table isn't on this Page.");
const UNREADABLE = unavailable("This build can't show this table.");
const FAILED = unavailable("This table couldn't be loaded.");
const CLOSED = unavailable("This table isn't available.");

/** The rows already read, and the last document with what it came to. */
type Cache = RowCache & { last?: { doc: unknown; projection: TableProjection } };

function project(state: string | undefined, doc: unknown, cache: Cache): TableProjection {
  switch (state) {
    case "ready": {
      if (doc === undefined) return PENDING;
      if (cache.last?.doc === doc) return cache.last.projection;
      const table = readTable(doc, cache);
      const projection: TableProjection = table ? { status: "ready", table } : MISSING;
      cache.last = { doc, projection };
      return projection;
    }
    case "absent":
      return MISSING;
    case "unserved":
    case "unreadable":
      return UNREADABLE;
    case "failed":
      return FAILED;
    case "retired":
      return CLOSED;
  }
  return PENDING;
}

export class TableReplicas {
  readonly #tables = new Map<string, HeldTable & { replica: HostDocReplica }>();
  readonly #draft: { set(present: boolean): void; stop(): void };
  readonly #options: HostDocReplicaOptions & {
    documentId: (tableId: string) => Promise<string>;
    save: SaveTable;
  };

  constructor(
    options: HostDocReplicaOptions & {
      documentId: (tableId: string) => Promise<string>;
      save: SaveTable;
    },
    drafts: Pick<typeof reloadGate, "watchDrafts"> = reloadGate,
  ) {
    this.#options = options;
    this.#draft = drafts.watchDrafts();
  }

  hold(tableId: string): HeldTable | null {
    if (!validTableId(tableId)) return null;
    const held = this.#tables.get(tableId);
    if (held) return held;
    const { documentId, save, ...lookups } = this.#options;
    const replica = new HostDocReplica({ ...lookups, derive: () => documentId(tableId) });
    const edits = new TableEdits({ tableId, save, scheduler: lookups.scheduler });
    const cache: Cache = { columns: "", rows: new WeakMap() };
    const table$ = combineLatest([replica.state$.state$, replica.doc$]).pipe(
      map(([state, doc]) => project(state.name, doc, cache)),
      distinctUntilChanged(),
      shareReplay({ bufferSize: 1, refCount: false }),
    );
    const entry = { table$, edits, replica };
    this.#tables.set(tableId, entry);
    table$.subscribe((projection) => {
      if (projection.status === "ready") edits.synced(projection.table);
    });
    // An edit that exists only here holds back a reload onto a new build.
    const held$ = combineLatest([edits.cells$.state$, edits.typing$.state$, edits.working$.state$]);
    held$.subscribe(() => this.#draft.set(this.unsaved));
    replica.demand();
    if (lookups.linked?.()) replica.connected();
    return entry;
  }

  /** Whether any table holds a value that exists only in this tab. */
  get unsaved(): boolean {
    return [...this.#tables.values()].some(({ edits }) => edits.unsaved);
  }

  /** A connection was admitted: look every held table up on it. */
  connected() {
    for (const { replica } of this.#tables.values()) replica.connected();
  }

  retire() {
    this.#stop();
    for (const { replica } of this.#tables.values()) replica.retire();
  }

  close() {
    this.#stop();
    for (const { replica } of this.#tables.values()) replica.close();
  }

  #stop() {
    this.#draft.stop();
    for (const { edits } of this.#tables.values()) edits.close();
  }
}
