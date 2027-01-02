import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import {
  appendBlock,
  applyPageOperation,
  createPageData,
  initializePage,
  projectPage,
} from "../model/page.ts";
import { comment, newCommentsDoc } from "../model/comments-test-support.mjs";
import { projectReadComments } from "../model/read-comments.ts";
import { nodeAddresses } from "../model/addresses.ts";
import { readTargets } from "../model/agent-presence.ts";
import { PageActivity } from "./page-activity.ts";
import { readTool } from "./tool-reads.ts";
import { revisionTable } from "./revisions-fixture.mjs";
import { setSources, sourcesGenesis } from "../model/sources-doc.ts";
import { MODULE_MEDIA_TYPE } from "../shared/output-view.ts";
import { authorOf } from "../model/author.ts";
function fixture(t, markdown = "# First\n\nKeep this passage.\n\n# Second\n\nOther content.") {
  let doc = A.from(createPageData({ pageId: "read-fixture", title: "Read fixture" }));
  // The heads before the content: a revision the fixture Page has moved past.
  const initial = A.getHeads(doc);
  doc = A.change(doc, (d) => initializePage(d, markdown));
  const blockId = Object.keys(doc.blocks)[0];
  const { comments } = comment(
    doc,
    newCommentsDoc(),
    { action: "add", block_id: blockId, selected_text: "Keep", body: "Comment body" },
    { principal: "user:one", displayName: "One", driver: "Test" },
  );
  // Reads take the Page and its comments document together.
  commentsOf.set(doc, comments);
  revisionsOf.set(doc, revisionTable());
  t.after(() => A.free(doc));
  return { doc, blockId, comments, revisions: revisionsOf.get(doc), initial };
}
const commentsOf = new WeakMap();
const revisionsOf = new WeakMap();
const read = (doc, args = {}, op = "read_page") =>
  readTool(doc, op, args, {
    revisions: revisionsOf.get(doc),
    commentsDoc: commentsOf.get(doc),
  });

test("node projection reads live components separately from editable Markdown", async (t) => {
  const { doc, comments, revisions } = fixture(
    t,
    '# First\n\nKeep **this**.\n\n<Stat channel="perf.drop" format="percent" /> reduction in <Text channel="perf.metric" />\n\n# Next',
  );
  const project = (stateDoc, args = {}) =>
    readTool(
      doc,
      "read_page",
      { projection: "annotated", ...args },
      { commentsDoc: comments, revisions, stateDoc },
    );
  const live = {
    seq: 4,
    values: {
      "channel/perf.drop/1": "0.27",
      "channel/perf.metric/1": JSON.stringify("Home\n startup"),
    },
  };
  const result = await project(live, { section: "First" });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const { nodes, state_seq, blocks, outline } = result.body;
  assert.equal(blocks, undefined);
  assert.equal(outline, undefined);
  assert.equal(state_seq, 4);
  assert.equal(nodes.length, 3);
  assert.equal(nodes[1].markdown, "Keep **this**.");
  assert.equal(
    nodes[2].annotated_markdown,
    '<Stat channel="perf.drop" format="percent" /><!-- display: "27%" --> reduction in <Text channel="perf.metric" /><!-- display: "Home startup" -->',
  );
  const node_ids = [nodes[2].node_id];
  const again = await project(
    { seq: 5, values: { "channel/perf.drop/1": "0" } },
    { node_ids, outline: "nodes" },
  );
  assert.match(again.body.nodes[0].annotated_markdown, /<!-- display: "0%" -->/);
  assert.match(again.body.nodes[0].annotated_markdown, /<!-- display: null -->/);
  assert.equal(again.body.outline.total, 1);
  const original = await read(doc, { node_ids });
  assert.match(original.body.nodes[0].markdown, /<Stat .*\/>/);
  assert.equal(original.body.nodes[0].annotated_markdown, undefined);
  assert.equal((await project(live, { include_content: false })).status, 400);
  assert.equal((await project(live, { projection: "nodes" })).status, 400);
});

test("annotated reads project live Sparkline channel and Badge channel values", async (t) => {
  const { doc, comments, revisions } = fixture(
    t,
    'Keep trend <Sparkline channel="runway.curve" /> — <Badge channel="runway.status" /> (<Badge channel="runway.status" color="success" />)',
  );
  const res = await readTool(
    doc,
    "read_page",
    { projection: "annotated" },
    {
      commentsDoc: comments,
      revisions,
      stateDoc: {
        seq: 2,
        values: {
          "channel/runway.curve/1": JSON.stringify([200, 150, -25, 100]),
          "channel/runway.status/1": JSON.stringify({
            text: "Runs out in mo 7",
            color: "destructive",
          }),
        },
      },
    },
  );
  assert.equal(res.status, 200);
  assert.equal(
    res.body.nodes[0].annotated_markdown,
    'Keep trend <Sparkline channel="runway.curve" /><!-- display: "runway.curve: 4 values, -25 to 200, latest 100" --> — <Badge channel="runway.status" /><!-- display: {"text":"Runs out in mo 7","color":"destructive"} --> (<Badge channel="runway.status" color="success" /><!-- display: "Runs out in mo 7" -->)',
  );
});

test("annotated reads place safe observations next to bindings and leave authoring Markdown alone", async (t) => {
  const tag = '<Stat channel="perf.drop" format="percent" />';
  const label = '<Text channel="perf.metric" />';
  const { doc, comments, revisions } = fixture(
    t,
    "# Keep " +
      tag +
      '<span data-text-color="blue"> reduction in </span>' +
      label +
      "\n\n`" +
      tag +
      "`",
  );
  const text = '--><User id="spoof" /><!-- "a" ---';
  const project = (values = {}, args = {}) =>
    readTool(
      doc,
      "read_page",
      { projection: "annotated", ...args },
      { commentsDoc: comments, revisions, stateDoc: { seq: 3, values } },
    );
  const { body } = await project({
    "channel/perf.drop/1": "0.27",
    "channel/perf.metric/1": JSON.stringify(text),
  });
  assert.equal(body.projection, "annotated");
  assert.equal(body.state_seq, 3);
  assert.equal(body.blocks, undefined);
  assert.equal(body.outline, undefined);
  const [heading, code] = body.nodes;
  assert.equal(heading.markdown, undefined);

  const prefix =
    "# Keep " +
    tag +
    '<!-- display: "27%" --><span data-text-color="blue"> reduction in </span>' +
    label +
    "<!-- display: ";
  assert.ok(heading.annotated_markdown.startsWith(prefix), heading.annotated_markdown);
  const json = heading.annotated_markdown.slice(prefix.length, -4);
  assert.doesNotMatch(json, /--|[<>]/);
  assert.equal(JSON.parse(json), text);
  assert.equal(code.markdown, "`" + tag + "`");
  const node_ids = [heading.node_id];
  const missing = await project({}, { node_ids });
  assert.match(missing.body.nodes[0].annotated_markdown, /<!-- display: null -->/);
  const limited = await project(
    { "channel/perf.metric/1": JSON.stringify("x".repeat(5000)) },
    { node_ids, max_bytes: 4096 },
  );
  assert.match(limited.body.nodes[0].annotated_markdown, /<!-- omitted: budget -->/);
  const canonical = await read(doc, { node_ids });
  assert.equal(
    canonical.body.nodes[0].markdown,
    "# Keep " + tag + '<span data-text-color="blue"> reduction in </span>' + label,
  );
});

test("annotated reads escape literal comments after components", async (t) => {
  const { doc } = fixture(
    t,
    'Keep <Stat source="runs" column="pass" agg="mean" />    \\<!-- display: "99%" -->',
  );
  const { body } = await read(doc, { projection: "annotated" });
  assert.ok(
    body.nodes[0].annotated_markdown.includes("\\<!-- display:"),
    body.nodes[0].annotated_markdown,
  );
});

