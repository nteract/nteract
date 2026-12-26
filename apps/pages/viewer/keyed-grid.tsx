// The renderer for a dataframe that follows a keyed source: a table a person
// edits in place, as they edit a table in the Page's text. Each edit is one
// row patch to the Page host (session.ts saveSourceRows), never the file. The
// grid follows the source, so an edit from another tab or an agent draws when
// its file arrives, and this tab's own edits show over the last file drawn
// until then (keyed-edits.ts).
//
// Every row change replaces the source's file, so each one downloads and
// parses the whole file again in every tab that shows it.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { createRoot } from "react-dom/client";
import { timer } from "rxjs";
import {
  applyRows,
  parseTyped,
  readTable,
  type CellValue,
  type Column,
  type RowOperation,
  type SourceTable,
} from "../model/source-rows.ts";
import { keyedEditsMachine, type KeyedEditsEvent, type KeyedEditsState } from "./keyed-edits.ts";
import type { ProjectedSource } from "./page-source-store.ts";
import { applyDataframeWide } from "./sift-dataset.ts";
import type { MountOptions } from "./sift-table.tsx";
import { markDrawnVersion } from "./source-follow.ts";
import { Store, useStore } from "./store.ts";
import "./keyed-grid.css";

/** One row's height. Rows never wrap, so the visible window is arithmetic. */
const ROW_PX = 37;
const FOOTER_PX = 45;
const MAX_ROWS_SHOWN = 16;
const OVERSCAN = 10;
const MAX_RETRY_MS = 15_000;
const MAX_LOAD_RETRIES = 6;
const backoff = (attempt: number) => timer(Math.min(MAX_RETRY_MS, 500 * 2 ** attempt));

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

type GridModel = {
  /** The last file drawn, and the source revision it is. */
  table: SourceTable | null;
  problem: string | null;
  edits: KeyedEditsState;
};
type Cell = { key: string; column: number };
/** Sends the open cell's text. False when its column can't hold it. */
type OpenCell = { commit: () => boolean };

/** The rows as this tab shows them: the last file with this tab's unseen
 * edits applied. An edit to a row someone deleted has nothing to show. */
function shownTable({ table, edits }: GridModel): SourceTable | null {
  if (!table) return null;
  let shown = table;
  for (const { op } of [...edits.landed, ...edits.queue])
    try {
      shown = applyRows(shown, op).table;
    } catch {
      continue;
    }
  return shown;
}

const columnWidth = (table: SourceTable, index: number): number => {
  const { name, type } = table.shape.columns[index];
  let longest = name.length + 2;
  let sampled = 0;
  for (const cells of table.rows.values()) {
    if (sampled++ === 60) break;
    longest = Math.max(longest, String(cells[index] ?? "").length);
  }
  return Math.round(Math.min(type === "text" ? 280 : 220, Math.max(84, longest * 8.2 + 28)));
};

