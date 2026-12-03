// The bucket archive of view library catalog revisions.
//
// A build's static assets carry only its own catalog revision
// (scripts/library-catalog.mjs). The archive keeps every revision a reader
// has used readable in the Pages asset bucket (`env.PAGES_ASSETS`) under
// catalog/<revision>/<file>, so a view pinned to an older revision keeps its
// exact libraries after a later build drops them (worker/library-catalog.ts
// reads it on an asset miss). Page assets live under pages/<pageId>/, and
// page deletion lists only that prefix, so it never removes these keys.
//
// manifest.json is written last. A reader fetches the manifest first and
// checks its sha256 against the revision, so a reader never starts on a
// revision with no manifest in the bucket: a copy that stopped part way
// gives no view a library map, and a retry lists existing keys under the
// revision prefix to copy only what is missing before writing manifest.json.
// The files of an incomplete copy still answer by path; each matched its
// digest before it was put. Nothing deletes an archived revision.
import { LIBRARY_PATH, LIBRARY_REVISION, libraryPath } from "../shared/library-catalog.ts";

export type PagesR2Bucket = import("../types/pages.d.ts").PagesR2Bucket;
export type PagesR2Object = import("../types/pages.d.ts").PagesR2Object;
export type AssetsBinding = { fetch(request: Request): Promise<Response> };
export type ArchiveBucket = PagesR2Bucket & { head(key: string): Promise<PagesR2Object | null> };
export type ArchiveState =
  | { kind: "unknown" }
  | { kind: "checking"; attempts: number; deadline: number }
  | { kind: "copying"; attempts: number; deadline: number }
  | { kind: "archived" }
  | { kind: "failed"; attempts: number; retryAt: number };
export type ArchiveEvent =
  | { type: "request"; now: number }
  | { type: "present" }
  | { type: "absent"; now: number }
  | { type: "copied" }
  | { type: "failed"; now: number };
export type ArchiveRequestIo = {
  revision: string;
  assets: AssetsBinding;
  bucket: ArchiveBucket;
  origin: string;
};
export type CopyRevisionOptions = ArchiveRequestIo & { concurrency?: number };

export const LIBRARY_MANIFEST = "manifest.json";
/** Concurrent file copies per revision, matching Workers' 6 outbound slots. */
export const ARCHIVE_COPY_CONCURRENCY = 6;
/** Listing pages read before skipping already-archived files (1,000 keys/page). */
const ARCHIVE_LIST_PAGES = 16;

/**
 * The bucket key of one catalog file: catalog/<revision>/<name>.
 */
export const archiveKey = (revision: string, name: string): string =>
  libraryPath(revision, name).slice(1);

/**
 * The wait after the nth consecutive failure before a request starts the
 * archive again: one minute, doubling, at most an hour.
 */
export const retryDelayMs = (attempts: number): number =>
  Math.min(60_000 * 2 ** (attempts - 1), 3_600_000);

/** How long a check or copy may run before a later request counts it as
 * failed. The runtime can drop work that outlives its request, and a bucket
 * call can hang; no event arrives then. */
export const EFFECT_DEADLINE_MS = 120_000;

/**
 * One revision's archive lifecycle in this isolate.
 *
 * States:
 * - {kind: "unknown"}: nothing has been asked yet;
 * - {kind: "checking", attempts, deadline}: a head of the bucket's manifest
 *   is in flight;
 * - {kind: "copying", attempts, deadline}: the bucket lacks the manifest and
 *   the copy is in flight;
 * - {kind: "archived"}: the bucket holds the revision; terminal;
 * - {kind: "failed", attempts, retryAt}: the last check or copy failed;
 *   a request at or after `retryAt` checks again.
 *
 * Events:
 * - {type: "request", now}: the route served the revision's manifest;
 * - {type: "present"}: the bucket holds the manifest;
 * - {type: "absent", now}: the bucket lacks the manifest;
 * - {type: "copied"}: every file and then the manifest are in the bucket;
 * - {type: "failed", now}: the check or copy threw or refused.
 *
 * An event a state does not expect leaves it unchanged. `attempts` counts
 * consecutive failures and sets the next wait (retryDelayMs).
 *
 * A check or copy still in flight at its `deadline` (EFFECT_DEADLINE_MS) is
 * counted as a failure by the next request, so an effect that never settles
 * cannot hold the revision. If that effect does settle later, its event is
 * read like any other. Every order ends in the same place, because a check
 * reads the bucket again and a copy puts the same bytes.
 */
