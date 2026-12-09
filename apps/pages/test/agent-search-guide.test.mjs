import assert from "node:assert/strict";
import test from "node:test";
import worker from "../worker/index.ts";
import { SEARCH_TOOL } from "../mcp.ts";
import { SEARCH_GUIDE_PATH } from "../agent-search-guide.ts";

const origin = "https://pages.example";
const config = (extra = {}) => ({
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
  get DB() {
    throw Error("Public documentation must not access account storage");
  },
  get ASSETS() {
    throw Error("Documentation must not fall through to the app shell");
  },
  ...extra,
});
const get = (path, env) => worker.fetch(new Request(origin + path), env);

test("a deployment with search off serves no search guide and links none", async () => {
  const env = config({ PAGES_SEARCH_INDEX: "false" });
  const index = await (await get("/llms.txt", env)).text();
  assert.doesNotMatch(index, /search\.txt|## Search guide/);
  const guide = await get(SEARCH_GUIDE_PATH, env);
  assert.equal(guide.status, 404);
  const missing = await guide.text();
  assert.ok(missing.startsWith("Unknown guide. Start at /llms.txt.\n"));
  assert.doesNotMatch(missing, /search\.txt/);
  // The index is the one a deployment with search serves, less its line.
  const withSearch = await (await get("/llms.txt", config())).text();
  const line = `- [Search](${origin}${SEARCH_GUIDE_PATH}): Find Pages by words in their text with search_pages.\n`;
  assert.equal(withSearch.replace(line, ""), index);
});

test("by default /llms.txt links the search guide and it covers the tool", async () => {
  // No PAGES_SEARCH_INDEX: search is on.
  const env = config();
  const index = await (await get("/llms.txt", env)).text();
  assert.ok(index.includes(`](${origin}${SEARCH_GUIDE_PATH})`));
  const response = await get(SEARCH_GUIDE_PATH, env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "public, max-age=300");
  assert.equal(
    response.headers.get("link"),
    `<${SEARCH_GUIDE_PATH}>; rel="self"; type="text/plain", </llms.txt>; rel="index"; type="text/plain"`,
  );
  const body = await response.text();
  assert.ok(body.startsWith("# Pages: Search\n"));
  assert.ok(body.includes(`${origin}/llms.txt`));
  assert.ok(body.includes("In chat, refer to a match by its title and result url"));
  assert.ok(
    body.includes("never by a raw or truncated page_id; inside a Page, use the <url> autolink"),
  );
  // Every argument the tool takes is explained, and the tool points here.
  for (const argument of Object.keys(SEARCH_TOOL.inputSchema.properties))
    assert.match(body, new RegExp(`^- ${argument}: `, "m"), argument);
  assert.ok(SEARCH_TOOL.description.includes(SEARCH_GUIDE_PATH));
  // The example is a search_pages call the tool's schema accepts.
  const [, example] = body.match(/```json\n([\s\S]*?)\n```/);
  const call = JSON.parse(example);
  assert.equal(call.operation, "search_pages");
  for (const argument of Object.keys(call.arguments))
    assert.ok(argument in SEARCH_TOOL.inputSchema.properties, argument);
});
