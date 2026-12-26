/**
 * A Page host's live tables: which exist, and the document each is served
 * from. `host/table/<table_id>` is the only record of a table, so a host that
 * predates tables opens the Page and never loads them.
 *
 * A table's key is stored before its document is served, then the first write
 * lands through the journal. So every table a browser can have written to is
 * listed, for the next boot and for a purge. The genesis is fixed, so loading a
 * listed table whose genesis was never stored makes it. A table is never
 * released: a crash between the key and the first write leaves an empty table
 * that the write's retry fills, and that a new write to the id can use.
 */
import * as A from "@automerge/automerge/slim";
import { WRITTEN_FORMATS } from "../model/document-types.ts";
import { readTable, type TableDoc } from "../model/table-doc.ts";
import { MAX_TABLES, MAX_TABLE_HISTORY, type LiveTable } from "../shared/live-tables.ts";
import { derivedDocumentId, tableDocUuid } from "../shared/document-ids.ts";
import { HttpError } from "./auth.ts";
import { TABLE_MODULE, keyedDoc } from "./document-modules.ts";
import { TABLE_KEY_PREFIX, tableKey } from "./host-support.ts";
import { recoverDocumentMutations } from "./mutations.ts";
import { VIEW_ABSENT, viewStep, type ViewEvent } from "./view-lifecycle.ts";
import { type HostHandle, type ViewEntry } from "./page-host-types.ts";

export type PagesDurableObjectStorage = import("../types/pages.d.ts").PagesDurableObjectStorage;

/** What the tables use of their Page host (page-host.ts). */
export type TableHost = {
  readonly storage: PagesDurableObjectStorage;
  pageId(): string;
  /** Serve a table's document and import its genesis, a no-op once stored. */
  open(uuid: string): Promise<HostHandle>;
  /** Take a document id for a table. Throws when another kind has it. */
  claim(uuid: string): void;
  flushAll(): Promise<void>;
  /** Bytes of history stored for a document, and folding it into a snapshot. */
  historyBytes(documentId: string): number;
  compact(documentId: string): Promise<void>;
  editable(): boolean;
  /** A served table's rows, columns or title changed. */
  changed(renamed: boolean): void;
  assertNotAbandoned(): void;
};

export class PageTables {
  #host: TableHost;
  #entries = new Map<string, ViewEntry>();
  /** Runs creations one at a time, so the table cap is read and a key
   * written as one step. */
  #slots: Promise<unknown> = Promise.resolve();

  constructor(host: TableHost) {
    this.#host = host;
  }

  /** `[table_id, format]` of every table the host lists, by id. */
  async stored(): Promise<[string, number | undefined][]> {
    const keys = await this.#host.storage.list<{ format?: number }>({ prefix: TABLE_KEY_PREFIX });
    return [...keys]
      .map(([key, value]): [string, number | undefined] => [
        key.slice(TABLE_KEY_PREFIX.length),
        value?.format,
      ])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }

  /** Serve every stored table and replay its journal. One in a format this
   * build doesn't write stays unserved and still counts toward the cap. */
  async boot() {
    for (const [tableId, format] of await this.stored())
      if (format === WRITTEN_FORMATS[TABLE_MODULE.type])
        await this.#event(tableId, { type: "boot", recorded: true });
  }

  /** Table `tableId`'s document, or undefined while it isn't served. */
  doc(tableId: string): A.Doc<TableDoc> | undefined {
    const entry = this.#entries.get(tableId);
    return entry?.state.name === "ready"
      ? (entry.handle?.doc() as unknown as A.Doc<TableDoc> | undefined)
      : undefined;
  }

  read(tableId: string): LiveTable | undefined {
    const doc = this.doc(tableId);
    return doc && readTable(doc);
  }

  /** Table `tableId`'s title, or undefined while it isn't served. */
  title(tableId: string): string | undefined {
    const entry = this.#entries.get(tableId);
    return entry?.state.name === "ready" ? this.#title(entry) : undefined;
  }

