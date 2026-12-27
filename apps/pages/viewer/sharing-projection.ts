import { fnv1a } from "./string-hash.ts";

export type LinkRole = "viewer" | "commenter" | "editor";
export type DirectMemberInfo = { displayName?: string | null; email?: string | null };
export type DirectMemberNameEntry = { principal?: string; displayName?: string | null };
export type DirectMemberLabelOptions = {
  disambiguate?: boolean;
  duplicateNames?: ReadonlySet<string>;
};
export type OrganizationOption = { id: string; name: string };
export type StoredOrganizationAccess = { id: string; name: string; role: LinkRole };
export type SharingProjectionInput = {
  access?: { canManageAccess?: boolean };
  emailInvitationsClaimable?: boolean;
  domainOptions?: readonly unknown[];
  domainProof?: Record<string, unknown> | null;
  domainView?: { domain?: unknown; role?: unknown } | null;
  domainViewOwnerVerified?: boolean;
  organizationOptions?: readonly unknown[];
  organizationProof?: Record<string, unknown> | null;
  organizationAccess?: { id?: unknown; name?: unknown; role?: unknown } | null;
  organizationAccessOwnerVerified?: boolean;
  signedInLink?: { role?: unknown } | null;
};
export type DomainSharingProjection = {
  selected: string;
  role: LinkRole | null;
  unverified: boolean;
  expired: string | null;
  options: { value: string; label: string; disabled: boolean }[];
};
export type OrganizationSharingProjection = {
  selected: string;
  stored: StoredOrganizationAccess | null;
  unverified: boolean;
  expired: string | null;
  options: { value: string; label: string; disabled: boolean; id: string }[];
};
export type LinkAccessOption = {
  value: string;
  label: string;
  disabled: boolean;
  kind?: "organization" | "domain" | "signed-in";
  id?: string;
};
export type LinkAccessProjection = {
  selected: string;
  organization: StoredOrganizationAccess | null;
  domain: string | null;
  signedIn: boolean;
  role: LinkRole | null;
  unverified: boolean;
  narrowOnly: boolean;
  expired: { kind: "organization" | "domain"; name: string } | null;
  options: LinkAccessOption[];
};

const MAX_DISPLAY_NAME_LENGTH = 128;

function usableDisplayName(displayName: string | null | undefined, principal?: string): string {
  const trimmed = typeof displayName === "string" ? displayName.trim() : "";
  if (!trimmed || (principal !== undefined && trimmed === principal)) return "";
  return trimmed.slice(0, MAX_DISPLAY_NAME_LENGTH);
}

/**
 * Normalized display names that appear more than once across a Current access
 * list (owner plus direct members), ignoring blank and principal-equal names.
 */
export function duplicateDirectMemberNames(entries: Iterable<DirectMemberNameEntry>): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const entry of entries) {
    const name = usableDisplayName(entry.displayName, entry.principal);
    if (!name) continue;
    const normalized = name.toLowerCase();
    if (seen.has(normalized)) duplicates.add(normalized);
    else seen.add(normalized);
  }
  return duplicates;
}

/**
 * Display fields for one direct collaborator row. Account references appear
 * only for bare grants (no usable display name or email) or when name
 * disambiguation is needed without an email. Opaque principals hash to an
 * 8-hex reference so raw principal strings stay hidden.
 */
export function directMemberLabel(
  principal: string,
  member: DirectMemberInfo,
  options?: DirectMemberLabelOptions,
): { label: string; actionLabel?: string; title?: string; detail: string } {
  const uuid = /:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/iu.exec(principal)?.[1];
  const reference = `Account ${uuid ?? fnv1a(principal).toString(16).padStart(8, "0")}`;
  const name = usableDisplayName(member.displayName, principal);
  const email = typeof member.email === "string" ? member.email.trim() : "";
  if (!name) {
    return {
      label: email || reference,
      detail: "",
    };
  }
  const disambiguate =
    Boolean(options?.disambiguate) || Boolean(options?.duplicateNames?.has(name.toLowerCase()));
  const qualifier = email || reference;
  return {
    label: name,
    ...(disambiguate && { actionLabel: `${name}, ${qualifier}`, title: `${name}, ${qualifier}` }),
    detail: email || (disambiguate ? reference : ""),
  };
}

