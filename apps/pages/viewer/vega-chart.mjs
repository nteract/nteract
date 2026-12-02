// @ts-check
// Interactive Vega-Lite charts inside @nteract/output-frame.
// The host validates structural admission (checkChartSpec), bounds row/cell
// counts, passes named Page datasets as ColumnSet files, and mounts Vega-Lite
// inside the cross-origin sandboxed frame using the catalog's
// @nteract/vega-chart module.
import { mountModuleOutput, readHostContext } from "@nteract/output-frame";
import { ESM_MEDIA_TYPE, OUTPUT_FRAME_URL } from "../shared/anywidget-view.mjs";
import { CHART_MAX_CELLS, CHART_MAX_ROWS, checkChartSpec } from "../shared/chart-spec.mjs";
import { PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.mjs";
import { VEGA_CHART_LIBRARY } from "../shared/widget-imports.mjs";
import { maximizeButton } from "./diagram-icons.mjs";
import { openImageViewer } from "./diagram-viewer.mjs";
import { registerChartSnapshot, unregisterChartSnapshot } from "./chart-snapshots.mjs";
import { COMMENT_ACCESS_EVENT, embedDiscussion } from "./embed-discussion.mjs";
import { hostLibraryRevision, libraryMap$ } from "./library-catalog.mjs";

/**
 * @typedef {import("@nteract/output-frame").ColumnSet} ColumnSet
 * @typedef {import("@nteract/output-frame").ColumnSetColumn} ColumnSetColumn
 * @typedef {import("@nteract/output-frame").FileInput} FileInput
 * @typedef {import("@nteract/output-frame").OutputHandle} OutputHandle
 * @typedef {import("./embed-discussion.mjs").EmbedComments} EmbedComments
 * @typedef {import("./library-catalog.mjs").ResolvedLibraryDecision} ResolvedLibraryDecision
 * @typedef {{ ok: true; table: ColumnSet } | { ok: false; error: string }} ColumnSetResult
 * @typedef {{
 *   spec: unknown;
 *   datasets?: Record<string, unknown>;
 *   title?: string;
 *   comments?: EmbedComments | null;
 *   card?: boolean;
 *   frameUrl?: string;
 *   frameRuntime?: string | (() => string | Promise<string>);
 *   libraryOrigin?: string;
 *   libraryMap?: (pin: string | null | undefined) => import("rxjs").Observable<ResolvedLibraryDecision>;
 *   mountOutput?: typeof mountModuleOutput;
 * }} VegaChartMountOptions
 */

const utf8 = new TextEncoder();

/** @type {Promise<string> | undefined} */
let frameRuntimeText;
const loadFrameRuntime = () =>
  (frameRuntimeText ??= import("../.output-dist/frame-runtime.mjs").then(
    (m) => m.FRAME_RUNTIME,
    (error) => {
      frameRuntimeText = undefined;
      throw error;
    },
  ));

/**
 * @param {Document} doc
 * @param {string} name
 * @returns {string | null}
 */
function readMeta(doc, name) {
  const selector = `meta[name="${name}"]`;
  const localMeta = /** @type {HTMLMetaElement | null} */ (doc.querySelector(selector));
  const local = localMeta?.content;
  if (local != null) return local;
  try {
    const parentMeta = /** @type {HTMLMetaElement | null | undefined} */ (
      doc.defaultView?.parent?.document?.querySelector?.(selector)
    );
    return parentMeta?.content ?? null;
  } catch {
    return null;
  }
}

/**
 * @param {Document} doc
 * @returns {string}
 */
function resolveLibraryOrigin(doc) {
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

/**
 * @param {Document} doc
 * @returns {"dark" | "light"}
 */
const pageTheme = (doc) => (doc.documentElement?.classList?.contains("dark") ? "dark" : "light");

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function pngDataUrl(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk)
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return `data:image/png;base64,${btoa(binary)}`;
}

/**
 * @param {unknown} value
 * @returns {value is ColumnSet}
 */
const isColumnSet = (value) => {
  if (value === null || typeof value !== "object") return false;
  const record = /** @type {Record<string, unknown>} */ (value);
  return (
    typeof record.numRows === "number" &&
    Number.isSafeInteger(record.numRows) &&
    record.numRows >= 0 &&
    Array.isArray(record.columns)
  );
};

const MAX_COLUMNS = 256;

/**
 * @param {unknown} row
 * @param {string} key
 * @returns {unknown}
 */
const ownValue = (row, key) => {
  if (row === null || typeof row !== "object" || !Object.hasOwn(row, key)) return undefined;
  const record = /** @type {Record<string, unknown>} */ (row);
  return record[key];
};

/**
 * @param {readonly unknown[]} rows
 * @param {string} name
 * @returns {"number" | "date" | "string" | "boolean" | "other"}
 */
function inferColumnType(rows, name) {
  /** @type {"number" | "date" | "string" | "boolean" | null} */
  let seen = null;
  for (const row of rows) {
    const value = ownValue(row, name);
    if (value == null) continue;
    /** @type {"number" | "date" | "string" | "boolean"} */
    let kind;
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
 * @param {unknown} dataset
 * @param {string} [name]
 * @returns {ColumnSetResult}
 */
export function toColumnSet(dataset, name = "data") {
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
  /** @type {string[]} */
  const names = [];
  /** @type {Set<string>} */
  const seen = new Set();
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
  /** @type {ColumnSetColumn[]} */
  const columns = names.map((col) => {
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
            const date = /** @type {Date} */ (value);
            values[i] = date.getTime();
          } else {
            values[i] = typeof value === "bigint" ? Number(value) : /** @type {number} */ (value);
          }
        }
      }
      return hasNull ? { name: col, type, values, nulls } : { name: col, type, values };
    }
    /** @type {unknown[]} */
    const values = Array.from({ length: numRows });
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

/**
 * @param {ColumnSet} table
 * @returns {FileInput}
 */
function columnSetFile(table) {
  return {
    mimeType: PARQUET_MEDIA_TYPE,
    byteLength: 0,
    read: async () => new Uint8Array(),
    bytes: async () => new Uint8Array(),
    columns: async () => table,
  };
}

/**
 * @param {unknown} error
 * @returns {string}
 */
const errorMessage = (error) =>
  error && typeof error === "object" && "message" in error && typeof error.message === "string"
    ? error.message
    : "";

export { chartSnapshot } from "./chart-snapshots.mjs";

/**
 * Mount a Vega-Lite chart in `container` inside `@nteract/output-frame`.
 * `datasets` maps each data name the spec reads to a decoded `ColumnSet` or
 * plain row array. Returns `{ destroy }`.
 * @param {HTMLElement} container
 * @param {VegaChartMountOptions} options
 * @returns {{ destroy(): void }}
 */
export function mount(
  container,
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
  },
) {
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
  const maximize = actions.appendChild(maximizeButton("Maximize chart", doc));
  const frame = figure.appendChild(doc.createElement("div"));
  frame.className = "pages-chart-frame";
  const canvas = frame.appendChild(doc.createElement("div"));
  canvas.className = "pages-chart-canvas";
  const message = frame.appendChild(doc.createElement("p"));
  message.className = "pages-chart-message";
  message.hidden = true;
  const showHeader = () =>
    (header.hidden = !title && maximize.hidden && (!comment || comment.hidden));
  comment?.addEventListener(COMMENT_ACCESS_EVENT, showHeader);
  showHeader();

  /** @type {{ close(): void } | null} */
  let viewer = null;
  /** @type {OutputHandle | null} */
  let outputHandle = null;
  /** @type {HTMLDivElement | null} */
  let snapshotHost = null;
  let mountSeq = 0;
  let maximizing = false;
  let destroyed = false;

  const teardownOutput = () => {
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

  /**
   * @param {"drawing" | "rendered" | "error"} status
   * @param {string} [sentence]
   */
  const show = (status, sentence = "") => {
    figure.dataset.chartStatus = status;
    message.hidden = status !== "error";
    message.textContent = sentence;
    maximize.hidden = card || status !== "rendered";
    showHeader();
  };

  maximize.onclick = async () => {
    if (!outputHandle || destroyed || maximizing) return;
    maximizing = true;
    try {
      const snap = await outputHandle.snapshot({ scale: 2 });
      if (!snap || destroyed) return;
      const img = doc.createElement("img");
      img.src = pngDataUrl(snap.bytes);
      img.alt = title || "Chart";
      try {
        await img.decode();
      } catch {
        return;
      }
      if (destroyed) return;
      viewer = openImageViewer({ image: img, label: title || "Chart", opener: maximize });
    } catch {
      // Snapshot failed or frame disposed while maximizing; leave the chart mounted.
    } finally {
      maximizing = false;
    }
  };

  const cleanup = () => {
    destroyed = true;
    const closing = viewer;
    viewer = null;
    try {
      closing?.close();
    } catch {}
    teardownOutput();
    figure.remove();
  };

  // Plain JSON: functions, cycles and prototypes never reach the frame.
  /** @type {unknown} */
  let plain;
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

  /** @type {[string, string][]} */
  const bindings = [];
  /** @type {Record<string, FileInput>} */
  const files = {};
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
        /** @type {HTMLElement} */
        let mountTarget = canvas;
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
    destroy() {
      subscription.unsubscribe();
      watchTheme?.disconnect();
      cleanup();
    },
  };
}
