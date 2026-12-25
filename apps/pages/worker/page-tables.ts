/**
 * The Page host's live tables: which ones exist, their documents, and the two
 * ways to write one.
 *
 * Storage and lifecycle are a view's. Each table is one `pages.table` document
 * under an id derived from the Page id and the table id, listed by the key
 * `host/table/<table_id>` → `{ format }`, and stepped by view-lifecycle.ts
 * `viewStep` (absent, storing, recording, ready, releasing). The key is
 * normative and is the table's only record: the Page record never names
 * `pages.table`, so a host that predates tables still opens the Page.
 *
 * A person's edit (`mutate`, POST /api/pages/<id>/table) and an agent's
 * (`write`, the edit_table tool) carry the same request and pass the same
 * validator (shared/tables.ts prepareTableMutation), against the stored table
 * the write is built on. The agent's is journaled under its nonce, so a retry
 * returns its receipt. The person's isn't: it sets cells to values, so
 * repeating it writes nothing. Neither names a Page revision, and neither
 * changes the Page document.
 */
import type { DurableObjectState } from "@cloudflare/workers-types";
import * as A from "@automerge/automerge";
import { WRITTEN_FORMATS } from "../model/document-types.ts";
import { requireSupportedSchema } from "../model/schema-features.ts";
import {
  applyTableMutation,
  readTable,
  spreadRows,
  tableReader,
  tableWritten,
  type TableDoc,
} from "../model/table-doc.ts";
import { LARGE_CHANGE_BYTES } from "../sync/load-stored.ts";
import { derivedDocumentId, tableDocUuid } from "../shared/document-ids.ts";
import {
  TABLE_LIMITS,
  TABLE_MUTATION_FIELDS,
  TABLE_QUERY_FIELDS,
  TableRefusal,
  prepareTableMutation,
  queryTable,
  validTableId,
  type PreparedTableMutation,
  type TableQuery,
} from "../shared/tables.ts";
import { HttpError, authenticate, logFailure, requireWrite } from "./auth.ts";
import { agentFromProvenance } from "./client-provenance.ts";
import { TABLE_MODULE, keyedDoc } from "./document-modules.ts";
import { PAGE_DOC, documentMutation, recoverDocumentMutations } from "./mutations.ts";
import type { DocumentHandle } from "./mutations.ts";
import { isHistoryCapacityError } from "./history-admission.ts";
import { requireJournalRoom } from "./operation-journal.ts";
import { loadedPageValue } from "./page-host-types.ts";
import type {
  HostHandle,
  PageHostRecord,
  PageIdentity,
  PageToolCall,
  ViewEntry,
} from "./page-host-types.ts";
import { pageState } from "./access.ts";
import { StateRateLimiter } from "./state-rate-limiter.ts";
import { VIEW_ABSENT, viewStep } from "./view-lifecycle.ts";
import type { ViewEffect, ViewEvent } from "./view-lifecycle.ts";

export const TABLE_KEY_PREFIX = "host/table/";
export const tableKey = (tableId: string) => `${TABLE_KEY_PREFIX}${tableId}`;

export interface PageTablesHost {
  readonly ctx: DurableObjectState;
  readonly env: import("./host-env.ts").HostEnv;
  readonly metadata: PageHostRecord | undefined;
  readonly policy?: import("./policy.ts").DocumentPolicy;
  readonly plain?: import("./plain-sync.ts").PlainSync;
  readonly repo?: import("../sync/host-handle.ts").HostRepo;
  readonly handle?: HostHandle;
  readonly recoveryBlocked: { message: string } | undefined;
  importDerived(module: typeof TABLE_MODULE, uuid: string): Promise<HostHandle>;
  assertNotAbandoned(): void;
  pageEditable(): boolean;
  flush(): Promise<void>;
}

/** A table edit's refusal with its status, code and details for the caller. */
function refusal(error: unknown): unknown {
  if (!(error instanceof TableRefusal)) return error;
  return Object.assign(
    new HttpError(error.status, error.message, error.code),
    error.details ? { details: error.details } : {},
  );
}

function requestedTable(args: Record<string, unknown>): string {
  if (!validTableId(args.table_id))
    throw new HttpError(
      400,
      "table_id is lowercase letters, digits, - and _, starting with a letter",
      "invalid_table",
    );
  return args.table_id;
}

const only = (args: Record<string, unknown>, names: readonly string[]) =>
  Object.fromEntries(
    names.flatMap((name) => (args[name] === undefined ? [] : [[name, args[name]]])),
  );

