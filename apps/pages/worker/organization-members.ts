/** Picking a colleague from one of your organizations by name.
 *
 * A person who shares a Page or a Project types part of a name; Pages asks
 * the deployment's organization directory (organization-directory.ts) for
 * that organization's members and shows names and avatars, never an address.
 * Granting a pick asks the directory again by id
 * (`resolveOrganizationMember`), and the grant names the account the
 * directory confirms, with the name it sent. Nothing the browser sends about
 * a member is granted or stored.
 *
 * Both calls need four things now, checked in this order:
 *
 * 1. This deployment's sign-in has an organization directory.
 * 2. The caller holds a lease for the organization
 *    (organization-memberships.ts): its newest exchange named it and still
 *    counts.
 * 3. That exchange advertised `member_search` (organization-directory.ts).
 *    Kilo advertises it only once its operators turn search on; an older
 *    Kilo advertises nothing, search is off, and sharing by email works as
 *    before.
 * 4. That exchange carried a directory credential.
 *
 * The directory still checks the caller's membership live on each call. The
 * credential travels only from D1 to the directory: it never reaches a
 * response, an identity or a log line. */
import { HttpError, json, readJson } from "./auth.ts";
import {
  DirectoryProtocolError,
  DirectoryRateLimited,
  DirectoryUnavailable,
  MEMBER_SEARCH,
} from "./organization-directory.ts";
import {
  directoryAccess,
  organizationDirectory,
  organizationProof,
} from "./organization-memberships.ts";
import { recordProfilePicture } from "./profile-pictures.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesIdentity = import("../types/pages.d.ts").PagesIdentity;
export type DirectoryRefusal = import("./organization-directory.ts").DirectoryRefusal;
export type OrganizationDirectoryAdapter =
  import("./organization-directory.ts").OrganizationDirectoryAdapter;
export type MemberSearchIdentity = PagesIdentity & { canShare?: boolean };

/** A query's length after trimming. */
export const MIN_QUERY_LENGTH = 2;
export const MAX_QUERY_LENGTH = 100;
export const MAX_EMAIL_LENGTH = 254;
const EXACT_EMAIL_RE = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;

/** The route the share dialog searches through. */
export const ORGANIZATION_MEMBERS_PATH = "/api/organization-members";

/** Search can't run here now: this deployment has no organization directory,
 * or its directory can't answer. The dialog hides the picker. */
export const MEMBER_SEARCH_UNAVAILABLE = "member_search_unavailable";
/** The directory lists nobody by that id in that organization now. */
export const MEMBER_NOT_FOUND = "member_not_found";
/** The caller can't search this organization now: no lease for it, or no
 * credential the directory still accepts. Signing in again renews both, as it
 * does for sharing with the organization. */
const PROOF_REQUIRED = "organization_proof_required";

const MAX_ID_LENGTH = 255;

const unavailable = () =>
  Object.assign(
    new HttpError(
      503,
      "Searching your organization isn't available right now",
      MEMBER_SEARCH_UNAVAILABLE,
    ),
    { retryable: true },
  );
const proofRequired = () =>
  new HttpError(403, "Sign in again to search your organization", PROOF_REQUIRED);

function checkedId(value: unknown, what: string): string {
  if (typeof value !== "string" || !value || value.length > MAX_ID_LENGTH || value !== value.trim())
    throw new HttpError(400, `Choose ${what}`, "invalid_arguments");
  return value;
}

/**
 * The query as Pages takes it: trimmed, 2 to 100 characters.
 */
export function checkedQuery(value: unknown): string {
  const query = typeof value === "string" ? value.trim() : "";
  if (query.length < MIN_QUERY_LENGTH || query.length > MAX_QUERY_LENGTH)
    throw new HttpError(
      400,
      `Type ${MIN_QUERY_LENGTH} to ${MAX_QUERY_LENGTH} characters of a name`,
      "invalid_arguments",
    );
  return query;
}

/**
 * A complete email address for exact org-scoped lookup: trimmed, lowercased,
 * 3 to 254 characters.
 */
export function checkedEmail(value: unknown): string {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (email.length < 3 || email.length > MAX_EMAIL_LENGTH || !EXACT_EMAIL_RE.test(email))
    throw new HttpError(400, "Enter a complete email address", "invalid_arguments");
  return email;
}

