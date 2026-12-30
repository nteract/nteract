/** What a table object sends an open tab (worker/table-host.ts,
 * viewer/table-feed.ts), one JSON object a frame:
 *
 * `hello`, then the whole table (`table`, `rows`…) or, when `resumed`, what the
 * tab `missed` since the edit it named, then `ready`, then each `change`. A
 * `missed` holds the values there are now, never one that has since gone.
 * `refused` comes instead of all of it, and `deleted` last of all: the table is
 * gone for good. */
import type { CellValue, TableColumn } from "./tables.ts";
import type { ForwardChange } from "./table-changes.ts";

/** How long one admission lasts. The tab opens its next socket before then. */
export const TABLE_LEASE_MS = 60_000;

export type TableFrame =
  | {
      t: "hello";
      seq: number;
      can_write: boolean;
      /** Whether this person may put the table on another Page. */
      can_share: boolean;
      placed: boolean;
      resumed: boolean;
    }
  | { t: "table"; title: string; columns: TableColumn[] }
  | { t: "rows"; rows: [id: string, position: string, cells: Record<string, CellValue>][] }
  | { t: "missed" | "change"; seq: number; change: ForwardChange }
  | { t: "ready"; seq: number }
  | { t: "deleted" }
  | { t: "refused"; status: number; code: string | null; message: string };
