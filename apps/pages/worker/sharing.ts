import { appSessionHasFreshVerifiedEmail } from "@nteract/session";
import { identityProvider } from "../identity-provider.ts";
import { MEMBER_ROLES, pageAccess, proposeAccessUpdate } from "./access.ts";
import { HttpError } from "./auth.ts";
import { domainViewRole, signedInLinkRole } from "./authz.ts";
import { inviteEmail } from "./invite-email.ts";
import { fingerprint, operationKey } from "./mutations.ts";
import { companyDomainProof, companyViewDomains, configuredDomainView } from "./domain-access.ts";
import { organizationLeases, organizationProof } from "./organization-memberships.ts";
import { configuredOrganizationAccess } from "./organization-access.ts";
import { memberSearchAvailable } from "./organization-members.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesDurableObjectStorage = import("../types/pages.d.ts").PagesDurableObjectStorage;
export type AccessMetadata = import("./access.ts").AccessMetadata;
export type PageAcl = import("./access.ts").PageAcl;
export type StoredInvite = import("./access.ts").StoredInvite;
export type StoredMemberGrant = import("./access.ts").StoredMemberGrant;
export type DomainViewRecord = import("./authz.ts").DomainViewRecord;
export type LinkRole = import("./authz.ts").LinkRole;
export type SignedInLinkRole = import("./authz.ts").SignedInLinkRole;
export type DomainIdentity = import("./domain-access.ts").DomainIdentity;
export type SharingIdentity = DomainIdentity & {
  accountDisplayName?: string | null;
  canShare?: boolean;
};
export type PickedOrganizationMember = { principal?: string; displayName?: string };
export type SharingMutationArgs = {
  action?: unknown;
  nonce?: unknown;
  expected_revision?: unknown;
  domain?: unknown;
  role?: unknown;
  organization_id?: unknown;
  member_id?: unknown;
  principal?: unknown;
  email?: unknown;
  invite_id?: unknown;
  [key: string]: unknown;
};

/** Grants the account an organization search picked
 * (organization-members.ts): `{ organization_id, member_id, role }`. */
export const GRANT_ORGANIZATION_MEMBER = "grant_organization_member";

/** Lets anyone signed in open the Page by link, or stops it: `{ role }`,
 * viewer, commenter or null. Pages only; a Project refuses it. */
export const SET_SIGNED_IN_LINK = "set_signed_in_link";

const lifetime = 7 * 24 * 60 * 60 * 1000;

const roleValid = (role: unknown): role is LinkRole =>
  typeof role === "string" && MEMBER_ROLES.includes(role as LinkRole);

const stronger = (a: LinkRole, b: LinkRole): LinkRole =>
  MEMBER_ROLES.indexOf(a) >= MEMBER_ROLES.indexOf(b) ? a : b;
/**
 * domainOptions are the host-allowed company domains the requesting owner
 * proves right now; domainProof gives each host-allowed domain's bounded proof
 * state so an owner whose proof expired can be told to sign in again. A stored
 * domainView the owner cannot currently prove stays in effect for readers and
 * is flagged with domainViewOwnerVerified: false, so the owner can see it and
 * switch to Restricted.
 *
 * Organizations follow the same rules: organizationOptions are the
 * organizations the owner proves membership in now, organizationProof gives
 * the proof state of each option and of the stored grant, and a stored
 * organizationAccess the owner cannot prove now is flagged with
 * organizationAccessOwnerVerified: false.
 *
 * signedInLink is `{ role }`, or null when that audience is off. It needs no
 * proof, so it has no options or proof state. Its presence on a Page's answer
 * is what tells the viewer this host supports it; a Project's answer omits it.
 */
/**
 * The owner's organization sharing state for a Page or Project record
 * (`acl.organizationAccess` on either): the organizations `identity` proves
 * membership in now, the proof state of each and of the stored grant, the
 * stored grant, and whether the owner can prove it now.
 */
