/**
 * One live table in its Durable Object's SQLite. The rows, the columns and the
 * log of what changed them are normative: nothing else can rebuild them.
 *
 * Every method is synchronous. A write runs in one `transactionSync`, so its
 * check, its rows, its log entry and its receipt land together or not at all,
 * and no other request can come between them.
 *
 * - `meta`: title, seq (edits made), row_count, bytes (of cells), log_bytes,
 *   and `home`, the Page document whose access rules the table follows.
 * - `columns`, `rows`: a row's cells are one JSON object by column id. An empty
 *   cell has no key. Both are ordered by fractional position.
 * - `log`: one entry per edit, its TableChange cut into `log_parts` since one
 *   SQLite value holds at most 2 MB. The oldest entries go once the log passes
 *   LOG_LIMITS, so history never makes a table read-only.
 * - `receipts`: the answer to each nonce'd write, for a retry.
 * - `places`: the Pages the table has been put on.
 */
import {
  TABLE_LIMITS,
  TableRefusal,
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
export type TableHome = { page_id: string; project_id: string | null };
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
};

export const LOG_LIMITS = Object.freeze({ entries: 5_000, bytes: 32 * 1024 * 1024 });
const RECEIPT_LIMIT = 1_000;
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
      "CREATE TABLE places (page_id TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID",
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

  /** Whether the object holds a table. Creates nothing. */
  exists(): boolean {
    const [table] = this.#sql
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
      .toArray();
    return !!table && this.#meta("home") !== undefined;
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
  get rowCount() {
    return this.#number("row_count");
  }
  get home(): TableHome {
    return JSON.parse(String(this.#meta("home"))) as TableHome;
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

  /** Create the table with its first edit. */
  create(
    home: TableHome,
    placed: string,
    edit: unknown,
    by: { actor: TableActor; at: number; receipt: { key: string; digest: string } },
  ): Committed {
    migrateObjectSchema(this.#storage as never, {
      table: "table_schema",
      migrations: MIGRATIONS,
    });
    return this.#storage.transactionSync(() => {
      this.#set("home", JSON.stringify(home));
      if (placed !== home.page_id) this.place(placed, by.at);
      return this.commit(edit, by);
    });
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

  /** The changes after `seq`, oldest first, or undefined when the log no longer
   * reaches back that far or would send more than the table itself. */
  since(seq: number): { seq: number; change: ForwardChange }[] | undefined {
    const now = this.seq;
    if (!Number.isSafeInteger(seq) || seq < 1 || seq > now) return undefined;
    const { count, bytes } = this.#sql
      .exec("SELECT count(*) AS count, sum(bytes) AS bytes FROM log WHERE seq > ?", seq)
      .one();
    if (Number(count) !== now - seq || Number(bytes) > this.#number("bytes") + 65_536)
      return undefined;
    return Array.from({ length: now - seq }, (_, index) => ({
      seq: seq + index + 1,
      change: forwardOf(this.#change(seq + index + 1)!),
    }));
  }

  /** The newest edits, newest first. */
  history(limit = 50, before = Number.MAX_SAFE_INTEGER): LogEntry[] {
    return this.#sql
      .exec(
        "SELECT seq, at, actor, counts, undoes FROM log WHERE seq < ? ORDER BY seq DESC LIMIT ?",
        before,
        limit,
      )
      .toArray()
      .map(({ seq, at, actor, counts, undoes }) => ({
        seq: Number(seq),
        at: Number(at),
        actor: JSON.parse(String(actor)) as TableActor,
        counts: JSON.parse(String(counts)) as CommitCounts,
        undoes: undoes === null ? null : Number(undoes),
      }));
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

  places(): string[] {
    return this.#sql
      .exec("SELECT page_id FROM places ORDER BY at, page_id")
      .toArray()
      .map(({ page_id }) => String(page_id));
  }
  /** Put the table on a Page. `check` only finds out whether it could be. */
  place(pageId: string, at: number, check = false) {
    const held = this.places();
    if (held.includes(pageId) || this.home.page_id === pageId) return;
    if (held.length >= TABLE_LIMITS.places)
      throw new TableRefusal(
        400,
        "invalid_table",
        `A table can be on at most ${TABLE_LIMITS.places} Pages.`,
      );
    if (!check) this.#sql.exec("INSERT INTO places (page_id, at) VALUES (?, ?)", pageId, at);
  }
  unplace(pageId: string) {
    this.#sql.exec("DELETE FROM places WHERE page_id = ?", pageId);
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
