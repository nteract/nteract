import { defineMachine, reject } from "../shared/machine.ts";
import { pageState } from "./access.ts";
import { validTime } from "./content-activity.ts";
import { RECORD_STORAGE_MODES } from "../shared/record-storage.ts";
import { storedFormUnsupported } from "../model/stored-form.ts";

export type PageStartupStateName =
  | "loading"
  | "metadata"
  | "booting"
  | "ready"
  | "failed"
  | "abandoned";
export type PageStartupState = { name: PageStartupStateName };
export type PageStartupKind = "missing" | "lazy" | "eager";
export type PageStartupServe = "record" | "wait" | "document" | "failed";
export type PageStartupEvent =
  | { type: "loaded"; start: PageStartupKind }
  | { type: "catalog" }
  | { type: "document" }
  | { type: "booted" }
  | { type: "bootFailed" }
  | { type: "reset" };
export type PageStartupEffect = { type: "boot"; within: "constructor" | "request" };
export type PageStartupResponse = { serve: PageStartupServe };
export type HostRecordLike = import("./authz.ts").PageMetadataRecord & {
  documentId?: unknown;
  comments_doc?: unknown;
  recordStorage?: unknown;
};
export type StoredTitleProjection = { title: string; observed_at: string; [key: string]: unknown };
export type RecordFallbackReason =
  | "creation_intent"
  | "no_record"
  | "legacy_record"
  | "index_report_pending"
  | "projection_pending"
  | "no_stored_title";

/**
 * How a Page host starts: from its stored record to a loaded document.
 *
 * Booting a host (the native repo, then the lifecycle's boot effects, which
 * load the document and its comments) costs about 130 ms cold. A shared-Page
 * check needs none of it: owner, ACL, revisions and lifecycle state are in the
 * host record (`host/document`), and the listing title is the one the host
 * last projected (`host/title-projection`). So a host whose record allows it
 * starts in `metadata` and boots only when a request needs the document.
 *
 * States:
 * - loading: the constructor is reading the record. Requests wait (`ready`).
 * - metadata: the record is read and the repo isn't booted. A shared-Page
 *   check may answer from the record; any other request starts the boot.
 * - booting: one boot is running. Every request that needs the document,
 *   and every check, waits for it.
 * - ready: booted, or nothing to boot (no record and no creation intent;
 *   creation boots its own repo). Requests use the loaded host.
 * - failed: the boot threw. The runtime is replacing this object:
 *   both boots run inside `blockConcurrencyWhile`, and a throw there resets
 *   it, so the next request reaches a new object that starts from storage
 *   again. Until then a check still answers from the record, and a request
 *   that needs the document gets the boot's error.
 * - abandoned: the `blockConcurrencyWhile` holding the record read or the
 *   boot rejected while it still ran, as when it hit the runtime's 30 s
 *   limit. The runtime reset the object, but this one keeps running: its
 *   boot, timers and requests still hold the storage the new object boots
 *   from (scripts/celld-boot-probe.mjs). The interpreter's storage refuses
 *   every write from here on (storage-guard.ts), a record read that finishes
 *   late starts nothing, and every request here gets the reset's error.
 *
 * Events: `loaded` (the record was read; `start` says how to start),
 * `catalog` (a shared-Page check asks how to answer), `document` (a request
 * needs the document), `booted` / `bootFailed` (the boot ended), and `reset`
 * (a `blockConcurrencyWhile` that held the record read or a boot rejected:
 * the constructor's own, or the one a request opened).
 * `catalog` and `document` answer with `response.serve`: `record` (answer from
 * the host record), `wait` (await the running boot, then ask again),
 * `document` (use the loaded host) or `failed`.
 *
 * The one `boot` effect starts the boot; the interpreter keeps its promise, so
 * a second request that needs the document waits on the same boot. The repo
 * boots at most once per object. `within` says where it runs: `constructor`
 * inside the constructor's own `blockConcurrencyWhile`, `request` in a new
 * one the request opens. Machine state is JSON, so the boot's promise and
 * its error stay with the interpreter as the effect's handles.
 */

