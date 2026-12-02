// @ts-check
// Byte store over one IndexedDB object store, for DocStore in the browser.
// saveMany is one readwrite transaction: every entry or none.

const STORE = "bytes";

export class IdbByteStore {
  /** @type {string} */
  #name;
  /** @type {Promise<IDBDatabase> | undefined} */
  #db;

  /** @param {string} name */
  constructor(name) {
    this.#name = name;
  }

  /** @returns {string} */
  get name() {
    return this.#name;
  }

  /** @returns {Promise<IDBDatabase>} */
  #open() {
    if (this.#db) return this.#db;
    let settled = false;
    /** @type {Promise<IDBDatabase>} */
    const opening = new Promise((resolve, reject) => {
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

  /**
   * @template [T=void]
   * @param {IDBTransactionMode} mode
   * @param {(store: IDBObjectStore, done: (value: T) => void) => void} body
   * @returns {Promise<T>}
   */
  async #run(mode, body) {
    const db = await this.#open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      /** @type {T} */
      let result = /** @type {T} */ (undefined);
      body(tx.objectStore(STORE), (value) => (result = value));
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
  }

  /**
   * @param {string} key
   * @returns {Promise<Uint8Array | undefined>}
   */
  load(key) {
    return this.#run("readonly", (store, done) => {
      const request = store.get(key);
      request.onsuccess = () =>
        done(request.result === undefined ? undefined : new Uint8Array(request.result));
    });
  }

  /**
   * @param {ReadonlyArray<readonly [string, Uint8Array]>} entries
   * @returns {Promise<void>}
   */
  saveMany(entries) {
    // Copy synchronously: callers may reuse buffers while the database opens.
    /** @type {Array<[string, Uint8Array]>} */
    const copies = entries.map(([key, value]) => [key, new Uint8Array(value)]);
    return this.#run("readwrite", (store) => {
      for (const [key, value] of copies) store.put(value, key);
    });
  }

  /**
   * @param {string} key
   * @param {Uint8Array} value
   * @returns {Promise<void>}
   */
  save(key, value) {
    return this.saveMany([[key, value]]);
  }

  /**
   * @param {string} key
   * @returns {Promise<void>}
   */
  remove(key) {
    return this.#run("readwrite", (store) => store.delete(key));
  }

  /**
   * @param {string} prefix
   * @returns {Promise<string[]>}
   */
  list(prefix) {
    return this.#run("readonly", (store, done) => {
      const range = IDBKeyRange.bound(prefix, `${prefix}\uffff`);
      const request = store.getAllKeys(range);
      request.onsuccess = () =>
        done(request.result.filter(/** @returns {k is string} */ (k) => typeof k === "string"));
    });
  }

  /** @returns {Promise<void>} */
  async close() {
    const opening = this.#db;
    this.#db = undefined;
    if (opening) {
      const db = await opening.catch(() => null);
      db?.close();
    }
  }

  /** Delete the whole database (local recovery and retirement). @returns {Promise<void>} */
  async destroy() {
    await this.close();
    await /** @type {Promise<void>} */ (
      new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase(this.#name);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
        request.onblocked = () => resolve();
      })
    );
  }
}
