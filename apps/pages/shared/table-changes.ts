/**
 * What one accepted edit did to a live table, as plain data.
 *
 * A `TableChange` holds each value before and after, so one record serves three
 * uses: the table's log keeps it, `forwardOf` cuts it down to what an open tab
 * needs, and `revertOf` works out the edit that takes it back. The table object
 * (worker/table-store.ts) and the viewer (viewer/table-feed.ts) share this file,
 * so a tab that applies a change holds what the object stored.
 */
import type {
  CellValue,
  ColumnType,
  PreparedTableMutation,
  RowInput,
  TableColumn,
  TableMutation,
  TableReader,
  TableRow,
  TableSnapshot,
} from "./tables.ts";

export type ColumnFields = { name: string; type: ColumnType; position: string };
type Pair<T> = [before: T, after: T];
/** A row made by the change has no position before it, and a deleted one none
 * after. A cell that was or is empty is null. */
export type RowChange = {
  position?: Pair<string | null>;
  cells?: Record<string, Pair<CellValue | null>>;
};
export type TableChange = {
  title?: Pair<string>;
  columns?: Record<string, Pair<ColumnFields | null>>;
  rows?: Record<string, RowChange>;
};
/** The change as a tab applies it: new values only, null for what is gone. */
export type ForwardChange = {
  title?: string;
  columns?: Record<string, ColumnFields | null>;
  rows?: Record<string, { p?: string; c?: Record<string, CellValue | null> } | null>;
};

const fieldsOf = ({ name, type, position }: TableColumn): ColumnFields => ({
  name,
  type,
  position,
});

/** What writing `prepared` to `table` changes. Read before it is written. */
export function changeOf(table: TableReader, prepared: PreparedTableMutation): TableChange {
  const change: TableChange = {};
  if (prepared.title !== undefined) change.title = [table.title, prepared.title];

  const columns: NonNullable<TableChange["columns"]> = {};
  for (const id of prepared.deleteColumns) columns[id] = [fieldsOf(table.columns.get(id)!), null];
  for (const [id, next] of prepared.columns) {
    const held = table.columns.get(id);
    const before = held ? fieldsOf(held) : null;
    const base = before ?? { name: id, type: "text" as const, position: "" };
    columns[id] = [before, { ...base, ...next }];
  }
  if (Object.keys(columns).length) change.columns = columns;

  const rows = new Map<string, RowChange>();
  const rowOf = (id: string) => {
    let row = rows.get(id);
    if (!row) rows.set(id, (row = {}));
    return row;
  };
  const cell = (rowId: string, columnId: string, after: CellValue | null) => {
    const before = table.cell(rowId, columnId) ?? null;
    if (before === after) return;
    const row = rowOf(rowId);
    (row.cells ??= {})[columnId] = [before, after];
  };
  for (const id of prepared.deleteRows) {
    rowOf(id).position = [table.rowPosition(id) ?? "", null];
    for (const columnId of table.columns.keys()) cell(id, columnId, null);
  }
  for (const [id, next] of prepared.rows) {
    const before = table.rowPosition(id) ?? null;
    if (next.position !== undefined && next.position !== before)
      rowOf(id).position = [before, next.position];
    for (const [columnId, value] of next.cells) cell(id, columnId, value);
  }
  if (prepared.deleteColumns.length) {
    const gone = new Set(prepared.deleteRows);
    for (const id of table.rowIds())
      if (!gone.has(id)) for (const columnId of prepared.deleteColumns) cell(id, columnId, null);
  }
  if (rows.size) change.rows = Object.fromEntries(rows);
  return change;
}

export function forwardOf(change: TableChange): ForwardChange {
  const forward: ForwardChange = {};
  if (change.title) forward.title = change.title[1];
  const dropped = new Set<string>();
  if (change.columns)
    forward.columns = Object.fromEntries(
      Object.entries(change.columns).map(([id, [, after]]) => {
        if (!after) dropped.add(id);
        return [id, after];
      }),
    );
  const rows: NonNullable<ForwardChange["rows"]> = {};
  for (const [id, { position, cells }] of Object.entries(change.rows ?? {})) {
    if (position && position[1] === null) {
      rows[id] = null;
      continue;
    }
    // A deleted column takes its cells with it, so they aren't named again.
    const written = Object.entries(cells ?? {}).filter(([columnId]) => !dropped.has(columnId));
    if (!position && !written.length) continue;
    rows[id] = {
      ...(position && { p: position[1]! }),
      ...(written.length && {
        c: Object.fromEntries(written.map(([columnId, [, after]]) => [columnId, after])),
      }),
    };
  }
  if (Object.keys(rows).length) forward.rows = rows;
  return forward;
}

