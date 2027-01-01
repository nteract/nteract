import type { SchedulerLike } from "rxjs";

export type OutputState =
  | "connecting"
  | "booting"
  | "loading"
  | "importing"
  | "initializing"
  | "rendering"
  | "ready"
  | "failed"
  | "disposed";

export interface OutputAsset {
  bytes: Uint8Array;
  mediaType: string;
  assetId?: string;
}

export interface ByteSource {
  readonly byteLength: number;
  read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array>;
}

/** One model of a view: its module, its style and its initial state. */
export interface ModelDefinition {
  /** The name of a text/javascript asset. */
  module: string;
  /** The name of a text/css asset. */
  stylesheet?: string;
  /** Initial JSON values, one model key each. */
  state?: Record<string, unknown>;
}

/** A view: the root model, whose module is the asset named "entry", and any
 * child models. A model's data keys come from OutputOptions.files. */
export interface ModuleOutput extends Omit<ModelDefinition, "module"> {
  kind: "module";
  title?: string;
  /** "entry" and every asset a definition names, and no other. */
  assets: { entry: OutputAsset } & Record<string, OutputAsset>;
  /** Child models by id, each referenced as `anywidget:<id>`. The root's id
   * is "root". */
  models?: Record<string, ModelDefinition>;
  imports?: Record<string, OutputAsset>;
  /** Shared chunks to fetch after installing the map. Each URL must have
   * a checked digest in libraryIntegrity. */
  libraryPreloads?: string[];
  /**
   * Bare name → URL of a library module the embedder serves on its own
   * origin: `<origin>/catalog/<revision>/<file>.js`, one revision per map,
   * over https (http only on a loopback host). At most 64.
   */
  libraries?: Record<string, string>;
  /**
   * Library module URL (a library or a chunk it imports, in the same catalog
   * revision) → `sha256-<base64>` of its bytes. The frame's import map
   * carries it, so the browser refuses a module whose bytes differ.
   */
  libraryIntegrity?: Record<string, string>;
}

export type ColumnType = "number" | "bigint" | "date" | "string" | "boolean" | "other";

/** One column of a ColumnSet (src/column-set.ts). `nulls` is a validity mask, 1 = present. */
export interface ColumnSetColumn {
  name: string;
  type: ColumnType;
  values: Float64Array | BigInt64Array | BigUint64Array | unknown[];
  nulls?: Uint8Array;
}

/** A table as it crosses the frame boundary: structured-cloneable, no class instances. */
export interface ColumnSet {
  numRows: number;
  columns: ColumnSetColumn[];
}

/** The formats a file can be read as a table in: `parquet()` and `csv()`. */
export type TableFormat = "parquet" | "csv";

/**
 * One file the embedder serves when the view
 * asks (src/byte-source.ts). Nothing is read at mount.
 */
export interface FileInput extends ByteSource {
  readonly mimeType: string;
  /**
   * The whole file, for a file of at most 5 MiB. Called for one request at a
   * time and delivered at most once per exposed file; the view's live files
   * read whole stay within 32 MiB.
   */
  bytes(signal: AbortSignal): Promise<Uint8Array>;
  /**
   * The file read as a table in `format`, as a ColumnSet the embedder checks
   * when it decodes it; it rejects for a format the file cannot be read in.
   * Called for one request at a time per format and delivered at most once
   * per format per exposed file. Absent when the file is no table in any
   * format: `parquet()` and `csv()` then reject.
   */
  columns?(format: TableFormat, signal: AbortSignal): Promise<ColumnSet>;
}

/** A span of a file, from `file.slice(start, end)`. */
export interface FileRange {
  readonly size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}

/**
 * What a view gets for each bound file, from `model.get(alias)` and
 * from `import f from "data/<alias>"` (src/file-object.ts). `byteLength`
 * and `read` make it a Sift byte source.
 */
export interface FileObject extends ByteSource {
  readonly name: string;
  readonly mimeType: string;
  readonly size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  json(): Promise<unknown>;
  parquet(): Promise<ColumnTable>;
  /**
   * The file parsed as CSV: one plain object per data row, with typed values
   * as `parquet()` gives them, and `columns` naming the columns in file
   * order. Values are always typed, so the options object may be empty or
   * `{ typed: true }`.
   */
  csv(options?: { typed?: true }): Promise<CsvRows>;
  slice(start?: number, end?: number): FileRange;
}

