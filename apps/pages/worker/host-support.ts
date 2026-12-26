import { isMap } from "../model/view-record.ts";
import { socketPair, socketUpgrade } from "./socket-upgrade.ts";
import * as A from "@automerge/automerge";
import { orderedBlockIds } from "../model/page.ts";
import { schemaUnsupported } from "../model/schema-features.ts";
import {
  MEMBER_TYPES,
  formatPairs,
  missingFormats,
  recordDocumentFormats,
  recordFormatsWritten,
} from "../model/document-types.ts";
import { nodeAddresses } from "../model/addresses.ts";
import { HttpError, logFailure } from "./auth.ts";
import { SOURCES_MODULE } from "./document-modules.ts";
import {
  ADMISSION_CODES,
  ADMISSION_REASONS,
  admissionCloseCode,
  admissionCode,
  logAdmissionDenied,
  withAdmissionReason,
} from "./admission-reasons.ts";
import { requireHeads } from "./mutations.ts";
import { openedAudienceKey } from "./organization-access.ts";
import { pageAccess } from "./access.ts";
import { catalogTitle } from "./catalog.ts";
import { replies } from "./operation-intent.ts";
import { searchIndexEnabled } from "./search-gate.ts";
import { commentInboxEnabled } from "./comment-inbox-gate.ts";
import { PHASE_TIMING_HEADER } from "./server-timing.ts";
import { pageTagsDatabase as openPageTags } from "./page-tags-store.ts";
import { catalogIndexEpoch, indexedState } from "./catalog-index.ts";
import { requireStoredDatasetAsset, requireStoredImageAsset } from "./image-assets.ts";
import { searchRefusal } from "./search-catalog.ts";
import { overloadRetryAfterMs } from "./host-busy.ts";
import { creationIntentConflict } from "./page-lifecycle.ts";

// The host check for each stored asset kind a node can name
// (INSERT_OPERATIONS in model/node-registry.ts).
export const ASSET_CHECKS = Object.freeze({
  image: requireStoredImageAsset,
  dataset: requireStoredDatasetAsset,
});
/** Catalog operations that change a Project or who reads it: get_space can
 * claim an invitation. Each drops the Project's remembered list_projects
 * answers (project-read-memo.ts). */
export const PROJECT_CHANGES = new Set([
  "get_space",
  "manage_project_access",
  "create_space",
  "update_space",
  "delete_project",
]);
/** The Project a create_space answer names, or undefined. Reads a copy. */
export async function createdProjectId(response: unknown) {
  if (!(response instanceof Response) || !response.ok) return undefined;
  try {
    const body: unknown = await response.clone().json();
    return isMap(body) && typeof body.space_id === "string" ? body.space_id : undefined;
  } catch {
    return undefined;
  }
}
/** The fallback limit from the owner's last listing (rememberPageLimit). */
export const PAGE_LIMIT_KEY = "host/page-limit";
/** The Page route that reports a Project content document's heads and
 * discussion to its owner's Catalog for delete_project. */
export const CONTENT_IMPACT_PATH = "/internal/content-impact";
/** Throw when a host answered with a server error: the step's outcome is
 * open, and the retry repeats it. */
export async function requireAnswer(response: Response) {
  if (response.status < 500) return;
  await response.body?.cancel();
  throw new HttpError(503, "Project deletion is temporarily unavailable; retry the same request");
}
/** A host's refusal as an error to throw. A server error leaves the outcome
 * open and says to retry. */
export async function refusalOf(response: Response) {
  await requireAnswer(response);
  const body: unknown = await response.json().catch(() => undefined);
  return new HttpError(
    response.status,
    isMap(body) && typeof body.error === "string" ? body.error : "Project deletion was refused",
    isMap(body) && typeof body.code === "string" ? body.code : undefined,
  );
}
/** Where a pending Trash or restore keeps its destination slot. */
export const slotPrefix = { delete_page: "trash/", restore_page: "page/" };
/** delete_page moves a Page to Trash. Its journal fingerprint uses a distinct
 * name so a build that predates Trash cannot replay the receipt as a
 * permanent deletion: it reports an nonce conflict instead.
 */
