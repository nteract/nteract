// @ts-check
/** A Page shared with an organization, and the audience keys that name a
 * Page's link audience in the listing index.
 *
 * `acl.organizationAccess` is `{ id, name, namespace, role }` or absent: the
 * one organization whose members may open the Page by link, with `role`
 * (viewer, commenter or editor). `name` is the organization's name when the
 * owner chose it, kept for display once the owner can no longer prove
 * membership. Nobody becomes a member through it: a reader's access comes
 * from a membership lease (organization-memberships.mjs) matching `id` in the same
 * `namespace`, and ends with that lease.
 *
 * A Page has at most one link audience: a company domain (`acl.domainView`)
 * or an organization, never both. */
import { identityProvider } from "../identity-provider.mjs";
import { MEMBER_ROLES } from "./access.mjs";
import { configuredDomainView } from "./domain-access.mjs";
import { organizationDirectory } from "./organization-memberships.mjs";

/**
 * @typedef {import("./domain-access.mjs").DomainAccessEnv} DomainAccessEnv
 * @typedef {import("../types/pages.d.ts").PagesCompactIdentity} PagesCompactIdentity
 * @typedef {import("./access.mjs").AccessMetadata} AccessMetadata
 * @typedef {import("./access.mjs").PageAccessProjection} PageAccessProjection
 * @typedef {import("./authz.mjs").LinkRole} LinkRole
 */

/** The listing index's audience key for an organization. A company domain is
 * its own key; a domain never holds a colon, so the two can't collide.
 * @param {string} id
 * @returns {string}
 */
export const organizationAudienceKey = (id) => `org:${encodeURIComponent(id)}`;

/** The Page's organization grant when this deployment's provider reports
 * organizations and the grant is for its account namespace, else null.
 * @param {AccessMetadata | null | undefined} metadata
 * @param {DomainAccessEnv} env
 * @returns {{ id: string; name: string; namespace: string; role: LinkRole } | null}
 */
export function configuredOrganizationAccess(metadata, env) {
  const value = metadata?.acl?.organizationAccess;
  const directoryNamespace = organizationDirectory(env)?.namespace;
  return value &&
    identityProvider(env).organizations &&
    typeof value.id === "string" &&
    value.id &&
    typeof value.name === "string" &&
    typeof value.role === "string" &&
    MEMBER_ROLES.includes(/** @type {LinkRole} */ (value.role)) &&
    typeof value.namespace === "string" &&
    value.namespace === directoryNamespace
    ? {
        id: value.id,
        name: value.name,
        namespace: value.namespace,
        role: /** @type {LinkRole} */ (value.role),
      }
    : null;
}

/** The Page's link audience as the listing index keys it, with the role it
 * grants: `{ key, role }`, or null when it has none.
 * @param {AccessMetadata | null | undefined} metadata
 * @param {DomainAccessEnv} env
 * @returns {{ key: string; role: LinkRole } | null}
 */
export function pageAudience(metadata, env) {
  const organization = configuredOrganizationAccess(metadata, env);
  if (organization)
    return { key: organizationAudienceKey(organization.id), role: organization.role };
  const domain = configuredDomainView(metadata, env);
  return domain ? { key: domain.domain, role: domain.role } : null;
}

/** The audience key a reader opened the Page through, from its access
 * (`pageAccess`): its company domain, or the Page's organization grant. Null
 * for an owner, a member or a Project member.
 * @param {AccessMetadata | null | undefined} metadata
 * @param {Partial<PagesCompactIdentity> | null | undefined} identity
 * @param {Pick<PageAccessProjection, "source">} access
 * @returns {string | null}
 */
export function openedAudienceKey(metadata, identity, access) {
  if (access.source === "organization") {
    const id = metadata?.acl?.organizationAccess?.id;
    return typeof id === "string" ? organizationAudienceKey(id) : null;
  }
  if (access.source === "domain") return identity?.domainAccess?.domain ?? null;
  return null;
}

/** Every audience key `identity` holds a current lease for: its company
 * domain and each of its organizations.
 * @param {Partial<PagesCompactIdentity> | null | undefined} identity
 * @param {number} [now]
 * @returns {string[]}
 */
export function identityAudienceKeys(identity, now = Date.now()) {
  /** @type {string[]} */
  const keys = [];
  const domain = identity?.domainAccess;
  if (domain && typeof domain.expiresAt === "number" && domain.expiresAt > now)
    keys.push(domain.domain);
  for (const lease of identity?.organizations ?? [])
    if (typeof lease.expiresAt === "number" && lease.expiresAt > now)
      keys.push(organizationAudienceKey(lease.id));
  return keys;
}
