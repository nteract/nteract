// A Page's view documents on this replica, read-only: one HostDocReplica
// (host-doc-replica.ts) per view id, each driven by host-doc-open-machine.mjs.
// The host lists no view in discovery, so each view is found by the id it
// derives from the Page id and the view id, on the live connection.
//
// Who holds each view, and whether it has a slot, is view-hold-machine.ts.
// A held view with a slot has an open replica, which looks its document up
// once on each connection. The last holder letting go starts the close
// delay, so an embed the editor moves keeps its document.
//
// At most `limit` views (MAX_VIEWS) look or draw at once. A view the host
// answered it doesn't hold uses none of the limit: its lookup waits on the
// host, which sends the document if a write creates it, so any number of
// missing views can wait. A view named while the limit is reached waits,
// and is admitted when a place frees:
//
// - a view in its close delay (no holder) gives its place up first;
// - a view whose lookups failed gives its place to a view that hasn't had
//   one, and waits behind it.
//
// The host holds at most MAX_VIEWS views per Page, so a body can name more
// than MAX_VIEWS ids only with ids whose documents are missing. Those stop
// counting as soon as the host answers, so every existing view draws while
// its embed holds it.
//
// Before a connection, a held view with a slot reads this tab's stored copy
// once. A view whose stored read missed keeps its place until a connection
// answers: its replica is closed. On a Page that names more than the limit,
// a view this tab stored can wait behind one of those until the connection
// is admitted.
//
// A waiting view reads as over the limit, or as missing (or failed) once it
// gave its place up. A view that gave its place up after failing is looked
// up again when it next has one; one with a slot is looked up again on each
// admitted connection. Nothing here writes a view document.
import { BehaviorSubject, asyncScheduler, of, switchMap, timer } from "rxjs";
import { HostDocReplica } from "./host-doc-replica.ts";
import { slotted, viewHoldMachine } from "./view-hold-machine.ts";
import { MAX_VIEWS, validViewId } from "../shared/views.ts";
import { VIEW_SENTENCES, viewStore } from "./view-store.ts";

export type ViewProjectionStream = import("rxjs").Observable<
  import("./view-store.ts").ViewProjection
>;
export type SchedulerLike = import("rxjs").SchedulerLike;
export type Subscription = import("rxjs").Subscription;
export type HostDocOpenState = import("./host-doc-open-machine.ts").HostDocOpenState;
export type ViewHoldState = import("./view-hold-machine.ts").ViewHoldState;
export type ViewHoldEvent = import("./view-hold-machine.ts").ViewHoldEvent;
export type ViewHoldEffect = import("./view-hold-machine.ts").ViewHoldEffect;
export type ViewUnavailableReason = import("./view-store.ts").ViewUnavailableReason;
export type HostDocReplicaOptions = import("./host-doc-replica.ts").HostDocReplicaOptions;
export type ViewReplicasOptions = {
  pageId: string;
  viewDocumentId: (pageId: string, viewId: string) => string | Promise<string>;
  find: HostDocReplicaOptions["find"];
  linked?: () => boolean;
  stored?: () => boolean;
  scheduler?: SchedulerLike;
  lookupTimeout?: number;
  closeDelay?: number;
  limit?: number;
};
export type ResolvedViewReplicasOptions = {
  pageId: string;
  viewDocumentId: (pageId: string, viewId: string) => string | Promise<string>;
  find: HostDocReplicaOptions["find"];
  linked: () => boolean;
  stored: () => boolean;
  scheduler: SchedulerLike;
  lookupTimeout: number | undefined;
  closeDelay: number;
  limit: number;
};
export type ViewReplicaEntry = {
  viewId: string;
  state: ViewHoldState;
  replica: HostDocReplica | null;
  view$: ViewProjectionStream | null;
  timer: Subscription | null;
  stopDemand: (() => void) | null;
  arrival: number;
  parked: ViewProjectionStream | null;
  shown$: BehaviorSubject<ViewProjectionStream>;
  watch: Subscription | null;
};
export type ViewHoldHandle = { view$: ViewProjectionStream; release: () => void };

export { MAX_VIEWS };
/** How long a view replica stays open after its last holder lets go: longer
 * than an embed's park (wordgard-dataframes.ts), so an embed the editor
 * moves keeps its view document. */
export const VIEW_CLOSE_DELAY_MS = 2_000;

const unavailable = (reason: ViewUnavailableReason): ViewProjectionStream =>
  of(
    Object.freeze({
      status: "unavailable" as const,
      reason,
      sentence: VIEW_SENTENCES[reason],
    }),
  );
const LIMIT = unavailable("limit");
const MISSING = unavailable("missing");
const CLOSED = unavailable("closed");
const FAILED = unavailable("failed");

const stateOf = (entry: ViewReplicaEntry) => entry.replica?.state$.snapshot().name;

/**
 * Whether a view counts against the limit: it has a slot, and the host hasn't
 * answered that its document is missing.
 */
