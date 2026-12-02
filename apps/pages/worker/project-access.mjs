// @ts-check
import { projectObject } from "./authz.mjs";
import { projectPolicyUnavailable } from "./policy.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesEnv} PagesEnv
 * @typedef {import("../types/pages.d.ts").PagesDurableObjectStub} PagesDurableObjectStub
 * @typedef {import("./authz.mjs").AuthzObject} AuthzObject
 * @typedef {import("./authz.mjs").PageMetadataRecord} PageMetadataRecord
 * @typedef {import("./authz.mjs").ProjectRecord} ProjectRecord
 * @typedef {{ getByName(name: string): PagesDurableObjectStub }} NamedDurableObjectNamespace
 * @typedef {PagesEnv & {
 *   CATALOGS?: NamedDurableObjectNamespace;
 *   PROJECTS?: NamedDurableObjectNamespace;
 * }} ProjectAccessEnv
 * @typedef {AuthzObject & {
 *   location: string;
 *   members: Record<string, unknown> | undefined;
 *   valid_until: number;
 * }} ProjectAccessSnapshot
 * @typedef {{
 *   owner: string;
 *   id: string | null;
 *   location: string;
 *   revision: number;
 * }} ProjectAccessFence
 * @typedef {{
 *   name: "available" | "unavailable";
 *   snapshot: ProjectAccessSnapshot | null;
 *   fence: ProjectAccessFence | null;
 * }} ProjectAccessState
 * @typedef {{ complete?: boolean; space_id?: string | null; [key: string]: unknown }} CatalogLocation
 */

// Leases are transient and never stored in a Page record. Revocations and Page
// moves push `/internal/project-access-changed` best-effort, after the change
// answers; this 60 s lease is the fail-closed bound when a push is missed. A failed refresh
// grants nothing inherited to its caller and leaves the host's snapshot as it
// was; direct grants remain independently effective.
export const PROJECT_ACCESS_LEASE_MS = 60_000;

/** @type {Readonly<ProjectAccessState>} */
export const PROJECT_ACCESS_EMPTY = Object.freeze({
  name: "unavailable",
  snapshot: null,
  fence: null,
});

/** ACL revisions belong to one owner's Project. An unavailable snapshot keeps
 * its revision fence, but never keeps its grant. Other placements supersede
 * only the state observed when their resolution started.
 * @param {ProjectAccessState} state
 * @param {{
 *   observed: ProjectAccessState;
 *   owner: string;
 *   snapshot: ProjectAccessSnapshot | null;
 * }} input
 * @returns {ProjectAccessState}
 */
export function projectAccessStep(state, { observed, owner, snapshot }) {
  const snapshotRevision = snapshot?.revision ?? 0;
  const sameProject = Boolean(
    snapshot && state.fence?.owner === owner && state.fence.id === snapshot.id,
  );
  const sameLocation = Boolean(
    sameProject && snapshot && state.fence && state.fence.location === snapshot.location,
  );
  if (sameProject && state.fence && snapshotRevision < state.fence.revision) return state;
  if (
    state !== observed &&
    (!sameLocation ||
      state.name === "unavailable" ||
      (state.fence !== null && snapshotRevision <= state.fence.revision))
  )
    return state;
  return {
    name: snapshot ? "available" : "unavailable",
    snapshot,
    fence: snapshot
      ? { owner, id: snapshot.id, location: snapshot.location, revision: snapshotRevision }
      : state.fence,
  };
}
/** The Page's Project snapshot, or null when the Page settles outside any
 * Project the owner holds: Your items, a broken parent chain, or a Project
 * that is gone. A read that could not finish, or a placement that changed
 * while it was read, is no answer: it throws project_policy_unavailable, and
 * the caller grants nothing inherited and says to try again.
 * @param {ProjectAccessEnv} env
 * @param {PageMetadataRecord | null | undefined} metadata
 * @param {number} [now]
 * @returns {Promise<ProjectAccessSnapshot | null>}
 */
export async function resolveProjectAccess(env, metadata, now = Date.now()) {
  if (!metadata?.owner || !env.CATALOGS || !env.PROJECTS) return null;
  const projects = env.PROJECTS;
  const location = await placement(env, metadata);
  if (!location.complete || !location.space_id) return null;
  const spaceId = location.space_id;
  const policy = await read(() =>
    projects.getByName(spaceId).fetch(
      new Request("https://pages.internal/internal/space/policy", {
        method: "POST",
        body: JSON.stringify({ space_id: spaceId, owner: metadata.owner }),
      }),
    ),
  );
  // The Project answers 404 for one that is deleted or isn't this owner's.
  if (policy.status === 404) return null;
  if (!policy.ok) throw projectPolicyUnavailable();
  const record = /** @type {ProjectRecord} */ (await policy.json());
  if (record.owner !== metadata.owner) return null;
  // A move out of an empty Project can precede a new membership. Never
  // combine that old placement with the newly granted ACL.
  const current = await placement(env, metadata);
  if (!current.complete || current.space_id !== spaceId) throw projectPolicyUnavailable();
  return {
    ...projectObject(record),
    location: JSON.stringify(current),
    members: record.acl?.members,
    valid_until: now + PROJECT_ACCESS_LEASE_MS,
  };
}

/** The owner Catalog's location answer for the Page. A Page the Catalog has
 * no entry for (404) is in no Project.
 * @param {ProjectAccessEnv} env
 * @param {PageMetadataRecord} metadata
 * @returns {Promise<CatalogLocation>}
 */
async function placement(env, metadata) {
  const catalogs = env.CATALOGS;
  const owner = metadata.owner;
  if (!catalogs || !owner) throw projectPolicyUnavailable();
  const response = await read(() =>
    catalogs.getByName(owner).fetch(
      new Request("https://pages.internal/internal/location", {
        method: "POST",
        body: JSON.stringify({ page_id: metadata.pageId }),
      }),
    ),
  );
  if (response.status === 404) return { complete: true, space_id: null };
  if (!response.ok) throw projectPolicyUnavailable();
  /** @type {unknown} */
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw projectPolicyUnavailable();
  }
  return /** @type {CatalogLocation} */ (payload);
}

/** One internal fetch; a thrown fetch is an unfinished read.
 * @param {() => Promise<Response>} fetch
 * @returns {Promise<Response>}
 */
async function read(fetch) {
  try {
    return await fetch();
  } catch {
    throw projectPolicyUnavailable();
  }
}
