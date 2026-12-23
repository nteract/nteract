import type { DurableObjectState } from "@cloudflare/workers-types";
import type { HostEnv } from "./host-env.ts";
import { defineMachine, reject } from "../shared/machine.ts";
import { type AuthenticatedPagesIdentity, HttpError, json, logFailure } from "./auth.ts";
import { pageAccess } from "./access.ts";
import { projectObject, type ProjectRecord } from "./authz.ts";
import { catalogIndexTimeouts, withTimeout } from "./catalog-index.ts";
import { deriveLocation, type LocationEntry } from "../model/location.ts";
import { isMap } from "../model/view-record.ts";
import { catalogTitle } from "./catalog.ts";
import { validTime } from "./content-activity.ts";
import { validPageId } from "./registration.ts";

/**
 * Experimental in-memory Project member listing delegation.
 *
 * A Page with `memberListing: 1`, no Page ACL, no open sync sockets, and
 * settled title/content activity may delegate its listing fields
 * (`page_id`, `title`, `title_observed_at`, `content_updated_at`, and
 * `owner_name` when its record has one) to its owner's Catalog. A record's
 * owner name is written once, at creation, so no mutation changes it. The Page must withdraw before any mutation that can change
 * a delegated fact (content edit, ACL write, lifecycle change, tombstone, or
 * sync socket admission). A failed withdrawal refuses that mutation with 503
 * and keeps the obligation.
 *
 * The owner Catalog never caches authorization: every listing re-reads live
 * Project policy and validates each candidate's active placement in the same
 * held scan before returning delegated rows. Every withdrawal rotates the
 * owner Catalog's fence so any in-flight offer overtaken by a withdrawal is
 * dropped.
 */
export const LISTING_PATH = "/internal/member-listing";
export const LISTING_FENCE = "x-pages-listing-fence";
export const MAX_DELEGATED_ROWS = 2_000;

export type PageListingStateName = "owed" | "free" | "sync" | "owedSync";
export type PageListingState = { name: PageListingStateName };
export type PageListingEvent = { type: "offer" | "withdrawn" | "socket" };

export const pageListingMachine = defineMachine<PageListingState, PageListingEvent, never>({
  name: "page-member-listing",
  states: ["owed", "free", "sync", "owedSync"],
  events: ["offer", "withdrawn", "socket"],
  initial: { name: "owed" },
  transition(state, event) {
    switch (event.type) {
      case "offer":
        if (state.name === "sync") return reject(state, "sync socket active");
        if (state.name === "owedSync") return reject(state, "hibernated socket present");
        return { state: { name: "owed" }, effects: [] };
      case "withdrawn":
        if (state.name === "owedSync" || state.name === "sync")
          return { state: { name: "sync" }, effects: [] };
        return { state: { name: "free" }, effects: [] };
      case "socket":
        if (state.name === "owed" || state.name === "owedSync")
          return reject(state, "withdraw before admitting sync socket");
        return { state: { name: "sync" }, effects: [] };
    }
  },
});

export function pageListingStep(
  state: PageListingStateName,
  event: PageListingEvent["type"],
): PageListingStateName {
  const result = pageListingMachine.step({ name: state }, { type: event });
  if (result.rejected) throw new Error(`page-member-listing: ${result.rejected}`);
  return result.state.name;
}

export const memberListingEnabled = (env: HostEnv) =>
  env.PAGES_E2E_ONLY === "true" && env.PAGES_MEMBER_LISTINGS === "v1";

export type DelegatedListingRow = {
  page_id: string;
  title: string;
  title_observed_at: string;
  content_updated_at: string | null;
  owner_name?: string;
};

