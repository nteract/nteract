// In-memory byte-capped LRU of a Page Durable Object's text/module source
// bytes, keyed by immutable content-addressed `asset_id` (SHA-256).
//
// R2 (`PAGES_ASSETS`) remains the normative byte store; this cache holds only
// derived warm copies for the life of the Page DO so repeated `read_page`
// source reads and `set_view` / `set_source` module import checks avoid
// redundant R2 hops. Entries are warmed on inline `set_source` writes and on
// first read, upgraded when a caller asks for a larger `max_bytes` prefix than
// what is cached, evicted by total byte budget, and cleared on purge (`close`).

import { utf8Prefix } from "./host-support.ts";
import { imageAssetKey } from "./image-assets.ts";

export type AssetR2Bucket = import("./image-assets.ts").AssetR2Bucket;
export type ModuleAssetObject = import("./view-imports.ts").ModuleAssetObject;

type CacheEntry = {
  /** Immutable prefix (or complete bytes) held for this content-addressed asset_id. */
  bytes: Uint8Array;
  /** Full object byte length in R2; `bytes.byteLength < totalSize` means a prefix. */
  totalSize: number;
};

type R2ObjectLike = {
  size?: number;
  arrayBuffer?: () => Promise<ArrayBuffer>;
  text?: () => Promise<string>;
  body?: { cancel?: () => Promise<unknown> } | null;
};

/** Total cached source bytes held in memory by one Page host. */
export const MAX_SOURCE_CACHE_BYTES = 2 * 1024 * 1024;
/** Largest single source entry kept in the Page host's memory cache. */
export const MAX_SOURCE_CACHE_ENTRY_BYTES = 512 * 1024;

const decoder = new TextDecoder("utf-8");
const encoder = new TextEncoder();

/** Return a Uint8Array that owns only its visible slice, never pinning a larger
 * backing ArrayBuffer in DO memory. */
function detachSlice(bytes: Uint8Array): Uint8Array {
  return bytes.byteOffset === 0 && bytes.buffer.byteLength === bytes.byteLength
    ? bytes
    : bytes.slice();
}

export class SourceBytesCache {
  #bucket: AssetR2Bucket;
  #pageId: string;
  #maxBytes: number;
  #maxEntryBytes: number;
  #entries: Map<string, CacheEntry> = new Map();
  #totalBytes = 0;
  #closed = false;

  constructor({
    bucket,
    pageId,
    maxBytes = MAX_SOURCE_CACHE_BYTES,
    maxEntryBytes = MAX_SOURCE_CACHE_ENTRY_BYTES,
  }: {
    bucket: AssetR2Bucket;
    pageId: string;
    maxBytes?: number;
    maxEntryBytes?: number;
  }) {
    this.#bucket = bucket;
    this.#pageId = pageId;
    this.#maxBytes = Math.max(0, Math.trunc(maxBytes));
    this.#maxEntryBytes = Math.max(0, Math.trunc(maxEntryBytes));
  }

  /** Number of cached asset entries currently held in memory. */
  get size(): number {
    return this.#entries.size;
  }

  /** Total bytes currently held across all cached entries. */
  get byteSize(): number {
    return this.#totalBytes;
  }

  /** Drop all cached entries without closing the cache. */
  clear(): void {
    this.#entries.clear();
    this.#totalBytes = 0;
  }

  /** Clear and permanently close the cache: the Page's assets are being purged. */
  close(): void {
    this.#closed = true;
    this.clear();
  }