export const PAGE_STARTUP_STATES: readonly PageStartupStateName[] = Object.freeze([
  "loading",
  "metadata",
  "booting",
  "ready",
  "failed",
  "abandoned",
]);

export const PAGE_STARTUP_EVENTS: readonly PageStartupEvent["type"][] = Object.freeze([
  "loaded",
  "catalog",
  "document",
  "booted",
  "bootFailed",
  "reset",
]);

const STARTS: readonly PageStartupKind[] = ["missing", "lazy", "eager"];

const unreachable = [
  ...["catalog", "document"].map((event) => [
    "loading",
    event,
    "requests wait for the constructor's read (`ready`) before they ask",
  ]),
  ...["metadata", "booting", "ready", "failed"].map((state) => [
    state,
    "loaded",
    "the host record is read once, in the constructor",
  ]),
  ...["loading", "metadata", "ready", "failed"].flatMap((state) =>
    ["booted", "bootFailed"].map((event) => [state, event, "only a running boot reports its end"]),
  ),
  [
    "metadata",
    "reset",
    "the constructor's blockConcurrencyWhile has resolved, and no request has opened one",
  ],
];

const serve = (
  state: PageStartupState,
  how: PageStartupServe,
): import("../shared/machine.ts").TransitionResult<
  PageStartupState,
  PageStartupEffect,
  PageStartupResponse
> => ({ state, effects: [], response: { serve: how } });

const failed = (
  state: PageStartupState,
): import("../shared/machine.ts").TransitionResult<
  PageStartupState,
  PageStartupEffect,
  PageStartupResponse
> => reject(state, "the host failed to start", { response: { serve: "failed" } });

const abandoned = (
  state: PageStartupState,
): import("../shared/machine.ts").TransitionResult<
  PageStartupState,
  PageStartupEffect,
  PageStartupResponse
> =>
  reject(state, "the runtime reset this object while it started", {
    response: { serve: "failed" },
  });

export const pageStartup: import("../shared/machine.ts").Machine<
  PageStartupState,
  PageStartupEvent,
  PageStartupEffect,
  PageStartupResponse
> = defineMachine({
  name: "page-startup",
  states: PAGE_STARTUP_STATES,
  events: PAGE_STARTUP_EVENTS,
  unreachable,
  cases: { "loading/loaded": STARTS },
  validate: {
    events: {
      loaded: (event) => {
        if (!STARTS.some((start) => start === event.start))
          throw Error(`start must be one of ${STARTS}`);
      },
    },
    effects: {
      boot: (effect) => {
        if (effect.within !== "constructor" && effect.within !== "request")
          throw Error("a boot runs within the constructor or a request");
      },
    },
  },
  initial: { name: "loading" } as PageStartupState,
  transition(state, event) {
    switch (event.type) {
      case "loaded":
        // A reset during the read: the object is gone, so nothing starts.
        if (state.name === "abandoned") return { state, effects: [] };
        if (event.start === "missing") return { state: { name: "ready" }, effects: [] };
        if (event.start === "lazy") return { state: { name: "metadata" }, effects: [] };
        return { state: { name: "booting" }, effects: [{ type: "boot", within: "constructor" }] };
      case "catalog":
        if (state.name === "abandoned") return abandoned(state);
        // The record needs nothing the failed boot left behind.
        if (state.name === "metadata" || state.name === "failed") return serve(state, "record");
        if (state.name === "booting") return serve(state, "wait");
        return serve(state, "document");
      case "document":
        if (state.name === "metadata")
          return {
            state: { name: "booting" },
            effects: [{ type: "boot", within: "request" }],
            response: { serve: "wait" },
          };
        if (state.name === "booting") return serve(state, "wait");
        if (state.name === "ready") return serve(state, "document");
        if (state.name === "abandoned") return abandoned(state);
        return failed(state);
      case "booted":
      case "bootFailed":
        // An abandoned boot that ends changes nothing: the object is gone.
        if (state.name === "abandoned") return { state, effects: [] };
        return { state: { name: event.type === "booted" ? "ready" : "failed" }, effects: [] };
      case "reset":
        if (state.name === "booting" || state.name === "loading")
          return { state: { name: "abandoned" }, effects: [] };
        return reject(state, "nothing was starting when the object was reset");
    }
  },
});

