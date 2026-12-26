/**
 * The authorization seam.
 *
 *   decide(principal, actorChain, object, now)
 *     -> { capabilities, valid_until, revision, authority_token, basis }
 *
 * decide() is pure and synchronous. It reads only the relation snapshot the
 * item host already holds: the item's own ACL, a copy of its project's ACL,
 * and the item's lifecycle. Policy hooks call it per frame, so it never
 * awaits, fetches or reads a clock. The host resolves the Project copy from
 * authoritative Catalog placement and bounds it with a transient lease.
 *
 * Three steps, in this order:
 *
 *  1. Relations. The paths through `object.relations` and `object.container`
 *     that reach the principal, per authz/schema.zed.
 *  2. Lifecycle overlay. nteract owns lifecycle. A trashed item keeps only
 *     read, restore and purge, and only for principals who may restore it; a
 *     deleted or missing item grants nothing. No relation can reopen a
 *     trashed item, because this runs after every relation.
 *  3. Credential ceiling. A credential without write keeps only read.
 *
 * `revision` is nteract's own increasing ACL revision, the fence that writes
 * compare. `authority_token` is an opaque consistency token from a host's
 * relationship service (a SpiceDB ZedToken, for example). The built-in
 * implementation has none and returns null; nothing stores or round-trips it
 * yet, and nothing may compare it for ordering.
 *
 * `basis` explains the decision for nteract's own labels: the strongest
 * relation that survived the lifecycle overlay (owner, editor, commenter,
 * viewer) and the
 * path that supplied it (direct, project, organization, group, link). It names
 * the role a credential holds even when the ceiling removed every write.
 */

export type Capability =
  | "read"
  | "comment"
  | "edit"
  | "share"
  | "administer"
  | "trash"
  | "restore"
  | "purge"
  | "create_items"
  | "manage_members"
  | "move_within"
  | "move_out";
export type ObjectType = "page" | "project";
export type Relation = "owner" | "editor" | "commenter" | "viewer";
export type HeldRelation = Relation | "none";
export type MemberRole = "viewer" | "commenter" | "editor" | "none";
export type LinkRole = "viewer" | "commenter" | "editor";
export type Via = "direct" | "project" | "parent" | "group" | "organization" | "link";
export type PageLifecycle = "active" | "trashed" | "deleted" | "missing";
export type Subject = { type: string; id: string | null | undefined };
export type Membership = { type: string; id: string; expires_at: number };
export type AuthzPrincipal = {
  id: string | undefined;
  expires_at: number | undefined;
  can_write?: boolean;
  memberships?: readonly Membership[];
  /** Set by heldRelation: a signed-in link's `user:*` subject does not count. */
  ignore_links?: boolean;
};
export type AuthzRelations = {
  owner?: readonly Subject[];
  project?: readonly Subject[];
  parent?: readonly Subject[];
  editor?: readonly Subject[];
  commenter?: readonly Subject[];
  viewer?: readonly Subject[];
  removed?: readonly Subject[];
};
export type AuthzContainer = {
  type: "project";
  id: string | null | undefined;
  revision?: number;
  relations?: AuthzRelations;
  valid_until?: number;
  members?: Record<string, unknown>;
};
export type AuthzAncestor = {
  type: "page";
  id: string | null | undefined;
  revision?: number;
  relations?: AuthzRelations;
  valid_until?: number;
  members?: Record<string, unknown>;
  invites?: Record<string, unknown>;
  domainView?: DomainViewRecord | null;
  organizationAccess?: (OrganizationAccessRecord & { name?: string }) | null;
  signedInLink?: SignedInLinkRecord | null;
  title?: string;
};
export type AuthzObject = {
  type: ObjectType;
  id: string | null;
  revision?: number;
  lifecycle: PageLifecycle | string;
  relations?: AuthzRelations;
  container?: AuthzContainer | null;
  ancestors?: readonly AuthzAncestor[] | null;
};
export type DecisionBasis = { relation: Relation | null; via: Via | null };
export type AuthzDecision = {
  capabilities: Capability[];
  valid_until: number | null;
  revision: number;
  authority_token: null;
  basis: Readonly<DecisionBasis>;
};
export type ReachPath = { via: Via; until: number };
export type RelationPath = {
  relation: Relation;
  grants: readonly Capability[];
  via: Via;
  until: number;
};
export type MemberRow = { role: MemberRole; generation: number };
export type DomainViewRecord = { domain?: string; namespace?: string; role?: unknown };
export type OrganizationAccessRecord = { id?: string; namespace?: string; role?: unknown };
export type SignedInLinkRole = "viewer" | "commenter";
export type SignedInLinkRecord = { namespace?: string; role?: unknown };
export type AclRecord = {
  revision?: number;
  members?: Record<string, unknown>;
  invites?: Record<string, unknown>;
  domainView?: DomainViewRecord | null;
  organizationAccess?: OrganizationAccessRecord | null;
  signedInLink?: SignedInLinkRecord | null;
};
export type PageMetadataRecord = {
  pageId?: string | null;
  owner?: string;
  deleted?: boolean;
  trash?: unknown;
  purged?: unknown;
  acl?: AclRecord | null;
  projectAccess?: AuthzContainer | null;
  parentAccess?: readonly AuthzAncestor[] | null;
};
export type ProjectRecord = {
  space_id?: string | null;
  owner?: string;
  acl?: AclRecord | null;
};
export type AncestorRecord = {
  page_id?: string | null;
  owner?: string;
  title?: string;
  acl?: AclRecord | null;
};
export type PagesCompactIdentity = import("../types/pages.d.ts").PagesCompactIdentity;

