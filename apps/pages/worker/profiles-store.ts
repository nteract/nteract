/** Unified D1 profile store for people, agents, and organizations.
 *
 * Identity providers (Kilo, authsu) own each subject's current display name
 * and avatar. `pages_profiles` caches Pages' latest verified observation per
 * `(namespace, subject_id)` with a monotonically increasing `version` so
 * viewers can fetch incremental updates via `subject_key` from D1 read
 * replicas. Writes go to the primary and are fenced on `updated_at`. */
import { WRITER_LIMITS } from "../model/author.ts";
import { migrateSchema } from "./d1-schema.ts";
import { openSession, readReplica } from "./d1-sessions.ts";
import { isolateSetup } from "./isolate-setup.ts";
import { validProfilePictureUrl } from "./profile-pictures.ts";

export type PagesD1Database = import("../types/pages.d.ts").PagesD1Database;

export const PROFILE_NAMESPACE = Object.freeze({
  USER: "user",
  AGENT: "agent",
  ORG: "org",
} as const);

export type ProfileNamespace = (typeof PROFILE_NAMESPACE)[keyof typeof PROFILE_NAMESPACE];

export interface StoredProfile {
  namespace: ProfileNamespace;
  subjectId: string;
  subjectKey: string;
  displayName: string | null;
  imageUrl: string | null;
  version: number;
  updatedAt: number;
}

export interface ProfileUpsert {
  namespace: ProfileNamespace;
  subjectId: string;
  displayName?: string | null;
  imageUrl?: string | null;
}

export interface ReadProfilesOptions {
  knownVersions?: ReadonlyMap<string, number>;
}

const VALID_NAMESPACES: ReadonlySet<string> = new Set(Object.values(PROFILE_NAMESPACE));
const SUBJECT_KEY_PATTERN = /^[0-9a-f]{32}$/;
const MAX_LOOKUP_BATCH = 99;
const MAX_UPSERT_BATCH = 50;

const UPSERT_SQL = `INSERT INTO pages_profiles (
  namespace, subject_id, subject_key, display_name, image_url, version, updated_at
)
VALUES (?, ?, ?, ?, ?, 1, ?)
ON CONFLICT(namespace, subject_id) DO UPDATE SET
  display_name = CASE WHEN ? THEN excluded.display_name ELSE pages_profiles.display_name END,
  image_url = CASE WHEN ? THEN excluded.image_url ELSE pages_profiles.image_url END,
  version = CASE
    WHEN (? AND pages_profiles.display_name IS NOT excluded.display_name)
      OR (? AND pages_profiles.image_url IS NOT excluded.image_url)
    THEN pages_profiles.version + 1
    ELSE pages_profiles.version
  END,
  updated_at = excluded.updated_at
WHERE excluded.updated_at >= pages_profiles.updated_at`;

const isProfileNamespace = (value: unknown): value is ProfileNamespace =>
  typeof value === "string" && VALID_NAMESPACES.has(value);

/**
 * First 16 bytes (32 lowercase hex chars) of SHA-256 of
 * `${namespace}\0${subjectId}`.
 */
