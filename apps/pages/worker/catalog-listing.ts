import type { DurableObjectState, DurableObjectStorage } from "@cloudflare/workers-types";
import type { LocationEntry } from "../model/location.ts";
import { opensIndex } from "./account-index-machine.ts";
import type { AuthenticatedPagesIdentity } from "./auth.ts";
import { HttpError, accountIdentity, json, logFailure } from "./auth.ts";
import { decide, NO_ACTOR_CHAIN, principalOf } from "./authz.ts";
import { boundedMap } from "./bounded-map.ts";
import type { countedStorage } from "./catalog-counts.ts";
import type {
  CandidateRow,
  CandidateSource,
  D1Database,
  ListOptions,
  ListingPosition,
  ListingRow,
  PruneIndexRow,
  VerifySharedResult,
} from "./catalog-index.ts";
import {
  CatalogIndexUnavailable,
  catalogIndexDatabase,
  catalogIndexEpoch,
  catalogIndexTimeouts,
  catalogSource,
  childIdSource,
  compareActivity,
  coolIndex,
  forgetIndexBookmark,
  indexReader,
  indexSource,
  listScope,
  markCatalogIndexDirty,
  openListingCursor,
  parseListArguments,
  positionOf,
  pruneIndexRows,
  readIndexCooldown,
  reconcileAccountIndex,
  sealPosition,
  titleMatches,
  withTimeout,
} from "./catalog-index.ts";
import { placedCounts, projectOf, publicLocation } from "./catalog-location.ts";
import type { locationScanMemo } from "./catalog-scan-memo.ts";
import type { CatalogObject, CatalogSpaceEntry } from "./catalog-spaces.ts";
import { catalogObject } from "./catalog-spaces.ts";
import type { CatalogEntry } from "./catalog.ts";
import { catalogTitle, pruneTombstonedTrash, trashFields } from "./catalog.ts";
import { laterTime, validTime } from "./content-activity.ts";
import { forwarded } from "./gateway-forward.ts";
import { locationRequest } from "./gateway.ts";
import type { CatalogHostEnv } from "./host-env.ts";
import {
  logCountRepair,
  pageTagsDatabase,
  sharedCheckBounds,
  sharedChildBounds,
  sharedPagesUnavailable,
  tagsUnavailable,
} from "./host-support.ts";
import {
  compareHome,
  fitsOnePage,
  homeComparisonDue,
  isHomeListing,
  readHomeState,
} from "./catalog-home.ts";
import { deliverOffers, listingQuery, readMemberRows, type MemberRows } from "./member-listing.ts";
import { attachOwners, listedOwnerName, listedRole, type Sharers } from "./listing-owners.ts";
import { identityAudienceKeys } from "./organization-access.ts";
import {
  pageTagsDatabase as openPageTags,
  readPageTags,
  tagMatchingIds,
} from "./page-tags-store.ts";
import { attachTables } from "./table-index.ts";
import {
  LOCATION_SCAN_HEADER,
  CHILD_PROJECT_HEADER,
  listingProject,
  readProjectPolicy,
  type ListingProject,
} from "./project-access.ts";
import { validPageId } from "./registration.ts";
import { NO_TIMING, timingFor } from "./server-timing.ts";
import { spaceNotFound } from "./spaces.ts";

export interface CatalogListingHost {
  ctx: DurableObjectState;
  env: CatalogHostEnv;
  readonly storage: ReturnType<typeof countedStorage<DurableObjectStorage>>;
  scans: ReturnType<typeof locationScanMemo>;
  /** Run `work` in this Catalog's queue once the current request has answered. */
  afterAnswer(work: () => Promise<void>): void;
  verifyShared(
    request: Request,
    pageId: string,
    listing?: ListingProject | "parent",
    memberRows?: MemberRows,
  ): Promise<VerifySharedResult & { overloaded?: boolean }>;
}

export type ListingScope = {
  locations: Map<string, LocationEntry>;
  located: (id: string) => boolean;
  sharedChildren: Set<string> | null | undefined;
  exhaustive: boolean;
  listing?: ListingProject;
  memberRows?: MemberRows;
  /** The checks know only part of the caller's access, so rows carry no
   * `role` (listSharedProjectPages). */
  partialAccess?: boolean;
  keepVerified: ((ids: string[]) => Promise<Set<string>>) | null;
};

