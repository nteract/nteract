import * as A from "@automerge/automerge";
import { cbor } from "../shared/cbor.ts";
import { ADMISSION_OUTCOMES } from "../shared/admission.ts";
import { concat, DocStore } from "./doc-store.ts";
import { COMPACTION_READY, compactionStep } from "./compaction-machine.ts";
import { RECEIVE_LIMITS, RECEIVE_OPEN, receiveStep } from "./receive-queue.ts";

// The Page host's side of plain Automerge sync. Each connection arrives
// authenticated, with { principal, role, senderId, sessionId, expiresAt }.
// Per document the host keeps one live Automerge doc and one sync state per
// connection. A sync message runs in the document's serialized queue:
//
//   1. policy.denied (lease, revocation) on every frame and every delivery
//   2. role gate: a connection that can't write has its changes stripped,
//      and the rest of the message stands
//   3. preview: the message's changes on a clone of the live doc; refuse
//      missing dependencies; take the changes that are new
//   4. actor claims: each new change's actor is unclaimed or claimed by this
//      principal. New claims are reserved before anything awaits, so two
//      documents can't claim one actor for two principals
//   5. policy.admit (the Worker asks the document's type module: the block
//      shape of the Page document, the comment rules of the comments
//      document; worker/document-modules.ts)
//   6. persist: chunk, new claims and manifest in one saveMany
//   7. adopt the preview, reply (the ack), fan out to the other connections
//   8. compact when the chunks outgrow the snapshot. The frame is already
//      stored and acked, so a compaction failure is reported, not refused,
//      and later writes back off (compaction-machine.ts)
//
// A refusal leaves the live doc and every sync state untouched. Changes the
// host already holds are filtered in step 3, so re-sending accepted history is
// a no-op whoever sends it. A `trusted` connection is the host's own Repo:
// it skips the role gate, claims, policy.admit and the receive limits, and is
// never closed.
//
// A sync frame for a document the connection can't read here, whether or not
// the document exists, is answered `has: false`, and the host remembers that
// the connection asked (`awaited`). When a document of that id is registered
// and the connection may read it, the connection joins it as if it had asked
// then, so the first commit reaches it by fan-out. One answer covers both
// cases: a reader never learns that a document it can't read exists. A
// connection that asks for more than `maxAwaited` documents awaits every one
// (AWAITS_ANY), and ignores what it has no use for.
//
// Each browser connection has a receive queue bound (receive-queue.ts) and
// an ephemeral payload cap; going over either refuses the frame and closes the
// socket. Every preview the host doesn't adopt is freed, and so is the live
// doc an adopted preview replaces, unless it was handed to a reader.

export type ByteStore = import("./doc-store.ts").ByteStore;
export type ByteStoreEntry = import("./doc-store.ts").ByteStoreEntry;
export type CompactionState = import("./compaction-machine.ts").CompactionState;
export type ReceiveLimits = import("./receive-queue.ts").ReceiveLimits;
export type ReceiveState = import("./receive-queue.ts").ReceiveState;
export type ReceiveEvent = import("./receive-queue.ts").ReceiveEvent;
export type WireFrame = import("./wire.ts").WireFrame;
export type StateWireFrame = import("./wire.ts").StateWireFrame;
export type SyncWireFrame = import("./wire.ts").SyncWireFrame;
export type EphemeralWireFrame = import("./wire.ts").EphemeralWireFrame;
export type EphemeralEnvelope = import("./wire.ts").EphemeralEnvelope;
export type FrameEndpoint = import("./wire.ts").FrameEndpoint;
export type WireTransport = import("./wire.ts").WireTransport;

export type HostAutomergeDoc = A.Doc<Record<string, unknown>>;
export type HostLimits = ReceiveLimits & { maxEphemeralBytes: number; maxAwaited: number };
export type RefusalClose = { code: number; reason: string };
export type TrustedOrigin = "mutate" | "replay" | "retry" | "bridge";

export type TrustedContext = {
  fenceExempt?: boolean;
  admitted?: boolean;
  [key: string]: unknown;
};

export type SyncHostPersistError = Error & {
  code?: string;
  queued?: boolean;
  changes?: Uint8Array[];
};

export type ActorClaim =
  | {
      host: true;
      firstSeen: number;
      principal?: undefined;
      displayName?: undefined;
      driver?: undefined;
      senderId?: undefined;
    }
  | {
      host?: undefined;
      principal?: string | undefined;
      displayName?: string | undefined;
      driver?: string | undefined;
      senderId?: string | undefined;
      firstSeen: number;
    };

export type ActorPrincipalLookup = (actor: string) => string | undefined;

export type HostConnectionIdentity = {
  principal?: string;
  role?: string;
  senderId?: string;
  sessionId?: string;
  displayName?: string;
  driver?: string;
  expiresAt?: number;
  features?: readonly string[];
  formats?: readonly unknown[];
  trusted?: boolean;
  context?: TrustedContext;
  origin?: TrustedOrigin;
  /**
   * `false`: no ephemeral frame reaches this connection, neither a host
   * message (`broadcast`) nor another connection's relayed frame. Whether
   * its own ephemeral frames are dropped is the policy's `ephemeral` hook.
   * Unset, it takes part like any reader.
   */
  ephemeral?: boolean;
  /**
   * `false`: this connection's build does not speak `t: "state"` frames, so
   * `broadcastState` skips it. Unset or `true` delivers state frames.
   */
  stateFrames?: boolean;
  [key: string]: unknown;
};

export type HostConnection = HostConnectionIdentity & {
  transport: WireTransport;
  closed: boolean;
  receive: ReceiveState;
  /** Documents it asked for that it couldn't read here, or AWAITS_ANY:
   * SyncHost.register joins it to one it may read once that is served. */
  awaited: Set<string>;
};

export type InternalTrustedActor = {
  trusted: true;
  context: TrustedContext;
  origin: TrustedOrigin;
  principal?: string;
  closed?: false;
};

export type AdmissionActor = HostConnection | InternalTrustedActor;

