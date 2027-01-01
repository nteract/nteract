import assert from "node:assert/strict";
import { MODULE_FIELDS } from "../shared/module-view.ts";
import { test } from "node:test";
import worker from "../worker/index.ts";
import { readFileSync } from "node:fs";
import {
  DATA_FORMAT_ADVICE,
  MEDIA_GUIDES,
  VISUAL_CHOICE_ADVICE,
  mediaGuide,
} from "../agent-media-guides.ts";
import { agentSubGuide, CONNECT_CLIENT_GUIDES, CORE_GUIDES } from "../agent-guide.ts";
import { validateSourceOperation } from "../model/sources-doc.ts";
import { inspectOutputAsset } from "../shared/output-assets.ts";
import { INLINE_SOURCE_MEDIA_TYPES } from "../shared/sources.ts";
import { validateViewOperation } from "../model/view-doc.ts";
import { validateEditFields, validateNodeInsertion } from "../model/page.ts";
import { OUTPUT_STYLE_VARIABLES } from "@nteract/output-frame/context";
import { transpileJsx } from "@nteract/output-frame/jsx";
import { standardImports } from "../shared/widget-imports.ts";
import { handleMcp, listedTools, tools } from "../mcp.ts";

const origin = "https://pages.example";
const env = {
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
  get DB() {
    throw Error("Public documentation must not access account storage");
  },
  get ASSETS() {
    throw Error("Documentation must not fall through to the app shell");
  },
};

// Follow links from the index without authentication or an editor deployment.
test("media guides are discoverable, public, and use the configured origin", async (t) => {
  t.mock.method(globalThis, "fetch", () => {
    throw Error("No credential verification or external fetch");
  });
  const indexText = await (await worker.fetch(new Request(origin + "/llms.txt"), env)).text();
  for (const { path, title } of MEDIA_GUIDES) {
    assert.ok(indexText.includes(`](${origin}${path})`), path);
    const response = await worker.fetch(
      new Request(`https://untrusted.example${path}?secret=ignore`, {
        headers: { "X-Forwarded-Host": "untrusted.example" },
      }),
      env,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/plain; charset=utf-8");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("cache-control"), "public, max-age=300");
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(
      response.headers.get("link"),
      `<${path}>; rel="self"; type="text/plain", </llms.txt>; rel="index"; type="text/plain"`,
    );
    const body = await response.text();
    assert.ok(body.startsWith(`# Pages: ${title}\n`));
    assert.ok(body.includes(`${origin}/llms.txt`));
    assert.doesNotMatch(body, /untrusted\.example|secret=ignore/);
    for (const [, url] of body.matchAll(/\]\((https:\/\/pages\.example\/llms[^)]*)\)/g)) {
      assert.equal(
        (await worker.fetch(new Request(url, { method: "HEAD" }), env)).status,
        200,
        url,
      );
    }
    const head = await worker.fetch(new Request(origin + path, { method: "HEAD" }), env);
    assert.equal(await head.text(), "");
    for (const name of ["content-type", "cache-control", "link", "x-content-type-options"])
      assert.equal(head.headers.get(name), response.headers.get(name));
    const post = await worker.fetch(
      new Request(origin + path, { method: "POST", body: "ignored" }),
      env,
    );
    assert.equal(post.status, 405);
    assert.equal(post.headers.get("allow"), "GET, HEAD");
  }
});

