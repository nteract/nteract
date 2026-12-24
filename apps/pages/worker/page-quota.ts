/**
 * Per-account Page quotas.
 *
 * One limit per account bounds both its active Pages and its Pages in Trash.
 * The gateway resolves it from the authenticated identity and passes it to
 * the owner's Catalog on every call that can add a Page to either listing;
 * the Catalog counts (catalog.ts) and refuses.
 *
 * The limit comes from the first match of:
 *
 * 1. a `principal` rule equal to the authenticated account ID;
 * 2. an `email` rule equal to the account's server-verified email;
 * 3. a `domain` rule equal to that email's domain, lowercased;
 * 4. an identity-provider `entitlement` (`entitledPageLimit`, when valid);
 * 5. the deploy target's default, `PAGES_DEFAULT_PAGE_QUOTA` (250 when unset).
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
 * at most QUOTA_RULE_LIMIT rows, once per isolate per `pageQuotaBounds.rulesMs`,
 * from a D1 replica when one is nearer (a changed rule already takes that long),
 * and caches each account's answer against that snapshot. Only settled values
 * are cached, so no request awaits work another request started
 * (isolate-setup.ts). When D1 is missing, slow or failing, every account gets
 * the default: a failure never lifts a limit. The schema setup each read
 * starts is an isolateSetup attempt, so one that hangs is abandoned after
 * `isolateSetupTimeouts.attempt` and a later refresh tries again.
 */
import {
  appSessionHasFreshVerifiedEmail,
  appSessionHasFreshVerifiedEmailDomain,
} from "@nteract/session";
import { normalizeInviteEmail } from "@nteract/identity";
import { HttpError, logFailure } from "./auth.ts";
import { migrateSchema, withTimeout } from "./catalog-index.ts";
import { readReplica, timeQuery } from "./d1-sessions.ts";
import { isolateSetup } from "./isolate-setup.ts";
import { NO_TIMING } from "./server-timing.ts";
import {
  MAX_PAGE_QUOTA,
  QUOTA_RULE_LIMIT,
  emailDomain,
  normalizeRuleMatch,
  validPageLimit,
} from "./quota-rule-match.ts";

export type PagesEnv = import("../types/pages").PagesEnv;
export type PagesD1Database = import("../types/pages").PagesD1Database;
export type PagesIdentity = import("../types/pages").PagesIdentity;
export type AuthenticatedConnection = import("@nteract/identity").AuthenticatedConnection;
export type AppSessionEnvironment = import("@nteract/session").AppSessionEnvironment;
export type QuotaEmailProof = {
  provider: "app-session";
  principalNamespace?: string;
  identityVerifiedAt: number;
  verifiedEmailBinding: string;
  verifiedEmailDomainBinding?: string;
};
export type QuotaIdentity = PagesIdentity & {
  verifiedEmail?: string;
  emailProof?: Partial<Omit<QuotaEmailProof, "provider">> & { provider?: string };
  entitledPageLimit?: number;
};
export type QuotaRuleSet = {
  principal: Map<string, number>;
  email: Map<string, number>;
  domain: Map<string, number>;
};
export type ResolvedPageQuota = {
  limit: number;
  source: "principal" | "email" | "domain" | "entitlement" | "default";
  fallbackLimit?: number;
};
export type QuotaSnapshot = {
  rules: QuotaRuleSet | null;
  expiresAt: number;
  answers: Map<string, ResolvedPageQuota>;
};
export type QuotaEvidence =
  | { email: string; domain: string | null; key: string; proof?: undefined }
  | { proof: QuotaEmailProof; key: string; email?: undefined; domain?: undefined };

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

export function migrateQuotaRules(db: PagesD1Database, now?: () => string): Promise<number> {
  return migrateSchema(db, { table: "pages_quota_schema", migrations: QUOTA_MIGRATIONS, now });
}

/**
 * The deploy target's default limit. A malformed value falls back to 250.
 */
export function defaultPageQuota(env: PagesEnv | null | undefined): number {
  const raw = env?.PAGES_DEFAULT_PAGE_QUOTA;
  if (raw === undefined || raw === null || raw === "") return DEFAULT_PAGE_QUOTA;
  const text = String(raw).trim();
  const value = /^\d{1,6}$/.test(text) ? Number(text) : NaN;
  return validPageLimit(value) ? value : DEFAULT_PAGE_QUOTA;
}

