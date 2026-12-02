// @ts-check
import * as A from "@automerge/automerge";
import { cbor } from "../shared/cbor.mjs";
import { ADMISSION_OUTCOMES } from "../shared/admission.mjs";
import { concat, DocStore } from "./doc-store.mjs";
import { COMPACTION_READY, compactionStep } from "./compaction-machine.mjs";
import { RECEIVE_LIMITS, RECEIVE_OPEN, receiveStep } from "./receive-queue.mjs";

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
//      document; worker/document-modules.mjs)
//   6. persist: chunk, new claims and manifest in one saveMany
//   7. adopt the preview, reply (the ack), fan out to the other connections
//   8. compact when the chunks outgrow the snapshot. The frame is already
//      stored and acked, so a compaction failure is reported, not refused,
//      and later writes back off (compaction-machine.mjs)
//
// A refusal leaves the live doc and every sync state untouched. Changes the
// host already holds are filtered in step 3, so re-sending accepted history is
// a no-op whoever sends it. A `trusted` connection is the host's own Repo:
// it skips the role gate, claims, policy.admit and the receive limits, and is
// never closed.
//
// Each browser connection has a receive queue bound (receive-queue.mjs) and
// an ephemeral payload cap; going over either refuses the frame and closes the
// socket. Every preview the host doesn't adopt is freed, and so is the live
// doc an adopted preview replaces, unless it was handed to a reader.

/** @typedef {import("./doc-store.mjs").ByteStore} ByteStore */
/** @typedef {import("./doc-store.mjs").ByteStoreEntry} ByteStoreEntry */
/** @typedef {import("./compaction-machine.mjs").CompactionState} CompactionState */
/** @typedef {import("./receive-queue.mjs").ReceiveLimits} ReceiveLimits */
/** @typedef {import("./receive-queue.mjs").ReceiveState} ReceiveState */
/** @typedef {import("./receive-queue.mjs").ReceiveEvent} ReceiveEvent */
/** @typedef {import("./wire.mjs").WireFrame} WireFrame */
/** @typedef {import("./wire.mjs").SyncWireFrame} SyncWireFrame */
/** @typedef {import("./wire.mjs").EphemeralWireFrame} EphemeralWireFrame */
/** @typedef {import("./wire.mjs").EphemeralEnvelope} EphemeralEnvelope */
/** @typedef {import("./wire.mjs").FrameEndpoint} FrameEndpoint */
/** @typedef {import("./wire.mjs").WireTransport} WireTransport */

/** @typedef {A.Doc<Record<string, unknown>>} HostAutomergeDoc */
/** @typedef {ReceiveLimits & { maxEphemeralBytes: number }} HostLimits */
/** @typedef {{ code: number; reason: string }} RefusalClose */
/** @typedef {"mutate" | "replay" | "retry" | "bridge"} TrustedOrigin */

/**
 * @typedef {{
 *   fenceExempt?: boolean;
 *   admitted?: boolean;
 *   [key: string]: unknown;
 * }} TrustedContext
 */

/**
 * @typedef {Error & {
 *   code?: string;
 *   queued?: boolean;
 *   changes?: Uint8Array[];
 * }} SyncHostPersistError
 */

/**
 * @typedef {{
 *   host: true;
 *   firstSeen: number;
 *   principal?: undefined;
 *   displayName?: undefined;
 *   driver?: undefined;
 *   senderId?: undefined;
 * } | {
 *   host?: undefined;
 *   principal?: string;
 *   displayName?: string;
 *   driver?: string;
 *   senderId?: string;
 *   firstSeen: number;
 * }} ActorClaim
 */

/** @typedef {(actor: string) => string | undefined} ActorPrincipalLookup */

/**
 * @typedef {{
 *   principal?: string;
 *   role?: string;
 *   senderId?: string;
 *   sessionId?: string;
 *   displayName?: string;
 *   driver?: string;
 *   expiresAt?: number;
 *   features?: readonly string[];
 *   formats?: readonly unknown[];
 *   trusted?: boolean;
 *   context?: TrustedContext;
 *   origin?: TrustedOrigin;
 *   [key: string]: unknown;
 * }} HostConnectionIdentity
 */