test("a Page author can discover the same catalog setup through MCP and the public guides", async () => {
  const hosted = "https://output.example/frame/v2/";
  const local = "http://localhost:9917";
  const loopback = "http://127.0.0.1:9447/frame/v2/";
  // Every host serves its build's libraries, whatever its frame host and
  // with no catalog variable.
  for (const [site, frame] of [
    [origin, hosted],
    [local, loopback],
    [origin, undefined],
    [origin, origin + "/frame/"],
  ]) {
    const config = {
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: site,
      ...(frame && { PAGES_OUTPUT_FRAME_URL: frame }),
    };
    const guide = await (await worker.fetch(new Request(site + "/llms/views.txt"), config)).text();
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const response = await worker.fetch(
      new Request(site + "/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Content-Length": String(body.length),
        },
        body,
      }),
      config,
    );
    assert.equal(response.status, 200, await response.clone().text());
    const catalog = (await response.json()).result.tools;
    const editTool = catalog.find((tool) => tool.name === "edit_page");
    assert.match(
      editTool.description,
      /set_source: [^\n]*source_from:\{project_id,source_id,revision:source_revision\}/,
    );
    assert.match(editTool.description, /set_view: [^\n]*imports\?/);
    assert.match(
      editTool.description,
      /set_view: [^\n]*\/llms\/figures\.txt for Figure \+ FigureControls/,
    );
    const ops = editTool.inputSchema.properties.operations.items.properties.op.enum;
    assert.ok(!ops.includes("set_widget_imports"));
    const fields = editTool.inputSchema.properties.operations.items.properties;
    for (const field of MODULE_FIELDS) assert.ok(fields[field], field);
    assert.equal(fields.view_type, undefined, "the fields name the format");
    assert.ok(guide.includes('"activity-controls"'));
    assert.ok(guide.includes(`${site}/llms/libraries.txt`));
    // What a view can import, and what set_view does when it can't.
    assert.ok(
      guide.includes(
        `A view can import the names in [Hosted view libraries](${site}/llms/libraries.txt), a name bound in \`imports\`, or an https: URL.`,
      ),
    );
    assert.ok(!guide.includes("This host offers no libraries."));
    assert.ok(guide.includes("set_view refuses a view whose static import can't load"));
    const librariesText = await (
      await worker.fetch(new Request(site + "/llms/libraries.txt"), config)
    ).text();
    assert.ok(librariesText.includes("https://semiotic.nteract.io/llms.txt"));
    for (const name of standardImports) {
      assert.ok(
        librariesText.includes(`\`${name}\``),
        `${site} /llms/libraries.txt missing ${name}`,
      );
    }
  }
});

test("unknown guide paths return 404 rather than an app shell or login", async () => {
  for (const path of [
    "/llms/",
    "/llms/missing.txt",
    "/llms/__proto__",
    "/llms/anywidget.txt/extra",
  ]) {
    const response = await worker.fetch(new Request(origin + path), env);
    assert.equal(response.status, 404, path);
    assert.match(await response.text(), /Start at \/llms.txt/);
    const head = await worker.fetch(new Request(origin + path, { method: "HEAD" }), env);
    assert.equal(head.status, 404);
    assert.equal(await head.text(), "");
  }
});

test("published tool examples pass current source and view validators", () => {
  let sources = 0,
    inline = 0,
    views = 0,
    placements = 0;
  // Each example takes only arguments the deployment it is served on lists.
  for (const [renderLinks, listed] of [
    [false, listedTools({})],
    [true, listedTools({ PAGES_RENDER_LINKS: "true" })],
  ])
    for (const { path } of MEDIA_GUIDES) {
      for (const [, snippet] of mediaGuide(path, origin, { renderLinks }).matchAll(
        /```json\n([\s\S]*?)\n```/g,
      )) {
        const { operation, arguments: args } = JSON.parse(snippet);
        const tool = listed.find(({ name }) => name === operation);
        assert.ok(tool, operation);
        for (const key of tool.inputSchema.required)
          assert.ok(Object.hasOwn(args, key), `${operation}.${key}`);
        for (const key of Object.keys(args))
          assert.ok(Object.hasOwn(tool.inputSchema.properties, key), `${operation}.${key} listed`);
        for (const op of args.operations ?? []) {
          if (op.op === "set_source") {
            // The gateway takes asset_from off the operation (dataset-copies.mjs);
            // the host validates the rest.
            const { asset_from, ...hostOp } = op;
            if (asset_from !== undefined)
              assert.ok(
                Object.hasOwn(
                  tool.inputSchema.properties.operations.items.properties,
                  "asset_from",
                ),
              );
            if (Object.hasOwn(hostOp, "text")) {
              // Inline text: the host's checks, then the content check an
              // upload of the same bytes gets.
              validateSourceOperation(hostOp);
              inspectOutputAsset(new TextEncoder().encode(hostOp.text), hostOp.media_type);
              inline++;
            } else if (Object.hasOwn(hostOp, "source_from")) {
              validateSourceOperation({
                ...hostOp,
                source_from: {
                  ...hostOp.source_from,
                  ...(hostOp.source_from?.project_id && {
                    project_id: "prj_11111111-1111-4111-8111-111111111111",
                  }),
                  ...(hostOp.source_from?.page_id && {
                    page_id: "11111111-1111-4111-8111-111111111111",
                  }),
                },
              });
            } else if (Object.hasOwn(hostOp, "derive")) validateSourceOperation(hostOp);
            else validateSourceOperation({ ...hostOp, asset_id: "a".repeat(64) });
            sources++;
          } else if (op.op === "set_view") {
            validateViewOperation(op);
            views++;
          } else if (op.op === "set_view_state") {
            validateEditFields(op);
            assert.ok(op.channel || op.view_id, "set_view_state names a target");
            assert.ok(op.patch || op.reset, "set_view_state carries patch or reset");
          } else if (op.op === "insert_markdown") {
            // The new-Page recipe appends prose between views.
            validateEditFields(op);
          } else {
            assert.equal(op.op, "insert_node");
            validateNodeInsertion(op);
            assert.equal(op.type, "view");
            assert.ok(op.attrs.view_id);
            placements++;
          }
        }
      }
    }
  assert.ok(sources > 0 && inline >= 3 && views >= 3 && placements >= 3);
});