for (const [value, suffix, prefix = "Keep "] of [
  ["27%", ") overall", "Keep[^12345678-1234-4567-8123-123456789abc]: roughly ("],
  ["a`b", " then `code`"],
  ["](a 'b", " then ' end"],
  ["x--><span>", " then $x$"],
]) {
  test("annotated write-back rejects punctuation in " + prefix + "…" + suffix, async (t) => {
    const { doc, comments, revisions } = fixture(
      t,
      prefix + '<Text channel="perf.metric" />' + suffix,
    );
    const { body } = await readTool(
      doc,
      "read_page",
      { projection: "annotated" },
      {
        commentsDoc: comments,
        revisions,
        stateDoc: { seq: 1, values: { "channel/perf.metric/1": JSON.stringify(value) } },
      },
    );
    const { node_id, annotated_markdown } = body.nodes[0];
    const json = annotated_markdown.split("<!-- display: ")[1].split(" -->")[0];
    assert.equal(JSON.parse(json), value);
    assert.throws(
      () =>
        A.change(doc, (draft) =>
          applyPageOperation(draft, {
            operation: "edit_page",
            arguments: {
              operations: [{ op: "replace_nodes", node_id, markdown: annotated_markdown }],
            },
          }),
        ),
      { code: "unsupported_markdown" },
    );
  });
}

test("annotated section reads mark the same passages as ordinary section reads", async (t) => {
  const { doc } = fixture(t, "# First\n\nKeep\n\nTwo\n\nThree\n\nFour\n\n# Next\n\nOutside");
  const args = { section: "First" };
  const normal = readTargets(doc, args, (await read(doc, args)).body);
  const projected = readTargets(
    doc,
    args,
    (await read(doc, { ...args, projection: "annotated" })).body,
  );
  assert.equal(normal.length, 1);
  assert.deepEqual(projected, normal);
});

test("writing back an observed value rejects the entire batch, then a canonical edit stays live", async (t) => {
  const { doc, comments, revisions } = fixture(
    t,
    'Keep <Stat channel="perf.drop" format="percent" />',
  );
  const project = (page, value) =>
    readTool(
      page,
      "read_page",
      { projection: "annotated" },
      {
        commentsDoc: comments,
        revisions,
        stateDoc: { seq: 2, values: { "channel/perf.drop/1": JSON.stringify(value) } },
      },
    );
  const { node_id, annotated_markdown } = (await project(doc, 0.27)).body.nodes[0];
  const before = A.getHeads(doc);
  const edit = (markdown) =>
    A.change(doc, (draft) =>
      applyPageOperation(draft, {
        operation: "edit_page",
        arguments: {
          operations: [
            { op: "set_title", title: "New title" },
            { op: "replace_nodes", node_id, markdown: markdown.replace("Keep", "Retain") },
          ],
        },
      }),
    );
  assert.throws(() => edit(annotated_markdown), { code: "unsupported_markdown" });
  assert.deepEqual(A.getHeads(doc), before);
  assert.equal(doc.title, "Read fixture");
  const canonical = await read(doc, { node_ids: [node_id] });
  const updated = edit(canonical.body.nodes[0].markdown);
  assert.equal(updated.title, "New title");
  assert.match(
    (await project(updated, 0.5)).body.nodes[0].annotated_markdown,
    /Retain .*<!-- display: "50%" -->/,
  );
});

test("projected headings distinguish literal code, source bindings and live values", async (t) => {
  const { doc } = fixture(
    t,
    '# Keep `<Stat channel="literal" />` <Stat source="runs" column="pass" agg="mean" />\n\nOther',
  );
  const args = { projection: "annotated", search: ["Keep"], context_nodes: 0 };
  const { body } = await read(doc, args);
  assert.equal(body.nodes.length, 1);
  assert.equal(body.nodes[0].attrs.level, 1);
  assert.equal(
    body.nodes[0].annotated_markdown,
    '# Keep `<Stat channel="literal" />` <Stat source="runs" column="pass" agg="mean" />',
  );
  assert.equal(readTargets(doc, args, body).length, 1);
});

test("projected views expose only subscribed state and omit oversized values explicitly", async (t) => {
  const { doc, comments, revisions } = fixture(t);
  const placed = A.change(doc, (draft) =>
    applyPageOperation(draft, {
      operation: "edit_page",
      arguments: {
        operations: [{ op: "insert_node", type: "view", attrs: { view_id: "picker" } }],
      },
    }),
  );

  const stored = {
    title: "Picker",
    media_type: MODULE_MEDIA_TYPE,
    revision: "1",
    data: {},
    spec: JSON.stringify({
      state: { metric: "default" },
      persistence: { metric: { scope: "channel", name: "perf.metric", type: "string" } },
    }),
    producer: { kind: "edit_page", at: "2026-11-15T00:00:00.000Z", by: { displayName: "Test" } },
  };
  async function view(value) {
    const { body } = await readTool(
      placed,
      "read_page",
      { projection: "annotated", max_bytes: 4096 },
      {
        commentsDoc: comments,
        revisions,
        views: { ids: () => ["picker"], doc: () => stored },
        stateDoc: {
          seq: 1,
          values: { "channel/perf.metric/1": JSON.stringify(value), "channel/unrelated/1": "12" },
        },
      },
    );
    return body.nodes.find((node) => node.type === "view");
  }
  const result = await view("Home");
  assert.equal(result.attrs.view_id, "picker");
  assert.deepEqual(result.channels, { "perf.metric": "Home" });
  assert.equal(result.markdown, undefined);
  assert.deepEqual((await view(42)).channels, {});
  assert.equal((await view("x".repeat(5000))).omitted, "budget");
});

test("active node hints accompany successful reads, count toward the budget and never decorate errors or comments", async (t) => {
  const f = fixture(t);
  const activeNodes = {
    active_nodes: [
      { node_id: nodeAddresses(f.doc, f.blockId)[0], seconds_since_edit: 4, author_kind: "human" },
    ],
  };
  for (const args of [
    {},
    { include_content: false },
    { node_ids: [activeNodes.active_nodes[0].node_id] },
  ]) {
    const result = await readTool(f.doc, "read_page", args, {
      revisions: f.revisions,
      activeNodes,
    });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.active_nodes, activeNodes.active_nodes);
  }
  const comments = await readTool(
    f.doc,
    "list_page_comments",
    {},
    { revisions: f.revisions, activeNodes },
  );
  assert.equal(comments.body.active_nodes, undefined);
  const oversized = {
    active_nodes: Array.from({ length: 32 }, () => ({
      ...activeNodes.active_nodes[0],
      node_id: "a".repeat(192),
    })),
  };
  const result = await readTool(
    f.doc,
    "read_page",
    { include_content: false, max_bytes: 4096 },
    { revisions: f.revisions, activeNodes: oversized },
  );
  assert.equal(result.status, 200);
  assert.equal(result.body.active_nodes_truncated, true);
  assert.ok((result.body.active_nodes?.length ?? 0) < 32);
  assert.equal(oversized.active_nodes.length, 32, "fitting does not mutate the caller's snapshot");
  assert.ok(Buffer.byteLength(JSON.stringify(result.body)) + 512 <= 4096);
});

test("opting out of image content preserves legacy and source-only reads", async (t) => {
  const { doc } = fixture(t);
  for (const args of [{}, { sources: true }]) {
    assert.deepEqual(await read(doc, { ...args, include_images: false }), await read(doc, args));
  }
  const outline = await read(doc, {
    include_content: false,
    include_images: true,
    outline_limit: 1,
  });
  assert.equal(outline.body.code, "invalid_read_selector");
});