/**
 * @typedef {HostConnectionIdentity & {
 *   transport: WireTransport;
 *   closed: boolean;
 *   receive: ReceiveState;
 * }} HostConnection
 */

/**
 * @typedef {{
 *   trusted: true;
 *   context: TrustedContext;
 *   origin: TrustedOrigin;
 *   principal?: string;
 *   closed?: false;
 * }} InternalTrustedActor
 */

/** @typedef {HostConnection | InternalTrustedActor} AdmissionActor */

/**
 * @typedef {Readonly<{ status: "durable" }>
 *   | {
 *       status: "failed";
 *       error: SyncHostPersistError;
 *       heads: string[];
 *       contexts: Record<string, TrustedContext>;
 *       pending: Uint8Array[];
 *     }} DurabilityState
 */

/**
 * @typedef {{
 *   type: "failed";
 *   error: SyncHostPersistError;
 *   heads: string[];
 *   changes: Uint8Array[];
 *   context: TrustedContext;
 * } | { type: "repaired" } | { type: "refused" }} DurabilityEvent
 */

/**
 * @typedef {{
 *   id: string;
 *   kind: string;
 *   live: HostAutomergeDoc | null;
 *   loading: Promise<HostAutomergeDoc> | null;
 *   reloadNeeded: boolean;
 *   conns: Map<HostConnection, A.SyncState>;
 *   queue: Promise<unknown>;
 *   durability: DurabilityState;
 *   publishedHeads: string[] | null;
 *   compaction: CompactionState;
 * }} HostDocument
 */

/**
 * @typedef {{
 *   ms: number;
 *   waitMs: number;
 *   changes: number;
 *   bytes: number;
 * }} SyncRoundMetrics
 */

/**
 * @typedef {{
 *   changes: number;
 *   bytes: number;
 * }} SyncRoundAccumulator
 */

/**
 * @typedef {{
 *   denied(conn: HostConnection, now: number): Refusal | null;
 *   canRead(conn: HostConnection, doc: HostDocument): boolean;
 *   canWrite(conn: HostConnection, doc: HostDocument): boolean;
 *   admit(
 *     conn: HostConnection,
 *     doc: HostDocument,
 *     live: HostAutomergeDoc,
 *     fresh: Uint8Array[],
 *     preview: HostAutomergeDoc,
 *     actorPrincipal: ActorPrincipalLookup,
 *   ): HostAutomergeDoc | Promise<HostAutomergeDoc>;
 *   admitTrusted(
 *     doc: HostDocument,
 *     live: HostAutomergeDoc,
 *     fresh: Uint8Array[],
 *     preview: HostAutomergeDoc,
 *     context: TrustedContext,
 *     conn: AdmissionActor,
 *     origin: TrustedOrigin,
 *   ): HostAutomergeDoc | Promise<HostAutomergeDoc>;
 *   admitted(
 *     conn: AdmissionActor,
 *     doc: HostDocument,
 *     fresh: Uint8Array[],
 *     claims: Map<string, ActorClaim>,
 *   ): void;
 *   joined(conn: HostConnection, doc: HostDocument): void;
 *   refused(conn: HostConnection, doc: HostDocument, error: Refusal): void;
 *   synced(conn: HostConnection, doc: HostDocument, round: SyncRoundMetrics): void;
 *   compactionFailed(doc: HostDocument, error: unknown, attempt: { failures: number }): void;
 *   released(conn: HostConnection): void;
 *   ephemeral?: (conn: HostConnection, doc: HostDocument, envelope: EphemeralEnvelope) => boolean;
 * }} SyncHostPolicy
 */

/**
 * @typedef {{
 *   change: { id: string; patches: A.Patch[]; heads: string[] };
 *   "heads-changed": { id: string; heads: string[] };
 *   ephemeral: { id: string; senderId: string; message: EphemeralEnvelope };
 * }} HostEventMap
 */

/**
 * @typedef {{
 *   bytes: ByteStore;
 *   policy?: Partial<SyncHostPolicy>;
 *   hostId?: string;
 *   now?: () => number;
 *   limits?: Partial<HostLimits>;
 * }} SyncHostOptions
 */