/**
 * Every capability decide() can return. Execute is out of scope for Pages.
 */
export const CAPABILITIES: readonly Capability[] = Object.freeze([
  "read",
  "comment",
  "edit",
  "share",
  "administer",
  "trash",
  "restore",
  "purge",
  "create_items",
  "manage_members",
  "move_within",
  "move_out",
]);

const PAGE_CAPABILITIES: readonly Capability[] = [
  "read",
  "comment",
  "edit",
  "share",
  "administer",
  "trash",
  "restore",
  "purge",
  "create_items",
  "move_within",
  "move_out",
];

const PROJECT_CAPABILITIES: readonly Capability[] = [
  "read",
  "edit",
  "share",
  "administer",
  "trash",
  "restore",
  "purge",
  "create_items",
  "manage_members",
  "move_within",
  "move_out",
];

/**
 * Capabilities per object type; each is a permission of that definition in schema.zed.
 */
export const OBJECT_CAPABILITIES: Readonly<Record<ObjectType, readonly Capability[]>> =
  Object.freeze({
    page: Object.freeze(PAGE_CAPABILITIES),
    project: Object.freeze(PROJECT_CAPABILITIES),
  });

/**
 * What each relation grants on its own object. Mirrors schema.zed.
 */
const GRANTS: Record<ObjectType, Record<Relation, readonly Capability[]>> = {
  page: {
    owner: PAGE_CAPABILITIES,
    editor: ["read", "comment", "edit"],
    commenter: ["read", "comment"],
    viewer: ["read"],
  },
  project: {
    owner: PROJECT_CAPABILITIES,
    editor: ["read", "create_items"],
    commenter: ["read"],
    viewer: ["read"],
  },
};

/**
 * What a project relation grants on an item the project holds: the
 * `project->` arrows in schema.zed's page definition.
 */
const INHERITED: Record<Relation, readonly Capability[]> = {
  owner: PAGE_CAPABILITIES,
  editor: ["read", "comment", "edit", "create_items"],
  commenter: ["read", "comment"],
  viewer: ["read"],
};

/**
 * What an ancestor Page relation grants on a descendant: the
 * `parent->inherited_*` arrows in schema.zed's page definition.
 */
const PARENT_INHERITED: Record<LinkRole, readonly Capability[]> = {
  editor: ["read", "comment", "edit"],
  commenter: ["read", "comment"],
  viewer: ["read"],
};

