/**
 * The event types Pages publishes over MCP Events, and the checks on what a
 * client sends about them. Pure: no storage, network or clock.
 *
 * The extension is https://modelcontextprotocol.io/extensions/events/overview.
 * ChatGPT speaks its earlier draft
 * (https://developers.openai.com/plugins/build/mcp-events). `EventsDialect`
 * names the differences Pages has to honor:
 *
 * | | `draft` | `beta` |
 * | --- | --- | --- |
 * | Advertised as | `capabilities.events` | `capabilities.extensions` |
 * | Protocol revision | any | 2026-07-28 |
 * | `webhook-id` of an event | its `eventId` | a random id per message |
 * | `Mcp-Name` header (2026-07-28) | checked if sent | required |
 * | Failed callback check | -32015 | -32027 |
 * | `gap` / `terminated` envelopes, `deliveryStatus` | not sent | sent |
 * | Unsubscribing twice | succeeds | `NotFound` |
 *
 * A client that declares the extension in its request's capabilities gets
 * `beta`. Everyone else gets `draft`.
 *
 * Changing a published schema: a subscription outlives the listing it was made
 * from, so only add optional fields. Anything else needs a new event name.
 */
import type { EventsEnv } from "./mcp-events-gate.ts";
import { commentEventsEnabled, eventWebhooksEnabled, mcpEventsEnabled } from "./mcp-events-gate.ts";
import { normalizeMentionHandle } from "../shared/mentions.ts";
import { isPageId, isProjectId } from "../shared/routes.ts";

export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";
export const COMMENT_CREATED = "comment.created";
export const PAGE_UPDATED = "page.updated";
export type EventName = typeof COMMENT_CREATED | typeof PAGE_UPDATED;
export type EventsDialect = "draft" | "beta";
export type EventArguments = {
  page_id?: string;
  project_id?: string;
  from?: "people" | "anyone";
  mention?: string;
  agent?: string;
};

export type EventsRefusalKind =
  | "invalid_params"
  | "not_found"
  | "forbidden"
  | "resource_exhausted"
  | "unsupported"
  | "callback_endpoint";

const HTTP_STATUS: Readonly<Record<EventsRefusalKind, number>> = Object.freeze({
  invalid_params: 400,
  not_found: 404,
  forbidden: 403,
  resource_exhausted: 429,
  unsupported: 400,
  callback_endpoint: 422,
});
const RPC_CODES: Readonly<Record<EventsRefusalKind, number>> = Object.freeze({
  invalid_params: -32602,
  not_found: -32023,
  forbidden: -32024,
  resource_exhausted: -32025,
  unsupported: -32026,
  callback_endpoint: -32027,
});
const DRAFT_CALLBACK_CODE = -32015;
const CODE_PREFIX = "events_";

/** A refused `events/*` call. `data` is the typed detail the spec gives the
 * error; it never holds a callback URL, a secret or an endpoint's answer. */
export class EventsRefusal extends Error {
  declare kind: EventsRefusalKind;
  declare data: Record<string, unknown> | undefined;

  constructor(kind: EventsRefusalKind, message: string, data?: Record<string, unknown>) {
    super(message);
    this.kind = kind;
    this.data = data;
  }
}

/** The Catalog's answer for a refusal. */
export const refusalResponse = (error: EventsRefusal): Response =>
  Response.json(
    {
      error: error.message,
      code: CODE_PREFIX + error.kind,
      ...(error.data && { data: error.data }),
    },
    { status: HTTP_STATUS[error.kind] },
  );

/** The JSON-RPC error for a host's failed answer, or null when the body is
 * not a refusal refusalResponse wrote. */
