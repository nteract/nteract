// Normative D1 store for user-registered agent profiles (`pages_agent_profiles`).
//
// Normative in D1, keyed by `(principal, slug)`: no Durable Object backs this
// table, and no reconcile pass may clear or rewrite its rows. Kept separate
// from `agent-profiles.ts` HTTP handlers so `auth.ts` can resolve registered
// agent profiles without a circular import.

import {
  agentAvatarPath,
  agentPictureKey,
  agentProfileLabel,
  agentProfileSlug,
  isAgentAvatarId,
  normalizeAgentSlug,
} from "../shared/agent-avatars.ts";
import { normalizeAgentIcon } from "../shared/client-provenance.ts";
import { migrateSchema } from "./d1-schema.ts";
import { isolateSetup } from "./isolate-setup.ts";

export type PagesD1Database = import("../types/pages.d.ts").PagesD1Database;

const MAX_LOOKUP_BATCH = 49;
const AGENT_PROFILE_CREDENTIALS = new Set(["oauth", "api-key", "kilo-token"]);

export type StoredAgentProfile = {
  principal: string;
  slug: string;
  display_name: string;
  icon: string | null;
  avatar_id: string | null;
  avatar_mime: string | null;
  updated_at: number;
};

export type ResolvedAgentProfile = {
  slug: string;
  displayName: string;
  icon: string | null;
  avatarUrl: string | null;
};

export const readyAgentProfiles = isolateSetup((db: PagesD1Database) =>
  migrateSchema(db, {
    table: "pages_agent_profiles_schema",
    migrations: [
      {
        version: 1,
        name: "agent_profiles",
        statements: [
          `CREATE TABLE IF NOT EXISTS pages_agent_profiles (
            principal TEXT NOT NULL,
            slug TEXT NOT NULL,
            display_name TEXT NOT NULL,
            icon TEXT,
            avatar_id TEXT,
            avatar_mime TEXT,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (principal, slug)
          )`,
        ],
      },
    ],
  }),
);

/**
 * Resolve one registered agent profile for `(principal, agentLabel)`.
 * Pure read-only SELECT (never runs schema migrations): if no account has
 * registered a profile yet or D1 is unavailable, returns null cleanly.
 */
export async function lookupAgentProfile(
  db: PagesD1Database | undefined,
  principal: string,
  agentLabel: string | null | undefined,
): Promise<ResolvedAgentProfile | null> {
  if (!db || !principal || !agentLabel) return null;
  const slug = agentProfileSlug(agentLabel);
  if (!slug) return null;
  try {
    const row = await db
      .prepare(
        `SELECT slug, display_name, icon, avatar_id
         FROM pages_agent_profiles
         WHERE principal = ? AND slug = ?`,
      )
      .bind(principal, slug)
      .first<{
        slug: string;
        display_name: string;
        icon: string | null;
        avatar_id: string | null;
      }>();
    if (!row) return null;
    return {
      slug: row.slug,
      displayName: row.display_name,
      icon: normalizeAgentIcon(row.icon) ?? null,
      avatarUrl:
        row.avatar_id && isAgentAvatarId(row.avatar_id) ? agentAvatarPath(row.avatar_id) : null,
    };
  } catch {
    return null;
  }
}

/**
 * Enrich an admitted agent identity with its registered `agentAvatar` and
 * fallback `agentIcon` for live presence/progress/comment-activity broadcasts.
 * Skips browser sessions and host-verified `authsu` actors.
 */
export async function withRegisteredAgentProfile<
  T extends {
    principal: string;
    driver?: string;
    credentialKind?: string;
    actor?: { id: string };
    agent?: string;
    agentIcon?: string;
    agentAvatar?: string;
    clientProvenance?: { assertions: { agent?: { name?: string } } };
  },
>(identity: T, db: PagesD1Database | undefined): Promise<T> {
  if (
    !db ||
    identity.actor?.id ||
    !identity.credentialKind ||
    !AGENT_PROFILE_CREDENTIALS.has(identity.credentialKind)
  )
    return identity;
  const label = agentProfileLabel({
    agentName: identity.clientProvenance?.assertions.agent?.name ?? identity.agent,
    driver: identity.driver,
  });
  const profile = await lookupAgentProfile(db, identity.principal, label);
  if (!profile || (!profile.avatarUrl && (!profile.icon || identity.agentIcon))) return identity;
  return {
    ...identity,
    ...(profile.avatarUrl && { agentAvatar: profile.avatarUrl }),
    ...(!identity.agentIcon && profile.icon && { agentIcon: profile.icon }),
  };
}

