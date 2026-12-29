/**
 * One paged listing (list_pages) as a state machine.
 *
 * The Pages library and a Page's sub-pages (SubPages.tsx) each run one. The rows themselves live
 * beside this state in Listing (listing.ts); the machine owns which request
 * is in flight, the cursor for the next page, and whether a failure lost the
 * first page or only the next one.
 *
 * `params` is what one listing lists: `{ query, access, sort, projectId }`,
 * already normalized by the caller (libraryRequest in shared/routes.ts). The
 * machine compares nothing inside it; every `load` starts over.
 *
 * States:
 * - idle: nothing requested yet.
 * - loading: the first page for `params` is in flight under `key`.
 * - ready: rows are shown. `cursor` continues the listing, or is null at its
 *   end.
 * - refreshing: rows this tab showed for `params` earlier paint from memory
 *   (listing-cache.ts) while the first page for `params` is in flight under
 *   `key`. It settles like loading.
 * - revalidating: rows this browser kept for `params` paint from the device
 *   cache (library-device-cache.ts) while the first page for `params` is in
 *   flight under `key`. It settles like loading, except on failure.
 * - more: the page after `cursor` is in flight under `key`; rows stay shown.
 * - rechecking: the rows shown for `params` are asked for again under `key`
 *   (the tab came back to the foreground). They stay shown, and `cursor`
 *   continues them if the request goes unanswered.
 * - failed: the first page failed or any page refused the Project with an error
 *   `code` (or null). Nothing is listed, even after a refresh painted rows
 *   from memory: those rows were never confirmed, and the failure may be the
 *   server refusing them (listing-cache.ts explains). The screen reads
 *   `code` to tell a Project it can't open from an outage.
 * - kept: the first page failed while device rows were painted. The screen
 *   keeps the account's own device rows (never a held shared slot) with the
 *   failure and Try again: they are the account's own Pages, and opening one
 *   still asks its host.
 * - stalled: the page after `cursor` failed. The rows already shown stay.
 *
 * The device lifecycle in these terms: a cold library is idle; `recall`
 * starts the server request and the device read together (loading); the
 * device answering first paints (revalidating); the server's answer replaces
 * whatever painted (ready), and a failure keeps the device rows (kept). A
 * device answer after the server's, or for a superseded key, is ignored, so
 * a slow or failed read changes nothing.
 *
 * Events:
 * - load: list `params` from its first page. It supersedes any request in
 *   flight, so a search typed during a load, a tab or sort change, or a
 *   retry always wins.
 * - restore: like load, for `params` whose first page this tab has shown
 *   before. The remembered rows paint at once, and the first page replaces
 *   them when it lands.
 * - recall: like load, for `params` the device cache may hold. The device
 *   read starts after the request, so it never delays it.
 * - device: the device read for `key` found rows.
 * - more: list the next page (Load more), or retry the one that stalled.
 * - recheck: list the shown rows' `params` again from the first page, with
 *   the rows still on screen.
 * - loaded / failed: the request for `key` settled. A key that no longer
 *   matches belongs to a superseded request, so its result is ignored.
 *   `failed` carries the server's error `code`, or null, and `unanswered`
 *   when no answer arrived (an outage, a dropped connection, a timeout).
 *   An unanswered recheck says nothing about the rows, so they stay and the
 *   listing is ready again with its earlier cursor. An answered failure
 *   lands in `failed` like any first page.
 *
 * list_pages answers `invalid_cursor` when a cursor expired (after a day) or
 * when the source that issued it can't serve the next page (a walk that
 * began on D1 while D1 is failing). Either way a next page that fails that
 * way can't succeed with that cursor. The listing starts over from the first
 * page instead of stalling; the failed request has settled, so its key names
 * the restart. A missing Project invalidates every page, including rows
 * already shown. Other failures stall and retry the same cursor.
 *
 * Effects: `fetch` requests one page; `paint` puts the remembered rows for
 * `params` on screen; `read` asks the device cache for `key`'s rows;
 * `recall` puts the device rows read for `key` on screen; `show` puts the
 * settled request's rows on screen, replacing them for a first page and
 * appending otherwise; `report` hands the failure to the screen's banner
 * (alerts.ts).
 */
import { defineMachine, reject } from "../shared/machine.ts";

export type ListingParams = import("../shared/routes.ts").LibraryRequest;
export type ListingState =
  | { name: "idle" }
  | { name: "loading"; key: string; params: ListingParams }
  | { name: "refreshing"; key: string; params: ListingParams }
  | { name: "revalidating"; key: string; params: ListingParams }
  | { name: "ready"; params: ListingParams; cursor: string | null }
  | { name: "more"; key: string; params: ListingParams; cursor: string }
  | { name: "rechecking"; key: string; params: ListingParams; cursor: string | null }
  | { name: "failed"; params: ListingParams; message: string; code: string | null }
  | { name: "kept"; params: ListingParams; message: string; code: string | null }
  | { name: "stalled"; params: ListingParams; cursor: string; message: string };