/** Receive bounds per browser connection. @type {Readonly<HostLimits>} */
export const HOST_LIMITS = Object.freeze({
  ...RECEIVE_LIMITS,
  // Presence (a selection) is a few hundred bytes; the host fans each
  // message out to every reader.
  maxEphemeralBytes: 64 * 1024,
});

/**
 * A refused frame. `fatal` closes the connection, with `close` as the WebSocket
 * code and reason when given (default 4400 `request_rejected`).
 */
export class Refusal extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ fatal?: boolean; close?: RefusalClose }} [options]
   */
  constructor(code, message, { fatal = false, close } = {}) {
    super(message);
    this.code = code;
    this.fatal = fatal;
    this.close = close;
  }
}

const ACTOR_PREFIX = "actor/";
/** @type {Record<string, readonly string[]>} */
const WRITE_ROLES = {
  page: ["owner", "editor"],
  comments: ["owner", "editor", "commenter"],
};
/** @type {readonly string[]} */
const READ_ROLES = ["owner", "editor", "commenter", "viewer"];

/** @type {Readonly<{ status: "durable" }>} */
const DURABLE = Object.freeze({ status: "durable" });
/**
 * @param {DurabilityState} state
 * @param {DurabilityEvent} event
 * @returns {DurabilityState}
 */
