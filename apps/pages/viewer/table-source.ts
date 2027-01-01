/**
 * Live tables as named sources. A view or a chart binds one by its table_id, where
 * it would name a source, and reads it here from the rows this tab already holds
 * (table-replicas.ts). An edit downloads nothing and changes only the data.
 */
import { asyncScheduler, distinctUntilChanged, filter, map, of, throttleTime } from "rxjs";
import type { Observable, SchedulerLike } from "rxjs";
import type { ColumnSet } from "@nteract/output-frame";
import { PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.ts";
import { snapshotColumns } from "../shared/table-columns.ts";
import type { TableSnapshot } from "../shared/tables.ts";
import type { ProjectedSource } from "./page-source-store.ts";
import type { TableReplicas } from "./table-replicas.ts";

/** The least time between two versions of one table, so a burst of edits draws a
 * chart a few times a second at most. The last edit always arrives. */
const VERSION_MS = 500;

export type LiveTableSources = Pick<TableReplicas, "hold" | "place"> & {
  /** The table's versions: null when this person can't read it, and nothing until
   * the host has answered. */
  versions(tableId: string): Observable<ProjectedSource | null>;
  /** The version `versions` last gave, or null. */
  current(tableId: string): ProjectedSource | null;
  columns(tableId: string): ColumnSet;
  /** What to say in place of a table with no version. */
  missing(tableId: string): string;
};

export const TABLE_MISSING = "This live table isn't here, or you can't read it.";

type Held = { source: ProjectedSource; table: TableSnapshot; columns?: ColumnSet };

export function liveTableSources(
  tables: Pick<TableReplicas, "hold" | "place">,
  { scheduler = asyncScheduler }: { scheduler?: SchedulerLike } = {},
): LiveTableSources {
  const held = new Map<string, Held>();
  const deleted = new Set<string>();
  return {
    hold: (tableId) => tables.hold(tableId),
    place: (tableId) => tables.place(tableId),
    missing: (tableId) =>
      deleted.has(tableId) ? "This table was permanently deleted." : TABLE_MISSING,
    versions(tableId) {
      const table = tables.hold(tableId);
      if (!table) return of(null);
      return table.table$.pipe(
        filter(({ status }) => status !== "pending"),
        throttleTime(VERSION_MS, scheduler, { leading: true, trailing: true }),
        map((projection) => {
          if (projection.status !== "ready") {
            held.delete(tableId);
            if (projection.status === "deleted") deleted.add(tableId);
            return null;
          }
          const { table: snapshot } = projection;
          const now = held.get(tableId);
          if (now?.table === snapshot) return now.source;
          const revision = String(snapshot.seq);
          const source: ProjectedSource = Object.freeze({
            source_id: tableId,
            name: snapshot.title,
            asset_id: `${tableId}@${revision}`,
            media_type: PARQUET_MEDIA_TYPE,
            revision,
            set_at: "",
            pins: Object.freeze({}),
          });
          held.set(tableId, { source, table: snapshot });
          return source;
        }),
        distinctUntilChanged(),
      );
    },
    current: (tableId) => held.get(tableId)?.source ?? null,
    columns(tableId) {
      const now = held.get(tableId);
      if (!now) throw Error("This live table can't be read now.");
      return (now.columns ??= snapshotColumns(now.table));
    },
  };
}
