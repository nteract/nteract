import * as A from "@automerge/automerge";
import { cbor } from "../shared/cbor.ts";
import {
  binaryToDocumentId,
  canonicalTreeId,
  interpretAsDocumentId,
  stringifyAutomergeUrl,
  treeIdForDocument,
} from "../shared/automerge-url.ts";
import { concat } from "./doc-store.ts";

// Direct Automerge sync client for Pages browsers and peers.
//
// Each open document holds one Automerge document in memory (no Repo mirror,
// no Sedimentree record translation) and speaks Pages' plain Automerge sync
// frames (sync/wire.ts) with one host connection. Local persistence uses
// DocStore (snapshot plus incremental chunks) serialized per document.

// Refusals that a resend of the same changes would meet again. Later rounds
// acknowledge the host's history without advertising the refused heads.
// A connection's principal and a document's type module are fixed while the
// socket is open, so `invalid_principal` and `request_rejected` belong here.
// `outdated_form` and `merge_conflict` judge merged content, so their verdict
// is stable only while the host's admission document is unchanged. A concurrent
// admitted edit can change it; treating both as terminal accepts that.
// A local write, an explicit `synchronizeTree` or a reconnect clears the latch.
const TERMINAL_REFUSALS = new Set([
  "actor_claimed",
  "history_capacity",
  "invalid_block",
  "invalid_principal",
  "invalid_state",
  "malformed_change",
  "merge_conflict",
  "outdated_form",
  "request_rejected",
  "schema_unsupported",
  "state_stale_view",
  "state_too_large",
  "unsupported_feature",
]);

/**
 * Typed client/storage error carrying a stable `code` and `operation`.
 */
export class SyncClientError extends Error {
  declare name;
  declare operation;
  declare code;
  declare retryable;
  declare refusal: Record<string, unknown> | undefined;

  constructor(
    operation: string,
    code: string,
    message: string,
    retryable: boolean = false,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "SyncClientError";
    this.operation = operation;
    this.code = code;
    this.retryable = retryable;

    this.refusal = undefined;
  }
}

/**
 * Dependency-recovery state machine for a single document's sync rounds.
 * One fresh handshake per attempt. Repetition requires an explicit new attempt;
 * it is not evidence that any local history may be discarded.
 */
export function dependencyRecoveryStep(
  state: "ready" | "retrying" | "suspended" | "blocked",
  event: "start" | "complete" | "connect" | "suspend" | "resume" | "missing" | "stop",
): "ready" | "retrying" | "suspended" | "blocked" {
  if (event === "start") return state === "retrying" || state === "suspended" ? state : "ready";
  if (event === "complete" || event === "connect") return "ready";
  if (event === "suspend") return state === "retrying" ? "suspended" : state;
  if (event === "resume") return state === "suspended" ? "retrying" : state;
  if (event === "missing") return state === "ready" ? "retrying" : "blocked";
  return "blocked";
}

export type DocStore = import("./doc-store.ts").DocStore;
export type WireFrame = import("./wire.ts").WireFrame;
export type WireTransport = import("./wire.ts").WireTransport;

export type ClientDocContent = Record<string, unknown>;
export type ClientDoc = A.Doc<ClientDocContent>;

type InboundSync = "opening" | { name: "catchingUp"; heads: string[] } | "live";

// The first host frontier belongs to this document on this socket. Test it
// against the replica BEFORE applying a frame: the frame that fills the gap
// is history too. A no-op reply can establish the frontier without a change.
function inboundSyncStep(
  state: InboundSync,
  event: "connect" | import("./wire.ts").SyncWireFrame,
  doc: ClientDoc | null,
): InboundSync {
  if (event === "connect") return "opening";
  if (state === "live") return state;
  if (state === "opening") {
    const heads = event.heads;
    if (!event.has || !heads?.length || !heads.every((head) => /^[0-9a-f]{64}$/.test(head)))
      return state;
    state = { name: "catchingUp", heads };
  }
  return doc && A.hasHeads(doc, state.heads) ? "live" : state;
}

export type ClientPatchInfo = {
  before: ClientDoc;
  after: ClientDoc;
  source: A.PatchSource | "rollback";
};