export async function organizationSharing(
  metadata: AccessMetadata,
  identity: SharingIdentity,
  env: PagesEnv,
  now: number = Date.now(),
) {
  const organizationOptions = (await organizationLeases(env, identity, now)).map(
    ({ id, name }: { id: string; name: string }) => ({ id, name }),
  );
  const organization = configuredOrganizationAccess(metadata, env);
  const proof = (await organizationProof(
    env,
    identity,
    [
      ...new Set([
        ...organizationOptions.map(({ id }: { id: string }) => id),
        ...(organization ? [organization.id] : []),
      ]),
    ],
    now,
  )) as Record<string, "verified" | "expired" | "missing">;
  return {
    ...(!identityProvider(env).emailInvitationsClaimable && { emailInvitationsClaimable: false }),
    organizationOptions,
    organizationProof: proof,
    // Whether the owner can pick a member of one of organizationOptions by
    // name now. False when the directory sent no credential.
    memberSearch:
      organizationOptions.length > 0 && (await memberSearchAvailable(env, identity, now)),
    organizationAccess: organization
      ? { id: organization.id, name: organization.name, role: organization.role }
      : null,
    ...(organization && {
      organizationAccessOwnerVerified: proof[organization.id] === "verified",
    }),
  };
}

export async function sharingProjection(
  metadata: AccessMetadata,
  identity: SharingIdentity,
  env: PagesEnv = {},
  now: number = Date.now(),
) {
  const access = pageAccess(metadata, identity, { now });
  if (!access.canRead) throw new HttpError(403, "You no longer have access to this Page");
  if (!access.canManageAccess) return { access };

  const acl: PageAcl = metadata.acl ?? {};
  const domainProof = await companyDomainProof(env, identity, now);
  const domainOptions = Object.keys(domainProof).filter(
    (domain) => domainProof[domain] === "verified",
  );
  const domainView = configuredDomainView(metadata, env);
  const linkRole = signedInLinkRole(acl.signedInLink);
  return {
    access,
    owner: { principal: metadata.owner, displayName: metadata.ownerName },
    domainOptions,
    domainProof,
    domainView,
    ...(domainView && { domainViewOwnerVerified: domainOptions.includes(domainView.domain) }),
    ...(await organizationSharing(metadata, identity, env, now)),
    signedInLink: linkRole ? { role: linkRole } : null,
    members: Object.entries(acl.members ?? {})
      .filter(([, member]) => roleValid(member.role))
      .map(([principal, member]) => ({ principal, ...member })),
    invites: Object.values(acl.invites ?? {}).filter((invite) => invite.expiresAt > now),
  };
}
const isAsciiHandle = (name: string): boolean => /^[a-z0-9._-]+$/i.test(name);

const isEmailLocalPart = (name: string, email: unknown): boolean => {
  if (typeof email !== "string" || !email.includes("@")) return false;
  const localPart = email.trim().split("@")[0]?.toLowerCase();
  return !!localPart && name.toLowerCase() === localPart;
};

/**
 * An explicit open can fill the authenticated recipient's active, bare grant,
 * or upgrade a stored ASCII handle / email local-part fallback to a multi-word
 * full name from the host's identity provider. ACL revision and member
 * generation fence changes to access, which this observation preserves.
 */
export function observeDirectMemberName<T extends AccessMetadata>(
  record: T,
  identity: SharingIdentity,
): T | null {
  const principal = identity.principal;
  const member = record.acl?.members?.[principal];
  const storedName = typeof member?.displayName === "string" && member.displayName.trim();
  const name =
    typeof identity.accountDisplayName === "string" && identity.accountDisplayName.trim();
  if (
    !member ||
    !roleValid(member.role) ||
    !name ||
    name === principal ||
    name.length > 128 ||
    /[@＠\p{Cc}\p{Cf}]/u.test(name) ||
    storedName === name
  )
    return null;
  const isBareGrant = (!storedName || storedName === principal) && !member.email;
  const upgradesUsernameFallback =
    !!storedName &&
    storedName !== principal &&
    /\s/u.test(name) &&
    (isAsciiHandle(storedName) || isEmailLocalPart(storedName, member.email));
  if (!isBareGrant && !upgradesUsernameFallback) return null;
  return {
    ...record,
    acl: {
      ...record.acl,
      members: { ...record.acl?.members, [principal]: { ...member, displayName: name } },
    },
  };
}

/**
 * Both hosts call this on their admission queue. Losing an optional label
 * cannot fail the recipient's read. A later open can fill it again.
 */
