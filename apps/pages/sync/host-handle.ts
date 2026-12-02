import * as A from "@automerge/automerge";
import { cbor } from "../shared/cbor.ts";
import { canonicalTreeId, documentIdToBinary } from "../shared/automerge-url.ts";
import { Subject, concatMap, defer, EMPTY, catchError } from "rxjs";

export type SyncHost = import("./host.ts").SyncHost;
export type HostAutomergeDoc = import("./host.ts").HostAutomergeDoc;
export type SyncHostPersistError = import("./host.ts").SyncHostPersistError;
export type HostEventMap = import("./host.ts").HostEventMap;

export type HandleLifecycleState = "open" | "draining" | "closed";
export type HandleLifecycleEvent = "drain" | "finish";
export type HandleWorkItem = {
  work: () => Promise<unknown> | unknown;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
};
export type HostHandleEventMap = {
  change: { handle: HostHandle; id: string; patches: A.Patch[]; heads: string[] };
  "heads-changed": { handle: HostHandle; id: string; heads: string[] };
  "ephemeral-message": { handle: HostHandle; senderId: string; message: unknown };
};

export const hostTreeOf = (id: string): string => canonicalTreeId(documentIdToBinary(id) ?? "");

export function handleLifecycle(
  state: HandleLifecycleState,
  event: HandleLifecycleEvent,
): HandleLifecycleState {
  if (state === "open" && event === "drain") return "draining";
  if (state === "draining" && event === "finish") return "closed";
  return state;
}

/** Only the handle surface used by the Page worker; SyncHost owns all live history. */
export class HostRepo {
  declare host;

  #handles: Map<string, HostHandle> = new Map();

  #state: HandleLifecycleState = "open";

  #shutdown: Promise<void> | undefined;

  constructor(host: SyncHost) {
    this.host = host;
  }

  assertOpen() {
    if (this.#state !== "open") throw Error("HostRepo is shut down");
  }

  #handle(id: string): HostHandle {
    this.assertOpen();
    const tree = hostTreeOf(id);
    let handle = this.#handles.get(tree);
    if (!handle) {
      handle = new HostHandle(this, id);
      this.#handles.set(tree, handle);
    }
    return handle;
  }

