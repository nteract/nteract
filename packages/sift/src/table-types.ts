import type { Count, TableQuery } from "./query";
import type { WindowedTableData } from "./windowed";

// --- Types ---

export type ColumnType = "numeric" | "categorical" | "timestamp" | "boolean" | "image";

export type Column = {
  key: string;
  label: string;
  width: number;
  sortable: boolean;
  numeric: boolean;
  columnType: ColumnType;
  timezone?: string | null;
};

// --- Metric coverage ---

/** Which rows a metric describes: the resident rows, or the whole dataset. */
export type DataScope = "loaded" | "dataset";
/** How much to trust a metric's value. */
export type MetricPrecision = "exact" | "estimated" | "lower-bound";
/** Where a metric came from: resident rows, file metadata, or a pushed-down query. */
export type MetricSource = "resident" | "metadata" | "query";
export type Coverage = { scope: DataScope; precision: MetricPrecision; source: MetricSource };
export type ScopedValue<T> = Coverage & { value: T };

/**
 * Per-metric coverage of a column summary. Absent means every metric is
 * exact over resident rows, which are the whole dataset.
 */
export type SummaryScope = {
  rows: { loaded: number; dataset?: ScopedValue<number> };
  /** Covers bins / topCategories / allCategories / trueCount / falseCount. */
  distribution: Coverage;
  range?: ScopedValue<{ min: number; max: number }>;
  nullCount?: ScopedValue<number>;
  distinctCount?: ScopedValue<number>;
};

/** Whole-dataset coverage of a TableData. Absent means every row is resident. */
export type DatasetCoverage = {
  loadedRows: number;
  /** Absent when the dataset size is unknown. */
  totalRows?: ScopedValue<number>;
  /** Row groups in the source file, when the source has them. */
  rowGroups?: number;
  truncated: boolean;
  /** True while a load is paused at a soft budget and more rows can be requested. */
  resumable?: boolean;
};

/** Per-column statistics read from Parquet footer metadata at open. */
export type ColumnFileStats = {
  /** Whole-file null count, or null when any row group did not record one. */
  nullCount: number | null;
  min: number | string | boolean | null;
  max: number | string | boolean | null;
  /** Row groups whose bounds were usable. Bounds cover the file only when equal to its row-group count. */
  boundedRowGroups: number;
  /** True when every row group's bounds are exact (not truncated strings). */
  boundsExact: boolean;
  /** min or max is ±Infinity. */
  hasInfinite: boolean;
};

export type NumericColumnSummary = {
  kind: "numeric";
  min: number;
  max: number;
  bins: { x0: number; x1: number; count: number }[];
  /** Number of distinct finite values seen (capped at tracking limit). */
  uniqueCount?: number;
  /** True if this column looks like an index/ID (suppress histogram). */
  isIndex?: boolean;
  /** Number of null/undefined/NaN values. */
  nullCount?: number;
  scope?: SummaryScope;
};

export type CategoryEntry = { label: string; count: number; pct: number };

export type CategoricalColumnSummary = {
  kind: "categorical";
  uniqueCount: number;
  topCategories: CategoryEntry[];
  othersCount: number;
  othersPct: number;
  /** All categories sorted by frequency (descending). Used by the filter popover. */
  allCategories: CategoryEntry[];
  /** Median string length across all unique values. Used for display heuristics. */
  medianTextLength: number;
  /** Number of null values. */
  nullCount?: number;
  scope?: SummaryScope;
};

export type BooleanColumnSummary = {
  kind: "boolean";
  trueCount: number;
  falseCount: number;
  nullCount: number;
  total: number;
  scope?: SummaryScope;
};

export type TimestampColumnSummary = {
  kind: "timestamp";
  min: number;
  max: number;
  bins: { x0: number; x1: number; count: number }[];
  /** Number of null/undefined values. */
  nullCount?: number;
  timezone?: string | null;
  scope?: SummaryScope;
};

export type ColumnSummary =
  | NumericColumnSummary
  | CategoricalColumnSummary
  | BooleanColumnSummary
  | TimestampColumnSummary
  | null;

