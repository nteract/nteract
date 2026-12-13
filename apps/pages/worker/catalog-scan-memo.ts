/**
 * A Catalog's location scan (catalog-location.ts `locationScan`), kept in the
 * object's memory until a write changes a key it covers.
 *
 * The Catalog is the only writer of its own storage, and every write goes
 * through countedStorage (catalog-counts.ts), which reports each one here
 * before it is issued and again when it settles, whether it succeeded or not.
 * A put or delete reports its keys; a transaction or `deleteAll` reports
 * every key, since it can write any. A reset (serial-queue.ts) discards the
 * object and this memory with it.
 *
 * The memo's states, as `{ generation, writing, held }`:
 *
 * - `generation` changes on every reported write that covers a scanned key,
 *   when it is issued and when it settles.
 * - `writing` counts those writes still in flight.
 * - `held` is the last scan kept, or null: `{ scan, verified }`.
 *
 * Events: `write_issued` and `write_settled` (a covered write) drop `held`;
 * `scanned` keeps a scan only when no covered write was issued or in flight
 * from the moment it started (its `generation`) to the moment it finished;
 * `verified` records that a listing checked the stored counts against `held`
 * (catalog-counts.ts verifyCounts). A scan that overlapped a write is
 * answered to its own caller and not kept, so a failed or partial write never
 * leaves a stale scan behind, and no scan is shared between requests while it
 * runs: a second read during a scan runs its own.
 */
import { ALL_KEYS } from "./catalog-counts.ts";
import { LOCATION_SCAN_PREFIXES, locationScan } from "./catalog-location.ts";

export type PagesDurableObjectStorage = import("../types/pages.d.ts").PagesDurableObjectStorage;
export type LocationScanResult = import("./catalog-location.ts").LocationScanResult;
export type HeldScan = { scan: LocationScanResult; verified: boolean };
export type ScanMemoState = {
  readonly generation: number;
  readonly writing: number;
  readonly held: HeldScan | null;
};
export type ScanMemoEvent =
  | { type: "write_issued" }
  | { type: "write_settled" }
  | { type: "scanned"; generation: number; scan: LocationScanResult }
  | { type: "verified"; scan: LocationScanResult };
export type ScanMemoResult = { state: ScanMemoState; kept?: boolean; rejected?: string };

export const emptyScanMemo: ScanMemoState = Object.freeze({
  generation: 0,
  writing: 0,
  held: null,
});

const covered = (keys: string[] | typeof ALL_KEYS): boolean =>
  keys === ALL_KEYS ||
  keys.some(
    (key) =>
      typeof key === "string" && LOCATION_SCAN_PREFIXES.some((prefix) => key.startsWith(prefix)),
  );

/**
 * One memo step: `{ state, kept? }`, or `{ state, rejected }` with the
 * state unchanged.
 */
export function scanMemo(state: ScanMemoState, event: ScanMemoEvent): ScanMemoResult {
  switch (event.type) {
    case "write_issued":
      return {
        state: { generation: state.generation + 1, writing: state.writing + 1, held: null },
      };
    case "write_settled":
      if (state.writing === 0) return { state, rejected: "no write is in flight" };
      return {
        state: { generation: state.generation + 1, writing: state.writing - 1, held: null },
      };
    case "scanned":
      if (state.writing > 0 || event.generation !== state.generation) return { state, kept: false };
      return { state: { ...state, held: { scan: event.scan, verified: false } }, kept: true };
    case "verified":
      if (state.held?.scan !== event.scan) return { state };
      return { state: { ...state, held: { ...state.held, verified: true } } };
    default:
      return { state, rejected: "unknown event" };
  }
}

/**
 * `scan` with frozen entries, for keeping.
 */
const frozen = ({ entries, contents, counts }: LocationScanResult): LocationScanResult => ({
  entries: new Map([...entries].map(([id, entry]) => [id, Object.freeze(entry)])),
  contents: new Map([...contents].map(([id, content]) => [id, Object.freeze(content)])),
  counts: Object.freeze({ ...counts }),
});

/**
 * A caller's own copy of a kept scan: new maps over the frozen entries.
 */
const copy = ({ entries, contents, counts }: LocationScanResult): LocationScanResult => ({
  entries: new Map(entries),
  contents: new Map(contents),
  counts: { ...counts },
});

/**
 * The memo for one Catalog. `writing(keys)` is countedStorage's `onWrite`
 * hook. `read(storage)` answers `{ scan, hit, verified, token }`: `scan` is
 * the caller's own (new maps, frozen entries), `hit` says it came from
 * memory, `verified` that a listing already checked the stored counts
 * against it, and `token` names it for `verified(token)`.
 */
export function locationScanMemo({
  scan = locationScan,
}: { scan?: (storage: PagesDurableObjectStorage) => Promise<LocationScanResult> } = {}) {
  let state: ScanMemoState = emptyScanMemo;
  // A generation can repeat after object eviction. Only scans this instance
  // still holds can vouch for the same placement across an internal round trip.
  const instance = crypto.randomUUID();

  const step = (event: ScanMemoEvent): ScanMemoResult => {
    const result = scanMemo(state, event);
    if (result.rejected) throw new Error(`Location scan memo: ${result.rejected}`);
    state = result.state;
    return result;
  };
  return {
    /**
     * Report a write of `keys` (or ALL_KEYS) before it is issued. Returns
     * the function to call once it settles, either way.
     */
    writing(keys: string[] | typeof ALL_KEYS): () => void {
      if (!covered(keys)) return () => {};
      step({ type: "write_issued" });
      let settled = false;
      return () => {
        if (settled) return;
        settled = true;
        step({ type: "write_settled" });
      };
    },

    async read(storage: PagesDurableObjectStorage): Promise<{
      scan: LocationScanResult;
      hit: boolean;
      verified: boolean;
      token: LocationScanResult;
    }> {
      const held = state.held;
      if (held)
        return { scan: copy(held.scan), hit: true, verified: held.verified, token: held.scan };
      const generation = state.generation;
      const kept = frozen(await scan(storage));
      step({ type: "scanned", generation, scan: kept });
      return { scan: copy(kept), hit: false, verified: false, token: kept };
    },

    stamp(token = state.held?.scan): string | undefined {
      return token && state.held?.scan === token ? `${instance}/${state.generation}` : undefined;
    },

    verified(token: LocationScanResult): void {
      step({ type: "verified", scan: token });
    },
    /** The memo's state, for tests. */
    get state() {
      return state;
    },
  };
}
