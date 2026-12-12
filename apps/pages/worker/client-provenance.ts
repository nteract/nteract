import { normalizeAgentAssertions, normalizeAgentIcon } from "../shared/client-provenance.ts";
import { declaredLabels, requestClient } from "./usage.ts";

export type PagesAgentAssertion = import("../types/pages.d.ts").PagesAgentAssertion;
export type ClientProvenance = Readonly<{
  schema_version: 1;
  assertions: Readonly<{
    harness?: string;
    agent?: Readonly<{ name?: string; id?: string; icon?: string }>;
    model?: string;
  }>;
}>;

const requestAgents: WeakMap<Request, Readonly<PagesAgentAssertion> | undefined> = new WeakMap();
const INTERNAL_AGENT = "x-pages-internal-request-agent";
const AGENT_ICON_HEADER = "x-pages-agent-icon";

function agentIconHeader(request: Request): string | undefined {
  return normalizeAgentIcon(request.headers.get(AGENT_ICON_HEADER));
}

/**
 * Attach MCP request assertions without adding tool arguments or accepting a
 * public header as an alternate structured metadata protocol.
 */
export function withMcpAgent(request: Request, agent: unknown): Request {
  if (!agent) return request;
  const scoped = new Request(request.url, { method: request.method, headers: request.headers });
  requestAgents.set(scoped, normalizeAgentAssertions(agent));
  return scoped;
}

function requestAgent(request: Request): Readonly<PagesAgentAssertion> | undefined {
  const local = requestAgents.get(request);
  if (local) return local;
  if (!new URL(request.url).pathname.startsWith("/internal/")) return undefined;
  const encoded = request.headers.get(INTERNAL_AGENT);
  if (encoded === null) return undefined;
  try {
    if (encoded.length > 2048) throw Error();
    return normalizeAgentAssertions(JSON.parse(decodeURIComponent(encoded)));
  } catch {
    throw Object.assign(new Error("Invalid internal agent assertions"), {
      status: 400,
      code: "invalid_arguments",
    });
  }
}

/**
 * Only gateway-created internal requests carry structured assertions. Every
 * receiving owner still authenticates the original credential independently.
 */
export function forwardClientProvenance(request: Request, headers: Headers) {
  const path = new URL(request.url).pathname;
  const labels = (
    path === "/mcp" || path.startsWith("/internal/")
      ? requestClient(request)
      : declaredLabels(request)
  ) as { client?: string; model?: string };
  for (const field of ["client", "model"] as const) {
    const value = labels[field];
    if (value) headers.set(`x-pages-${field}`, value);
  }
  const icon = agentIconHeader(request);
  if (icon) headers.set(AGENT_ICON_HEADER, icon);
  const agent = requestAgent(request);
  if (agent) headers.set(INTERNAL_AGENT, encodeURIComponent(JSON.stringify(agent)));
}

/**
 * What a client said about itself, as `{ name?, model? }` (or `{ name?, model?, icon? }`
 * when `includeIcon` is set for comment authors that render agent avatars) or undefined:
 * `_meta.agent` first, then the X-Pages-Agent name, X-Pages-Model model, and
 * X-Pages-Agent-Icon persona glyph that `provenance` (from clientProvenance)
 * already resolved. Sources and views keep `{ name?, model? }` so cached browser
 * bundles running `readSource` stay compatible across deploys.
 */
export function agentFromProvenance(
  provenance: ClientProvenance | null | undefined,
  options?: { includeIcon?: boolean },
): Readonly<PagesAgentAssertion> | undefined {
  const { agent, model } = provenance?.assertions ?? {};
  return normalizeAgentAssertions({
    ...(agent?.name && { name: agent.name }),
    ...(model && { model }),
    ...(options?.includeIcon && agent?.icon && { icon: agent.icon }),
  });
}

/**
 * The resolved assertion for one request. Throws on the same conflicts as
 * clientProvenance.
 */
export function agentAssertion(
  request: Request,
  legacyAgent?: string | undefined,
  options?: { includeIcon?: boolean },
): Readonly<PagesAgentAssertion> | undefined {
  return agentFromProvenance(clientProvenance(request, legacyAgent), options);
}

/**
 * Private request context, excluded from receipts, broadcasts and author
 * fields. A durable consumer binds the resolved assertion into its request
 * fingerprint (comment writes do), so a retry with changed assertions
 * conflicts instead of replaying.
 */
export function clientProvenance(
  request: Request,
  legacyAgent?: string | undefined,
): ClientProvenance | undefined {
  const explicit = requestAgent(request);
  // Transport session IDs are correlation credentials, not harness agent IDs.
  // Only MCP requests and their internal forwards may recover clientInfo.
  const path = new URL(request.url).pathname;
  const mcp = path === "/mcp" || path.startsWith("/internal/");
  const labels = (mcp ? requestClient(request) : declaredLabels(request)) as {
    client?: string;
    model?: string;
  };
  const headerIcon = agentIconHeader(request);
  if (
    (explicit?.name && legacyAgent && explicit.name !== legacyAgent) ||
    (explicit?.model && labels.model && explicit.model !== labels.model)
  ) {
    throw Object.assign(new Error("Conflicting agent assertions and legacy headers"), {
      status: 400,
      code: "invalid_arguments",
    });
  }
  const name = explicit?.name ?? legacyAgent;
  const model = explicit?.model ?? labels.model;
  // `_meta.agent.icon` overrides `X-Pages-Agent-Icon` so a client config can
  // declare a default header icon while per-call metadata sets a sub-persona.
  const icon = explicit?.icon ?? headerIcon;
  if (!labels.client && !name && !explicit?.id && !model && !icon) return undefined;
  const agent = {
    ...(name && { name }),
    ...(explicit?.id && { id: explicit.id }),
    ...(icon && { icon }),
  };
  return Object.freeze({
    schema_version: 1 as const,
    assertions: Object.freeze({
      ...(labels.client && { harness: labels.client }),
      ...(Object.keys(agent).length && { agent: Object.freeze(agent) }),
      ...(model && { model }),
    }),
  });
}