export const lifecycleFingerprint = {
  delete_page: "trash_page",
  restore_page: "restore_page",
  purge_page: "purge_page",
};
/** A listing that met a shared Page (or its owner's Catalog) that did not
 * answer. A listing is a read, so it is retryable; an overloaded host asks
 * for the longer, jittered wait page_busy uses. */
export const sharedPagesUnavailable = ({ overloaded = false } = {}) =>
  Object.assign(
    new HttpError(
      503,
      "Shared Pages are temporarily unavailable: a shared Page or its owner's Catalog did not answer. Retry the listing after retry_after_ms, backing off exponentially if it repeats.",
      "shared_page_unavailable",
    ),
    { retryAfterMs: overloaded ? overloadRetryAfterMs() : 1000 },
  );
/** A tag filter or a tag write needs D1: the `page_tags` table is the only
 * record of tags (no Durable Object, Catalog entry or Page record holds a
 * copy), so a listing never falls back to the Catalog entries for one. Coded
 * server failures are retryable. */
export const tagsUnavailable = () =>
  new HttpError(
    503,
    "Page tags are temporarily unavailable: the tag database did not answer. Retry the request.",
    "tags_unavailable",
  );
/** The D1 binding for a request that needs tags, or `tags_unavailable`. D1 is
 * reached through the catalog index's binding and its `PAGES_CATALOG_INDEX`
 * gate; that makes the database available to tags, not an index of them. The
 * tag table's own schema is brought current here (page-tags-store.ts). */
export async function pageTagsDatabase(
  env: Parameters<typeof openPageTags>[0] & NonNullable<Parameters<typeof catalogIndexEpoch>[0]>,
  ctx?: Parameters<typeof openPageTags>[1],
) {
  if (!catalogIndexEpoch(env)) throw tagsUnavailable();
  try {
    return await openPageTags(env, ctx);
  } catch (error) {
    logFailure(error, "page-tags");
    throw tagsUnavailable();
  }
}
/** The error an abandoned object refuses with when its reset gave no reason. */
export const abandonedError = () => Object.assign(Error("Page object was reset"), { status: 503 });
/** Viewer builds that speak plain Automerge sync send `sync=automerge` on
 * the socket. An older build is refused an `automerge` Page's socket as
 * schema_unsupported, which it shows as "Reload to update". Discovery stays
 * open to every reader: scripts use it as an access probe. */
export function requirePlainSyncClient(request: Request) {
  if (new URL(request.url).searchParams.get("sync") === "automerge") return;
  throw withAdmissionReason(schemaUnsupported(["automerge-sync"]), "schema_unsupported");
}

/** A socket's client declares the document formats it reads as `formats`;
 * `record` is the formats the Page's host record names. Every member type
 * the record names is required of every socket, including a comments
 * document the Page gains while the socket is open. A client that lacks one
 * is refused as schema_unsupported, which its viewer shows as "Reload to
 * update". A type a Page may hold beside them, such as `pages.sources`, is
 * not required: a socket that doesn't declare it opens the Page and its
 * comments, and is not served that document (plain-sync.ts). `required`
 * narrows the member types for a socket that is never served the others. */
export function requireReadableDocuments(
  declared: Parameters<typeof missingFormats>[0],
  record: Parameters<typeof formatPairs>[0],
  required: readonly string[] = MEMBER_TYPES,
) {
  const members = formatPairs(record).filter(({ type }) => required.includes(type));
  if (!missingFormats(declared, members).length) return;
  throw withAdmissionReason(schemaUnsupported(["document-formats"]), "schema_unsupported");
}

/** Whether a Page's host record names its sources document: the record
 * names `pages.sources` once the host created it (sources-lifecycle.ts). */
export const recordNamesSources = (
  record: Parameters<typeof recordDocumentFormats>[0] | undefined | null,
) => Object.hasOwn(recordDocumentFormats(record ?? {}) ?? {}, SOURCES_MODULE.type);

/** A sources document refusal (model/sources-doc.ts) as the agent edge
 * answers it, with its source_id and current source_revision. */
export const sourceRefusal = (error: unknown) => documentRefusal(error, "invalid_source");
/** A view refusal at the agent edge carries its view id and current revision. */
export const viewRefusal = (error: unknown) => documentRefusal(error, "invalid_view");

