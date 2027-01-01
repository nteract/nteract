/** Zero-WASM live profile client with monotonic version merging and optional
 * IndexedDB persistence (`pages-profiles-v1` / `profiles`). */

export interface LiveProfile {
  displayName: string | null;
  imageUrl: string | null;
  version: number;
}

export type ProfileResolver = (
  principal?: string | null,
  actorId?: string | null,
) => LiveProfile | null;

export interface FetchPageProfilesOptions {
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}

export interface ProfileClientOptions {
  dbName?: string;
  indexedDB?: IDBFactory | null;
  hydrateTimeoutMs?: number;
}

interface StoredProfileRecord extends LiveProfile {
  subjectKey: string;
}

export const PROFILE_DB_NAME = "pages-profiles-v1";
export const PROFILE_STORE_NAME = "profiles";

const SUBJECT_KEY_PATTERN = /^[0-9a-f]{32}$/;
const MAX_KNOWN_ENTRIES = 200;
const MAX_IMAGE_URL_LENGTH = 2048;
const DEFAULT_HYDRATE_TIMEOUT_MS = 500;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sanitizeImageUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_IMAGE_URL_LENGTH) {
    return null;
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return null;
    return raw;
  } catch {
    return null;
  }
}

function normalizeProfile(raw: unknown): LiveProfile | null {
  if (!isRecord(raw)) return null;
  const version = raw.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version <= 0) return null;
  const displayName =
    typeof raw.displayName === "string" && raw.displayName.length > 0 ? raw.displayName : null;
  const imageUrl = sanitizeImageUrl(raw.imageUrl);
  return { displayName, imageUrl, version };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  if (timeoutMs <= 0) return promise;
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

export class ProfileClient {
  private readonly dbName: string;
  private readonly idbOption: IDBFactory | null | undefined;
  private readonly hydrateTimeoutMs: number;
  private readonly profiles = new Map<string, LiveProfile>();
  private readonly subjects = new Map<string, string>();
  private readonly pageSubjectKeys = new Map<string, Set<string>>();
  private readonly pageSubjects = new Map<string, Record<string, unknown>>();
  private readonly pageAgents = new Map<string, Record<string, unknown>>();
  private readonly listeners = new Set<() => void>();
  private generation = 0;
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private hydrated: Promise<void> | null = null;

  constructor(options: ProfileClientOptions = {}) {
    this.dbName = options.dbName ?? PROFILE_DB_NAME;
    this.idbOption = options.indexedDB;
    this.hydrateTimeoutMs = options.hydrateTimeoutMs ?? DEFAULT_HYDRATE_TIMEOUT_MS;
  }

  private getIdbFactory(): IDBFactory | null {
    if (this.idbOption !== undefined) return this.idbOption;
    try {
      return typeof globalThis.indexedDB !== "undefined" ? globalThis.indexedDB : null;
    } catch {
      return null;
    }
  }

