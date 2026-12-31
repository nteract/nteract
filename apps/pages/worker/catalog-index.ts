/**
 * D1 projection of each account's Page catalog.
 *
 * Provenance. This module owns the `pages_catalog_*` tables, which are
 * derived: the Page host Durable Objects and each account's Catalog Durable
 * Object are the source of truth, and these rows are a projection kept in sync
 * from them. They are an index for listing and search and can be cleared and
 * rebuilt by reconciliation. Not every table in this D1 database is like that.
 * `page_tags` shares the database, but not this migration chain: it has its own
 * schema-version table and migrations, and it is the normative record of Page
 * tags with no Durable Object behind it. Nothing here may clear, rebuild or
 * "repair" it (see page-tags-store.ts). Quota rules,
 * sessions, OAuth grants and Kilo memberships are also normative D1 state.
 * Before adding a table or a repair path, decide which kind it is and say so
 * where the table is created.
 *
 * The projection chooses listing candidates; it never grants access. Page DOs
 * own the owner, ACL and lifecycle state. A listing returns a non-owner title
 * only after its Page DO confirms access, and an owner title only while the
 * owner's Catalog DO still has the matching `page/` or `trash/` entry. A stale
 * or missing D1 row can hide a Page from a listing; it cannot reveal a title.
 * Search and ordering use each principal's own snapshot of the titles it was
 * authorized to see. A title-sorted listing orders by that snapshot while it
 * shows the title the owner's Catalog or the Page host returns, so a Page
 * renamed since its snapshot can appear out of order until its row is
 * rewritten. A listing looks ahead for one verified row, but a scan
 * stopped by its bound can still return a cursor positioned over stale rows
 * whose snapshots the caller was previously authorized to see.
 *
 * Activity order follows `activity_at`: the time the Page host last accepted
 * a content change (`content_updated_at`, content-activity.ts), else the
 * row's `updated_at`. Content times only move forward. A listing shows a
 * shared row's content time from its Page host's check, never from D1.
 * Trash's activity is trashing: under `in_trash` the default sort lists by
 * `trashed_at`, most recent first.
 *
 * Migrations are append-only and additive. Older builds ignore these tables,
 * and a build must keep working against a schema version newer than it knows.
 *
 * Callers see Projects. Storage keeps the Space name so a rollback build reads
 * the same records: `pages_catalog_spaces`, the `space_id` column and the
 * `host/index/spaces-*` markers. project-api.ts maps `space_id` in results.
 */
import { sessionKeyring } from "@nteract/session";
import { pageGrant, pageState } from "./access.ts";
import {
  accountIndexMachine,
  accountIndexState,
  indexCooldownMachine,
  indexCooldownState,
  pageIndexMarkMachine,
  pageIndexMarkState,
} from "./account-index-machine.ts";
import { HttpError } from "./auth.ts";
import { catalogTitle, listAll, trashTime } from "./catalog.ts";
import { acceptedTime, validTime } from "./content-activity.ts";
import { migrateSchema } from "./d1-schema.ts";
import { bookmarkOf, openSession, timeQuery } from "./d1-sessions.ts";
import { pageAudience } from "./organization-access.ts";
import { validPageId } from "./registration.ts";
import { TagError, parseTagExpression, tagPredicate } from "./page-tags.ts";
import { holdUntilSettled } from "./request-hold.ts";
import { NO_TIMING } from "./server-timing.ts";
import { requirePageIdArgument, requireSpaceIdArgument, validSpaceId } from "./spaces.ts";

export { migrateSchema };