/**
 * A trashed item keeps these, for principals who may restore it.
 */
const TRASHED_KEEP: ReadonlySet<Capability> = new Set(["read", "administer", "restore", "purge"]);

const RANK: Record<Relation, number> = { owner: 4, editor: 3, commenter: 2, viewer: 1 };

const VIA_PREFERENCE: Record<Via, number> = {
  direct: 0,
  project: 1,
  parent: 2,
  group: 3,
  organization: 4,
  link: 5,
};

const NO_BASIS: Readonly<DecisionBasis> = Object.freeze({ relation: null, via: null });

const subjects = <T>(value: readonly T[] | null | undefined): readonly T[] =>
  Array.isArray(value) ? value : [];

/** Any signed-in account: SpiceDB's wildcard subject, `user:*`. */
const ANY_USER = "*";

const user = (id: string | undefined): { type: "user"; id: string | undefined } => ({
  type: "user",
  id,
});

/**
 * A leased membership counts only while its lease is current. Built-in
 * company view memberships always carry the email-domain lease's expiry, and
 * organization memberships the organization lease's.
 */
function membershipUntil(principal: AuthzPrincipal, subject: Subject, now: number): number | null {
  for (const membership of subjects(principal.memberships)) {
    if (
      membership?.type === subject.type &&
      membership.id === subject.id &&
      Number.isFinite(membership.expires_at) &&
      membership.expires_at > now
    )
      return membership.expires_at;
  }
  return null;
}

/**
 * Paths from one relation's subjects to the principal: [{ via, until }].
 * `links` is true only for a Page's viewer and commenter relations, the two
 * that accept `user:*` in schema.zed; anywhere else that subject reaches no one.
 */
function reach(
  principal: AuthzPrincipal,
  relation: readonly Subject[] | undefined,
  now: number,
  { exclude = false, links = false }: { exclude?: boolean; links?: boolean } = {},
): ReachPath[] {
  if (exclude) return [];

  const found: ReachPath[] = [];
  for (const subject of subjects(relation)) {
    if (subject?.type === "user") {
      if (subject.id === ANY_USER) {
        if (links && !principal.ignore_links) found.push({ via: "link", until: Infinity });
      } else if (subject.id === principal.id) found.push({ via: "direct", until: Infinity });
    } else if (subject?.type === "organization" || subject?.type === "group") {
      const until = membershipUntil(principal, subject, now);
      if (until !== null) found.push({ via: subject.type, until });
    }
  }
  return found;
}

/**
 * The leased copy of the item's project, when it matches and is current.
 */
function containerFor(object: AuthzObject, now: number): AuthzContainer | null {
  const project = subjects(object.relations?.project)[0];
  const container = object.container;
  if (!project || container?.type !== "project" || container.id !== project.id) return null;
  if (container.valid_until !== undefined && !(container.valid_until > now)) return null;
  return container;
}

/**
 * Step 1: every relation path that reaches the principal.
 */
