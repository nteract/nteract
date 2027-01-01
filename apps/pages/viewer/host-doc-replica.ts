// One host-written document on this replica, read-only: the interpreter for
// host-doc-open-machine.ts. The Page's sources document and each view
// document run one each. It finds the document discovery names, or the one
// its derived id names when something on the Page asks for it: on an
// admitted connection, or before one in this tab's stored bytes when the
// Page is open from them. A lookup the host answers "none" stays open and
// finds the document when the host creates it. One that fails is retried on
// a timer. The open document's current value is published as `doc$`, the only
// thing it exposes besides its state. Nothing here writes the document; the
// host refuses any change a browser sends for it. On retirement the replica
// drops the document from memory; its synced bytes stay in the tab's replica
// database, the same as the Page's and comments' synced bytes.
import { BehaviorSubject, asyncScheduler, timer } from "rxjs";
import { parseDocumentDescriptor } from "../model/document-types.ts";
import { Store } from "./store.ts";
import { discoveryEvent, hostDocOpenMachine } from "./host-doc-open-machine.ts";

export type SchedulerLike = import("rxjs").SchedulerLike;
export type Subscription = import("rxjs").Subscription;
export type HostDocOpenState = import("./host-doc-open-machine.ts").HostDocOpenState;
export type HostDocOpenEvent = import("./host-doc-open-machine.ts").HostDocOpenEvent;
export type HostDocOpenEffect = import("./host-doc-open-machine.ts").HostDocOpenEffect;
export type HostDocHandle = {
  documentId?: string;
  doc(): Record<string, unknown> | undefined;
  ackedDoc?(): Record<string, unknown> | undefined;
  hasUnackedLocalChanges?(): boolean;
  change?(callback: (doc: Record<string, unknown>) => void): Promise<void>;
  on(event: "change" | "acked", handler: () => void): void;
  off?(event: "change" | "acked", handler: () => void): void;
};
export type HostDocReplicaOptions = {
  find: (
    id: string,
    options: { signal: AbortSignal; onMissing: () => void },
  ) => Promise<HostDocHandle>;
  linked?: () => boolean;
  stored?: () => boolean;
  derive?: () => string | Promise<string>;
  scheduler?: SchedulerLike;
  lookupTimeout?: number;
  onAckedChange?: () => void;
};

/** How long the host may take to answer a lookup before it counts as
 * failed. */
export const LOOKUP_TIMEOUT_MS = 15_000;

export class HostDocReplica {
  /** The machine's state (host-doc-open-machine.ts). */
  state$ = new Store(hostDocOpenMachine.initial);