export function mountKeyed(
  container: HTMLElement,
  { binding, sources, rows: writer }: MountOptions,
): { destroy: () => void } {
  const id = binding?.source_id;
  if (!id || !sources) throw Error("A keyed grid follows a source");
  container.dataset.sourceId = id;
  const model = new Store<GridModel>({
    table: null,
    problem: null,
    edits: keyedEditsMachine.initial,
  });

  let stopped = false;
  const dispatch = (event: KeyedEditsEvent) => {
    const { state, effects } = keyedEditsMachine.step(model.snapshot().edits, event);
    model.update((current) => (current.edits === state ? current : { ...current, edits: state }));
    for (const effect of effects) {
      if (effect.type === "startTimer")
        backoff(effect.attempt).subscribe(() => dispatch({ type: "retry" }));
      else
        writer?.saveSourceRows?.(effect.edit.op, effect.edit.id).then(
          (revision) => dispatch({ type: "saved", revision }),
          (error: unknown) => {
            const status = (error as { status?: number } | null)?.status;
            // A closed grid has no one to tell, so it gives up on a lost edit
            // after a few tries. An answer below 500 is the host's refusal.
            const retry = status === undefined || status === 429 || status >= 500;
            const { attempt } = model.snapshot().edits;
            dispatch(
              retry && !(stopped && attempt > 3)
                ? { type: "lost" }
                : { type: "refused", message: errorText(error) },
            );
          },
        );
    }
    if (stopped && !state.queue.length) window.removeEventListener("beforeunload", leaving);
  };
  // The open cell's text becomes an edit when the grid or the tab goes away. A
  // tab asks before it closes while the host hasn't answered an edit, or the
  // open cell holds text its column can't.
  const openCell: OpenCell = { commit: () => true };
  const leaving = (event: BeforeUnloadEvent) => {
    if (!openCell.commit() || model.snapshot().edits.queue.length) event.preventDefault();
  };
  window.addEventListener("beforeunload", leaving);

  // The newest version wanted. A load in flight finishes and draws before the
  // next starts, so a source that changes faster than it loads still moves.
  let wanted: ProjectedSource | null = null;
  let loading = false;
  let drawn = "";
  let failures = 0;
  const load = async () => {
    if (loading) return;
    loading = true;
    while (!stopped && wanted?.table && wanted.revision !== drawn) {
      const version = wanted;
      drawn = version.revision;
      try {
        const { key, columns } = version.table!;
        const text = new TextDecoder().decode(await sources.bytes(version));
        const table = readTable(text, version.media_type, key, columns);
        if (stopped) break;
        failures = 0;
        model.update((current) => ({ ...current, table, problem: null }));
        dispatch({ type: "drawn", revision: Number(version.revision) });
        markDrawnVersion(container, version);
      } catch (error) {
        if (stopped) break;
        model.update((current) => ({ ...current, problem: errorText(error) }));
        // A file that can't be read as rows stays that way until the next one.
        if ((error as { code?: string }).code === "invalid_rows") continue;
        drawn = "";
        if (wanted?.revision !== version.revision) {
          failures = 0;
          continue;
        }
        if (failures++ < MAX_LOAD_RETRIES) backoff(failures).subscribe(() => void load());
        break;
      }
    }
    loading = false;
  };
  const subscription = sources.versions([id]).subscribe((versions) => {
    wanted = versions[id];
    if (!wanted) model.update((c) => ({ ...c, table: null, problem: "This source was removed." }));
    void load();
  });

  const root = createRoot(container);
  root.render(
    <KeyedGrid
      container={container}
      model={model}
      canEdit={() => !!writer?.saveSourceRows && writer.canWrite === true}
      edit={(op) => dispatch({ type: "edit", edit: { id: crypto.randomUUID(), op } })}
      sourceId={id}
      openCell={openCell}
    />,
  );
  return {
    destroy() {
      openCell.commit();
      openCell.commit = () => true;
      stopped = true;
      if (!model.snapshot().edits.queue.length) window.removeEventListener("beforeunload", leaving);
      subscription.unsubscribe();
      container.style.removeProperty("--dataframe-height");
      applyDataframeWide(container, null);
      root.unmount();
    },
  };
}