function documentRefusal(error: unknown, fallback: string) {
  const fields = isMap(error) ? error : {};
  return Object.assign(
    new HttpError(
      typeof fields.status === "number" ? fields.status : 400,
      typeof fields.message === "string" ? fields.message : String(error),
      typeof fields.code === "string" ? fields.code : fallback,
    ),
    fields.details ? { details: fields.details } : {},
  );
}

/** The Page host's list of its views: one key per view whose document the
 * host created, `host/view/<view_id>` → `{ format }`. Normative: written in
 * the same put as the record step of the view's lifecycle
 * (view-lifecycle.ts), read at boot, for /api/connect, the view cap and
 * purge, so the host never reads the Page body to find its views. */
export const VIEW_KEY_PREFIX = "host/view/";
export const viewKey = (viewId: string) => `${VIEW_KEY_PREFIX}${viewId}`;

/** Page host keys that list the Page's live tables, one per table the host
 * created, `host/table/<table_id>` → `{ format }`. Normative, as the view
 * keys are: written by the table's record step (page-tables.ts), read at
 * boot, for the table cap and for purge. */
export const TABLE_KEY_PREFIX = "host/table/";
export const tableKey = (tableId: string) => `${TABLE_KEY_PREFIX}${tableId}`;

/** Page host routes a record in a format this build doesn't write still
 * answers once the caller may read it: the shared-Page check and sharing
 * read the record alone, and the socket refuses in connect(). Trash,
 * restore and permanent deletion run before that check. */
export const RECORD_ROUTES = Object.freeze(["/internal/catalog", "/internal/access", "/api/sync"]);

/** One structured line when the comments document's per-author check
 * refuses a comment change: the Page, the rule it broke, never content. */
export function logCommentRefused(pageId: string | null | undefined, reason: unknown) {
  console.error(
    JSON.stringify({
      service: "nteract-pages-native",
      event: "page.comment_change_refused",
      page_id: pageId,
      code: isMap(reason) ? reason.code : undefined,
      timestamp: new Date().toISOString(),
    }),
  );
}
/** Complete the upgrade and close at once with the refusal's admission code.
 * A browser reads a refused HTTP upgrade only as close 1006, which its
 * reconnect treats as transient; the close code lets it count the refusal. */
export function refuseSocket(
  error: unknown,
  identity: import("./admission-reasons.ts").AdmissionLogOptions["identity"],
) {
  logAdmissionDenied(error, { stage: "page", identity });
  const pair = socketPair();
  const socket = pair[1];
  socket.accept();
  socket.close(admissionCloseCode(error), admissionCode(error));
  return socketUpgrade(pair[0]);
}
/** The most children of a shared parent one listing request checks. Each is
 * a Page host read made while the caller's Catalog queue waits, so this stays
 * fixed whatever the owner's Page limit is; a cursor reaches the rest. */
export const sharedChildBounds = { scan: 100 };
/** Shared-Page checks one listing runs at once, each to a different Page
 * host. The caller's Catalog queue waits on the whole listing, so its checks
 * overlap; this bounds how many requests one Catalog has out at a time. */
export const sharedCheckBounds = { concurrency: 16 };
/** How many Project hosts one Project listing reads at once. Each read is a
 * request to a different object, and a cold one takes about a second. */
export const projectReadBounds = { concurrency: 6 };
/** How long a Page host waits on one card object read or write. */
export const PAGE_CARD_STORE_TIMEOUT_MS = 10_000;
/** How long a deletion waits on the card object's delete. */
export const PAGE_CARD_DELETE_TIMEOUT_MS = 2_000;
/** How long a permanent deletion waits for its uploaded assets to go. */
export const ASSET_DELETE_TIMEOUT_MS = 10_000;
/** How long a read waits on a dataset summary or inline source text before leaving it out. */
export const DATASET_SUMMARY_TIMEOUT_MS = 5_000;
/** Longest valid UTF-8 prefix of `bytes` within `limit` bytes (never cuts
 * through a multi-byte sequence, including when `bytes` itself was already
 * sliced to `limit` bytes). */
