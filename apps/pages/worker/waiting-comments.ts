/**
 * The `comments_waiting` line on an MCP tool result: how many threads of the
 * account's comment queue wait on an agent (user-comment-inbox.ts `agents`
 * view). An agent that never reads the queue learns of a comment while it
 * works.
 *
 * No tool answer waits for the line. The count is asked for beside a call whose
 * arguments were accepted, and used if it is there when the call's own answer
 * is; otherwise it serves the account's next call. Everything here is one isolate's memory, so losing
 * it only means a line is left out or said again.
 *
 * A client is told once per arrival: the line comes back when a newer thread
 * waits, or after `againMs` for a session that shares its key with another (a
 * 2026-07-28 client has no session id; usage.ts modernMcpClientId).
 *
 * The line carries a count and nothing a person wrote. The count does not
 * check access, so it can include a thread on a shared Page the account can no
 * longer open, which the queue read leaves out.
 */
export type WaitingCount = {
  threads: number;
  /** The newest waiting thread's `activity_seq`, 0 for none. */
  newest: number;
};

type Counted =
  /** Asked for; `since` bounds how long a lost answer blocks the next ask. */
  { state: "asking"; since: number } | { state: "known"; count: WaitingCount; at: number };

export const waitingBounds = Object.freeze({
  /** How long a count is used, and a failed ask is not repeated. */
  freshMs: 30_000,
  /** When a client is told again of threads it was already told of. */
  againMs: 10 * 60_000,
  /** Accounts, and clients, remembered at once. The oldest leave first. */
  entries: 1000,
});

const NONE: WaitingCount = Object.freeze({ threads: 0, newest: 0 });

/** One MCP tool call's view of its account's queue. */
export type WaitingComments = {
  /** The line to add to the answer, or null. */
  line(): string | null;
  /** The answer carried the line. */
  said(): void;
  /** The client read the queue up to `cursor`. */
  queueRead(cursor: number): void;
  /** The client changed a thread: the count is out of date. */
  changed(): void;
};

export function waitingLine(threads: number): string {
  return `${threads} comment ${threads === 1 ? "thread waits" : "threads wait"} for a reply. To read them, call list_page_comments without page_id.`;
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** A Catalog's `count_waiting_comments` answer, or null when it is not one. */
export function waitingCount(body: unknown): WaitingCount | null {
  const { threads, newest } = (body ?? {}) as Record<string, unknown>;
  return isCount(threads) && isCount(newest) ? { threads, newest } : null;
}

/** Set `key` as the newest entry and drop the oldest past the bound. */
function remember<T>(map: Map<string, T>, key: string, value: T) {
  map.delete(key);
  map.set(key, value);
  if (map.size > waitingBounds.entries) map.delete(map.keys().next().value!);
}

export class WaitingCommentsStore {
  #counts = new Map<string, Counted>();
  #told = new Map<string, { newest: number; at: number }>();
  #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** Run `ask` for the account, unless a recent count is known or on its way.
   * Never rejects. The caller keeps it running past the call's answer. */
  async refresh(principal: string, ask: () => Promise<WaitingCount | null>): Promise<void> {
    if (!this.#due(principal)) return;
    const asking: Counted = { state: "asking", since: this.#now() };
    remember(this.#counts, principal, asking);
    const count = await ask().catch(() => null);
    // A change, or a later ask, took this one's place.
    if (this.#counts.get(principal) !== asking) return;
    this.#counts.set(principal, { state: "known", count: count ?? NONE, at: this.#now() });
  }

  /** One call's view, for the client `session` names. */
  view(principal: string, session: string): WaitingComments {
    const client = JSON.stringify([principal, session]);
    const tell = (newest: number) =>
      remember(this.#told, client, {
        newest: Math.max(newest, this.#told.get(client)?.newest ?? 0),
        at: this.#now(),
      });
    return {
      line: () => {
        const { threads, newest } = this.#known(principal);
        if (!threads) return null;
        const told = this.#told.get(client);
        const again = !told || this.#now() - told.at >= waitingBounds.againMs;
        return again || newest > told.newest ? waitingLine(threads) : null;
      },
      said: () => tell(this.#known(principal).newest),
      queueRead: tell,
      changed: () => void this.#counts.delete(principal),
    };
  }

  #known(principal: string): WaitingCount {
    const counted = this.#counts.get(principal);
    return counted?.state === "known" ? counted.count : NONE;
  }

  #due(principal: string) {
    const counted = this.#counts.get(principal);
    if (!counted) return true;
    const since = counted.state === "known" ? counted.at : counted.since;
    return this.#now() - since >= waitingBounds.freshMs;
  }
}

const stores: WeakMap<object, WaitingCommentsStore> = new WeakMap();

/** The isolate's store for one deployment, by its D1 binding. The gateway wraps
 * the object namespaces anew for each request (host-busy.ts legibleEnv), so
 * none of those can be the key. */
export function waitingCommentsStore(db: object): WaitingCommentsStore {
  let store = stores.get(db);
  if (!store) stores.set(db, (store = new WaitingCommentsStore()));
  return store;
}
