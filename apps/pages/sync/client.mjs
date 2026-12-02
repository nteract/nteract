// @ts-check
import * as A from "@automerge/automerge";
import { cbor } from "../shared/cbor.mjs";
import {
  binaryToDocumentId,
  canonicalTreeId,
  interpretAsDocumentId,
  stringifyAutomergeUrl,
  treeIdForDocument,
} from "../shared/automerge-url.mjs";
import { concat } from "./doc-store.mjs";

// Direct Automerge sync client for Pages browsers and peers.
//
// Each open document holds one Automerge document in memory (no Repo mirror,
// no Sedimentree record translation) and speaks Pages' plain Automerge sync
// frames (sync/wire.mjs) with one host connection. Local persistence uses
// DocStore (snapshot plus incremental chunks) serialized per document.

// Refusals that a resend of the same changes would meet again. Later rounds
// acknowledge the host's history without advertising the refused heads.
const TERMINAL_REFUSALS = new Set([
  "actor_claimed",
  "history_capacity",
  "invalid_block",
  "malformed_change",
]);

/**
 * Typed client/storage error carrying a stable `code` and `operation`.
 */
export class SyncClientError extends Error {
  /**
   * @param {string} operation
   * @param {string} code
   * @param {string} message
   * @param {boolean} [retryable]
   * @param {{ cause?: unknown }} [options]
   */
  constructor(operation, code, message, retryable = false, options) {
    super(message, options);
    this.name = "SyncClientError";
    this.operation = operation;
    this.code = code;
    this.retryable = retryable;
    /** @type {Record<string, unknown> | undefined} */
    this.refusal = undefined;
  }
}

/**
 * Dependency-recovery state machine for a single document's sync rounds.
 * One fresh handshake per attempt. Repetition requires an explicit new attempt;
 * it is not evidence that any local history may be discarded.
 * @param {"ready" | "retrying" | "suspended" | "blocked"} state
 * @param {"start" | "complete" | "connect" | "suspend" | "resume" | "missing" | "stop"} event
 * @returns {"ready" | "retrying" | "suspended" | "blocked"}
 */
export function dependencyRecoveryStep(state, event) {
  if (event === "start") return state === "retrying" || state === "suspended" ? state : "ready";
  if (event === "complete" || event === "connect") return "ready";
  if (event === "suspend") return state === "retrying" ? "suspended" : state;
  if (event === "resume") return state === "suspended" ? "retrying" : state;
  if (event === "missing") return state === "ready" ? "retrying" : "blocked";
  return "blocked";
}

/** @typedef {import("./doc-store.mjs").DocStore} DocStore */
/** @typedef {import("./wire.mjs").WireFrame} WireFrame */
/** @typedef {import("./wire.mjs").WireTransport} WireTransport */

/** @typedef {Record<string, unknown>} ClientDocContent */
/** @typedef {A.Doc<ClientDocContent>} ClientDoc */

/**
 * @typedef {{
 *   before: ClientDoc;
 *   after: ClientDoc;
 *   source: A.PatchSource | "rollback";
 * }} ClientPatchInfo
 */

/** @typedef {{ kind: string; id: string; path: string[] }} SyncPeer */
/** @typedef {"complete" | "failed" | "no-peers"} SyncOutcome */
/** @typedef {"complete" | "failed" | "unavailable"} SyncPeerOutcome */
/** @typedef {{ peer: SyncPeer; outcome: SyncPeerOutcome }} SyncPeerResult */

/**
 * @typedef {{
 *   roundId?: string;
 *   checkpoint: { heads: string[] };
 *   outcome: SyncOutcome;
 *   peers: SyncPeerResult[];
 * }} SyncResult
 */

/**
 * @typedef {{
 *   resolve: (result: SyncResult) => void;
 *   reject: (error: unknown) => void;
 * }} SyncWaiter
 */

/**
 * @typedef {Readonly<{
 *   code: string;
 *   message: string;
 *   fatal: boolean;
 *   doc: string;
 *   r?: number;
 *   correlated: boolean;
 * }>} SyncRefusalEvent
 */

/**
 * Method syntax keeps `clear` bivariant so custom timer handles (e.g. test turn
 * timers) assign without widening to `any`.
 * @typedef {{
 *   set(fn: () => void, ms: number): unknown;
 *   clear(timer: unknown): void;
 * }} SyncTimer
 */

/**
 * @typedef {{
 *   change: { handle: ClientHandle; doc: ClientDoc; patches: A.Patch[]; patchInfo: ClientPatchInfo };
 *   "ephemeral-message": { handle: ClientHandle; senderId: string; sender: SyncPeer; message: unknown };
 *   delete: { handle: ClientHandle };
 * }} ClientHandleEventMap
 */

/** @typedef {(payload: unknown) => void} ClientHandleListener */

/**
 * @typedef {{
 *   id: string;
 *   doc: ClientDoc | null;
 *   persisted: boolean;
 *   failure: unknown;
 *   refusedTerminal: boolean;
 *   held: number;
 *   scheduledSync: number;
 *   scheduleSeq: number;
 *   dirty: boolean;
 *   deleted: boolean;
 *   handles: Set<ClientHandle>;
 *   queue: Promise<unknown>;
 *   sync: {
 *     state: A.SyncState;
 *     recovery: "ready" | "retrying" | "suspended" | "blocked";
 *     inflight: number | null;
 *     again: boolean;
 *     waiters: SyncWaiter[];
 *     has: boolean | undefined;
 *     timer: unknown;
 *   };
 * }} TreeState
 */

export class ClientHandle {
  /** @type {SyncClient} */
  #client;
  /** @type {string} */
  #treeId;
  /** @type {Map<string, Set<ClientHandleListener>>} */
  #listeners = new Map();
  /** @type {boolean} */
  #deleted = false;
  /** @type {ClientDoc | undefined} */
  #lastDoc = undefined;