  async find(id: string, { signal }: { signal?: AbortSignal } = {}): Promise<HostHandle> {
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

  import(bytes: Uint8Array, { docId }: { docId: string }): Promise<HostHandle> {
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

  flush(ids: string[]): Promise<void[]> {
    this.assertOpen();
    return Promise.all(
      ids.map((id) => {
        const handle = this.#handle(id);
        return handle.run(() => this.host.durable(handle.tree));
      }),
    );
  }

  /**
   * Remove document `id`. A handle held from before stays closed; once the
   *  removal finishes, the next find or import of `id` gets a new handle, so a
   *  document that is deleted can be made again under the same id.
   */
  async delete(id: string): Promise<void> {
    const handle = this.#handle(id);
    await handle.close(() => this.host.remove(hostTreeOf(id)));
    if (this.#handles.get(handle.tree) === handle) this.#handles.delete(handle.tree);
  }

  shutdown(): Promise<void> {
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
  declare repo;
  declare documentId;
  declare tree;

  #state: HandleLifecycleState = "open";

  #work: Subject<HandleWorkItem> = new Subject();

  #listeners: Map<
    keyof HostHandleEventMap,
    Map<(payload: unknown) => void, (payload: unknown) => void>
  > = new Map();

  #close: Promise<void> | undefined;

  constructor(repo: HostRepo, documentId: string) {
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

  #enqueue<T>(work: () => Promise<T> | T): Promise<T> {
    return new Promise((resolve, reject) =>
      this.#work.next({
        work,
        resolve: resolve as (value: unknown) => void,
        reject,
      }),
    );
  }

  run<T>(work: () => Promise<T> | T): Promise<T> {
    this.#assertOpen();
    return this.#enqueue(work);
  }

  doc(): HostAutomergeDoc {
    this.#assertOpen();
    const doc = this.repo.host.doc(this.tree);
    if (!doc) throw Error(`Document ${this.documentId} is not loaded`);
    return doc;
  }

  update(
    fn: (doc: HostAutomergeDoc) => HostAutomergeDoc,
    { internal = false }: { internal?: boolean } = {},
  ): Promise<{ heads: string[]; changes: Uint8Array[] }> {
    return this.run(async () => {
      const host = this.repo.host;
      try {
        // Build only after earlier queued bytes are committed, so read-modify-write
        // callbacks observe their effects instead of authoring a concurrent edit.
        await host.durable(this.tree);
      } catch (cause) {
        if (
          cause instanceof Error &&
          (cause as SyncHostPersistError).code === "pending_retry_refused"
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

      let changes: Uint8Array[];
      try {
        candidate = fn(clone);
        if (candidate && typeof candidate === "object" && "then" in candidate && candidate["then"])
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
        if (!(error instanceof Error && (error as SyncHostPersistError).queued)) throw error;
        // This callback's exact bytes are pending. Confirm them, never re-run fn.
        // A prerequisite pending_retry_failed belongs to an earlier call instead.
        try {
          await host.durable(this.tree);
        } catch (cause) {
          if (
            cause instanceof Error &&
            (cause as SyncHostPersistError).code === "pending_retry_refused"
          )
            throw cause;
          throw error;
        }
        const current = host.doc(this.tree);
        return { heads: current ? A.getHeads(current) : [], changes };
      }
    });
  }

  change(
    fn: A.ChangeFn<Record<string, unknown>>,
    opts: A.ChangeOptions<Record<string, unknown>> = {},
  ): Promise<{ heads: string[]; changes: Uint8Array[] }> {
    return this.update((doc) => A.change(doc, opts, fn));
  }

  on<K extends keyof HostHandleEventMap>(
    name: K,
    listener: (payload: HostHandleEventMap[K]) => void,
  ): this {
    this.#assertOpen();
    if (!["change", "heads-changed", "ephemeral-message"].includes(name))
      throw Error(`Unsupported handle event ${name}`);

    const event: keyof HostEventMap = name === "ephemeral-message" ? "ephemeral" : name;
    let listeners = this.#listeners.get(name);
    if (!listeners) {
      listeners = new Map();
      this.#listeners.set(name, listeners);
    }
    const key = listener as (payload: unknown) => void;
    if (listeners.has(key)) return this;

    const forward = (payload: HostEventMap[keyof HostEventMap]) => {
      if (payload.id !== this.tree || this.#state !== "open") return;
      if (name === "ephemeral-message") {
        const eph = payload as HostEventMap["ephemeral"];
        key({
          handle: this,
          senderId: eph.senderId,
          message: cbor.decode(eph.message.payload),
        });
      } else {
        key({ handle: this, ...payload });
      }
    };
    listeners.set(key, forward as (payload: unknown) => void);
    this.repo.host.on(event, forward);
    return this;
  }

  off<K extends keyof HostHandleEventMap>(
    name: K,
    listener: (payload: HostHandleEventMap[K]) => void,
  ): this {
    const listeners = this.#listeners.get(name);
    const key = listener as (payload: unknown) => void;
    const forward = listeners?.get(key);
    if (forward)
      this.repo.host.off(
        name === "ephemeral-message" ? "ephemeral" : name,
        forward as (payload: HostEventMap[keyof HostEventMap]) => void,
      );
    listeners?.delete(key);
    return this;
  }

  broadcast(message: unknown) {
    this.#assertOpen();
    this.repo.host.broadcast(this.tree, {
      messageId: crypto.randomUUID(),
      origin: { kind: "repo", id: this.repo.host.hostId },
      payload: new Uint8Array(cbor.encode(message)),
    });
  }

  close(remove: () => Promise<void> | void = async () => {}): Promise<void> {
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
