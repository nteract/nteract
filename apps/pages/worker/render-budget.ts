// The server render ledger: D1 tables `pages_render_budget`,
// `pages_render_counts` and `pages_render_reservations`, the single normative
// record of what server renders have been charged (docs/adr/pages-render-links.md,
// Decision 7).
//
// Provenance (DEPLOYMENT.md "Where state lives"):
//
// - NORMATIVE. Nothing else holds these numbers: no Durable Object, Page host
//   record, usage table or Cloudflare report is read back into them, so
//   nothing can regenerate a row. No reconcile pass, migration or repair may
//   clear or rewrite them. The one deletion is the prune in a reserving
//   `reserveRenders` call, which drops reservations older than a day and daily
//   counts older than a week; month rows are kept.
// - The family has its own schema-version table, `pages_render_schema`, and its
//   own migration list (`RENDER_BUDGET_MIGRATIONS`), apart from the catalog's
//   projection chain. It reads no catalog table. It shares D1's `DB` binding,
//   which `PAGES_CATALOG_INDEX` turns on for the Worker; that flag gates access
//   to the database and does not make this ledger an index.
//
// A server render is a paid browser call. Before the call the host reserves
// the call's full time limit against the month's budget, adds to a daily count
// per account and kind, and records the render for its Page, target and theme.
// After the call it settles the reservation to the milliseconds the browser
// used, which may be more or less than the hold.
//
// A reservation's lifecycle:
//
// - `held`: `settled_by IS NULL`. The month is charged the full `held_ms`.
// - `settled`: `settled_by` names the settle attempt that claimed the row. The
//   month is charged `spent_ms`.
//
// Events: `reserve` creates rows in `held`, all of one request or none.
// `settle` moves one row from `held` to `settled` once; its guard is
// `settled_by IS NULL` in the claim statement, so a second settle changes
// nothing. `prune` deletes a row of either state a day after `reserved_at`,
// and runs only in a call that reserves.
// A call that times out or fails is never settled and keeps its full hold.
//
// A row is the ledger's only memory of a render, so both answers that depend
// on it last as long as the row does, RENDER_RESERVATION_KEEP_MS: a reserve
// asked again with the same ids after its row is pruned is a new reservation
// and is charged again, and a settle for a pruned row changes nothing, so the
// full hold stands. A caller retries a lost answer within minutes; raise the
// keep time before any caller retries on a longer fuse.
// Every guard lives in SQL inside one batch (one D1 transaction), so
// concurrent requests from any number of hosts cannot pass a limit together.

import { catalogIndexEpoch, catalogIndexTimeouts, withTimeout } from "./catalog-index.ts";
import { migrateSchema } from "./d1-schema.ts";
import { isolateSetup } from "./isolate-setup.ts";

export type PagesD1Database = import("../types/pages.d.ts").PagesD1Database;
export type PagesD1Result = import("../types/pages.d.ts").PagesD1Result;
export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type RenderD1Database = PagesD1Database & { batch: NonNullable<PagesD1Database["batch"]> };
export type RenderKind = "agent" | "card";
export type RenderTheme = "light" | "dark";
export type RenderBudgetLimits = { budgetMs: number; agentDaily: number; cardDaily: number };
export type RenderReservationRequest = {
  kind: RenderKind;
  account: string;
  pageId: string;
  target: string;
  renders: ReadonlyArray<{ id: string; theme: RenderTheme }>;
  holdMs: number;
  now: number;
};
export type RenderRefusalCode = "render_budget_spent" | "render_daily_limit" | "render_too_soon";
export type RenderReservation =
  | { reserved: true }
  | { reserved: false; code: RenderRefusalCode; retryAt: number };

const TIMED_OUT = "Render budget timed out";
const MINUTE = 60_000;
const DAY = 86_400_000;

/** The longest hold or spend one render may record: twice the renderer's own
 * 60-second limit. Change it with the renderer's time limits. */
export const MAX_RENDER_MS = 120_000;
/** Two renders of one Page and target, in any shared theme, are this far apart
 * at least. */