export type RegisteredAgentLookup = {
  displayName: string;
  icon: string | null;
  avatarUrl: string | null;
};

/**
 * Batch-resolve registered agent profiles (`displayName`, `icon`, `avatarUrl`)
 * for authorized `(principal, slug)` pairs on a Page, including avatarless
 * profiles. Keyed by `agentPictureKey(principal, slug)`. Pure read-only SELECT.
 */
export async function lookupAgentProfiles(
  db: PagesD1Database | undefined,
  pairs: ReadonlyArray<{ principal: string; slug: string }>,
): Promise<Map<string, RegisteredAgentLookup>> {
  const result = new Map<string, RegisteredAgentLookup>();
  if (!db || !pairs.length) return result;
  const unique = new Map<string, { principal: string; slug: string }>();
  for (const pair of pairs) {
    const slug = normalizeAgentSlug(pair.slug);
    const key = slug ? agentPictureKey(pair.principal, slug) : null;
    if (slug && key && !unique.has(key)) unique.set(key, { principal: pair.principal, slug });
  }
  const list = [...unique.values()];
  if (!list.length) return result;
  try {
    for (let offset = 0; offset < list.length; offset += MAX_LOOKUP_BATCH) {
      const batch = list.slice(offset, offset + MAX_LOOKUP_BATCH);
      const clauses = batch.map(() => "(principal = ? AND slug = ?)").join(" OR ");
      const bindings = batch.flatMap((item) => [item.principal, item.slug]);
      const { results } = await db
        .prepare(
          `SELECT principal, slug, display_name, icon, avatar_id
           FROM pages_agent_profiles
           WHERE ${clauses}`,
        )
        .bind(...bindings)
        .all<{
          principal: string;
          slug: string;
          display_name: string;
          icon: string | null;
          avatar_id: string | null;
        }>();
      for (const row of results ?? []) {
        const key = agentPictureKey(row.principal, row.slug);
        if (!key) continue;
        result.set(key, {
          displayName: row.display_name,
          icon: row.icon ? (normalizeAgentIcon(row.icon) ?? null) : null,
          avatarUrl:
            row.avatar_id && isAgentAvatarId(row.avatar_id) ? agentAvatarPath(row.avatar_id) : null,
        });
      }
    }
  } catch {
    // Profiles are optional; callers fall back to `@slug`.
  }
  return result;
}

/**
 * Batch-resolve registered avatar paths for visible `(principal, agent)` pairs
 * on a readable Page. Returned map is keyed by `agentPictureKey(principal, agent)`.
 * Pure read-only SELECT (never runs schema migrations).
 */
export async function lookupAgentAvatars(
  db: PagesD1Database | undefined,
  pairs: ReadonlyArray<{ principal: string; agent: string }>,
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (!db || !pairs.length) return result;
  const unique = new Map<string, { principal: string; slug: string }>();
  for (const pair of pairs) {
    const slug = agentProfileSlug(pair.agent);
    const key = slug ? agentPictureKey(pair.principal, slug) : null;
    if (slug && key && !unique.has(key)) unique.set(key, { principal: pair.principal, slug });
  }
  const list = [...unique.values()];
  if (!list.length) return result;
  try {
    for (let offset = 0; offset < list.length; offset += MAX_LOOKUP_BATCH) {
      const batch = list.slice(offset, offset + MAX_LOOKUP_BATCH);
      const clauses = batch.map(() => "(principal = ? AND slug = ?)").join(" OR ");
      const bindings = batch.flatMap((item) => [item.principal, item.slug]);
      const { results } = await db
        .prepare(
          `SELECT principal, slug, avatar_id
           FROM pages_agent_profiles
           WHERE avatar_id IS NOT NULL AND (${clauses})`,
        )
        .bind(...bindings)
        .all<{ principal: string; slug: string; avatar_id: string }>();
      for (const row of results ?? []) {
        if (isAgentAvatarId(row.avatar_id)) {
          const key = agentPictureKey(row.principal, row.slug);
          if (key) result.set(key, agentAvatarPath(row.avatar_id));
        }
      }
    }
  } catch {
    // Avatars are optional; callers fall back to Lucide icons or initials.
  }
  return result;
}