/**
 * The limit a Catalog applies: the one its gateway resolved, or the target
 * default when the forward carries none (a gateway from an earlier build).
 */
export function forwardedPageLimit(value: unknown, env: PagesEnv | null | undefined): number {
  return validPageLimit(value) ? (value as number) : defaultPageQuota(env);
}

/**
 * Rows indexed by rule kind and match value. Values are normalized again, so a row written by
 * hand still matches; of two rows that normalize alike, the newer wins.
 */
function ruleSet(
  rows: Array<{
    match_kind?: unknown;
    match_value?: unknown;
    page_limit?: unknown;
    updated_at?: unknown;
  }>,
): QuotaRuleSet {
  const rules: QuotaRuleSet = { principal: new Map(), email: new Map(), domain: new Map() };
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

const ready = isolateSetup((db: PagesD1Database) => migrateQuotaRules(db));
/**
 * db → { rules, expiresAt, answers }. `rules` is null after a failed read.
 */
const snapshots: WeakMap<PagesD1Database, QuotaSnapshot> = new WeakMap();
/**
 * db → monotonic invalidation generation. An in-flight read started before
 * `invalidatePageQuotaCache(db)` discards its result instead of overwriting
 * the cache with stale rules.
 */
const generations: WeakMap<PagesD1Database, number> = new WeakMap();

const generationOf = (db: PagesD1Database): number => generations.get(db) ?? 0;

async function readRules(db: PagesD1Database, timing: typeof NO_TIMING): Promise<QuotaRuleSet> {
  await ready(db);
  const result = await readReplica(db, (from) =>
    timeQuery(timing, () =>
      from
        .prepare(
          `SELECT match_kind, match_value, page_limit, updated_at FROM pages_quota_rules
      ORDER BY match_kind, match_value LIMIT ?`,
        )
        .bind(QUOTA_RULE_LIMIT + 1)
        .all(),
    ),
  );
  const rows = result.results ?? [];
  if (rows.length > QUOTA_RULE_LIMIT)
    throw new Error(`pages_quota_rules holds more than ${QUOTA_RULE_LIMIT} rules`);
  return ruleSet(rows);
}

async function snapshot(
  db: PagesD1Database,
  now: number,
  timing: typeof NO_TIMING,
): Promise<QuotaSnapshot> {
  const cached = snapshots.get(db);
  if (cached && cached.expiresAt > now) return cached;

  const gen = generationOf(db);
  let rules: QuotaRuleSet | null = null;
  try {
    rules = await withTimeout(
      readRules(db, timing),
      pageQuotaBounds.readMs,
      "Quota rules read timed out",
    );
  } catch (error) {
    logFailure(error, "page-quota");
  }

  const next: QuotaSnapshot = {
    rules,
    expiresAt: now + (rules ? pageQuotaBounds.rulesMs : pageQuotaBounds.failureMs),
    answers: new Map(),
  };
  if (generationOf(db) === gen) snapshots.set(db, next);
  return next;
}

/**
 * What an identity proves about its email, or null when it proves nothing.
 */
export function quotaEvidence(identity: QuotaIdentity | null | undefined): QuotaEvidence | null {
  const kind = identity?.credentialKind;
  if (kind === "api-key" || kind === "kilo-token") {
    if (typeof identity?.verifiedEmail !== "string") return null;

    let email: string;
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
    const validProof = proof as QuotaEmailProof;
    return {
      proof: validProof,
      key: `binding:${validProof.identityVerifiedAt}:${validProof.verifiedEmailBinding}:${validProof.verifiedEmailDomainBinding ?? ""}`,
    };
  }
  return null;
}

async function matchRules(
  env: PagesEnv,
  identity: QuotaIdentity,
  evidence: QuotaEvidence,
  rules: QuotaRuleSet,
): Promise<ResolvedPageQuota | null> {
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
  const connection = {
    principal: identity.principal,
    metadata: evidence.proof,
  } as unknown as AuthenticatedConnection;
  const sessionEnv = env as unknown as AppSessionEnvironment;
  const at = evidence.proof.identityVerifiedAt;
  for (const [email, limit] of rules.email)
    if (await appSessionHasFreshVerifiedEmail(sessionEnv, connection, email, at))
      return { limit, source: "email" };
  for (const [domain, limit] of rules.domain)
    if (await appSessionHasFreshVerifiedEmailDomain(sessionEnv, connection, domain, at))
      return { limit, source: "domain" };
  return null;
}

/**
 * The limit supported by the owner's credential when no principal rule applies.
 */
async function credentialQuota(
  env: PagesEnv,
  identity: QuotaIdentity,
  current: QuotaSnapshot & { rules: QuotaRuleSet },
  fallback: ResolvedPageQuota,
  errorFallback: ResolvedPageQuota,
): Promise<ResolvedPageQuota> {
  const evidence = quotaEvidence(identity);
  if (!evidence) return fallback;
  const entitlementKey = validPageLimit(identity.entitledPageLimit)
    ? String(identity.entitledPageLimit)
    : "";
  const key = `${identity.principal}\u0000${evidence.key}\u0000${entitlementKey}`;
  const known = current.answers.get(key);
  if (known) return known;
  try {
    const answer = (await matchRules(env, identity, evidence, current.rules)) ?? fallback;
    if (current.answers.size >= 10_000) current.answers.clear();
    current.answers.set(key, answer);
    return answer;
  } catch (error) {
    logFailure(error, "page-quota");
    return errorFallback;
  }
}

/**
 * On an owner's listing, also resolve the fallback that their Catalog can
 * use for Project editors after a principal override is removed.
 */
export async function resolvePageQuota(
  env: PagesEnv | null | undefined,
  identity: QuotaIdentity | null | undefined,
  now: number = Date.now(),
  {
    includeFallback = false,
    timing = NO_TIMING,
  }: { includeFallback?: boolean; timing?: typeof NO_TIMING } = {},
): Promise<ResolvedPageQuota> {
  const defaultLimit = defaultPageQuota(env);
  const entitlement = validPageLimit(identity?.entitledPageLimit)
    ? (identity!.entitledPageLimit as number)
    : undefined;
  const fallback: ResolvedPageQuota =
    entitlement !== undefined
      ? { limit: entitlement, source: "entitlement" }
      : { limit: defaultLimit, source: "default" };
  // When D1 is unavailable, never elevate above `defaultLimit` (an operator
  // rule may have capped or frozen the account), while keeping any lower
  // provider entitlement such as a 0 freeze.
  const unavailableFallback: ResolvedPageQuota =
    entitlement !== undefined && entitlement < defaultLimit
      ? { limit: entitlement, source: "entitlement" }
      : { limit: defaultLimit, source: "default" };
  const db = env?.DB as PagesD1Database | undefined;
  if (!identity?.principal || !env || !db?.prepare) return unavailableFallback;
  const current = await snapshot(db, now, timing);
  if (!current.rules) return unavailableFallback;
  const loaded = current as QuotaSnapshot & { rules: QuotaRuleSet };
  const limit = loaded.rules.principal.get(identity.principal);
  if (limit === undefined)
    return credentialQuota(env, identity, loaded, fallback, unavailableFallback);

  const quota: ResolvedPageQuota = { limit, source: "principal" };
  if (includeFallback)
    quota.fallbackLimit = (
      await credentialQuota(env, identity, loaded, fallback, unavailableFallback)
    ).limit;
  return quota;
}

/**
 * "1 Page", "250 Pages", "1,000 Pages".
 */
export const pageCount = (value: number): string =>
  `${String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",")} ${value === 1 ? "Page" : "Pages"}`;

/**
 * The refusal body when `prefix` ("page/" or "trash/") is at `limit`. Trash
 * is never full at limit 0 (Catalog destinationCapacity).
 */
export function quotaRefusal(
  prefix: string,
  { limit, count }: { limit: number; count: number },
): {
  status: 409;
  body: {
    error: string;
    code: "trash_capacity" | "page_quota_exceeded";
    limit: number;
    count: number;
  };
} {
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

export function quotaError(prefix: string, quota: { limit: number; count: number }) {
  const { status, body } = quotaRefusal(prefix, quota);
  return Object.assign(new HttpError(status, body.error, body.code), {
    details: { limit: body.limit, count: body.count },
  });
}

/**
 * Drop the isolate's cached rule snapshot so the next resolution reads fresh D1 rows.
 */
export function invalidatePageQuotaCache(db: PagesD1Database | null | undefined): void {
  if (!db) return;
  generations.set(db, generationOf(db) + 1);
  snapshots.delete(db);
}

/**
 * Drop cached rule snapshots; tests call this between cases.
 */
export function resetPageQuotaCache(db: PagesD1Database) {
  invalidatePageQuotaCache(db);
}
