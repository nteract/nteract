/**
 * Whose Catalog background work may call.
 *
 * Cloudflare creates a Durable Object near its first caller and never moves
 * it, and an account's Catalog answers every Home that account loads. So the
 * first call has to come from the account's own request. A Page or Project
 * host runs near the person who made that Page or Project, and must not make
 * someone else's Catalog.
 *
 * `pages_placed_catalogs` names the accounts whose Catalog exists because the
 * account itself called it. Hosts deliver to those. For anyone else, what a
 * host would have delivered waits in D1:
 *
 * - A shared Page: the access row that the host's own report writes.
 * - A shared Project: a row in `pages_project_holds`.
 *
 * `placeCatalog` copies both into the Catalog before it first answers the
 * account, so its first listing is complete whether or not D1 can serve it.
 *
 * Signing in creates the account's Catalog (`openCatalog`), so by the time a
 * person opens anything it is near them. Without the catalog index there is
 * nothing to wait in, and hosts deliver to everyone.
 *
 * Both tables are normative. A Catalog that has recorded itself never does so
 * again, and until it takes a hold, that hold is the only record that the
 * account should be offered the Project. Like every hint it grants nothing,
 * since the Project host checks each read.
 */
import { logFailure } from "./auth.ts";
import {
  catalogIndexDatabase,
  catalogIndexEpoch,
  catalogIndexTimeouts,
  migrateCatalogIndex,
  reconcileAccountIndex,
  reconcileSpaceIndex,
  recordEmptyAccount,
  withTimeout,
  type CatalogEnv,
  type D1Database,
} from "./catalog-index.ts";
import { catalogTitle } from "./catalog.ts";
import { OPEN_CATALOG_PATH } from "./catalog-lanes.ts";
import { migrateSchema } from "./d1-schema.ts";
import { isolateSetup, type PagesD1Database } from "./isolate-setup.ts";
import { invitationsReady } from "./project-invitations.ts";
import type { WaitUntilContext } from "./request-hold.ts";
import { recordOpenedProject, type PagesDurableObjectStorage } from "./project-opened.ts";
import { validSpaceId } from "./spaces.ts";

export type CatalogNamespace = {
  getByName(name: string): { fetch(request: Request): Promise<Response> };
};
export type RecipientEnv = CatalogEnv & { CATALOGS?: unknown };

/** What a Project host tells an account's Catalog (`/internal/project-discovery`). */
export type ProjectHint = {
  space_id: string;
  owner?: string;
  opened?: true;
  remove?: true;
};