function relationPaths(
  principal: AuthzPrincipal,
  object: AuthzObject,
  now: number,
): RelationPath[] {
  const relations = object.relations ?? {};

  const paths: RelationPath[] = [];

  const add = (relation: Relation, grants: readonly Capability[], found: readonly ReachPath[]) => {
    for (const path of found) paths.push({ relation, grants, ...path });
  };
  if (object.type === "project") {
    for (const relation of ["owner", "editor", "commenter", "viewer"] as const)
      add(relation, GRANTS.project[relation], reach(principal, relations[relation], now));
    return paths;
  }
  // An item has a project or an owner, never both. Fail closed on both.
  const owned = subjects(relations.owner).length > 0;
  const placed = subjects(relations.project).length > 0;
  if (owned && placed) return paths;
  const removed = subjects(relations.removed).some(
    (subject) => subject?.type === "user" && subject.id === principal.id,
  );
  // A removed principal holds no direct row in these relations, so excluding
  // them drops only the paths through a link audience.
  add("owner", GRANTS.page.owner, reach(principal, relations.owner, now));
  add("editor", GRANTS.page.editor, reach(principal, relations.editor, now, { exclude: removed }));
  add(
    "commenter",
    GRANTS.page.commenter,
    reach(principal, relations.commenter, now, { exclude: removed, links: true }),
  );
  add(
    "viewer",
    GRANTS.page.viewer,
    reach(principal, relations.viewer, now, { exclude: removed, links: true }),
  );
  const container = placed ? containerFor(object, now) : null;
  if (container) {
    const until = container.valid_until ?? Infinity;
    for (const relation of ["owner", "editor", "commenter", "viewer"] as const)
      for (const path of reach(principal, container.relations?.[relation], now))
        paths.push({
          relation,
          grants: INHERITED[relation],
          via: "project",
          until: Math.min(until, path.until),
        });
  }
  const parent = subjects(relations.parent)[0];
  if (parent && Array.isArray(object.ancestors) && object.ancestors.length > 0) {
    const first = object.ancestors[0];
    if (first?.type === "page" && first.id === parent.id) {
      for (const ancestor of object.ancestors) {
        if (ancestor?.type !== "page") break;
        if (ancestor.valid_until !== undefined && !(ancestor.valid_until > now)) break;
        const until = ancestor.valid_until ?? Infinity;
        const ancestorRemoved = subjects<Subject>(ancestor.relations?.removed).some(
          (subject) => subject?.type === "user" && subject.id === principal.id,
        );
        for (const relation of ["editor", "commenter", "viewer"] as const)
          for (const path of reach(principal, ancestor.relations?.[relation], now, {
            exclude: ancestorRemoved,
            links: relation !== "editor",
          }))
            paths.push({
              relation,
              grants: PARENT_INHERITED[relation],
              via: "parent",
              until: Math.min(until, path.until),
            });
      }
    }
  }
  return paths;
}

/**
 * Steps 2 and 3 over a set of paths. Returns capabilities and the basis.
 */
function evaluate(
  paths: readonly RelationPath[],
  object: AuthzObject,
  principal: AuthzPrincipal,
): { capabilities: Capability[]; basis: Readonly<DecisionBasis> } {
  let capabilities: Set<Capability> = new Set(paths.flatMap((path) => path.grants));
  let basisPaths = paths;
  if (object.lifecycle === "trashed") {
    if (!capabilities.has("restore")) capabilities = new Set();
    else capabilities = new Set([...capabilities].filter((name) => TRASHED_KEEP.has(name)));
    basisPaths = capabilities.size ? paths.filter((path) => path.grants.includes("restore")) : [];
  } else if (object.lifecycle !== "active") {
    capabilities = new Set();
    basisPaths = [];
  }
  const basis = basisPaths.reduce(
    (best, path) =>
      !best.relation ||
      !best.via ||
      RANK[path.relation] > RANK[best.relation] ||
      (RANK[path.relation] === RANK[best.relation] &&
        VIA_PREFERENCE[path.via] < VIA_PREFERENCE[best.via])
        ? { relation: path.relation, via: path.via }
        : best,
    NO_BASIS,
  );
  if (principal.can_write !== true)
    capabilities = new Set([...capabilities].filter((name) => name === "read"));
  const order = OBJECT_CAPABILITIES[object.type];
  return { capabilities: order.filter((name) => capabilities.has(name)), basis };
}

const sameSet = (a: readonly Capability[], b: readonly Capability[]): boolean =>
  a.length === b.length && a.every((name, index) => name === b[index]);

/**
 * The built-in decision. See the module comment for the contract. `actorChain`
 * is carried for attribution; built-in decisions never depend on it, and a
 * verified chain may only narrow a person's capabilities.
 */