  /** Warm or upgrade the cached bytes for an immutable `assetId`. Never
   * downgrades an entry that already holds at least as many bytes. */
  put(assetId: string, bytes: Uint8Array, totalSize: number = bytes.byteLength): void {
    if (this.#closed) return;
    if (bytes.byteLength > this.#maxEntryBytes || bytes.byteLength > this.#maxBytes) return;
    const existing = this.#entries.get(assetId);
    if (existing && existing.bytes.byteLength >= bytes.byteLength) {
      this.#touch(assetId, existing);
      return;
    }
    const owned = detachSlice(bytes);
    const entry: CacheEntry = {
      bytes: owned,
      totalSize: Math.max(totalSize, owned.byteLength),
    };
    if (existing) {
      this.#totalBytes -= existing.bytes.byteLength;
      this.#entries.delete(assetId);
    }
    this.#entries.set(assetId, entry);
    this.#totalBytes += owned.byteLength;
    this.#evict();
  }

  /** Forget `assetId`, so the versions row writes replace don't push modules
   * out. A later read of a pinned revision fetches it again. */
  drop(assetId: string): void {
    const entry = this.#entries.get(assetId);
    if (entry) this.#totalBytes -= entry.bytes.byteLength;
    this.#entries.delete(assetId);
  }

  /** Read UTF-8 text for `assetId` bounded to `maxBytes`. Serves from memory
   * when a complete copy or a prefix of at least `maxBytes` is held; otherwise
   * fetches a bounded R2 range and caches/upgrades the entry. */
  async readText(
    assetId: string,
    maxBytes: number,
  ): Promise<{ text: string; truncated: boolean } | null> {
    if (this.#closed) return null;
    const limit = Math.max(0, Math.trunc(maxBytes));
    const cached = this.#entries.get(assetId);
    if (
      cached &&
      (cached.bytes.byteLength === cached.totalSize || cached.bytes.byteLength >= limit)
    ) {
      this.#touch(assetId, cached);
      const truncated = cached.totalSize > limit;
      const slice = truncated ? utf8Prefix(cached.bytes, limit) : cached.bytes;
      return { text: decoder.decode(slice), truncated };
    }
    if (typeof this.#bucket?.get !== "function") return null;
    const object = (await this.#bucket.get(imageAssetKey(this.#pageId, assetId), {
      range: { offset: 0, length: limit + 1 },
    })) as R2ObjectLike | null;
    if (!object || this.#closed) return null;
    const raw =
      typeof object.arrayBuffer === "function"
        ? new Uint8Array(await object.arrayBuffer())
        : typeof object.text === "function"
          ? encoder.encode(await object.text())
          : null;
    if (!raw) return null;
    const totalSize = Math.max(
      typeof object.size === "number" ? object.size : raw.byteLength,
      raw.byteLength,
    );
    const truncated = totalSize > limit || raw.byteLength > limit;
    const bounded = raw.byteLength > limit ? raw.subarray(0, limit) : raw;
    this.put(assetId, bounded, totalSize);
    const slice = truncated ? utf8Prefix(bounded, limit) : bounded;
    return { text: decoder.decode(slice), truncated };
  }

  /** Return a `ModuleAssetObject` for `createModuleReader`. Serves complete
   * cached bytes directly from memory; on miss, reads from R2 and warms the
   * cache if the caller actually reads the module's text. */
  async readModuleObject(assetId: string): Promise<ModuleAssetObject | null> {
    if (this.#closed) return null;
    const cached = this.#entries.get(assetId);
    if (cached && cached.bytes.byteLength === cached.totalSize) {
      this.#touch(assetId, cached);
      return {
        size: cached.totalSize,
        text: async () => decoder.decode(cached.bytes),
      };
    }
    if (typeof this.#bucket?.get !== "function") return null;
    const object = (await this.#bucket.get(
      imageAssetKey(this.#pageId, assetId),
    )) as R2ObjectLike | null;
    if (!object || this.#closed || typeof object.size !== "number") return null;
    return {
      size: object.size,
      body: object.body,
      text: async () => {
        if (typeof object.arrayBuffer === "function") {
          const bytes = new Uint8Array(await object.arrayBuffer());
          this.put(assetId, bytes, bytes.byteLength);
          return decoder.decode(bytes);
        }
        if (typeof object.text === "function") {
          const source = await object.text();
          if (object.size !== undefined && object.size <= this.#maxEntryBytes) {
            const bytes = encoder.encode(source);
            this.put(assetId, bytes, bytes.byteLength);
          }
          return source;
        }
        throw Error("Stored asset has no readable body");
      },
    };
  }

  #touch(assetId: string, entry: CacheEntry): void {
    this.#entries.delete(assetId);
    this.#entries.set(assetId, entry);
  }

  #evict(): void {
    while (this.#totalBytes > this.#maxBytes && this.#entries.size > 0) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.#entries.get(oldestKey);
      this.#entries.delete(oldestKey);
      if (oldest) this.#totalBytes -= oldest.bytes.byteLength;
    }
  }
}
