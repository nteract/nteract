// A Page's live tables on this replica: one HostDocReplica
// (host-doc-replica.ts) per table id, found by the id derived from the Page
// id and the table id, as a view's is. Unlike a view, a table is written
// here: a person's edits go straight into its document and sync to the host.
//
// A table opens when something first holds it and stays open until the session
// closes, so an edit is never dropped with an embed that scrolled away. The
// host holds at most MAX_TABLES per Page, and an id it doesn't hold costs one
// lookup that waits on the host.
//
// Which tables hold edits the host hasn't acknowledged is known here, for the
// session's save receipts: `heads()` names what a receipt asks the host for,
// `acknowledged()` records its answer, and `unsaved` lists the rest. A tab
// can close with edits still in its store. The session records those table
// ids, and `resume()` opens them on the next connection to send them.
import {
  BehaviorSubject,
  asyncScheduler,
  combineLatest,
  distinctUntilChanged,
  map,
  of,
  type Observable,
  type SchedulerLike,
} from "rxjs";
import * as A from "@automerge/automerge";
import { TABLE_FORMAT, readTable } from "../model/table-doc.ts";
import { validTableId, type LiveTable } from "../shared/live-tables.ts";
import { HostDocReplica, type HostDocReplicaOptions } from "./host-doc-replica.ts";
import type { HostDocOpenState } from "./host-doc-open-machine.ts";

export type TableUnavailableReason = "missing" | "failed" | "closed" | "unsupported";
export type TableProjection =
  | Readonly<{ status: "loading"; notice: string }>
  | Readonly<{ status: "unavailable"; reason: TableUnavailableReason; notice: string }>
  | Readonly<{ status: "ready"; table: LiveTable; notice: string }>;
export type TableHeads = Record<string, string[]>;

/** What the replicas need of a synced document (sync/client.ts ClientHandle). */
export type TableHandle = {
  documentId: string;
  doc(): Record<string, unknown> | undefined;
  on(event: "change", handler: () => void): void;
  off?(event: "change", handler: () => void): void;
};
export type TableReplicasOptions<Handle extends TableHandle> = Omit<
  HostDocReplicaOptions,
  "find" | "derive"
> & {
  pageId: string;
  tableDocumentId: (pageId: string, tableId: string) => string | Promise<string>;
  find: (id: string, options: Parameters<HostDocReplicaOptions["find"]>[1]) => Promise<Handle>;
  /** Delete a document's bytes on this replica. */
  forget: (id: string) => Promise<void>;
  /** An edited table moved, by an edit here or a change from the host. */
  changed: () => void;
};
type Entry<Handle> = {
  replica: HostDocReplica;
  handle: Handle | undefined;
  notice$: BehaviorSubject<string>;
  view$: Observable<TableProjection>;
  /** Whether this session wrote it, or owes the host a stored edit. */
  edited: boolean;
  saved: readonly string[];
};

/** Refusals the host would repeat for the same changes. */
const REFUSED = new Set(["invalid_table", "history_capacity", "malformed_change", "actor_claimed"]);
export const TABLE_REFUSED =
  "Your last edits to this table couldn’t be saved, so it shows the saved version.";
export const TABLE_FULL =
  "This table has no room for more edits, so some of your last ones weren’t saved. Copy its rows to a new table to go on.";

const CLOSED: TableProjection = Object.freeze({
  status: "unavailable",
  reason: "closed",
  notice: "",
});

function projection(
  state: HostDocOpenState,
  doc: Record<string, unknown> | undefined,
  notice: string,
): TableProjection {
  if (doc) {
    const table = readTable(doc);
    if (table) return { status: "ready", table, notice };
    // A later build's table. The Page's stamp makes the Page read-only here.
    return { status: "unavailable", reason: "unsupported", notice };
  }
  switch (state.name) {
    case "absent":
      return state.attempt === undefined
        ? { status: "loading", notice }
        : { status: "unavailable", reason: "missing", notice };
    case "failed":
      return { status: "unavailable", reason: "failed", notice };
    case "unserved":
    case "unreadable":
      return { status: "unavailable", reason: "unsupported", notice };
    case "retired":
      return { status: "unavailable", reason: "closed", notice };
    default:
      return { status: "loading", notice };
  }
}

const same = (a: TableProjection, b: TableProjection) =>
  a.status === b.status &&
  a.notice === b.notice &&
  (a.status !== "ready" || a.table === (b as typeof a).table) &&
  (a.status !== "unavailable" || a.reason === (b as typeof a).reason);

const sameHeads = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((head) => b.includes(head));

export class TableReplicas<Handle extends TableHandle> {
  #entries = new Map<string, Entry<Handle>>();
  #options: TableReplicasOptions<Handle>;
  /** Tables whose stored edits an earlier session left unsent. */
  #owed = new Set<string>();
  #retired = false;

  constructor(options: TableReplicasOptions<Handle>) {
    this.#options = options;
  }