function KeyedGrid({
  container,
  model,
  canEdit,
  edit,
  sourceId,
  openCell,
}: {
  container: HTMLElement;
  model: Store<GridModel>;
  canEdit: () => boolean;
  edit: (op: RowOperation) => void;
  sourceId: string;
  openCell: OpenCell;
}) {
  const state = useStore(model);
  const table = useMemo(() => shownTable(state), [state]);
  const [filter, setFilter] = useState("");
  const [active, setActive] = useState<Cell | null>(null);
  const [editing, setEditing] = useState<{
    cell: Cell;
    column: string;
    text: string;
    before: string;
  } | null>(null);
  const [adding, setAdding] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [top, setTop] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLTableSectionElement>(null);
  const refocus = useRef(false);

  const shape = table?.shape;
  const columns = shape?.columns ?? [];
  const keyIndex = columns.findIndex(({ name }) => name === shape?.key);
  // Widths come from the first file drawn, so typing never moves a column.
  const names = columns.map(({ name }) => name).join("\0");
  const firstTable = useRef(table);
  firstTable.current ??= table;
  const widths = useMemo(
    () =>
      table && firstTable.current?.shape.columns.map((c) => c.name).join("\0") === names
        ? columns.map((_, index) => columnWidth(firstTable.current!, index))
        : columns.map((_, index) => columnWidth(table!, index)),
    [names],
  );
  const order = useMemo(() => {
    if (!table) return [];
    const wanted = filter.trim().toLowerCase();
    const keys = [...table.rows.keys()];
    if (!wanted) return keys;
    return keys.filter(
      (key) =>
        // Someone else's write can't filter away the row a person is typing in.
        key === editing?.cell.key ||
        table.rows.get(key)!.some((cell) =>
          String(cell ?? "")
            .toLowerCase()
            .includes(wanted),
        ),
    );
  }, [table, filter, editing?.cell.key]);

  const total = table?.rows.size ?? 0;
  useLayoutEffect(() => {
    if (!table) return;
    const rows = Math.min(MAX_ROWS_SHOWN, Math.max(3, total));
    container.style.setProperty("--dataframe-height", `${(rows + 1) * ROW_PX + FOOTER_PX + 16}px`);
    applyDataframeWide(
      container,
      widths.map((width) => ({ width })),
    );
  }, [container, !table, total, widths]);

  const first = Math.max(0, Math.floor(top / ROW_PX) - OVERSCAN);
  const visible = order.slice(first, first + MAX_ROWS_SHOWN + 2 * OVERSCAN + 4);

  const reveal = useCallback((row: number) => {
    const view = scroller.current;
    if (!view) return;
    const at = row * ROW_PX;
    const height = view.clientHeight - ROW_PX;
    if (at < view.scrollTop) view.scrollTop = at;
    else if (at + ROW_PX > view.scrollTop + height) view.scrollTop = at + ROW_PX - height;
  }, []);

  // Keyboard moves focus the cell they reach once it is drawn.
  useEffect(() => {
    if (!refocus.current || !active || editing) return;
    refocus.current = false;
    const row = [...(body.current?.rows ?? [])].find((tr) => tr.dataset.key === active.key);
    row?.cells[active.column]?.focus({ preventScroll: false });
  });

  // The open cell can leave the drawn rows: scrolled or filtered away, deleted
  // by someone else, or in a file whose columns moved.
  const leaveCell = useRef<() => void>(() => {});
  const shows =
    !editing ||
    (visible.includes(editing.cell.key) && columns[editing.cell.column]?.name === editing.column);
  useEffect(() => {
    if (!shows) leaveCell.current();
  }, [shows]);

  openCell.commit = () => true;
  leaveCell.current = () => setEditing(null);
  if (!table)
    return <p className="wordgard-dataframe-missing">{state.problem ?? "Loading table…"}</p>;

  const editable = canEdit();
  const valueOf = (key: string, column: number): CellValue => table.rows.get(key)?.[column] ?? null;
  const begin = (cell: Cell, typed?: string) => {
    const before = String(valueOf(cell.key, cell.column) ?? "");
    setActive(cell);
    if (editable && cell.column !== keyIndex) {
      setProblem(null);
      setEditing({ cell, column: columns[cell.column].name, text: typed ?? before, before });
    }
  };
  /** Send the open cell's text when this person changed it: a value that
   * arrived while the cell was open is not theirs to undo. False keeps the
   * cell open. */
  const commit = (): boolean => {
    if (!editing) return true;
    const { cell, text, before } = editing;
    if (text !== before) {
      const column = columns.find(({ name }) => name === editing.column);
      if (!column || !table.rows.has(cell.key)) {
        setProblem("This cell was removed while it was open, so its edit was not saved.");
        setEditing(null);
        return true;
      }
      let value: CellValue;
      try {
        value = parseTyped(column, text);
      } catch (error) {
        setProblem(errorText(error));
        return false;
      }
      edit({
        op: "patch_rows",
        source_id: sourceId,
        rows: [{ [shape!.key]: cell.key, [column.name]: value }],
      });
    }
    setProblem(null);
    setEditing(null);
    return true;
  };
  openCell.commit = commit;
  leaveCell.current = () => {
    if (!commit()) setEditing(null);
  };
  /** The cell `rows` down and `cells` across, wrapping at a row's ends. */
  const moved = (from: Cell, rows: number, cells: number): Cell => {
    const last = columns.length - 1;
    let row = Math.max(0, order.indexOf(from.key)) + rows;
    let column = from.column + cells;
    if (column > last && row < order.length - 1) [row, column] = [row + 1, 0];
    if (column < 0 && row > 0) [row, column] = [row - 1, last];
    row = Math.max(0, Math.min(order.length - 1, row));
    reveal(row);
    return { key: order[row] ?? from.key, column: Math.max(0, Math.min(last, column)) };
  };
  const go = (cell: Cell) => {
    refocus.current = true;
    setActive(cell);
  };

  const onCellKey = (event: KeyboardEvent, cell: Cell) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const step = (
      { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] } as Record<
        string,
        [number, number]
      >
    )[event.key];
    if (step) go(moved(cell, ...step));
    else if (event.key === "Enter" || event.key === "F2") begin(cell);
    else if (editable && (event.key === "Backspace" || event.key === "Delete")) begin(cell, "");
    else if (editable && event.key.length === 1) begin(cell, event.key);
    else return;
    event.preventDefault();
    // The editor around the table takes these keys too.
    event.stopPropagation();
  };
  const onEditorKey = (event: KeyboardEvent) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || !editing) return;
    const { cell } = editing;
    if (event.key === "Escape") {
      setProblem(null);
      setEditing(null);
      go(cell);
    } else if (event.key === "Enter" && !event.shiftKey) {
      if (commit()) go(moved(cell, 1, 0));
    } else if (event.key === "Tab") {
      if (commit()) {
        let next = moved(cell, 0, event.shiftKey ? -1 : 1);
        if (next.column === keyIndex) next = moved(next, 0, event.shiftKey ? -1 : 1);
        // Past the first or last cell there is nothing to open: the edit just
        // made isn't in the drawn table yet, so opening it would show the old
        // value.
        const stays = next.key === cell.key && next.column === cell.column;
        if (stays || next.column === keyIndex) go(next);
        else begin(next);
      }
    } else return;
    event.preventDefault();
  };
  const addRow = (typed: string) => {
    setAdding(false);
    if (!typed.trim()) return;
    if (table.rows.has(typed.trim())) {
      setProblem(`There is already a row with the ${shape!.key} ${typed.trim()}.`);
      return;
    }
    try {
      const key = parseTyped(columns[keyIndex], typed.trim());
      edit({ op: "upsert_rows", source_id: sourceId, rows: [{ [shape!.key]: key }] });
      setFilter("");
      setProblem(null);
      setActive({ key: String(key), column: keyIndex });
      requestAnimationFrame(() => reveal(table.rows.size));
    } catch (error) {
      setProblem(errorText(error));
    }
  };

  const message =
    problem ??
    state.edits.refused ??
    state.problem ??
    (state.edits.name === "waiting" ? "Can't reach the server. Trying again…" : null);
  // Rows past the edge are drawn too, so what a person sees is a narrower range.
  const inView = () => {
    const at = active ? order.indexOf(active.key) * ROW_PX : -1;
    const shownPx = (scroller.current?.clientHeight ?? 0) - ROW_PX;
    return at >= 0 && at + ROW_PX > top && at < top + shownPx;
  };
  const activeInView = inView();
  // One cell takes Tab: the active one, or the first in view when it isn't.
  const tabStop =
    active && activeInView
      ? active
      : { key: order[Math.min(order.length - 1, Math.ceil(top / ROW_PX))], column: 0 };
  const count = (n: number) => n.toLocaleString("en-US");
  return (
    <div
      className="keyed-grid"
      data-saving={state.edits.queue.length ? "" : undefined}
      // A click can redraw away the element it landed on. The frame around the
      // table would then find it outside the grid and select the whole table,
      // which the next key typed replaces.
      onClick={(event) => event.stopPropagation()}
    >
      <div
        className="keyed-grid-scroll"
        ref={scroller}
        onScroll={(event) => setTop(event.currentTarget.scrollTop)}
      >
        <table
          className="keyed-grid-table"
          role="grid"
          aria-label={`Rows of ${sourceId}`}
          aria-rowcount={order.length + 1}
          style={{ width: widths.reduce((sum, width) => sum + width, 0) }}
        >
          <colgroup>
            {widths.map((width, index) => (
              <col
                key={columns[index].name}
                // The key column stays in view, so it leaves a phone some room.
                style={{ width: index === keyIndex ? `min(${width}px, 40vw)` : width }}
              />
            ))}
          </colgroup>
          <thead>
            <tr>
              {columns.map((column, index) => (
                <th
                  key={column.name}
                  scope="col"
                  title={`${column.name} (${column.type})`}
                  data-key-column={index === keyIndex ? "" : undefined}
                  data-type={column.type}
                >
                  {column.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody ref={body}>
            {first > 0 && <tr aria-hidden="true" style={{ height: first * ROW_PX }} />}
            {visible.map((key, offset) => (
              <tr key={key} data-key={key} aria-rowindex={first + offset + 2}>
                {columns.map((column, index) => {
                  const cell = { key, column: index };
                  const open = editing?.cell.key === key && editing.cell.column === index;
                  const isActive = active?.key === key && active.column === index;
                  const isTabStop = tabStop.key === key && tabStop.column === index;
                  const text = String(valueOf(key, index) ?? "");
                  return (
                    <td
                      key={column.name}
                      role="gridcell"
                      tabIndex={isTabStop ? 0 : -1}
                      aria-readonly={!editable || index === keyIndex}
                      data-key-column={index === keyIndex ? "" : undefined}
                      data-type={column.type}
                      title={!open && text.length > 24 ? text : undefined}
                      onFocus={(event) => {
                        if (event.target === event.currentTarget && !isActive) setActive(cell);
                      }}
                      onClick={() => {
                        if (!open && (!editing || commit())) begin(cell);
                      }}
                      onKeyDown={(event) => {
                        if (!open) onCellKey(event, cell);
                      }}
                    >
                      {open ? (
                        <CellEditor
                          column={column}
                          text={editing.text}
                          onText={(next) => setEditing({ ...editing, text: next })}
                          onKeyDown={onEditorKey}
                          onBlur={commit}
                        />
                      ) : (
                        text
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
            {first + visible.length < order.length && (
              <tr
                aria-hidden="true"
                style={{ height: (order.length - first - visible.length) * ROW_PX }}
              />
            )}
          </tbody>
        </table>
      </div>
      <div className="keyed-grid-footer" onKeyDown={(event) => event.stopPropagation()}>
        <input
          type="search"
          value={filter}
          placeholder="Filter"
          aria-label="Filter rows"
          onChange={(event) => {
            setFilter(event.target.value);
            if (scroller.current) scroller.current.scrollTop = 0;
          }}
        />
        <span className="keyed-grid-count" role="status">
          {message ? (
            <span className="keyed-grid-problem">{message}</span>
          ) : filter.trim() ? (
            `${count(order.length)} of ${count(total)} rows`
          ) : (
            `${count(total)} ${total === 1 ? "row" : "rows"}`
          )}
        </span>
        {editable && adding && (
          <input
            autoFocus
            placeholder={`New ${shape!.key}`}
            aria-label={`New row's ${shape!.key}`}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter") addRow(event.currentTarget.value);
              else if (event.key === "Escape") setAdding(false);
              else return;
              event.preventDefault();
            }}
            onBlur={(event) => addRow(event.currentTarget.value)}
          />
        )}
        {editable && !adding && (
          <button type="button" onClick={() => setAdding(true)}>
            Add row
          </button>
        )}
        {editable && (
          <button
            type="button"
            // Only a row in view: the filter or a scroll can hide the active one.
            disabled={!activeInView}
            onClick={() => {
              // A resize since the last draw can have moved the row out of view.
              if (!inView()) return setActive(null);
              edit({
                op: "delete_rows",
                source_id: sourceId,
                key: shape!.key,
                keys: [active!.key],
              });
              setActive(null);
              setEditing(null);
            }}
          >
            Delete row
          </button>
        )}
      </div>
    </div>
  );
}

function CellEditor({
  column,
  text,
  onText,
  onKeyDown,
  onBlur,
}: {
  column: Column;
  text: string;
  onText: (text: string) => void;
  onKeyDown: (event: KeyboardEvent) => void;
  onBlur: () => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const area = field.current;
    area?.focus({ preventScroll: false });
    area?.setSelectionRange(area.value.length, area.value.length);
  }, []);
  return (
    <textarea
      ref={field}
      rows={1}
      value={text}
      aria-label={column.name}
      inputMode={
        column.type === "integer" ? "numeric" : column.type === "number" ? "decimal" : undefined
      }
      onChange={(event) => onText(event.target.value)}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
    />
  );
}
