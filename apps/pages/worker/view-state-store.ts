/**
 * Normative Durable Object storage for a Page's shared view state.
 *
 * Stores live flat state keys as plain JSON strings partitioned into per-view
 * (`v:<viewId>`, <= 32 KiB) and per-channel (`c:<name>`, <= 8 KiB) buckets
 * under `host/view-state/`, with a single monotonic `seq` counter in
 * `host/view-state/meta`. Storage stays O(live keys) with zero append-only
 * history.
 *
 * All mutations (browser WebSocket `t: "state"` writes and MCP `edit_page`
 * `set_view_state`) serialize through one queue and commit via `storage.put` +
 * `storage.sync()`. Multi-key puts respect Cloudflare Durable Object's 128-key
 * per-call cap, and an ambiguous `sync()` failure reloads from storage before
 * the next write so in-memory `seq` and values never fall behind storage.
 */
import * as A from "@automerge/automerge";
import { DocStore } from "../sync/doc-store.ts";
import { treeIdForDocument } from "../shared/automerge-url.ts";
import { stateDocumentId } from "../shared/document-ids.ts";
import {
  VIEW_STATE_FORMAT,
  applyStateDelta,
  prepareStateMutation,
  type ChannelTypeRule,
  type PreparedStateMutation,
  type StatePatchRequest,
  type ViewStateMeta,
  type ViewStateSnapshot,
} from "../shared/view-state.ts";
import { HttpError, logFailure } from "./auth.ts";
import { listOperationEntries, type OperationEntry } from "./operation-journal.ts";
import { PlainByteStore, clearPrefixes } from "./plain-sync.ts";

export type PagesDurableObjectStorage = import("../types/pages.d.ts").PagesDurableObjectStorage;

/** Normative in the Page Durable Object: plain view-state metadata and buckets. */
export const VIEW_STATE_PREFIX = "host/view-state/";
export const VIEW_STATE_META_KEY = `${VIEW_STATE_PREFIX}meta`;
export const VIEW_STATE_BUCKET_PREFIX = `${VIEW_STATE_PREFIX}b/`;
/** Legacy Automerge `pages.state` marker migrated lazily on boot. */
export const LEGACY_STATE_MARKER_KEY = "host/state";
/** Cloudflare Durable Object KV caps multi-key `storage.put(record)` at 128 keys. */
export const MAX_PUT_KEYS = 128;

type StoredStateMeta = { format?: number; seq?: number };
type LegacyPendingEntry = OperationEntry & {
  doc?: string;
  changes?: Uint8Array[];
  heads?: string[];
};

export function stateBucket(flatKey: string): string {
  if (flatKey.startsWith("view/")) {
    const slash = flatKey.indexOf("/", 5);
    if (slash > 5) return `v:${flatKey.slice(5, slash)}`;
  }
  if (flatKey.startsWith("channel/")) {
    const lastSlash = flatKey.lastIndexOf("/");
    if (lastSlash > 8) return `c:${flatKey.slice(8, lastSlash)}`;
  }
  return "misc";
}

function bucketKey(bucket: string): string {
  return `${VIEW_STATE_BUCKET_PREFIX}${bucket}`;
}

function isPlainStringMap(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  for (const v of Object.values(value)) {
    if (typeof v !== "string") return false;
  }
  return true;
}

async function putBatched(
  storage: PagesDurableObjectStorage,
  entries: ReadonlyArray<[string, unknown]>,
): Promise<void> {
  for (let i = 0; i < entries.length; i += MAX_PUT_KEYS) {
    const batch: Record<string, unknown> = {};
    for (const [k, v] of entries.slice(i, i + MAX_PUT_KEYS)) batch[k] = v;
    await storage.put(batch);
  }
}

export interface ViewStateCommitResult<TExtra = undefined> {
  readonly changed: boolean;
  /** True when in-memory state was reloaded from storage before this mutation
   * (e.g. after an earlier ambiguous `storage.sync()` failure). Callers should
   * broadcast a full snapshot instead of an incremental delta. */
  readonly reloaded: boolean;
  readonly seq: number;
  readonly sets: Readonly<Record<string, string>>;
  readonly deletes: readonly string[];
  readonly snapshot: ViewStateSnapshot;
  readonly extra: TExtra;
}

