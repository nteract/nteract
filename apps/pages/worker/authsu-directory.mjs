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
 * `AUTHSU_ORGANIZATION_NAME`. Searching and re-resolving colleagues needs a
 * directory credential for authsu's own API. The access token Pages holds is
 * for the Pages app resource and is no good there, so Pages trades it for one
 * by RFC 8693 token exchange (`exchangeForDirectoryToken`), as the app client
 * with `PAGES_AUTHSU_CLIENT_SECRET`. The exchanged token lives five minutes and
 * is never refreshed: it is exchanged again at each sign-in and renewal, from
 * the access token that code or refresh response brought, and sealed here.
 * Without the secret, or when authsu refuses or can't be reached, Pages holds
 * no credential and offers no search; signing in is unaffected. */
import { issuerProfilePicture, openServerSecret, sealServerSecret } from "@nteract/session";
import {
  DirectoryUnavailable,
  DirectoryProtocolError,
  DirectoryRateLimited,
  MEMBER_SEARCH,
  retryAfterMs,
} from "./organization-directory.mjs";
import { authsuIssuer, authsuPrincipal, authsuPrincipalNamespace } from "./authsu-config.mjs";
import {
  authsuClientSecret,
  authsuFetch,
  discardBody,
  exchangeForDirectoryToken,
  readLimited,
  AuthsuProtocolError,
  AuthsuUnavailable,
} from "./authsu-http.mjs";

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

/** Whether a token answer grants `directory:read`: the `scope` of an exchange
 * response (`exchangeForDirectoryToken`). Only an explicit `scope` naming it
 * counts. A sign-in or refresh answer is for the app resource, which doesn't
 * define it, so its `scope` never does. */
export function hasDirectoryScope(tokens) {
  return typeof tokens?.scope === "string" && tokens.scope.split(" ").includes(DIRECTORY_SCOPE);
}

// Only the short-lived exchanged token is needed by the directory. Neither the
// user's access token nor the refresh token is kept: the refresh token stays
// with the browser session that owns its rotation.
export async function sealDirectoryAccess(env, config, principal, organizationId, tokens, sentAt) {
  if (!organizationId || !tokens?.access_token || !hasDirectoryScope(tokens)) return null;
  return sealServerSecret(
    env,
    { token: tokens.access_token, expiresAt: sentAt + tokens.expires_in * 1000 },
    credentialBinding(config.issuer, principal, organizationId),
  );
}

/** What a directory credential is at one sign-in or renewal. The state
 * decides whether anything is sent, and the event says what came back:
 *
 *   disabled    no usable secret, no organization, or no access token to
 *               trade: nothing is sent
 *   exchanging  the exchange is in flight
 *   sealed      authsu issued a credential with `directory:read`
 *   unavailable authsu could not be reached: retried at the next renewal
 *   refused     authsu answered with a refusal or a response that did not
 *               validate: also retried at the next renewal, and a fault to fix
 *
 * `disabled`, `sealed`, `unavailable` and `refused` are all final for one
 * sign-in or renewal, and none stops it: the directory is optional, so every
 * outcome but `sealed` leaves the session without a credential. A credential
 * is not carried over, because the exchanged token's five minutes end before
 * the next renewal. */
export const DIRECTORY_CREDENTIAL = Object.freeze({
  disabled: "disabled",
  exchanging: "exchanging",
  sealed: "sealed",
  unavailable: "unavailable",
  refused: "refused",
});

/** The pure transition of a credential's state: `start` says whether an
 * exchange can be tried, and `issued`, `unreachable` and `rejected` are what
 * the exchange answered. An event that doesn't apply to the state is ignored. */
export function directoryCredentialStep(state, event) {
  if (state === undefined) {
    if (event.type !== "start") return state;
    return event.enabled ? DIRECTORY_CREDENTIAL.exchanging : DIRECTORY_CREDENTIAL.disabled;
  }
  if (state !== DIRECTORY_CREDENTIAL.exchanging) return state;
  if (event.type === "issued") return DIRECTORY_CREDENTIAL.sealed;
  if (event.type === "unreachable") return DIRECTORY_CREDENTIAL.unavailable;
  if (event.type === "rejected") return DIRECTORY_CREDENTIAL.refused;
  return state;
}

/** Trades the user's access token (`subjectToken`, from the code or refresh
 * response just received) for a directory credential and seals it for
 * `principal` and `organizationId`. Resolves to `{ credential, directoryScope,
 * expiresIn }`: the sealed credential (null when there is none to hold, see
 * `DIRECTORY_CREDENTIAL`), whether the exchange response's `scope` named
 * `directory:read`, and the credential's lifetime in seconds. It never throws
 * for what authsu does, so a directory outage cannot end a sign-in or a
 * renewal; a sealing failure still throws, as any use of the session key
 * would. */
export async function exchangeDirectoryCredential(
  env,
  config,
  principal,
  organizationId,
  subjectToken,
  fetcher = fetch,
) {
  const secret = authsuClientSecret(env);
  let state = directoryCredentialStep(undefined, {
    type: "start",
    enabled: Boolean(secret && organizationId && subjectToken),
  });
  const none = { credential: null, directoryScope: false, expiresIn: null };
  if (state !== DIRECTORY_CREDENTIAL.exchanging) {
    // An unset secret is a deployment without member search and stays quiet.
    // A set one that authsu would never accept is a mistake to surface.
    if (secret === null && env?.PAGES_AUTHSU_CLIENT_SECRET !== undefined)
      console.warn(
        JSON.stringify({
          event: "pages.authsu.directory_credential",
          state,
          reason: "client_secret_unusable",
        }),
      );
    return none;
  }
  const sentAt = Date.now();
  let issued = null;
  try {
    issued = await exchangeForDirectoryToken(fetcher, config.issuer, secret, subjectToken);
    // A credential without `directory:read` opens nothing: it is a refusal, and
    // is logged as one.
    state = directoryCredentialStep(state, {
      type: hasDirectoryScope(issued) ? "issued" : "rejected",
    });
  } catch (error) {
    if (error instanceof AuthsuUnavailable)
      state = directoryCredentialStep(state, { type: "unreachable" });
    else if (error instanceof AuthsuProtocolError)
      state = directoryCredentialStep(state, { type: "rejected" });
    else throw error;
  }
  if (state !== DIRECTORY_CREDENTIAL.sealed) {
    // Without this an operator can't tell a rotated secret from a quiet
    // issuer. The line names the state and nothing else: no token, secret,
    // principal or organization.
    console.warn(JSON.stringify({ event: "pages.authsu.directory_credential", state }));
    return none;
  }
  return {
    credential: await sealDirectoryAccess(env, config, principal, organizationId, issued, sentAt),
    directoryScope: hasDirectoryScope(issued),
    expiresIn: issued.expires_in,
  };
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
