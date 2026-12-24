import test from "node:test";
import assert from "node:assert/strict";
import { CODE_LANGUAGES, languageFor, tokenClass } from "./code-highlight.ts";
import { StringStream } from "@codemirror/streamparser";

test("a stored language finds its highlighter by first word, any case", () => {
  for (const [stored, name] of [
    ["python", "Python"],
    ["Python", "Python"],
    ["  py  ", "Python"],
    ["python title=demo.py", "Python"],
    ["js", "JavaScript"],
    ["tsx", "TypeScript"],
    ["bash", "Shell"],
    ["sh", "Shell"],
    ["console", "Shell"],
    ["rs", "Rust"],
    ["yml", "YAML"],
    ["JSON", "JSON"],
    ["golang", "Go"],
  ])
    assert.equal(languageFor(stored)?.name, name, stored);
  for (const stored of [
    undefined,
    null,
    "",
    "   ",
    "mermaid",
    "markdown",
    "brainfuck",
    // Object.prototype names must not resolve to inherited properties.
    "constructor",
    "__proto__",
    "toString",
    "hasOwnProperty",
  ])
    assert.equal(languageFor(stored), null, String(stored));
});

test("every menu language highlights except Mermaid and Markdown", () => {
  const plain = CODE_LANGUAGES.filter((name) => !languageFor(name));
  assert.deepEqual(plain, ["Mermaid", "Markdown"]);
});