/** One row as a plain object; the view may change it. */
export type Row = Record<string, unknown>;

/** What `csv()` resolves to: Observable FileAttachment.csv's shape. */
export type CsvRows = Row[] & { columns: string[] };

/** A column type as an Arrow DataType reads (typeId from apache-arrow's Type enum). */
export interface ColumnDataType {
  readonly typeId: number;
  readonly unit?: number;
  readonly bitWidth?: number;
  readonly kind: ColumnType;
}

/** One column of a ColumnTable, spelled as an Arrow JS vector. */
export interface TableColumn extends Iterable<unknown> {
  readonly length: number;
  readonly nullCount: number;
  readonly type: ColumnDataType;
  get(index: number): unknown;
  toArray(): Float64Array | BigInt64Array | BigUint64Array | readonly unknown[];
  toJSON(): Float64Array | BigInt64Array | BigUint64Array | readonly unknown[];
}

/** What `parquet()` resolves to (src/table.ts): an Arrow-style table. */
export interface ColumnTable extends Iterable<Row> {
  readonly numRows: number;
  readonly numCols: number;
  readonly schema: {
    readonly fields: readonly { name: string; type: ColumnDataType; nullable: boolean }[];
  };
  getChild(name: string): TableColumn | null;
  getChildAt(index: number): TableColumn | null;
  get(index: number): Row | null;
  toArray(): readonly Row[];
  select(names: readonly string[]): ColumnTable;
}

/** A value the embedder read before handing it over: bytes, which the model
 * holds as a DataView, or a JSON value, which it holds as it is. */
export interface ValueInput {
  readonly value: unknown;
}

/** One data key: a file the view reads itself (the model holds a FileObject),
 * or a value that is ready when the view starts. */
export type DataInput = FileInput | ValueInput;

export interface OutputOptions {
  /** The view's data, by name (src/data.ts): `data/<alias>` for a key of the
   * root model, `models/<id>/data/<alias>` for a key of a child model. */
  files?: Record<string, DataInput>;
  /** The output host's frame path, which serves the bootstrap document. */
  frameUrl: string;
  /**
   * The frame runtime's text, from the embedder's own build, or a function
   * that resolves to it. The host sends it to the bootstrap at boot.
   */
  runtime: string | (() => string | Promise<string>);
  hostContext: OutputHostContext;
  /** The startup limit, from mount to "ready". Default 20 000 ms. */
  timeoutMs?: number;
  /** How long "booting" waits for the runtime to answer. Default 10 000 ms. */
  bootTimeoutMs?: number;
  scheduler?: SchedulerLike;
  onState?: (state: OutputState, error?: string) => void;
  /**
   * A data change reached a rendered view with no `change:<key>` or `change`
   * listener on the key's model, so the frame did not apply it. Called only in "ready"
   * and only for a declared data name. Mount the view again to show it.
   */
  onUnhandledData?: (name: string) => void;
  /**
   * The origin that serves `payload.libraries` at
   * `/catalog/<revision>/<file>.js`. Default: the embedding document's origin.
   */
  libraryOrigin?: string;
  /**
   * Called when the frame requests a host-rendered tooltip (or `null` to hide
   * it). Coordinates `x` and `y` are in the iframe's CSS pixel space. When
   * provided, the frame runtime exposes `host.setTooltip` to views.
   */
  onTooltip?: (tooltip: OutputTooltip | null) => void;
  /**
   * Called when the root model calls `save_changes()` after mutating one or
   * more declared `persistedKeys`. Only keys in `persistedKeys` are forwarded.
   */
  onStateSave?: (patch: Record<string, unknown>) => void;
  /** Model keys the iframe is allowed to forward on `save_changes()`. */
  persistedKeys?: readonly string[];
}

export interface OutputTooltipRow {
  readonly key: string;
  readonly value: string;
}

export interface OutputTooltip {
  /** Cursor X in the iframe's CSS pixel coordinate space. */
  readonly x: number;
  /** Cursor Y in the iframe's CSS pixel coordinate space. */
  readonly y: number;
  /** Optional plain-text heading. */
  readonly title?: string;
  /** Plain-text body when there is no key/value table. */
  readonly text?: string;
  /** Ordered plain-text key/value rows. */
  readonly rows?: readonly OutputTooltipRow[];
}

