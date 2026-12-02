// Zero-dependency registry mapping mounted `.pages-chart-canvas` elements to
// their bounded PNG snapshotters, so the main shell (published-preview-image)
// can capture an output-frame chart without importing the chart bundle.
export type ChartSnapshotOptions = { scale?: number; timeoutMs?: number };
export type ChartSnapshot = {
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
};
export type ChartSnapshotter = (options?: ChartSnapshotOptions) => Promise<ChartSnapshot | null>;

const snapshotters: WeakMap<object, ChartSnapshotter> = new WeakMap();

export const registerChartSnapshot = (node: object, fn: ChartSnapshotter) => {
  snapshotters.set(node, fn);
};

export const unregisterChartSnapshot = (node: object) => {
  snapshotters.delete(node);
};

export const chartSnapshot = (
  node: object,
  options?: ChartSnapshotOptions,
): Promise<ChartSnapshot | null> => {
  const fn = snapshotters.get(node);
  return fn ? fn(options) : Promise.resolve(null);
};
