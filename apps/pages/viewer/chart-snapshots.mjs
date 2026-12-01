// Zero-dependency registry mapping mounted `.pages-chart-canvas` elements to
// their bounded PNG snapshotters, so the main shell (published-preview-image)
// can capture an output-frame chart without importing the chart bundle.
const snapshotters = new WeakMap();

export const registerChartSnapshot = (node, fn) => {
  snapshotters.set(node, fn);
};

export const unregisterChartSnapshot = (node) => {
  snapshotters.delete(node);
};

export const chartSnapshot = (node, options) => {
  const fn = snapshotters.get(node);
  return fn ? fn(options) : Promise.resolve(null);
};