export type TableData = {
  columns: Column[];
  rowCount: number;
  getCell: (row: number, col: number) => string;
  getCellRaw: (row: number, col: number) => unknown;
  columnSummaries: ColumnSummary[];
  /** Optional: prefetch visible rows in batch (WASM viewport optimization). */
  prefetchViewport?: (dataRowIndices: number[]) => void;
  /** Optional: cast a column to a different type (WASM type override). */
  castColumn?: (colIndex: number, targetType: ColumnType) => void;
  /** Optional: undo a column cast, restoring original type. Returns the original type. */
  undoCastColumn?: (colIndex: number) => ColumnType;
  /** Optional: check if a column has been cast (can be undone). */
  isColumnCast?: (colIndex: number) => boolean;
  /** Optional: recompute all column summaries (e.g. after a cast changes the data). */
  recomputeSummaries?: () => void;
  /** Optional: return sorted row indices for a column (WASM sort optimization). */
  sortColumn?: (colIndex: number, ascending: boolean) => Uint32Array;
  /** Optional: recompute filtered summaries in WASM (crossfilter fast path). */
  recomputeFilteredSummaries?: (mask: Uint8Array, filteredCount: number) => void;
  /** Optional: apply filters in WASM and return matching row indices. */
  filterRows?: (filters: (ColumnFilter | null)[]) => Uint32Array;
  /** Optional: release backing resources when the table engine is destroyed. */
  dispose?: () => void;
  /** Optional: how much of the dataset is resident. Absent means all of it. */
  coverage?: DatasetCoverage;
  /**
   * Optional: footer statistics per column, in column order, fixed at open.
   * Summaries fold them into `scope`; a cast column's entry is ignored since
   * it describes the original type.
   */
  datasetStats?: readonly (ColumnFileStats | null)[];
};

// --- Filter types ---

export type RangeFilter = { kind: "range"; min: number; max: number };
export type SetFilter = { kind: "set"; values: Set<string> };
export type NotInFilter = { kind: "not-in"; values: Set<string> };
export type BooleanFilter = { kind: "boolean"; value: boolean };
export type ColumnFilter = RangeFilter | SetFilter | NotInFilter | BooleanFilter | null;

export type TableEngineState = {
  sort: { column: string; direction: "asc" | "desc" } | null;
  filters: { column: string; filter: ColumnFilter }[];
  filteredCount: number;
  /** Resident rows. The same number as `loadedCount`; kept for compatibility. */
  totalCount: number;
  /** Resident rows; a truncated load holds fewer than the dataset. */
  loadedCount?: number;
  /**
   * The query the resident rows already satisfy, when a provider answered one.
   * `null` means a provider result with no filters; absent means the rows
   * came from a file or stream and every filter is local.
   */
  committedQuery?: TableQuery | null;
  /** Rows matching `committedQuery` in the whole dataset, when known. */
  resultCount?: Count;
  /**
   * True while a windowed source is answering a filter, sort, or cast;
   * `filteredCount` is then the last known value. Always false for resident data.
   */
  pending?: boolean;
  /**
   * A windowed data side reported a fatal error. The rows on screen stay;
   * sort, filter, and cast controls are disabled. Always false for resident data.
   */
  dataFailed?: boolean;
};

export type TableEngineOptions = {
  /** Called whenever sort or filter state changes from UI interaction. */
  onChange?: (state: TableEngineState) => void;
  /**
   * Called when the user removes a committed filter pill. The engine never
   * re-runs queries; the host answers `next` and swaps the result in through
   * `replaceData(data, { committedQuery: next })`.
   */
  onCommittedQueryChange?: (next: TableQuery) => void;
  /** Optional control rendered in the stats/footer bar before built-in buttons. */
  footerControl?: HTMLElement;
  /**
   * Called when the viewport reaches the last loaded rows: the last visible
   * view row is within the overscan of the end and streaming is not active.
   * Fires once per row count, so a paused load gets one call per pause and is
   * re-armed when rows arrive.
   */
  onScrollNearEnd?: () => void;
};