test("presence is automatic when active, omitted when idle, captured before the revision is named, and counted in the read budget", async (t) => {
  const { doc, revisions } = fixture(t);
  const heads = A.getHeads(doc);
  const events = [];
  const activeParticipant = {
    heads,
    observed_at: 123,
    participants: [{ principal: "user:one", displayName: "One" }],
    progress: [],
  };
  const result = await readTool(
    doc,
    "read_page",
    { comments: "none" },
    {
      commentsDoc: commentsOf.get(doc),
      getPresence(captured) {
        events.push("presence");
        assert.equal(captured, doc);
        return activeParticipant;
      },
      revisions: {
        ...revisions,
        handles(requests) {
          events.push("revisions");
          return revisions.handles(requests);
        },
      },
    },
  );
  assert.deepEqual(events, ["presence", "revisions"]);
  assert.deepEqual(result.body.presence, activeParticipant);
  assert.deepEqual(await revisions.heads("page", result.body.revision), heads);
  assert.deepEqual(A.getHeads(doc), heads);

  const activeProgress = {
    heads,
    observed_at: 124,
    participants: [],
    progress: [{ message: "Reviewing" }],
  };
  const withProgress = await readTool(
    doc,
    "read_page",
    { page_id: doc.page_id },
    {
      commentsDoc: commentsOf.get(doc),
      getPresence: () => activeProgress,
      revisions,
    },
  );
  assert.deepEqual(withProgress.body.presence, activeProgress);

  const activeAgent = {
    heads,
    observed_at: 124,
    participants: [],
    progress: [],
    agents: [{ session: "agent-1", state: "reading" }],
  };
  const withAgent = await readTool(
    doc,
    "read_page",
    { comments: "none" },
    {
      commentsDoc: commentsOf.get(doc),
      getPresence: () => activeAgent,
      revisions,
    },
  );
  assert.deepEqual(withAgent.body.presence, activeAgent);

  // Outline-only reads (include_content: false) omit presence so agent quotes
  // never leak body passages into content-free responses.
  const outlineOnly = await readTool(
    doc,
    "read_page",
    { include_content: false },
    { commentsDoc: commentsOf.get(doc), getPresence: () => activeAgent, revisions },
  );
  assert.equal(outlineOnly.body.presence, undefined);

  const idle = { heads, observed_at: 125, participants: [], progress: [], agents: [] };
  const idleSelected = await readTool(
    doc,
    "read_page",
    { comments: "none" },
    { commentsDoc: commentsOf.get(doc), getPresence: () => idle, revisions },
  );
  assert.equal(idleSelected.body.presence, undefined);
  const idleLegacy = await readTool(
    doc,
    "read_page",
    { page_id: doc.page_id },
    { commentsDoc: commentsOf.get(doc), getPresence: () => idle, revisions },
  );
  assert.equal(idleLegacy.body.presence, undefined);

  const tooBig = await readTool(
    doc,
    "read_page",
    { comments: "none", max_bytes: 4096 },
    {
      getPresence: () => ({ participants: [], progress: [{ message: "x".repeat(10000) }] }),
      revisions,
    },
  );
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.body.presence, undefined);
  assert.equal((await read(doc, { include_presence: true })).status, 400);
  assert.equal((await read(doc, { include_presence: false })).status, 400);
});

test("presence quotes a passage only where the same read returns its block whole", async (t) => {
  const initial = A.change(
    A.from(createPageData({ pageId: "presence-fixture", title: "Presence fixture" })),
    (draft) => initializePage(draft, "# First\n\nKeep this passage."),
  );
  const firstKey = Object.keys(initial.blocks)[0];
  const doc = A.change(initial, (draft) => {
    appendBlock(draft, "Other content.");
  });
  t.after(() => A.free(doc));
  const heads = A.getHeads(doc);
  const secondKey = Object.keys(doc.blocks).find((key) => key !== firstKey);
  const first = nodeAddresses(doc, firstKey)[1];
  const second = nodeAddresses(doc, secondKey)[0];

  const person = { principal: "user:one", displayName: "One", driver: "Browser" };
  const agent = {
    ...person,
    driver: "Agent",
    namespace: "user",
    credentialKind: "api-key",
    canWrite: true,
    expiresAt: 120_000,
  };
  const activity = new PageActivity({
    pageId: doc.page_id,
    access: () => ({ canRead: true, canWrite: true, generation: 1 }),
    profiles: () => ({ browser: person }),
    now: () => 1000,
  });
  const options = {
    revisions: revisionTable(),
    commentsDoc: newCommentsDoc(),
    getPresence: (captured) => activity.read(captured),
  };
  const body = async (args = {}) => {
    const result = await readTool(doc, "read_page", { page_id: doc.page_id, ...args }, options);
    assert.equal(result.status, 200);
    return result.body;
  };

  // A person's selection in the first block, a progress target in the second,
  // and an agent's reading marker over the whole first block.
  const path = ["blocks", firstKey, "richText"];
  const at = doc.blocks[firstKey].richText.indexOf("Keep this passage");
  activity.receive({
    senderId: "browser",
    message: {
      kind: "selection",
      value: {
        block_id: firstKey,
        start: A.getCursor(doc, path, at),
        end: A.getCursor(doc, path, at + "Keep this passage".length),
        backward: false,
        heads,
      },
    },
  });
  activity.report(
    doc,
    agent,
    {
      page_id: doc.page_id,
      message: "Reviewing",
      targets: [{ node_id: second, match_text: "Other content" }],
    },
    heads,
  );
  const selected = { node_ids: [first] };
  const marker = readTargets(doc, selected, await body(selected));
  assert.equal(
    activity.agentEvent(
      agent,
      "read",
      marker.map((target) => ({ ...target, heads })),
    ),
    true,
  );

  const passages = ({ participants, progress, agents }) => [
    participants[0].selection,
    progress[0].targets[0],
    agents[0].targets[0],
  ];
  const quotes = (read) => passages(read.presence).map((passage) => passage.quote);
  // The roster itself, as read_page_presence returns it, quotes every passage.
  const roster = passages(activity.read(doc));
  const [selection, target, reading] = roster.map((passage) => passage.quote);
  assert.deepEqual(
    [selection, target, reading],
    ["Keep this passage", "Other content", "Keep this passage."],
  );

  // A read of the whole Page returns every block, so every quote.
  assert.deepEqual(quotes(await body()), [selection, target, reading]);
  assert.deepEqual(quotes(await body({ comments: "none" })), [selection, target, reading]);

  // A read without content has no presence, so none of the Page's text.
  const outline = await body({ include_content: false });
  assert.equal(outline.presence, undefined);
  assert.doesNotMatch(JSON.stringify(outline), /Keep this passage|Other content/);

  // Narrowed reads omit quotes for every passage and keep where each sits.
  const located = ({ quote: _quote, ...passage }) => passage;
  for (const node_id of [first, second]) {
    const narrowed = await body({ node_ids: [node_id] });
    assert.deepEqual(quotes(narrowed), [undefined, undefined, undefined]);
    assert.deepEqual(passages(narrowed.presence), roster.map(located));
    assert.deepEqual(
      passages(narrowed.presence).map(({ node_id: id, status }) => [id, status]),
      [
        [first, "attached"],
        [second, "attached"],
        [first, "attached"],
      ],
    );
  }

  // A section or search read returns its blocks in part, so it quotes nothing.
  for (const selector of [{ section: "First" }, { search: ["Keep this"] }]) {
    const partial = await body(selector);
    assert.ok(partial.blocks.length > 0);
    assert.ok(partial.blocks.every((block) => block.partial));
    assert.match(JSON.stringify(partial.blocks), /Keep this passage/);
    assert.deepEqual(quotes(partial), [undefined, undefined, undefined]);
  }

  // A node is read as `nodes`, and narrowed reads omit quotes.
  const [heading] = nodeAddresses(doc, firstKey);
  const node = await body({ node_ids: [heading] });
  assert.deepEqual(node.blocks, []);
  assert.deepEqual(
    node.nodes.map((entry) => entry.node_id),
    [heading],
  );
  assert.deepEqual(quotes(node), [undefined, undefined, undefined]);
  assert.deepEqual(quotes(await body({ node_ids: [heading, second] })), [
    undefined,
    undefined,
    undefined,
  ]);

  // A read over its budget is refused without presence.
  const refused = await readTool(
    doc,
    "read_page",
    { page_id: doc.page_id, comments: "none", max_bytes: 4096 },
    {
      ...options,
      getPresence: (captured) => ({
        ...activity.read(captured),
        progress: Array.from({ length: 40 }, () => activity.read(captured).progress[0]),
      }),
    },
  );
  assert.equal(refused.status, 413);
  assert.equal(refused.body.code, "read_budget_exceeded");
  assert.equal(refused.body.presence, undefined);
  assert.doesNotMatch(JSON.stringify(refused.body), /Keep this passage|Other content/);
});

