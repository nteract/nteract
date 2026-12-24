/**
 * Whether an account's Home listing may answer from its own Catalog entries.
 *
 * The Catalog holds an entry for every Page the account owns and every shared
 * Page it knows, so it can list a small account without a D1 round trip. What
 * it can lack is a shared Page whose Page host reached D1 but not this Catalog:
 * the two writes are separate, and either can fail. So:
 *
 * - The entries answer only after a comparison with D1 found none missing
 *   under this index epoch, and only while the whole list fits on one listing
 *   page, so no cursor names a source (`LIST_SOURCES`).
 * - They answer "these are your Pages", never "you have none". An empty answer
 *   goes to D1.
 * - Each comparison runs after a Home listing has answered, so it costs that
 *   listing nothing. They are at least `homeComparisonBounds.everyMs` apart. A
 *   share the Catalog missed is listed once one has found it.
 *
 * Access is not decided here. Each shared row is still checked with its Page
 * host, whichever source named it.
 */
import type { AuthenticatedPagesIdentity } from "./auth.ts";
import { logFailure } from "./auth.ts";
import { boundedMap } from "./bounded-map.ts";
import {
  catalogIndexDatabase,
  catalogIndexEpoch,
  catalogIndexTimeouts,
  forgetIndexBookmark,
  indexReader,
  indexSource,
  pruneIndexRows,
  readIndexCooldown,
  reconcileAccountIndex,
  withTimeout,
  type CandidateRow,
  type ListOptions,
} from "./catalog-index.ts";
import type { CatalogListingHost } from "./catalog-listing.ts";
import type { CatalogEntry } from "./catalog.ts";
import { catalogTitle } from "./catalog.ts";
import { sharedCheckBounds } from "./host-support.ts";
import { identityAudienceKeys } from "./organization-access.ts";

/** `{ epoch, at }`: when a comparison last found every shared Page D1 lists. */
const COMPARED = "host/index/home-compared";

/** Mutable so tests can change them. Tests of listings D1 answers turn
 * `enabled` off, since a Home listing is the plainest one. `everyMs` is how old a comparison may be
 * before a Home listing starts another. `sharedRows` is the most shared rows
 * one comparison reads; an account with more lists from D1. */
export const homeComparisonBounds = { enabled: true, everyMs: 60_000, sharedRows: 100 };

/**
 * - `unproven`: no comparison has succeeded under this epoch. D1 answers.
 * - `proven`: one succeeded at `at`. The Catalog may answer.
 */
export type HomeState = { name: "unproven" } | { name: "proven"; at: number };

/**
 * What a comparison found:
 * - `complete`: the Catalog has an entry for every shared Page D1 lists for
 *   this account that its Page host still lets it read, some perhaps added by
 *   this comparison.
 * - `too_many`: D1 lists more shared Pages than one comparison reads.
 * - `unavailable`: D1 or a Page host didn't answer, so it found nothing out.
 */
export type HomeComparison =
  | { type: "complete"; at: number }
  | { type: "too_many" }
  | { type: "unavailable" };

export function homeTransition(state: HomeState, event: HomeComparison): HomeState {
  switch (event.type) {
    case "complete":
      return { name: "proven", at: event.at };
    case "too_many":
      return { name: "unproven" };
    // An outage says nothing about the entries. They keep answering.
    case "unavailable":
      return state;
  }
}

/** The state a stored comparison gives under `epoch`. */
export function homeState(stored: unknown, epoch: string): HomeState {
  const { epoch: under, at } = (stored ?? {}) as { epoch?: unknown; at?: unknown };
  return under === epoch && typeof at === "number" && Number.isFinite(at)
    ? { name: "proven", at }
    : { name: "unproven" };
}

/** When each Catalog in this isolate last started a comparison. One that
 * fails or finds too many rows proves nothing, and D1 may be slow to say so
 * while it holds the Catalog's queue, so attempts are spaced too. */
const attempts: WeakMap<object, number> = new WeakMap();

const recent = (at: number | undefined, now: number): boolean =>
  at !== undefined && Math.abs(now - at) < homeComparisonBounds.everyMs;

/** Whether a Home listing at `now` should start a comparison, given when the
 * last one that succeeded (`state`) and the last one tried began. */
export const comparisonDue = (
  state: HomeState,
  now: number,
  tried: number | undefined = undefined,
): boolean => !recent(state.name === "proven" ? state.at : undefined, now) && !recent(tried, now);

/** `comparisonDue` for `host`'s Catalog now. */
export const homeComparisonDue = (host: CatalogListingHost, state: HomeState): boolean =>
  comparisonDue(state, Date.now(), attempts.get(host.storage));