export type ReplaceDataOptions = {
  /** Drop sort state even when the sorted column survives in the new data. */
  resetSort?: boolean;
  /** Drop filters even when filtered columns survive in the new data. */
  resetFilters?: boolean;
  /**
   * Whether the replacement data is still arriving.
   *
   * The engine outlives the data it renders, and the streaming guard gates
   * casts that would crash WASM on a schema mismatch. A caller swapping in an
   * open stream must say so, or the guard stays open from whatever the previous
   * data settled on. Omit to leave the current state alone.
   */
  streaming?: boolean;
  /**
   * Footer control to show from now on, as `TableEngineOptions.footerControl`.
   * `null` removes the current one; omit to keep it.
   */
  footerControl?: HTMLElement | null;
  /**
   * The new rows already satisfy this query (`null`: a provider result with no
   * filters). Local filters and sort are reset instead of being re-applied,
   * and committed filters render as pills the host clears through
   * `onCommittedQueryChange`. Omit to keep the usual preservation, which also
   * clears any committed query and result count.
   */
  committedQuery?: TableQuery | null;
};

/**
 * Options the engine passes itself when a column-shape change rebuilds it.
 * Not public: hosts set a committed query through `replaceData`.
 * @internal
 */
export type InternalTableEngineOptions = TableEngineOptions & {
  committedQuery?: TableQuery | null;
};

export type TableEngine = {
  onBatchAppended(): void;
  /** Signal that all batches have been loaded and streaming is complete. */
  setStreamingDone(): void;
  /**
   * Re-arm the streaming guard after `setStreamingDone()`: casts are blocked
   * again and the status indicator shows loading until the next
   * `setStreamingDone()`. Used when a paused load resumes.
   */
  resumeStreaming(): void;
  replaceData(newData: TableData | WindowedTableData, options?: ReplaceDataOptions): void;
  /**
   * Show `control` in the footer from now on, as
   * `TableEngineOptions.footerControl`; `null` removes the current one. Rows,
   * scroll position, sort, and filters are left alone.
   */
  setFooterControl(control: HTMLElement | null): void;
  destroy(): void;
  setFilter(colIndex: number, filter: ColumnFilter): void;
  clearFilter(colIndex: number): void;
  clearAllFilters(): void;
  /** Get current sort state. */
  getSort(): { column: string; direction: "asc" | "desc" } | null;
  /** Programmatically sort by column name and direction. Pass null to clear. */
  setSort(column: string, direction: "asc" | "desc"): void;
  /** Get current filter state for all columns. */
  getFilters(): { column: string; filter: ColumnFilter }[];
  /** Get the full explorer state (sort + filters + counts) in a serializable format. */
  getState(): TableEngineState;
  /**
   * Record how many whole-dataset rows match the committed query. Updates the
   * footer; cleared by `replaceData` without `committedQuery`.
   */
  setResultCount(count: Count): void;
  /**
   * Currently focused (expanded) data row, or `null` when every row uses the
   * collapsed text-line cap. Tracked by data row, so focus survives sort
   * changes; reset on filter changes since the focused row may filter out.
   */
  getFocusedDataRow(): number | null;
  /**
   * Programmatically focus a data row (expanding its text cells past the
   * collapsed cap). Pass `null` to collapse everything.
   */
  setFocusedDataRow(dataRow: number | null): void;
};

/**
 * A view row and an offset into it, in virtual content pixels (the space
 * `rowPositions` lives in, header excluded). See `captureScrollAnchor`.
 * @internal
 */
export type ScrollAnchor = { row: number; offset: number };

/**
 * Engine internals for tests. Not exported from `index.ts`.
 * @internal
 */
export type TableEngineTestHooks = {
  captureScrollAnchor(): ScrollAnchor | null;
  /** Scroll so `anchor` sits under the header's bottom edge again. */
  restoreScrollAnchor(anchor: ScrollAnchor): void;
};

/** @internal */
export type InternalTableEngine = TableEngine & { __test: TableEngineTestHooks };

export type SortState = { col: number; dir: "asc" | "desc" } | null;
