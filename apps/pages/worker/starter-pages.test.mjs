import assert from "node:assert/strict";
import { test } from "node:test";
import { starterParts } from "../shared/starter-content.ts";
import { defaultStarterIds, starterIds } from "../shared/starter-pages.ts";
import { STARTER_ASSETS, STARTER_ASSET_PATH } from "../shared/starter-parts.ts";
import { starterAssetBytes, starterAssetResponse } from "./starter-assets.ts";
import {
  creationParts,
  populateStarter,
  starterLead,
  starterOffers,
  starterStaged,
  starterStages,
} from "./starter-pages.ts";

test("the offers keep a deployment's text from callers without a session", () => {
  const env = {
    PAGES_ASSETS: {},
    PAGES_STARTERS: "meeting,decision",
    PAGES_STARTER_FOCUS_MARKDOWN: "## Ours",
  };
  assert.deepEqual(starterOffers(env, true), [
    { id: "meeting", markdown: "## Ours" },
    { id: "decision" },
  ]);
  assert.deepEqual(starterOffers(env, false), [{ id: "meeting" }, { id: "decision" }]);
});

test("a starter that stores assets is offered only with the asset bucket", () => {
  const ids = (env) => starterOffers(env, true).map((offer) => offer.id);
  assert.deepEqual(ids({ PAGES_ASSETS: {} }), defaultStarterIds);
  assert.deepEqual(ids({ PAGES_ASSETS: {}, PAGES_STARTERS: "trip,weekly" }), ["trip", "weekly"]);
  assert.deepEqual(ids({}), ["decision", "research", "meeting", "explainer"]);
  // A deployment's Markdown replaces the pictures, so that copy stores nothing.
  assert.deepEqual(ids({ PAGES_STARTERS: "trip,weekly", PAGES_STARTER_TRIP_MARKDOWN: "Ours" }), [
    "trip",
  ]);
});

const assets = {
  "signups.csv": "asset_csv",
  "coast.webp": "asset_coast",
  "route.webp": "asset_route",
};
const ops = (stages) => stages.map((stage) => stage.map((operation) => operation.op));

test("the weekly review's stages are its source, its view, then the parts around its text", () => {
  const parts = starterParts("weekly");
  assert.equal(starterStaged(parts), true);
  const stages = starterStages("weekly", parts, assets);
  assert.deepEqual(ops(stages), [
    ["set_source"],
    ["set_view"],
    ["insert_node", "insert_node", "insert_markdown"],
  ]);
  assert.equal(stages[0][0].asset_id, "asset_csv");
  assert.deepEqual(stages[1][0].data, { signups: { source_id: "signups" } });
  // The chart leads the Page: it is placed at the start, before the text
  // create_page wrote. The table and the task list are appended.
  const [chart, table, tasks] = stages[2];
  assert.deepEqual(chart.attrs, { view_id: "signups_by_week" });
  assert.equal(chart.after_node_id, null);
  assert.equal(table.type, "dataframe");
  assert.ok(!("after_node_id" in table) && !("after_node_id" in tasks));
  assert.ok(!starterLead(parts).includes("- [ ]"));
  assert.match(tasks.markdown, /- \[ \]/);
});

test("parts before the first Markdown are placed at the start in reading order", () => {
  const before = [
    { kind: "image", asset: "coast.webp", alt: "one" },
    { kind: "image", asset: "route.webp", alt: "two" },
    { kind: "markdown", markdown: "text" },
  ];
  const [stage] = starterStages("trip", before, assets);
  // Each lands at the start, so the last one is written first.
  assert.deepEqual(
    stage.map((operation) => [operation.alt, operation.after_node_id]),
    [
      ["two", null],
      ["one", null],
    ],
  );
});

test("the trip plan stores its pictures and inserts them by asset id", () => {
  const stages = starterStages("trip", starterParts("trip"), assets);
  // The first text is already in the Page; the opening picture goes before it.
  assert.deepEqual(ops(stages), [["insert_image", "insert_image", "insert_markdown"]]);
  assert.equal(stages[0][0].after_node_id, null);
  assert.deepEqual(
    stages[0].filter((operation) => operation.op === "insert_image").map((o) => o.asset_id),
    ["asset_coast", "asset_route"],
  );
  assert.throws(() => starterStages("trip", starterParts("trip"), {}), /no stored coast\.webp/);
});

