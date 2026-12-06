import { cbor } from "../shared/cbor.ts";

// Snapshot plus incremental chunks per document, over a byte store with
// `load`, `saveMany` (ordered batches), `remove` and `list`. The browser
// uses IndexedDB (idb-byte-store.ts); the host uses its Durable Object storage.
//
//   sync/<doc>/m2               manifest { version: 2, seq, format, snapshot, heads }
//   sync/<doc>/m                legacy manifest, read only until upgraded
//   sync/<doc>/c/<seq>          chunk descriptor { seq, parts, bytes }
//   sync/<doc>/o/<seq>/<part>   object written by manifest seq, in parts
//   sync/<doc>/s                the browser's encoded sync state with the host
//
// Writes are one saveMany: the object's parts, any extra entries the caller
// commits with it (the host's actor claims), and the manifest last. A store
// that splits a large saveMany still writes the manifest after its objects, so
// a manifest never names a missing object. Object keys carry the seq that
// wrote them. Only unpublished seqs may be retried; reclaiming a replaced
// manifest's objects can't delete anything a newer manifest names. Descriptors
// are live only between snapshot.seq (exclusive) and manifest.seq (inclusive).
// A crash before the manifest leaves only orphaned parts/descriptors.
//
// Callers serialize writes per document. The manifest cache is the source of
// truth between writes; `open` loads it.

export type ByteStoreEntry = readonly [string, Uint8Array];

/**
 * Ordered key-value byte store used by `DocStore` and `SyncHost`.
 */
