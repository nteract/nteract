// @ts-check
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
 * path that supplied it (direct, project, organization, group). It names the
 * role a credential holds even when the ceiling removed every write.
 */

/**
 * @typedef {"read" | "comment" | "edit" | "share" | "administer" | "trash" | "restore" | "purge" | "create_items" | "manage_members" | "move_within" | "move_out"} Capability
 * @typedef {"page" | "project"} ObjectType
 * @typedef {"owner" | "editor" | "commenter" | "viewer"} Relation
 * @typedef {Relation | "none"} HeldRelation
 * @typedef {"viewer" | "commenter" | "editor" | "none"} MemberRole
 * @typedef {"viewer" | "commenter" | "editor"} LinkRole
 * @typedef {"direct" | "project" | "group" | "organization"} Via
 * @typedef {"active" | "trashed" | "deleted" | "missing"} PageLifecycle
 * @typedef {{ type: string; id: string | null | undefined }} Subject
 * @typedef {{ type: string; id: string; expires_at: number }} Membership
 * @typedef {{
 *   id: string | undefined;
 *   expires_at: number | undefined;
 *   can_write?: boolean;
 *   memberships?: readonly Membership[];
 * }} AuthzPrincipal
 * @typedef {{
 *   owner?: readonly Subject[];
 *   project?: readonly Subject[];
 *   editor?: readonly Subject[];
 *   commenter?: readonly Subject[];
 *   viewer?: readonly Subject[];
 *   removed?: readonly Subject[];
 * }} AuthzRelations
 * @typedef {{
 *   type: "project";
 *   id: string | null | undefined;
 *   revision?: number;
 *   relations?: AuthzRelations;
 *   valid_until?: number;
 *   members?: Record<string, unknown>;
 * }} AuthzContainer
 * @typedef {{
 *   type: ObjectType;
 *   id: string | null;
 *   revision?: number;
 *   lifecycle: PageLifecycle | string;
 *   relations?: AuthzRelations;
 *   container?: AuthzContainer | null;
 * }} AuthzObject
 * @typedef {{ relation: Relation | null; via: Via | null }} DecisionBasis
 * @typedef {{
 *   capabilities: Capability[];
 *   valid_until: number | null;
 *   revision: number;
 *   authority_token: null;
 *   basis: Readonly<DecisionBasis>;
 * }} AuthzDecision
 * @typedef {{ via: Via; until: number }} ReachPath
 * @typedef {{ relation: Relation; grants: readonly Capability[]; via: Via; until: number }} RelationPath
 * @typedef {{ role: MemberRole; generation: number }} MemberRow
 * @typedef {{ domain?: string; namespace?: string; role?: unknown }} DomainViewRecord
 * @typedef {{ id?: string; namespace?: string; role?: unknown }} OrganizationAccessRecord
 * @typedef {{
 *   revision?: number;
 *   members?: Record<string, unknown>;
 *   domainView?: DomainViewRecord | null;
 *   organizationAccess?: OrganizationAccessRecord | null;
 * }} AclRecord
 * @typedef {{
 *   pageId?: string | null;
 *   owner?: string;
 *   deleted?: boolean;
 *   trash?: unknown;
 *   purged?: unknown;
 *   acl?: AclRecord | null;
 *   projectAccess?: AuthzContainer | null;
 * }} PageMetadataRecord
 * @typedef {{
 *   space_id?: string | null;
 *   owner?: string;
 *   acl?: AclRecord | null;
 * }} ProjectRecord
 * @typedef {import("../types/pages.d.ts").PagesCompactIdentity} PagesCompactIdentity
 */

/** Every capability decide() can return. Execute is out of scope for Pages.
 * @type {readonly Capability[]}
 */