export async function profileSubjectKey(
  namespace: ProfileNamespace,
  subjectId: string,
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${namespace}\0${subjectId}`),
  );
  return Array.from(new Uint8Array(digest, 0, 16), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export const profilesReady = isolateSetup((db: PagesD1Database) =>
  migrateSchema(db, {
    table: "pages_profiles_schema",
    migrations: [
      {
        version: 1,
        name: "pages_profiles",
        statements: [
          `CREATE TABLE IF NOT EXISTS pages_profiles (
            namespace TEXT NOT NULL,
            subject_id TEXT NOT NULL,
            subject_key TEXT NOT NULL,
            display_name TEXT,
            image_url TEXT,
            version INTEGER NOT NULL DEFAULT 1,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (namespace, subject_id)
          ) WITHOUT ROWID`,
          `CREATE UNIQUE INDEX IF NOT EXISTS pages_profiles_subject_key
            ON pages_profiles (subject_key)`,
        ],
      },
    ],
  }),
);

function normalizeDisplayName(value: string | null | undefined): {
  provided: 0 | 1;
  value: string | null;
} {
  if (value === undefined) return { provided: 0, value: null };
  if (value === null) return { provided: 1, value: null };
  if (typeof value !== "string") return { provided: 0, value: null };
  const trimmed = value.trim();
  if (!trimmed) return { provided: 1, value: null };
  let bounded = trimmed.slice(0, WRITER_LIMITS.displayName);
  if (/[\ud800-\udbff]$/.test(bounded)) bounded = bounded.slice(0, -1);
  return { provided: 1, value: bounded || null };
}

function normalizeImageUrl(value: string | null | undefined): {
  provided: 0 | 1;
  value: string | null;
} {
  if (value === undefined) return { provided: 0, value: null };
  if (value === null) return { provided: 1, value: null };
  const valid = validProfilePictureUrl(value);
  return valid ? { provided: 1, value: valid } : { provided: 0, value: null };
}

interface NormalizedUpsert {
  namespace: ProfileNamespace;
  subjectId: string;
  subjectKey: string;
  hasDisplayName: 0 | 1;
  displayName: string | null;
  hasImageUrl: 0 | 1;
  imageUrl: string | null;
}

async function prepareUpserts(entries: readonly ProfileUpsert[]): Promise<NormalizedUpsert[]> {
  const valid = entries.filter(
    (entry) =>
      isProfileNamespace(entry.namespace) &&
      typeof entry.subjectId === "string" &&
      entry.subjectId.length > 0,
  );
  if (!valid.length) return [];
  return Promise.all(
    valid.map(async (entry) => {
      const displayName = normalizeDisplayName(entry.displayName);
      const imageUrl = normalizeImageUrl(entry.imageUrl);
      return {
        namespace: entry.namespace,
        subjectId: entry.subjectId,
        subjectKey: await profileSubjectKey(entry.namespace, entry.subjectId),
        hasDisplayName: displayName.provided,
        displayName: displayName.value,
        hasImageUrl: imageUrl.provided,
        imageUrl: imageUrl.value,
      };
    }),
  );
}

/**
 * Upserts a batch of profiles on the D1 primary, fenced on `updated_at`.
 * Fields passed as `undefined` preserve the stored value; explicit `null`
 * clears the field. `version` increments only when `display_name` or
 * `image_url` actually changes.
 */
export async function upsertProfiles(
  db: PagesD1Database | undefined,
  entries: readonly ProfileUpsert[],
  now: number = Date.now(),
): Promise<void> {
  if (!db || !entries.length) return;
  const prepared = await prepareUpserts(entries);
  if (!prepared.length) return;
  await profilesReady(db);
  const primary = openSession(db, "first-primary");
  const bind = (item: NormalizedUpsert) =>
    primary
      .prepare(UPSERT_SQL)
      .bind(
        item.namespace,
        item.subjectId,
        item.subjectKey,
        item.displayName,
        item.imageUrl,
        now,
        item.hasDisplayName,
        item.hasImageUrl,
        item.hasDisplayName,
        item.hasImageUrl,
      );
  if (prepared.length === 1 || typeof primary.batch !== "function") {
    for (const item of prepared) await bind(item).run();
    return;
  }
  for (let start = 0; start < prepared.length; start += MAX_UPSERT_BATCH) {
    const chunk = prepared.slice(start, start + MAX_UPSERT_BATCH);
    await primary.batch(chunk.map(bind));
  }
}

/**
 * Upserts a single profile on the D1 primary.
 */
export async function upsertProfile(
  db: PagesD1Database | undefined,
  entry: ProfileUpsert,
  now: number = Date.now(),
): Promise<void> {
  await upsertProfiles(db, [entry], now);
}

/**
 * Reads stored profiles by their 32-hex `subject_key` values from the nearest
 * D1 read replica. When `options.knownVersions` is provided, only rows with
 * `version > (knownVersions.get(key) ?? 0)` are returned.
 */
export async function readProfilesByKeys(
  db: PagesD1Database | undefined,
  keys: readonly string[],
  options?: ReadProfilesOptions,
): Promise<Map<string, StoredProfile>> {
  if (!db || !keys.length) return new Map();
  const unique = [
    ...new Set(keys.filter((key) => typeof key === "string" && SUBJECT_KEY_PATTERN.test(key))),
  ];
  if (!unique.length) return new Map();
  await profilesReady(db);
  const knownVersions = options?.knownVersions;
  return readReplica(db, async (reader) => {
    const profiles = new Map<string, StoredProfile>();
    for (let start = 0; start < unique.length; start += MAX_LOOKUP_BATCH) {
      const group = unique.slice(start, start + MAX_LOOKUP_BATCH);
      const { results } = await reader
        .prepare(
          `SELECT namespace, subject_id, subject_key, display_name, image_url, version, updated_at
           FROM pages_profiles
           WHERE subject_key IN (${group.map(() => "?").join(",")})`,
        )
        .bind(...group)
        .all();
      for (const row of results ?? []) {
        const record = row as {
          namespace?: unknown;
          subject_id?: unknown;
          subject_key?: unknown;
          display_name?: unknown;
          image_url?: unknown;
          version?: unknown;
          updated_at?: unknown;
        };
        if (
          !isProfileNamespace(record.namespace) ||
          typeof record.subject_id !== "string" ||
          typeof record.subject_key !== "string"
        )
          continue;
        const version = Number(record.version);
        const updatedAt = Number(record.updated_at);
        if (!Number.isFinite(version) || !Number.isFinite(updatedAt)) continue;
        if (knownVersions && version <= (knownVersions.get(record.subject_key) ?? 0)) continue;
        const displayName =
          typeof record.display_name === "string" && record.display_name.length > 0
            ? record.display_name
            : null;
        profiles.set(record.subject_key, {
          namespace: record.namespace,
          subjectId: record.subject_id,
          subjectKey: record.subject_key,
          displayName,
          imageUrl: validProfilePictureUrl(record.image_url),
          version,
          updatedAt,
        });
      }
    }
    return profiles;
  });
}

/**
 * Reads stored profiles for `(namespace, subjectId)` pairs from the nearest
 * D1 read replica, returning a Map keyed by `subjectKey`.
 */
export async function readProfiles(
  db: PagesD1Database | undefined,
  subjects: readonly { namespace: ProfileNamespace; subjectId: string }[],
  options?: ReadProfilesOptions,
): Promise<Map<string, StoredProfile>> {
  if (!db || !subjects.length) return new Map();
  const seen = new Set<string>();
  const unique: { namespace: ProfileNamespace; subjectId: string }[] = [];
  for (const subject of subjects) {
    if (
      !isProfileNamespace(subject.namespace) ||
      typeof subject.subjectId !== "string" ||
      !subject.subjectId
    )
      continue;
    const dedupeKey = `${subject.namespace}\0${subject.subjectId}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    unique.push(subject);
  }
  if (!unique.length) return new Map();
  const keys = await Promise.all(
    unique.map((subject) => profileSubjectKey(subject.namespace, subject.subjectId)),
  );
  return readProfilesByKeys(db, keys, options);
}
