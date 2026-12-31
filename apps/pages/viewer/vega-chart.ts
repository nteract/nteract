// Interactive Vega-Lite charts inside @nteract/output-frame.
// The host validates structural admission (checkChartSpec), bounds row/cell
// counts, passes named Page datasets as ColumnSet files, and mounts Vega-Lite
// inside the cross-origin sandboxed frame using the catalog's
// @nteract/vega-chart module.
import { mountModuleOutput, readHostContext } from "@nteract/output-frame";
import { ESM_MEDIA_TYPE, OUTPUT_FRAME_URL } from "../shared/output-view.ts";
import { CHART_MAX_CELLS, CHART_MAX_ROWS, checkChartSpec } from "../shared/chart-spec.ts";
import { PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.ts";
import { VEGA_CHART_LIBRARY } from "../shared/widget-imports.ts";
import { liveViewMaximize } from "./live-view-maximize.ts";
import { createOutputTooltip } from "./output-tooltip.ts";
import { pngDataUrl, registerChartSnapshot, unregisterChartSnapshot } from "./chart-snapshots.ts";
import { COMMENT_ACCESS_EVENT, embedDiscussion } from "./embed-discussion.ts";
import { loadFrameRuntime } from "./frame-runtime.ts";
import { hostLibraryRevision, libraryMap$ } from "./library-catalog.ts";
import { createWideToggle } from "./wide-blocks.ts";

export type ColumnSet = import("@nteract/output-frame").ColumnSet;
export type ColumnSetColumn = import("@nteract/output-frame").ColumnSetColumn;
export type FileInput = import("@nteract/output-frame").FileInput;
export type OutputHandle = import("@nteract/output-frame").OutputHandle;
export type EmbedComments = import("./embed-discussion.ts").EmbedComments;
export type ResolvedLibraryDecision = import("./library-catalog.ts").ResolvedLibraryDecision;
export type ColumnSetResult = { ok: true; table: ColumnSet } | { ok: false; error: string };
export type VegaChart = {
  destroy(): void;
  update?(datasets: Record<string, unknown>): boolean;
};
export type VegaChartMountOptions = {
  spec: unknown;
  datasets?: Record<string, unknown>;
  title?: string | null;
  comments?: EmbedComments | null;
  card?: boolean;
  frameUrl?: string;
  frameRuntime?: string | (() => string | Promise<string>);
  libraryOrigin?: string;
  libraryMap?: (
    pin: string | null | undefined,
  ) => import("rxjs").Observable<ResolvedLibraryDecision>;
  mountOutput?: typeof mountModuleOutput;
};

const utf8 = new TextEncoder();

function readMeta(doc: Document, name: string): string | null {
  const selector = `meta[name="${name}"]`;
  const localMeta = doc.querySelector(selector) as HTMLMetaElement | null;
  const local = localMeta?.content;
  if (local != null) return local;
  try {
    const parentMeta = doc.defaultView?.parent?.document?.querySelector?.(selector) as
      | HTMLMetaElement
      | null
      | undefined;
    return parentMeta?.content ?? null;
  } catch {
    return null;
  }
}

function resolveLibraryOrigin(doc: Document): string {
  const configured = readMeta(doc, "pages-library-origin");
  if (configured) return configured;
  if (doc.location?.origin && doc.location.origin !== "null") return doc.location.origin;
  try {
    const parentOrigin = doc.defaultView?.parent?.location?.origin;
    if (parentOrigin && parentOrigin !== "null") return parentOrigin;
  } catch {
    // Cross-origin parent frames deny reading parent.location.
  }
  return doc.location?.origin ?? "";
}

const pageTheme = (doc: Document): "dark" | "light" =>
  doc.documentElement?.classList?.contains("dark") ? "dark" : "light";

const isColumnSet = (value: unknown): value is ColumnSet => {
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.numRows === "number" &&
    Number.isSafeInteger(record.numRows) &&
    record.numRows >= 0 &&
    Array.isArray(record.columns)
  );
};

