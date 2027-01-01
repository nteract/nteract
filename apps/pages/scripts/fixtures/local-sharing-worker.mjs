// TEST-ONLY ENTRY: build.mjs never imports this file. The E2E runner bundles it
// into a temporary directory without a deployment receipt. Never deploy it.
import worker from "../../worker/index.ts";
import { fixtureFetch } from "./local-api-keys.mjs";
export { Page, Catalog, LiveTable, PageRecords, Space } from "../../worker/index.ts";

const origin = PAGES_E2E_ORIGIN;
const outbound = fixtureFetch(origin, PAGES_E2E_RESPONSES, globalThis.fetch.bind(globalThis));
// An MCP Events callback no request leaves the process for. It answers the
// challenge, and /e2e/webhooks lists what it received.
const WEBHOOK_RECEIVER = "https://receiver.example.com/e2e";
const webhooks = [];
globalThis.fetch = async (input, init) => {
  const rejectEvent = input === WEBHOOK_RECEIVER + "/reject-event";
  if (input !== WEBHOOK_RECEIVER && !rejectEvent) return outbound(input, init);
  const body = JSON.parse(init.body);
  webhooks.push({ body: init.body, headers: init.headers });
  // Abandon one event without waiting for the full backoff schedule.
  if (rejectEvent && !body.type) return new Response(null, { status: 413 });
  return body.type === "verification"
    ? Response.json({ challenge: body.challenge })
    : new Response(null, { status: 204 });
};
export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.origin !== origin || env.PAGES_E2E_ONLY !== "true")
      return new Response("Local test fixture only", { status: 403 });
    if (url.pathname === "/e2e/webhooks") return Response.json(webhooks);
    return worker.fetch(request, env, ctx);
  },
};