const MIGRATIONS = Object.freeze([
  Object.freeze({
    version: 1,
    name: "placed_catalogs",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS pages_placed_catalogs (
        principal TEXT PRIMARY KEY, placed_at TEXT NOT NULL)`,
      // Every account that has listed has a Catalog.
      `INSERT OR IGNORE INTO pages_placed_catalogs (principal, placed_at)
        SELECT principal, synced_at FROM pages_catalog_accounts`,
      `CREATE TABLE IF NOT EXISTS pages_project_holds (
        principal TEXT NOT NULL, space_id TEXT NOT NULL, owner TEXT NOT NULL,
        opened INTEGER NOT NULL, held_at TEXT NOT NULL,
        PRIMARY KEY (principal, space_id))`,
    ]),
  }),
]);
const ready = isolateSetup(async (db: D1Database) => {
  // The first migration reads one of the index's tables. The version checks
  // need nothing from each other, so they share a trip.
  const index = migrateCatalogIndex(db);
  await Promise.all([
    index,
    migrateSchema(db, { table: "pages_placement_schema", migrations: MIGRATIONS, after: index }),
  ]);
});

/** The accounts this isolate knows are placed. A Catalog that exists goes on
 * existing, so an answer stays true. */
const known: WeakMap<object, Set<string>> = new WeakMap();
const MAX_KNOWN = 5000;

/**
 * Those of `principals` whose Catalog a host may call. All of them when D1
 * can't say, because the index is off or the read failed: better a Catalog far
 * from its owner than a share they never see. Reads the primary, since
 * `deliverProjectHint` relies on the newest row.
 */
export async function placedAccounts(
  env: RecipientEnv,
  principals: readonly string[],
): Promise<ReadonlySet<string>> {
  if (!catalogIndexEpoch(env) || !principals.length) return new Set(principals);
  const db = env.DB as D1Database;
  let placed = known.get(db);
  if (!placed) known.set(db, (placed = new Set()));
  const asked = principals.filter((principal) => !placed.has(principal));
  if (asked.length) {
    try {
      await ready(db);
      const { results = [] } = await withTimeout(
        db
          .prepare(
            `SELECT principal FROM pages_placed_catalogs
            WHERE principal IN (SELECT value FROM json_each(?))`,
          )
          .bind(JSON.stringify(asked))
          .all(),
        catalogIndexTimeouts.read,
      );
      if (placed.size + results.length > MAX_KNOWN) placed.clear();
      for (const row of results as { principal: string }[]) placed.add(row.principal);
      const found = new Set((results as { principal: string }[]).map((row) => row.principal));
      return new Set(principals.filter((p) => found.has(p) || !asked.includes(p)));
    } catch (error) {
      logFailure(error, "catalog-recipients");
      return new Set(principals);
    }
  }
  return new Set(principals);
}

/** Whether a host may call `principal`'s Catalog. */
export const isPlaced = async (env: RecipientEnv, principal: string): Promise<boolean> =>
  (await placedAccounts(env, [principal])).has(principal);

/** Store what `hint` leaves an account that isn't placed: its hold, or none.
 * A member's hold is not weakened by an open through an organization. */
async function hold(db: D1Database, principal: string, hint: ProjectHint) {
  const statements = [];
  if (hint.remove)
    statements.push(
      db
        .prepare("DELETE FROM pages_project_holds WHERE principal = ? AND space_id = ?")
        .bind(principal, hint.space_id),
    );
  if (!hint.remove || hint.opened)
    statements.push(
      db
        .prepare(
          `INSERT INTO pages_project_holds (principal, space_id, owner, opened, held_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (principal, space_id) DO UPDATE SET owner = excluded.owner,
            opened = min(opened, excluded.opened)`,
        )
        .bind(
          principal,
          hint.space_id,
          hint.owner ?? "",
          hint.opened ? 1 : 0,
          new Date().toISOString(),
        ),
    );
  await withTimeout(db.batch(statements), catalogIndexTimeouts.write);
}

/**
 * Give `principal` a Project hint: call its Catalog when it is placed, else
 * hold the hint for it. Returns whether the hint is safe in one place.
 *
 * The hold is written before the check that decides whether it was needed, and
 * `placeCatalog` records the account and reads its holds in one transaction. So
 * whichever goes first, one of them sees the other, and no hint is left behind.
 */
export async function deliverProjectHint(
  env: RecipientEnv,
  principal: string,
  hint: ProjectHint,
): Promise<boolean> {
  const send = async () => {
    const response = await (env.CATALOGS as CatalogNamespace).getByName(principal).fetch(
      new Request("https://pages.internal/internal/project-discovery", {
        method: "POST",
        body: JSON.stringify(hint),
      }),
    );
    await response.body?.cancel();
    return response.ok;
  };
  if (await isPlaced(env, principal)) return send();
  try {
    await hold(env.DB as D1Database, principal, hint);
  } catch (error) {
    logFailure(error, "project-holds");
    return send();
  }
  // Placed meanwhile, perhaps before the hold landed. A hold nobody takes is
  // harmless: the Catalog has the hint itself.
  return (await isPlaced(env, principal)) ? send() : true;
}

/** How long a Catalog waits after a failed placement before it tries again, so
 * a D1 outage doesn't slow every request. Mutable so tests can shorten it. */
export const placementBounds = { retryMs: 10_000 };

/** Set once this Catalog has recorded itself and taken what was held. */
const PLACED = "host/placed";

/** Whether `placeCatalog` has nothing left to do for this Catalog. */
export const catalogPlaced = async (
  env: RecipientEnv,
  storage: PagesDurableObjectStorage,
): Promise<boolean> => !catalogIndexEpoch(env) || !!(await storage.get(PLACED));

/** The most shared Pages copied, newest first. D1 lists any others. */
const MAX_SHARED = 1000;

type SharedRow = {
  page_id: string;
  title: string;
  created_at: string;
  updated_at: string;
  content_updated_at: string | null;
};

/**
 * Record that this account's own request reached its Catalog, and take the
 * shared Pages and Project hints that waited for it. Costs one D1 trip, or two
 * with holds, once per account. A failure leaves them for a later call, and the
 * answer is then false. `ctx` is the Catalog's state: it holds a slow schema
 * check open after this call stops waiting for it, so a later call finds it done. Runs in
 * the Catalog's queue, and adds only entries the Catalog lacks: one its Page
 * host delivered is at least as new. A row whose access has since gone is
 * dropped by the check every listing makes with the Page host.
 */
export async function placeCatalog(
  env: RecipientEnv,
  storage: PagesDurableObjectStorage,
  principal: string,
  ctx?: WaitUntilContext,
): Promise<boolean> {
  if (await catalogPlaced(env, storage)) return true;
  const db = env.DB as D1Database;
  try {
    await withTimeout(ready(db, ctx), catalogIndexTimeouts.read);
    // One batch is one transaction.
    const [, holds, shares] = (await withTimeout(
      db.batch([
        db
          .prepare(
            "INSERT OR IGNORE INTO pages_placed_catalogs (principal, placed_at) VALUES (?, ?)",
          )
          .bind(principal, new Date().toISOString()),
        db
          .prepare("SELECT space_id, owner, opened FROM pages_project_holds WHERE principal = ?")
          .bind(principal),
        db
          .prepare(
            `SELECT a.page_id, a.title, p.created_at, a.updated_at, a.content_updated_at
            FROM pages_catalog_access a JOIN pages_catalog_pages p USING (page_id)
            WHERE a.principal = ? AND a.source <> 'owner' AND p.state = 'active'
            ORDER BY a.updated_at DESC, a.page_id DESC LIMIT ?`,
          )
          .bind(principal, MAX_SHARED),
      ]),
      catalogIndexTimeouts.write,
    )) as [
      unknown,
      { results?: { space_id: string; owner: string; opened: number }[] },
      { results?: SharedRow[] },
    ];
    for (const row of shares.results ?? []) {
      const key = `shared/${row.page_id}`;
      if (await storage.get(key)) continue;
      await storage.put(key, {
        page_id: row.page_id,
        title: catalogTitle(row.title),
        created_at: row.created_at || row.updated_at,
        updated_at: row.updated_at,
        ...(row.content_updated_at && { content_updated_at: row.content_updated_at }),
        shared: true,
      });
    }
    const held = holds.results ?? [];
    for (const { space_id, owner, opened } of held) {
      if (!validSpaceId(space_id)) continue;
      if (opened) await recordOpenedProject(storage, { space_id, owner });
      else await storage.put(`project-discovery/${space_id}`, { space_id, owner });
    }
    if (held.length)
      await withTimeout(
        db.prepare("DELETE FROM pages_project_holds WHERE principal = ?").bind(principal).run(),
        catalogIndexTimeouts.write,
      );
    await storage.put(PLACED, true);
    return true;
  } catch (error) {
    logFailure(error, "catalog-placement");
    return false;
  }
}

/** Whether this Catalog holds no Pages, its owner's or shared. */
async function holdsNoPages(storage: PagesDurableObjectStorage): Promise<boolean> {
  for (const prefix of ["page/", "trash/", "shared/"])
    if ((await storage.list({ prefix, limit: 1 })).size) return false;
  return true;
}

/**
 * What the open route does: place this Catalog, and bring an account with no
 * Pages up to date in D1, so its first Home doesn't wait for it. That listing
 * always asks D1, for Pages shared with the account. Any other account's index
 * is left alone: its Home can answer from the Catalog's own entries, and its
 * shared Pages can be checked only on its own request.
 *
 * Runs in the Catalog's queue, where that Home waits for it, so a new account
 * costs three D1 trips: its schemas, its placement and its empty index. A
 * failure leaves the work to the first listing.
 */
export async function prepareCatalog(
  env: RecipientEnv,
  ctx: WaitUntilContext,
  storage: PagesDurableObjectStorage,
  principal: string,
): Promise<void> {
  const epoch = catalogIndexEpoch(env);
  if (!epoch) return;
  let schemas: Promise<[D1Database, void]> | undefined;
  if (await holdsNoPages(storage)) {
    // Home lists Projects too, which reads this account's invitations.
    schemas = Promise.all([
      catalogIndexDatabase(env, ctx),
      invitationsReady(env.DB as PagesD1Database, ctx),
    ]);
    // Awaited below, unless placement fails first.
    schemas.catch(() => {});
  }
  // Not the host's `place`: a failure here leaves the first listing free to try
  // again. Placement may bring shared Pages, so the check repeats after it.
  if (!(await placeCatalog(env, storage, principal, ctx))) return;
  if (!schemas || !(await holdsNoPages(storage))) return;
  try {
    const [db] = await withTimeout(schemas, catalogIndexTimeouts.read);
    if (await recordEmptyAccount({ db, storage, principal, epoch })) return;
    const verify = async () => ({ status: "unavailable" as const });
    await reconcileAccountIndex({ db, storage, principal, epoch, verify });
    await reconcileSpaceIndex({ db, storage, principal, epoch });
  } catch (error) {
    logFailure(error, "catalog-index");
  }
}

/**
 * Create `principal`'s Catalog near this Worker, which runs near the person
 * whose request it is answering. Changes nothing if the Catalog exists.
 */
export async function openCatalog(env: { CATALOGS?: unknown }, principal: string): Promise<void> {
  const response = await (env.CATALOGS as CatalogNamespace)
    .getByName(principal)
    .fetch(new Request(`https://pages.internal${OPEN_CATALOG_PATH}`, { method: "POST" }));
  await response.body?.cancel();
}

/** Test seam: forget which accounts are placed. */
export const forgetPlacedAccounts = (db: object) => known.delete(db);