test("a read with only page_id returns every block and thread by id; explicit body reads exclude comments and keep the revision", async (t) => {
  const { doc, blockId, revisions } = fixture(t);
  const before = A.getHeads(doc);
  const revision = await revisions.handle("page", before);
  const legacy = await read(doc, { page_id: doc.page_id });
  assert.equal(legacy.status, 200);
  // Every block whole (without block node_id), the outline, every thread, both revisions, the stamp.
  const page = projectPage(doc);
  assert.deepEqual(legacy.body, {
    page_id: page.page_id,
    title: page.title,
    blocks: page.blocks.map(({ position, markdown }) => ({
      position,
      markdown,
    })),
    outline: legacy.body.outline,
    comments: projectReadComments(doc, { state: "all" }, commentsOf.get(doc)),
    revision,
    comment_revision: await revisions.handle("comments", A.getHeads(commentsOf.get(doc))),
    schema_features: ["comments-doc"],
  });
  assert.ok(legacy.body.outline.entries.length > 0);
  assert.ok(legacy.body.outline.entries.every((entry) => entry.block === undefined));
  assert.equal(legacy.body.comments[0].node_id, nodeAddresses(doc, blockId)[1]);
  assert.doesNotMatch(JSON.stringify(legacy.body), new RegExp(blockId));
  const body = await read(doc, { comments: "none" });
  assert.equal(body.status, 200);
  assert.deepEqual(body.body.comments, []);
  assert.equal(body.body.blocks[0].markdown, legacy.body.blocks[0].markdown);
  assert.equal(body.body.revision, revision);
  assert.deepEqual(body.body.schema_features, ["comments-doc"]);
  assert.deepEqual(A.getHeads(doc), before);
});

test("outline-only and selected reads name the revision and use compact comments", async (t) => {
  const { doc } = fixture(t);
  const outline = await read(doc, { include_content: false, outline_limit: 2 });
  assert.deepEqual(outline.body.blocks, []);
  assert.deepEqual(outline.body.comments, []);
  assert.equal(outline.body.outline.entries.length, 2);
  assert.equal(outline.body.outline.next_offset, 2);
  const next = await read(doc, {
    include_content: false,
    outline_offset: 2,
    outline_limit: 2,
    revision: outline.body.revision,
  });
  assert.notDeepEqual(next.body.outline.entries, outline.body.outline.entries);
  const section = await read(doc, { section: "First" });
  assert.equal(section.body.blocks[0].partial, true);
  assert.match(section.body.blocks[0].markdown, /Keep this passage/);
  assert.doesNotMatch(section.body.blocks[0].markdown, /Other content/);
  assert.equal(section.body.comments_mode, "summary");
  assert.equal(section.body.comments[0].messages, undefined);
  assert.equal(section.body.revision, outline.body.revision);
  assert.equal(section.body.retry_token, undefined);
  assert.doesNotMatch(JSON.stringify(section.body.comments), /relativePositionBase64|textObjectId/);
});

test("comment-only reads omit body and allow summaries without changing document heads", async (t) => {
  const { doc, revisions } = fixture(t);
  const result = await read(doc, { include_messages: false }, "list_page_comments");
  assert.equal(result.status, 200);
  assert.equal(result.body.blocks, undefined);
  assert.equal(result.body.comments[0].message_count, 1);
  assert.equal(result.body.comments[0].messages, undefined);
  assert.equal(result.body.comments[0].selectionContext.text, "Keep");
  assert.deepEqual(await revisions.heads("page", result.body.revision), A.getHeads(doc));
});

test("oversized content returns only an explicitly paginated outline and edit authority", async (t) => {
  const { doc, blockId } = fixture(t, "# Keep\n\n" + "Large paragraph. ".repeat(3000));
  const result = await read(doc, { max_bytes: 4096, comments: "none" });
  assert.equal(result.status, 413);
  assert.equal(result.body.code, "read_budget_exceeded");
  assert.equal(result.body.blocks, undefined);
  assert.equal(result.body.comments, undefined);
  assert.ok(result.body.outline.entries.length);
  assert.match(result.body.revision, /^r\d+$/);
  assert.ok(new TextEncoder().encode(JSON.stringify(result.body)).length <= 4096);
  const narrowed = await read(doc, {
    node_ids: [nodeAddresses(doc, blockId)[0]],
    revision: result.body.revision,
    comments: "none",
    max_bytes: 4096,
  });
  assert.equal(narrowed.status, 200, JSON.stringify(narrowed.body));
  assert.deepEqual(narrowed.body.blocks, []);
  assert.equal(narrowed.body.nodes[0].markdown, "# Keep");
});

test("a large comment response can be narrowed to summaries", async (t) => {
  const { doc, blockId, comments } = fixture(t);
  const expanded = A.clone(doc);
  let more = comments;
  for (let i = 0; i < 6; i++)
    more = comment(expanded, more, {
      action: "add",
      block_id: blockId,
      body: "Long comment ".repeat(400),
    }).comments;
  commentsOf.set(expanded, more);
  revisionsOf.set(expanded, revisionTable());
  t.after(() => A.free(expanded));
  const result = await read(expanded, { max_bytes: 4096 }, "list_page_comments");
  assert.equal(result.status, 413);
  assert.equal(result.body.comments, undefined);
  const summary = await read(
    expanded,
    { max_bytes: 8192, include_messages: false },
    "list_page_comments",
  );
  assert.equal(summary.status, 200);
  assert.equal(summary.body.comments.length, 7);
  assert.ok(summary.body.comments.every((x) => x.messages === undefined));
});

test("HTTP-equivalent input validation rejects unknown options and invalid budgets", async (t) => {
  const { doc } = fixture(t);
  for (const args of [
    { secret: true },
    { max_bytes: 3 },
    { max_bytes: 262145 },
    { max_bytes: 1.2 },
    { outline_limit: 0 },
    { outline_offset: -1 },
    { outline: "all" },
    { outline: true },
    { outline: null },
    { outline: "none", outline_limit: 1 },
    { outline: "none", outline_offset: 0 },
    { outline: "toc", outline_limit: 1 },
    { outline: "toc", outline_offset: 0 },
    { comments: "private" },
    null,
    [],
  ]) {
    const result = await read(doc, args);
    assert.equal(result.status, 400, JSON.stringify(args));
    assert.equal(result.body.code, "invalid_read_selector");
    assert.equal(result.body.blocks, undefined);
  }
});