function validFence(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

function validRow(value: unknown): value is DelegatedListingRow {
  return (
    isMap(value) &&
    validPageId(value.page_id) &&
    typeof value.title === "string" &&
    value.title === catalogTitle(value.title) &&
    validTime(value.title_observed_at) &&
    (value.content_updated_at === null || validTime(value.content_updated_at)) &&
    (value.owner_name === undefined ||
      (typeof value.owner_name === "string" && value.owner_name.length <= 256))
  );
}

export type Delegations = { fence: string; rows: ReadonlyMap<string, DelegatedListingRow> };
export type DelegationEvent =
  | { type: "offer"; fence: string; rows: DelegatedListingRow[] }
  | { type: "withdraw"; page_id: string; next: string };

export function delegationStep(
  state: Delegations,
  event: DelegationEvent,
  maxRows = MAX_DELEGATED_ROWS,
): Delegations {
  if (event.type === "offer" && event.fence !== state.fence) return state;
  const rows = new Map(state.rows);
  if (event.type === "withdraw") {
    rows.delete(event.page_id);
    return { fence: event.next, rows };
  }
  for (const row of event.rows) {
    rows.delete(row.page_id);
    rows.set(row.page_id, row);
  }
  while (rows.size > maxRows) {
    const oldest = rows.keys().next().value;
    if (oldest === undefined) break;
    rows.delete(oldest);
  }
  return { fence: state.fence, rows };
}

export const emptyDelegations = (): Delegations => ({
  fence: crypto.randomUUID(),
  rows: new Map(),
});

export function receiveDelegation(
  host: { ctx: DurableObjectState; env: HostEnv; delegations: Delegations },
  body: unknown,
) {
  if (
    !isMap(body) ||
    typeof body.owner !== "string" ||
    !body.owner ||
    (host.ctx.id.name && body.owner !== host.ctx.id.name)
  )
    throw new HttpError(400, "Invalid listing delegation");
  // Withdrawals are always accepted even after the flag is turned off so a
  // previously delegated Page never leaves a stale row in a live Catalog.
  if (body.type === "withdraw" && validPageId(body.page_id)) {
    host.delegations = delegationStep(host.delegations, {
      type: "withdraw",
      page_id: body.page_id,
      next: crypto.randomUUID(),
    });
    return json({ withdrawn: body.page_id });
  }
  if (
    !memberListingEnabled(host.env) ||
    body.type !== "offer" ||
    !validFence(body.fence) ||
    !Array.isArray(body.rows) ||
    body.rows.length > MAX_DELEGATED_ROWS ||
    !body.rows.every(validRow)
  )
    throw new HttpError(400, "Invalid listing offer");
  host.delegations = delegationStep(host.delegations, {
    type: "offer",
    fence: body.fence,
    rows: body.rows,
  });
  return json({ ok: true });
}

export async function sendDelegation(
  env: HostEnv,
  owner: string,
  event:
    | { type: "withdraw"; page_id: string }
    | { type: "offer"; fence: string; rows: DelegatedListingRow[] },
) {
  const answer: unknown = await withTimeout(
    (async () => {
      const response = await env.CATALOGS.getByName(owner).fetch(
        new Request("https://pages.internal" + LISTING_PATH, {
          method: "POST",
          body: JSON.stringify({ owner, ...event }),
        }),
      );
      if (!response.ok) {
        await response.body?.cancel();
        throw Error("Listing delegation unavailable");
      }
      return await response.json();
    })(),
    catalogIndexTimeouts.verify,
  );
  if (event.type === "withdraw" && (!isMap(answer) || answer.withdrawn !== event.page_id))
    throw Error("Missing listing withdrawal acknowledgement");
}

export function listingQuery(env: HostEnv, identity: AuthenticatedPagesIdentity) {
  return memberListingEnabled(env)
    ? { member_listing: { principal: identity.principal, expiresAt: identity.expiresAt } }
    : {};
}

// Called only by the owner, on the credential-free location hop from
// the authenticated caller's Catalog. A parent grant never enters here.
export async function memberRows(
  env: HostEnv,
  owner: string | undefined,
  member: unknown,
  spaceId: string | null,
  entries: Map<string, LocationEntry>,
  ids: string[],
  snapshot: Delegations,
  current: () => boolean,
) {
  if (
    !memberListingEnabled(env) ||
    !owner ||
    !spaceId ||
    !ids.length ||
    !isMap(member) ||
    typeof member.principal !== "string" ||
    typeof member.expiresAt !== "number" ||
    !current()
  )
    return {};
  const identity = { principal: member.principal, expiresAt: member.expiresAt };
  try {
    const record = await withTimeout(
      (async () => {
        const response = await env.PROJECTS.getByName(spaceId).fetch(
          new Request("https://pages.internal/internal/space/policy", {
            method: "POST",
            body: JSON.stringify({ owner, space_id: spaceId }),
          }),
        );
        if (!response.ok) {
          await response.body?.cancel();
          return null;
        }
        return (await response.json()) as ProjectRecord;
      })(),
      // Shorter than the caller Catalog's outer location timeout so a slow
      // policy read falls back to per-Page checks instead of tripping 503.
      Math.floor(catalogIndexTimeouts.verify / 2),
    );
    // No organization leases, invitation claims, or direct Page grants.
    if (
      !record ||
      record.owner !== owner ||
      record.space_id !== spaceId ||
      Object.keys(record.acl?.invites ?? {}).length ||
      !current()
    )
      return {};
    const projectAccess = projectObject(record);
    const access = pageAccess({ owner, projectAccess }, identity);
    if (!access.canRead || access.source !== "project") return {};
    const rows: DelegatedListingRow[] = [];
    for (const id of ids) {
      const row = snapshot.rows.get(id);
      if (!row) continue;
      const path = deriveLocation(entries, id);
      if (
        path.ok &&
        path.space_id === spaceId &&
        entries.get(id)?.state === "active" &&
        path.ancestors.every((ancestor) => entries.get(ancestor)?.state === "active")
      )
        rows.push(row);
    }
    return {
      member_listing: {
        owner,
        space_id: spaceId,
        principal: identity.principal,
        // What this Project grants the member. Every row here is a Page
        // with no grants of its own.
        role: access.role,
        fence: snapshot.fence,
        rows,
      },
    };
  } catch {
    return {};
  }
}

export type MemberRows = {
  owner: string;
  fence: string;
  rows: Map<string, DelegatedListingRow>;
  offers: DelegatedListingRow[];
  /** The caller's role on every row, as the listing knows it: the Project
   * role the owner's Catalog decided, or the role a parent's check reported. */
  role?: unknown;
};

// A successful Page check may delegate its exact answer. Carry only
// listing fields, never the caller's role or other access metadata.
export function collectOffer(listing: MemberRows, pageId: string, page: unknown) {
  if (
    !isMap(page) ||
    page.owner !== listing.owner ||
    page.page_id !== pageId ||
    page.state !== "active" ||
    !validRow(page)
  )
    return;
  const { page_id, title, title_observed_at, content_updated_at, owner_name } = page;
  listing.offers.push({
    page_id,
    title,
    title_observed_at,
    content_updated_at,
    ...(owner_name !== undefined && { owner_name }),
  });
}

// The caller already has verified answers. A lost offer costs another
// cold listing. The owner rejects delivery overtaken by any withdrawal.
export async function deliverOffers(env: HostEnv, listing: MemberRows) {
  if (!listing.offers.length) return;
  try {
    await sendDelegation(env, listing.owner, {
      type: "offer",
      fence: listing.fence,
      rows: listing.offers,
    });
  } catch (error) {
    logFailure(error, "listing-offer");
  }
}

export function readMemberRows(
  env: HostEnv,
  payload: unknown,
  owner: unknown,
  principal: string,
  spaceId?: string,
): MemberRows | undefined {
  if (!memberListingEnabled(env) || !isMap(payload) || !isMap(payload.member_listing)) return;
  const result = payload.member_listing;
  if (
    typeof owner !== "string" ||
    result.owner !== owner ||
    result.principal !== principal ||
    typeof result.space_id !== "string" ||
    (spaceId && spaceId !== result.space_id) ||
    !validFence(result.fence) ||
    !Array.isArray(result.rows) ||
    !result.rows.every(validRow)
  )
    return;
  return {
    owner,
    offers: [],
    role: result.role,
    fence: result.fence,
    rows: new Map(result.rows.map((row) => [row.page_id, row])),
  };
}
