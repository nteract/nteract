/**
 * One live table in its Durable Object's SQLite. The rows, the columns and the
 * log of what changed them are normative: nothing else can rebuild them.
 *
 * Every method is synchronous. A write runs in one `transactionSync`, so its
 * check, its rows, its log entry and its receipt land together or not at all,
 * and no other request can come between them.
 *
 * - `meta`: title, seq (edits made), row_count, bytes (of cells), log_bytes,
 *   `life`, the state in table-lifecycle.ts, which names the owner, and
 *   `listed`, what the catalog index last took of this table. Once the table is
 *   gone it is "" until the index has dropped its rows, then absent.
 * - `columns`, `rows`: a row's cells are one JSON object by column id. An empty
 *   cell has no key. Both are ordered by fractional position.
 * - `log`: one entry per edit, its TableChange cut into `log_parts` since one
 *   SQLite value holds at most 2 MB. The oldest entries go once the log passes
 *   LOG_LIMITS, so history never makes a table read-only.
 * - `receipts`: the answer to each nonce'd write, for a retry.
 * - `places`: the Pages the table is on. One with `held` 0 is being put there
 *   and gives nobody access.
 */
import {
  TABLE_LIMITS,
  TableRefusal,
  cellText,
  headingColumn,
  prepareTableMutation,
  queryTable,
  type CellValue,
  type ColumnType,
  type PreparedTableMutation,
  type TableColumn,
  type TableQuery,
  type TableRow,
} from "../shared/tables.ts";
import {
  changeOf,
  forwardOf,
  restorePositions,
  revertOf,
  type ForwardChange,
  type RestoredPositions,
  type RevertReader,
  type TableChange,
} from "../shared/table-changes.ts";
import { migrateObjectSchema } from "./object-sql-schema.ts";
import { TABLE_LEAVING_MS, type LeavingMark, type TableLeaving } from "./table-access.ts";
import {
  tableLifecycle,
  type TableDeletion,
  type TableLife,
  type TableLifeEvent,
} from "./table-lifecycle.ts";

type SqlValue = string | number | null;
export type SqlCursor = Iterable<Record<string, SqlValue>> & {
  one(): Record<string, SqlValue>;
  toArray(): Record<string, SqlValue>[];
};
export type TableStorage = {
  sql: { exec(query: string, ...bindings: unknown[]): SqlCursor };
  transactionSync<T>(closure: () => T): T;
};

/** Who made an edit, as the log shows it. */
export type TableActor = {
  principal: string;
  name: string | null;
  /** The agent or client that acted for them. */
  agent: string | null;
};
export type TablePlaceRow = { page_id: string; at: number };
export type CommitCounts = PreparedTableMutation["counts"];
export type Committed = {
  seq: number;
  changed: boolean;
  counts: CommitCounts;
  /** What open tabs apply. Absent when nothing changed. */
  forward?: ForwardChange;
};
export type LogEntry = {
  seq: number;
  at: number;
  actor: TableActor;
  counts: CommitCounts;
  /** The edit this one took back. */
  undoes: number | null;
  /** The rows it touched, when they are few enough to name. */
  rows?: LogRow[];
};
export type LogRow = {
  row_id: string;
  /** What its heading cell says, or null when that is empty. */
  name: string | null;
  change: "inserted" | "updated" | "deleted";
};

export const LOG_LIMITS = Object.freeze({ entries: 5_000, bytes: 32 * 1024 * 1024 });
/** History names the rows of an edit that touched at most this many, and whose
 * log entry is at most this many bytes, so listing it stays cheap. */
const NAMED = Object.freeze({ rows: 3, bytes: 64 * 1024, name: 80 });
const RECEIPT_LIMIT = 1_000;
/** How long an unfinished place keeps its room among TABLE_LIMITS.places. */
const HOLD_MS = 5 * 60_000;
/** UTF-16 units in one stored part of a log entry: at most 3 bytes each. */
const PART = 500_000;
const NO_COUNTS: CommitCounts = Object.freeze({
  inserted: 0,
  updated: 0,
  unchanged: 0,
  deleted: 0,
});

