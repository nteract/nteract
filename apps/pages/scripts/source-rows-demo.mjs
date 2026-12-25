// Makes a Page with a keyed table and a chart of it on a running local server
// (`pnpm run dev`), and prints its address:
//
//   PAGES_PORT=9924 node scripts/source-rows-demo.mjs             1,683 rows
//   PAGES_PORT=9924 node scripts/source-rows-demo.mjs --rows 336
//
// It signs in as dev@localhost through the local issuer.
// @ts-nocheck
import { request } from "@playwright/test";
import { STATUS_CHART, csvOf, evalRows } from "./source-rows-fixture.mjs";

const at = process.argv.indexOf("--rows");
const count = at > 0 ? Number(process.argv[at + 1]) : 1683;
const origin = `http://localhost:${process.env.PAGES_PORT || 9894}`;
const context = await request.newContext({ baseURL: origin, extraHTTPHeaders: { Origin: origin } });
const nonce = () => crypto.randomUUID();
const begin = await context.get("/api/auth/login", { maxRedirects: 0 });
const authorize = new URL(begin.headers().location);
if (!authorize.pathname.startsWith("/dev/oidc/")) throw Error(`${origin} is not a local server`);
authorize.searchParams.set("login_hint", "dev@localhost");
await context.get(authorize.href);

async function answer(response) {
  const body = await response.json();
  if (!response.ok()) throw Error(`HTTP ${response.status()}: ${JSON.stringify(body)}`);
  return body;
}
const tool = async (operation, args) =>
  answer(await context.post("/api/tools", { data: { operation, arguments: args } }));
const { page_id, url } = await tool("create_page", {
  title: "Evaluation runs",
  markdown: "Every run we have scored, one row each. Edit a cell, or ask an agent to.",
  nonce: nonce(),
});
const { asset_id } = await answer(
  await context.post(`/api/pages/${page_id}/assets`, {
    headers: { "Content-Type": "text/csv" },
    data: Buffer.from(csvOf(evalRows(count))),
  }),
);
for (const operation of [
  { op: "set_source", source_id: "runs", name: "Runs", asset_id, key: "run_id" },
  {
    op: "set_view",
    view_id: "by_status",
    title: "Runs by status",
    media_type: "application/vnd.vegalite.v6+json",
    spec: STATUS_CHART,
    data: { runs: { source_id: "runs" } },
  },
  { op: "insert_node", type: "view", attrs: { view_id: "by_status" } },
  {
    op: "insert_node",
    type: "dataframe",
    attrs: { binding: { source_id: "runs" }, media_type: "text/csv" },
  },
]) {
  const { revision } = await tool("read_page", { page_id, include_content: false });
  await tool("edit_page", { page_id, revision, nonce: nonce(), operations: [operation] });
}
console.log(`${count.toLocaleString("en-US")} rows: ${new URL(url ?? `/p/${page_id}`, origin)}`);
await context.dispose();
