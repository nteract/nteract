import type { CatalogHostEnv } from "./host-env.ts";
import {
  configuredStarterMarkdown,
  configuredStarters,
  starterId,
} from "../shared/starter-pages.ts";
import { starterContent, starterParts } from "../shared/starter-content.ts";
import { partsAssets } from "../shared/starter-parts.ts";
import { storeStarterAssets } from "./starter-assets.ts";
import { creationParts, starterLead, starterStaged } from "./starter-pages.ts";
import type {
  LeafEvent,
  LifecycleOperation as CatalogLifecycleOperation,
} from "./operation-intent.ts";
import type { AuthenticatedPagesIdentity } from "./auth.ts";
import { prepareQueuedPagesSecrets, withPagesSecrets } from "./sts-secrets.ts";
import type { DurableObjectState, DurableObjectStorage } from "@cloudflare/workers-types";
import { subtreeOf, type LocationEntry } from "../model/location.ts";
import { forwarded } from "./gateway-forward.ts";
import { validateCreateInput } from "./page-request.ts";
import * as A from "@automerge/automerge";
import { REPLAYED_RECEIPT_HEADER } from "./usage.ts";
import {
  authenticate,
  requireWrite,
  HttpError,
  errorResponse,
  logFailure,
  json,
  readJson,
} from "./auth.ts";
import { beforeAnyChange } from "./isolate-setup.ts";
import { inspectOperation, reserveOperation } from "./operation-journal.ts";
import { readResponseJson } from "./tool-deadline.ts";
import { operationKey, fingerprint } from "./mutations.ts";
import {
  capacityFor,
  catalogTitle,
  countCapacity,
  listAll,
  refreshCatalogTitle,
} from "./catalog.ts";
import { acceptedTime, laterTime, validTime } from "./content-activity.ts";
import { searchIndexEnabled, searchIndexEpoch } from "./search-gate.ts";
import { commentInboxEnabled } from "./comment-inbox-gate.ts";
import { allowedPageCards, parsePageCardIds } from "./page-cards.ts";
import {
  NO_TIMING,
  TIMING_REQUEST_HEADER,
  attachTiming,
  createTiming,
  timingFor,
} from "./server-timing.ts";
import {
  catalogIndexEpoch,
  catalogIndexTimeouts,
  indexOwnedEntries,
  markPagesForIndex,
  settlePageMark,
  spaceIndexNeedsReconcile,
  withTimeout,
} from "./catalog-index.ts";
import { readRegistration, requireRegistrationAccount, validPageId } from "./registration.ts";
import { childrenOf, locationAnswer, projectOf, rekeyedEntries } from "./catalog-location.ts";
import { migrateLocationShape } from "./location-shape.ts";
import { recordOpenedProject } from "./project-opened.ts";
import { PROJECT_CREATE_PATH } from "./project-create.ts";
import { deriveLocation } from "../model/location.ts";
import { requirePageIdArgument, requireSpaceIdArgument, spaceNotFound } from "./spaces.ts";
import { ALL_KEYS, countedStorage } from "./catalog-counts.ts";
import { forwardedPageLimit, quotaError } from "./page-quota.ts";
import { AfterQueue, serialQueue } from "./serial-queue.ts";
import { holdUntilSettled } from "./request-hold.ts";
import {
  EVENT_OPERATIONS,
  INBOX_OPERATIONS,
  OPEN_CATALOG_PATH,
  catalogLane,
} from "./catalog-lanes.ts";
import {
  catalogPlaced,
  placeCatalog,
  placementBounds,
  prepareCatalog,
} from "./catalog-recipients.ts";
import {
  adoptSearchEpoch,
  migrateSearchIndex,
  readSearchOwner,
  rememberSearchOwner,
} from "./user-search-index.ts";
import {
  commentInboxUnavailable,
  inboxOtherAccount,
  inboxRefusal,
  markInbox,
  readInbox,
} from "./comment-inbox-read.ts";
import {
  CommentInboxError,
  applyInboxPush,
  applyInboxRemoval,
  commentInboxExists,
  migrateCommentInbox,
} from "./user-comment-inbox.ts";
import { CatalogAlarm, type AlarmStorage } from "./catalog-alarm.ts";
import { InboxArrivals, inboxWaitMs } from "./inbox-wait.ts";
import {
  COMMENT_CREATED,
  EventsRefusal,
  refusalResponse,
  type EventName,
} from "./mcp-event-types.ts";
import { EventsHost } from "./mcp-events.ts";
import { mcpEventsEnabled } from "./mcp-events-gate.ts";
import { oauthGrantActive } from "./oauth-store.ts";
import { pagesPublicOrigin } from "../shared/public-origin.ts";
import { sendWebhook } from "./webhook-transport.ts";
import {
  activePageIds,
  applySearchPush,
  applySearchRemoval,
  parseSearchArguments,
  projectPageIds,
  searchAccount,
  searchScopeUnavailable,
  searchUnavailable,
} from "./search-catalog.ts";
import {
  SearchBackfill,
  backfillPass,
  backfillStatus,
  searchBackfillBounds,
} from "./search-backfill.ts";
import { locationScanMemo } from "./catalog-scan-memo.ts";
import { projectReads } from "./project-read-memo.ts";
import { boundedMap } from "./bounded-map.ts";
import { lifecycleRoutes } from "./gateway.ts";
import {
  PROJECT_CHANGES,
  createdProjectId,
  lifecycleFingerprint,
  sharedCheckBounds,
  lifecycleBounds,
  withPhaseTimings,
  refusingSearch,
  notifyPagesAccessChanged,
} from "./host-support.ts";
import {
  catalogFields,
  catalogObject,
  createSpace,
  deleteSpace,
  getSpace,
  hasCreationId,
  listSpaces,
  projectSpaceTitle,
  updateSpace,
} from "./catalog-spaces.ts";
import {
  CHILD_PROJECT_HEADER,
  LOCATION_SCAN_HEADER,
  LISTING_HEADER,
  type ListingProject,
} from "./project-access.ts";
import { listPages, scanCandidates } from "./catalog-listing.ts";
import {
  completeCreation,
  forwardCreate,
  placedElsewhere,
  projectCreate,
  rememberPageLimit,
  resolveLocation,
} from "./catalog-creation.ts";
import {
  checkLeaf,
  requireLeafPage,
  runLifecycle,
  settleReservation,
  settleReservations,
} from "./catalog-lifecycle.ts";
import type { MoveRun } from "./catalog-move.ts";
import {
  LISTING_FENCE,
  collectOffer,
  emptyDelegations,
  memberRows,
  receiveDelegation,
  type Delegations,
  type MemberRows,
} from "./member-listing.ts";
import { movePage, runMoveEffect } from "./catalog-move.ts";
import type { CatalogObject, CatalogSpaceEntry, Creation } from "./catalog-spaces.ts";
import type { ListingScope } from "./catalog-listing.ts";
import { TABLE_SLOT_PATH, tableSlot } from "./table-slots.ts";
import type { CatalogEntry, LifecycleSnapshot } from "./catalog.ts";
import type {
  CandidateSource,
  ListingPosition,
  ListOptions,
  D1Database,
  PageIndexMark,
  OwnedIndexItem,
  VerifySharedResult,
} from "./catalog-index.ts";
import type { OperationEntry } from "./operation-journal.ts";
import type { MovePageEffect, MovePageEvent } from "./move-page.ts";
import type { CountedPrefix } from "./catalog-counts.ts";
import type { SearchHit } from "./user-search-index.ts";

type Inspection = Awaited<ReturnType<typeof inspectOperation>>;
// A Catalog serializes creations. Until a starter's assets are confirmed,
// every attempt at a starter that stores assets reuses this unassigned Page
// ID. An uncertain R2 write therefore consumes neither a Page slot nor a
// second asset key after a reload.
const STARTER_STAGE = "host/starter-dashboard-stage";
/** Small, private per-account index. Document ownership stays in each Page DO. */
export class Catalog {
  declare counted?: ReturnType<typeof countedStorage<DurableObjectStorage>>;
  declare lifecycleReads?: Map<string, Promise<LifecycleSnapshot>>;
  declare backfill?: SearchBackfill;
  /** When a failed placement may be tried again (`place`), in ms. */
  declare placeAfter?: number;

  declare ctx: DurableObjectState;
  declare env: CatalogHostEnv;
  declare queue: ReturnType<typeof serialQueue>;
  declare scans: ReturnType<typeof locationScanMemo>;
  declare delegations: Delegations;
  declare projectReads: ReturnType<typeof projectReads>;
  declare searchEpoch?: string;
  declare searchPrincipal?: string;
  declare commentInboxMigrated?: boolean;
  declare alarms?: CatalogAlarm;
  /** Queue reads waiting for the next comment (inbox-wait.ts). */
  arrivals = new InboxArrivals();
  declare eventsHost?: EventsHost;