export type DurabilityState =
  | Readonly<{ status: "durable" }>
  | {
      status: "failed";
      error: SyncHostPersistError;
      heads: string[];
      contexts: Record<string, TrustedContext>;
      pending: Uint8Array[];
    };

export type DurabilityEvent =
  | {
      type: "failed";
      error: SyncHostPersistError;
      heads: string[];
      changes: Uint8Array[];
      context: TrustedContext;
    }
  | { type: "repaired" }
  | { type: "refused" };

export type HostDocument = {
  id: string;
  kind: string;
  live: HostAutomergeDoc | null;
  loading: Promise<HostAutomergeDoc> | null;
  reloadNeeded: boolean;
  conns: Map<HostConnection, A.SyncState>;
  queue: Promise<unknown>;
  durability: DurabilityState;
  publishedHeads: string[] | null;
  compaction: CompactionState;
};

export type SyncRoundMetrics = {
  ms: number;
  waitMs: number;
  changes: number;
  bytes: number;
};

export type SyncRoundAccumulator = {
  changes: number;
  bytes: number;
};

export type SyncHostPolicy = {
  denied(conn: HostConnection, now: number): Refusal | null;
  canRead(conn: HostConnection, doc: HostDocument): boolean;
  canWrite(conn: HostConnection, doc: HostDocument): boolean;
  admit(
    conn: HostConnection,
    doc: HostDocument,
    live: HostAutomergeDoc,
    fresh: Uint8Array[],
    preview: HostAutomergeDoc,
    actorPrincipal: ActorPrincipalLookup,
  ): HostAutomergeDoc | Promise<HostAutomergeDoc>;
  admitTrusted(
    doc: HostDocument,
    live: HostAutomergeDoc,
    fresh: Uint8Array[],
    preview: HostAutomergeDoc,
    context: TrustedContext,
    conn: AdmissionActor,
    origin: TrustedOrigin,
  ): HostAutomergeDoc | Promise<HostAutomergeDoc>;
  admitted(
    conn: AdmissionActor,
    doc: HostDocument,
    fresh: Uint8Array[],
    claims: Map<string, ActorClaim>,
  ): void;
  joined(conn: HostConnection, doc: HostDocument): void;
  awaited(conn: HostConnection, id: string): void;
  refused(conn: HostConnection, doc: HostDocument, error: Refusal): void;
  synced(conn: HostConnection, doc: HostDocument, round: SyncRoundMetrics): void;
  compactionFailed(doc: HostDocument, error: unknown, attempt: { failures: number }): void;
  released(conn: HostConnection): void;
  ephemeral?: (conn: HostConnection, doc: HostDocument, envelope: EphemeralEnvelope) => boolean;
  state?: (conn: HostConnection, doc: HostDocument, frame: StateWireFrame) => void;
};

export type HostEventMap = {
  change: { id: string; patches: A.Patch[]; heads: string[]; beforeHeads: string[] };
  "heads-changed": { id: string; heads: string[] };
  ephemeral: { id: string; senderId: string; message: EphemeralEnvelope };
};

export type SyncHostOptions = {
  bytes: ByteStore;
  policy?: Partial<SyncHostPolicy>;
  hostId?: string;
  now?: () => number;
  limits?: Partial<HostLimits>;
};

/**
 * Receive bounds per browser connection.
 */
export const HOST_LIMITS: Readonly<HostLimits> = Object.freeze({
  ...RECEIVE_LIMITS,
  // Presence (a selection) is a few hundred bytes; the host fans each
  // message out to every reader.
  maxEphemeralBytes: 64 * 1024,
  // A reader usually waits for one or two documents. Past this many ids it
  // waits for any (AWAITS_ANY).
  maxAwaited: 64,
});

/**
 * A refused frame. `fatal` closes the connection, with `close` as the WebSocket
 * code and reason when given (default 4400 `request_rejected`).
 */
export class Refusal extends Error {
  declare code;
  declare fatal;
  declare close;

  constructor(
    code: string,
    message: string,
    { fatal = false, close }: { fatal?: boolean; close?: RefusalClose } = {},
  ) {
    super(message);
    this.code = code;
    this.fatal = fatal;
    this.close = close;
  }
}

/** In a connection's `awaited`, in place of ids: it asked for more documents
 * than the host remembers one by one, so it is joined to every new one it may
 * read. A host serves few documents, so this costs less than the ids. No
 * document has this id (wire.ts names them in hex). */
export const AWAITS_ANY = "*";

const ACTOR_PREFIX = "actor/";

const WRITE_ROLES: Record<string, readonly string[]> = {
  page: ["owner", "editor"],
  comments: ["owner", "editor", "commenter"],
};

const READ_ROLES: readonly string[] = ["owner", "editor", "commenter", "viewer"];

const DURABLE: Readonly<{ status: "durable" }> = Object.freeze({ status: "durable" });

function durabilityStep(state: DurabilityState, event: DurabilityEvent): DurabilityState {
  if (event.type === "failed") {
    const prevHeads = state.status === "failed" ? state.heads : [];
    const prevContexts = state.status === "failed" ? state.contexts : {};
    const prevPending = state.status === "failed" ? state.pending : [];
    return {
      status: "failed",
      error: event.error,
      heads: [...new Set([...prevHeads, ...event.heads])],
      contexts: {
        ...prevContexts,
        ...Object.fromEntries(
          event.changes.map((bytes) => [A.decodeChange(bytes).hash, event.context]),
        ),
      },
      pending: [
        ...new Map(
          [...prevPending, ...event.changes].map((bytes) => [A.decodeChange(bytes).hash, bytes]),
        ).values(),
      ],
    };
  }
  // A terminal refusal retires the pending closure, including dependent bytes.
  if (event.type === "repaired" || event.type === "refused") return DURABLE;
  return state;
}

/**
 * Lease expiry and role checks; the worker supplies its own policy.
 */