const MIGRATIONS = [
  {
    version: 1,
    name: "table",
    statements: [
      "CREATE TABLE meta (key TEXT PRIMARY KEY, value) WITHOUT ROWID",
      "CREATE TABLE columns (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, position TEXT NOT NULL) WITHOUT ROWID",
      "CREATE TABLE rows (id TEXT PRIMARY KEY, position TEXT NOT NULL, cells TEXT NOT NULL)",
      "CREATE INDEX rows_order ON rows (position, id)",
      "CREATE TABLE log (seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor TEXT NOT NULL, counts TEXT NOT NULL, undoes INTEGER, bytes INTEGER NOT NULL)",
      "CREATE TABLE log_parts (seq INTEGER NOT NULL, part INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (seq, part)) WITHOUT ROWID",
      "CREATE TABLE receipts (key TEXT PRIMARY KEY, digest TEXT NOT NULL, answer TEXT NOT NULL, seq INTEGER NOT NULL)",
      "CREATE TABLE places (page_id TEXT PRIMARY KEY, at INTEGER NOT NULL, held INTEGER NOT NULL, leaving INTEGER) WITHOUT ROWID",
    ],
  },
];

const parseCells = (text: SqlValue) => JSON.parse(String(text)) as Record<string, CellValue>;
const size = (text: string) => new TextEncoder().encode(text).byteLength;

export class TableStore {
  readonly #storage: TableStorage;
  readonly #sql: TableStorage["sql"];

  constructor(storage: TableStorage) {
    this.#storage = storage;
    this.#sql = storage.sql;
  }

  /** Where the table is in its life. Creates nothing. */
  life(): TableLife {
    const [table] = this.#sql
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
      .toArray();
    const held = table && this.#meta("life");
    return held ? (JSON.parse(String(held)) as TableLife) : { name: "absent" };
  }
  /** Whether the object holds a table people can reach. */
  exists(): boolean {
    return this.life().name === "live";
  }