  constructor(ctx: DurableObjectState, env: CatalogHostEnv) {
    this.ctx = ctx;
    this.env = env;
    this.queue = serialQueue(ctx, "catalog-queue");
    /** The location scan, kept until a write changes a key it covers
     * (catalog-scan-memo.ts). Every write reaches it through `storage`. */
    this.scans = locationScanMemo();
    this.delegations = emptyDelegations();
    /** Project host answers for list_projects, kept for 30 seconds
     * (project-read-memo.ts). */
    this.projectReads = projectReads();
  }
  /** Storage that keeps the `page/` and `trash/` key counts (catalog.ts)
   * and reports every write to the scan memo. A settled write that touched
   * a `page/` or `shared/` key tells the search backfill, when this object
   * has one, that its entries changed (search-backfill.ts); a write never
   * creates the backfill, so with the search gate off nothing more runs. */
  get storage() {
    return (this.counted ??= countedStorage(this.ctx.storage, {
      ctx: this.ctx,
      onWrite: (keys) => {
        // Events uses the location stamp to fence both Page placement and
        // the Project's space/ record. Invalidate it from issue to settlement,
        // including while a reversible deletion hides or reopens a Project.
        const spaceWrite = keys !== ALL_KEYS && keys.some((key) => key.startsWith("space/"));
        const settled = this.scans.writing(spaceWrite ? ALL_KEYS : keys);
        if (keys !== ALL_KEYS)
          for (const key of keys)
            if (key.startsWith("host/deleted/"))
              this.events()?.pageGone(key.slice("host/deleted/".length), { deleted: true });
        const entries =
          keys === ALL_KEYS ||
          keys.some((key) => key.startsWith("page/") || key.startsWith("shared/"));
        if (!entries) return settled;
        return () => {
          settled();
          this.backfill?.changed();
        };
      },
    }));
  }
  async fetch(request: Request) {
    // catalog-lanes.ts says which requests skip the serial queue and why.
    const lane = catalogLane(request);
    if (lane === "delegation") {
      const answer = this.delegation(request);
      holdUntilSettled(this.ctx, answer);
      return answer;
    }
    if (lane === "location" || lane === "discovery") {
      const answer = lane === "location" ? this.location(request) : this.run(request);
      holdUntilSettled(this.ctx, answer);
      return answer;
    }
    // A gateway forward that asks for phase timings gets them back in an
    // internal header (server-timing.ts). `queue` is the wait for this
    // Catalog's serial queue; a `cards`, `search` or `inbox` request never
    // waits there and records no `queue` phase.
    const timing = request.headers.has(TIMING_REQUEST_HEADER) ? createTiming() : NO_TIMING;
    attachTiming(request, timing);
    let started;
    if (lane === "cards" || lane === "search" || lane === "inbox")
      started = this.run(request, { lane });
    else {
      const endQueue = timing.start("queue");
      started = this.queue(() => {
        endQueue();
        return this.run(request, undefined, secrets);
      });
      const secrets = prepareQueuedPagesSecrets(this.env);
    }
    // A request whose `run` returns `AfterQueue` finishes after the queue has
    // released it, and holds itself open until then (request-hold.ts). Every
    // lane here holds the request open until its answer settles.
    const answer = started
      .then((result) => (result instanceof AfterQueue ? result.finish() : result))
      .then((response) => withPhaseTimings(response, timing));
    holdUntilSettled(this.ctx, answer);
    return answer;
  }
  async delegation(request: Request) {
    try {
      if (request.headers.has("authorization") || request.headers.has("cookie"))
        throw new HttpError(403, "Host only");
      return receiveDelegation(this, await readJson(request));
    } catch (error) {
      return errorResponse(error, "member-listing");
    }
  }
  /**
   * Host-only location route: the gateway never forwards /internal/* paths.
   * It answers IDs only, for a Page's ancestors or a parent's children, and
   * its callers filter them with the caller's access. Host requests carry no
   * credential. A request that carries one answers only to this Catalog's
   * own account, like every other Catalog route.
   */
  async location(request: Request) {
    this.env = await withPagesSecrets(this.env);
    try {
      if (request.headers.has("authorization") || request.headers.has("cookie")) {
        const identity = await authenticate(request, this.env);
        if (this.ctx.id.name && this.ctx.id.name !== identity.principal)
          throw new HttpError(403, "Account access denied");
      }
      const query = catalogFields(await readJson(request));
      if (query?.confirm_scan !== undefined) {
        if (request.headers.has("authorization") || request.headers.has("cookie"))
          throw new HttpError(403, "Host only");
        const stamp = this.scans.stamp();
        return new Response(null, { status: stamp && stamp === query.confirm_scan ? 204 : 409 });
      }
      if (query?.creation_of !== undefined) {
        // A Page host checking a forwarded creation (Page
        // requireDelegatedCreation): the creator this Catalog reserved the
        // Page for, while the creation is still pending. Host only.
        if (request.headers.has("authorization") || request.headers.has("cookie"))
          throw new HttpError(403, "Host only");
        if (!validPageId(query.creation_of)) throw new HttpError(400, "Invalid creation_of");
        const entry = await this.storage.get<CatalogEntry>(`page/${query.creation_of}`);
        if (!entry?.pending || typeof entry.creator !== "string")
          throw new HttpError(404, "No pending creation");
        return json({
          page_id: entry.page_id,
          creator: entry.creator,
          owner_name: typeof entry.owner_name === "string" ? entry.owner_name : null,
        });
      }
      const {
        scan: { entries, contents },
        token,
      } = await this.scans.read(this.storage);
      const located = (body: unknown) => {
        const response = json(body);
        const stamp = this.scans.stamp(token);
        if (stamp) response.headers.set(LOCATION_SCAN_HEADER, stamp);
        return response;
      };
      const listing = async (spaceId: string | null, ids: string[]) => {
        if (
          !query.member_listing ||
          request.headers.has("authorization") ||
          request.headers.has("cookie")
        )
          return {};
        const snapshot = this.delegations;
        return memberRows(
          this.env,
          this.ctx.id.name,
          query.member_listing,
          spaceId,
          entries,
          ids,
          snapshot,
          () => Boolean(this.scans.stamp(token)) && snapshot.fence === this.delegations.fence,
        );
      };
      if (query?.project_content !== undefined) {
        if (request.headers.has("authorization") || request.headers.has("cookie"))
          throw spaceNotFound();
        requireSpaceIdArgument(query.project_content);
        const record = await this.storage.get<CatalogSpaceEntry>(`space/${query.project_content}`);
        const content = typeof query.page_id === "string" ? contents.get(query.page_id) : undefined;
        if (
          !record ||
          record.pending ||
          record.deletion ||
          record.space_id !== query.project_content ||
          record.document_id !== query.page_id ||
          content?.state !== "active" ||
          content.space_id !== query.project_content
        )
          throw spaceNotFound();
        await this.storage.sync();
        return json({ page_id: query.page_id });
      }
      if (query?.project_pages !== undefined) {
        const spaceId = requireSpaceIdArgument(query.project_pages);
        const pages = [...entries.values()]
          .filter(
            (entry) => entry.state === "active" && projectOf(entries, entry.page_id) === spaceId,
          )
          .map((entry) => ({ ...entry, space_id: spaceId }));
        const extra = await listing(
          spaceId,
          pages.map((entry) => entry.page_id),
        );
        // A restore hint on a broken chain is never proof of placement.
        return pages.every((entry) => deriveLocation(entries, entry.page_id).ok)
          ? located({ pages, ...extra })
          : json({ pages, ...extra });
      }
      if (query?.children_of !== undefined) {
        if (!validPageId(query.children_of)) throw new HttpError(400, "Invalid children_of");
        const children = childrenOf(entries, query.children_of);
        // A child can exceed the depth bound even if its parent resolves.
        const parent = deriveLocation(entries, query.children_of);
        const extra = await listing(parent.ok ? parent.space_id : null, children);
        if (!parent.ok || !children.every((id) => deriveLocation(entries, id).ok))
          return json({ children, ...extra });
        const response = located({ children, ...extra });
        response.headers.set(CHILD_PROJECT_HEADER, parent.space_id ?? "none");
        return response;
      }
      if (!validPageId(query?.page_id)) throw new HttpError(400, "Invalid page_id");
      const answer = locationAnswer(entries, query.page_id, contents);
      if (!answer) throw new HttpError(404, "Page not found");
      return located(answer);
    } catch (error) {
      return errorResponse(error, "catalog-location");
    }
  }
  /** One of PROJECT_CHANGES, run as its own route runs it. */
  async changeProject(
    request: Request,
    identity: AuthenticatedPagesIdentity,
    operation: string,
    args: CatalogObject,
    limit: number,
  ) {
    if (operation === "get_space") return await this.getSpace(request, args);
    if (operation === "manage_project_access") {
      const spaceId = requireSpaceIdArgument(args.space_id);
      return this.env.PROJECTS.getByName(spaceId).fetch(
        forwarded(request, "/internal/space/access", args),
      );
    }
    requireWrite(identity);
    if (operation === "create_space") return await this.createSpace(request, identity, args, limit);
    if (operation === "update_space") return await this.updateSpace(request, identity, args);
    return await this.deleteSpace(request, identity, args);
  }
  async countEntries(prefix: CountedPrefix) {
    return countCapacity(this.storage, prefix, { current: (pageId) => this.pageLifecycle(pageId) });
  }
  /** Room for one more entry under `prefix` within `limit`: `{ room, count }`.
   * `slotKey` names the caller's own reservation slot, which is counted (and
   * released when stale) first, as a full count would. */
  async capacity(prefix: CountedPrefix, limit: number, slotKey?: string) {
    return capacityFor(this.storage, prefix, limit, {
      slotKey,
      current: (pageId) => this.pageLifecycle(pageId),
    });
  }
  /** Refuse a new Page when the account is at its limit. */
  async requirePageRoom(limit: number) {
    const { room, count } = await this.capacity("page/", limit);
    if (!room) throw quotaError("page/", { limit, count });
  }
  /** Read a Page's current lifecycle state. The Catalog may call its Pages;
   * a Page never calls its owner's Catalog.
   */
  /**
   * Read a Page's lifecycle, waiting at most `ms`. Every Catalog request
   * shares one queue, so reads are shared and capped: a pass reuses the read
   * already in flight for the same Page, and no more than
   * `lifecycleBounds.concurrency` underlying reads run at once across passes.
   * A read counts against that cap until it settles, not when a caller stops
   * waiting. At the cap the call fails at once and the caller treats the Page
   * as unsettled.
   */
  async pageLifecycle(pageId: string, ms = lifecycleBounds.readMs) {
    this.lifecycleReads ??= new Map();
    let read = this.lifecycleReads.get(pageId);
    if (!read) {
      if (this.lifecycleReads.size >= lifecycleBounds.concurrency)
        throw Error("Page lifecycle reads are at capacity");
      read = this.readLifecycle(pageId);
      // Later passes reuse this read after its request stops waiting.
      holdUntilSettled(this.ctx, read);
      this.lifecycleReads.set(pageId, read);
      const reads = this.lifecycleReads;
      const clear = () => {
        if (reads.get(pageId) === read) reads.delete(pageId);
      };
      read.then(clear, clear);
    }
    return withTimeout(read, Math.max(1, ms), "Page lifecycle read timed out");
  }