test("the views guide teaches one model: hooks, files and change listeners", () => {
  const guide = mediaGuide("/llms/views.txt", origin);
  for (const sentence of [
    "a bare `export default function App()` fails",
    "`data` binds sources to model keys and `state` gives other keys initial JSON values.",
    "a view that doesn't listen starts again when its data changes",
    "await `.parquet()`, `.csv()`, `.json()`, `.text()` or `.arrayBuffer()`",
    "at most 5 MiB each and 32 MiB per view",
    'model.on("change:activity", draw);\n  await draw();',
    "New data reaches the mounted view in place; new code, imports, styles or state start it again.",
  ])
    assert.ok(guide.includes(sentence), sentence);
  assert.doesNotMatch(guide, /loadTableFile|createRoot|view_type/);
  const module = tools.find(({ name }) => name === "edit_page").inputSchema.properties.operations
    .items.properties.module;
  assert.match(module.description, /render\(\{model, el, signal, host\}\)/);
});

test("the views guide describes the frame, request rules and placement between passages", () => {
  const guide = mediaGuide("/llms/views.txt", origin);
  for (const sentence of [
    "render({ model, el, signal, host })",
    `The CSS variables are ${OUTPUT_STYLE_VARIABLES.join(", ")}.`,
    "Each kind of document takes its own request",
    "give insert_node the node_id of the top-level node it follows",
    "Omit after_node_id to append, or pass null for the start of the Page",
    "No eval or new Function.",
    "CORS that allows Origin: null",
    "no tool returns it to you",
  ])
    assert.ok(guide.includes(sentence), sentence);
  // Every token the frame receives is named, and nothing it doesn't.
  for (const name of guide.match(/--[a-z][a-z-]*(?=[,.])/g) ?? [])
    assert.ok(OUTPUT_STYLE_VARIABLES.includes(name), name);
});

// The frame fails a view on an unhandled rejection, and a listener's promise
// has no one else to handle it (output-frame runtime.ts).
test("the plain-JavaScript recipes survive overlapping data changes and surface a bad file", async () => {
  const blocks = [...mediaGuide("/llms/views.txt", origin).matchAll(/```js\n([\s\S]*?)\n```/g)].map(
    ([, code]) => code,
  );
  const recipes = blocks.filter((code) => code.includes("export async function render"));
  assert.equal(recipes.length, 2);
  // Stands for any library value: every property and call gives it back.
  const any = new Proxy(function () {}, {
    get: (_, key) => (key === "then" ? undefined : key === Symbol.toPrimitive ? () => "0" : any),
    apply: () => any,
  });
  for (const code of recipes) {
    const body = code
      .replace(/^import .*$/gm, "")
      .replace("export async function", "return async function");
    const names = ["Plot", "max", "scaleBand", "scaleLinear", "select", "ResizeObserver"];
    class Observer {
      observe() {}
      disconnect() {}
    }
    const render = new Function(...names, body)(any, any, any, any, any, Observer);
    let drawn = 0;
    const file = (read) => ({ csv: read, parquet: read });
    const good = () =>
      file(async () => ({
        map: () => {
          drawn++;
          return [];
        },
      }));
    let current = good();
    let changed;
    const lifetime = new AbortController();
    const el = { clientWidth: 400, replaceChildren: () => drawn++ };
    const model = { get: () => current, on: (_, listener) => (changed = listener) };
    await render({ model, el, signal: lifetime.signal });
    assert.equal(drawn, 1);
    const pending = Promise.withResolvers();
    current = file(() => pending.promise);
    const superseded = changed();
    current = good();
    pending.reject(new DOMException("replaced", "AbortError"));
    await Promise.all([superseded, changed()]);
    assert.equal(drawn, 2, "only the newest file draws");
    current = file(async () => Promise.reject(Error("bad file")));
    await assert.rejects(changed(), /bad file/);
    lifetime.abort();
    await changed();
  }
});

