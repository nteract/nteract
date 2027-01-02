import assert from "node:assert/strict";
import { after, test } from "node:test";
import { JSDOM } from "jsdom";
import { BehaviorSubject } from "rxjs";

// Wordgard mounts real DOM and registers a custom element: give it one jsdom window.
const dom = new JSDOM("<!doctype html><body></body>", {
  url: "https://pages.test/p/page-a",
  pretendToBeVisual: true,
});
for (const name of [
  "window",
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "Text",
  "Range",
  "Selection",
  "DocumentFragment",
  "ShadowRoot",
  "DOMParser",
  "MutationObserver",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "customElements",
  "Event",
  "CustomEvent",
  "KeyboardEvent",
  "InputEvent",
  "FocusEvent",
  "MouseEvent",
])
  globalThis[name] ??= dom.window[name];
const emptyRect = () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0 });
globalThis.DOMRect ??= class DOMRect {
  constructor(x = 0, y = 0, width = 0, height = 0) {
    this.x = x;
    this.y = y;
    this.width = width;
    this.height = height;
    this.left = x;
    this.top = y;
    this.right = x + width;
    this.bottom = y + height;
  }
};
dom.window.Range.prototype.getClientRects = () => [];
dom.window.Range.prototype.getBoundingClientRect = emptyRect;
dom.window.document.elementFromPoint = () => null;
after(() => dom.window.close());

const { Leaf, Plot, parse } = await import("wordgard/doc");
const { Wordgard } = await import("wordgard/editor");
const { GardSelection, GardState } = await import("wordgard/state");
const { validComponent } = await import("../model/component-catalog.ts");
const { InlineComponent, formatComponentParam } = await import("../model/component-nodes.ts");
const { agentPictureKey } = await import("../shared/agent-avatars.ts");
const { channelStateKey } = await import("../shared/view-state.ts");
const { componentShapeClipboardText, fillCopiedComponentHTML, serializeComponentSliceText } =
  await import("./component-clipboard.ts");
const { createPageMentionContext } = await import("./mention-context.ts");
const { SourceUnavailable } = await import("./page-source-store.ts");
const { ProfileClient } = await import("./profile-client.ts");
const { wordgardComponents } = await import("./wordgard-components.ts");
const { wordgardMentionComponents } = await import("./wordgard-mentions.ts");
const {
  Blockquote,
  Cell,
  LineBreak,
  PagesDataframe,
  Paragraph,
  Table,
  TableRow,
  elements,
  pastedCommentHTML,
  pastedPageHTML,
  schema,
} = await import("./wordgard-model.ts");
const { markCopiedHTML, COPY_ATTR } = await import("./copy-registry.ts");
const { PARQUET_MEDIA_TYPE } = await import("../shared/dataset-assets.ts");
const { pageNodes } = await import("./wordgard-page-config.ts");

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

const leaf = (attrs) => {
  const component = validComponent(attrs);
  assert.ok(component, JSON.stringify(attrs));
  return InlineComponent.of(formatComponentParam(component));
};

const withDom = (fn) => Promise.resolve().then(() => fn(dom));

function createEditor(doc, extraConfig = [], { editable = true } = {}) {
  const state = GardState.create({
    doc,
    config: [
      ...pageNodes(),
      GardState.schemaElement.of(elements),
      GardState.readOnly.of(!editable),
      Wordgard.editable.of(editable),
      Wordgard.clipboardInputHTMLFilter.of((html) => pastedPageHTML(html, "page-a")),
      ...extraConfig,
    ],
  });
  const editor = new Wordgard({ state, parent: document.body });
  editor.flush();
  return editor;
}

function triggerClipboard(editor, type = "copy", initial = {}) {
  const store = new Map(Object.entries(initial));
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      setData(mime, value) {
        store.set(mime, value);
      },
      getData(mime) {
        return store.get(mime) ?? "";
      },
    },
  });
  editor.contentDOM.dispatchEvent(event);
  return {
    prevented: event.defaultPrevented,
    plain: store.get("text/plain") ?? "",
    html: store.get("text/html") ?? "",
  };
}

function selectAllText(editor) {
  // Inside the first paragraph (positions 1 .. length - 1).
  const first = editor.state.doc.content[0];
  editor.dispatch({
    selection: GardSelection.range(1, 1 + first.contentLength),
  });
  editor.flush();
}

