// @ts-check
import * as A from "@automerge/automerge";
import { cbor } from "../shared/cbor.mjs";
import { canonicalTreeId, documentIdToBinary } from "../shared/automerge-url.mjs";
import { Subject, concatMap, defer, EMPTY, catchError } from "rxjs";

/** @typedef {import("./host.mjs").SyncHost} SyncHost */
/** @typedef {import("./host.mjs").HostAutomergeDoc} HostAutomergeDoc */
/** @typedef {import("./host.mjs").SyncHostPersistError} SyncHostPersistError */
/** @typedef {import("./host.mjs").HostEventMap} HostEventMap */

/** @typedef {"open" | "draining" | "closed"} HandleLifecycleState */
/** @typedef {"drain" | "finish"} HandleLifecycleEvent */
/**
 * @typedef {{
 *   work: () => Promise<unknown> | unknown;
 *   resolve: (value: unknown) => void;
 *   reject: (reason?: unknown) => void;
 * }} HandleWorkItem
 */
/**
 * @typedef {{
 *   change: { handle: HostHandle; id: string; patches: A.Patch[]; heads: string[] };
 *   "heads-changed": { handle: HostHandle; id: string; heads: string[] };
 *   "ephemeral-message": { handle: HostHandle; senderId: string; message: unknown };
 * }} HostHandleEventMap
 */

/** @param {string} id @returns {string} */
export const hostTreeOf = (id) => canonicalTreeId(documentIdToBinary(id) ?? "");

/**
 * @param {HandleLifecycleState} state
 * @param {HandleLifecycleEvent} event
 * @returns {HandleLifecycleState}
 */
export function handleLifecycle(state, event) {
  if (state === "open" && event === "drain") return "draining";
  if (state === "draining" && event === "finish") return "closed";
  return state;
}

/** Only the handle surface used by the Page worker; SyncHost owns all live history. */
export class HostRepo {
  /** @type {Map<string, HostHandle>} */
  #handles = new Map();
  /** @type {HandleLifecycleState} */
  #state = "open";
  /** @type {Promise<void> | undefined} */
  #shutdown;

  /** @param {SyncHost} host */
  constructor(host) {
    this.host = host;
  }

  assertOpen() {
    if (this.#state !== "open") throw Error("HostRepo is shut down");
  }

  /**
   * @param {string} id
   * @returns {HostHandle}
   */
  #handle(id) {
    this.assertOpen();
    const tree = hostTreeOf(id);
    let handle = this.#handles.get(tree);
    if (!handle) {
      handle = new HostHandle(this, id);
      this.#handles.set(tree, handle);
    }
    return handle;
  }

  /**
   * @param {string} id
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<HostHandle>}
   */
  async find(id, { signal } = {}) {
    signal?.throwIfAborted();
    const handle = this.#handle(id);
    const loaded = handle.run(async () => {
      if (!(await this.host.document(handle.tree))) throw Error(`Unknown document ${id}`);
      return handle;
    });
    if (!signal) return loaded;
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      loaded.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
  }

  /**
   * @param {Uint8Array} bytes
   * @param {{ docId: string }} options
   * @returns {Promise<HostHandle>}
   */
  import(bytes, { docId }) {
    const handle = this.#handle(docId);
    // Own the input before it waits behind another write.
    const saved = bytes.slice();
    return handle.run(async () => {
      const imported = A.load(saved);
      try {
        await this.host.applyChanges(handle.tree, A.getAllChanges(imported));
        return handle;
      } finally {
        A.free(imported);
      }
    });
  }

  /**
   * @param {string[]} ids
   * @returns {Promise<void[]>}
   */
  flush(ids) {
    this.assertOpen();
    return Promise.all(
      ids.map((id) => {
        const handle = this.#handle(id);
        return handle.run(() => this.host.durable(handle.tree));
      }),
    );
  }