test("a starter with only text needs no stage, and a view with inline data needs no source", () => {
  for (const id of ["decision", "meeting", "explainer"]) {
    assert.equal(starterStaged(starterParts(id)), false);
    assert.deepEqual(starterStages(id, starterParts(id), {}), []);
  }
  const research = starterStages("research", starterParts("research"), {});
  assert.equal(research[0][0].op, "set_view");
  assert.ok(!("data" in research[0][0]));
});

test("a reserved creation keeps writing the Markdown it was made from", () => {
  const intent = { starterOverride: true, templateBody: "# Ours" };
  assert.deepEqual(creationParts("meeting", intent), [{ kind: "markdown", markdown: "# Ours" }]);
  assert.deepEqual(
    creationParts("weekly", intent).map((part) => part.kind),
    ["markdown", "view", "dataframe"],
  );
  assert.deepEqual(ops(starterStages("weekly", creationParts("weekly", intent), assets)), [
    ["set_source"],
    ["set_view"],
    ["insert_node", "insert_node"],
  ]);
  // An entry reserved without an override writes the bundled parts.
  for (const id of starterIds)
    assert.deepEqual(creationParts(id, { templateBody: "ignored" }), starterParts(id));
});

test("the starter asset route serves only the bundled files, to GET and HEAD", async () => {
  const at = (name, method = "GET") =>
    starterAssetResponse(
      new Request(`https://pages.test${STARTER_ASSET_PATH}${name}`, { method }),
      STARTER_ASSET_PATH + name,
    );
  assert.equal(
    starterAssetResponse(new Request("https://pages.test/api/starters"), "/api/starters"),
    null,
  );
  for (const [name, type] of Object.entries(STARTER_ASSETS)) {
    const response = at(name);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), type);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), starterAssetBytes(name));
    assert.equal((await at(name, "HEAD").arrayBuffer()).byteLength, 0);
  }
  assert.match(await at("signups.csv").text(), /^Week,Invited,Search,Referred\nWeek 1,42,18,9\n/);
  for (const name of ["", "other.csv", "../signups.csv", "toString"])
    assert.equal(at(name).status, 404);
  assert.equal(at("signups.csv", "POST").status, 405);
  // The pictures are WebP files.
  for (const name of ["coast.webp", "route.webp"])
    assert.equal(new TextDecoder().decode(starterAssetBytes(name).slice(8, 12)), "WEBP");
});

test("a retry sends each stage again under the same nonce and stops at a refusal", async () => {
  const sent = [];
  let refuse = 1;
  const host = {
    async fetch(request) {
      const { arguments: edit } = await request.json();
      const index = sent.push(edit) - 1;
      if (index === refuse) return Response.json({ error: "fixture" }, { status: 422 });
      return Response.json({ revision: `r${index + 2}` });
    },
  };
  const copy = {
    id: "weekly",
    parts: starterParts("weekly"),
    assets,
    pageId: "page1",
    revision: "r1",
  };
  const request = new Request("https://pages.test/api/tools", { method: "POST" });
  const refused = await populateStarter(request, host, copy);
  assert.equal(refused.status, 422);
  assert.equal(sent.length, 2, "no stage runs after a refusal");
  refuse = -1;
  const revision = await populateStarter(request, host, copy);
  assert.equal(typeof revision, "string");
  assert.deepEqual(
    sent.map((edit) => edit.nonce),
    [
      "starter_page1_weekly_0",
      "starter_page1_weekly_1",
      "starter_page1_weekly_0",
      "starter_page1_weekly_1",
      "starter_page1_weekly_2",
    ],
  );
  // A replayed stage carries the same operations, which the Page's journal requires.
  assert.deepEqual(sent[2], sent[0]);
  assert.deepEqual(sent[3], sent[1]);
  assert.ok(sent.every((edit) => edit.page_id === "page1" && edit.revision === "r1"));
});
