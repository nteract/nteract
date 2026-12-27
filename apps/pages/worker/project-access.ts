import { isMap } from "../model/view-record.ts";
import { HttpError, logFailure } from "./auth.ts";
import {
  ancestorObject,
  domainViewRole,
  memberRow,
  projectObject,
  signedInLinkRole,
  type AncestorRecord,
  type AuthzAncestor,
  type DomainViewRecord,
  type OrganizationAccessRecord,
  type SignedInLinkRecord,
} from "./authz.ts";
import { forwarded } from "./gateway-forward.ts";
import { projectPolicyUnavailable } from "./policy.ts";
import {
  invitationMatches,
  type SharingIdentity,
  type StoredInvite,
  type StoredMemberGrant,
} from "./sharing.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesDurableObjectStub = import("../types/pages.d.ts").PagesDurableObjectStub;
export type AuthzObject = import("./authz.ts").AuthzObject;
export type AclRecord = import("./authz.ts").AclRecord;
export type PageMetadataRecord = import("./authz.ts").PageMetadataRecord;
export type ProjectRecord = import("./authz.ts").ProjectRecord;
export type NamedDurableObjectNamespace = { getByName(name: string): PagesDurableObjectStub };
export type ProjectAccessEnv = PagesEnv & {
  CATALOGS?: NamedDurableObjectNamespace;
  PROJECTS?: NamedDurableObjectNamespace;
  PAGES?: NamedDurableObjectNamespace;
};
export type ProjectAccessSnapshot = ReturnType<typeof projectObject> & {
  location: string;
  content?: boolean;
  scan?: string;
  organizationAccess?: OrganizationAccessRecord | null;
  members: Record<string, unknown> | undefined;
  invites?: Record<string, StoredInvite> | undefined;
  valid_until: number;
};
export type ParentAccessSnapshot = Omit<AuthzAncestor, "invites"> & {
  id: string;
  owner: string;
  revision: number;
  location?: string;
  scan?: string;
  members: Record<string, unknown> | undefined;
  invites?: Record<string, StoredInvite> | undefined;
  valid_until: number;
};
export type InheritedAccessSnapshot = {
  project: ProjectAccessSnapshot | null;
  parents: ParentAccessSnapshot[];
  /** An ancestor Page could not be read, so `parents` is empty and what it
   * would have granted is unknown. The Project answer stands on its own. */
  parentsUnavailable?: true;
  scan?: string;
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
export type ParentAccessFence = {
  owner: string;
  location: string;
  revisions: Record<string, number>;
};
export type ParentAccessState = {
  name: "available" | "unavailable";
  parents: ParentAccessSnapshot[];
  fence: ParentAccessFence | null;
};
export type CatalogLocation = {
  complete?: boolean;
  state?: string;
  space_id?: string | null;
  ancestors?: string[];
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

export const PARENT_ACCESS_EMPTY: Readonly<ParentAccessState> = Object.freeze({
  name: "unavailable",
  parents: [],
  fence: null,
});

const sameStringList = (
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean => {
  const left = Array.isArray(a) ? a : [];
  const right = Array.isArray(b) ? b : [];
  return left.length === right.length && left.every((value, index) => value === right[index]);
};

/** Whether an ACL grants any non-owner access (member, active invite, or link audience). */
export function aclHasSharedAccess(
  acl: AclRecord | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!acl) return false;
  if (acl.domainView || acl.organizationAccess || acl.signedInLink) return true;
  if (acl.members) {
    for (const principal of Object.keys(acl.members)) {
      const row = memberRow(acl.members, principal);
      if (row && row.role !== "none") return true;
    }
  }
  if (acl.invites) {
    for (const invite of Object.values(acl.invites)) {
      const exp = (invite as { expiresAt?: unknown } | null)?.expiresAt;
      if (typeof exp !== "number" || exp > now) return true;
    }
  }
  return false;
}

/**
 * Monotonic revision fence for ancestor Page snapshots, mirroring
 * `projectAccessStep`. Each ancestor Page has its own ACL revision counter.
 */
export function parentAccessStep(
  state: ParentAccessState,
  {
    observed,
    owner,
    parents,
  }: {
    observed: ParentAccessState;
    owner: string;
    parents?: ParentAccessSnapshot[];
  },
): ParentAccessState {
  const list = Array.isArray(parents) ? parents : [];
  const location = list[0]?.location ?? "";
  const sameLocation = Boolean(
    list.length > 0 && state.fence?.owner === owner && state.fence.location === location,
  );
  if (sameLocation && state.fence) {
    const anyLower = list.some(
      (ancestor) => (ancestor.revision ?? 0) < (state.fence?.revisions[ancestor.id] ?? 0),
    );
    if (anyLower) return state;
  }
  if (state !== observed) {
    if (!sameLocation || state.name === "unavailable") return state;
    const anyHigher = list.some(
      (ancestor) => (ancestor.revision ?? 0) > (state.fence?.revisions[ancestor.id] ?? 0),
    );
    if (!anyHigher) return state;
  }
  if (list.length === 0) {
    return { name: "unavailable", parents: [], fence: state.fence };
  }
  const revisions: Record<string, number> = {};
  for (const ancestor of list) revisions[ancestor.id] = ancestor.revision ?? 0;
  return {
    name: "available",
    parents: list,
    fence: { owner, location, revisions },
  };
}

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
 * The Page's Project and ancestor Page snapshots, resolved in one parallel
 * round-trip against one double-placement fence on the owner's Catalog.
 * Root Pages outside a Project return `{ project: null, parents: [] }` with
 * zero policy hops. A failed placement or Project read, or a placement change
 * mid-read, throws `project_policy_unavailable` so the caller fails closed.
 * A failed ancestor read withholds only ancestor grants and reports
 * `parentsUnavailable`: grants add up, so the Project's still holds.
 */
export async function resolveInheritedAccess(
  env: ProjectAccessEnv,
  metadata: PageMetadataRecord | null | undefined,
  now: number = Date.now(),
): Promise<InheritedAccessSnapshot> {
  if (!metadata?.owner || !env.CATALOGS || (!env.PROJECTS && !env.PAGES))
    return { project: null, parents: [] };
  const owner = metadata.owner;
  const { location, stamp } = await placement(env, metadata);
  if (!location.complete || (location.state && location.state !== "active"))
    return { project: null, parents: [] };
  const spaceId =
    typeof location.space_id === "string" && location.space_id ? location.space_id : null;
  const ancestors = Array.isArray(location.ancestors)
    ? location.ancestors.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  const needProject = Boolean(spaceId && env.PROJECTS);
  const needParents = Boolean(ancestors.length > 0 && env.PAGES);
  if (!needProject && !needParents) {
    return {
      project: null,
      parents: [],
      ...(stamp &&
        location.state === "active" &&
        location.page_id === metadata.pageId && { scan: stamp }),
    };
  }
  const [projectPolicy, parentPolicies] = await Promise.all([
    needProject && spaceId && env.PROJECTS
      ? readProjectPolicy(env.PROJECTS, owner, spaceId, now)
      : Promise.resolve(null),
    needParents && env.PAGES ? readAncestorPolicies(env.PAGES, owner, ancestors, now) : [],
  ]);
  // A move out of a Project or parent can precede a new membership. Never
  // combine an old placement with a newly granted ACL.
  const { location: current, stamp: after } = await placement(env, metadata);
  const currentSpace =
    typeof current.space_id === "string" && current.space_id ? current.space_id : null;
  const currentAncestors = Array.isArray(current.ancestors)
    ? current.ancestors.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  if (
    !current.complete ||
    (current.state && current.state !== "active") ||
    currentSpace !== spaceId ||
    !sameStringList(currentAncestors, ancestors)
  )
    throw projectPolicyUnavailable();
  const serialized = JSON.stringify(current);
  const scan =
    stamp && stamp === after && current.state === "active" && current.page_id === metadata.pageId
      ? stamp
      : undefined;
  const project: ProjectAccessSnapshot | null = projectPolicy
    ? {
        ...projectPolicy,
        location: serialized,
        ...(scan && { scan }),
        ...(current.content === true && { content: true }),
      }
    : null;
  const parents: ParentAccessSnapshot[] = (parentPolicies ?? []).map((policy) => ({
    ...policy,
    location: serialized,
    ...(scan && { scan }),
  }));
  return {
    project,
    parents,
    ...(parentPolicies === null && { parentsUnavailable: true as const }),
    ...(scan && { scan }),
  };
}

/** Every ancestor's policy, nearest first, or null when any can't be read. */
async function readAncestorPolicies(
  pages: NamedDurableObjectNamespace,
  owner: string,
  ancestors: readonly string[],
  now: number,
): Promise<ParentAccessSnapshot[] | null> {
  try {
    const policies = await Promise.all(
      ancestors.map((ancestorId) => readAncestorPolicy(pages, owner, ancestorId, now)),
    );
    const found = policies.filter((policy) => policy !== null);
    return found.length === ancestors.length ? found : null;
  } catch (error) {
    if (!isMap(error) || error.code !== "project_policy_unavailable")
      logFailure(error, "parent-access");
    return null;
  }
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
  return (await resolveInheritedAccess({ ...env, PAGES: undefined }, metadata, now)).project;
}

/** The caller must check the owner's placement before and after this read. */
export async function readAncestorPolicy(
  pages: NamedDurableObjectNamespace,
  owner: string,
  pageId: string,
  now = Date.now(),
): Promise<ParentAccessSnapshot | null> {
  const policy = await read(() =>
    pages.getByName(pageId).fetch(
      new Request("https://pages.internal/internal/page/policy", {
        method: "POST",
        body: JSON.stringify({ page_id: pageId, owner }),
      }),
    ),
  );
  if (policy.status === 404) return null;
  if (!policy.ok) throw projectPolicyUnavailable();
  const record = (await policy.json()) as AncestorRecord;
  if (record.owner !== owner || record.page_id !== pageId) return null;
  const { invites: _unusedInvites, ...ancestor } = ancestorObject(record);
  return {
    ...ancestor,
    id: pageId,
    owner,
    revision: record.acl?.revision ?? 0,
    members: record.acl?.members,
    invites: record.acl?.invites as Record<string, StoredInvite> | undefined,
    valid_until: now + PROJECT_ACCESS_LEASE_MS,
  };
}

/** The caller must check the owner's placement before and after this read. */
export async function readProjectPolicy(
  projects: NamedDurableObjectNamespace,
  owner: string,
  spaceId: string,
  now = Date.now(),
) {
  const policy = await read(() =>
    projects.getByName(spaceId).fetch(
      new Request("https://pages.internal/internal/space/policy", {
        method: "POST",
        body: JSON.stringify({ space_id: spaceId, owner }),
      }),
    ),
  );
  // The Project answers 404 for one that is deleted or isn't this owner's.
  if (policy.status === 404) return null;
  if (!policy.ok) throw projectPolicyUnavailable();
  const record = (await policy.json()) as ProjectRecord;
  if (record.owner !== owner || record.space_id !== spaceId) return null;
  return {
    ...projectObject(record),
    organizationAccess: record.acl?.organizationAccess,
    members: record.acl?.members,
    invites: record.acl?.invites as Record<string, StoredInvite> | undefined,
    valid_until: now + PROJECT_ACCESS_LEASE_MS,
  };
}

/**
 * Who a Page placed in `spaceId` and under `ancestors` would be shared with
 * by inheritance. A credential that may not share (`maySharePages`) may put
 * a Page only where this answers `private`. The owner's Catalog holds an entry for
 * each container named, so a host that answers "not found" leaves its sharing
 * unknown (`unavailable`), not absent.
 */
export async function inheritedAudience(
  env: ProjectAccessEnv,
  owner: string,
  { spaceId, ancestors }: { spaceId: string | null; ancestors: readonly string[] },
): Promise<"private" | "project" | "parent" | "unavailable"> {
  const { PROJECTS: projects, PAGES: pages } = env;
  if ((spaceId && !projects) || (ancestors.length > 0 && !pages)) return "unavailable";
  try {
    const [project, parents] = await Promise.all([
      spaceId && projects ? readProjectPolicy(projects, owner, spaceId) : null,
      Promise.all(ancestors.map((id) => (pages ? readAncestorPolicy(pages, owner, id) : null))),
    ]);
    if (
      project &&
      aclHasSharedAccess({
        members: project.members,
        invites: project.invites,
        organizationAccess: project.organizationAccess,
      } as AclRecord)
    )
      return "project";
    if (
      parents.some(
        (parent) =>
          parent &&
          aclHasSharedAccess({
            members: parent.members,
            invites: parent.invites,
            domainView: parent.domainView,
            organizationAccess: parent.organizationAccess,
            signedInLink: parent.signedInLink,
          } as AclRecord),
      )
    )
      return "parent";
    return (spaceId && !project) || parents.includes(null) ? "unavailable" : "private";
  } catch {
    return "unavailable";
  }
}

export const LOCATION_SCAN_HEADER = "x-pages-location-scan";
export const CHILD_PROJECT_HEADER = "x-pages-children-project";
export const LISTING_HEADER = "x-pages-catalog-listing";

export type ListingAncestor = {
  id: string;
  revision: number;
  member: ReturnType<typeof memberRow>;
  domainView?: DomainViewRecord | null;
  organizationAccess?: OrganizationAccessRecord | null;
  signedInLink?: SignedInLinkRecord | null;
};

/** Only the caller's member row and link audience rules travel to a
 * candidate. Each Page evaluates them against its own authenticated identity.
 * Never forward other members or invitations. */
export type ListingProject = {
  scan: string;
  owner: string;
  principal: string;
  space_id: string | null;
  revision: number;
  member: ReturnType<typeof memberRow>;
  organizationAccess?: OrganizationAccessRecord | null;
  parents?: ListingAncestor[];
  valid_until: number;
};

export function listingProject(
  snapshot: Omit<ProjectAccessSnapshot, "location"> | null,
  principal: string,
  options?: {
    scan?: string;
    owner?: string;
    parents?: readonly ListingAncestor[];
    validUntil?: number;
  },
): ListingProject | undefined {
  const scan = snapshot?.scan ?? options?.scan;
  const owner = snapshot?.relations?.owner?.[0]?.id ?? options?.owner;
  if (!owner || !scan) return;
  if (snapshot) {
    if (
      !snapshot.id ||
      snapshot.content ||
      (snapshot.invites && Object.keys(snapshot.invites).length)
    )
      return;
  }
  const validUntil = snapshot?.valid_until ?? options?.validUntil;
  if (typeof validUntil !== "number" || validUntil <= Date.now()) return;
  return {
    scan,
    owner,
    principal,
    space_id: snapshot?.id ?? null,
    revision: snapshot?.revision ?? 0,
    member: snapshot ? memberRow(snapshot.members, principal) : null,
    ...(snapshot && { organizationAccess: snapshot.organizationAccess }),
    ...(options?.parents !== undefined && { parents: [...options.parents] }),
    valid_until: validUntil,
  };
}

/** Build the `ListingAncestor` chain a parent Page exports to its direct
 * children: the parent itself first, followed by its own ancestors. Returns
 * undefined when any Page in the chain has pending invitations (so children
 * fall back to full resolution and claim invites if needed). */
export function listingAncestors(
  parent: PageMetadataRecord,
  ancestors: readonly ParentAccessSnapshot[] | null | undefined,
  principal: string,
): ListingAncestor[] | undefined {
  if (!parent.pageId) return undefined;
  if (parent.acl?.invites && Object.keys(parent.acl.invites).length) return undefined;
  const list: ListingAncestor[] = [
    {
      id: parent.pageId,
      revision: parent.acl?.revision ?? 0,
      member: memberRow(parent.acl?.members, principal),
      domainView: parent.acl?.domainView ?? null,
      organizationAccess: parent.acl?.organizationAccess ?? null,
      signedInLink: parent.acl?.signedInLink ?? null,
    },
  ];
  for (const ancestor of ancestors ?? []) {
    if (!ancestor.id) return undefined;
    if (ancestor.invites && Object.keys(ancestor.invites).length) return undefined;
    list.push({
      id: ancestor.id,
      revision: ancestor.revision ?? 0,
      member: memberRow(ancestor.members, principal),
      domainView: ancestor.domainView ?? null,
      organizationAccess: ancestor.organizationAccess ?? null,
      signedInLink: ancestor.signedInLink ?? null,
    });
  }
  return list;
}

/** Only a Catalog creates this body, on the host-only catalog check.
 * A stale or mismatched check goes through ordinary resolution. */
export function listingSnapshot(
  body: unknown,
  metadata: PageMetadataRecord,
  principal: string,
  fence: ProjectAccessFence | null | undefined,
  parentFence?: ParentAccessFence | null | undefined,
): { project: ProjectAccessSnapshot | null; parents: ParentAccessSnapshot[] } | undefined {
  if (!isMap(body) || body.page_id !== metadata.pageId || !isMap(body.project)) return;
  const project = body.project;
  if (
    !metadata.owner ||
    project.owner !== metadata.owner ||
    project.principal !== principal ||
    typeof project.scan !== "string" ||
    !project.scan ||
    typeof project.valid_until !== "number" ||
    project.valid_until <= Date.now() ||
    typeof project.revision !== "number" ||
    !Number.isSafeInteger(project.revision) ||
    project.revision < 0 ||
    (fence &&
      (fence.owner !== metadata.owner ||
        fence.id !== project.space_id ||
        fence.revision > project.revision))
  )
    return;
  if (!Array.isArray(project.parents)) return;
  const parents: ParentAccessSnapshot[] = [];
  for (const raw of project.parents) {
    if (
      !isMap(raw) ||
      typeof raw.id !== "string" ||
      !raw.id ||
      typeof raw.revision !== "number" ||
      !Number.isSafeInteger(raw.revision) ||
      raw.revision < 0
    )
      return;
    if (
      parentFence &&
      parentFence.owner === metadata.owner &&
      typeof parentFence.revisions[raw.id] === "number" &&
      parentFence.revisions[raw.id] > raw.revision
    )
      return;
    const members = raw.member ? { [principal]: raw.member } : {};
    const { invites: _unusedInvites, ...ancestorFields } = ancestorObject({
      page_id: raw.id,
      owner: metadata.owner,
      acl: {
        revision: raw.revision,
        members,
        domainView: isMap(raw.domainView) ? (raw.domainView as DomainViewRecord) : null,
        organizationAccess: isMap(raw.organizationAccess)
          ? (raw.organizationAccess as OrganizationAccessRecord)
          : null,
        signedInLink: isMap(raw.signedInLink) ? (raw.signedInLink as SignedInLinkRecord) : null,
      },
    });
    parents.push({
      ...ancestorFields,
      id: raw.id,
      owner: metadata.owner,
      revision: raw.revision,
      members,
      location: project.scan,
      valid_until: project.valid_until,
    });
  }
  if (project.space_id === null) return { project: null, parents };
  if (typeof project.space_id !== "string" || !project.space_id) return;
  const members = project.member ? { [principal]: project.member } : {};
  return {
    project: {
      ...projectObject({
        owner: metadata.owner,
        space_id: project.space_id,
        acl: {
          revision: project.revision,
          members,
          organizationAccess: isMap(project.organizationAccess) ? project.organizationAccess : null,
        },
      }),
      members,
      location: project.scan,
      valid_until: project.valid_until,
    },
    parents,
  };
}

/**
 * Whether `snapshot` carries a pending Project invitation that `identity` can
 * claim when opening a child Page. Project content documents (`snapshot.content`)
 * never claim invitations, matching `/internal/space/read` with `claim: false`.
 * Mirrors `claimInvitation`'s matching and revision guards so callers without a
 * matching invite never trigger a Project read.
 */
export async function hasClaimableProjectInvitation(
  snapshot: ProjectAccessSnapshot | null | undefined,
  identity: SharingIdentity,
  env: PagesEnv,
  now: number = Date.now(),
): Promise<boolean> {
  if (
    !snapshot?.id ||
    snapshot.content ||
    !snapshot.invites ||
    snapshot.relations?.owner?.some((subject) => subject.id === identity.principal)
  )
    return false;
  for (const invite of Object.values(snapshot.invites)) {
    if (!(await invitationMatches(identity, invite, env, now))) continue;
    const previous = snapshot.members?.[identity.principal] as StoredMemberGrant | undefined;
    if (
      typeof previous?.changedAtRevision === "number" &&
      previous.changedAtRevision > (invite.issuedRevision ?? 0)
    )
      continue;
    return true;
  }
  return false;
}

/**
 * Ask the Project host to claim a matching invitation for `identity` via its
 * authoritative `/internal/space/read` path. Returns true when the Project
 * answered OK so the caller can refresh its Project access snapshot.
 */
export async function claimProjectInvitation(
  env: ProjectAccessEnv,
  request: Request,
  snapshot: ProjectAccessSnapshot | null | undefined,
  identity: SharingIdentity,
): Promise<boolean> {
  if (!env.PROJECTS || !snapshot?.id) return false;
  if (!request.headers.has("authorization") && !request.headers.has("cookie")) return false;
  if (!(await hasClaimableProjectInvitation(snapshot, identity, env))) return false;
  const internal = forwarded(request, "/internal/space/read", { space_id: snapshot.id });
  // The inbound request already passed authentication/origin checks (including
  // cookie-authenticated GETs like /api/connect that carry no Origin header).
  if (!internal.headers.has("origin")) {
    const publicOrigin =
      typeof env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN === "string" ? env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN : "";
    internal.headers.set("origin", new URL(publicOrigin || request.url).origin);
  }
  const response = await env.PROJECTS.getByName(snapshot.id).fetch(internal);
  if (response.ok) {
    await response.body?.cancel();
    return true;
  }
  if (response.status === 404 || response.status === 403) {
    await response.body?.cancel();
    return false;
  }
  const body: unknown = await response.json().catch(() => undefined);
  throw new HttpError(
    response.status,
    isMap(body) && typeof body.error === "string"
      ? body.error
      : "Project is temporarily unavailable",
    isMap(body) && typeof body.code === "string" ? body.code : undefined,
  );
}

/**
 * Ancestor Page snapshots carrying a pending email invitation that `identity`
 * can claim when opening a descendant Page directly.
 */
export async function claimableParentIds(
  parents: readonly ParentAccessSnapshot[] | null | undefined,
  identity: SharingIdentity,
  env: PagesEnv,
  now: number = Date.now(),
): Promise<string[]> {
  if (!Array.isArray(parents) || parents.length === 0) return [];
  const ids: string[] = [];
  for (const ancestor of parents) {
    if (!ancestor?.id || !ancestor.invites || ancestor.owner === identity.principal) continue;
    for (const invite of Object.values(ancestor.invites) as StoredInvite[]) {
      if (!(await invitationMatches(identity, invite, env, now))) continue;
      const previous = ancestor.members?.[identity.principal] as StoredMemberGrant | undefined;
      if (
        typeof previous?.changedAtRevision === "number" &&
        previous.changedAtRevision > (invite.issuedRevision ?? 0)
      )
        continue;
      ids.push(ancestor.id);
      break;
    }
  }
  return ids;
}

/**
 * Ask each matching ancestor Page host to claim `identity`'s pending email
 * invitation through its authoritative `/internal/catalog` path. Returns true
 * when at least one ancestor answered OK so the caller can refresh inherited
 * access.
 */
export async function claimParentInvitations(
  env: ProjectAccessEnv,
  request: Request,
  parents: readonly ParentAccessSnapshot[] | null | undefined,
  identity: SharingIdentity,
): Promise<boolean> {
  if (!env.PAGES || !Array.isArray(parents) || parents.length === 0) return false;
  if (!request.headers.has("authorization") && !request.headers.has("cookie")) return false;
  const ids = await claimableParentIds(parents, identity, env);
  if (ids.length === 0) return false;
  let claimed = false;
  for (const pageId of ids) {
    const internal = forwarded(request, "/internal/catalog", {});
    if (!internal.headers.has("origin")) {
      const publicOrigin =
        typeof env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN === "string"
          ? env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN
          : "";
      internal.headers.set("origin", new URL(publicOrigin || request.url).origin);
    }
    const response = await env.PAGES.getByName(pageId).fetch(internal);
    if (response.ok) {
      await response.body?.cancel();
      claimed = true;
      continue;
    }
    if (response.status === 404 || response.status === 403) {
      await response.body?.cancel();
      continue;
    }
    const body: unknown = await response.json().catch(() => undefined);
    throw new HttpError(
      response.status,
      isMap(body) && typeof body.error === "string"
        ? body.error
        : "Parent Page is temporarily unavailable",
      isMap(body) && typeof body.code === "string" ? body.code : undefined,
    );
  }
  return claimed;
}

export type InheritedPageSource = {
  page_id: string;
  title?: string;
  members: number;
  invites: number;
  domainView: { domain: string; role: string } | null;
  organizationAccess: { id: string; name?: string; role: string } | null;
  signedInLink: { role: string } | null;
};

/**
 * Shared ancestor Page summaries for the owner's sharing view (`get_access`).
 * Lists only ancestors that actually carry non-owner grants, nearest-first.
 */
export function inheritedFromSources(
  parents: readonly ParentAccessSnapshot[],
  now: number = Date.now(),
): InheritedPageSource[] {
  const result: InheritedPageSource[] = [];
  for (const ancestor of parents) {
    const acl = {
      members: ancestor.members,
      invites: ancestor.invites,
      domainView: ancestor.domainView,
      organizationAccess: ancestor.organizationAccess,
      signedInLink: ancestor.signedInLink,
    };
    const linkRole = signedInLinkRole(ancestor.signedInLink);
    if (!aclHasSharedAccess(acl, now)) continue;
    let members = 0;
    for (const principal of Object.keys(ancestor.members ?? {})) {
      const row = memberRow(ancestor.members, principal);
      if (row && row.role !== "none") members++;
    }
    let invites = 0;
    for (const invite of Object.values(ancestor.invites ?? {})) {
      if (typeof invite?.expiresAt !== "number" || invite.expiresAt > now) invites++;
    }
    result.push({
      page_id: ancestor.id,
      ...(typeof ancestor.title === "string" && { title: ancestor.title }),
      members,
      invites,
      domainView:
        typeof ancestor.domainView?.domain === "string"
          ? {
              domain: ancestor.domainView.domain,
              role: domainViewRole(ancestor.domainView) ?? "viewer",
            }
          : null,
      organizationAccess:
        typeof ancestor.organizationAccess?.id === "string" &&
        typeof ancestor.organizationAccess?.role === "string"
          ? {
              id: ancestor.organizationAccess.id,
              ...(typeof ancestor.organizationAccess.name === "string" && {
                name: ancestor.organizationAccess.name,
              }),
              role: ancestor.organizationAccess.role,
            }
          : null,
      signedInLink: linkRole ? { role: linkRole } : null,
    });
  }
  return result;
}

/**
 * The owner Catalog's location answer for the Page. A Page the Catalog has
 * no entry for (404) is in no Project.
 */
async function placement(
  env: ProjectAccessEnv,
  metadata: PageMetadataRecord,
): Promise<{ location: CatalogLocation; stamp?: string | null }> {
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
  if (response.status === 404) return { location: { complete: true, space_id: null } };
  if (!response.ok) throw projectPolicyUnavailable();

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw projectPolicyUnavailable();
  }
  return {
    location: payload as CatalogLocation,
    stamp: response.headers.get(LOCATION_SCAN_HEADER),
  };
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