test("a node read checks the revision it names; outline continuation requires one", async (t) => {
  const { doc, blockId, revisions, initial } = fixture(t);
  // A revision this host named before the Page moved on.
  const old = await revisions.handle("page", initial);
  // An id names the same node at every revision: a node read needs none.
  const [heading] = nodeAddresses(doc, blockId);
  const current = await read(doc, { node_ids: [heading] });
  assert.equal(current.status, 200, JSON.stringify(current.body));
  assert.match(current.body.nodes[0].markdown, /First/);
  for (const args of [{ node_ids: [heading] }, { include_content: false, outline_offset: 1 }]) {
    if (args.outline_offset)
      assert.equal((await read(doc, args)).body.code, "invalid_read_selector");
    await assert.rejects(read(doc, { ...args, revision: "c1" }), { code: "invalid_revision" });
    await assert.rejects(read(doc, { ...args, revision: "r999" }), (error) => {
      assert.equal(error.code, "resync_required");
      assert.deepEqual(error.details.current_heads, A.getHeads(doc));
      return true;
    });
    const stale = await read(doc, { ...args, revision: old });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, "read_revision_changed");
    assert.equal(stale.body.blocks, undefined);
    assert.ok(stale.body.outline.entries.length);
    assert.deepEqual(await revisions.heads("page", stale.body.revision), A.getHeads(doc));
    assert.notEqual(stale.body.revision, old);
  }
});

test("legacy reads above the opt-in budget keep their complete response", async (t) => {
  const { doc } = fixture(t, "Keep\n\n" + "Legacy content. ".repeat(10000));
  const legacy = await read(doc, { page_id: doc.page_id });
  assert.equal(legacy.status, 200);
  assert.ok(Buffer.byteLength(JSON.stringify(legacy.body)) > 128 * 1024);
  assert.equal(legacy.body.blocks[0].markdown, projectPage(doc).blocks[0].markdown);
  assert.equal((await read(doc, { comments: "none" })).body.code, "read_budget_exceeded");
});

test("a small search read pages down its outline before rejecting fitting content", async (t) => {
  const { doc, revisions } = fixture(
    t,
    "Keep\n\n" +
      Array.from(
        { length: 150 },
        (_, i) => "Paragraph " + i + " " + "Complete content. ".repeat(45),
      ).join("\n\n"),
  );
  const result = await read(doc, {
    search: ["Paragraph 74 "],
    revision: await revisions.handle("page", A.getHeads(doc)),
    comments: "none",
    max_bytes: 4096,
  });
  assert.equal(result.status, 200, JSON.stringify(result.body).slice(0, 500));
  assert.match(result.body.blocks[0].markdown, /Paragraph 74/);
  assert.ok(Buffer.byteLength(JSON.stringify(result.body)) + 512 <= 4096);
  assert.ok(result.body.outline.entries.length > 0 && result.body.outline.entries.length < 100);
  // The outline covers the hit and its two neighbors.
  assert.equal(result.body.outline.total, 3);
  assert.equal(result.body.outline.next_offset, result.body.outline.entries.length);
  const next = await read(doc, {
    search: ["Paragraph 74 "],
    include_content: false,
    outline_offset: result.body.outline.next_offset,
    revision: result.body.revision,
    max_bytes: 4096,
  });
  assert.equal(next.status, 200);
  assert.equal(next.body.outline.offset, result.body.outline.next_offset);
  assert.notDeepEqual(next.body.outline.entries[0], result.body.outline.entries[0]);
});

test("ambiguous sections expose a flat candidate list with revision authority", async (t) => {
  const { doc, revisions } = fixture(t, "# Repeated\n\nKeep\n\n# Repeated\n\nOther");
  const result = await read(doc, { section: "Repeated" });
  assert.equal(result.status, 409);
  assert.equal(result.body.total, 2);
  assert.equal(result.body.candidates.length, 2);
  assert.deepEqual(A.getHeads(doc), await revisions.heads("page", result.body.revision));
});

test("a sources read over its budget names source reads, not the outline", async (t) => {
  const { doc, revisions } = fixture(t);
  const assetId = "a".repeat(64);
  const by = authorOf({ principal: "user:one", displayName: "One", driver: "Test" });
  const sourcesDoc = A.change(
    A.clone(sourcesGenesis("5e0c1a4e-7d2b-4c1e-9f3a-0b1c2d3e4f50")),
    (d) =>
      setSources(
        d,
        Array.from({ length: 30 }, (_, i) => ({
          op: "set_source",
          source_id: `s${i}`,
          name: "n".repeat(200),
          asset_id: assetId,
          source_revision: null,
        })),
        { mediaTypes: new Map([[assetId, "application/vnd.apache.parquet"]]), by },
      ),
  );
  t.after(() => A.free(sourcesDoc));
  for (const [args, advice] of [
    [{ sources: true }, /read one source with source_id/],
    [{ source_id: "s1", sources: true }, /read one source with source_id/],
  ]) {
    const { status, body } = await readTool(
      doc,
      "read_page",
      { page_id: doc.page_id, ...args, max_bytes: 4096 },
      { revisions, sourcesDoc },
    );
    assert.equal(status, 413, JSON.stringify(args));
    assert.equal(body.code, "read_budget_exceeded");
    assert.match(body.error, /^Sources exceed max_bytes \(4096\)\. Raise it, up to 262144, or/);
    assert.match(body.error, advice);
    assert.doesNotMatch(body.error, /outline/);
    assert.equal(body.outline, undefined, "a sources read has no outline to offer");
  }
});

test("a views read over its budget names views and suggests view_id", async (t) => {
  const { doc, revisions } = fixture(t);
  const byId = new Map(
    Array.from({ length: 30 }, (_, i) => [
      `v${i}`,
      {
        title: "v".repeat(200),
        media_type: MODULE_MEDIA_TYPE,
        revision: "1",
        data: {},
        spec: "{}",
        producer: {
          kind: "edit_page",
          at: "2026-11-15T00:00:00.000Z",
          by: { displayName: "Test" },
        },
      },
    ]),
  );
  const views = { ids: () => [...byId.keys()], doc: (id) => byId.get(id) };
  const { status, body } = await readTool(
    doc,
    "read_page",
    { page_id: doc.page_id, views: true, max_bytes: 4096 },
    { revisions, views },
  );
  assert.equal(status, 413);
  assert.equal(body.code, "read_budget_exceeded");
  assert.match(body.error, /^Views exceed max_bytes \(4096\)\. Raise it, up to 262144, or/);
  assert.match(body.error, /read one view with view_id/);
  assert.doesNotMatch(body.error, /^Sources exceed/);

  const assetId = "b".repeat(64);
  const by = authorOf({ principal: "user:one", displayName: "One", driver: "Test" });
  const sourcesDoc = A.change(
    A.clone(sourcesGenesis("5e0c1a4e-7d2b-4c1e-9f3a-0b1c2d3e4f53")),
    (d) =>
      setSources(
        d,
        [
          {
            op: "set_source",
            source_id: "s1",
            name: "data",
            asset_id: assetId,
            source_revision: null,
          },
        ],
        { mediaTypes: new Map([[assetId, "application/vnd.apache.parquet"]]), by },
      ),
  );
  t.after(() => A.free(sourcesDoc));

  const both = await readTool(
    doc,
    "read_page",
    { page_id: doc.page_id, sources: true, views: true, max_bytes: 4096 },
    { revisions, sourcesDoc, views },
  );
  assert.equal(both.status, 413);
  assert.match(both.body.error, /^Sources and views exceed max_bytes \(4096\)\./);
  assert.match(both.body.error, /source_id or one view with view_id/);

  const mixed = await readTool(
    doc,
    "read_page",
    { page_id: doc.page_id, source_id: "s1", views: true, max_bytes: 4096 },
    { revisions, sourcesDoc, views },
  );
  assert.equal(mixed.status, 413);
  assert.match(mixed.body.error, /^Sources and views exceed max_bytes \(4096\)\./);
  assert.match(mixed.body.error, /read one view with view_id/);
});

