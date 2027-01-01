import { isResponseObject as isMap } from "./response-values.ts";
import { useEffect, useMemo, useState } from "react";
import { isAgentAuthor } from "../model/comment-actor.ts";
import {
  agentPictureKey,
  agentProfileLabel,
  agentProfileSlug,
  normalizeAgentAvatarPath,
} from "../shared/agent-avatars.ts";
import { ProfileClient, type ProfileResolver } from "./profile-client.ts";
import { isUnansweredFailure, request } from "./request.ts";

export const sharedProfileClient = new ProfileClient();

/**
 * Clears all cached live profiles in memory and IndexedDB. Call on sign-out or
 * account switch so no profile data survives across sessions.
 */
export function clearPageProfiles(): Promise<void> {
  return sharedProfileClient.clear();
}

type CommentAuthorLike = {
  principal?: string;
  driver?: string;
  actor?: { id?: unknown } | null;
  agent?: { name?: unknown } | null;
};

type CommentThreadLike = {
  messages?: Array<{ deletedAt?: unknown; author?: CommentAuthorLike | null }>;
};

function visibleTargets(threads: CommentThreadLike[], reader: string | undefined) {
  const principals = new Set<string>();
  const agents = new Map<string, { principal: string; agent: string }>();
  for (const thread of threads) {
    for (const { author, deletedAt } of thread.messages ?? []) {
      if (deletedAt || !author?.principal) continue;
      if (!isAgentAuthor(author)) {
        if (author.principal !== reader) principals.add(author.principal);
      } else if (!author.actor?.id) {
        const label = agentProfileLabel({
          agentName: author.agent?.name,
          driver: author.driver,
        });
        const slug = agentProfileSlug(label);
        const key = slug ? agentPictureKey(author.principal, slug) : null;
        if (slug && key && !agents.has(key))
          agents.set(key, { principal: author.principal, agent: slug });
      }
    }
  }
  const sortedPrincipals = [...principals].sort();
  const sortedAgents = [...agents.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, pair]) => pair);
  return JSON.stringify({ principals: sortedPrincipals, agents: sortedAgents });
}

/**
 * The open Page and this reader own the lookup. Nothing is stored in the replica.
 */
export function useCommentAuthorPictures(
  pageId: string | undefined,
  reader: string | undefined,
  threads: CommentThreadLike[],
) {
  const targets = useMemo(
    () => (pageId && reader ? visibleTargets(threads, reader) : '{"principals":[],"agents":[]}'),
    [pageId, reader, threads],
  );
  const [result, setResult] = useState(
    null as { pageId: string; reader: string; pictures: Map<string, string> } | null,
  );
  useEffect(() => {
    setResult(null);
    if (!pageId || !reader || targets === '{"principals":[],"agents":[]}') return;
    const endpoint = `/api/pages/${encodeURIComponent(pageId)}/comment-author-pictures`;
    const scope = { pageId, reader };
    const controller = new AbortController();
    const { principals, agents } = JSON.parse(targets) as {
      principals: string[];
      agents: Array<{ principal: string; agent: string }>;
    };
    const pictures = new Map<string, string>();
    let offset = 0;
    const total = Math.max(principals.length, agents.length);
    async function load() {
      window.removeEventListener("online", resume);
      window.removeEventListener("focus", resume);
      while (offset < total && !controller.signal.aborted) {
        const pBatch = principals.slice(offset, offset + 50);
        const aBatch = agents.slice(offset, offset + 50);
        const response = await request(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            principals: pBatch,
            ...(aBatch.length && { agents: aBatch }),
          }),
          signal: controller.signal,
        });
        for (const principal of pBatch) {
          const url =
            isMap(response) && isMap(response.pictures) ? response.pictures[principal] : undefined;
          if (typeof url === "string") pictures.set(principal, url);
        }
        if (isMap(response) && isMap(response.agentPictures)) {
          for (const pair of aBatch) {
            const key = agentPictureKey(pair.principal, pair.agent);
            const url = key ? normalizeAgentAvatarPath(response.agentPictures[key]) : null;
            if (key && url) pictures.set(key, url);
          }
        }
        offset += 50;
        if (!controller.signal.aborted) setResult({ ...scope, pictures: new Map(pictures) });
      }
    }
    // Pictures are optional. Initials also work offline or after access changes.
    function resume() {
      void load().catch((error) => {
        if (controller.signal.aborted) return;
        if (isUnansweredFailure(error)) {
          window.addEventListener("online", resume);
          window.addEventListener("focus", resume);
        } else {
          setResult(null);
        }
      });
    }
    resume();
    return () => {
      controller.abort();
      window.removeEventListener("online", resume);
      window.removeEventListener("focus", resume);
    };
  }, [pageId, reader, targets]);
  return pageId && reader && result?.pageId === pageId && result.reader === reader
    ? result.pictures
    : null;
}

function visibleSubjectSignature(threads: CommentThreadLike[]): string {
  const subjects = new Set<string>();
  for (const thread of threads) {
    for (const { author, deletedAt } of thread.messages ?? []) {
      if (deletedAt || !author) continue;
      if (typeof author.principal === "string" && author.principal) {
        subjects.add(`user:${author.principal}`);
      }
      if (typeof author.actor?.id === "string" && author.actor.id) {
        subjects.add(`agent:${author.actor.id}`);
      }
    }
  }
  return [...subjects].sort().join("\n");
}

/**
 * Fetches live profiles for the open Page via `POST /api/pages/:id/profiles`
 * using the shared zero-WASM `ProfileClient` (IndexedDB-cached, monotonic
 * versions). Returns a fresh `ProfileResolver` whenever cached profiles update.
 */
export function usePageProfiles(
  pageId: string | undefined,
  reader: string | undefined,
  threads: CommentThreadLike[],
): ProfileResolver | null {
  const signature = useMemo(() => visibleSubjectSignature(threads), [threads]);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    return sharedProfileClient.subscribe(() => setRevision((value) => value + 1));
  }, []);

  useEffect(() => {
    if (!pageId || !reader) return;
    const controller = new AbortController();
    function load() {
      void sharedProfileClient
        .fetchPageProfiles(pageId!, { signal: controller.signal })
        .catch(() => {
          // Live profiles are best-effort; cached and legacy values remain visible.
        });
    }
    load();
    window.addEventListener("online", load);
    window.addEventListener("focus", load);
    return () => {
      controller.abort();
      window.removeEventListener("online", load);
      window.removeEventListener("focus", load);
    };
  }, [pageId, reader, signature]);

  return useMemo<ProfileResolver | null>(() => {
    if (!pageId || !reader) return null;
    void revision;
    return (principal, actorId) => sharedProfileClient.resolveProfile(principal, actorId);
  }, [pageId, reader, revision]);
}