/** Child IDs of a Page another account owns, from that account's
 * Catalog. Only its owner's Catalog records what sits under it. */
export async function childIdsFromOwner(
  host: CatalogListingHost,
  owner: unknown,
  parentId: string,
  timing = NO_TIMING,
  member?: AuthenticatedPagesIdentity,
) {
  try {
    if (typeof owner !== "string") throw Error("Shared Page check named no owner");
    const response = await timing.measure("location", () =>
      withTimeout(
        host.env.CATALOGS.getByName(owner).fetch(
          locationRequest({
            children_of: parentId,
            ...(member && listingQuery(host.env, member)),
          }),
        ),
        catalogIndexTimeouts.verify,
        "Owner location read timed out",
      ),
    );
    if (!response.ok) throw Error(`Owner location read failed: ${response.status}`);
    const payload = await response.json();
    const children = catalogObject(payload) ? payload.children : undefined;
    return {
      children: Array.isArray(children) ? (children.filter(validPageId) as string[]) : [],
      stamp: response.headers.get(LOCATION_SCAN_HEADER),
      project: response.headers.get(CHILD_PROJECT_HEADER),
      memberRows: member ? readMemberRows(host.env, payload, owner, member.principal) : undefined,
    };
  } catch (error) {
    logFailure(error, "catalog-location");
    throw sharedPagesUnavailable({
      overloaded: catalogObject(error) && error.overloaded === true,
    });
  }
}

/** Confirm the whole batch without sending child IDs back. A reset,
 * an overlapping write or a lost answer all require ordinary checks. */
async function currentScan(host: CatalogListingHost, listing: ListingProject) {
  try {
    const response = await withTimeout(
      host.env.CATALOGS.getByName(listing.owner).fetch(
        locationRequest({ confirm_scan: listing.scan }),
      ),
      catalogIndexTimeouts.verify,
    );
    return response.status === 204 && listing.valid_until > Date.now();
  } catch {
    return false;
  }
}

/**
 * D1 or this Catalog's entries supply candidates; neither is authority for a
 * title. Owner rows must match this account's own `page/` (or `trash/`)
 * entry, and every other row is checked by its Page host. Titles shown come
 * from those checks; search matches the caller's own authorized snapshots.
 * The scan looks ahead for one verified row past the page, so rejected rows
 * set next_cursor only when the scan stops at its bound, and then only over
 * stale rows whose snapshots the caller was previously authorized to see.
 * The cursor is sealed to the caller, query, in_trash and filters (location,
 * kind, access and sort). Ordinary scans prune rejected discovery rows. Rows
 * come back in the candidate source's order; a title sort orders by the
 * source's title snapshot, not the verified title shown.
 */