export type ByteStore = {
  load(key: string): Promise<Uint8Array | undefined>;
  saveMany(entries: ReadonlyArray<ByteStoreEntry>): Promise<void>;
  remove(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
};

export type ObjectDescriptor = {
  seq: number;
  parts: number;
  bytes: number;
};

export type DocStoreFormat = "automerge" | "opaque";

export type DocManifest = {
  version?: 2;
  seq: number;
  format: DocStoreFormat;
  snapshot: ObjectDescriptor | null;
  chunks: ObjectDescriptor[];
  heads: string[];
};

export type StoredDocument = {
  manifest: DocManifest;
  snapshot: Uint8Array | null;
  chunks: Uint8Array[];
};

export type DocStoreOptions = {
  compactMinBytes?: number;
  compactMaxChunks?: number;
};

export const OBJECT_PART_BYTES = 1024 * 1024;
export const COMPACT_MIN_BYTES = 64 * 1024;
// Bound cold-load reads; keystroke-sized chunks reach this before the byte rule.
export const COMPACT_MAX_CHUNKS = 256;

const manifestKey = (id: string): string => `sync/${id}/m2`;

const legacyManifestKey = (id: string): string => `sync/${id}/m`;

const objectKey = (id: string, seq: number, part: number): string => `sync/${id}/o/${seq}/${part}`;

const chunkKey = (id: string, seq: number): string => `sync/${id}/c/${seq}`;

const syncStateKey = (id: string): string => `sync/${id}/s`;

const EMPTY: Readonly<DocManifest> = Object.freeze({
  version: 2 as const,
  seq: 0,
  format: "automerge" as const,
  snapshot: null,
  chunks: [],
  heads: [],
});

export class DocStore {
  #bytes: ByteStore;

  #manifests: Map<string, DocManifest | null> = new Map();

  #compactMinBytes: number;

  #compactMaxChunks: number;

  constructor(
    bytes: ByteStore,
    {
      compactMinBytes = COMPACT_MIN_BYTES,
      compactMaxChunks = COMPACT_MAX_CHUNKS,
    }: DocStoreOptions = {},
  ) {
    this.#bytes = bytes;
    this.#compactMinBytes = compactMinBytes;
    this.#compactMaxChunks = compactMaxChunks;
  }

  /**
   * Document ids with a stored manifest. Loads every manifest.
   */
  async ids(): Promise<string[]> {
    const keys = await this.#bytes.list("sync/");
    const ids = [
      ...new Set(keys.filter((k) => /\/m2?$/.test(k)).map((k) => k.slice(5, k.lastIndexOf("/")))),
    ];
    await Promise.all(ids.map((id) => this.open(id)));
    return ids.filter((id) => Boolean(this.#manifests.get(id)));
  }

  /**
   * The stored manifest, or null. Cached after the first call.
   */
  async open(id: string): Promise<DocManifest | null> {
    if (this.#manifests.has(id)) return this.#manifests.get(id) ?? null;
    const bytes =
      (await this.#bytes.load(manifestKey(id))) ?? (await this.#bytes.load(legacyManifestKey(id)));
    const manifest = bytes ? normalize(cbor.decode(bytes) as Record<string, unknown>) : null;
    if (manifest?.version === 2) {
      // Every committed seq after the snapshot is an append. Read that exact
      // range, not a prefix listing that could include an interrupted append.
      manifest.chunks = await Promise.all(
        Array.from({ length: manifest.seq - (manifest.snapshot?.seq ?? 0) }, async (_, i) => {
          const seq = (manifest.snapshot?.seq ?? 0) + i + 1;
          const chunkBytes = await this.#bytes.load(chunkKey(id, seq));
          if (!chunkBytes) throw new Error(`Missing stored chunk descriptor ${id}/${seq}`);
          const chunk = cbor.decode(chunkBytes) as ObjectDescriptor;
          if (chunk.seq !== seq) throw new Error(`Invalid stored chunk descriptor ${id}/${seq}`);
          return chunk;
        }),
      );
    }
    if (!this.#manifests.has(id)) this.#manifests.set(id, manifest);
    return this.#manifests.get(id) ?? null;
  }

  manifest(id: string): DocManifest | null {
    return this.#manifests.get(id) ?? null;
  }

  /**
   * Snapshot bytes (or null) and chunk bytes, in manifest order.
   */
  async read(id: string): Promise<StoredDocument | null> {
    const m = await this.open(id);
    if (!m) return null;
    const [snapshot, ...chunks] = await Promise.all([
      m.snapshot ? this.#readObject(id, m.snapshot) : null,
      ...m.chunks.map((c) => this.#readObject(id, c)),
    ]);
    return { manifest: m, snapshot, chunks };
  }

  /**
   * Persist one chunk with `extra` entries and commit the manifest. `format`
   * is fixed by a document's first write: "automerge" chunks concatenate into
   * one A.load; "opaque" is the contract suite's verbatim record mode.
   */
  async append(
    id: string,
    chunk: Uint8Array,
    heads: readonly string[],
    extra: ReadonlyArray<ByteStoreEntry> = [],
    { format = "automerge" }: { format?: DocStoreFormat } = {},
  ): Promise<DocManifest> {
    const m = (await this.open(id)) ?? { ...EMPTY, format };
    if (m.format !== format) throw new Error(`Document ${id} is stored as ${m.format}`);
    const seq = m.seq + 1;

    const object: ObjectDescriptor = { seq, parts: partCount(chunk), bytes: chunk.byteLength };

    const next: DocManifest = {
      ...m,
      seq,
      chunks: [...m.chunks, object],
      heads: [...heads],
    };

    const descriptorEntry: ByteStoreEntry[] =
      m.version === 2 ? [[chunkKey(id, seq), cbor.encode(object)]] : [];
    await this.#commit(id, next, [...this.#parts(id, seq, chunk), ...descriptorEntry, ...extra]);
    return next;
  }

  /**
   * More than COMPACT_MAX_CHUNKS chunks, or chunk bytes over half the
   * snapshot and over the floor. Compaction rewrites the whole document, so
   * the byte threshold grows with it: each rewrite follows at least half a
   * snapshot of new history, and a small document waits for the floor rather
   * than rewriting on every write. The chunk count bounds cold-load reads.
   */
  wantsCompaction(id: string): boolean {
    const m = this.#manifests.get(id);
    if (!m?.chunks.length) return false;
    if (m.chunks.length > this.#compactMaxChunks) return true;
    const chunkBytes = m.chunks.reduce((n, c) => n + c.bytes, 0);
    return chunkBytes > Math.max((m.snapshot?.bytes ?? 0) / 2, this.#compactMinBytes);
  }

  /**
   * Replace the live set with one `A.save()` that covers every stored head.
   */
  async compact(
    id: string,
    save: Uint8Array,
    heads: readonly string[],
    extra: ReadonlyArray<ByteStoreEntry> = [],
  ): Promise<DocManifest> {
    const m = (await this.open(id)) ?? EMPTY;
    const seq = m.seq + 1;

    const snapshot: ObjectDescriptor = { seq, parts: partCount(save), bytes: save.byteLength };

    const next: DocManifest = {
      version: 2,
      seq,
      format: "automerge",
      snapshot,
      chunks: [],
      heads: [...heads],
    };
    await this.#commit(id, next, [...this.#parts(id, seq, save), ...extra]);
    await this.#reclaim(
      id,
      [m.snapshot, ...m.chunks].filter((o): o is ObjectDescriptor => o !== null),
    );
    await this.#reclaimChunks(id, next);
    return next;
  }

  /**
   * Remove the manifest first, so an interrupted removal leaves only orphans.
   */
  async remove(id: string): Promise<void> {
    const m = await this.open(id);
    if (!m) return;
    // Remove the fallback first; a crash must never expose a stale legacy doc.
    await this.#bytes.remove(legacyManifestKey(id));
    await this.#bytes.remove(manifestKey(id));
    this.#manifests.set(id, null);
    await this.#bytes.remove(syncStateKey(id));
    await this.#reclaim(
      id,
      [m.snapshot, ...m.chunks].filter((o): o is ObjectDescriptor => o !== null),
    );
    await this.#reclaimChunks(id, m);
  }

  async syncState(id: string): Promise<Uint8Array | null> {
    return (await this.#bytes.load(syncStateKey(id))) ?? null;
  }

  async saveSyncState(id: string, bytes: Uint8Array): Promise<void> {
    await this.#bytes.saveMany([[syncStateKey(id), bytes]]);
  }

  async #commit(id: string, next: DocManifest, entries: ReadonlyArray<ByteStoreEntry>) {
    // Legacy manifests retain their inline chunks until the next compaction.
    // The v2 cache has the same shape for callers, but disk metadata is O(1)
    // in chunk count (heads still scale with concurrent writers).
    const { chunks: _chunks, ...manifest } = next;
    try {
      await this.#bytes.saveMany([
        ...entries,
        [manifestKey(id), cbor.encode(next.version === 2 ? manifest : next)],
      ]);
    } catch (error) {
      // A rejected put may have committed. Reload before allocating a seq so
      // a retry cannot overwrite objects the durable manifest already names.
      this.#manifests.delete(id);
      await this.open(id).catch(() => {});
      throw error;
    }
    this.#manifests.set(id, next);
    // An old viewer must not read v2 as an empty chunk list and rewrite it as
    // v1. Publish only at m2; remove the old viewer's key after that commit.
    if (await this.#bytes.load(legacyManifestKey(id)))
      await this.#bytes.remove(legacyManifestKey(id));
  }

  *#parts(id: string, seq: number, bytes: Uint8Array): Generator<ByteStoreEntry, void, void> {
    const count = partCount(bytes);
    for (let part = 0; part < count; part++)
      yield [
        objectKey(id, seq, part),
        bytes.slice(part * OBJECT_PART_BYTES, (part + 1) * OBJECT_PART_BYTES),
      ];
  }

  async #readObject(id: string, object: ObjectDescriptor): Promise<Uint8Array> {
    const parts = await Promise.all(
      Array.from({ length: object.parts }, (_, part) =>
        this.#bytes.load(objectKey(id, object.seq, part)),
      ),
    );
    if (parts.some((p) => p === undefined))
      throw new Error(`Missing stored object ${id}/${object.seq}`);
    return concat(parts as Uint8Array[]);
  }

  async #reclaim(id: string, objects: ReadonlyArray<ObjectDescriptor>) {
    for (const object of objects)
      for (let part = 0; part < object.parts; part++)
        await this.#bytes.remove(objectKey(id, object.seq, part));
  }

  async #reclaimChunks(id: string, manifest: DocManifest) {
    const prefix = `sync/${id}/c/`;
    for (const key of await this.#bytes.list(prefix))
      if (Number(key.slice(prefix.length)) <= manifest.seq) await this.#bytes.remove(key);
  }
}

/** In-memory byte store with operation counts and one-shot failure injection. */
export class MemoryByteStore {
  #values: Map<string, Uint8Array> = new Map();

  #failNext: unknown = null;
  stats = { saves: 0, savedBytes: 0, loads: 0, removes: 0 };

  failNext(error: unknown = new Error("injected save failure")) {
    this.#failNext = error;
  }

  async load(key: string): Promise<Uint8Array | undefined> {
    this.stats.loads++;
    const value = this.#values.get(key);
    return value && new Uint8Array(value);
  }

  async saveMany(entries: ReadonlyArray<ByteStoreEntry>): Promise<void> {
    if (this.#failNext) {
      const error = this.#failNext;
      this.#failNext = null;
      throw error;
    }
    for (const [key, value] of entries) {
      this.stats.saves++;
      this.stats.savedBytes += value.byteLength;
      this.#values.set(key, new Uint8Array(value));
    }
  }

  async save(key: string, value: Uint8Array): Promise<void> {
    await this.saveMany([[key, value]]);
  }

  async remove(key: string): Promise<void> {
    this.stats.removes++;
    this.#values.delete(key);
  }

  async list(prefix: string): Promise<string[]> {
    return [...this.#values.keys()].filter((k) => k.startsWith(prefix)).sort();
  }

  bytesAtRest(): number {
    let n = 0;
    for (const v of this.#values.values()) n += v.byteLength;
    return n;
  }
}

function partCount(bytes: Uint8Array): number {
  return Math.max(1, Math.ceil(bytes.byteLength / OBJECT_PART_BYTES));
}

function normalize(m: Record<string, unknown>): DocManifest {
  if (m["version"] !== undefined && m["version"] !== 2)
    throw new Error(`Unsupported manifest version ${m["version"]}`);
  return {
    ...(m["version"] === 2 ? { version: 2 as const } : {}),
    seq: m["seq"] as number,
    format: (m["format"] ?? "automerge") as DocStoreFormat,
    snapshot: (m["snapshot"] ?? null) as ObjectDescriptor | null,
    chunks: (m["chunks"] ?? []) as ObjectDescriptor[],
    heads: (m["heads"] ?? []) as string[],
  };
}

export function concat(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}