/** The first page of everything the account can list, newest activity first:
 * the listing Home asks for. */
export const isHomeListing = (options: ListOptions): boolean =>
  homeComparisonBounds.enabled &&
  !options.cursor &&
  !options.needle &&
  !options.tags &&
  !options.inTrash &&
  !options.access &&
  !options.spaceId &&
  !options.loose &&
  options.parentId === undefined &&
  options.sort === "activity";

export async function readHomeState(host: CatalogListingHost, epoch: string): Promise<HomeState> {
  return homeState(await host.storage.get(COMPARED), epoch);
}

/** Whether the account's entries, `owned` of them its own, fit one listing
 * page of `limit`. */
export async function fitsOnePage(
  host: CatalogListingHost,
  owned: number,
  limit: number,
): Promise<boolean> {
  if (owned > limit) return false;
  const room = limit - owned;
  return (await host.storage.list({ prefix: "shared/", limit: room + 1 })).size <= room;
}

/**
 * Compare this account's entries with D1 and store what it found, unless a
 * comparison ran recently. It advances the account's reconcile pass and Page
 * marks first, as a listing D1 answers does, so D1 is repaired for accounts
 * whose Home never reads it. Runs in the Catalog's queue, with the listing
 * caller's credentials. Never rejects.
 */
export async function compareHome(
  host: CatalogListingHost,
  request: Request,
  identity: AuthenticatedPagesIdentity,
): Promise<void> {
  const { storage } = host;
  const epoch = catalogIndexEpoch(host.env);
  if (!epoch) return;
  const state = await readHomeState(host, epoch);
  if (!homeComparisonDue(host, state)) return;
  attempts.set(storage, Date.now());
  let event: HomeComparison;
  try {
    event = await compare(host, request, identity, epoch);
  } catch (error) {
    logFailure(error, "catalog-home");
    await forgetIndexBookmark(storage);
    event = { type: "unavailable" };
  }
  const next = homeTransition(state, event);
  if (next === state) return;
  if (next.name === "proven") await storage.put(COMPARED, { epoch, at: next.at });
  else await storage.delete(COMPARED);
}

async function compare(
  host: CatalogListingHost,
  request: Request,
  identity: AuthenticatedPagesIdentity,
  epoch: string,
): Promise<HomeComparison> {
  const { env, storage } = host;
  if ((await readIndexCooldown(storage)).name === "cooling") return { type: "unavailable" };
  // Before the read, so a share that lands during it is not counted as seen.
  const at = Date.now();
  const db = await withTimeout(catalogIndexDatabase(env, host.ctx), catalogIndexTimeouts.read);
  await reconcileAccountIndex({
    db,
    storage,
    principal: identity.principal,
    epoch,
    verify: (pageId) => host.verifyShared(request, pageId),
  });
  const rows = await indexSource(
    db,
    {
      principal: identity.principal,
      audiences: identityAudienceKeys(identity),
      inTrash: false,
      needle: null,
      access: "shared",
      sort: "activity",
      tags: null,
    },
    undefined,
    await indexReader(db, storage, epoch),
  ).next(null, homeComparisonBounds.sharedRows + 1);
  if (rows.length > homeComparisonBounds.sharedRows) return { type: "too_many" };

  const missing: CandidateRow[] = [];
  for (const row of rows) if (!(await storage.get(`shared/${row.page_id}`))) missing.push(row);
  let answered = true;
  await boundedMap(missing, sharedCheckBounds.concurrency, async (row) => {
    const result = await host.verifyShared(request, row.page_id);
    if (result.status === "unavailable") answered = false;
    else if (result.status === "ok" && (result.page.state ?? "active") === "active") {
      const key = `shared/${row.page_id}`;
      // Its Page host may have delivered the entry meanwhile, and newer.
      if (!(await storage.get(key)))
        await storage.put(key, {
          page_id: row.page_id,
          title: catalogTitle(result.page.title),
          created_at: row.created_at || row.updated_at,
          updated_at: row.updated_at,
          ...(row.content_updated_at && { content_updated_at: row.content_updated_at }),
          shared: true,
        } as CatalogEntry);
    } else
      await pruneIndexRows(db, [
        {
          page_id: row.page_id,
          principal: identity.principal,
          revision: row.revision,
          // A restore at the same ACL revision moves this time, and its row stays.
          updated_at: row.updated_at,
        },
      ]);
  });
  return answered ? { type: "complete", at } : { type: "unavailable" };
}