  /**
   * @param {SyncClient} client
   * @param {string} treeId
   * @param {string} documentId
   */
  constructor(client, treeId, documentId) {
    this.#client = client;
    this.#treeId = treeId;
    this.documentId = documentId;
    this.url = stringifyAutomergeUrl(documentId);
  }

  /** @returns {boolean} */
  isReady() {
    return !this.#deleted && (this.#client._hasDoc(this.#treeId) || this.#lastDoc !== undefined);
  }

  /** @returns {boolean} */
  isDeleted() {
    return this.#deleted;
  }

  /** @returns {Promise<void>} */
  async whenReady() {
    if (this.isReady()) return;
    await this.#client.find(this.documentId);
  }

  /** @returns {ClientDoc | undefined} */
  doc() {
    if (this.#deleted) return undefined;
    const current = this.#client._docOf(this.#treeId);
    if (current !== undefined) this.#lastDoc = current;
    return this.#lastDoc;
  }

  /** @returns {string[]} */
  heads() {
    const current = this.doc();
    return current ? A.getHeads(current) : [];
  }

  /**
   * Apply a local Automerge change synchronously, notify listeners, persist
   * asynchronously, and schedule outbound sync. Returns a promise that resolves
   * once persisted or rejects if local persistence fails.
   * @param {A.ChangeFn<ClientDocContent>} callback
   * @param {A.ChangeOptions<ClientDocContent>} [options]
   * @returns {Promise<void>}
   */
  change(callback, options) {
    if (this.#deleted) throw new SyncClientError("change", "deleted", "Document is deleted");
    return this.#client._change(this.#treeId, this, callback, options);
  }

  /**
   * Transform the document directly (e.g. `A.change`, `A.merge`,
   * `A.loadIncremental`), persist added changes, and schedule outbound sync.
   * @param {(doc: ClientDoc) => ClientDoc | null | undefined | void} callback
   * @returns {Promise<void>}
   */
  async update(callback) {
    if (this.#deleted) throw new SyncClientError("update", "deleted", "Document is deleted");
    await this.#client._update(this.#treeId, callback);
  }

  /**
   * Broadcast a CBOR-encoded ephemeral payload (presence, etc.) over the active
   * host socket.
   * @param {unknown} message
   */
  broadcast(message) {
    if (this.#deleted) return;
    this.#client._broadcast(this.#treeId, message);
  }

  /**
   * @template {keyof ClientHandleEventMap} K
   * @param {K} event
   * @param {(payload: ClientHandleEventMap[K]) => void} listener
   * @returns {this}
   */
  on(event, listener) {
    let set = this.#listeners.get(event);
    if (!set) {
      set = new Set();
      this.#listeners.set(event, set);
    }
    set.add(/** @type {ClientHandleListener} */ (listener));
    return this;
  }

  /**
   * @template {keyof ClientHandleEventMap} K
   * @param {K} event
   * @param {(payload: ClientHandleEventMap[K]) => void} listener
   * @returns {this}
   */
  once(event, listener) {
    /** @param {ClientHandleEventMap[K]} payload */
    const wrapped = (payload) => {
      this.off(event, wrapped);
      listener(payload);
    };
    return this.on(event, wrapped);
  }

  /**
   * @template {keyof ClientHandleEventMap} K
   * @param {K} event
   * @param {(payload: ClientHandleEventMap[K]) => void} listener
   * @returns {this}
   */
  off(event, listener) {
    this.#listeners.get(event)?.delete(/** @type {ClientHandleListener} */ (listener));
    return this;
  }

  /**
   * @template {keyof ClientHandleEventMap} K
   * @param {K} event
   * @param {ClientHandleEventMap[K]} payload
   */
  _emit(event, payload) {
    const set = this.#listeners.get(event);
    if (!set) return;
    for (const listener of Array.from(set)) listener(payload);
  }

  _markDeleted() {
    if (this.#deleted) return;
    this.#deleted = true;
    this.#lastDoc = undefined;
    this._emit("delete", { handle: this });
    this.#listeners.clear();
  }

  /** @param {ClientDoc | null | undefined} doc */
  _snapshotDoc(doc) {
    if (!this.#deleted && doc !== undefined && doc !== null) this.#lastDoc = doc;
  }
}

export class SyncClient {
  #opts;
  #store;
  /** @type {Map<string, TreeState>} */
  #trees = new Map();
  /** @type {Map<string, ClientHandle>} */
  #handles = new Map();
  /** @type {Map<string, Promise<void>>} */
  #deleting = new Map();
  #closed = false;
  #round = 0;
  /** @type {{ transport: WireTransport; hostId: string } | null} */
  #conn = null;
  #frame = 0;
  #peerId;
  stats = { compactions: 0 };

  /**
   * Use `SyncClient.load`, which loads persisted trees from `store` first.
   * @param {{
   *   store: DocStore;
   *   maxRecordBytes?: number;
   *   maxSnapshotBytes?: number;
   *   syncTimeoutMs?: number;
   *   syncTimer?: SyncTimer;
   *   scheduleLocalSync?: (id: string, start: () => void) => void;
   *   onRefusal?: (refusal: SyncRefusalEvent) => void;
   *   peerId?: string;
   * }} options
   */
  constructor(options) {
    /** @type {SyncTimer} */
    const defaultTimer = {
      set: (fire, ms) => setTimeout(fire, ms),
      clear: (timer) =>
        clearTimeout(/** @type {ReturnType<typeof setTimeout> | undefined} */ (timer)),
    };
    this.#opts = {
      maxRecordBytes: options.maxRecordBytes ?? 16 * 1024 * 1024,
      maxSnapshotBytes: options.maxSnapshotBytes ?? 16 * 1024 * 1024,
      syncTimeoutMs: options.syncTimeoutMs ?? 10_000,
      syncTimer: options.syncTimer ?? defaultTimer,
      scheduleLocalSync: options.scheduleLocalSync ?? ((_id, start) => queueMicrotask(start)),
      onRefusal: options.onRefusal ?? (() => {}),
    };
    this.#store = options.store;
    this.#peerId = options.peerId ?? `client-${crypto.randomUUID()}`;
  }

  /**
   * Open a SyncClient over `store`, loading every persisted document and sync
   * state into memory.
   * @param {ConstructorParameters<typeof SyncClient>[0]} options
   * @returns {Promise<SyncClient>}
   */
  static async load(options) {
    const client = new SyncClient(options);
    await client.#loadAll();
    return client;
  }

  async #loadAll() {
    for (const id of await this.#store.ids()) {
      const stored = await this.#store.read(id);
      if (!stored) continue;
      const tree = this.#tree(id);
      tree.persisted = true;
      tree.sync.state = decodeSyncState(await this.#store.syncState(id));
      const joined = concat(
        [stored.snapshot, ...stored.chunks].filter(
          /** @returns {part is Uint8Array} */ (part) => part !== null,
        ),
      );
      if (joined.byteLength) tree.doc = A.load(joined);
    }
  }

  // ---- Document handles -----------------------------------------------------

  /**
   * Create a new document locally, persist it, and return its handle.
   * @param {ClientDocContent} [initialValue]
   * @param {{ docId?: string | Uint8Array }} [options]
   * @returns {Promise<ClientHandle>}
   */
  async create(initialValue, options = {}) {
    this.#assertOpen("create");
    const docId = options.docId
      ? interpretAsDocumentId(options.docId)
      : binaryToDocumentId(crypto.getRandomValues(new Uint8Array(32)));
    const id = treeIdForDocument(docId);
    if (this.#deleting.has(id))
      throw new SyncClientError("create", "deleted", "Deletion in progress", true);
    const existing = this.#trees.get(id);
    if (existing && hasData(existing))
      throw new SyncClientError("create", "conflict", "Document already exists");
    const doc = initialValue === undefined ? A.init() : A.from(initialValue);
    const saved = A.save(doc);
    A.free(doc);
    await this.store(id, saved);
    return this.#handleFor(id, docId);
  }

  /**
   * Import serialized Automerge bytes (`A.save(doc)`) into this replica.
   * @param {Uint8Array} bytes
   * @param {{ docId?: string | Uint8Array }} [options]
   * @returns {Promise<ClientHandle>}
   */
  async import(bytes, options = {}) {
    this.#assertOpen("import");
    const docId = options.docId
      ? interpretAsDocumentId(options.docId)
      : binaryToDocumentId(crypto.getRandomValues(new Uint8Array(32)));
    const id = treeIdForDocument(docId);
    await this.store(id, bytes.slice());
    return this.#handleFor(id, docId);
  }

  /**
   * Synchronous lookup state probe for callers checking whether a document is
   * already loaded locally.
   * @param {string | Uint8Array} rawId
   */
  findWithProgress(rawId) {
    const id = treeIdForDocument(interpretAsDocumentId(rawId));
    const state = this._hasDoc(id) ? "ready" : "unavailable";
    return {
      peek: () => ({ state }),
    };
  }

  /**
   * Open a document by DocumentId, Automerge URL, UUID, or raw bytes.
   * Resolves immediately when local bytes exist (kicking sync in the
   * background if connected); otherwise synchronizes once with the host and
   * throws `Document <docId> is unavailable` when absent or unreachable.
   * @param {string | Uint8Array} rawId
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<ClientHandle>}
   */
  async find(rawId, options = {}) {
    this.#assertOpen("find");
    options.signal?.throwIfAborted();
    const docId = interpretAsDocumentId(rawId);
    const id = treeIdForDocument(docId);
    if (this.#deleting.has(id))
      throw new SyncClientError("open", "deleted", "Deletion in progress", true);
    const tree = this.#tree(id);
    const handle = this.#handleFor(id, docId);
    if (hasData(tree)) {
      if (this.#conn) this.#kick(tree, false);
      return handle;
    }
    if (!this.#conn) {
      this.#releaseUnusedHandle(tree, handle);
      throw new Error(`Document ${docId} is unavailable`);
    }
    const result = await this.#synchronize(tree, options);
    if (!hasData(tree)) {
      this.#releaseUnusedHandle(tree, handle);
      throw new Error(
        result.outcome === "failed" || result.outcome === "no-peers"
          ? `Document ${docId} is unavailable`
          : `Document ${docId} is unavailable`,
      );
    }
    return handle;
  }

  /**
   * Merge an Automerge snapshot or change chunk into `rawId`, persist it, and
   * schedule outbound sync. Snapshots (chunk type 0) are bounded by
   * `maxSnapshotBytes`; loose changes (chunk type 1) by `maxRecordBytes`.
   * @param {string | Uint8Array} rawId
   * @param {Uint8Array | ClientDoc} input
   * @returns {Promise<void>}
   */
  async store(rawId, input) {
    this.#assertOpen("store");
    const id = treeIdForDocument(rawId);
    if (this.#deleting.has(id))
      throw new SyncClientError("store", "deleted", "Deletion in progress", true);
    /** @type {Uint8Array} */
    let blob;
    try {
      blob = input instanceof Uint8Array ? input.slice() : A.save(input);
    } catch (error) {
      throw new SyncClientError("store", "invalid-record", "Invalid Automerge input", false, {
        cause: error,
      });
    }
    if (!blob.byteLength)
      throw new SyncClientError("store", "invalid-record", "Empty Automerge payload");
    const isDocumentChunk = isAutomergeDocumentChunk(blob);
    const limit = isDocumentChunk ? this.#opts.maxSnapshotBytes : this.#opts.maxRecordBytes;
    if (blob.byteLength > limit)
      throw new SyncClientError("store", "invalid-record", "Record exceeds its size limit");

    const tree = this.#tree(id);
    tree.refusedTerminal = false;
    const before = tree.doc;
    const base = before ?? A.init();
    const beforeHeads = A.getHeads(base);
    /** @type {A.Patch[]} */
    let patches = [];
    /** @type {A.PatchInfo<ClientDocContent> | null} */
    let patchInfo = null;
    let next;
    try {
      next = A.loadIncremental(base, blob, {
        patchCallback(p, info) {
          patches = p;
          patchInfo = info;
        },
      });
    } catch (error) {
      if (!before) A.free(base);
      throw new SyncClientError("store", "invalid-record", "Invalid Automerge bytes", false, {
        cause: error,
      });
    }
    tree.doc = next;
    const added = A.getChangesSince(next, beforeHeads);
    const pending = A.getMissingDeps(next, []).length > 0;
    if (!added.length && !pending && !tree.failure) return;

    if (added.length) {
      tree.held += 1;
      if (tree.handles.size) {
        /** @type {ClientPatchInfo} */
        const info = patchInfo ?? { before: base, after: next, source: "loadIncremental" };
        for (const handle of Array.from(tree.handles))
          handle._emit("change", { handle, doc: next, patches, patchInfo: info });
      }
    }
    let persistError;
    let hadPersistError = false;
    try {
      if (added.length || pending) {
        await this.#enqueue(tree, () => this.#persist(tree, blob));
      } else if (tree.failure) {
        await this.#enqueue(tree, async () => {});
      }
    } catch (error) {
      persistError = error;
      hadPersistError = true;
    }
    let scheduleError;
    let hadScheduleError = false;
    if (added.length) {
      tree.held = Math.max(0, tree.held - 1);
      tree.sync.recovery = dependencyRecoveryStep(tree.sync.recovery, "start");
      tree.dirty = true;
      const token = ++tree.scheduleSeq;
      tree.scheduledSync = token;
      try {
        this.#opts.scheduleLocalSync(id, () => {
          if (tree.scheduledSync === token) tree.scheduledSync = 0;
          this.#kick(tree, false);
        });
      } catch (error) {
        if (tree.scheduledSync === token) tree.scheduledSync = 0;
        scheduleError = error;
        hadScheduleError = true;
      }
    }
    if (hadPersistError) throw persistError;
    if (hadScheduleError) throw scheduleError;
  }

  /**
   * Wait for queued local persistence for `ids` (or all loaded documents).
   * If a prior write failed, attempts to repair it by compacting the live
   * document; rejects with `code: "io"` only if repair still fails.
   * @param {Array<string | Uint8Array>} [ids]
   */
  async flush(ids) {
    this.#assertOpen("flush");
    const targets = ids ? ids.map(treeIdForDocument) : [...this.#trees.keys()];
    /** @type {unknown[]} */
    const errors = [];
    for (const id of targets) {
      const tree = this.#trees.get(id);
      if (!tree) continue;
      await tree.queue.catch(() => {});
      if (tree.failure && tree.doc && !tree.deleted) {
        await this.#enqueue(tree, async () => {}).catch(() => {});
      }
      if (tree.failure) errors.push(tree.failure);
    }
    if (errors.length)
      throw new SyncClientError("flush", "io", "Flush failed", true, {
        cause: errors[0],
      });
  }

  /**
   * Delete a document's local bytes and state.
   * @param {string | Uint8Array} rawId
   */
  async deleteLocal(rawId) {
    this.#assertOpen("delete");
    const id = treeIdForDocument(rawId);
    const tree = this.#trees.get(id);
    if (!tree) return;
    /** @type {() => void} */
    let release = () => {};
    this.#deleting.set(
      id,
      new Promise((r) => {
        release = r;
      }),
    );
    try {
      this.#trees.delete(id);
      this.#handles.delete(id);
      tree.deleted = true;
      this.#opts.syncTimer.clear(tree.sync.timer);
      for (const handle of Array.from(tree.handles)) handle._markDeleted();
      tree.handles.clear();
      for (const waiter of tree.sync.waiters.splice(0))
        waiter.reject(new SyncClientError("synchronize", "deleted", "Deleted"));
      await tree.queue.catch(() => {});
      await this.#store.remove(id);
      tree.doc = null;
    } finally {
      this.#deleting.delete(id);
      release();
    }
  }

  /** Close the connection, drain queued writes, and free Automerge handles. */
  async close() {
    if (this.#closed) return;
    this.#closed = true;
    /** @type {Promise<unknown>[]} */
    const tails = [];
    for (const tree of this.#trees.values()) {
      this.#opts.syncTimer.clear(tree.sync.timer);
      for (const waiter of tree.sync.waiters.splice(0))
        waiter.reject(new SyncClientError("synchronize", "closed", "Client is closed"));
      tails.push(tree.queue.catch((e) => e));
    }
    const results = await Promise.all(tails);
    this.#conn?.transport.close();
    this.#conn = null;
    for (const tree of this.#trees.values()) {
      for (const handle of tree.handles) handle._snapshotDoc(tree.doc);
      tree.doc = null;
    }
    this.#trees.clear();
    this.#handles.clear();
    const failure = results.find((r) => r instanceof Error);
    if (failure)
      throw new SyncClientError("close", "io", "Close drained a failed write", false, {
        cause: failure,
      });
  }

  /** Alias for `close()`. */
  shutdown() {
    return this.close();
  }

  // ---- Host connection ------------------------------------------------------

  /**
   * Attach the authenticated host socket (wire.mjs transport). One at a time.
   * @param {WireTransport} transport
   * @param {{ hostId?: string }} [options]
   */
  addConnection(transport, { hostId = "pages-host" } = {}) {
    this.#assertOpen("open");
    this.#conn?.transport.close();
    const conn = { transport, hostId };
    this.#conn = conn;
    for (const tree of this.#trees.values()) {
      tree.sync.state = A.decodeSyncState(A.encodeSyncState(tree.sync.state));
      tree.refusedTerminal = false;
      tree.sync.recovery = dependencyRecoveryStep(tree.sync.recovery, "connect");
      tree.sync.inflight = null;
      this.#opts.syncTimer.clear(tree.sync.timer);
    }
    transport.onMessage((frame) => {
      if (this.#conn === conn) this.#onFrame(frame);
    });
    transport.onClose(() => {
      if (this.#conn !== conn) return;
      this.#conn = null;
      for (const tree of this.#trees.values()) {
        tree.sync.inflight = null;
        this.#opts.syncTimer.clear(tree.sync.timer);
        this.#finishRound(tree, "failed");
      }
    });
    for (const tree of this.#trees.values())
      if (tree.handles.size || tree.dirty) this.#kick(tree, true);
  }

  get connected() {
    return this.#conn !== null;
  }

  /**
   * Current loaded Automerge document for `rawId`, or `null` when absent.
   * @param {string | Uint8Array} rawId
   * @returns {ClientDoc | null}
   */
  doc(rawId) {
    this.#assertOpen("doc");
    const id = treeIdForDocument(rawId);
    if (this.#deleting.has(id))
      throw new SyncClientError("open", "deleted", "Deletion in progress", true);
    return this.#trees.get(id)?.doc ?? null;
  }

  /**
   * Run one sync round for `rawId` and return its outcome.
   * @param {string | Uint8Array} rawId
   * @param {{ create?: boolean; signal?: AbortSignal }} [options]
   * @returns {Promise<SyncResult>}
   */
  async synchronizeTree(rawId, { create = false, signal } = {}) {
    this.#assertOpen("synchronize");
    const id = treeIdForDocument(rawId);
    if (this.#deleting.has(id))
      throw new SyncClientError("synchronize", "deleted", "Deletion in progress", true);
    if (!create && !this.#trees.has(id))
      return {
        outcome: "no-peers",
        peers: [],
        checkpoint: { heads: [] },
      };
    return this.#synchronize(this.#tree(id), { signal });
  }

  // ---- Internal handle bridge -----------------------------------------------

  /** @param {string} treeId */
  _hasDoc(treeId) {
    const tree = this.#trees.get(treeId);
    return !!tree && hasData(tree);
  }

  /** @param {string} treeId @returns {ClientDoc | undefined} */
  _docOf(treeId) {
    return this.#trees.get(treeId)?.doc ?? undefined;
  }

  /**
   * @param {string} treeId
   * @param {ClientHandle} sourceHandle
   * @param {A.ChangeFn<ClientDocContent>} callback
   * @param {A.ChangeOptions<ClientDocContent>} [options]
   * @returns {Promise<void>}
   */
  _change(treeId, sourceHandle, callback, options) {
    this.#assertOpen("change");
    const tree = this.#trees.get(treeId);
    if (!tree || tree.deleted || !tree.doc)
      throw new SyncClientError("change", "not-ready", "Document is not ready");
    const before = tree.doc;
    const beforeHeads = A.getHeads(before);
    /** @type {A.Patch[]} */
    let patches = [];
    /** @type {A.PatchInfo<ClientDocContent> | null} */
    let patchInfo = null;
    /** @type {A.ChangeOptions<ClientDocContent>} */
    const changeOpts = {
      ...options,
      patchCallback(p, info) {
        patches = p;
        patchInfo = info;
      },
    };
    const next = A.change(before, changeOpts, callback);
    if (next === before || sameHeads(beforeHeads, A.getHeads(next))) {
      tree.doc = next;
      return Promise.resolve();
    }
    const change = A.getLastLocalChange(next);
    if (!change) {
      tree.doc = next;
      return Promise.resolve();
    }
    if (change.byteLength > this.#opts.maxRecordBytes) {
      // A.change mutated the shared Automerge handle and marked `before` outdated;
      // clone a fresh handle at `beforeHeads` so later edits still work and the
      // refused change is never advertised to the host. Emit revert patches on a
      // microtask (after the caller's local-write guard exits) so editor views
      // redraw from `rolledBack`, and reject asynchronously so session `#write`
      // surfaces `localProblem`.
      const rolledBack = A.clone(A.view(next, beforeHeads), { actor: A.getActorId(next) });
      const revertPatches = A.diff(next, A.getHeads(next), beforeHeads);
      tree.doc = rolledBack;
      for (const handle of Array.from(tree.handles)) handle._snapshotDoc(rolledBack);
      queueMicrotask(() => {
        if (this.#closed || tree.deleted || tree.doc !== rolledBack) return;
        /** @type {ClientPatchInfo} */
        const info = { before: next, after: rolledBack, source: "rollback" };
        for (const handle of Array.from(tree.handles))
          handle._emit("change", {
            handle,
            doc: rolledBack,
            patches: revertPatches,
            patchInfo: info,
          });
      });
      return Promise.reject(
        new SyncClientError("store", "invalid-record", "Record exceeds its size limit"),
      );
    }
    tree.doc = next;
    tree.refusedTerminal = false;
    tree.held += 1;
    /** @type {ClientPatchInfo} */
    const info = patchInfo ?? { before, after: next, source: "change" };
    for (const handle of Array.from(tree.handles))
      handle._emit("change", { handle, doc: next, patches, patchInfo: info });

    // Persist asynchronously and release the sync hold via scheduleLocalSync.
    const releaseAndSchedule = () => {
      tree.held = Math.max(0, tree.held - 1);
      tree.sync.recovery = dependencyRecoveryStep(tree.sync.recovery, "start");
      tree.dirty = true;
      const token = ++tree.scheduleSeq;
      tree.scheduledSync = token;
      try {
        this.#opts.scheduleLocalSync(treeId, () => {
          if (tree.scheduledSync === token) tree.scheduledSync = 0;
          this.#kick(tree, false);
        });
      } catch {
        if (tree.scheduledSync === token) tree.scheduledSync = 0;
      }
    };
    const queued = this.#enqueue(tree, () => this.#persist(tree, change));
    const settled = queued.then(
      () => {
        releaseAndSchedule();
      },
      (error) => {
        releaseAndSchedule();
        throw error;
      },
    );
    tree.queue = settled;
    return settled;
  }

  /**
   * @param {string} treeId
   * @param {(doc: ClientDoc) => ClientDoc | null | undefined | void} callback
   */
  async _update(treeId, callback) {
    this.#assertOpen("update");
    const tree = this.#trees.get(treeId);
    if (!tree || tree.deleted || !tree.doc)
      throw new SyncClientError("update", "not-ready", "Document is not ready");
    const before = tree.doc;
    const beforeHeads = A.getHeads(before);
    const next = callback(before);
    if (!next || next === before || sameHeads(beforeHeads, A.getHeads(next))) {
      if (next) tree.doc = next;
      return;
    }
    const added = A.getChangesSince(next, beforeHeads);
    if (!added.length) {
      tree.doc = next;
      return;
    }
    for (const blob of added) {
      if (blob.byteLength > this.#opts.maxRecordBytes) {
        const rolledBack = A.clone(A.view(next, beforeHeads), { actor: A.getActorId(next) });
        tree.doc = rolledBack;
        for (const handle of Array.from(tree.handles)) handle._snapshotDoc(rolledBack);
        throw new SyncClientError("store", "invalid-record", "Record exceeds its size limit");
      }
    }
    const chunk = concat(added);
    tree.doc = next;
    tree.refusedTerminal = false;
    tree.held += 1;
    /** @type {ClientPatchInfo} */
    const info = { before, after: next, source: "change" };
    for (const handle of Array.from(tree.handles))
      handle._emit("change", { handle, doc: next, patches: [], patchInfo: info });
    let persistError;
    let hadPersistError = false;
    try {
      await this.#enqueue(tree, () => this.#persist(tree, chunk));
    } catch (error) {
      persistError = error;
      hadPersistError = true;
    }
    tree.held = Math.max(0, tree.held - 1);
    tree.sync.recovery = dependencyRecoveryStep(tree.sync.recovery, "start");
    tree.dirty = true;
    const token = ++tree.scheduleSeq;
    tree.scheduledSync = token;
    try {
      this.#opts.scheduleLocalSync(treeId, () => {
        if (tree.scheduledSync === token) tree.scheduledSync = 0;
        this.#kick(tree, false);
      });
    } catch {
      if (tree.scheduledSync === token) tree.scheduledSync = 0;
    }
    if (hadPersistError) throw persistError;
  }

  /**
   * @param {string} treeId
   * @param {unknown} message
   */
  _broadcast(treeId, message) {
    if (!this.#conn || this.#closed) return;
    const payload = new Uint8Array(cbor.encode(message));
    this.#conn.transport.send({
      t: "eph",
      doc: treeId,
      e: {
        messageId: crypto.randomUUID(),
        origin: { kind: "browser", id: this.#peerId },
        payload,
      },
    });
  }

  // ---- Sync protocol --------------------------------------------------------

  /** @returns {SyncPeer} */
  #peer() {
    return {
      kind: "pages-host",
      id: this.#conn?.hostId ?? "pages-host",
      path: [],
    };
  }

  /**
   * @param {TreeState} tree
   * @param {boolean} force
   */
  #kick(tree, force) {
    if (tree.deleted || this.#closed) return;
    if (!this.#conn) return this.#finishRound(tree, "no-peers");
    if (isHeld(tree)) {
      tree.sync.recovery = dependencyRecoveryStep(tree.sync.recovery, "suspend");
      tree.sync.again ||= force;
      return;
    }
    tree.sync.recovery = dependencyRecoveryStep(tree.sync.recovery, "resume");
    if (tree.sync.inflight !== null) {
      tree.sync.again = true;
      return;
    }
    /** @type {Uint8Array | null} */
    let m = null;
    /** @type {ClientDoc | null} */
    let tempInit = null;
    /** @type {ClientDoc | null} */
    let tempClone = null;
    try {
      const base = tree.doc ?? (tempInit = A.init());
      let source = base;
      if (tree.refusedTerminal) {
        // Acknowledge the host's history without advertising refused local heads.
        const heads = tree.sync.state.theirHeads ?? tree.sync.state.sharedHeads;
        tempClone = A.clone(
          A.view(base, A.hasHeads(base, heads) ? heads : tree.sync.state.sharedHeads),
        );
        source = tempClone;
      }
      if (tree.sync.recovery === "retrying" && tree.sync.state.theirHave != null) {
        tree.sync.state.theirHave = tree.sync.state.theirHave.map((have) => ({
          ...have,
          bloom: new Uint8Array(),
        }));
      }
      [tree.sync.state, m] = A.generateSyncMessage(source, tree.sync.state);
    } finally {
      if (tempClone) A.free(tempClone);
      if (tempInit) A.free(tempInit);
    }
    if (!m && !force) return this.#finishRound(tree, "complete");
    const r = ++this.#frame;
    tree.sync.inflight = r;
    tree.sync.again = false;
    this.#opts.syncTimer.clear(tree.sync.timer);
    tree.sync.timer = this.#opts.syncTimer.set(() => {
      if (tree.sync.inflight !== r) return;
      tree.sync.inflight = null;
      tree.sync.state = A.decodeSyncState(A.encodeSyncState(tree.sync.state));
      this.#finishRound(tree, "failed");
    }, this.#opts.syncTimeoutMs);
    if (
      tree.sync.timer &&
      typeof tree.sync.timer === "object" &&
      "unref" in tree.sync.timer &&
      typeof tree.sync.timer.unref === "function"
    ) {
      tree.sync.timer.unref();
    }
    this.#conn.transport.send({ t: "sync", doc: tree.id, m: m ?? null, r });
  }

  /** @param {WireFrame} frame */
  #onFrame(frame) {
    const tree = this.#trees.get(frame.doc);
    if (!tree || tree.deleted) return;
    if (frame.t === "eph") {
      if (!frame.sender || !tree.handles.size) return;
      /** @type {unknown} */
      let message;
      try {
        message = cbor.decode(frame.e.payload);
      } catch {
        return;
      }
      const sender = { kind: frame.sender.kind, id: frame.sender.id, path: [] };
      for (const handle of Array.from(tree.handles))
        handle._emit("ephemeral-message", {
          handle,
          senderId: sender.id,
          sender,
          message,
        });
      return;
    }
    if (frame.t === "refused") {
      const correlated = frame.r !== undefined && frame.r === tree.sync.inflight;
      const superseded = frame.r !== undefined && !correlated;
      if (correlated) {
        tree.sync.inflight = null;
        this.#opts.syncTimer.clear(tree.sync.timer);
      }
      if (!superseded) tree.sync.state = A.decodeSyncState(A.encodeSyncState(tree.sync.state));
      if (!superseded) tree.refusedTerminal = TERMINAL_REFUSALS.has(frame.code);
      /** @type {SyncRefusalEvent} */
      const refusal = Object.freeze({
        code: frame.code,
        message: frame.message,
        fatal: frame.fatal,
        doc: frame.doc,
        ...(frame.r !== undefined && { r: frame.r }),
        correlated,
      });
      try {
        this.#opts.onRefusal(refusal);
      } catch {}
      if (superseded) return;
      tree.sync.recovery = dependencyRecoveryStep(
        tree.sync.recovery,
        correlated && !frame.fatal && frame.code === "missing_dependencies" ? "missing" : "stop",
      );
      if (tree.sync.recovery === "retrying") {
        this.#kick(tree, true);
        return;
      }
      return this.#finishRound(tree, "failed");
    }
    const reply = frame.r !== undefined && frame.r === tree.sync.inflight;
    if (reply) {
      tree.sync.inflight = null;
      this.#opts.syncTimer.clear(tree.sync.timer);
      tree.sync.has = frame.has;
    }
    if (frame.m) this.#receive(tree, frame.m);
    if ((reply || frame.m) && !isHeld(tree)) this.#kick(tree, tree.sync.again);
  }

  /**
   * Apply an incoming Automerge sync message directly to `tree.doc`, emit
   * patches to active handles, and persist added changes or a cold snapshot.
   * @param {TreeState} tree
   * @param {Uint8Array} message
   */
  #receive(tree, message) {
    const cold = !hasData(tree);
    /** @type {Uint8Array | null} */
    let coldSnapshot = null;
    if (cold) {
      const decoded = A.decodeSyncMessage(message);
      const [chunk] = decoded.changes;
      if (
        decoded.changes.length === 1 &&
        chunk &&
        isAutomergeDocumentChunk(chunk) &&
        decoded.heads.length
      ) {
        coldSnapshot = chunk;
      }
    }
    const before = tree.doc;
    const base = before ?? A.init();
    const beforeHeads = A.getHeads(base);
    /** @type {A.Patch[]} */
    let patches = [];
    /** @type {A.PatchInfo<ClientDocContent> | null} */
    let patchInfo = null;
    const [next, nextState] = A.receiveSyncMessage(base, tree.sync.state, message, {
      patchCallback(p, info) {
        patches = p;
        patchInfo = info;
      },
    });
    tree.doc = next;
    tree.sync.state = nextState;
    const added = A.getChangesSince(next, beforeHeads);
    if (!added.length) return;

    if (tree.handles.size) {
      /** @type {ClientPatchInfo} */
      const info = patchInfo ?? { before: base, after: next, source: "receiveSyncMessage" };
      for (const handle of Array.from(tree.handles))
        handle._emit("change", { handle, doc: next, patches, patchInfo: info });
    }
    if (coldSnapshot) {
      const snapshot = coldSnapshot;
      const heads = [...A.getHeads(next)].sort();
      tree.persisted = true;
      void this.#enqueue(tree, () => this.#store.compact(tree.id, snapshot, heads)).catch(() => {});
    } else {
      void this.#enqueue(tree, () => this.#persist(tree, concat(added))).catch(() => {});
    }
  }

  /**
   * @param {TreeState} tree
   * @param {SyncOutcome} outcome
   */
  #finishRound(tree, outcome) {
    if (outcome === "complete" && tree.refusedTerminal) outcome = "failed";
    if (outcome === "complete") {
      tree.sync.recovery = dependencyRecoveryStep(tree.sync.recovery, "complete");
      tree.dirty = false;
      this.#saveSyncState(tree);
    } else tree.sync.recovery = dependencyRecoveryStep(tree.sync.recovery, "stop");
    if (!tree.sync.waiters.length) return;
    const roundId = String(++this.#round);
    const heads = headsOf(tree);
    /** @type {SyncPeerOutcome} */
    const peerOutcome =
      outcome === "failed" ? "failed" : tree.sync.has === false ? "unavailable" : "complete";
    /** @type {SyncPeerResult[]} */
    const peers = outcome === "no-peers" ? [] : [{ peer: this.#peer(), outcome: peerOutcome }];
    /** @type {SyncResult} */
    const result = { roundId, checkpoint: { heads }, outcome, peers };
    for (const waiter of tree.sync.waiters.splice(0)) waiter.resolve(copySyncResult(result));
  }

  /** @param {TreeState} tree */
  #saveSyncState(tree) {
    if (!tree.persisted) return;
    const encoded = A.encodeSyncState(tree.sync.state);
    void this.#enqueue(tree, () => this.#store.saveSyncState(tree.id, encoded)).catch(() => {});
  }

  /**
   * @param {TreeState} tree
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<SyncResult>}
   */
  #synchronize(tree, options) {
    this.#assertOpen("synchronize");
    options?.signal?.throwIfAborted();
    tree.refusedTerminal = false;
    if (tree.sync.inflight === null)
      tree.sync.recovery = dependencyRecoveryStep(tree.sync.recovery, "start");
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject };
      tree.sync.waiters.push(waiter);
      options?.signal?.addEventListener(
        "abort",
        () => {
          const i = tree.sync.waiters.indexOf(waiter);
          if (i >= 0) tree.sync.waiters.splice(i, 1);
          reject(options.signal?.reason);
        },
        { once: true },
      );
      if (!this.#conn) this.#finishRound(tree, "no-peers");
      else if (tree.sync.inflight === null) this.#kick(tree, true);
      else tree.sync.again = true;
    });
  }

  // ---- Persistence ----------------------------------------------------------

  /**
   * @param {TreeState} tree
   * @param {Uint8Array} chunk
   */
  async #persist(tree, chunk) {
    if (!tree.doc) return;
    await this.#store.append(tree.id, chunk, A.getHeads(tree.doc));
    tree.persisted = true;
    if (this.#store.wantsCompaction(tree.id) && tree.doc) {
      await this.#store.compact(tree.id, A.save(tree.doc), A.getHeads(tree.doc));
      this.stats.compactions++;
    }
  }

  /**
   * Serialize persistence per tree. A failed write is remembered: flush reports
   * it, and the next write first stores a full snapshot covering what failed.
   * @param {TreeState} tree
   * @param {() => Promise<unknown>} work
   */
  #enqueue(tree, work) {
    const run = tree.queue
      .catch(() => {})
      .then(async () => {
        if (tree.deleted) throw new SyncClientError("store", "deleted", "Deleted", true);
        try {
          if (tree.failure && tree.doc) {
            await this.#store.compact(tree.id, A.save(tree.doc), A.getHeads(tree.doc));
            tree.failure = null;
          }
          return await work();
        } catch (error) {
          tree.failure = error;
          throw error;
        }
      });
    tree.queue = run;
    return run;
  }

  /** @param {string} operation */
  #assertOpen(operation) {
    if (this.#closed) throw new SyncClientError(operation, "closed", "Client is closed");
  }

  /**
   * @param {string} id
   * @param {string} documentId
   * @returns {ClientHandle}
   */
  #handleFor(id, documentId) {
    let handle = this.#handles.get(id);
    if (!handle || handle.isDeleted()) {
      handle = new ClientHandle(this, id, documentId);
      this.#handles.set(id, handle);
      this.#tree(id).handles.add(handle);
    }
    return handle;
  }

  /**
   * @param {TreeState} tree
   * @param {ClientHandle} handle
   */
  #releaseUnusedHandle(tree, handle) {
    if (!hasData(tree) && this.#handles.get(tree.id) === handle) {
      tree.handles.delete(handle);
      this.#handles.delete(tree.id);
    }
  }

  /**
   * @param {string} id
   * @returns {TreeState}
   */
  #tree(id) {
    const canonical = canonicalTreeId(id);
    let tree = this.#trees.get(canonical);
    if (!tree) {
      tree = {
        id: canonical,
        doc: null,
        persisted: false,
        failure: null,
        refusedTerminal: false,
        held: 0,
        scheduledSync: 0,
        scheduleSeq: 0,
        dirty: false,
        deleted: false,
        handles: new Set(),
        queue: Promise.resolve(),
        sync: {
          state: A.initSyncState(),
          recovery: "ready",
          inflight: null,
          again: false,
          waiters: [],
          has: undefined,
          timer: null,
        },
      };
      this.#trees.set(canonical, tree);
    }
    return tree;
  }
}

// ---- Helpers ----------------------------------------------------------------

/** @param {TreeState} tree */
function isHeld(tree) {
  return tree.held > 0 || tree.scheduledSync !== 0;
}

/** @param {TreeState} tree */
function hasData(tree) {
  return !!tree.doc && A.getHeads(tree.doc).length > 0;
}

/** @param {TreeState} tree @returns {string[]} */
function headsOf(tree) {
  return tree.doc ? [...A.getHeads(tree.doc)].sort() : [];
}

/**
 * @param {string[]} left
 * @param {string[]} right
 */
function sameHeads(left, right) {
  return left.length === right.length && left.every((head, i) => head === right[i]);
}

/**
 * Automerge binary chunks start with magic `[0x85, 0x6f, 0x4a, 0x83]`, 4-byte
 * checksum, then chunk type (`0` = document snapshot, `1` = change).
 * @param {Uint8Array} bytes
 */
function isAutomergeDocumentChunk(bytes) {
  return (
    bytes.byteLength > 8 &&
    bytes[0] === 0x85 &&
    bytes[1] === 0x6f &&
    bytes[2] === 0x4a &&
    bytes[3] === 0x83 &&
    bytes[8] === 0
  );
}

/** @param {Uint8Array | null | undefined} bytes */
function decodeSyncState(bytes) {
  if (!bytes) return A.initSyncState();
  try {
    return A.decodeSyncState(bytes);
  } catch {
    return A.initSyncState();
  }
}

/**
 * @param {SyncResult} result
 * @returns {SyncResult}
 */
function copySyncResult(result) {
  return {
    ...result,
    checkpoint: { heads: [...result.checkpoint.heads] },
    peers: result.peers.map((p) => ({
      ...p,
      peer: { ...p.peer, path: [...p.peer.path] },
    })),
  };
}

export { binaryToDocumentId };
