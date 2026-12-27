/** A Page shared with an organization, and the audience keys that name a
 * Page's link audience in the listing index.
 *
 * `acl.organizationAccess` is `{ id, name, namespace, role }` or absent: the
 * one organization whose members may open the Page by link, with `role`
 * (viewer, commenter or editor). `name` is the organization's name when the
 * owner chose it, kept for display once the owner can no longer prove
 * membership. Nobody becomes a member through it: a reader's access comes
 * from a membership lease (organization-memberships.ts) matching `id` in the same
 * `namespace`, and ends with that lease.
 *
 * A Page has at most one link audience: a company domain (`acl.domainView`),
 * an organization, or anyone signed in (`acl.signedInLink`). */
import { identityProvider } from "../identity-provider.ts";
import { MEMBER_ROLES } from "./access.ts";
import { configuredDomainView } from "./domain-access.ts";
import { signedInLinkRole } from "./authz.ts";
import { organizationDirectory } from "./organization-memberships.ts";

export type DomainAccessEnv = import("./domain-access.ts").DomainAccessEnv;
export type PagesCompactIdentity = import("../types/pages.d.ts").PagesCompactIdentity;
export type AccessMetadata = import("./access.ts").AccessMetadata;
export type PageAccessProjection = import("./access.ts").PageAccessProjection;
export type LinkRole = import("./authz.ts").LinkRole;

/**
 * The listing index's audience key for an organization. A company domain is
 * its own key; a domain never holds a colon, so the two can't collide.
 */
export const organizationAudienceKey = (id: string): string => `org:${encodeURIComponent(id)}`;

/**
 * The listing index's audience key for a signed-in link. Every account holds
 * it; a listing still names only Pages the account has opened.
 */
export const SIGNED_IN_AUDIENCE_KEY = "link:signed-in";

/**
 * The Page's organization grant when this deployment's provider reports
 * organizations and the grant is for its account namespace, else null.
 */
export function configuredOrganizationAccess(
  metadata: AccessMetadata | null | undefined,
  env: DomainAccessEnv,
): { id: string; name: string; namespace: string; role: LinkRole } | null {
  const value = metadata?.acl?.organizationAccess;
  const directoryNamespace = organizationDirectory(env)?.namespace;
  return value &&
    identityProvider(env).organizations &&
    typeof value.id === "string" &&
    value.id &&
    typeof value.name === "string" &&
    typeof value.role === "string" &&
    MEMBER_ROLES.includes(value.role as LinkRole) &&
    typeof value.namespace === "string" &&
    value.namespace === directoryNamespace
    ? {
        id: value.id,
        name: value.name,
        namespace: value.namespace,
        role: value.role as LinkRole,
      }
    : null;
}

/**
 * The Page's link audience as the listing index keys it, with the role it
 * grants: `{ key, role }`, or null when it has none.
 */
export function pageAudience(
  metadata: AccessMetadata | null | undefined,
  env: DomainAccessEnv,
): { key: string; role: LinkRole } | null {
  const organization = configuredOrganizationAccess(metadata, env);
  if (organization)
    return { key: organizationAudienceKey(organization.id), role: organization.role };
  const domain = configuredDomainView(metadata, env);
  if (domain) return { key: domain.domain, role: domain.role };
  const link = signedInLinkRole(metadata?.acl?.signedInLink);
  return link ? { key: SIGNED_IN_AUDIENCE_KEY, role: link } : null;
}

/**
 * The audience key a reader opened the Page through, from its access
 * (`pageAccess`): its company domain, the Page's organization grant or its
 * signed-in link. Null for an owner, a member or a Project member.
 */
export function openedAudienceKey(
  metadata: AccessMetadata | null | undefined,
  identity: Partial<PagesCompactIdentity> | null | undefined,
  access: Pick<PageAccessProjection, "source">,
): string | null {
  if (access.source === "organization") {
    const id = metadata?.acl?.organizationAccess?.id;
    return typeof id === "string" ? organizationAudienceKey(id) : null;
  }
  if (access.source === "domain") return identity?.domainAccess?.domain ?? null;
  if (access.source === "link") return SIGNED_IN_AUDIENCE_KEY;
  return null;
}

/**
 * Every audience key `identity` holds now: the signed-in link's, and one for
 * each current lease on a company domain or an organization.
 */
export function identityAudienceKeys(
  identity: Partial<PagesCompactIdentity> | null | undefined,
  now: number = Date.now(),
): string[] {
  const keys: string[] = [SIGNED_IN_AUDIENCE_KEY];
  const domain = identity?.domainAccess;
  if (domain && typeof domain.expiresAt === "number" && domain.expiresAt > now)
    keys.push(domain.domain);
  for (const lease of identity?.organizations ?? [])
    if (typeof lease.expiresAt === "number" && lease.expiresAt > now)
      keys.push(organizationAudienceKey(lease.id));
  return keys;
}