export const RENDER_GAP_MS = MINUTE;
/** How long a reservation row is kept, and so how long a reserve asked again
 * with the same ids is recognized and a settle can still land. A settle needs
 * the row for about a minute and the gap for one; the rest is slack for a
 * restarted host that asks again. */
export const RENDER_RESERVATION_KEEP_MS = DAY;
/** How long a daily count is kept after its day. */
export const RENDER_COUNT_KEEP_DAYS = 7;

const DEFAULT_BUDGET_MINUTES = 600;
const DEFAULT_AGENT_DAILY = 50;
const DEFAULT_CARD_DAILY = 40;
/** The last epoch millisecond whose ISO string has a four-digit year, so the
 * `YYYY-MM` and `YYYY-MM-DD` keys keep their shape. */
const MAX_NOW = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
/** The longest account, Page id, target or render id. An account is a principal,
 * which access.ts bounds at 512 characters. */
const MAX_KEY_LENGTH = 512;
const THEMES: ReadonlySet<string> = new Set(["light", "dark"]);

/** The ledger's migrations, numbered from 1 in `pages_render_schema`.
 * NORMATIVE, not a projection: no migration may drop, clear or rewrite these
 * rows, so each one only adds.
 *
 * - `pages_render_budget`: one row per UTC month (`YYYY-MM`). `charged_ms` is
 *   each held reservation's full `held_ms` plus each settled one's `spent_ms`.
 * - `pages_render_counts`: renders reserved per UTC day (`YYYY-MM-DD`), kind
 *   and account.
 * - `pages_render_reservations`: one row per render. `reserved_by` is the
 *   reserve attempt that inserted it and `settled_by` the settle attempt that
 *   claimed it; both are random per attempt and gate that attempt's own
 *   budget and count writes. The first index answers the one-minute gap, the
 *   second the prune, the third a reserve's read of an earlier attempt's
 *   rows. */
