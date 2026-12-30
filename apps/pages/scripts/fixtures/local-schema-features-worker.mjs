// TEST-ONLY ENTRY: build.mjs never imports this file. The E2E runner bundles it
// into a temporary directory without a deployment receipt. Never deploy it.
//
// The sharing fixture Worker plus one route the schema-features smoke uses:
// POST /__e2e/stamp-schema?page=<id>&target=<page|comments>&feature=<id>
// stamps that Page's content or comments document with an unsupported feature
// ID directly on the host, simulating a document written by a newer build
// before a rollback without weakening sync admission.
import worker, { Page as PageHost } from "../../worker/index.ts";
import { fixtureFetch } from "./local-api-keys.mjs";
export { Catalog, PageRecords, Space } from "../../worker/index.ts";

const STAMP_PATH = "/__e2e/stamp-schema";

export class Page extends PageHost {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== STAMP_PATH) return super.fetch(request);
    await this.ready;
    await this.documentReady();
    const target = url.searchParams.get("target") ?? "page";
    const feature = url.searchParams.get("feature");
    if (!feature) return Response.json({ error: "feature is required" }, { status: 400 });
    if (target === "comments") await this.loadComments();
    const handle = target === "comments" ? this.commentsHandle : this.handle;
    if (!handle) return Response.json({ error: `No ${target} document` }, { status: 404 });
    await handle.change((doc) => {
      const existing = Array.isArray(doc.schema?.features) ? [...doc.schema.features] : [];
      if (!existing.includes(feature)) existing.push(feature);
      doc.schema = { features: existing.sort() };
    });
    await this.flush();
    return Response.json({
      page_id: this.metadata?.pageId,
      target,
      features: handle.doc().schema?.features ?? [],
    });
  }
}

const origin = PAGES_E2E_ORIGIN;
globalThis.fetch = fixtureFetch(origin, PAGES_E2E_RESPONSES, globalThis.fetch.bind(globalThis));
export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.origin !== origin || env.PAGES_E2E_ONLY !== "true")
      return new Response("Local test fixture only", { status: 403 });
    if (url.pathname === STAMP_PATH && request.method === "POST") {
      const pageId = url.searchParams.get("page");
      if (!pageId) return Response.json({ error: "page is required" }, { status: 400 });
      return env.PAGES.getByName(pageId).fetch(
        new Request(`${origin}${STAMP_PATH}${url.search}`, { method: "POST" }),
      );
    }
    return worker.fetch(request, env, ctx);
  },
};
