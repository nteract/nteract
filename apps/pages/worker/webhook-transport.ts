/**
 * One POST to a callback URL a client chose.
 *
 * What keeps it off private networks is the deployment: `fetch` there reaches
 * public addresses only, and the runtime checks the address it connects to,
 * so a name that changes its answer between a check and the connection gains
 * nothing. mcp-events-gate.ts eventWebhooksEnabled says whether the
 * deployment has that boundary; nothing here may run without it. This module
 * adds what the runtime does not: no redirects, a deadline, and a bounded
 * read of an answer that never leaves it.
 */
import { readBoundedText } from "./http-safety.ts";

export type WebhookFailure =
  | "connection_refused"
  | "timeout"
  | "http_4xx"
  | "http_5xx"
  | "challenge_failed";
export type WebhookAnswer =
  | { status: number; text?: string }
  | { failure: "connection_refused" | "timeout" };
export type SendWebhook = (
  url: string,
  message: { body: string; headers: Record<string, string> },
  options?: { readBytes?: number },
) => Promise<WebhookAnswer>;

export const webhookBounds = { timeoutMs: 8_000 };

/** The category a client may see for an answer that isn't a 2xx. A redirect
 * is the endpoint's fault, like any 4xx. */
export const failureOf = (status: number): "http_4xx" | "http_5xx" =>
  status >= 500 ? "http_5xx" : "http_4xx";

/**
 * POST `message` and answer the status, or why there was none. `readBytes`
 * also returns up to that much of a 2xx body, for the callback check.
 */
export const sendWebhook: SendWebhook = async (url, message, { readBytes = 0 } = {}) => {
  const signal = AbortSignal.timeout(webhookBounds.timeoutMs);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: message.headers,
      body: message.body,
      redirect: "manual",
      signal,
    });
    if (!readBytes || !response.ok) {
      await response.body?.cancel().catch(() => {});
      return { status: response.status };
    }
    const text = await readBoundedText(response.body, readBytes, { signal }).catch((error) => {
      if (signal.aborted) throw error;
      return "";
    });
    return { status: response.status, text };
  } catch {
    return { failure: signal.aborted ? "timeout" : "connection_refused" };
  }
};
