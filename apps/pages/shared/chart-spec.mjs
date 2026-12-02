// @ts-check
// Structural admission and named-dataset extraction for Vega-Lite specs.
// Charts run inside the cross-origin @nteract/output-frame sandbox, so this
// module enforces Page admission rules (size, depth, Vega-Lite schema, and
// named Page-source datasets) rather than expression or transform restrictions.
// Both the Page host (model/view-doc.mjs) and viewer call checkChartSpec so
// every stored spec names the Page sources it reads.

export const CHART_SPEC_LIMITS = Object.freeze({
  maxBytes: 64 * 1024,
  maxDepth: 32,
});

/** Maximum rows a chart reads from one dataset. */
export const CHART_MAX_ROWS = 100_000;

/** Maximum cells (rows * columns) a chart reads from one dataset. */
export const CHART_MAX_CELLS = 2_000_000;

const utf8 = new TextEncoder();
/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const VIEW_ARRAYS = /** @type {const} */ (["layer", "concat", "hconcat", "vconcat"]);

/**
 * @param {object} root
 * @param {number} maxDepth
 * @returns {string | null}
 */
function checkDepth(root, maxDepth) {
  /** @type {[object, number][]} */
  const stack = [[root, 1]];
  /** @type {Set<object>} */
  const visiting = new Set();
  while (stack.length) {
    const entry = stack.pop();
    if (!entry) break;
    const [node, depth] = entry;
    if (depth === -1) {
      visiting.delete(node);
      continue;
    }
    if (depth > maxDepth) return "A chart spec is nested too deeply.";
    if (visiting.has(node)) return "A chart spec must be plain JSON.";
    visiting.add(node);
    stack.push([node, -1]);
    const children = Array.isArray(node) ? node : Object.values(node);
    for (const child of children) {
      if (child !== null && typeof child === "object") stack.push([child, depth + 1]);
    }
  }
  return null;
}

/**
 * @param {unknown} data
 * @param {string} location
 * @param {string[]} names
 * @param {Set<string>} seen
 * @returns {string | null}
 */
function checkDataObject(data, location, names, seen) {
  if (!isRecord(data)) return `A chart's data must be an object (at ${location}).`;
  if ("url" in data) return `A chart can't load data from a URL (at ${location}).`;
  if ("values" in data) return `A chart reads named data, not inline values (at ${location}).`;
  if ("sequence" in data || "graticule" in data || "sphere" in data) return null;
  if ("name" in data) {
    if (typeof data.name !== "string" || !data.name.trim())
      return `A chart's data name must be a non-empty string (at ${location}.name).`;
    if (!seen.has(data.name)) {
      seen.add(data.name);
      names.push(data.name);
    }
    return null;
  }
  return `A chart's data must name a dataset (at ${location}).`;
}

/**
 * @param {unknown} view
 * @param {string} location
 * @param {string[]} names
 * @param {Set<string>} seen
 * @returns {string | null}
 */
function collectDatasets(view, location, names, seen) {
  if (!isRecord(view)) return `A chart view must be an object (at ${location}).`;
  if ("datasets" in view && view.datasets !== undefined) {
    const at = location ? `${location}.datasets` : "datasets";
    return `A chart reads named data, not inline datasets (at ${at}).`;
  }
  if ("data" in view && view.data !== undefined && view.data !== null) {
    const at = location ? `${location}.data` : "data";
    const problem = checkDataObject(view.data, at, names, seen);
    if (problem) return problem;
  }
  if (Array.isArray(view.transform)) {
    for (let i = 0; i < view.transform.length; i++) {
      const step = view.transform[i];
      if (!isRecord(step) || !isRecord(step.from) || step.from.data === undefined) continue;
      const at = location ? `${location}.transform[${i}].from.data` : `transform[${i}].from.data`;
      const problem = checkDataObject(step.from.data, at, names, seen);
      if (problem) return problem;
    }
  }
  for (const key of VIEW_ARRAYS) {
    if (!(key in view) || view[key] === undefined) continue;
    const at = location ? `${location}.${key}` : key;
    const list = view[key];
    if (!Array.isArray(list)) return `A chart's ${key} must be an array (at ${at}).`;
    for (let i = 0; i < list.length; i++) {
      const problem = collectDatasets(list[i], `${at}[${i}]`, names, seen);
      if (problem) return problem;
    }
  }
  if ("spec" in view && view.spec !== undefined) {
    const at = location ? `${location}.spec` : "spec";
    const problem = collectDatasets(view.spec, at, names, seen);
    if (problem) return problem;
  }
  return null;
}

/**
 * @typedef {{ ok: true; names: string[] } | { ok: false; error: string }} ChartSpecResult
 */

/**
 * Validate a Vega-Lite spec's structural admission rules and extract the named
 * datasets it reads. When `datasets` is provided, verifies the spec and data
 * binding map name the exact same datasets.
 * Returns `{ ok: true, names }` or `{ ok: false, error }`.
 * @param {unknown} spec
 * @param {{ datasets?: Iterable<string> }} [options]
 * @returns {ChartSpecResult}
 */
export function checkChartSpec(spec, { datasets } = {}) {
  if (!isRecord(spec)) return { ok: false, error: "A chart spec must be an object." };
  const depthProblem = checkDepth(spec, CHART_SPEC_LIMITS.maxDepth);
  if (depthProblem) return { ok: false, error: depthProblem };
  /** @type {string | undefined} */
  let serialized;
  try {
    serialized = JSON.stringify(spec);
  } catch {
    return { ok: false, error: "A chart spec must be plain JSON." };
  }
  if (serialized === undefined) return { ok: false, error: "A chart spec must be plain JSON." };
  if (utf8.encode(serialized).byteLength > CHART_SPEC_LIMITS.maxBytes)
    return { ok: false, error: "spec must be 64 KiB or smaller." };
  if (spec.$schema !== undefined) {
    if (typeof spec.$schema !== "string" || !spec.$schema.includes("/vega-lite/"))
      return { ok: false, error: "Only Vega-Lite specs are supported." };
  }
  /** @type {string[]} */
  const names = [];
  /** @type {Set<string>} */
  const seen = new Set();
  const dataProblem = collectDatasets(spec, "", names, seen);
  if (dataProblem) return { ok: false, error: dataProblem };
  if (!names.length) return { ok: false, error: "A chart spec must name at least one dataset." };
  if (datasets !== undefined) {
    const bound = new Set(datasets);
    for (const name of names) {
      if (!bound.has(name))
        return {
          ok: false,
          error: `The spec reads "${name}", but data doesn't map it to a source.`,
        };
    }
    for (const name of bound) {
      if (!seen.has(name))
        return {
          ok: false,
          error: `data names "${name}", but the spec doesn't read it.`,
        };
    }
  }
  return { ok: true, names };
}
