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
 * `AUTHSU_ORGANIZATION_NAME`. Issuers offering directory:read also let
 * members search and re-resolve colleagues using their own access grant. */
import { issuerProfilePicture, openServerSecret, sealServerSecret } from "@nteract/session";
import {
  DirectoryUnavailable,
  DirectoryProtocolError,
  DirectoryRateLimited,
  MEMBER_SEARCH,
  retryAfterMs,
} from "./organization-directory.mjs";
import { authsuIssuer, authsuPrincipal, authsuPrincipalNamespace } from "./authsu-config.mjs";
import { authsuFetch, discardBody, readLimited } from "./authsu-http.mjs";

export const DIRECTORY_SCOPE = "directory:read";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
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

const credentialBinding = (issuer, principal, organizationId) =>
  JSON.stringify(["authsu-directory", issuer, principal, organizationId]);

/** Whether a token response grants `directory:read`. Per RFC 6749 §5.1, a
 * refresh response may omit `scope` when unchanged; `inheritedDirectoryScope`
 * carries forward an already-granted capability in that case, while an
 * explicit `scope` without `directory:read` drops it. */
export function hasDirectoryScope(tokens, { inheritedDirectoryScope = false } = {}) {
  if (tokens?.scope === undefined) return inheritedDirectoryScope === true;
  return typeof tokens.scope === "string" && tokens.scope.split(" ").includes(DIRECTORY_SCOPE);
}

// Only the short-lived access token is needed by the directory. The refresh
// token stays with the browser session that owns its rotation.
export async function sealDirectoryAccess(
  env,
  config,
  principal,
  organizationId,
  tokens,
  sentAt,
  options,
) {
  if (!organizationId || !tokens?.access_token || !hasDirectoryScope(tokens, options)) return null;
  return sealServerSecret(
    env,
    { token: tokens.access_token, expiresAt: sentAt + tokens.expires_in * 1000 },
    credentialBinding(config.issuer, principal, organizationId),
  );
}

function configuredIssuer(env) {
  let issuer;
  try {
    issuer = authsuIssuer(env);
  } catch {
    throw new DirectoryUnavailable();
  }
  if (!issuer) throw new DirectoryUnavailable();
  return issuer;
}

async function lookup(env, fetcher, { principal, organizationId, credential }, selector) {
  if (!credential) throw new DirectoryUnavailable();
  if (!UUID.test(organizationId)) return { refused: "request" };
  // A credential can only be opened for the issuer that signed the session.
  const issuer = configuredIssuer(env);
  let grant;
  try {
    grant = await openServerSecret(
      env,
      credential,
      credentialBinding(issuer, principal, organizationId),
    );
  } catch {
    return { refused: "credential" };
  }
  if (grant.expiresAt <= Date.now()) return { refused: "credential" };
  let response;
  try {
    response = await authsuFetch(fetcher, `${issuer}/api/org/${organizationId}/directory`, {
      method: "POST",
      headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json" },
      body: JSON.stringify(selector),
    });
  } catch {
    throw new DirectoryUnavailable();
  }
  if (response.status === 401 || response.status === 403) {
    await discardBody(response);
    return { refused: "credential" };
  }
  if (response.status === 400) {
    await discardBody(response);
    return { refused: "request" };
  }
  if (response.status === 429) {
    await discardBody(response);
    throw new DirectoryRateLimited(retryAfterMs(response.headers.get("retry-after")));
  }
  if (!response.ok) {
    await discardBody(response);
    throw new DirectoryUnavailable();
  }
  let members;
  try {
    ({ members } = JSON.parse(await readLimited(response)));
  } catch {
    throw new DirectoryProtocolError();
  }
  if (
    !Array.isArray(members) ||
    members.length > 10 ||
    members.some(
      (m) =>
        typeof m?.id !== "string" ||
        !UUID.test(m.id) ||
        typeof m.name !== "string" ||
        !m.name.trim() ||
        m.name.length > 128 ||
        /[@＠]/u.test(m.name),
    )
  )
    throw new DirectoryProtocolError();
  return {
    members: members.map(({ id, name, picture }) => ({
      id,
      name,
      imageUrl: issuerProfilePicture(issuer, picture),
      accountId: id,
    })),
  };
}

/** authsu's organization directory for `env`. `memberships(account)` reads
 * `account.organizationId`, which authsu-signin.mjs sets from the session. */
export function authsuDirectory(env, fetcher = fetch) {
  const namespace = authsuPrincipalNamespace(env);
  return Object.freeze({
    provider: "authsu",
    namespace,
    evidenceSeconds: AUTHSU_MEMBERSHIP_SECONDS,
    memberships(account) {
      const id = authsuOrganizationId({ [AUTHSU_ORGANIZATION_CLAIM]: account?.organizationId });
      return {
        organizations: id ? [{ id, name: AUTHSU_ORGANIZATION_NAME }] : [],
        credential: id ? (account?.directoryCredential ?? null) : null,
        capabilities: id && account?.directoryCredential ? [MEMBER_SEARCH] : [],
      };
    },
    memberPrincipal: (id) => authsuPrincipal(namespace, id),
    search(input) {
      return lookup(env, fetcher, input, { query: input.query });
    },
    async resolve(input) {
      if (!input.credential) throw new DirectoryUnavailable();
      if (!UUID.test(input.memberId)) return { member: null };
      const answer = await lookup(env, fetcher, input, { memberId: input.memberId });
      if (answer.refused) return answer;
      if (answer.members.length > 1 || answer.members.some((m) => m.id !== input.memberId))
        throw new DirectoryProtocolError();
      return { member: answer.members[0] ?? null };
    },
  });
}