  /** Take one step of the table's life. `write` runs in the same transaction as
   * the new state, and only when the step isn't refused. */
  step(event: TableLifeEvent, write?: () => void) {
    return this.#storage.transactionSync(() => {
      const result = tableLifecycle.step(this.life(), event);
      if (result.rejected) return result;
      this.#set("life", JSON.stringify(result.state));
      for (const effect of result.effects) if (effect.type === "wipe") this.#wipe();
      write?.();
      return result;
    });
  }

  /** Delete everything the table holds. Its `life` stays, and that the catalog
   * index is still to be told. */
  #wipe() {
    for (const name of ["rows", "columns", "log", "log_parts", "receipts", "places"])
      this.#sql.exec(`DELETE FROM ${name}`);
    this.#sql.exec("DELETE FROM meta WHERE key <> 'life'");
    this.#set("listed", "");
  }

  #meta(key: string): SqlValue | undefined {
    return this.#sql.exec("SELECT value FROM meta WHERE key = ?", key).toArray()[0]?.value;
  }
  #number(key: string) {
    return Number(this.#meta(key) ?? 0);
  }
  #set(key: string, value: SqlValue) {
    this.#sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", key, value);
  }

  get seq() {
    return this.#number("seq");
  }
  get title() {
    return String(this.#meta("title") ?? "");
  }
  /** What the catalog index holds of this table, as table-host.ts words it. */
  get listed() {
    return this.#meta("listed");
  }
  set listed(mark: SqlValue | undefined) {
    if (mark === undefined) this.#sql.exec("DELETE FROM meta WHERE key = 'listed'");
    else this.#set("listed", mark);
  }
  /** Bytes of cells. */
  get bytes() {
    return this.#number("bytes");
  }
  get rowCount() {
    return this.#number("row_count");
  }
  columns(): TableColumn[] {
    return this.#sql
      .exec("SELECT id, name, type, position FROM columns ORDER BY position, id")
      .toArray()
      .map(({ id, name, type, position }) => ({
        id: String(id),
        name: String(name),
        type: type as ColumnType,
        position: String(position),
      }));
  }

  /** Every row in display order, one at a time from storage. */
  *rows(): Generator<TableRow> {
    for (const row of this.#sql.exec("SELECT id, position, cells FROM rows ORDER BY position, id"))
      yield { id: String(row.id), position: String(row.position), cells: parseCells(row.cells) };
  }

  /** Every row in display order as `[id, cells]` JSON, joined by commas. */
  rowsJson(): string {
    const rows: string[] = [];
    for (const { id, cells } of this.#sql.exec("SELECT id, cells FROM rows ORDER BY position, id"))
      rows.push(`[${JSON.stringify(id)},${cells}]`);
    return rows.join(",");
  }

  /** Make the empty tables. Safe to repeat. */
  prepare() {
    migrateObjectSchema(this.#storage as never, {
      table: "table_schema",
      migrations: MIGRATIONS,
    });
  }

  /** Throw what the first edit would be refused for, and write nothing. */
  rehearse(edit: unknown, by: { actor: TableActor; at: number }) {
    const undone = new Error("rehearsed");
    try {
      this.#storage.transactionSync(() => {
        this.commit(edit, by);
        throw undone;
      });
    } catch (error) {
      if (error !== undone) throw error;
    }
  }

  /** Write the table on `pageId` with its first edit. */
  open(
    pageId: string,
    edit: unknown,
    by: { actor: TableActor; at: number; receipt: { key: string; digest: string } },
  ): Committed {
    this.#sql.exec("INSERT INTO places (page_id, at, held) VALUES (?, ?, 1)", pageId, by.at);
    return this.commit(edit, by);
  }

  /** Check `edit` against the table and write it. `ifSeq` refuses it unless the
   * table is still at that edit. */
  commit(
    edit: unknown,
    by: {
      actor: TableActor;
      at: number;
      ifSeq?: number;
      receipt?: { key: string; digest: string };
      undoes?: number;
      requestRows?: number;
      positions?: RestoredPositions;
    },
  ): Committed {
    return this.#storage.transactionSync(() => {
      const seq = this.seq;
      if (by.ifSeq !== undefined && by.ifSeq !== seq)
        throw new TableRefusal(409, "table_changed", "The table changed since you read it.", {
          seq,
        });
      const table = this.reader();
      const prepared = prepareTableMutation(table, edit, by.requestRows);
      if (by.positions) restorePositions(prepared, by.positions);
      let answer: Committed = { seq, changed: false, counts: prepared.counts };
      if (prepared.changed || seq === 0) {
        const change = changeOf(table, prepared);
        this.#write(change);
        this.#log(seq + 1, change, prepared.counts, by);
        this.#set("seq", seq + 1);
        answer = {
          seq: seq + 1,
          changed: true,
          counts: prepared.counts,
          forward: forwardOf(change),
        };
      }
      if (by.receipt) this.#keepReceipt(by.receipt, answer);
      return answer;
    });
  }

  /** The answer a nonce's write got, or undefined for a new one. */
  receipt({
    key,
    digest,
  }: {
    key: string;
    digest: string;
  }): (Committed & { kept?: number }) | undefined {
    const [held] = this.#sql
      .exec("SELECT digest, answer FROM receipts WHERE key = ?", key)
      .toArray();
    if (!held) return undefined;
    if (held.digest !== digest)
      throw new TableRefusal(409, "nonce_conflict", "This nonce was used for a different request");
    return JSON.parse(String(held.answer)) as Committed;
  }

  #keepReceipt({ key, digest }: { key: string; digest: string }, answer: Committed) {
    const { forward: _forward, ...kept } = answer;
    this.#sql.exec(
      "INSERT INTO receipts (key, digest, answer, seq) VALUES (?, ?, ?, ?)",
      key,
      digest,
      JSON.stringify(kept),
      answer.seq,
    );
    this.#sql.exec(
      "DELETE FROM receipts WHERE rowid <= (SELECT max(rowid) FROM receipts) - ?",
      RECEIPT_LIMIT,
    );
  }

  #write({ title, columns, rows }: TableChange) {
    if (title) this.#set("title", title[1]);
    for (const [id, [, after]] of Object.entries(columns ?? {}))
      if (after)
        this.#sql.exec(
          "INSERT OR REPLACE INTO columns (id, name, type, position) VALUES (?, ?, ?, ?)",
          id,
          after.name,
          after.type,
          after.position,
        );
      else this.#sql.exec("DELETE FROM columns WHERE id = ?", id);
    let bytes = this.#number("bytes");
    let count = this.rowCount;
    for (const [id, { position, cells: edits }] of Object.entries(rows ?? {})) {
      const [held] = this.#sql.exec("SELECT position, cells FROM rows WHERE id = ?", id).toArray();
      if (held) bytes -= size(String(held.cells));
      if (position?.[1] === null) {
        this.#sql.exec("DELETE FROM rows WHERE id = ?", id);
        count--;
        continue;
      }
      const cells = held ? parseCells(held.cells) : {};
      for (const [columnId, [, after]] of Object.entries(edits ?? {}))
        if (after === null) delete cells[columnId];
        else cells[columnId] = after;
      const text = JSON.stringify(cells);
      const length = size(text);
      if (length > TABLE_LIMITS.rowBytes)
        throw new TableRefusal(
          400,
          "invalid_cell",
          `Row "${id}" would hold ${length} bytes, and a row takes at most ${TABLE_LIMITS.rowBytes}.`,
          { row_id: id },
        );
      bytes += length;
      if (held)
        this.#sql.exec(
          "UPDATE rows SET position = ?, cells = ? WHERE id = ?",
          position?.[1] ?? held.position,
          text,
          id,
        );
      else {
        count++;
        this.#sql.exec(
          "INSERT INTO rows (id, position, cells) VALUES (?, ?, ?)",
          id,
          position?.[1] ?? "",
          text,
        );
      }
    }
    // An edit that makes a full table smaller always goes through.
    if (bytes > TABLE_LIMITS.bytes && bytes > this.#number("bytes"))
      throw new TableRefusal(
        409,
        "table_full",
        `This table is at its limit of ${TABLE_LIMITS.bytes / 2 ** 20} MiB. Delete rows, or start another table.`,
      );
    this.#set("bytes", bytes);
    this.#set("row_count", count);
  }

  #log(
    seq: number,
    change: TableChange,
    counts: CommitCounts,
    { actor, at, undoes }: { actor: TableActor; at: number; undoes?: number },
  ) {
    const data = JSON.stringify(change);
    const bytes = size(data);
    this.#sql.exec(
      "INSERT INTO log (seq, at, actor, counts, undoes, bytes) VALUES (?, ?, ?, ?, ?, ?)",
      seq,
      at,
      JSON.stringify(actor),
      JSON.stringify(counts),
      undoes ?? null,
      bytes,
    );
    for (let part = 0, from = 0; from < data.length; part++) {
      let to = Math.min(from + PART, data.length);
      // Half a surrogate pair isn't text SQLite can hold.
      if (to < data.length && /[\ud800-\udbff]/.test(data[to - 1])) to--;
      this.#sql.exec(
        "INSERT INTO log_parts (seq, part, data) VALUES (?, ?, ?)",
        seq,
        part,
        data.slice(from, to),
      );
      from = to;
    }
    let total = this.#number("log_bytes") + bytes;
    const drop = (entry: Record<string, SqlValue>) => {
      total -= Number(entry.bytes);
      this.#sql.exec("DELETE FROM log WHERE seq = ?", entry.seq);
      this.#sql.exec("DELETE FROM log_parts WHERE seq = ?", entry.seq);
    };
    this.#sql
      .exec("SELECT seq, bytes FROM log WHERE seq <= ?", seq - LOG_LIMITS.entries)
      .toArray()
      .forEach(drop);
    // The newest entry stays whatever its size, so the last edit can be undone.
    while (total > LOG_LIMITS.bytes) {
      const [oldest] = this.#sql
        .exec("SELECT seq, bytes FROM log WHERE seq < ? ORDER BY seq LIMIT 1", seq)
        .toArray();
      if (!oldest) break;
      drop(oldest);
    }
    this.#set("log_bytes", total);
  }

  #change(seq: number): TableChange | undefined {
    const parts = this.#sql
      .exec("SELECT data FROM log_parts WHERE seq = ? ORDER BY part", seq)
      .toArray();
    return parts.length
      ? (JSON.parse(parts.map(({ data }) => data).join("")) as TableChange)
      : undefined;
  }

  /** What a tab that holds the table as of `seq` lacks, or undefined when the
   * log no longer reaches back that far or the whole table is smaller.
   *
   * The log says only which cells, rows and columns were touched. Their values
   * are read from the table as it is, so a value that was since overwritten or
   * deleted is never sent: the reader may not have had access while it was there.
   * What was added and deleted again after `seq` isn't named at all. */
  since(seq: number): ForwardChange | undefined {
    const now = this.seq;
    if (!Number.isSafeInteger(seq) || seq < 1 || seq > now) return undefined;
    const { count, bytes } = this.#sql
      .exec("SELECT count(*) AS count, sum(bytes) AS bytes FROM log WHERE seq > ?", seq)
      .one();
    if (Number(count) !== now - seq || Number(bytes) > this.#number("bytes") + 65_536)
      return undefined;
    let titled = false;
    // Whether each was there at `seq`: its first change since says so.
    const columnsTouched = new Map<string, boolean>();
    const rowsTouched = new Map<string, { had: boolean; moved: boolean; cells: Set<string> }>();
    for (let at = seq + 1; at <= now; at++) {
      const { title, columns, rows } = this.#change(at)!;
      titled ||= !!title;
      for (const [id, [before]] of Object.entries(columns ?? {}))
        if (!columnsTouched.has(id)) columnsTouched.set(id, before !== null);
      for (const [id, { position, cells }] of Object.entries(rows ?? {})) {
        let row = rowsTouched.get(id);
        if (!row)
          rowsTouched.set(
            id,
            (row = { had: !position || position[0] !== null, moved: false, cells: new Set() }),
          );
        row.moved ||= !!position;
        for (const columnId of Object.keys(cells ?? {})) row.cells.add(columnId);
      }
    }
    const held = new Map(this.columns().map(({ id, ...fields }) => [id, fields]));
    const reader = this.reader();
    const change: ForwardChange = {};
    if (titled) change.title = this.title;
    const columns = [...columnsTouched].filter(([id, had]) => had || held.has(id));
    if (columns.length)
      change.columns = Object.fromEntries(columns.map(([id]) => [id, held.get(id) ?? null]));
    const rows: NonNullable<ForwardChange["rows"]> = {};
    for (const [id, { had, moved, cells }] of rowsTouched) {
      if (!reader.hasRow(id)) {
        if (had) rows[id] = null;
        continue;
      }
      const written = [...cells].filter((columnId) => held.has(columnId));
      if (!moved && !written.length) continue;
      rows[id] = {
        ...(moved && { p: reader.rowPosition(id) }),
        ...(written.length && {
          c: Object.fromEntries(
            written.map((columnId) => [columnId, reader.cell(id, columnId) ?? null]),
          ),
        }),
      };
    }
    if (Object.keys(rows).length) change.rows = rows;
    return change;
  }

  /** The newest edits, newest first, with the rows a small one touched.
   *
   * A row still in the table goes by its present name. One since deleted is
   * listed only when `gone` is set, for someone who could undo its deletion:
   * another reader may not have had access while it was there. */
  history(limit = 50, { gone = false } = {}): LogEntry[] {
    const heading = headingColumn(this.columns())?.id;
    const reader = this.reader();
    const label = (value: CellValue | null | undefined) => {
      const text = value == null ? "" : cellText(value).trim().split("\n", 1)[0];
      const letters = Array.from(text.slice(0, NAMED.name * 2));
      if (letters.length <= NAMED.name) return text || null;
      return `${letters.slice(0, NAMED.name - 1).join("")}…`;
    };
    // An edit older than a row's deletion takes the name the deletion logged.
    const lost = new Map<string, string | null>();
    const rowsOf = (seq: number, { inserted, updated, deleted }: CommitCounts): LogRow[] => {
      const touched = inserted + updated + deleted;
      if (!touched || touched > NAMED.rows) return [];
      const rows = Object.entries(this.#change(seq)?.rows ?? {});
      // A deleted column changes rows the edit didn't name.
      if (rows.length !== touched) return [];
      return rows.flatMap(([id, { position, cells }]) => {
        const change =
          position?.[1] === null ? "deleted" : position?.[0] === null ? "inserted" : "updated";
        const before = heading === undefined ? null : cells?.[heading]?.[0];
        if (change === "deleted") lost.set(id, label(before));
        if (reader.hasRow(id)) {
          const name = heading === undefined ? null : label(reader.cell(id, heading));
          return [{ row_id: id, name, change }];
        }
        return gone ? [{ row_id: id, name: lost.get(id) ?? null, change }] : [];
      });
    };
    return this.#sql
      .exec(
        "SELECT seq, at, actor, counts, undoes, bytes FROM log ORDER BY seq DESC LIMIT ?",
        limit,
      )
      .toArray()
      .map((entry) => {
        const seq = Number(entry.seq);
        const counts = JSON.parse(String(entry.counts)) as CommitCounts;
        const rows = Number(entry.bytes) <= NAMED.bytes ? rowsOf(seq, counts) : [];
        return {
          seq,
          at: Number(entry.at),
          actor: JSON.parse(String(entry.actor)) as TableActor,
          counts,
          undoes: entry.undoes === null ? null : Number(entry.undoes),
          ...(rows.length && { rows }),
        };
      });
  }

  /** Take back edit `seq`. What someone has changed since stays, and is counted
   * in `kept`. */
  undo(
    seq: number,
    {
      receipt,
      ...by
    }: { actor: TableActor; at: number; receipt?: { key: string; digest: string } },
  ): Committed & { kept: number } {
    return this.#storage.transactionSync(() => {
      const answer = this.#undo(seq, by);
      // Kept even when nothing moved: the same request later could find
      // something to take back.
      if (receipt) this.#keepReceipt(receipt, answer);
      return answer;
    });
  }

  #undo(seq: number, by: { actor: TableActor; at: number }): Committed & { kept: number } {
    const change = this.#change(seq);
    // The first edit made the table.
    if (!change || seq <= 1)
      throw new TableRefusal(404, "table_change_not_found", "That change is too old to undo.");
    const { edit, positions, kept } = revertOf(this.reader(), change);
    if (!edit) return { seq: this.seq, changed: false, counts: NO_COUNTS, kept };
    return {
      ...this.commit(edit, {
        ...by,
        undoes: seq,
        requestRows: TABLE_LIMITS.rows,
        positions,
      }),
      kept,
    };
  }

  query(input: TableQuery) {
    const ids = input.row_ids;
    // Named rows are looked up. Anything else reads the table through.
    const rows =
      Array.isArray(ids) && ids.length <= 50 ? this.#named(ids.map(String)) : this.rows();
    return queryTable(
      { title: this.title, columns: this.columns(), rowCount: this.rowCount, rows },
      input,
    );
  }

  #named(ids: string[]): TableRow[] {
    return this.#sql
      .exec(
        `SELECT id, position, cells FROM rows WHERE id IN (${ids.map(() => "?").join(", ") || "NULL"}) ORDER BY position, id`,
        ...ids,
      )
      .toArray()
      .map((row) => ({
        id: String(row.id),
        position: String(row.position),
        cells: parseCells(row.cells),
      }));
  }

  /** The Pages the table is on, oldest first. */
  places(): TablePlaceRow[] {
    return this.#sql
      .exec("SELECT page_id, at FROM places WHERE held = 1 ORDER BY at, page_id")
      .toArray()
      .map(({ page_id, at }) => ({ page_id: String(page_id), at: Number(at) }));
  }
  isOn(pageId: unknown): boolean {
    return this.places().some(({ page_id }) => page_id === pageId);
  }

  /** Start putting the table on a Page. `check` only finds out whether there is
   * room. It isn't on the Page until `placed`. */
  hold(pageId: string, at: number, check = false) {
    this.#sql.exec("DELETE FROM places WHERE held = 0 AND at < ?", at - HOLD_MS);
    const { count } = this.#sql
      .exec("SELECT count(*) AS count FROM places WHERE page_id <> ?", pageId)
      .one();
    if (Number(count) >= TABLE_LIMITS.places)
      throw new TableRefusal(
        400,
        "invalid_table",
        `A table can be on at most ${TABLE_LIMITS.places} Pages.`,
      );
    if (!check)
      this.#sql.exec(
        "INSERT INTO places (page_id, at, held) VALUES (?, ?, 0) ON CONFLICT (page_id) DO NOTHING",
        pageId,
        at,
      );
  }
  /** The Page recorded the table. False when the hold is gone, as when the Page
   * was deleted meanwhile. */
  placed(pageId: string): boolean {
    this.#sql.exec("UPDATE places SET held = 1 WHERE page_id = ?", pageId);
    return this.isOn(pageId);
  }
  /** The Page refused it. */
  unhold(pageId: string) {
    this.#sql.exec("DELETE FROM places WHERE page_id = ? AND held = 0", pageId);
  }
  /** Take the table off a Page. Never its last one, so nothing leaves a table
   * where nobody can open it. A Page being permanently deleted doesn't count. */
  unplace(pageId: string, at: number) {
    if (!this.isOn(pageId)) return;
    if (!this.#staysWithout(pageId, at))
      throw new TableRefusal(
        409,
        "table_last_place",
        "This is the only Page the table is on. Put it on another Page first, or delete the table.",
      );
    this.#sql.exec("DELETE FROM places WHERE page_id = ?", pageId);
  }
  /** Whether the table is on a Page besides `pageId` that isn't on its way out. */
  #staysWithout(pageId: string, at: number): boolean {
    const { count } = this.#sql
      .exec(
        "SELECT count(*) AS count FROM places WHERE held = 1 AND page_id <> ? AND (leaving IS NULL OR leaving < ?)",
        pageId,
        at - TABLE_LEAVING_MS,
      )
      .one();
    return Number(count) > 0;
  }

  /** What permanently deleting `pageId` would do to the table. `leave` also marks
   * that Page as on its way out, so another Page deleted before this one has said
   * it is gone is told that the table goes with it. `stay` takes the mark back. */
  leaving(pageId: string, at: number, mark: LeavingMark): TableLeaving {
    if (!this.exists() || !this.isOn(pageId)) return { on: false };
    if (mark !== "look")
      this.#sql.exec(
        "UPDATE places SET leaving = ? WHERE page_id = ?",
        mark === "leave" ? at : null,
        pageId,
      );
    return {
      on: true,
      goes: !this.#staysWithout(pageId, at),
      title: this.title,
      pages: this.places().length,
    };
  }

  /** The owner deletes the table. The Pages it was on are kept with the
   * tombstone, and nothing else is. */
  remove(by: Omit<TableDeletion, "pages">) {
    const pages = this.places().map(({ page_id }) => page_id);
    return this.step({ type: "ownerDeleted", deletion: { ...by, pages } });
  }

  /** The secret this table's deletion previews are signed with (trash.ts), kept
   * in `meta` so it goes with the table. */
  readonly secrets = {
    get: async (key: string) => {
      const held = this.#meta(key);
      return typeof held === "string" ? Uint8Array.from(JSON.parse(held) as number[]) : undefined;
    },
    put: async (key: string, value: Uint8Array) => {
      if (this.exists()) this.#set(key, JSON.stringify(Array.from(value)));
    },
  };

  /** A Page was permanently deleted. When it was the last one, the table goes
   * with it, in the same transaction. */
  pageGone(pageId: string) {
    return this.#storage.transactionSync(() => {
      const life = this.life();
      if (life.name === "creating")
        return life.page_id === pageId ? this.step({ type: "lastPageGone" }) : undefined;
      if (life.name !== "live") return undefined;
      this.#sql.exec("DELETE FROM places WHERE page_id = ?", pageId);
      return this.places().length ? undefined : this.step({ type: "lastPageGone" });
    });
  }

  /** The table as the validator and an undo read it: each lookup is one row
   * from storage, kept for as long as the reader is. */
  reader(): RevertReader {
    const held = new Map<string, { position: string; cells: Record<string, CellValue> } | null>();
    const row = (id: string) => {
      let found = held.get(id);
      if (found === undefined) {
        const [stored] = this.#sql
          .exec("SELECT position, cells FROM rows WHERE id = ?", id)
          .toArray();
        found = stored
          ? { position: String(stored.position), cells: parseCells(stored.cells) }
          : null;
        held.set(id, found);
      }
      return found;
    };
    let ids: string[] | undefined;
    return {
      title: this.title,
      columns: new Map(this.columns().map((column) => [column.id, column])),
      rowCount: this.rowCount,
      hasRow: (id) => !!row(id),
      cell: (rowId, columnId) => {
        const cells = row(rowId)?.cells;
        return cells && Object.hasOwn(cells, columnId) ? cells[columnId] : undefined;
      },
      rowPosition: (id) => row(id)?.position,
      rowIds: () =>
        (ids ??= this.#sql
          .exec("SELECT id FROM rows ORDER BY position, id")
          .toArray()
          .map(({ id }) => String(id))),
      lastRowId: () => {
        const [last] = this.#sql
          .exec("SELECT id FROM rows ORDER BY position DESC, id DESC LIMIT 1")
          .toArray();
        return last && String(last.id);
      },
      columnUsed: (columnId, except) => {
        for (const { id, cells } of this.rows())
          if (cells[columnId] !== undefined && !except(id)) return true;
        return false;
      },
    };
  }
}
