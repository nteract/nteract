// @ts-check
// Zero-dependency registry mapping mounted `.pages-chart-canvas` elements to
// their bounded PNG snapshotters, so the main shell (published-preview-image)
// can capture an output-frame chart without importing the chart bundle.
/**
 * @typedef {{ scale?: number; timeoutMs?: number }} ChartSnapshotOptions
 * @typedef {{ readonly bytes: Uint8Array; readonly width: number; readonly height: number }} ChartSnapshot
 * @typedef {(options?: ChartSnapshotOptions) => Promise<ChartSnapshot | null>} ChartSnapshotter
 */

/** @type {WeakMap<object, ChartSnapshotter>} */
const snapshotters = new WeakMap();

/**
 * @param {object} node
 * @param {ChartSnapshotter} fn
 */
export const registerChartSnapshot = (node, fn) => {
  snapshotters.set(node, fn);
};

/** @param {object} node */
export const unregisterChartSnapshot = (node) => {
  snapshotters.delete(node);
};

/**
 * @param {object} node
 * @param {ChartSnapshotOptions} [options]
 * @returns {Promise<ChartSnapshot | null>}
 */
export const chartSnapshot = (node, options) => {
  const fn = snapshotters.get(node);
  return fn ? fn(options) : Promise.resolve(null);
};