export async function rememberDirectMemberName<T extends AccessMetadata>(
  storage: PagesDurableObjectStorage,
  key: string,
  record: T,
  identity: SharingIdentity,
): Promise<T> {
  const named = observeDirectMemberName(record, identity);
  if (!named) return record;
  try {
    await storage.put(key, named);
    if (typeof storage.sync !== "function") throw new TypeError("Storage does not support sync()");
    await storage.sync();
    return named;
  } catch {
    return record;
  }
}

function checkedEmail(value: unknown): string {
  const email = inviteEmail(value);
  if (!email) throw new HttpError(400, "Enter a valid email address");
  return email;
}

export async function invitationMatches(
  identity: SharingIdentity,
  invite: Pick<StoredInvite, "email" | "namespace" | "expiresAt">,
  env: PagesEnv,
  now: number = Date.now(),
): Promise<boolean> {
  if (invite.expiresAt <= now || !identity.namespace || invite.namespace !== identity.namespace)
    return false;
  // A provider's address an invitation can't name matches no invitation; it
  // is the caller's credential, not input to refuse.
  if (identity.verifiedEmail) {
    const email = inviteEmail(identity.verifiedEmail);
    return email !== null && email === invite.email;
  }
  if (!identity.emailProof) return false;
  return appSessionHasFreshVerifiedEmail(
    env as unknown as import("@nteract/session").AppSessionEnvironment,
    {
      principal: identity.principal,
      metadata: identity.emailProof,
    } as unknown as import("@nteract/identity").AuthenticatedConnection,
    invite.email,
    Math.floor(now / 1000),
  );
}
/**
 * Invites are proof-gated admission requests, never email ACL rows.
 */
export async function claimInvitation<T extends AccessMetadata>(
  metadata: T,
  identity: SharingIdentity,
  env: PagesEnv,
  now: number = Date.now(),
): Promise<T | null> {
  if (metadata.deleted || identity.principal === metadata.owner) return null;
  for (const invite of Object.values(metadata.acl?.invites ?? {})) {
    if (!(await invitationMatches(identity, invite, env, now))) continue;
    // A stale invite must not downgrade a grant made explicitly in the meantime.
    const previous = metadata.acl?.members?.[identity.principal];
    if (
      typeof previous?.changedAtRevision === "number" &&
      previous.changedAtRevision > (invite.issuedRevision ?? 0)
    )
      continue;
    // An invitation never lowers a grant the member already holds.
    const role = roleValid(previous?.role) ? stronger(previous.role, invite.role) : invite.role;
    const result = proposeAccessUpdate(
      metadata,
      { principal: metadata.owner, canWrite: true, expiresAt: now + 1000 },
      {
        principal: identity.principal,
        role,
        expected_revision: metadata.acl?.revision ?? 0,
      },
      { now },
    );
    const acl = structuredClone(result.acl);
    if (acl.invites) delete acl.invites[invite.id];
    if (!result.changed) acl.revision++;
    acl.members[identity.principal] = {
      ...acl.members[identity.principal],
      displayName: identity.displayName,
      email: invite.email,
    };
    return { ...metadata, acl };
  }
  return null;
}
/**
 * A Page has one link audience at a time. Replacing one is two changes the
 * owner makes, never a side effect of the other.
 */
const audienceSet = (current: string): HttpError =>
  new HttpError(
    409,
    `This Page is shared with ${current}. Choose Restricted to turn that off first`,
    "link_audience_set",
  );

/**
 * Refuses a grant to one kind of link audience while another kind is stored.
 */
function checkOnlyAudience(
  acl: PageAcl,
  kind: "domainView" | "organizationAccess" | "signedInLink",
): void {
  if (kind !== "organizationAccess" && acl.organizationAccess)
    throw audienceSet(acl.organizationAccess.name || "an organization");
  if (kind !== "domainView" && acl.domainView)
    throw audienceSet(`everyone at ${acl.domainView.domain}`);
  if (kind !== "signedInLink" && acl.signedInLink) throw audienceSet("anyone who signs in");
}

/**
 * The company domain grant `set_domain_view` asks for, or null to withdraw
 * it. `role` is viewer when omitted. Choosing a domain, or a higher role for
 * the one already set, needs the caller's own fresh verified email at that
 * domain; lowering the stored grant's role or withdrawing needs nothing, so an
 * owner can always narrow or stop sharing.
 */
