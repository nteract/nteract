/** Host-owned Page grants. Document content and driver labels grant no access.
 * Capability checks use decide() in authz.ts. Grant identity (pageGrant) and
 * deletion disclosure (pageRelation) use separate projections of the same
 * relation model. */
import { ancestorGrantGeneration, projectGrantGeneration } from "../shared/grant-generation.ts";
import {
  NO_ACTOR_CHAIN,
  decide,
  domainViewRole,
  heldRelation,
  holdsOrganizationGrant,
  memberRow,
  pageObject,
  pageState,
  principalOf,
  signedInLinkRole,
} from "./authz.ts";

export { pageState };

export type PageMetadataRecord = import("./authz.ts").PageMetadataRecord;
export type AuthzDecision = import("./authz.ts").AuthzDecision;
export type HeldRelation = import("./authz.ts").HeldRelation;
export type MemberRole = import("./authz.ts").MemberRole;
export type LinkRole = import("./authz.ts").LinkRole;
export type Capability = import("./authz.ts").Capability;
export type DomainViewRecord = import("./authz.ts").DomainViewRecord;
export type OrganizationAccessRecord = import("./authz.ts").OrganizationAccessRecord;
export type SignedInLinkRecord = import("./authz.ts").SignedInLinkRecord;
export type PagesCompactIdentity = import("../types/pages.d.ts").PagesCompactIdentity;
export type PagesIdentity = import("../types/pages.d.ts").PagesIdentity;
export type StoredMemberGrant = {
  role: MemberRole;
  generation: number;
  changedAtRevision?: number;
  displayName?: string;
  email?: string;
  [key: string]: unknown;
};
export type StoredInvite = {
  id: string;
  email: string;
  role: LinkRole;
  namespace: string;
  expiresAt: number;
  issuedRevision?: number;
};
export type SharingReceiptRecord = {
  fingerprint: string;
  receipt: { revision: number; [key: string]: unknown };
};
export type PageAcl = {
  revision?: number;
  members?: Record<string, StoredMemberGrant>;
  invites?: Record<string, StoredInvite>;
  domainView?: DomainViewRecord | null;
  organizationAccess?: (OrganizationAccessRecord & { name?: string }) | null;
  signedInLink?: SignedInLinkRecord | null;
  receipts?: Record<string, SharingReceiptRecord>;
};
export type AccessMetadata = PageMetadataRecord & {
  ownerName?: string;
  recoveryBlocked?: boolean;
  acl?: PageAcl | null;
  [key: string]: unknown;
};
export type PageGrant = {
  role: "none" | "viewer" | "commenter" | "editor" | "owner";
  revision: number;
  generation: number | string;
};
export type PageAccessProjection = PageGrant & {
  source?: "organization" | "domain" | "link" | "project" | "parent";
  canRead: boolean;
  canWrite: boolean;
  canComment: boolean;
  canManageAccess: boolean;
  canDelete: boolean;
  canRestore?: boolean;
  canPurge?: boolean;
  trashed?: boolean;
};