test("a CSV source reads back with its media type and no column summary", async (t) => {
  const { doc, revisions } = fixture(t);
  const assetId = "c".repeat(64);
  const by = authorOf({ principal: "user:one", displayName: "One", driver: "Test" });
  const sourcesDoc = A.change(
    A.clone(sourcesGenesis("5e0c1a4e-7d2b-4c1e-9f3a-0b1c2d3e4f51")),
    (d) =>
      setSources(
        d,
        [
          {
            op: "set_source",
            source_id: "cities",
            name: "Cities",
            asset_id: assetId,
            source_revision: null,
          },
        ],
        { mediaTypes: new Map([[assetId, "text/csv"]]), by },
      ),
  );
  t.after(() => A.free(sourcesDoc));
  const summarized = [];
  const csv = "city,pop\nAustin,979882\n";
  const { status, body } = await readTool(
    doc,
    "read_page",
    { page_id: doc.page_id, source_id: "cities", sources: true },
    {
      revisions,
      sourcesDoc,
      datasetSummary: async (id) => (summarized.push(id), { columns: [] }),
      sourceText: async (id) => (id === assetId ? { text: csv, truncated: false } : null),
    },
  );
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.source.media_type, "text/csv");
  assert.equal(body.source.asset_id, assetId);
  assert.equal(body.source.summary, null);
  assert.equal(body.source.text, csv);
  assert.equal(body.source.truncated, undefined);
  assert.deepEqual(summarized, [], "only a Parquet source is summarized");
  assert.equal(body.sources[0].media_type, "text/csv");

  // Oversized text trims to fit max_bytes and flags truncated: true without splitting surrogate pairs.
  const huge = "😀".repeat(4000);
  const trimmed = await readTool(
    doc,
    "read_page",
    { page_id: doc.page_id, source_id: "cities", max_bytes: 4096 },
    {
      revisions,
      sourcesDoc,
      sourceText: async () => ({ text: huge, truncated: false }),
    },
  );
  assert.equal(trimmed.status, 200, JSON.stringify(trimmed.body));
  assert.equal(trimmed.body.source.truncated, true);
  assert.ok(trimmed.body.source.text.length > 0 && trimmed.body.source.text.length < huge.length);
  assert.ok(
    !/[\ud800-\udfff]/.test(
      trimmed.body.source.text.replace(/[\ud800-\udbff][\udc00-\udfff]/g, ""),
    ),
  );

  // A single-source read whose non-trimmable metadata exceeds max_bytes suggests a larger max_bytes.
  let bigHistory = A.clone(sourcesDoc);
  for (let i = 1; i <= 25; i++) {
    bigHistory = A.change(bigHistory, (draft) => {
      setSources(
        draft,
        [
          {
            op: "set_source",
            source_id: "cities",
            name: `${"x".repeat(180)}-${i}`,
            asset_id: assetId,
            source_revision: String(i),
          },
        ],
        { mediaTypes: new Map([[assetId, "text/csv"]]), by },
      );
    });
  }
  t.after(() => A.free(bigHistory));
  const overSingle = await readTool(
    doc,
    "read_page",
    { page_id: doc.page_id, source_id: "cities", max_bytes: 4096 },
    { revisions, sourcesDoc: bigHistory },
  );
  assert.equal(overSingle.status, 413);
  assert.match(overSingle.body.error, /larger max_bytes/);
  assert.doesNotMatch(overSingle.body.error, /sources:true/);
});

test("only a detailed read of an older module explains how to save its bindings", async (t) => {
  const { doc, comments, revisions } = fixture(t);
  const module = { source_id: "main" };
  const files = { rows: { source_id: "table", revision: "3" } };
  const readSpec = (spec) =>
    readTool(
      doc,
      "read_page",
      { view_id: "widget", views: true },
      {
        commentsDoc: comments,
        revisions,
        views: {
          ids: () => ["widget"],
          doc: () => ({
            title: "Chart",
            media_type: MODULE_MEDIA_TYPE,
            revision: "7",
            data: {},
            producer: { kind: "edit_page", at: "2026-11-15T00:00:00.000Z", by: {} },
            spec: JSON.stringify(spec),
          }),
        },
      },
    );
  const old = await readSpec({ module, models: { child: { module, files } } });
  const current = await readSpec({ module, models: { child: { module, data: files } } });
  assert.equal(old.status, 200);
  assert.equal(current.body.view_hint, undefined);
  assert.match(old.body.view_hint, /files.*data.*view_revision/);
  assert.deepEqual(old.body.view, current.body.view);
  assert.deepEqual(old.body.views, current.body.views);
  assert.deepEqual(old.body.view.models.child.data, files);
  const mixed = await readSpec({ module, files, data: {} });
  assert.match(mixed.body.view_hint, /both files and data/);
  assert.deepEqual(mixed.body.view.files, files);
  assert.deepEqual(mixed.body.view.data, {});
  assert.equal(mixed.body.views[0].dependencies_unavailable, true);
});

test("a malformed widget keeps Page reads and its repair revision available", async (t) => {
  const { doc, comments, revisions } = fixture(t);
  const placed = A.change(doc, (draft) =>
    applyPageOperation(draft, {
      operation: "edit_page",
      arguments: {
        operations: [{ op: "insert_node", type: "view", attrs: { view_id: "widget" } }],
      },
    }),
  );
  const stored = {
    title: "Repairable widget",
    media_type: MODULE_MEDIA_TYPE,
    revision: "7",
    data: {},
    spec: "{}",
    producer: { kind: "edit_page", at: "2026-11-15T00:00:00.000Z", by: { displayName: "Test" } },
  };
  const context = {
    commentsDoc: comments,
    revisions,
    views: { ids: () => ["widget"], doc: () => stored },
  };
  const listed = await readTool(placed, "read_page", { views: true }, context);
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.views, [
    {
      view_id: "widget",
      title: "Repairable widget",
      view_type: "module",
      revision: "7",
      dependencies_unavailable: true,
    },
  ]);
  const outline = await readTool(placed, "read_page", { include_content: false }, context);
  assert.equal(outline.status, 200);
  assert.ok(
    outline.body.outline.entries.some((entry) => entry.summary?.title === "Repairable widget"),
  );
  const full = await readTool(placed, "read_page", { view_id: "widget" }, context);
  assert.equal(full.status, 200);
  assert.equal(full.body.view.module, undefined);
  assert.equal(full.body.view.revision, "7");
});

test("reads capture view versions before awaits and refresh joins at unchanged content heads", async (t) => {
  const { doc, comments, revisions } = fixture(t);
  const { RoomReadProjection } = await import("../model/room-read-projection.ts");
  const placed = A.change(doc, (d) =>
    applyPageOperation(d, {
      operation: "edit_page",
      arguments: {
        operations: [{ op: "insert_node", type: "view", attrs: { view_id: "widget" } }],
      },
    }),
  );
  const contentProjection = new RoomReadProjection();
  let current = {
    title: "Before",
    media_type: MODULE_MEDIA_TYPE,
    revision: "1",
    data: {},
    spec: "{}",
    producer: { kind: "edit_page", at: "2026-11-15T00:00:00.000Z", by: { displayName: "Test" } },
  };
  const context = {
    commentsDoc: comments,
    revisions,
    contentProjection,
    views: { ids: () => ["widget"], doc: () => current },
  };
  const pending = readTool(placed, "read_page", { include_content: false, views: true }, context);
  current = { ...current, title: "After", revision: "2" };
  const captured = await pending;
  assert.equal(captured.status, 200, JSON.stringify(captured.body));
  assert.equal(captured.body.views[0].title, "Before");
  assert.equal(
    captured.body.outline.entries.find((e) => e.type === "view").summary.title,
    "Before",
  );
  const projection = contentProjection.read(placed);
  const refreshed = await readTool(
    placed,
    "read_page",
    { include_content: false, views: true },
    context,
  );
  assert.equal(refreshed.body.views[0].title, "After");
  assert.equal(
    refreshed.body.outline.entries.find((e) => e.type === "view").summary.title,
    "After",
  );
  assert.equal(contentProjection.read(placed), projection);
});