test("the views guide uses the local alias for useChannel and the global name for inline bindings", () => {
  const guide = mediaGuide("/llms/views.txt", origin);
  assert.ok(guide.includes('{"region":{"scope":"channel","name":"filters.region"}}'));
  assert.ok(guide.includes('useChannel("region")'));
  assert.ok(!guide.includes('useChannel("filters.region")'));
  assert.match(guide, /<Text channel="filters\.region" \/>` for strings/);
  assert.match(guide, /<Stat channel="filters\.region" \/>` for numbers/);
  assert.ok(guide.includes('patch:{region:"West"}'));
  assert.ok(guide.includes('channel:"filters.region"'));
  assert.ok(guide.includes('patch:{value:"West"}'));
});

// An agent reads the whole guide before its first view, so its length is a
// cost every view pays. Raise the budget only as a decision about that cost.
test("the views guide fits its budget", () => {
  const guide = mediaGuide("/llms/views.txt", origin, { renderLinks: true });
  const words = guide.split(/\s+/).length;
  assert.ok(words <= 3_200, `/llms/views.txt is ${words} words, over its budget of 3200.`);
});

test("every guide that describes data uploads says which format to choose, Parquet first", () => {
  assert.match(DATA_FORMAT_ADVICE, /^Prefer Parquet when you can write it/);
  for (const sentence of [
    "a column of digits such as postal codes becomes numbers and loses its leading zero",
    "the first row is always the header",
    "only commas separate fields",
    "the file must be UTF-8",
    "a timestamp with no zone is read as UTC",
    "such as 2024-02-30, fails the whole file: fix the value, or write Parquet.",
    "JSON suits a small nested object, not a table of rows.",
  ])
    assert.ok(DATA_FORMAT_ADVICE.includes(sentence), sentence);
  const views = mediaGuide("/llms/views.txt", origin);
  const assets = mediaGuide("/llms/assets-and-sources.txt", origin);
  const main = agentSubGuide("/llms/images-and-datasets.txt", {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
  });
  for (const [name, text] of Object.entries({ assets, main }))
    assert.ok(text.includes(DATA_FORMAT_ADVICE), name);
  assert.match(views, /Prefer Parquet over CSV[^\n]*\/llms\/assets-and-sources\.txt/);
  const reference = readFileSync(new URL("../REFERENCE.md", import.meta.url), "utf8").replace(
    /\s+/g,
    " ",
  );
  assert.ok(
    reference.includes(DATA_FORMAT_ADVICE.replace("CSV (text/csv)", "CSV")),
    "REFERENCE.md",
  );
  // CSV is an upload type, a module view reads it with csv(), and a chart or
  // dataframe draws it.
  assert.match(assets, /`text\/csv`/);
  assert.match(assets, /A Parquet or CSV dataframe can use asset_id or a source binding/);
  assert.match(views, /For a Parquet or CSV table, use insert_node with type dataframe/);
  assert.match(
    mediaGuide("/llms/vega-lite.txt", origin),
    /A chart's dataset may be a Parquet or a CSV source\./,
  );
  assert.match(main, /A Page can show a Parquet or CSV file as an interactive table\./);
  assert.match(
    tools.find(({ name }) => name === "edit_page").inputSchema.properties.operations.items
      .properties.data.description,
    /\.csv/,
  );
  for (const text of [views, assets, main]) assert.doesNotMatch(text, /csv\(\) is not/i);
});