  /** Remove document `id`. A handle held from before stays closed; once the
   * removal finishes, the next find or import of `id` gets a new handle, so a
   * document that is deleted can be made again under the same id.
   * @param {string} id
   * @returns {Promise<void>}
   */
  async delete(id) {
    const handle = this.#handle(id);
    await handle.close(() => this.host.remove(hostTreeOf(id)));
    if (this.#handles.get(handle.tree) === handle) this.#handles.delete(handle.tree);
  }

  /** @returns {Promise<void>} */
  shutdown() {
    if (this.#shutdown) return this.#shutdown;
    this.#state = handleLifecycle(this.#state, "drain");
    this.#shutdown = (async () => {
      await Promise.all([...this.#handles.values()].map((handle) => handle.close()));
      await this.host.close();
      this.#state = handleLifecycle(this.#state, "finish");
    })();
    return this.#shutdown;
  }
}

export class HostHandle {
  /** @type {HandleLifecycleState} */
  #state = "open";
  /** @type {Subject<HandleWorkItem>} */
  #work = new Subject();
  /** @type {Map<keyof HostHandleEventMap, Map<(payload: unknown) => void, (payload: unknown) => void>>} */
  #listeners = new Map();
  /** @type {Promise<void> | undefined} */
  #close;

  /**
   * @param {HostRepo} repo
   * @param {string} documentId
   */
  constructor(repo, documentId) {
    this.repo = repo;
    this.documentId = documentId;
    this.tree = hostTreeOf(documentId);
    this.#work
      .pipe(
        concatMap(({ work, resolve, reject }) =>
          defer(async () => {
            resolve(await work());
          }).pipe(
            catchError((error) => {
              reject(error);
              return EMPTY;
            }),
          ),
        ),
      )
      .subscribe();
  }

  #assertOpen() {
    this.repo.assertOpen();
    if (this.#state !== "open") throw Error(`Document ${this.documentId} is deleted`);
  }

  /**
   * @template T
   * @param {() => Promise<T> | T} work
   * @returns {Promise<T>}
   */
  #enqueue(work) {
    return new Promise((resolve, reject) =>
      this.#work.next({
        work,
        resolve: /** @type {(value: unknown) => void} */ (resolve),
        reject,
      }),
    );
  }

  /**
   * @template T
   * @param {() => Promise<T> | T} work
   * @returns {Promise<T>}
   */
  run(work) {
    this.#assertOpen();
    return this.#enqueue(work);
  }

  /** @returns {HostAutomergeDoc} */
  doc() {
    this.#assertOpen();
    const doc = this.repo.host.doc(this.tree);
    if (!doc) throw Error(`Document ${this.documentId} is not loaded`);
    return doc;
  }

  /**
   * @param {(doc: HostAutomergeDoc) => HostAutomergeDoc} fn
   * @param {{ internal?: boolean }} [options]
   * @returns {Promise<{ heads: string[]; changes: Uint8Array[] }>}
   */
  update(fn, { internal = false } = {}) {
    return this.run(async () => {
      const host = this.repo.host;
      try {
        // Build only after earlier queued bytes are committed, so read-modify-write
        // callbacks observe their effects instead of authoring a concurrent edit.
        await host.durable(this.tree);
      } catch (cause) {
        if (
          cause instanceof Error &&
          /** @type {SyncHostPersistError} */ (cause).code === "pending_retry_refused"
        )
          throw cause;
        throw Object.assign(
          new Error("Earlier pending changes could not be persisted; retry this call", { cause }),
          {
            code: "pending_retry_failed",
            queued: false,
          },
        );
      }
      const base = await host.document(this.tree);
      if (!base) throw Error(`Document ${this.documentId} is not loaded`);
      const actor =
        host.hostActorPrefix &&
        host.hostActorPrefix + crypto.randomUUID().replaceAll("-", "").slice(0, 16);
      const clone = A.clone(base, actor ? { actor } : undefined);
      let candidate = clone;
      /** @type {Uint8Array[]} */
      let changes;
      try {
        candidate = fn(clone);
        if (candidate && typeof candidate === "object" && "then" in candidate && candidate.then)
          throw Error("HostHandle.update requires a synchronous callback");
        if (A.getMissingDeps(candidate, []).length)
          throw Error("Recorded edit dependencies are unavailable");
        // Journal replay must preserve the original actors and hashes, not re-author edits.
        changes = A.getChanges(base, candidate);
      } finally {
        A.free(clone);
      }
      try {
        return await host.applyChanges(this.tree, changes, { fenceExempt: internal === true });
      } catch (error) {
        if (!(error instanceof Error && /** @type {SyncHostPersistError} */ (error).queued))
          throw error;
        // This callback's exact bytes are pending. Confirm them, never re-run fn.
        // A prerequisite pending_retry_failed belongs to an earlier call instead.
        try {
          await host.durable(this.tree);
        } catch (cause) {
          if (
            cause instanceof Error &&
            /** @type {SyncHostPersistError} */ (cause).code === "pending_retry_refused"
          )
            throw cause;
          throw error;
        }
        const current = host.doc(this.tree);
        return { heads: current ? A.getHeads(current) : [], changes };
      }
    });
  }

  /**
   * @param {A.ChangeFn<Record<string, unknown>>} fn
   * @param {A.ChangeOptions<Record<string, unknown>>} [opts]
   * @returns {Promise<{ heads: string[]; changes: Uint8Array[] }>}
   */
  change(fn, opts = {}) {
    return this.update((doc) => A.change(doc, opts, fn));
  }

  /**
   * @template {keyof HostHandleEventMap} K
   * @param {K} name
   * @param {(payload: HostHandleEventMap[K]) => void} listener
   * @returns {this}
   */
  on(name, listener) {
    this.#assertOpen();
    if (!["change", "heads-changed", "ephemeral-message"].includes(name))
      throw Error(`Unsupported handle event ${name}`);
    /** @type {keyof HostEventMap} */
    const event = name === "ephemeral-message" ? "ephemeral" : name;
    let listeners = this.#listeners.get(name);
    if (!listeners) {
      listeners = new Map();
      this.#listeners.set(name, listeners);
    }
    const key = /** @type {(payload: unknown) => void} */ (listener);
    if (listeners.has(key)) return this;
    /** @param {HostEventMap[keyof HostEventMap]} payload */
    const forward = (payload) => {
      if (payload.id !== this.tree || this.#state !== "open") return;
      if (name === "ephemeral-message") {
        const eph = /** @type {HostEventMap["ephemeral"]} */ (payload);
        key({
          handle: this,
          senderId: eph.senderId,
          message: cbor.decode(eph.message.payload),
        });
      } else {
        key({ handle: this, ...payload });
      }
    };
    listeners.set(key, /** @type {(payload: unknown) => void} */ (forward));
    this.repo.host.on(event, forward);
    return this;
  }

  /**
   * @template {keyof HostHandleEventMap} K
   * @param {K} name
   * @param {(payload: HostHandleEventMap[K]) => void} listener
   * @returns {this}
   */
  off(name, listener) {
    const listeners = this.#listeners.get(name);
    const key = /** @type {(payload: unknown) => void} */ (listener);
    const forward = listeners?.get(key);
    if (forward)
      this.repo.host.off(
        name === "ephemeral-message" ? "ephemeral" : name,
        /** @type {(payload: HostEventMap[keyof HostEventMap]) => void} */ (forward),
      );
    listeners?.delete(key);
    return this;
  }

  /** @param {unknown} message */
  broadcast(message) {
    this.#assertOpen();
    this.repo.host.broadcast(this.tree, {
      messageId: crypto.randomUUID(),
      origin: { kind: "repo", id: this.repo.host.hostId },
      payload: new Uint8Array(cbor.encode(message)),
    });
  }

  /**
   * @param {() => Promise<void> | void} [remove]
   * @returns {Promise<void>}
   */
  close(remove = async () => {}) {
    if (this.#close) return this.#close;
    this.#state = handleLifecycle(this.#state, "drain");
    for (const [name, listeners] of this.#listeners)
      for (const listener of listeners.keys()) this.off(name, listener);
    this.#close = this.#enqueue(remove).then(
      () => {
        this.#state = handleLifecycle(this.#state, "finish");
        this.#work.complete();
      },
      (error) => {
        // Keep the handle invalid, but allow a failed deletion to be retried.
        this.#close = undefined;
        throw error;
      },
    );
    return this.#close;
  }
}
