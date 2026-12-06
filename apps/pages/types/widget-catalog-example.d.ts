// Imports supplied by the example Page's data bindings and pinned library catalog.
declare module "data/activity" {
  const file: import("@nteract/output-frame").FileObject;
  export default file;
}

declare module "d3" {
  export function max<T>(values: Iterable<T>, accessor: (value: T) => number): number | undefined;
}