  /**
   * One underlying lifecycle read, aborted after `lifecycleBounds.readMs`.
   * celld 0.6.3 honors an AbortSignal on a Durable Object stub fetch: the
   * call rejects and the Page sees its request signal abort. An abort after
   * the headers does not interrupt a body read, so the body is read through
   * a reader that the abort cancels.
   */
  async readLifecycle(pageId: string): Promise<LifecycleSnapshot> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error("Page lifecycle read timed out")),
      lifecycleBounds.readMs,
    );
    try {
      const response = await this.env.PAGES.getByName(pageId).fetch(
        new Request("https://pages.internal/internal/lifecycle-state"),
        { signal: controller.signal },
      );
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw Error(`Page lifecycle state unavailable: ${response.status}`);
      }
      const answer = await readResponseJson(response, controller.signal);
      if (
        !catalogObject(answer) ||
        typeof answer.state !== "string" ||
        (answer.revision !== undefined && typeof answer.revision !== "number")
      )
        throw new Error("Invalid Page lifecycle response");
      return {
        ...answer,
        state: answer.state,
        ...(typeof answer.revision === "number" && { revision: answer.revision }),
      };
    } finally {
      clearTimeout(timer);
    }
  }
  /** Tell a trashed Page that this account recorded its permanent deletion. */
  async notifyTombstone(pageId: string) {
    try {
      await this.env.PAGES.getByName(pageId).fetch(
        new Request("https://pages.internal/internal/tombstone", { method: "POST" }),
      );
    } catch (error) {
      logFailure(error, "catalog-tombstone");
    }
  }
  /**
   * The Catalog's location shape, brought up to date. Every queued write
   * runs this once its input is sound and before it reserves or writes
   * anything; a `migrated` record costs one read (location-shape.ts).
   */
  async locationShape() {
    return migrateLocationShape(this.storage);
  }
  /**
   * placeCatalog for the account's own request, whichever lane it came in: an
   * agent may only ever search. Placement writes `shared/` entries, so for
   * another lane it runs in the queue. That request waits briefly, never for a
   * busy queue; placement then finishes behind it. No host awaits a request
   * that gets here, so the wait can't close a loop.
   */
  async place(principal: string, lane: string) {
    const waiting = () => Date.now() < (this.placeAfter ?? 0);
    if (waiting() || (await catalogPlaced(this.env, this.storage))) return;
    const work = async () => {
      // One queued before the last attempt failed waits like any other.
      if (waiting()) return;
      if (!(await placeCatalog(this.env, this.storage, principal, this.ctx)))
        this.placeAfter = Date.now() + placementBounds.retryMs;
    };
    if (lane === "queued") return work();
    try {
      await withTimeout(this.queue(work), catalogIndexTimeouts.write);
    } catch (error) {
      logFailure(error, "catalog-placement");
    }
  }
  /** One Catalog request. `lane` is `cards`, `search` or `inbox` for a
   * request that runs outside the serial queue (catalog-lanes.ts); a
   * `cards` request may only name `page_cards`, a `search` one only
   * `search_pages` or a search route, and an `inbox` one is always an inbox
   * route. */
  async run(
    request: Request,
    { lane = "queued" } = {},
    secrets?: () => Promise<CatalogHostEnv>,
  ): Promise<Response | AfterQueue<Response>> {
    this.env = await (secrets?.() ?? withPagesSecrets(this.env));
    try {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/internal/space/access-changed") {
        if (request.headers.has("authorization") || request.headers.has("cookie"))
          throw new HttpError(403, "Host only");
        const value = catalogFields(await readJson(request));
        requireSpaceIdArgument(value.space_id);
        const { entries } = (await this.scans.read(this.storage)).scan;
        const pageIds = [];
        for (const [pageId, entry] of entries) {
          if (entry.state === "pending" || entry.state === "trashed") continue;
          const location = deriveLocation(entries, pageId);
          if (location.ok && location.space_id === value.space_id) pageIds.push(pageId);
        }
        const push = notifyPagesAccessChanged(this.env, pageIds);
        if (typeof this.ctx.waitUntil === "function") this.ctx.waitUntil(push);
        else void push;
        return json({ ok: true, notified: pageIds.length });
      }
      if (pathname === "/internal/page/access-changed") {
        if (request.headers.has("authorization") || request.headers.has("cookie"))
          throw new HttpError(403, "Host only");
        const value = catalogFields(await readJson(request));
        const pageId = requirePageIdArgument(value.page_id);
        const { entries } = (await this.scans.read(this.storage)).scan;
        const pageIds = subtreeOf(entries, pageId)
          .filter(
            ({ page_id }) =>
              page_id !== pageId &&
              entries.get(page_id)?.state !== "pending" &&
              entries.get(page_id)?.state !== "trashed",
          )
          .map(({ page_id }) => page_id);
        if (pageIds.length > 0) {
          const push = notifyPagesAccessChanged(this.env, pageIds);
          if (typeof this.ctx.waitUntil === "function") this.ctx.waitUntil(push);
          else void push;
        }
        return json({ ok: true, notified: pageIds.length });
      }
      if (pathname === "/internal/search-push" || pathname === "/internal/search-remove")
        return await this.searchWrite(request, pathname);
      if (
        pathname === "/internal/comment-inbox-push" ||
        pathname === "/internal/comment-inbox-remove"
      )
        return await this.commentInboxWrite(request, pathname);
      if (pathname === OPEN_CATALOG_PATH) {
        if (request.headers.has("authorization") || request.headers.has("cookie"))
          throw new HttpError(403, "Host only");
        const principal = this.ctx.id.name;
        if (principal) await prepareCatalog(this.env, this.ctx, this.storage, principal);
        return json({ ok: true });
      }
      if (pathname === "/internal/project-discovery") {
        if (request.headers.has("authorization") || request.headers.has("cookie"))
          throw new HttpError(403, "Host only");
        const value = catalogFields(await readJson(request));
        requireSpaceIdArgument(value.space_id);
        // A hint added or removed may change who reads the Project, so its
        // remembered answers go. An opened-hint refresh, which the Project
        // host sends on every organization-grant read, changes nothing.
        if (value.opened !== true || value.remove === true) this.projectReads.evict(value.space_id);
        // An opened hint (project-opened.ts) is written with storage
        // operations only: this route runs outside the queue, inside the
        // Project host's read, so it never awaits another host. A body that
        // also says `remove` drops the member hint in the same request, for a
        // member removed from a Project with an organization grant. The
        // opened hint goes first: a failure after it leaves the member hint,
        // which the list re-checks and the member reclaim drops, never
        // neither.
        if (value.opened === true) {
          if (typeof value.owner !== "string") throw new HttpError(400, "Missing Project owner");
          await recordOpenedProject(this.storage, {
            space_id: requireSpaceIdArgument(value.space_id),
            owner: value.owner,
          });
          if (value.remove === true)
            await this.storage.delete(`project-discovery/${value.space_id}`);
          return json({ ok: true });
        }
        if (value.remove === true) {
          await this.storage.delete(`project-discovery/${value.space_id}`);
          return json({ ok: true });
        }
        const known = await this.storage.get<{ space_id: string; owner: string }>(
          `project-discovery/${value.space_id}`,
        );
        if (
          !known &&
          (
            await this.storage.list<{ space_id: string; owner: string }>({
              prefix: "project-discovery/",
              limit: 500,
            })
          ).size >= 500
        ) {
          for (const [key, hint] of await this.storage.list<{ space_id: string; owner: string }>({
            prefix: "project-discovery/",
          })) {
            const response = await this.env.PROJECTS.getByName(hint.space_id).fetch(
              new Request("https://pages.internal/internal/space/policy", {
                method: "POST",
                body: JSON.stringify({ space_id: hint.space_id, owner: hint.owner }),
              }),
            );
            if (
              response.status === 404 ||
              (response.ok &&
                !["viewer", "commenter", "editor"].includes(
                  (await response.json()).acl?.members?.[this.ctx.id.name ?? ""]?.role,
                ))
            )
              await this.storage.delete(key);
          }
          if (
            (
              await this.storage.list<{ space_id: string; owner: string }>({
                prefix: "project-discovery/",
                limit: 500,
              })
            ).size >= 500
          )
            throw new HttpError(409, "This account already has 500 shared Projects");
        }
        await this.storage.put(`project-discovery/${value.space_id}`, {
          space_id: value.space_id,
          owner: value.owner,
        });
        return json({ ok: true });
      }
      if (pathname === "/internal/projection" || pathname === "/internal/content-activity") {
        // Reachable only through the host's CATALOGS namespace, never the gateway.
        const value = catalogFields(await readJson(request));
        if (!validPageId(value.page_id)) throw new HttpError(400, "Invalid page_id");
        // A content report never names a title. The projection route also
        // reads a title-less body as one: the first content-activity build's
        // Page hosts send their reports there.
        const contentOnly = pathname === "/internal/content-activity" || value.title === undefined;
        if (
          pathname === "/internal/content-activity" &&
          (value.title !== undefined || value.remove)
        )
          throw new HttpError(400, "A content report carries only page_id and content_updated_at");
        await this.locationShape();
        const key = `${value.shared ? "shared/" : "page/"}${value.page_id}`;
        const previous = await this.storage.get<CatalogEntry>(key);
        // The Page host's newest content time. It only moves forward, and
        // it never moves `updated_at`, which keeps its own meaning. A time
        // further ahead of this clock than nodes skew is dropped.
        const content = laterTime(
          previous?.content_updated_at,
          acceptedTime(value.content_updated_at),
        );
        const contentMoved = content !== null && content !== (previous?.content_updated_at ?? null);
        if (value.remove) await this.storage.delete(key);
        else if (contentOnly) {
          // A content-only report updates an entry that's already listed.
          if (previous && !previous.pending && contentMoved)
            await this.storage.put(key, { ...previous, content_updated_at: content });
        } else {
          const projectedTitle = catalogTitle(value.title);
          // A Project's content document projects its title into the Project
          // record, the owner's `space/` entry and the D1 space index.
          // `keep_time: true` marks an actual title observation (or its retry);
          // ACL fan-out reports omit `keep_time` with a fresh timestamp and must
          // not revert a newer `update_project` title.
          if (
            !value.shared &&
            value.keep_time === true &&
            previous &&
            !previous.pending &&
            typeof previous.project_content === "string" &&
            typeof value.observed_at === "string"
          )
            await this.projectSpaceTitle(
              previous.project_content,
              value.page_id,
              projectedTitle,
              value.observed_at,
            );
          if (
            value.keep_time === true &&
            previous &&
            !previous.pending &&
            previous.title === projectedTitle
          ) {
            // The host repeats an observation of the title this entry holds
            // (a restart, a retry): `updated_at` keeps its time.
            if (contentMoved)
              await this.storage.put(key, { ...previous, content_updated_at: content });
          } else if (
            !previous?.pending &&
            !(await this.storage.get(`host/deleted/${value.page_id}`)) &&
            // A projection observed before trashing must not relist the Page.
            (value.shared || !(await this.storage.get<CatalogEntry>(`trash/${value.page_id}`))) &&
            (!previous?.updated_at ||
              (typeof value.observed_at === "string" && previous.updated_at <= value.observed_at))
          ) {
            // A new entry D1 may not hold, such as a discovery whose host
            // report hasn't landed: the next listing settles its Page's mark.
            if (!previous) await markPagesForIndex(this.env, this.storage, [value.page_id]);
            await this.storage.put(key, {
              ...previous,
              page_id: value.page_id,
              title: projectedTitle,
              created_at: previous?.created_at ?? value.observed_at,
              updated_at: value.observed_at,
              ...(content && { content_updated_at: content }),
              shared: value.shared === true,
            });
          } else if (previous && !previous.pending && contentMoved)
            // An older title observation still carries a newer content time.
            await this.storage.put(key, { ...previous, content_updated_at: content });
        }
        // Only a Page this account owns. A Project's content document is not
        // a Page.
        if (contentMoved && !value.remove && !value.shared) {
          const entry = await this.storage.get<CatalogEntry>(key);
          if (entry && !entry.pending && typeof entry.project_content !== "string")
            await this.events()?.pageUpdated({
              pageId: value.page_id,
              title: entry.title ?? "",
              updatedAt: content,
            });
        }
        return json({ ok: true });
      }
      // A Project member's create_page, forwarded by the member's Catalog.
      // It runs as the member, so it comes before the own-account check.
      if (pathname === PROJECT_CREATE_PATH) return await this.projectCreate(request);
      // A live table's object takes or gives back one of this account's slots.
      if (pathname === TABLE_SLOT_PATH) {
        if (request.headers.has("authorization") || request.headers.has("cookie"))
          throw new HttpError(403, "Host only");
        const owner = this.ctx.id.name;
        if (!owner) throw new HttpError(400, "Unknown account");
        const answer = await tableSlot(this, owner, catalogFields(await readJson(request)));
        await this.storage.sync();
        return json(answer);
      }
      // The own-account routes, create_page included, write nothing before this.
      const identity = await beforeAnyChange(authenticate(request, this.env));
      if (this.ctx.id.name && this.ctx.id.name !== identity.principal)
        throw new HttpError(403, "Account access denied");
      // A Catalog that no sign-in has opened takes what was held for it now,
      // before it answers.
      await this.place(identity.principal, lane);
      const body = catalogFields(await readJson(request));
      // Only page_cards, search_pages and the comment inbox's operations
      // write no Catalog key, so only they may run outside the queue, each
      // in its own lane.
      if (lane === "cards" && body.operation !== "page_cards")
        throw new HttpError(400, "Only page_cards runs in the cards lane");
      if (lane === "search" && body.operation !== "search_pages")
        throw new HttpError(400, "Only search_pages runs in the search lane");
      if (
        lane === "inbox" &&
        !(
          typeof body.operation === "string" &&
          [...INBOX_OPERATIONS, ...EVENT_OPERATIONS].includes(body.operation)
        )
      )
        throw new HttpError(
          400,
          "Only the comment inbox's and MCP Events' operations run in the inbox lane",
        );
      if (new URL(request.url).pathname === "/internal/title") {
        if (
          !validPageId(body.page_id) ||
          typeof body.title !== "string" ||
          body.title.length > 500 ||
          typeof body.observed_at !== "string" ||
          !Number.isFinite(Date.parse(body.observed_at))
        )
          throw new HttpError(400, "Invalid title projection");
        await this.locationShape();
        await refreshCatalogTitle(this.storage, {
          page_id: body.page_id,
          title: body.title,
          observed_at: body.observed_at,
        });
        return json({ ok: true });
      }
      if (typeof body.operation !== "string") throw new HttpError(400, "Unknown catalog operation");
      const args = catalogFields(body.arguments ?? {});
      const limit = forwardedPageLimit(body.page_limit, this.env);
      if (body.operation === "list_pages") {
        // An editor's request cannot supply the owner's verified email.
        await this.rememberPageLimit(body.page_fallback_limit ?? body.page_limit);
        return await this.listPages(request, identity, args, limit);
      }
      if (body.operation === "page_cards") return await this.pageCards(request, identity, args);
      if (body.operation === "search_pages") return await this.searchPages(request, identity, args);
      if (INBOX_OPERATIONS.includes(body.operation))
        return await this.commentInboxCall(request, identity, body.operation, args);
      if (EVENT_OPERATIONS.includes(body.operation))
        return await this.eventsCall(request, identity, body.operation, args);
      if (body.operation === "list_spaces") {
        const epoch = catalogIndexEpoch(this.env);
        if (epoch && (await spaceIndexNeedsReconcile(this.storage, epoch).catch(() => true)))
          return await this.listSpaces(request, identity, args);
        // With nothing to repair it only reads, so it leaves the queue: Home
        // asks for its Pages at the same time.
        return new AfterQueue(async () => {
          try {
            return await this.listSpaces(request, identity, args, { repair: false });
          } catch (error) {
            return errorResponse(error, "catalog");
          }
        });
      }
      if (body.operation === "get_project_access") {
        const spaceId = requireSpaceIdArgument(args.space_id);
        return this.env.PROJECTS.getByName(spaceId).fetch(
          forwarded(request, "/internal/space/access", args),
        );
      }
      if (PROJECT_CHANGES.has(body.operation)) {
        // A change to a Project, or a read that can claim an invitation to
        // it, drops its remembered list_projects answers before and after.
        this.projectReads.evict(args.space_id);
        const response = await this.changeProject(request, identity, body.operation, args, limit);
        this.projectReads.evict(args.space_id ?? (await createdProjectId(response)));
        return response;
      }
      requireWrite(identity);
      if (body.operation === "move_page") return await this.movePage(identity, args);
      const operation = body.operation;
      const lifecycleOperation =
        operation === "delete_page" || operation === "restore_page" || operation === "purge_page"
          ? operation
          : undefined;
      const lifecycle = lifecycleOperation && lifecycleRoutes[lifecycleOperation];
      if (!["create_page", "register_page"].includes(body.operation) && !lifecycle)
        throw new HttpError(400, "Unknown catalog operation");
      // Reject deterministic input errors before reserving an intent or page.
      const registering = body.operation === "register_page";
      if (
        lifecycle &&
        args.expected_principal !== undefined &&
        args.expected_principal !== identity.principal
      )
        throw new HttpError(403, "Sign in with this Page's original account to change it");
      if (lifecycle) requirePageIdArgument(args.page_id);
      // A Project's content leaves Trash or storage only through
      // delete_project, which trashes and purges it itself.
      if (
        ["restore_page", "purge_page"].includes(body.operation) &&
        (await this.storage.get<CatalogEntry>(`page/${args.page_id}`))?.project_content
      )
        throw new HttpError(
          409,
          "This is a Project's content. It belongs to its Project and can't be restored or purged on its own; delete_project removes it",
          "project_content_protected",
        );
      if (body.operation === "purge_page") {
        if (args.action !== "preview" && args.action !== "confirm")
          throw new HttpError(400, "action must be preview or confirm");
        // A preview is an owner read of the trashed Page; it reserves nothing.
        if (args.action === "preview") {
          if (await this.storage.get(`host/deleted/${args.page_id}`)) {
            await this.storage.delete(`trash/${args.page_id}`);
            await this.notifyTombstone(requirePageIdArgument(args.page_id));
            throw new HttpError(404, "Page not found", "page_not_found");
          }
          return this.env.PAGES.getByName(requirePageIdArgument(args.page_id)).fetch(
            forwarded(request, lifecycleRoutes.purge_page, args),
          );
        }
        if (typeof args.preview_token !== "string")
          throw new HttpError(
            400,
            "Call purge_page with action preview, then confirm with its unchanged preview_token",
            "purge_preview_required",
          );
      }
      if (body.operation === "create_page") {
        validateCreateInput(args);
        if (
          args.starter !== undefined &&
          (!starterId(args.starter) ||
            args.project_id ||
            args.space_id ||
            args.parent_id ||
            args.title !== undefined ||
            args.markdown !== undefined)
        )
          throw new HttpError(
            400,
            "A starter creates a personal Page with its own title and content",
          );
      }
      if (registering) {
        if (args.starter !== undefined)
          throw new HttpError(400, "Only create_page accepts a starter", "invalid_arguments");
        requireRegistrationAccount(args, identity);
        // A retry of a registration this Catalog already recorded resends the
        // bytes the browser saved with the draft, which this build may no
        // longer accept fresh. Its receipt, or for a pending one the Page
        // host's record, answers it, so only a new request is validated.
        const recorded = await this.storage.get<OperationEntry>(
          await operationKey(args, identity, "catalog"),
        );
        const digest =
          recorded &&
          (await fingerprint(
            lifecycleOperation ? lifecycleFingerprint[lifecycleOperation] : operation,
            args,
            identity,
          ));
        if (recorded?.fingerprint !== digest || !digest) A.free(readRegistration(args).doc);
        // The browser knows its UUID before the Page host has an intent. A
        // successful deletion must also cancel retries of that local creation.
        if (await this.storage.get(`host/deleted/${args.page_id}`))
          throw new HttpError(409, "Page was deleted");
      }
      // Input is sound: this write runs the shape pass first.
      await this.locationShape();
      const key = await operationKey(args, identity, "catalog");
      const digest = await fingerprint(
        lifecycleOperation ? lifecycleFingerprint[lifecycleOperation] : operation,
        args,
        identity,
      );
      const inspected = await inspectOperation(this.storage, { key, digest });
      if (lifecycleOperation)
        return await this.runLifecycle(
          request,
          lifecycleOperation,
          { ...args, page_id: requirePageIdArgument(args.page_id) },
          {
            key,
            digest,
            inspected,
            limit,
            identity,
          },
        );
      // A placement in a Project another account owns goes to that owner's
      // Catalog; this Catalog keeps only the forwarding record.
      if (
        body.operation === "create_page" &&
        (inspected.entry ? !!inspected.entry.forward : await this.placedElsewhere(args))
      )
        return await this.forwardCreate(request, identity, args, { key, digest, inspected });
      let intent = inspected.entry;
      if (intent && !intent.pending) {
        // A previous attempt may have stored its receipt before sync failed.
        await this.storage.sync();
        const replay = json(intent.receipt);
        replay.headers.set(REPLAYED_RECEIPT_HEADER, "1");
        return replay;
      }
      // An id this starter set replaced names its successor.
      const starter = registering ? null : starterId(args.starter);
      if (!intent) {
        // A deployment's own Markdown stands in for the starter's text.
        const override = starter
          ? configuredStarterMarkdown(this.env as Record<string, unknown>, starter)
          : undefined;
        const parts = starter ? starterParts(starter, override) : null;
        if (
          starter &&
          parts &&
          (!configuredStarters(this.env.PAGES_STARTERS).includes(starter) ||
            (partsAssets(starterContent[starter], parts).length > 0 && !this.env.PAGES_ASSETS))
        )
          throw new HttpError(400, "This starter is unavailable");
        await this.requirePageRoom(limit);
        if (
          registering &&
          ((await this.storage.get<CatalogEntry>(`page/${args.page_id}`)) ||
            (await this.storage.get<CatalogEntry>(`trash/${args.page_id}`)))
        )
          throw new HttpError(
            409,
            "Page already has another creation request",
            "creation_conflict",
          );
        let templateBody: string | undefined;
        if (parts) {
          templateBody = starterLead(parts);
          validateCreateInput({ markdown: templateBody });
        }
        let pageId = registering ? requirePageIdArgument(args.page_id) : crypto.randomUUID();
        // A staged starter is written in several edits after its Page exists.
        const staged = !!parts && starterStaged(parts);
        let starterAssets: Record<string, string> | undefined;
        const assetNames = starter && parts ? partsAssets(starterContent[starter], parts) : [];
        if (assetNames.length && this.env.PAGES_ASSETS) {
          const reserved = await this.storage.get<string>(STARTER_STAGE);
          if (reserved) pageId = reserved;
          else await this.storage.put(STARTER_STAGE, pageId);
          starterAssets = await storeStarterAssets(this.env.PAGES_ASSETS, pageId, assetNames);
        }
        intent = {
          fingerprint: digest,
          pending: true,
          ...(starterAssets && { starterAssets }),
          ...(templateBody !== undefined && { templateBody }),
          ...(override !== undefined && { starterOverride: true }),
          pageId,
          createdAt: new Date().toISOString(),
        };
        const placement = staged
          ? undefined
          : await this.resolveLocation(request, registering ? {} : args);
        intent = await reserveOperation(this.storage, { key, entry: intent });
        if (!placement) {
          // A staged starter has no parent or Project. Its journal holds the ID,
          // assets and body until every document is ready. Only a published
          // copy gets a page/ key, which is what consumes the account's Page
          // quota.
          // Only a copy that stores assets took the reserved Page ID.
          await this.storage.put({
            [key]: intent,
            ...(starterAssets && { [STARTER_STAGE]: null }),
          });
        } else {
          const { location, rekeyed } = placement;
          await this.storage.put({
            ...(await rekeyedEntries(this.storage, rekeyed)),
            [key]: intent,
            [`page/${intent.pageId}`]: {
              page_id: intent.pageId,
              title: catalogTitle(args.title),
              created_at: intent.createdAt,
              updated_at: intent.createdAt,
              pending: true,
              ...location,
            },
          });
        }
      }
      if (!hasCreationId(intent)) throw new Error("Missing creation page ID");
      if (inspected.entry && starter && starterStaged(creationParts(starter, intent))) {
        // A staged starter resumes from its journal alone. A counted row left
        // under its Page ID is not its reservation.
        const pageKey = `page/${intent.pageId}`;
        const previous = await this.storage.get<CatalogEntry>(pageKey);
        if (previous?.pending) await this.storage.delete(pageKey);
        await this.requirePageRoom(limit);
      }
      return await this.completeCreation(request, {
        key,
        intent,
        args,
        registering,
        resumed: !!inspected.entry,
        owner: identity.principal,
      });
    } catch (error) {
      return errorResponse(error, "catalog");
    }
  }

  async completeCreation(
    request: Request,
    options: {
      key: string;
      intent: Creation;
      args: CatalogObject;
      registering?: boolean;
      resumed: boolean;
      owner: string;
    },
  ) {
    return completeCreation(this, request, options);
  }

  async rememberPageLimit(limit: unknown) {
    return rememberPageLimit(this, limit);
  }

  async placedElsewhere(args: CatalogObject) {
    return placedElsewhere(this, args);
  }

  async forwardCreate(
    request: Request,
    identity: AuthenticatedPagesIdentity,
    args: CatalogObject,
    options: { key: string; digest: string; inspected: Inspection },
  ) {
    return forwardCreate(this, request, identity, args, options);
  }

  async projectCreate(request: Request) {
    return projectCreate(this, request);
  }

  async resolveLocation(request: Request, args: CatalogObject) {
    return resolveLocation(this, request, args);
  }

  async runLifecycle(
    request: Request,
    operation: CatalogLifecycleOperation,
    args: CatalogObject & { page_id: string },
    options: {
      key: string;
      digest: string;
      inspected: Inspection;
      limit: number;
      identity: AuthenticatedPagesIdentity;
    },
  ) {
    return runLifecycle(this, request, operation, args, options);
  }

  async checkLeaf(pageId: string): Promise<LeafEvent> {
    return checkLeaf(this, pageId);
  }

  async requireLeafPage(pageId: string) {
    return requireLeafPage(this, pageId);
  }

  async settleReservations(pageIds: string[], deadline?: number) {
    return settleReservations(this, pageIds, deadline);
  }

  async settleReservation(pageId: string, deadline?: number) {
    return settleReservation(this, pageId, deadline);
  }

  async movePage(identity: AuthenticatedPagesIdentity, args: CatalogObject) {
    return movePage(this, identity, args);
  }

  async runMoveEffect(run: MoveRun, effect: MovePageEffect): Promise<MovePageEvent | undefined> {
    return runMoveEffect(this, run, effect);
  }

  async createSpace(
    request: Request,
    identity: AuthenticatedPagesIdentity,
    args: CatalogObject,
    limit: number,
  ) {
    return createSpace(this, request, identity, args, limit);
  }

  async updateSpace(request: Request, identity: AuthenticatedPagesIdentity, args: CatalogObject) {
    return updateSpace(this, request, identity, args);
  }

  async deleteSpace(request: Request, identity: AuthenticatedPagesIdentity, args: CatalogObject) {
    return deleteSpace(this, request, identity, args);
  }

  async projectSpaceTitle(
    spaceId: string,
    documentId: string,
    title: string,
    observedAt: string,
  ): Promise<void> {
    return projectSpaceTitle(this, spaceId, documentId, title, observedAt);
  }

  async getSpace(request: Request, args: CatalogObject) {
    return getSpace(this, request, args);
  }

  async listSpaces(
    request: Request,
    identity: AuthenticatedPagesIdentity,
    args: CatalogObject,
    options?: { repair?: boolean },
  ) {
    return listSpaces(this, request, identity, args, options);
  }

  /** Write owned entries' D1 rows (catalog-index.ts `indexOwnedEntries`)
   * after this request responds, and settle their Pages' `marks` once they
   * land. Started in the live request and held with waitUntil, so celld
   * runs its I/O to the end (request-hold.ts). A failed write leaves the
   * marks, which the next listing settles. */
  indexInBackground(principal: string, items: OwnedIndexItem[], marks: PageIndexMark[]) {
    if (!marks.length) return;
    const work = (async () => {
      try {
        if (!(await indexOwnedEntries(this.env, this.ctx, this.storage, principal, items))) return;
      } catch (error) {
        logFailure(error, "catalog-index-write");
        return;
      }
      for (const mark of marks) await settlePageMark(this.storage, mark, "indexed");
    })();
    holdUntilSettled(this.ctx, work);
  }

  /** The access step of page_cards (page-cards.ts): which of up to
   * PAGE_CARDS_MAX IDs the caller may read, each checked as list_pages
   * checks its row. Answers IDs only; the gateway reads the objects. It runs
   * outside the serial queue (catalog-lanes.ts), so it must stay read-only:
   * a refused shared entry is pruned by the next listing that meets it. */
  async pageCards(request: Request, identity: AuthenticatedPagesIdentity, args: CatalogObject) {
    const ids = parsePageCardIds(args.page_ids);
    const allowed = await timingFor(request).measure("cards", () =>
      allowedPageCards(ids, {
        storage: this.storage,
        verifyShared: (pageId) => this.verifyShared(request, pageId),
        map: boundedMap,
        checks: sharedCheckBounds.concurrency,
      }),
    );
    return json({ allowed, principal: identity.principal });
  }

  /** Ask the Page host, with the caller's own credentials, for one shared
   * title. A host that does not answer within the deadline counts as
   * unavailable, never as denied. Each check is one `verify` run. */
  async verifyShared(
    request: Request,
    pageId: string,
    listing?: ListingProject | "parent",
    memberRows?: MemberRows,
  ): Promise<VerifySharedResult & { overloaded?: boolean }> {
    const end = timingFor(request).start("verify");
    try {
      return await this.checkShared(request, pageId, listing, memberRows);
    } finally {
      end();
    }
  }
  async checkShared(
    request: Request,
    pageId: string,
    listing?: ListingProject | "parent",
    memberRows?: MemberRows,
  ): Promise<VerifySharedResult & { overloaded?: boolean }> {
    try {
      const check = forwarded(
        request,
        "/internal/catalog",
        listing && listing !== "parent" ? { page_id: pageId, project: listing } : {},
      );
      // forwarded copies neither these headers nor the client's request body.
      if (listing) check.headers.set(LISTING_HEADER, listing === "parent" ? "parent" : "candidate");
      if (memberRows) check.headers.set(LISTING_FENCE, memberRows.fence);
      const response = await withTimeout(
        this.env.PAGES.getByName(pageId).fetch(check),
        catalogIndexTimeouts.verify,
        "Shared Page check timed out",
      );
      if (response.ok) {
        const page = await response.json();
        if (memberRows && response.headers.get(LISTING_FENCE) === memberRows.fence)
          collectOffer(memberRows, pageId, page);
        return { status: "ok", page };
      }
      if ([403, 404].includes(response.status)) return { status: "denied" };
    } catch (error) {
      logFailure(error, "catalog-verify");
      // Cloudflare throws from the stub fetch of an overloaded object.
      if (catalogObject(error) && error.overloaded === true)
        return { status: "unavailable", overloaded: true };
    }
    return { status: "unavailable" };
  }

  /** This object's raw storage with the search index's schema current and
   * its rows brought under the gate's label, or null while the search gate
   * is off (search-gate.ts), when no SQL runs at all. Once per object life
   * and label: the schema migrates, and a label other than the stored one
   * marks every live row incomplete (adoptSearchEpoch), so the backfill
   * asks every Page's host again; a complete backfill then compares again.
   * Search SQL goes through `ctx.storage`, never the counted `storage`,
   * which keeps the Catalog's key counts. */
  searchIndexStorage() {
    const epoch = searchIndexEpoch(this.env);
    if (!epoch) return null;
    if (this.searchEpoch !== epoch) {
      migrateSearchIndex(this.ctx.storage);
      if (adoptSearchEpoch(this.ctx.storage, epoch)) this.backfill?.changed();
      this.searchEpoch = epoch;
    }
    return this.ctx.storage;
  }

  /** `/internal/search-push` and `/internal/search-remove` from a Page host
   * (search-catalog.ts). Unknown while the gate is off; host only. */
  async searchWrite(request: Request, pathname: string) {
    const storage = this.searchIndexStorage();
    if (!storage) throw new HttpError(404, "Not found");
    if (request.headers.has("authorization") || request.headers.has("cookie"))
      throw new HttpError(403, "Host only");
    const body = catalogFields(await readJson(request));
    return refusingSearch(() =>
      json(
        pathname === "/internal/search-push"
          ? applySearchPush(storage, body)
          : applySearchRemoval(storage, body),
      ),
    );
  }

  /** Remember this Catalog's principal in the search SQLite table so a cold
   * alarm wake (where `ctx.id.name` may be undefined on Cloudflare DOs) still
   * identifies itself to Page hosts during `/internal/search-sync`, without
   * writing any Catalog KV key. */
  rememberSearchPrincipal(storage: DurableObjectStorage, principal: string) {
    if (typeof principal !== "string" || !principal || this.searchPrincipal === principal) return;
    try {
      rememberSearchOwner(storage, principal);
      this.searchPrincipal = principal;
    } catch (error) {
      logFailure(error, "search-owner");
    }
  }

  /** Resolve this Catalog's principal for `/internal/search-sync`. Throws if
   * unknown rather than sending `{}` (which would make Page hosts answer
   * `recipient: false` and permanently settle or tombstone live Pages). */
  searchRecipientPrincipal(storage: DurableObjectStorage) {
    const known = this.ctx.id?.name ?? this.searchPrincipal ?? readSearchOwner(storage);
    if (typeof known !== "string" || !known)
      throw Error("Catalog principal unknown during search sync");
    this.searchPrincipal = known;
    return known;
  }

  /** This object's raw storage with the comment inbox's schema current
   * (user-comment-inbox.ts), or null while the comment inbox gate is off
   * (comment-inbox-gate.ts), when no inbox SQL runs. The schema migrates
   * once per object life. Inbox SQL goes through `ctx.storage`, never the
   * counted `storage`. */
  commentInboxStorage() {
    if (!commentInboxEnabled(this.env)) return null;
    if (!this.commentInboxMigrated) {
      migrateCommentInbox(this.ctx.storage);
      this.commentInboxMigrated = true;
    }
    return this.ctx.storage;
  }

  /** `/internal/comment-inbox-push` (`{ source, push }`) and
   * `/internal/comment-inbox-remove` (the removal) from a Page host
   * (comment-inbox-writer.ts). Host only. A malformed delivery is a 400
   * with the CommentInboxError's code.
   *
   * Unknown while the gate is off, with one exception: a purged Page's
   * removal is honored, so turning the inbox off never strands a deleted
   * Page's rows. An object with no inbox tables holds nothing and says so
   * without creating any. */
  async commentInboxWrite(request: Request, pathname: string) {
    const enabled = this.commentInboxStorage();
    const removing = pathname === "/internal/comment-inbox-remove";
    if (!enabled && !removing) throw new HttpError(404, "Not found");
    if (request.headers.has("authorization") || request.headers.has("cookie"))
      throw new HttpError(403, "Host only");
    const body = catalogFields(await readJson(request));
    if (!enabled) {
      if (body?.purged !== true) throw new HttpError(404, "Not found");
      if (!commentInboxExists(this.ctx.storage)) return json({ applied: true });
      migrateCommentInbox(this.ctx.storage);
    }
    const storage = this.ctx.storage;
    try {
      const result = removing
        ? applyInboxRemoval(storage, body)
        : applyInboxPush(storage, body?.push, { source: body?.source });
      if (result.applied) {
        this.arrivals.arrived();
        const events = this.events();
        if (removing && typeof body.page_id === "string")
          events?.pageGone(body.page_id, { deleted: false });
        else await events?.publish(COMMENT_CREATED);
      }
      return json(result);
    } catch (error) {
      if (error instanceof CommentInboxError)
        return Response.json({ error: error.message, code: error.code }, { status: 400 });
      throw error;
    }
  }

  /** `list_comment_inbox` and `mark_comment_inbox_read`
   * (comment-inbox-read.ts), in the `inbox` lane: they read and write the
   * inbox tables and no Catalog key. Unknown while the gate is off. */
  async commentInboxCall(
    request: Request,
    identity: AuthenticatedPagesIdentity,
    operation: string,
    args: CatalogObject,
  ) {
    try {
      const storage = this.commentInboxStorage();
      if (!storage) throw commentInboxUnavailable();
      const principal = identity.principal;
      if (operation === "mark_comment_inbox_read") {
        requireWrite(identity);
        // The account whose rows the browser read, when it names one.
        const { expected_principal: expected, ...mark } = args;
        if (expected !== undefined && expected !== principal) throw inboxOtherAccount();
        if (mark.page_id !== undefined) requirePageIdArgument(mark.page_id);
        return json(markInbox({ storage, principal, args: mark }));
      }
      const { wait_seconds: wait, ...listing } = args;
      // A named Page is one the caller can open, so nobody waits on a Page
      // that will never have a thread for them. A host that did not answer
      // refuses nothing: its rows still need their own confirmation.
      if (listing.page_id !== undefined) {
        const pageId = requirePageIdArgument(listing.page_id);
        if (
          !(await this.ownEntry(pageId)) &&
          (await this.confirmInboxPage(request, pageId)) === "denied"
        )
          throw new HttpError(404, "Page not found", "page_not_found");
      }
      const read = () =>
        readInbox({
          storage,
          principal,
          args: listing,
          confirm: (pageId) => this.confirmInboxPage(request, pageId),
          map: boundedMap,
          concurrency: sharedCheckBounds.concurrency,
        });
      const waitMs = inboxWaitMs(wait);
      const answer = await (waitMs
        ? this.arrivals.until(read, ({ threads, partial }) => threads.length > 0 || partial, waitMs)
        : read());
      return json({ ...answer, principal });
    } catch (error) {
      const refused = inboxRefusal(error);
      if (refused) return refused;
      throw error;
    }
  }

  /** This account's own entry for a document that takes comments: a Page, or
   * a Project's content. */
  async ownEntry(pageId: string) {
    const entry = await this.storage.get<CatalogEntry>(`page/${pageId}`);
    return entry && !entry.pending && !entry.reservation ? entry : undefined;
  }

  /** Whether the caller can open one Page, for the comment inbox
   * (comment-inbox-read.ts `confirm`): the Page host's check with the
   * caller's credentials finds the Page active with its documents opened
   * (`documents_unopened` absent), as a shared search hit needs
   * (confirmSearchHit). A Page in Trash is denied, as its rows are removed
   * from every inbox; so is one whose documents this build does not open,
   * since read_page serves none of it. */
  async confirmInboxPage(request: Request, pageId: string) {
    const check = await this.verifyShared(request, pageId);
    if (check.status === "unavailable") return "unavailable";
    return check.status === "ok" &&
      (!check.page?.state || check.page.state === "active") &&
      check.page?.documents_unopened !== true
      ? "ok"
      : "denied";
  }

  /** search_pages (search-catalog.ts), in the `search` lane: read-only for
   * Catalog keys. Each search notices the backfill (search-backfill.ts). */
  async searchPages(request: Request, identity: AuthenticatedPagesIdentity, args: CatalogObject) {
    return refusingSearch(async () => {
      const storage = this.searchIndexStorage();
      if (!storage) throw searchUnavailable();
      this.rememberSearchPrincipal(storage, identity.principal);
      const options = parseSearchArguments(args);
      const { entries } = (await this.scans.read(this.storage)).scan;
      let pageIds: string[];
      if (options.spaceId !== null) {
        requireSpaceIdArgument(options.spaceId);
        // Only a Project this account owns, as list_pages' owner path reads it.
        const space = await this.storage.get<CatalogSpaceEntry>(`space/${options.spaceId}`);
        if (!space || space.pending || space.deletion) throw searchScopeUnavailable();
        pageIds = projectPageIds(entries, options.spaceId);
      }
      const found = await timingFor(request).measure("search", () =>
        searchAccount({
          storage,
          query: options.query,
          limit: options.limit,
          sort: options.sort,
          source: options.source,
          pageIds,
          confirm: (hit) => this.confirmSearchHit(request, entries, hit),
          map: boundedMap,
          concurrency: sharedCheckBounds.concurrency,
        }),
      );
      // Once this object's backfill has nothing left to ask, a search no
      // longer lists the account's entries to compare them with the index,
      // until a write to its `page/` or `shared/` keys (`storage`) makes it
      // compare again.
      let pending = 0;
      if (this.searchBackfill.state.name !== "complete") {
        const status = backfillStatus(
          storage,
          await this.searchBackfillCandidates(entries),
          Date.now(),
        );
        await this.searchBackfill.notice(status);
        pending = status.pending;
      }
      return json({
        results: found.results,
        limit: options.limit,
        sort: options.sort,
        partial: found.partial,
        indexing: pending > 0 ? { pending } : null,
        principal: identity.principal,
      });
    });
  }

  /** Whether the caller may see one search candidate, with its title and
   * content time (search-catalog.ts searchAccount's `confirm`). An owned
   * hit needs this Catalog's own entry active in the location scan
   * `entries`, and takes its title and content time from that entry; it
   * wakes no Page object. So an owned Page whose documents this build does
   * not open still shows its snippet to its owner, and opening it shows the
   * refusal. A shared hit needs the Page host's check with the caller's
   * credentials to find the Page active with its documents opened
   * (`documents_unopened` absent), so no snippet shows for a shared Page
   * whose body read_page refuses. Its title and content time come from that
   * check, never from the index row, as a listing's do. */
  async confirmSearchHit(
    request: Request,
    entries: Map<string, LocationEntry>,
    hit: SearchHit,
  ): Promise<import("./search-catalog.ts").SearchConfirmResult> {
    if (hit.source === "owned") {
      if (entries.get(hit.page_id)?.state !== "active") return { status: "denied" };
      const entry = await this.storage.get<CatalogEntry>(`page/${hit.page_id}`);
      if (!entry || entry.pending || entry.reservation) return { status: "denied" };
      return {
        status: "ok",
        title: entry.title ?? hit.title,
        contentUpdatedAt: validTime(entry.content_updated_at)
          ? entry.content_updated_at
          : hit.content_updated_at,
      };
    }
    if (hit.source !== "shared") return { status: "denied" };
    const check = await this.verifyShared(request, hit.page_id);
    if (check.status === "unavailable") return { status: "unavailable" };
    if (
      check.status !== "ok" ||
      (check.page?.state && check.page.state !== "active") ||
      check.page?.documents_unopened === true
    )
      return { status: "denied" };
    return {
      status: "ok",
      title: typeof check.page.title === "string" ? check.page.title : hit.title,
      contentUpdatedAt: validTime(check.page.content_updated_at)
        ? check.page.content_updated_at
        : null,
    };
  }

  /** The Pages the backfill keeps in this account's index, as `[{ pageId,
   * contentMs }]`: its active owned Pages from the location scan `entries`,
   * then its `shared/` entries, each with the content time its entry holds
   * in ms (null without one). The location scan carries no content time, so
   * this lists every `page/` record as well: one more read of the owned
   * entries per comparison, the size of the scan itself. A comparison runs
   * per search only until the backfill is complete, and once per pass. */
  async searchBackfillCandidates(entries: Map<string, LocationEntry>) {
    const contentMs = (entry: CatalogEntry | undefined) =>
      validTime(entry?.content_updated_at) ? Date.parse(entry.content_updated_at) : null;
    const owned = await listAll<CatalogEntry>(this.storage, "page/");
    const shared = [...(await listAll<CatalogEntry>(this.storage, "shared/")).values()]
      .filter((entry) => validPageId(entry?.page_id) && !entries.has(entry.page_id))
      .map((entry) => ({ pageId: entry.page_id, contentMs: contentMs(entry) }));
    return [
      ...activePageIds(entries).map((pageId) => ({
        pageId,
        contentMs: contentMs(owned.get(`page/${pageId}`)),
      })),
      ...shared,
    ];
  }

  /** The search index backfill (search-backfill.ts), one per object life. */
  get searchBackfill() {
    return (this.backfill ??= new SearchBackfill({
      pass: async () => {
        const storage = this.searchIndexStorage();
        if (!storage) return { remaining: 0, retryAt: null };
        const { entries } = (await this.scans.read(this.storage)).scan;
        // Resolve recipient once per pass before asking any Page host so a
        // cold alarm with no known principal backs off the pass as a whole
        // without incrementing per-Page backoff attempts.
        const recipient = this.searchRecipientPrincipal(storage);
        return backfillPass({
          storage,
          candidates: await this.searchBackfillCandidates(entries),
          ask: (pageId) => this.askSearchSync(pageId, recipient),
          isListed: async (pageId) => {
            // Active owned Pages live under `page/<id>` (trashed live under
            // `trash/<id>`); match `locationScan` (catalog-location.ts) and
            // exclude reservations, pending creates, and Project content docs.
            const owned = await this.storage.get<CatalogEntry>(`page/${pageId}`);
            if (
              owned?.page_id &&
              !owned.reservation &&
              !owned.pending &&
              typeof owned.project_content !== "string"
            )
              return true;
            return Boolean(await this.storage.get<CatalogEntry>(`shared/${pageId}`));
          },
        });
      },
      arm: (at) => this.alarmClock.want("search", at),
      onError: (error) => logFailure(error, "search-backfill"),
    }));
  }

  /** Ask a Page host to bring its readers' indexes up to date
   * (`/internal/search-sync`), naming this Catalog's principal as the
   * `recipient` to push to whatever the host's record says, waiting at most
   * searchBackfillBounds.timeoutMs for the answer, `{ outcome, recipient,
   * state }`. Rejects when the host does not answer with a 2xx. */
  async askSearchSync(pageId: string, recipient: string) {
    return await withTimeout(
      (async () => {
        const response = await this.env.PAGES.getByName(pageId).fetch(
          new Request("https://pages.internal/internal/search-sync", {
            method: "POST",
            body: JSON.stringify({ recipient }),
          }),
        );
        if (!response.ok) {
          await response.body?.cancel();
          throw Error(`Search sync failed with ${response.status}`);
        }
        return await response.json();
      })(),
      searchBackfillBounds.timeoutMs,
      "Search sync timed out",
    );
  }

  /** This object's one alarm, shared by the search backfill and MCP Events
   * (catalog-alarm.ts). */
  get alarmClock() {
    return (this.alarms ??= new CatalogAlarm(this.ctx.storage as unknown as AlarmStorage));
  }

  /** The Durable Object alarm. A job whose gate is off does nothing. */
  async alarm() {
    if (!searchIndexEnabled(this.env) && !this.events()) return;
    // A cold wake has no request that loaded the deployment's secrets. Without
    // them the grant check fails and events wait; the backfill needs none.
    try {
      this.env = await withPagesSecrets(this.env);
    } catch (error) {
      logFailure(error, "catalog-alarm");
    }
    await this.alarmClock.ring(
      async (job) => {
        if (job === "events") await this.events()?.deliver();
        else if (searchIndexEnabled(this.env)) await this.searchBackfill.alarm();
      },
      (error, job) => logFailure(error, `catalog-alarm-${job}`),
    );
  }

  /** MCP Events for this account (mcp-events.ts). A Project deletion must
   * clean up existing subscriptions even with the gate off. No table is
   * created until the account polls or subscribes. */
  events({ cleanup = false } = {}): EventsHost | null {
    if ((!cleanup && !mcpEventsEnabled(this.env)) || !this.ctx.storage.sql) return null;
    return (this.eventsHost ??= new EventsHost({
      storage: this.ctx.storage,
      env: this.env,
      origin: () => pagesPublicOrigin(this.env as { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: string }),
      arm: (at) => this.alarmClock.want("events", at),
      grantActive: (grantId) => oauthGrantActive(this.env, grantId),
      projectPages: async (projectId) => {
        // Take the token before reading space/ so it covers that read too.
        const { scan, token } = await this.scans.read(this.storage);
        const record = await this.storage.get<CatalogSpaceEntry>(`space/${projectId}`);
        if (!record || record.pending || record.deletion || record.space_id !== projectId)
          return null;
        const { entries } = scan;
        const pages = new Set<string>();
        if (typeof record.document_id === "string") pages.add(record.document_id);
        for (const entry of entries.values()) {
          if (entry.state === "active" && projectOf(entries, entry.page_id) === projectId)
            pages.add(entry.page_id);
        }
        return { pages, current: () => Boolean(this.scans.stamp(token)) };
      },
      send: sendWebhook,
      onError: (error) => logFailure(error, "mcp-events"),
    }));
  }

  /** `events/poll`, `events/subscribe` and `events/unsubscribe`, as mcp.ts
   * sends them: `{ dialect, params }`. */
  async eventsCall(
    request: Request,
    identity: AuthenticatedPagesIdentity,
    operation: string,
    args: CatalogObject,
  ) {
    const events = this.events();
    if (!events) throw new HttpError(404, "Not found");
    const caller = {
      principal: identity.principal,
      grantId: identity.grantId ?? null,
      beta: args.dialect === "beta",
      owns: async (pageId: string, name: EventName) => {
        const entry = await this.ownEntry(pageId);
        // A Project's content document takes comments but is not a Page.
        return !!entry && (name === COMMENT_CREATED || typeof entry.project_content !== "string");
      },
      confirm: (pageId: string) => this.confirmInboxPage(request, pageId),
    };
    try {
      if (operation === "poll_events") return json(await events.poll(caller, args.params));
      if (operation === "subscribe_events")
        return json(await events.subscribe(caller, args.params));
      return json(await events.unsubscribe(caller, args.params));
    } catch (error) {
      if (error instanceof EventsRefusal) return refusalResponse(error);
      throw error;
    }
  }

  /** Queue `work` for when the running request has answered. It holds the
   * object open, so a context that can't be held, as unit tests build, runs
   * nothing. */
  afterAnswer(work: () => Promise<void>) {
    if (typeof this.ctx.waitUntil !== "function") return;
    this.queue(work).catch((error) => logFailure(error, "catalog-queue"));
  }

  async listPages(
    request: Request,
    identity: AuthenticatedPagesIdentity,
    args: CatalogObject,
    limit: number,
  ) {
    return listPages(this, request, identity, args, limit);
  }

  async scanCandidates(
    request: Request,
    identity: AuthenticatedPagesIdentity,
    source: CandidateSource,
    options: ListOptions,
    scope: ListingScope,
    after: ListingPosition | null,
    db: D1Database | null,
  ) {
    return scanCandidates(this, request, identity, source, options, scope, after, db);
  }
}