export const defaultPolicy: SyncHostPolicy = {
  denied(conn, now) {
    if (conn.expiresAt !== undefined && conn.expiresAt <= now)
      return new Refusal("expired", "The connection's lease has expired", {
        fatal: true,
      });
    return null;
  },
  canRead: (conn) => typeof conn.role === "string" && READ_ROLES.includes(conn.role),
  canWrite: (conn, doc) =>
    typeof conn.role === "string" && (WRITE_ROLES[doc.kind]?.includes(conn.role) ?? false),
  /** Returns `preview`, or a replacement on its own handle (the host frees
   * whichever it doesn't adopt). */
  admit: (_conn, _doc, _live, _fresh, preview) => preview,
  /** Trusted write fences and schema/history limits, before persistence.
   * Arguments: (doc, live, fresh, preview, context, conn, origin).
   * origin is mutate, replay, retry, or bridge (test/benchmark transports).
   * Already-admitted pending bytes bypass this hook on retry. */
  admitTrusted: (_doc, _live, _fresh, preview) => preview,
  /** After persist: `fresh` changes and the actor `claims` made for them. */
  admitted() {},
  /** A connection's first frame for `doc`; from now on it receives fan-out. */
  joined() {},
  /** A connection asked for document `id`, which it can't read here now. It
   * is joined to the document if the host comes to serve it. AWAITS_ANY is
   * reported once, when the connection passes the bound. Pass every id
   * reported to `rejoin` to restore the waits. */
  awaited() {},
  refused() {},
  /** A frame whose changes were stored and acked: `ms` from its arrival to
   * the ack, `waitMs` of that in the document's queue. */
  synced() {},
  /** A compaction attempt after an ack failed (`{ failures }` in a row); the
   * frame's history is already stored. */
  compactionFailed() {},
  /** A closed browser connection has nothing left running: no later
   * refusal or round will be reported for it. */
  released() {},
};

export class SyncHost {
  declare store;
  declare policy: SyncHostPolicy;
  declare hostId;
  declare now;
  declare limits: HostLimits;

  #bytes: ByteStore;

  #actors: Map<string, ActorClaim> = new Map();

  #reserved: Map<string, string | undefined> = new Map();

  #docs: Map<string, HostDocument> = new Map();

  #conns: Set<HostConnection> = new Set();

  #listeners: Map<keyof HostEventMap, Set<(payload: unknown) => void>> = new Map();

  #borrowed: WeakSet<object> = new WeakSet();

  hostActorPrefix: string | undefined;
  stats = {
    admitted: 0,
    refused: 0,
    stripped: 0,
    compactions: 0,
    compactionFailures: 0,
    freed: 0,
  };

  constructor({
    bytes,
    policy = {},
    hostId = "pages-host",
    now = () => Date.now(),
    limits = {},
  }: SyncHostOptions) {
    this.#bytes = bytes;
    this.store = new DocStore(bytes);

    this.policy = { ...defaultPolicy, ...policy };
    this.hostId = hostId;
    this.now = now;

    this.limits = { ...HOST_LIMITS, ...limits };
  }

  /**
   * Read stored actor claims. Call once before accepting connections.
   */
  async load(): Promise<this> {
    for (const key of await this.#bytes.list(ACTOR_PREFIX)) {
      const bytes = await this.#bytes.load(key);
      if (bytes) this.#actors.set(key.slice(ACTOR_PREFIX.length), cbor.decode(bytes) as ActorClaim);
    }
    return this;
  }