export class AccessError extends Error {
  declare status;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const MEMBER_LIMIT = 100;
const roles = new Set(["viewer", "commenter", "editor", "none"]);
/**
 * Grantable member roles, weakest first.
 */
export const MEMBER_ROLES: readonly LinkRole[] = Object.freeze(["viewer", "commenter", "editor"]);

const own = (value: object | null | undefined, key: string): boolean =>
  Boolean(value && Object.hasOwn(value, key));

const revisionOf = (metadata: PageMetadataRecord | null | undefined): number =>
  metadata?.acl?.revision ?? 0;

export function validateAccessPrincipal(principal: unknown): string {
  if (
    typeof principal !== "string" ||
    principal.length > 512 ||
    !/^[^\s:]+:[^\s]+$/u.test(principal) ||
    // eslint-disable-next-line no-control-regex
    /[\x00-\x1f\x7f]/u.test(principal)
  )
    throw new AccessError(400, "Invalid access principal");
  return principal;
}

/**
 * Stable grant identity, independent of a particular credential's lifetime.
 * Trash retains every grant and generation: restoring a Page must not revive
 * or retire signing keys, so only the lifecycle overlay in decide() withholds
 * access while trashed.
 */
export function pageGrant(
  metadata: PageMetadataRecord | null | undefined,
  principal: string | null | undefined,
  now: number = Date.now(),
): PageGrant {
  const revision = revisionOf(metadata);
  if (!metadata || pageState(metadata) === "deleted" || typeof principal !== "string")
    return { role: "none", revision, generation: 0 };
  if (principal === metadata.owner) return { role: "owner", revision, generation: 0 };
  const member = memberRow(metadata.acl?.members, principal);
  const rank: Record<MemberRole, number> = { none: 0, viewer: 1, commenter: 2, editor: 3 };
  const directRank = member ? rank[member.role] : 0;

  let projectRole: LinkRole | undefined;
  const container = metadata.projectAccess;
  if (container && typeof container.valid_until === "number" && container.valid_until > now) {
    projectRole = (["editor", "commenter", "viewer"] as readonly LinkRole[]).find((role) =>
      container.relations?.[role]?.some((subject) => subject.id === principal),
    );
  }
  const projectRank = projectRole ? rank[projectRole] : 0;

  let bestAncestor: { id: string; role: LinkRole; memberGeneration: number } | null = null;
  if (Array.isArray(metadata.parentAccess)) {
    for (const ancestor of metadata.parentAccess) {
      if (ancestor?.type !== "page") break;
      if (ancestor.valid_until !== undefined && !(ancestor.valid_until > now)) break;
      const ancestorRow = ancestor.members ? memberRow(ancestor.members, principal) : null;
      const role =
        ancestorRow && ancestorRow.role !== "none"
          ? ancestorRow.role
          : !ancestor.members
            ? (["editor", "commenter", "viewer"] as readonly LinkRole[]).find((candidate) =>
                ancestor.relations?.[candidate]?.some(
                  (subject: { type?: string; id?: string | null }) =>
                    subject.type === "user" && subject.id === principal,
                ),
              )
            : undefined;
      if (role && ancestor.id && (!bestAncestor || rank[role] > rank[bestAncestor.role])) {
        bestAncestor = {
          id: ancestor.id,
          role,
          memberGeneration: ancestorRow?.generation ?? 0,
        };
      }
    }
  }
  const ancestorRank = bestAncestor ? rank[bestAncestor.role] : 0;

  if (projectRole && projectRank > directRank && projectRank >= ancestorRank)
    return {
      role: projectRole,
      revision,
      generation: projectGrantGeneration(
        container?.id ?? "",
        memberRow(container?.members, principal)?.generation ?? 0,
        member?.generation ?? 0,
      ),
    };
  if (bestAncestor && ancestorRank > directRank && ancestorRank > projectRank)
    return {
      role: bestAncestor.role,
      revision,
      generation: ancestorGrantGeneration(
        bestAncestor.id,
        bestAncestor.memberGeneration,
        member?.generation ?? 0,
      ),
    };
  if (!member) return { role: "none", revision, generation: 0 };
  return { role: member.role, revision, generation: member.generation };
}

/**
 * The decide() result for one identity on one Page record.
 */
export function pageDecision(
  metadata: PageMetadataRecord | null | undefined,
  identity: Partial<PagesCompactIdentity> | null | undefined,
  { now = Date.now() }: { now?: number } = {},
): AuthzDecision {
  const principal = principalOf(identity);
  return decide(
    principal,
    NO_ACTOR_CHAIN,
    pageObject(metadata, principal.id, identity?.namespace),
    now,
  );
}

/**
 * When `identity`'s edit access ends if its link audience leases (company
 * domain and organization) are not renewed: Infinity when it edits without
 * them, as an owner, a member or a Project member does, else the end of the
 * lease it edits through or its own expiry. The Project lease doesn't count:
 * it bounds the host's cached copy of the Project, which each request
 * resolves again, not the caller's access. That covers a Page reached through
 * its Project's organization grant. Null when it can't edit now.
 */
export function audienceEditUntil(
  metadata: PageMetadataRecord | null | undefined,
  identity: Partial<PagesCompactIdentity> | null | undefined,
  { now = Date.now() }: { now?: number } = {},
): number | null {
  if (!pageAccess(metadata, identity, { now }).canWrite) return null;
  const bare = { ...identity, domainAccess: undefined, organizations: undefined };
  if (pageAccess(metadata, bare, { now }).canWrite) return Infinity;
  const project = metadata?.projectAccess;
  const parents = metadata?.parentAccess;
  const resolved =
    project || parents
      ? {
          ...metadata,
          ...(project ? { projectAccess: { ...project, valid_until: undefined } } : {}),
          ...(parents
            ? { parentAccess: parents.map((ancestor) => ({ ...ancestor, valid_until: undefined })) }
            : {}),
        }
      : metadata;
  return pageDecision(resolved, identity, { now }).valid_until;
}

/**
 * The relation a principal holds on a Page record before the lifecycle
 * overlay: what deletion disclosure and the lifecycle owner check read.
 */
export function pageRelation(
  metadata: PageMetadataRecord | null | undefined,
  principal: string | null | undefined,
): HeldRelation {
  return heldRelation(pageObject(metadata, principal), principal);
}

/**
 * decide() projected onto the access flags the host and viewer read. The
 * role is the decision's basis, so a read-only credential still reports the
 * role it holds. Grant revision and generation come from pageGrant: a role
 * held through a link audience has no member row and generation 0, as the
 * owner's does.
 */
export function pageAccess(
  metadata: PageMetadataRecord | null | undefined,
  identity: Partial<PagesCompactIdentity> | null | undefined,
  options?: { now?: number },
): PageAccessProjection {
  const grant = pageGrant(metadata, identity?.principal, options?.now);
  const decision = pageDecision(metadata, identity, options);

  const can = (capability: Capability) => decision.capabilities.includes(capability);
  const role = decision.basis.relation ?? "none";
  if (pageState(metadata) === "trashed") {
    // Only someone who may restore a trashed Page sees it, read-only. Members
    // keep their grant generation for restore, but have no current role.
    return {
      ...grant,
      role,
      canRead: can("read"),
      canWrite: can("edit"),
      canComment: can("comment"),
      canManageAccess: can("share"),
      canDelete: can("trash"),
      canRestore: can("restore"),
      canPurge: can("purge"),
      trashed: true,
    };
  }
  return {
    ...grant,
    role,
    // A link audience never creates a durable principal membership.
    ...(decision.basis.via === "organization" && {
      source: holdsOrganizationGrant(metadata, identity, options?.now ?? Date.now())
        ? ("organization" as const)
        : ("domain" as const),
    }),
    ...(decision.basis.via === "link" && { source: "link" as const }),
    ...(decision.basis.via === "project" && { source: "project" as const }),
    ...(decision.basis.via === "parent" && { source: "parent" as const }),
    canRead: can("read"),
    canWrite: can("edit"),
    canComment: can("comment"),
    canManageAccess: can("share"),
    canDelete: can("trash"),
  };
}

/**
 * Prepare one owner-authorized update without changing metadata or storage.
 * Removed principals keep a generation tombstone, so regrant cannot revive an
 * earlier signing key. Other control-plane fields (including invites) survive.
 */
export function proposeAccessUpdate(
  metadata: AccessMetadata,
  identity: Partial<PagesCompactIdentity> | null | undefined,
  input: unknown,
  options?: { now?: number },
): {
  acl: PageAcl & { revision: number; members: Record<string, StoredMemberGrant> };
  changed: boolean;
  principal: string;
  previousRole: MemberRole;
  role: MemberRole;
} {
  if (!pageAccess(metadata, identity, options).canManageAccess)
    throw new AccessError(403, "Only the Page owner can change access");
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new AccessError(400, "Invalid access update");
  const body = input as Record<string, unknown>;
  const principal = validateAccessPrincipal(body.principal);
  if (principal === metadata.owner) throw new AccessError(400, "The Page owner cannot be changed");
  if (
    body.role !== null &&
    (typeof body.role !== "string" || !MEMBER_ROLES.includes(body.role as LinkRole))
  )
    throw new AccessError(400, "Access must be viewer, commenter, editor, or none to remove");
  if (
    typeof body.expected_revision !== "number" ||
    !Number.isSafeInteger(body.expected_revision) ||
    body.expected_revision < 0
  )
    throw new AccessError(400, "expected_revision is required");
  const revision = revisionOf(metadata);
  if (!Number.isSafeInteger(revision) || revision < 0)
    throw new AccessError(500, "Invalid stored access revision");
  if (body.expected_revision !== revision)
    throw new AccessError(409, "Page access changed; refresh and try again");
  const acl = metadata.acl ?? { revision: 0, members: {} };
  const members = acl.members ?? {};
  const previous = own(members, principal) ? members[principal] : undefined;
  const previousRole = previous?.role ?? "none";
  if (
    previous &&
    (!roles.has(previousRole) ||
      !Number.isSafeInteger(previous.generation) ||
      previous.generation < 1)
  )
    throw new AccessError(500, "Invalid stored member grant");

  const role: MemberRole = body.role === null ? "none" : (body.role as LinkRole);
  if (role === previousRole && previous)
    return {
      acl: { ...acl, revision, members },
      changed: false,
      principal,
      previousRole,
      role,
    };
  const memberCount = Object.values(members).filter((member) => member.role !== "none").length;
  if (role !== "none" && previousRole === "none" && memberCount >= MEMBER_LIMIT)
    throw new AccessError(409, "This prototype permits 100 members per Page");
  const generation = (previous?.generation ?? 0) + 1;
  if (!Number.isSafeInteger(generation) || !Number.isSafeInteger(revision + 1))
    throw new AccessError(409, "Page access revision limit reached");
  return {
    acl: {
      ...acl,
      revision: revision + 1,
      members: {
        ...members,
        [principal]: { ...previous, role, generation, changedAtRevision: revision + 1 },
      },
    },
    changed: true,
    principal,
    previousRole,
    role,
  };
}

/**
 * Intersection used while the new host ACL is awaiting its durability barrier.
 */
export function restrictAccessDuringCommit<T extends AccessMetadata>(
  previous: T,
  proposed: AccessMetadata,
) {
  const ranks: Record<PageGrant["role"], number> = {
    none: 0,
    viewer: 1,
    commenter: 2,
    editor: 3,
    owner: 4,
  };

  const members: Record<string, StoredMemberGrant> = { ...previous.acl?.members };
  const proposedMembers = proposed.acl?.members;
  for (const principal of new Set([
    ...Object.keys(previous.acl?.members ?? {}),
    ...Object.keys(proposedMembers ?? {}),
  ])) {
    const before = pageGrant(previous, principal),
      after = pageGrant(proposed, principal);
    if (
      proposedMembers &&
      (ranks[after.role] < ranks[before.role] ||
        (after.role === "none" && own(proposedMembers, principal)))
    )
      members[principal] = proposedMembers[principal];
  }

  const acl: PageAcl = previous.acl ?? {};
  return {
    ...previous,
    acl: {
      ...acl,
      members,
      ...(acl.domainView && {
        domainView: audienceDuringCommit(acl.domainView, proposed.acl?.domainView, {
          same: (a, b) => a.domain === b.domain && a.namespace === b.namespace,
          role: domainViewRole,
        }),
      }),
      ...(acl.organizationAccess && {
        organizationAccess: audienceDuringCommit(
          acl.organizationAccess,
          proposed.acl?.organizationAccess,
          {
            same: (a, b) => a.id === b.id && a.namespace === b.namespace,
            role: (grant) =>
              typeof grant.role === "string" && MEMBER_ROLES.includes(grant.role as LinkRole)
                ? (grant.role as LinkRole)
                : null,
          },
        ),
      }),
      ...(acl.signedInLink && {
        signedInLink: audienceDuringCommit(acl.signedInLink, proposed.acl?.signedInLink, {
          same: (a, b) => a.namespace === b.namespace,
          role: signedInLinkRole,
        }),
      }),
    },
  };
}

/**
 * The link audience grant (company domain, organization or signed-in link) both `before`
 * and `after` allow: `before` when they name the same audience (`same`) and
 * `after`'s role is no weaker, `before` at `after`'s role when it is weaker,
 * and null when the grant goes, names no role, or moves to another audience.
 * `role` reads the role a grant names, or null.
 */
function audienceDuringCommit<T extends { role?: unknown }>(
  before: T,
  after: T | null | undefined,
  { same, role }: { same: (a: T, b: T) => boolean; role: (grant: T) => LinkRole | null },
): T | null {
  const next = after && same(before, after) ? role(after) : null;
  if (!next) return null;
  const beforeRole = role(before);
  return beforeRole !== null && MEMBER_ROLES.indexOf(next) < MEMBER_ROLES.indexOf(beforeRole)
    ? { ...before, role: next }
    : before;
}