function durabilityStep(state, event) {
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

/** Lease expiry and role checks; the worker supplies its own policy. @type {SyncHostPolicy} */
export const defaultPolicy = {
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
  /** @type {ByteStore} */
  #bytes;
  /** @type {Map<string, ActorClaim>} */
  #actors = new Map();
  /** @type {Map<string, string | undefined>} */
  #reserved = new Map();
  /** @type {Map<string, HostDocument>} */
  #docs = new Map();
  /** @type {Set<HostConnection>} */
  #conns = new Set();
  /** @type {Map<keyof HostEventMap, Set<(payload: unknown) => void>>} */
  #listeners = new Map();
  /** @type {WeakSet<object>} */
  #borrowed = new WeakSet();
  /** @type {string | undefined} */
  hostActorPrefix;
  stats = {
    admitted: 0,
    refused: 0,
    stripped: 0,
    compactions: 0,
    compactionFailures: 0,
    freed: 0,
  };

  /** @param {SyncHostOptions} options */
  constructor({ bytes, policy = {}, hostId = "pages-host", now = () => Date.now(), limits = {} }) {
    this.#bytes = bytes;
    this.store = new DocStore(bytes);
    /** @type {SyncHostPolicy} */
    this.policy = { ...defaultPolicy, ...policy };
    this.hostId = hostId;
    this.now = now;
    /** @type {HostLimits} */
    this.limits = { ...HOST_LIMITS, ...limits };
  }

  /** Read stored actor claims. Call once before accepting connections. @returns {Promise<this>} */
  async load() {
    for (const key of await this.#bytes.list(ACTOR_PREFIX)) {
      const bytes = await this.#bytes.load(key);
      if (bytes)
        this.#actors.set(
          key.slice(ACTOR_PREFIX.length),
          /** @type {ActorClaim} */ (cbor.decode(bytes)),
        );
    }
    return this;
  }

  /** Declare a document this host serves. Its live doc loads on first use.
   * One id is one document of one kind: declaring a served id under another
   * kind (a derived id that equals the Page's own, say) is refused, so no
   * document is ever written under two kinds' rules.
   * @param {string} id
   * @param {string} [kind]
   * @returns {HostDocument}
   */
  register(id, kind = "page") {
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
    }
    return doc;
  }

  /**
   * Host-created history (a new Page or comments genesis) as the first snapshot.
   * @param {string} id
   * @param {string} kind
   * @param {HostAutomergeDoc} automergeDoc
   * @returns {Promise<HostDocument>}
   */
  async seed(id, kind, automergeDoc) {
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

  /** Borrow the committed root synchronously; null until document(id) loads it.
   * Readers must not mutate or free it. Clone before changing it.
   * @param {string} id
   * @returns {HostAutomergeDoc | null}
   */
  doc(id) {
    return this.#borrow(this.#docs.get(id)?.live ?? null);
  }

  /**
   * The borrowed live document, loading it from storage if needed.
   * @param {string} id
   * @returns {Promise<HostAutomergeDoc | null>}
   */
  async document(id) {
    const doc = this.#docs.get(id);
    return doc ? this.#borrow(await this.#live(doc)) : null;
  }

  /**
   * @template {keyof HostEventMap} K
   * @param {K} event
   * @param {(payload: HostEventMap[K]) => void} listener
   * @returns {this}
   */
  on(event, listener) {
    let set = this.#listeners.get(event);
    if (!set) {
      set = new Set();
      this.#listeners.set(event, set);
    }
    set.add(/** @type {(payload: unknown) => void} */ (listener));
    return this;
  }

  /**
   * @template {keyof HostEventMap} K
   * @param {K} event
   * @param {(payload: HostEventMap[K]) => void} listener
   * @returns {this}
   */
  off(event, listener) {
    this.#listeners.get(event)?.delete(/** @type {(payload: unknown) => void} */ (listener));
    return this;
  }

  /** Trusted host edits pass admitTrusted and share admission and storage.
   * fn is synchronous. Actors must belong to the configured host namespace.
   * An append rejection with error.queued=true retains this call's exact
   * changes: do not re-run fn; await durable(id) to confirm it. A prerequisite
   * retry failure has code pending_retry_failed and queued=false: this call
   * did not run, so retry it after storage recovers.
   * @param {string} id
   * @param {A.ChangeFn<Record<string, unknown>>} fn
   * @param {{ actor?: string }} [options]
   * @returns {Promise<{ heads: string[]; changes: Uint8Array[] }>}
   */
  mutate(id, fn, { actor } = {}) {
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

  /** Replay exact recorded bytes, including a dependency-reversed closure.
   * The queued/pending_retry_failed error contract is the same as mutate.
   * @param {string} id
   * @param {ReadonlyArray<Uint8Array>} changes
   * @param {{ fenceExempt?: boolean }} [options]
   * @returns {Promise<{ heads: string[]; changes: Uint8Array[] }>}
   */
  applyChanges(id, changes, { fenceExempt = false } = {}) {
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

  /**
   * @param {string} id
   * @param {(clone: HostAutomergeDoc) => HostAutomergeDoc} build
   * @param {A.InitOptions<Record<string, unknown>> | undefined} options
   * @param {TrustedContext} [context]
   * @param {TrustedOrigin} [origin]
   * @returns {Promise<{ heads: string[]; changes: Uint8Array[] }>}
   */
  #mutate(id, build, options, context = {}, origin = "mutate") {
    const doc = this.#docs.get(id);
    if (!doc) return Promise.reject(new Error(`Unknown document ${id}`));
    return this.#run(doc, async () => {
      try {
        await this.#retryPending(doc);
      } catch (cause) {
        if (
          cause instanceof Error &&
          /** @type {SyncHostPersistError} */ (cause).code === "pending_retry_refused"
        )
          throw cause;
        /** @type {SyncHostPersistError} */
        const error = new Error("Earlier pending changes could not be persisted; retry this call", {
          cause,
        });
        error.code = "pending_retry_failed";
        error.queued = false;
        throw error;
      }
      const live = await this.#live(doc);
      const clone = A.clone(live, options);
      let preview = clone;
      /** @type {HostAutomergeDoc | null | undefined} */
      let next;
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

  /** Fence earlier work and retry pending trusted bytes. Failures clear only
   * when their exact heads are contained in stored-and-adopted history.
   * @param {string} id
   * @returns {Promise<void>}
   */
  durable(id) {
    const doc = this.#docs.get(id);
    if (!doc) return Promise.reject(new Error(`Unknown document ${id}`));
    return this.#run(doc, async () => {
      await this.#retryPending(doc);
      this.#repair(doc, await this.#live(doc));
      if (doc.durability.status === "failed") throw doc.durability.error;
    });
  }

  /** Resolves once the work queued for `id` so far has run: every frame
   * handed over before the call is applied or refused, and its `change`
   * listeners have run. Never rejects; an unknown `id` resolves at once.
   * @param {string} id
   * @returns {Promise<void>}
   */
  async settled(id) {
    await this.#docs.get(id)?.queue;
  }

  /** Heads of the last durable commit (what /api/saved reports).
   * @param {string} id
   * @returns {Promise<string[]>}
   */
  async durableHeads(id) {
    const doc = this.#docs.get(id);
    if (!doc) return [];
    await doc.queue;
    return (await this.store.open(id))?.heads ?? [];
  }

  /** Unregister before draining, so arriving frames cannot resurrect removed history.
   * @param {string} id
   * @returns {Promise<void>}
   */
  async remove(id) {
    const doc = this.#docs.get(id);
    if (doc) {
      this.#docs.delete(id);
      await doc.queue;
      await doc.loading;
      if (doc.live) this.#free(doc.live);
    }
    await this.store.remove(id);
  }

  /** Close transports and drain admitted work without removing durable history.
   * @returns {Promise<void>}
   */
  async close() {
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

  /** @param {string} actor @returns {ActorClaim | undefined} */
  actor(actor) {
    return this.#actors.get(actor);
  }

  /** @returns {Map<string, ActorClaim>} */
  actors() {
    return new Map(this.#actors);
  }

  /** @returns {HostConnection[]} */
  connections() {
    return [...this.#conns];
  }

  /**
   * @template {HostConnectionIdentity} [T=HostConnectionIdentity]
   * @param {WireTransport} transport
   * @param {T} identity
   * @returns {T & { transport: WireTransport; closed: boolean; receive: ReceiveState }}
   */
  accept(transport, identity) {
    /** @type {T & { transport: WireTransport; closed: boolean; receive: ReceiveState }} */
    const conn = { transport, ...identity, closed: false, receive: RECEIVE_OPEN };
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

  /** Re-attach a rehydrated hibernated connection to documents it had joined
   * before Durable Object eviction, with fresh Automerge sync state. When a
   * document is already loaded (e.g. after boot journal replay), kick off a
   * sync round immediately so idle tabs do not miss recovered edits.
   * @param {HostConnection} conn
   * @param {Iterable<string>} docIds
   */
  rejoin(conn, docIds) {
    for (const id of docIds) {
      const doc = this.#docs.get(id);
      if (!doc || !(conn.trusted || this.policy.canRead(conn, doc))) continue;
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
   * @param {(conn: HostConnection) => boolean} predicate
   * @param {number} [code]
   * @param {string} [reason]
   */
  disconnect(predicate, code = 4409, reason = "access_changed") {
    for (const conn of [...this.#conns])
      if (!conn.trusted && predicate(conn)) conn.transport.close(code, reason);
  }

  /**
   * Send a host message to every reader of `id` (or one connection).
   * @param {string} id
   * @param {EphemeralEnvelope} envelope
   * @param {{ to?: HostConnection; sender?: FrameEndpoint }} [options]
   */
  broadcast(id, envelope, { to, sender } = {}) {
    const doc = this.#docs.get(id);
    if (!doc) return;
    for (const conn of to ? [to] : doc.conns.keys())
      if (this.#deliverable(conn, doc))
        conn.transport.send({
          t: "eph",
          doc: id,
          e: envelope,
          sender: sender ?? { kind: "pages-host", id: this.hostId },
        });
  }

  /**
   * @param {HostConnection} conn
   * @param {WireFrame} frame
   */
  #onFrame(conn, frame) {
    const doc = this.#docs.get(frame.doc);
    if (!doc || !(conn.trusted || this.policy.canRead(conn, doc))) {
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
   * @param {HostConnection} conn
   * @param {ReceiveEvent} event
   */
  #receive(conn, event) {
    const { state, effect } = receiveStep(conn.receive, event, this.limits);
    conn.receive = state;
    if (effect !== "release" || conn.trusted) return;
    try {
      this.policy.released(conn);
    } catch {
      /* Reporting must not stop the close. */
    }
  }

  /**
   * @template {HostAutomergeDoc | null} T
   * @param {T} doc
   * @returns {T}
   */
  #borrow(doc) {
    // Roots/views share a WASM handle. Track that handle, not a JS root. Legacy
    // doc() consumers retain snapshots across awaits without release callbacks,
    // so exposed handles use Automerge's GC finalizer instead of explicit free.
    // This keeps reads safe, but retained snapshots and delayed GC raise peak
    // memory; the WeakSet itself does not keep retired handles alive.
    if (doc) this.#borrowed.add(A.getBackend(doc));
    return doc;
  }

  /**
   * @template {keyof HostEventMap} K
   * @param {K} event
   * @param {HostEventMap[K]} payload
   */
  #emit(event, payload) {
    // Snapshot subscriptions so listeners added during delivery wait for the next event.
    const listeners = [...(this.#listeners.get(event) ?? [])];
    for (const listener of listeners)
      try {
        listener(payload);
      } catch {
        /* Observers must not turn a durable commit into a failed write. */
      }
  }

  /**
   * @param {HostDocument} doc
   * @param {HostConnection} [origin]
   */
  #committed(doc, origin) {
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
      });
    this.#emit("heads-changed", { id: doc.id, heads });
    this.#fanOut(doc, origin);
  }

  /**
   * @param {HostDocument} doc
   * @param {HostAutomergeDoc} live
   */
  #repair(doc, live) {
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

  /**
   * @param {HostDocument} doc
   * @returns {Promise<void>}
   */
  async #retryPending(doc) {
    if (doc.durability.status !== "failed" || !doc.durability.pending.length) return;
    const live = await this.#live(doc);
    if (doc.durability.status !== "failed" || !doc.durability.pending.length) return;
    // A retry carries only the capability captured with these exact bytes.
    // A later internal operation must never exempt an earlier ordinary write.
    const { pending, contexts } = doc.durability;
    const context = contexts[A.decodeChange(pending[0]).hash] ?? {};
    const end = pending.findIndex(
      (bytes) =>
        !!contexts[A.decodeChange(bytes).hash]?.fenceExempt !== !!context.fenceExempt ||
        !!contexts[A.decodeChange(bytes).hash]?.admitted !== !!context.admitted,
    );
    /** @type {HostAutomergeDoc | null} */
    let next;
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
   * @param {HostAutomergeDoc} automergeDoc
   */
  #free(automergeDoc) {
    if (this.#borrowed.has(A.getBackend(automergeDoc))) return;
    try {
      A.free(automergeDoc);
      this.stats.freed++;
    } catch {
      /* Already freed. */
    }
  }

  /**
   * @template T
   * @param {HostDocument} doc
   * @param {() => Promise<T>} work
   * @returns {Promise<T>}
   */
  #run(doc, work) {
    const run = doc.queue
      .catch(() => {})
      .then(async () => {
        if (doc.reloadNeeded) await this.#live(doc);
        return work();
      });
    doc.queue = run.catch(() => {});
    return run;
  }

  /**
   * @param {HostDocument} doc
   * @returns {Promise<HostAutomergeDoc>}
   */
  async #live(doc) {
    if (doc.live && !doc.reloadNeeded) return doc.live;
    doc.loading ??= (doc.reloadNeeded ? this.load() : Promise.resolve())
      .then(() => this.store.read(doc.id))
      .then((stored) => {
        const previous = doc.live;
        doc.live = stored
          ? A.load(
              concat(
                [stored.snapshot, ...stored.chunks].filter(
                  /** @returns {part is Uint8Array} */ (part) => part !== null,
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

  /**
   * @param {HostConnection} conn
   * @param {HostDocument} doc
   * @param {SyncWireFrame} frame
   * @param {number} received
   */
  async #sync(conn, doc, frame, received) {
    const started = this.now();
    let live = await this.#live(doc);
    if (conn.closed) return;
    const denied = !conn.trusted && this.policy.denied(conn, this.now());
    if (denied) throw denied;
    this.#join(conn, doc);
    let state = doc.conns.get(conn) ?? A.initSyncState();
    let message = frame.m;
    const decoded = message ? A.decodeSyncMessage(message) : null;
    /** @type {HostAutomergeDoc | null} */
    let replaced = null;
    /** @type {SyncRoundAccumulator} */
    const round = { changes: 0, bytes: 0 };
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
    /** @type {Uint8Array | null} */
    let reply;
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
   * @param {HostDocument} doc
   */
  async #compact(doc) {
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
   * @param {AdmissionActor} conn
   * @param {HostDocument} doc
   * @param {HostAutomergeDoc} live
   * @param {ReadonlyArray<Uint8Array>} changes
   * @param {SyncRoundAccumulator} round
   * @returns {Promise<HostAutomergeDoc | null>}
   */
  async #admit(conn, doc, live, changes, round) {
    const clone = A.clone(live);
    /** @type {HostAutomergeDoc} */
    let preview;
    try {
      preview = A.loadIncremental(clone, concat(changes));
    } catch {
      this.#free(clone);
      throw new Refusal("malformed_change", "A change could not be loaded");
    }
    /** @type {HostAutomergeDoc | null | undefined} */
    let admitted;
    try {
      admitted = await this.#admitPreview(conn, doc, live, preview, round);
      return admitted;
    } finally {
      if (admitted !== preview) this.#free(preview);
    }
  }

  /**
   * @param {AdmissionActor} conn
   * @param {HostDocument} doc
   * @param {HostAutomergeDoc} live
   * @param {HostAutomergeDoc} preview
   * @param {SyncRoundAccumulator} round
   * @returns {Promise<HostAutomergeDoc | null>}
   */
  async #admitPreview(conn, doc, live, preview, round) {
    const heads = A.getHeads(live);
    if (A.getMissingDeps(preview, []).length)
      throw new Refusal("missing_dependencies", "A change arrived before its dependencies");
    const fresh = A.getChangesSince(preview, heads);
    if (!fresh.length) return null;
    /** @type {Map<string, ActorClaim>} */
    const claims = new Map();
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
   * @param {AdmissionActor} conn
   * @param {HostDocument} doc
   * @param {Uint8Array[]} fresh
   * @param {HostAutomergeDoc} next
   * @param {Map<string, ActorClaim>} claims
   */
  async #persist(conn, doc, fresh, next, claims) {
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
      /** @type {ByteStoreEntry[]} */
      const extra = [...claims].map(([actor, claim]) => [ACTOR_PREFIX + actor, cbor.encode(claim)]);
      await this.store.append(doc.id, concat(fresh), A.getHeads(next), extra);
      for (const [actor, claim] of claims) this.#actors.set(actor, claim);
      this.#repair(doc, next);
    } catch (error) {
      // Only trusted attempts may be replayed without browser authorization.
      // Keep our own bytes: callers can journal or modify error.changes.
      /** @type {SyncHostPersistError} */
      const err = error instanceof Error ? error : new Error(String(error), { cause: error });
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
   * @param {string} actor
   * @param {Map<string, ActorClaim>} claims
   * @param {AdmissionActor} conn
   * @returns {string | undefined}
   */
  #owner(actor, claims, conn) {
    if (claims.has(actor)) return conn.principal;
    return this.#actors.get(actor)?.principal ?? this.#reserved.get(actor);
  }

  /**
   * @param {AdmissionActor} conn
   * @returns {ActorClaim}
   */
  #claim(conn) {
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

  /**
   * @param {HostConnection} conn
   * @param {HostDocument} doc
   */
  #join(conn, doc) {
    if (doc.conns.has(conn)) return;
    doc.conns.set(conn, A.initSyncState());
    try {
      this.policy.joined(conn, doc);
    } catch {
      /* Reporting must not stop the sync. */
    }
  }

  /**
   * @param {HostConnection} conn
   * @param {HostDocument} doc
   * @returns {boolean}
   */
  #deliverable(conn, doc) {
    if (conn.closed) return false;
    if (conn.trusted) return true;
    const denied = this.policy.denied(conn, this.now());
    if (!denied) return true;
    this.#refuse(conn, doc, {}, denied);
    doc.conns.delete(conn);
    return false;
  }

  /**
   * @param {HostDocument} doc
   * @param {HostConnection} [origin]
   */
  #fanOut(doc, origin) {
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

  /**
   * @param {HostConnection} conn
   * @param {HostDocument} doc
   * @param {{ r?: number } | WireFrame} frame
   * @param {unknown} error
   */
  #refuse(conn, doc, frame, error) {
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

  /**
   * @param {HostConnection} conn
   * @param {HostDocument} doc
   * @param {EphemeralWireFrame} frame
   */
  #ephemeral(conn, doc, frame) {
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
      if (other !== conn && this.#deliverable(other, doc))
        other.transport.send({ t: "eph", doc: doc.id, e: frame.e, sender });
  }
}
