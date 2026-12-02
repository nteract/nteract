// @ts-check
/**
 * Per-account Page quotas.
 *
 * One limit per account bounds both its active Pages and its Pages in Trash.
 * The gateway resolves it from the authenticated identity and passes it to
 * the owner's Catalog on every call that can add a Page to either listing;
 * the Catalog counts (catalog.mjs) and refuses.
 *
 * The limit comes from the first match of:
 *
 * 1. a `principal` rule equal to the authenticated account ID;
 * 2. an `email` rule equal to the account's server-verified email;
 * 3. a `domain` rule equal to that email's domain, lowercased;
 * 4. the deploy target's default, `PAGES_DEFAULT_PAGE_QUOTA` (250 when unset).
 *
 * A matching rule replaces the default, so it may be lower, including 0,
 * which pauses the account: it can't create or restore Pages, but it can still
 * move them to Trash, which no limit caps at 0. A quota never deletes or hides
 * a Page the account already has.
 *
 * Only server-verified email counts. An API key's or Kilo agent token's
 * identity carries the email the identity provider's account endpoint verified.
 * A browser session or OAuth grant carries only HMAC
 * bindings of the verified email and its domain (app-session.ts), so each rule
 * is checked against those bindings at the time they were verified. Nothing a
 * caller sends is read as an email.
 *
 * Rules live in D1 (`pages_quota_rules`). The gateway reads the whole table,
 * at most QUOTA_RULE_LIMIT rows, once per isolate per `pageQuotaBounds.rulesMs`
 * and caches each account's answer against that snapshot. Only settled values
 * are cached, so no request awaits work another request started
 * (isolate-setup.mjs). When D1 is missing, slow or failing, every account gets
 * the default: a failure never lifts a limit. The schema setup each read
 * starts is an isolateSetup attempt, so one that hangs is abandoned after
 * `isolateSetupTimeouts.attempt` and a later refresh tries again.
 */
import {
  appSessionHasFreshVerifiedEmail,
  appSessionHasFreshVerifiedEmailDomain,
} from "@nteract/session";
import { normalizeInviteEmail } from "@nteract/identity";
import { HttpError, logFailure } from "./auth.mjs";
import { migrateSchema, withTimeout } from "./catalog-index.mjs";
import { isolateSetup } from "./isolate-setup.mjs";
import {
  MAX_PAGE_QUOTA,
  QUOTA_RULE_LIMIT,
  emailDomain,
  normalizeRuleMatch,
  validPageLimit,
} from "./quota-rule-match.mjs";

/**
 * @typedef {import("../types/pages").PagesEnv} PagesEnv
 * @typedef {import("../types/pages").PagesD1Database} PagesD1Database
 * @typedef {import("../types/pages").PagesIdentity} PagesIdentity
 * @typedef {import("@nteract/identity").AuthenticatedConnection} AuthenticatedConnection
 * @typedef {import("@nteract/session").AppSessionEnvironment} AppSessionEnvironment
 * @typedef {{
 *   provider: "app-session";
 *   principalNamespace?: string;
 *   identityVerifiedAt: number;
 *   verifiedEmailBinding: string;
 *   verifiedEmailDomainBinding?: string;
 * }} QuotaEmailProof
 * @typedef {PagesIdentity & {
 *   verifiedEmail?: string;
 *   emailProof?: Partial<QuotaEmailProof>;
 * }} QuotaIdentity
 * @typedef {{
 *   principal: Map<string, number>;
 *   email: Map<string, number>;
 *   domain: Map<string, number>;
 * }} QuotaRuleSet
 * @typedef {{
 *   limit: number;
 *   source: "principal" | "email" | "domain" | "default";
 *   fallbackLimit?: number;
 * }} ResolvedPageQuota
 * @typedef {{
 *   rules: QuotaRuleSet | null;
 *   expiresAt: number;
 *   answers: Map<string, ResolvedPageQuota>;
 * }} QuotaSnapshot
 * @typedef {{ email: string; domain: string | null; key: string; proof?: undefined }
 *   | { proof: QuotaEmailProof; key: string; email?: undefined; domain?: undefined }} QuotaEvidence
 */

