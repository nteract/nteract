/** The organization directory behind a deployment's sign-in: the service that
 * says which organizations an account belongs to and who else is in them.
 *
 * Pages owns the organization lens: membership evidence and leases
 * (organization-memberships.ts), organization sharing
 * (organization-access.ts), and picking a colleague by name
 * (organization-members.ts). A directory adapter sits behind it. Kilo's
 * (kilo-directory.ts) is the first; another deployment can bring its own.
 *
 * An adapter is an object with:
 *
 * - `provider`: its name, stored with each membership record ("kilo").
 * - `namespace`: the principal namespace of the accounts it names.
 * - `evidenceSeconds`: how long, from the exchange that reported them, Pages
 *   trusts what it said about an account's organizations.
 * - `memberships(account)`: what one sign-in reported, as `{ organizations,
 *   credential, capabilities }`. `organizations` is `[{ id, name }]`.
 *   `credential` is an opaque string the directory issued for that person's
 *   search on this deployment, or null. Pages stores it with the record and
 *   hands it back only to `search` and `resolve`. `capabilities` is what the
 *   directory advertised it offers this deployment now, as names from
 *   `DIRECTORY_CAPABILITIES`; Pages gates each feature on its name, never on
 *   a credential's presence or a failed call.
 * - `search({ principal, organizationId, credential, query })`: members of
 *   the organization whose name matches `query`, for the person `principal`
 *   names.
 * - `resolve({ principal, organizationId, credential, memberId })`: whether
 *   `memberId` is a member of the organization now.
 * - `memberPrincipal(memberId)`: the principal a member's grant names.
 *
 * `search` answers `{ members }` and `resolve` answers `{ member }` (null for
 * nobody), each member `{ id, name, imageUrl }` with no address. A directory may
 * also set `accountId` to the public account ID the picker should display
 * for disambiguation. Either may
 * answer `{ refused }` instead: `"credential"` when the directory doesn't
 * accept the person's credential, `"membership"` when the person isn't a
 * member of the organization now, or `"request"` when it doesn't accept the
 * request. Anything else is one of the errors below. */

export type DirectoryCapability = "member_search";
export type DirectoryRefusal = "credential" | "membership" | "request";
export type DirectoryMember = {
  id: string;
  name: string;
  imageUrl?: string | null;
  accountId?: string | null;
};
export type DirectorySearchResult =
  | { members: DirectoryMember[]; refused?: undefined }
  | { refused: DirectoryRefusal };
export type DirectoryResolveResult =
  | { member: DirectoryMember | null; refused?: undefined }
  | { refused: DirectoryRefusal };
export type OrganizationDirectoryAdapter = {
  provider: string;
  namespace: string;
  evidenceSeconds: number;
  memberships: (account: unknown) => {
    organizations: Array<{ id: string; name: string }>;
    credential: string | null;
    capabilities: DirectoryCapability[];
  };
  search: (input: {
    principal: string;
    organizationId: string;
    credential: string;
    query: string;
  }) => Promise<DirectorySearchResult>;
  searchByEmail?: (input: {
    principal: string;
    organizationId: string;
    credential: string;
    email: string;
  }) => Promise<DirectorySearchResult>;
  resolve: (input: {
    principal: string;
    organizationId: string;
    credential: string;
    memberId: string;
  }) => Promise<DirectoryResolveResult>;
  memberPrincipal: (memberId: string) => string;
};

/**
 * Search and resolve organization members by name (organization-members.ts).
 */
export const MEMBER_SEARCH: DirectoryCapability = "member_search";

/**
 * Every capability name Pages knows. A directory may advertise others;
 * Pages drops them.
 */
export const DIRECTORY_CAPABILITIES: readonly DirectoryCapability[] = Object.freeze([
  MEMBER_SEARCH,
]);

/**
 * `names` without repeats, unknown names or anything that isn't one, in
 * `DIRECTORY_CAPABILITIES` order, so one set of capabilities is always one
 * stored text.
 */
export const knownCapabilities = (names: unknown): DirectoryCapability[] =>
  DIRECTORY_CAPABILITIES.filter((name) => Array.isArray(names) && names.includes(name));

/** The directory can't answer now: unreachable, refusing this deployment, or
 * not configured to. Searching again later may work. */
export class DirectoryUnavailable extends Error {
  declare name;

  constructor() {
    super("The organization directory is unavailable");
    this.name = "DirectoryUnavailable";
  }
}

/** The directory is limiting this deployment's or this person's requests.
 * `retryAfterMs` is how long it asked to wait, when it said. */
export class DirectoryRateLimited extends Error {
  declare name;
  declare retryAfterMs: number | undefined;

  constructor(retryAfterMs?: number | undefined) {
    super("The organization directory is limiting requests");
    this.name = "DirectoryRateLimited";
    if (typeof retryAfterMs === "number" && Number.isSafeInteger(retryAfterMs) && retryAfterMs > 0)
      this.retryAfterMs = retryAfterMs;
  }
}

/**
 * A directory's `Retry-After`, as whole seconds, in milliseconds, at most an
 * hour; undefined for anything else.
 */
export function retryAfterMs(header: string | null | undefined): number | undefined {
  if (typeof header !== "string" || !/^\d{1,4}$/.test(header.trim())) return undefined;
  const seconds = Number(header.trim());
  return seconds > 0 ? Math.min(seconds, 3600) * 1000 : undefined;
}

/** The directory answered with something Pages doesn't accept. */
export class DirectoryProtocolError extends Error {
  declare name;

  constructor() {
    super("The organization directory returned an invalid response");
    this.name = "DirectoryProtocolError";
  }
}
