/**
 * The shape of location in a Catalog.
 *
 * In the current shape (LOCATION_SHAPE_VERSION 2) a Project's top-level
 * Pages are roots carrying its `space_id`, and its content document is a
 * `page/` entry marked `project_content` outside the tree
 * (catalog-location.ts). This build reads and writes only that shape.
 *
 * `host/location/shape` records where a Catalog stands. Its states:
 *
 * - `unmigrated`: no record, or one from another version.
 * - `checking`: a check has started.
 * - `migrated`: the Catalog is recorded in the current shape.
 *
 * Events: `start` (a queued write begins a check) and `done`.
 * `locationShape` is the pure transition function; `migrateLocationShape`
 * runs it against storage as the first step of a queued Catalog write.
 *
 * Rollback: a build from before version 2 reads a version 2 record as
 * `unmigrated` and runs its own pass, which would misplace a Catalog's
 * Pages. Never roll back past version 2. Any future release that rewrites
 * location again must bump LOCATION_SHAPE_VERSION and add the check that
 * guards its own retired shape here.
 */

export type PagesDurableObjectStorage = import("../types/pages.d.ts").PagesDurableObjectStorage;
export type LocationShapeName = "unmigrated" | "checking" | "migrated";
export type LocationShapeState = { name: LocationShapeName; [key: string]: unknown };
export type LocationShapeEvent = { type: "start" } | { type: "done" };
export type LocationShapeResult = { state: LocationShapeState; rejected?: string };
export type LocationShapeRecord = {
  version: number;
  state: LocationShapeName;
  [key: string]: unknown;
};

export const LOCATION_SHAPE_KEY = "host/location/shape";
export const LOCATION_SHAPE_VERSION = 2;

export const SHAPE_STATES: readonly LocationShapeName[] = Object.freeze([
  "unmigrated" as const,
  "checking" as const,
  "migrated" as const,
]);

/**
 * The transition function. `state` is `{ name }` with one of SHAPE_STATES;
 * `event` is `{ type }`. Returns `{ state }`, or `{ state, rejected }` with
 * the state unchanged.
 */
export function locationShape(
  state: LocationShapeState,
  event: LocationShapeEvent,
): LocationShapeResult {
  const reject = (rejected: string): LocationShapeResult => ({ state, rejected });
  switch (event.type) {
    case "start":
      if (state.name === "migrated") return reject("already migrated");
      if (state.name === "checking") return reject("a check is running");
      return { state: { name: "checking" } };
    case "done":
      if (state.name !== "checking") return reject("no check is running");
      return { state: { name: "migrated" } };
    default:
      return reject("unknown event");
  }
}

/**
 * The state a stored record describes. A record from another version, an
 * unknown state, or none, is `unmigrated`; an interrupted check is too.
 */
export function shapeState(record: unknown): LocationShapeState {
  const row = record as { version?: unknown; state?: unknown } | null | undefined;
  if (
    !row ||
    row.version !== LOCATION_SHAPE_VERSION ||
    typeof row.state !== "string" ||
    !(SHAPE_STATES as readonly string[]).includes(row.state) ||
    row.state === "checking"
  )
    return { name: "unmigrated" };
  return { name: row.state as LocationShapeName };
}

/**
 * The record stored for `state`. It carries no clock.
 */
export function shapeRecord(state: LocationShapeState): LocationShapeRecord {
  const { name, ...detail } = state;
  return { version: LOCATION_SHAPE_VERSION, state: name, ...detail };
}

/**
 * Record the current shape. Runs inside the Catalog's serial queue. A
 * `migrated` record costs one read.
 */
export async function migrateLocationShape(
  storage: PagesDurableObjectStorage,
): Promise<LocationShapeState> {
  let state = shapeState(await storage.get(LOCATION_SHAPE_KEY));
  if (state.name === "migrated") return state;

  const step = (event: LocationShapeEvent): void => {
    const result = locationShape(state, event);
    if (result.rejected) throw new Error(`Location shape: ${result.rejected}`);
    state = result.state;
  };
  step({ type: "start" });
  step({ type: "done" });
  await storage.put(LOCATION_SHAPE_KEY, shapeRecord(state));
  return state;
}