export function archiveTransition(state: ArchiveState, event: ArchiveEvent): ArchiveState {
  switch (event.type) {
    case "request": {
      const deadline = event.now + EFFECT_DEADLINE_MS;
      if (state.kind === "unknown") return { kind: "checking", attempts: 0, deadline };
      if (state.kind === "failed" && event.now >= state.retryAt)
        return { kind: "checking", attempts: state.attempts, deadline };
      if ((state.kind === "checking" || state.kind === "copying") && event.now >= state.deadline)
        return failedAt(state.attempts + 1, event.now);
      return state;
    }
    case "present":
      return state.kind === "checking" ? { kind: "archived" } : state;
    case "absent":
      return state.kind === "checking"
        ? { kind: "copying", attempts: state.attempts, deadline: event.now + EFFECT_DEADLINE_MS }
        : state;
    case "copied":
      return state.kind === "copying" ? { kind: "archived" } : state;
    case "failed":
      return state.kind === "checking" || state.kind === "copying"
        ? failedAt(state.attempts + 1, event.now)
        : state;
    default:
      return state;
  }
}

const failedAt = (
  attempts: number,
  now: number,
): { kind: "failed"; attempts: number; retryAt: number } => ({
  kind: "failed",
  attempts,
  retryAt: now + retryDelayMs(attempts),
});

/**
 * The effect a transition into `next` starts, or null.
 */
const effectOf = (previous: ArchiveState, next: ArchiveState): "checking" | "copying" | null =>
  previous.kind !== next.kind && (next.kind === "checking" || next.kind === "copying")
    ? next.kind
    : null;

/** Why the copy refused a revision, or why the archive gave up on an effect.
 * Its message is a fixed reason that names nothing but what the log line
 * carries. */
class ArchiveRefusal extends Error {}

const sha256Hex = async (bytes: Uint8Array): Promise<string> =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as BufferSource))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/**
 * The bytes of one catalog file from the build's assets. The asset binding
 * answers a missing path with the app's HTML shell, so that answer refuses.
 */
async function readAsset(
  assets: AssetsBinding,
  origin: string,
  revision: string,
  name: string,
): Promise<Uint8Array> {
  const found = await assets.fetch(
    new Request(new URL(libraryPath(revision, name), origin), { method: "GET" }),
  );
  if (found.status !== 200 || /^text\/html\b/i.test(found.headers.get("content-type") ?? "")) {
    await found.body?.cancel();
    throw new ArchiveRefusal("asset_missing");
  }
  return new Uint8Array(await found.arrayBuffer());
}

/**
 * Keys already present under `prefix`, or empty when the bucket lacks `list`
 * or listing fails (copying falls back to uploading every file).
 */
async function listExistingKeys(bucket: ArchiveBucket, prefix: string): Promise<Set<string>> {
  const keys = new Set<string>();
  if (typeof bucket.list !== "function") return keys;
  let cursor: string | undefined;
  try {
    for (let page = 0; page < ARCHIVE_LIST_PAGES; page++) {
      const listed = await bucket.list(cursor !== undefined ? { prefix, cursor } : { prefix });
      for (const object of listed.objects ?? []) {
        if (typeof object.key === "string") keys.add(object.key);
      }
      if (!listed.truncated || !listed.cursor) break;
      cursor = listed.cursor;
    }
  } catch {
    return new Set();
  }
  return keys;
}

/**
 * Copy `revision` from the build's assets into the bucket: every file the
 * manifest lists not already under the revision prefix, copied with bounded
 * concurrency after checking each file's sha256 against the manifest, then
 * the manifest itself, checked against the revision. Throws ArchiveRefusal
 * on a mismatch or a missing file, before the manifest is written.
 */