export async function listPages(
  host: CatalogListingHost,
  request: Request,
  identity: AuthenticatedPagesIdentity,
  args: CatalogObject,
  limit: number,
  batch = true,
): Promise<Response> {
  const timing = timingFor(request);
  const options = parseListArguments(args);
  const storage = host.storage;
  const tagDb = options.tags ? await timing.measure("tag_db", () => tagDatabase(host)) : null;
  const keep = tagKeep(options, tagDb);
  if (options.inTrash) await pruneTombstonedTrash(storage);
  if (options.spaceId) {
    // Only the owner can see a Space in this build, and the owner's own
    // entry records it. A Space the caller can't see looks missing.
    const space = await storage.get<CatalogSpaceEntry>(`space/${options.spaceId}`);
    if (!space) return listSharedProjectPages(host, request, identity, options);
    if (space.pending || space.deletion) throw spaceNotFound();
  }
  // This account's entries record where each owned Page is, and its
  // Project is derived from them. A listing reads the map once, from the
  // scan memo when no write has changed an entry since the last scan
  // (counted as `scan_memo`). The scan counts every key, which checks the
  // stored counts: a build that wrote keys without them leaves them wrong
  // until this repairs them. A kept scan is checked once; until a write
  // drops it, nothing can change either count.
  const endScan = timing.start("scan");
  const scanned = await host.scans.read(storage);
  if (scanned.hit) timing.count("scan_memo");
  const { entries: locations, counts } = scanned.scan;
  if (!scanned.verified) {
    if (await storage.verifyCounts(counts)) logCountRepair(counts);
    host.scans.verified(scanned.token);
  }
  endScan();
  const quota = { limit, count: counts["page/"], trash_count: counts["trash/"] };
  // Child IDs of a shared parent, from its owner's Catalog.
  let sharedChildren: string[] | null | undefined;
  let listing: ListingProject | undefined;
  let memberRows: MemberRows | undefined;
  if (typeof options.parentId === "string") {
    if (locations.get(options.parentId)?.state === "active") {
      if (options.spaceId && projectOf(locations, options.parentId) !== options.spaceId)
        throw new HttpError(400, "parent_id is not in that Project", "placement_mismatch");
    } else {
      // Children of a Page shared with this account: the caller must be
      // able to read the parent before learning what sits under it.
      const shared = await host.verifyShared(
        request,
        options.parentId,
        batch && options.access !== "owned" ? "parent" : undefined,
      );
      if (shared.status === "unavailable") throw sharedPagesUnavailable(shared);
      if (shared.status !== "ok" || (shared.page.state && shared.page.state !== "active"))
        throw new HttpError(404, "Parent Page not found", "parent_unavailable");
      // Only a Page's owner places Pages under it, so no child of a shared
      // parent is the caller's own: an owned-only listing of one is empty.
      if (options.access === "owned") sharedChildren = [];
      else {
        const directMember = Boolean(
          shared.page.listing?.space_id &&
          shared.page.listing.member &&
          shared.page.listing.member.role !== "none",
        );
        const {
          children,
          stamp,
          project,
          memberRows: delegated,
        } = await childIdsFromOwner(
          host,
          shared.page.owner,
          options.parentId,
          timing,
          directMember ? identity : undefined,
        );
        sharedChildren = children;
        // A delegated child has no grants of its own, so the caller holds on
        // it exactly what the parent's check just reported.
        memberRows = delegated && {
          ...delegated,
          role: shared.page.role_partial ? undefined : shared.page.role,
        };
        const uncached = sharedChildren.some((id) => !memberRows?.rows.has(id));
        // The same immutable owner scan placed the parent on both sides
        // of the policy read and names these direct children. A move (even
        // out and back) or an eviction forces ordinary per-Page checks.
        // Skip batching confirmation when every child is already delegated
        // from that same held scan.
        if (batch && stamp && shared.page.owner && uncached) {
          const expectedSpace = project === "none" ? null : project;
          if (
            shared.page.listing?.scan === stamp &&
            shared.page.listing.space_id === expectedSpace &&
            shared.page.listing.owner === shared.page.owner
          )
            listing = shared.page.listing;
        }
      }
    }
  }
  // A Project's top level (`project_id` with `parent_id: null`) is its
  // roots. Its content document is not in `locations`, so never listed.
  const located = (pageId: string) => {
    const entry = locations.get(pageId);
    if (!entry) return false;
    if (options.spaceId && projectOf(locations, pageId) !== options.spaceId) return false;
    if (options.loose && projectOf(locations, pageId) !== null) return false;
    if (options.parentId === null && entry.parent_id !== null) return false;
    if (options.parentId && entry.parent_id !== options.parentId) return false;
    return true;
  };
  const filtered = options.spaceId !== null || options.loose || options.parentId !== undefined;
  // Children of a shared parent come from its owner's Catalog, so a
  // rejected one may be a Page the caller can't see at all. That listing
  // checks every child before it paginates or filters by tag; see
  // scanCandidates.
  const scope = {
    locations,
    located,
    sharedChildren: sharedChildren && new Set(sharedChildren),
    exhaustive: !!sharedChildren,
    listing,
    memberRows,
    // The owner's Catalog names these children whether or not the caller
    // can read them, so the tag filter runs only on the ones that passed
    // the access check (scanCandidates).
    keepVerified: sharedChildren ? keep : null,
  };
  const context = {
    principal: identity.principal,
    needle: options.needle,
    inTrash: options.inTrash,
    scope: listScope(options),
  };
  // Every item is a Page today; other kinds list nothing until they exist.
  if (options.kind && options.kind !== "page")
    return json({
      pages: [],
      limit: options.limit,
      next_cursor: null,
      quota,
      ...(!options.inTrash && { loose_count: placedCounts(scanned.token, locations).loose }),
      principal: identity.principal,
      account: accountIdentity(identity),
    });
  // A position in this sort's shape (positionOf); the scan and the next
  // cursor keep that shape. `pinned` is the source that issued the cursor,
  // or null for a first page or a cursor from an earlier build.
  const { position: after, source: pinned } = options.cursor
    ? await openListingCursor(host.env, context, options.cursor, options.sort)
    : { position: null, source: null };
  const epoch = catalogIndexEpoch(host.env);
  let db: D1Database | null = null;
  let source;
  const fromEntries = () =>
    timing.measure("candidates", async () =>
      scanCandidates(
        host,
        request,
        identity,
        // Children of a shared parent are the IDs its owner's Catalog
        // returned, whether or not this account has discovered them.
        sharedChildren
          ? childIdSource(sharedChildren, options.sort)
          : await catalogSource(storage, {
              inTrash: options.inTrash,
              needle: options.needle,
              sort: options.sort,
              keep,
              owned: options.access === "shared" ? () => false : (entry) => located(entry.page_id),
              // Shared Pages are never in a Project here, and never under a
              // parent this account owns.
              shared:
                options.access !== "owned" &&
                !options.spaceId &&
                !options.loose &&
                options.parentId === undefined,
            }),
        options,
        scope,
        after,
        null,
      ),
    );
  let result;
  // Home answers from the entries when catalog-home.ts says they may.
  if (
    epoch &&
    isHomeListing(options) &&
    (await fitsOnePage(host, counts["page/"], options.limit))
  ) {
    const home = await readHomeState(host, epoch);
    if (home.name === "proven") {
      const listed = await fromEntries();
      // The whole list is here, so it orders by the times it shows.
      if (listed.pages.length)
        result = {
          ...listed,
          pages: listed.pages.sort(compareActivity),
          source: "catalog" as const,
        };
    }
    if (homeComparisonDue(host, home)) host.afterAnswer(() => compareHome(host, request, identity));
  }
  // While D1 is cooling after failing a D1 walk, only that kind of walk
  // opens it, so a restart can't pin D1 again (opensIndex).
  const opens = opensIndex({ pinned, cooldown: await readIndexCooldown(storage) });
  // D1 rows don't carry the location derived from this account's entries,
  // so a listing filtered by Project or parent reads the entries.
  if (!result && epoch && !filtered && opens) {
    try {
      db = await timing.measure("d1_open", () =>
        withTimeout(catalogIndexDatabase(host.env, host.ctx), catalogIndexTimeouts.read),
      );
      const handle = db;
      const ready = await timing.measure("reconcile", () =>
        reconcileAccountIndex({
          db: handle,
          storage,
          principal: identity.principal,
          epoch,
          verify: (pageId) => host.verifyShared(request, pageId),
          timing,
        }),
      );
      // While D1 may miss a Catalog write, a walk over it would end
      // early with no cursor; the Catalog entries serve while the pass
      // and the Page marks settle. A walk continues on the source that
      // issued its cursor, whatever the account's state now: the two order
      // shared rows differently (LIST_SOURCES). A walk that began on a
      // ready D1 misses at most rows written since it began. If D1 can't
      // serve a walk that began there, it restarts (below).
      if (pinned === "index" || (pinned === null && ready)) {
        const query = {
          principal: identity.principal,
          audiences: identityAudienceKeys(identity),
          inTrash: options.inTrash,
          needle: options.needle,
          access: options.access,
          sort: options.sort,
          tags: options.tags?.ast ?? null,
        };
        // A tag filter reads `page_tags` in the same query. Tags carry no
        // bookmark, so that query stays on the primary.
        const first = options.tags || after ? db : await indexReader(db, storage, epoch);
        source = indexSource(db, query, timing, first);
      }
    } catch (error) {
      // Listing degrades to the Catalog entries; editing never waits on D1.
      logFailure(error, "catalog-index");
      await forgetIndexBookmark(storage);
    }
  }
  if (source) {
    try {
      result = {
        ...(await timing.measure("candidates", () =>
          scanCandidates(host, request, identity, source, options, scope, after, db),
        )),
        source: "index" as const,
      };
    } catch (error) {
      if (!(error instanceof CatalogIndexUnavailable)) throw error;
      logFailure(error, "catalog-index");
      await forgetIndexBookmark(storage);
    }
  }
  // A walk that began on D1 never continues on the Catalog entries: its
  // position is in D1's order. When D1 can't serve it (the database, the
  // pass or the scan failed, or the index is off), the walk restarts from
  // its first page. The refusal starts a cooldown, during which first
  // pages read the Catalog, so the restart lands there and stays there
  // even if D1 serves first pages and fails later ones. A Catalog walk
  // never needs D1.
  if (!result && pinned === "index") {
    await coolIndex(storage);
    throw new HttpError(
      400,
      "This listing's source is unavailable; restart from the first page",
      "invalid_cursor",
    );
  }
  result ??= {
    ...(await fromEntries()),
    source: "catalog" as const,
  };
  // A move while the Page hosts were returning titles invalidates the
  // batch. Rediscover candidates and use individual checks once, without
  // delivering offers from the aborted scan.
  if (listing && result.pages.length && !(await currentScan(host, listing)))
    return listPages(host, request, identity, args, limit, false);
  if (
    memberRows?.offers.length &&
    (!listing || result.pages.length || (await currentScan(host, listing)))
  )
    await deliverOffers(host.env, memberRows);
  if (options.tags || options.includeTags)
    await timing.measure("tags", () => attachTags(host, result.pages, tagDb, !!options.tags));
  const { spaceId } = options;
  if (spaceId && !options.inTrash)
    await timing.measure("tables", () =>
      attachTables(
        host,
        (home) => home === spaceId || projectOf(locations, home) === spaceId,
        result.pages,
      ),
    );
  await attachOwners(host.env, identity.principal, result.pages, result.sharers, timing);
  const response = json({
    pages: result.pages,
    limit: options.limit,
    next_cursor: result.next
      ? await sealPosition(
          host.env,
          { ...context, source: result.source },
          options.sort,
          result.next,
        )
      : null,
    quota,
    ...(!options.inTrash && { loose_count: placedCounts(scanned.token, locations).loose }),
    principal: identity.principal,
    account: accountIdentity(identity),
    ...(options.tags && { tag_filter: options.tags.canonical }),
  });
  response.headers.set("x-pages-catalog-source", result.source);
  return response;
}

