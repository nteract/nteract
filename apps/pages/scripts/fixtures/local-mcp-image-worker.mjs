// TEST-ONLY ENTRY: build.mjs never imports this file. Only the local E2E runner
// bundles it in temporary storage without a deployable build receipt.
import worker from "../../worker/index.ts";
import { fixtureFetch } from "./local-api-keys.mjs";
import { fixtureImageFetch } from "./local-mcp-images.mjs";
export { Page, Catalog, LiveTable, PageRecords, Space } from "../../worker/index.ts";

const origin = PAGES_E2E_ORIGIN;
// Identifies this isolate in the image source's report. Nothing depends on it.
// Made on first use: Cloudflare Workers refuses random values at module scope.
let isolateId;
const isolate = () => (isolateId ??= crypto.randomUUID());
const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = fixtureImageFetch(fixtureFetch(origin, PAGES_E2E_RESPONSES, realFetch), {
  source: PAGES_E2E_IMAGE_SOURCE,
  identity: PAGES_E2E_FIXTURE_ID,
  isolate,
  realFetch,
});
export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.origin !== origin || env.PAGES_E2E_ONLY !== "true")
      return new Response("Local test fixture only", { status: 403 });
    if (url.pathname === "/__e2e/image-source") {
      if (request.method !== "GET") return new Response(null, { status: 405 });
      return Response.json({ fixture: PAGES_E2E_FIXTURE_ID, isolate: isolate() });
    }
    return worker.fetch(request, env, ctx);
  },
};