const counted = (entry: ViewReplicaEntry): boolean =>
  slotted(entry.state) && stateOf(entry) !== "absent";

export class ViewReplicas {
  #entries: Map<string, ViewReplicaEntry> = new Map();
  #retired = false;
  /** Set by halt(): no view gets a slot, and nothing opens, from then on. */
  #halted = false;

  #options: ResolvedViewReplicasOptions;
  /** Orders waiting views: the first to wait is the first admitted. */
  #arrivals = 0;
  #scheduled = false;

  /**
   * `viewDocumentId(pageId, viewId)` derives a view's document id (it may
   * return a promise). `find`, `linked`, `stored` and `scheduler` are each
   * replica's (host-doc-replica.ts).
   * `linked()` says whether a connection is admitted now, so a replica
   * opened while connected looks its view up at once. One opened before
   * that reads this tab's stored copy through its demand, when `stored()`
   * says the Page is open from it, and otherwise waits for connected(). A
   * stored read that finds nothing keeps its place: the replica is closed
   * until a connection answers.
   */
  constructor({
    pageId,
    viewDocumentId,
    find,
    linked = () => false,
    stored = () => false,
    scheduler = asyncScheduler,
    lookupTimeout,
    closeDelay = 0,
    limit = MAX_VIEWS,
  }: ViewReplicasOptions) {
    if (typeof viewDocumentId !== "function") throw Error("Views need viewDocumentId");
    this.#options = {
      pageId,
      viewDocumentId,
      find,
      linked,
      stored,
      scheduler,
      lookupTimeout,
      closeDelay,
      limit,
    };
  }

  /** View ids with a slot, sorted. */
  get open() {
    return [...this.#entries]
      .filter(([, entry]) => slotted(entry.state))
      .map(([viewId]) => viewId)
      .sort();
  }

  /** View ids waiting for a slot, in the order they will get one. */
  get waiting() {
    return this.#queue().map((entry) => entry.viewId);
  }

  /**
   * The replica for `viewId`, while it has one.
   */
  replica(viewId: string): HostDocReplica | undefined {
    return this.#entries.get(viewId)?.replica ?? undefined;
  }

  /**
   * Name view `viewId`. Returns `{ view$, release }`: the view's projection
   * (view-store.ts), which follows the view from waiting to its slot, and
   * the function that lets go. While held with a slot, the view asks for its
   * document. An id the contract doesn't allow reads as missing, and one
   * named after retirement as closed; neither opens anything. After a halt,
   * a view that has no entry reads as closed too, and opens nothing; one
   * that still has an entry reads what it read before.
   */
  hold(viewId: string): ViewHoldHandle {
    if (!validViewId(viewId)) return detached(MISSING);
    let entry = this.#entries.get(viewId);
    if (!entry && this.#halted) return detached(CLOSED);
    if (!entry) {
      entry = {
        viewId,
        state: viewHoldMachine.initial,
        replica: null,
        view$: null,
        timer: null,
        stopDemand: null,
        arrival: 0,
        parked: null,
        shown$: new BehaviorSubject(CLOSED),
        watch: null,
      };
      this.#entries.set(viewId, entry);
      if (this.#retired) this.#step(entry, { type: "retire" });
    }
    this.#step(entry, { type: "hold" });
    this.#admit();
    let held = true;
    const heldEntry = entry;
    return {
      view$: heldEntry.shown$.pipe(switchMap((view$) => view$)),
      release: () => {
        if (!held) return;
        held = false;
        this.#step(heldEntry, { type: "release" });
        this.#admit();
      },
    };
  }

  /** A connection was admitted: every view with a slot looks its document
   * up on it. A missing one goes back in line first, so its new lookup
   * counts against the limit as any other does. */
  connected() {
    for (const entry of Array.from(this.#entries.values()))
      if (slotted(entry.state)) {
        if (stateOf(entry) === "absent") this.#step(entry, { type: "evict" });
        else entry.replica?.connected();
      }
    this.#admit();
  }

  /** The Page's documents are retiring: every view replica retires with
   * them, and nothing opens again. */
  retire() {
    this.#retired = true;
    // A step may drop its entry, so each walk reads a copy.
    for (const entry of Array.from(this.#entries.values())) this.#step(entry, { type: "retire" });
  }

  /** The connection closed and no other follows: every view replica halts
   * (host-doc-replica.ts `halt`), so no lookup is in flight or waiting and
   * no timer is armed. No view gets or gives up a slot after
   * it, so each view reads what it read before. A released view's close
   * delay still runs out and closes its replica, which nothing shows. */
  halt() {
    this.#halted = true;
    for (const entry of this.#entries.values()) entry.replica?.halt();
  }

  /** The Page's replica closed or is being replaced: every view replica
   * closes, as the sources replica does. A view still held looks its
   * document up again on the next admitted connection. */
  close() {
    for (const entry of Array.from(this.#entries.values())) this.#step(entry, { type: "close" });
    this.#admit();
  }

  /**
   * Waiting views, fresh ones first, each kind in the order it began to
   *  wait.
   */
  #queue(): ViewReplicaEntry[] {
    const waiting = [...this.#entries.values()].filter((entry) => entry.state.name === "waiting");
    const fresh = waiting.filter(
      (entry) => entry.state.name === "waiting" && entry.state.rank === "fresh",
    );
    const yielded = waiting.filter(
      (entry) => entry.state.name === "waiting" && entry.state.rank === "yielded",
    );

    const byArrival = (a: ViewReplicaEntry, b: ViewReplicaEntry) => a.arrival - b.arrival;
    return [...fresh.sort(byArrival), ...yielded.sort(byArrival)];
  }

  /** Give free places to waiting views. When none is free, a view in its
   * close delay gives its place up, and one whose lookups failed gives its
   * place to a fresh view. */
  #admit() {
    if (this.#retired || this.#halted) return;
    for (;;) {
      const [next] = this.#queue();
      if (!next) return;
      const places = [...this.#entries.values()].filter(counted);
      if (places.length >= this.#options.limit) {
        const fresh = next.state.name === "waiting" && next.state.rank === "fresh";
        const victim =
          places.find((entry) => entry.state.name === "closing") ??
          (fresh ? places.find((entry) => stateOf(entry) === "failed") : undefined);
        if (!victim) return;
        this.#step(victim, { type: "evict" });
      }
      this.#step(next, { type: "admit" });
    }
  }

  /** Run #admit after the current step: a replica that settles missing or
   * failed may free a place for a waiting view. */
  #admitSoon() {
    if (this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      this.#admit();
    });
  }

  #step(entry: ViewReplicaEntry, event: ViewHoldEvent) {
    const result = viewHoldMachine.step(entry.state, event);
    if (result.rejected) return result;
    const before = entry.state;
    entry.state = result.state;
    if (entry.state.name === "waiting" && before.name !== "waiting") {
      entry.arrival = ++this.#arrivals;
      // What a view that gave its place up reads while it waits.
      entry.parked = stateOf(entry) === "failed" ? FAILED : MISSING;
    }
    for (const effect of result.effects) this.#run(entry, effect);
    this.#show(entry);
    if (entry.state.name === "closed" && this.#entries.get(entry.viewId) === entry) {
      entry.watch?.unsubscribe();
      this.#entries.delete(entry.viewId);
    }
    return result;
  }

  /**
   * What the view's holders read in its current state.
   */
  #show(entry: ViewReplicaEntry) {
    const { state } = entry;
    const next =
      state.name === "waiting"
        ? state.rank === "fresh"
          ? LIMIT
          : (entry.parked ?? MISSING)
        : (entry.view$ ?? CLOSED);
    if (entry.shown$.getValue() !== next) entry.shown$.next(next);
  }

  #run(entry: ViewReplicaEntry, effect: ViewHoldEffect) {
    switch (effect.type) {
      case "open":
        return this.#open(entry);
      case "demand":
        entry.stopDemand = entry.replica?.demand() ?? null;
        return;
      case "undemand":
        entry.stopDemand?.();
        entry.stopDemand = null;
        return;
      case "arm":
        entry.timer?.unsubscribe();
        entry.timer = timer(this.#options.closeDelay, this.#options.scheduler).subscribe(() => {
          entry.timer = null;
          this.#step(entry, { type: "closeTimer" });
          this.#admit();
        });
        return;
      case "disarm":
        entry.timer?.unsubscribe();
        entry.timer = null;
        return;
      case "shut":
      case "closeReplica":
        entry.replica?.close();
        return;
      case "retireReplica":
        entry.replica?.retire();
        return;
    }
    const unknownEffect = effect as { type?: unknown };
    throw new Error(`unknown effect ${unknownEffect.type}`);
  }

  /**
   * Make the view's replica on its first slot; a view that gave its place
   *  up keeps its closed replica.
   */
  #open(entry: ViewReplicaEntry) {
    const { pageId, viewDocumentId, find, linked, stored, scheduler, lookupTimeout } =
      this.#options;
    if (!entry.replica) {
      entry.replica = new HostDocReplica({
        find,
        linked,
        stored,
        scheduler,
        ...(lookupTimeout && { lookupTimeout }),
        derive: () => viewDocumentId(pageId, entry.viewId),
      });
      entry.view$ = viewStore(entry.viewId, entry.replica);
      // A replica that settles without its document may free its place.
      entry.watch = entry.replica.state$.state$.subscribe(({ name }) => {
        if ((name === "absent" || name === "failed") && this.#queue().length) this.#admitSoon();
      });
    }
    // Not linked: the `demand` effect that follows `open` asks, and the
    // replica reads this tab's stored copy if the Page is open from it.
    if (linked()) entry.replica.connected();
  }
}

/**
 * What a holder reads when no replica opens for it.
 */
const detached = (view$: ViewProjectionStream): ViewHoldHandle => ({ view$, release: () => {} });