export function utf8Prefix(bytes: Uint8Array, limit: number): Uint8Array {
  let end = Math.min(bytes.byteLength, Math.max(0, Math.trunc(limit)));
  let start = end;
  while (start > 0 && start > end - 4 && (bytes[start - 1] & 0xc0) === 0x80) start--;
  if (start > 0 && start > end - 4) {
    const lead = bytes[start - 1];
    const needed = lead < 0x80 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : 4;
    if (end - (start - 1) < needed) end = start - 1;
  }
  return bytes.subarray(0, end);
}
/** Budgets for reading Page lifecycles while the Catalog queue waits. */
export const lifecycleBounds = { readMs: 2000, passMs: 5000, concurrency: 4 };
export const lifecycleUnsettled = () =>
  new HttpError(
    replies.unsettled.status,
    replies.unsettled.body.error,
    replies.unsettled.body.code,
  );
export const hasChildren = () =>
  new HttpError(
    409,
    "This Page has sub-pages. Trash its sub-pages first; subtree Trash is not available yet.",
    "page_has_children",
  );
/** The reply for a leaf guard that refused a Trash, or undefined for any
 * other failure. */
export const leafRefusalOf = (error: unknown) =>
  isMap(error) &&
  typeof error.status === "number" &&
  typeof error.message === "string" &&
  (error.code === "page_has_children" || error.code === "project_content_protected")
    ? { status: error.status, body: { error: error.message, code: error.code } }
    : undefined;
/** A Project content document's Catalog marker. It has no location: it is
 * not a Page in the tree (catalog-location.ts). */
export const contentMarker = <T>(spaceId: T) => ({ project_content: spaceId });
/** The index epoch and lifecycle revision whose Trash retirement D1 acknowledged.
 * The Page host's durable trashed record still owes retirement for any other pair. */
export const TRASH_INDEX_REVISION = "host/index/trashed-revision";
export const INDEX_REPORT_PENDING = "host/index/report-pending";
/** `{ title, observed_at, keep }`: the title this Page host last projected to
 * the Catalogs and the index, when it first observed it, and whether writers
 * holding that title keep their own time (`title-projection.ts`). */
export const TITLE_PROJECTION_KEY = "host/title-projection";
/** Normative in the Page Durable Object: `{ epoch, revision }` for `PageActivity`
 * so hibernated tabs keep one activity epoch and strictly advancing revisions
 * across DO eviction. Deleted in `forgetContent()`. */
export const ACTIVITY_EPOCH_KEY = "host/activity-epoch";
/** `true` while a projection of the title to the owner's and members'
 * Catalogs hasn't been seen to land everywhere. Written before the title it
 * sends is stored, removed once every Catalog took it. A check from the host
 * record boots while it is set, so the loaded host's first check sends the
 * title again (`cacheTitle`). */
export const PROJECTION_PENDING = "host/title-projection/pending";
/** Lifecycle receipts kept per Page for retries; older ones are pruned. */
export const LIFECYCLE_RECEIPT_LIMIT = 256;
export const lifecycleReceiptKey = (operationKey: string) =>
  `host/lifecycle/${operationKey.slice("host/operation/".length)}`;
/** One structured line when a creation intent disagrees with the installed
 * record. The installed record wins; DEPLOYMENT.md describes the audit. It
 * names the fields that differ, never their values. */
export function logCreationIntentConflict(
  intent: Parameters<typeof creationIntentConflict>[0],
  installed: NonNullable<Parameters<typeof creationIntentConflict>[1]>,
) {
  const fields = creationIntentConflict(intent, installed);
  if (!fields.length) return;
  console.warn(
    JSON.stringify({
      service: "nteract-pages-native",
      event: "page.creation_intent_conflict",
      page_id: installed.pageId,
      fields,
      timestamp: new Date().toISOString(),
    }),
  );
}
/** One structured line when a listing finds a Catalog's stored Page counts
 * wrong and rewrites them. Expected after a rollback build wrote Catalog
 * entries; anything else points at a write path that skips countedStorage. */