const MAX_COLUMNS = 256;

const ownValue = (row: unknown, key: string): unknown => {
  if (row === null || typeof row !== "object" || !Object.hasOwn(row, key)) return undefined;
  const record = row as Record<string, unknown>;
  return record[key];
};

function inferColumnType(
  rows: readonly unknown[],
  name: string,
): "number" | "date" | "string" | "boolean" | "other" {
  let seen: "number" | "date" | "string" | "boolean" | null = null;
  for (const row of rows) {
    const value = ownValue(row, name);
    if (value == null) continue;

    let kind: "number" | "date" | "string" | "boolean";
    if (typeof value === "number" || typeof value === "bigint") kind = "number";
    else if (value instanceof Date) kind = "date";
    else if (typeof value === "string") kind = "string";
    else if (typeof value === "boolean") kind = "boolean";
    else return "other";
    if (seen === null) seen = kind;
    else if (seen !== kind) return "other";
  }
  return seen ?? "other";
}

/**
 * Normalize a dataset (a decoded ColumnSet or an array of plain row objects)
 * into a ColumnSet, enforcing CHART_MAX_ROWS and CHART_MAX_CELLS.
 * Returns `{ ok: true, table }` or `{ ok: false, error }`.
 */
export function toColumnSet(dataset: unknown, name: string = "data"): ColumnSetResult {
  if (isColumnSet(dataset)) {
    const rows = dataset.numRows;
    if (rows > CHART_MAX_ROWS) {
      return {
        ok: false,
        error: `The dataset "${name}" has ${rows.toLocaleString("en-US")} rows; a chart reads at most ${CHART_MAX_ROWS.toLocaleString("en-US")}.`,
      };
    }
    if (dataset.columns.length > MAX_COLUMNS) {
      return {
        ok: false,
        error: `The dataset "${name}" has ${dataset.columns.length} columns; a chart reads at most ${MAX_COLUMNS}.`,
      };
    }
    const cells = rows * dataset.columns.length;
    if (cells > CHART_MAX_CELLS) {
      return {
        ok: false,
        error: `The dataset "${name}" has too many cells for a chart (at most ${CHART_MAX_CELLS.toLocaleString("en-US")}).`,
      };
    }
    return { ok: true, table: dataset };
  }
  if (!Array.isArray(dataset)) {
    return { ok: false, error: `The dataset "${name}" must be rows or a decoded table.` };
  }
  const numRows = dataset.length;
  if (numRows > CHART_MAX_ROWS) {
    return {
      ok: false,
      error: `The dataset "${name}" has ${numRows.toLocaleString("en-US")} rows; a chart reads at most ${CHART_MAX_ROWS.toLocaleString("en-US")}.`,
    };
  }
  if (numRows === 0) return { ok: true, table: { numRows: 0, columns: [] } };

  const names: string[] = [];

  const seen: Set<string> = new Set();
  for (const row of dataset) {
    if (!row || typeof row !== "object") continue;
    for (const key of Object.keys(row)) {
      if (!key || key === "__proto__" || key.length > 256 || seen.has(key)) continue;
      seen.add(key);
      names.push(key);
    }
  }
  if (names.length > MAX_COLUMNS) {
    return {
      ok: false,
      error: `The dataset "${name}" has ${names.length} columns; a chart reads at most ${MAX_COLUMNS}.`,
    };
  }
  if (numRows * names.length > CHART_MAX_CELLS) {
    return {
      ok: false,
      error: `The dataset "${name}" has too many cells for a chart (at most ${CHART_MAX_CELLS.toLocaleString("en-US")}).`,
    };
  }

  const columns: ColumnSetColumn[] = names.map((col) => {
    const type = inferColumnType(dataset, col);
    const nulls = new Uint8Array(numRows);
    let hasNull = false;
    if (type === "number" || type === "date") {
      const values = new Float64Array(numRows);
      for (let i = 0; i < numRows; i++) {
        const value = ownValue(dataset[i], col);
        if (value == null) {
          hasNull = true;
          values[i] = 0;
        } else {
          nulls[i] = 1;
          if (type === "date") {
            const date = value as Date;
            values[i] = date.getTime();
          } else {
            values[i] = typeof value === "bigint" ? Number(value) : (value as number);
          }
        }
      }
      return hasNull ? { name: col, type, values, nulls } : { name: col, type, values };
    }

    const values: unknown[] = Array.from({ length: numRows });
    for (let i = 0; i < numRows; i++) {
      const value = ownValue(dataset[i], col);
      if (value == null) {
        hasNull = true;
        values[i] = null;
      } else {
        nulls[i] = 1;
        values[i] = value;
      }
    }
    return hasNull ? { name: col, type, values, nulls } : { name: col, type, values };
  });
  return { ok: true, table: { numRows, columns } };
}

