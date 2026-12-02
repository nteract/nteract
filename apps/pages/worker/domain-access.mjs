// @ts-check
import {
  appSessionHasFreshVerifiedEmailDomain,
  NOTEBOOK_CLOUD_IDENTITY_PROOF_MAX_AGE_SECONDS,
} from "@nteract/session";
import { normalizeInviteEmail } from "@nteract/identity";
import { companyDomainValid, identityProvider } from "../identity-provider.mjs";
import { domainViewRole } from "./authz.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesEnv} PagesEnv
 * @typedef {PagesEnv | {
 *   DB?: unknown;
 *   PAGES_COMPANY_VIEW_DOMAINS?: unknown;
 *   NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE?: unknown;
 *   PAGES_IDENTITY_PROVIDER?: unknown;
 * }} DomainAccessEnv
 * @typedef {import("../types/pages.d.ts").PagesIdentity} PagesIdentity
 * @typedef {import("../types/pages.d.ts").PagesDomainAccess} PagesDomainAccess
 * @typedef {import("./authz.mjs").PageMetadataRecord} PageMetadataRecord
 * @typedef {import("./authz.mjs").LinkRole} LinkRole
 * @typedef {import("@nteract/identity").AuthenticatedConnectionMetadata} EmailProofMetadata
 * @typedef {PagesIdentity & {
 *   verifiedEmail?: string;
 *   verifiedEmailUntil?: number;
 *   domainEvidence?: { domain?: string; expiresAt?: number };
 *   emailProof?: EmailProofMetadata;
 * }} DomainIdentity
 * @typedef {"verified" | "expired" | "missing"} DomainProofState
 */

/**
 * The company domains this deployment allows, read from
 * PAGES_COMPANY_VIEW_DOMAINS: a comma-separated list, with spaces around each
 * entry ignored. Deliberately an allowlist, never a caller-provided domain or
 * a consumer provider blocklist. Every entry must be a valid hostname
 * (`companyDomainValid`) and one the identity provider's reviewed list names.
 * One entry that fails either check turns company sharing off for the whole
 * deployment.
 * @param {DomainAccessEnv} env
 * @returns {string[]}
 */
export function companyViewDomains(env) {
  const configured = env.PAGES_COMPANY_VIEW_DOMAINS;
  const principalNamespace =
    typeof env.NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE === "string"
      ? env.NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE.trim()
      : "";
  if (typeof configured !== "string" || !configured.trim() || !principalNamespace) return [];
  const values = [...new Set(configured.split(",").map((value) => value.trim()))];
  const reviewed = identityProvider(env).companyDomains;
  return values.every((value) => companyDomainValid(value) && reviewed.includes(value))
    ? values
    : [];
}

/** The Page's company domain grant, `{ domain, namespace, role }`, when this
 * deployment allows the domain, the grant is for its account namespace and
 * names a role; else null. A grant stored without a role is a viewer grant.
 * @param {PageMetadataRecord | null | undefined} metadata
 * @param {DomainAccessEnv} env
 * @returns {{ domain: string; namespace: string; role: LinkRole } | null}
 */
export function configuredDomainView(metadata, env) {
  const value = metadata?.acl?.domainView;
  const role = domainViewRole(value);
  const principalNamespace =
    typeof env.NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE === "string"
      ? env.NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE.trim()
      : "";
  return value &&
    role &&
    typeof value.domain === "string" &&
    typeof value.namespace === "string" &&
    companyViewDomains(env).includes(value.domain) &&
    value.namespace === principalNamespace
    ? { domain: value.domain, namespace: value.namespace, role }
    : null;
}

/**
 * Every host-allowed company domain this identity proves with fresh verified
 * email evidence, each as a short-lived, host-only lease. The same evidence
 * gates reading a company-shared Page and an owner offering or choosing that
 * company audience.
 * @param {PagesEnv} env
 * @param {DomainIdentity | null | undefined} identity
 * @param {number} [now]
 * @returns {Promise<Array<Required<PagesDomainAccess>>>}
 */