export function logCountRepair(counts: import("./catalog-counts.ts").CatalogCounts) {
  console.warn(
    JSON.stringify({
      service: "nteract-pages-native",
      event: "catalog.count_repaired",
      active: counts["page/"],
      trash: counts["trash/"],
      timestamp: new Date().toISOString(),
    }),
  );
}
/** Journal operation names for the Catalog's lifecycle routes. */
export const LIFECYCLE_OPERATIONS = {
  trash: "trash_page",
  restore: "restore_page",
  purge: "purge_page",
};
/** A trash's base heads as requireHeads judges them, or `absent` when the
 * request named none. The lifecycle machine decides what absence means. */
export function headsCheck(doc: A.Doc<unknown>, heads: unknown) {
  if (heads === undefined) return "absent";
  try {
    requireHeads(doc, heads);
    return "match";
  } catch (error) {
    if (isMap(error) && error.status === 400) return "invalid";
    if (isMap(error) && error.status === 409) return "mismatch";
    throw error;
  }
}
export const sameHeads = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && [...left].sort().join() === [...right].sort().join();
/** A delete_project trash's `base_comment_heads` against the comments
 * document (`[]` when the Page has none), judged like headsCheck. */
export function commentHeadsCheck(commentsDoc: A.Doc<unknown> | undefined | null, heads: unknown) {
  if (heads === undefined) return "absent";
  if (!Array.isArray(heads) || heads.some((head) => typeof head !== "string")) return "invalid";
  return sameHeads(commentsDoc ? A.getHeads(commentsDoc) : [], heads) ? "match" : "mismatch";
}
/** A new Page's initial nodes, as create_page reports them: its nodes'
 * ids (model/addresses.ts). */
export const firstBlockAddresses = (doc: import("../types/pages.d.ts").PageDoc) => {
  const key = orderedBlockIds(doc)[0];
  return { nodes: nodeAddresses(doc, key) };
};

/** The Catalog's side of askCatalogPhases: `response` with this request's
 * phases in PHASE_TIMING_HEADER. Only a gateway forward asks, and the
 * gateway removes the header. A response whose headers refuse writes (one
 * passed through from another host) goes back without them. */
export function withPhaseTimings(
  response: Response,
  timing: import("./server-timing.ts").ServerTimingRecorder,
) {
  const value = timing.header();
  if (value && response instanceof Response)
    try {
      response.headers.set(PHASE_TIMING_HEADER, value);
    } catch {
      // Immutable headers: these phases go unreported.
    }
  return response;
}

/** `work()`'s answer, or a search refusal as search-catalog.ts answers it;
 * any other error is thrown for errorResponse. */
export async function refusingSearch<T>(work: () => T | Promise<T>) {
  try {
    return await work();
  } catch (error) {
    const refused = searchRefusal(error);
    if (refused) return refused;
    throw error;
  }
}

/** Whether a shared-Page check reports `documents_unopened`: a reader of
 * the search index or of the comment inbox is on (search-gate.ts,
 * comment-inbox-gate.ts). Both return a shared Page's stored text only for
 * a Page whose documents open. */
export const formatsReported = (
  env: NonNullable<Parameters<typeof searchIndexEnabled>[0]> &
    NonNullable<Parameters<typeof commentInboxEnabled>[0]>,
) => searchIndexEnabled(env) || commentInboxEnabled(env);

/** A shared-Page check's answer. A check answered from the host record and
 * one answered by the loaded host both build it here. Fields after title let
 * the caller's Catalog index this grant; a listing returns page_id, title
 * and content_updated_at from it, and what listing-owners.ts allows of
 * owner, owner_name and role. `observed` is the title's observation
 * (`{ at, keep }`). With `formats` (formatsReported), `documents_unopened:
 * true` marks a record whose documents this build does not open
 * (formatRefusal): its body is served to no one, so search shows none of
 * its text (search-catalog.ts) and the comment inbox none of its rows
 * (comment-inbox-read.ts). Listings ignore it. `role_partial: true` marks a
 * role decided without all of the caller's inherited policy
 * (inheritedPartial): a floor, which a listing does not show. */