function columnSetFile(table: ColumnSet): FileInput {
  return {
    mimeType: PARQUET_MEDIA_TYPE,
    byteLength: 0,
    read: async () => new Uint8Array(),
    bytes: async () => new Uint8Array(),
    columns: async () => table,
  };
}

const errorMessage = (error: unknown): string =>
  error && typeof error === "object" && "message" in error && typeof error.message === "string"
    ? error.message
    : "";

export { chartSnapshot } from "./chart-snapshots.ts";

/**
 * Mount a Vega-Lite chart in `container` inside `@nteract/output-frame`.
 * `datasets` maps each data name the spec reads to a decoded `ColumnSet` or
 * plain row array. Returns `{ destroy, update }`: `update(datasets)` hands the
 * drawn chart new rows for the same data names and answers true, or changes
 * nothing and answers false when the chart must be mounted again.
 */
export function mount(
  container: HTMLElement,
  {
    spec,
    datasets = {},
    title = "",
    comments = null,
    card = false,
    frameUrl = readMeta(container.ownerDocument, "pages-output-frame-url") ?? OUTPUT_FRAME_URL,
    frameRuntime = loadFrameRuntime,
    libraryOrigin = resolveLibraryOrigin(container.ownerDocument),
    libraryMap = (pin) =>
      libraryMap$(pin, {
        origin: libraryOrigin,
        current: hostLibraryRevision(),
      }),
    mountOutput = mountModuleOutput,
  }: VegaChartMountOptions,
): VegaChart {
  const doc = container.ownerDocument;
  const win = doc.defaultView;
  const figure = container.appendChild(doc.createElement("figure"));
  figure.className = "pages-chart";
  figure.setAttribute("aria-label", title || "Chart");
  figure.dataset.chartStatus = "drawing";
  const header = figure.appendChild(doc.createElement("figcaption"));
  header.className = "pages-chart-header";
  if (title) {
    const caption = header.appendChild(doc.createElement("span"));
    caption.className = "pages-chart-title";
    caption.textContent = title;
  }
  const actions = header.appendChild(doc.createElement("div"));
  actions.className = "wordgard-diagram-actions";
  actions.setAttribute("role", "group");
  actions.setAttribute("aria-label", "Chart actions");
  const comment = comments && embedDiscussion(actions, "chart", comments);
  const viewId = container.closest?.(".wordgard-view-embed")?.getAttribute("data-view-id");
  const wideToggle =
    !card && viewId
      ? createWideToggle({
          target: () => header.closest(".wordgard-view-node"),
          blockKey: `view:${viewId}`,
          defaultWide: false,
          noun: "chart",
        })
      : null;
  if (wideToggle) actions.append(wideToggle.button);
  const frame = figure.appendChild(doc.createElement("div"));
  frame.className = "pages-chart-frame";
  const expanded = liveViewMaximize(figure, frame, "Maximize chart");
  const maximize = actions.appendChild(expanded.button);
  const canvas = frame.appendChild(doc.createElement("div"));
  canvas.className = "pages-chart-canvas";
  const message = frame.appendChild(doc.createElement("p"));
  message.className = "pages-chart-message";
  message.hidden = true;
  const showHeader = () =>
    (header.hidden = !title && maximize.hidden && (!comment || comment.hidden));
  comment?.addEventListener(COMMENT_ACCESS_EVENT, showHeader);
  showHeader();

  let outputHandle: OutputHandle | null = null;

  let snapshotHost: HTMLDivElement | null = null;
  let mountSeq = 0;
  let destroyed = false;

  const hostTooltip = card ? null : createOutputTooltip(doc, () => outputHandle?.frame ?? null);

  const teardownOutput = () => {
    hostTooltip?.update(null);
    unregisterChartSnapshot(canvas);
    const handle = outputHandle;
    const hostEl = snapshotHost;
    outputHandle = null;
    snapshotHost = null;
    try {
      handle?.destroy();
    } catch {}
    hostEl?.remove();
  };

  const show = (status: "drawing" | "rendered" | "error", sentence: string = "") => {
    figure.dataset.chartStatus = status;
    message.hidden = status !== "error";
    message.textContent = sentence;
    maximize.hidden = card || status !== "rendered";
    showHeader();
    if (!maximize.hidden) expanded.maybeAutoOpen();
  };

  const cleanup = () => {
    destroyed = true;
    hostTooltip?.destroy();
    expanded.destroy();
    teardownOutput();
    figure.remove();
  };

  // Plain JSON: functions, cycles and prototypes never reach the frame.

  let plain: unknown;
  try {
    plain = JSON.parse(JSON.stringify(spec));
  } catch {
    plain = undefined;
  }
  const checked = checkChartSpec(plain, { datasets: Object.keys(datasets) });
  if (!checked.ok) {
    show("error", checked.error);
    return { destroy: cleanup };
  }

  const bindings: [string, string][] = [];

  const files: Record<string, FileInput> = {};
  for (let i = 0; i < checked.names.length; i++) {
    const name = checked.names[i];
    const dataset = Object.hasOwn(datasets, name) ? datasets[name] : undefined;
    const normalized = toColumnSet(dataset, name);
    if (!normalized.ok) {
      show("error", normalized.error);
      return { destroy: cleanup };
    }
    const key = `d${i}`;
    bindings.push([name, key]);
    files[`data/${key}`] = columnSetFile(normalized.table);
  }

  // Parse via JSON.parse inside the module so ObjectLiteral `"__proto__"`
  // semantics cannot alter prototypes or resurrect forbidden keys.
  const entrySource = [
    `import { mountVegaChart } from ${JSON.stringify(VEGA_CHART_LIBRARY)};`,
    `export const render = mountVegaChart(JSON.parse(${JSON.stringify(JSON.stringify(plain))}), ${JSON.stringify(bindings)});`,
  ].join("\n");

  const watchTheme = win?.MutationObserver
    ? new win.MutationObserver(() => {
        if (!destroyed && outputHandle)
          outputHandle.setHostContext(readHostContext(canvas, pageTheme(doc)));
      })
    : null;
  watchTheme?.observe(doc.documentElement, { attributes: true, attributeFilter: ["class"] });

  const subscription = libraryMap(null).subscribe({
    next(outcome) {
      if (destroyed) return;
      if (outcome.kind === "failed") {
        show("error", outcome.message || "Chart library is unavailable.");
        return;
      }
      if (outcome.kind !== "ready") {
        show("error", "Chart library is unavailable.");
        return;
      }
      const vegaUrl = outcome.libraries?.[VEGA_CHART_LIBRARY];
      if (!vegaUrl) {
        show("error", "Chart library is unavailable.");
        return;
      }
      try {
        const seq = ++mountSeq;
        teardownOutput();
        // Card captures run inside an offscreen child iframe whose window is
        // not the caller's window. Mount the temporary snapshot frame in the
        // caller's own document at the card canvas's width so the bootstrap's
        // `event.source === parent` check holds, then destroy it once captured.

        let mountTarget: HTMLElement = canvas;
        if (card && typeof document !== "undefined" && doc !== document) {
          const width = Math.max(200, Math.round(canvas.getBoundingClientRect().width || 580));
          snapshotHost = document.createElement("div");
          snapshotHost.inert = true;
          snapshotHost.setAttribute("aria-hidden", "true");
          snapshotHost.style.cssText = `position:fixed;left:-10000px;top:0;width:${width}px;visibility:hidden;pointer-events:none`;
          document.body.append(snapshotHost);
          mountTarget = snapshotHost;
        }
        outputHandle = mountOutput(
          mountTarget,
          {
            kind: "module",
            title: title || "Chart",
            assets: {
              entry: {
                bytes: utf8.encode(entrySource),
                mediaType: ESM_MEDIA_TYPE,
              },
            },
            libraries: { [VEGA_CHART_LIBRARY]: vegaUrl },
            ...(outcome.integrity && { libraryIntegrity: outcome.integrity }),
          },
          {
            frameUrl,
            runtime: frameRuntime,
            hostContext: readHostContext(canvas, pageTheme(doc)),
            files,
            libraryOrigin,
            ...(hostTooltip && {
              onTooltip(tooltip) {
                if (destroyed || seq !== mountSeq) return;
                hostTooltip.update(tooltip);
              },
            }),
            onState(state, error) {
              if (destroyed || seq !== mountSeq) return;
              if (state === "failed") {
                teardownOutput();
                show("error", error || "Could not draw this chart.");
                return;
              }
              if (state !== "ready") return;
              if (!card) {
                registerChartSnapshot(canvas, (opts) =>
                  outputHandle ? outputHandle.snapshot(opts) : Promise.resolve(null),
                );
                show("rendered");
                return;
              }
              // Defer reading `outputHandle` by one microtask so a synchronous
              // `onState("ready")` during `mountOutput()` sees the assigned handle.
              void Promise.resolve()
                .then(() => {
                  if (destroyed || seq !== mountSeq || !outputHandle) return null;
                  return outputHandle.snapshot({ scale: 2 });
                })
                .then((snap) => {
                  if (destroyed || seq !== mountSeq) return;
                  teardownOutput();
                  if (!snap) {
                    show("error", "Could not draw this chart.");
                    return;
                  }
                  const img = doc.createElement("img");
                  img.className = "pages-chart-snapshot";
                  img.src = pngDataUrl(snap.bytes);
                  img.alt = title || "Chart";
                  img.width = snap.width;
                  img.height = snap.height;
                  img.style.cssText = "display:block;width:100%;height:auto";
                  canvas.replaceChildren(img);
                  show("rendered");
                })
                .catch(() => {
                  if (destroyed || seq !== mountSeq) return;
                  teardownOutput();
                  show("error", "Could not draw this chart.");
                });
            },
          },
        );
      } catch (error) {
        teardownOutput();
        show("error", errorMessage(error) || "Could not draw this chart.");
      }
    },
    error(error) {
      if (!destroyed) show("error", errorMessage(error) || "Chart library is unavailable.");
    },
  });

  return {
    update(next) {
      if (card || !outputHandle || figure.dataset.chartStatus !== "rendered") return false;
      const tables: [string, ColumnSet][] = [];
      for (const [name, key] of bindings) {
        const read = toColumnSet(Object.hasOwn(next, name) ? next[name] : undefined, name);
        if (!read.ok) return false;
        tables.push([`data/${key}`, read.table]);
      }
      for (const [file, table] of tables) outputHandle.setData(file, columnSetFile(table));
      return true;
    },
    destroy() {
      subscription.unsubscribe();
      watchTheme?.disconnect();
      cleanup();
    },
  };
}