export interface OutputSnapshot {
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
}

export interface OutputHandle {
  readonly frame: HTMLIFrameElement;
  readonly state: OutputState;
  setHostContext(context: OutputHostContext): void;
  /**
   * Offer a mounted view a new value for one data name it declared at mount.
   * Sent once the view has rendered; throws for an undeclared name. A view
   * with no listener for it answers through `onUnhandledData`.
   */
  setData(name: string, value: DataInput): void;
  /**
   * Apply remote shared/channel state updates to the root model without
   * triggering remounts on unlistened keys or echoing back through `onStateSave`.
   */
  setState(patch: Record<string, unknown>): void;
  /**
   * Request a bounded PNG raster snapshot from a ready output view. A view's
   * own `host.onSnapshot` handler draws it. Without one, `rasterizer`, the
   * source text of an ES module whose default export is
   * `(root, { scale }) => Awaitable<OutputSnapshot | null>`, draws the frame's
   * body (at most 1 MiB). Resolves to null when neither can draw, the
   * drawing fails or is not a valid PNG, the request times out, or the view
   * is not ready.
   */
  snapshot(options?: {
    scale?: number;
    timeoutMs?: number;
    rasterizer?: string;
  }): Promise<OutputSnapshot | null>;
  destroy(): void;
}

/** Structurally compatible with the theme/styles subset of notebook HostContext. */
export interface OutputHostContext {
  theme: "light" | "dark";
  styles?: { variables?: Readonly<Record<string, string>> };
  /**
   * Whether `model.save_changes()` writes back to shared host state (`true`)
   * or stays local to this tab (`false`). Omitted when the embedder does not
   * distinguish persistence modes.
   */
  canSave?: boolean;
}

/** The AFM model API. save_changes forwards the root model's changed
 * `persistedKeys` to `onStateSave` when the embedder provides it, and is
 * otherwise local. send warns once and delivers nothing. */
export interface AnyModel<T extends Record<string, unknown> = Record<string, unknown>> {
  get<K extends keyof T>(key: K): T[K];
  set<K extends keyof T>(key: K, value: T[K]): void;
  /** Set a key without marking it changed: listeners fire, and no later
   * save_changes carries the value. Absent on other AFM hosts. */
  setLocal?<K extends keyof T>(key: K, value: T[K]): void;
  on(event: `change:${string}`, callback: () => void): void;
  /** Fires once after any number of keys change together. */
  on(event: "change", callback: () => void): void;
  on(event: "msg:custom", callback: (message: unknown, buffers: DataView[]) => void): void;
  off(event?: string | null, callback?: Function | null): void;
  save_changes(): void;
  send(content: unknown, callbacks?: unknown, buffers?: ArrayBuffer[] | ArrayBufferView[]): void;
}

export interface WidgetHandle<T = unknown> {
  exports: T;
  render(options: { el: HTMLElement; signal?: AbortSignal }): Promise<void>;
}

export type Awaitable<T> = T | PromiseLike<T>;
export type Cleanup = () => Awaitable<void>;

/** AFM composition plus optional Pages theme helpers. */
export interface OutputRuntimeHost {
  getContext(): Readonly<OutputHostContext>;
  onContextChange(listener: (context: Readonly<OutputHostContext>) => void): () => void;
  onSnapshot?(
    handler: (options: { scale: number }) => Awaitable<OutputSnapshot | null>,
  ): () => void;
  /**
   * Show or hide a plain-text tooltip rendered by the embedding host above the
   * iframe boundary. Present only when the embedder provides `onTooltip`.
   */
  setTooltip?(tooltip: OutputTooltip | null): void;
  getWidget<T = unknown>(ref: string): Promise<WidgetHandle<T>>;
  getModel<T extends Record<string, unknown> = Record<string, unknown>>(
    ref: string,
  ): Promise<AnyModel<T>>;
}

export interface Anywidget {
  initialize?(props: { model: AnyModel; signal: AbortSignal }): Awaitable<void | Cleanup | object>;
  render?(props: {
    model: AnyModel;
    el: HTMLElement;
    signal: AbortSignal;
    host: OutputRuntimeHost;
  }): Awaitable<void | Cleanup>;
}

export type AnywidgetModule = { default: Anywidget | (() => Awaitable<Anywidget>) };