export function catalogAnswer(
  metadata: import("./access.ts").AccessMetadata & import("./catalog-index.ts").PageHostMetadata,
  identity: Parameters<typeof pageAccess>[1],
  {
    title,
    listing,
    observed,
    contentUpdatedAt,
    formats = false,
    rolePartial = false,
  }: {
    title: unknown;
    listing?: import("./project-access.ts").ListingProject;
    observed?: { at?: string; keep?: boolean };
    contentUpdatedAt?: string | null;
    formats?: boolean;
    rolePartial?: boolean;
  },
) {
  const access = pageAccess(metadata, identity);
  const audience = openedAudienceKey(metadata, identity, access);
  return {
    page_id: metadata.pageId,
    ...(listing && { listing }),
    title: catalogTitle(title),
    shared: true,
    owner: metadata.owner,
    // For the caller's Catalog, which decides what a listing shows of it
    // (listing-owners.ts).
    ...(typeof metadata.ownerName === "string" && { owner_name: metadata.ownerName }),
    role: access.role,
    ...(rolePartial && { role_partial: true }),
    source: audience ? "domain_opened" : "member",
    ...(audience && { domain: audience }),
    revision: metadata.acl?.revision ?? 0,
    lifecycle_revision: metadata.lifecycleRevision ?? 0,
    state: indexedState(metadata),
    title_observed_at: observed?.at,
    // A member's reconcile pass keeps its row's time for this title when the
    // observation lets writers keep theirs.
    ...(observed?.keep && { title_keep_time: true }),
    // When this host last accepted a content change, or null.
    content_updated_at: contentUpdatedAt ?? null,
    ...(formats && !recordFormatsWritten(metadata) && { documents_unopened: true }),
  };
}

/** How long a Page waits before trying a failed alarm again: 2 s, doubling
 * each consecutive failure, at most 60 s, so a socket's lease and session are
 * still re-checked within a minute. */
export const alarmRetryDelay = (failures: number) =>
  Math.min(60_000, 2_000 * 2 ** Math.max(0, failures - 1));

/** `/internal/search-sync`'s body: `{ recipient }`, the asking Catalog's
 * principal, optional. No body is `{}`. */
export async function searchSyncBody(request: Request) {
  const text = await request.text();
  let body: unknown = {};
  try {
    if (text) body = JSON.parse(text);
  } catch {
    throw new HttpError(400, "Search sync body must be JSON");
  }
  if (
    !isMap(body) ||
    (body.recipient !== undefined && (typeof body.recipient !== "string" || !body.recipient))
  )
    throw new HttpError(400, "recipient must be a principal");
  return { ...body, recipient: body.recipient };
}

/** Fan out best-effort Project access change notices to child Page DOs with a
 * rolling concurrency limit and per-call timeout so one slow Page cannot delay
 * revocations for the rest of the Project. */
export async function notifyPagesAccessChanged(
  env: { PAGES?: import("./project-access.ts").NamedDurableObjectNamespace },
  pageIds: readonly string[] | undefined | null,
) {
  const pages = env.PAGES;
  if (!pages || !pageIds?.length) return;
  const CONCURRENCY = 8;
  let next = 0;
  const worker = async () => {
    while (next < pageIds.length) {
      const pageId = pageIds[next++];
      try {
        await pages.getByName(pageId).fetch(
          new Request("https://pages.internal/internal/project-access-changed", {
            method: "POST",
            signal: AbortSignal.timeout(5_000),
          }),
        );
      } catch {
        /* Best-effort push; the 60 s Project lease is the fail-closed backstop. */
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pageIds.length) }, () => worker()));
}

const HOST_CLOSE_REASONS: Readonly<Record<string, string>> = Object.freeze({
  "Going away": "going_away",
  Disconnected: "disconnected",
  error: "error",
  send_failed: "send_failed",
});

/** Allowlisted close reason for `sync.close`. Peer-supplied close text is never
 * logged directly; only host-issued admission and transport reasons pass. */
export function syncCloseReason(detail: unknown) {
  if (!isMap(detail)) return undefined;
  if (detail.peer) return "client_close";
  const reason = detail.reason;
  if (typeof reason !== "string" || !reason) return undefined;
  if (Object.hasOwn(HOST_CLOSE_REASONS, reason)) return HOST_CLOSE_REASONS[reason];
  if (Object.hasOwn(ADMISSION_CODES, reason) || Object.hasOwn(ADMISSION_REASONS, reason))
    return reason;
  return "unknown";
}