/**
 * Whether the host record is one this build answers checks from without
 * booting. A live or trashed Page's record without a comments document name,
 * or with a storage mode the boot refuses (a Subduction Page's), boots at
 * once, and the boot refuses it. A deleted Page's record needs neither: it
 * answers as deleted either way.
 */
export function recordAnswerable(record: unknown): boolean {
  if (!record || typeof record !== "object") return false;
  const candidate = record as HostRecordLike;
  const modes = RECORD_STORAGE_MODES as readonly unknown[];
  return (
    typeof candidate.pageId === "string" &&
    typeof candidate.documentId === "string" &&
    (typeof candidate.comments_doc === "string" || pageState(candidate) === "deleted") &&
    (modes.includes(candidate.recordStorage) || pageState(candidate) === "deleted")
  );
}

/**
 * The comments document a host record names, or undefined without one to
 * serve. A live or trashed Page's record carries `comments_doc`, and one
 * without it fails closed. A deleted Page serves no comments: its record may
 * lack the name, since earlier builds wrote it at boot and a tombstone never
 * booted again, so it names none and keeps answering as deleted.
 */
export function recordCommentsUuid(record: HostRecordLike | null | undefined): string | undefined {
  if (!record?.pageId) return undefined;
  if (typeof record.comments_doc === "string") return record.comments_doc;
  if (pageState(record) === "deleted") return undefined;
  throw storedFormUnsupported("this Page's host record");
}

/**
 * How the constructor starts the host from what it read. A creation intent
 * boots at once: the boot commits or replays it.
 */
export function startupOf(record: unknown, creation: unknown): PageStartupKind {
  if (!record && !creation) return "missing";
  if (creation || !recordAnswerable(record)) return "eager";
  return "lazy";
}

/**
 * The stored title projection when it can stand in for the document's
 * title: a string title and the time it was observed. The loaded host
 * (`restoreTitleProjection`) reads it with the same test.
 */
export function storedTitleProjection(value: unknown): StoredTitleProjection | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.title === "string" && validTime(candidate.observed_at)
    ? (candidate as StoredTitleProjection)
    : null;
}

/**
 * Why a shared-Page check in `metadata` can't answer from what storage holds,
 * before it authenticates the caller, or null when it may go on.
 *
 * - creation_intent: a recorded creation the boot must commit or replay.
 * - no_record: nothing to answer from.
 * - legacy_record: a record this build boots before it serves (see
 *   recordAnswerable).
 * - index_report_pending: an active Page's index report failed earlier. The
 *   loaded host's check repeats it (`repairIndex`), so this check boots.
 * - projection_pending: an active Page's stored title may not have reached
 *   every Catalog. The loaded host's first check sends it again
 *   (`cacheTitle`), so this check boots.
 * - no_stored_title: an active Page with no usable stored title, such as one
 *   no host of this build has projected yet.
 *
 * Trashed and deleted records need no title: a check of one either refuses
 * (it is hidden or deleted) or boots (a grant holder's check of a trashed
 * Page loads its document, as before). The caller decides those after it
 * authenticates.
 */
export function recordFallback({
  record,
  creation,
  projection,
  reportPending,
  projectionPending,
}: {
  record: HostRecordLike | null | undefined;
  creation?: unknown;
  projection?: unknown;
  reportPending?: boolean;
  projectionPending?: boolean;
}): RecordFallbackReason | null {
  if (creation) return "creation_intent";
  if (!record) return "no_record";
  if (!recordAnswerable(record)) return "legacy_record";
  if (pageState(record) !== "active") return null;
  if (reportPending === true) return "index_report_pending";
  if (projectionPending === true) return "projection_pending";
  if (!storedTitleProjection(projection)) return "no_stored_title";
  return null;
}
