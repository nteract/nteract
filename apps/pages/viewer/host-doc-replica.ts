// One host-written document on this replica, read-only: the interpreter for
// host-doc-open-machine.mjs. The Page's sources document and each view
// document run one each. It finds the document discovery names, or the one
// its derived id names when something on the Page asks for it: on an
// admitted connection, or before one in this tab's stored bytes when the
// Page is open from them. It retries a failed lookup on a connection on a
// timer, and publishes the open document's current value
// as `doc$`, the only thing it exposes besides its state. Nothing here writes
// the document; the host refuses any change a browser sends for it. On
// retirement the replica drops the document from memory; its synced bytes
// stay in the tab's replica database, the same as the Page's and comments'
// synced bytes.
import { BehaviorSubject, asyncScheduler, timer } from "rxjs";
import { parseDocumentDescriptor } from "../model/document-types.ts";
import { Store } from "./store.ts";
import { monotonicNow } from "./monotonic.ts";
import { discoveryEvent, hostDocOpenMachine } from "./host-doc-open-machine.ts";

export type SchedulerLike = import("rxjs").SchedulerLike;
export type Subscription = import("rxjs").Subscription;
export type HostDocOpenState = import("./host-doc-open-machine.ts").HostDocOpenState;
export type HostDocOpenEvent = import("./host-doc-open-machine.ts").HostDocOpenEvent;
export type HostDocOpenEffect = import("./host-doc-open-machine.ts").HostDocOpenEffect;
export type HostDocHandle = {
  doc(): Record<string, unknown> | undefined;
  on(event: "change", handler: () => void): void;
  off?(event: "change", handler: () => void): void;
};
export type EvictableRepoLike = {
  removeFromCache?: (id: string) => Promise<unknown> | void;
  findWithProgress?: (id: string) =>
    | {
        peek(): { state: string };
        whenReady?(options?: { signal?: AbortSignal }): Promise<unknown>;
      }
    | null
    | undefined;
};
export type HostDocReplicaOptions = {
  find: (id: string, options: { signal: AbortSignal }) => Promise<HostDocHandle>;
  forget?: (id: string, options: { signal?: AbortSignal }) => Promise<unknown> | void;
  claims?: Set<string>;
  link?: () => unknown;
  linked?: () => boolean;
  stored?: () => boolean;
  derive?: () => string | Promise<string>;
  scheduler?: SchedulerLike;
  lookupTimeout?: number;
  clock?: () => number;
};

/** How long one lookup may take before it counts as failed. */
export const LOOKUP_TIMEOUT_MS = 15_000;

/** SyncClient's answer when the host said it holds no such document. */
export const UNAVAILABLE = /^Document \S+ is unavailable$/;

/**
 * The monotonic clock deadlines are measured on, in ms: monotonicNow
 * (monotonic.ts) when timers run on RxJS's asyncScheduler, whose own now()
 * is the wall clock and can jump, and the scheduler's clock otherwise (a
 * virtual scheduler in tests), so deadlines and timers share one clock.
 */
export const monotonicClock = (scheduler: SchedulerLike): (() => number) =>
  scheduler === asyncScheduler ? monotonicNow : () => scheduler.now();

/**
 * Drop a mock or legacy repo's cached "unavailable" entry so the next find
 * asks the host. `SyncClient.find` does not cache misses, so this is a no-op
 * when `repo.removeFromCache` is absent.
 */
export async function evictUnavailable(
  repo: EvictableRepoLike | null | undefined,
  id: string,
  { signal }: { signal?: AbortSignal } = {},
): Promise<void> {
  if (typeof repo?.removeFromCache !== "function") return;
  const progress = repo?.findWithProgress?.(id);
  if (!progress) return;
  if (progress.peek().state === "loading") await progress.whenReady?.({ signal }).catch(() => {});
  if (progress.peek().state !== "unavailable") return;
  await repo.removeFromCache(id);
}

export class HostDocReplica {
  /** The machine's state (host-doc-open-machine.ts). */
  state$ = new Store(hostDocOpenMachine.initial);