export function decide(
  principal: AuthzPrincipal | null | undefined,
  actorChain: readonly unknown[],
  object: AuthzObject | null | undefined,
  now: number,
): AuthzDecision {
  const revision =
    typeof object?.revision === "number" && Number.isSafeInteger(object.revision)
      ? object.revision
      : 0;

  const denied: AuthzDecision = {
    capabilities: [],
    valid_until: null,
    revision,
    authority_token: null,
    basis: NO_BASIS,
  };
  if (!object || !OBJECT_CAPABILITIES[object.type]) return denied;
  const expiresAt = principal?.expires_at;
  if (
    !principal ||
    typeof principal.id !== "string" ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt) ||
    !(expiresAt > now)
  )
    return denied;
  const paths = relationPaths(principal, object, now);
  const { capabilities, basis } = evaluate(paths, object, principal);
  if (!capabilities.length) return { ...denied, basis };
  // The decision holds until the credential expires or the first lease whose
  // loss would change the capabilities, whichever comes first.
  let validUntil = expiresAt;
  for (const until of [...new Set(paths.map((path) => path.until))].sort((a, b) => a - b)) {
    if (!(until < validUntil)) break;
    const remaining = evaluate(
      paths.filter((path) => path.until > until),
      object,
      principal,
    ).capabilities;
    if (!sameSet(remaining, capabilities)) {
      validUntil = until;
      break;
    }
  }
  return { capabilities, valid_until: validUntil, revision, authority_token: null, basis };
}

/**
 * The strongest relation a principal holds on an object through direct,
 * project or parent grants, ignoring lifecycle, credentials, leased memberships
 * and signed-in links.
 * Disclosure of a trashed or deleted item asks this question: the lifecycle
 * overlay removes every capability, but the owner and current grant holders
 * may still learn what happened to it.
 */
export function heldRelation(
  object: AuthzObject | null | undefined,
  principal: string | null | undefined,
): HeldRelation {
  if (typeof principal !== "string" || !object) return "none";
  const paths = relationPaths(
    { id: principal, expires_at: Infinity, memberships: [], ignore_links: true },
    { ...object, lifecycle: "active" },
    -Infinity,
  );
  return paths.reduce(
    (best: HeldRelation, path) =>
      RANK[path.relation] > (best === "none" ? 0 : RANK[best]) ? path.relation : best,
    "none" as HeldRelation,
  );
}

// ---------------------------------------------------------------------------
// Adapters from today's host records. They build decide()'s input; they never
// decide anything themselves.

/**
 * Host lifecycle state of a Page record.
 *
 * A trashed record keeps `deleted: true` so builds that predate Trash treat it
 * as unavailable to every caller. It is distinguished from a permanent
 * deletion by its `trash` entry and the absence of `purged`. Records deleted
 * before Trash existed have neither field and remain permanently deleted.
 */
export function pageState(metadata: PageMetadataRecord | null | undefined): PageLifecycle {
  if (!metadata) return "missing";
  if (!metadata.deleted) return "active";
  return metadata.trash && !metadata.purged ? "trashed" : "deleted";
}

const roles: ReadonlySet<string> = new Set(["viewer", "commenter", "editor", "none"]);

function readRow(member: unknown): MemberRow | null {
  if (!member || typeof member !== "object") return null;
  const row = member as { role?: unknown; generation?: unknown };
  if (
    typeof row.role !== "string" ||
    !roles.has(row.role) ||
    typeof row.generation !== "number" ||
    !Number.isSafeInteger(row.generation) ||
    row.generation < 1
  )
    return null;
  return { role: row.role as MemberRole, generation: row.generation };
}

/**
 * A stored member row, or null when the row is absent or unreadable. Role
 * "none" is a removal tombstone: it keeps the generation so a regrant cannot
 * revive an earlier signing key. One lookup, whatever the ACL's size.
 */
export function memberRow(
  members: Record<string, unknown> | null | undefined,
  principal: string,
): MemberRow | null {
  return members && Object.hasOwn(members, principal) ? readRow(members[principal]) : null;
}

/**
 * A company domain as an organization subject. Built-in mode has no tenants: a
 * Page's company audience and a credential's verified email-domain lease
 * name the same organization when namespace and domain both match. Both sides
 * are host-written strings.
 */