/**
 * Whether `identity` can search its organizations now: this deployment has
 * an organization directory, and its newest exchange, which still counts,
 * advertised `member_search` and carried a credential. The share dialog
 * shows the picker only then.
 */
export async function memberSearchAvailable(
  env: PagesEnv,
  identity: MemberSearchIdentity | null | undefined,
  now: number = Date.now(),
): Promise<boolean> {
  if (!identity || !organizationDirectory(env)) return false;
  const access = await directoryAccess(env, identity, now);
  return !!access?.credential && access.capabilities.includes(MEMBER_SEARCH);
}

/**
 * What one directory call needs for `identity` in `organizationId`, after
 * the four checks in the header. Throws a coded HttpError for each.
 */
async function searchContext(
  env: PagesEnv,
  identity: MemberSearchIdentity,
  organizationId: unknown,
  now: number,
): Promise<{
  directory: OrganizationDirectoryAdapter;
  input: { principal: string; organizationId: string; credential: string };
}> {
  const directory = organizationDirectory(env) as OrganizationDirectoryAdapter | null;
  if (!directory)
    throw new HttpError(404, "Organization search isn't used here", MEMBER_SEARCH_UNAVAILABLE);
  if (identity?.credentialKind === "oauth" && !identity.canShare)
    throw new HttpError(403, "Pages sharing permission is required", "oauth_insufficient_scope");
  const id = checkedId(organizationId, "an organization");
  const proofByOrg = (await organizationProof(env, identity, [id], now)) as Record<
    string,
    "verified" | "expired" | "missing"
  >;
  const state = proofByOrg[id];
  if (state !== "verified")
    throw new HttpError(
      403,
      state === "expired"
        ? "Your organization membership was last confirmed too long ago. Sign in again with the same account to search it"
        : "Search only an organization you belong to",
      PROOF_REQUIRED,
    );
  const access = await directoryAccess(env, identity, now);
  if (!access?.capabilities.includes(MEMBER_SEARCH))
    throw new HttpError(404, "Organization search isn't offered here", MEMBER_SEARCH_UNAVAILABLE);
  const { credential } = access;
  if (!credential) throw proofRequired();
  return {
    directory,
    input: { principal: identity.principal, organizationId: id, credential },
  };
}

/**
 * The directory's refusal as the coded HttpError Pages answers with.
 */
function directoryRefusal(refused: DirectoryRefusal): HttpError {
  if (refused === "credential") return proofRequired();
  if (refused === "membership")
    return new HttpError(
      403,
      "Your organization no longer lists you. Sign in again to refresh your organizations",
      PROOF_REQUIRED,
    );
  return new HttpError(
    400,
    "The organization directory did not accept this search",
    "invalid_arguments",
  );
}

async function askDirectory<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof DirectoryRateLimited)
      throw Object.assign(new HttpError(429, "Too many searches. Wait a moment and try again"), {
        ...(error.retryAfterMs && { retryAfterMs: error.retryAfterMs }),
      });
    if (error instanceof DirectoryUnavailable || error instanceof DirectoryProtocolError)
      throw unavailable();
    throw error;
  }
}

function formatMembers(
  directory: OrganizationDirectoryAdapter,
  identity: MemberSearchIdentity,
  members: readonly {
    id: string;
    name: string;
    imageUrl?: string | null;
    accountId?: string | null;
  }[],
) {
  return members
    .filter(({ id }) => directory.memberPrincipal(id) !== identity.principal)
    .map(({ id, name, imageUrl, accountId }) => ({
      id,
      name,
      image_url: imageUrl,
      ...(accountId && { account_id: accountId }),
    }));
}

/**
 * Members of `organization_id` matching `query` (word prefix on name) or
 * `email` (exact case-insensitive address within the organization), as
 * `{ members: [{ id, name, image_url }] }`, at most 10. The caller's own
 * account is left out: an owner can't share with themself.
 */