export async function tagDatabase(host: CatalogListingHost) {
  return pageTagsDatabase(host.env, host.ctx);
}

/** For a listing with a tag filter, `keep(pageIds)` answers the Set of IDs
 * that satisfy it, read from the `page_tags` table in D1. A failure is `tags_unavailable`: the
 * Catalog entries have no tags, so the listing can't answer without it. */
export function tagKeep(options: ListOptions, db: Awaited<ReturnType<typeof openPageTags>> | null) {
  const tags = options.tags;
  if (!tags) return null;
  return async (pageIds: string[]) => {
    try {
      if (!db) throw tagsUnavailable();
      return await tagMatchingIds(db, tags.ast, pageIds);
    } catch (error) {
      logFailure(error, "page-tags");
      throw tagsUnavailable();
    }
  };
}

/** Set `tags` on each listed Page: an array, empty when it has none. Best
 * effort without a tag filter: a listing never fails for want of tags, and
 * a Page with no `tags` field means they could not be read. A tag filter
 * promises `tags` on every Page it returns, so when it can't read them the
 * listing is `tags_unavailable`, never Pages without their tags (`strict`).
 * `tagDb` is a handle from `tagDatabase`, or null to open one here: either
 * way the tag schema is current before the read. */
export async function attachTags(
  host: CatalogListingHost,
  pages: { page_id: string; tags?: string[] }[],
  tagDb: Awaited<ReturnType<typeof openPageTags>> | null,
  strict = false,
) {
  if (!pages.length) return;
  try {
    const handle =
      tagDb ?? (catalogIndexEpoch(host.env) ? await openPageTags(host.env, host.ctx) : null);
    if (!handle) {
      if (strict) throw tagsUnavailable();
      return;
    }
    const tags = await readPageTags(
      handle,
      pages.map((page) => page.page_id),
    );
    for (const page of pages) page.tags = tags.get(page.page_id) ?? [];
  } catch (error) {
    logFailure(error, "page-tags");
    if (strict) throw tagsUnavailable();
  }
}