const companyOrganization = (namespace: unknown, domain: unknown): string | null =>
  typeof namespace === "string" && typeof domain === "string"
    ? JSON.stringify([namespace, domain])
    : null;

/**
 * A provider-reported organization as an organization subject: a Page's
 * organization grant and a credential's organization lease name the same one
 * when namespace and id both match. Its three-element key never equals a
 * two-element company key.
 */
const accountOrganization = (namespace: unknown, id: unknown): string | null =>
  typeof namespace === "string" && typeof id === "string" && id
    ? JSON.stringify(["organization", namespace, id])
    : null;

const LINK_ROLES: ReadonlySet<string> = new Set(["viewer", "commenter", "editor"]);

/**
 * The role a Page's company domain grant (`acl.domainView`) names: its
 * `role`, viewer when it has no `role` field, or null when it names anything
 * else.
 */
export function domainViewRole(domainView: DomainViewRecord | null | undefined): LinkRole | null {
  const role = domainView?.role === undefined ? "viewer" : domainView.role;
  return typeof role === "string" && LINK_ROLES.has(role) ? (role as LinkRole) : null;
}

/**
 * The role a Page's signed-in link grant (`acl.signedInLink`) names: viewer or
 * commenter, or null for anything else. The grant never edits.
 */
export function signedInLinkRole(
  link: SignedInLinkRecord | null | undefined,
): SignedInLinkRole | null {
  return link?.role === "viewer" || link?.role === "commenter" ? link.role : null;
}

/**
 * `namespace` is the caller's authenticated namespace. A signed-in link
 * reaches only accounts of the namespace it was set in, so without one the
 * relations hold no link.
 */
function scopedPageRelations(
  acl: AclRecord | null | undefined,
  principal: string | null | undefined,
  namespace?: string,
): {
  editor: Subject[];
  commenter: Subject[];
  viewer: Subject[];
  removed: Subject[];
} {
  const editor: Subject[] = [];
  const commenter: Subject[] = [];
  const viewer: Subject[] = [];
  const removed: Subject[] = [];
  const members = acl?.members;
  if (typeof principal === "string" && members && Object.hasOwn(members, principal)) {
    const row = readRow(members[principal]);
    if (row?.role === "editor") editor.push(user(principal));
    else if (row?.role === "commenter") commenter.push(user(principal));
    else if (row?.role === "viewer") viewer.push(user(principal));
    else removed.push(user(principal));
  }
  const byRole: Record<LinkRole, Subject[]> = { editor, commenter, viewer };
  const domainView = acl?.domainView;
  const companyRole = domainViewRole(domainView);
  const company = companyRole && companyOrganization(domainView?.namespace, domainView?.domain);
  if (company && companyRole) byRole[companyRole].push({ type: "organization", id: company });
  const shared = acl?.organizationAccess;
  const sharedRole =
    typeof shared?.role === "string" && LINK_ROLES.has(shared.role)
      ? (shared.role as LinkRole)
      : null;
  const organization = sharedRole && accountOrganization(shared?.namespace, shared?.id);
  if (organization && sharedRole)
    byRole[sharedRole].push({ type: "organization", id: organization });
  const linkRole = signedInLinkRole(acl?.signedInLink);
  if (linkRole && namespace && acl?.signedInLink?.namespace === namespace)
    byRole[linkRole].push(user(ANY_USER));
  return { editor, commenter, viewer, removed };
}

/**
 * decide()'s object for a Page record, scoped to one principal.
 *
 * The relations hold the owner, the company domain grant, the organization
 * grant and the signed-in link each in the relation its role names, and only
 * the principal's own member row, so
 * building one costs a single member lookup however many grants and
 * tombstones the ACL has collected. A viewer, commenter or editor row grants.
 * Any other row (a removal tombstone or an unreadable row) becomes `removed`,
 * which blocks every link audience at every role, not
 * Project or ancestor Page grants. The optional transient
 * projectAccess and parentAccess come only from the owner's Catalog placement.
 * The immutable Page owner retains direct authority even when leases expire.
 * `namespace` is the caller's authenticated namespace (scopedPageRelations).
 */