export type D1PreparedStatement = {
  bind(...values: unknown[]): D1PreparedStatement;
  first(): Promise<unknown>;
  all(): Promise<{ results?: unknown[]; meta?: Record<string, unknown> }>;
  run(): Promise<unknown>;
};
export type D1Database = {
  prepare(query: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<unknown[]>;
};
export type CatalogStorage = {
  get(key: string): Promise<unknown>;
  put(keyOrEntries: string | Record<string, unknown>, value?: unknown): Promise<void>;
  delete(key: string): Promise<unknown>;
  list(options?: {
    prefix?: string;
    startAfter?: string;
    limit?: number;
  }): Promise<Map<string, unknown>>;
};
export type RequestContext = {
  waitUntil?(promise: Promise<unknown>): void;
};
export type CatalogEnv = import("@nteract/session").SessionKeyringEnvironment & {
  PAGES_CATALOG_INDEX?: unknown;
  DB?: D1Database;
};
export type MemberRow = import("./authz.ts").MemberRow;
export type DomainViewRecord = import("./authz.ts").DomainViewRecord;
export type OrganizationAccessRecord = import("./authz.ts").OrganizationAccessRecord;
export type CatalogMigration = {
  readonly version: number;
  readonly name: string;
  readonly statements: readonly string[];
};
export type PageIndexMark = {
  key: string;
  pageId: string;
  token: string;
};
export type PageIndexMarkOutcome = "indexed" | "refused" | "unavailable";
export type ListedRole = "owner" | "editor" | "viewer";
export type AccessSource = "owner" | "member" | "domain_opened";
export type IndexedPageState = "active" | "pending" | "trashed" | "deleted";
export type AccessProjectionRow = {
  principal: string;
  role: ListedRole;
  source: AccessSource;
  domain: string | null;
};
export type AudienceReader = {
  principal: string;
  domain: string;
};
export type PageHostMetadata = {
  pageId: string;
  owner: string;
  deleted?: boolean;
  purged?: unknown;
  lifecycleRevision?: number;
  acl?: {
    revision?: number;
    members?: Record<string, MemberRow>;
    domainView?: DomainViewRecord | null;
    organizationAccess?: OrganizationAccessRecord | null;
    signedInLink?: import("./authz.ts").SignedInLinkRecord | null;
  } | null;
  trash?: {
    trashed_at?: string | number | null;
    trashedAt?: string | number | null;
  } | null;
};
export type PageUpsertInput = {
  page_id: string;
  owner: string;
  title: unknown;
  state: IndexedPageState;
  created_at: string;
  updated_at: string;
  trashed_at?: string | null;
  revision?: number;
  lifecycle?: number;
  content_updated_at?: unknown;
  keep_time?: boolean;
};
export type UpsertAccessOptions = {
  title: unknown;
  updatedAt: string;
  owner?: boolean;
  lifecycle?: number;
  keepTime?: boolean;
};
export type ReportPageIndexInput = {
  metadata: PageHostMetadata;
  title: unknown;
  observedAt: string;
  reader?: AudienceReader;
  readerOnly?: boolean;
  contentUpdatedAt?: unknown;
  keepTime?: boolean;
};
export type PruneIndexRow = {
  page_id: string;
  principal: string;
  revision?: number | null;
  updated_at?: string | null;
};
export type ListSource = "index" | "catalog";
export type ListAccess = "owned" | "shared";
export type PublicListSort = "activity" | "created" | "title";
export type ListSort = PublicListSort | "trashed";
export type ListKind = "page" | "notebook" | "dashboard" | "result";
export type TagExpressionNode =
  | { type: "tag"; tag: string }
  | { type: "not"; operand: TagExpressionNode }
  | { type: "and" | "or"; operands: TagExpressionNode[] };
export type ParsedTagExpression = {
  ast: TagExpressionNode;
  canonical: string;
  tags: string[];
};
export type ListOptions = {
  limit: number;
  inTrash: boolean;
  needle: string | null;
  cursor: string | null;
  spaceId: string | null;
  /** Only Pages in no Project (`project_id: "none"`). Never with `spaceId`. */
  loose: boolean;
  parentId: string | null | undefined;
  kind: ListKind | null;
  access: ListAccess | null;
  sort: ListSort;
  tags: ParsedTagExpression | null;
  includeTags: boolean;
};
export type CursorContext = {
  principal: string;
  needle?: string | null;
  inTrash?: boolean;
  scope?: string;
  source?: ListSource;
};
export type CursorPayload = {
  updated_at: string;
  page_id: string;
  title_search?: string;
};
export type TimePosition = {
  key: string;
  page_id: string;
};
export type TitlePosition = {
  title_search: string;
  page_id: string;
};
export type ListingPosition = TimePosition | TitlePosition;
export type SpacePosition = {
  page_id: string;
  updated_at: string;
};
export type ListingRow = {
  page_id: string;
  title?: string;
  title_search?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  content_updated_at?: unknown;
  activity_at?: unknown;
  trashed_at?: unknown;
  owned?: boolean;
  revision?: number;
  unmatched?: boolean;
};
export type CandidateRow = {
  page_id: string;
  title?: string;
  title_search: string;
  created_at?: string;
  updated_at?: string;
  content_updated_at?: string | null;
  activity_at?: string;
  trashed_at?: unknown;
  owned: boolean;
  revision?: number;
  unmatched?: boolean;
};
export type IndexedCandidateRow = {
  page_id: string;
  source: string;
  updated_at: string;
  updated_revision: number;
  title: string;
  title_search: string;
  created_at: string;
  content_updated_at: string | null;
  activity_at: string;
  trashed_at: string | null;
};
export type ListOrder = {
  fields: readonly string[];
  position(row: ListingRow): ListingPosition;
  seek(position: ListingPosition): unknown;
  compare(a: ListingRow, b: ListingRow): number;
  follows(row: ListingRow, position: ListingPosition | null | undefined): boolean;
};
export type ListingQueryParams = {
  principal: string;
  audiences?: readonly string[];
  inTrash?: boolean;
  needle?: string | null;
  after?: ListingPosition | null;
  count?: number;
  access?: ListAccess | null;
  sort?: ListSort;
  tags?: TagExpressionNode | null;
};
export type SqlQuery = {
  sql: string;
  params: unknown[];
};
export type CandidateSource = {
  next(after: ListingPosition | null, count: number): Promise<CandidateRow[]>;
};
export type CatalogPageEntry = {
  page_id: string;
  title?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  content_updated_at?: unknown;
  trashed_at?: unknown;
  lifecycle_revision?: number;
  pending?: boolean;
  reservation?: unknown;
};
export type CatalogSourceOptions = {
  inTrash?: boolean;
  needle?: string | null;
  owned?: (entry: CatalogPageEntry) => boolean;
  shared?: boolean;
  sort?: ListSort;
  keep?: ((pageIds: string[]) => Promise<Set<string>> | Set<string>) | null;
};
export type VerifiedSharedPage = {
  listing?: import("./project-access.ts").ListingProject;
  documents_unopened?: boolean;
  owner?: string;
  owner_name?: unknown;
  role_partial?: unknown;
  title?: unknown;
  state?: string;
  role?: string;
  source?: string;
  domain?: string | null;
  revision?: number;
  lifecycle_revision?: number;
  content_updated_at?: unknown;
  title_observed_at?: unknown;
  title_keep_time?: boolean;
};
export type VerifySharedResult =
  | { status: "ok"; page: VerifiedSharedPage }
  | { status: "denied" }
  | { status: "unavailable" };
export type VerifySharedFn = (pageId: string) => Promise<VerifySharedResult>;
export type OwnedIndexItem = {
  entry: CatalogPageEntry;
  state: "active" | "trashed" | "deleted";
};
export type ReconcilePhase =
  | "owned"
  | "trash"
  | "shared"
  | "rows"
  | "orphans"
  | "done"
  | "finished";
export type ReconcilePass = {
  epoch: string;
  phase: ReconcilePhase;
  after: string | null;
  incomplete: boolean;
  dirty: unknown;
};
export type SharedCheckItem = {
  pageId: string;
  updatedAt: string;
  createdAt: string | undefined;
  revision: number | undefined;
  fromCatalog: boolean;
};
export type ReconcileAccountOptions = {
  db: D1Database;
  storage: CatalogStorage;
  principal: string;
  epoch: string;
  verify: VerifySharedFn;
  now?: number;
  timing?: typeof NO_TIMING;
};
export type SettlePageMarksOptions = {
  db: D1Database;
  storage: CatalogStorage;
  principal: string;
  verify: VerifySharedFn;
  open: () => boolean;
  write: (statements: D1PreparedStatement[]) => Promise<unknown>;
  landed: () => Promise<void>;
  now: number;
};
export type CatalogSpaceEntry = {
  space_id: string;
  title?: unknown;
  created_at: string;
  updated_at?: string;
  pending?: boolean;
  deletion?: unknown;
};
export type ReconcileSpaceOptions = {
  db: D1Database;
  storage: CatalogStorage;
  principal: string;
  epoch: string;
};
export type SpaceCandidateSource = {
  next(after: SpacePosition | null, count: number): Promise<SpacePosition[]>;
};

export const CATALOG_MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "catalog_index",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS pages_catalog_pages (
        page_id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        title TEXT NOT NULL,
        title_search TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'page',
        state TEXT NOT NULL DEFAULT 'active'
          CHECK (state IN ('active', 'pending', 'trashed', 'deleted')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        trashed_at TEXT,
        acl_revision INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE TABLE IF NOT EXISTS pages_catalog_access (
        page_id TEXT NOT NULL,
        principal TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
        source TEXT NOT NULL CHECK (source IN ('owner', 'member', 'domain_opened')),
        -- A domain_opened row's link audience key: a company domain, or
        -- org:<encodeURIComponent(id)> for an organization, or link:signed-in.
        -- A domain holds no colon. Null on owner and member rows.
        domain TEXT,
        updated_revision INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (page_id, principal)
      )`,
      `CREATE INDEX IF NOT EXISTS pages_catalog_access_listing
        ON pages_catalog_access (principal, updated_at DESC, page_id DESC)`,
      `CREATE TABLE IF NOT EXISTS pages_catalog_accounts (
        principal TEXT PRIMARY KEY,
        epoch TEXT NOT NULL,
        synced_at TEXT NOT NULL
      )`,
    ]),
  }),
  // Each access row keeps the title its principal was last authorized to
  // see. Clearing the markers makes every account rebuild its snapshots.
  Object.freeze({
    version: 2,
    name: "access_title_snapshot",
    statements: Object.freeze([
      "ALTER TABLE pages_catalog_access ADD COLUMN title TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE pages_catalog_access ADD COLUMN title_search TEXT NOT NULL DEFAULT ''",
      "DELETE FROM pages_catalog_accounts",
    ]),
  }),
  // The Page's lifecycle revision fences state changes and access writes, so
  // a delayed trash retirement or stale report can't undo a restore.
  Object.freeze({
    version: 3,
    name: "lifecycle_revision",
    statements: Object.freeze([
      "ALTER TABLE pages_catalog_pages ADD COLUMN lifecycle_revision INTEGER NOT NULL DEFAULT 0",
    ]),
  }),
  // Spaces get their own rows, keyed by owner: only the owner lists a Space
  // in this build. The page placement columns stay in the schema; nothing
  // writes or reads them, because location lives in the owner's Catalog.
  Object.freeze({
    version: 4,
    name: "spaces",
    statements: Object.freeze([
      "ALTER TABLE pages_catalog_pages ADD COLUMN space_id TEXT",
      "ALTER TABLE pages_catalog_pages ADD COLUMN parent_id TEXT",
      "ALTER TABLE pages_catalog_pages ADD COLUMN position TEXT",
      "ALTER TABLE pages_catalog_pages ADD COLUMN placement_epoch INTEGER",
      `CREATE INDEX IF NOT EXISTS pages_catalog_pages_placement
        ON pages_catalog_pages (space_id, parent_id)`,
      `CREATE TABLE IF NOT EXISTS pages_catalog_spaces (
        space_id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        title TEXT NOT NULL,
        title_search TEXT NOT NULL,
        -- Legacy schema history: v8 drops this never-read column.
        home_page_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS pages_catalog_spaces_listing
        ON pages_catalog_spaces (owner, updated_at DESC, space_id DESC)`,
    ]),
  }),
  // Title-sorted listings page by (title_search, page_id) within a principal.
  Object.freeze({
    version: 5,
    name: "access_title_listing",
    statements: Object.freeze([
      `CREATE INDEX IF NOT EXISTS pages_catalog_access_title
        ON pages_catalog_access (principal, title_search, page_id)`,
    ]),
  }),
  // When each Page's content last changed, as its host reports it, and the
  // two keys the activity and created sorts page by within a principal.
  // `activity_at` is generated, so every writer keeps it right, including a
  // build that predates it: the content time once known, else `updated_at`.
  // `created_at` is copied from the Page row; a row a build without it
  // inserts holds '' (sorts last) until this build rewrites it.
  Object.freeze({
    version: 6,
    name: "content_activity_listing",
    statements: Object.freeze([
      "ALTER TABLE pages_catalog_pages ADD COLUMN content_updated_at TEXT",
      "ALTER TABLE pages_catalog_access ADD COLUMN content_updated_at TEXT",
      "ALTER TABLE pages_catalog_access ADD COLUMN created_at TEXT NOT NULL DEFAULT ''",
      `ALTER TABLE pages_catalog_access ADD COLUMN activity_at TEXT
        GENERATED ALWAYS AS (coalesce(content_updated_at, updated_at)) VIRTUAL`,
      `UPDATE pages_catalog_access SET created_at = coalesce(
        (SELECT created_at FROM pages_catalog_pages p WHERE p.page_id = pages_catalog_access.page_id),
        '')`,
      `CREATE INDEX IF NOT EXISTS pages_catalog_access_activity
        ON pages_catalog_access (principal, activity_at DESC, page_id DESC)`,
      `CREATE INDEX IF NOT EXISTS pages_catalog_access_created
        ON pages_catalog_access (principal, created_at DESC, page_id DESC)`,
    ]),
  }),
  // Trash lists the most recently trashed Page first. `trash_key` is
  // generated from `trashed_at`, which every build sets when it records a
  // trash and clears on restore, so a build without this migration keeps it
  // right. The index holds only trashed rows, keyed by owner: Trash lists
  // only the caller's own Pages.
  Object.freeze({
    version: 7,
    name: "trash_listing",
    statements: Object.freeze([
      `ALTER TABLE pages_catalog_pages ADD COLUMN trash_key TEXT
        GENERATED ALWAYS AS (coalesce(trashed_at, '')) VIRTUAL`,
      `CREATE INDEX IF NOT EXISTS pages_catalog_pages_trash
        ON pages_catalog_pages (owner, trash_key DESC, page_id DESC) WHERE state = 'trashed'`,
    ]),
  }),
  // Projects have no separate root Page any more; their rows lose the column
  // that named it. Nothing read it. SQLite can't drop a NOT NULL column that
  // an index doesn't cover on every D1 version, so the table is rebuilt.
  Object.freeze({
    version: 8,
    name: "spaces_without_root_page",
    statements: Object.freeze([
      `CREATE TABLE pages_catalog_spaces_v8 (
        space_id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        title TEXT NOT NULL,
        title_search TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `INSERT INTO pages_catalog_spaces_v8
        (space_id, owner, title, title_search, created_at, updated_at)
        SELECT space_id, owner, title, title_search, created_at, updated_at
        FROM pages_catalog_spaces`,
      "DROP TABLE pages_catalog_spaces",
      "ALTER TABLE pages_catalog_spaces_v8 RENAME TO pages_catalog_spaces",
      `CREATE INDEX IF NOT EXISTS pages_catalog_spaces_listing
        ON pages_catalog_spaces (owner, updated_at DESC, space_id DESC)`,
    ]),
  }),
  // Version 9 is skipped: a pre-release build recorded it for `page_tags`,
  // which has its own chain now (page-tags-store.ts), so some databases hold it.
  // How each Page document is split into storage blocks, written by its
  // Page host (block-stats.ts). A projection: counts only, rebuilt by the
  // hourly backfill when cleared.
  Object.freeze({
    version: 10,
    name: "page_block_stats",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS pages_catalog_page_blocks (
        page_id TEXT PRIMARY KEY,
        stats_version INTEGER NOT NULL,
        content_updated_at TEXT NOT NULL,
        blocks INTEGER NOT NULL,
        nodes INTEGER NOT NULL,
        max_block_nodes INTEGER NOT NULL,
        blank_blocks INTEGER NOT NULL,
        one_node_per_block INTEGER NOT NULL,
        nodes_per_block TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
    ]),
  }),
  // The live tables on each Page (table-index.ts). A projection: the normative
  // source is each table's own object, `places` and `meta.title` in its SQLite
  // (table-host.ts). Read only for Pages a listing has already checked the
  // caller can open.
  Object.freeze({
    version: 11,
    name: "page_tables",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS pages_catalog_page_tables (
        page_id TEXT NOT NULL,
        table_id TEXT NOT NULL,
        title TEXT NOT NULL,
        -- The Project the table belongs to, or the Page when it belongs to one.
        home TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (page_id, table_id)
      )`,
      `CREATE INDEX IF NOT EXISTS pages_catalog_page_tables_by_table
        ON pages_catalog_page_tables (table_id)`,
    ]),
  }),
]);

const DIRTY = "host/index/dirty";
const SYNC = "host/index/sync";
/** One Page's index mark: `PAGE_MARK + pageId` holds a token
 * (account-index-machine.ts `pageIndexMarkMachine`). */
const PAGE_MARK = "host/index/page/";
/** When this account's first pages may try D1 again, in ms
 * (account-index-machine.ts `indexCooldownMachine`). */
const UNAVAILABLE_UNTIL = "host/index/unavailable-until";
const SPACES_DIRTY = "host/index/spaces-dirty";
/** `{ epoch, bookmark }`: a version of D1 that holds every row this Catalog
 * relies on (`indexReader`). */
const BOOKMARK = "host/index/bookmark";
/**
 * Per D1 binding: `SCHEMA_READY`, or the attempts running per calling
 * object (`catalogIndexDatabase`).
 */
const schemas: WeakMap<
  D1Database,
  typeof SCHEMA_READY | WeakMap<RequestContext, Promise<D1Database>>
> = new WeakMap();
const SCHEMA_READY = Symbol("catalog index schema ready");
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Mutable so tests can shorten them; production uses these bounds. */
export const catalogIndexTimeouts = {
  read: 2500,
  write: 1500,
  migration: 120_000,
  verify: 3000,
  reconcile: 1000,
};
/** Per-listing reconcile budget, and the bounds on one listing's own scan. */
export const catalogIndexBounds = {
  entries: 64,
  entriesPerListing: 128,
  verifications: 16,
  concurrency: 4,
  /** Page index marks one listing settles; owned marks need one D1 write. */
  pageMarks: 24,
  /** How long first pages read the Catalog after D1 failed a D1 walk. */
  unavailableCooldownMs: 60_000,
  reconcileIntervalMs: 6 * 60 * 60 * 1000,
  cursorMaxAgeMs: 24 * 60 * 60 * 1000,
};

/**
 * The configured value is an epoch label. Changing it reconciles every
 * account on its next listing; without a change, accounts still reconcile
 * every `reconcileIntervalMs`, and Page hosts re-report on first use after
 * a restart.
 */
export function catalogIndexEpoch(env: CatalogEnv | null | undefined): string | null {
  const value = typeof env?.PAGES_CATALOG_INDEX === "string" ? env.PAGES_CATALOG_INDEX.trim() : "";
  if (!value || value === "false" || !/^[A-Za-z0-9._-]{1,32}$/.test(value)) return null;
  return typeof env?.DB?.prepare === "function" && typeof env.DB.batch === "function"
    ? value
    : null;
}

export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string = "Catalog index timed out",
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  promise.catch?.(() => {});
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const read = <T>(promise: Promise<T>): Promise<T> =>
  withTimeout(promise, catalogIndexTimeouts.read);

/**
 * Apply pending migrations in order. Each migration and its version row
 * commit in one batch; a racing isolate's duplicate version row rolls back
 * the loser, which then observes the winner's version.
 */
export async function migrateCatalogIndex(
  db: D1Database,
  migrations: readonly CatalogMigration[] = CATALOG_MIGRATIONS,
  now: () => string = () => new Date().toISOString(),
): Promise<number> {
  return migrateSchema(db, { table: "pages_catalog_schema", migrations, now });
}

/**
 * The D1 binding, once its catalog index schema is current.
 *
 * Durable Objects in one isolate share this module, but each runs its I/O in
 * its own context. A promise one object started may never settle for another:
 * if the starter resets mid-flight, its D1 call and its expiry timer can be
 * dropped with it. So objects share only settled readiness. `schemas` holds,
 * per binding, one of two states:
 *
 * - `SCHEMA_READY`: an attempt succeeded. Every later call returns the binding
 *   without touching D1.
 * - a `WeakMap` from each calling object's `ctx` to the attempt that object is
 *   running: no attempt has succeeded yet.
 *
 * An object that finds no attempt of its own starts one, under its own expiry
 * timer (`catalogIndexTimeouts.migration`), even while another object's is
 * running. Never awaiting another object's attempt keeps every caller's wait on
 * its own clock. Racing attempts are safe: each migration commits with its
 * version row in one batch, and the loser rolls back and reads the winner's
 * version (`migrateSchema`). Concurrent calls from one object share its
 * attempt. A failed or expired attempt is forgotten, so the next call retries.
 *
 * `ctx` is the calling object's state, and it is required. A caller may stop
 * waiting at its own read or write bound while the attempt continues, so a
 * slow first access warms the schema for later requests. Each call that starts
 * or joins an attempt holds it on its request (request-hold.ts), so a request
 * that stops waiting can't strand it.
 */
export function catalogIndexDatabase(env: CatalogEnv, ctx: RequestContext): Promise<D1Database> {
  if (!ctx || typeof ctx !== "object")
    throw new TypeError("catalogIndexDatabase needs the calling object's ctx");
  const db = env.DB as D1Database;
  const existing = schemas.get(db);
  if (existing === SCHEMA_READY) return Promise.resolve(db);
  const attempts = existing ?? new WeakMap();
  if (!existing) schemas.set(db, attempts);
  const running = attempts.get(ctx);
  if (running) {
    holdUntilSettled(ctx, running);
    return running;
  }
  const attempt = withTimeout(
    migrateCatalogIndex(db),
    catalogIndexTimeouts.migration,
    "Catalog index migration timed out",
  ).then(
    () => {
      schemas.set(db, SCHEMA_READY);
      return db;
    },
    (error) => {
      if (attempts.get(ctx) === attempt) attempts.delete(ctx);
      throw error;
    },
  );
  attempts.set(ctx, attempt);
  holdUntilSettled(ctx, attempt);
  return attempt;
}

/**
 * A D1 session for reading this account's index, which a replica may answer.
 *
 * A listing reads D1 only while D1 holds every entry the Catalog has written
 * (account-index-machine.ts). A lagging replica would break that promise, so
 * whoever establishes it saves the bookmark of the session that did
 * (`keepIndexBookmark`) before it clears a mark, and every read starts from the
 * saved bookmark. A bookmark covers all writes before it, so one per account is
 * enough. Without one under this epoch, the read starts at the primary.
 *
 * Open the reader after the check that says the index is ready. A write that
 * settles during a listing clears its mark only after it saves its bookmark, so
 * a reader opened after the check includes that write.
 *
 * Rows a Page host wrote for itself (a new title, a content time, a revoked
 * reader) carry no bookmark here and can be missing for as long as the replica
 * lags. They misorder a row or list a candidate its Page host then refuses, and
 * `queryCatalogIndex` keeps them from breaking a walk of several pages.
 *
 * A build that settles marks without saving a bookmark leaves the saved one too
 * old. Rolling forward from one needs a new epoch label (DEPLOYMENT.md, "Read
 * replicas").
 */
export async function indexReader(
  db: D1Database,
  storage: CatalogStorage,
  epoch: string,
): Promise<D1Database> {
  return openSession(db, (await savedBookmark(storage, epoch)) ?? "first-primary");
}

type SavedBookmark = { epoch: string; bookmark: string };

async function savedBookmark(storage: CatalogStorage, epoch: string): Promise<string | undefined> {
  const saved = (await storage.get(BOOKMARK)) as Partial<SavedBookmark> | undefined;
  return saved?.epoch === epoch ? saved.bookmark : undefined;
}

/**
 * The newest bookmark each Catalog in this isolate has saved, or `failed` when
 * a read from it failed. Saves run side by side, so this decides which one is
 * stored last.
 */
const bookmarks: WeakMap<CatalogStorage, SavedBookmark & { failed?: boolean }> = new WeakMap();

/**
 * Save the version `session` has seen, unless a newer one is saved. Bookmarks
 * sort oldest to newest. Call it before clearing a mark `session`'s query
 * settled. Without sessions there is nothing to save.
 *
 * An older bookmark than one that failed is never saved: marks may have been
 * cleared on the strength of the failed one. Reads stay on the primary until a
 * session has seen as much.
 */
export async function keepIndexBookmark(
  storage: CatalogStorage,
  session: D1Database,
  epoch: string,
): Promise<void> {
  const seen = bookmarkOf(session);
  if (!seen) return;
  const saved = await savedBookmark(storage, epoch);
  // No I/O from here to the put.
  const latest = bookmarks.get(storage);
  const known = latest?.epoch === epoch ? latest : undefined;
  if (known?.failed && seen < known.bookmark) return;
  const bookmark = [seen, saved, known?.bookmark].reduce<string>(
    (newest, other) => (other && other > newest ? other : newest),
    seen,
  );
  if (bookmark === saved) return;
  bookmarks.set(storage, { epoch, bookmark });
  await storage.put(BOOKMARK, { epoch, bookmark });
}

/**
 * Forget the bookmark after a read failed, so the next one starts at the
 * primary. A bookmark D1 can't reach, such as one from a database this binding
 * no longer names, would otherwise fail every read.
 */
export async function forgetIndexBookmark(storage: CatalogStorage): Promise<void> {
  const saved = (await storage.get(BOOKMARK)) as SavedBookmark | undefined;
  if (!saved) return;
  bookmarks.set(storage, { ...(bookmarks.get(storage) ?? saved), failed: true });
  await storage.delete(BOOKMARK);
}

/**
 * A fresh token per mark: a reconcile pass clears it only if no newer mark
 * arrived while the pass was running.
 */
export async function markCatalogIndexDirty(storage: CatalogStorage): Promise<void> {
  await storage.put(DIRTY, crypto.randomUUID());
}

/**
 * Mark `pageIds` before a write to their entries, so listings don't read D1
 * until it holds them. Returns the marks, each `{ key, pageId, token }`, for
 * `settlePageMark` once the write's own D1 rows land. With the index off, no
 * listing settles marks, so the account is marked dirty instead, which the
 * first pass after the index returns clears.
 */
export async function markPagesForIndex(
  env: CatalogEnv,
  storage: CatalogStorage,
  pageIds: readonly string[],
): Promise<PageIndexMark[]> {
  if (!catalogIndexEpoch(env)) {
    await markCatalogIndexDirty(storage);
    return [];
  }
  const marks = pageIds.map((pageId) => ({
    key: `${PAGE_MARK}${pageId}`,
    pageId,
    token: crypto.randomUUID(),
  }));
  if (marks.length)
    await storage.put(Object.fromEntries(marks.map((mark) => [mark.key, mark.token])));
  return marks;
}

/**
 * Settle the mark `{ key, pageId, token }` a writer read, with `outcome`
 * (`pageIndexMarkMachine`). Reads the stored token and runs the effects with
 * no I/O between, so a newer mark survives.
 */
export async function settlePageMark(
  storage: CatalogStorage,
  { key, pageId, token }: PageIndexMark,
  outcome: PageIndexMarkOutcome,
): Promise<void> {
  const state = pageIndexMarkState(await storage.get(key));
  const step = pageIndexMarkMachine.step(state, { type: "checked", token, outcome });
  for (const effect of step.effects)
    if (effect.type === "forget_entry") await storage.delete(`shared/${pageId}`);
    else if (effect.type === "clear") await storage.delete(key);
}

/**
 * The account's D1 cooldown state at `now` (`indexCooldownMachine`).
 */
export async function readIndexCooldown(storage: CatalogStorage, now: number = Date.now()) {
  return indexCooldownState(await storage.get(UNAVAILABLE_UNTIL), now);
}

/**
 * D1 couldn't serve a walk that began there: start or extend the cooldown,
 * so the walk's restart and other first pages read the Catalog for a while.
 */
export async function coolIndex(storage: CatalogStorage, now: number = Date.now()): Promise<void> {
  const state = await readIndexCooldown(storage, now);
  const step = indexCooldownMachine.step(state, {
    type: "refused",
    now,
    cooldownMs: catalogIndexBounds.unavailableCooldownMs,
  });
  for (const effect of step.effects)
    if (effect.type === "store") await storage.put(UNAVAILABLE_UNTIL, effect.until);
}

/**
 * True while any Page index mark is stored.
 */
async function pageMarksPending(storage: CatalogStorage): Promise<boolean> {
  return (await storage.list({ prefix: PAGE_MARK, limit: 1 })).size > 0;
}

/**
 * Lifecycle as the index stores it. Trash keeps a deleted tombstone plus a
 * trash record until purge.
 */
export function indexedState(metadata: PageHostMetadata | null | undefined): IndexedPageState {
  const state = pageState(metadata);
  return state === "missing" ? "active" : state;
}
/**
 * The host record's trash time as the Catalog's `trash/` entry stores it
 * (catalog.ts `trashTime`), or null.
 */
const trashedAt = (metadata: PageHostMetadata | null | undefined): string | null =>
  trashTime(metadata?.trash?.trashed_at ?? metadata?.trash?.trashedAt);

/**
 * The first of `values` that is a listing time (`validTime`), else null. A
 * Catalog entry's stored time is trusted only in that format: a number would
 * reach D1 as text such as "1790818740000.0", and another date string would
 * sort by its spelling. Neither can be sealed into a cursor.
 */
const firstTime = (...values: unknown[]): string | null =>
  (values.find(validTime) ?? null) as string | null;

/**
 * The index lists; it never grants. Its role column predates commenters and
 * accepts owner, editor and viewer, so a commenter lists as a viewer.
 */
const listedRole = (role: "owner" | "editor" | "viewer" | "commenter"): ListedRole =>
  role === "commenter" ? "viewer" : role;

/**
 * Principals a Page's host record lists. A link audience's readers (a
 * company domain, an organization grant or a signed-in link, `domain_opened`
 * rows keyed by the audience) appear only when observed opening the Page through the current
 * audience, and list with the grant's role.
 */
export function accessRows(
  metadata: PageHostMetadata,
  env: CatalogEnv,
  reader?: AudienceReader,
): { rows: AccessProjectionRow[]; memberKeys: string[]; domain: string | null } {
  const members = metadata?.acl?.members ?? {};

  const rows: AccessProjectionRow[] = [
    { principal: metadata.owner, role: "owner", source: "owner", domain: null },
  ];
  for (const principal of Object.keys(members)) {
    const { role } = pageGrant(metadata, principal);
    if (role === "viewer" || role === "editor" || role === "commenter")
      rows.push({ principal, role: listedRole(role), source: "member", domain: null });
  }
  const audience = pageAudience(metadata, env);
  const domain = audience?.key ?? null;
  if (
    reader &&
    audience &&
    domain &&
    reader.domain === domain &&
    reader.principal !== metadata.owner &&
    !Object.hasOwn(members, reader.principal)
  )
    rows.push({
      principal: reader.principal,
      role: listedRole(audience.role),
      source: "domain_opened",
      domain,
    });
  return { rows, memberKeys: Object.keys(members), domain };
}

/**
 * True when moving from `previous` to `next` removes a listed principal,
 * clears or changes the link audience, or tombstones a principal who could be
 * one of its readers. Pure grants never need a pre-commit index write. A
 * link audience's role change keeps its readers' rows until the next
 * report rewrites their role: the index lists, and each shared row is
 * verified with its Page host before it is shown.
 */
export function listingRestricted(
  previous: PageHostMetadata,
  next: PageHostMetadata,
  env: CatalogEnv,
): boolean {
  if (indexedState(next) !== "active") return true;
  const before = accessRows(previous, env),
    after = accessRows(next, env);
  const kept = new Set(after.rows.map((row) => row.principal));
  return (
    before.rows.some((row) => !kept.has(row.principal)) ||
    (before.domain !== null && before.domain !== after.domain) ||
    after.memberKeys.some(
      (key) => !before.memberKeys.includes(key) && pageGrant(next, key).role === "none",
    )
  );
}

const searchText = (title: string) => title.toLowerCase();

const revisionOf = (metadata: PageHostMetadata | null | undefined) => metadata?.acl?.revision ?? 0;

const lifecycleOf = (metadata: PageHostMetadata | null | undefined) =>
  metadata?.lifecycleRevision ?? 0;
/**
 * True when the bound lifecycle revision is at least the Page row's.
 */
const lifecycleGuard = (pageId: string) =>
  `? >= coalesce((SELECT lifecycle_revision FROM pages_catalog_pages WHERE page_id = ${pageId}), 0)`;

/**
 * SQL for the later of two nullable timestamps. SQLite's two-argument max()
 * returns NULL when either is NULL.
 */
const laterSql = (a: string, b: string) =>
  `nullif(max(coalesce(${a}, ''), coalesce(${b}, '')), '')`;
/**
 * SQL for the earlier of two NOT NULL timestamps, where '' means unknown: a
 * known time replaces '', and '' never replaces one.
 */
const earlierSql = (a: string, b: string) =>
  `CASE WHEN ${a} = '' THEN ${b} WHEN ${b} = '' THEN ${a} ELSE min(${a}, ${b}) END`;

/**
 * Title follows the latest observation time. Lifecycle state follows the
 * newest lifecycle revision, then observation time within one revision.
 * Location lives in the owner's Catalog, and these rows don't carry it. The ACL and
 * lifecycle revisions only move forward, and so does `content_updated_at`:
 * a delayed report can't move it back. A deleted tombstone never changes
 * again. With `keep_time`, a write whose title and state equal the row's
 * keeps the row's `updated_at`: it repeats an observation (index.ts
 * `titleObservation`).
 */
function pageUpsert(db: D1Database, page: PageUpsertInput): D1PreparedStatement {
  const title = catalogTitle(page.title);
  const newerState = `excluded.lifecycle_revision > pages_catalog_pages.lifecycle_revision
    OR (excluded.lifecycle_revision = pages_catalog_pages.lifecycle_revision
      AND excluded.updated_at >= pages_catalog_pages.updated_at)`;
  return db
    .prepare(
      `INSERT INTO pages_catalog_pages
        (page_id, owner, title, title_search, state, created_at, updated_at, trashed_at,
          acl_revision, lifecycle_revision, content_updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (page_id) DO UPDATE SET
        content_updated_at = ${laterSql("pages_catalog_pages.content_updated_at", "excluded.content_updated_at")},
        title = CASE WHEN excluded.updated_at >= pages_catalog_pages.updated_at
          THEN excluded.title ELSE pages_catalog_pages.title END,
        title_search = CASE WHEN excluded.updated_at >= pages_catalog_pages.updated_at
          THEN excluded.title_search ELSE pages_catalog_pages.title_search END,
        state = CASE WHEN ${newerState} THEN excluded.state ELSE pages_catalog_pages.state END,
        trashed_at = CASE WHEN ${newerState}
          THEN excluded.trashed_at ELSE pages_catalog_pages.trashed_at END,
        created_at = ${earlierSql("pages_catalog_pages.created_at", "excluded.created_at")},
        updated_at = CASE WHEN ? = 1 AND excluded.title = pages_catalog_pages.title
            AND excluded.state = pages_catalog_pages.state
          THEN pages_catalog_pages.updated_at
          ELSE max(pages_catalog_pages.updated_at, excluded.updated_at) END,
        acl_revision = max(pages_catalog_pages.acl_revision, excluded.acl_revision),
        lifecycle_revision = max(pages_catalog_pages.lifecycle_revision, excluded.lifecycle_revision)
      WHERE pages_catalog_pages.state != 'deleted'`,
    )
    .bind(
      page.page_id,
      page.owner,
      title,
      searchText(title),
      page.state,
      page.created_at,
      page.updated_at,
      page.trashed_at ?? null,
      page.revision ?? 0,
      page.lifecycle ?? 0,
      // A time further ahead of this writer's clock than nodes skew is dropped.
      acceptedTime(page.content_updated_at),
      page.keep_time ? 1 : 0,
    );
}

/** Reconciliation deletes apply only from a revision at least as new as the
 * newest one the index has seen, and only to rows written at or before it. */
const revisionGuard = `updated_revision <= ? AND ? >= coalesce(
  (SELECT acl_revision FROM pages_catalog_pages WHERE page_id = pages_catalog_access.page_id), 0)`;

/**
 * Drop owner/member rows the host record no longer lists.
 */
function deleteUnlisted(
  db: D1Database,
  pageId: string,
  rows: readonly AccessProjectionRow[],
  revision: number,
  lifecycle: number,
): D1PreparedStatement {
  return db
    .prepare(
      `DELETE FROM pages_catalog_access
      WHERE page_id = ? AND source IN ('owner', 'member')
        AND principal NOT IN (SELECT value FROM json_each(?)) AND ${revisionGuard}
        AND ${lifecycleGuard("pages_catalog_access.page_id")}`,
    )
    .bind(
      pageId,
      JSON.stringify(
        rows.filter((row) => row.source !== "domain_opened").map((row) => row.principal),
      ),
      revision,
      revision,
      lifecycle,
    );
}

/**
 * Link-audience reader rows survive only under the same active audience, and
 * never for a principal with any explicit member record (including removal).
 */
function deleteDomainReaders(
  db: D1Database,
  pageId: string,
  domain: string | null,
  memberKeys: readonly string[],
  revision: number,
  lifecycle: number,
): D1PreparedStatement {
  return db
    .prepare(
      `DELETE FROM pages_catalog_access
      WHERE page_id = ? AND source = 'domain_opened'
        AND (? IS NULL OR domain IS NOT ? OR principal IN (SELECT value FROM json_each(?)))
        AND ${revisionGuard} AND ${lifecycleGuard("pages_catalog_access.page_id")}`,
    )
    .bind(pageId, domain, domain, JSON.stringify(memberKeys), revision, revision, lifecycle);
}

/**
 * Grants from a committed revision, each carrying the title snapshot its
 * principal is now authorized to see. A delayed write from an older revision
 * finds a newer acl_revision and changes nothing; a principal no longer listed
 * keeps the last title it was authorized to see. Snapshots change only here:
 * from Page host reports (members on title changes, a domain reader when it
 * opens the Page) and from account reconciliation after the Page host
 * verifies the principal. Owner rows imported from the owner's own Catalog
 * are unguarded: ownership never changes.
 *
 * Each row copies the Page row's `created_at` and `content_updated_at`, so
 * call this after `pageUpsert` in the same batch. The content time only moves
 * forward. With `keepTime`, a row whose snapshot already equals `title`
 * keeps its `updated_at`, as `pageUpsert` keeps the Page row's.
 */
function upsertAccess(
  db: D1Database,
  pageId: string,
  rows: readonly AccessProjectionRow[],
  revision: number,
  { title, updatedAt, owner = false, lifecycle = 0, keepTime = false }: UpsertAccessOptions,
): D1PreparedStatement {
  const snapshot = catalogTitle(title);
  return db
    .prepare(
      `INSERT INTO pages_catalog_access
        (page_id, principal, role, source, domain, updated_revision, updated_at, title, title_search,
          created_at, content_updated_at)
      SELECT ?, json_extract(value, '$.principal'), json_extract(value, '$.role'),
        json_extract(value, '$.source'), json_extract(value, '$.domain'), ?, ?, ?, ?,
        coalesce(p.created_at, ''), p.content_updated_at
      FROM json_each(?)
      JOIN pages_catalog_pages p ON p.page_id = ?
      WHERE p.state != 'deleted'
        AND (? = 1 OR (p.acl_revision <= ? AND p.lifecycle_revision <= ?))
      ON CONFLICT (page_id, principal) DO UPDATE SET
        created_at = excluded.created_at,
        content_updated_at = ${laterSql("pages_catalog_access.content_updated_at", "excluded.content_updated_at")},
        role = excluded.role, source = excluded.source, domain = excluded.domain,
        title = CASE WHEN excluded.updated_at >= pages_catalog_access.updated_at
          THEN excluded.title ELSE pages_catalog_access.title END,
        title_search = CASE WHEN excluded.updated_at >= pages_catalog_access.updated_at
          THEN excluded.title_search ELSE pages_catalog_access.title_search END,
        updated_at = CASE WHEN ? = 1 AND excluded.title = pages_catalog_access.title
          THEN pages_catalog_access.updated_at
          ELSE max(pages_catalog_access.updated_at, excluded.updated_at) END,
        updated_revision = max(pages_catalog_access.updated_revision, excluded.updated_revision)
      WHERE ? = 1 OR excluded.updated_revision >= pages_catalog_access.updated_revision`,
    )
    .bind(
      pageId,
      revision,
      updatedAt,
      snapshot,
      searchText(snapshot),
      JSON.stringify(rows),
      pageId,
      owner ? 1 : 0,
      revision,
      lifecycle,
      keepTime ? 1 : 0,
      owner ? 1 : 0,
    );
}

/**
 * Delete one row only if nothing newer than the observed revision has
 * replaced it since: a regrant that lands first survives a delayed prune.
 */
function deleteObserved(
  db: D1Database,
  pageId: string,
  principal: string,
  revision: number,
  updatedAt: string | null = null,
): D1PreparedStatement {
  // A row rewritten since the listing read it (a restore or regrant at the
  // same ACL revision advances updated_at) survives a delayed prune.
  return db
    .prepare(
      `DELETE FROM pages_catalog_access
      WHERE page_id = ? AND principal = ? AND updated_revision <= ?
        AND (? IS NULL OR updated_at <= ?)`,
    )
    .bind(pageId, principal, revision, updatedAt, updatedAt);
}

/**
 * Full reconcile from a Page DO's committed host record. Runs after commit,
 * so it may add grants. A deleted Page is retired, never reported.
 * `contentUpdatedAt` is the host's newest content time, when it has one.
 * `keepTime` repeats an observation: rows whose title already equals `title`
 * keep their `updated_at`, and new rows take `observedAt`.
 */
export async function reportPageIndex(
  env: CatalogEnv,
  ctx: RequestContext,
  {
    metadata,
    title,
    observedAt,
    reader,
    readerOnly,
    contentUpdatedAt,
    keepTime = false,
  }: ReportPageIndexInput,
): Promise<void> {
  const state = indexedState(metadata);
  if (state === "deleted") return;
  const db = await catalogIndexDatabase(env, ctx);
  const projection = accessRows(metadata, env, state === "active" ? reader : undefined);
  const listed =
    state === "active" ? projection.rows : projection.rows.filter((row) => row.source === "owner");
  // A reader-only report refreshes that reader's snapshot and nobody else's.
  const rows = readerOnly ? listed.filter((row) => row.principal === reader?.principal) : listed;
  const pageId = metadata.pageId;
  const revision = revisionOf(metadata);
  const lifecycle = lifecycleOf(metadata);
  await db.batch([
    pageUpsert(db, {
      page_id: pageId,
      owner: metadata.owner,
      title,
      state,
      created_at: observedAt,
      updated_at: observedAt,
      trashed_at: state === "trashed" ? trashedAt(metadata) : null,
      revision,
      lifecycle,
      content_updated_at: contentUpdatedAt,
      keep_time: keepTime,
    }),
    deleteUnlisted(db, pageId, listed, revision, lifecycle),
    deleteDomainReaders(
      db,
      pageId,
      state === "active" ? projection.domain : null,
      projection.memberKeys,
      revision,
      lifecycle,
    ),
    upsertAccess(db, pageId, rows, revision, {
      title,
      updatedAt: observedAt,
      lifecycle,
      keepTime,
    }),
  ]);
}

/**
 * Record a Page host's newest content time on its Page row and its owner and
 * member access rows, in one batch. The time only moves forward, so a delayed
 * report changes nothing once a newer one has landed, and rows already at or
 * past it aren't rewritten. It inserts nothing: a Page without rows waits for
 * its next full report. A row for someone who can no longer read the Page
 * still lists nothing, because each shared row is verified with its Page host
 * before it is shown.
 *
 * One report rewrites the Page row plus one row per owner and member, at most
 * once per content window while the Page is edited.
 * Domain readers' rows (`domain_opened`) are unbounded on a domain-wide Page,
 * so they aren't touched here. The Page host reports a reader's row again
 * when that reader opens the Page and the host's content time has moved past
 * the one its last report for that reader carried (index.ts `cacheTitle`).
 * Its account's reconcile pass (`reconcileIntervalMs`, on that reader's own
 * listings) also copies it. Until one of those, the row sorts by its older
 * time, and a reader's listing shows the time from the host's check either
 * way. A time further ahead of this clock than nodes skew writes nothing.
 */
export async function reportContentActivity(
  env: CatalogEnv,
  ctx: RequestContext,
  { pageId, contentUpdatedAt }: { pageId: string; contentUpdatedAt: string },
): Promise<void> {
  if (!validTime(contentUpdatedAt)) throw new TypeError("contentUpdatedAt must be an ISO time");
  if (!acceptedTime(contentUpdatedAt)) return;
  const db = await catalogIndexDatabase(env, ctx);
  const stale = "(content_updated_at IS NULL OR content_updated_at < ?)";
  await db.batch([
    db
      .prepare(
        `UPDATE pages_catalog_pages SET content_updated_at = ?
        WHERE page_id = ? AND state != 'deleted' AND ${stale}`,
      )
      .bind(contentUpdatedAt, pageId, contentUpdatedAt),
    db
      .prepare(
        `UPDATE pages_catalog_access SET content_updated_at = ?
        WHERE page_id = ? AND source IN ('owner', 'member') AND ${stale}`,
      )
      .bind(contentUpdatedAt, pageId, contentUpdatedAt),
  ]);
}

/**
 * Remove listing rows `metadata` no longer allows, before the host record
 * that restricts them is durable. Delete-only and reversible: if that record
 * never commits, the Page's next report restores the rows. A trashed or
 * deleted record keeps only the owner row here; `retirePageIndex` changes
 * lifecycle state after durability.
 */
export async function restrictPageIndex(
  env: CatalogEnv,
  ctx: RequestContext,
  metadata: PageHostMetadata,
  revision: number = revisionOf(metadata),
): Promise<void> {
  const db = await catalogIndexDatabase(env, ctx);
  const pageId = metadata.pageId;
  const active = indexedState(metadata) === "active";
  const projection = accessRows(metadata, env);
  const rows = active ? projection.rows : projection.rows.filter((row) => row.source === "owner");
  const lifecycle = lifecycleOf(metadata);
  await db.batch([
    deleteUnlisted(db, pageId, rows, revision, lifecycle),
    deleteDomainReaders(
      db,
      pageId,
      active ? projection.domain : null,
      projection.memberKeys,
      revision,
      lifecycle,
    ),
  ]);
}

/**
 * A deleted Page's tombstone: no title, no access rows, and no later write
 * changes it. It leaves `page_tags` alone: those rows are the normative record,
 * not part of this projection, and the Page host deletes them itself on a
 * purge (`deletePageTags`). The tombstone is also the fence a late tag write
 * meets.
 */
function tombstoneStatements(
  db: D1Database,
  pageId: string,
  owner: string,
  lifecycle: number,
  now: string = new Date().toISOString(),
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `INSERT INTO pages_catalog_pages
          (page_id, owner, title, title_search, state, created_at, updated_at, lifecycle_revision)
        VALUES (?, ?, '', '', 'deleted', ?, ?, ?)
        ON CONFLICT (page_id) DO UPDATE SET state = 'deleted', title = '', title_search = '',
          lifecycle_revision = max(lifecycle_revision, excluded.lifecycle_revision)`,
      )
      .bind(pageId, owner, now, now, lifecycle),
    db.prepare("DELETE FROM pages_catalog_access WHERE page_id = ?").bind(pageId),
    db.prepare("DELETE FROM pages_catalog_page_blocks WHERE page_id = ?").bind(pageId),
    db.prepare("DELETE FROM pages_catalog_page_tables WHERE page_id = ?").bind(pageId),
  ];
}

/**
 * Record a durable trash or deletion. Only call after the host record that
 * says so has crossed its durability barrier: a deleted tombstone is final.
 */
export async function retirePageIndex(
  env: CatalogEnv,
  ctx: RequestContext,
  metadata: PageHostMetadata,
  now: string = new Date().toISOString(),
): Promise<void> {
  const state = indexedState(metadata);
  if (state === "active") return;
  const db = await catalogIndexDatabase(env, ctx);
  const pageId = metadata.pageId;
  if (state === "deleted") {
    await db.batch(tombstoneStatements(db, pageId, metadata.owner, lifecycleOf(metadata), now));
    return;
  }
  // Fenced by lifecycle revision: a retirement delayed past a restore (or a
  // later regrant) finds a newer revision and changes nothing. A host trash
  // time that isn't a date stays null, as in the Catalog's `trash/` entry
  // (catalog.ts `trashTime`), so it sorts last in both.
  const lifecycle = lifecycleOf(metadata);
  await db.batch([
    db
      .prepare(
        `UPDATE pages_catalog_pages
        SET state = 'trashed', trashed_at = ?, updated_at = max(updated_at, ?),
          lifecycle_revision = ?
        WHERE page_id = ? AND state != 'deleted' AND lifecycle_revision <= ?`,
      )
      .bind(trashedAt(metadata), now, lifecycle, pageId, lifecycle),
    db
      .prepare(
        `DELETE FROM pages_catalog_access WHERE page_id = ? AND source != 'owner'
          AND ${lifecycleGuard("pages_catalog_access.page_id")}`,
      )
      .bind(pageId, lifecycle),
    db
      .prepare(
        `UPDATE pages_catalog_access SET updated_at = max(updated_at, ?)
        WHERE page_id = ? AND source = 'owner' AND ${lifecycleGuard("pages_catalog_access.page_id")}`,
      )
      .bind(now, pageId, lifecycle),
  ]);
}

/**
 * Best-effort removal of rows a listing found stale, guarded by the
 * revision each row had when the listing read it.
 */
export async function pruneIndexRows(
  db: D1Database,
  rows: readonly PruneIndexRow[],
): Promise<void> {
  if (!rows.length) return;
  await withTimeout(
    db.batch(
      rows.map(({ page_id, principal, revision, updated_at }) =>
        deleteObserved(db, page_id, principal, revision ?? 0, updated_at ?? null),
      ),
    ),
    catalogIndexTimeouts.write,
  );
}

const CURSOR_PREFIX = "c2_";
/** Longest cursor `openCursor` accepts. A title-sorted cursor carries its
 * position's title key, up to 500 code units of title (`catalogTitle`), so it
 * can run to a few kilobytes; activity cursors stay under 200 characters. */
export const CURSOR_MAX_LENGTH = 8192;
/** Longest cursor for a listing whose positions are only `updated_at` and an
 * ID, such as list_projects. */
export const SHORT_CURSOR_MAX_LENGTH = 256;
const isoTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

const cursorKeys: Map<string, Promise<CryptoKey>> = new Map();

const toBase64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

const fromBase64url = (text: string) =>
  Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (char) =>
    char.charCodeAt(0),
  );

/**
 * AES-GCM keys derived from the deployment's session keyring, the active key
 * first (see `sessionKeyring`). A cursor is sealed with the active key and
 * opens under any key, so cursors issued before a rotation keep working until
 * they expire. Without a key (tests), each isolate seals with its own random
 * key; a cursor from another isolate then fails closed and the client
 * restarts from the first page. A malformed keyring throws.
 */
function cursorKeysFor(env: CatalogEnv): Promise<CryptoKey>[] {
  const keyring = sessionKeyring(env);
  return keyring ? keyring.keys.map(({ secret }) => cursorKey(secret)) : [cursorKey("")];
}

function cursorKey(secret: string): Promise<CryptoKey> {
  let key = cursorKeys.get(secret);
  if (!key) {
    key = secret
      ? crypto.subtle
          .importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"])
          .then((material) =>
            crypto.subtle.deriveKey(
              {
                name: "HKDF",
                hash: "SHA-256",
                salt: new Uint8Array(),
                info: encoder.encode("pages-list-cursor-v1"),
              },
              material,
              { name: "AES-GCM", length: 256 },
              false,
              ["encrypt", "decrypt"],
            ),
          )
      : crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    cursorKeys.set(secret, key);
  }
  return key;
}
/**
 * `scope` binds a cursor to everything else that shapes its listing: a
 * Space, a parent, kind, access and sort (see `listScope`), or the Space
 * listing itself. Cursors without one keep their original bytes. `source`,
 * which needs a scope, binds a Page listing's cursor to the candidate source
 * that issued it (`LIST_SOURCES`); cursors without one keep their bytes too.
 */
const cursorContext = ({
  principal,
  needle,
  inTrash,
  scope,
  source,
}: CursorContext): Uint8Array<ArrayBuffer> => {
  if (source !== undefined && !scope) throw new TypeError("A cursor source needs a scope");
  return encoder.encode(
    JSON.stringify([
      "pages-list-cursor-v1",
      principal,
      needle ?? "",
      inTrash === true,
      ...(scope ? [scope] : []),
      ...(source !== undefined ? [source] : []),
    ]),
  );
};

/**
 * A Page listing's candidate sources: D1 (`index`) and this account's own
 * Catalog entries (`catalog`). They order shared rows by different times: D1
 * holds the Page row's own creation and content times, the Catalog this
 * account's discovery time and the last projection's. A walk that switched
 * sources would resume one order from a position in the other and skip or
 * repeat rows, so every cursor names its source, and a walk continues on it.
 */
export const LIST_SOURCES: readonly ListSource[] = Object.freeze(["index", "catalog"]);

/**
 * Seal a cursor payload. The payload stays private, the cursor only opens
 * for the same principal, query, in_trash and scope (location, kind, access
 * and sort filters), and it expires after `cursorMaxAgeMs`. The payload is
 * `[updated_at, page_id, issued]`, plus `title_search` as a fourth element
 * when it is a string. Every build since sealed cursors opens the
 * three-element layout; the four-element one opens on builds since title
 * sort.
 * Page listings seal positions through `sealPosition`, which maps each
 * sort's position onto these slots. Spaces seal `{ updated_at, page_id }`
 * directly: a Space's own time is its key.
 */
export async function sealCursor(
  env: CatalogEnv,
  context: CursorContext,
  {
    updated_at,
    page_id,
    title_search,
  }: { updated_at?: string | null; page_id: string; title_search?: string },
  now: number = Date.now(),
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));

  const position: (string | number)[] = [updated_at ?? "", page_id, now];
  if (typeof title_search === "string") position.push(title_search);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: cursorContext(context) },
      await cursorKeysFor(env)[0],
      encoder.encode(JSON.stringify(position)),
    ),
  );
  const bytes = new Uint8Array(iv.length + sealed.length);
  bytes.set(iv);
  bytes.set(sealed, iv.length);
  return CURSOR_PREFIX + toBase64url(bytes);
}

/**
 * Open a sealed cursor. `maxLength` is the longest cursor the listing can
 * issue: `CURSOR_MAX_LENGTH` for Page listings, `SHORT_CURSOR_MAX_LENGTH` for
 * listings whose positions carry no title key.
 */
export async function openCursor(
  env: CatalogEnv,
  context: CursorContext,
  cursor: unknown,
  now: number = Date.now(),
  { maxLength = CURSOR_MAX_LENGTH }: { maxLength?: number } = {},
): Promise<CursorPayload> {
  const invalid = () =>
    new HttpError(400, "Invalid cursor; restart from the first page", "invalid_cursor");
  if (typeof cursor !== "string" || cursor.length > maxLength || !cursor.startsWith(CURSOR_PREFIX))
    throw invalid();
  // Outside the try: a malformed keyring is a server fault, not a bad cursor.
  const keys = cursorKeysFor(env);
  let value;
  try {
    const bytes = fromBase64url(cursor.slice(CURSOR_PREFIX.length));
    if (bytes.length < 29) throw invalid();
    let plain;
    for (const key of keys) {
      try {
        plain = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: cursorContext(context) },
          await key,
          bytes.slice(12),
        );
        break;
      } catch {
        // AES-GCM authenticates: a wrong key fails here, and the next is tried.
      }
    }
    if (!plain) throw invalid();
    value = JSON.parse(decoder.decode(plain));
  } catch {
    throw invalid();
  }
  if (
    !Array.isArray(value) ||
    !(value.length === 3 || (value.length === 4 && typeof value[3] === "string")) ||
    typeof value[0] !== "string" ||
    !(value[0] === "" || isoTime.test(value[0])) ||
    !(validPageId(value[1]) || validSpaceId(value[1])) ||
    !Number.isSafeInteger(value[2]) ||
    value[2] > now + 5 * 60 * 1000 ||
    now - value[2] > catalogIndexBounds.cursorMaxAgeMs
  )
    throw invalid();
  return {
    updated_at: value[0],
    page_id: value[1],
    ...(value.length === 4 && { title_search: value[3] }),
  };
}

/**
 * Seal a Page listing position (see `positionOf`) in the payload layout
 * `sealCursor` documents. An activity, created or trashed position seals its
 * key in the time slot, as builds since content activity have. A title position
 * seals its title key in the fourth slot and "" in the time slot, which no
 * title listing has ever read.
 */
export async function sealPosition(
  env: CatalogEnv,
  context: CursorContext,
  sort: ListSort,
  position: ListingPosition,
  now: number = Date.now(),
): Promise<string> {
  const checked = requirePosition(sort, position);
  if (!checked) throw new TypeError(`A ${sort} listing position is required`);
  const { page_id } = checked;
  return sealCursor(
    env,
    context,
    sort === "title"
      ? {
          updated_at: "",
          page_id,
          title_search: (checked as TitlePosition).title_search,
        }
      : { updated_at: (checked as TimePosition).key, page_id },
    now,
  );
}

/**
 * Open a Page listing cursor into `sort`'s position shape. The scope binds
 * the sort, so a payload of the other layout is malformed: a title position
 * needs its title key, and a time-keyed one must not carry one. A title
 * cursor sealed with a row's `updated_at` in its time slot opens to the same
 * position as one sealed with "".
 */
export async function openPosition(
  env: CatalogEnv,
  context: CursorContext,
  cursor: string,
  sort: ListSort,
  now: number = Date.now(),
): Promise<ListingPosition> {
  const opened = await openCursor(env, context, cursor, now);
  if (sort === "title") {
    if (typeof opened.title_search !== "string")
      throw new HttpError(400, "Invalid cursor; restart from the first page", "invalid_cursor");
    return { title_search: opened.title_search, page_id: opened.page_id };
  }
  if (typeof opened.title_search === "string")
    throw new HttpError(400, "Invalid cursor; restart from the first page", "invalid_cursor");
  return { key: opened.updated_at, page_id: opened.page_id };
}

/**
 * Open a Page listing cursor: its position, and the source that issued it
 * (`LIST_SOURCES`), or null for a cursor an earlier build sealed without
 * one. Each source seals under its own context, so a cursor opens under
 * exactly one; a cursor from an earlier build opens only without a source.
 * Anything else fails with `invalid_cursor`.
 */
export async function openListingCursor(
  env: CatalogEnv,
  context: CursorContext,
  cursor: string,
  sort: ListSort,
  now: number = Date.now(),
): Promise<{ position: ListingPosition; source: ListSource | null }> {
  for (const source of [...LIST_SOURCES, undefined] as (ListSource | undefined)[]) {
    try {
      const position = await openPosition(env, { ...context, source }, cursor, sort, now);
      return { position, source: source ?? null };
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (code !== "invalid_cursor" || source === undefined) throw error;
    }
  }
  throw new HttpError(400, "Invalid cursor; restart from the first page", "invalid_cursor");
}

export const LIST_DEFAULT_LIMIT = 50;
export const LIST_LEGACY_LIMIT = 100;
export const LIST_MAX_LIMIT = 100;

/**
 * Unknown keys are ignored: older clients sent arguments this tool never
 * read. A call with none of the new arguments keeps the old page size.
 *
 * `access` narrows the listing to owned Pages ("owned") or Pages shared with
 * the caller ("shared"); null lists both. `sort` is "activity" (newest
 * `activity_at` first: the content time, else `updated_at`), "created"
 * (newest `created_at` first) or "title" (title key ascending, then Page
 * ID). Null or omitted `access` and `sort` mean the defaults. Trash and Projects hold only
 * owned Pages, so "shared" refuses in_trash and project_id rather than
 * answering an empty list that looks like a real one.
 *
 * `project_id: "none"` (NO_PROJECT) lists the caller's Pages in no Project.
 * Those are owned Pages, so it refuses what a Project ID refuses, and
 * `parent_id` too.
 *
 * Under `in_trash`, "activity" means the most recently trashed first, and
 * the options carry the internal "trashed" order for it: in Trash, being
 * trashed is a Page's latest activity, and an edit can't happen there. The
 * caller never names "trashed".
 */
/** `project_id` for the Pages in no Project. */
export const NO_PROJECT = "none";

export function parseListArguments(args: Record<string, unknown> = {}): ListOptions {
  const fail = (message: string) => new HttpError(400, message, "invalid_list_arguments");
  if (!args || typeof args !== "object" || Array.isArray(args))
    throw fail("Invalid list arguments");
  // null `access` or `sort` is the default, so it leaves a bare call bare.
  const legacy =
    [
      "query",
      "cursor",
      "limit",
      "in_trash",
      "space_id",
      "parent_id",
      "kind",
      "tags",
      "include_tags",
    ].every((key) => args[key] === undefined) &&
    ["access", "sort"].every((key) => args[key] == null);

  const options: ListOptions = {
    limit: legacy ? LIST_LEGACY_LIMIT : LIST_DEFAULT_LIMIT,
    inTrash: false,
    needle: null,
    cursor: null,
    spaceId: null,
    loose: false,
    // undefined: any parent; null: top level; otherwise that parent's children.
    parentId: undefined,
    kind: null,
    access: null,
    sort: "activity",
    // null, or parseTagExpression's { ast, canonical, tags }.
    tags: null,
    // Whether each listed Page carries `tags`. A tag filter implies it.
    includeTags: false,
  };
  if (args.include_tags !== undefined && args.include_tags !== null) {
    if (typeof args.include_tags !== "boolean") throw fail("include_tags must be a boolean");
    options.includeTags = args.include_tags;
  }
  if (args.tags !== undefined && args.tags !== null) {
    try {
      options.tags = parseTagExpression(args.tags);
    } catch (error) {
      if (!(error instanceof TagError)) throw error;
      throw fail(error.message);
    }
  }
  if (args.access !== undefined && args.access !== null) {
    if (args.access !== "owned" && args.access !== "shared")
      throw fail("access must be owned or shared");
    options.access = args.access;
  }
  if (args.sort !== undefined && args.sort !== null) {
    if (!isPublicListSort(args.sort)) throw fail("sort must be activity, created or title");
    options.sort = args.sort;
  }
  if (args.space_id === NO_PROJECT) options.loose = true;
  else if (args.space_id !== undefined && args.space_id !== null)
    options.spaceId = requireSpaceIdArgument(args.space_id);
  if (options.loose && args.parent_id !== undefined)
    throw fail(
      "project_id none lists every Page in no Project; it does not combine with parent_id",
    );
  if (args.parent_id === null) {
    if (!options.spaceId)
      throw fail("parent_id null lists a Project's top level; pass project_id too");
    options.parentId = null;
  } else if (args.parent_id !== undefined)
    options.parentId = requirePageIdArgument(args.parent_id, "parent_id");
  if (args.kind !== undefined) {
    if (!isListKind(args.kind)) throw fail("kind must be page, notebook, dashboard or result");
    options.kind = args.kind;
  }
  if (args.query !== undefined) {
    if (typeof args.query !== "string" || args.query.length > 200)
      throw fail("query must be a string of at most 200 characters");
    options.needle = searchText(args.query.trim()) || null;
  }
  if (args.limit !== undefined) {
    if (
      typeof args.limit !== "number" ||
      !Number.isSafeInteger(args.limit) ||
      args.limit < 1 ||
      args.limit > LIST_MAX_LIMIT
    )
      throw fail(`limit must be an integer from 1 to ${LIST_MAX_LIMIT}`);
    options.limit = args.limit;
  }
  if (args.in_trash !== undefined) {
    if (typeof args.in_trash !== "boolean") throw fail("in_trash must be a boolean");
    options.inTrash = args.in_trash;
  }
  if (args.cursor !== undefined && args.cursor !== null) {
    if (typeof args.cursor !== "string" || args.cursor.length > CURSOR_MAX_LENGTH)
      throw new HttpError(400, "Invalid cursor; restart from the first page", "invalid_cursor");
    options.cursor = args.cursor;
  }
  if (options.inTrash && (options.spaceId || options.loose || options.parentId !== undefined))
    throw fail("in_trash lists your whole Trash; it does not combine with project_id or parent_id");
  if (options.access === "shared" && options.inTrash)
    throw fail("Trash lists only Pages you own; in_trash does not combine with access shared");
  if (options.access === "shared" && (options.spaceId || options.loose))
    throw fail(
      "Projects hold only their owner's Pages; project_id does not combine with access shared",
    );
  if (options.inTrash && options.sort === "activity") options.sort = "trashed";
  return options;
}

/**
 * The sorts a caller can name.
 */
const LIST_SORTS: readonly PublicListSort[] = Object.freeze(["activity", "created", "title"]);

const isPublicListSort = (value: unknown): value is PublicListSort =>
  typeof value === "string" && (LIST_SORTS as readonly string[]).includes(value);

const LIST_KINDS: readonly ListKind[] = Object.freeze(["page", "notebook", "dashboard", "result"]);

const isListKind = (value: unknown): value is ListKind =>
  typeof value === "string" && (LIST_KINDS as readonly string[]).includes(value);

/** The name each sort seals into its cursor scope. A scope name stands for
 * one meaning of a position's key, so a cursor opens only where its key
 * means the same thing: "content_activity" positions hold `activity_at`,
 * "created" positions `created_at`, "title" positions `title_search`,
 * "trashed" positions `trash_key`. An activity cursor sealed with no scope,
 * or a scope that names no sort or names "activity", held an `updated_at`
 * key and fails with `invalid_cursor`. So does a Trash cursor sealed under
 * "content_activity": it held an `activity_at` key. A change to what a
 * sort's key means needs a new name. */
const SCOPE_SORTS = Object.freeze({
  activity: "content_activity",
  created: "created",
  title: "title",
  trashed: "trashed",
});

/**
 * Cursor scope for a listing: its location, kind, access and sort, so a
 * cursor never opens under a different filter or order.
 */
export function listScope(options: Partial<ListOptions>): string {
  return JSON.stringify([
    // No Project ID spells NO_PROJECT.
    options.loose ? NO_PROJECT : (options.spaceId ?? null),
    options.parentId ?? null,
    options.parentId === undefined,
    options.kind ?? null,
    options.access ?? null,
    SCOPE_SORTS[options.sort ?? "activity"],
    // Only a tag filter adds an element, so a cursor sealed before tags
    // existed still opens for a listing that has none.
    ...(options.tags ? [options.tags.canonical] : []),
  ]);
}

export const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");

export const titleMatches = (title: string, needle: string | null | undefined) =>
  !needle || searchText(title).includes(needle);

/** The longest `LIKE` or `GLOB` pattern D1 accepts, in UTF-8 bytes
 * (https://developers.cloudflare.com/d1/platform/limits/). A longer one fails
 * the query. */
export const LIKE_PATTERN_MAX_BYTES = 50;

/**
 * The `LIKE` pattern a search binds: `%…%` around the longest prefix of
 * `needle` whose escaped form keeps the whole pattern within
 * `LIKE_PATTERN_MAX_BYTES` of UTF-8. The cut falls between code points, and
 * each character's escape stays with it, so the pattern never ends in a
 * dangling `\`. A cut pattern matches a superset of the rows the full needle
 * matches; `queryCatalogIndex` marks the rest. Every database gets the same
 * pattern, so a search behaves the same on celld's SQLite as on D1.
 */
export function likePattern(needle: string): string {
  let budget = LIKE_PATTERN_MAX_BYTES - 2;
  let escaped = "";
  for (const char of needle) {
    const piece = escapeLike(char);
    const bytes = encoder.encode(piece).length;
    if (bytes > budget) break;
    budget -= bytes;
    escaped += piece;
  }
  return `%${escaped}%`;
}
/**
 * The title key a title-sorted listing orders by: the same lowercased,
 * capped title the index stores as `title_search`. An empty title sorts
 * first; a missing one is stored as "Untitled" and sorts as that word.
 */
export const titleKey = (title: unknown): string => searchText(catalogTitle(title));

/**
 * Code point order of two strings: the order SQLite's BINARY collation gives
 * the UTF-8 text D1 stores. Plain `<` compares UTF-16 code units, which puts
 * astral characters (surrogate pairs) before U+E000–U+FFFF.
 */
export function compareText(a: string, b: string): number {
  if (a === b) return 0;
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index++) {
    let x = a.charCodeAt(index),
      y = b.charCodeAt(index);
    if (x === y) continue;
    if (x >= 0xd800 && y >= 0xd800) {
      x += x >= 0xe000 ? -0x800 : 0x2000;
      y += y >= 0xe000 ? -0x800 : 0x2000;
    }
    return x < y ? -1 : 1;
  }
  return a.length < b.length ? -1 : 1;
}

/**
 * The activity key: the Page's content time once known, else `updated_at`.
 * The index generates `activity_at` with the same rule.
 */
export const activityKey = (row: { content_updated_at?: unknown; updated_at?: unknown }): string =>
  (row.content_updated_at || row.updated_at || "") as string;

const comparePageIds = (a: { page_id: string }, b: { page_id: string }) =>
  a.page_id < b.page_id ? -1 : a.page_id > b.page_id ? 1 : 0;
/**
 * A stored title key as the title order reads it: any value but a string
 * reads as "".
 */
const keyText = (value: unknown): string => (typeof value === "string" ? value : "");
/**
 * A stored time key as the time orders read it: anything but a listing time
 * (`validTime`) reads as "", so a malformed key (a number, "2026-10-01", an
 * RFC 1123 date) sorts last instead of jumping the order or sealing a cursor
 * `openCursor` refuses. Reconciliation indexes the same entry by its fallback
 * time, and the Catalog source computes that fallback too (`catalogSource`).
 */
const timeKey = (value: unknown): string => (validTime(value) ? (value as string) : "");
/**
 * Newest first by an ISO time key (plain `<` is byte order over ASCII), then
 * Page ID descending. A missing key is "" and sorts last, as SQLite puts ''
 * after every timestamp in a descending index. Positions are
 * `{ key, page_id }`. `read` turns a stored key into its sort key.
 */
const newestBy = <TRow extends { page_id: string }>(
  stored: (row: TRow) => unknown,
  read: (value: unknown) => string = timeKey,
) => {
  const key = (row: TRow) => read(stored(row));
  return {
    fields: ["key", "page_id"],

    position: (row: TRow): TimePosition => ({ key: key(row), page_id: row.page_id }),

    seek: (position: ListingPosition) => ("key" in position ? position.key : undefined),

    compare: (a: TRow, b: TRow) =>
      key(a) === key(b) ? -comparePageIds(a, b) : key(a) < key(b) ? 1 : -1,

    follows: (row: TRow, position: ListingPosition | null | undefined) => {
      if (!position || !("key" in position)) return !position;
      return (
        key(row) < position.key || (key(row) === position.key && row.page_id < position.page_id)
      );
    },
  };
};

const titleOf = (row: ListingRow) => keyText(row.title_search);
/**
 * One listing order. `position(row)` is where a page that stopped on `row`
 * resumes, in the one shape this order's positions have. `compare` sorts
 * candidate rows, `follows(row, position)` keeps the rows strictly after a
 * position, and `seek(position)` is the key `listingQuery` compares. Each
 * matches the ORDER BY and keyset condition of the same sort there.
 * "trashed" lists only Trash (see `parseListArguments`): its key is
 * `trashed_at`, or "" without one, as D1 generates `trash_key`.
 */
const ORDERS: Record<ListSort, ListOrder> = {
  activity: newestBy((row: ListingRow) => row.activity_at ?? activityKey(row)),
  created: newestBy((row: ListingRow) => row.created_at),
  title: {
    fields: ["page_id", "title_search"],

    position: (row: ListingRow): TitlePosition => ({
      title_search: titleOf(row),
      page_id: row.page_id,
    }),

    seek: (position: ListingPosition) =>
      "title_search" in position ? position.title_search : undefined,

    compare: (a: ListingRow, b: ListingRow) =>
      compareText(titleOf(a), titleOf(b)) || comparePageIds(a, b),

    follows: (row: ListingRow, position: ListingPosition | null | undefined) => {
      if (!position || !("title_search" in position)) return !position;
      return (
        compareText(titleOf(row), position.title_search) > 0 ||
        (titleOf(row) === position.title_search && row.page_id > position.page_id)
      );
    },
  },
  trashed: newestBy((row: ListingRow) => row.trashed_at),
};

const listOrder = (sort: ListSort): ListOrder => ORDERS[sort] ?? ORDERS.activity;

/** The activity order, for rows that are all in hand. */
export const compareActivity = (a: ListingRow, b: ListingRow): number =>
  ORDERS.activity.compare(a, b);

/**
 * The position a Page listing in `sort` resumes from after `row`: a D1 row, a
 * Catalog fallback row or a child ID row. Activity, created and trashed
 * positions are `{ key, page_id }`, where `key` is the order's time key
 * (`activity_at`, `created_at` or `trashed_at`), never the row's
 * `updated_at`. Title positions are
 * `{ title_search, page_id }`. The cursor seal, the scan's refetch position
 * and the next cursor all come from here, and every source reads only this
 * shape, so a raw row can't stand in for a position.
 */
export const positionOf = (sort: ListSort, row: ListingRow): ListingPosition =>
  listOrder(sort).position(row);

/**
 * `position` unchanged when it has exactly `sort`'s position fields, or
 * null for a first page. Anything else is a programming error: a source
 * handed a raw row would seek by the wrong key.
 */
export function requirePosition(
  sort: ListSort,
  position: ListingPosition | null | undefined,
): ListingPosition | null {
  if (position == null) return null;
  const { fields } = listOrder(sort);
  const keys = Object.keys(position).sort();
  if (
    keys.length !== fields.length ||
    keys.some((key, index) => key !== fields[index]) ||
    typeof listOrder(sort).seek(position) !== "string" ||
    typeof position.page_id !== "string"
  )
    throw new TypeError(`A ${sort} listing position is {${fields.join(", ")}}; got {${keys}}`);
  return position;
}

/**
 * Spaces list by `updated_at`, newest first. A Space position is
 * `{ updated_at, page_id }`: a Space row's own time is its key, so a raw row
 * is already its position, and `before` compares it as stored.
 */
const newestFirst = newestBy((row: SpacePosition) => row.updated_at ?? "", keyText).compare;

const before = (row: SpacePosition, after: SpacePosition | null | undefined): boolean =>
  !after ||
  (row.updated_at ?? "") < after.updated_at ||
  ((row.updated_at ?? "") === after.updated_at && row.page_id < after.page_id);

/**
 * SQL and parameters for one page of D1 candidates. The SQL text depends
 * only on `access`, `sort` and whether `after` holds a position; every value
 * is a bound parameter. `after` is null or a `positionOf(sort, …)`.
 * `tags` is a parsed tag expression: the candidates (projection rows) are
 * narrowed by joining the normative `page_tags` table through an `EXISTS` per
 * tag. Tags are read here, never copied into the projection.
 */
export function listingQuery({
  principal,
  audiences = [],
  inTrash,
  needle,
  after,
  count,
  access = null,
  sort = "activity",
  tags = null,
}: ListingQueryParams): SqlQuery {
  const pattern = needle ? likePattern(needle) : null;
  if (sort === "trashed") return trashQuery({ principal, inTrash, pattern, after, count, tags });
  const tag = tags ? tagPredicate(tags, "a.page_id") : null;
  const title = sort === "title";
  const accessFilter =
    access === "owned"
      ? "AND a.source = 'owner'"
      : access === "shared"
        ? "AND a.source != 'owner'"
        : "";
  // Each sort walks its own index after `principal = ?`.
  const column = title ? "a.title_search" : sort === "created" ? "a.created_at" : "a.activity_at";
  const order = title ? `${column} ASC, a.page_id ASC` : `${column} DESC, a.page_id DESC`;
  // A continuation page compares a row value, which SQLite turns into a range
  // seek on the listing index after `principal = ?`. A first page has no
  // position, so it carries no keyset predicate at all.
  const checked = requirePosition(sort, after);
  const continued = checked !== null;
  const key = continued ? listOrder(sort).seek(checked) : null;
  const keyset = !continued ? "" : `AND (${column}, a.page_id) ${title ? ">" : "<"} (?, ?)`;
  return {
    sql: `SELECT a.page_id, a.source, a.updated_at, a.updated_revision, a.title, a.title_search,
        a.created_at, a.content_updated_at, a.activity_at, p.trashed_at
      FROM pages_catalog_access a
      JOIN pages_catalog_pages p ON p.page_id = a.page_id
      WHERE a.principal = ? AND p.kind = 'page'
        AND CASE WHEN ? = 1 THEN a.source = 'owner' AND p.state = 'trashed'
          ELSE a.source != 'owner' OR p.state = 'active' END
        ${accessFilter}
        AND (a.source != 'domain_opened' OR a.domain IN (SELECT value FROM json_each(?)))
        AND (? IS NULL OR a.title_search LIKE ? ESCAPE '\\')
        ${tag ? `AND ${tag.sql}` : ""}
        ${keyset}
      ORDER BY ${order}
      LIMIT ?`,
    params: [
      principal,
      inTrash ? 1 : 0,
      JSON.stringify(audiences),
      pattern,
      pattern,
      ...(tag ? tag.params : []),
      ...(continued ? [key, checked.page_id] : []),
      count,
    ],
  };
}

/**
 * The trashed order's query. A trash time lives on the Page row, so it walks
 * `pages_catalog_pages_trash` from `owner = ?` and joins the caller's own
 * access row for its title snapshot and times, where the other sorts walk the
 * access row's indexes. The candidates are the ones the other sorts list
 * under `in_trash`, owner rows of trashed Pages: an owner row's principal is
 * its Page row's `owner`. `access` needs no filter, since every row here is
 * an owner row.
 */
function trashQuery({
  principal,
  inTrash,
  pattern,
  after,
  count,
  tags = null,
}: {
  principal: string;
  inTrash?: boolean;
  pattern: string | null;
  after?: ListingPosition | null;
  count?: number;
  tags?: TagExpressionNode | null;
}): SqlQuery {
  if (inTrash !== true) throw new TypeError("The trashed order lists only Trash");
  const checked = requirePosition("trashed", after) as TimePosition | null;
  const continued = checked !== null;
  const tag = tags ? tagPredicate(tags, "p.page_id") : null;
  return {
    sql: `SELECT a.page_id, a.source, a.updated_at, a.updated_revision, a.title, a.title_search,
        a.created_at, a.content_updated_at, a.activity_at, p.trashed_at
      FROM pages_catalog_pages p
      JOIN pages_catalog_access a ON a.page_id = p.page_id AND a.principal = ?
      WHERE p.owner = ? AND p.state = 'trashed' AND p.kind = 'page' AND a.source = 'owner'
        AND (? IS NULL OR a.title_search LIKE ? ESCAPE '\\')
        ${tag ? `AND ${tag.sql}` : ""}
        ${continued ? "AND (p.trash_key, p.page_id) < (?, ?)" : ""}
      ORDER BY p.trash_key DESC, p.page_id DESC
      LIMIT ?`,
    params: [
      principal,
      principal,
      pattern,
      pattern,
      ...(tag ? tag.params : []),
      ...(continued ? [checked.key, checked.page_id] : []),
      count,
    ],
  };
}

/**
 * Up to `count` candidate rows from D1 after `after`, in the listing's
 * order: newest activity, creation or trash first, or by title key. `access` keeps
 * only owner rows ("owned") or only non-owner rows ("shared").
 *
 * A search binds a pattern that may hold only a prefix of the needle
 * (`likePattern`). A row that pattern matched but whose title snapshot lacks
 * the whole needle comes back with `unmatched: true`, in its place in the
 * order: it counts toward the caller's scan bound and moves the scan's
 * position past it, but never lists. Dropping it here instead would return
 * fewer than `count` rows from a walk with more rows to read, which the scan
 * takes as the end of the walk.
 */
export async function queryCatalogIndex(
  db: D1Database,
  query: ListingQueryParams,
  timing = NO_TIMING,
  first = db,
): Promise<CandidateRow[]> {
  const { sql, params } = listingQuery(query);
  const run = (from: D1Database) =>
    read(
      timeQuery(timing, () =>
        from
          .prepare(sql)
          .bind(...params)
          .all(),
      ),
    );
  // Edits can reorder rows between copies. A full batch may need a cursor,
  // so the entire walk must come from the primary, including its first row.
  const from = query.after ? db : first;
  let result = await run(from);
  if (
    from !== db &&
    result.results?.length === query.count &&
    result.meta?.served_by_primary !== true
  )
    result = await run(db);
  const needle = query.needle;
  const rows = (result.results ?? []) as IndexedCandidateRow[];
  return rows.map((row) => ({
    ...(needle && !keyText(row.title_search).includes(needle) && { unmatched: true }),
    page_id: row.page_id,
    title: row.title,
    title_search: row.title_search,
    created_at: row.created_at,
    updated_at: row.updated_at,
    content_updated_at: row.content_updated_at ?? null,
    activity_at: row.activity_at,
    owned: row.source === "owner",
    revision: row.updated_revision,
    ...(row.trashed_at ? { trashed_at: row.trashed_at } : {}),
  }));
}

/**
 * Candidate source over the Catalog entries: for when the index is off or
 * unavailable, and for listings filtered by location, which only the
 * Catalog's entries record. `owned(entry)` keeps an owned entry; `shared`
 * says whether shared entries are candidates. Every entry is read: rows
 * order by keys stored in the entries, not by their storage keys, so a
 * listing that read only some of them could put a later entry before its
 * cursor and end a walk without it. Owned entries are bounded by the
 * account's Page limit; shared entries grow only as Pages are shared with
 * the account and it opens them. Each row is still checked before it shows,
 * within the scan's own bound.
 * Rows order as `listingQuery` orders the same `sort`, with each key computed
 * from the entry as the index computes it: the title key from its title, the
 * activity key from its `content_updated_at`, else `updated_at`, the
 * created key from its `created_at`, and a `trash/` entry's trash key from
 * its `trashed_at`. A time that isn't a listing time falls back as
 * reconciliation's does (`firstTime`). For a shared entry those times are this
 * account's discovery and the Page host's projections, where D1 holds the
 * Page row's own times, so shared rows can order differently between the
 * two sources. Owned rows converge to one order: a content time reaches both
 * from one flush that retries until both writes land, and D1's `created_at`
 * holds the host's first report time until reconciliation imports the
 * Catalog's earlier creation time (README, "Catalog index").
 */
export async function catalogSource(
  storage: CatalogStorage,
  {
    inTrash,
    needle,
    owned = () => true,
    shared = true,
    sort = "activity",
    keep = null,
  }: CatalogSourceOptions,
): Promise<CandidateSource> {
  const order = listOrder(sort);

  const list = async (prefix: string): Promise<CatalogPageEntry[]> =>
    [...(await listAll(storage, prefix)).values()] as CatalogPageEntry[];
  const entries = inTrash
    ? (await list("trash/")).map((entry) => ({ entry, owned: true }))
    : [
        ...(await list("page/"))
          .filter((entry) => !entry.pending && owned(entry))
          .map((entry) => ({ entry, owned: true })),
        ...(shared ? await list("shared/") : []).map((entry) => ({ entry, owned: false })),
      ];
  const rows = entries
    .filter(({ entry }) => validPageId(entry?.page_id))
    .map(({ entry, owned }) => {
      const row = {
        page_id: entry.page_id,
        title: catalogTitle(entry.title),
        title_search: titleKey(entry.title),
        // As reconciliation indexes them: an entry whose created_at is
        // missing or malformed at its updated_at, and the other way round.
        // With neither, both read the key as "".
        created_at: firstTime(entry.created_at, entry.updated_at) ?? undefined,
        updated_at: firstTime(entry.updated_at, entry.created_at) ?? undefined,
        content_updated_at: firstTime(entry.content_updated_at),
        owned,
        ...(entry.trashed_at ? { trashed_at: entry.trashed_at } : {}),
      };
      return { ...row, activity_at: activityKey(row) };
    })
    .filter((row) => titleMatches(row.title, needle))
    .sort(order.compare);
  // `keep(pageIds)` answers the Set of IDs that satisfy a tag filter.
  const kept = keep ? await keep(rows.map((row) => row.page_id)) : null;
  return memorySource(kept ? rows.filter((row) => kept.has(row.page_id)) : rows, sort);
}

/**
 * Candidate source over the child IDs a shared parent's owner Catalog
 * returned. The caller's discovery cache doesn't decide which children are
 * candidates: each one is checked with the caller's credentials before its
 * title is shown. IDs carry no time or title, so rows order by Page ID alone:
 * descending for activity and created (every time key is empty), ascending
 * for title (every title key is empty).
 */
export function childIdSource(
  pageIds: Iterable<string>,
  sort: ListSort = "activity",
): CandidateSource {
  const order = listOrder(sort);
  const rows = [...new Set(pageIds)]
    .filter(validPageId)
    .map((pageId) => ({ page_id: pageId, updated_at: "", title_search: "", owned: false }))
    .sort(order.compare);
  return memorySource(rows, sort);
}

/**
 * A candidate source over rows already sorted in `sort`'s order.
 */
function memorySource(rows: CandidateRow[], sort: ListSort): CandidateSource {
  const { follows } = listOrder(sort);
  return {
    next: async (after, count) => {
      requirePosition(sort, after);
      return rows.filter((row) => follows(row, after)).slice(0, count);
    },
  };
}

export class CatalogIndexUnavailable extends Error {}

/**
 * Candidate source over D1. Its errors are marked so the listing can fall
 * back to the Catalog entries instead of failing.
 */
export function indexSource(
  db: D1Database,
  query: ListingQueryParams,
  timing = NO_TIMING,
  first = db,
): CandidateSource {
  return {
    next: async (after, count) => {
      // Outside the try: a malformed position is a bug, not an outage.
      requirePosition(query.sort ?? "activity", after);
      try {
        return await queryCatalogIndex(db, { ...query, after, count }, timing, first);
      } catch (error) {
        throw new CatalogIndexUnavailable("Catalog index query failed", { cause: error });
      }
    },
  };
}

/**
 * Statements for one verified grant. The Page host's own title observation
 * time orders the snapshot, so a fresh title is never paired with an older
 * discovery timestamp. With the host's `title_keep_time`, rows that already
 * hold the title keep their `updated_at`, as they do for the host's own
 * reports of that observation: a restart from a build without the stored
 * observation re-observes an unchanged title now. A changed title, and an
 * ACL commit's or a restore's observation, still move them.
 */
function sharedStatements(
  db: D1Database,
  principal: string,
  pageId: string,
  page: VerifiedSharedPage,
  fallbackAt: string,
  createdAt: string | undefined,
): D1PreparedStatement[] {
  const observed =
    typeof page.title_observed_at === "string" && isoTime.test(page.title_observed_at)
      ? page.title_observed_at
      : fallbackAt;
  return [
    pageUpsert(db, {
      page_id: pageId,
      owner: page.owner as string,
      title: page.title,
      state: "active",
      created_at: createdAt ?? observed,
      updated_at: observed,
      revision: page.revision ?? 0,
      lifecycle: page.lifecycle_revision ?? 0,
      content_updated_at: page.content_updated_at,
      keep_time: page.title_keep_time === true,
    }),
    upsertAccess(
      db,
      pageId,
      [
        {
          principal,
          role: page.role === "editor" ? "editor" : "viewer",
          source: page.source === "domain_opened" ? "domain_opened" : "member",
          domain: page.source === "domain_opened" ? (page.domain ?? null) : null,
        },
      ],
      page.revision ?? 0,
      {
        title: page.title,
        updatedAt: observed,
        lifecycle: page.lifecycle_revision ?? 0,
        keepTime: page.title_keep_time === true,
      },
    ),
  ];
}

/**
 * Statements that index one owned Catalog entry (`page/` as "active",
 * `trash/` as "trashed") exactly as a reconcile pass does. Only listing
 * times reach D1 (`firstTime`); the fallback reads the same entry with the
 * same fallbacks (`catalogSource`). An entry with neither time is indexed at
 * '', which the fallback reads too: every writer writes the same value, so
 * it never moves the row.
 */
function ownedEntryStatements(
  db: D1Database,
  principal: string,
  entry: CatalogPageEntry,
  state: "active" | "trashed",
): D1PreparedStatement[] {
  const updatedAt = firstTime(entry.updated_at, entry.created_at) ?? "";
  return [
    pageUpsert(db, {
      page_id: entry.page_id,
      owner: principal,
      title: entry.title,
      state,
      created_at: firstTime(entry.created_at) ?? updatedAt,
      updated_at: updatedAt,
      // A trash key the fallback would read as "" is indexed as null,
      // which `trash_key` reads as '': both sort it last.
      trashed_at: state === "trashed" ? firstTime(entry.trashed_at) : null,
      lifecycle: entry.lifecycle_revision ?? 0,
      content_updated_at: entry.content_updated_at,
    }),
    upsertAccess(
      db,
      entry.page_id,
      [{ principal, role: "owner", source: "owner", domain: null }],
      0,
      { title: entry.title, updatedAt, owner: true },
    ),
  ];
}

/**
 * Index owned Catalog entries a Catalog request wrote, after its response,
 * so its Page index marks clear without a listing's help. `items` are
 * `{ entry, state }`: state "active" for a `page/` entry, "trashed" for a
 * `trash/` entry, or "deleted" for a purged Page, whose row becomes a
 * tombstone. The rows are what a reconcile pass would write from the same
 * entries, fenced by lifecycle revision as every index write is.
 *
 * Bounded by the read and write timeouts. Returns true when D1 holds the
 * rows, false when the index is off, and rejects when the write fails. The
 * caller marked the Pages first (`markPagesForIndex`) and settles the marks
 * only on true, once `storage` has the write's bookmark; a mark left behind is
 * settled by the next listing.
 */
export async function indexOwnedEntries(
  env: CatalogEnv,
  ctx: RequestContext,
  storage: CatalogStorage,
  principal: string,
  items: readonly OwnedIndexItem[],
): Promise<boolean> {
  const epoch = catalogIndexEpoch(env);
  if (!epoch || typeof principal !== "string") return false;
  const db = openSession(
    await withTimeout(catalogIndexDatabase(env, ctx), catalogIndexTimeouts.read),
    "first-primary",
  );
  const statements = items.flatMap(({ entry, state }) =>
    state === "deleted"
      ? tombstoneStatements(db, entry.page_id, principal, entry.lifecycle_revision ?? 0)
      : ownedEntryStatements(db, principal, entry, state),
  );
  if (statements.length) await withTimeout(db.batch(statements), catalogIndexTimeouts.write);
  await keepIndexBookmark(storage, db, epoch);
  return true;
}

const isCatalogPageEntry = (value: unknown): value is CatalogPageEntry =>
  Boolean(
    value && typeof value === "object" && validPageId((value as { page_id?: unknown }).page_id),
  );

const isReconcilePass = (value: unknown): value is ReconcilePass =>
  Boolean(value && typeof value === "object" && "epoch" in value && "phase" in value);

/**
 * Read whether this account's rows are usable, and advance its reconcile pass
 * when they need repair. A pass rewrites owner rows from the Catalog's `page/`
 * and `trash/` entries (title, timestamps, state), re-verifies every shared
 * entry and every non-owner D1 row with its Page host, and drops owner rows
 * the Catalog no longer has.
 *
 * One listing advances the pass in units: at most one D1 read, one group of
 * `concurrency` Page checks, and one D1 write each. The deadline
 * (`catalogIndexTimeouts.reconcile` from entry) is checked before every D1
 * call and every check group; after it passes, nothing new starts. The only
 * exception is the write that commits checks already made, so their results
 * are never thrown away. Worst case: the deadline plus one in-flight D1 call
 * (`read`), or plus one check group (`verify`) and its commit (`write`). The
 * position advances only through committed entries and persists in the
 * Catalog, so a pass, which is O(account size) and advanced only by listings,
 * resumes exactly where it stopped and never holds this Catalog's request
 * queue beyond that bound. While D1 calls exceed the budget, the pass waits.
 *
 * Returns true when the account's rows may choose listing candidates: the
 * account index is `ready` (account-index-machine.ts) when this call returns.
 * A pass still running, or one that started before the Catalog's latest write,
 * leaves it `unsynced` or `behind`, and the listing reads the Catalog entries.
 *
 * Only the account marker is read from `indexReader`, so a listing with nothing
 * to repair can stay on a replica. Marks and passes use their own session from
 * the primary, and save its bookmark before they clear anything.
 */
export async function reconcileAccountIndex({
  db: binding,
  storage,
  principal,
  epoch,
  verify,
  now = Date.now(),
  timing = NO_TIMING,
}: ReconcileAccountOptions): Promise<boolean> {
  const deadline = Date.now() + catalogIndexTimeouts.reconcile;
  const open = () => Date.now() < deadline;
  const reader = await indexReader(binding, storage, epoch);
  const { results: markers = [] } = await read(
    timeQuery(timing, () =>
      reader
        .prepare("SELECT epoch, synced_at FROM pages_catalog_accounts WHERE principal = ?")
        .bind(principal)
        .all(),
    ),
  );
  const marker = markers[0] as { epoch?: string; synced_at?: string } | undefined;
  // With no bookmark this read came from the primary, so its own covers every
  // mark already cleared.
  if (!(await savedBookmark(storage, epoch))) await keepIndexBookmark(storage, reader, epoch);
  const db = openSession(binding, "first-primary");
  const landed = () => keepIndexBookmark(storage, db, epoch);
  const current = marker?.epoch === epoch;
  const dirty = await storage.get(DIRTY);
  const state = accountIndexState({ current, dirty });
  let verifications = 0;
  let entries = 0;

  const write = (statements: D1PreparedStatement[]) =>
    statements.length
      ? withTimeout(db.batch(statements), catalogIndexTimeouts.write)
      : Promise.resolve();
  verifications += await settlePageMarks({
    db,
    storage,
    principal,
    verify,
    open,
    write,
    landed,
    now,
  });
  const rawPass = await storage.get(SYNC);

  let storedPass: ReconcilePass | undefined =
    isReconcilePass(rawPass) && rawPass.epoch === epoch ? rawPass : undefined;
  const due =
    state.name !== "ready" ||
    storedPass !== undefined ||
    !(Date.parse(marker?.synced_at ?? "") > now - catalogIndexBounds.reconcileIntervalMs);
  if (!due) return !(await pageMarksPending(storage));

  const pass: ReconcilePass = storedPass ?? {
    epoch,
    phase: "owned",
    after: null,
    incomplete: false,
    dirty: dirty ?? null,
  };
  /**
   * Commit a unit and the position after it, in that order.
   */
  const commit = async (
    statements: D1PreparedStatement[],
    position: Partial<Pick<ReconcilePass, "phase" | "after">>,
  ) => {
    await write(statements);
    Object.assign(pass, position);
    await storage.put(SYNC, pass);
  };
  /**
   * Verify a group concurrently; deletes carry the revision observed before
   * the check, so a regrant that lands meanwhile survives.
   */
  const checkShared = async (group: readonly SharedCheckItem[]): Promise<D1PreparedStatement[]> => {
    verifications += group.length;

    const statements: D1PreparedStatement[] = [];
    const results = await Promise.all(group.map(({ pageId }) => verify(pageId)));
    for (const [index, result] of results.entries()) {
      const { pageId, updatedAt, createdAt, revision, fromCatalog } = group[index];
      if (result.status === "ok" && result.page.state === "active" && result.page.owner)
        statements.push(
          ...sharedStatements(db, principal, pageId, result.page, updatedAt, createdAt),
        );
      else if (result.status === "ok" || result.status === "denied") {
        if (fromCatalog) await storage.delete(`shared/${pageId}`);
        if (revision !== undefined)
          statements.push(deleteObserved(db, pageId, principal, revision));
      } else pass.incomplete = true;
    }
    return statements;
  };

  const observedRevisions = async (pageIds: readonly string[]): Promise<Map<string, number>> => {
    const result = await read(
      db
        .prepare(
          `SELECT page_id, updated_revision FROM pages_catalog_access
          WHERE principal = ? AND page_id IN (SELECT value FROM json_each(?))`,
        )
        .bind(principal, JSON.stringify(pageIds))
        .all(),
    );
    const rows = (result.results ?? []) as { page_id: string; updated_revision: number }[];
    return new Map(rows.map((row) => [row.page_id, row.updated_revision]));
  };
  // One owner write holds at most 24 entries (two statements each).
  const ownerUnit = 24;
  while (
    pass.phase !== "finished" &&
    open() &&
    verifications < catalogIndexBounds.verifications &&
    entries < catalogIndexBounds.entriesPerListing
  ) {
    if (pass.phase === "owned" || pass.phase === "trash") {
      const prefix = pass.phase === "owned" ? "page/" : "trash/";
      const room = Math.min(ownerUnit, catalogIndexBounds.entriesPerListing - entries);
      const listed = [
        ...(
          await storage.list({
            prefix,
            ...(pass.after && { startAfter: pass.after }),
            limit: room,
          })
        ).entries(),
      ];

      const statements: D1PreparedStatement[] = [];
      for (const [, entry] of listed) {
        if (!isCatalogPageEntry(entry) || entry.pending) continue;
        statements.push(
          ...ownedEntryStatements(
            db,
            principal,
            entry,
            pass.phase === "owned" ? "active" : "trashed",
          ),
        );
      }
      // Storage reads are local; the deadline guards the D1 write.
      if (statements.length && !open()) break;
      entries += listed.length;
      await commit(
        statements,
        listed.length < room
          ? { phase: pass.phase === "owned" ? "trash" : "shared", after: null }
          : { after: listed[listed.length - 1][0] },
      );
    } else if (pass.phase === "shared") {
      const room = Math.min(
        catalogIndexBounds.concurrency,
        catalogIndexBounds.verifications - verifications,
      );
      const listed = [
        ...(
          await storage.list({
            prefix: "shared/",
            ...(pass.after && { startAfter: pass.after }),
            limit: room,
          })
        ).entries(),
      ];
      const valid = listed.map(([, entry]) => entry).filter(isCatalogPageEntry);

      let statements: D1PreparedStatement[] = [];
      if (valid.length) {
        const revisions = await observedRevisions(valid.map((entry) => entry.page_id));
        if (!open()) break;
        statements = await checkShared(
          valid.map((entry) => ({
            pageId: entry.page_id,
            updatedAt: firstTime(entry.updated_at) ?? new Date(now).toISOString(),
            createdAt: firstTime(entry.created_at) ?? undefined,
            revision: revisions.get(entry.page_id),
            fromCatalog: true,
          })),
        );
      }
      entries += listed.length;
      await commit(
        statements,
        listed.length < room
          ? { phase: "rows", after: null }
          : { after: listed[listed.length - 1][0] },
      );
    } else if (pass.phase === "rows" || pass.phase === "orphans") {
      const owner = pass.phase === "orphans";
      const room = owner
        ? Math.min(ownerUnit * 2, catalogIndexBounds.entriesPerListing - entries)
        : Math.min(
            catalogIndexBounds.concurrency,
            catalogIndexBounds.verifications - verifications,
          );
      const rows = ((
        await read(
          db
            .prepare(
              `SELECT a.page_id, a.updated_at, a.updated_revision, p.created_at
                FROM pages_catalog_access a
                JOIN pages_catalog_pages p ON p.page_id = a.page_id
                WHERE a.principal = ? AND (a.source = 'owner') = ? AND (? IS NULL OR a.page_id > ?)
                ORDER BY a.page_id LIMIT ?`,
            )
            .bind(principal, owner ? 1 : 0, pass.after, pass.after, room)
            .all(),
        )
      ).results ?? []) as {
        page_id: string;
        updated_at: string;
        updated_revision: number;
        created_at: string;
      }[];

      let statements: D1PreparedStatement[] = [];

      const unchecked: SharedCheckItem[] = [];
      for (const row of rows) {
        if (owner) {
          const entry =
            (await storage.get(`page/${row.page_id}`)) ??
            (await storage.get(`trash/${row.page_id}`));
          if (!entry)
            statements.push(deleteObserved(db, row.page_id, principal, row.updated_revision));
        } else if (!(await storage.get(`shared/${row.page_id}`))) {
          // Rows with a shared entry were verified in the previous phase.
          unchecked.push({
            pageId: row.page_id,
            updatedAt: row.updated_at,
            createdAt: row.created_at,
            revision: row.updated_revision,
            fromCatalog: false,
          });
        }
      }
      if ((statements.length || unchecked.length) && !open()) break;
      if (unchecked.length) statements = await checkShared(unchecked);
      entries += rows.length;
      await commit(
        statements,
        rows.length < room
          ? { phase: owner ? "done" : "orphans", after: null }
          : { after: rows[rows.length - 1].page_id },
      );
    } else if (pass.phase === "done") {
      await storage.delete(SYNC);
      const verified = !pass.incomplete;
      if (verified)
        await read(
          db
            .prepare(
              `INSERT INTO pages_catalog_accounts (principal, epoch, synced_at) VALUES (?, ?, ?)
              ON CONFLICT (principal) DO UPDATE SET epoch = excluded.epoch, synced_at = excluded.synced_at`,
            )
            .bind(principal, epoch, new Date(now).toISOString())
            .run(),
        );
      await landed();
      // Read after the marker lands: a write that arrived while the pass ran,
      // or during the marker write, leaves the account behind.
      const unchanged = (await storage.get(DIRTY)) === (pass.dirty ?? undefined);
      const step = accountIndexMachine.step(state, { type: "completed", verified, unchanged });
      for (const effect of step.effects) if (effect.type === "clear") await storage.delete(DIRTY);
      return step.state.name === "ready" && !(await pageMarksPending(storage));
    }
  }
  // Unfinished. The pass's D1 calls let other requests run, and a write one
  // of them recorded since entry puts a ready account behind.
  if (state.name !== "ready") return false;
  return (await storage.get(DIRTY)) === undefined && !(await pageMarksPending(storage));
}

/**
 * Bring D1 up to date for an account whose Catalog holds no Pages and no
 * Projects, in one transaction. It ends as `reconcileAccountIndex` and
 * `reconcileSpaceIndex` would, which take a trip for each phase. Returns false,
 * and leaves the account to them, when the Catalog has an entry or a change to
 * settle, or when D1 lists a Page for the account: only a pass checks those.
 */
export async function recordEmptyAccount({
  db: binding,
  storage,
  principal,
  epoch,
  now = Date.now(),
}: ReconcileSpaceOptions & { now?: number }): Promise<boolean> {
  for (const key of [DIRTY, SYNC, SPACES_DIRTY])
    if ((await storage.get(key)) !== undefined) return false;
  for (const prefix of ["page/", "trash/", "shared/", "space/", PAGE_MARK])
    if ((await storage.list({ prefix, limit: 1 })).size) return false;
  const db = openSession(binding, "first-primary");
  const [recorded] = (await withTimeout(
    db.batch([
      db
        .prepare(
          `INSERT INTO pages_catalog_accounts (principal, epoch, synced_at)
          SELECT ?, ?, ?
          WHERE NOT EXISTS (SELECT 1 FROM pages_catalog_access WHERE principal = ?)
          ON CONFLICT (principal) DO UPDATE SET epoch = excluded.epoch, synced_at = excluded.synced_at
          RETURNING principal`,
        )
        .bind(principal, epoch, new Date(now).toISOString(), principal),
      db.prepare("DELETE FROM pages_catalog_spaces WHERE owner = ?").bind(principal),
    ]),
    catalogIndexTimeouts.write,
  )) as { results?: unknown[] }[];
  await keepIndexBookmark(storage, db, epoch);
  await storage.put(SPACES_SYNCED, epoch);
  return !!recorded?.results?.length;
}

/**
 * Settle up to `pageMarks` Page index marks from their Pages' current
 * entries (`pageIndexMarkMachine`). An owned entry (`page/` or `trash/`) is
 * written as a pass writes it, and a purged Page's tombstone likewise. A
 * shared entry is settled when D1 already holds this account's active row
 * (its host's report landed); otherwise its host is checked, within the
 * verification budget, and an answer is written as a pass writes it. A Page
 * with no entry has nothing to list. Every write lands, and `landed` saves its
 * bookmark, before a mark clears.
 * Returns the Page checks it spent.
 */
async function settlePageMarks({
  db,
  storage,
  principal,
  verify,
  open,
  write,
  landed,
  now,
}: SettlePageMarksOptions): Promise<number> {
  const marks: PageIndexMark[] = [
    ...(await storage.list({ prefix: PAGE_MARK, limit: catalogIndexBounds.pageMarks })).entries(),
  ].map(([key, token]) => ({
    key,
    pageId: key.slice(PAGE_MARK.length),
    token: token as string,
  }));
  if (!marks.length) return 0;

  const live = (entry: unknown): entry is CatalogPageEntry =>
    isCatalogPageEntry(entry) && !entry.pending && !entry.reservation;

  const statements: D1PreparedStatement[] = [];

  const indexed: PageIndexMark[] = [];

  const refused: PageIndexMark[] = [];

  const shared: { mark: PageIndexMark; entry: Partial<CatalogPageEntry> | undefined }[] = [];
  for (const mark of marks) {
    const { pageId } = mark;
    if (!validPageId(pageId)) {
      indexed.push(mark);
      continue;
    }
    const active = await storage.get(`page/${pageId}`);
    const trashed = live(active) ? undefined : await storage.get(`trash/${pageId}`);
    const entry = live(active) || live(trashed) ? undefined : await storage.get(`shared/${pageId}`);
    if (live(active)) statements.push(...ownedEntryStatements(db, principal, active, "active"));
    else if (live(trashed))
      statements.push(...ownedEntryStatements(db, principal, trashed, "trashed"));
    else if (entry) {
      shared.push({
        mark,
        entry: typeof entry === "object" ? (entry as Partial<CatalogPageEntry>) : undefined,
      });
      continue;
    } else if (await storage.get(`host/deleted/${pageId}`))
      statements.push(...tombstoneStatements(db, pageId, principal, 0));
    indexed.push(mark);
  }
  let checks = 0;
  if (shared.length && open()) {
    const rows = ((
      await read(
        db
          .prepare(
            `SELECT a.page_id FROM pages_catalog_access a
              JOIN pages_catalog_pages p ON p.page_id = a.page_id
              WHERE a.principal = ? AND p.state = 'active'
                AND a.page_id IN (SELECT value FROM json_each(?))`,
          )
          .bind(principal, JSON.stringify(shared.map(({ mark }) => mark.pageId)))
          .all(),
      )
    ).results ?? []) as { page_id: string }[];
    const found = new Set(rows.map((row) => row.page_id));

    const unchecked: PageIndexMark[] = [];
    for (const item of shared) (found.has(item.mark.pageId) ? indexed : unchecked).push(item.mark);
    const entries = new Map(shared.map(({ mark, entry }) => [mark.pageId, entry]));
    for (
      let at = 0;
      at < unchecked.length && open() && checks < catalogIndexBounds.verifications;
      at += catalogIndexBounds.concurrency
    ) {
      const group = unchecked.slice(
        at,
        at + Math.min(catalogIndexBounds.concurrency, catalogIndexBounds.verifications - checks),
      );
      checks += group.length;
      const results = await Promise.all(group.map((mark) => verify(mark.pageId)));
      for (const [index, result] of results.entries()) {
        const mark = group[index];
        const entry = entries.get(mark.pageId);
        if (result.status === "ok" && result.page.state === "active" && result.page.owner) {
          statements.push(
            ...sharedStatements(
              db,
              principal,
              mark.pageId,
              result.page,
              firstTime(entry?.updated_at) ?? new Date(now).toISOString(),
              firstTime(entry?.created_at) ?? undefined,
            ),
          );
          indexed.push(mark);
        } else if (result.status === "ok" || result.status === "denied") refused.push(mark);
      }
    }
  }
  if (statements.length) {
    if (!open()) return checks;
    await write(statements);
  }
  // Also after a read alone: a row found on the primary may not be on a replica.
  await landed();
  for (const mark of indexed) await settlePageMark(storage, mark, "indexed");
  for (const mark of refused) await settlePageMark(storage, mark, "refused");
  return checks;
}

const SPACES_SYNCED = "host/index/spaces-synced";
/** Most `space/` entries one account reconcile reads. */
const SPACE_RECONCILE_LIMIT = 200;

/**
 * A `space/` entry a listing shows: created and not being deleted.
 */
const listedSpace = (entry: unknown): entry is CatalogSpaceEntry => {
  if (!entry || typeof entry !== "object") return false;
  const space = entry as Partial<CatalogSpaceEntry>;
  return validSpaceId(space.space_id) && !space.pending && !space.deletion;
};

/**
 * The owner's Space entries changed; the next Space listing rewrites them.
 */
export async function markSpaceIndexDirty(storage: CatalogStorage): Promise<void> {
  await storage.put(SPACES_DIRTY, crypto.randomUUID());
}

/**
 * Whether `pages_catalog_spaces` needs a rewrite for this owner: true when
 * a Space changed since the last reconcile or the index epoch moved.
 */
export async function spaceIndexNeedsReconcile(
  storage: CatalogStorage,
  epoch: string,
): Promise<boolean> {
  return (
    (await storage.get(SPACES_DIRTY)) !== undefined || (await storage.get(SPACES_SYNCED)) !== epoch
  );
}

function spaceUpsert(db: D1Database, owner: string, entry: CatalogSpaceEntry): D1PreparedStatement {
  const title = catalogTitle(entry.title);
  return db
    .prepare(
      `INSERT INTO pages_catalog_spaces
        (space_id, owner, title, title_search, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (space_id) DO UPDATE SET
        title = CASE WHEN excluded.updated_at >= pages_catalog_spaces.updated_at
          THEN excluded.title ELSE pages_catalog_spaces.title END,
        title_search = CASE WHEN excluded.updated_at >= pages_catalog_spaces.updated_at
          THEN excluded.title_search ELSE pages_catalog_spaces.title_search END,
        updated_at = max(pages_catalog_spaces.updated_at, excluded.updated_at)
      WHERE pages_catalog_spaces.owner = excluded.owner`,
    )
    .bind(
      entry.space_id,
      owner,
      title,
      searchText(title),
      entry.created_at,
      entry.updated_at ?? entry.created_at,
    );
}

/**
 * Space rows for one owner, rewritten from the owner's Catalog `space/`
 * entries when a Space changed or the epoch moved. An account holds at most
 * `SPACE_LIMIT` Spaces, so one bounded read and one D1 batch cover it. The
 * Catalog entries stay the authority: a listing confirms every D1 candidate
 * against them, so a stale row can hide a Space for one listing but never
 * show one.
 */
export async function reconcileSpaceIndex({
  db: binding,
  storage,
  principal,
  epoch,
}: ReconcileSpaceOptions): Promise<void> {
  const dirty = await storage.get(SPACES_DIRTY);
  if (dirty === undefined && (await storage.get(SPACES_SYNCED)) === epoch) return;
  const entries = [
    ...(await storage.list({ prefix: "space/", limit: SPACE_RECONCILE_LIMIT })).values(),
  ].filter(listedSpace);
  const db = openSession(binding, "first-primary");
  await withTimeout(
    db.batch([
      ...entries.map((entry) => spaceUpsert(db, principal, entry)),
      db
        .prepare(
          `DELETE FROM pages_catalog_spaces
          WHERE owner = ? AND space_id NOT IN (SELECT value FROM json_each(?))`,
        )
        .bind(principal, JSON.stringify(entries.map((entry) => entry.space_id))),
    ]),
    catalogIndexTimeouts.write,
  );
  await keepIndexBookmark(storage, db, epoch);
  await storage.put(SPACES_SYNCED, epoch);
  if ((await storage.get(SPACES_DIRTY)) === dirty) await storage.delete(SPACES_DIRTY);
}

/**
 * Space candidates from D1, newest first. Rows reuse the listing cursor's
 * `page_id` slot for the Space ID.
 */
export function spaceIndexSource(
  db: D1Database,
  { principal }: { principal: string },
  timing = NO_TIMING,
): SpaceCandidateSource {
  return {
    next: async (after, count) => {
      try {
        const result = await read(
          timeQuery(timing, () =>
            db
              .prepare(
                `SELECT space_id, updated_at FROM pages_catalog_spaces
              WHERE owner = ?
                AND (? IS NULL OR updated_at < ? OR (updated_at = ? AND space_id < ?))
              ORDER BY updated_at DESC, space_id DESC
              LIMIT ?`,
              )
              .bind(
                principal,
                after?.updated_at ?? null,
                after?.updated_at ?? null,
                after?.updated_at ?? null,
                after?.page_id ?? null,
                count,
              )
              .all(),
          ),
        );
        const rows = (result.results ?? []) as { space_id: string; updated_at: string }[];
        return rows.map((row) => ({
          page_id: row.space_id,
          updated_at: row.updated_at,
        }));
      } catch (error) {
        throw new CatalogIndexUnavailable("Space index query failed", { cause: error });
      }
    },
  };
}

/**
 * Space candidates from the owner's Catalog entries.
 */
export async function spaceCatalogSource(storage: CatalogStorage): Promise<SpaceCandidateSource> {
  const rows: SpacePosition[] = [
    ...(await storage.list({ prefix: "space/", limit: SPACE_RECONCILE_LIMIT })).values(),
  ]
    .filter(listedSpace)
    .map((entry) => ({
      page_id: entry.space_id,
      updated_at: entry.updated_at ?? entry.created_at,
    }))
    .sort(newestFirst);
  return { next: async (after, count) => rows.filter((row) => before(row, after)).slice(0, count) };
}
