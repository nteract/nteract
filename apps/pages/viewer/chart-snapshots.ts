// Zero-dependency registry mapping mounted `.pages-chart-canvas` elements to
// their bounded PNG snapshotters, so the main shell (published-preview-image)
// can capture an output-frame chart without importing the chart bundle, and
// the data: URL a card shows a snapshot with.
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

/** A snapshot's PNG bytes as a data: URL, for an `<img>` that shows it. */
export function pngDataUrl(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk)
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return `data:image/png;base64,${btoa(binary)}`;
}