export function pageObject(
  metadata: PageMetadataRecord | null | undefined,
  principal: string | null | undefined,
  namespace?: string,
): AuthzObject {
  const lifecycle = pageState(metadata);
  const { editor, commenter, viewer, removed } = scopedPageRelations(
    metadata?.acl,
    principal,
    namespace,
  );
  const isOwner = principal === metadata?.owner;
  const container = isOwner ? null : metadata?.projectAccess;
  const rawAncestors = isOwner ? null : metadata?.parentAccess;
  const ancestors =
    Array.isArray(rawAncestors) && rawAncestors.length > 0
      ? rawAncestors.map((ancestor) => {
          const hasAclFields =
            ancestor.members !== undefined ||
            ancestor.domainView !== undefined ||
            ancestor.organizationAccess !== undefined ||
            ancestor.signedInLink !== undefined;
          return hasAclFields
            ? {
                ...ancestor,
                relations: scopedPageRelations(
                  {
                    members: ancestor.members,
                    domainView: ancestor.domainView,
                    organizationAccess: ancestor.organizationAccess,
                    signedInLink: ancestor.signedInLink,
                  },
                  principal,
                  namespace,
                ),
              }
            : ancestor;
        })
      : null;
  const firstParent = ancestors?.[0]?.id;
  return {
    type: "page",
    id: metadata?.pageId ?? null,
    revision: metadata?.acl?.revision ?? 0,
    lifecycle,
    relations: {
      owner: container ? [] : [user(metadata?.owner)],
      project: container ? [{ type: "project", id: container.id }] : [],
      ...(firstParent ? { parent: [{ type: "page", id: firstParent }] } : {}),
      editor,
      commenter,
      viewer,
      removed,
    },
    container: container ?? null,
    ...(ancestors ? { ancestors } : {}),
  };
}

/**
 * decide()'s ancestor snapshot for a parent Page policy record: its member
 * rows, removal tombstones, link audience grants and pending invites.
 * Descendant Pages reach these through their `parent` chain. `relations` leaves
 * the signed-in link out because it depends on the caller's namespace;
 * pageObject adds it from `signedInLink`.
 */
export function ancestorObject(record: AncestorRecord | null | undefined): AuthzAncestor {
  const relations: {
    editor: Subject[];
    commenter: Subject[];
    viewer: Subject[];
    removed: Subject[];
  } = {
    editor: [],
    commenter: [],
    viewer: [],
    removed: [],
  };
  const members = record?.acl?.members;
  for (const principal of Object.keys(members ?? {})) {
    const row = memberRow(members, principal);
    if (row && row.role !== "none") relations[row.role].push(user(principal));
    else relations.removed.push(user(principal));
  }
  const domainView = record?.acl?.domainView;
  const companyRole = domainViewRole(domainView);
  const company = companyRole && companyOrganization(domainView?.namespace, domainView?.domain);
  if (company && companyRole) relations[companyRole].push({ type: "organization", id: company });
  const shared = record?.acl?.organizationAccess;
  const sharedRole =
    typeof shared?.role === "string" && LINK_ROLES.has(shared.role)
      ? (shared.role as LinkRole)
      : null;
  const organization = sharedRole && accountOrganization(shared?.namespace, shared?.id);
  if (organization && sharedRole)
    relations[sharedRole].push({ type: "organization", id: organization });
  return {
    type: "page",
    id: record?.page_id ?? null,
    revision: record?.acl?.revision ?? 0,
    relations,
    ...(members ? { members } : {}),
    ...(record?.acl?.invites ? { invites: record.acl.invites } : {}),
    ...(domainView ? { domainView } : {}),
    ...(shared ? { organizationAccess: shared } : {}),
    ...(record?.acl?.signedInLink ? { signedInLink: record.acl.signedInLink } : {}),
    ...(typeof record?.title === "string" ? { title: record.title } : {}),
  };
}