/** Up to `options.limit` verified Pages after the position `after`, and the
 * position the next page resumes from, or null. Every position here is
 * `positionOf(options.sort, row)`: the refetch after a rejected candidate
 * and the next cursor resume from the order's key, never a row's own
 * `updated_at`. */
export async function listSharedProjectPages(
  host: CatalogListingHost,
  request: Request,
  identity: AuthenticatedPagesIdentity,
  options: ListOptions,
  batch = true,
): Promise<Response> {
  const tagDb = options.tags ? await tagDatabase(host) : null;
  const keep = tagKeep(options, tagDb);
  const timing = timingFor(request);
  const spaceId = options.spaceId;
  if (!spaceId) throw spaceNotFound();
  const response = await timing.measure("space_read", () =>
    host.env.PROJECTS.getByName(spaceId).fetch(
      forwarded(request, "/internal/space/read", { space_id: options.spaceId }),
    ),
  );
  // A Project host outage must stay retryable. The Library stops refreshing
  // a filter once the host says the Project is missing.
  if ([403, 404, 409].includes(response.status)) throw spaceNotFound();
  if (!response.ok) throw new HttpError(503, "Project access is temporarily unavailable");
  const project = await response.json();
  const locations = await timing.measure("location", () =>
    host.env.CATALOGS.getByName(project.owner).fetch(
      locationRequest({
        project_pages: options.spaceId,
        ...(!options.inTrash && options.access !== "owned" && listingQuery(host.env, identity)),
      }),
    ),
  );
  if (!locations.ok) throw new HttpError(503, "Project Pages are temporarily unavailable");
  const payload: unknown = await locations.json();
  if (!catalogObject(payload) || !Array.isArray(payload.pages))
    throw new Error("Invalid Project locations");
  const memberRows = readMemberRows(host.env, payload, project.owner, identity.principal, spaceId);
  const entries = payload.pages.map((entry: unknown) => {
    if (
      !catalogObject(entry) ||
      typeof entry.page_id !== "string" ||
      (entry.parent_id !== null && typeof entry.parent_id !== "string")
    )
      throw new Error("Invalid Project location");
    return { page_id: entry.page_id, parent_id: entry.parent_id };
  });
  if (options.parentId && !entries.some((entry) => entry.page_id === options.parentId))
    throw new HttpError(400, "parent_id is not in that Project", "placement_mismatch");
  const ids = entries.filter(
    (entry) =>
      options.parentId === undefined ||
      (options.parentId === null ? entry.parent_id === null : entry.parent_id === options.parentId),
  );
  const context = {
    principal: identity.principal,
    needle: options.needle,
    inTrash: options.inTrash,
    scope: listScope(options),
  };
  const { position: after } = options.cursor
    ? await openListingCursor(host.env, context, options.cursor, options.sort)
    : { position: null };
  const candidates = options.inTrash || options.access === "owned" ? [] : ids.map((e) => e.page_id);
  // The authenticated Project read handles admission and claims. It
  // predates the placements, so read policy between the owner's scan
  // and confirmation that every candidate still belongs to that scan.
  const stamp = locations.headers.get(LOCATION_SCAN_HEADER);
  const uncached = candidates.some((id) => !memberRows?.rows.has(id));
  let listing: ListingProject | undefined;
  if (batch && stamp && uncached) {
    // On an unfinished read the normal Page path handles direct grants
    // and retryable failures. A known revocation closes the Project itself:
    // a direct grant cannot disclose a Page's parent in a private Project.
    const policy = await withTimeout(
      readProjectPolicy(host.env.PROJECTS, project.owner, spaceId),
      catalogIndexTimeouts.verify,
    ).catch(() => undefined);
    if (
      policy === null ||
      (policy &&
        !decide(principalOf(identity), NO_ACTOR_CHAIN, policy, Date.now()).capabilities.includes(
          "read",
        ))
    )
      throw spaceNotFound();
    if (policy)
      listing = listingProject({ ...policy, scan: stamp }, identity.principal, { parents: [] });
  }
  if (listing && !(await currentScan(host, listing)))
    return listSharedProjectPages(host, request, identity, options, false);
  const result = await scanCandidates(
    host,
    request,
    identity,
    childIdSource(candidates, options.sort),
    { ...options, spaceId: null },
    {
      locations: new Map(),
      located: () => false,
      sharedChildren: new Set(ids.map((entry) => entry.page_id)),
      exhaustive: true,
      listing,
      memberRows,
      // A batched check and a delegated row know the Project's grant alone,
      // which a grant on an ancestor Page or through an organization can
      // exceed. No row here claims a role.
      partialAccess: true,
      // Filtered after each Page's access check, never before it.
      keepVerified: keep,
    },
    after,
    null,
  );
  if (listing && result.pages.length && !(await currentScan(host, listing)))
    return listSharedProjectPages(host, request, identity, options, false);
  if (
    memberRows?.offers.length &&
    (!listing || result.pages.length || (await currentScan(host, listing)))
  )
    await deliverOffers(host.env, memberRows);
  const pages = result.pages.map((page) => ({
    ...page,
    space_id: options.spaceId,
    parent_id: entries.find((entry) => entry.page_id === page.page_id)?.parent_id,
  }));
  if (options.tags || options.includeTags) await attachTags(host, pages, tagDb, !!options.tags);
  await attachTables(
    host,
    (home) => home === spaceId || entries.some((entry) => entry.page_id === home),
    pages,
  );
  await attachOwners(host.env, identity.principal, pages, result.sharers, timing);
  return json({
    pages,
    limit: options.limit,
    next_cursor: result.next
      ? await sealPosition(host.env, { ...context, source: "catalog" }, options.sort, result.next)
      : null,
    principal: identity.principal,
    ...(options.tags && { tag_filter: options.tags.canonical }),
  });
}

