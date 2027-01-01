// Per-Page mention profile context for inline `<User />` and `<Agent />` chits
// (wordgard-components.ts). Imported only from the lazy editor chunk so it adds
// zero bytes to the home route's critical path.
import { agentPictureKey, normalizeAgentAvatarPath } from "../shared/agent-avatars.ts";
import { sharedProfileClient } from "./comment-author-pictures.ts";
import type { ProfileClient } from "./profile-client.ts";

export type LiveAgentMention = {
  displayName: string;
  icon: string | null;
  avatarUrl: string | null;
};

export type PageMentionContext = {
  subscribe: (listener: () => void) => () => void;
  viewerPrincipal: string | null;
  inComment: boolean;
  resolveUser: (
    principal: string,
  ) => { displayName: string | null; imageUrl: string | null } | null;
  resolveAgent: (owner: string, slug: string) => LiveAgentMention | null;
  ensureSubject: (key: string) => void;
};

const SUBJECT_KEY_PATTERN = /^[0-9a-f]{32}$/;

function normalizeAgentEntry(raw: unknown): LiveAgentMention | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const displayName = typeof obj.displayName === "string" ? obj.displayName.trim() : "";
  if (!displayName) return null;
  const icon = typeof obj.icon === "string" && obj.icon.trim() ? obj.icon.trim() : null;
  return {
    displayName,
    icon,
    avatarUrl: normalizeAgentAvatarPath(obj.avatarUrl),
  };
}

const requestedByGeneration = new WeakMap<ProfileClient, Map<string, Set<string>>>();
const inFlightByClient = new WeakMap<ProfileClient, Map<string, Promise<boolean>>>();

function prunePriorGenerations<T>(map: Map<string, T>, prefix: string): void {
  for (const key of map.keys()) {
    if (!key.startsWith(prefix)) map.delete(key);
  }
}

function ensurePageSubject(client: ProfileClient, pageId: string, subjectKey: string): void {
  if (!pageId || !subjectKey) return;
  const { generation } = client.pageSnapshot(pageId);
  const genPrefix = `${generation}:`;
  const bucketKey = `${genPrefix}${pageId}`;
  let byPage = requestedByGeneration.get(client);
  if (!byPage) {
    byPage = new Map();
    requestedByGeneration.set(client, byPage);
  } else {
    prunePriorGenerations(byPage, genPrefix);
  }
  let seen = byPage.get(bucketKey);
  if (!seen) {
    seen = new Set<string>();
    byPage.set(bucketKey, seen);
  }
  if (seen.has(subjectKey)) return;
  seen.add(subjectKey);

  let inFlight = inFlightByClient.get(client);
  if (!inFlight) {
    inFlight = new Map();
    inFlightByClient.set(client, inFlight);
  } else {
    prunePriorGenerations(inFlight, genPrefix);
  }
  if (inFlight.has(bucketKey)) return;
  const pending = client
    .fetchPageProfiles(pageId)
    .catch(() => false)
    .finally(() => {
      if (inFlight?.get(bucketKey) === pending) inFlight.delete(bucketKey);
    });
  inFlight.set(bucketKey, pending);
}

/**
 * Per-Page mention resolver backed by `client` (defaults to `sharedProfileClient`).
 * Strictly scoped to the open Page's latest authorized subjects — never falls
 * back to cross-Page cached subjects.
 */
export function createPageMentionContext(
  pageId: () => string | null,
  {
    viewerPrincipal = () => null,
    inComment = false,
    client = sharedProfileClient,
  }: {
    viewerPrincipal?: () => string | null;
    inComment?: boolean;
    client?: ProfileClient;
  } = {},
): PageMentionContext {
  return {
    subscribe: (listener) => client.subscribe(listener),
    get viewerPrincipal() {
      return viewerPrincipal();
    },
    inComment,
    resolveUser: (principal) => {
      const id = pageId();
      if (!id || !principal) return null;
      const key = client.pageSnapshot(id).subjects?.[`user:${principal}`];
      return typeof key === "string" && SUBJECT_KEY_PATTERN.test(key)
        ? client.profileByKey(key)
        : null;
    },
    resolveAgent: (owner, slug) => {
      const id = pageId();
      if (!id || !owner || !slug) return null;
      const key = agentPictureKey(owner, slug);
      return key ? normalizeAgentEntry(client.pageSnapshot(id).agents?.[key]) : null;
    },
    ensureSubject: (key) => {
      const id = pageId();
      if (id) ensurePageSubject(client, id, key);
    },
  };
}