/**
 * decide()'s object for the authoritative Project record: the owner, each
 * member row in the relation its role names, and the organization grant in
 * the relation its role names. A Page in the Project reaches all of them
 * through its `project` container. Projects have no removal tombstone, so a
 * member row and the organization grant combine and the higher role wins.
 */
export function projectObject(
  record: ProjectRecord | null | undefined,
): AuthzObject & { type: "project" } {
  const relations: {
    owner: Subject[];
    editor: Subject[];
    commenter: Subject[];
    viewer: Subject[];
  } = {
    owner: record ? [user(record.owner)] : [],
    editor: [],
    commenter: [],
    viewer: [],
  };
  const members = record?.acl?.members;
  for (const principal of Object.keys(members ?? {})) {
    const row = memberRow(members, principal);
    if (row && row.role !== "none") relations[row.role].push(user(principal));
  }
  const shared = record?.acl?.organizationAccess;
  const sharedRole =
    typeof shared?.role === "string" && LINK_ROLES.has(shared.role)
      ? (shared.role as LinkRole)
      : null;
  const organization = sharedRole && accountOrganization(shared?.namespace, shared?.id);
  if (organization && sharedRole)
    relations[sharedRole].push({ type: "organization", id: organization });
  return {
    type: "project",
    id: record?.space_id ?? null,
    revision: record?.acl?.revision ?? 0,
    lifecycle: record ? "active" : "missing",
    relations,
    container: null,
  };
}

/**
 * decide()'s principal for an authenticated identity. The credential's write
 * scope is its ceiling. Its memberships are its leases: a verified company
 * email-domain lease and one lease per organization the provider reported.
 * Each counts only when it was issued for the identity's own namespace.
 */
export function principalOf(
  identity: Partial<PagesCompactIdentity> | null | undefined,
): AuthzPrincipal {
  const memberships: Membership[] = [];
  const evidence = identity?.domainAccess;
  const evidenceExpiresAt = evidence?.expiresAt;
  const company =
    evidence &&
    identity?.namespace === evidence.namespace &&
    typeof evidenceExpiresAt === "number" &&
    Number.isFinite(evidenceExpiresAt) &&
    companyOrganization(evidence.namespace, evidence.domain);
  if (company && typeof evidenceExpiresAt === "number")
    memberships.push({ type: "organization", id: company, expires_at: evidenceExpiresAt });
  for (const lease of subjects(identity?.organizations)) {
    const leaseExpiresAt = lease?.expiresAt;
    const organization =
      identity?.namespace === lease?.namespace &&
      typeof leaseExpiresAt === "number" &&
      Number.isFinite(leaseExpiresAt) &&
      accountOrganization(lease.namespace, lease.id);
    if (organization && typeof leaseExpiresAt === "number")
      memberships.push({ type: "organization", id: organization, expires_at: leaseExpiresAt });
  }
  return {
    id: identity?.principal,
    expires_at: identity?.expiresAt,
    can_write: !!identity?.canWrite,
    memberships,
  };
}

/**
 * Whether `identity` holds a current lease for the Page's organization
 * grant: what tells a role held through it from one held through company
 * view, which reach the principal by the same `organization` path.
 */
export function holdsOrganizationGrant(
  metadata: PageMetadataRecord | null | undefined,
  identity: Partial<PagesCompactIdentity> | null | undefined,
  now: number,
): boolean {
  const shared = metadata?.acl?.organizationAccess;
  const id = shared && accountOrganization(shared.namespace, shared.id);
  return !!id && membershipUntil(principalOf(identity), { type: "organization", id }, now) !== null;
}

/**
 * No verified delegation exists in this build. Driver labels (`x-operator`,
 * `x-pages-driver`) are attribution only and never enter the chain.
 */
export const NO_ACTOR_CHAIN: readonly unknown[] = Object.freeze([]);