  #doc: BehaviorSubject<Record<string, unknown> | undefined> = new BehaviorSubject(
    undefined as Record<string, unknown> | undefined,
  );
  /** The open document's current value, or undefined while none is open.
   * Emits synchronously on subscribe. */
  doc$ = this.#doc.asObservable();

  #ackedDoc: BehaviorSubject<Record<string, unknown> | undefined> = new BehaviorSubject(
    undefined as Record<string, unknown> | undefined,
  );
  #ackedDoc$ = this.#ackedDoc.asObservable();

  #handle: HostDocHandle | undefined;

  #found: HostDocHandle | undefined;

  #onChange: (() => void) | undefined;

  #onAcked: (() => void) | undefined;

  #onAckedChange: (() => void) | undefined;

  #readyWaiters: Array<(ready: boolean) => void> = [];

  #lookup: AbortController | undefined;
  /** The running lookup's timeout; a cancelled lookup's goes with it. */
  #deadline: Subscription | undefined;

  #timer: Subscription | undefined;

  #find: HostDocReplicaOptions["find"];

  #derive: (() => string | Promise<string>) | undefined;

  #derived: Promise<string> | undefined;

  #scheduler: SchedulerLike;

  #lookupTimeout: number;

  #linked: () => boolean;

  #stored: () => boolean;
  /** How many things on the Page ask for the document now (demand()). */
  #demand = 0;
  /** Advances on retire, close and halt, so a derivation that settles
   * after any of them steps nothing. */
  #epoch = 0;

  /**
   * `find(id, { signal, onMissing })` looks a document up in the replica's
   * repo (sync/client.ts `find`): it calls `onMissing` when the host answers
   * it holds none, and stays pending until the host creates it.
   * `derive()` resolves with the document's derived id; without it the
   * replica opens only what discovery names.
   * `linked()` says whether lookups may run now (a connection is admitted
   * and the Page is shown); an ask while it is false waits for the next
   * connection.
   * `stored()` says whether the Page is open from this tab's stored copy and
   * shown. While it is true and `linked()` is false, an ask reads the
   * document from this tab's stored bytes, once (host-doc-open-machine.ts
   * `stored`). Nothing reads storage until something asks.
   * `scheduler` runs the retry and lookup timers.
   */
  constructor({
    find,
    linked = () => true,
    stored = () => false,
    derive,
    scheduler = asyncScheduler,
    lookupTimeout = LOOKUP_TIMEOUT_MS,
    onAckedChange,
  }: HostDocReplicaOptions) {
    this.#find = find;
    this.#linked = linked;
    this.#stored = stored;
    this.#derive = derive;
    this.#scheduler = scheduler;
    this.#lookupTimeout = lookupTimeout;
    this.#onAckedChange = onAckedChange;
  }

  /** Host-confirmed projection of the open document, excluding unacked local edits. */
  get ackedDoc$() {
    return this.#ackedDoc$;
  }

  /** The open document's value, or undefined. */
  get doc() {
    return this.#doc.getValue();
  }

  /** The open document's host-confirmed value, or undefined. */
  get ackedDoc() {
    return this.#ackedDoc.getValue();
  }

  /** Document ID of the currently open handle, if any. */
  documentId(): string | undefined {
    const state = this.state$.snapshot();
    if ("id" in state && typeof state.id === "string") return state.id;
    return this.#handle?.documentId;
  }

  isReady(): boolean {
    return this.#handle !== undefined;
  }

  hasUnacked(): boolean {
    return Boolean(this.#handle?.hasUnackedLocalChanges?.());
  }

  /** Mutate this replica synchronously via its underlying `ClientHandle`.
   * Returns `null` when the handle is not open yet. */
  change(callback: (doc: Record<string, unknown>) => void): Promise<void> | null {
    if (!this.#handle?.change) return null;
    const settled = this.#handle.change(callback);
    this.#onAckedChange?.();
    return settled;
  }

  /** Wait until this replica installs an open handle (`true`) or stops (`false`). */
  whenReady(signal?: AbortSignal): Promise<boolean> {
    if (this.#handle !== undefined) return Promise.resolve(true);
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const finish = (ready: boolean) => {
        const idx = this.#readyWaiters.indexOf(finish);
        if (idx >= 0) this.#readyWaiters.splice(idx, 1);
        signal?.removeEventListener("abort", onAbort);
        resolve(ready);
      };
      const onAbort = () => finish(false);
      this.#readyWaiters.push(finish);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  #resolveWaiters(ready: boolean) {
    if (!this.#readyWaiters.length) return;
    for (const waiter of this.#readyWaiters.splice(0)) waiter(ready);
  }

  #emitAckedDoc() {
    const handle = this.#handle;
    const next = handle ? (handle.ackedDoc ? handle.ackedDoc() : handle.doc()) : undefined;
    if (next !== this.#ackedDoc.getValue()) this.#ackedDoc.next(next);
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

  /** A connection was admitted, and this document is found by its derived
   * id: a view document, which discovery doesn't list. */
  connected() {
    this.#withId((id) => ({ type: "discovered", answer: "named", id }));
  }

  /** Something on the Page asks for the document. On a connection, one that
   * is absent and that nothing waits for is looked up. Before one, a fresh
   * closed replica reads this tab's stored copy once, when the Page is open
   * from it. A replica in any other state answers at once, without deriving
   * anything. */
  want() {
    const state = this.state$.snapshot();
    if (state.name === "absent" && state.attempt === undefined && this.#linked())
      return this.#withId((id) => ({ type: "wanted", id }));
    if (state.name !== "closed" || state.checked || this.#linked() || !this.#stored()) return;
    // The derivation settles later: a connection admitted meanwhile looks
    // the document up on it instead.
    this.#withId((id) => (this.#linked() || !this.#stored() ? undefined : { type: "stored", id }));
  }

  /**
   * Something on the Page keeps asking for the document until it calls the
   *  function this returns: it asks now (want()), and again on each
   *  connection whose discovery names none.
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
   * (view-store.ts), and an absent replica stops waiting with its answer
   * kept. A derivation still settling steps nothing. A replica that holds
   * its document keeps it, and one the host answered keeps that answer. No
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
        this.#timer?.unsubscribe();
        this.#timer = timer(effect.delay, this.#scheduler).subscribe(() => {
          this.#timer = undefined;
          this.step({ type: "timer", attempt: effect.attempt });
        });
        return;
      case "clearTimer":
        this.#timer?.unsubscribe();
        this.#timer = undefined;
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
   * One lookup. Its result reaches the machine only through events that
   *  name its attempt, so a cancelled one is ignored there. The timeout
   *  covers the host's first answer; a lookup waiting for the document to
   *  be created has none.
   */
  #start({ attempt, id }: { attempt: number; id: string }) {
    this.#lookup?.abort();
    const lookup = new AbortController();
    this.#lookup = lookup;
    this.#deadline?.unsubscribe();
    const deadline = timer(this.#lookupTimeout, this.#scheduler).subscribe(() =>
      lookup.abort(Object.assign(Error("The lookup timed out"), { name: "TimeoutError" })),
    );
    this.#deadline = deadline;

    const answered = () => {
      deadline.unsubscribe();
      if (this.#deadline === deadline) this.#deadline = undefined;
    };
    const settle = (event: HostDocOpenEvent) => {
      answered();
      if (this.#lookup === lookup) this.#lookup = undefined;
      const reason = lookup.signal.reason as { name?: unknown } | null | undefined;
      if (lookup.signal.aborted && reason?.name !== "TimeoutError") return;
      this.step(event);
    };
    const onMissing = () => {
      if (lookup.signal.aborted) return;
      answered();
      this.step({ type: "missing", attempt });
    };
    // A `find` that throws fails the lookup, as one that rejects does.
    new Promise<HostDocHandle>((resolve) =>
      resolve(this.#find(id, { signal: lookup.signal, onMissing })),
    ).then(
      (handle) => {
        if (lookup.signal.aborted) return settle({ type: "lookupFailed", attempt });
        this.#found = handle;
        settle({ type: "opened", attempt });
        if (this.#found === handle) this.#found = undefined;
      },
      () => settle({ type: "lookupFailed", attempt }),
    );
  }

  #install() {
    const handle = this.#found;
    this.#found = undefined;
    this.#uninstall();
    if (!handle) return;
    this.#handle = handle;
    this.#onChange = () => {
      if (this.#handle === handle) {
        this.#doc.next(handle.doc());
        this.#emitAckedDoc();
      }
    };
    this.#onAcked = () => {
      if (this.#handle === handle) {
        this.#emitAckedDoc();
        this.#onAckedChange?.();
      }
    };
    handle.on("change", this.#onChange);
    handle.on("acked", this.#onAcked);
    this.#doc.next(handle.doc());
    this.#emitAckedDoc();
    this.#resolveWaiters(true);
  }

  #uninstall() {
    if (this.#handle && this.#onChange) this.#handle.off?.("change", this.#onChange);
    if (this.#handle && this.#onAcked) this.#handle.off?.("acked", this.#onAcked);
    this.#handle = this.#onChange = this.#onAcked = undefined;
    if (this.#doc.getValue() !== undefined) this.#doc.next(undefined);
    if (this.#ackedDoc.getValue() !== undefined) this.#ackedDoc.next(undefined);
    const stateName = this.state$.snapshot().name;
    if (stateName === "closed" || stateName === "retired") this.#resolveWaiters(false);
  }
}