  #title(entry: ViewEntry): string {
    return String((entry.handle?.doc() as unknown as Partial<TableDoc> | undefined)?.title ?? "");
  }

  handle(tableId: string): HostHandle | undefined {
    const entry = this.#entries.get(tableId);
    return entry?.state.name === "ready" ? entry.handle : undefined;
  }

  /** Ids of the tables served now, sorted. */
  ids(): string[] {
    return [...this.#entries]
      .filter(([, entry]) => entry.state.name === "ready")
      .map(([tableId]) => tableId)
      .sort();
  }

  /** The document ids of every table with a handle, for a flush. */
  documentIds(): string[] {
    return [...this.#entries.values()]
      .filter((entry) => entry.handle)
      .map((entry) => derivedDocumentId(entry.uuid));
  }

  /** The document ids of every table, stored or served, for a purge. */
  async allDocumentIds(): Promise<string[]> {
    const ids = new Set([...(await this.stored()).map(([id]) => id), ...this.#entries.keys()]);
    return Promise.all(
      [...ids].map(async (id) =>
        derivedDocumentId(
          this.#entries.get(id)?.uuid ?? (await tableDocUuid(this.#host.pageId(), id)),
        ),
      ),
    );
  }

  /** The UUID of table `tableId`'s document, whether or not it exists. */
  async uuid(tableId: string): Promise<string> {
    return this.#entries.get(tableId)?.uuid ?? tableDocUuid(this.#host.pageId(), tableId);
  }

  /** Refuse a table this build can't write, before anything is journaled. */
  async requireWritable(tableId: string) {
    const stored = await this.#host.storage.get<{ format?: number }>(tableKey(tableId));
    if (stored !== undefined && stored?.format !== WRITTEN_FORMATS[TABLE_MODULE.type])
      throw new HttpError(
        409,
        `The live table "${tableId}" is stored in a format this version of Pages doesn't open.`,
        "document_format_unsupported",
      );
  }

  /** Refuse a write to a table whose history is full, folding it first. The
   * write that reaches the limit is taken whole. */
  async requireRoom(tableId: string) {
    const entry = this.#entries.get(tableId);
    if (!entry?.handle) return;
    const id = derivedDocumentId(entry.uuid);
    if (this.#host.historyBytes(id) < MAX_TABLE_HISTORY) return;
    try {
      await this.#host.compact(id);
    } catch (error) {
      // Nothing is journaled yet, so the same call can be sent again.
      throw Object.assign(
        new HttpError(503, `The live table "${tableId}" couldn't be stored just now. Try again.`),
        { cause: error },
      );
    }
    if (this.#host.historyBytes(id) >= MAX_TABLE_HISTORY)
      throw new HttpError(
        409,
        `The live table "${tableId}" has no room for more edit history, so it is read-only. Copy its rows to a new table to go on.`,
        "table_full",
      );
  }

  /** Create table `tableId` unless it exists. `admit` runs in the slot, after
   * the cap is checked and before anything is stored. */
  create(tableId: string, admit: () => Promise<void>): Promise<void> {
    const run = this.#slots.then(async () => {
      const listed = (await this.stored()).map(([id]) => id);
      if (!listed.includes(tableId) && listed.length >= MAX_TABLES)
        throw Object.assign(
          new HttpError(
            400,
            `A Page holds up to ${MAX_TABLES} live tables, and this one holds ${listed.join(", ")}.`,
            "table_limit",
          ),
          { details: { table_ids: listed } },
        );
      await admit();
      if (!listed.includes(tableId)) {
        // Refuses an id the Page already serves as something else.
        this.#host.claim((await this.#entry(tableId)).uuid);
        await this.#host.storage.put(tableKey(tableId), {
          format: WRITTEN_FORMATS[TABLE_MODULE.type],
        });
        await this.#host.storage.sync?.();
      }
      await this.#event(tableId, { type: "create", recorded: true });
    });
    this.#slots = run.catch(() => {});
    return run;
  }

  /** Forget every table: the Page's documents are gone. */
  drop() {
    this.#entries.clear();
  }

  async #entry(tableId: string): Promise<ViewEntry> {
    const known = this.#entries.get(tableId);
    if (known) return known;
    const uuid = await tableDocUuid(this.#host.pageId(), tableId);
    // Another caller may have made it while the UUID was hashed.
    const concurrent = this.#entries.get(tableId);
    if (concurrent) return concurrent;
    const entry: ViewEntry = {
      uuid,
      handle: undefined,
      state: VIEW_ABSENT,
      queue: Promise.resolve(),
    };
    this.#entries.set(tableId, entry);
    return entry;
  }

  async #event(tableId: string, event: ViewEvent) {
    const entry = await this.#entry(tableId);
    const run = entry.queue.then(() => this.#step(tableId, entry, event));
    entry.queue = run.catch(() => {});
    return run;
  }

  async #step(tableId: string, entry: ViewEntry, event: ViewEvent): Promise<void> {
    const result = viewStep(entry.state, event);
    if (result.rejected)
      throw Error(`The table lifecycle refused ${event.type} in ${entry.state.name}`);
    entry.state = result.state;
    for (const effect of result.effects) {
      let done: ViewEvent;
      try {
        done = await this.#run(tableId, entry, effect);
      } catch (error) {
        entry.state = viewStep(entry.state, { type: "failed" }).state;
        throw error;
      }
      await this.#step(tableId, entry, done);
    }
  }

  async #run(
    tableId: string,
    entry: ViewEntry,
    effect: import("./view-lifecycle.ts").ViewEffect,
  ): Promise<ViewEvent> {
    const host = this.#host;
    if (effect !== "load") throw Error(`A table takes no ${effect}`);
    // Served from here on: a tab waiting for the table syncs it at once.
    entry.handle = await host.open(entry.uuid);
    host.assertNotAbandoned();
    let title = this.#title(entry);
    entry.handle.on?.("change", () => {
      const before = title;
      title = this.#title(entry);
      host.changed(title !== before);
    });
    if (host.editable())
      await recoverDocumentMutations(
        host.storage,
        entry.handle,
        () => host.flushAll(),
        keyedDoc(TABLE_MODULE, tableId),
      );
    return { type: "loaded" };
  }
}
