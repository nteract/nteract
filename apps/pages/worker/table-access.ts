/**
 * What a Page's host says of a caller to a live table on that Page
 * (page-router.ts `/internal/table-access`), and the Page's own list of those
 * tables. The table's object decides with the answer (table-host.ts).
 *
 * The list is one key for each table that was ever put on the Page. It gives no
 * access. It is how a Page that is permanently deleted finds the tables to tell
 * (page-lifecycle-host.ts), so a table is recorded here before it counts as on
 * the Page, and a key stays when the table is taken off.
 */
import { agentFromProvenance } from "./client-provenance.ts";
import type { TableActor } from "./table-store.ts";

export type PageTableAccess = {
  page_id: string;
  title: string;
  can_write: boolean;
  /** Whether the Page's content has a node for the table that asked. */
  shows: boolean;
  /** Who owns the Page. For the table's object only, never for a caller. */
  owner: string;
  /** The Page's Project, and whether this is the Project's own content. */
  project_id: string | null;
  project_content: boolean;
  actor: TableActor;
};

/** Where a Page's host keeps the tables put on it. */
export const PAGE_TABLE_PREFIX = "host/table/";
/** The table object's host-only route for a Page that is gone for good. */
export const PAGE_GONE_PATH = "/internal/table/page-gone";
/** The table object's host-only route for a Page whose permanent deletion is
 * being previewed or confirmed (page-tables.ts). */
export const PAGE_LEAVING_PATH = "/internal/table/leaving";
/** The table object's route for every row, which only the gateway calls. */
export const TABLE_ROWS_PATH = "/internal/table/rows";
/** Whether the table is on the Page, and if so whether it goes with it: a table is
 * deleted with its home, and stays when a Page that shows it is. */
export type TableLeaving = { on: false } | { on: true; goes: boolean; title: string };

/** An authenticated caller as a table's history names them. */
export function tableActor(identity: {
  principal: string;
  driver?: unknown;
  displayName?: unknown;
  clientProvenance?: unknown;
}): TableActor {
  const { principal, driver, displayName, clientProvenance } = identity;
  const assertion = agentFromProvenance(
    clientProvenance as Parameters<typeof agentFromProvenance>[0],
  );
  return {
    principal,
    name: typeof displayName === "string" && displayName ? displayName : null,
    // "Browser" is a person in the web app (auth.ts driverLabel).
    agent:
      typeof driver === "string" && driver && driver !== "Browser"
        ? (assertion?.name ?? driver)
        : null,
  };
}