test("edit_page and the guides state the inline text form, its types and its cap", () => {
  const operation = tools.find(({ name }) => name === "edit_page").inputSchema.properties.operations
    .items.properties;
  assert.match(operation.text.description, /256 KiB UTF-8/);
  assert.deepEqual(operation.media_type.enum, INLINE_SOURCE_MEDIA_TYPES);
  assert.match(operation.op.description, /\/llms\/views\.txt/);
  const main = agentSubGuide("/llms/images-and-datasets.txt", {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
  });
  const assets = mediaGuide("/llms/assets-and-sources.txt", origin);
  const views = mediaGuide("/llms/views.txt", origin);
  for (const text of [main, assets, views]) {
    assert.match(
      text.replace(/\s+/g, " "),
      /256 KiB of UTF-8, and one batch up to 512 KiB of text in all, counted as JSON with its escapes/,
    );
  }
  for (const text of [main, assets])
    for (const type of INLINE_SOURCE_MEDIA_TYPES) assert.ok(text.includes(type), type);
  // The text form comes first; the upload stays for what text can't carry.
  assert.ok(assets.indexOf("## Write a text source") < assets.indexOf("## Upload a file"));
  assert.match(
    assets,
    /Use an upload, below, for Parquet, images, audio, binary data and text over the limit\./,
  );
  // The main guide's inline example is a valid operation whose text an upload
  // of the same bytes would store.
  const [line] = main.match(/\{"op": "set_source"[^\n]*"text"[^\n]*\}/) ?? [];
  assert.ok(line, "the main guide shows set_source with text");
  const example = JSON.parse(line);
  validateSourceOperation(example);
  inspectOutputAsset(new TextEncoder().encode(example.text), example.media_type);
});

test("media tools point to scoped documentation", () => {
  assert.ok(tools.find(({ name }) => name === "edit_page").description.includes("/llms/views.txt"));
  assert.ok(
    tools
      .find(({ name }) => name === "create_page_asset_upload")
      .description.includes("/llms/assets-and-sources.txt"),
  );
});

test("guides and MCP tool descriptions steer charts and mockups to views and generated images to transparent backgrounds", () => {
  for (const phrase of [
    "Prefer a view or Mermaid over an image for charts, tables, flow diagrams and UI mockups",
    "Reserve images for photos, screenshots of external software and raster artwork.",
    "transparent background with neutral translucent surfaces",
    "pair light and dark files with dark_asset_id",
    "Do not embed a dark-themed third-party chart screenshot",
  ])
    assert.ok(VISUAL_CHOICE_ADVICE.includes(phrase), phrase);
  const views = mediaGuide("/llms/views.txt", origin);
  const assets = mediaGuide("/llms/assets-and-sources.txt", origin);
  const main = agentSubGuide("/llms/images-and-datasets.txt", {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
  });
  for (const [name, text] of Object.entries({ assets, main }))
    assert.ok(text.includes(VISUAL_CHOICE_ADVICE), name);
  assert.match(views, /Prefer a view or Mermaid over an image/);
  const uploadDesc = tools.find(({ name }) => name === "create_page_asset_upload").description;
  assert.match(uploadDesc, /Prefer a view \(\/llms\/views\.txt\) or Mermaid over images/);
  const darkAssetDesc = tools.find(({ name }) => name === "edit_page").inputSchema.properties
    .operations.items.properties.dark_asset_id.description;
  assert.match(darkAssetDesc, /transparent backgrounds on diagrams/);
  const editDesc = tools.find(({ name }) => name === "edit_page").description;
  for (const snippet of ["set_source:", "set_view:", "insert_node:"])
    assert.ok(editDesc.includes(snippet), snippet);
});

const RENDER_GUIDE_FACTS = [
  "## See what a view draws",
  "check-view.mjs is the check before upload; a render link is the check after.",
  "Each set_view receipt carries preview: { url, expires_at, hint }",
  '"render":"link"',
  "opens once (that browser can then reload it) and lasts at most ten minutes",
  "add theme=dark or theme=light to the query, before the #, and reload",
  "don't paste it into a Page, a comment or a log",
  "Project content gets no link.",
  "data-render-state on the root element reads settled or failed",
  "script#pages-render-report",
  "{ kind, id, state, message, height }",
  "the report's document.height",
];