async function domainGrant(
  acl: PageAcl,
  identity: SharingIdentity,
  args: SharingMutationArgs,
  env: PagesEnv,
  now: number,
): Promise<{ domain: string; namespace: string; role: LinkRole } | null> {
  const domain = args.domain;
  if (domain === null) return null;
  if (typeof domain !== "string" || !companyViewDomains(env).includes(domain))
    throw new HttpError(400, "Choose a supported company domain");
  const role = args.role === undefined ? "viewer" : args.role;
  if (!roleValid(role)) throw new HttpError(400, "Choose Can view, Can comment or Can edit");
  checkOnlyAudience(acl, "domainView");
  const namespace =
    typeof env.NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE === "string"
      ? env.NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE.trim()
      : "";
  const proof = narrowsDomainGrant(acl.domainView, { domain, namespace, role })
    ? "verified"
    : (await companyDomainProof(env, identity, now))[domain];
  if (proof !== "verified")
    throw new HttpError(
      403,
      proof === "expired"
        ? `Your ${domain} email verification expired. Sign in again with the same account to share with ${domain}`
        : `Sign in with a verified ${domain} email to share with ${domain}`,
      "company_email_proof_required",
    );
  return { domain, namespace, role };
}

/**
 * Whether `next` keeps the stored grant's domain and namespace and only
 * lowers its role. Lowering widens nothing, so it needs no proof; a new or
 * different domain, the same role again or a higher one does.
 */
function narrowsDomainGrant(
  stored: DomainViewRecord | null | undefined,
  next: { domain: string; namespace: string; role: LinkRole },
): boolean {
  const current = stored ? domainViewRole(stored) : null;
  return (
    !!stored &&
    !!current &&
    stored.domain === next.domain &&
    stored.namespace === next.namespace &&
    MEMBER_ROLES.indexOf(next.role) < MEMBER_ROLES.indexOf(current)
  );
}

/**
 * The organization grant `set_organization_access` asks for, or null to
 * withdraw it. Choosing an organization, or a new role for the one already
 * set, needs the caller's own current membership in it; withdrawing needs
 * nothing, so an owner can always stop sharing.
 */
async function organizationGrant(
  acl: PageAcl,
  identity: SharingIdentity,
  args: SharingMutationArgs,
  env: PagesEnv,
  now: number,
): Promise<{ id: string; name: string; namespace: string; role: LinkRole } | null> {
  const id = args.organization_id;
  if (id === null) return null;
  if (typeof id !== "string" || !id) throw new HttpError(400, "Choose an organization");
  if (!roleValid(args.role)) throw new HttpError(400, "Choose Can view, Can comment or Can edit");
  checkOnlyAudience(acl, "organizationAccess");
  const lease = (await organizationLeases(env, identity, now)).find(
    (value: { id: string; name: string; namespace: string }) => value.id === id,
  );
  if (!lease) {
    const proofByOrg = (await organizationProof(env, identity, [id], now)) as Record<
      string,
      "verified" | "expired" | "missing"
    >;
    const proof = proofByOrg[id];
    throw new HttpError(
      403,
      proof === "expired"
        ? "Your organization membership was last confirmed too long ago. Sign in again with the same account to share with this organization"
        : "Share only with an organization you belong to",
      "organization_proof_required",
    );
  }
  return { id, name: lease.name, namespace: lease.namespace, role: args.role };
}

/**
 * The signed-in link `set_signed_in_link` asks for, or null to withdraw it. It
 * reaches accounts of the owner's own namespace and grants viewer or
 * commenter, never editor. An omitted role is refused, so a malformed request
 * neither opens nor closes the Page.
 */
function signedInLinkGrant(
  acl: PageAcl,
  identity: SharingIdentity,
  args: SharingMutationArgs,
): { namespace: string; role: SignedInLinkRole } | null {
  if (args.role === null) return null;
  const role = signedInLinkRole({ role: args.role });
  if (!role) throw new HttpError(400, "Choose Can view or Can comment");
  checkOnlyAudience(acl, "signedInLink");
  if (!identity.namespace) throw new HttpError(400, "Sign in again before sharing by link");
  return { namespace: identity.namespace, role };
}