// Host-owned options only. The host offers a company domain only when the
// owner's own verified email proves it; the viewer never derives a choice from
// an email or provider, and the server remains the authorization authority.
//
// domainProof reports each host-allowed domain as verified, expired or missing.
// An expired proof keeps the company choice visible but disabled, with a way
// to sign in again. A missing proof (a personal account) shows nothing.
//
// A stored company audience the owner cannot currently prove still applies to
// readers. It stays visible with `unverified: true` so the owner can see it
// and switch to Restricted; choosing it again needs fresh proof.
/**
 * Authsu can share by organization when the signed-in owner has membership proof.
 */
export function emailInvitationNote(
  value: SharingProjectionInput | null | undefined,
): string | null {
  if (value?.emailInvitationsClaimable !== false) return null;
  const limitation =
    "Email invitations cannot be claimed here because this sign-in service does not verify email addresses.";
  return value.organizationOptions?.length
    ? limitation +
        " To share with your organization, choose a role under Link access and send the link."
    : limitation;
}

const domainName = (domain: unknown): domain is string => typeof domain === "string" && !!domain;
/**
 * The roles a link audience grants, weakest first.
 */
const LINK_ROLES: readonly LinkRole[] = ["viewer", "commenter", "editor"];

const isLinkRole = (role: unknown): role is LinkRole =>
  typeof role === "string" && LINK_ROLES.includes(role as LinkRole);

export function domainSharingProjection(
  value: SharingProjectionInput | null | undefined,
): DomainSharingProjection | null {
  if (!value?.access?.canManageAccess || !Array.isArray(value.domainOptions)) return null;
  const verified = [...new Set(value.domainOptions.filter(domainName))];
  const proof =
    value.domainProof && typeof value.domainProof === "object" && !Array.isArray(value.domainProof)
      ? value.domainProof
      : {};
  const expired = Object.keys(proof).filter(
    (domain) => domainName(domain) && proof[domain] === "expired" && !verified.includes(domain),
  );
  const rawStored = value.domainView?.domain;
  const stored = domainName(rawStored) ? rawStored : null;
  // Only the host's explicit flag surfaces a stored domain outside the offered
  // options; the host projects domainView only for host-allowed domains.
  const unverified = stored !== null && value.domainViewOwnerVerified === false;
  const choices = [...verified, ...expired];
  if (unverified && !choices.includes(stored)) choices.push(stored);
  if (!choices.length) return null;
  const selected = stored !== null && choices.includes(stored) ? stored : "";
  const storedRole = value.domainView?.role;
  return {
    selected,
    // The stored grant's role; a grant without one is a viewer grant.
    role: selected ? (isLinkRole(storedRole) ? storedRole : "viewer") : null,
    unverified,
    // The domain whose proof a fresh sign-in with the same account restores.
    expired: stored !== null && expired.includes(stored) ? stored : (expired[0] ?? null),
    options: [
      { value: "", label: "Restricted", disabled: false },
      ...choices.map((domain) => ({
        value: domain,
        label: `Anyone at ${domain} with the link`,
        disabled: !verified.includes(domain),
      })),
    ],
  };
}

// Organizations follow the same host-owned rules. organizationOptions are the
// organizations the owner proves membership in now; organizationProof reports
// each option and the stored grant as verified, expired or missing. A stored
// grant the owner can't prove now stays visible, flagged and withdrawable.
// An option's value is its listing audience key, `org:<encoded id>`, which no
// domain can equal.

const organizationValue = (id: string) => `org:${encodeURIComponent(id)}`;

const organizationEntry = (
  value: unknown,
): value is { id: string; name: string; role?: unknown } => {
  if (!value || typeof value !== "object") return false;
  const record = value as { id?: unknown; name?: unknown };
  return (
    typeof record.id === "string" && !!record.id && typeof record.name === "string" && !!record.name
  );
};