export type SyncPeer = { kind: string; id: string; path: string[] };
export type SyncOutcome = "complete" | "failed" | "no-peers";
export type SyncPeerOutcome = "complete" | "failed" | "unavailable";
export type SyncPeerResult = { peer: SyncPeer; outcome: SyncPeerOutcome };

export type SyncResult = {
  roundId?: string;
  checkpoint: { heads: string[] };
  outcome: SyncOutcome;
  peers: SyncPeerResult[];
};

export type SyncWaiter = {
  resolve: (result: SyncResult) => void;
  reject: (error: unknown) => void;
};

export type SyncRefusalEvent = Readonly<{
  code: string;
  message: string;
  fatal: boolean;
  doc: string;
  r?: number;
  correlated: boolean;
}>;

/**
 * Method syntax keeps `clear` bivariant so custom timer handles (e.g. test turn
 * timers) assign without widening to `any`.
 */
export type SyncTimer = {
  set(fn: () => void, ms: number): unknown;
  clear(timer: unknown): void;
};

export type ClientHandleEventMap = {
  change: {
    handle: ClientHandle;
    doc: ClientDoc;
    patches: A.Patch[];
    patchInfo: ClientPatchInfo;
    catchUp?: boolean;
  };
  "ephemeral-message": {
    handle: ClientHandle;
    senderId: string;
    sender: SyncPeer;
    message: unknown;
  };
  acked: { handle: ClientHandle; heads: string[] };
  delete: { handle: ClientHandle };
};

export type ClientHandleListener = (payload: unknown) => void;

export type TreeState = {
  id: string;
  doc: ClientDoc | null;
  /** Last host-confirmed frontier (`frame.heads`) fully present in `doc`. */
  ackedHeads: string[] | null;
  persisted: boolean;
  failure: unknown;
  refusedTerminal: boolean;
  /** Incremented only on local writes (`store`/`change`/`update`), never on
   * incoming remote sync frames, so an in-flight terminal refusal isn't
   * mistaken for a corrective local edit when a peer's change arrives. */
  localWriteSeq: number;
  held: number;
  scheduledSync: number;
  scheduleSeq: number;
  dirty: boolean;
  deleted: boolean;
  handles: Set<ClientHandle>;
  /** `find` calls asking the host for this document now, or waiting for it. */
  finds: number;
  queue: Promise<unknown>;
  sync: {
    state: A.SyncState;
    inbound: InboundSync;
    recovery: "ready" | "retrying" | "suspended" | "blocked";
    inflight: number | null;
    inflightLocalSeq: number | null;
    again: boolean;
    waiters: SyncWaiter[];
    has: boolean | undefined;
    timer: unknown;
  };
};

export class ClientHandle {
  declare documentId;
  declare url;

  #client: SyncClient;

  #treeId: string;

  #listeners: Map<string, Set<ClientHandleListener>> = new Map();

  #deleted: boolean = false;

  #lastDoc: ClientDoc | undefined = undefined;

  constructor(client: SyncClient, treeId: string, documentId: string) {
    this.#client = client;
    this.#treeId = treeId;
    this.documentId = documentId;
    this.url = stringifyAutomergeUrl(documentId);
  }

  isReady(): boolean {
    return !this.#deleted && (this.#client._hasDoc(this.#treeId) || this.#lastDoc !== undefined);
  }

  isDeleted(): boolean {
    return this.#deleted;
  }

  async whenReady(): Promise<void> {
    if (this.isReady()) return;
    await this.#client.find(this.documentId);
  }