export async function scanCandidates(
  host: CatalogListingHost,
  request: Request,
  identity: AuthenticatedPagesIdentity,
  source: CandidateSource,
  options: ListOptions,
  scope: ListingScope,
  after: ListingPosition | null,
  db: D1Database | null,
) {
  const storage = host.storage;
  const resumeAt = (row: ListingRow) => positionOf(options.sort, row);
  const pruned: PruneIndexRow[] = [];
  // Each shared row's owner, kept beside the rows: a principal is never a
  // row field (listing-owners.ts).
  const sharers: Sharers = new Map();
  let stale = false;
  const check = async (row: CandidateRow) => {
    // A D1 row that matched only the cut search pattern (likePattern): it
    // counts as scanned and moves the position, but its snapshot lacks
    // the needle, so it lists nothing and asks no Page host.
    if (row.unmatched) return null;
    // Sources already apply `access`; these guards keep the other kind of
    // row out even if one doesn't, and keep owned-only listings from ever
    // asking a Page host about a shared row.
    if (row.owned ? options.access === "shared" : options.access === "owned") return null;
    if (row.owned) {
      const entry = await storage.get<CatalogEntry>(
        `${options.inTrash ? "trash/" : "page/"}${row.page_id}`,
      );
      if (!entry) {
        stale = true;
        pruned.push({
          page_id: row.page_id,
          principal: identity.principal,
          revision: row.revision,
          // Index rows carry the access row's time; a newer write survives.
          ...(row.revision !== undefined && { updated_at: row.updated_at }),
        });
      }
      if (!entry || entry.pending) return null;
      const title = catalogTitle(entry.title);
      if (!titleMatches(title, options.needle)) return null;
      // This account's entries record location; a candidate row only chose it.
      if (!options.inTrash && !scope.located(row.page_id)) return null;
      return {
        page_id: row.page_id,
        title,
        // D1 indexes an entry with no listing time at '', where the
        // Catalog fallback has no key: both leave the field out.
        created_at: entry.created_at ?? (row.created_at || undefined),
        updated_at: row.updated_at || undefined,
        // Both are this owner's observations of its own Page.
        content_updated_at: laterTime(entry.content_updated_at, row.content_updated_at),
        ...(entry.trashed_at ? { trashed_at: entry.trashed_at } : {}),
        ...(options.inTrash && trashFields({ ...entry, page_id: row.page_id })),
        // Top-level Pages in Your items keep the original row shape.
        ...publicLocation(scope.locations, row.page_id),
      };
    }
    // Pages in a Project belong to its owner in this build, and only owned
    // Pages hold sub-pages: a shared Page is listed under a parent only
    // when that parent's owner lists it as a child.
    if (options.inTrash || options.spaceId || options.loose) return null;
    if (options.parentId !== undefined && !scope.sharedChildren?.has(row.page_id)) return null;
    const delegated = scope.memberRows?.rows.get(row.page_id);
    const result: VerifySharedResult & { overloaded?: boolean } =
      delegated && (identity.expiresAt ?? 0) > Date.now()
        ? { status: "ok", page: delegated }
        : await host.verifyShared(request, row.page_id, scope.listing, scope.memberRows);
    if (result.status === "unavailable") throw sharedPagesUnavailable(result);
    if (result.status === "denied" || (result.page.state && result.page.state !== "active")) {
      // A batched denial can predate a move into a readable Project.
      // Retrying the scan cannot undo a delete. Leave discovery cleanup
      // to a listing that checks the Page's placement individually.
      if (scope.listing) return null;
      pruned.push({
        page_id: row.page_id,
        principal: identity.principal,
        revision: row.revision,
        ...(row.revision !== undefined && { updated_at: row.updated_at }),
      });
      await storage.delete(`shared/${row.page_id}`);
      return null;
    }
    const title = catalogTitle(result.page.title);
    if (!titleMatches(title, options.needle)) return null;
    // A shared Page's parent shows only under a parent the caller can
    // already read; its Project never shows.
    // A child found through its parent's owner has no discovery time; the
    // host's title observation stands in.
    const observed = row.updated_at || result.page.title_observed_at;
    // The Page host names its owner and the caller's role in its check. A
    // delegated row carries the owner's name; its owner is the Catalog that
    // released it, and its role the one its parent's check reported.
    const owner = delegated ? scope.memberRows?.owner : result.page.owner;
    if (typeof owner === "string")
      sharers.set(row.page_id, {
        principal: owner,
        name: listedOwnerName(result.page.owner_name, owner),
      });
    const role =
      scope.partialAccess || (!delegated && result.page.role_partial)
        ? null
        : listedRole(delegated ? scope.memberRows?.role : result.page.role);
    return {
      page_id: row.page_id,
      title,
      created_at: row.created_at || observed,
      updated_at: observed,
      // From the check, never from the candidate row: the caller can read
      // the Page, so when it last changed is theirs to see.
      content_updated_at: validTime(result.page.content_updated_at)
        ? result.page.content_updated_at
        : null,
      shared: true,
      ...(role && { role }),
      ...(options.parentId !== undefined && { parent_id: options.parentId }),
    };
  };
  const limit = options.limit;
  // A bounded scan may stop on rejected candidates and return a cursor
  // over them. That is safe when every candidate is already disclosed to
  // the caller: its own entries, or Pages it discovered. A D1 row a cut
  // search pattern matched without the whole needle is the caller's own
  // row too, and the position after it carries only its own snapshot.
  // Candidates from another account's Catalog are not. An exhaustive scan checks up to
  // sharedChildBounds.scan of them per request, sharedCheckBounds at a time. Within that
  // bound it returns a cursor only when another authorized result follows
  // the page. Past it, the sealed cursor continues from the last child
  // checked; it shows the caller only that the parent has more children.
  const scanBound = scope.exhaustive ? sharedChildBounds.scan : limit * 2 + 16;
  const verified = [];
  let position = after;
  let scanned = 0;
  let exhausted = false;
  while (verified.length <= limit && scanned < scanBound) {
    const want = Math.min(limit + 1 - verified.length, scanBound - scanned);
    const rows = await source.next(position, want);
    let checked = await boundedMap(rows, sharedCheckBounds.concurrency, check);
    // A tag filter on candidates the caller may not be able to see runs on
    // the ones that passed their check, so a tag never decides what a
    // refused Page reveals, and a Page that fails the filter still counts
    // as scanned.
    if (scope.keepVerified && checked.some(Boolean)) {
      const matched = await scope.keepVerified(
        checked.filter((page) => page !== null).map((page) => page.page_id),
      );
      checked = checked.map((page) => (page && matched.has(page.page_id) ? page : null));
    }
    for (const [index, page] of checked.entries())
      if (page) verified.push({ page, row: rows[index] });
    scanned += rows.length;
    const lastRow = rows.at(-1);
    if (lastRow) position = resumeAt(lastRow);
    if (rows.length < want) {
      exhausted = true;
      break;
    }
  }
  // An exhaustive scan that stopped at its bound continues only if another
  // child remains. Its source is in memory, so the check is free.
  if (scope.exhaustive && !exhausted && verified.length <= limit)
    exhausted = (await source.next(position, 1)).length === 0;
  if (db) {
    // A rejected owner row means D1 missed a lifecycle change; reconcile it.
    if (stale) await markCatalogIndexDirty(storage);
    await pruneIndexRows(db, pruned).catch((error) => logFailure(error, "catalog-index-prune"));
  }
  if (verified.length > limit)
    return {
      pages: verified.slice(0, limit).map(({ page }) => page),
      next: resumeAt(verified[limit - 1].row),
      sharers,
    };
  // Only a scan stopped by its bound, not by the end of the candidates,
  // continues from the last scanned row.
  return { pages: verified.map(({ page }) => page), next: exhausted ? null : position, sharers };
}