export { MAX_PAGE_QUOTA, QUOTA_RULE_LIMIT, normalizeRuleMatch, validPageLimit };

export const DEFAULT_PAGE_QUOTA = 250;

/** Mutable so tests can shorten them. `rulesMs` is how long a rule snapshot
 * serves, `failureMs` how long a failed read serves the default, and `readMs`
 * bounds one read, schema setup included. */
export const pageQuotaBounds = { rulesMs: 5 * 60_000, failureMs: 30_000, readMs: 2500 };

export const QUOTA_MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "quota_rules",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS pages_quota_rules (
        match_kind TEXT NOT NULL CHECK (match_kind IN ('email', 'domain')),
        match_value TEXT NOT NULL,
        page_limit INTEGER NOT NULL CHECK (page_limit >= 0),
        note TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (match_kind, match_value)
      )`,
    ]),
  }),
  Object.freeze({
    version: 2,
    name: "principal_quota_rules",
    statements: Object.freeze([
      `CREATE TABLE pages_quota_rules_v2 (
        match_kind TEXT NOT NULL CHECK (match_kind IN ('principal', 'email', 'domain')),
        match_value TEXT NOT NULL,
        page_limit INTEGER NOT NULL CHECK (page_limit >= 0),
        note TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (match_kind, match_value)
      )`,
      `INSERT INTO pages_quota_rules_v2 (match_kind, match_value, page_limit, note, updated_at)
        SELECT match_kind, match_value, page_limit, note, updated_at FROM pages_quota_rules`,
      "DROP TABLE pages_quota_rules",
      "ALTER TABLE pages_quota_rules_v2 RENAME TO pages_quota_rules",
    ]),
  }),
]);

/**
 * @param {PagesD1Database} db
 * @param {() => string} [now]
 * @returns {Promise<number>}
 */
export function migrateQuotaRules(db, now) {
  return migrateSchema(db, { table: "pages_quota_schema", migrations: QUOTA_MIGRATIONS, now });
}

/** The deploy target's default limit. A malformed value falls back to 250.
 * @param {PagesEnv | null | undefined} env
 * @returns {number}
 */
export function defaultPageQuota(env) {
  const raw = env?.PAGES_DEFAULT_PAGE_QUOTA;
  if (raw === undefined || raw === null || raw === "") return DEFAULT_PAGE_QUOTA;
  const text = String(raw).trim();
  const value = /^\d{1,6}$/.test(text) ? Number(text) : NaN;
  return validPageLimit(value) ? value : DEFAULT_PAGE_QUOTA;
}

/** The limit a Catalog applies: the one its gateway resolved, or the target
 * default when the forward carries none (a gateway from an earlier build).
 * @param {unknown} value
 * @param {PagesEnv | null | undefined} env
 * @returns {number}
 */
export function forwardedPageLimit(value, env) {
  return validPageLimit(value) ? /** @type {number} */ (value) : defaultPageQuota(env);
}

/** Rows indexed by rule kind and match value. Values are normalized again, so a row written by
 * hand still matches; of two rows that normalize alike, the newer wins.
 * @param {Array<{ match_kind?: unknown; match_value?: unknown; page_limit?: unknown; updated_at?: unknown }>} rows
 * @returns {QuotaRuleSet}
 */
function ruleSet(rows) {
  /** @type {QuotaRuleSet} */
  const rules = { principal: new Map(), email: new Map(), domain: new Map() };
  const sorted = [...rows].sort((a, b) => Number(a.updated_at ?? 0) - Number(b.updated_at ?? 0));
  for (const row of sorted) {
    if (row.match_kind !== "principal" && row.match_kind !== "email" && row.match_kind !== "domain")
      continue;
    const value = normalizeRuleMatch(row.match_kind, row.match_value);
    if (
      !value ||
      typeof row.page_limit !== "number" ||
      !Number.isSafeInteger(row.page_limit) ||
      row.page_limit < 0
    )
      continue;
    rules[row.match_kind].set(value, Math.min(row.page_limit, MAX_PAGE_QUOTA));
  }
  return rules;
}

const ready = isolateSetup(/** @param {PagesD1Database} db */ (db) => migrateQuotaRules(db));
/** db → { rules, expiresAt, answers }. `rules` is null after a failed read.
 * @type {WeakMap<PagesD1Database, QuotaSnapshot>}
 */
const snapshots = new WeakMap();

/**
 * @param {PagesD1Database} db
 * @returns {Promise<QuotaRuleSet>}
 */
async function readRules(db) {
  await ready(db);
  const result = await db
    .prepare(
      `SELECT match_kind, match_value, page_limit, updated_at FROM pages_quota_rules
      ORDER BY match_kind, match_value LIMIT ?`,
    )
    .bind(QUOTA_RULE_LIMIT + 1)
    .all();
  const rows = result.results ?? [];
  if (rows.length > QUOTA_RULE_LIMIT)
    throw new Error(`pages_quota_rules holds more than ${QUOTA_RULE_LIMIT} rules`);
  return ruleSet(rows);
}

/**
 * @param {PagesD1Database} db
 * @param {number} now
 * @returns {Promise<QuotaSnapshot>}
 */
async function snapshot(db, now) {
  const cached = snapshots.get(db);
  if (cached && cached.expiresAt > now) return cached;
  /** @type {QuotaRuleSet | null} */
  let rules = null;
  try {
    rules = await withTimeout(readRules(db), pageQuotaBounds.readMs, "Quota rules read timed out");
  } catch (error) {
    logFailure(error, "page-quota");
  }
  /** @type {QuotaSnapshot} */
  const next = {
    rules,
    expiresAt: now + (rules ? pageQuotaBounds.rulesMs : pageQuotaBounds.failureMs),
    answers: new Map(),
  };
  snapshots.set(db, next);
  return next;
}

/** What an identity proves about its email, or null when it proves nothing.
 * @param {QuotaIdentity | null | undefined} identity
 * @returns {QuotaEvidence | null}
 */
export function quotaEvidence(identity) {
  const kind = identity?.credentialKind;
  if (kind === "api-key" || kind === "kilo-token") {
    if (typeof identity?.verifiedEmail !== "string") return null;
    /** @type {string} */
    let email;
    try {
      email = normalizeInviteEmail(identity.verifiedEmail);
    } catch {
      return null;
    }
    return { email, domain: emailDomain(email), key: `email:${email}` };
  }
  const proof = identity?.emailProof;
  if (
    (kind === "oidc" || kind === "oauth") &&
    proof?.provider === "app-session" &&
    typeof proof.identityVerifiedAt === "number" &&
    Number.isSafeInteger(proof.identityVerifiedAt) &&
    proof.identityVerifiedAt > 0 &&
    typeof proof.verifiedEmailBinding === "string"
  ) {
    const validProof = /** @type {QuotaEmailProof} */ (proof);
    return {
      proof: validProof,
      key: `binding:${validProof.identityVerifiedAt}:${validProof.verifiedEmailBinding}:${validProof.verifiedEmailDomainBinding ?? ""}`,
    };
  }
  return null;
}

/**
 * @param {PagesEnv} env
 * @param {QuotaIdentity} identity
 * @param {QuotaEvidence} evidence
 * @param {QuotaRuleSet} rules
 * @returns {Promise<ResolvedPageQuota | null>}
 */
async function matchRules(env, identity, evidence, rules) {
  if (evidence.email !== undefined) {
    const emailLimit = rules.email.get(evidence.email);
    if (emailLimit !== undefined) return { limit: emailLimit, source: "email" };
    if (evidence.domain) {
      const domainLimit = rules.domain.get(evidence.domain);
      if (domainLimit !== undefined) return { limit: domainLimit, source: "domain" };
    }
    return null;
  }
  // Checked as of the proof's own verification time: it shows which email the
  // server verified for this principal, and a quota grants no access.
  const connection = /** @type {AuthenticatedConnection} */ (
    /** @type {unknown} */ ({ principal: identity.principal, metadata: evidence.proof })
  );
  const sessionEnv = /** @type {AppSessionEnvironment} */ (/** @type {unknown} */ (env));
  const at = evidence.proof.identityVerifiedAt;
  for (const [email, limit] of rules.email)
    if (await appSessionHasFreshVerifiedEmail(sessionEnv, connection, email, at))
      return { limit, source: "email" };
  for (const [domain, limit] of rules.domain)
    if (await appSessionHasFreshVerifiedEmailDomain(sessionEnv, connection, domain, at))
      return { limit, source: "domain" };
  return null;
}

/** The limit supported by the owner's credential when no principal rule applies.
 * @param {PagesEnv} env
 * @param {QuotaIdentity} identity
 * @param {QuotaSnapshot & { rules: QuotaRuleSet }} current
 * @param {ResolvedPageQuota} fallback
 * @returns {Promise<ResolvedPageQuota>}
 */
async function credentialQuota(env, identity, current, fallback) {
  const evidence = quotaEvidence(identity);
  if (!evidence) return fallback;
  const key = `${identity.principal}\u0000${evidence.key}`;
  const known = current.answers.get(key);
  if (known) return known;
  try {
    const answer = (await matchRules(env, identity, evidence, current.rules)) ?? fallback;
    if (current.answers.size >= 10_000) current.answers.clear();
    current.answers.set(key, answer);
    return answer;
  } catch (error) {
    logFailure(error, "page-quota");
    return fallback;
  }
}

/** On an owner's listing, also resolve the fallback that their Catalog can
 * use for Project editors after a principal override is removed.
 * @param {PagesEnv | null | undefined} env
 * @param {QuotaIdentity | null | undefined} identity
 * @param {number} [now]
 * @param {{ includeFallback?: boolean }} [options]
 * @returns {Promise<ResolvedPageQuota>}
 */
export async function resolvePageQuota(
  env,
  identity,
  now = Date.now(),
  { includeFallback = false } = {},
) {
  /** @type {ResolvedPageQuota} */
  const fallback = { limit: defaultPageQuota(env), source: "default" };
  const db = /** @type {PagesD1Database | undefined} */ (env?.DB);
  if (!identity?.principal || !env || !db?.prepare) return fallback;
  const current = await snapshot(db, now);
  if (!current.rules) return fallback;
  const loaded = /** @type {QuotaSnapshot & { rules: QuotaRuleSet }} */ (current);
  const limit = loaded.rules.principal.get(identity.principal);
  if (limit === undefined) return credentialQuota(env, identity, loaded, fallback);
  /** @type {ResolvedPageQuota} */
  const quota = { limit, source: "principal" };
  if (includeFallback)
    quota.fallbackLimit = (await credentialQuota(env, identity, loaded, fallback)).limit;
  return quota;
}

/** "1 Page", "250 Pages", "1,000 Pages".
 * @param {number} value
 * @returns {string}
 */
export const pageCount = (value) =>
  `${String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",")} ${value === 1 ? "Page" : "Pages"}`;

/** The refusal body when `prefix` ("page/" or "trash/") is at `limit`. Trash
 * is never full at limit 0 (Catalog destinationCapacity).
 * @param {string} prefix
 * @param {{ limit: number; count: number }} quota
 * @returns {{
 *   status: 409;
 *   body: {
 *     error: string;
 *     code: "trash_capacity" | "page_quota_exceeded";
 *     limit: number;
 *     count: number;
 *   };
 * }}
 */
export function quotaRefusal(prefix, { limit, count }) {
  const trash = prefix === "trash/";
  const error = trash
    ? `This alpha release allows ${pageCount(limit)} in Trash per account. Permanently delete Pages from Trash before moving more Pages there.`
    : limit === 0
      ? "Creating Pages is turned off for this account."
      : `This alpha release allows ${pageCount(limit)} per account.`;
  return {
    status: 409,
    body: { error, code: trash ? "trash_capacity" : "page_quota_exceeded", limit, count },
  };
}

/**
 * @param {string} prefix
 * @param {{ limit: number; count: number }} quota
 */
export function quotaError(prefix, quota) {
  const { status, body } = quotaRefusal(prefix, quota);
  return Object.assign(new HttpError(status, body.error, body.code), {
    details: { limit: body.limit, count: body.count },
  });
}

/** Drop cached rule snapshots; tests call this between cases.
 * @param {PagesD1Database} db
 */
export function resetPageQuotaCache(db) {
  snapshots.delete(db);
}