export async function verifiedCompanyDomains(env, identity, now = Date.now()) {
  const namespace =
    typeof env.NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE === "string"
      ? env.NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE.trim()
      : "";
  if (
    !identity ||
    !namespace ||
    identity.namespace !== namespace ||
    typeof identity.principal !== "string" ||
    !identity.principal.startsWith(`${namespace}:`) ||
    typeof identity.expiresAt !== "number" ||
    !Number.isFinite(identity.expiresAt) ||
    identity.expiresAt <= now
  )
    return [];
  /** @type {Array<Required<PagesDomainAccess>>} */
  const leases = [];
  for (const domain of companyViewDomains(env)) {
    if (identity.credentialKind === "api-key" && identity.verifiedEmail) {
      // The email is evidence only until the provider answer that verified it
      // stops being current (api-key-verifier.mjs); without that time, none.
      const until =
        typeof identity.verifiedEmailUntil === "number"
          ? Math.min(identity.expiresAt, identity.verifiedEmailUntil)
          : NaN;
      if (!(until > now)) continue;
      /** @type {string} */
      let email;
      try {
        email = normalizeInviteEmail(identity.verifiedEmail);
      } catch {
        continue;
      }
      if (email.slice(email.lastIndexOf("@") + 1) === domain)
        leases.push({ domain, namespace, expiresAt: until });
    } else if (identity.credentialKind === "upload-capability") {
      // An upload capability carries the lease its issuer held, signed by the
      // Page (asset-uploads.mjs), and holds it no longer than the issuer did.
      const evidence = identity.domainEvidence;
      if (
        evidence?.domain === domain &&
        typeof evidence.expiresAt === "number" &&
        evidence.expiresAt > now
      )
        leases.push({
          domain,
          namespace,
          expiresAt: Math.min(identity.expiresAt, evidence.expiresAt),
        });
    } else if (
      typeof identity.credentialKind === "string" &&
      ["oidc", "oauth"].includes(identity.credentialKind) &&
      identity.emailProof &&
      (await appSessionHasFreshVerifiedEmailDomain(
        /** @type {import("@nteract/session").AppSessionEnvironment} */ (
          /** @type {unknown} */ (env)
        ),
        /** @type {import("@nteract/identity").AuthenticatedConnection} */ (
          /** @type {unknown} */ ({ principal: identity.principal, metadata: identity.emailProof })
        ),
        domain,
        Math.floor(now / 1000),
      ))
    ) {
      const verifiedAt =
        typeof identity.emailProof.identityVerifiedAt === "number"
          ? identity.emailProof.identityVerifiedAt
          : 0;
      leases.push({
        domain,
        namespace,
        expiresAt: Math.min(
          identity.expiresAt,
          (verifiedAt + NOTEBOOK_CLOUD_IDENTITY_PROOF_MAX_AGE_SECONDS) * 1000,
        ),
      });
    }
  }
  return leases;
}

/**
 * Bounded, PII-free proof state for each host-allowed company domain:
 * "verified" (fresh proof), "expired" (browser/OAuth proof that bound this
 * domain but is past its freshness window), or "missing" (no proof for it).
 * Only "verified" authorizes anything; "expired" tells an owner that signing in
 * again with the same account restores it.
 * @param {PagesEnv} env
 * @param {DomainIdentity | null | undefined} identity
 * @param {number} [now]
 * @returns {Promise<Record<string, DomainProofState>>}
 */
export async function companyDomainProof(env, identity, now = Date.now()) {
  const verified = new Set(
    (await verifiedCompanyDomains(env, identity, now)).map(({ domain }) => domain),
  );
  const namespace =
    typeof env.NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE === "string"
      ? env.NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE.trim()
      : "";
  const verifiedAt = identity?.emailProof?.identityVerifiedAt;
  const mayHaveExpired =
    !!identity &&
    !!namespace &&
    identity.namespace === namespace &&
    typeof identity.principal === "string" &&
    identity.principal.startsWith(`${namespace}:`) &&
    typeof identity.credentialKind === "string" &&
    ["oidc", "oauth"].includes(identity.credentialKind) &&
    typeof verifiedAt === "number" &&
    Number.isSafeInteger(verifiedAt) &&
    verifiedAt > 0 &&
    verifiedAt * 1000 <= now;
  /** @type {Record<string, DomainProofState>} */
  const proof = {};
  for (const domain of companyViewDomains(env)) {
    if (verified.has(domain)) proof[domain] = "verified";
    else if (
      mayHaveExpired &&
      identity &&
      identity.emailProof &&
      typeof verifiedAt === "number" &&
      // Evaluated at its own verification time, the binding shows which domain
      // this stale proof covered. It authorizes nothing by itself.
      (await appSessionHasFreshVerifiedEmailDomain(
        /** @type {import("@nteract/session").AppSessionEnvironment} */ (
          /** @type {unknown} */ (env)
        ),
        /** @type {import("@nteract/identity").AuthenticatedConnection} */ (
          /** @type {unknown} */ ({ principal: identity.principal, metadata: identity.emailProof })
        ),
        domain,
        verifiedAt,
      ))
    )
      proof[domain] = "expired";
    else proof[domain] = "missing";
  }
  return proof;
}

/** Project verified evidence into a short-lived, host-only authorization lease.
 * @param {PagesEnv} env
 * @param {DomainIdentity | null | undefined} identity
 * @param {number} [now]
 * @returns {Promise<Required<PagesDomainAccess> | undefined>}
 */
export async function domainAccessForIdentity(env, identity, now = Date.now()) {
  return (await verifiedCompanyDomains(env, identity, now))[0];
}