export async function copyRevision({
  assets,
  bucket,
  origin,
  revision,
  concurrency = ARCHIVE_COPY_CONCURRENCY,
}: CopyRevisionOptions): Promise<void> {
  const manifestBytes = await readAsset(assets, origin, revision, LIBRARY_MANIFEST);
  if ((await sha256Hex(manifestBytes)) !== revision) throw new ArchiveRefusal("manifest_digest");

  let files: unknown;
  try {
    ({ files } = JSON.parse(new TextDecoder().decode(manifestBytes)));
  } catch {
    throw new ArchiveRefusal("manifest_shape");
  }
  if (!files || typeof files !== "object" || Array.isArray(files))
    throw new ArchiveRefusal("manifest_shape");

  const entries: Array<[string, string]> = [];
  for (const [name, digest] of Object.entries(files)) {
    if (name === LIBRARY_MANIFEST || !LIBRARY_PATH.test(libraryPath(revision, name)))
      throw new ArchiveRefusal("file_name");
    if (typeof digest !== "string" || !LIBRARY_REVISION.test(digest))
      throw new ArchiveRefusal("manifest_shape");
    entries.push([name, digest]);
  }

  if (entries.length > 0) {
    const existing = await listExistingKeys(bucket, archiveKey(revision, ""));
    const pending = entries.filter(([name]) => !existing.has(archiveKey(revision, name)));
    if (pending.length > 0) {
      const maxWorkers = Number.isFinite(concurrency)
        ? Math.max(1, Math.floor(concurrency))
        : ARCHIVE_COPY_CONCURRENCY;
      const workerCount = Math.min(maxWorkers, pending.length);
      let nextIndex = 0;
      let failed = false;
      let firstError: unknown;

      const worker = async (): Promise<void> => {
        while (!failed) {
          const index = nextIndex++;
          if (index >= pending.length) return;
          const [name, digest] = pending[index];
          try {
            const bytes = await readAsset(assets, origin, revision, name);
            if (failed) return;
            if ((await sha256Hex(bytes)) !== digest) throw new ArchiveRefusal("file_digest");
            if (failed) return;
            await bucket.put(archiveKey(revision, name), bytes);
          } catch (error) {
            if (!failed) {
              failed = true;
              firstError = error;
            }
            return;
          }
        }
      };

      await Promise.all(Array.from({ length: workerCount }, worker));
      if (failed) throw firstError;
    }
  }

  await bucket.put(archiveKey(revision, LIBRARY_MANIFEST), manifestBytes);
}

function logArchiveFailure(revision: string, error: unknown): void {
  console.warn(
    JSON.stringify({
      service: "nteract-pages-native",
      event: "library_catalog.archive_failed",
      revision,
      reason: error instanceof ArchiveRefusal ? error.message : "bucket_or_asset_error",
      timestamp: new Date().toISOString(),
    }),
  );
}

/**
 * The isolate's archive: one lifecycle (archiveTransition) per revision.
 * `archive.request({revision, assets, bucket, origin})` steps the revision's
 * lifecycle and returns a promise that settles when the effect it started,
 * if any, has run; it never rejects. `archive.state(revision)` reads the
 * current state. `now` is the clock the failure waits use.
 */
export function libraryArchive({
  now = Date.now,
  concurrency = ARCHIVE_COPY_CONCURRENCY,
}: { now?: () => number; concurrency?: number } = {}) {
  const states: Map<string, ArchiveState> = new Map();

  const state = (revision: string): ArchiveState => states.get(revision) ?? { kind: "unknown" };

  async function run(
    revision: string,
    effect: "checking" | "copying",
    io: ArchiveRequestIo,
  ): Promise<void> {
    let event: ArchiveEvent;
    try {
      if (effect === "checking") {
        event = (await io.bucket.head(archiveKey(revision, LIBRARY_MANIFEST)))
          ? { type: "present" }
          : { type: "absent", now: now() };
      } else {
        await copyRevision({ ...io, revision, concurrency });
        event = { type: "copied" };
      }
    } catch (error) {
      logArchiveFailure(revision, error);
      event = { type: "failed", now: now() };
    }
    await step(revision, event, io);
  }

  function step(revision: string, event: ArchiveEvent, io: ArchiveRequestIo): Promise<void> {
    const previous = state(revision);
    const next = archiveTransition(previous, event);
    states.set(revision, next);
    // A request that finds an effect past its deadline is the only step
    // that fails without run() having logged why.
    if (event.type === "request" && next.kind === "failed" && previous.kind !== "failed")
      logArchiveFailure(revision, new ArchiveRefusal("deadline"));
    const effect = effectOf(previous, next);
    return effect ? run(revision, effect, io) : Promise.resolve();
  }

  return {
    state,

    request: (io: ArchiveRequestIo): Promise<void> =>
      step(io.revision, { type: "request", now: now() }, io),
  };
}

/** This isolate's archive. */
export const catalogArchive = libraryArchive();