test("copying channel Stat and Text emits drawn values in text/plain and text/html, follows updates, and uses – when unavailable", () =>
  withDom(async () => {
    const stateDoc$ = new BehaviorSubject({
      values: {
        [channelStateKey("dec31.confetti.total")]: JSON.stringify(111),
        [channelStateKey("dec31.confetti.status")]: JSON.stringify("past 100 and still flying"),
      },
    });
    const doc = schema.doc([
      Paragraph.create([
        Leaf.text("The button above has fired "),
        leaf({ name: "Stat", channel: "dec31.confetti.total" }),
        Leaf.text(" times ("),
        leaf({ name: "Text", channel: "dec31.confetti.status" }),
        Leaf.text(")"),
      ]),
    ]);
    const editor = createEditor(doc, [wordgardComponents({ stateDoc$, eager: true })]);
    try {
      selectAllText(editor);
      const first = triggerClipboard(editor, "copy");
      assert.equal(first.prevented, true);
      assert.equal(first.plain, "The button above has fired 111 times (past 100 and still flying)");
      const parsed = new DOMParser().parseFromString(first.html, "text/html");
      const spans = [...parsed.body.querySelectorAll("span[data-pages-component]")];
      assert.equal(spans.length, 2);
      assert.equal(spans[0].textContent, "111");
      assert.equal(spans[1].textContent, "past 100 and still flying");
      assert.ok(spans[0].getAttribute("data-pages-component")?.includes("dec31.confetti.total"));
      assert.ok(spans[1].getAttribute("data-pages-component")?.includes("dec31.confetti.status"));

      // Live channel updates and HTML-special characters are escaped in text/html.
      stateDoc$.next({
        values: {
          [channelStateKey("dec31.confetti.total")]: JSON.stringify(112),
          [channelStateKey("dec31.confetti.status")]: JSON.stringify("<b>hot</b> & ready"),
        },
      });
      const updated = triggerClipboard(editor, "copy");
      assert.equal(updated.plain, "The button above has fired 112 times (<b>hot</b> & ready)");
      assert.equal(updated.html.includes("<b>hot</b>"), false);
      assert.ok(updated.html.includes("&lt;b&gt;hot&lt;/b&gt; &amp; ready"));

      // Clearing channels transitions to unavailable ("–"), not stale values.
      stateDoc$.next({ values: {} });
      const cleared = triggerClipboard(editor, "copy");
      assert.equal(cleared.plain, "The button above has fired – times (–)");
    } finally {
      editor.dom.remove();
    }
  }));

test("copying source-backed Stat, Text, and Sparkline emits formatted values and accessible sparkline label", () =>
  withDom(async () => {
    const columnSet = {
      numRows: 3,
      columns: [
        { name: "day", type: "number", values: Float64Array.of(1, 2, 3) },
        { name: "pass", type: "number", values: Float64Array.of(0.5, 0.7, 0.9) },
        { name: "note", type: "string", values: ["early", "mid", "steady"] },
      ],
    };
    const versions = new BehaviorSubject({
      runs: { asset_id: "runs-v1", media_type: "text/csv", revision: "1" },
    });
    const sources = {
      versions: () => versions,
      sharedResolver: () => ({
        load: async () => ({ table: columnSet }),
      }),
    };
    const doc = schema.doc([
      Paragraph.create([
        Leaf.text("Pass "),
        leaf({ name: "Stat", source: "runs", column: "pass", agg: "last", format: "percent" }),
        Leaf.text(" "),
        leaf({ name: "Text", source: "runs", column: "note", by: "day" }),
        Leaf.text(" ("),
        leaf({ name: "Sparkline", source: "runs", column: "pass", by: "day" }),
        Leaf.text(")"),
      ]),
    ]);
    const editor = createEditor(doc, [
      wordgardComponents({ sources, eager: true, decoder: async () => () => {} }),
    ]);
    try {
      await settle();
      selectAllText(editor);
      const copied = triggerClipboard(editor, "copy");
      assert.equal(copied.plain, "Pass 90% steady (pass: 3 values, 0.5 to 0.9, latest 0.9)");
      const parsed = new DOMParser().parseFromString(copied.html, "text/html");
      const spans = [...parsed.body.querySelectorAll("span[data-pages-component]")];
      assert.deepEqual(
        spans.map((span) => span.textContent),
        ["90%", "steady", "pass: 3 values, 0.5 to 0.9, latest 0.9"],
      );
    } finally {
      editor.dom.remove();
    }
  }));

