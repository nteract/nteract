import { commentInboxEnabled } from "./comment-inbox-gate.ts";
import { metadataEgressConfigured } from "./oauth-clients.ts";

/** The values that say MCP Events is on, as unset does, compared without
 * case. Every other value turns it off. */
const ON_VALUES = new Set(["true", "1", "on", "yes"]);

export type EventsEnv = {
  PAGES_MCP_EVENTS?: unknown;
  PAGES_COMMENT_INBOX?: unknown;
  PAGES_OAUTH_METADATA_EGRESS?: unknown;
};

/**
 * The setting for MCP Events: `PAGES_MCP_EVENTS`. Unset or empty is on, and
 * so are `true`, `1`, `on` and `yes`, in any letter case. Any other value is
 * off, so a mistyped attempt to turn it off never leaves it on. Off, the
 * server advertises no events, answers `events/*` with "method not found",
 * and a Catalog neither records nor sends anything.
 */
export function mcpEventsEnabled(env: EventsEnv | null | undefined): boolean {
  const raw = env?.PAGES_MCP_EVENTS;
  const value = raw === undefined || raw === null ? "" : String(raw).trim().toLowerCase();
  return !value || ON_VALUES.has(value);
}

/**
 * Whether this deployment may POST to a callback URL a client chose. That
 * needs the boundary OAuth client metadata needs: `fetch` that reaches public
 * addresses only, checked by the runtime when it connects
 * (oauth-clients.ts metadataEgressConfigured). Without it, events are served
 * by poll alone.
 */
export function eventWebhooksEnabled(env: EventsEnv | null | undefined): boolean {
  return (
    mcpEventsEnabled(env) &&
    metadataEgressConfigured(env as Parameters<typeof metadataEgressConfigured>[0])
  );
}

/** Whether `comment.created` has a source: the comment inbox. */
export const commentEventsEnabled = (env: EventsEnv | null | undefined): boolean =>
  mcpEventsEnabled(env) && commentInboxEnabled(env);