export interface ViewStateBatchItem {
  req: StatePatchRequest;
  viewMeta: ViewStateMeta | undefined;
  pruneObsolete?: boolean;
}

export interface ViewStateMutateBatchOptions<TExtra = undefined> {
  items: readonly ViewStateBatchItem[];
  channelRules: (name: string) => readonly ChannelTypeRule[];
  /** Invoked when dirty state was reloaded from storage before validation, even
   * if the mutation itself subsequently throws. */
  onReloaded?: (snapshot: ViewStateSnapshot) => void;
  /** Runs inside the serialized queue after every item's `prepareStateMutation`
   * passes and before `storage.put`. May return additional DO storage entries
   * (e.g. a completed MCP receipt) to commit atomically with the state write. */
  prepareExtra?: (prepared: {
    checked: readonly PreparedStateMutation[];
    changed: boolean;
    sets: Readonly<Record<string, string>>;
    deletes: readonly string[];
    nextSeq: number;
    nextSnapshot: ViewStateSnapshot;
  }) =>
    | Promise<{ puts?: Record<string, unknown>; value: TExtra }>
    | { puts?: Record<string, unknown>; value: TExtra };
}

export interface ViewStateMutateOptions<TExtra = undefined> {
  req: StatePatchRequest;
  viewMeta: ViewStateMeta | undefined;
  channelRules: (name: string) => readonly ChannelTypeRule[];
  pruneObsolete?: boolean;
  /** Invoked when dirty state was reloaded from storage before validation, even
   * if the mutation itself subsequently throws. */
  onReloaded?: (snapshot: ViewStateSnapshot) => void;
  /** Runs inside the serialized queue after `prepareStateMutation` passes and
   * before `storage.put`. May return additional DO storage entries (e.g. a
   * completed MCP receipt) to commit atomically with the state write. */
  prepareExtra?: (prepared: {
    checked: PreparedStateMutation;
    nextSeq: number;
    nextSnapshot: ViewStateSnapshot;
  }) =>
    | Promise<{ puts?: Record<string, unknown>; value: TExtra }>
    | { puts?: Record<string, unknown>; value: TExtra };
}