export function refusalFromBody(
  body: unknown,
  dialect: EventsDialect,
): { code: number; message: string; data?: Record<string, unknown> } | null {
  if (!isRecord(body) || typeof body.code !== "string" || !body.code.startsWith(CODE_PREFIX))
    return null;
  const kind = body.code.slice(CODE_PREFIX.length) as EventsRefusalKind;
  if (!Object.hasOwn(RPC_CODES, kind)) return null;
  return {
    code:
      kind === "callback_endpoint" && dialect === "draft" ? DRAFT_CALLBACK_CODE : RPC_CODES[kind],
    message: typeof body.error === "string" ? body.error : "Refused",
    ...(isRecord(body.data) && { data: body.data }),
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const string = { type: "string" };

const TYPES = {
  [COMMENT_CREATED]: {
    title: "Comment created",
    description:
      "Someone commented or replied on a Page you own, or in a thread you have written in. " +
      "By default only messages people write, so an agent's own replies never trigger it. " +
      "Messages on one thread close together can arrive as one event for the newest: read the thread with list_page_comments before you act. " +
      "On a Page you don't own, a webhook event carries links and IDs without text.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { ...string, description: "Only this Page. Omit for every Page." },
        project_id: {
          ...string,
          description: "Only Pages in this owned Project. Omit for every Page.",
        },
        from: {
          ...string,
          enum: ["people", "anyone"],
          default: "people",
          description: "people = messages people write. anyone adds agents, your own included.",
        },
        mention: {
          ...string,
          description: "Only messages that @-mention this handle (e.g. laptop or @laptop).",
        },
        agent: {
          ...string,
          description:
            "Only messages that @-mention this agent handle or threads it already wrote in.",
        },
      },
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      properties: {
        page_id: string,
        page_title: string,
        thread_id: string,
        message_id: string,
        url: { ...string, description: "Opens the thread." },
        status: { ...string, enum: ["open", "resolved"] },
        message_count: { type: "integer" },
        author_name: string,
        author_kind: { ...string, enum: ["person", "agent"] },
        quote: { ...string, description: "Start of the passage the thread is on." },
        text: { ...string, description: "Start of the message." },
        mentions: {
          type: "array",
          items: string,
          description: "Normalized @-handles mentioned in the message.",
        },
      },
      required: [
        "page_id",
        "thread_id",
        "message_id",
        "url",
        "status",
        "message_count",
        "author_kind",
      ],
      additionalProperties: false,
    },
  },
  [PAGE_UPDATED]: {
    title: "Page updated",
    description:
      "The title or body of a Page you own changed. A Page being edited sends at most about one a minute, for its latest change. " +
      "Your own edits count too. Don't answer this event by editing the same Page. " +
      "Use read_page for the current passage and its revision. Use read_page_changes to catch up from a saved revision or identify writers.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { ...string, description: "Only this Page. Omit for every Page you own." },
        project_id: {
          ...string,
          description: "Only Pages in this owned Project. Omit for every Page you own.",
        },
      },
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      properties: {
        page_id: string,
        page_title: string,
        url: string,
        updated_at: { ...string, format: "date-time" },
      },
      required: ["page_id", "url", "updated_at"],
      additionalProperties: false,
    },
  },
} as const;

/** The names this deployment publishes. */
export const eventNames = (env: EventsEnv | null | undefined): EventName[] => {
  if (!mcpEventsEnabled(env)) return [];
  return [...(commentEventsEnabled(env) ? [COMMENT_CREATED] : []), PAGE_UPDATED] as EventName[];
};

/** The delivery modes this deployment offers, for every type. */
export const eventDelivery = (env: EventsEnv | null | undefined): string[] =>
  eventWebhooksEnabled(env) ? ["webhook", "poll"] : ["poll"];

/** The `events/list` entries. */
export const eventDescriptors = (env: EventsEnv | null | undefined) =>
  eventNames(env).map((name) => ({ name, ...TYPES[name], delivery: eventDelivery(env) }));

/** `name` as a type this deployment publishes, or a `not_found` refusal. */
export function requireEventName(env: EventsEnv | null | undefined, name: unknown): EventName {
  const known = eventNames(env).find((candidate) => candidate === name);
  if (!known) throw new EventsRefusal("not_found", "Unknown event", { kind: "event" });
  return known;
}

const invalid = (message: string) => new EventsRefusal("invalid_params", message);

/** A subscription's `arguments` against its type's inputSchema. They are
 * returned as sent, without defaults: identity compares what the client sent,
 * and `from` reads as `people` when absent. */
export function parseEventArguments(name: EventName, value: unknown): EventArguments {
  const input = value ?? {};
  if (!isRecord(input)) throw invalid("arguments must be an object");
  const properties = TYPES[name].inputSchema.properties;
  for (const key of Object.keys(input))
    if (!Object.hasOwn(properties, key))
      throw invalid(`${name} has no argument \`${key.slice(0, 64)}\``);
  if (input.page_id !== undefined && !isPageId(input.page_id))
    throw invalid("page_id must be a Page ID");
  if (input.project_id !== undefined && !isProjectId(input.project_id))
    throw invalid("project_id must be a Project ID");
  if (input.page_id !== undefined && input.project_id !== undefined)
    throw invalid("Send page_id or project_id, not both");
  if (input.from !== undefined && input.from !== "people" && input.from !== "anyone")
    throw invalid("from must be people or anyone");
  if (input.mention !== undefined && input.agent !== undefined)
    throw invalid("Send mention or agent, not both");
  if (input.mention !== undefined && !normalizeMentionHandle(input.mention))
    throw invalid("mention must be a handle like laptop or @laptop");
  if (input.agent !== undefined && !normalizeMentionHandle(input.agent))
    throw invalid("agent must be a handle like laptop or @laptop");
  return input as EventArguments;
}

const CURSOR = /^e1-(0|[1-9][0-9]{0,15})$/;

/** A position in one event type's arrival order, as clients hold it. */
export const encodeCursor = (position: number): string => `e1-${position}`;

/** The position a client sent back, or null for "from now". */
export function decodeCursor(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  const match = typeof value === "string" ? CURSOR.exec(value) : null;
  const position = match ? Number(match[1]) : NaN;
  if (!Number.isSafeInteger(position)) throw invalid("cursor must be one this server returned");
  return position;
}

/** An optional positive integer parameter. */
export function optionalCount(value: unknown, name: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw invalid(`${name} must be a positive integer`);
  return value;
}

/** The stable `eventId` of one occurrence. `key` names the fact itself (a
 * message, or a Page at a content time), so every delivery mode and every
 * retry gives it the same id. */
export async function eventId(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return `evt_${[...new Uint8Array(digest, 0, 16)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")}`;
}