const byPosition = (
  a: { id: string; position: string },
  b: { id: string; position: string },
): number =>
  a.position < b.position
    ? -1
    : a.position > b.position
      ? 1
      : a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0;

/** `table` with one change applied. Untouched rows and columns keep their
 * identity, so a grid redraws only what changed. */
export function applyChange(
  table: TableSnapshot,
  seq: number,
  { title, columns, rows }: ForwardChange,
): TableSnapshot {
  let nextColumns = table.columns;
  const dropped: string[] = [];
  if (columns) {
    const held = new Map(table.columns.map((column) => [column.id, column]));
    for (const [id, fields] of Object.entries(columns)) {
      if (fields) held.set(id, { id, ...fields });
      else if (held.delete(id)) dropped.push(id);
    }
    nextColumns = [...held.values()].sort(byPosition);
  }
  let nextRows = table.rows;
  if (rows || dropped.length) {
    const left = new Map(Object.entries(rows ?? {}));
    let moved = false;
    nextRows = [];
    for (const row of table.rows) {
      const edit = left.get(row.id);
      left.delete(row.id);
      if (edit === null) continue;
      const loses = dropped.some((id) => row.cells[id] !== undefined);
      if (!edit && !loses) {
        nextRows.push(row);
        continue;
      }
      const cells = { ...row.cells };
      for (const id of dropped) delete cells[id];
      write(cells, edit?.c);
      if (edit?.p !== undefined && edit.p !== row.position) moved = true;
      nextRows.push({ id: row.id, position: edit?.p ?? row.position, cells });
    }
    for (const [id, edit] of left) {
      if (!edit) continue;
      const cells: TableRow["cells"] = {};
      write(cells, edit.c);
      const position = edit.p ?? "";
      const last = nextRows.at(-1);
      if (last && byPosition(last, { id, position }) > 0) moved = true;
      nextRows.push({ id, position, cells });
    }
    if (moved) nextRows.sort(byPosition);
  }
  return { title: title ?? table.title, seq, columns: nextColumns, rows: nextRows };
}

function write(cells: Record<string, CellValue>, edits?: Record<string, CellValue | null>) {
  for (const [id, value] of Object.entries(edits ?? {}))
    if (value === null) delete cells[id];
    else cells[id] = value;
}

/** A snapshot as the validator reads it. */
export function snapshotReader(table: TableSnapshot): TableReader {
  const rows = new Map(table.rows.map((row) => [row.id, row]));
  return {
    title: table.title,
    columns: new Map(table.columns.map((column) => [column.id, column])),
    rowCount: rows.size,
    hasRow: (id) => rows.has(id),
    cell: (rowId, columnId) => rows.get(rowId)?.cells[columnId],
    rowPosition: (id) => rows.get(id)?.position,
    rowIds: () => table.rows.map(({ id }) => id),
    lastRowId: () => table.rows.at(-1)?.id,
  };
}

/** What `revertOf` needs of a table beyond the validator's lookups. */
export type RevertReader = TableReader & {
  /** Whether a row outside `except` holds anything in the column. */
  columnUsed(columnId: string, except: (rowId: string) => boolean): boolean;
};

/** The exact sort keys an undo gives back, by id. A key made beside a neighbour
 * would differ from the logged one, and undoing an older edit compares keys. */
export type RestoredPositions = {
  columns: Map<string, string>;
  rows: Map<string, string>;
};

/** Give `prepared` the sort keys an undo restores. */
export function restorePositions(
  prepared: PreparedTableMutation,
  { columns, rows }: RestoredPositions,
) {
  for (const [id, position] of columns)
    prepared.columns.set(id, { ...prepared.columns.get(id), position });
  for (const [id, position] of rows) {
    const row = prepared.rows.get(id);
    if (row) row.position = position;
    else {
      prepared.rows.set(id, { position, cells: new Map() });
      prepared.counts.updated++;
      prepared.counts.unchanged--;
    }
  }
  if (columns.size || rows.size) prepared.changed = true;
}