  /** Follow table `tableId`, opening it on first use. */
  hold(tableId: string): Observable<TableProjection> {
    if (!validTableId(tableId))
      return of({ status: "unavailable", reason: "missing", notice: "" } as const);
    if (this.#retired) return of(CLOSED);
    return this.#open(tableId).view$;
  }

  /** The table's document, for a write, while it is open. */
  handle(tableId: string): Handle | undefined {
    const entry = this.#entries.get(tableId);
    return entry?.replica.doc?.format === TABLE_FORMAT ? entry.handle : undefined;
  }

  /** Count table `tableId` among those a save receipt must cover. Call it
   * before the write that changes the table. */
  edit(tableId: string) {
    const entry = this.#entries.get(tableId);
    if (!entry) return;
    if (!entry.edited) {
      entry.edited = true;
      entry.saved = this.#headsOf(entry);
    }
    if (entry.notice$.getValue()) entry.notice$.next("");
  }

  /** The current heads of every table edited here, by table id. */
  heads(): TableHeads {
    const heads: TableHeads = {};
    for (const [tableId, entry] of this.#entries) {
      if (!entry.edited || !entry.replica.doc) continue;
      heads[tableId] = this.#headsOf(entry);
    }
    return heads;
  }

  /** The host stored everything up to `heads`. */
  acknowledged(heads: TableHeads) {
    for (const [tableId, saved] of Object.entries(heads)) {
      const entry = this.#entries.get(tableId);
      if (entry) entry.saved = saved;
      this.#owed.delete(tableId);
    }
  }

  /** Tables holding edits the host hasn't acknowledged, sorted. */
  get unsaved(): string[] {
    const ids = new Set(this.#owed);
    for (const [tableId, entry] of this.#entries)
      if (entry.edited && entry.replica.doc && !sameHeads(this.#headsOf(entry), entry.saved))
        ids.add(tableId);
    return [...ids].sort();
  }

  /** An earlier session stored edits to `tableIds` that the host may not
   * have. Each opens on the next connection and joins the save receipts. */
  resume(tableIds: unknown) {
    if (!Array.isArray(tableIds)) return;
    for (const tableId of tableIds) if (validTableId(tableId)) this.#owed.add(tableId);
  }

  /** A connection was admitted: every open table syncs or is looked up on
   * it, and so is every table owed an edit. */
  connected() {
    for (const entry of this.#entries.values()) entry.replica.connected();
    for (const tableId of this.#owed) this.#open(tableId);
  }

  /** The host refused changes to the document `doc` names (its tree id in
   * hex). One of these tables with a refusal that a resend would meet again
   * drops this replica's copy and reads the host's: edits made on top of a
   * refused one could never be saved. */
  async refused({ code, doc }: { code: string; doc: string }, treeOf: (id: string) => string) {
    if (!REFUSED.has(code)) return false;
    for (const [tableId, entry] of this.#entries) {
      const id = entry.handle?.documentId;
      if (!id || treeOf(id) !== doc) continue;
      entry.replica.close();
      entry.handle = undefined;
      entry.edited = false;
      this.#owed.delete(tableId);
      entry.notice$.next(code === "history_capacity" ? TABLE_FULL : TABLE_REFUSED);
      this.#options.changed();
      await this.#options.forget(id);
      if (!this.#retired && this.#options.linked?.()) entry.replica.connected();
      return true;
    }
    return false;
  }

  /** The Page's documents are retiring: nothing opens again. */
  retire() {
    this.#retired = true;
    for (const entry of this.#entries.values()) entry.replica.retire();
  }

  /** The connection closed and no other follows. */
  halt() {
    for (const entry of this.#entries.values()) entry.replica.halt();
  }

  /** The Page's replica closed or is being replaced. */
  close() {
    for (const entry of this.#entries.values()) {
      entry.replica.close();
      entry.handle = undefined;
      entry.edited = false;
      entry.saved = [];
    }
    this.#owed.clear();
  }

  #headsOf(entry: Entry<Handle>): string[] {
    const doc = entry.replica.doc;
    return doc ? A.getHeads(doc as A.Doc<unknown>) : [];
  }

  #open(tableId: string): Entry<Handle> {
    const known = this.#entries.get(tableId);
    if (known) return known;
    const { pageId, tableDocumentId, find, changed, forget: _forget, ...options } = this.#options;
    const notice$ = new BehaviorSubject("");
    const replica = new HostDocReplica({
      scheduler: asyncScheduler,
      ...options,
      find: async (id, lookup) => {
        const handle = await find(id, lookup);
        entry.handle = handle;
        return handle;
      },
      derive: () => tableDocumentId(pageId, tableId),
    });
    const entry: Entry<Handle> = {
      replica,
      handle: undefined,
      notice$,
      view$: combineLatest([replica.state$.state$, replica.doc$, notice$]).pipe(
        map(([state, doc, notice]) => projection(state, doc, notice)),
        distinctUntilChanged(same),
      ),
      edited: false,
      saved: [],
    };
    this.#entries.set(tableId, entry);
    // Open for the session: the table asks again on each connection.
    replica.demand();
    if (options.linked?.()) replica.connected();
    replica.doc$.subscribe((doc) => {
      if (!doc) return;
      // The host hasn't said it holds this copy's edits: nothing is saved.
      if (this.#owed.has(tableId)) entry.edited = true;
      if (entry.edited) changed();
    });
    return entry;
  }
}
