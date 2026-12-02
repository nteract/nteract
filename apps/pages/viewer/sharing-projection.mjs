// @ts-check
import { fnv1a } from "./string-hash.mjs";

/**
 * @typedef {"viewer" | "commenter" | "editor"} LinkRole
 * @typedef {{ displayName?: string | null; email?: string | null }} DirectMemberInfo
 * @typedef {{ id: string; name: string }} OrganizationOption
 * @typedef {{ id: string; name: string; role: LinkRole }} StoredOrganizationAccess
 * @typedef {{
 *   access?: { canManageAccess?: boolean };
 *   emailInvitationsClaimable?: boolean;
 *   domainOptions?: readonly unknown[];
 *   domainProof?: Record<string, unknown> | null;
 *   domainView?: { domain?: unknown; role?: unknown } | null;
 *   domainViewOwnerVerified?: boolean;
 *   organizationOptions?: readonly unknown[];
 *   organizationProof?: Record<string, unknown> | null;
 *   organizationAccess?: { id?: unknown; name?: unknown; role?: unknown } | null;
 *   organizationAccessOwnerVerified?: boolean;
 * }} SharingProjectionInput
 * @typedef {{
 *   selected: string;
 *   role: LinkRole | null;
 *   unverified: boolean;
 *   expired: string | null;
 *   options: { value: string; label: string; disabled: boolean }[];
 * }} DomainSharingProjection
 * @typedef {{
 *   selected: string;
 *   stored: StoredOrganizationAccess | null;
 *   unverified: boolean;
 *   expired: string | null;
 *   options: { value: string; label: string; disabled: boolean; id: string }[];
 * }} OrganizationSharingProjection
 * @typedef {{
 *   value: string;
 *   label: string;
 *   disabled: boolean;
 *   kind?: "organization" | "domain";
 *   id?: string;
 * }} LinkAccessOption
 * @typedef {{
 *   selected: string;
 *   organization: StoredOrganizationAccess | null;
 *   domain: string | null;
 *   role: LinkRole | null;
 *   unverified: boolean;
 *   narrowOnly: boolean;
 *   expired: { kind: "organization" | "domain"; name: string } | null;
 *   options: LinkAccessOption[];
 * }} LinkAccessProjection
 */

/** Owners can compare an authsu account id with the directory picker. Other
 * providers may encode an email in the principal, so show a stable reference
 * for opaque principals without displaying their contents.
 * @param {string} principal
 * @param {DirectMemberInfo} member
 * @returns {{ label: string; actionLabel?: string; title?: string; detail: string }} */
export function directMemberLabel(principal, member) {
  const uuid = /:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/iu.exec(principal)?.[1];
  const reference = `Account ${uuid ?? fnv1a(principal).toString(16).padStart(8, "0")}`;
  const storedName = typeof member.displayName === "string" ? member.displayName.trim() : "";
  const name = storedName !== principal && storedName.slice(0, 128);
  return {
    label: name || member.email || reference,
    ...(name && { actionLabel: `${name}, ${reference}`, title: `${name}, ${reference}` }),
    detail: name ? member.email || reference : "",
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
/** Authsu can share by organization when the signed-in owner has membership proof.
 * @param {SharingProjectionInput | null | undefined} value
 * @returns {string | null} */
export function emailInvitationNote(value) {
  if (value?.emailInvitationsClaimable !== false) return null;
  const limitation =
    "Email invitations cannot be claimed here because this sign-in service does not verify email addresses.";
  return value.organizationOptions?.length
    ? limitation +
        " To share with your organization, choose a role under Link access and send the link."
    : limitation;
}

/**
 * @param {unknown} domain
 * @returns {domain is string}
 */
const domainName = (domain) => typeof domain === "string" && !!domain;
/** The roles a link audience grants, weakest first.
 * @type {readonly LinkRole[]} */
const LINK_ROLES = ["viewer", "commenter", "editor"];
/**
 * @param {unknown} role
 * @returns {role is LinkRole}
 */
const isLinkRole = (role) =>
  typeof role === "string" && LINK_ROLES.includes(/** @type {LinkRole} */ (role));

/**
 * @param {SharingProjectionInput | null | undefined} value
 * @returns {DomainSharingProjection | null}
 */
export function domainSharingProjection(value) {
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
/** @param {string} id */
const organizationValue = (id) => `org:${encodeURIComponent(id)}`;
/**
 * @param {unknown} value
 * @returns {value is { id: string; name: string; role?: unknown }}
 */
const organizationEntry = (value) => {
  if (!value || typeof value !== "object") return false;
  const record = /** @type {{ id?: unknown; name?: unknown }} */ (value);
  return (
    typeof record.id === "string" && !!record.id && typeof record.name === "string" && !!record.name
  );
};

/**
 * @param {SharingProjectionInput | null | undefined} value
 * @returns {OrganizationSharingProjection | null}
 */
export function organizationSharingProjection(value) {
  if (!value?.access?.canManageAccess || !Array.isArray(value.organizationOptions)) return null;
  /** @type {OrganizationOption[]} */
  const verified = [];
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
  /** @type {StoredOrganizationAccess | null} */
  const stored =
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

/**
 * The owner's one "Link access" control: Restricted, then each organization,
 * then each company domain. A Page has one link audience at a time, so while
 * one kind is stored the other kind's options are disabled; choosing
 * Restricted clears whichever is stored. `organization` is the stored
 * organization grant, `domain` the stored company domain, `role` the stored
 * audience's role (null when Restricted), and `expired` names the audience
 * whose proof a fresh sign-in restores. `narrowOnly` is true for a stored
 * company domain the owner can't prove now: the host still lets the owner
 * lower its role (or choose Restricted), never raise it.
 * @param {SharingProjectionInput | null | undefined} value
 * @returns {LinkAccessProjection | null}
 */
export function linkAccessProjection(value) {
  const domain = domainSharingProjection(value);
  const organization = organizationSharingProjection(value);
  if (!domain && !organization) return null;
  const storedDomain = domain?.selected || null;
  const stored = organization?.stored ?? null;
  return {
    selected: organization?.selected || storedDomain || "",
    organization: stored,
    domain: storedDomain,
    role: stored?.role ?? domain?.role ?? null,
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
        /** @returns {LinkAccessOption} */
        (option) => ({
          ...option,
          kind: "organization",
          disabled: option.disabled || !!storedDomain,
        }),
      ),
      ...(domain?.options.slice(1) ?? []).map(
        /** @returns {LinkAccessOption} */
        (option) => ({
          ...option,
          kind: "domain",
          disabled: option.disabled || !!stored,
        }),
      ),
    ],
  };
}