test("waiting components emit empty text while unavailable and unknown components emit – without leaking errors", () =>
  withDom(async () => {
    const neverSources = {
      versions: () =>
        new BehaviorSubject({
          slow: { asset_id: "slow-v1", media_type: "text/csv", revision: "1" },
          denied: { asset_id: "denied-v1", media_type: "text/csv", revision: "1" },
        }),
      sharedResolver: () => ({
        load: ({ asset_id }) =>
          asset_id === "slow-v1"
            ? new Promise(() => {})
            : Promise.reject(new SourceUnavailable("secret-internal-token", { asset_id })),
      }),
    };
    const doc = schema.doc([
      Paragraph.create([
        Leaf.text("loading:["),
        leaf({ name: "Stat", source: "slow", column: "pass" }),
        Leaf.text("] denied:["),
        leaf({ name: "Stat", source: "denied", column: "pass" }),
        Leaf.text("] missing:["),
        leaf({ name: "Stat", source: "absent", column: "pass" }),
        Leaf.text("] unknown:["),
        leaf({ name: "Gauge", source: "slow" }),
        Leaf.text("]"),
      ]),
    ]);
    const editor = createEditor(doc, [
      wordgardComponents({ sources: neverSources, eager: true, decoder: async () => () => {} }),
    ]);
    try {
      await settle();
      selectAllText(editor);
      const copied = triggerClipboard(editor, "copy");
      assert.equal(copied.plain, "loading:[] denied:[–] missing:[–] unknown:[–]");
      assert.equal(copied.plain.includes("secret-internal-token"), false);
      assert.equal(copied.html.includes("secret-internal-token"), false);
      const parsed = new DOMParser().parseFromString(copied.html, "text/html");
      const spans = [...parsed.body.querySelectorAll("span[data-pages-component]")];
      assert.deepEqual(
        spans.map((span) => span.textContent),
        ["", "–", "–", "–"],
      );
    } finally {
      editor.dom.remove();
    }
  }));