export class PageTables {
  readonly #host: PageTablesHost;
  readonly #entries = new Map<string, ViewEntry>();
  /** Slots are taken one at a time, so the cap is read and the key written as
   * one step. */
  #slots: Promise<unknown> = Promise.resolve();
  readonly #rate = new StateRateLimiter();
  /** Listed tables whose document or journal failed to open. Each is tried
   * again by the next request that names it. */
  readonly #unopened = new Set<string>();
  /** Tables an agent's write failed on, whose journaled intent may not have
   * been applied. It is, before the next write: a write built beside it would
   * merge with it later as if the two had been made at once. */
  readonly #unsettled = new Set<string>();
  /** Tables holding a journaled edit that their history has no room for. They
   * are read-only. */
  readonly #full = new Set<string>();

  constructor(host: PageTablesHost) {
    this.#host = host;
  }

  /** `[table_id, format]` of each table the host lists, whatever its format. */
  async stored(): Promise<[string, number | undefined][]> {
    const keys = await this.#host.ctx.storage.list<{ format?: number }>({
      prefix: TABLE_KEY_PREFIX,
    });
    return [...keys].map(([key, value]) => [key.slice(TABLE_KEY_PREFIX.length), value?.format]);
  }

  /** Open every listed table and replay its journal. A table in a format this
   * build doesn't write stays closed, and one no write landed in gives its
   * slot back, as a view does. A table that can't be opened doesn't keep its
   * Page from opening. */
  async boot() {
    for (const [tableId, format] of await this.stored()) {
      if (format !== WRITTEN_FORMATS[TABLE_MODULE.type]) continue;
      try {
        await this.#load(tableId);
      } catch (error) {
        this.#host.assertNotAbandoned();
        this.#unopened.add(tableId);
        logFailure(error, "table-open");
      }
    }
  }

  async #load(tableId: string) {
    const entry = await this.#entry(tableId);
    if (!this.#host.pageEditable() && !(await this.#documentStored(entry))) return;
    const opened = entry.state.name === "ready";
    await this.#tolerated(tableId, { type: "boot", recorded: true });
    if (!opened && this.doc(tableId) && !tableWritten(this.doc(tableId)))
      if (this.#host.pageEditable()) await this.#tolerated(tableId, { type: "release" });
    if (entry.state.name === "absent") this.#entries.delete(tableId);
  }

  /** Try again to open a table that boot couldn't, before anything reads it or
   * takes it for a new one. */
  async #reopen(tableId: string) {
    if (!this.#unopened.has(tableId)) return;
    try {
      await this.#load(tableId);
      this.#unopened.delete(tableId);
    } catch (error) {
      this.#host.assertNotAbandoned();
      logFailure(error, "table-open");
      throw Object.assign(
        new HttpError(
          503,
          `The table "${tableId}" couldn't be opened. Its rows are kept; try again shortly.`,
          "table_unavailable",
        ),
        { retryable: true },
      );
    }
  }

  /** The Page's documents are gone. */
  drop() {
    for (const entry of this.#entries.values()) {
      entry.handle = undefined;
      entry.state = viewStep(entry.state, { type: "drop" }).state;
    }
  }

  /** Table `tableId`'s document, or undefined while it isn't open. */
  doc(tableId: string): TableDoc | undefined {
    const entry = this.#entries.get(tableId);
    return entry?.state.name === "ready"
      ? (entry.handle?.doc() as unknown as TableDoc | undefined)
      : undefined;
  }

  has(tableId: string): boolean {
    return tableWritten(this.doc(tableId));
  }

  /** The ids of the tables a write has landed in, in order. */
  ids(): string[] {
    return [...this.#entries.keys()].filter((id) => this.has(id)).sort();
  }

  /** `{ [table_id]: documentId }` of those tables. */
  documentIds(): Record<string, string> {
    return Object.fromEntries(
      this.ids().map((id) => [id, derivedDocumentId(this.#entries.get(id)!.uuid)]),
    );
  }

  /** The document ids of every table the host serves, written or not. */
  servedDocumentIds(): string[] {
    return [...this.#entries.values()]
      .filter((entry) => entry.handle)
      .map((entry) => derivedDocumentId(entry.uuid));
  }

  /** The document ids to delete with the Page: listed tables and any served
   * one whose key wasn't written. Worked out from the list, since a deleted
   * Page boots without its handles. */
  async purgeIds(): Promise<string[]> {
    const ids = new Set([...(await this.stored()).map(([id]) => id), ...this.#entries.keys()]);
    return Promise.all(
      [...ids].map(async (id) => derivedDocumentId(await tableDocUuid(this.#pageId(), id))),
    );
  }

  /** read_table: one table's rows, or the Page's tables when it names none. */
  async read(args: Record<string, unknown>) {
    const query = only(args, TABLE_QUERY_FIELDS) as TableQuery;
    if (args.table_id === undefined) {
      if (Object.keys(query).length)
        throw new HttpError(400, "Name a table_id to read rows", "invalid_table");
      return {
        page_id: this.#pageId(),
        tables: this.ids().map((id) => {
          const reader = tableReader(this.doc(id)!);
          return {
            table_id: id,
            title: reader.title,
            row_count: reader.rowCount,
            columns: [...reader.columns.values()].map(({ id: column_id, name, type }) => ({
              column_id,
              name,
              type,
            })),
          };
        }),
      };
    }
    const tableId = requestedTable(args);
    await this.#reopen(tableId);
    const table = readTable(this.doc(tableId));
    if (!table) throw this.#missing(tableId);
    try {
      return { page_id: this.#pageId(), table_id: tableId, ...queryTable(table, query) };
    } catch (error) {
      throw refusal(error);
    }
  }

  /** A browser's table edit. Answers `{ ok, changed, seq }`: the browser shows
   * its own value until its synced copy reaches `seq`. `if_seq` refuses the
   * edit with `table_changed` unless the table is still at that count. */
  async mutate(request: Request, identity: PageIdentity, args: Record<string, unknown>) {
    requireWrite(identity);
    const tableId = requestedTable(args);
    this.#requireWritable(identity);
    const tripped = this.#rate.charge(identity.principal, tableId);
    if (tripped)
      throw new HttpError(
        429,
        `Too many table edits (${tripped} rate limit).`,
        "table_rate_limited",
      );
    const { if_seq: ifSeq, ...fields } = args;
    const edit = { table_id: tableId, ...fields };
    await this.#reopen(tableId);
    if (this.#unsettled.has(tableId)) await this.#recover(tableId);
    await this.#open(request, identity, tableId, edit);
    await this.#requireRoom(tableId);
    this.#readyRows(tableId, edit);
    const handle = loadedPageValue(this.#entries.get(tableId)?.handle, "table handle");
    let prepared: PreparedTableMutation | undefined;
    try {
      await handle.update((doc) => {
        const table = doc as unknown as TableDoc;
        // The request was worked out from the whole table, not one cell.
        if (ifSeq !== undefined && ifSeq !== table.seq)
          throw new TableRefusal(409, "table_changed", "The table changed since you read it.", {
            seq: table.seq,
          });
        const checked = prepareTableMutation(tableReader(table), edit);
        prepared = checked;
        if (!checked.changed && table.seq > 0) return doc;
        return A.change(doc, (draft) => applyTableMutation(draft as unknown as TableDoc, checked));
      });
    } catch (error) {
      throw isHistoryCapacityError(error) ? this.#noRoom(tableId) : refusal(error);
    }
    await this.#host.flush();
    return { ok: true, changed: !!prepared?.changed, seq: this.doc(tableId)?.seq ?? 0 };
  }

  /** An agent's edit_table, journaled under its nonce. */
  async write(request: Request, identity: PageIdentity, body: PageToolCall) {
    const args = body.arguments ?? {};
    const tableId = requestedTable(args);
    const edit = { table_id: tableId, ...only(args, TABLE_MUTATION_FIELDS) };
    const host = this.#host;
    const doc = keyedDoc(TABLE_MODULE, tableId);
    await this.#reopen(tableId);
    const entry = this.#entries.get(tableId);
    if (entry?.handle && host.pageEditable()) {
      await this.#recover(tableId);
      // A write that is still queued is part of the table this one builds on.
      await loadedPageValue(host.plain, "sync host").flush([derivedDocumentId(entry.uuid)]);
    }
    const uuid = entry?.uuid ?? (await tableDocUuid(this.#pageId(), tableId));
    let genesis: A.Doc<TableDoc> | undefined;
    const handle: DocumentHandle = {
      doc: () =>
        (this.doc(tableId) ?? (genesis ??= TABLE_MODULE.derived.genesis(uuid))) as unknown as A.Doc<
          Record<string, unknown>
        >,
      update: (fn, options) =>
        loadedPageValue(this.#entries.get(tableId)?.handle, "table handle").update(fn, options),
    };
    const pageDoc = () => loadedPageValue(host.handle, "document handle").doc();
    try {
      const receipt = await documentMutation({
        storage: host.ctx.storage,
        hostActorPrefix: loadedPageValue(host.plain, "sync host").hostActorPrefix,
        handle,
        doc,
        // One nonce lane for everything an agent writes to a Page.
        lane: PAGE_DOC,
        pageId: this.#pageId(),
        operation: body.operation,
        args,
        identity,
        writerAgent: agentFromProvenance(
          "clientProvenance" in identity ? identity.clientProvenance : undefined,
        ),
        baseRevision: () => undefined,
        guard: (input) => {
          requireSupportedSchema(pageDoc());
          return input;
        },
        schemaDoc: pageDoc,
        prepare: async () => {
          this.#requireWritable(identity);
          await this.#open(request, identity, tableId, edit);
          await this.#requireRoom(tableId);
          this.#readyRows(tableId, edit);
          this.#unsettled.add(tableId);
        },
        apply: (draft) => {
          try {
            // Checked against the stored table, not the draft: a draft reads
            // each cell through a proxy, which a large upsert would feel.
            const prepared = prepareTableMutation(
              tableReader(handle.doc() as unknown as TableDoc),
              edit,
            );
            const table = draft as unknown as TableDoc;
            applyTableMutation(table, prepared);
            return { table_id: tableId, changed: prepared.changed, rows: prepared.counts };
          } catch (error) {
            throw refusal(error);
          }
        },
        flush: () => host.flush(),
      });
      this.#unsettled.delete(tableId);
      return receipt;
    } catch (error) {
      throw isHistoryCapacityError(error) ? this.#noRoom(tableId) : error;
    } finally {
      if (genesis) A.free(genesis);
    }
  }

  /** Apply what the journal still holds for `tableId`. An edit its history has
   * no room for stays journaled, and the table is read-only. */
  async #recover(tableId: string) {
    const host = this.#host;
    const handle = this.#entries.get(tableId)?.handle;
    if (!handle || !host.pageEditable()) return;
    try {
      await recoverDocumentMutations(
        host.ctx.storage,
        handle,
        () => host.flush(),
        keyedDoc(TABLE_MODULE, tableId),
      );
      this.#unsettled.delete(tableId);
    } catch (error) {
      if (!isHistoryCapacityError(error)) throw error;
      this.#full.add(tableId);
    }
  }

  /** Refuse an edit to a table whose history is at its limit, before the
   * journal takes it. One request may pass the limit; the sync gate's is far
   * enough above it to take any request. */
  async #requireRoom(tableId: string) {
    const entry = this.#entries.get(tableId);
    if (!entry?.handle) return;
    if (this.#full.has(tableId)) throw this.#noRoom(tableId);
    const plain = loadedPageValue(this.#host.plain, "sync host");
    const document = derivedDocumentId(entry.uuid);
    const full = () => plain.historyBytes(document) >= TABLE_LIMITS.history;
    if (full()) await plain.compact(document);
    if (full()) throw this.#noRoom(tableId);
  }

  /** A table that has grown since it was loaded holds what was written to it in
   * blocks as long as those writes, so it is spread again for a large one. */
  #readyRows(tableId: string, edit: unknown) {
    const table = this.doc(tableId);
    if (table && JSON.stringify(edit).length >= LARGE_CHANGE_BYTES)
      spreadRows(table as unknown as A.Doc<unknown>);
  }

  #noRoom(tableId: string) {
    return new HttpError(
      409,
      `The table "${tableId}" has no room for more edit history, so it is read-only. Copy its rows to a new table to go on.`,
      "table_full",
    );
  }

  #pageId() {
    return loadedPageValue(this.#host.metadata, "metadata").pageId;
  }

  #requireWritable(identity: PageIdentity) {
    const host = this.#host;
    loadedPageValue(host.policy, "access policy").account(identity, true);
    if (pageState(host.metadata) !== "active" || host.recoveryBlocked)
      throw new HttpError(403, "Cannot edit tables on this Page", "table_read_only");
    requireSupportedSchema(loadedPageValue(host.handle, "document handle").doc());
  }

  #missing(tableId: string) {
    const ids = this.ids();
    return Object.assign(
      new HttpError(
        404,
        `No live table "${tableId}" on this Page, which holds ${ids.length ? ids.join(", ") : "none"}. To create it, send title and columns.`,
        "table_not_found",
      ),
      { details: { table_ids: ids } },
    );
  }

  /** Have table `tableId`'s document open, creating it for a request that
   * names a title and columns. Any other request to a table the Page doesn't
   * hold is refused, so a mistyped id never becomes a new table. The request
   * is checked against an empty table before the slot is taken. */
  async #open(request: Request, identity: PageIdentity, tableId: string, edit: unknown) {
    if (this.has(tableId)) return;
    const fields = edit as Record<string, unknown>;
    if (fields.title === undefined || fields.columns === undefined) throw this.#missing(tableId);
    const uuid = await tableDocUuid(this.#pageId(), tableId);
    const empty = TABLE_MODULE.derived.genesis(uuid);
    try {
      prepareTableMutation(tableReader(empty), edit);
    } catch (error) {
      throw refusal(error);
    } finally {
      A.free(empty);
    }
    const step = this.#slots.then(async () => {
      const stored = new Map(await this.stored());
      if (!stored.has(tableId) && stored.size >= TABLE_LIMITS.tables)
        throw new HttpError(
          400,
          `A Page holds up to ${TABLE_LIMITS.tables} live tables, and this one holds ${[...stored.keys()].join(", ")}.`,
          "table_limit",
        );
      if (stored.has(tableId) && stored.get(tableId) !== WRITTEN_FORMATS[TABLE_MODULE.type])
        throw new HttpError(
          409,
          `The table "${tableId}" is stored in a format this version of Pages doesn't open.`,
          "document_format_unsupported",
        );
      // Refused here, before a slot is taken, if the journal has no room.
      await requireJournalRoom(this.#host.ctx.storage, {
        bytes: 2 * JSON.stringify(edit).length + 4096,
      });
      // Access can change while the list is read.
      const current = await authenticate(request, this.#host.env);
      if (current.principal !== identity.principal)
        throw new HttpError(403, "Document access denied");
      loadedPageValue(this.#host.policy, "access policy").account(current, true);
      const entry = await this.#entry(tableId);
      if (entry.state.name === "releasing") await this.#event(tableId, { type: "release" });
      await this.#event(tableId, { type: "create", recorded: stored.has(tableId) });
    });
    this.#slots = step.catch(() => {});
    await step;
  }

  async #entry(tableId: string): Promise<ViewEntry> {
    const held = this.#entries.get(tableId);
    if (held) return held;
    const uuid = await tableDocUuid(this.#pageId(), tableId);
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

  #documentStored(entry: ViewEntry) {
    return loadedPageValue(this.#host.plain, "sync host").stored(derivedDocumentId(entry.uuid));
  }

  async #tolerated(tableId: string, event: ViewEvent) {
    try {
      await this.#event(tableId, event);
    } catch (error) {
      if (this.#entries.get(tableId)?.state.name !== "releasing") throw error;
      logFailure(error, "table-release");
    }
  }

  async #event(tableId: string, event: ViewEvent): Promise<void> {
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
        done = await this.#effect(tableId, entry, effect);
      } catch (error) {
        entry.state = viewStep(entry.state, { type: "failed" }).state;
        throw error;
      }
      await this.#step(tableId, entry, done);
    }
  }

  async #effect(tableId: string, entry: ViewEntry, effect: ViewEffect): Promise<ViewEvent> {
    const host = this.#host;
    switch (effect) {
      case "load":
      case "store":
        entry.handle = await host.importDerived(TABLE_MODULE, entry.uuid);
        host.assertNotAbandoned();
        if (effect === "load") {
          await this.#recover(tableId);
          return { type: "loaded" };
        }
        await loadedPageValue(host.plain, "sync host").flush([derivedDocumentId(entry.uuid)]);
        await host.ctx.storage.sync();
        return { type: "stored" };
      case "record":
        await host.ctx.storage.put(tableKey(tableId), {
          format: WRITTEN_FORMATS[TABLE_MODULE.type],
        });
        await host.ctx.storage.sync();
        return { type: "recorded" };
      case "release":
        entry.handle = undefined;
        await loadedPageValue(host.repo, "document repository").delete(
          derivedDocumentId(entry.uuid),
        );
        await host.ctx.storage.delete(tableKey(tableId));
        await host.ctx.storage.sync();
        return { type: "released" };
    }
  }
}