  /**
   * Declare a document this host serves. Its live doc loads on first use.
   *  One id is one document of one kind: declaring a served id under another
   *  kind (a derived id that equals the Page's own, say) is refused, so no
   *  document is ever written under two kinds' rules.
   */
  register(id: string, kind: string = "page"): HostDocument {
    let doc = this.#docs.get(id);
    if (doc && doc.kind !== kind)
      throw Object.assign(
        Error(`This Page already serves that document as ${doc.kind}, not ${kind}`),
        { status: 409, code: "document_conflict" },
      );
    if (!doc) {
      doc = {
        id,
        kind,
        live: null,
        loading: null,
        reloadNeeded: false,
        conns: new Map(),
        queue: Promise.resolve(),
        durability: DURABLE,
        publishedHeads: null,
        compaction: COMPACTION_READY,
      };
      this.#docs.set(id, doc);
      for (const conn of this.#conns)
        if ((conn.awaited.has(id) || conn.awaited.has(AWAITS_ANY)) && this.#readable(conn, doc)) {
          conn.awaited.delete(id);
          this.#join(conn, doc);
        }
    }
    return doc;
  }

  /**
   * Host-created history (a new Page or comments genesis) as the first snapshot.
   */
  async seed(id: string, kind: string, automergeDoc: HostAutomergeDoc): Promise<HostDocument> {
    const doc = this.register(id, kind);
    await this.#run(doc, async () => {
      const live = await this.#live(doc);
      const next = A.merge(A.clone(live), automergeDoc);
      if (!A.getChangesSince(next, A.getHeads(live)).length) return this.#free(next);
      try {
        await this.store.compact(id, A.save(next), A.getHeads(next));
      } catch (error) {
        this.#free(next);
        throw error;
      }
      doc.live = next;
      this.#repair(doc, next);
      this.#committed(doc);
      this.#free(live);
    });
    return doc;
  }

  /**
   * Borrow the committed root synchronously; null until document(id) loads it.
   *  Readers must not mutate or free it. Clone before changing it.
   */
  doc(id: string): HostAutomergeDoc | null {
    return this.#borrow(this.#docs.get(id)?.live ?? null);
  }

  /**
   * The borrowed live document, loading it from storage if needed.
   */
  async document(id: string): Promise<HostAutomergeDoc | null> {
    const doc = this.#docs.get(id);
    return doc ? this.#borrow(await this.#live(doc)) : null;
  }

  on<K extends keyof HostEventMap>(event: K, listener: (payload: HostEventMap[K]) => void): this {
    let set = this.#listeners.get(event);
    if (!set) {
      set = new Set();
      this.#listeners.set(event, set);
    }
    set.add(listener as (payload: unknown) => void);
    return this;
  }

  off<K extends keyof HostEventMap>(event: K, listener: (payload: HostEventMap[K]) => void): this {
    this.#listeners.get(event)?.delete(listener as (payload: unknown) => void);
    return this;
  }

  /**
   * Trusted host edits pass admitTrusted and share admission and storage.
   *  fn is synchronous. Actors must belong to the configured host namespace.
   *  An append rejection with error.queued=true retains this call's exact
   *  changes: do not re-run fn; await durable(id) to confirm it. A prerequisite
   *  retry failure has code pending_retry_failed and queued=false: this call
   *  did not run, so retry it after storage recovers.
   */
  mutate(
    id: string,
    fn: A.ChangeFn<Record<string, unknown>>,
    { actor }: { actor?: string } = {},
  ): Promise<{ heads: string[]; changes: Uint8Array[] }> {
    if (!this.hostActorPrefix) throw new Error("mutate requires hostActorPrefix");
    actor ??=
      this.hostActorPrefix +
      Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("");
    if (typeof actor !== "string" || !actor.startsWith(this.hostActorPrefix))
      throw new Error("Mutation actor must belong to hostActorPrefix");
    return this.#mutate(id, (clone) => A.change(clone, fn), { actor });
  }

  /**
   * Replay exact recorded bytes, including a dependency-reversed closure.
   *  The queued/pending_retry_failed error contract is the same as mutate.
   */
  applyChanges(
    id: string,
    changes: ReadonlyArray<Uint8Array>,
    { fenceExempt = false }: { fenceExempt?: boolean } = {},
  ): Promise<{ heads: string[]; changes: Uint8Array[] }> {
    // Own the queued input; callers may reuse their journal buffers meanwhile.
    const bytes = concat(changes);
    return this.#mutate(
      id,
      (clone) => A.loadIncremental(clone, bytes),
      undefined,
      {
        fenceExempt: fenceExempt === true,
      },
      "replay",
    );
  }

  #mutate(
    id: string,
    build: (clone: HostAutomergeDoc) => HostAutomergeDoc,
    options: A.InitOptions<Record<string, unknown>> | undefined,
    context: TrustedContext = {},
    origin: TrustedOrigin = "mutate",
  ): Promise<{ heads: string[]; changes: Uint8Array[] }> {
    const doc = this.#docs.get(id);
    if (!doc) return Promise.reject(new Error(`Unknown document ${id}`));
    return this.#run(doc, async () => {
      try {
        await this.#retryPending(doc);
      } catch (cause) {
        if (
          cause instanceof Error &&
          (cause as SyncHostPersistError).code === "pending_retry_refused"
        )
          throw cause;

        const error: SyncHostPersistError = new Error(
          "Earlier pending changes could not be persisted; retry this call",
          {
            cause,
          },
        );
        error.code = "pending_retry_failed";
        error.queued = false;
        throw error;
      }
      const live = await this.#live(doc);
      const clone = A.clone(live, options);
      let preview = clone;

      let next: HostAutomergeDoc | null | undefined;
      try {
        preview = build(clone);
        next = await this.#admitPreview({ trusted: true, context, origin }, doc, live, preview, {
          changes: 0,
          bytes: 0,
        });
        if (!next) return { heads: A.getHeads(live), changes: [] };
        const changes = A.getChangesSince(next, A.getHeads(live));
        const heads = A.getHeads(next);
        doc.live = next;
        this.#committed(doc);
        this.#free(live);
        await this.#compact(doc);
        return { heads, changes };
      } finally {
        if (next !== preview) this.#free(preview);
      }
    });
  }

  /**
   * Fence earlier work and retry pending trusted bytes. Failures clear only
   *  when their exact heads are contained in stored-and-adopted history.
   */
  durable(id: string): Promise<void> {
    const doc = this.#docs.get(id);
    if (!doc) return Promise.reject(new Error(`Unknown document ${id}`));
    return this.#run(doc, async () => {
      await this.#retryPending(doc);
      this.#repair(doc, await this.#live(doc));
      if (doc.durability.status === "failed") throw doc.durability.error;
    });
  }

  /**
   * Resolves once the work queued for `id` so far has run: every frame
   *  handed over before the call is applied or refused, and its `change`
   *  listeners have run. Never rejects; an unknown `id` resolves at once.
   */
  async settled(id: string): Promise<void> {
    await this.#docs.get(id)?.queue;
  }

  /**
   * Heads of the last durable commit (what /api/saved reports).
   */
  async durableHeads(id: string): Promise<string[]> {
    const doc = this.#docs.get(id);
    if (!doc) return [];
    await doc.queue;
    return (await this.store.open(id))?.heads ?? [];
  }

  /**
   * Unregister before draining, so arriving frames cannot resurrect removed history.
   */
  async remove(id: string): Promise<void> {
    const doc = this.#docs.get(id);
    if (doc) {
      this.#docs.delete(id);
      await doc.queue;
      await doc.loading;
      if (doc.live) this.#free(doc.live);
    }
    await this.store.remove(id);
  }

  /**
   * Close transports and drain admitted work without removing durable history.
   */
  async close(): Promise<void> {
    await Promise.all(
      [...this.#conns].map(
        (conn) =>
          new Promise((resolve) => {
            conn.transport.onClose(resolve);
            conn.transport.close(1001, "Going away");
          }),
      ),
    );
    for (const doc of this.#docs.values()) {
      await doc.queue;
      await doc.loading;
      if (doc.live) this.#free(doc.live);
    }
    this.#docs.clear();
    this.#listeners.clear();
  }

  actor(actor: string): ActorClaim | undefined {
    return this.#actors.get(actor);
  }

  actors(): Map<string, ActorClaim> {
    return new Map(this.#actors);
  }

  connections(): HostConnection[] {
    return [...this.#conns];
  }

  accept<T extends HostConnectionIdentity = HostConnectionIdentity>(
    transport: WireTransport,
    identity: T,
  ): T & Pick<HostConnection, "transport" | "closed" | "receive" | "awaited"> {
    const conn: T & Pick<HostConnection, "transport" | "closed" | "receive" | "awaited"> = {
      transport,
      ...identity,
      closed: false,
      receive: RECEIVE_OPEN,
      awaited: new Set(),
    };
    this.#conns.add(conn);
    transport.onMessage((frame) => this.#onFrame(conn, frame));
    transport.onClose(() => {
      conn.closed = true;
      this.#receive(conn, { type: "close" });
      this.#conns.delete(conn);
      for (const doc of this.#docs.values()) doc.conns.delete(conn);
    });
    return conn;
  }

  /**
   * Re-attach a rehydrated hibernated connection to documents it had joined
   *  or awaited before Durable Object eviction, with fresh Automerge sync
   *  state. When a document is already loaded (e.g. after boot journal
   *  replay), kick off a sync round immediately so idle tabs do not miss
   *  recovered edits. One this host doesn't serve is awaited.
   */
  rejoin(conn: HostConnection, docIds: Iterable<string>) {
    for (const id of docIds) {
      const doc = this.#docs.get(id);
      if (!doc || !this.#readable(conn, doc)) {
        this.#remember(conn, id);
        continue;
      }
      if (doc.conns.has(conn)) continue;
      const state = A.initSyncState();
      doc.conns.set(conn, state);
      if (doc.live && this.#deliverable(conn, doc)) {
        const [next, m] = A.generateSyncMessage(doc.live, state);
        doc.conns.set(conn, next);
        if (m)
          conn.transport.send({
            t: "sync",
            doc: doc.id,
            m,
            heads: A.getHeads(doc.live),
            has: true,
          });
      }
    }
  }

  /**
   * Close every connection the predicate selects with an application code.
   */
  disconnect(
    predicate: (conn: HostConnection) => boolean,
    code: number = 4409,
    reason: string = "access_changed",
  ) {
    for (const conn of Array.from(this.#conns))
      if (!conn.trusted && predicate(conn)) conn.transport.close(code, reason);
  }

  /**
   * Send a host message to every reader of `id` (or one connection) that
   * takes ephemeral frames.
   */
  broadcast(
    id: string,
    envelope: EphemeralEnvelope,
    { to, sender }: { to?: HostConnection; sender?: FrameEndpoint } = {},
  ) {
    const doc = this.#docs.get(id);
    if (!doc) return;
    for (const conn of to ? [to] : doc.conns.keys())
      if (conn.ephemeral !== false && this.#deliverable(conn, doc))
        conn.transport.send({
          t: "eph",
          doc: id,
          e: envelope,
          sender: sender ?? { kind: "pages-host", id: this.hostId },
        });
  }

  /**
   * Send a plain view-state snapshot, delta, ack, or error frame to every
   * joined reader of `id` (or one connection `to`) whose build speaks
   * `t: "state"` frames. When `ackTo` and `r` are given, only `ackTo` receives
   * `r` so the writer correlates its ack while other peers receive a fan-out.
   */
  broadcastState(
    id: string,
    payload: Omit<StateWireFrame, "t" | "doc" | "r">,
    { to, ackTo, r }: { to?: HostConnection; ackTo?: HostConnection; r?: number } = {},
  ) {
    const doc = this.#docs.get(id);
    if (!doc) return;
    const recipients = to ? [to] : new Set<HostConnection>(doc.conns.keys());
    if (!to && ackTo) (recipients as Set<HostConnection>).add(ackTo);
    for (const conn of recipients) {
      if (conn.closed || conn.stateFrames === false || !this.#deliverable(conn, doc)) continue;
      const frame: StateWireFrame = {
        t: "state",
        doc: id,
        ...payload,
        ...(r !== undefined && (to === conn || ackTo === conn) ? { r } : {}),
      };
      conn.transport.send(frame);
    }
  }

  #onFrame(conn: HostConnection, frame: WireFrame) {
    const doc = this.#docs.get(frame.doc);
    if (!doc || !this.#readable(conn, doc)) {
      if (frame.t === "sync") this.#await(conn, frame.doc);
      if (frame.t === "state") return;
      conn.transport.send({
        t: "sync",
        doc: frame.doc,
        m: null,
        r: "r" in frame ? frame.r : undefined,
        heads: [],
        has: false,
      });
      return;
    }
    const denied = !conn.trusted && this.policy.denied(conn, this.now());
    if (denied) return this.#refuse(conn, doc, frame, denied);
    if (frame.t === "eph") return this.#ephemeral(conn, doc, frame);
    if (frame.t === "state") {
      this.policy.state?.(conn, doc, frame);
      return;
    }
    if (frame.t !== "sync") return;
    const received = this.now();
    if (conn.trusted) {
      this.#run(doc, () => this.#sync(conn, doc, frame, received)).catch((error) =>
        this.#refuse(conn, doc, frame, error),
      );
      return;
    }
    const bytes = frame.m?.byteLength ?? 0;
    const arrived = receiveStep(conn.receive, { type: "arrive", bytes }, this.limits);
    conn.receive = arrived.state;
    if (arrived.effect === "refuse")
      return this.#refuse(
        conn,
        doc,
        frame,
        new Refusal("receive_queue_full", "Too many sync frames are waiting on this connection", {
          fatal: true,
          close: {
            code: ADMISSION_OUTCOMES.temporarily_unavailable.close,
            reason: "temporarily_unavailable",
          },
        }),
      );
    if (arrived.effect !== "admit") return;
    const settle = () => this.#receive(conn, { type: "settle", bytes });
    // Refuse before settling: a closed connection's release follows its
    // last refusal.
    this.#run(doc, () => this.#sync(conn, doc, frame, received)).then(settle, (error) => {
      this.#refuse(conn, doc, frame, error);
      settle();
    });
  }

  /**
   * A close or settle on the receive queue, and its release effect.
   */
  #receive(conn: HostConnection, event: ReceiveEvent) {
    const { state, effect } = receiveStep(conn.receive, event, this.limits);
    conn.receive = state;
    if (effect !== "release" || conn.trusted) return;
    try {
      this.policy.released(conn);
    } catch {
      /* Reporting must not stop the close. */
    }
  }

  #borrow<T extends HostAutomergeDoc | null>(doc: T): T {
    // Roots/views share a WASM handle. Track that handle, not a JS root. Legacy
    // doc() consumers retain snapshots across awaits without release callbacks,
    // so exposed handles use Automerge's GC finalizer instead of explicit free.
    // This keeps reads safe, but retained snapshots and delayed GC raise peak
    // memory; the WeakSet itself does not keep retired handles alive.
    if (doc) this.#borrowed.add(A.getBackend(doc));
    return doc;
  }

  #emit<K extends keyof HostEventMap>(event: K, payload: HostEventMap[K]) {
    // Snapshot subscriptions so listeners added during delivery wait for the next event.
    const listeners = [...(this.#listeners.get(event) ?? [])];
    for (const listener of listeners)
      try {
        listener(payload);
      } catch {
        /* Observers must not turn a durable commit into a failed write. */
      }
  }

  #committed(doc: HostDocument, origin?: HostConnection) {
    const live = doc.live;
    if (!live) return;
    const heads = A.getHeads(live);
    const before = doc.publishedHeads;
    if (before === null) {
      doc.publishedHeads = heads;
      return;
    }
    if (heads.length === before.length && heads.every((head) => before.includes(head))) return;
    // Publication is independent of loading: an append can commit even when
    // its response is lost. Reload must publish that history exactly once.
    doc.publishedHeads = heads;
    if (this.#listeners.get("change")?.size)
      this.#emit("change", {
        id: doc.id,
        patches: A.diff(live, before, heads),
        heads,
        beforeHeads: before,
      });
    this.#emit("heads-changed", { id: doc.id, heads });
    this.#fanOut(doc, origin);
  }

  #repair(doc: HostDocument, live: HostAutomergeDoc) {
    if (doc.durability.status !== "failed") return;
    if (A.hasHeads(live, doc.durability.heads))
      doc.durability = durabilityStep(doc.durability, { type: "repaired" });
    else
      doc.durability = {
        ...doc.durability,
        pending: doc.durability.pending.filter(
          (bytes) => !A.hasHeads(live, [A.decodeChange(bytes).hash]),
        ),
      };
  }

  async #retryPending(doc: HostDocument): Promise<void> {
    if (doc.durability.status !== "failed" || !doc.durability.pending.length) return;
    const live = await this.#live(doc);
    if (doc.durability.status !== "failed") return;
    // A retry carries only the capability captured with these exact bytes.
    // A later internal operation must never exempt an earlier ordinary write.
    const { pending, contexts } = doc.durability;
    const [first] = pending;
    if (!first) return;
    const context = contexts[A.decodeChange(first).hash] ?? {};
    const end = pending.findIndex(
      (bytes) =>
        !!contexts[A.decodeChange(bytes).hash]?.fenceExempt !== !!context.fenceExempt ||
        !!contexts[A.decodeChange(bytes).hash]?.admitted !== !!context.admitted,
    );

    let next: HostAutomergeDoc | null;
    try {
      next = await this.#admit(
        { trusted: true, context, origin: "retry" },
        doc,
        live,
        pending.slice(0, end < 0 ? pending.length : end),
        { changes: 0, bytes: 0 },
      );
    } catch (cause) {
      if (!(cause instanceof Refusal)) throw cause;
      // No later durable call may resurrect a refused closure. Ordinary IO
      // errors still retain exact bytes; dependent pending bytes retire too.
      doc.durability = durabilityStep(doc.durability, { type: "refused" });
      throw Object.assign(new Error("Pending changes were refused and discarded", { cause }), {
        code: "pending_retry_refused",
        queued: false,
      });
    }
    if (!next) return;
    doc.live = next;
    this.#repair(doc, next);
    this.#committed(doc);
    this.#free(live);
    await this.#compact(doc);
    await this.#retryPending(doc);
  }

  /**
   * Free an unexposed Automerge handle the host no longer holds.
   */
  #free(automergeDoc: HostAutomergeDoc) {
    if (this.#borrowed.has(A.getBackend(automergeDoc))) return;
    try {
      A.free(automergeDoc);
      this.stats.freed++;
    } catch {
      /* Already freed. */
    }
  }

  #run<T>(doc: HostDocument, work: () => Promise<T>): Promise<T> {
    const run = doc.queue
      .catch(() => {})
      .then(async () => {
        if (doc.reloadNeeded) await this.#live(doc);
        return work();
      });
    doc.queue = run.catch(() => {});
    return run;
  }

  async #live(doc: HostDocument): Promise<HostAutomergeDoc> {
    if (doc.live && !doc.reloadNeeded) return doc.live;
    doc.loading ??= (doc.reloadNeeded ? this.load() : Promise.resolve())
      .then(() => this.store.read(doc.id))
      .then((stored) => {
        const previous = doc.live;
        doc.live = stored
          ? A.load(
              concat(
                [stored.snapshot, ...stored.chunks].filter(
                  (part): part is Uint8Array => part !== null,
                ),
              ),
            )
          : A.init();
        doc.reloadNeeded = false;
        this.#repair(doc, doc.live);
        this.#committed(doc);
        if (previous) this.#free(previous);
        doc.loading = null;
        return doc.live;
      })
      .catch((error) => {
        doc.loading = null;
        throw error;
      });
    return doc.loading;
  }

  async #sync(conn: HostConnection, doc: HostDocument, frame: SyncWireFrame, received: number) {
    const started = this.now();
    let live = await this.#live(doc);
    if (conn.closed) return;
    const denied = !conn.trusted && this.policy.denied(conn, this.now());
    if (denied) throw denied;
    this.#join(conn, doc);
    let state = doc.conns.get(conn) ?? A.initSyncState();
    let message = frame.m;
    const decoded = message ? A.decodeSyncMessage(message) : null;

    let replaced: HostAutomergeDoc | null = null;

    const round: SyncRoundAccumulator = { changes: 0, bytes: 0 };
    if (decoded?.changes.length) {
      if (!conn.trusted && !this.policy.canWrite(conn, doc)) {
        this.stats.stripped += decoded.changes.length;
        decoded.changes = [];
        message = A.encodeSyncMessage(decoded);
      } else {
        const next = await this.#admit(conn, doc, live, decoded.changes, round);
        if (next) [replaced, live] = [live, next];
      }
    }
    if (message) [live, state] = A.receiveSyncMessage(live, state, message);
    doc.live = live;
    if (replaced) this.#free(replaced);

    let reply: Uint8Array | null;
    [state, reply] = A.generateSyncMessage(live, state);
    doc.conns.set(conn, state);
    conn.transport.send({
      t: "sync",
      doc: doc.id,
      m: reply ?? null,
      r: frame.r,
      heads: A.getHeads(live),
      has: true,
    });
    if (round.changes)
      try {
        const acked = this.now();
        this.policy.synced(conn, doc, {
          ms: acked - received,
          waitMs: started - received,
          ...round,
        });
      } catch {
        /* Reporting must not stop the sync. */
      }
    this.#committed(doc, conn);
    await this.#compact(doc);
  }

  /**
   * Fold the chunks into one snapshot, after the ack. The frame's history is
   * already stored, so a failure is reported and left for the next write.
   */
  async #compact(doc: HostDocument) {
    const live = doc.live;
    if (!live || !this.store.wantsCompaction(doc.id)) return;
    const due = compactionStep(doc.compaction, { type: "due" });
    doc.compaction = due.state;
    if (due.effect !== "compact") return;
    try {
      await this.store.compact(doc.id, A.save(live), A.getHeads(live));
      doc.compaction = compactionStep(doc.compaction, { type: "succeeded" }).state;
      this.stats.compactions++;
    } catch (error) {
      const failed = compactionStep(doc.compaction, { type: "failed" });
      doc.compaction = failed.state;
      this.stats.compactionFailures++;
      if (failed.effect === "report")
        try {
          this.policy.compactionFailed(doc, error, { failures: failed.state.failures });
        } catch {
          /* Reporting must not fail the frame. */
        }
    }
  }

  /**
   * Steps 3-6. Returns the admitted doc, or null when nothing was new. The
   * preview is a clone of `live`; it is freed unless it is returned.
   */
  async #admit(
    conn: AdmissionActor,
    doc: HostDocument,
    live: HostAutomergeDoc,
    changes: ReadonlyArray<Uint8Array>,
    round: SyncRoundAccumulator,
  ): Promise<HostAutomergeDoc | null> {
    const clone = A.clone(live);

    let preview: HostAutomergeDoc;
    try {
      preview = A.loadIncremental(clone, concat(changes));
    } catch {
      this.#free(clone);
      throw new Refusal("malformed_change", "A change could not be loaded");
    }

    let admitted: HostAutomergeDoc | null | undefined;
    try {
      admitted = await this.#admitPreview(conn, doc, live, preview, round);
      return admitted;
    } finally {
      if (admitted !== preview) this.#free(preview);
    }
  }

  async #admitPreview(
    conn: AdmissionActor,
    doc: HostDocument,
    live: HostAutomergeDoc,
    preview: HostAutomergeDoc,
    round: SyncRoundAccumulator,
  ): Promise<HostAutomergeDoc | null> {
    const heads = A.getHeads(live);
    if (A.getMissingDeps(preview, []).length)
      throw new Refusal("missing_dependencies", "A change arrived before its dependencies");
    const fresh = A.getChangesSince(preview, heads);
    if (!fresh.length) return null;

    const claims: Map<string, ActorClaim> = new Map();
    for (const bytes of fresh) {
      const { actor } = A.decodeChange(bytes);
      // This namespace belongs to the host, including actors not seen yet.
      // Its fresh mutation actors need no persisted claim; knowing the prefix
      // never grants a browser authority to author or relay new host changes.
      if (this.hostActorPrefix && actor.startsWith(this.hostActorPrefix)) {
        if (!conn.trusted)
          throw new Refusal("actor_claimed", `Actor ${actor} belongs to the host`, { fatal: true });
        continue;
      }
      const claimed = this.#actors.has(actor) || this.#reserved.has(actor);
      const owner = this.#actors.get(actor)?.principal ?? this.#reserved.get(actor);
      // The host's own Repo may carry anyone's history; it claims only actors
      // nobody has claimed yet.
      if (!conn.trusted && claimed && owner !== conn.principal)
        throw new Refusal("actor_claimed", `Actor ${actor} belongs to another principal`);
      if (!claimed && !claims.has(actor)) claims.set(actor, this.#claim(conn));
    }
    const next = conn.trusted
      ? conn.origin === "retry" && conn.context?.admitted
        ? preview
        : await this.policy.admitTrusted(
            doc,
            live,
            fresh,
            preview,
            conn.context ?? {},
            conn,
            conn.origin ?? "bridge",
          )
      : await this.policy.admit(conn, doc, live, fresh, preview, (actor) =>
          this.#owner(actor, claims, conn),
        );
    try {
      await this.#persist(conn, doc, fresh, next, claims);
    } catch (error) {
      // #admit frees the original preview; a replacement is ours to free.
      if (next !== preview) this.#free(next);
      throw error;
    }
    this.stats.admitted += fresh.length;
    round.changes = fresh.length;
    round.bytes = fresh.reduce((n, c) => n + c.byteLength, 0);
    // Before the reply and fan-out, so a host message it sends (who wrote
    // these changes) reaches each reader ahead of the changes themselves.
    try {
      this.policy.admitted(conn, doc, fresh, claims);
    } catch {
      /* Reporting must not undo a durable admission. */
    }
    return next;
  }

  /**
   * Steps 4 (re-check after policy.admit) and 6: claims and history, stored.
   */
  async #persist(
    conn: AdmissionActor,
    doc: HostDocument,
    fresh: Uint8Array[],
    next: HostAutomergeDoc,
    claims: Map<string, ActorClaim>,
  ) {
    if (!conn.trusted) {
      if (conn.closed) throw new Refusal("closed", "The connection closed during admission");
      // policy.admit may await: re-check that no other document claimed
      // these actors meanwhile, before reserving them.
      for (const actor of claims.keys())
        if (this.#actors.has(actor) || this.#reserved.has(actor))
          throw new Refusal("actor_claimed", `Actor ${actor} belongs to another principal`);
    }
    for (const actor of claims.keys()) this.#reserved.set(actor, conn.principal);
    try {
      const extra: ByteStoreEntry[] = [...claims].map(([actor, claim]) => [
        ACTOR_PREFIX + actor,
        cbor.encode(claim),
      ]);
      await this.store.append(doc.id, concat(fresh), A.getHeads(next), extra);
      for (const [actor, claim] of claims) this.#actors.set(actor, claim);
      this.#repair(doc, next);
    } catch (error) {
      // Only trusted attempts may be replayed without browser authorization.
      // Keep our own bytes: callers can journal or modify error.changes.

      const err: SyncHostPersistError =
        error instanceof Error ? error : new Error(String(error), { cause: error });
      if (conn.trusted) {
        const changes = fresh.map((bytes) => bytes.slice());
        err.changes = fresh.map((bytes) => bytes.slice());
        err.queued = true;
        doc.durability = durabilityStep(doc.durability, {
          type: "failed",
          error: err,
          heads: A.getHeads(next),
          changes,
          // Reaching persistence proves these exact bytes passed trusted policy.
          // applyChanges never accepts this marker from its caller.
          context: { ...conn.context, admitted: true },
        });
      }
      // A failed append may have committed before its response was lost.
      // Keep the last committed root readable, never the failed candidate.
      // Reload history and claims before queued work can compact or extend it;
      // publishedHeads ensures an ambiguous commit is published exactly once.
      doc.reloadNeeded = true;
      throw err;
    } finally {
      for (const actor of claims.keys()) this.#reserved.delete(actor);
    }
  }

  /**
   * The principal an actor is (or, in this admission, would be) claimed by.
   */
  #owner(actor: string, claims: Map<string, ActorClaim>, conn: AdmissionActor): string | undefined {
    if (claims.has(actor)) return conn.principal;
    return this.#actors.get(actor)?.principal ?? this.#reserved.get(actor);
  }

  #claim(conn: AdmissionActor): ActorClaim {
    return conn.trusted
      ? { host: true, firstSeen: this.now() }
      : {
          principal: conn.principal,
          displayName: conn.displayName,
          driver: conn.driver,
          senderId: conn.senderId,
          firstSeen: this.now(),
        };
  }

  #readable(conn: HostConnection, doc: HostDocument): boolean {
    return conn.trusted === true || this.policy.canRead(conn, doc);
  }

  /**
   * Remember that `conn` asked for a document it can't read here. Returns
   * what was added to `awaited`, or undefined when that already covers `id`.
   */
  #remember(conn: HostConnection, id: string): string | undefined {
    if (conn.awaited.has(AWAITS_ANY) || conn.awaited.has(id)) return undefined;
    const added = conn.awaited.size < this.limits.maxAwaited ? id : AWAITS_ANY;
    if (added === AWAITS_ANY) conn.awaited.clear();
    conn.awaited.add(added);
    return added;
  }

  #await(conn: HostConnection, id: string) {
    const added = this.#remember(conn, id);
    if (added === undefined) return;
    try {
      this.policy.awaited(conn, added);
    } catch {
      /* Reporting must not stop the answer. */
    }
  }

  #join(conn: HostConnection, doc: HostDocument) {
    if (doc.conns.has(conn)) return;
    doc.conns.set(conn, A.initSyncState());
    try {
      this.policy.joined(conn, doc);
    } catch {
      /* Reporting must not stop the sync. */
    }
  }

  #deliverable(conn: HostConnection, doc: HostDocument): boolean {
    if (conn.closed) return false;
    if (conn.trusted) return true;
    const denied = this.policy.denied(conn, this.now());
    if (!denied) return true;
    this.#refuse(conn, doc, {}, denied);
    doc.conns.delete(conn);
    return false;
  }

  #fanOut(doc: HostDocument, origin?: HostConnection) {
    const live = doc.live;
    if (!live) return;
    for (const [conn, state] of doc.conns) {
      if (conn === origin || !this.#deliverable(conn, doc)) continue;
      const [next, m] = A.generateSyncMessage(live, state);
      doc.conns.set(conn, next);
      if (m)
        conn.transport.send({
          t: "sync",
          doc: doc.id,
          m,
          heads: A.getHeads(live),
          has: true,
        });
    }
  }

  #refuse(
    conn: HostConnection,
    doc: HostDocument,
    frame: { r?: number } | WireFrame,
    error: unknown,
  ) {
    const refusal =
      error instanceof Refusal ? error : new Refusal("io", "The host couldn't store this change");
    this.stats.refused++;
    try {
      this.policy.refused(conn, doc, refusal);
    } catch {
      /* Logging must not stop the refusal. */
    }
    if (conn.closed) return;
    conn.transport.send({
      t: "refused",
      doc: doc.id,
      r: "r" in frame ? frame.r : undefined,
      code: refusal.code,
      message: refusal.message,
      fatal: refusal.fatal,
    });
    if (refusal.fatal && !conn.trusted)
      conn.transport.close(
        refusal.close?.code ?? 4400,
        refusal.close?.reason ?? "request_rejected",
      );
  }

  #ephemeral(conn: HostConnection, doc: HostDocument, frame: EphemeralWireFrame) {
    if (!conn.trusted && frame.e.payload.byteLength > this.limits.maxEphemeralBytes)
      return this.#refuse(
        conn,
        doc,
        frame,
        new Refusal("ephemeral_too_large", "An ephemeral message is over the host's limit", {
          fatal: true,
        }),
      );
    if (!conn.trusted && this.policy.ephemeral && !this.policy.ephemeral(conn, doc, frame.e))
      return;
    const sender = {
      kind: conn.trusted ? "pages-host" : "pages-session",
      id: conn.trusted ? this.hostId : (conn.senderId ?? ""),
    };
    this.#join(conn, doc);
    if (!conn.trusted)
      this.#emit("ephemeral", { id: doc.id, senderId: sender.id, message: frame.e });
    for (const other of doc.conns.keys())
      if (other !== conn && other.ephemeral !== false && this.#deliverable(other, doc))
        other.transport.send({ t: "eph", doc: doc.id, e: frame.e, sender });
  }
}
