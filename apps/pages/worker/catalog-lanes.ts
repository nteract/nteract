/**
 * Which lane a Catalog request runs in. `Catalog.fetch` asks `catalogLane`
 * once per request and never reads the body to decide.
 *
 * - `queued`: the Catalog's serial queue (serial-queue.ts). Every request
 *   that can write this Catalog's storage, or store an operation intent,
 *   runs here, one at a time. `list_spaces` leaves it once it knows that
 *   this Catalog's Project rows in D1 need no repair (`AfterQueue`).
 * - `location`: `/internal/location`, a host-only read (catalog-location.ts).
 *   A Catalog listing a shared parent asks the owner's Catalog from inside
 *   its own queue; two Catalogs doing that to each other must not wait on
 *   each other.
 * - `delegation`: `/internal/member-listing`, host-only in-memory offer and
 *   withdrawal for Project member listings (member-listing.ts). A Page host
 *   withdraws before mutating while this Catalog's own queue may be waiting
 *   on that Page (for example during trash, restore, purge or tombstone), so
 *   this lane never waits for the serial queue or awaits another host.
 * - `discovery`: `/internal/project-discovery` (writes only its own hints and
 *   never awaits another host; project-opened.ts) and
 *   `/internal/space/access-changed` and `/internal/page/access-changed`
 *   (read-only scans via `scans.read` that fan out best-effort access change
 *   notices to a Project's Pages or a Page's sub-pages). A revocation must
 *   not wait behind this Catalog's queued work.
 * - `cards`: the access step of `page_cards` (page-cards.ts), marked by the
 *   gateway with CATALOG_LANE_HEADER `cards`. It reads `page/<id>` and
 *   `shared/<id>` and asks Page hosts; it writes nothing here. The Catalog
 *   still checks that a request in this lane names `page_cards` and refuses
 *   anything else.
 * - `search`: the body-text search index (user-search-index.ts,
 *   search-catalog.ts). `/internal/search-push` and `/internal/search-remove`
 *   from Page hosts, and `search_pages` on `/internal/catalog`, marked by the
 *   gateway with CATALOG_LANE_HEADER `search`. This lane writes only the
 *   search tables in the object's SQLite, each write one synchronous
 *   transaction, and reads Catalog keys without ever writing them. A push or
 *   a removal never awaits another host. A search awaits Page hosts (the
 *   shared-Page check) and a backfill pass awaits them too (search-sync), and
 *   a Page host may push into this lane while either waits, so nothing here
 *   may wait for the serial queue or for another request in this lane. The
 *   Catalog checks that a `/internal/catalog` request in this lane names
 *   `search_pages` and refuses anything else.
 * - `inbox`: the comment inbox (user-comment-inbox.ts).
 *   `/internal/comment-inbox-push` and `/internal/comment-inbox-remove` from
 *   Page hosts, and the account's own `list_comment_inbox` and
 *   `mark_comment_inbox_read` on `/internal/catalog`
 *   (comment-inbox-read.ts), marked by the gateway with
 *   CATALOG_LANE_HEADER `inbox`. This lane writes only the inbox tables in
 *   the object's SQLite, each write one synchronous transaction, and reads
 *   no Catalog key. A push or a removal never awaits another host. A Page
 *   host calls it while this Catalog's queue waits on that same host: a
 *   purge the Catalog started removes the Page from this inbox before it
 *   answers. In the queue that call would wait for the purge that is
 *   waiting for it. A listing awaits Page hosts (the shared-Page check),
 *   and a Page host may push into this lane while it waits, so nothing here
 *   may wait for the serial queue or for another request in this lane. A
 *   mark awaits nothing. A listing with `wait_seconds` also awaits the next
 *   push, for a bounded time, and no push waits for a listing
 *   (inbox-wait.ts). MCP Events (mcp-events.ts) runs here too: its
 *   source is this inbox, it writes only its own tables, it reads `page/`
 *   keys without writing them, and a subscribe awaits the callback it checks.
 *   The count in COUNT_WAITING_OPERATION is one query and awaits nothing.
 *   The Catalog checks that a `/internal/catalog` request in this lane names
 *   that, or one of INBOX_OPERATIONS or EVENT_OPERATIONS, and refuses anything
 *   else.
 *
 * An account's own first request also records that its Catalog exists
 * (`Catalog.place`). That writes Catalog keys, so from the `cards`, `search`
 * and `inbox` lanes it goes through the queue, and the request waits for it
 * only briefly.
 *
 * The gateway builds every Catalog forward with `forwarded()`, which copies
 * only an allowlist of the caller's headers, so a client can't send
 * CATALOG_LANE_HEADER through it. Only the gateway's `allowedCards`,
 * `searchPages`, `commentInbox` and `countWaitingComments` set it.
 */
export const CATALOG_LANE_HEADER = "x-pages-catalog-lane";
/** The `cards` lane's header name, CATALOG_LANE_HEADER. */
export const CARDS_LANE_HEADER = CATALOG_LANE_HEADER;
export const CARDS_LANE = "cards";
export const SEARCH_LANE = "search";
export const INBOX_LANE = "inbox";

/** The host-only route that creates an account's Catalog
 * (catalog-recipients.ts). It writes `shared/` entries, so it is `queued`. */
export const OPEN_CATALOG_PATH = "/internal/open";

/** The `/internal/catalog` operations of the `inbox` lane. */
export const INBOX_OPERATIONS = Object.freeze(["list_comment_inbox", "mark_comment_inbox_read"]);
/** How many threads wait on an agent (waiting-comments.ts), also in the `inbox`
 * lane. The gateway asks beside an MCP tool call; no caller can name it. */
export const COUNT_WAITING_OPERATION = "count_waiting_comments";
/** MCP Events' operations (mcp-events.ts), also in the `inbox` lane. Only
 * /mcp's `events/*` methods reach them. */
export const EVENT_OPERATIONS = Object.freeze([
  "poll_events",
  "subscribe_events",
  "unsubscribe_events",
]);

/** Host-only routes of the `discovery` lane. */
const DISCOVERY_PATHS = new Set([
  "/internal/project-discovery",
  "/internal/space/access-changed",
  "/internal/page/access-changed",
]);

/** Host-only routes of the `search` lane. */
const SEARCH_PATHS = new Set(["/internal/search-push", "/internal/search-remove"]);

/** Host-only routes of the `inbox` lane. */
const INBOX_PATHS = new Set(["/internal/comment-inbox-push", "/internal/comment-inbox-remove"]);

export type CatalogLane =
  | "queued"
  | "location"
  | "delegation"
  | "discovery"
  | "cards"
  | "search"
  | "inbox";

/**
 * `queued`, `location`, `delegation`, `discovery`, `cards`, `search` or `inbox`
 * for one Catalog request.
 */
export function catalogLane(request: Request): CatalogLane {
  const { pathname } = new URL(request.url);
  if (pathname === "/internal/location") return "location";
  if (pathname === "/internal/member-listing") return "delegation";
  if (DISCOVERY_PATHS.has(pathname)) return "discovery";
  if (SEARCH_PATHS.has(pathname)) return "search";
  if (INBOX_PATHS.has(pathname)) return "inbox";
  if (pathname === "/internal/catalog") {
    const lane = request.headers.get(CATALOG_LANE_HEADER);
    if (lane === CARDS_LANE) return "cards";
    if (lane === SEARCH_LANE) return "search";
    if (lane === INBOX_LANE) return "inbox";
  }
  return "queued";
}