export const CAPABILITIES = Object.freeze([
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

/** @type {readonly Capability[]} */
const PAGE_CAPABILITIES = [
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
/** @type {readonly Capability[]} */
const PROJECT_CAPABILITIES = [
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

/** Capabilities per object type; each is a permission of that definition in schema.zed.
 * @type {Readonly<Record<ObjectType, readonly Capability[]>>}
 */
export const OBJECT_CAPABILITIES = Object.freeze({
  page: Object.freeze(PAGE_CAPABILITIES),
  project: Object.freeze(PROJECT_CAPABILITIES),
});

/** What each relation grants on its own object. Mirrors schema.zed.
 * @type {Record<ObjectType, Record<Relation, readonly Capability[]>>}
 */
const GRANTS = {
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

/** What a project relation grants on an item the project holds: the
 * `project->` arrows in schema.zed's page definition.
 * @type {Record<Relation, readonly Capability[]>}
 */
const INHERITED = {
  owner: PAGE_CAPABILITIES,
  editor: ["read", "comment", "edit", "create_items"],
  commenter: ["read", "comment"],
  viewer: ["read"],
};

/** A trashed item keeps these, for principals who may restore it.
 * @type {ReadonlySet<Capability>}
 */
const TRASHED_KEEP = new Set(["read", "administer", "restore", "purge"]);
/** @type {Record<Relation, number>} */
const RANK = { owner: 4, editor: 3, commenter: 2, viewer: 1 };
/** @type {Record<Via, number>} */
const VIA_PREFERENCE = { direct: 0, project: 1, group: 2, organization: 3 };
/** @type {Readonly<DecisionBasis>} */
const NO_BASIS = Object.freeze({ relation: null, via: null });

/**
 * @template T
 * @param {readonly T[] | null | undefined} value
 * @returns {readonly T[]}
 */
const subjects = (value) => (Array.isArray(value) ? value : []);
/**
 * @param {string | undefined} id
 * @returns {{ type: "user"; id: string | undefined }}
 */
const user = (id) => ({ type: "user", id });

/** A leased membership counts only while its lease is current. Built-in
 * company view memberships always carry the email-domain lease's expiry, and
 * organization memberships the organization lease's.
 * @param {AuthzPrincipal} principal
 * @param {Subject} subject
 * @param {number} now
 * @returns {number | null}
 */
function membershipUntil(principal, subject, now) {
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

/** Paths from one relation's subjects to the principal: [{ via, until }].
 * @param {AuthzPrincipal} principal
 * @param {readonly Subject[] | undefined} relation
 * @param {number} now
 * @param {{ exclude?: boolean }} [options]
 * @returns {ReachPath[]}
 */
function reach(principal, relation, now, { exclude = false } = {}) {
  if (exclude) return [];
  /** @type {ReachPath[]} */
  const found = [];
  for (const subject of subjects(relation)) {
    if (subject?.type === "user") {
      if (subject.id === principal.id) found.push({ via: "direct", until: Infinity });
    } else if (subject?.type === "organization" || subject?.type === "group") {
      const until = membershipUntil(principal, subject, now);
      if (until !== null) found.push({ via: subject.type, until });
    }
  }
  return found;
}

/** The leased copy of the item's project, when it matches and is current.
 * @param {AuthzObject} object
 * @param {number} now
 * @returns {AuthzContainer | null}
 */
function containerFor(object, now) {
  const project = subjects(object.relations?.project)[0];
  const container = object.container;
  if (!project || container?.type !== "project" || container.id !== project.id) return null;
  if (container.valid_until !== undefined && !(container.valid_until > now)) return null;
  return container;
}

/** Step 1: every relation path that reaches the principal.
 * @param {AuthzPrincipal} principal
 * @param {AuthzObject} object
 * @param {number} now
 * @returns {RelationPath[]}
 */
function relationPaths(principal, object, now) {
  const relations = object.relations ?? {};
  /** @type {RelationPath[]} */
  const paths = [];
  /**
   * @param {Relation} relation
   * @param {readonly Capability[]} grants
   * @param {readonly ReachPath[]} found
   */
  const add = (relation, grants, found) => {
    for (const path of found) paths.push({ relation, grants, ...path });
  };
  if (object.type === "project") {
    for (const relation of /** @type {const} */ (["owner", "editor", "commenter", "viewer"]))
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
  // them drops only the paths through an organization.
  add("owner", GRANTS.page.owner, reach(principal, relations.owner, now));
  add("editor", GRANTS.page.editor, reach(principal, relations.editor, now, { exclude: removed }));
  add(
    "commenter",
    GRANTS.page.commenter,
    reach(principal, relations.commenter, now, { exclude: removed }),
  );
  add("viewer", GRANTS.page.viewer, reach(principal, relations.viewer, now, { exclude: removed }));
  const container = placed ? containerFor(object, now) : null;
  if (container) {
    const until = container.valid_until ?? Infinity;
    for (const relation of /** @type {const} */ (["owner", "editor", "commenter", "viewer"]))
      for (const path of reach(principal, container.relations?.[relation], now))
        paths.push({
          relation,
          grants: INHERITED[relation],
          via: "project",
          until: Math.min(until, path.until),
        });
  }
  return paths;
}

/** Steps 2 and 3 over a set of paths. Returns capabilities and the basis.
 * @param {readonly RelationPath[]} paths
 * @param {AuthzObject} object
 * @param {AuthzPrincipal} principal
 * @returns {{ capabilities: Capability[]; basis: Readonly<DecisionBasis> }}
 */
function evaluate(paths, object, principal) {
  /** @type {Set<Capability>} */
  let capabilities = new Set(paths.flatMap((path) => path.grants));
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

/**
 * @param {readonly Capability[]} a
 * @param {readonly Capability[]} b
 * @returns {boolean}
 */
const sameSet = (a, b) => a.length === b.length && a.every((name, index) => name === b[index]);

/** The built-in decision. See the module comment for the contract. `actorChain`
 * is carried for attribution; built-in decisions never depend on it, and a
 * verified chain may only narrow a person's capabilities.
 * @param {AuthzPrincipal | null | undefined} principal
 * @param {readonly unknown[]} actorChain
 * @param {AuthzObject | null | undefined} object
 * @param {number} now
 * @returns {AuthzDecision}
 */
export function decide(principal, actorChain, object, now) {
  const revision =
    typeof object?.revision === "number" && Number.isSafeInteger(object.revision)
      ? object.revision
      : 0;
  /** @type {AuthzDecision} */
  const denied = {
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
 * The strongest relation a principal holds on an object through direct or
 * project grants, ignoring lifecycle, credentials and leased memberships.
 * Disclosure of a trashed or deleted item asks this question: the lifecycle
 * overlay removes every capability, but the owner and current grant holders
 * may still learn what happened to it.
 * @param {AuthzObject | null | undefined} object
 * @param {string | null | undefined} principal
 * @returns {HeldRelation}
 */
export function heldRelation(object, principal) {
  if (typeof principal !== "string" || !object) return "none";
  const paths = relationPaths(
    { id: principal, expires_at: Infinity, memberships: [] },
    { ...object, lifecycle: "active" },
    -Infinity,
  );
  return paths.reduce(
    /** @param {HeldRelation} best */
    (best, path) =>
      RANK[path.relation] > (best === "none" ? 0 : RANK[best]) ? path.relation : best,
    /** @type {HeldRelation} */ ("none"),
  );
}

// ---------------------------------------------------------------------------
// Adapters from today's host records. They build decide()'s input; they never
// decide anything themselves.

/** Host lifecycle state of a Page record.
 *
 * A trashed record keeps `deleted: true` so builds that predate Trash treat it
 * as unavailable to every caller. It is distinguished from a permanent
 * deletion by its `trash` entry and the absence of `purged`. Records deleted
 * before Trash existed have neither field and remain permanently deleted.
 * @param {PageMetadataRecord | null | undefined} metadata
 * @returns {PageLifecycle}
 */
export function pageState(metadata) {
  if (!metadata) return "missing";
  if (!metadata.deleted) return "active";
  return metadata.trash && !metadata.purged ? "trashed" : "deleted";
}

/** @type {ReadonlySet<string>} */
const roles = new Set(["viewer", "commenter", "editor", "none"]);

/**
 * @param {unknown} member
 * @returns {MemberRow | null}
 */
function readRow(member) {
  if (!member || typeof member !== "object") return null;
  const row = /** @type {{ role?: unknown; generation?: unknown }} */ (member);
  if (
    typeof row.role !== "string" ||
    !roles.has(row.role) ||
    typeof row.generation !== "number" ||
    !Number.isSafeInteger(row.generation) ||
    row.generation < 1
  )
    return null;
  return { role: /** @type {MemberRole} */ (row.role), generation: row.generation };
}

/** A stored member row, or null when the row is absent or unreadable. Role
 * "none" is a removal tombstone: it keeps the generation so a regrant cannot
 * revive an earlier signing key. One lookup, whatever the ACL's size.
 * @param {Record<string, unknown> | null | undefined} members
 * @param {string} principal
 * @returns {MemberRow | null}
 */
export function memberRow(members, principal) {
  return members && Object.hasOwn(members, principal) ? readRow(members[principal]) : null;
}

/** A company domain as an organization subject. Built-in mode has no tenants: a
 * Page's company audience and a credential's verified email-domain lease
 * name the same organization when namespace and domain both match. Both sides
 * are host-written strings.
 * @param {unknown} namespace
 * @param {unknown} domain
 * @returns {string | null}
 */
const companyOrganization = (namespace, domain) =>
  typeof namespace === "string" && typeof domain === "string"
    ? JSON.stringify([namespace, domain])
    : null;

/** A provider-reported organization as an organization subject: a Page's
 * organization grant and a credential's organization lease name the same one
 * when namespace and id both match. Its three-element key never equals a
 * two-element company key.
 * @param {unknown} namespace
 * @param {unknown} id
 * @returns {string | null}
 */
const accountOrganization = (namespace, id) =>
  typeof namespace === "string" && typeof id === "string" && id
    ? JSON.stringify(["organization", namespace, id])
    : null;
/** @type {ReadonlySet<string>} */
const LINK_ROLES = new Set(["viewer", "commenter", "editor"]);

/** The role a Page's company domain grant (`acl.domainView`) names: its
 * `role`, viewer when it has no `role` field, or null when it names anything
 * else.
 * @param {DomainViewRecord | null | undefined} domainView
 * @returns {LinkRole | null}
 */
export function domainViewRole(domainView) {
  const role = domainView?.role === undefined ? "viewer" : domainView.role;
  return typeof role === "string" && LINK_ROLES.has(role) ? /** @type {LinkRole} */ (role) : null;
}

/**
 * decide()'s object for a Page record, scoped to one principal.
 *
 * The relations hold the owner, the company domain grant and the
 * organization grant each in the relation its role names, and only the
 * principal's own member row, so
 * building one costs a single member lookup however many grants and
 * tombstones the ACL has collected. A viewer, commenter or editor row grants.
 * Any other row (a removal tombstone or an unreadable row) becomes `removed`,
 * which blocks the company domain and organization grants at every role, not
 * Project membership. The optional transient
 * projectAccess comes only from the owner's Catalog placement. The immutable
 * Page owner retains direct authority even when the Project lease expires.
 * @param {PageMetadataRecord | null | undefined} metadata
 * @param {string | null | undefined} principal
 * @returns {AuthzObject}
 */
export function pageObject(metadata, principal) {
  const lifecycle = pageState(metadata);
  /** @type {Subject[]} */
  const editor = [];
  /** @type {Subject[]} */
  const commenter = [];
  /** @type {Subject[]} */
  const viewer = [];
  /** @type {Subject[]} */
  const removed = [];
  const members = metadata?.acl?.members;
  if (typeof principal === "string" && members && Object.hasOwn(members, principal)) {
    const row = readRow(members[principal]);
    if (row?.role === "editor") editor.push(user(principal));
    else if (row?.role === "commenter") commenter.push(user(principal));
    else if (row?.role === "viewer") viewer.push(user(principal));
    else removed.push(user(principal));
  }
  /** @type {Record<LinkRole, Subject[]>} */
  const byRole = { editor, commenter, viewer };
  const domainView = metadata?.acl?.domainView;
  const companyRole = domainViewRole(domainView);
  const company = companyRole && companyOrganization(domainView?.namespace, domainView?.domain);
  if (company && companyRole) byRole[companyRole].push({ type: "organization", id: company });
  const shared = metadata?.acl?.organizationAccess;
  const sharedRole =
    typeof shared?.role === "string" && LINK_ROLES.has(shared.role)
      ? /** @type {LinkRole} */ (shared.role)
      : null;
  const organization = sharedRole && accountOrganization(shared?.namespace, shared?.id);
  if (organization && sharedRole)
    byRole[sharedRole].push({ type: "organization", id: organization });
  const container = principal === metadata?.owner ? null : metadata?.projectAccess;
  return {
    type: "page",
    id: metadata?.pageId ?? null,
    revision: metadata?.acl?.revision ?? 0,
    lifecycle,
    relations: {
      owner: container ? [] : [user(metadata?.owner)],
      project: container ? [{ type: "project", id: container.id }] : [],
      editor,
      commenter,
      viewer,
      removed,
    },
    container: container ?? null,
  };
}

/** decide()'s object for the authoritative Project record: the owner, each
 * member row in the relation its role names, and the organization grant in
 * the relation its role names. A Page in the Project reaches all of them
 * through its `project` container. Projects have no removal tombstone, so a
 * member row and the organization grant combine and the higher role wins.
 * @param {ProjectRecord | null | undefined} record
 * @returns {AuthzObject}
 */
export function projectObject(record) {
  /** @type {{ owner: Subject[]; editor: Subject[]; commenter: Subject[]; viewer: Subject[] }} */
  const relations = {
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
      ? /** @type {LinkRole} */ (shared.role)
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
 * @param {Partial<PagesCompactIdentity> | null | undefined} identity
 * @returns {AuthzPrincipal}
 */
export function principalOf(identity) {
  /** @type {Membership[]} */
  const memberships = [];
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

/** Whether `identity` holds a current lease for the Page's organization
 * grant: what tells a role held through it from one held through company
 * view, which reach the principal by the same `organization` path.
 * @param {PageMetadataRecord | null | undefined} metadata
 * @param {Partial<PagesCompactIdentity> | null | undefined} identity
 * @param {number} now
 * @returns {boolean}
 */
export function holdsOrganizationGrant(metadata, identity, now) {
  const shared = metadata?.acl?.organizationAccess;
  const id = shared && accountOrganization(shared.namespace, shared.id);
  return !!id && membershipUntil(principalOf(identity), { type: "organization", id }, now) !== null;
}

/** No verified delegation exists in this build. Driver labels (`x-operator`,
 * `x-pages-driver`) are attribution only and never enter the chain.
 * @type {readonly unknown[]}
 */
export const NO_ACTOR_CHAIN = Object.freeze([]);