  private openDb(): Promise<IDBDatabase | null> {
    if (this.dbPromise) return this.dbPromise;
    const factory = this.getIdbFactory();
    if (!factory) {
      this.dbPromise = Promise.resolve(null);
      return this.dbPromise;
    }
    this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      let settled = false;
      const done = (db: IDBDatabase | null) => {
        if (settled) return;
        settled = true;
        resolve(db);
      };
      try {
        const req = factory.open(this.dbName, 1);
        req.onupgradeneeded = () => {
          try {
            const db = req.result;
            if (!db.objectStoreNames.contains(PROFILE_STORE_NAME)) {
              db.createObjectStore(PROFILE_STORE_NAME, { keyPath: "subjectKey" });
            }
          } catch {
            // Ignore upgrade errors; open will fail and resolve null.
          }
        };
        req.onsuccess = () => done(req.result);
        req.onerror = () => done(null);
        req.onblocked = () => done(null);
      } catch {
        done(null);
      }
    });
    return this.dbPromise;
  }

  /**
   * Loads persisted profiles from IndexedDB into the in-memory cache using
   * monotonic version merging. Bounded by `hydrateTimeoutMs` so a stalled
   * IndexedDB never blocks live fetches. Safe to call repeatedly; no-ops when
   * IndexedDB is unavailable or blocked.
   */
  hydrate(): Promise<void> {
    if (this.hydrated) return this.hydrated;
    const gen = this.generation;
    const work = (async () => {
      const db = await this.openDb();
      if (!db || this.generation !== gen) return;
      const rows = await new Promise<unknown[]>((resolve) => {
        try {
          const tx = db.transaction(PROFILE_STORE_NAME, "readonly");
          const store = tx.objectStore(PROFILE_STORE_NAME);
          const req = store.getAll();
          req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
          req.onerror = () => resolve([]);
        } catch {
          resolve([]);
        }
      });
      if (this.generation !== gen) return;
      let changed = false;
      for (const row of rows) {
        if (!isRecord(row) || typeof row.subjectKey !== "string") continue;
        if (!SUBJECT_KEY_PATTERN.test(row.subjectKey)) continue;
        const incoming = normalizeProfile(row);
        if (!incoming) continue;
        const existing = this.profiles.get(row.subjectKey);
        if (existing && incoming.version <= existing.version) continue;
        this.profiles.set(row.subjectKey, incoming);
        changed = true;
      }
      if (changed) this.notify();
    })();
    this.hydrated = withTimeout(work, this.hydrateTimeoutMs, undefined);
    return this.hydrated;
  }

  private async persistEntries(entries: StoredProfileRecord[], gen: number): Promise<void> {
    if (!entries.length || this.generation !== gen) return;
    const write = (async () => {
      const db = await this.openDb();
      if (!db || this.generation !== gen) return;
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(PROFILE_STORE_NAME, "readwrite");
          const store = tx.objectStore(PROFILE_STORE_NAME);
          for (const entry of entries) {
            const getReq = store.get(entry.subjectKey);
            getReq.onsuccess = () => {
              if (this.generation !== gen) return;
              const existing = normalizeProfile(getReq.result);
              if (!existing || entry.version > existing.version) {
                store.put(entry);
              }
            };
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
    })();
    await withTimeout(write, this.hydrateTimeoutMs, undefined);
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Monotonically merges subject mappings and profile entries. Incoming
   * profiles are accepted strictly when `incoming.version > existing.version`.
   * Notifies in-memory listeners immediately before awaiting IndexedDB writes.
   */
  async merge(
    incomingSubjects?: Record<string, unknown> | null,
    incomingProfiles?: Record<string, unknown> | null,
    pageId?: string,
  ): Promise<boolean> {
    const gen = this.generation;
    let changed = false;
    let pageKeys = pageId ? this.pageSubjectKeys.get(pageId) : undefined;
    const trackPageKey = (key: string) => {
      if (!pageId) return;
      if (!pageKeys) {
        pageKeys = new Set<string>();
        this.pageSubjectKeys.set(pageId, pageKeys);
      }
      pageKeys.add(key);
    };

    if (isRecord(incomingSubjects)) {
      for (const [subject, key] of Object.entries(incomingSubjects)) {
        if (typeof key !== "string" || !SUBJECT_KEY_PATTERN.test(key)) continue;
        trackPageKey(key);
        if (this.subjects.get(subject) !== key) {
          this.subjects.set(subject, key);
          changed = true;
        }
      }
    }

    const updated: StoredProfileRecord[] = [];
    if (isRecord(incomingProfiles)) {
      for (const [subjectKey, raw] of Object.entries(incomingProfiles)) {
        if (!SUBJECT_KEY_PATTERN.test(subjectKey)) continue;
        trackPageKey(subjectKey);
        const incoming = normalizeProfile(raw);
        if (!incoming) continue;
        const existing = this.profiles.get(subjectKey);
        if (existing && incoming.version <= existing.version) continue;
        this.profiles.set(subjectKey, incoming);
        updated.push({ subjectKey, ...incoming });
        changed = true;
      }
    }

    if (changed) this.notify();
    if (updated.length) {
      await this.persistEntries(updated, gen);
    }
    return changed;
  }

  /**
   * Returns a bounded map of cached `subjectKey -> version` for incremental
   * profile fetches, prioritizing keys seen on `pageId` first.
   */
  knownVersions(pageId?: string): Record<string, number> {
    const known: Record<string, number> = {};
    let count = 0;
    const pageKeys = pageId ? this.pageSubjectKeys.get(pageId) : undefined;
    if (pageKeys) {
      for (const subjectKey of pageKeys) {
        if (count >= MAX_KNOWN_ENTRIES) return known;
        const profile = this.profiles.get(subjectKey);
        if (!profile) continue;
        known[subjectKey] = profile.version;
        count += 1;
      }
    }
    for (const [subjectKey, profile] of this.profiles) {
      if (count >= MAX_KNOWN_ENTRIES) break;
      if (subjectKey in known) continue;
      known[subjectKey] = profile.version;
      count += 1;
    }
    return known;
  }

  /**
   * Fetches updated profiles for all subjects authorized on `pageId`, sending
   * cached `known` versions so unchanged entries are skipped on the wire.
   */
  async fetchPageProfiles(
    pageId: string,
    options: FetchPageProfilesOptions = {},
  ): Promise<boolean> {
    if (!pageId) return false;
    const gen = this.generation;
    await this.hydrate();
    if (this.generation !== gen) return false;
    const fetchFn = options.fetchFn ?? globalThis.fetch;
    if (typeof fetchFn !== "function") return false;
    const response = await fetchFn(`/api/pages/${encodeURIComponent(pageId)}/profiles`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ known: this.knownVersions(pageId) }),
      signal: options.signal,
    });
    if (this.generation !== gen || !response.ok) return false;
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return false;
    }
    if (this.generation !== gen || !isRecord(body)) return false;
    this.pageSubjects.set(pageId, isRecord(body.subjects) ? body.subjects : {});
    this.pageAgents.set(pageId, isRecord(body.agentProfiles) ? body.agentProfiles : {});
    const merged = await this.merge(
      isRecord(body.subjects) ? body.subjects : null,
      isRecord(body.profiles) ? body.profiles : null,
      pageId,
    );
    if (!merged) this.notify();
    return true;
  }

  /** Latest per-Page authorized subjects & agent profiles (replaced on each fetch). */
  pageSnapshot(pageId: string): {
    subjects: Record<string, unknown> | undefined;
    agents: Record<string, unknown> | undefined;
    generation: number;
  } {
    return {
      subjects: this.pageSubjects.get(pageId),
      agents: this.pageAgents.get(pageId),
      generation: this.generation,
    };
  }

  /** Lookup a cached profile by its 32-hex subjectKey. */
  profileByKey(key: string): LiveProfile | null {
    return this.profiles.get(key) ?? null;
  }

  /**
   * Clears all in-memory profile state, invalidates any in-flight hydrate,
   * fetch, or merge operations, notifies listeners, and clears the IndexedDB
   * `profiles` store.
   */
  async clear(): Promise<void> {
    this.generation += 1;
    this.profiles.clear();
    this.subjects.clear();
    this.pageSubjectKeys.clear();
    this.pageSubjects.clear();
    this.pageAgents.clear();
    this.hydrated = null;
    this.notify();

    const clearIdb = (async () => {
      const db = await this.openDb();
      if (!db) return;
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(PROFILE_STORE_NAME, "readwrite");
          const store = tx.objectStore(PROFILE_STORE_NAME);
          store.clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
    })();
    await withTimeout(clearIdb, this.hydrateTimeoutMs, undefined);
  }

  /**
   * Resolves a cached live profile. Prefers verified `agent:<actorId>` when
   * `actorId` is provided, falling back to `user:<principal>`.
   */
  resolveProfile(principal?: string | null, actorId?: string | null): LiveProfile | null {
    if (actorId) {
      const agentKey = this.subjects.get(`agent:${actorId}`);
      const agentProfile = agentKey ? this.profiles.get(agentKey) : undefined;
      if (agentProfile) return agentProfile;
    }
    if (principal) {
      const userKey = this.subjects.get(`user:${principal}`);
      const userProfile = userKey ? this.profiles.get(userKey) : undefined;
      if (userProfile) return userProfile;
    }
    return null;
  }

  /**
   * Closes the IndexedDB connection if open.
   */
  async close(): Promise<void> {
    if (!this.dbPromise) return;
    const db = await this.dbPromise;
    db?.close();
    this.dbPromise = null;
    this.hydrated = null;
  }
}
