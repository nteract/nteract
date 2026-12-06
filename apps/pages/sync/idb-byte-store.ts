// Byte store over one IndexedDB object store, for DocStore in the browser.
// saveMany is one readwrite transaction: every entry or none.

const STORE = "bytes";

export class IdbByteStore {
  #name: string;

  #db: Promise<IDBDatabase> | undefined;

  constructor(name: string) {
    this.#name = name;
  }

  get name(): string {
    return this.#name;
  }

  #open(): Promise<IDBDatabase> {
    if (this.#db) return this.#db;
    let settled = false;

    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(this.#name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => {
        if (settled) {
          request.result.close();
          return;
        }
        settled = true;
        resolve(request.result);
      };
      request.onerror = () => {
        if (settled) return;
        settled = true;
        reject(request.error ?? new Error("IndexedDB open failed"));
      };
      request.onblocked = () => {
        if (settled) return;
        settled = true;
        reject(new Error("IndexedDB open blocked"));
      };
    }).catch((error) => {
      if (this.#db === opening) this.#db = undefined;
      throw error;
    });
    this.#db = opening;
    return opening;
  }

  async #run<T = void>(
    mode: IDBTransactionMode,
    body: (store: IDBObjectStore, done: (value: T) => void) => void,
  ): Promise<T> {
    const db = await this.#open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);

      let result: T = undefined as T;
      body(tx.objectStore(STORE), (value) => (result = value));
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
  }

  load(key: string): Promise<Uint8Array | undefined> {
    return this.#run("readonly", (store, done) => {
      const request = store.get(key);
      request.onsuccess = () =>
        done(request.result === undefined ? undefined : new Uint8Array(request.result));
    });
  }

  saveMany(entries: ReadonlyArray<readonly [string, Uint8Array]>): Promise<void> {
    // Copy synchronously: callers may reuse buffers while the database opens.

    const copies: Array<[string, Uint8Array]> = entries.map(([key, value]) => [
      key,
      new Uint8Array(value),
    ]);
    return this.#run("readwrite", (store) => {
      for (const [key, value] of copies) store.put(value, key);
    });
  }

  save(key: string, value: Uint8Array): Promise<void> {
    return this.saveMany([[key, value]]);
  }

  remove(key: string): Promise<void> {
    return this.#run("readwrite", (store) => store.delete(key));
  }

  list(prefix: string): Promise<string[]> {
    return this.#run("readonly", (store, done) => {
      const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`);
      const request = store.getAllKeys(range);
      request.onsuccess = () =>
        done(request.result.filter((k): k is string => typeof k === "string"));
    });
  }

  async close(): Promise<void> {
    const opening = this.#db;
    this.#db = undefined;
    if (opening) {
      const db = await opening.catch(() => null);
      db?.close();
    }
  }

  /**
   * Delete the whole database (local recovery and retirement).
   */
  async destroy(): Promise<void> {
    await this.close();
    await (new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(this.#name);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => resolve();
    }) as Promise<void>);
  }
}