export async function searchOrganizationMembers(
  env: PagesEnv,
  identity: MemberSearchIdentity,
  args: { organization_id?: unknown; query?: unknown; email?: unknown } | null | undefined,
  now: number = Date.now(),
): Promise<{
  members: Array<{
    id: string;
    name: string;
    image_url: string | null | undefined;
    account_id?: string;
  }>;
}> {
  const hasQuery =
    args !== null && args !== undefined && "query" in args && args.query !== undefined;
  const hasEmail =
    args !== null && args !== undefined && "email" in args && args.email !== undefined;
  if (hasQuery === hasEmail)
    throw new HttpError(400, "Send organization_id and query or email", "invalid_arguments");

  if (hasEmail) {
    if (identity.credentialKind === "oauth")
      throw new HttpError(
        403,
        "Exact email lookup is only available in browser sessions",
        "forbidden",
      );
    const email = checkedEmail(args.email);
    const { directory, input } = await searchContext(env, identity, args?.organization_id, now);
    const searchByEmail = directory.searchByEmail;
    if (!searchByEmail) return { members: [] };
    const answer = await askDirectory(() => searchByEmail({ ...input, email }));
    // Older directories that do not yet accept `{ email }` refuse with 400
    // `invalid_request`; degrade to an empty match list so email invites stay usable.
    if (answer.refused === "request") return { members: [] };
    if (answer.refused) throw directoryRefusal(answer.refused);
    return { members: formatMembers(directory, identity, answer.members) };
  }

  const query = checkedQuery(args?.query);
  const { directory, input } = await searchContext(env, identity, args?.organization_id, now);
  const answer = await askDirectory(() => directory.search({ ...input, query }));
  if (answer.refused) throw directoryRefusal(answer.refused);
  return { members: formatMembers(directory, identity, answer.members) };
}

/**
 * The account to grant for a pick, `{ principal, displayName }`, once the
 * directory confirms `member_id` is a member of `organization_id` now.
 * Throws 404 `member_not_found` when it lists nobody by that id there.
 */
export async function resolveOrganizationMember(
  env: PagesEnv,
  identity: MemberSearchIdentity,
  args: { organization_id?: unknown; member_id?: unknown } | null | undefined,
  now: number = Date.now(),
): Promise<{ principal: string; displayName: string }> {
  const memberId = checkedId(args?.member_id, "a person");
  const { directory, input } = await searchContext(env, identity, args?.organization_id, now);
  const answer = await askDirectory(() => directory.resolve({ ...input, memberId }));
  if (answer.refused) throw directoryRefusal(answer.refused);
  if (!answer.member)
    throw new HttpError(
      404,
      "That person isn't a member of this organization now",
      MEMBER_NOT_FOUND,
    );
  const principal = directory.memberPrincipal(answer.member.id);
  if (directory.provider === "kilo" && answer.member.imageUrl) {
    await recordProfilePicture(
      env.DB as import("../types/pages.d.ts").PagesD1Database | undefined,
      principal,
      answer.member.imageUrl,
      now,
    );
  }
  return {
    principal,
    displayName: answer.member.name,
  };
}

/**
 * `POST /api/organization-members` with `{ organization_id, query }` or
 * `{ organization_id, email }`. The caller is already authenticated.
 *
 * Pages sets no limit of its own here: it has no shared rate limiter, so
 * Kilo's per-deployment and per-searcher limits are the only ones. One person
 * searching hard can use up the deployment's share.
 */
export async function organizationMembersRoute(
  request: Request,
  env: PagesEnv,
  identity: MemberSearchIdentity,
): Promise<Response> {
  if (request.method !== "POST") throw new HttpError(405, "Use POST");
  const args = await readJson(request);
  if (
    !args ||
    typeof args !== "object" ||
    Array.isArray(args) ||
    Object.keys(args).some((key) => key !== "organization_id" && key !== "query" && key !== "email")
  )
    throw new HttpError(400, "Send organization_id and query or email", "invalid_arguments");
  try {
    return json(
      await searchOrganizationMembers(
        env,
        identity,
        args as { organization_id?: unknown; query?: unknown; email?: unknown },
      ),
    );
  } catch (error) {
    // The directory's own wait, passed on, so the dialog doesn't search
    // again before the limit resets.
    const rateError =
      error && typeof error === "object"
        ? (error as { status?: unknown; retryAfterMs?: unknown; message?: unknown })
        : null;
    if (
      rateError?.status !== 429 ||
      typeof rateError.retryAfterMs !== "number" ||
      !rateError.retryAfterMs
    )
      throw error;
    return Response.json(
      {
        error: typeof rateError.message === "string" ? rateError.message : "Rate limited",
        retry_after_ms: rateError.retryAfterMs,
      },
      {
        status: 429,
        headers: {
          "cache-control": "no-store",
          "retry-after": String(Math.ceil(rateError.retryAfterMs / 1000)),
        },
      },
    );
  }
}
