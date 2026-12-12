import { clearCache, layout, type PreparedText, prepare } from "@chenglou/pretext";
import { DEFAULT_CELL_FONT, fitColumnWidths } from "./auto-width";
import {
  createImageViewerController,
  renderCell as renderTableCell,
  revokeCellBlobUrls,
  typeIconChar,
} from "./cell-renderer";
import { type ColumnAction, mountColumnMenu, unmountColumnMenu } from "./column-menu";
import { createDetailSheet } from "./detail-sheet";
import {
  rebuildFilterPills as rebuildFilterPillsDom,
  updateFilteredLabels as updateFilteredLabelsDom,
} from "./filter-labels";
import { computePermutation } from "./permutation";
import type { Count, TableQuery } from "./query";
import { renderColumnSummary, unmountColumnSummary } from "./sparkline";
import { createTableFooter } from "./table-footer";
import type {
  Column,
  ColumnFilter,
  ColumnSummary,
  InternalTableEngine,
  InternalTableEngineOptions,
  ReplaceDataOptions,
  ScrollAnchor,
  SortState,
  TableData,
  TableEngine,
  TableEngineOptions,
  TableEngineState,
  TableEngineTestHooks,
} from "./table-types";
import {
  isWindowedTableData,
  type QueryResult,
  type WindowCells,
  type WindowedTableData,
} from "./windowed";

export type * from "./table-types";

// --- Constants ---

const LINE_HEIGHT = 20;
const CELL_PAD_H = 24; // 12px each side
const CELL_PAD_V = 16; // 8px top + 8px bottom
const IMAGE_THUMB_MAX_HEIGHT = 64; // matches .sift-cell-image-thumb max-height in style.css
// Text cells render at most this many lines unless their row is focused.
// Modeled after HuggingFace's dataset viewer: long markdown columns clamp by
// default and the user clicks a row to expand it inline.
const MAX_COLLAPSED_LINES = 3;
// Pixel slop for distinguishing "click on a row" (toggle focus) from
// "drag to select text" (no focus change). Matches the existing tap-vs-scroll
// thresholds for the mobile detail sheet.
const FOCUS_TOGGLE_MAX_DRAG_PX = 4;
const MIN_COL_WIDTH = 60;
const OVERSCAN = 40; // buffer rows above and below viewport
// Conservative fallback when the engine's max element height can't be
// measured (jsdom, SSR, pre-body). Below Chrome's known 16,777,214 (2^24 - 2)
// cap with headroom. The real cap is discovered per-engine at mount time.
const SCROLL_SPACER_CAP_FALLBACK_PX = 16_000_000;
// Safety margin subtracted from the measured cap so we never set
// scrollContent.style.height exactly at the boundary.
const SCROLL_SPACER_SAFETY_PX = 1024;
// Above this, assume we're in a no-layout environment (jsdom, headless test)
// where offsetHeight doesn't enforce a cap. Fall back to the conservative value.
const NO_LAYOUT_HEIGHT_THRESHOLD_PX = 64_000_000;

let cachedHeightCap: number | null = null;

/**
 * Binary-search the engine's max element height. Chrome (V8) caps near
 * 16,777,214 px (2^24 - 2); WKWebView near 33,181,580. The measured value
 * is cached for the lifetime of the page since the engine's cap doesn't
 * change at runtime.
 */
function measureMaxElementHeight(): number {
  if (cachedHeightCap !== null) return cachedHeightCap;
  if (typeof document === "undefined" || !document.body) {
    cachedHeightCap = SCROLL_SPACER_CAP_FALLBACK_PX;
    return cachedHeightCap;
  }
  const probe = document.createElement("div");
  probe.style.cssText = "width:1px; position:absolute; visibility:hidden; left:0; top:0;";
  document.body.appendChild(probe);
  let lo = 1;
  let hi = 200_000_000;
  for (let i = 0; i < 32 && hi - lo > 1; i++) {
    const mid = Math.floor((lo + hi) / 2);
    probe.style.height = mid + "px";
    if (probe.offsetHeight >= mid) lo = mid;
    else hi = mid;
  }
  document.body.removeChild(probe);
  if (lo > NO_LAYOUT_HEIGHT_THRESHOLD_PX) {
    cachedHeightCap = SCROLL_SPACER_CAP_FALLBACK_PX;
  } else {
    cachedHeightCap = Math.max(1_000_000, lo - SCROLL_SPACER_SAFETY_PX);
  }
  return cachedHeightCap;
}

/**
 * Canvas font string for the text `.sift-cell` paints. Row heights are only
 * right when pretext measures the font the browser draws, and hosts theme that
 * font through `--sift-font-family`. Size stays 14px: LINE_HEIGHT and the cell
 * padding constants assume it. Returns DEFAULT_CELL_FONT when the container is
 * detached or the family doesn't resolve (jsdom, styles not loaded yet).
 */
function resolveCellFont(container: HTMLElement): string {
  if (!container.isConnected || typeof getComputedStyle !== "function") {
    return DEFAULT_CELL_FONT;
  }
  const probe = document.createElement("div");
  probe.className = "sift-root";
  probe.style.cssText = "position:absolute;visibility:hidden;pointer-events:none";
  const cell = document.createElement("div");
  cell.className = "sift-cell";
  probe.appendChild(cell);
  container.appendChild(probe);
  const family = getComputedStyle(cell).fontFamily.trim();
  probe.remove();
  if (!family || family.includes("var(")) return DEFAULT_CELL_FONT;
  const font = `14px ${family}`;
  // pretext throws a RangeError for a font string Canvas ignores.
  try {
    prepare("", font);
  } catch {
    return DEFAULT_CELL_FONT;
  }
  return font;
}

// --- Table Engine ---