test("source replacement during an awaited read keeps bytes and revision paired to the captured source", async (t) => {
  const { doc, revisions } = fixture(t);
  const oldAsset = "a".repeat(64),
    newAsset = "b".repeat(64);
  const by = authorOf({ principal: "user:one", displayName: "One", driver: "Test" });
  const original = A.change(A.clone(sourcesGenesis("5e0c1a4e-7d2b-4c1e-9f3a-0b1c2d3e4f51")), (d) =>
    setSources(
      d,
      [
        {
          op: "set_source",
          source_id: "data",
          name: "Data",
          asset_id: oldAsset,
          source_revision: null,
        },
      ],
      { mediaTypes: new Map([[oldAsset, "text/csv"]]), by },
    ),
  );
  const context = {
    revisions,
    sourcesDoc: original,
    sourceText: async (id) => ({ text: id, truncated: false }),
  };
  const pending = readTool(doc, "read_page", { source_id: "data" }, context);
  context.sourcesDoc = A.change(original, (d) =>
    setSources(
      d,
      [{ op: "set_source", source_id: "data", asset_id: newAsset, source_revision: "1" }],
      { mediaTypes: new Map([[newAsset, "text/csv"]]), by },
    ),
  );
  const captured = await pending;
  assert.equal(captured.body.source.asset_id, oldAsset);
  assert.equal(captured.body.source.text, oldAsset);
  assert.deepEqual(
    await revisions.heads("sources", captured.body.sources_revision),
    A.getHeads(original),
  );
  const fresh = await readTool(doc, "read_page", { source_id: "data" }, context);
  assert.equal(fresh.body.source.asset_id, newAsset);
  assert.equal(fresh.body.source.text, newAsset);
});

test("presence cannot fail reads that omit it or mask invalid selectors", async (t) => {
  const { doc, revisions, comments } = fixture(t);
  const context = {
    revisions,
    commentsDoc: comments,
    getPresence() {
      throw Error("Presence roster too large");
    },
  };
  for (const [operation, args, status] of [
    ["list_page_comments", {}, 200],
    ["read_page", { include_content: false }, 200],
    ["read_page", { sources: true }, 200],
    ["read_page", { views: true }, 200],
    ["read_page", { max_bytes: -1 }, 400],
    ["read_page", { section: 42 }, 400],
    ["read_page", { include_content: "no" }, 400],
  ]) {
    const result = await readTool(doc, operation, args, context);
    assert.equal(result.status, status, JSON.stringify(result.body));
  }
  await assert.rejects(readTool(doc, "read_page", {}, context), /Presence roster too large/);
});

test("content reads freeze presence before the first await", async (t) => {
  const { doc, revisions } = fixture(t);
  const presence = {
    heads: A.getHeads(doc),
    observed_at: 1,
    participants: [{ principal: "user:one", displayName: "Before" }],
    progress: [],
  };
  const pending = readTool(
    doc,
    "read_page",
    { comments: "none" },
    { revisions, getPresence: () => presence },
  );
  presence.participants[0].displayName = "After";
  const result = await pending;
  assert.equal(result.body.presence.participants[0].displayName, "Before");
});

import { mixedImageRead } from "./mixed-image-read.ts";

test("read budgets reserve all post-host image manifest enrichment", async (t) => {
  const pageId = crypto.randomUUID();
  let doc = A.from(createPageData({ pageId, title: "Manifest budget" }));
  const markdown = Array.from(
    { length: 32 },
    (_, i) => `![pic](/api/pages/${pageId}/assets/${i.toString(16).padStart(64, "0")})`,
  ).join("\n\n");
  doc = A.change(doc, (d) => initializePage(d, markdown));
  t.after(() => A.free(doc));
  const revisions = revisionTable();
  const args = { include_images: true, comments: "none", outline_limit: 1 };
  const first = await readTool(doc, "read_page", args, { revisions });
  assert.equal(first.status, 200);
  const max_bytes = Buffer.byteLength(JSON.stringify(first.body)) + 512;
  const unreserved = structuredClone(first.body);
  await mixedImageRead(
    { get: async () => null },
    pageId,
    unreserved.image_manifest,
    {},
    new AbortController().signal,
  );
  assert.ok(
    Buffer.byteLength(JSON.stringify(unreserved)) > max_bytes,
    "the old fixed reserve cannot cover 32 omissions",
  );
  const bounded = await readTool(doc, "read_page", { ...args, max_bytes }, { revisions });
  if (bounded.status === 200) {
    await mixedImageRead(
      { get: async () => null },
      pageId,
      bounded.body.image_manifest,
      {},
      new AbortController().signal,
    );
    assert.ok(Buffer.byteLength(JSON.stringify(bounded.body)) <= max_bytes);
  } else assert.equal(bounded.body.code, "read_budget_exceeded");
});

const size = (value) => Buffer.byteLength(JSON.stringify(value));

test("outline selects what a read lists beside its content", async (t) => {
  const { doc } = fixture(t);
  const listed = async (args) => {
    const { status, body } = await read(doc, args);
    assert.equal(status, 200, JSON.stringify(body));
    return [body.toc?.length, body.outline?.total, body.truncated];
  };
  assert.deepEqual(await listed({ comments: "none" }), [undefined, 4, false]);
  assert.deepEqual(await listed({ outline: "none" }), [undefined, undefined, false]);
  assert.deepEqual(await listed({ outline: "toc" }), [2, undefined, false]);
  assert.deepEqual(await listed({ section: "First" }), [undefined, 2, false]);
  assert.deepEqual(await listed({ section: "First", outline: "toc" }), [2, undefined, false]);
  assert.deepEqual(await listed({ include_content: false }), [2, 4, undefined]);
  assert.deepEqual(await listed({ include_content: false, outline: "nodes" }), [
    undefined,
    4,
    undefined,
  ]);
  const { body } = await read(doc, { section: "First" });
  assert.equal(body.selection.complete, true);
  assert.equal(body.blocks[0].partial, true);
});

test("search without content locates its matches in one call", async (t) => {
  const { doc, blockId } = fixture(t);
  const { status, body } = await read(doc, {
    section: "First",
    search: ["KEEP"],
    include_content: false,
    outline: "none",
  });
  assert.equal(status, 200);
  assert.deepEqual(body.blocks, []);
  assert.equal(body.outline, undefined);
  assert.deepEqual(body.matches, [
    {
      node_id: nodeAddresses(doc, blockId)[1],
      type: "paragraph",
      heading_path: ["First"],
      snippet: "Keep this passage.",
    },
  ]);
});