export const RENDER_BUDGET_MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "pages_render_ledger",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS pages_render_budget (
        month TEXT PRIMARY KEY,
        charged_ms INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS pages_render_counts (
        day TEXT NOT NULL,
        kind TEXT NOT NULL,
        account TEXT NOT NULL,
        renders INTEGER NOT NULL,
        PRIMARY KEY (day, kind, account)
      ) WITHOUT ROWID`,
      `CREATE TABLE IF NOT EXISTS pages_render_reservations (
        id TEXT PRIMARY KEY,
        month TEXT NOT NULL,
        day TEXT NOT NULL,
        kind TEXT NOT NULL,
        account TEXT NOT NULL,
        page_id TEXT NOT NULL,
        target TEXT NOT NULL,
        theme TEXT NOT NULL,
        reserved_at INTEGER NOT NULL,
        held_ms INTEGER NOT NULL,
        reserved_by TEXT NOT NULL,
        spent_ms INTEGER,
        settled_by TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS pages_render_reservations_by_render
        ON pages_render_reservations (page_id, target, theme, reserved_at)`,
      `CREATE INDEX IF NOT EXISTS pages_render_reservations_by_time
        ON pages_render_reservations (reserved_at)`,
      `CREATE INDEX IF NOT EXISTS pages_render_reservations_by_attempt
        ON pages_render_reservations (reserved_by)`,
    ]),
  }),
]);

/**
 * Apply the ledger's pending migrations; returns its schema version.
 */
export function migrateRenderBudget(
  db: PagesD1Database,
  migrations: typeof RENDER_BUDGET_MIGRATIONS = RENDER_BUDGET_MIGRATIONS,
  now: () => string = () => new Date().toISOString(),
) {
  return migrateSchema(db, { table: "pages_render_schema", migrations, now });
}

const ledgerReady = isolateSetup((db: PagesD1Database) => migrateRenderBudget(db));

/**
 * The D1 binding with the ledger's schema current, or null when the
 * deployment has no D1 binding the Worker may use (`PAGES_CATALOG_INDEX` off
 * or no `DB`). Without the ledger a server render cannot be budgeted, so a
 * null here means the caller starts no render. Throws when D1 doesn't answer
 * within the catalog read timeout.
 *
 * The timeout ends this caller's wait and nothing else: `isolateSetup` keeps
 * the schema setup it started or joined, and that setup is not cancelled. A
 * later caller passes at once when the setup has finished, and otherwise
 * waits within this same bound.
 */
export async function renderBudgetDatabase(
  env: PagesEnv & { DB?: PagesD1Database },
): Promise<RenderD1Database | null> {
  if (!catalogIndexEpoch(env as Parameters<typeof catalogIndexEpoch>[0])) return null;
  const db = env.DB as RenderD1Database;
  await withTimeout(ledgerReady(db), catalogIndexTimeouts.read, TIMED_OUT);
  return db;
}

/** The largest limit a variable may set: six digits. */
const MAX_LIMIT = 999_999;

function limitOf(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === "number")
    return Number.isInteger(raw) && raw >= 0 && raw <= MAX_LIMIT ? raw : 0;
  if (typeof raw !== "string") return 0;
  const text = raw.trim();
  if (text === "") return fallback;
  return /^\d{1,6}$/.test(text) ? Number(text) : 0;
}

/**
 * The deployment's limits. `PAGES_RENDER_BUDGET_MINUTES` is the month's
 * browser time (default 600, the ten hours the plan includes);
 * `PAGES_RENDER_DAILY_LIMIT` is each account's daily agent renders (default
 * 50); `PAGES_RENDER_CARD_DAILY_LIMIT` is each Page owner's daily card
 * pictures (default 40). Unset, null, empty or blank takes the default; a
 * string of one to six digits, padded or not, or a whole number in that range
 * is the value. Zero is a limit: it refuses every reservation of that kind.
 *
 * Any other value, of any type, is 0. That fails closed where
 * `defaultPageQuota` falls back
 * to its default, on purpose: these limits bound money, and a typo in one
 * must stop renders rather than spend the full default.
 */
export function renderBudgetLimits(env: PagesEnv | null | undefined): RenderBudgetLimits {
  return {
    budgetMs: limitOf(env?.PAGES_RENDER_BUDGET_MINUTES, DEFAULT_BUDGET_MINUTES) * MINUTE,
    agentDaily: limitOf(env?.PAGES_RENDER_DAILY_LIMIT, DEFAULT_AGENT_DAILY),
    cardDaily: limitOf(env?.PAGES_RENDER_CARD_DAILY_LIMIT, DEFAULT_CARD_DAILY),
  };
}

/** Rows a statement of a batch changed. Both writers decide on this, so a
 * result without the count is an error, not zero. It is read after the batch
 * has committed, so a throw says nothing about what the batch wrote; each
 * writer's comment says what a retry then answers. */
function changesOf(result: PagesD1Result | undefined): number {
  const changes = result?.meta?.changes;
  if (typeof changes !== "number" || !Number.isSafeInteger(changes) || changes < 0)
    throw new Error("A render ledger statement answered without its changed-row count");
  return changes;
}

const isoDay = (now: number): string => new Date(now).toISOString().slice(0, 10);
const isoMonth = (now: number): string => new Date(now).toISOString().slice(0, 7);

function nextMonthStart(now: number): number {
  const at = new Date(now);
  return Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1);
}

function nextDayStart(now: number): number {
  const at = new Date(now);
  return Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1);
}

function key(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_KEY_LENGTH)
    throw new TypeError(`${name} must be a string of 1 to ${MAX_KEY_LENGTH} characters`);
  return value;
}

function validRequest(request: RenderReservationRequest): void {
  const { kind, renders, holdMs, now } = request;
  if (kind !== "agent" && kind !== "card") throw new TypeError("kind must be agent or card");
  key(request.account, "account");
  key(request.pageId, "pageId");
  key(request.target, "target");
  if (!Array.isArray(renders) || renders.length === 0)
    throw new TypeError("renders must list at least one render");
  const ids = new Set(renders.map((render) => key(render?.id, "id")));
  const themes = new Set(renders.map((render) => render?.theme));
  if (ids.size !== renders.length) throw new TypeError("render ids must be distinct");
  if (themes.size !== renders.length) throw new TypeError("render themes must be distinct");
  for (const theme of themes)
    if (!THEMES.has(theme as string)) throw new TypeError("theme must be light or dark");
  if (!Number.isInteger(holdMs) || holdMs < 1 || holdMs > MAX_RENDER_MS)
    throw new TypeError(`holdMs must be an integer from 1 to ${MAX_RENDER_MS}`);
  if (!Number.isSafeInteger(now) || now < 0 || now > MAX_NOW)
    throw new TypeError("now must be a time in epoch milliseconds before the year 10000");
}

function validLimits(limits: RenderBudgetLimits): void {
  for (const name of ["budgetMs", "agentDaily", "cardDaily"] as const) {
    const value = limits?.[name];
    if (!Number.isSafeInteger(value) || value < 0)
      throw new TypeError(`limits.${name} must be a non-negative integer`);
  }
}

/** A SQL fragment and the values its `?` placeholders bind, in order. */
type Fragment = { sql: string; params: unknown[] };

/**
 * Reserve one request's renders, all or none. Returns `{ reserved: true }`, or
 * a refusal with the code of the limit that refused and `retryAt`, the epoch
 * milliseconds when that limit next has room. When several refuse, the order
 * is fixed: the month's budget (`render_budget_spent`, room at the next UTC
 * month), then the kind's daily count (`render_daily_limit`, the next UTC
 * day), then the one-minute gap (`render_too_soon`, a minute after the latest
 * render of this Page and target in an asked theme). A caller that waits for
 * the named limit then meets the others only if they still refuse, and the
 * gap, the shortest wait in all but the last minute of a day, comes last.
 *
 * The month is charged `holdMs` per render. A card spends only down to a
 * fifth of the budget, so the last fifth is held for agents' own requests.
 *
 * One batch, one transaction, decides and applies the request. Its first
 * statement reads each guard; the insert runs the same guard fragments in its
 * WHERE, so a refusal is named by the rule that refused. The budget and count
 * writes and the prune touch only rows reached through this attempt's
 * `reserved_by`, so they apply exactly when this batch inserted: a refusal or
 * a replay changes nothing.
 *
 * A replay is a request whose renders all exist as one earlier reservation:
 * the same ids and themes, kind, account, Page, target and hold, inserted by
 * one attempt that inserted nothing else. It answers `{ reserved: true }` and
 * charges nothing again, so a caller that lost D1's answer can ask again with
 * the same ids. Any other request naming an existing id throws: the id belongs
 * to another render, or the ids are recorded in part. Bad input or limits are
 * a caller's bug and throw a TypeError.
 *
 * An error after the batch ran, such as a lost answer or a result without
 * its changed-row count, says nothing about what was written: the renders
 * may be reserved and charged. Asking again with the same ids settles it,
 * as a replay when they were written and as a fresh decision when not.
 *
 * A reserving call also prunes reservations older than a day and counts older
 * than a week.
 */
export async function reserveRenders(
  db: RenderD1Database,
  request: RenderReservationRequest,
  limits: RenderBudgetLimits,
): Promise<RenderReservation> {
  validRequest(request);
  validLimits(limits);
  const { kind, account, pageId, target, renders, holdMs, now } = request;
  const month = isoMonth(now);
  const day = isoDay(now);
  const ids = JSON.stringify(renders.map((render) => render.id));
  const themes = JSON.stringify(renders.map((render) => render.theme));
  const pairs = JSON.stringify(renders.map((render) => [render.id, render.theme]));
  const claim = crypto.randomUUID();
  const ceiling =
    kind === "agent" ? limits.budgetMs : limits.budgetMs - Math.floor(limits.budgetMs / 5);
  const dailyLimit = kind === "agent" ? limits.agentDaily : limits.cardDaily;

  const budgetFits: Fragment = {
    sql: `COALESCE((SELECT charged_ms FROM pages_render_budget WHERE month = ?), 0) + ? <= ?`,
    params: [month, renders.length * holdMs, ceiling],
  };
  const countFits: Fragment = {
    sql: `COALESCE((SELECT renders FROM pages_render_counts
                     WHERE day = ? AND kind = ? AND account = ?), 0) + ? <= ?`,
    params: [day, kind, account, renders.length, dailyLimit],
  };
  const gapClear: Fragment = {
    sql: `NOT EXISTS (SELECT 1 FROM pages_render_reservations
                       WHERE page_id = ? AND target = ?
                         AND theme IN (SELECT value FROM json_each(?)) AND reserved_at > ?)`,
    params: [pageId, target, themes, now - RENDER_GAP_MS],
  };
  const idsNew: Fragment = {
    sql: `NOT EXISTS (SELECT 1 FROM pages_render_reservations
                       WHERE id IN (SELECT value FROM json_each(?)))`,
    params: [ids],
  };
  // The rows an earlier attempt of this same request would have inserted.
  const sameRequest: Fragment = {
    sql: `FROM pages_render_reservations
           WHERE (id, theme) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]')
                                   FROM json_each(?))
             AND kind = ? AND account = ? AND page_id = ? AND target = ? AND held_ms = ?`,
    params: [pairs, kind, account, pageId, target, holdMs],
  };
  const guards = [budgetFits, countFits, gapClear, idsNew];
  const values = renders.map(() => "(?, ?)").join(", ");
  const claimed = `FROM pages_render_reservations
                    WHERE id IN (SELECT value FROM json_each(?)) AND reserved_by = ?`;

  const [snapshot, inserted] = await withTimeout(
    db.batch([
      db
        .prepare(
          `SELECT (${budgetFits.sql}) AS budget_fits,
                  (${countFits.sql}) AS count_fits,
                  (${gapClear.sql}) AS gap_clear,
                  (SELECT max(reserved_at) FROM pages_render_reservations
                    WHERE page_id = ? AND target = ?
                      AND theme IN (SELECT value FROM json_each(?))) AS latest,
                  (SELECT count(*) FROM pages_render_reservations
                    WHERE id IN (SELECT value FROM json_each(?))) AS existing,
                  (SELECT count(*) ${sameRequest.sql}) AS matched,
                  (SELECT count(DISTINCT reserved_by) ${sameRequest.sql}) AS attempts,
                  (SELECT count(*) FROM pages_render_reservations
                    WHERE reserved_by = (SELECT min(reserved_by) ${sameRequest.sql})) AS attempt_rows`,
        )
        .bind(
          ...budgetFits.params,
          ...countFits.params,
          ...gapClear.params,
          pageId,
          target,
          themes,
          ids,
          ...sameRequest.params,
          ...sameRequest.params,
          ...sameRequest.params,
        ),
      db
        .prepare(
          `INSERT INTO pages_render_reservations
             (id, month, day, kind, account, page_id, target, theme, reserved_at, held_ms, reserved_by)
           SELECT column1, ?, ?, ?, ?, ?, ?, column2, ?, ?, ?
             FROM (VALUES ${values})
            WHERE ${guards.map((guard) => guard.sql).join(" AND ")}`,
        )
        .bind(
          month,
          day,
          kind,
          account,
          pageId,
          target,
          now,
          holdMs,
          claim,
          ...renders.flatMap((render) => [render.id, render.theme]),
          ...guards.flatMap((guard) => guard.params),
        ),
      // GROUP BY makes no group, and so no row, when this attempt inserted
      // nothing; a bare aggregate would insert a NULL sum.
      db
        .prepare(
          `INSERT INTO pages_render_budget (month, charged_ms)
           SELECT ?, sum(held_ms) ${claimed} GROUP BY reserved_by
           ON CONFLICT (month) DO UPDATE
             SET charged_ms = pages_render_budget.charged_ms + excluded.charged_ms`,
        )
        .bind(month, ids, claim),
      db
        .prepare(
          `INSERT INTO pages_render_counts (day, kind, account, renders)
           SELECT ?, ?, ?, count(*) ${claimed} GROUP BY reserved_by
           ON CONFLICT (day, kind, account) DO UPDATE
             SET renders = pages_render_counts.renders + excluded.renders`,
        )
        .bind(day, kind, account, ids, claim),
      db
        .prepare(
          `DELETE FROM pages_render_reservations
            WHERE reserved_at < ? AND EXISTS (SELECT 1 ${claimed})`,
        )
        .bind(now - RENDER_RESERVATION_KEEP_MS, ids, claim),
      db
        .prepare(`DELETE FROM pages_render_counts WHERE day < ? AND EXISTS (SELECT 1 ${claimed})`)
        .bind(isoDay(now - RENDER_COUNT_KEEP_DAYS * DAY), ids, claim),
    ]),
    catalogIndexTimeouts.write,
    TIMED_OUT,
  );
  const read = (snapshot?.results ?? [])[0] as {
    budget_fits: number;
    count_fits: number;
    gap_clear: number;
    latest: number | null;
    existing: number;
    matched: number;
    attempts: number;
    attempt_rows: number;
  };
  const n = renders.length;
  if (read.existing > 0) {
    if (read.matched === n && read.attempts === 1 && read.attempt_rows === n)
      return { reserved: true };
    throw new Error(
      "A render reservation names ids recorded for another render or in part: the ledger is inconsistent",
    );
  }
  if (!read.budget_fits)
    return { reserved: false, code: "render_budget_spent", retryAt: nextMonthStart(now) };
  if (!read.count_fits)
    return { reserved: false, code: "render_daily_limit", retryAt: nextDayStart(now) };
  if (!read.gap_clear)
    return {
      reserved: false,
      code: "render_too_soon",
      retryAt: Number(read.latest) + RENDER_GAP_MS,
    };
  if (changesOf(inserted) !== n)
    throw new Error("A render reservation changed rows its own read did not predict");
  return { reserved: true };
}

/**
 * Settle one reservation at the milliseconds the browser used, clamped to
 * 0..MAX_RENDER_MS. Its own month's charge moves by `spentMs - held_ms`, down
 * or up: the books follow what the browser used. Returns `settled: true` when
 * this call moved the reservation from held to settled. A second settle, or
 * an id that is unknown or pruned, changes nothing and returns false; so does
 * a retry of a settle whose answer was lost.
 *
 * One batch: the claim (`settled_by IS NULL`) and the month's change, which
 * applies only to a row carrying this attempt's `settled_by`. A claimed row
 * whose month has no budget row is a broken invariant, and throws. The batch
 * has committed by then: the reservation is marked settled and no month's
 * charge moved, which only a repair by hand corrects. Nothing in this module
 * deletes a month row, so that needs a deletion from outside it.
 *
 * Any other error after the batch ran, such as a lost answer or a result
 * without its changed-row count, says nothing about what was written: the
 * settle may have applied in full. A retry then returns false whether it had
 * or the id is unknown, so a caller that must know reads the row.
 */
export async function settleRender(
  db: RenderD1Database,
  { id, spentMs }: { id: string; spentMs: number },
): Promise<{ settled: boolean }> {
  key(id, "id");
  if (!Number.isFinite(spentMs)) throw new TypeError("spentMs must be a finite number");
  const spent = Math.min(MAX_RENDER_MS, Math.max(0, Math.round(spentMs)));
  const claim = crypto.randomUUID();
  const [claimed, charged] = await withTimeout(
    db.batch([
      db
        .prepare(
          `UPDATE pages_render_reservations SET spent_ms = ?, settled_by = ?
            WHERE id = ? AND settled_by IS NULL`,
        )
        .bind(spent, claim, id),
      // The month subquery is the claim gate: it names a month only when the
      // statement above claimed the row for this attempt.
      db
        .prepare(
          `UPDATE pages_render_budget
              SET charged_ms = charged_ms + (SELECT r.spent_ms - r.held_ms
                                               FROM pages_render_reservations r
                                              WHERE r.id = ?)
            WHERE month = (SELECT r.month FROM pages_render_reservations r
                            WHERE r.id = ? AND r.settled_by = ?)`,
        )
        .bind(id, id, claim),
    ]),
    catalogIndexTimeouts.write,
    TIMED_OUT,
  );
  const claimedRows = changesOf(claimed);
  if (claimedRows > 1 || changesOf(charged) !== claimedRows)
    throw new Error("A render settle changed rows its own claim did not predict");
  return { settled: claimedRows === 1 };
}