/**
 * The ACL after granting `picked` the role `args` asks for. It is
 * `set_role` for the principal the directory confirmed, plus the name it
 * sent on the member row; nothing else from the pick is kept, so the grant
 * doesn't end when the person leaves the organization. Removing or changing a
 * picked member afterwards is `set_role`.
 */
function pickGrant(
  metadata: AccessMetadata,
  identity: SharingIdentity,
  args: SharingMutationArgs,
  picked: PickedOrganizationMember | undefined,
  now: number,
) {
  checkPick(args);
  // The host resolves every pick it hasn't recorded before it gets here.
  if (typeof picked?.principal !== "string")
    throw new HttpError(409, "Sharing changed; reload access before editing");
  const update = proposeAccessUpdate(
    metadata,
    identity,
    { principal: picked.principal, role: args.role, expected_revision: args.expected_revision },
    { now },
  );
  const acl = structuredClone(update.acl);
  if (!update.changed) acl.revision++;
  acl.members[picked.principal] = {
    ...acl.members[picked.principal],
    ...(update.changed ? {} : { changedAtRevision: acl.revision }),
    ...(picked.displayName && { displayName: picked.displayName }),
  };
  return acl;
}

/**
 * The receipt key `args` records under on a Page.
 */
const pageReceiptKey = async (
  args: SharingMutationArgs,
  identity: SharingIdentity,
): Promise<string> =>
  (await operationKey(args, identity, "page-access")).replace("host/operation/", "");

/**
 * Whether `args` grants an organization pick that `metadata` holds no receipt
 * for, so the host must resolve the pick with the directory before proposing
 * it. A retry of a recorded grant replays its receipt without asking again.
 * Only the owner may pick: anyone else is refused here, before the directory
 * is asked, as proposeSharingMutation would refuse them after.
 */
export async function pickNeedsResolving(
  metadata: AccessMetadata,
  identity: SharingIdentity,
  args: SharingMutationArgs | null | undefined,
  now: number = Date.now(),
): Promise<boolean> {
  if (args?.action !== GRANT_ORGANIZATION_MEMBER) return false;
  if (!pageAccess(metadata, identity, { now }).canManageAccess)
    throw new HttpError(403, "Only the owner can manage sharing");
  checkPick(args);
  return !metadata.acl?.receipts?.[await pageReceiptKey(args, identity)];
}

/**
 * Refuses a pick whose role can't be granted, before the directory is asked.
 */
export function checkPick(args: SharingMutationArgs) {
  if (!roleValid(args.role)) throw new HttpError(400, "Choose Can view, Can comment or Can edit");
}

/**
 * One sharing change to a Page or Project record. `picked`, for
 * `grant_organization_member`, is the account the directory confirmed for
 * the pick, `{ principal, displayName }` from resolveOrganizationMember: the
 * host resolves it before reading the record it passes here, so no record is
 * held across a call to the directory.
 */