/** Every guide and the MCP server instructions a deployment with `settings`
 * serves, by path (`mcp` for the instructions), /llms.txt first. */
async function servedGuides(settings) {
  // Copied by descriptor, so env's storage guards stay getters.
  const config = Object.defineProperties({ ...settings }, Object.getOwnPropertyDescriptors(env));
  const served = {};
  for (const path of [
    "/llms.txt",
    "/llms/search.txt",
    ...CORE_GUIDES.map((guide) => guide.path),
    ...CONNECT_CLIENT_GUIDES.map((guide) => guide.path),
    ...MEDIA_GUIDES.map((guide) => guide.path),
  ]) {
    const response = await worker.fetch(new Request(origin + path), config);
    assert.equal(response.status, 200, path);
    served[path] = await response.text();
  }
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "guides", version: "1" },
    },
  });
  const initialized = await handleMcp(
    new Request(origin + "/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "Content-Length": String(body.length),
      },
      body,
    }),
    async () => assert.fail("initialize must not invoke a tool"),
    config,
  );
  assert.equal(initialized.status, 200, await initialized.clone().text());
  served.mcp = (await initialized.json()).result.instructions;
  return served;
}

test("with render links on, the views guide says how to see a render, and the guides that check in a browser point to it", async () => {
  const served = await servedGuides({ PAGES_RENDER_LINKS: "true" });
  const views = served["/llms/views.txt"];
  for (const fact of RENDER_GUIDE_FACTS) assert.ok(views.includes(fact), fact);
  // The states are the report's own.
  for (const state of ["drawn", "failed", "blocked", "waiting"])
    assert.match(views, new RegExp(`^- ${state}: `, "m"), state);
  assert.ok(views.indexOf("## Dry-run locally") < views.indexOf("## See what a view draws"));
  const pointer = `[See what a view draws](${origin}/llms/views.txt)`;
  for (const path of ["/llms/anywidget.txt", "/llms/vega-lite.txt"])
    assert.ok(served[path].includes(pointer), path);
  assert.equal(views, mediaGuide("/llms/views.txt", origin, { renderLinks: true }));
  // The guide's read_page example passes only the arguments render takes.
  const example = views.match(/\{[^{}]*"render":"link"[^{}]*\}/);
  assert.ok(example, "the guide shows a read_page call with render");
  assert.deepEqual(Object.keys(JSON.parse(example[0])).sort(), ["page_id", "render"]);
});

/** Anything that teaches render links, the section or set_view's preview link. */
const TEACHES_RENDER =
  /render: "link"|"render":|render link|preview link|preview\.url|See what a view draws|pages-render-report|data-render-state|RENDER_LINK_HINT/i;

test("with render links off, no media guide, search guide or server instruction teaches preview links", async () => {
  for (const settings of [{}, { PAGES_RENDER_LINKS: "false" }, { PAGES_RENDER_LINKS: "yes" }]) {
    const served = await servedGuides(settings);
    // /llms/errors.txt's refusal-code list names render_unavailable and the
    // render_link_* codes on every deployment, so an agent that meets one
    // can read it. Exactly those two bullets are left out of the sweep.
    const errors = served["/llms/errors.txt"];
    const start = errors.indexOf("- render_unavailable (404):");
    const end = errors.indexOf("\n- dataset_not_found (404):", start);
    assert.ok(start > 0 && end > start);
    const codes = errors.slice(start, end).split("\n");
    assert.deepEqual(
      codes.map((line) => (line.startsWith("- ") ? line.slice(0, line.indexOf(" (")) : "  …")),
      ["- render_unavailable", "  …", "- render_link_invalid", "  …", "  …", "  …"],
    );
    served["/llms/errors.txt"] = errors.slice(0, start) + errors.slice(end + 1);
    for (const [path, text] of Object.entries(served))
      assert.doesNotMatch(text, TEACHES_RENDER, path);
    assert.equal(served["/llms/views.txt"], mediaGuide("/llms/views.txt", origin));
    assert.ok(
      served["/llms/anywidget.txt"].includes(
        "That browser check establishes rendering; successful storage alone does not.\n",
      ),
    );
  }
  // The pattern catches what the flag-on guide teaches.
  assert.match(mediaGuide("/llms/views.txt", origin, { renderLinks: true }), TEACHES_RENDER);
});

