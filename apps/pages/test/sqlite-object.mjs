import { DatabaseSync } from "node:sqlite";

// The real object refuses transaction control in SQL text and points at
// transactionSync; this matches its leading keywords, so `CREATE TRIGGER ...
// BEGIN ... END` still runs.
const transactionControl = /^\s*(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

/** A cursor over one statement's result, shaped like the Durable Object
 * SQL cursor: `toArray()`, `one()`, iteration, `columnNames` and
 * `rowsWritten`. The rows are read eagerly. */
class Cursor {
  #rows;
  #next = 0;
  constructor(rows, columnNames, rowsWritten) {
    this.#rows = rows;
    this.columnNames = columnNames;
    this.rowsWritten = rowsWritten;
  }
  toArray() {
    const rest = this.#rows.slice(this.#next);
    this.#next = this.#rows.length;
    return rest;
  }
  one() {
    const rows = this.toArray();
    if (rows.length !== 1)
      throw new Error(`Expected exactly one result from SQL query, but got ${rows.length}.`);
    return rows[0];
  }
  next() {
    return this.#next < this.#rows.length
      ? { done: false, value: this.#rows[this.#next++] }
      : { done: true, value: undefined };
  }
  [Symbol.iterator]() {
    return this;
  }
}

/** Real SQLite behind the subset of a SQLite Durable Object's `ctx.storage`
 * Pages uses: `sql.exec`, `sql.databaseSize` and `transactionSync`.
 * `transactionSync` commits when its callback returns, rolls back when it
 * throws, and nests through savepoints the way the real one does. Row
 * counts in `rowsWritten` are SQLite's change counts, which the real object
 * may count differently; tests must not depend on them. */
export class SqliteObjectStorage {
  #depth = 0;
  constructor(path = ":memory:") {
    this.sqlite = new DatabaseSync(path);
    const sqlite = this.sqlite;
    this.sql = {
      exec(query, ...bindings) {
        if (transactionControl.test(query))
          throw new Error(
            "To execute a transaction, please use the state.storage.transaction() or state.storage.transactionSync() APIs instead of the SQL BEGIN TRANSACTION or SAVEPOINT statements.",
          );
        const statement = sqlite.prepare(query);
        const columns = statement.columns().map((column) => column.name);
        if (!columns.length) {
          const { changes } = statement.run(...bindings);
          return new Cursor([], columns, Number(changes));
        }
        const before = totalChanges(sqlite);
        const rows = statement.all(...bindings).map((row) => ({ ...row }));
        return new Cursor(rows, columns, totalChanges(sqlite) - before);
      },
      get databaseSize() {
        return sqlite
          .prepare(
            "SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()",
          )
          .get().bytes;
      },
    };
  }
  transactionSync(fn) {
    const name = `tx_${this.#depth++}`;
    this.sqlite.exec(`SAVEPOINT ${name}`);
    try {
      const result = fn();
      this.sqlite.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      this.sqlite.exec(`ROLLBACK TO ${name}`);
      this.sqlite.exec(`RELEASE ${name}`);
      throw error;
    } finally {
      this.#depth--;
    }
  }
  /** Direct read for assertions. */
  rows(query, ...values) {
    return this.sqlite
      .prepare(query)
      .all(...values)
      .map((row) => ({ ...row }));
  }
  close() {
    this.sqlite.close();
  }
}

const totalChanges = (sqlite) => Number(sqlite.prepare("SELECT total_changes() AS n").get().n);

/** A fresh in-memory object storage, closed after the test. */
export function sqliteObject(t) {
  const storage = new SqliteObjectStorage();
  t.after(() => storage.close());
  return storage;
}