export async function proposeSharingMutation<T extends AccessMetadata>(
  metadata: T,
  identity: SharingIdentity,
  args: SharingMutationArgs,
  now: number = Date.now(),
  env: PagesEnv = {},
  { picked }: { picked?: PickedOrganizationMember } = {},
): Promise<{
  metadata: T;
  receipt: { revision: number; [key: string]: unknown };
  replay: boolean;
}> {
  if (!pageAccess(metadata, identity, { now }).canManageAccess)
    throw new HttpError(403, "Only the owner can manage sharing");
  const key = await pageReceiptKey(args, identity);
  const digest = await fingerprint("page_access", args, identity);
  const previous = metadata.acl?.receipts?.[key];
  if (previous) {
    if (previous.fingerprint !== digest)
      throw new HttpError(409, "This nonce was used for a different request", "nonce_conflict");
    return { metadata, receipt: previous.receipt, replay: true };
  }
  if (
    typeof args.expected_revision !== "number" ||
    !Number.isSafeInteger(args.expected_revision) ||
    args.expected_revision !== (metadata.acl?.revision ?? 0)
  )
    throw new HttpError(409, "Sharing changed; reload access before editing");

  let acl: PageAcl & {
    revision: number;
    members: Record<string, StoredMemberGrant>;
    invites: Record<string, StoredInvite>;
  } = structuredClone({
    revision: 0,
    members: {},
    invites: {},
    ...metadata.acl,
  });
  acl.invites = Object.fromEntries(
    Object.entries(acl.invites ?? {}).filter(([, invite]) => invite.expiresAt > now),
  );
  if (args.action === "set_domain_view") {
    acl.domainView = await domainGrant(acl, identity, args, env, now);
    acl.revision++;
  } else if (args.action === "set_organization_access") {
    acl.organizationAccess = await organizationGrant(acl, identity, args, env, now);
    acl.revision++;
  } else if (args.action === SET_SIGNED_IN_LINK) {
    acl.signedInLink = signedInLinkGrant(acl, identity, args);
    acl.revision++;
  } else if (args.action === "set_role") {
    const update = proposeAccessUpdate(metadata, identity, args, { now });
    acl = {
      invites: acl.invites,
      ...structuredClone(update.acl),
    };
    if (!update.changed) {
      acl.revision++;
      acl.members[update.principal] = {
        ...acl.members[update.principal],
        changedAtRevision: acl.revision,
      };
    }
    // Removing a member also cancels any pending invitation for that same email.
    if (args.role === null) {
      const email = metadata.acl?.members?.[update.principal]?.email;
      acl = structuredClone(acl);
      for (const [id, invite] of Object.entries(acl.invites ?? {}))
        if (email && invite.email === email) delete acl.invites[id];
    }
  } else if (args.action === GRANT_ORGANIZATION_MEMBER) {
    acl = {
      invites: acl.invites,
      ...pickGrant(metadata, identity, args, picked, now),
    };
  } else if (args.action === "invite") {
    const email = checkedEmail(args.email);
    if (!roleValid(args.role)) throw new HttpError(400, "Choose Can view, Can comment or Can edit");
    if (!identity.namespace) throw new HttpError(400, "Sign in again before inviting people");
    const member = Object.entries(acl.members).find(
      ([, value]) => value.email === email && value.role !== "none",
    );
    if (member) {
      const update = proposeAccessUpdate(
        metadata,
        identity,
        { ...args, principal: member[0] },
        { now },
      );
      acl = {
        invites: acl.invites,
        ...structuredClone(update.acl),
      };
      if (!update.changed) {
        acl.revision++;
        acl.members[member[0]].changedAtRevision = acl.revision;
      }
    } else {
      const existing = Object.values(acl.invites).find(
        (value) => value.email === email && value.namespace === identity.namespace,
      );
      if (!existing && Object.keys(acl.invites).length >= 100)
        throw new HttpError(409, "This Page has too many invitations");
      const id = existing?.id ?? crypto.randomUUID();
      acl.invites[id] = {
        id,
        email,
        role: args.role,
        namespace: identity.namespace,
        expiresAt: now + lifetime,
        issuedRevision: acl.revision + 1,
      };
      acl.revision++;
    }
  } else if (args.action === "revoke_invite") {
    if (typeof args.invite_id !== "string" || !Object.hasOwn(acl.invites, args.invite_id))
      throw new HttpError(404, "Invitation not found");
    delete acl.invites[args.invite_id];
    acl.revision++;
  } else throw new HttpError(400, "Unknown sharing action");
  acl.invites = Object.fromEntries(
    Object.entries(acl.invites ?? {}).filter(([, invite]) => invite.expiresAt > now),
  );
  const receipt = { revision: acl.revision };
  // A bounded retry window must never prevent the owner from revoking access.
  // Evicted requests still carry an old expected_revision and cannot reapply.

  const receipts: Record<string, import("./access.ts").SharingReceiptRecord> = {
    ...acl.receipts,
    [key]: { fingerprint: digest, receipt },
  };
  const oldestFirst = Object.keys(receipts).sort(
    (a, b) => receipts[a].receipt.revision - receipts[b].receipt.revision,
  );
  for (const oldKey of oldestFirst.slice(0, Math.max(0, oldestFirst.length - 256)))
    delete receipts[oldKey];
  acl = { ...acl, receipts };
  return { metadata: { ...metadata, acl }, receipt, replay: false };
}