test("views and components guides steer toward charting libraries and shipped controls", () => {
  const views = mediaGuide("/llms/views.txt", origin);
  const components = mediaGuide("/llms/components.txt", origin);
  assert.match(views, /## Choose a charting library/);
  assert.doesNotMatch(views, /\bNetworkFrame\b/);
  assert.ok(views.includes('from "@nteract/view"'), "views.txt teaches @nteract/view");
  const anywidget = mediaGuide("/llms/anywidget.txt", origin);
  assert.doesNotMatch(anywidget, /buffer_paths|outer data field is not accepted|send\(\) throws/);
  assert.match(anywidget, /as: "bytes"/);
  assert.match(anywidget, /as: "json"/);
  for (const lib of [
    "@observablehq/plot",
    "semiotic/network",
    "semiotic/ordinal",
    "semiotic/xy",
    "plotly.js",
    "maplibre-gl",
    "topojson-client",
    "pele",
  ]) {
    assert.ok(views.includes(`\`${lib}\``), `/llms/views.txt missing ${lib}`);
    assert.ok(standardImports.includes(lib), `${lib} not in standardImports`);
  }
  assert.match(components, /pill bubbles/);
  for (const path of ["tabs", "toggle-group", "switch"])
    assert.ok(components.includes(`@/components/ui/${path}`), path);
  for (const [label, guide] of [
    ["views.txt", views],
    ["components.txt", components],
  ]) {
    for (const [, code] of guide.matchAll(/```js\n([\s\S]*?)\n```/g)) {
      assert.doesNotMatch(code, /h\((Tabs|TabsTrigger|ToggleGroup)\b/);
      for (const [, spec] of code.matchAll(/from\s+"([^"]+)"/g)) {
        assert.ok(
          standardImports.includes(spec),
          `${label} JS example imports ${spec}, which is not in standardImports`,
        );
      }
    }
  }
});

test("vega-lite guide uses container width and documents layout and axis-type guidance", () => {
  const vega = mediaGuide("/llms/vega-lite.txt", origin);
  assert.ok(vega.includes('"width":"container"'));
  assert.match(vega, /width` is `"container"` or omitted/);
  assert.match(vega, /avoid hardcoded narrow pixel widths/);
  assert.match(vega, /vconcat[\s\S]*hconcat/);
  assert.match(
    vega,
    /quantitative` or `temporal` x-axes \(not `ordinal`\) when intervals are uneven/,
  );
  // Media guides never self-link in their Related guides footer.
  for (const entry of MEDIA_GUIDES) {
    const body = mediaGuide(entry.path, origin);
    const footer = body.slice(body.lastIndexOf("## Related guides"));
    assert.equal(footer.includes(origin + entry.path), false, `${entry.path} self-linked`);
  }
});

test("editorial figure recipes are discoverable and import hosted libraries", () => {
  const guide = mediaGuide("/llms/figures.txt", origin);
  for (const path of ["/llms/views.txt", "/llms/components.txt"]) {
    assert.ok(mediaGuide(path, origin).split("## Related guides")[0].includes("/llms/figures.txt"));
  }
  const examples = [...guide.matchAll(/```js\n([\s\S]*?)\n```/g)];
  assert.equal(examples.length, 5);
  const hybrid = examples.find(
    ([, code]) => code.includes('from "d3"') && code.includes('from "@observablehq/plot"'),
  );
  assert.ok(hybrid);
  assert.match(hybrid[1], /FigureReadout/);
  assert.ok(
    guide.indexOf("## Related guides") > 0 && guide.indexOf("## Related guides") <= 12_000,
    "the first read includes all five complete recipes",
  );
  assert.match(examples[0][1], /Plot.pointerY/);
  assert.match(examples[0][1], /FigurePlot/);
  assert.match(examples[0][1], /var\(--figure-accent\)/);
  assert.match(guide, /source_from/);
  assert.match(guide, /import { Compare } from "team-figures"/);
  const component = examples[0][1];
  const intro = guide.slice(0, guide.indexOf(component));
  assert.match(intro, /values needed to check the claim without hovering/);
  assert.match(intro, /units and denominators/);
  assert.match(intro, /Slider.*threshold/);
  assert.match(intro, /FigureControls.*underline by default/);
  assert.match(component, /FigureReadout/);
  assert.doesNotMatch(component, /h\("table"|h\(FigureControls/);
  for (const [, code] of examples) {
    assert.ok(code.includes('from "@/components/ui/figure"'));
    assert.match(code, /export default \{ render: createRender\(/);
    for (const [, spec] of code.matchAll(/from "([^"]+)"/g))
      assert.ok(standardImports.includes(spec), spec);
  }
});

test("the figures guide shows how to copy, bind and place a Project renderer", () => {
  const guide = mediaGuide("/llms/figures.txt", origin);
  const recipe = guide.match(/```jsonl\n([\s\S]*?)\n```/);
  assert.ok(recipe);
  assert.ok(guide.indexOf("export function Compare") < recipe.index);
  const ops = recipe[1]
    .replace("<project_id>", "prj_11111111-1111-4111-8111-111111111111")
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    ops.map((op) => op.op),
    ["set_source", "set_view", "insert_node"],
  );
  const [copy, bind, place] = ops;
  validateSourceOperation(copy);
  validateViewOperation(bind);
  validateNodeInsertion(place);
  assert.equal(copy.source_from.source_id, "team-figures");
  assert.equal(copy.source_from.revision, "1");
  assert.equal(bind.module.source_id, copy.source_id);
  assert.equal(bind.data.results.source_id, "scores");
  assert.equal(place.attrs.view_id, bind.view_id);
});

test("first 3800 chars of /llms/views.txt hold the whole Quick start", () => {
  const views = mediaGuide("/llms/views.txt", origin);
  const first = views.slice(0, 3800);
  for (const token of [
    'useData("results")',
    "export default { render: createRender(App) };",
    '"op":"set_source"',
    '"op":"set_view"',
    '"op":"insert_node"',
    '"source_from"',
    "project_sources",
  ]) {
    assert.ok(first.includes(token), `Missing ${token} in first 3800 chars of views.txt`);
  }
  for (const limit of [3800, 4000]) {
    const fences = views.slice(0, limit).match(/^```/gm) ?? [];
    assert.equal(fences.length % 2, 0, `Open code fence at char ${limit}`);
  }
  // Quick Start inline workflow operations must validate against current source/view/node schemas.
  const qsOps = [...first.matchAll(/^[123]\. [^`]+`(\{"op":[^`]+\})`/gm)].map(([, raw]) =>
    JSON.parse(raw),
  );
  assert.deepEqual(
    qsOps.map((op) => op.op),
    ["set_source", "set_view", "insert_node"],
  );
  validateSourceOperation(qsOps[0]);
  validateViewOperation(qsOps[1]);
  validateNodeInsertion(qsOps[2]);
  // Every JS code block in views, figures, and components guides must transpile cleanly.
  for (const path of ["/llms/views.txt", "/llms/figures.txt", "/llms/components.txt"]) {
    const guide = mediaGuide(path, origin);
    for (const [, code] of guide.matchAll(/```js\n([\s\S]*?)\n```/g)) {
      assert.doesNotThrow(() => transpileJsx(code), `${path} JS block failed JSX transpilation`);
    }
  }
  // useModelState takes only a key (no unsupported defaultValue argument).
  assert.doesNotMatch(views, /useModelState\([^)]*,/);
  assert.match(views, /function RankedBars\(\)/);
  // The imperative recipe shows bound rows joined by key, and joined again on a change.
  assert.match(views, /\.data\(rows, \(d\) => d\.label\)\.join\(/);
  assert.match(views, /model\.on\("change:metrics"/);
});

test("the anywidget guide says what save_changes persists and why send does nothing", () => {
  const guide = mediaGuide("/llms/anywidget.txt", origin);
  assert.match(
    guide,
    /`save_changes\(\)` persists changed keys declared in `persistence` on the root/,
  );
  assert.match(
    guide,
    /`send\(\)` logs a warning and is a no-op, because Pages has no Python kernel/,
  );
  assert.doesNotMatch(guide, /`save_changes\(\)` and `send\(\)` are no-ops/);
});