export class ViewStateStore {
  #storage: PagesDurableObjectStorage;
  #seq = 0;
  #values: Record<string, string> = Object.freeze({});
  #exists = false;
  #unsupportedFormat: number | null = null;
  #unavailableReason: string | null = null;
  #needsReload = false;
  #pendingLegacyMigration: {
    pageId: string;
    completedJournal: Array<[string, OperationEntry]>;
  } | null = null;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(storage: PagesDurableObjectStorage) {
    this.#storage = storage;
  }

  get seq(): number {
    return this.#seq;
  }

  get exists(): boolean {
    return this.#exists;
  }

  get unsupportedFormat(): number | null {
    return this.#unsupportedFormat;
  }

  /** Current host-owned snapshot, or `undefined` while empty and untouched. */
  snapshot(): ViewStateSnapshot | undefined {
    if (!this.#exists) return undefined;
    return { format: VIEW_STATE_FORMAT, seq: this.#seq, values: this.#values };
  }

  /** Current snapshot for wire sync (always defined, defaulting to seq 0 / empty). */
  wireSnapshot(): ViewStateSnapshot {
    return { format: VIEW_STATE_FORMAT, seq: this.#seq, values: this.#values };
  }

  /** Refuse writes when storage holds an unsupported or unreadable state format. */
  assertWritable(): void {
    if (this.#unsupportedFormat !== null) {
      throw new HttpError(
        409,
        `Unsupported view state format ${this.#unsupportedFormat}`,
        "unsupported_state_format",
      );
    }
    if (this.#unavailableReason !== null) {
      throw new HttpError(409, this.#unavailableReason, "state_unavailable");
    }
  }

  /** Wait until all currently queued mutations have settled. */
  settled(): Promise<void> {
    return this.#queue.then(
      () => undefined,
      () => undefined,
    );
  }

  /** Reload plain state from storage inside the serialized queue if an earlier
   * `sync()` threw after `put()`. Returns `true` when in-memory state was
   * refreshed from storage. */
  reloadIfDirty(): Promise<boolean> {
    if (!this.#needsReload) return Promise.resolve(false);
    const run = async (): Promise<boolean> => {
      if (!this.#needsReload) return false;
      await this.#loadPlainFromStorage();
      this.#needsReload = false;
      return true;
    };
    const next = this.#queue.then(run, run);
    this.#queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Forget in-memory state (e.g. after Page purge or drop). */
  drop(): void {
    this.#seq = 0;
    this.#values = Object.freeze({});
    this.#exists = false;
    this.#unsupportedFormat = null;
    this.#unavailableReason = null;
    this.#needsReload = false;
    this.#pendingLegacyMigration = null;
  }

  /**
   * Load plain view state from DO storage, or lazily migrate a legacy
   * Automerge `pages.state` document (including any pending legacy
   * `set_view_state` journal intents) once on boot.
   */
  async load(pageId: string, { editable = true }: { editable?: boolean } = {}): Promise<void> {
    this.drop();
    const loadedPlain = await this.#loadPlainFromStorage();
    if (loadedPlain) {
      if (editable && this.#unsupportedFormat === null) {
        // Finish cleaning up any legacy marker or pending intents left by a crash after copy.
        const legacy = await this.#storage.get(LEGACY_STATE_MARKER_KEY);
        if (legacy !== undefined) await this.#cleanupLegacy(pageId).catch(() => {});
      }
      return;
    }

    // Check for a legacy Automerge `pages.state` document to migrate once.
    const legacy = await this.#storage.get<StoredStateMeta>(LEGACY_STATE_MARKER_KEY);
    if (!legacy) return;
    if (legacy.format !== VIEW_STATE_FORMAT) {
      this.#unsupportedFormat = typeof legacy.format === "number" ? legacy.format : -1;
      return;
    }
    let migrated: {
      seq: number;
      values: Record<string, string>;
      completedJournal: Array<[string, OperationEntry]>;
    };
    try {
      migrated = await this.#readLegacyAutomerge(pageId);
    } catch (error) {
      logFailure(error, "view-state-legacy-migrate");
      // Keep the Page readable for prose and comments; leave legacy bytes
      // untouched and refuse view-state writes until repaired.
      this.#unavailableReason = "Legacy view state could not be loaded.";
      return;
    }
    if (editable) {
      await this.#persistLegacyMigration(
        pageId,
        migrated.values,
        migrated.seq,
        migrated.completedJournal,
      );
    } else {
      // Remember that plain buckets and completed journal entries still need to
      // be persisted if this Page later becomes editable (e.g. restored from Trash).
      this.#pendingLegacyMigration = { pageId, completedJournal: migrated.completedJournal };
    }
    this.#seq = migrated.seq;
    this.#values = Object.freeze(migrated.values);
    this.#exists = true;
  }

  /**
   * Serialize and atomically persist one view-state mutation (browser WS write
   * or single MCP `edit_page` `set_view_state`).
   */
  mutate<TExtra = undefined>(
    options: ViewStateMutateOptions<TExtra>,
  ): Promise<ViewStateCommitResult<TExtra>> {
    return this.mutateBatch({
      items: [
        {
          req: options.req,
          viewMeta: options.viewMeta,
          ...(options.pruneObsolete === undefined ? {} : { pruneObsolete: options.pruneObsolete }),
        },
      ],
      channelRules: options.channelRules,
      onReloaded: options.onReloaded,
      prepareExtra: options.prepareExtra
        ? ({ checked, nextSeq, nextSnapshot }) =>
            options.prepareExtra!({ checked: checked[0], nextSeq, nextSnapshot })
        : undefined,
    });
  }

  /**
   * Serialize and atomically persist one or more view-state mutations inside
   * the store queue. Each item validates against the running post-previous-op
   * snapshot; if any item fails validation or an `expected` conflict fence,
   * nothing is written, `seq` does not advance, and no delta is returned.
   */
  mutateBatch<TExtra = undefined>(
    options: ViewStateMutateBatchOptions<TExtra>,
  ): Promise<ViewStateCommitResult<TExtra>> {
    const run = async (): Promise<ViewStateCommitResult<TExtra>> => {
      if (this.#pendingLegacyMigration) {
        const { pageId, completedJournal } = this.#pendingLegacyMigration;
        await this.#persistLegacyMigration(pageId, this.#values, this.#seq, completedJournal);
        this.#pendingLegacyMigration = null;
      }
      let reloaded = false;
      if (this.#needsReload) {
        await this.#loadPlainFromStorage();
        this.#needsReload = false;
        reloaded = true;
        options.onReloaded?.(this.wireSnapshot());
      }
      this.assertWritable();

      let runningValues: Readonly<Record<string, string>> = this.#values;
      const checkedItems: PreparedStateMutation[] = [];
      const mergedSets: Record<string, string> = {};
      const mergedDeletes = new Set<string>();

      for (const item of options.items) {
        let checked: PreparedStateMutation;
        try {
          checked = prepareStateMutation(
            { format: VIEW_STATE_FORMAT, seq: this.#seq, values: runningValues },
            item.req,
            item.viewMeta,
            options.channelRules,
            item.pruneObsolete === undefined ? undefined : { pruneObsolete: item.pruneObsolete },
          );
        } catch (error) {
          const e = error as { status?: number; code?: string; message?: string };
          throw new HttpError(
            e.status ?? 400,
            e.message ?? "Invalid view state update",
            e.code ?? "invalid_state",
          );
        }
        checkedItems.push(checked);
        if (checked.changed) {
          runningValues = applyStateDelta(runningValues, checked.sets, checked.deletes);
          for (const [k, v] of Object.entries(checked.sets)) {
            mergedDeletes.delete(k);
            mergedSets[k] = v;
          }
          for (const k of checked.deletes) {
            delete mergedSets[k];
            mergedDeletes.add(k);
          }
        }
      }

      // Drop net no-ops when a later op restores a key to its pre-batch state.
      for (const [k, v] of Object.entries(mergedSets)) {
        if (this.#values[k] === v) delete mergedSets[k];
      }
      for (const k of mergedDeletes) {
        if (this.#values[k] === undefined) mergedDeletes.delete(k);
      }

      const finalDeletes = [...mergedDeletes];
      const changed = Object.keys(mergedSets).length > 0 || finalDeletes.length > 0;
      const nextSeq = changed ? this.#seq + 1 : this.#seq;
      const nextValues = changed ? Object.freeze(runningValues) : this.#values;
      const nextSnapshot: ViewStateSnapshot = {
        format: VIEW_STATE_FORMAT,
        seq: nextSeq,
        values: nextValues,
      };

      const touchedBuckets = new Set<string>();
      if (changed) {
        for (const key of Object.keys(mergedSets)) touchedBuckets.add(stateBucket(key));
        for (const key of finalDeletes) touchedBuckets.add(stateBucket(key));
        // Reserve 2 keys for VIEW_STATE_META_KEY and the caller's nonce receipt
        // so the entire batch always lands in one atomic storage.put.
        if (touchedBuckets.size > MAX_PUT_KEYS - 2) {
          throw new HttpError(
            400,
            "Too many state buckets in one set_view_state batch; split into smaller edit_page requests.",
            "invalid_state",
          );
        }
      }

      const extraResult = options.prepareExtra
        ? await options.prepareExtra({
            checked: checkedItems,
            changed,
            sets: mergedSets,
            deletes: finalDeletes,
            nextSeq,
            nextSnapshot,
          })
        : ({ value: undefined as TExtra } as { puts?: Record<string, unknown>; value: TExtra });

      const puts: Record<string, unknown> = {};
      const emptiedKeys: string[] = [];

      if (changed) {
        for (const bucket of touchedBuckets) {
          const map: Record<string, string> = {};
          for (const [flatKey, encoded] of Object.entries(nextValues)) {
            if (stateBucket(flatKey) === bucket) map[flatKey] = encoded;
          }
          const key = bucketKey(bucket);
          // Write emptied buckets as `{}` inside the atomic put so a crash
          // before the follow-up delete cannot resurrect removed keys.
          puts[key] = map;
          if (Object.keys(map).length === 0) emptiedKeys.push(key);
        }
        puts[VIEW_STATE_META_KEY] = { format: VIEW_STATE_FORMAT, seq: nextSeq };
      }
      if (extraResult.puts) Object.assign(puts, extraResult.puts);

      const putEntries = Object.entries(puts);
      if (putEntries.length > MAX_PUT_KEYS) {
        throw new HttpError(
          400,
          "Too many state keys in one set_view_state batch; split into smaller edit_page requests.",
          "invalid_state",
        );
      }
      if (putEntries.length > 0) {
        await this.#storage.put(puts);
        try {
          await this.#syncStorage();
        } catch (error) {
          // `put` already landed in storage even though `sync` threw: mark
          // memory dirty so the next operation reloads durable state instead
          // of lagging behind or reusing `seq`.
          this.#needsReload = true;
          throw error;
        }
        if (emptiedKeys.length > 0) {
          await this.#storage.delete(emptiedKeys).catch(() => {});
        }
      }

      if (changed) {
        this.#seq = nextSeq;
        this.#values = nextValues;
        this.#exists = true;
      }

      return {
        changed,
        reloaded,
        seq: this.#seq,
        sets: mergedSets,
        deletes: finalDeletes,
        snapshot: this.wireSnapshot(),
        extra: extraResult.value,
      };
    };

    const next = this.#queue.then(run, run);
    this.#queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Remove all plain view-state keys and any unmigrated legacy Automerge doc. */
  async purge(pageId: string): Promise<void> {
    await this.settled();
    await clearPrefixes(this.#storage, [VIEW_STATE_PREFIX]);
    if ((await this.#storage.get(LEGACY_STATE_MARKER_KEY)) !== undefined) {
      await this.#cleanupLegacy(pageId);
    }
    this.drop();
  }

  async #persistLegacyMigration(
    pageId: string,
    values: Readonly<Record<string, string>>,
    seq: number,
    completedJournal: ReadonlyArray<[string, OperationEntry]>,
  ): Promise<void> {
    // Write buckets in <= 128-key batches BEFORE meta so a crash before meta
    // cleanly reruns migration on the next boot.
    const bucketEntries = this.#buildBucketEntries(values);
    if (bucketEntries.length > 0) await putBatched(this.#storage, bucketEntries);
    const finalizeEntries: Array<[string, unknown]> = [
      ...completedJournal,
      [VIEW_STATE_META_KEY, { format: VIEW_STATE_FORMAT, seq }],
    ];
    await putBatched(this.#storage, finalizeEntries);
    await this.#syncStorage();
    await this.#cleanupLegacy(pageId).catch(() => {});
  }

  async #loadPlainFromStorage(): Promise<boolean> {
    const entries = await this.#storage.list({ prefix: VIEW_STATE_PREFIX });
    const rawMeta = entries.get(VIEW_STATE_META_KEY) as StoredStateMeta | undefined;
    if (rawMeta === undefined) return false;
    if (rawMeta?.format !== VIEW_STATE_FORMAT) {
      this.#unsupportedFormat = typeof rawMeta?.format === "number" ? rawMeta.format : -1;
      return true;
    }
    const values: Record<string, string> = {};
    for (const [key, value] of entries) {
      if (!key.startsWith(VIEW_STATE_BUCKET_PREFIX) || !isPlainStringMap(value)) continue;
      for (const [flatKey, encoded] of Object.entries(value)) values[flatKey] = encoded;
    }
    this.#unsupportedFormat = null;
    this.#unavailableReason = null;
    this.#seq =
      typeof rawMeta.seq === "number" && Number.isSafeInteger(rawMeta.seq) && rawMeta.seq >= 0
        ? rawMeta.seq
        : 0;
    this.#values = Object.freeze(values);
    this.#exists = true;
    return true;
  }

  async #syncStorage(): Promise<void> {
    if (typeof this.#storage.sync === "function") await this.#storage.sync();
  }

  #buildBucketEntries(
    values: Readonly<Record<string, string>>,
  ): Array<[string, Record<string, string>]> {
    const byBucket = new Map<string, Record<string, string>>();
    for (const [flatKey, encoded] of Object.entries(values)) {
      const bucket = stateBucket(flatKey);
      let map = byBucket.get(bucket);
      if (!map) {
        map = {};
        byBucket.set(bucket, map);
      }
      map[flatKey] = encoded;
    }
    return [...byBucket.entries()].map(([bucket, map]) => [bucketKey(bucket), map]);
  }

  async #readLegacyAutomerge(pageId: string): Promise<{
    seq: number;
    values: Record<string, string>;
    completedJournal: Array<[string, OperationEntry]>;
  }> {
    const treeId = treeIdForDocument(await stateDocumentId(pageId));
    const store = new DocStore(new PlainByteStore(this.#storage));
    const stored = await store.read(treeId);
    const pendingState: Array<{ key: string; entry: LegacyPendingEntry }> = [];
    for (const [key, raw] of await listOperationEntries(this.#storage)) {
      const entry = raw as LegacyPendingEntry;
      if (entry.pending && entry.doc === "state" && Array.isArray(entry.changes)) {
        pendingState.push({ key, entry });
      }
    }

    if (!stored) {
      if (pendingState.length > 0) {
        throw new Error("Pending legacy view-state intents cannot replay without stored doc");
      }
      return { seq: 0, values: {}, completedJournal: [] };
    }
    const parts = [stored.snapshot, ...stored.chunks].filter(
      (part): part is Uint8Array => part !== null,
    );
    if (!parts.length) {
      if (pendingState.length > 0) {
        throw new Error("Pending legacy view-state intents cannot replay without stored chunks");
      }
      return { seq: 0, values: {}, completedJournal: [] };
    }
    const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
    const joined = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      joined.set(part, offset);
      offset += part.byteLength;
    }
    let doc = A.load<{ seq?: number; values?: Record<string, { toString(): string } | string> }>(
      joined,
    );
    const completedJournal: Array<[string, OperationEntry]> = [];
    try {
      if (pendingState.length > 0) {
        const changes = pendingState.flatMap((item) => item.entry.changes ?? []);
        const applied = A.applyChanges(doc, changes)[0];
        doc = applied;
        for (const item of pendingState) {
          if (!item.entry.heads || !A.hasHeads(doc, item.entry.heads)) {
            throw new Error("Recorded legacy view-state dependencies are unavailable");
          }
          const completed: LegacyPendingEntry = { ...item.entry, pending: false };
          delete completed.changes;
          completedJournal.push([item.key, completed]);
        }
      }
      const values: Record<string, string> = {};
      if (doc.values && typeof doc.values === "object") {
        for (const [key, raw] of Object.entries(doc.values)) {
          if (raw === undefined || raw === null) continue;
          values[key] = typeof raw === "string" ? raw : String(raw);
        }
      }
      const changeSeq = Math.max(0, A.stats(doc).numChanges - 1);
      const legacySeq =
        typeof doc.seq === "number" && Number.isSafeInteger(doc.seq) && doc.seq >= 0 ? doc.seq : 0;
      return { seq: Math.max(changeSeq, legacySeq), values, completedJournal };
    } finally {
      A.free(doc);
    }
  }

  async #cleanupLegacy(pageId: string): Promise<void> {
    const treeId = treeIdForDocument(await stateDocumentId(pageId));
    const store = new DocStore(new PlainByteStore(this.#storage));
    try {
      await store.remove(treeId);
    } catch (error) {
      logFailure(error, "view-state-legacy-cleanup");
    }
    await this.#storage.delete(LEGACY_STATE_MARKER_KEY);
  }
}