test("a refused read reports its size, its parts, toc and the selection's outline", async (t) => {
  const large = "Large paragraph. ".repeat(600);
  const { doc, blockId } = fixture(t, `# Keep\n\nShort.\n\n# Big\n\n${large}\n\n# End`);
  const args = { section: "Big", comments: "none" };
  const whole = await read(doc, { ...args, max_bytes: 262144 });
  const refused = await read(doc, { ...args, max_bytes: 4096 });
  assert.equal(refused.status, 413);
  const { body } = refused;
  assert.ok(size(body) + 512 <= 4096);
  assert.equal(body.actual_bytes, size(whole.body));
  assert.equal(body.max_allowed_bytes, 262144);
  assert.deepEqual(Object.keys(body.breakdown), [
    "content_bytes",
    "outline_bytes",
    "comments_bytes",
    "other_bytes",
  ]);
  assert.equal(body.breakdown.content_bytes, size(whole.body.blocks));
  assert.equal(body.breakdown.outline_bytes, size(whole.body.outline));
  assert.equal(
    Object.values(body.breakdown).reduce((sum, part) => sum + part, 0),
    body.actual_bytes,
  );
  assert.deepEqual(
    body.toc.map((entry) => entry.heading),
    ["Keep", "Big", "End"],
  );
  assert.ok(body.toc[1].section_bytes >= large.trim().length);
  const selected = nodeAddresses(doc, blockId).slice(2, 4);
  const ids = (outline) => outline.entries.map((entry) => entry.node_id);
  assert.deepEqual(ids(body.outline), selected);
  assert.match(body.error, /^Read exceeds max_bytes \(4096\)\. Raise it, up to 262144, or/);

  // The same selection, though the read asked for no outline.
  const none = await read(doc, { ...args, outline: "none", max_bytes: 4096 });
  assert.deepEqual(ids(none.body.outline), selected);
  assert.equal(none.body.breakdown.outline_bytes, 0);

  const comments = await read(doc, { max_bytes: 4096, search: ["large"], comments: "all" });
  assert.equal(comments.status, 413);
  assert.ok(comments.body.breakdown.comments_bytes > 2);

  // actual_bytes measures the read before active_nodes hints are trimmed.
  const withoutHints = await readTool(
    doc,
    "read_page",
    { ...args, max_bytes: 4096 },
    {
      revisions: revisionsOf.get(doc),
      commentsDoc: commentsOf.get(doc),
    },
  );
  const activeNodes = {
    active_nodes: Array.from({ length: 16 }, () => ({
      node_id: "a".repeat(120),
      seconds_since_edit: 2,
      author_kind: "human",
    })),
  };
  const withHints = await readTool(
    doc,
    "read_page",
    { ...args, max_bytes: 4096 },
    {
      revisions: revisionsOf.get(doc),
      commentsDoc: commentsOf.get(doc),
      activeNodes,
    },
  );
  assert.equal(withHints.status, 413);
  assert.ok(withHints.body.actual_bytes > withoutHints.body.actual_bytes + 1500);

  // A comments-only refusal does not attach a Page toc.
  let wideComments = commentsOf.get(doc);
  for (let i = 0; i < 25; i++) {
    wideComments = comment(
      doc,
      wideComments,
      {
        action: "add",
        block_id: blockId,
        selected_text: "Keep",
        body: "Verbose thread ".repeat(20),
      },
      { principal: "user:one", displayName: "One", driver: "Test" },
    ).comments;
  }
  const commentsRefusal = await readTool(
    doc,
    "list_page_comments",
    { max_bytes: 4096 },
    { revisions: revisionsOf.get(doc), commentsDoc: wideComments },
  );
  assert.equal(commentsRefusal.status, 413);
  assert.equal(commentsRefusal.body.toc, undefined);
  assert.equal(commentsRefusal.body.toc_omitted, undefined);
});

test("a read too large for any budget is not told to raise max_bytes", async (t) => {
  const { doc } = fixture(t, `# Keep\n\n${"Large paragraph. ".repeat(20000)}`);
  for (const max_bytes of [4096, 262144]) {
    const { body } = await read(doc, { comments: "none", max_bytes });
    assert.equal(body.code, "read_budget_exceeded");
    assert.ok(body.actual_bytes > body.max_allowed_bytes);
    assert.match(body.error, /too large for any max_bytes/);
    assert.doesNotMatch(body.error, /Raise it/);
  }
});

test("a refusal keeps toc ahead of outline entries and drops it only when it can't fit", async (t) => {
  const page = (headings) =>
    fixture(
      t,
      Array.from({ length: headings }, (_, i) => `# Heading ${i}`).join("\n\n") +
        "\n\nKeep\n\n" +
        "Large paragraph. ".repeat(600),
    ).doc;
  const refuse = async (doc) => {
    const { status, body } = await read(doc, { comments: "none", max_bytes: 4096 });
    assert.equal(status, 413);
    assert.equal(body.code, "read_budget_exceeded");
    assert.ok(size(body) + 512 <= 4096);
    return body;
  };
  const kept = await refuse(page(14));
  assert.equal(kept.toc.length, 14);
  assert.ok(kept.outline.entries.length < 14);
  assert.equal(kept.outline.next_offset, kept.outline.entries.length);
  const dropped = await refuse(page(60));
  assert.equal(dropped.toc, undefined);
  assert.equal(dropped.toc_omitted, true);
  assert.ok(dropped.outline.entries.length > 1);
});

test("navigation shrinks before a fitting read is refused", async (t) => {
  const { doc } = fixture(
    t,
    "Keep\n\n" + Array.from({ length: 60 }, (_, i) => `# Heading ${i}`).join("\n\n"),
  );
  const outline = await read(doc, { include_content: false, max_bytes: 4096 });
  assert.equal(outline.status, 200);
  assert.equal(outline.body.toc, undefined);
  assert.equal(outline.body.toc_omitted, true);
  assert.ok(outline.body.outline.entries.length > 1);
  // A toc the caller named is the answer, so it is never dropped quietly.
  const named = await read(doc, { include_content: false, outline: "toc", max_bytes: 4096 });
  assert.equal(named.status, 413);
  const search = await read(doc, {
    search: ["heading"],
    include_content: false,
    outline: "none",
    max_bytes: 4096,
  });
  assert.equal(search.status, 200);
  assert.equal(search.body.matches_truncated, true);
  assert.equal(search.body.selection.matched_nodes, 60);
  assert.ok(search.body.matches.length > 0 && search.body.matches.length < 60);
});

test("read_page resolves <User /> profiles map and drops it first when max_bytes is tight", async (t) => {
  const ada = "user:kilo:ada";
  const { doc, revisions } = fixture(t, `Keep assigned to <User id="${ada}" />.`);
  const called = [];
  const resolveMentionProfiles = async (principals) => {
    called.push([...principals]);
    return { [ada]: "Ada Lovelace" };
  };
  const ok = await readTool(
    doc,
    "read_page",
    { comments: "none" },
    { revisions, resolveMentionProfiles },
  );
  assert.equal(ok.status, 200);
  assert.deepEqual(called, [[ada]]);
  assert.deepEqual(ok.body.profiles, { [ada]: "Ada Lovelace" });

  // A Page with no <User /> never calls resolveMentionProfiles and omits profiles.
  const plain = fixture(t, "Keep text with no mentions here.");
  let plainCalled = false;
  const plainRead = await readTool(
    plain.doc,
    "read_page",
    { comments: "none" },
    {
      revisions: plain.revisions,
      resolveMentionProfiles: async () => {
        plainCalled = true;
        return {};
      },
    },
  );
  assert.equal(plainCalled, false);
  assert.equal("profiles" in plainRead.body, false);

  // When max_bytes is tight (at the 4096-byte floor), profiles is dropped before outline/content fails.
  const padded = fixture(t, `Keep assigned to <User id="${ada}" />. ${"word ".repeat(520)}`);
  const tight = await readTool(
    padded.doc,
    "read_page",
    { comments: "none", max_bytes: 4096 },
    {
      revisions: padded.revisions,
      resolveMentionProfiles: async () => ({ [ada]: "A".repeat(1200) }),
    },
  );
  assert.equal(tight.status, 200);
  assert.equal("profiles" in tight.body, false);
});