export type ListingEvent =
  | { type: "load"; key: string; params: ListingParams }
  | { type: "restore"; key: string; params: ListingParams }
  | { type: "recall"; key: string; params: ListingParams }
  | { type: "device"; key: string }
  | { type: "more"; key: string }
  | { type: "recheck"; key: string }
  | { type: "loaded"; key: string; cursor: string | null }
  | { type: "failed"; key: string; message: string; code: string | null; unanswered?: boolean };
export type ListingEffect =
  | { type: "fetch"; key: string; params: ListingParams; cursor: string | null }
  | { type: "paint"; params: ListingParams }
  | { type: "read"; key: string }
  | { type: "recall"; key: string }
  | { type: "show"; key: string; append: boolean }
  | { type: "report"; message: string };

const check = (condition: boolean, message: string) => {
  if (!condition) throw new Error(message);
};

const only = (value: Record<string, unknown>, keys: readonly string[]) => {
  for (const key of Object.keys(value)) check(keys.includes(key), `unexpected field ${key}`);
};

const isKey = (value: unknown) => typeof value === "string" && value !== "";
const PARAMS = ["query", "access", "sort", "projectId"];

const nullableText = (value: unknown) =>
  value === null || (typeof value === "string" && value !== "");

function checkParams(params: unknown) {
  check(params !== null && typeof params === "object", "params must be an object");
  const record = params as Record<string, unknown>;
  only(record, PARAMS);
  for (const key of PARAMS) check(key in record, `params.${key} is required`);
  check(typeof record.query === "string", "params.query must be a string");
  check(nullableText(record.access), "params.access must be a string or null");
  check(isKey(record.sort), "params.sort must be a string");
  check(nullableText(record.projectId), "params.projectId must be a string or null");
}

const fields = (head: string, keys: readonly string[]) => (value: Record<string, unknown>) => {
  only(value, [head, ...keys]);
  if (keys.includes("key")) check(isKey(value.key), "key is required");
  if (keys.includes("params")) checkParams(value.params);
  if (keys.includes("cursor"))
    check(
      value.cursor === null || (typeof value.cursor === "string" && value.cursor !== ""),
      "cursor must be a string or null",
    );
  if (keys.includes("message"))
    check(typeof value.message === "string", "message must be a string");
  if (keys.includes("append")) check(typeof value.append === "boolean", "append is a boolean");
  if (keys.includes("unanswered"))
    check(
      value.unanswered === undefined || typeof value.unanswered === "boolean",
      "unanswered is a boolean when given",
    );
  if (keys.includes("code"))
    check(
      value.code === null || (typeof value.code === "string" && value.code !== ""),
      "code must be a string or null",
    );
};

const state = (...keys: string[]) => fields("name", keys);

const event = (...keys: string[]) => fields("type", keys);

export const listingSpec = Object.freeze({
  name: "listing",
  states: [
    "idle",
    "loading",
    "refreshing",
    "revalidating",
    "ready",
    "more",
    "rechecking",
    "failed",
    "kept",
    "stalled",
  ],
  events: ["load", "restore", "recall", "device", "more", "recheck", "loaded", "failed"],
  unreachable: [
    ["idle", "loaded", "Nothing is requested before the first load"],
    ["idle", "failed", "Nothing is requested before the first load"],
    ["idle", "device", "A device read starts only with recall, which leaves idle"],
  ],
  cases: {
    "loading/device": ["current", "stale"],
    "loading/loaded": ["current", "stale"],
    "loading/failed": ["current", "stale"],
    "refreshing/loaded": ["current", "stale"],
    "refreshing/failed": ["current", "stale"],
    "revalidating/loaded": ["current", "stale"],
    "revalidating/failed": ["current", "stale"],
    "more/loaded": ["current", "stale"],
    "more/failed": ["current", "stale", "expired", "missing"],
    "rechecking/loaded": ["current", "stale"],
    "rechecking/failed": ["answered", "unanswered", "stale"],
    "ready/more": ["cursor", "end"],
  },
  validate: {
    states: {
      idle: state(),
      loading: state("key", "params"),
      refreshing: state("key", "params"),
      revalidating: state("key", "params"),
      ready: state("params", "cursor"),
      more: state("key", "params", "cursor"),
      rechecking: state("key", "params", "cursor"),
      failed: state("params", "message", "code"),
      kept: state("params", "message", "code"),
      stalled: state("params", "cursor", "message"),
    },
    events: {
      load: event("key", "params"),
      restore: event("key", "params"),
      recall: event("key", "params"),
      device: event("key"),
      more: event("key"),
      recheck: event("key"),
      loaded: event("key", "cursor"),
      failed: event("key", "message", "code", "unanswered"),
    },
    effects: {
      fetch: event("key", "params", "cursor"),
      paint: event("params"),
      read: event("key"),
      recall: event("key"),
      show: event("key", "append"),
      report: event("message"),
    },
  },
});

