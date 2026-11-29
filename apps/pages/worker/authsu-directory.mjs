/** authsu as an organization directory (organization-directory.mjs).
 *
 * An authsu account belongs to exactly one organization, chosen when the
 * account is created and never changed. authsu tells Pages which one in the
 * `oid` claim of the ID token it issues at sign-in. Pages keeps that id in
 * the sealed session bundle (authsu-signin.mjs), because a renewal brings no
 * ID token, and records it as membership evidence at sign-in and at every
 * renewal. From there the existing machinery applies unchanged: the record
 * is keyed by principal, so a browser cookie and a Pages OAuth token (an
 * agent) read the same organization.
 *
 * authsu gives the organization no name in the token, so Pages names it
 * `AUTHSU_ORGANIZATION_NAME`. authsu has no member lookup, so there is no
 * member search.
 *
 * TODO: Show the organization's live name (authsu's `GET /api/org/{id}`), and
 * revisit this when authentication for agents and sandbox organizations is
 * implemented: token introspection may replace this ID-token snapshot. */
import { DirectoryUnavailable, knownCapabilities } from "./organization-directory.mjs";
import { authsuPrincipalNamespace } from "./authsu-config.mjs";

/** What Pages calls an authsu organization: the token carries only its id,
 * which a person wouldn't recognise. */
export const AUTHSU_ORGANIZATION_NAME = "Your organization";

/** The claim authsu puts the account's organization id in, and the one name
 * `verifyOidcIdToken` is asked to pass through. */
export const AUTHSU_ORGANIZATION_CLAIM = "oid";

/** How long, from the exchange that reported it, Pages trusts the
 * organization authsu named: the same 8 hours as a Kilo session. A lease ends
 * with the credential it rides on anyway. */
export const AUTHSU_MEMBERSHIP_SECONDS = 8 * 60 * 60;

const MAX_ORGANIZATION_ID_LENGTH = 128;

/** The organization id in `claims` (an ID token's verified claims, or a stored
 * copy), or undefined when it holds none usable. */
export function authsuOrganizationId(claims) {
  const value =
    claims?.extensionClaims?.[AUTHSU_ORGANIZATION_CLAIM] ?? claims?.[AUTHSU_ORGANIZATION_CLAIM];
  if (typeof value !== "string") return undefined;
  const id = value.trim();
  return id && id.length <= MAX_ORGANIZATION_ID_LENGTH ? id : undefined;
}

/** authsu's organization directory for `env`. `memberships(account)` reads
 * `account.organizationId`, which authsu-signin.mjs sets from the session. */
export function authsuDirectory(env) {
  return Object.freeze({
    provider: "authsu",
    namespace: authsuPrincipalNamespace(env),
    evidenceSeconds: AUTHSU_MEMBERSHIP_SECONDS,
    memberships(account) {
      const id = authsuOrganizationId({ [AUTHSU_ORGANIZATION_CLAIM]: account?.organizationId });
      return {
        organizations: id ? [{ id, name: AUTHSU_ORGANIZATION_NAME }] : [],
        credential: null,
        capabilities: knownCapabilities([]),
      };
    },
    memberPrincipal: () => {
      throw new DirectoryUnavailable();
    },
    async search() {
      throw new DirectoryUnavailable();
    },
    async resolve() {
      throw new DirectoryUnavailable();
    },
  });
}