test("User and Agent mentions copy as @Name, stay scoped to the open Page, and work in comments", () =>
  withDom(async () => {
    const client = new ProfileClient({ indexedDB: null });
    const kyleKey = "a".repeat(32);
    const botKey = agentPictureKey("user:kilo:kyle", "laptop");
    await client.fetchPageProfiles("page-a", {
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            subjects: { "user:user:kilo:kyle": kyleKey },
            profiles: {
              [kyleKey]: { displayName: "Kyle Kelley", imageUrl: null, version: 1 },
            },
            agentProfiles: {
              [botKey]: { displayName: "Laptop Bot", icon: "bot", avatarUrl: null },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    const ctxA = createPageMentionContext(() => "page-a", { client });
    const ctxB = createPageMentionContext(() => "page-b", { client });
    const mentionDoc = () =>
      schema.doc([
        Paragraph.create([
          Leaf.text("Ask "),
          leaf({ name: "User", id: "user:kilo:kyle" }),
          Leaf.text(" and "),
          leaf({ name: "Agent", slug: "laptop", owner: "user:kilo:kyle" }),
          Leaf.text(" (invalid: "),
          leaf({ name: "Agent", slug: "Bad_Slug!", owner: "user:kilo:kyle" }),
          Leaf.text(")"),
        ]),
      ]);

    const editorA = createEditor(mentionDoc(), [wordgardComponents({ mentions: ctxA })]);
    const editorB = createEditor(mentionDoc(), [wordgardComponents({ mentions: ctxB })]);
    const commentReadOnly = createEditor(
      mentionDoc(),
      [wordgardMentionComponents({ mentions: ctxA })],
      { editable: false },
    );
    try {
      selectAllText(editorA);
      const copiedA = triggerClipboard(editorA, "copy");
      assert.equal(copiedA.plain, "Ask @Kyle Kelley and @Laptop Bot (invalid: –)");
      assert.equal(copiedA.plain.includes("Bad_Slug"), false);

      // Page B has not authorized Kyle or Laptop Bot: never leaks Page A's resolved names.
      selectAllText(editorB);
      const copiedB = triggerClipboard(editorB, "copy");
      assert.equal(copiedB.plain, "Ask @user and @laptop (invalid: –)");

      // Read-only comment uses wordgardMentionComponents without pulling data components.
      selectAllText(commentReadOnly);
      const copiedComment = triggerClipboard(commentReadOnly, "copy");
      assert.equal(copiedComment.plain, "Ask @Kyle Kelley and @Laptop Bot (invalid: –)");

      // If Kyle is removed from Page A, copy immediately reverts to @user.
      await client.fetchPageProfiles("page-a", {
        fetchFn: async () =>
          new Response(JSON.stringify({ subjects: {}, profiles: {}, agentProfiles: {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      });
      const afterRemoval = triggerClipboard(editorA, "copy");
      assert.equal(afterRemoval.plain, "Ask @user and @laptop (invalid: –)");
    } finally {
      editorA.dom.remove();
      editorB.dom.remove();
      commentReadOnly.dom.remove();
    }

    // A display name that already begins with @ does not double-prefix.
    assert.equal(
      componentShapeClipboardText({
        kind: "mention",
        mentionKind: "agent",
        text: "@kilo",
        label: "Agent @kilo",
        imageUrl: null,
        self: false,
        resolved: true,
      }),
      "@kilo",
    );
  }));

test("pasting copied HTML back into Pages preserves live InlineComponent leaves, and pasting into comments flattens data components to drawn text", () =>
  withDom(async () => {
    const stateDoc$ = new BehaviorSubject({
      values: {
        [channelStateKey("dec31.confetti.total")]: JSON.stringify(111),
        [channelStateKey("dec31.confetti.status")]: JSON.stringify("past 100 and still flying"),
      },
    });
    const client = new ProfileClient({ indexedDB: null });
    const kyleKey = "b".repeat(32);
    await client.fetchPageProfiles("page-a", {
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            subjects: { "user:user:kilo:kyle": kyleKey },
            profiles: { [kyleKey]: { displayName: "Kyle Kelley", imageUrl: null, version: 1 } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    const mentions = createPageMentionContext(() => "page-a", { client });
    const stat = leaf({ name: "Stat", channel: "dec31.confetti.total" });
    const text = leaf({ name: "Text", channel: "dec31.confetti.status" });
    const user = leaf({ name: "User", id: "user:kilo:kyle" });
    const sourceDoc = schema.doc([
      Paragraph.create([
        Leaf.text("Fired "),
        stat,
        Leaf.text(" ("),
        text,
        Leaf.text(") by "),
        user,
      ]),
    ]);

    const sourceEditor = createEditor(sourceDoc, [
      wordgardComponents({ stateDoc$, mentions, eager: true }),
    ]);
    const targetEditor = createEditor(schema.doc([Paragraph.create([])]), [
      wordgardComponents({ stateDoc$, mentions, eager: true }),
    ]);
    try {
      selectAllText(sourceEditor);
      const copied = triggerClipboard(sourceEditor, "copy");
      assert.equal(copied.plain, "Fired 111 (past 100 and still flying) by @Kyle Kelley");

      // Paste into target Pages editor via real paste event.
      targetEditor.dispatch({ selection: GardSelection.cursor(1) });
      targetEditor.flush();
      const pasted = triggerClipboard(targetEditor, "paste", {
        "text/html": copied.html,
        "text/plain": copied.plain,
      });
      assert.equal(pasted.prevented, true);
      targetEditor.flush();

      // Exact live InlineComponent leaves restored with zero duplicated plain text.
      const children = targetEditor.state.doc.content[0].content;
      assert.deepEqual(
        children.map((node) => (node.isText ? ["text", node.param] : [node.type.name, node.param])),
        [
          ["text", "Fired "],
          [InlineComponent.name, stat.param],
          ["text", " ("],
          [InlineComponent.name, text.param],
          ["text", ") by "],
          [InlineComponent.name, user.param],
        ],
      );

      // Pasting a single standalone copied InlineComponent also round-trips as a live leaf.
      const statPos = 1 + "Fired ".length;
      sourceEditor.dispatch({ selection: GardSelection.range(statPos, statPos + 1) });
      sourceEditor.flush();
      const single = triggerClipboard(sourceEditor, "copy");
      assert.equal(single.plain, "111");
      const soloTarget = createEditor(schema.doc([Paragraph.create([])]), [
        wordgardComponents({ stateDoc$, mentions, eager: true }),
      ]);
      try {
        soloTarget.dispatch({ selection: GardSelection.cursor(1) });
        soloTarget.flush();
        triggerClipboard(soloTarget, "paste", {
          "text/html": single.html,
          "text/plain": single.plain,
        });
        soloTarget.flush();
        const soloChildren = soloTarget.state.doc.content[0].content;
        assert.equal(soloChildren.length, 1);
        assert.equal(soloChildren[0].type, InlineComponent);
        assert.equal(soloChildren[0].param, stat.param);
      } finally {
        soloTarget.dom.remove();
      }

      // Pasting the same HTML into a comment keeps <User /> live and flattens <Stat />/<Text /> to drawn values.
      const commentHTML = pastedCommentHTML(copied.html);
      const commentDom = new DOMParser().parseFromString(commentHTML, "text/html");
      const commentDoc = parse(schema, commentDom.body);
      const commentChildren = commentDoc.content[0].content;
      assert.deepEqual(
        commentChildren.map((node) =>
          node.isText ? ["text", node.param] : [node.type.name, node.param],
        ),
        [
          ["text", "Fired 111 (past 100 and still flying) by "],
          [InlineComponent.name, user.param],
        ],
      );
    } finally {
      sourceEditor.dom.remove();
      targetEditor.dom.remove();
    }
  }));

test("read-only Pages copy drawn component values in text/plain and text/html without allowing cut edits", () =>
  withDom(async () => {
    const stateDoc$ = new BehaviorSubject({
      values: {
        [channelStateKey("dec31.confetti.total")]: JSON.stringify(42),
      },
    });
    const doc = schema.doc([
      Paragraph.create([
        Leaf.text("Count: "),
        leaf({ name: "Stat", channel: "dec31.confetti.total" }),
      ]),
    ]);
    const editor = createEditor(doc, [wordgardComponents({ stateDoc$, eager: true })], {
      editable: false,
    });
    try {
      assert.equal(editor.editable, false);
      assert.equal(editor.state.readOnly, true);
      selectAllText(editor);
      const copied = triggerClipboard(editor, "copy");
      assert.equal(copied.prevented, true);
      assert.equal(copied.plain, "Count: 42");
      const parsed = new DOMParser().parseFromString(copied.html, "text/html");
      const span = parsed.body.querySelector("span[data-pages-component]");
      assert.ok(span);
      assert.equal(span.textContent, "42");

      // Cut in read-only mode still copies but does not mutate the document.
      const before = editor.state.doc;
      const cut = triggerClipboard(editor, "cut");
      assert.equal(cut.plain, "Count: 42");
      assert.equal(editor.state.doc.eq(before), true);
    } finally {
      editor.dom.remove();
    }
  }));

test("slices without InlineComponent return null from clipboardTextSerializer and leave HTML unchanged", () =>
  withDom(() => {
    const doc = schema.doc([Paragraph.create([Leaf.text("Ordinary prose")])]);
    const editor = createEditor(doc, [wordgardComponents()]);
    try {
      const slice = GardSelection.range(1, 1 + "Ordinary prose".length).toSlice(editor.state.doc);
      assert.equal(
        serializeComponentSliceText(slice, () => "unused"),
        null,
      );
      const html = "<p>Ordinary prose</p>";
      let parsed = false;
      assert.equal(
        fillCopiedComponentHTML(html, () => "unused", {
          parseFromString() {
            parsed = true;
            return document;
          },
        }),
        html,
      );
      assert.equal(parsed, false);
    } finally {
      editor.dom.remove();
    }
  }));

test("mixed selection with LineBreak, multiple paragraphs, table cell, and PagesDataframe composes cleanly with markCopiedHTML", () =>
  withDom(async () => {
    const stateDoc$ = new BehaviorSubject({
      values: {
        [channelStateKey("sales.total")]: JSON.stringify(420),
        [channelStateKey("sales.region")]: JSON.stringify("West"),
      },
    });
    const pageId = "11111111-1111-4111-8111-111111111111";
    const dataframeAttrs = {
      src: `/api/pages/${pageId}/assets/${"a".repeat(64)}`,
      media_type: PARQUET_MEDIA_TYPE,
      title: "Quarterly Sales",
    };
    const doc = schema.doc([
      Paragraph.create([
        Leaf.text("Total: "),
        leaf({ name: "Stat", channel: "sales.total" }),
        LineBreak,
        Leaf.text("Region: "),
        leaf({ name: "Text", channel: "sales.region" }),
      ]),
      Table.create([
        TableRow.create([
          Cell.create([Leaf.text("Cell "), leaf({ name: "Stat", channel: "sales.total" })]),
        ]),
      ]),
      PagesDataframe.of(dataframeAttrs),
      Paragraph.create([Leaf.text("After table")]),
    ]);
    const memory = new Map();
    const storage = () => ({
      getItem: (k) => memory.get(k) ?? null,
      setItem: (k, v) => memory.set(k, v),
      removeItem: (k) => memory.delete(k),
    });
    const editor = createEditor(doc, [
      wordgardComponents({ stateDoc$, eager: true }),
      Wordgard.clipboardOutputHTMLFilter.of((html) =>
        markCopiedHTML(html, pageId, { title: "Sales Report", storage }),
      ),
    ]);
    try {
      editor.dispatch({
        selection: GardSelection.range(1, editor.state.doc.contentLength - 1),
      });
      editor.flush();
      const copied = triggerClipboard(editor, "copy");
      assert.equal(copied.prevented, true);
      assert.equal(copied.plain, "Total: 420\nRegion: West\n\nCell 420\n\nAfter table");

      const parsed = new DOMParser().parseFromString(copied.html, "text/html");
      const spans = [...parsed.body.querySelectorAll("span[data-pages-component]")];
      assert.deepEqual(
        spans.map((span) => span.textContent),
        ["420", "West", "420"],
      );
      assert.ok(parsed.body.querySelector("figure[data-pages-dataframe]"));
      assert.ok(parsed.body.querySelector(`[${COPY_ATTR}]`));
    } finally {
      editor.dom.remove();
    }
  }));

test("duplicate Stats survive removing one leaf, follow source version updates, and transition to – when the source is deleted", () =>
  withDom(async () => {
    const version = (asset_id) => ({
      runs: asset_id ? { asset_id, media_type: "text/csv", revision: asset_id } : null,
    });
    const versions = new BehaviorSubject(version("v1"));
    const tables = {
      v1: { numRows: 1, columns: [{ name: "pass", type: "number", values: Float64Array.of(0.5) }] },
      v2: {
        numRows: 1,
        columns: [{ name: "pass", type: "number", values: Float64Array.of(0.85) }],
      },
    };
    const sources = {
      versions: () => versions,
      sharedResolver: () => ({
        load: async ({ asset_id }) => ({ table: tables[asset_id] }),
      }),
    };
    const stat = leaf({ name: "Stat", source: "runs", column: "pass", format: "percent" });
    const doc = schema.doc([
      Paragraph.create([Leaf.text("First "), stat, Leaf.text(" and second "), stat]),
    ]);
    const editor = createEditor(doc, [
      wordgardComponents({ sources, eager: true, decoder: async () => () => {} }),
    ]);
    try {
      await settle();
      selectAllText(editor);
      assert.equal(triggerClipboard(editor, "copy").plain, "First 50% and second 50%");

      // Delete the first Stat leaf while the second remains mounted.
      const firstStatPos = 1 + "First ".length;
      editor.dispatch({ changes: { from: firstStatPos, to: firstStatPos + 1 } });
      editor.flush();
      selectAllText(editor);
      assert.equal(triggerClipboard(editor, "copy").plain, "First  and second 50%");

      // Update source version from v1 (50%) to v2 (85%).
      versions.next(version("v2"));
      await settle();
      assert.equal(triggerClipboard(editor, "copy").plain, "First  and second 85%");

      // Delete the source: must immediately copy as unavailable ("–"), not stale 85%.
      versions.next(version(null));
      await settle();
      const afterDelete = triggerClipboard(editor, "copy");
      assert.equal(afterDelete.plain, "First  and second –");
      const parsed = new DOMParser().parseFromString(afterDelete.html, "text/html");
      assert.equal(parsed.body.querySelector("span[data-pages-component]")?.textContent, "–");
    } finally {
      editor.dom.remove();
    }
  }));

test("reconnecting a previously drawn widget with eager:false resubscribes immediately and never copies stale values", () =>
  withDom(async () => {
    const observers = [];
    const savedIO = globalThis.IntersectionObserver;
    globalThis.IntersectionObserver = class StubIntersectionObserver {
      constructor(callback) {
        this.callback = callback;
        this.targets = new Set();
        observers.push(this);
      }
      observe(target) {
        this.targets.add(target);
      }
      unobserve(target) {
        this.targets.delete(target);
      }
      disconnect() {
        this.targets.clear();
      }
      trigger(target, isIntersecting) {
        if (this.targets.has(target)) this.callback([{ target, isIntersecting }]);
      }
    };
    const stateDoc$ = new BehaviorSubject({
      values: { [channelStateKey("counter")]: JSON.stringify(10) },
    });
    const doc = schema.doc([
      Paragraph.create([Leaf.text("Clicks: "), leaf({ name: "Stat", channel: "counter" })]),
    ]);
    const editor = createEditor(doc, [wordgardComponents({ stateDoc$, eager: false })]);
    try {
      const figure = editor.contentDOM.querySelector(".pages-component-figure");
      assert.ok(figure);
      // Before viewport intersection, widget is waiting.
      selectAllText(editor);
      assert.equal(triggerClipboard(editor, "copy").plain, "Clicks: ");

      // Enter viewport once: widget draws 10.
      for (const observer of observers) observer.trigger(figure, true);
      assert.equal(figure.dataset.state, "drawn");
      assert.equal(triggerClipboard(editor, "copy").plain, "Clicks: 10");

      // Wrap the existing paragraph in a blockquote without replacing its leaves so Wordgard
      // disconnects and reconnects the exact same widget DOM node, with no new IO callback firing.
      const observedBefore = observers.reduce((n, o) => n + o.targets.size, 0);
      editor.dispatch({
        changes: [
          { from: 0, insert: [Blockquote] },
          { from: editor.state.doc.contentLength, insert: [Plot.End] },
        ],
      });
      editor.flush();
      assert.equal(editor.contentDOM.querySelector(".pages-component-figure"), figure);
      assert.equal(
        observers.reduce((n, o) => n + o.targets.size, 0),
        observedBefore,
      );

      // Live channel updates and clearing after reconnect immediately reach the clipboard.
      stateDoc$.next({ values: { [channelStateKey("counter")]: JSON.stringify(25) } });
      editor.dispatch({
        selection: GardSelection.range(2, editor.state.doc.contentLength - 2),
      });
      editor.flush();
      assert.equal(triggerClipboard(editor, "copy").plain, "Clicks: 25");

      stateDoc$.next({ values: {} });
      assert.equal(triggerClipboard(editor, "copy").plain, "Clicks: –");
    } finally {
      editor.dom.remove();
      if (savedIO === undefined) delete globalThis.IntersectionObserver;
      else globalThis.IntersectionObserver = savedIO;
    }
  }));

test("live sibling unavailability overrides a reconnecting widget's retained drawn value", () =>
  withDom(async () => {
    const version = (asset_id) => ({
      runs: asset_id ? { asset_id, media_type: "text/csv", revision: asset_id } : null,
    });
    const versions = new BehaviorSubject(version("v1"));
    const v1Table = {
      numRows: 1,
      columns: [{ name: "pass", type: "number", values: Float64Array.of(0.5) }],
    };
    let loadCount = 0;
    let releaseSecondLoad;
    const sources = {
      versions: () => versions,
      sharedResolver: () => ({
        load: ({ asset_id }) => {
          loadCount++;
          // Initial loads resolve immediately; the reconnected widget's reload stays in flight
          // so its tracker entry remains retained-while-waiting while its sibling receives live updates.
          if (loadCount >= 3 && asset_id === "v1") {
            return new Promise((resolve) => {
              releaseSecondLoad = resolve;
            });
          }
          return Promise.resolve({ table: v1Table });
        },
      }),
    };
    const stat = leaf({ name: "Stat", source: "runs", column: "pass", format: "percent" });
    const doc = schema.doc([
      Paragraph.create([Leaf.text("One "), stat]),
      Paragraph.create([Leaf.text("Two "), stat]),
    ]);
    const editor = createEditor(doc, [
      wordgardComponents({ sources, eager: true, decoder: async () => () => {} }),
    ]);
    try {
      await settle();
      const firstFigure = editor.contentDOM.querySelector(".pages-component-figure");
      assert.ok(firstFigure);
      editor.dispatch({
        selection: GardSelection.range(1, editor.state.doc.contentLength - 1),
      });
      editor.flush();
      assert.equal(triggerClipboard(editor, "copy").plain, "One 50%\n\nTwo 50%");

      // Reconnect the first paragraph's exact widget DOM while keeping its reload pending (retained "50%").
      const firstLen = editor.state.doc.content[0].length;
      editor.dispatch({
        changes: [
          { from: 0, insert: [Blockquote] },
          { from: firstLen, insert: [Plot.End] },
        ],
      });
      editor.flush();
      assert.equal(editor.contentDOM.querySelector(".pages-component-figure"), firstFigure);
      assert.equal(firstFigure.dataset.state, "drawn");

      // While widget 1 holds a retained "50%", delete the source so widget 2 emits live unavailable.
      versions.next(version(null));
      await settle();
      editor.dispatch({
        selection: GardSelection.range(2, editor.state.doc.contentLength - 1),
      });
      editor.flush();
      assert.equal(triggerClipboard(editor, "copy").plain, "One –\n\nTwo –");
      releaseSecondLoad?.({ table: v1Table });
    } finally {
      editor.dom.remove();
    }
  }));

test("non-canonical component param strings resolve through the same canonical key in text/plain and text/html", () =>
  withDom(async () => {
    const stateDoc$ = new BehaviorSubject({
      values: { [channelStateKey("metric")]: JSON.stringify(7) },
    });
    // Construct a leaf with reversed key order / extra whitespace in the raw JSON param.
    const rawNonCanonical = '["Stat", {"format": "number", "channel": "metric"}]';
    const doc = schema.doc([
      Paragraph.create([Leaf.text("Value: "), InlineComponent.of(rawNonCanonical)]),
    ]);
    const editor = createEditor(doc, [wordgardComponents({ stateDoc$, eager: true })]);
    try {
      selectAllText(editor);
      const copied = triggerClipboard(editor, "copy");
      assert.equal(copied.plain, "Value: 7");
      const parsed = new DOMParser().parseFromString(copied.html, "text/html");
      assert.equal(parsed.body.querySelector("span[data-pages-component]")?.textContent, "7");
    } finally {
      editor.dom.remove();
    }
  }));

test("copying static Badge, channel Badge, and channel Sparkline emits drawn text and labels in plain and HTML", () =>
  withDom(async () => {
    const stateDoc$ = new BehaviorSubject({
      values: {
        [channelStateKey("demo.status")]: JSON.stringify({
          text: "Healthy",
          color: "success",
        }),
        [channelStateKey("demo.curve")]: JSON.stringify([10, -5, 25]),
      },
    });
    const doc = schema.doc([
      Paragraph.create([
        InlineComponent.of(
          formatComponentParam({ name: "Badge", attrs: { text: "Beta", color: "info" } }),
        ),
        Leaf.text(" "),
        InlineComponent.of(
          formatComponentParam({ name: "Badge", attrs: { channel: "demo.status" } }),
        ),
        Leaf.text(" "),
        InlineComponent.of(
          formatComponentParam({ name: "Sparkline", attrs: { channel: "demo.curve" } }),
        ),
      ]),
    ]);
    const editor = createEditor(doc, [wordgardComponents({ stateDoc$, eager: true })]);
    try {
      selectAllText(editor);
      const copied = triggerClipboard(editor, "copy");
      assert.equal(copied.plain, "Beta Healthy demo.curve: 3 values, -5 to 25, latest 25");
      const parsed = new DOMParser().parseFromString(copied.html, "text/html");
      const spans = [...parsed.body.querySelectorAll("span[data-pages-component]")].map(
        (el) => el.textContent,
      );
      assert.deepEqual(spans, ["Beta", "Healthy", "demo.curve: 3 values, -5 to 25, latest 25"]);
    } finally {
      editor.dom.remove();
    }
  }));