  doc(): ClientDoc | undefined {
    if (this.#deleted) return undefined;
    const current = this.#client._docOf(this.#treeId);
    if (current !== undefined) this.#lastDoc = current;
    return this.#lastDoc;
  }

  heads(): string[] {
    const current = this.doc();
    return current ? A.getHeads(current) : [];
  }

  ackedHeads(): string[] | null {
    if (this.#deleted) return null;
    return this.#client.ackedHeads(this.documentId);
  }

  hasUnackedLocalChanges(): boolean {
    if (this.#deleted) return false;
    return this.#client.hasUnackedLocalChanges(this.documentId);
  }

  ackedDoc(): ClientDoc | undefined {
    const current = this.doc();
    if (!current) return undefined;
    const heads = this.ackedHeads();
    if (heads && heads.length > 0 && A.hasHeads(current, heads)) return A.view(current, heads);
    return undefined;
  }

  /**
   * Apply a local Automerge change synchronously, notify listeners, persist
   * asynchronously, and schedule outbound sync. Returns a promise that resolves
   * once persisted or rejects if local persistence fails.
   */
  change(
    callback: A.ChangeFn<ClientDocContent>,
    options?: A.ChangeOptions<ClientDocContent>,
  ): Promise<void> {
    if (this.#deleted) throw new SyncClientError("change", "deleted", "Document is deleted");
    return this.#client._change(this.#treeId, callback, options);
  }

  /**
   * Transform the document directly (e.g. `A.change`, `A.merge`,
   * `A.loadIncremental`), persist added changes, and schedule outbound sync.
   */
  async update(callback: (doc: ClientDoc) => ClientDoc | null | undefined | void): Promise<void> {
    if (this.#deleted) throw new SyncClientError("update", "deleted", "Document is deleted");
    await this.#client._update(this.#treeId, callback);
  }

  /**
   * Broadcast a CBOR-encoded ephemeral payload (presence, etc.) over the active
   * host socket.
   */
  broadcast(message: unknown) {
    if (this.#deleted) return;
    this.#client._broadcast(this.#treeId, message);
  }

  on<K extends keyof ClientHandleEventMap>(
    event: K,
    listener: (payload: ClientHandleEventMap[K]) => void,
  ): this {
    let set = this.#listeners.get(event);
    if (!set) {
      set = new Set();
      this.#listeners.set(event, set);
    }
    set.add(listener as ClientHandleListener);
    return this;
  }

  once<K extends keyof ClientHandleEventMap>(
    event: K,
    listener: (payload: ClientHandleEventMap[K]) => void,
  ): this {
    const wrapped = (payload: ClientHandleEventMap[K]) => {
      this.off(event, wrapped);
      listener(payload);
    };
    return this.on(event, wrapped);
  }

  off<K extends keyof ClientHandleEventMap>(
    event: K,
    listener: (payload: ClientHandleEventMap[K]) => void,
  ): this {
    this.#listeners.get(event)?.delete(listener as ClientHandleListener);
    return this;
  }

  _emit<K extends keyof ClientHandleEventMap>(event: K, payload: ClientHandleEventMap[K]) {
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

  _snapshotDoc(doc: ClientDoc | null | undefined) {
    if (!this.#deleted && doc !== undefined && doc !== null) this.#lastDoc = doc;
  }
}

export class SyncClient {
  #opts;
  #store;

  #trees: Map<string, TreeState> = new Map();

  #handles: Map<string, ClientHandle> = new Map();

  #deleting: Map<string, Promise<void>> = new Map();
  #closed = false;
  #round = 0;

  #conn: { transport: WireTransport; hostId: string } | null = null;
  #frame = 0;
  #peerId;
  stats = { compactions: 0 };

  /**
   * Use `SyncClient.load`, which loads persisted trees from `store` first.
   */
  constructor(options: {
    store: DocStore;
    maxRecordBytes?: number;
    maxSnapshotBytes?: number;
    syncTimeoutMs?: number;
    syncTimer?: SyncTimer;
    scheduleLocalSync?: (id: string, start: () => void) => void;
    onRefusal?: (refusal: SyncRefusalEvent) => void;
    peerId?: string;
  }) {
    const defaultTimer: SyncTimer = {
      set: (fire, ms) => setTimeout(fire, ms),
      clear: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout> | undefined),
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
   */
  static async load(options: ConstructorParameters<typeof SyncClient>[0]): Promise<SyncClient> {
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
      tree.ackedHeads = await this.#store.ackedHeads(id);
      const joined = concat(
        [stored.snapshot, ...stored.chunks].filter((part): part is Uint8Array => part !== null),
      );
      if (joined.byteLength) tree.doc = A.load(joined);
    }
  }

  // ---- Document handles -----------------------------------------------------

  /**
   * Create a new document locally, persist it, and return its handle.
   */
  async create(
    initialValue?: ClientDocContent,
    options: { docId?: string | Uint8Array } = {},
  ): Promise<ClientHandle> {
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
   */
  async import(
    bytes: Uint8Array,
    options: { docId?: string | Uint8Array } = {},
  ): Promise<ClientHandle> {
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
   */
  findWithProgress(rawId: string | Uint8Array) {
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
   *
   * With `onMissing`, a host that answers without a document calls it, and
   * `find` stays pending. The host holds none, or serves one that is still
   * empty; either way it sends the document's first change to a connection
   * that asked and may read it, and `find` resolves then. The wait ends only
   * with that, with `signal`, or with the document's deletion here.
   */
  async find(
    rawId: string | Uint8Array,
    options: { signal?: AbortSignal | undefined; onMissing?: (() => void) | undefined } = {},
  ): Promise<ClientHandle> {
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
    tree.finds++;
    try {
      const { outcome } = await this.#synchronize(tree, options);
      if (!hasData(tree)) {
        if (!options.onMissing || outcome !== "complete")
          throw new Error(`Document ${docId} is unavailable`);
        // Before telling the caller, so nothing arrives unheard. The tree
        // keeps the handle, so a new connection asks for the document again.
        const arrival = arrived(handle, options.signal);
        options.onMissing();
        await arrival;
      }
      return handle;
    } finally {
      tree.finds--;
      this.#releaseUnusedHandle(tree, handle);
    }
  }

  /**
   * Merge an Automerge snapshot or change chunk into `rawId`, persist it, and
   * schedule outbound sync. Snapshots (chunk type 0) are bounded by
   * `maxSnapshotBytes`; loose changes (chunk type 1) by `maxRecordBytes`.
   */
  async store(rawId: string | Uint8Array, input: Uint8Array | ClientDoc): Promise<void> {
    this.#assertOpen("store");
    const id = treeIdForDocument(rawId);
    if (this.#deleting.has(id))
      throw new SyncClientError("store", "deleted", "Deletion in progress", true);

    let blob: Uint8Array;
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
    const before = tree.doc;
    const base = before ?? A.init();
    const beforeHeads = A.getHeads(base);

    let patches: A.Patch[] = [];

    let patchInfo: A.PatchInfo<ClientDocContent> | null = null;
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
      tree.refusedTerminal = false;
      tree.localWriteSeq += 1;
      tree.held += 1;
      if (tree.handles.size) {
        const info: ClientPatchInfo = patchInfo ?? {
          before: base,
          after: next,
          source: "loadIncremental",
        };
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
   */
  async flush(ids?: Array<string | Uint8Array>) {
    this.#assertOpen("flush");
    const targets = ids ? ids.map(treeIdForDocument) : [...this.#trees.keys()];

    const errors: unknown[] = [];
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
   */
  async deleteLocal(rawId: string | Uint8Array) {
    this.#assertOpen("delete");
    const id = treeIdForDocument(rawId);
    const tree = this.#trees.get(id);
    if (!tree) return;

    let release: () => void = () => {};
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

    const tails: Promise<unknown>[] = [];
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
   * Attach the authenticated host socket (wire.ts transport). One at a time.
   */
  addConnection(transport: WireTransport, { hostId = "pages-host" }: { hostId?: string } = {}) {
    this.#assertOpen("open");
    this.#conn?.transport.close();
    const conn = { transport, hostId };
    this.#conn = conn;
    for (const tree of this.#trees.values()) {
      tree.sync.state = A.decodeSyncState(A.encodeSyncState(tree.sync.state));
      tree.sync.inbound = inboundSyncStep(tree.sync.inbound, "connect", tree.doc);
      tree.refusedTerminal = false;
      tree.sync.recovery = dependencyRecoveryStep(tree.sync.recovery, "connect");
      tree.sync.inflight = null;
      tree.sync.inflightLocalSeq = null;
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
        tree.sync.inflightLocalSeq = null;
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
   */
  doc(rawId: string | Uint8Array): ClientDoc | null {
    this.#assertOpen("doc");
    const id = treeIdForDocument(rawId);
    if (this.#deleting.has(id))
      throw new SyncClientError("open", "deleted", "Deletion in progress", true);
    return this.#trees.get(id)?.doc ?? null;
  }

  /**
   * Run one sync round for `rawId` and return its outcome.
   */
  async synchronizeTree(
    rawId: string | Uint8Array,
    { create = false, signal }: { create?: boolean; signal?: AbortSignal } = {},
  ): Promise<SyncResult> {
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

  _hasDoc(treeId: string) {
    const tree = this.#trees.get(treeId);
    return !!tree && hasData(tree);
  }

  _docOf(treeId: string): ClientDoc | undefined {
    return this.#trees.get(treeId)?.doc ?? undefined;
  }

  _change(
    treeId: string,
    callback: A.ChangeFn<ClientDocContent>,
    options?: A.ChangeOptions<ClientDocContent>,
  ): Promise<void> {
    this.#assertOpen("change");
    const tree = this.#trees.get(treeId);
    if (!tree || tree.deleted || !tree.doc)
      throw new SyncClientError("change", "not-ready", "Document is not ready");
    const before = tree.doc;
    const beforeHeads = A.getHeads(before);

    let patches: A.Patch[] = [];

    let patchInfo: A.PatchInfo<ClientDocContent> | null = null;

    const changeOpts: A.ChangeOptions<ClientDocContent> = {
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

        const info: ClientPatchInfo = { before: next, after: rolledBack, source: "rollback" };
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
    tree.localWriteSeq += 1;
    tree.held += 1;

    const info: ClientPatchInfo = patchInfo ?? { before, after: next, source: "change" };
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

  async _update(treeId: string, callback: (doc: ClientDoc) => ClientDoc | null | undefined | void) {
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
    tree.localWriteSeq += 1;
    tree.held += 1;

    const info: ClientPatchInfo = { before, after: next, source: "change" };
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

  _broadcast(treeId: string, message: unknown) {
    if (!this.#conn || this.#closed) return;
    const payload = cbor.encode(message);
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

  #peer(): SyncPeer {
    return {
      kind: "pages-host",
      id: this.#conn?.hostId ?? "pages-host",
      path: [],
    };
  }

  #kick(tree: TreeState, force: boolean) {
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

    let m: Uint8Array | null = null;

    let tempInit: ClientDoc | null = null;

    let tempClone: ClientDoc | null = null;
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
    tree.sync.inflightLocalSeq = tree.localWriteSeq;
    tree.sync.again = false;
    this.#opts.syncTimer.clear(tree.sync.timer);
    tree.sync.timer = this.#opts.syncTimer.set(() => {
      if (tree.sync.inflight !== r) return;
      tree.sync.inflight = null;
      tree.sync.inflightLocalSeq = null;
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

  #onFrame(frame: WireFrame) {
    const tree = this.#trees.get(frame.doc);
    if (!tree || tree.deleted) return;
    if (frame.t === "eph") {
      if (!frame.sender || !tree.handles.size) return;

      let message: unknown;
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
      const sentLocalSeq = correlated ? tree.sync.inflightLocalSeq : null;
      if (correlated) {
        tree.sync.inflight = null;
        tree.sync.inflightLocalSeq = null;
        this.#opts.syncTimer.clear(tree.sync.timer);
      }
      // If a newer local edit landed after the refused frame was sent, the
      // terminal refusal applies only to the older local write: don't latch
      // `refusedTerminal` over the corrective edit. Incoming remote frames do
      // not bump `localWriteSeq`, so concurrent peers don't trigger retries.
      const movedAhead = correlated && sentLocalSeq !== null && tree.localWriteSeq !== sentLocalSeq;
      // A refusal discards any request for missing host changes in the same frame.
      const hostHeads = tree.sync.state.theirHeads;
      const hostAhead =
        !superseded &&
        !tree.refusedTerminal &&
        hostHeads != null &&
        hostHeads.length > 0 &&
        (!tree.doc || !A.hasHeads(tree.doc, hostHeads));
      if (!superseded) tree.sync.state = A.decodeSyncState(A.encodeSyncState(tree.sync.state));
      if (!superseded)
        tree.refusedTerminal = movedAhead ? false : TERMINAL_REFUSALS.has(frame.code);

      const refusal: SyncRefusalEvent = Object.freeze({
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
      if (movedAhead && !frame.fatal && !isHeld(tree)) {
        this.#kick(tree, true);
        return;
      }
      const recovery = tree.sync.recovery;
      tree.sync.recovery = dependencyRecoveryStep(
        recovery,
        correlated && !frame.fatal && frame.code === "missing_dependencies" ? "missing" : "stop",
      );
      if (tree.sync.recovery === "retrying") {
        this.#kick(tree, true);
        return;
      }
      if (tree.refusedTerminal && hostAhead && !frame.fatal && !isHeld(tree)) {
        // Resolving queued orphans can put local descendants in sharedHeads.
        // Don't advertise those as shared after a failed dependency retry.
        if (recovery === "retrying") tree.sync.state = A.initSyncState();
        this.#kick(tree, true);
        return;
      }
      return this.#finishRound(tree, "failed");
    }
    const reply = frame.r !== undefined && frame.r === tree.sync.inflight;
    if (reply) {
      tree.sync.inflight = null;
      tree.sync.inflightLocalSeq = null;
      this.#opts.syncTimer.clear(tree.sync.timer);
      tree.sync.has = frame.has;
    }
    tree.sync.inbound = inboundSyncStep(tree.sync.inbound, frame, tree.doc);
    if (frame.m) this.#receive(tree, frame.m);
    if (frame.has !== false && Array.isArray(frame.heads) && frame.heads.length > 0) {
      this.#recordAckedHeads(tree, frame.heads);
    }
    if ((reply || frame.m) && !isHeld(tree)) this.#kick(tree, tree.sync.again);
  }

  #recordAckedHeads(tree: TreeState, heads: readonly string[]) {
    const sorted = [...heads].sort();
    if (!tree.doc || !A.hasHeads(tree.doc, sorted)) return;
    if (
      tree.ackedHeads &&
      tree.ackedHeads.length === sorted.length &&
      tree.ackedHeads.every((h, i) => h === sorted[i])
    ) {
      return;
    }
    tree.ackedHeads = sorted;
    for (const handle of Array.from(tree.handles))
      handle._emit("acked", { handle, heads: [...sorted] });
  }

  /** Last host-confirmed frontier fully present in this tree, if known. */
  ackedHeads(rawId: string | Uint8Array): string[] | null {
    const id = treeIdForDocument(rawId);
    const tree = this.#trees.get(id);
    return tree?.ackedHeads ? [...tree.ackedHeads] : null;
  }

  /** True when the local tree contains Automerge changes not yet in `ackedHeads`. */
  hasUnackedLocalChanges(rawId: string | Uint8Array): boolean {
    const id = treeIdForDocument(rawId);
    const tree = this.#trees.get(id);
    if (!tree?.doc || tree.deleted) return false;
    if (tree.ackedHeads && tree.ackedHeads.length > 0 && A.hasHeads(tree.doc, tree.ackedHeads)) {
      return A.getChangesSince(tree.doc, tree.ackedHeads).length > 0;
    }
    return tree.dirty;
  }

  /**
   * Explicit rollback transition for a tree whose local changes were refused or
   * stripped (e.g. `pages.state`). Clones `A.view(doc, ackedHeads)` with a fresh
   * actor ID, optionally reapplies still-valid independent changes, compacts the
   * local `DocStore` to purge refused chunks across reloads, clears refusal/sync
   * latches, notifies handles, and kicks a fresh sync round.
   *
   * Never invoke synchronously from inside `onRefusal`; schedule via
   * `queueMicrotask` or an async boundary so `#onFrame` finishes first.
   */
  rollbackToAcked(
    rawId: string | Uint8Array,
    options?: { reapply?: (beforeDoc: ClientDoc, ackedDoc: ClientDoc) => ClientDoc | void },
  ): boolean {
    if (this.#closed) return false;
    const id = treeIdForDocument(rawId);
    const tree = this.#trees.get(id);
    if (!tree?.doc || tree.deleted) return false;
    const before = tree.doc;
    const targetHeads =
      tree.ackedHeads && tree.ackedHeads.length > 0 && A.hasHeads(before, tree.ackedHeads)
        ? [...tree.ackedHeads]
        : null;

    this.#opts.syncTimer.clear(tree.sync.timer);
    tree.sync.inflight = null;
    tree.sync.inflightLocalSeq = null;
    tree.sync.again = false;
    tree.refusedTerminal = false;
    tree.sync.recovery = "ready";
    tree.sync.state = A.initSyncState();
    tree.localWriteSeq++;

    if (!targetHeads) {
      tree.doc = null;
      tree.persisted = false;
      tree.dirty = false;
      tree.ackedHeads = null;
      void this.#enqueue(tree, () => this.#store.remove(tree.id)).catch(() => {});
      if (tree.handles.size) {
        const info: ClientPatchInfo = {
          before,
          after: null as unknown as ClientDoc,
          source: "rollback",
        };
        for (const handle of Array.from(tree.handles)) {
          handle._snapshotDoc(null);
          handle._emit("change", {
            handle,
            doc: null as unknown as ClientDoc,
            patches: [],
            patchInfo: info,
          });
        }
      }
      if (this.#conn && !isHeld(tree)) this.#kick(tree, true);
      return true;
    }

    // Fresh actor ID: never reuse the refused actor+seq, which could collide
    // with a change whose ack was lost in transit.
    let rolledBack = A.clone(A.view(before, targetHeads));
    if (options?.reapply) {
      const reapplied = options.reapply(before, rolledBack);
      if (reapplied) rolledBack = reapplied;
    }
    tree.doc = rolledBack;
    tree.persisted = true;
    const heads = [...A.getHeads(rolledBack)].sort();
    tree.dirty = A.getChangesSince(rolledBack, targetHeads).length > 0;
    const save = A.save(rolledBack);
    const emptySync = A.encodeSyncState(A.initSyncState());
    void this.#enqueue(tree, async () => {
      await this.#store.compact(tree.id, save, heads);
      await this.#store.saveSyncState(tree.id, emptySync, targetHeads);
    }).catch(() => {});

    if (tree.handles.size) {
      const info: ClientPatchInfo = {
        before,
        after: rolledBack,
        source: "rollback",
      };
      for (const handle of Array.from(tree.handles)) {
        handle._snapshotDoc(rolledBack);
        handle._emit("change", { handle, doc: rolledBack, patches: [], patchInfo: info });
        if (!tree.dirty) handle._emit("acked", { handle, heads: [...targetHeads] });
      }
    }
    if (this.#conn && !isHeld(tree)) this.#kick(tree, true);
    return true;
  }

  /**
   * Apply an incoming Automerge sync message directly to `tree.doc`, emit
   * patches to active handles, and persist added changes or a cold snapshot.
   */
  #receive(tree: TreeState, message: Uint8Array) {
    const cold = !hasData(tree);

    let coldSnapshot: Uint8Array | null = null;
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

    let patches: A.Patch[] = [];

    let patchInfo: A.PatchInfo<ClientDocContent> | null = null;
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
      const info: ClientPatchInfo = patchInfo ?? {
        before: base,
        after: next,
        source: "receiveSyncMessage",
      };
      const catchUp = tree.sync.inbound !== "live";
      for (const handle of Array.from(tree.handles))
        handle._emit("change", { handle, doc: next, patches, patchInfo: info, catchUp });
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

  #finishRound(tree: TreeState, outcome: SyncOutcome) {
    if (outcome === "complete" && tree.refusedTerminal) outcome = "failed";
    if (outcome === "complete") {
      tree.sync.recovery = dependencyRecoveryStep(tree.sync.recovery, "complete");
      tree.dirty = false;
      this.#saveSyncState(tree);
    } else tree.sync.recovery = dependencyRecoveryStep(tree.sync.recovery, "stop");
    if (!tree.sync.waiters.length) return;
    const roundId = String(++this.#round);
    const heads = headsOf(tree);

    const peerOutcome: SyncPeerOutcome =
      outcome === "failed" ? "failed" : tree.sync.has === false ? "unavailable" : "complete";

    const peers: SyncPeerResult[] =
      outcome === "no-peers" ? [] : [{ peer: this.#peer(), outcome: peerOutcome }];

    const result: SyncResult = { roundId, checkpoint: { heads }, outcome, peers };
    for (const waiter of tree.sync.waiters.splice(0)) waiter.resolve(copySyncResult(result));
  }

  #saveSyncState(tree: TreeState) {
    if (!tree.persisted) return;
    const encoded = A.encodeSyncState(tree.sync.state);
    const acked = tree.ackedHeads ? [...tree.ackedHeads] : null;
    void this.#enqueue(tree, () => this.#store.saveSyncState(tree.id, encoded, acked)).catch(
      () => {},
    );
  }

  #synchronize(
    tree: TreeState,
    options?: { signal?: AbortSignal | undefined },
  ): Promise<SyncResult> {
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

  async #persist(tree: TreeState, chunk: Uint8Array) {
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
   */
  #enqueue(tree: TreeState, work: () => Promise<unknown>) {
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

  #assertOpen(operation: string) {
    if (this.#closed) throw new SyncClientError(operation, "closed", "Client is closed");
  }

  #handleFor(id: string, documentId: string): ClientHandle {
    let handle = this.#handles.get(id);
    if (!handle || handle.isDeleted()) {
      handle = new ClientHandle(this, id, documentId);
      this.#handles.set(id, handle);
      this.#tree(id).handles.add(handle);
    }
    return handle;
  }

  /** Drop the handle of a document that has no data and no `find` running:
   * nothing here wants it, so a new connection doesn't ask for it. */
  #releaseUnusedHandle(tree: TreeState, handle: ClientHandle) {
    if (!hasData(tree) && !tree.finds && this.#handles.get(tree.id) === handle) {
      tree.handles.delete(handle);
      this.#handles.delete(tree.id);
    }
  }

  #tree(id: string): TreeState {
    const canonical = canonicalTreeId(id);
    let tree = this.#trees.get(canonical);
    if (!tree) {
      tree = {
        id: canonical,
        doc: null,
        ackedHeads: null,
        persisted: false,
        failure: null,
        refusedTerminal: false,
        localWriteSeq: 0,
        held: 0,
        scheduledSync: 0,
        scheduleSeq: 0,
        dirty: false,
        deleted: false,
        handles: new Set(),
        finds: 0,
        queue: Promise.resolve(),
        sync: {
          state: A.initSyncState(),
          inbound: "opening",
          recovery: "ready",
          inflight: null,
          inflightLocalSeq: null,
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

/**
 * Resolves on `handle`'s first change, which gives an empty document its
 * content. Rejects when `signal` aborts or the document is deleted.
 */
function arrived(handle: ClientHandle, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const settle = (then: () => void) => {
      handle.off("change", change);
      handle.off("delete", deleted);
      signal?.removeEventListener("abort", abort);
      then();
    };
    const change = () => settle(resolve);
    const deleted = () =>
      settle(() => reject(new SyncClientError("open", "deleted", "Document is deleted")));
    const abort = () => settle(() => reject(signal?.reason));
    if (signal?.aborted) return abort();
    handle.on("change", change);
    handle.on("delete", deleted);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function isHeld(tree: TreeState) {
  return tree.held > 0 || tree.scheduledSync !== 0;
}

function hasData(tree: TreeState) {
  return !!tree.doc && A.getHeads(tree.doc).length > 0;
}

function headsOf(tree: TreeState): string[] {
  return tree.doc ? [...A.getHeads(tree.doc)].sort() : [];
}

function sameHeads(left: string[], right: string[]) {
  return left.length === right.length && left.every((head, i) => head === right[i]);
}

/**
 * Automerge binary chunks start with magic `[0x85, 0x6f, 0x4a, 0x83]`, 4-byte
 * checksum, then chunk type (`0` = document snapshot, `1` = change).
 */
function isAutomergeDocumentChunk(bytes: Uint8Array) {
  return (
    bytes.byteLength > 8 &&
    bytes[0] === 0x85 &&
    bytes[1] === 0x6f &&
    bytes[2] === 0x4a &&
    bytes[3] === 0x83 &&
    bytes[8] === 0
  );
}

function decodeSyncState(bytes: Uint8Array | null | undefined) {
  if (!bytes) return A.initSyncState();
  try {
    return A.decodeSyncState(bytes);
  } catch {
    return A.initSyncState();
  }
}

function copySyncResult(result: SyncResult): SyncResult {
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