/**
 * The edit that takes `change` back from the table as it is now, and the sort
 * keys to write with it. A value someone has changed since stays as they left it
 * and counts as `kept`. An undefined `edit` means nothing of the change is left
 * to take back.
 */
export function revertOf(
  table: RevertReader,
  change: TableChange,
): {
  edit: Omit<TableMutation, "table_id"> | undefined;
  positions: RestoredPositions;
  kept: number;
} {
  let kept = 0;
  const positions: RestoredPositions = { columns: new Map(), rows: new Map() };
  const edit: Omit<TableMutation, "table_id"> = {};
  if (change.title) {
    if (table.title === change.title[1]) edit.title = change.title[0];
    else kept++;
  }

  const rows = Object.entries(change.rows ?? {});
  const same = (rowId: string, columnId: string, value: CellValue | null) =>
    (table.cell(rowId, columnId) ?? null) === value;
  const columns = new Set(table.columns.keys());
  for (const [id, [before, after]] of Object.entries(change.columns ?? {})) {
    const now = table.columns.get(id);
    if (!before) {
      const wrote = change.rows ?? {};
      const added = (rowId: string) => {
        const cell = Object.hasOwn(wrote, rowId) ? wrote[rowId].cells?.[id] : undefined;
        return !!cell && same(rowId, id, cell[1]);
      };
      if (!now) continue;
      if (table.columnUsed(id, added)) kept++;
      else {
        (edit.delete_columns ??= []).push(id);
        columns.delete(id);
      }
    } else if (!after) {
      if (now) {
        kept++;
        continue;
      }
      (edit.columns ??= []).push({ column_id: id, name: before.name, type: before.type });
      positions.columns.set(id, before.position);
      columns.add(id);
    } else if (now) {
      const back = {
        ...(before.name !== after.name && now.name === after.name && { name: before.name }),
        ...(before.type !== after.type && now.type === after.type && { type: before.type }),
      };
      const movedBack = before.position !== after.position && now.position === after.position;
      if (movedBack) positions.columns.set(id, before.position);
      if (movedBack || Object.keys(back).length)
        (edit.columns ??= []).push({ column_id: id, ...back });
      else kept++;
    }
  }

  for (const [id, { position, cells = {} }] of rows) {
    const values = Object.entries(cells);
    if (position && position[0] === null) {
      if (!table.hasRow(id)) continue;
      // One moved, or deleted and made again under this id, is someone's since.
      const untouched =
        table.rowPosition(id) === position[1] &&
        [...table.columns.keys()].every((columnId) =>
          same(id, columnId, cells[columnId]?.[1] ?? null),
        );
      if (untouched) (edit.delete_rows ??= []).push(id);
      else kept++;
      continue;
    }
    if (position && position[1] === null) {
      if (table.hasRow(id)) {
        kept++;
        continue;
      }
      positions.rows.set(id, position[0]!);
      (edit.upsert_rows ??= []).push({
        row_id: id,
        cells: Object.fromEntries(
          values.flatMap(([columnId, [before]]) =>
            before === null || !columns.has(columnId) ? [] : [[columnId, before]],
          ),
        ),
      });
      continue;
    }
    if (!table.hasRow(id)) {
      kept++;
      continue;
    }
    const back = values.filter(([columnId, [, after]]) => {
      if (!columns.has(columnId)) return false;
      if (same(id, columnId, after)) return true;
      kept++;
      return false;
    });
    const movedBack = position && table.rowPosition(id) === position[1];
    if (position && !movedBack) kept++;
    if (!back.length && !movedBack) continue;
    const row: RowInput = {
      row_id: id,
      cells: Object.fromEntries(back.map(([columnId, [before]]) => [columnId, before])),
    };
    (edit.patch_rows ??= []).push(row);
    if (movedBack) positions.rows.set(id, position[0]!);
  }
  return { edit: Object.keys(edit).length ? edit : undefined, positions, kept };
}
