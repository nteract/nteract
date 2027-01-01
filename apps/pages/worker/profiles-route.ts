/** Page-authorized versioned batch profile lookup (`POST /api/pages/:id/profiles`).
 *
 * The Page Durable Object is the sole authority for which subjects belong to a
 * Page and whether the caller may read it. The gateway resolves those subjects
 * against the unified `pages_profiles` D1 read replica and returns only entries
 * whose `version` exceeds the caller's `known` map. */
import { isMap } from "../model/view-record.ts";
import { lookupAgentProfiles, type RegisteredAgentLookup } from "./agent-profiles-store.ts";
import { HttpError, authenticate, json, logFailure } from "./auth.ts";
import { forwarded } from "./gateway-forward.ts";
import { BodyTooLargeError, readBoundedText } from "./http-safety.ts";
import { PROFILE_NAMESPACE, profileSubjectKey, readProfilesByKeys } from "./profiles-store.ts";
import { validPageId } from "./registration.ts";

export type ProfilesRouteEnv = import("../types/pages.d.ts").PagesEnv & {
  PAGES: {
    getByName(name: string): { fetch(request: Request): Promise<Response> };
  };
  DB?: import("../types/pages.d.ts").PagesD1Database;
};

export interface PageProfileEntry {
  displayName: string | null;
  imageUrl: string | null;
  version: number;
}

export interface PageProfilesResponse {
  subjects: Record<string, string>;
  profiles: Record<string, PageProfileEntry>;
  agentProfiles?: Record<string, RegisteredAgentLookup>;
}

const MAX_BODY_BYTES = 8 * 1024;
const MAX_KNOWN_ENTRIES = 200;
const MAX_SUBJECTS = 200;
const SUBJECT_KEY_PATTERN = /^[0-9a-f]{32}$/;

async function parseKnownVersions(request: Request): Promise<Map<string, number>> {
  const known = new Map<string, number>();
  if (!request.body) return known;
  let text: string;
  try {
    text = await readBoundedText(request.body, MAX_BODY_BYTES, { fatal: true });
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw new HttpError(413, "Request is too large");
    throw new HttpError(400, "Invalid request body", "invalid_arguments");
  }
  if (!text.trim()) return known;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, "Invalid JSON", "invalid_arguments");
  }
  if (!isMap(parsed))
    throw new HttpError(400, "Request body must be a JSON object", "invalid_arguments");
  if (parsed.known === undefined) return known;
  if (!isMap(parsed.known)) {
    throw new HttpError(400, "known must be an object", "invalid_arguments");
  }
  const entries = Object.entries(parsed.known);
  if (entries.length > MAX_KNOWN_ENTRIES) {
    throw new HttpError(
      400,
      `Provide at most ${MAX_KNOWN_ENTRIES} known version entries`,
      "invalid_arguments",
    );
  }
  for (const [key, value] of entries) {
    if (
      !SUBJECT_KEY_PATTERN.test(key) ||
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < 0
    ) {
      throw new HttpError(400, "Invalid known version entry", "invalid_arguments");
    }
    known.set(key, value);
  }
  return known;
}

/**
 * Handles `POST /api/pages/:id/profiles`.
 */
export async function handlePageProfiles(
  request: Request,
  env: ProfilesRouteEnv,
  pageId: string,
): Promise<Response> {
  if (request.method !== "POST") throw new HttpError(405, "Use POST");
  const identity = await authenticate(request, env);
  if (identity.credentialKind !== "oidc") {
    throw new HttpError(403, "A signed-in browser session is required");
  }
  if (!validPageId(pageId)) throw new HttpError(400, "Invalid page_id");

  const knownVersions = await parseKnownVersions(request);

  const admitted = await env.PAGES.getByName(pageId).fetch(
    forwarded(request, "/internal/comment-authors", { all: true }),
  );
  if (!admitted.ok) return admitted;

  const admittedBody = await admitted.json();
  if (!isMap(admittedBody)) {
    throw new HttpError(502, "Invalid author list from the Page host");
  }
  const rawPrincipals = admittedBody.principals ?? admittedBody.authors;
  const rawActors = admittedBody.actors ?? [];
  if (
    !Array.isArray(rawPrincipals) ||
    !rawPrincipals.every((id): id is string => typeof id === "string") ||
    !Array.isArray(rawActors) ||
    !rawActors.every((id): id is string => typeof id === "string")
  ) {
    throw new HttpError(502, "Invalid author list from the Page host");
  }

  const principals = [...new Set(rawPrincipals.filter(Boolean))].slice(0, MAX_SUBJECTS);
  const remaining = Math.max(0, MAX_SUBJECTS - principals.length);
  const actors = [...new Set(rawActors.filter(Boolean))].slice(0, remaining);

  const [userKeys, agentKeys] = await Promise.all([
    Promise.all(
      principals.map((principal) => profileSubjectKey(PROFILE_NAMESPACE.USER, principal)),
    ),
    Promise.all(actors.map((actorId) => profileSubjectKey(PROFILE_NAMESPACE.AGENT, actorId))),
  ]);

  const subjects: Record<string, string> = {};
  const allKeys: string[] = [];
  for (let i = 0; i < principals.length; i++) {
    subjects[`user:${principals[i]}`] = userKeys[i];
    allKeys.push(userKeys[i]);
  }
  for (let i = 0; i < actors.length; i++) {
    subjects[`agent:${actors[i]}`] = agentKeys[i];
    allKeys.push(agentKeys[i]);
  }

  const rawAgentProfiles = admittedBody.agentProfiles ?? [];
  if (
    !Array.isArray(rawAgentProfiles) ||
    !rawAgentProfiles.every(
      (item): item is { principal: string; slug: string } =>
        isMap(item) && typeof item.principal === "string" && typeof item.slug === "string",
    )
  ) {
    throw new HttpError(502, "Invalid author list from the Page host");
  }
  const agentPairs = rawAgentProfiles.slice(0, 50);

  const profiles: Record<string, PageProfileEntry> = {};
  let agentProfiles: Record<string, RegisteredAgentLookup> | undefined;
  if (env.DB) {
    try {
      const [found, foundAgents] = await Promise.all([
        allKeys.length > 0 ? readProfilesByKeys(env.DB, allKeys, { knownVersions }) : new Map(),
        agentPairs.length > 0 ? lookupAgentProfiles(env.DB, agentPairs) : new Map(),
      ]);
      for (const [key, stored] of found) {
        profiles[key] = {
          displayName: stored.displayName,
          imageUrl: stored.imageUrl,
          version: stored.version,
        };
      }
      if (foundAgents.size > 0) {
        agentProfiles = Object.fromEntries(foundAgents);
      }
    } catch (error) {
      logFailure(error, "pages_profiles_read");
    }
  }

  return json({
    subjects,
    profiles,
    ...(agentProfiles && { agentProfiles }),
  } satisfies PageProfilesResponse);
}
