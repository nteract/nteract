/**
 * How many rows each person may write to one table: ROW_BUDGET.rows at once,
 * given back evenly over ROW_BUDGET.ms. Cloudflare bills each row written, so
 * this bounds what a client stuck in a loop can cost.
 *
 * What a person has spent is kept with the table (`spent` in table-store.ts),
 * because an idle object is unloaded in less time than a refusal asks its caller
 * to wait. An entry that has drained is dropped.
 *
 * Undo spends from an allowance of its own. An agent acts as its person, so
 * they can still take back an edit that used up the first.
 */
import { TABLE_LIMITS, TableRefusal } from "../shared/tables.ts";

export const ROW_BUDGET = Object.freeze({ rows: TABLE_LIMITS.rows, ms: 60_000 });
const PER_MS = ROW_BUDGET.rows / ROW_BUDGET.ms;

/** Rows spent and not yet given back, as of `at`, by who spent them. */
export type RowsSpent = Record<string, { rows: number; at: number }>;

export const rowSpender = (principal: string, undoing: boolean) =>
  `${undoing ? "undo" : "edit"} ${principal}`;

/** `spent` once `spender` has written `rows` more, or a refusal. */
export function spendRows(spent: RowsSpent, spender: string, rows: number, now: number): RowsSpent {
  const next: RowsSpent = {};
  for (const [key, held] of Object.entries(spent)) {
    const left = held.rows - Math.max(0, now - held.at) * PER_MS;
    if (left > 0) next[key] = { rows: left, at: now };
  }
  const held = next[spender]?.rows ?? 0;
  // One edit can write more rows than the whole allowance: it adds rows and
  // deletes a column from all the others. It waits for a full one.
  const over = held + Math.min(rows, ROW_BUDGET.rows) - ROW_BUDGET.rows;
  if (over > 0)
    throw new TableRefusal(
      429,
      "table_rate_limited",
      `One person can write about ${ROW_BUDGET.rows.toLocaleString("en-US")} rows a minute to a table, and this edit would pass that. Nothing was written. Wait retry_after_ms, then send it again.`,
      { retry_after_ms: Math.max(1, Math.ceil(over / PER_MS)) },
    );
  if (rows > 0) next[spender] = { rows: held + rows, at: now };
  return next;
}