  #doc: BehaviorSubject<Record<string, unknown> | undefined> = new BehaviorSubject(
    undefined as Record<string, unknown> | undefined,
  );
  /** The open document's current value, or undefined while none is open.
   * Emits synchronously on subscribe. */
  doc$ = this.#doc.asObservable();

  #handle: HostDocHandle | undefined;

  #found: HostDocHandle | undefined;

  #onChange: (() => void) | undefined;

  #lookup: AbortController | undefined;
  /** The running lookup's timeout; a cancelled lookup's goes with it. */
  #deadline: Subscription | undefined;

  #timer: Subscription | undefined;
  /**
   * The obligation each `forget` effect sets, `{ id }`: the repo may hold
   *  an unavailable answer for `id` from this replica's last miss or
   *  cancelled read, until a lookup of it completes an eviction. A new
   *  `forget` replaces it with a new object, so an eviction started for an
   *  earlier one never clears it.
   */
  #stale: { id: string } | undefined;

  #find: (id: string, options: { signal: AbortSignal }) => Promise<HostDocHandle>;

  #forget: (id: string, options: { signal?: AbortSignal }) => Promise<unknown> | void;

  #claims: Set<string>;

  #installed: string | undefined;

  #link: () => unknown;

  #derive: (() => string | Promise<string>) | undefined;

  #derived: Promise<string> | undefined;

  #scheduler: SchedulerLike;

  #lookupTimeout: number;

  #linked: () => boolean;

  #stored: () => boolean;
  /** How many things on the Page ask for the document now (demand()). */
  #demand = 0;

  #clock: () => number;
  /** When the look-again window last armed ends, on #clock, and how long it
   * was: what is left of it is never longer than the window itself. */
  #lookAgainAt = -Infinity;
  #lookAgainWindow = 0;
  /** Advances on retire, close and halt, so a derivation that settles
   * after any of them steps nothing. */
  #epoch = 0;

  /**
   * `find(id, { signal })` looks a document up in the replica's repo.
   * `forget(id, { signal })` drops the repo's record of a document it found
   * unavailable, so the next find asks the host again; `signal` is the
   * lookup's, which ends any wait for that record. It is called only
   * just before this replica looks `id` up again, and never for an id in
   * `claims`, the ids every replica on this repo has installed; the caller's
   * `forget` still checks the repo holds the unavailable answer.
   * `link()` names the connection a lookup runs on (undefined while none is
   * up): an unavailable answer on a link that is still up is the host's
   * answer, and one after the link changed is a lost connection.
   * `derive()` resolves with the document's derived id; without it the
   * replica opens only what discovery names.
   * `linked()` says whether lookups may run now (a connection is admitted
   * and the Page is shown); an ask while it is false waits for the next
   * connection.
   * `stored()` says whether the Page is open from this tab's stored copy and
   * shown. While it is true and `linked()` is false, an ask reads the
   * document from this tab's stored bytes, once (host-doc-open-machine.ts
   * `stored`). Nothing reads storage until something asks.
   * `scheduler` runs the retry, look-again and lookup timers. `clock()`
   * reads monotonic ms for the look-again deadline (monotonicClock).
   */
  constructor({
    find,
    forget = async () => {},
    claims = new Set(),
    link = () => true,
    linked = () => true,
    stored = () => false,
    derive,
    scheduler = asyncScheduler,
    lookupTimeout = LOOKUP_TIMEOUT_MS,
    clock = monotonicClock(scheduler),
  }: HostDocReplicaOptions) {
    this.#clock = clock;
    this.#find = find;
    this.#forget = forget;
    this.#claims = claims;
    this.#link = link;
    this.#linked = linked;
    this.#stored = stored;
    this.#derive = derive;
    this.#scheduler = scheduler;
    this.#lookupTimeout = lookupTimeout;
  }

  /** The open document's value, or undefined. */
  get doc() {
    return this.#doc.getValue();
  }

  /**
   * A connection was admitted with `connection` as its discovery, which
   *  names the sources document.
   */
  discovered(
    connection: Parameters<typeof discoveryEvent>[0],
    key = "sources",
    expectedType = "pages.sources",
  ) {
    const result = this.step(
      discoveryEvent(connection, parseDocumentDescriptor, key, expectedType),
    );
    // Discovery that names no document leaves it absent; standing demand
    // looks it up by its derived id.
    if (this.#demand > 0) this.want();
    return result;
  }

  /**
   * The host announced on the live connection that it created the document,
   *  in the same shape discovery names one. A descriptor this build doesn't
   *  read is ignored: the next discovery reports it.
   */
  announced(message: Parameters<typeof discoveryEvent>[0]) {
    const event = discoveryEvent(message, parseDocumentDescriptor);
    if (event.answer === "named") this.step({ type: "announced", id: event.id });
  }

  /** A connection was admitted, and this document is found by its derived
   * id: a view document, which discovery doesn't list. */
  connected() {
    this.#withId((id) => {
      const wait = this.#remaining();
      return { type: "discovered", answer: "derived", id, ...(wait > 0 && { wait }) };
    });
  }

  /** Whether the look-again window last armed has ended (or none was). A
   * document that missed is due for its next lookup from then. */
  get due() {
    return this.#remaining() === 0;
  }

  /** Whole ms left in the look-again window last armed, at most the
   * window's own length, so no clock reading can stretch a rest. */
  #remaining() {
    const left = Math.ceil(this.#lookAgainAt - this.#clock());
    return Math.max(0, Math.min(left, this.#lookAgainWindow));
  }

  /** Something on the Page asks for the document. On a connection, only an
   * absent one is looked up again, at most once per look-again window.
   * Before one, a fresh closed replica reads this tab's stored copy once,
   * when the Page is open from it. A replica in any other state answers at
   * once, without deriving anything. */
  want() {
    const state = this.state$.snapshot();
    if (state.name === "absent" && this.#linked())
      return this.#withId((id) => ({ type: "wanted", id }));
    if (!this.#unread(state) || this.#linked() || !this.#stored()) return;
    // The derivation settles later: a connection admitted meanwhile looks
    // the document up on it instead.
    this.#withId((id) => (this.#linked() || !this.#stored() ? undefined : { type: "stored", id }));
  }

  /**
   * A closed replica that hasn't read this tab's copy and has no misses.
   */
  #unread(state: HostDocOpenState) {
    return state.name === "closed" && state.misses === undefined && !state.checked;
  }

  /**
   * Something on the Page keeps asking for the document until it calls the
   *  function this returns: it asks now (want()), and while any demand
   *  stands, each look-again window that ends runs one lookup.
   */
  demand(): () => void {
    this.#demand++;
    this.want();
    let standing = true;
    return () => {
      if (!standing) return;
      standing = false;
      this.#demand--;
    };
  }

  /** The replica is retiring with the Page's other documents: a lookup is
   * cancelled and the document dropped from memory. */
  retire() {
    this.#epoch++;
    return this.step({ type: "retire" });
  }

  /**
   * The replica's connection closed and no other follows
   * (host-doc-open-machine.ts `halt`). Afterwards no lookup is in flight and
   * no timer is armed, and a late timer or lookup answer changes nothing: a
   * lookup or retry closes, which its holders read as still pending
   * (view-store.ts), and an absent replica's rest ends with its answer kept.
   * A derivation still settling steps nothing. A replica that holds its
   * document keeps it, and one the host answered keeps that answer. No
   * lookup starts later only while the caller keeps `linked()` and
   * `stored()` false and calls connected() and discovered() no more.
   */
  halt() {
    this.#epoch++;
    return this.step({ type: "halt" });
  }

  /** The replica closed or is being replaced. */
  close() {
    this.#epoch++;
    return this.step({ type: "close" });
  }

  /**
   * Step the machine and run its effects at the edge.
   */
  step(event: HostDocOpenEvent) {
    const result = hostDocOpenMachine.step(this.state$.snapshot(), event);
    if (result.rejected) return result;
    this.state$.update(() => result.state);
    for (const effect of result.effects) this.#run(effect);
    return result;
  }

  /**
   * Step `event(id)` once the derived id is known, unless it reads
   *  undefined then.
   */
  #withId(event: (id: string) => HostDocOpenEvent | undefined) {
    const derive = this.#derive;
    if (!derive) return;
    const epoch = this.#epoch;
    this.#derived ??= Promise.resolve().then(() => derive());
    this.#derived.then(
      (id) => {
        if (epoch !== this.#epoch) return;
        const next = event(id);
        if (next) this.step(next);
      },
      () => {
        // A derivation that failed is tried again by the next ask.
        this.#derived = undefined;
      },
    );
  }

  #run(effect: HostDocOpenEffect) {
    switch (effect.type) {
      case "lookup":
        return this.#start(effect);
      case "cancel":
        this.#lookup?.abort();
        this.#lookup = undefined;
        this.#deadline?.unsubscribe();
        this.#deadline = undefined;
        return;
      case "schedule":
        return this.#arm(effect.delay, () => ({ type: "timer", attempt: effect.attempt }));
      case "cool":
        this.#lookAgainAt = this.#clock() + effect.delay;
        this.#lookAgainWindow = effect.delay;
        return this.#arm(effect.delay, () => ({
          type: "cooled",
          ...(this.#demand > 0 && this.#linked() && { demanded: true }),
        }));
      case "clearTimer":
        this.#timer?.unsubscribe();
        this.#timer = undefined;
        return;
      case "forget":
        this.#stale = { id: effect.id };
        return;
      case "install":
        return this.#install();
      case "uninstall":
        return this.#uninstall();
    }
    const unknownEffect = effect as { type?: unknown };
    throw new Error(`unknown effect ${unknownEffect.type}`);
  }

  /**
   * Arm the one timer; `event()` reads the event when it fires.
   */
  #arm(delay: number, event: () => HostDocOpenEvent) {
    this.#timer?.unsubscribe();
    this.#timer = timer(delay, this.#scheduler).subscribe(() => {
      this.#timer = undefined;
      this.step(event());
    });
  }

  /**
   * Evict the repo's unavailable answer for `id` if an obligation names
   *  it, right before looking `id` up again. The obligation stands until an
   *  eviction for it completes without `signal` aborting and without
   *  failing: an interrupted eviction is run again by the next lookup of
   *  `id`. Completing clears only the obligation it started for, never one a
   *  later `forget` set. An id another replica installed (`claims`) is never
   *  evicted, and its obligation is dropped.
   */
  async #evict(id: string, signal: AbortSignal) {
    const stale = this.#stale;
    if (stale?.id !== id) return;
    const done = () => {
      if (this.#stale === stale) this.#stale = undefined;
    };
    if (this.#claims.has(id)) return done();
    try {
      await this.#forget(id, { signal });
    } catch {
      return;
    }
    if (!signal?.aborted) done();
  }

  /**
   * One lookup. Its result reaches the machine only through events that
   *  name its attempt, so a cancelled one is ignored there. A stale answer
   *  from this replica's last miss is evicted first.
   */
  #start({ attempt, id }: { attempt: number; id: string }) {
    this.#lookup?.abort();
    const lookup = new AbortController();
    this.#lookup = lookup;
    const link = this.#link();
    this.#deadline?.unsubscribe();
    const deadline = timer(this.#lookupTimeout, this.#scheduler).subscribe(() =>
      lookup.abort(Object.assign(Error("The lookup timed out"), { name: "TimeoutError" })),
    );
    this.#deadline = deadline;

    const settle = (event: HostDocOpenEvent) => {
      deadline.unsubscribe();
      if (this.#deadline === deadline) this.#deadline = undefined;
      if (this.#lookup === lookup) this.#lookup = undefined;
      const reason = lookup.signal.reason as { name?: unknown } | null | undefined;
      if (lookup.signal.aborted && reason?.name !== "TimeoutError") return;
      this.step(event);
    };
    this.#evict(id, lookup.signal)
      .then(() => {
        lookup.signal.throwIfAborted();
        return this.#find(id, { signal: lookup.signal });
      })
      .then(
        (handle) => {
          if (lookup.signal.aborted) return settle({ type: "lookupFailed", attempt });
          this.#found = handle;
          settle({ type: "opened", attempt });
          if (this.#found === handle) this.#found = undefined;
        },
        (error) => {
          const err = error as { message?: unknown } | null | undefined;
          settle({
            // The host answered on a connection still up that it holds no
            // such document. Anything else may pass.
            type:
              !lookup.signal.aborted &&
              UNAVAILABLE.test(typeof err?.message === "string" ? err.message : "") &&
              link !== undefined &&
              this.#link() === link
                ? "unknown"
                : "lookupFailed",
            attempt,
          });
        },
      );
  }

  #install() {
    const handle = this.#found;
    this.#found = undefined;
    this.#uninstall();
    if (!handle) return;
    this.#handle = handle;
    const state = this.state$.snapshot();
    if (state.name === "ready") {
      const id = state.id;
      this.#installed = id;
      this.#claims.add(id);
    }
    this.#onChange = () => {
      if (this.#handle === handle) this.#doc.next(handle.doc());
    };
    handle.on("change", this.#onChange);
    this.#doc.next(handle.doc());
  }

  #uninstall() {
    if (this.#handle && this.#onChange) this.#handle.off?.("change", this.#onChange);
    if (this.#installed !== undefined) this.#claims.delete(this.#installed);
    this.#installed = undefined;
    this.#handle = this.#onChange = undefined;
    if (this.#doc.getValue() !== undefined) this.#doc.next(undefined);
  }
}
