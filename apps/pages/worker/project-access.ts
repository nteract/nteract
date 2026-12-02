import { projectObject } from "./authz.ts";
import { projectPolicyUnavailable } from "./policy.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesDurableObjectStub = import("../types/pages.d.ts").PagesDurableObjectStub;
export type AuthzObject = import("./authz.ts").AuthzObject;
export type PageMetadataRecord = import("./authz.ts").PageMetadataRecord;
export type ProjectRecord = import("./authz.ts").ProjectRecord;
export type NamedDurableObjectNamespace = { getByName(name: string): PagesDurableObjectStub };
export type ProjectAccessEnv = PagesEnv & {
  CATALOGS?: NamedDurableObjectNamespace;
  PROJECTS?: NamedDurableObjectNamespace;
};
export type ProjectAccessSnapshot = ReturnType<typeof projectObject> & {
  location: string;
  members: Record<string, unknown> | undefined;
  valid_until: number;
};
export type ProjectAccessFence = {
  owner: string;
  id: string | null;
  location: string;
  revision: number;
};
export type ProjectAccessState = {
  name: "available" | "unavailable";
  snapshot: ProjectAccessSnapshot | null;
  fence: ProjectAccessFence | null;
};
export type CatalogLocation = {
  complete?: boolean;
  space_id?: string | null;
  [key: string]: unknown;
};

// Leases are transient and never stored in a Page record. Revocations and Page
// moves push `/internal/project-access-changed` best-effort, after the change
// answers; this 60 s lease is the fail-closed bound when a push is missed. A failed refresh
// grants nothing inherited to its caller and leaves the host's snapshot as it
// was; direct grants remain independently effective.
export const PROJECT_ACCESS_LEASE_MS = 60_000;

export const PROJECT_ACCESS_EMPTY: Readonly<ProjectAccessState> = Object.freeze({
  name: "unavailable",
  snapshot: null,
  fence: null,
});

/**
 * ACL revisions belong to one owner's Project. An unavailable snapshot keeps
 * its revision fence, but never keeps its grant. Other placements supersede
 * only the state observed when their resolution started.
 */
export function projectAccessStep(
  state: ProjectAccessState,
  {
    observed,
    owner,
    snapshot,
  }: {
    observed: ProjectAccessState;
    owner: string;
    snapshot: ProjectAccessSnapshot | null;
  },
): ProjectAccessState {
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
/**
 * The Page's Project snapshot, or null when the Page settles outside any
 * Project the owner holds: Your items, a broken parent chain, or a Project
 * that is gone. A read that could not finish, or a placement that changed
 * while it was read, is no answer: it throws project_policy_unavailable, and
 * the caller grants nothing inherited and says to try again.
 */
export async function resolveProjectAccess(
  env: ProjectAccessEnv,
  metadata: PageMetadataRecord | null | undefined,
  now: number = Date.now(),
): Promise<ProjectAccessSnapshot | null> {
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
  const record = (await policy.json()) as ProjectRecord;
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

/**
 * The owner Catalog's location answer for the Page. A Page the Catalog has
 * no entry for (404) is in no Project.
 */
async function placement(
  env: ProjectAccessEnv,
  metadata: PageMetadataRecord,
): Promise<CatalogLocation> {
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

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw projectPolicyUnavailable();
  }
  return payload as CatalogLocation;
}

/**
 * One internal fetch; a thrown fetch is an unfinished read.
 */
async function read(fetch: () => Promise<Response>): Promise<Response> {
  try {
    return await fetch();
  } catch {
    throw projectPolicyUnavailable();
  }
}