/** list_pages' answer for a cursor that expired or was never valid. */
export const INVALID_CURSOR = "invalid_cursor";
/** list_pages' code for a `project_id` the account can't list: deleted,
 * someone else's, or mistyped (worker/spaces.ts spaceNotFound). */
export const PROJECT_NOT_FOUND = "project_not_found";

export const REJECT = Object.freeze({
  nothingListed: "Nothing is listed yet",
  firstPage: "The first page is still loading",
  loadingMore: "The next page is already loading",
  end: "The listing has no more pages",
  reload: "The first page failed; load it again",
  stale: "A newer request superseded this one",
  idle: "No request is in flight",
  painted: "Rows already paint for this request",
  settled: "The first page already settled",
  rechecking: "The shown rows are being asked for again",
});

/** States whose first page is in flight. */
const FIRST_PAGE = new Set(["loading", "refreshing", "revalidating"]);

function transition(
  current: ListingState,
  input: ListingEvent,
): import("../shared/machine.ts").TransitionResult<ListingState, ListingEffect> {
  if (input.type === "load")
    return {
      state: { name: "loading", key: input.key, params: input.params },
      effects: [{ type: "fetch", key: input.key, params: input.params, cursor: null }],
    };
  if (input.type === "restore")
    return {
      state: { name: "refreshing", key: input.key, params: input.params },
      effects: [
        { type: "paint", params: input.params },
        { type: "fetch", key: input.key, params: input.params, cursor: null },
      ],
    };
  if (input.type === "recall")
    return {
      state: { name: "loading", key: input.key, params: input.params },
      // The request goes out first: the device read never delays it.
      effects: [
        { type: "fetch", key: input.key, params: input.params, cursor: null },
        { type: "read", key: input.key },
      ],
    };
  if (input.type === "device") {
    if (current.name === "loading") {
      if (input.key !== current.key) return reject(current, REJECT.stale);
      return {
        state: { name: "revalidating", key: input.key, params: current.params },
        effects: [{ type: "recall", key: input.key }],
      };
    }
    if (current.name === "refreshing" || current.name === "revalidating")
      return reject(current, input.key === current.key ? REJECT.painted : REJECT.stale);
    return reject(current, REJECT.settled);
  }
  if (input.type === "more" || input.type === "recheck") {
    if (current.name === "idle") return reject(current, REJECT.nothingListed);
    if (FIRST_PAGE.has(current.name)) return reject(current, REJECT.firstPage);
    if (current.name === "more") return reject(current, REJECT.loadingMore);
    if (current.name === "rechecking") return reject(current, REJECT.rechecking);
    if (current.name === "failed" || current.name === "kept") return reject(current, REJECT.reload);
    if (current.name !== "ready" && current.name !== "stalled") return reject(current, REJECT.idle);
    const { params, cursor } = current;
    if (input.type === "recheck")
      return {
        state: { name: "rechecking", key: input.key, params, cursor },
        effects: [{ type: "fetch", key: input.key, params, cursor: null }],
      };
    if (cursor === null) return reject(current, REJECT.end);
    return {
      state: { name: "more", key: input.key, params, cursor },
      effects: [{ type: "fetch", key: input.key, params, cursor }],
    };
  }
  if (
    current.name !== "loading" &&
    current.name !== "refreshing" &&
    current.name !== "revalidating" &&
    current.name !== "more" &&
    current.name !== "rechecking"
  )
    return reject(current, REJECT.idle);
  if (input.key !== current.key) return reject(current, REJECT.stale);
  if (current.name === "rechecking" && input.type === "failed" && input.unanswered)
    return {
      state: { name: "ready", params: current.params, cursor: current.cursor },
      effects: [],
    };
  const append = current.name === "more";
  if (current.name === "revalidating" && input.type === "failed")
    return {
      state: { name: "kept", params: current.params, message: input.message, code: input.code },
      effects: [{ type: "report", message: input.message }],
    };
  if (append && input.type === "failed" && input.code === INVALID_CURSOR)
    return {
      state: { name: "loading", key: input.key, params: current.params },
      effects: [{ type: "fetch", key: input.key, params: current.params, cursor: null }],
    };
  if (input.type === "loaded")
    return {
      state: { name: "ready", params: current.params, cursor: input.cursor },
      effects: [{ type: "show", key: input.key, append }],
    };
  return {
    state:
      append && input.code !== PROJECT_NOT_FOUND
        ? {
            name: "stalled",
            params: current.params,
            cursor: current.cursor,
            message: input.message,
          }
        : { name: "failed", params: current.params, message: input.message, code: input.code },
    effects: [{ type: "report", message: input.message }],
  };
}

export const listingMachine = defineMachine({
  ...listingSpec,
  initial: { name: "idle" } as ListingState,
  transition,
});