test("highlighting writes nothing: code spans stay unmarked and comments stay attached", async () => {
  const A = await import("@automerge/automerge");
  const { GardState, GardSelection } = await import("wordgard/state");
  const { Command, insertText } = await import("wordgard/command");
  const { createPageData, initializePage, orderedBlockIds } = await import("../model/page.ts");
  const { projectComments } = await import("../model/comments.ts");
  const { comment, newCommentsDoc } = await import("../model/comments-test-support.mjs");
  const { textPath } = await import("../model/richtext.ts");
  const { schema } = await import("./wordgard-model.ts");
  const { createWordgardBinding, wordgardCodeNewlines } = await import("./wordgard-binding.ts");
  const { codeHighlighting } = await import("./code-highlight.ts");

  let doc = A.from(createPageData({ pageId: "page_fixture", title: "Code" }));
  doc = A.change(doc, (d) =>
    initializePage(d, "```python\ndef count(text):\n    return len(text)\n```"),
  );
  const id = orderedBlockIds(doc)[0];
  const { comments } = comment(
    doc,
    newCommentsDoc(),
    { action: "add", block_id: id, selected_text: "count", body: "Rename?" },
    { principal: "account:one", displayName: "Kyle", driver: "Browser" },
  );
  const replica = {
    get doc() {
      return doc;
    },
    change(fn) {
      doc = A.change(doc, fn);
    },
    observeChange: () => () => {},
  };
  const binding = createWordgardBinding(replica, id);
  let state = GardState.create({
    doc: binding.current.doc,
    config: [GardState.schemaElement.of(schema.elements), wordgardCodeNewlines, codeHighlighting],
  });
  const editor = {
    get state() {
      return state;
    },
    dispatch(spec) {
      const tr = state.update(spec);
      binding.applyEditorTransaction(tr);
      state = tr.state;
    },
  };
  // Type at the end of the code, through the highlighted editor config.
  const end = state.doc.length - 1;
  state = state.update({ selection: GardSelection.Text.create({ anchor: end }) }).state;
  Command.dispatch(editor, insertText, { from: end, to: end, insert: "  # done" });
  const spans = A.spans(doc, textPath(id)).filter((span) => span.type === "text");
  assert.ok(spans.length);
  assert.deepEqual(
    spans.map((span) => span.marks ?? {}),
    spans.map(() => ({})),
  );
  assert.match(spans.map((span) => span.value).join(""), /# done$/);
  const [thread] = projectComments(doc, comments);
  assert.equal(thread.selectionContext.status, "attached");
  assert.equal(thread.selectionContext.text, "count");
  binding.destroy();
});

// A remote source edit often has several changed ranges in one code block.
// Rebuilding that block's tokens once per range would throw and keep the edit
// from reaching the editor, which breaks Mermaid source sync between peers.
test("a remote edit with several changed ranges in one code block applies", async () => {
  const { GardState } = await import("wordgard/state");
  const { schema, decode } = await import("./wordgard-model.ts");
  const { wordgardCodeNewlines } = await import("./wordgard-binding.ts");
  const { projectChanges } = await import("./wordgard-projection.ts");
  const { codeHighlighting } = await import("./code-highlight.ts");
  const block = (params) => ({
    type: "block",
    value: { type: "code-block", parents: [], attrs: { params }, isEmbed: false },
  });
  const source = "def f(x):\n  A = 1  # Dashboard\n  return x";
  const edited = source.replace("Dashboard", "Overview").replace("A = 1", "B = 22");
  for (const [language, tokens] of [
    ["python", true],
    ["mermaid", false],
  ]) {
    let state = GardState.create({
      doc: decode([block(language), { type: "text", value: source }]).doc,
      config: [GardState.schemaElement.of(schema.elements), wordgardCodeNewlines, codeHighlighting],
    });
    const target = decode([block(language), { type: "text", value: edited }]).doc;
    const tr = state.update({ changes: projectChanges(state.doc, target) });
    let ranges = 0;
    tr.changes.iterChangedRanges(() => ranges++);
    assert.ok(ranges > 1, `${language}: the edit has several changed ranges`);
    state = tr.state;
    assert.ok(state.doc.eq(target), `${language}: the edit applied`);
    assert.equal(state.field(codeHighlighting[0]).length > 0, tokens, `${language}: tokens`);
  }
});

async function harness() {
  const { GardState } = await import("wordgard/state");
  const { schema, decode } = await import("./wordgard-model.ts");
  const { wordgardCodeNewlines } = await import("./wordgard-binding.ts");
  const { projectChanges } = await import("./wordgard-projection.ts");
  const { codeHighlighting } = await import("./code-highlight.ts");
  const config = [
    GardState.schemaElement.of(schema.elements),
    wordgardCodeNewlines,
    codeHighlighting,
  ];
  const field = codeHighlighting[0];
  const block = (type, params) => ({
    type: "block",
    value: { type, parents: [], attrs: params === undefined ? {} : { params }, isEmbed: false },
  });
  // Every decoration as [from, to, class], for comparing two fields.
  const ranges = (state) => {
    const out = [];
    const cursor = state.field(field).cursor(0);
    while (cursor.value) {
      out.push([cursor.from, cursor.to, JSON.stringify(cursor.value.spec ?? cursor.value)]);
      cursor.next();
    }
    return out;
  };
  return { GardState, decode, projectChanges, config, block, ranges };
}

test("the highlight cap applies before tokenizing", async () => {
  const { GardState, decode, config, block, ranges } = await harness();
  for (const source of [
    // One string token far longer than the cap.
    `x = "${"a".repeat(30_000)}"\ny = 1`,
    // Blank lines past the cap, then code.
    `x = 1${"\n".repeat(12_000)}y = 2`,
  ]) {
    const state = GardState.create({
      doc: decode([block("code-block", "python"), { type: "text", value: source }]).doc,
      config,
    });
    const found = ranges(state);
    assert.ok(found.length > 0);
    assert.ok(
      found.every(([, to]) => to <= 1 + 10_000),
      `every range ends within the cap`,
    );
  }
});

test("structural edits leave the same decorations as a freshly built field", async () => {
  const { GardState, decode, projectChanges, config, block, ranges } = await harness();
  const py = (text) => [block("code-block", "python"), { type: "text", value: text }];
  const para = (text) => [block("paragraph"), { type: "text", value: text }];
  const cases = [
    {
      name: "a code block deleted in the same transaction as an edit",
      before: [...py("a = 1"), ...para("middle"), ...py("b = 2")],
      after: [...py("a = 10"), ...para("middle")],
    },
    {
      name: "a code block split in two",
      before: py("def f():\n  return 1\nx = f()"),
      after: [...py("def f():\n  return 1"), ...py("x = f()")],
    },
    {
      name: "two code blocks merged",
      before: [...py("a = 1"), ...py("b = 2")],
      after: py("a = 1\nb = 2"),
    },
    {
      name: "one edit spanning two blocks",
      before: [...py("first = 1"), ...para("prose"), ...py("second = 2")],
      after: [...py("first = 'changed'"), ...para("prose here"), ...py("second = 3")],
    },
    {
      name: "a paragraph turned into code",
      before: [...para("x = 1"), ...py("y = 2")],
      after: [...py("x = 1"), ...py("y = 2")],
    },
    {
      // The text survives as prose, so its token ranges have to be dropped.
      name: "a code block in a list item turned into a bold heading",
      before: [
        block("unordered-list-item"),
        { type: "text", value: "item" },
        {
          type: "block",
          value: {
            type: "code-block",
            parents: ["unordered-list-item"],
            attrs: { params: "python" },
            isEmbed: false,
          },
        },
        { type: "text", value: "x = f(2)" },
      ],
      after: [block("heading"), { type: "text", value: "x = f(2)", marks: { strong: true } }],
    },
  ];
  for (const item of cases) {
    let state = GardState.create({ doc: decode(item.before).doc, config });
    const target = decode(item.after).doc;
    state = state.update({ changes: projectChanges(state.doc, target) }).state;
    assert.ok(state.doc.eq(target), `${item.name}: edit applied`);
    const fresh = GardState.create({ doc: target, config });
    assert.deepEqual(ranges(state), ranges(fresh), item.name);
  }
});

// A mark change leaves adjacent unchanged sections in the change set. Mapping
// the token ranges has to step over all of them before the next replacement.
test("formatting text above a code block and editing in one change keeps its tokens in place", async () => {
  const { GardState, decode, projectChanges, config, block, ranges } = await harness();
  const text = (value, marks) => ({ type: "text", value, ...(marks && { marks }) });
  const nested = (type, params) => {
    const span = block(type, params);
    return { ...span, value: { ...span.value, parents: ["unordered-list-item"] } };
  };
  const source =
    "const knownProject = resolved.unavailable\n  ? host.projectAccessState?.snapshot\n  : resolved.snapshot;";
  const strong = { strong: true };
  const plain = [text("See the snippet below now")];
  const cases = [
    ["a mark alone", plain, [text("See the "), text("snippet", strong), text(" below now")]],
    [
      "a mark, then an insertion",
      plain,
      [text("See the "), text("snippet", strong), text(" below now!")],
    ],
    ["a mark, then a deletion", plain, [text("See the "), text("snippet", strong), text(" below")]],
    [
      "a mark removed, then an insertion",
      [text("See the "), text("snippet", strong), text(" below now")],
      [text("See the snippet below now!")],
    ],
    [
      "an insertion, then a mark",
      plain,
      [text("Go see the "), text("snippet", strong), text(" below now")],
    ],
  ];
  for (const [placement, code] of [
    ["top level", [block("code-block", "ts"), text(source)]],
    [
      "in a list item",
      [block("unordered-list-item"), text("Fix:"), nested("code-block", "ts"), text(source)],
    ],
  ])
    for (const [name, before, after] of cases) {
      const page = (intro) => decode([block("paragraph"), ...intro, ...code]).doc;
      const start = GardState.create({ doc: page(before), config });
      const target = page(after);
      const { state } = start.update({ changes: projectChanges(start.doc, target) });
      assert.ok(state.doc.eq(target), `${placement}, ${name}: edit applied`);
      const fresh = ranges(GardState.create({ doc: target, config }));
      assert.ok(fresh.length > 0, `${placement}: the block has tokens`);
      assert.deepEqual(ranges(state), fresh, `${placement}, ${name}`);
    }
});

// Token ranges are stored in chunks of 512, so a long block and the blocks
// after it map through more than one chunk.
test("a formatting change above several or long code blocks keeps their tokens in place", async () => {
  const { GardState, decode, projectChanges, config, block, ranges } = await harness();
  const text = (value, marks) => ({ type: "text", value, ...(marks && { marks }) });
  const strong = { strong: true };
  const py = (source) => [block("code-block", "python"), text(source)];
  const para = (...content) => [block("paragraph"), ...content];
  const several = (edited) => [
    ...py(edited ? "first = 10" : "first = 1"),
    ...para(text("between")),
    ...py("def second(x):\n  return x"),
    ...py('third = "three"  # done'),
  ];
  const long = (edited) => {
    const lines = Array.from({ length: 300 }, (_, i) => `v${i} = ${i}`);
    if (edited) lines[200] = 'v200 = "changed"';
    return [...py(lines.join("\n")), ...py("after = 1")];
  };
  const plain = [text("See the snippet below now")];
  const marked = [text("See the "), text("snippet", strong), text(" below now")];
  const extended = [text("See the "), text("snippet", strong), text(" below now!")];
  for (const [blocks, code, least] of [
    ["several blocks", several, 6],
    ["a block over 512 tokens", long, 513],
  ])
    for (const [name, after, edited] of [
      ["a mark alone", marked, false],
      ["a mark, then an insertion", extended, false],
      ["a mark, then an edit inside the code", marked, true],
      ["a mark, an insertion and an edit inside the code", extended, true],
    ]) {
      const start = GardState.create({
        doc: decode([...para(...plain), ...code(false)]).doc,
        config,
      });
      assert.ok(ranges(start).length >= least, `${blocks}: enough tokens`);
      const target = decode([...para(...after), ...code(edited)]).doc;
      const { state } = start.update({ changes: projectChanges(start.doc, target) });
      assert.ok(state.doc.eq(target), `${blocks}, ${name}: edit applied`);
      const fresh = GardState.create({ doc: target, config });
      assert.deepEqual(ranges(state), ranges(fresh), `${blocks}, ${name}`);
    }
});

test("built-in functions such as Python's print get a token color", () => {
  assert.equal(tokenClass("builtin"), "special");
  const { parser } = languageFor("python");
  const state = parser.startState(2);
  const stream = new StringStream('print("hi")', 4, 2);
  const token = parser.token(stream, state);
  assert.equal(stream.current(), "print");
  assert.equal(tokenClass(token), "special");
});
