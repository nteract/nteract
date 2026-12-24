/**
 * D1 sessions: which copy of the database answers a query.
 *
 * D1 has one primary and, with read replication on, read-only replicas in
 * other regions. A replica can lag the primary by any amount. Only a query
 * made through a session (`withSession`) can reach one; a query on the binding
 * itself always goes to the primary. Writes go to the primary either way.
 *
 * So a read picks its rule here, by what a stale answer would do:
 *
 * - `readReplica`: a stale answer is harmless. Invitation candidates and quota
 *   rules use it.
 * - `openSession(db, bookmark)`: the answer must include the write the bookmark
 *   came from. The listing index uses it (catalog-index.ts `indexReader`).
 * - the binding: the answer must be current. Sessions, organization
 *   memberships, OAuth grants and tags read this way. A stale one could keep
 *   access that was taken away, and refill a cache with it.
 *
 * Pass a session only to the queries it is for. `env.DB` itself is the key of
 * every per-isolate cache (isolate-setup.ts), so it is never replaced.
 *
 * A binding without `withSession`, such as celld's, answers every query itself.
 * Without replication, D1 sends every session query to the primary.
 */
import { NO_TIMING, type ServerTimingRecorder } from "./server-timing.ts";

export type D1SessionStart = "first-primary" | "first-unconstrained" | (string & {});
type D1Meta = { meta?: Record<string, unknown> };

/**
 * A session on `db` from `start`, a constraint or an earlier session's
 * bookmark. `db` itself when the binding has no sessions.
 */
export function openSession<D extends object>(db: D, start: D1SessionStart): D {
  const { withSession } = db as { withSession?: (start: string) => D };
  return typeof withSession === "function" ? withSession.call(db, start) : db;
}

/**
 * The version of the database `session` last saw, or null when it has made no
 * query or isn't a session.
 */
export function bookmarkOf(session: object): string | null {
  const { getBookmark } = session as { getBookmark?: () => unknown };
  const bookmark = typeof getBookmark === "function" ? getBookmark.call(session) : null;
  return typeof bookmark === "string" && bookmark ? bookmark : null;
}

/**
 * Run `work`, which only reads, on whichever copy of `db` is nearest. A replica
 * that fails, or lacks a table the primary just gained, is not an answer: the
 * primary runs `work` again.
 */
export async function readReplica<D extends object, T>(
  db: D,
  work: (db: D) => Promise<T>,
): Promise<T> {
  const session = openSession(db, "first-unconstrained");
  if (session === db) return work(db);
  try {
    return await work(session);
  } catch {
    return work(db);
  }
}

/** `d1_replica_wnam` for a result a replica in WNAM answered. Null when the
 * runtime doesn't say, as celld and local Workers don't. */
function servedBy({ meta }: D1Meta): string | null {
  if (typeof meta?.served_by_primary !== "boolean") return null;
  const copy = meta.served_by_primary ? "primary" : "replica";
  const region = String(meta.served_by_region ?? "").toLowerCase();
  return /^[a-z]{2,8}$/.test(region) ? `d1_${copy}_${region}` : `d1_${copy}`;
}

/**
 * Run one query and record in `timing` how long its caller waited, under the
 * copy and region that answered it. A failed query records nothing.
 */
export async function timeQuery<T extends D1Meta>(
  timing: ServerTimingRecorder,
  query: () => Promise<T>,
): Promise<T> {
  if (timing === NO_TIMING) return query();
  const began = performance.now();
  const result = await query();
  const name = servedBy(result);
  if (name) {
    const dur = performance.now() - began;
    timing.merge({ entries: () => [{ name, dur, n: 1, max: dur }] });
  }
  return result;
}