export function organizationSharingProjection(
  value: SharingProjectionInput | null | undefined,
): OrganizationSharingProjection | null {
  if (!value?.access?.canManageAccess || !Array.isArray(value.organizationOptions)) return null;

  const verified: OrganizationOption[] = [];
  for (const option of value.organizationOptions)
    if (organizationEntry(option) && !verified.some(({ id }) => id === option.id))
      verified.push({ id: option.id, name: option.name });
  const proof =
    value.organizationProof &&
    typeof value.organizationProof === "object" &&
    !Array.isArray(value.organizationProof)
      ? value.organizationProof
      : {};
  const rawAccess = value.organizationAccess;

  const stored: StoredOrganizationAccess | null =
    organizationEntry(rawAccess) && isLinkRole(rawAccess.role)
      ? {
          id: rawAccess.id,
          name: rawAccess.name,
          role: rawAccess.role,
        }
      : null;
  const unverified = !!stored && value.organizationAccessOwnerVerified === false;
  const choices = [...verified];
  if (stored && !choices.some(({ id }) => id === stored.id))
    choices.push({ id: stored.id, name: stored.name });
  if (!choices.length) return null;
  return {
    selected: stored ? organizationValue(stored.id) : "",
    stored,
    unverified,
    // Only the stored grant's lapsed proof is something signing in restores.
    expired: stored && unverified && proof[stored.id] === "expired" ? stored.name : null,
    options: choices.map(({ id, name }) => ({
      value: organizationValue(id),
      label: `Anyone in ${name} with the link`,
      disabled: !verified.some((option) => option.id === id),
      id,
    })),
  };
}

/** The signed-in link option's value. No domain or organization key equals it. */
const SIGNED_IN_VALUE = "link:signed-in";

/**
 * The owner's one "Link access" control: Restricted, then each organization,
 * then each company domain, then anyone signed in when the host reports
 * `signedInLink` (a Project never does). A Page has one link audience at a
 * time, so while one kind is stored the other kinds' options are disabled;
 * choosing Restricted clears whichever is stored. `organization` is the stored
 * organization grant, `domain` the stored company domain, `signedIn` whether
 * the signed-in link is stored, `role` the stored
 * audience's role (null when Restricted), and `expired` names the audience
 * whose proof a fresh sign-in restores. `narrowOnly` is true for a stored
 * company domain the owner can't prove now: the host still lets the owner
 * lower its role (or choose Restricted), never raise it.
 */
export function linkAccessProjection(
  value: SharingProjectionInput | null | undefined,
): LinkAccessProjection | null {
  const domain = domainSharingProjection(value);
  const organization = organizationSharingProjection(value);
  const offersSignedIn = !!value?.access?.canManageAccess && value.signedInLink !== undefined;
  if (!domain && !organization && !offersSignedIn) return null;
  const storedDomain = domain?.selected || null;
  const stored = organization?.stored ?? null;
  const linkRole = offersSignedIn ? value?.signedInLink?.role : null;
  const signedInRole = linkRole === "viewer" || linkRole === "commenter" ? linkRole : null;
  return {
    selected: organization?.selected || storedDomain || (signedInRole ? SIGNED_IN_VALUE : ""),
    organization: stored,
    domain: storedDomain,
    signedIn: !stored && !storedDomain && !!signedInRole,
    role: stored?.role ?? domain?.role ?? signedInRole,
    unverified: stored ? Boolean(organization?.unverified) : !!domain?.unverified,
    narrowOnly: !stored && !!storedDomain && !!domain?.unverified,
    expired: organization?.expired
      ? { kind: "organization", name: organization.expired }
      : domain?.expired && !stored
        ? { kind: "domain", name: domain.expired }
        : null,
    options: [
      { value: "", label: "Restricted", disabled: false },
      ...(organization?.options ?? []).map(
        (option): LinkAccessOption => ({
          ...option,
          kind: "organization",
          disabled: option.disabled || !!storedDomain || !!signedInRole,
        }),
      ),
      ...(domain?.options.slice(1) ?? []).map(
        (option): LinkAccessOption => ({
          ...option,
          kind: "domain",
          disabled: option.disabled || !!stored || !!signedInRole,
        }),
      ),
      ...(offersSignedIn
        ? [
            {
              value: SIGNED_IN_VALUE,
              label: "Anyone signed in with the link",
              kind: "signed-in" as const,
              disabled: !!stored || !!storedDomain,
            },
          ]
        : []),
    ],
  };
}