export function createTable(
  container: HTMLElement,
  initialData: TableData | WindowedTableData,
  options?: TableEngineOptions,
): TableEngine {
  // --- Windowed mode ---
  //
  // Decided once here. With a `WindowedTableData` the data side owns the
  // permutation; the view keeps a `TableData`-shaped reader (`data`) over the
  // cells it has received, and `viewIndices[r]` is `-1` for a view row whose
  // data row has not arrived. Resident data takes the unchanged synchronous
  // path: nothing below awaits unless `windowed` is true.
  const windowed = isWindowedTableData(initialData);
  let windowedData: WindowedTableData | null = windowed ? initialData : null;
  /** Cells received from the data side, by data row. Windowed mode only. */
  const windowCells = new Map<number, { strings: string[]; raws: unknown[] }>();
  /** Non-null raw for an image cell whose bytes arrive through `requestImage`. */
  const IMAGE_PENDING: readonly Uint8Array[] = Object.freeze([]);
  let unsubscribeWindowed: (() => void) | null = null;
  // Query generation: bumped by every filter, sort, cast, or append; responses
  // tagged with an older generation are dropped.
  let generation = 0;
  let pending = false;
  let windowInFlight = false;
  let wantedWindow: { start: number; end: number } | null = null;
  /**
   * A query answer waiting for the window that covers the visible span. Both
   * land together in one frame so the committed snapshot stays painted until
   * then; a newer generation discards it.
   */
  let pendingCommit: {
    generation: number;
    result: QueryResult;
    columns: Column[] | null;
    scrollToTop: boolean;
  } | null = null;
  /** The data side reported a fatal error: keep the rows, disable the tools. */
  let dataFailed = false;
  const TOOLS_DISABLED_TITLE = "Data source stopped; table tools are unavailable";
  const toolsDisabled = () => windowed && dataFailed;

  /** A `TableData` reader over the cells the view holds for `w`. */
  function viewReaderFor(w: WindowedTableData): TableData {
    return {
      columns: w.columns,
      rowCount: w.rowCount,
      getCell: (row, col) => windowCells.get(row)?.strings[col] ?? "",
      getCellRaw: (row, col) => {
        const cells = windowCells.get(row);
        return cells ? cells.raws[col] : null;
      },
      columnSummaries: w.columns.map(() => null),
      isColumnCast: w.isColumnCast ? (col) => w.isColumnCast!(col) : undefined,
      coverage: w.coverage,
      datasetStats: w.datasetStats,
      dispose: () => w.dispose(),
    };
  }

  /** Keep the cells of `cells` and mark their view rows resolved. */
  function storeWindowCells(cells: WindowCells, markResolved: boolean) {
    const cols = columns.length;
    for (let i = 0; i < cells.dataRows.length; i++) {
      const dataRow = cells.dataRows[i];
      const strings: string[] = Array.from({ length: cols }, () => "");
      const raws: unknown[] = Array.from({ length: cols }, () => null);
      for (let c = 0; c < cols; c++) {
        const k = i * cols + c;
        const s = cells.strings[k] ?? "";
        strings[c] = s;
        if (cells.nulls[k]) {
          raws[c] = null;
          continue;
        }
        switch (columns[c].columnType) {
          case "numeric":
          case "timestamp":
            raws[c] = cells.numeric[k];
            break;
          case "boolean":
            raws[c] = cells.numeric[k] === 1;
            break;
          case "image":
            raws[c] = IMAGE_PENDING;
            break;
          default:
            raws[c] = s;
        }
      }
      windowCells.set(dataRow, { strings, raws });
      const viewRow = cells.viewStart + i;
      if (markResolved && viewRow < filteredCount) {
        viewIndices[viewRow] = dataRow;
        // Measure now, so the anchored relayout that follows uses real heights
        // for every landed row, including those above the viewport. Left to
        // the render loop, rows above would grow after the anchor was restored
        // and push the content down.
        if (!cellCaches[dataRow]) cellCaches[dataRow] = prepareCellRow(dataRow);
      }
    }
  }

  /** Whether `head.dataRows[i] === head.viewStart + i` for every row. */
  function isIdentityHead(head: WindowCells): boolean {
    for (let i = 0; i < head.dataRows.length; i++) {
      if (head.dataRows[i] !== head.viewStart + i) return false;
    }
    return true;
  }

  let data: TableData = windowed ? viewReaderFor(initialData) : initialData;
  let columns = data.columns;

  // Mutable row count — grows as batches arrive
  let rowCount = data.rowCount;

  // Filter state — one per column, null = no filter
  let filters: ColumnFilter[] = columns.map(() => null);
  let filteredCount = rowCount;

  // Unfiltered summaries (saved so we can restore when filters are cleared)
  let unfilteredSummaries: ColumnSummary[] = [...data.columnSummaries];

  // Sort state
  let sortState: SortState = null;

  // Query ownership: the provider query the resident rows already satisfy, and
  // how many whole-dataset rows match it. `undefined` means no provider.
  let committedQuery: TableQuery | null | undefined = (
    options as InternalTableEngineOptions | undefined
  )?.committedQuery;
  let resultCount: Count | undefined;

  // Pinned columns + visual ordering
  const pinnedColumns = new Set<number>([0]); // first column pinned by default
  // Visual column order: pinned columns first, then the rest
  let visualOrder: number[] = computeVisualOrder();

  function computeVisualOrder(): number[] {
    const pinned = [...pinnedColumns].sort((a, b) => a - b);
    const unpinned = columns.map((_, i) => i).filter((i) => !pinnedColumns.has(i));
    return [...pinned, ...unpinned];
  }

  // viewIndices: sorted position → data row (filtered + sorted)
  let viewIndices: Int32Array;

  // Growable typed arrays with capacity doubling
  let capacity = Math.max(8192, rowCount);
  let rowHeights = new Float64Array(capacity);
  let rowPositions = new Float64Array(capacity + 1);
  viewIndices = new Int32Array(capacity);
  if (windowed) {
    // Nothing is resolved until the first query answers; the head fills the
    // reader so auto-width and first paint have cells.
    viewIndices.fill(-1, 0, rowCount);
    storeWindowCells(windowedData!.head, false);
  } else {
    for (let i = 0; i < rowCount; i++) viewIndices[i] = i;
  }

  let totalHeight = 0;
  let heightsDirty = true;

  // Scroll geometry. When totalHeight + headerH fits under SCROLL_SPACER_CAP_PX,
  // scrollScale stays 1 and behavior is identical to a plain virtual scroller.
  // When the virtual height exceeds the cap, the spacer is capped, scrollScale
  // > 1, and viewport.scrollTop must be multiplied by scrollScale to recover
  // the virtual offset that rowAtOffset() / rowPositions[] live in. Row
  // transforms subtract virtualOffset so visible rows sit at the right
  // viewport-relative Y as the user scrolls.
  let spacerHeight = 0;
  let scrollScale = 1;
  let virtualOffset = 0;

  function growBuffers(needed: number) {
    if (needed <= capacity) return;
    while (capacity < needed) capacity *= 2;
    const newHeights = new Float64Array(capacity);
    newHeights.set(rowHeights.subarray(0, rowCount));
    rowHeights = newHeights;
    const newPositions = new Float64Array(capacity + 1);
    newPositions.set(rowPositions.subarray(0, rowCount + 1));
    rowPositions = newPositions;
    const newSorted = new Int32Array(capacity);
    newSorted.set(viewIndices.subarray(0, rowCount));
    viewIndices = newSorted;
  }

  // Per-cell cache: prepared text + last laid-out width/height. `lastTruncated`
  // tracks whether the cell's natural height exceeded the collapsed cap so
  // renderCell can apply the soft fade affordance without re-running layout.
  type CellCache = {
    prepared: PreparedText;
    lastWidth: number;
    lastHeight: number;
    lastTruncated: boolean;
  };
  const cellCaches: (CellCache[] | null)[] = [];

  // Data row that the user clicked to expand. Tracked by data row (not view
  // row) so focus survives sort changes; reset explicitly on filter changes.
  // `null` means every row uses the collapsed cap.
  let focusedDataRow: number | null = null;

  const cellFont = resolveCellFont(container);

  function prepareCellRow(r: number): CellCache[] {
    const row = Array.from<CellCache>({ length: columns.length });
    for (let c = 0; c < columns.length; c++) {
      row[c] = {
        prepared: prepare(data.getCell(r, c), cellFont),
        lastWidth: -1,
        lastHeight: 0,
        lastTruncated: false,
      };
    }
    return row;
  }

  // Cells are prepared lazily when they enter the viewport.
  // computeRowHeight() handles null caches with an estimated height.

  // Column widths — header-based floor, refined by sampled cell data
  const colWidths = columns.map((c) => c.width);
  fitColumnWidths(data, colWidths, undefined, cellFont);

  // --- Compute heights ---

  // Estimate for a row with no prepared cells: one text line, or a thumbnail
  // when the schema has an image column (windowed placeholders).
  let placeholderHeight = LINE_HEIGHT + CELL_PAD_V;
  function updatePlaceholderHeight() {
    placeholderHeight =
      windowed && columns.some((c) => c.columnType === "image")
        ? IMAGE_THUMB_MAX_HEIGHT + CELL_PAD_V
        : LINE_HEIGHT + CELL_PAD_V;
  }
  updatePlaceholderHeight();

  function computeRowHeight(sortedRow: number): number {
    const dataRow = viewIndices[sortedRow];
    const cache = cellCaches[dataRow];
    if (!cache) return placeholderHeight; // estimate for unprepared rows
    const isFocused = focusedDataRow === dataRow;
    const cap = MAX_COLLAPSED_LINES * LINE_HEIGHT;

    let maxH = LINE_HEIGHT;
    for (let c = 0; c < columns.length; c++) {
      const cell = cache[c];
      const cellW = Math.max(1, colWidths[c] - CELL_PAD_H);
      if (cell.lastWidth !== cellW) {
        const colType = columns[c].columnType;
        if (colType === "numeric" || colType === "timestamp" || colType === "boolean") {
          cell.lastHeight = LINE_HEIGHT;
          cell.lastTruncated = false;
        } else if (colType === "image") {
          // Mirrors the thumbnail max-height in style.css (.sift-cell-image-thumb).
          // Keep this in sync with that CSS value. Image rows don't expand
          // when focused — they're already terse and the row's text columns
          // are what the user wants to read.
          cell.lastHeight = IMAGE_THUMB_MAX_HEIGHT;
          cell.lastTruncated = false;
        } else {
          // layout() returns lineCount alongside height, so the
          // collapsed/expanded decision is free.
          const { height, lineCount } = layout(cell.prepared, cellW, LINE_HEIGHT);
          const overflows = lineCount > MAX_COLLAPSED_LINES;
          if (overflows && !isFocused) {
            cell.lastHeight = cap;
            cell.lastTruncated = true;
          } else {
            cell.lastHeight = height;
            cell.lastTruncated = false;
          }
        }
        cell.lastWidth = cellW;
      }
      if (cell.lastHeight > maxH) maxH = cell.lastHeight;
    }
    return maxH + CELL_PAD_V;
  }

  /// Force `computeRowHeight` to re-layout the given data row's text cells —
  /// width didn't change but the focus-state input did, so the cached height
  /// would otherwise lie. Numeric/boolean/image cells aren't affected, so
  /// invalidating only when text exists keeps the recompute cheap.
  function invalidateRowLayout(dataRow: number) {
    const cache = cellCaches[dataRow];
    if (!cache) return;
    for (let c = 0; c < columns.length; c++) {
      const colType = columns[c].columnType;
      if (
        colType !== "numeric" &&
        colType !== "timestamp" &&
        colType !== "boolean" &&
        colType !== "image"
      ) {
        cache[c].lastWidth = -1;
      }
    }
  }

  function recomputeAllHeights() {
    for (let i = 0; i < filteredCount; i++) {
      rowHeights[i] = computeRowHeight(i);
    }
    rebuildPositions();
    heightsDirty = false;
  }

  /// Toggle focus on a data row. Recomputes only the two affected rows'
  /// heights (the previously focused one collapsing, the new one expanding)
  /// then `rebuildPositions()` shifts everything below by the delta.
  /// Pass `null` to clear focus.
  function setFocusedDataRow(next: number | null) {
    if (next === focusedDataRow) return;
    const prev = focusedDataRow;
    focusedDataRow = next;
    if (prev !== null) invalidateRowLayout(prev);
    if (next !== null) invalidateRowLayout(next);
    // Recompute only the visible-or-affected rows. `rowHeights` is indexed by
    // sortedRow (view index), so we have to translate from dataRow → viewRow
    // via viewIndices. Cheap linear scan since viewIndices is filtered/sorted.
    for (let i = 0; i < filteredCount; i++) {
      const dr = viewIndices[i];
      if (dr === prev || dr === next) {
        rowHeights[i] = computeRowHeight(i);
      }
    }
    rebuildPositions();
    // Update DOM directly for any pooled row tied to the changed dataRows:
    // toggle the focused class and re-render cells so the truncation class
    // tracks the new state. The standard render loop's `if (existing)
    // continue` short-circuits class updates for rows that didn't get
    // reassigned, so we have to do it here.
    for (const pr of pool) {
      if (pr.assignedRow === -1) continue;
      const dataRow = viewIndices[pr.assignedRow];
      if (dataRow !== prev && dataRow !== next) continue;
      if (focusedDataRow !== null && dataRow === focusedDataRow) {
        pr.el.classList.add("sift-row-focused");
      } else {
        pr.el.classList.remove("sift-row-focused");
      }
      for (let c = 0; c < columns.length; c++) {
        // Image cells don't have a focus-dependent state — they're capped at
        // IMAGE_THUMB_MAX_HEIGHT and the row-height change is handled by CSS.
        // Calling renderCell here would revoke the existing blob URLs and
        // allocate fresh ones for the same bytes, forcing the browser to
        // re-decode every <img>. That's the visible flicker on row click.
        if (columns[c].columnType === "image") continue;
        renderCell(pr.cells[c], dataRow, c);
      }
    }
    scheduleRender();
  }

  function rebuildPositions() {
    rowPositions[0] = 0;
    for (let i = 0; i < filteredCount; i++) {
      rowPositions[i + 1] = rowPositions[i] + rowHeights[i];
    }
    totalHeight = rowPositions[filteredCount];
    recomputeScrollGeometry();
  }

  function recomputeScrollGeometry() {
    const headerH = headerEl.offsetHeight;
    const viewportH = viewport.clientHeight;
    const virtualTotal = totalHeight + headerH;
    const cap = measureMaxElementHeight();
    if (virtualTotal <= cap) {
      spacerHeight = virtualTotal;
      scrollScale = 1;
    } else {
      spacerHeight = cap;
      // Affine map: scrollTop ∈ [0, spacerHeight - viewportH] → virtual ∈ [0, virtualTotal - viewportH]
      const renderedRange = Math.max(1, spacerHeight - viewportH);
      const virtualRange = Math.max(1, virtualTotal - viewportH);
      scrollScale = virtualRange / renderedRange;
    }
    // Sole writer of scrollContent.style.height. Anyone who recomputes
    // geometry (rebuildPositions on filter / sort / row focus, the viewport
    // ResizeObserver, the window resize handler) gets a synced spacer for
    // free instead of each caller having to remember the DOM update.
    scrollContent.style.height = spacerHeight + "px";
    updateVirtualOffset();
  }

  function updateVirtualOffset() {
    virtualOffset = scrollScale === 1 ? 0 : viewport.scrollTop * (scrollScale - 1);
  }

  function rowAtOffset(offset: number): number {
    let lo = 0,
      hi = filteredCount;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (rowPositions[mid + 1] <= offset) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  let pendingScrollAnchor: ScrollAnchor | null = null;

  // Scroll anchor coordinates. The anchor point is the header's bottom edge:
  // the sticky header covers the top `headerH` px of the viewport, and the row
  // pool starts `headerH` below the top of the scroll content, so at DOM
  // scroll position `s` the content under that edge is at virtual offset
  // `V = s * scrollScale` in `rowPositions` space (header excluded). An anchor
  // is the view row containing `V` and `V - rowPositions[row]`. Both capture
  // paths produce that pair and `applyScrollAnchor` inverts it, so a capture
  // and restore with no geometry change leaves `scrollTop` where it was.

  function captureScrollAnchor(): ScrollAnchor | null {
    if (filteredCount === 0) return null;
    const headerH = headerEl.offsetHeight;
    const viewportRect = viewport.getBoundingClientRect();
    const anchorY = viewportRect.top + headerH;
    if (viewportRect.height > 0) {
      // A painted row's screen top is `viewportTop + headerH + rowPositions[r]
      // - V`, so `anchorY - rowRect.top` is `V - rowPositions[r]`.
      for (const pr of pool) {
        if (pr.assignedRow === -1) continue;
        const rowRect = pr.el.getBoundingClientRect();
        if (rowRect.height <= 0) continue;
        if (rowRect.top <= anchorY && rowRect.bottom > anchorY) {
          return {
            row: pr.assignedRow,
            offset: Math.max(0, anchorY - rowRect.top),
          };
        }
      }
    }

    // No painted row under the edge (or no layout): the same point from geometry.
    const anchorVirtual = Math.max(0, viewport.scrollTop * scrollScale);
    const row = Math.min(rowAtOffset(anchorVirtual), filteredCount - 1);
    return {
      row,
      offset: Math.max(0, anchorVirtual - rowPositions[row]),
    };
  }

  function markHeightsDirty(preserveViewport = false) {
    if (preserveViewport && !pendingScrollAnchor) {
      pendingScrollAnchor = captureScrollAnchor();
    }
    heightsDirty = true;
  }

  /** Apply the pending anchor, if any; true when one was applied. */
  function restoreScrollAnchor(): boolean {
    if (!pendingScrollAnchor) return false;
    const anchor = pendingScrollAnchor;
    pendingScrollAnchor = null;
    applyScrollAnchor(anchor);
    return true;
  }

  /** Scroll so `anchor` is under the header's bottom edge: the inverse of `captureScrollAnchor`. */
  function applyScrollAnchor(anchor: ScrollAnchor) {
    if (filteredCount === 0) return;
    const row = Math.min(anchor.row, filteredCount - 1);
    const targetVirtual = rowPositions[row] + anchor.offset;
    const targetScroll = scrollScale === 1 ? targetVirtual : targetVirtual / scrollScale;
    const maxScrollTop = Math.max(0, spacerHeight - viewport.clientHeight);
    viewport.scrollTop = Math.min(maxScrollTop, targetScroll);
    updateVirtualOffset();
  }

  // --- Filter + Sort ---

  function hasActiveFilters(): boolean {
    return filters.some((f) => f !== null);
  }

  function applyFilterAndSort() {
    if (windowed) {
      // Only `replaceData` reaches this in windowed mode; it starts at the top.
      startQuery(true);
      return;
    }
    const filtered = computePermutation(data, columns, filters, sortState, rowCount);
    filteredCount = filtered.length;

    // Write to viewIndices
    if (filtered.length > capacity) growBuffers(filtered.length);
    for (let i = 0; i < filtered.length; i++) {
      viewIndices[i] = filtered[i];
    }

    heightsDirty = true;
  }

  // --- Windowed mode: queries and windows ---
  //
  // The data side answers `setQuery` with the filtered count and summaries and
  // `requestWindow` with cells for a span of view rows. A query never clears
  // what is painted: the committed snapshot (resolution map, cell caches,
  // heights) stays until the answer and the window covering the visible span
  // have both arrived for the same generation, then they commit in one frame
  // under the scroll anchor. Rows the snapshot never resolved stay `-1` and
  // `render()` shows placeholders there and asks for them.

  /**
   * Ask the data side for the current filters and sort. `scrollToTop` is the
   * user-initiated sort/filter path, which has already scrolled to the top;
   * appends and schema changes hold the viewport where it is.
   */
  function startQuery(scrollToTop = false, nextColumns: Column[] | null = null) {
    const w = windowedData!;
    const myGeneration = ++generation;
    pending = true;
    pendingCommit = null;
    wantedWindow = null;
    // The user changed what is on screen: placeholders at once, and the answer
    // commits as soon as it arrives since nothing visible is resolved. The
    // snapshot is kept so a refused query puts the delivered cells back.
    const snapshot = scrollToTop ? viewIndices.slice(0, filteredCount) : null;
    if (snapshot) {
      viewIndices.fill(-1, 0, filteredCount);
      heightsDirty = true;
    }
    const sort = sortState ? { col: sortState.col, dir: sortState.dir } : null;
    w.setQuery({ filters: [...filters], sort }, myGeneration).then(
      (result) => {
        if (destroyed || myGeneration !== generation) return;
        holdQueryResult(result, nextColumns, scrollToTop);
      },
      (error: unknown) => {
        if (destroyed || myGeneration !== generation) return;
        pending = false;
        pendingCommit = null;
        console.warn("Sift query failed:", error);
        if (snapshot && snapshot.length === filteredCount) {
          viewIndices.set(snapshot);
          heightsDirty = true;
          lastVisFirst = -1;
          lastVisLast = -1;
          scheduleRender();
        }
        notifyChange();
      },
    );
  }

  /** View rows to fetch for a `count`-row permutation around the current viewport. */
  function commitSpan(count: number, scrollToTop: boolean): { start: number; end: number } {
    const headerH = headerEl.offsetHeight;
    const viewportH = viewport.clientHeight;
    const visibleRows = Math.ceil(viewportH / placeholderHeight) + 1;
    if (scrollToTop) return { start: 0, end: Math.min(count, visibleRows + OVERSCAN) };
    const scrollTop = Math.max(0, viewport.scrollTop * scrollScale - headerH);
    const visFirst = Math.min(rowAtOffset(scrollTop), Math.max(0, count - 1));
    const start = Math.max(0, visFirst - OVERSCAN);
    return { start, end: Math.min(count, visFirst + visibleRows + OVERSCAN) };
  }

  /** The committed view count, for the resident path's footer. */
  function committedFilteredCount(): number {
    return filteredCount;
  }

  /** Rows the footer and `getState()` report: the latest answer, committed or held. */
  function reportedFilteredCount(): number {
    return pendingCommit ? pendingCommit.result.filteredCount : filteredCount;
  }

  /** Whether the painted snapshot has any resolved row in the span `render()` would show. */
  function snapshotVisible(scrollToTop: boolean): boolean {
    if (filteredCount === 0) return false;
    const span = commitSpan(filteredCount, scrollToTop);
    for (let r = span.start; r < span.end; r++) if (viewIndices[r] >= 0) return true;
    return false;
  }

  /**
   * A query answered. The count and summaries are known now and are reported;
   * the painted snapshot stays until the window covering the visible span
   * arrives, then both commit in one frame. With nothing resolved on screen
   * there is nothing to hold, so the answer commits at once and `render()`
   * asks for rows as usual.
   */
  function holdQueryResult(
    result: QueryResult,
    nextColumns: Column[] | null,
    scrollToTop: boolean,
  ) {
    pending = false;
    if (nextColumns) applyColumnTypeMeta(nextColumns);
    const hold = { generation: result.generation, result, columns: nextColumns, scrollToTop };
    pendingCommit = hold;
    if (result.filteredCount === 0 || !snapshotVisible(scrollToTop)) {
      commitPending(null);
      return;
    }
    updateRowCountDisplay();
    notifyChange();
    const span = commitSpan(result.filteredCount, scrollToTop);
    windowedData!.requestWindow(span.start, span.end, hold.generation).then(
      (cells) => {
        if (destroyed || pendingCommit !== hold || hold.generation !== generation) return;
        commitPending(cells);
      },
      (error: unknown) => {
        if (destroyed || pendingCommit !== hold || hold.generation !== generation) return;
        // The snapshot stays painted; only the count it reported is withdrawn.
        pendingCommit = null;
        console.warn("Sift window request failed:", error);
        updateRowCountDisplay();
        notifyChange();
      },
    );
  }

  /** Swap the map, fill the window, and keep the anchored row where it was: one frame. */
  function commitPending(cells: WindowCells | null) {
    const hold = pendingCommit!;
    pendingCommit = null;
    const { result } = hold;
    // The anchor reads the rows still painted from the previous snapshot, so it
    // comes before anything moves. Before the first layout there is nothing to
    // anchor to (positions are all zero and would resolve to the last row).
    const anchor = hold.scrollToTop || totalHeight === 0 ? null : captureScrollAnchor();
    if (hold.columns) {
      // Cell strings changed with the types: drop every cached cell and repaint.
      windowCells.clear();
      cellCaches.length = 0;
      hidePooledRows();
    }
    filteredCount = result.filteredCount;
    growBuffers(filteredCount);
    viewIndices.fill(-1, 0, filteredCount);
    // The head is identity-ordered, so it resolves rows at once when nothing
    // filters or sorts. A head that is not (a data side that built it from a
    // permutation) is skipped; `render()` asks for those rows instead.
    const head = windowedData!.head;
    if (!hasActiveFilters() && !sortState && isIdentityHead(head)) storeWindowCells(head, true);
    if (cells) storeWindowCells(cells, true);
    data.columnSummaries = result.summaries;
    unfilteredSummaries = result.summariesAll;
    wantedWindow = null;
    pendingScrollAnchor = anchor;
    heightsDirty = true;
    lastVisFirst = -1;
    lastVisLast = -1;
    updateRowCountDisplay();
    renderAllSummaries();
    updateFilteredLabels();
    scheduleRender();
    notifyChange();
  }

  /** From `render()`: request the unresolved part of `[first, last]`, one request at a time. */
  function requestWindowFor(first: number, last: number) {
    // A query is in flight or held, or nobody will answer: the snapshot stands.
    if (pending || pendingCommit || dataFailed) return;
    let lo = -1;
    let hi = -1;
    for (let r = first; r <= last; r++) {
      if (viewIndices[r] >= 0) continue;
      if (lo < 0) lo = r;
      hi = r;
    }
    if (lo < 0) return;
    wantedWindow = { start: lo, end: hi + 1 };
    if (!windowInFlight) issueWindowRequest();
  }

  function issueWindowRequest() {
    const wanted = wantedWindow;
    if (!wanted || destroyed) return;
    wantedWindow = null;
    windowInFlight = true;
    const myGeneration = generation;
    windowedData!.requestWindow(wanted.start, wanted.end, myGeneration).then(
      (cells) => {
        windowInFlight = false;
        if (destroyed) return;
        if (myGeneration === generation && !pending && !pendingCommit) {
          storeWindowCells(cells, true);
          // Measured heights replace estimates; keep the anchored row in place.
          markHeightsDirty(true);
          scheduleRender();
        }
        issueWindowRequest();
      },
      (error: unknown) => {
        windowInFlight = false;
        if (!destroyed) console.warn("Sift window request failed:", error);
      },
    );
  }

  /**
   * Column types changed on the data side (cast, undo, schema refinement):
   * metadata and icons now; cached cells are dropped when the matching query
   * commits, so the rows stay painted until their new strings arrive.
   */
  function applyColumnTypeMeta(next: Column[]) {
    for (let c = 0; c < columns.length && c < next.length; c++) {
      columns[c].columnType = next[c].columnType;
      columns[c].numeric = next[c].numeric;
      const icon = headerCells[c].querySelector(".sift-type-icon");
      if (icon) {
        icon.textContent = typeIconChar(columns[c].columnType);
        icon.setAttribute("title", columns[c].columnType);
      }
    }
    updatePlaceholderHeight();
  }

  /** A cast or undo on the data side: a query answer with new column types. */
  function startCast(
    run: (
      w: WindowedTableData,
      generation: number,
    ) => Promise<QueryResult & { columns: Column[] }> | undefined,
  ) {
    const w = windowedData!;
    const myGeneration = ++generation;
    const request = run(w, myGeneration);
    if (!request) {
      generation--;
      return;
    }
    pending = true;
    pendingCommit = null;
    wantedWindow = null;
    notifyChange();
    request.then(
      (result) => {
        if (destroyed || myGeneration !== generation) return;
        holdQueryResult(result, result.columns, false);
      },
      (error: unknown) => {
        if (destroyed || myGeneration !== generation) return;
        pending = false;
        pendingCommit = null;
        console.warn("Cast failed:", error);
        notifyChange();
      },
    );
  }

  /**
   * `rows-appended`: more resident rows under the same query. Under the
   * identity permutation the new rows simply extend the map; every existing
   * mapping, cached cell, and measured height stays. Otherwise the permutation
   * can change, so a query runs and commits under the scroll anchor.
   */
  function onRowsAppended(newRowCount: number, summariesAll: ColumnSummary[]) {
    growBuffers(newRowCount);
    rowCount = newRowCount;
    data.rowCount = newRowCount;
    unfilteredSummaries = summariesAll;
    if (
      !hasActiveFilters() &&
      !sortState &&
      !pending &&
      !pendingCommit &&
      newRowCount >= filteredCount
    ) {
      const previous = filteredCount;
      filteredCount = newRowCount;
      viewIndices.fill(-1, previous, filteredCount);
      for (let r = previous; r < filteredCount; r++) rowHeights[r] = placeholderHeight;
      rebuildPositions();
      data.columnSummaries = summariesAll;
      renderAllSummaries();
      updateRowCountDisplay();
      // The counts are final for this append; a query append reports when it answers.
      notifyChange();
    } else {
      startQuery(false);
      updateRowCountDisplay();
    }
    lastVisFirst = -1;
    lastVisLast = -1;
    scheduleRender();
  }

  /**
   * The data side is gone (a trap, a dead worker). Everything painted stays;
   * nothing new can be asked for, so the sort, filter, and cast controls are
   * disabled rather than left to fail one request at a time.
   */
  function onDataFailed() {
    if (dataFailed) return;
    dataFailed = true;
    pending = false;
    pendingCommit = null;
    wantedWindow = null;
    for (const th of headerCells) {
      const top = th.querySelector<HTMLElement>(".sift-th-top");
      if (!top) continue;
      top.setAttribute("aria-disabled", "true");
      top.title = TOOLS_DISABLED_TITLE;
      top.style.cursor = "default";
    }
    container.setAttribute("aria-busy", "false");
    notifyChange();
  }

  /** Swap to `w` as the data side; returns the reader for it. */
  function attachWindowed(w: WindowedTableData): TableData {
    subscribeWindowed(w);
    windowCells.clear();
    const reader = viewReaderFor(w);
    storeWindowCells(w.head, false);
    return reader;
  }

  /** Listen to `w` and route its push events. */
  function subscribeWindowed(w: WindowedTableData) {
    unsubscribeWindowed?.();
    windowedData = w;
    unsubscribeWindowed = w.subscribe((event) => {
      if (destroyed) return;
      switch (event.type) {
        case "rows-appended":
          onRowsAppended(event.rowCount, event.summariesAll);
          break;
        case "streaming-done":
          footer.setStreamingDone();
          break;
        case "schema-changed":
          // Types swap with the re-query so cells and icons change in one frame.
          startQuery(false, event.columns);
          break;
        case "error":
          console.warn("Sift windowed data error:", event.message);
          if (event.fatal) onDataFailed();
          break;
      }
    });
  }

  // --- DOM ---

  container.innerHTML = "";
  // `sift-root` carries the design tokens (tokens.css); every element Sift
  // appends to <body> gets it too, so portals resolve the same palette.
  container.classList.add("sift-root", "sift-table-container");
  container.setAttribute("role", "grid");
  container.setAttribute("aria-label", "Data table");
  container.setAttribute("aria-rowcount", String(rowCount));
  container.setAttribute("aria-colcount", String(columns.length));

  // Row count at which `onScrollNearEnd` last fired; -1 means armed.
  let scrollNearEndRowCount = -1;

  // Header — lives inside the scroll content so it scrolls
  // horizontally with the data. position: sticky keeps it at top.
  const headerEl = document.createElement("div");
  headerEl.className = "sift-header";

  const headerRowEl = document.createElement("div");
  headerRowEl.className = "sift-header-row";
  headerRowEl.setAttribute("role", "row");

  const summaryContainers: HTMLDivElement[] = [];
  const headerCells: HTMLDivElement[] = [];

  for (let c = 0; c < columns.length; c++) {
    const th = document.createElement("div");
    th.className = "sift-th";
    th.setAttribute("role", "columnheader");
    th.setAttribute("aria-colindex", String(c + 1));
    th.style.width = colWidths[c] + "px";
    th.dataset.col = String(c);

    const topRow = document.createElement("div");
    topRow.className = "sift-th-top";

    const label = document.createElement("span");
    label.className = "sift-th-label";
    label.textContent = columns[c].label;
    topRow.appendChild(label);

    if (columns[c].sortable) {
      const arrow = document.createElement("span");
      arrow.className = "sift-sort-arrow";
      arrow.textContent = "";
      topRow.appendChild(arrow);
      topRow.style.cursor = "pointer";
      topRow.addEventListener("click", () => onSortClick(c));
    }

    th.appendChild(topRow);

    // Type icon — hide for index columns (empty label = hidden index)
    if (columns[c].label) {
      const typeIcon = document.createElement("span");
      typeIcon.className = "sift-type-icon";
      typeIcon.textContent = typeIconChar(columns[c].columnType);
      typeIcon.title = columns[c].columnType;
      th.appendChild(typeIcon);
    }

    const summaryEl = document.createElement("div");
    summaryEl.className = "sift-th-summary";
    // Prevent clicks on summary charts (filter interactions) from triggering sort
    summaryEl.addEventListener("click", (e) => e.stopPropagation());
    th.appendChild(summaryEl);
    summaryContainers.push(summaryEl);

    // Keyboard shortcuts on column headers
    th.setAttribute("tabindex", "0");
    th.addEventListener("keydown", (e) => {
      if (e.key === "p" || e.key === "P") {
        e.preventDefault();
        const action: ColumnAction = pinnedColumns.has(c) ? { kind: "unpin" } : { kind: "pin" };
        handleColumnAction(c, action);
      } else if (e.key === "Enter" && columns[c].sortable) {
        e.preventDefault();
        onSortClick(c);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        const ths = Array.from(headerRowEl.children) as HTMLDivElement[];
        const curVi = ths.indexOf(th);
        if (curVi < ths.length - 1) (ths[curVi + 1] as HTMLElement).focus();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        const ths = Array.from(headerRowEl.children) as HTMLDivElement[];
        const curVi = ths.indexOf(th);
        if (curVi > 0) (ths[curVi - 1] as HTMLElement).focus();
      }
    });

    // Context menu: right-click (desktop) + long-press (mobile)
    function openColumnMenu(x: number, y: number) {
      mountColumnMenu(
        {
          colIndex: c,
          colName: columns[c].label,
          colType: columns[c].columnType,
          isPinned: pinnedColumns.has(c),
          isCast: data.isColumnCast ? data.isColumnCast(c) : false,
          // A failed data side hides the cast entries too: nothing can answer.
          isStreaming: footer.isStreaming() || toolsDisabled(),
          sortDirection: sortState?.col === c ? sortState.dir : null,
          x,
          y,
        },
        handleColumnAction,
      );
    }

    th.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      openColumnMenu(e.clientX, e.clientY);
    });

    // Long-press for touch devices (500ms threshold)
    let longPressTimer: ReturnType<typeof setTimeout> | null = null;
    th.addEventListener(
      "touchstart",
      (e) => {
        const touch = e.touches[0];
        const startX = touch.clientX;
        const startY = touch.clientY;
        longPressTimer = setTimeout(() => {
          longPressTimer = null;
          openColumnMenu(startX, startY);
        }, 500);
      },
      { passive: true },
    );
    th.addEventListener(
      "touchmove",
      () => {
        if (longPressTimer) {
          clearTimeout(longPressTimer);
          longPressTimer = null;
        }
      },
      { passive: true },
    );
    th.addEventListener("touchend", () => {
      if (longPressTimer) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    });

    const handle = document.createElement("div");
    handle.className = "sift-resize-handle";
    handle.addEventListener("pointerdown", (e) => onResizeStart(e, c));
    th.appendChild(handle);

    headerCells.push(th);
    headerRowEl.appendChild(th);
  }

  headerEl.appendChild(headerRowEl);
  // Header is appended to scroll content (not container) so it scrolls
  // horizontally with data. position: sticky; top: 0 keeps it visible.

  // Create stable filter callbacks per column
  const filterCallbacks: ((filter: ColumnFilter) => void)[] = columns.map(
    (_, c) => (filter: ColumnFilter) => {
      if (toolsDisabled()) return;
      setFilter(c, filter);
    },
  );

  function renderSummary(c: number, visibleBins?: number[]) {
    const summary = data.columnSummaries[c];
    if (summary) {
      const unfiltered = hasActiveFilters() ? (unfilteredSummaries[c] ?? undefined) : undefined;
      renderColumnSummary(
        summaryContainers[c],
        summary,
        colWidths[c] - CELL_PAD_H,
        visibleBins,
        filters[c],
        filterCallbacks[c],
        unfiltered,
        data.columns[c].timezone,
      );
    }
  }

  function renderAllSummaries() {
    for (let c = 0; c < columns.length; c++) renderSummary(c);
  }
  renderAllSummaries();

  // Scroll viewport
  const viewport = document.createElement("div");
  viewport.className = "sift-viewport";

  const scrollContent = document.createElement("div");
  scrollContent.className = "sift-scroll-content";
  // Set min-width so horizontal scroll position is preserved when pool rows are hidden
  function updateScrollContentWidth() {
    const totalW = colWidths.reduce((s, w) => s + w, 0);
    scrollContent.style.minWidth = totalW + "px";
  }
  updateScrollContentWidth();

  const rowPool = document.createElement("div");
  rowPool.className = "sift-row-pool";

  scrollContent.appendChild(headerEl); // Header inside scroll content for natural H scroll
  scrollContent.appendChild(rowPool);

  // Empty state (shown when filters exclude all rows)
  const emptyEl = document.createElement("div");
  emptyEl.className = "sift-empty-state";
  emptyEl.style.display = "none";

  const emptyText = document.createElement("div");
  emptyText.className = "sift-empty-text";
  emptyText.textContent = "No matching rows";

  const emptyClearBtn = document.createElement("button");
  emptyClearBtn.className = "sift-empty-clear";
  emptyClearBtn.textContent = "Clear all filters";
  emptyClearBtn.addEventListener("click", () => clearAllFilters());

  emptyEl.appendChild(emptyText);
  emptyEl.appendChild(emptyClearBtn);

  // Empty state goes inside scroll content (after header, before row pool)
  scrollContent.appendChild(emptyEl);

  viewport.appendChild(scrollContent);
  container.appendChild(viewport);

  // Footer chrome (stats bar, ARIA live region, odometer/FPS, fullscreen, progress bar)
  const footer = createTableFooter({
    container,
    initialFooterControl: options?.footerControl,
    getRowCounts: () => ({
      // Windowed: a held query answer is reported before its rows commit.
      filteredCount: windowed ? reportedFilteredCount() : committedFilteredCount(),
      rowCount,
      hasActiveFilters: hasActiveFilters(),
      committedQuery,
      resultCount,
    }),
    onFullscreenChange: () => {
      heightsDirty = true;
      scheduleRender();
    },
    onStreamingDone: () => {
      // Notify consumers — totalCount may have grown across row groups, and
      // host UIs that size their container based on row count want to settle
      // on the final value rather than the first batch.
      notifyChange();
      // The near-end check only runs while at rest, so a viewport already parked
      // at the last loaded rows needs one render now to report it.
      if (options?.onScrollNearEnd) scheduleRender();
    },
  });

  function updateRowCountDisplay() {
    footer.updateRowCountDisplay();
  }

  // Expand columns to fill container width when there are few columns
  {
    const containerW = viewport.clientWidth;
    const totalW = colWidths.reduce((s, w) => s + w, 0);
    if (containerW > 0 && totalW < containerW) {
      const scale = containerW / totalW;
      for (let c = 0; c < columns.length; c++) {
        colWidths[c] = Math.round(colWidths[c] * scale);
        headerCells[c].style.width = colWidths[c] + "px";
      }
      updateScrollContentWidth();
      heightsDirty = true;
    }
  }

  // Grow the last column to fill leftover viewport space. Active until the
  // user resizes the last column explicitly. Re-runs on viewport resize and
  // after non-last column resizes, so maximize/restore just works.
  let lastColumnAutoFill = true;
  const lastColumnAutoFillMinWidth = colWidths[columns.length - 1] ?? MIN_COL_WIDTH;

  function fitLastColumnToViewport(
    preserveViewport = false,
    updateHeights = true,
    schedule = true,
    updateSummary = true,
  ) {
    if (!lastColumnAutoFill) return;
    const last = columns.length - 1;
    if (last < 0) return;
    const viewportW = viewport.clientWidth;
    if (viewportW <= 0) return;
    let fixedW = 0;
    for (let c = 0; c < last; c++) fixedW += colWidths[c];
    const target = Math.max(lastColumnAutoFillMinWidth, viewportW - fixedW);
    if (target === colWidths[last]) return;
    colWidths[last] = target;
    headerCells[last].style.width = target + "px";
    if (updateSummary) renderSummary(last);
    updateScrollContentWidth();
    if (updateHeights) markHeightsDirty(preserveViewport);
    if (schedule) scheduleRender();
  }

  function rebuildFilterPills() {
    rebuildFilterPillsDom({
      filterPillsEl: footer.filterPillsEl,
      columns,
      filters,
      committedQuery,
      onClearFilter: clearFilter,
      onCommittedQueryChange: options?.onCommittedQueryChange,
    });
  }

  // --- Visible range overlay for header sparklines ---

  let lastVisFirst = -1;
  let lastVisLast = -1;

  function updateVisibleOverlays(visFirst: number, visLast: number) {
    for (let c = 0; c < columns.length; c++) {
      const summary = data.columnSummaries[c];
      if (!summary || (summary.kind !== "numeric" && summary.kind !== "timestamp")) continue;

      const bins = summary.bins;
      const visibleBins = Array.from<number>({ length: bins.length }).fill(0);
      const binWidth = (summary.max - summary.min) / bins.length || 1;

      for (let r = visFirst; r <= visLast; r++) {
        const dataRow = viewIndices[r];
        const raw = data.getCellRaw(dataRow, c);
        if (raw == null) continue;
        const v = Number(raw);
        if (!Number.isFinite(v)) continue;
        let idx = Math.floor((v - summary.min) / binWidth);
        if (idx >= bins.length) idx = bins.length - 1;
        if (idx < 0) idx = 0;
        visibleBins[idx]++;
      }

      renderSummary(c, visibleBins);
    }
  }

  // --- Row pool ---

  type PooledRow = {
    el: HTMLDivElement;
    cells: HTMLDivElement[];
    assignedRow: number;
    assignedDataRow: number;
  };

  const pool: PooledRow[] = [];

  function releasePooledRow(pr: PooledRow) {
    pr.assignedRow = -1;
    pr.assignedDataRow = -1;
    pr.el.style.display = "none";
  }

  function getPooledRow(): PooledRow {
    for (const pr of pool) {
      if (pr.assignedRow === -1) return pr;
    }
    const el = document.createElement("div");
    el.className = "sift-row";
    el.setAttribute("role", "row");
    const cells: HTMLDivElement[] = [];
    // Create cells in data order (cells[c] = column c)
    for (let c = 0; c < columns.length; c++) {
      const cell = document.createElement("div");
      cell.className = "sift-cell";
      cell.setAttribute("role", "gridcell");
      cell.setAttribute("aria-colindex", String(c + 1));
      cell.style.width = colWidths[c] + "px";
      cells.push(cell);
    }
    // Append in visual order
    for (const c of visualOrder) {
      el.appendChild(cells[c]);
    }
    rowPool.appendChild(el);
    const pr: PooledRow = { el, cells, assignedRow: -1, assignedDataRow: -1 };
    pool.push(pr);
    return pr;
  }

  // --- Cell rendering (type-aware) ---

  function renderCell(cellEl: HTMLDivElement, dataRow: number, colIndex: number) {
    renderTableCell(cellEl, dataRow, colIndex, {
      columns,
      data,
      isTruncated: (row, col) => Boolean(cellCaches[row]?.[col]?.lastTruncated),
      requestImage: windowed ? (row, col) => windowedData!.requestImage(row, col) : undefined,
      isRowStillAssigned: windowed
        ? (rowEl, row) => {
            const pr = pool.find((p) => p.el === rowEl);
            return !destroyed && !!pr && pr.assignedDataRow === row;
          }
        : undefined,
    });
  }

  const imageViewer = createImageViewerController({
    getColumns: () => columns,
    getData: () => data,
    isDestroyed: () => destroyed,
    requestImage: windowed ? (row, col) => windowedData!.requestImage(row, col) : undefined,
  });

  // --- Render loop ---

  let lastScrollTop = -1;
  let lastViewportHeight = -1;
  let scheduledRaf: number | null = null;

  function scheduleRender() {
    if (scheduledRaf !== null) return;
    scheduledRaf = requestAnimationFrame(() => {
      scheduledRaf = null;
      render();
    });
  }

  function renderImmediately() {
    if (scheduledRaf !== null) {
      cancelAnimationFrame(scheduledRaf);
      scheduledRaf = null;
    }
    render();
  }

  function updateMountedColumnWidth(colIndex: number) {
    for (const pr of pool) {
      if (pr.assignedRow === -1) continue;
      pr.cells[colIndex].style.width = colWidths[colIndex] + "px";
      applyCellPinStyle(pr.cells[colIndex], colIndex);
    }
  }

  function render() {
    // An anchored relayout rebuilt positions and moved scrollTop together: rows
    // kept in the pool below need their transforms rewritten in this frame.
    let relayout = false;
    /** The anchor this frame restored; rows measured below re-apply it. */
    let anchor: ScrollAnchor | null = null;
    if (heightsDirty) {
      recomputeAllHeights();
      // Account for header height — row pool is absolute inside scroll-content
      rowPool.style.top = headerEl.offsetHeight + "px";
      anchor = pendingScrollAnchor;
      relayout = restoreScrollAnchor();
    }

    if (filteredCount === 0) {
      emptyEl.style.display = "";
      rowPool.style.display = "none";
      return;
    }
    emptyEl.style.display = "none";
    rowPool.style.display = "";

    const headerH = headerEl.offsetHeight;
    // Always keep the row pool below the sticky header
    rowPool.style.top = headerH + "px";
    const scrollTop = Math.max(0, viewport.scrollTop * scrollScale - headerH);
    const viewportH = viewport.clientHeight;

    // True visible range (no overscan) — used for header overlays
    const visFirst = rowAtOffset(scrollTop);
    const visLast = Math.min(rowAtOffset(scrollTop + viewportH), filteredCount - 1);

    // Near the end of the loaded rows while at rest: tell the host once per
    // row count. A paused load re-arms this when it appends more rows.
    if (
      options?.onScrollNearEnd &&
      !footer.isStreaming() &&
      filteredCount > 0 &&
      visLast >= filteredCount - 1 - OVERSCAN &&
      scrollNearEndRowCount !== rowCount
    ) {
      scrollNearEndRowCount = rowCount;
      options.onScrollNearEnd();
    }

    const first = Math.max(0, visFirst - OVERSCAN);
    const last = Math.min(visLast + OVERSCAN, filteredCount - 1);

    // Prefetch visible rows in batch (WASM viewport optimization)
    if (windowed) {
      requestWindowFor(first, last);
    } else if (data.prefetchViewport) {
      const visibleDataRows: number[] = [];
      for (let r = first; r <= last; r++) {
        visibleDataRows.push(viewIndices[r]);
      }
      data.prefetchViewport(visibleDataRows);
    }

    for (const pr of pool) {
      if (pr.assignedRow !== -1 && (pr.assignedRow < first || pr.assignedRow > last)) {
        releasePooledRow(pr);
      }
    }

    for (const pr of pool) {
      if (pr.assignedRow === -1) continue;
      if (viewIndices[pr.assignedRow] !== pr.assignedDataRow) {
        releasePooledRow(pr);
      }
    }

    // The row under the header's bottom edge, from live geometry, for frames
    // with no restored anchor. Off the top only: at scrollTop 0 nothing above
    // can push the content, and before the first layout positions are all zero.
    let edge: ScrollAnchor | null = null;
    if (!anchor && viewport.scrollTop > 0 && totalHeight > 0) {
      const edgeVirtual = viewport.scrollTop * scrollScale;
      const row = Math.min(rowAtOffset(edgeVirtual), filteredCount - 1);
      edge = { row, offset: Math.max(0, edgeVirtual - rowPositions[row]) };
    }

    let lazyPrepared = false;
    let measuredAboveEdge = false;
    for (let r = first; r <= last; r++) {
      const dataRow = viewIndices[r];

      // Lazy-prepare cells on first visibility. An unresolved windowed row
      // (-1) keeps the estimate until its cells arrive.
      if (dataRow >= 0 && !cellCaches[dataRow]) {
        cellCaches[dataRow] = prepareCellRow(dataRow);
        // Recompute this row's height now that we have real measurements
        rowHeights[r] = computeRowHeight(r);
        lazyPrepared = true;
        if (edge && r < edge.row) measuredAboveEdge = true;
      }
    }

    // Newly measured rows can shift every downstream row position. Rebuild
    // before assigning transforms so Safari never paints a mixed frame where
    // some rows use measured heights and others still use estimated offsets.
    if (lazyPrepared) {
      rebuildPositions();
      // Overscan rows above the viewport measured for the first time would
      // push the row under the header down. Hold it: the restored anchor in
      // an anchored frame, otherwise the edge row captured above. Each render
      // after a jump measures more rows above, so without this the content
      // creeps down one render at a time.
      if (anchor) applyScrollAnchor(anchor);
      else if (edge && measuredAboveEdge) applyScrollAnchor(edge);
    }

    for (let r = first; r <= last; r++) {
      const dataRow = viewIndices[r];
      let existing = false;
      for (const pr of pool) {
        if (pr.assignedRow === r && pr.assignedDataRow === dataRow) {
          existing = true;
          break;
        }
      }
      if (existing) continue;

      const pr = getPooledRow();
      pr.assignedRow = r;
      pr.assignedDataRow = dataRow;
      pr.el.style.display = "";
      pr.el.style.transform = `translateY(${rowPositions[r] - virtualOffset}px)`;
      pr.el.style.height = rowHeights[r] + "px";
      pr.el.setAttribute("aria-rowindex", String(r + 2)); // 1-based, header is row 1

      if (r % 2 === 1) pr.el.classList.add("sift-row-alt");
      else pr.el.classList.remove("sift-row-alt");
      if (focusedDataRow !== null && dataRow === focusedDataRow) {
        pr.el.classList.add("sift-row-focused");
      } else {
        pr.el.classList.remove("sift-row-focused");
      }
      if (windowed) pr.el.classList.toggle("sift-row-placeholder", dataRow < 0);

      for (let c = 0; c < columns.length; c++) {
        renderCell(pr.cells[c], dataRow, c);
        pr.cells[c].style.width = colWidths[c] + "px";
        applyCellPinStyle(pr.cells[c], c);
      }
    }

    if (windowed) {
      let busy = false;
      for (let r = visFirst; r <= visLast && !busy; r++) busy = viewIndices[r] < 0;
      container.setAttribute("aria-busy", String(busy));
    }

    // Transforms depend on virtualOffset, which changes with scrollTop whenever
    // scrollScale > 1. Re-apply to every visible row on every render so scaled
    // tables track the scrollbar correctly. The ~50 style writes are trivial
    // next to the scroll event rate.
    if (scrollScale !== 1) {
      for (const pr of pool) {
        if (pr.assignedRow === -1) continue;
        pr.el.style.transform = `translateY(${rowPositions[pr.assignedRow] - virtualOffset}px)`;
      }
    }

    if (
      relayout ||
      lazyPrepared ||
      (lastScrollTop === scrollTop && lastViewportHeight === viewportH)
    ) {
      for (const pr of pool) {
        if (pr.assignedRow === -1) continue;
        for (let c = 0; c < columns.length; c++) {
          pr.cells[c].style.width = colWidths[c] + "px";
        }
        pr.el.style.height = rowHeights[pr.assignedRow] + "px";
        pr.el.style.transform = `translateY(${rowPositions[pr.assignedRow] - virtualOffset}px)`;
      }
    }

    if (visFirst !== lastVisFirst || visLast !== lastVisLast) {
      lastVisFirst = visFirst;
      lastVisLast = visLast;
      updateVisibleOverlays(visFirst, visLast);
    }

    lastScrollTop = scrollTop;
    lastViewportHeight = viewportH;

    const domStr = `${first}–${Math.min(last, filteredCount - 1)} loaded · ${pool.filter((p) => p.assignedRow !== -1).length} DOM rows`;
    footer.updateDomStat(domStr);
  }

  // --- Scroll handler ---

  function onScroll() {
    // Header scrolls naturally with content (it's inside scroll-content)
    updateVirtualOffset();
    scheduleRender();
  }

  viewport.addEventListener("scroll", onScroll, { passive: true });

  const onWindowResize = () => {
    fitLastColumnToViewport();
    recomputeScrollGeometry();
    scheduleRender();
  };
  window.addEventListener("resize", onWindowResize);

  // --- Mobile tap-row detail sheet ---

  const detailSheet = createDetailSheet();

  // Click detection on rows: toggle inline focus (HF-style row expand) on
  // desktop / mouse, fall through to the mobile detail-sheet path below for
  // touch under 768 px. Track pointerdown/up coordinates so dragging to
  // select text doesn't trip the toggle.
  viewport.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    const button = target.closest(".sift-cell-image-thumb-button") as HTMLButtonElement | null;
    if (!button) return;
    e.preventDefault();
    e.stopPropagation();

    const rowEl = button.closest(".sift-row") as HTMLDivElement | null;
    const cellEl = button.closest(".sift-cell") as HTMLDivElement | null;
    if (!rowEl || !cellEl) return;

    const colIndex = Number.parseInt(cellEl.getAttribute("aria-colindex") ?? "", 10) - 1;
    const imageIndex = Number.parseInt(button.dataset.siftImageIndex ?? "", 10);
    if (
      !Number.isInteger(colIndex) ||
      !Number.isInteger(imageIndex) ||
      colIndex < 0 ||
      colIndex >= columns.length ||
      imageIndex < 0
    ) {
      return;
    }

    for (const pr of pool) {
      if (pr.el === rowEl && pr.assignedRow !== -1) {
        imageViewer.show(viewIndices[pr.assignedRow], colIndex, imageIndex);
        break;
      }
    }
  });

  let focusDownX = 0;
  let focusDownY = 0;
  let focusDownActive = false;

  viewport.addEventListener("pointerdown", (e) => {
    // Skip the cases owned by the mobile detail-sheet handler below.
    if (window.innerWidth < 768 && e.pointerType === "touch") return;
    focusDownX = e.clientX;
    focusDownY = e.clientY;
    focusDownActive = true;
  });

  viewport.addEventListener("pointerup", (e) => {
    if (!focusDownActive) return;
    focusDownActive = false;
    if (window.innerWidth < 768 && e.pointerType === "touch") return;
    if (e.button !== 0 && e.pointerType === "mouse") return; // left-click only
    const dx = Math.abs(e.clientX - focusDownX);
    const dy = Math.abs(e.clientY - focusDownY);
    if (dx > FOCUS_TOGGLE_MAX_DRAG_PX || dy > FOCUS_TOGGLE_MAX_DRAG_PX) return; // dragged → text selection

    const target = e.target as HTMLElement;
    // Skip if the click landed on something interactive — the column resize
    // handle, an image thumb, an inline button, the detail sheet, etc.
    if (target.closest("button, a, .sift-resize-handle, .sift-cell-image-thumb")) {
      return;
    }
    const rowEl = target.closest(".sift-row") as HTMLDivElement | null;
    if (!rowEl) return;
    for (const pr of pool) {
      if (pr.el === rowEl && pr.assignedRow !== -1) {
        const dataRow = viewIndices[pr.assignedRow];
        if (dataRow < 0) break; // windowed placeholder
        setFocusedDataRow(focusedDataRow === dataRow ? null : dataRow);
        break;
      }
    }
  });

  // Tap detection on rows: click on narrow viewports opens detail sheet.
  // We use pointerdown/pointerup to distinguish taps from scrolls/long-presses.
  let tapStartTime = 0;
  let tapStartX = 0;
  let tapStartY = 0;
  const TAP_MAX_DURATION = 300;
  const TAP_MAX_DISTANCE = 10;

  viewport.addEventListener("pointerdown", (e) => {
    if (window.innerWidth >= 768) return;
    if (e.pointerType !== "touch") return;
    tapStartTime = e.timeStamp;
    tapStartX = e.clientX;
    tapStartY = e.clientY;
  });

  viewport.addEventListener("pointerup", (e) => {
    if (window.innerWidth >= 768) return;
    if (e.pointerType !== "touch") return;

    const duration = e.timeStamp - tapStartTime;
    const dx = Math.abs(e.clientX - tapStartX);
    const dy = Math.abs(e.clientY - tapStartY);
    if (duration > TAP_MAX_DURATION || dx > TAP_MAX_DISTANCE || dy > TAP_MAX_DISTANCE) return;

    // Find which pool row was tapped
    const target = e.target as HTMLElement;
    if (target.closest("button, a, .sift-resize-handle, .sift-cell-image-thumb")) {
      return;
    }
    const rowEl = target.closest(".sift-row") as HTMLDivElement | null;
    if (!rowEl) return;

    for (const pr of pool) {
      if (pr.el === rowEl && pr.assignedRow !== -1) {
        detailSheet.show(viewIndices[pr.assignedRow], columns, data);
        break;
      }
    }
  });

  // --- Column resize ---

  function onResizeStart(e: PointerEvent, colIndex: number) {
    e.preventDefault();
    e.stopPropagation();
    const handle = e.currentTarget as HTMLDivElement;
    handle.classList.add("dragging");
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startWidth = colWidths[colIndex];
    const isLast = colIndex === columns.length - 1;
    if (isLast) lastColumnAutoFill = false;

    const onMove = (ev: PointerEvent) => {
      const delta = ev.clientX - startX;
      colWidths[colIndex] = Math.max(MIN_COL_WIDTH, startWidth + delta);
      headerCells[colIndex].style.width = colWidths[colIndex] + "px";
      updateScrollContentWidth();
      updatePinnedStyles();
      updateMountedColumnWidth(colIndex);
      if (!isLast) {
        fitLastColumnToViewport(false, false, false, false);
        updatePinnedStyles();
        updateMountedColumnWidth(columns.length - 1);
      }
    };

    const onUp = () => {
      handle.classList.remove("dragging");
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      renderSummary(colIndex);
      if (!isLast) renderSummary(columns.length - 1);
      markHeightsDirty(true);
      renderImmediately();
    };

    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
  }

  // --- Sort ---

  function onSortClick(col: number) {
    if (toolsDisabled()) return;
    if (sortState && sortState.col === col) {
      if (sortState.dir === "asc") sortState = { col, dir: "desc" };
      else sortState = null;
    } else {
      sortState = { col, dir: "asc" };
    }

    updateSortUI();
    if (windowed) startQuery(true);
    else applyFilterAndSort();
    // Reset vertical scroll but preserve horizontal position
    viewport.scrollTop = 0;
    for (const pr of pool) {
      releasePooledRow(pr);
    }
    scheduleRender();
    notifyChange();
  }

  function updateSortUI() {
    for (let c = 0; c < columns.length; c++) {
      const arrow = headerCells[c].querySelector(".sift-sort-arrow");
      if (!arrow) continue;
      if (sortState && sortState.col === c) {
        arrow.textContent = sortState.dir === "asc" ? " ↑" : " ↓";
        headerCells[c].setAttribute(
          "aria-sort",
          sortState.dir === "asc" ? "ascending" : "descending",
        );
      } else {
        arrow.textContent = "";
        headerCells[c].removeAttribute("aria-sort");
      }
    }
  }

  // --- Batch append handler ---

  function onBatchAppended() {
    if (windowed) {
      // The data side normally pushes `rows-appended`; a direct call re-reads it.
      onRowsAppended(windowedData!.rowCount, unfilteredSummaries);
      return;
    }
    const newRowCount = data.rowCount;
    // Hold the row under the header across the relayout: captured from the
    // rows painted now, restored after the next render rebuilds positions for
    // the grown row count. Before the first layout there is nothing to hold.
    if (totalHeight > 0) markHeightsDirty(true);
    growBuffers(newRowCount);

    // Cells will be lazy-prepared when they enter the viewport

    rowCount = newRowCount;
    // Re-filter and re-sort with new data
    applyFilterAndSort();

    // Save the latest unfiltered summaries
    unfilteredSummaries = [...data.columnSummaries];

    // If filters are active, recompute from filtered rows
    if (hasActiveFilters() && data.recomputeFilteredSummaries) {
      recomputeFilteredSummaries();
    }

    // Update row count display
    updateRowCountDisplay();

    // Re-render non-histogram summaries (categorical, boolean) immediately —
    // they don't have a visible-window overlay so there's no flicker concern.
    // Numeric/timestamp histograms are NOT rendered here; instead we reset
    // the overlay tracking so the scheduled render paints them with the
    // correct visible bins, avoiding the all→windowed flicker.
    for (let c = 0; c < columns.length; c++) {
      const summary = data.columnSummaries[c];
      if (summary && summary.kind !== "numeric" && summary.kind !== "timestamp") {
        renderSummary(c);
      }
    }

    heightsDirty = true;
    lastVisFirst = -1;
    lastVisLast = -1;
    scheduleRender();
  }

  function findSurvivingColumnIndices(newColumns: Column[]): Map<number, number> {
    const unusedNewIndices = new Set(newColumns.map((_, index) => index));
    const survivors = new Map<number, number>();
    for (let oldIndex = 0; oldIndex < columns.length; oldIndex++) {
      const oldColumn = columns[oldIndex];
      for (const newIndex of unusedNewIndices) {
        const newColumn = newColumns[newIndex];
        if (oldColumn.key === newColumn.key && oldColumn.columnType === newColumn.columnType) {
          survivors.set(oldIndex, newIndex);
          unusedNewIndices.delete(newIndex);
          break;
        }
      }
    }
    return survivors;
  }

  function preserveStateFor(
    newColumns: Column[],
    replaceOptions: ReplaceDataOptions | undefined,
  ): {
    sort: TableEngineState["sort"];
    filters: TableEngineState["filters"];
  } {
    // A provider result already satisfies its query: re-applying local filters
    // or sort would evaluate the same predicates twice and could reorder what
    // the provider ordered.
    if (hasCommittedQuery(replaceOptions)) return { sort: null, filters: [] };
    const survivors = findSurvivingColumnIndices(newColumns);
    const preservedFilters: TableEngineState["filters"] = [];
    if (!replaceOptions?.resetFilters) {
      for (let oldIndex = 0; oldIndex < filters.length; oldIndex++) {
        const newIndex = survivors.get(oldIndex);
        if (newIndex === undefined || !filters[oldIndex]) continue;
        preservedFilters.push({
          column: newColumns[newIndex].key,
          filter: filters[oldIndex],
        });
      }
    }

    let preservedSort: TableEngineState["sort"] = null;
    if (!replaceOptions?.resetSort && sortState) {
      const newSortIndex = survivors.get(sortState.col);
      if (newSortIndex !== undefined) {
        preservedSort = {
          column: newColumns[newSortIndex].key,
          direction: sortState.dir,
        };
      }
    }

    return { sort: preservedSort, filters: preservedFilters };
  }

  function sameColumnShape(newColumns: Column[]): boolean {
    return (
      columns.length === newColumns.length &&
      columns.every(
        (column, index) =>
          column.key === newColumns[index].key &&
          column.columnType === newColumns[index].columnType,
      )
    );
  }

  function hidePooledRows() {
    for (const pr of pool) {
      releasePooledRow(pr);
    }
  }

  function hasCommittedQuery(
    replaceOptions: ReplaceDataOptions | undefined,
  ): replaceOptions is ReplaceDataOptions & { committedQuery: TableQuery | null } {
    return replaceOptions?.committedQuery !== undefined;
  }

  function replaceData(
    newData: TableData | WindowedTableData,
    replaceOptions?: ReplaceDataOptions,
  ) {
    const replacementStreaming = replaceOptions?.streaming ?? footer.isStreaming();
    const preserved = preserveStateFor(newData.columns, replaceOptions);
    const nextFooterControl =
      replaceOptions?.footerControl === undefined
        ? footer.getFooterControl()
        : (replaceOptions.footerControl ?? undefined);
    const nextCommittedQuery = hasCommittedQuery(replaceOptions)
      ? replaceOptions.committedQuery
      : undefined;

    // A mode change (resident ↔ windowed) rebuilds like a new column shape.
    if (isWindowedTableData(newData) !== windowed || !sameColumnShape(newData.columns)) {
      destroy();
      const rebuildOptions: InternalTableEngineOptions = {
        ...options,
        footerControl: nextFooterControl,
        committedQuery: nextCommittedQuery,
      };
      const replacement = createTable(container, newData, rebuildOptions);
      if (!replacementStreaming) {
        replacement.setStreamingDone();
      }
      Object.assign(api, replacement);
      if (preserved.sort) {
        replacement.setSort(preserved.sort.column, preserved.sort.direction);
      }
      for (const preservedFilter of preserved.filters) {
        const newIndex = newData.columns.findIndex(
          (column) => column.key === preservedFilter.column,
        );
        if (newIndex !== -1) replacement.setFilter(newIndex, preservedFilter.filter);
      }
      return;
    }

    if (replaceOptions?.streaming !== undefined) {
      footer.setStreamingState(replaceOptions.streaming);
    }

    footer.setFooterControl(nextFooterControl ?? null);

    const oldData = data;
    const oldWindowedData = windowedData;
    columns = newData.columns;
    // Same mode as construction: a windowed swap gets a fresh reader and
    // subscription; summaries arrive with its first query.
    data = isWindowedTableData(newData) ? attachWindowed(newData) : newData;
    rowCount = newData.rowCount;
    growBuffers(rowCount);
    filteredCount = rowCount;
    unfilteredSummaries = [...data.columnSummaries];
    if (windowed) {
      // A new source: nothing of the old snapshot is resolved any more.
      viewIndices.fill(-1, 0, filteredCount);
      wantedWindow = null;
      pendingCommit = null;
      dataFailed = false;
      updatePlaceholderHeight();
    }

    if (replaceOptions?.resetSort) {
      sortState = null;
    }
    if (replaceOptions?.resetFilters) {
      filters = columns.map(() => null);
    }
    // The provider answered the query, so local state starts clean; without a
    // committed query the rows are a file or stream again and own no count.
    if (nextCommittedQuery !== undefined) {
      sortState = null;
      filters = columns.map(() => null);
    }
    committedQuery = nextCommittedQuery;
    resultCount = undefined;

    cellCaches.length = 0;
    focusedDataRow = null;
    lastVisFirst = -1;
    lastVisLast = -1;
    pendingScrollAnchor = null;

    for (let c = 0; c < columns.length; c++) {
      const label = headerCells[c].querySelector(".sift-th-label");
      if (label) label.textContent = columns[c].label;
      const typeIcon = headerCells[c].querySelector(".sift-type-icon");
      if (typeIcon) {
        typeIcon.textContent = typeIconChar(columns[c].columnType);
        typeIcon.setAttribute("title", columns[c].columnType);
      }
    }

    applyFilterAndSort();
    if (hasActiveFilters() && data.recomputeFilteredSummaries) {
      recomputeFilteredSummaries();
    }
    updateSortUI();
    updateRowCountDisplay();
    rebuildFilterPills();
    renderAllSummaries();
    updateFilteredLabels();
    hidePooledRows();
    viewport.scrollTop = 0;
    heightsDirty = true;
    scheduleRender();
    if (oldData !== newData && oldWindowedData !== newData) oldData.dispose?.();
    notifyChange();
  }

  // --- Boot ---

  // Pills are otherwise built on filter changes; a rebuilt engine starts with
  // committed filters to show.
  if (committedQuery) rebuildFilterPills();

  // Windowed: listen for pushes and ask for the first permutation and summaries.
  if (windowed) {
    subscribeWindowed(windowedData!);
    startQuery();
  }

  // pretext caches segment widths per font string. Widths measured before a
  // web font loads are the fallback font's, so a load has to clear that cache
  // before cells are prepared again. `loadingdone` also covers faces that
  // load after boot, such as a `unicode-range` subset first used by a later
  // batch of rows. Loads of other families (a host's code font) are skipped:
  // re-preparing touches every row the user has scrolled past.
  const cellFamilies = cellFont
    .slice(cellFont.indexOf(" ") + 1)
    .split(",")
    .map((f) =>
      f
        .trim()
        .replace(/^["']|["']$/g, "")
        .toLowerCase(),
    );
  function onFontsLoaded(event: Event) {
    if (destroyed) return;
    const faces = (event as Event & { fontfaces?: readonly FontFace[] }).fontfaces;
    if (
      faces &&
      !faces.some((face) =>
        cellFamilies.includes(face.family.replace(/^["']|["']$/g, "").toLowerCase()),
      )
    ) {
      return;
    }
    clearCache();
    for (let r = 0; r < rowCount; r++) {
      const cache = cellCaches[r];
      if (!cache) continue;
      for (let c = 0; c < columns.length; c++) {
        cache[c].prepared = prepare(data.getCell(r, c), cellFont);
        cache[c].lastWidth = -1;
      }
    }
    heightsDirty = true;
    scheduleRender();
  }
  const fontFaces = typeof document.fonts?.addEventListener === "function" ? document.fonts : null;
  fontFaces?.addEventListener("loadingdone", onFontsLoaded);

  scheduleRender();

  // Watch for header height changes (e.g. when React summary charts mount async)
  // so rowPool.style.top stays in sync
  let headerResizeObserver: ResizeObserver | null = null;
  let viewportResizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined") {
    headerResizeObserver = new ResizeObserver(() => {
      heightsDirty = true;
      scheduleRender();
    });
    headerResizeObserver.observe(headerEl);

    // Keep the last column sized to fill the viewport as the container resizes
    // (e.g. the user maximizes the notebook window or resizes a split pane).
    // Also recompute scroll geometry: scrollScale = virtualRange / renderedRange,
    // and renderedRange depends on viewport.clientHeight, so a viewport resize
    // shifts the affine map under our feet when virtualTotal > cap.
    viewportResizeObserver = new ResizeObserver(() => {
      fitLastColumnToViewport();
      recomputeScrollGeometry();
      scheduleRender();
    });
    viewportResizeObserver.observe(viewport);
  }

  // Initial fit in case the proportional scale above left sub-pixel slack.
  fitLastColumnToViewport();

  // --- Keyboard navigation ---

  container.tabIndex = 0;
  container.style.outline = "none";

  function onKeyDown(e: KeyboardEvent) {
    // When the table exceeds the browser's max element height the spacer is
    // clamped and `scrollScale > 1`, so each DOM pixel of scroll covers
    // `scrollScale` virtual pixels of visible content. Divide by scrollScale
    // here so one ArrowDown still advances the visible content by one row
    // instead of `scrollScale` rows.
    const oneRow = (LINE_HEIGHT + CELL_PAD_V) / scrollScale;
    const pageH = viewport.clientHeight / scrollScale;

    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        viewport.scrollTop += oneRow;
        break;
      case "ArrowUp":
        e.preventDefault();
        viewport.scrollTop -= oneRow;
        break;
      case "PageDown":
        e.preventDefault();
        viewport.scrollTop += pageH;
        break;
      case "PageUp":
        e.preventDefault();
        viewport.scrollTop -= pageH;
        break;
      case "Home":
        e.preventDefault();
        viewport.scrollTop = 0;
        break;
      case "End":
        e.preventDefault();
        viewport.scrollTop = viewport.scrollHeight;
        break;
      case "Escape":
        if (hasActiveFilters()) {
          e.preventDefault();
          clearAllFilters();
        }
        break;
    }
  }

  container.addEventListener("keydown", onKeyDown);

  // --- Destroy ---

  let destroyed = false;

  function destroy() {
    if (destroyed) return;
    destroyed = true;

    // Cancel pending render + footer resources (FPS observable, odometers, fullscreen listeners)
    if (scheduledRaf !== null) {
      cancelAnimationFrame(scheduledRaf);
      scheduledRaf = null;
    }
    footer.destroy();
    if (summaryDebounceTimer !== null) clearTimeout(summaryDebounceTimer);

    // Remove event listeners and observers
    fontFaces?.removeEventListener("loadingdone", onFontsLoaded);
    headerResizeObserver?.disconnect();
    viewport.removeEventListener("scroll", onScroll);

    container.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("resize", onWindowResize);
    viewportResizeObserver?.disconnect();

    // Unmount React roots
    for (const el of summaryContainers) {
      unmountColumnSummary(el);
    }
    unmountColumnMenu();

    // Dismiss detail sheet if open
    detailSheet.dismiss();
    imageViewer.dismiss();

    // Revoke every outstanding image Blob URL before we drop the DOM.
    // Cell recycling already revokes per-cell on rerender; destroy() is
    // the only path that wipes the container without first cycling
    // through renderCell, so without this sweep the URLs hold memory
    // until the document goes away.
    revokeCellBlobUrls(container);
    // Clear DOM
    container.innerHTML = "";
    container.classList.remove("sift-root", "sift-table-container");
    unsubscribeWindowed?.();
    unsubscribeWindowed = null;
    data.dispose?.();
  }

  // --- Filter API ---

  function recomputeFilteredSummaries() {
    if (!hasActiveFilters()) {
      // Restore unfiltered summaries
      data.columnSummaries = [...unfilteredSummaries];
      return;
    }

    // Build byte mask and delegate to WASM
    const mask = new Uint8Array(rowCount);
    for (let i = 0; i < filteredCount; i++) {
      mask[viewIndices[i]] = 1;
    }
    data.recomputeFilteredSummaries!(mask, filteredCount);

    // Carry forward isIndex from unfiltered summaries — WASM doesn't track it
    for (let c = 0; c < columns.length; c++) {
      const unfiltered = unfilteredSummaries[c];
      const filtered = data.columnSummaries[c];
      if (unfiltered?.kind === "numeric" && filtered?.kind === "numeric" && unfiltered.isIndex) {
        filtered.isIndex = true;
      }
    }
  }

  function updateFilteredLabels() {
    updateFilteredLabelsDom({
      columns,
      headerCells,
      filters,
      unfilteredSummaries,
      filteredSummaries: data.columnSummaries,
    });
  }

  // Debounced summary recomputation — expensive, deferred during brush drag
  let summaryDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  const SUMMARY_DEBOUNCE_MS = 120;

  function scheduleSummaryRecompute() {
    if (summaryDebounceTimer !== null) clearTimeout(summaryDebounceTimer);
    summaryDebounceTimer = setTimeout(() => {
      summaryDebounceTimer = null;
      recomputeFilteredSummaries();
      renderAllSummaries();
      updateFilteredLabels();
    }, SUMMARY_DEBOUNCE_MS);
  }

  function onFilterChanged() {
    // With the data side gone no query can answer; the filter state stays as
    // the last answered query left it.
    if (toolsDisabled()) return;
    // Filtering can hide the focused row entirely, leaving the user with no
    // visual cue for what's still expanded. Reset and let them re-pick.
    focusedDataRow = null;
    if (windowed) startQuery(true);
    else applyFilterAndSort();
    // Fast path: update rows immediately, defer expensive summary recomputation
    updateRowCountDisplay();
    rebuildFilterPills();
    // Announce to screen readers
    footer.ariaLive.textContent = hasActiveFilters()
      ? `Filtered to ${filteredCount.toLocaleString()} of ${rowCount.toLocaleString()} rows`
      : `${rowCount.toLocaleString()} rows`;
    // WASM path is fast enough to compute summaries synchronously — no flicker.
    // JS fallback still debounces since it's O(rows × cols) with per-cell access.
    if (windowed) {
      // Summaries arrive with the query result.
    } else if (data.recomputeFilteredSummaries) {
      if (summaryDebounceTimer !== null) {
        clearTimeout(summaryDebounceTimer);
        summaryDebounceTimer = null;
      }
      recomputeFilteredSummaries();
      renderAllSummaries();
      updateFilteredLabels();
    } else {
      scheduleSummaryRecompute();
    }
    viewport.scrollTop = 0;
    for (const pr of pool) {
      releasePooledRow(pr);
    }
    lastVisFirst = -1;
    lastVisLast = -1;
    scheduleRender();
    notifyChange();
  }

  function setFilter(colIndex: number, filter: ColumnFilter) {
    if (toolsDisabled()) return;
    filters[colIndex] = filter;
    onFilterChanged();
  }

  function clearFilter(colIndex: number) {
    if (toolsDisabled()) return;
    filters[colIndex] = null;
    onFilterChanged();
  }

  function clearAllFilters() {
    if (toolsDisabled()) return;
    for (let i = 0; i < filters.length; i++) filters[i] = null;
    onFilterChanged();
  }

  // --- State getters ---

  function getSort(): TableEngineState["sort"] {
    if (!sortState) return null;
    return { column: columns[sortState.col].key, direction: sortState.dir };
  }

  function setSortByName(column: string, direction: "asc" | "desc") {
    if (toolsDisabled()) return;
    const colIndex = columns.findIndex((c) => c.key === column);
    if (colIndex === -1) return;
    sortState = { col: colIndex, dir: direction };

    updateSortUI();
    if (windowed) startQuery(true);
    else applyFilterAndSort();
    viewport.scrollTop = 0;
    for (const pr of pool) {
      releasePooledRow(pr);
    }
    scheduleRender();
  }

  function getFilters(): TableEngineState["filters"] {
    const result: TableEngineState["filters"] = [];
    for (let i = 0; i < columns.length; i++) {
      if (filters[i]) {
        result.push({ column: columns[i].key, filter: filters[i] });
      }
    }
    return result;
  }

  function getState(): TableEngineState {
    const state: TableEngineState = {
      sort: getSort(),
      filters: getFilters(),
      filteredCount: windowed ? reportedFilteredCount() : filteredCount,
      totalCount: rowCount,
      loadedCount: rowCount,
      pending,
      dataFailed,
    };
    if (committedQuery !== undefined) state.committedQuery = committedQuery;
    if (resultCount !== undefined) state.resultCount = resultCount;
    return state;
  }

  function setResultCount(count: Count) {
    resultCount = count;
    updateRowCountDisplay();
    notifyChange();
  }

  function notifyChange() {
    options?.onChange?.(getState());
  }

  // --- Column context menu action handler ---

  function handleColumnAction(colIndex: number, action: ColumnAction) {
    if (
      toolsDisabled() &&
      (action.kind === "sort" || action.kind === "cast" || action.kind === "undo-cast")
    ) {
      return;
    }
    switch (action.kind) {
      case "sort":
        if (sortState?.col === colIndex && sortState.dir === action.direction) {
          sortState = null; // toggle off
        } else {
          sortState = { col: colIndex, dir: action.direction };
        }
        updateSortUI();
        if (windowed) startQuery(true);
        else applyFilterAndSort();
        viewport.scrollTop = 0;
        for (const pr of pool) {
          releasePooledRow(pr);
        }
        scheduleRender();
        notifyChange();
        break;

      case "pin":
        pinnedColumns.add(colIndex);
        visualOrder = computeVisualOrder();
        reorderColumns();
        updatePinnedStyles();
        break;

      case "unpin":
        pinnedColumns.delete(colIndex);
        visualOrder = computeVisualOrder();
        reorderColumns();
        updatePinnedStyles();
        break;

      case "cast":
        if (footer.isStreaming()) break; // Cast blocked during streaming — schema mismatch would crash WASM
        if (windowed) {
          startCast((w, gen) => w.castColumn?.(colIndex, action.targetType, gen));
          break;
        }
        if (data.castColumn) {
          try {
            data.castColumn(colIndex, action.targetType);
          } catch (e) {
            console.warn("Cast failed:", e);
            break;
          }
          // Update the column metadata
          columns[colIndex].columnType = action.targetType;
          columns[colIndex].numeric = action.targetType === "numeric";
          // Update type icon
          const icon = headerCells[colIndex].querySelector(".sift-type-icon");
          if (icon) {
            icon.textContent = typeIconChar(action.targetType);
            icon.setAttribute("title", action.targetType);
          }
          // Recompute summaries from source (WASM or accumulators)
          if (data.recomputeSummaries) data.recomputeSummaries();
          unfilteredSummaries = [...data.columnSummaries];
          if (hasActiveFilters()) recomputeFilteredSummaries();
          renderAllSummaries();
          heightsDirty = true;
          for (const pr of pool) {
            releasePooledRow(pr);
          }
          scheduleRender();
        }
        break;

      case "undo-cast":
        if (footer.isStreaming()) break;
        if (windowed) {
          startCast((w, gen) => w.undoCastColumn?.(colIndex, gen));
          break;
        }
        if (data.undoCastColumn) {
          const restoredType = data.undoCastColumn(colIndex);
          // Update the column metadata
          columns[colIndex].columnType = restoredType;
          columns[colIndex].numeric = restoredType === "numeric";
          // Update type icon
          const iconUndo = headerCells[colIndex].querySelector(".sift-type-icon");
          if (iconUndo) {
            iconUndo.textContent = typeIconChar(restoredType);
            iconUndo.setAttribute("title", restoredType);
          }
          // Recompute summaries from source (WASM or accumulators)
          if (data.recomputeSummaries) data.recomputeSummaries();
          unfilteredSummaries = [...data.columnSummaries];
          if (hasActiveFilters()) recomputeFilteredSummaries();
          renderAllSummaries();
          heightsDirty = true;
          for (const pr of pool) {
            releasePooledRow(pr);
          }
          scheduleRender();
        }
        break;
    }
  }

  // Precompute cumulative left offsets for pinned columns
  let pinnedLeftOffsets: number[] = [];
  function recomputePinnedOffsets() {
    pinnedLeftOffsets = Array.from<number>({ length: columns.length }).fill(-1);
    let cumLeft = 0;
    for (let c = 0; c < columns.length; c++) {
      if (pinnedColumns.has(c)) {
        pinnedLeftOffsets[c] = cumLeft;
        cumLeft += colWidths[c];
      }
    }
  }
  recomputePinnedOffsets();
  // Apply initial pinned styles to header THs (not just cells)
  updatePinnedStyles();

  function applyCellPinStyle(cell: HTMLElement, colIndex: number) {
    if (pinnedColumns.has(colIndex)) {
      cell.style.position = "sticky";
      cell.style.left = pinnedLeftOffsets[colIndex] + "px";
      cell.style.zIndex = "1";
      cell.style.background = "var(--sift-panel)";
      cell.style.boxShadow = "2px 0 4px var(--sift-pin-shadow)";
    } else {
      cell.style.position = "";
      cell.style.left = "";
      cell.style.zIndex = "";
      cell.style.background = "";
      cell.style.boxShadow = "";
    }
  }

  function reorderColumns() {
    // Reorder header TH elements to match visualOrder
    for (const colIdx of visualOrder) {
      headerRowEl.appendChild(headerCells[colIdx]);
    }

    // Reorder cells in each pooled row
    for (const pr of pool) {
      for (const colIdx of visualOrder) {
        pr.el.appendChild(pr.cells[colIdx]);
      }
    }

    // Force re-render to update positions
    heightsDirty = true;
    for (const pr of pool) {
      releasePooledRow(pr);
    }
    scheduleRender();
  }

  function updatePinnedStyles() {
    recomputePinnedOffsets();
    // Find the last pinned visual index
    let lastPinnedVi = -1;
    for (let vi = 0; vi < visualOrder.length; vi++) {
      if (pinnedColumns.has(visualOrder[vi])) lastPinnedVi = vi;
    }
    // Iterate in visual order since DOM has been reordered
    const ths = Array.from(headerRowEl.children) as HTMLDivElement[];
    for (let vi = 0; vi < visualOrder.length; vi++) {
      const dataCol = visualOrder[vi];
      const th = ths[vi];
      const handle = th.querySelector(".sift-resize-handle") as HTMLElement | null;
      if (pinnedColumns.has(dataCol)) {
        th.style.position = "sticky";
        th.style.left = pinnedLeftOffsets[dataCol] + "px";
        th.style.zIndex = "6";
        th.style.background = "color-mix(in srgb, var(--sift-panel) 90%, var(--sift-bg) 10%)";
        th.style.boxShadow = vi === lastPinnedVi ? "2px 0 4px var(--sift-pin-shadow)" : "";
        // Hide resize bar on last pinned column (shadow provides the edge)
        if (handle) handle.style.opacity = vi === lastPinnedVi ? "0" : "";
      } else {
        th.style.position = "";
        th.style.left = "";
        th.style.zIndex = "";
        th.style.background = "";
        th.style.boxShadow = "";
        if (handle) handle.style.opacity = "";
      }
    }
  }

  // Surface the initial state once the engine is wired so consumers can
  // size their container based on `totalCount` without waiting for the
  // user to interact. Subsequent state changes still fire through
  // notifyChange on sort / filter / append.
  options?.onChange?.(getState());

  const api: TableEngine = {
    onBatchAppended,
    setStreamingDone: footer.setStreamingDone,
    resumeStreaming: footer.resumeStreaming,
    replaceData,
    setFooterControl: footer.setFooterControl,
    destroy,
    setFilter,
    clearFilter,
    clearAllFilters,
    getSort,
    setSort: setSortByName,
    getFilters,
    getState,
    setResultCount,
    getFocusedDataRow: () => focusedDataRow,
    setFocusedDataRow,
  };
  const testHooks: TableEngineTestHooks = {
    captureScrollAnchor,
    restoreScrollAnchor: applyScrollAnchor,
  };
  (api as InternalTableEngine).__test = testHooks;
  return api;
}
