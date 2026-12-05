import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { Leaf } from "wordgard/doc";
import { GardState, GardSelection, Transaction } from "wordgard/state";
import { Command, deleteUnit, enter, setTextblockType, toggleList } from "wordgard/command";
import { history, undo } from "wordgard/history";
import { blockquote, bulletList, code, codeBlock, heading, orderedList } from "wordgard/schema";
import { textPath, blockMarkdown, validateRich } from "../model/richtext.ts";
import { createPageData, initializePage, orderedBlockIds } from "../model/page.ts";
import { projectComments } from "../model/comments.ts";
import { comment as addComment, newCommentsDoc } from "../model/comments-test-support.mjs";
import {
  schema,
  decode,
  BulletList,
  Code,
  CodeBlock,
  Emphasis,
  Heading,
  HorizontalRule,
  LineBreak,
  Paragraph,
  Strikethrough,
  Strong,
  TaskList,
} from "./wordgard-model.ts";
import {
  createWordgardBinding,
  insertPlainLineBreak,
  wordgardCodeNewlines,
  wordgardListStarts,
} from "./wordgard-binding.ts";
import { taskLists, outdentListItem } from "./wordgard-task-lists.ts";
import { delimitedSpan, markdownShortcuts } from "./wordgard-shortcuts.ts";
import { displaySymbols, symbolRanges } from "./wordgard-symbols.ts";
import { mathInputRule } from "./wordgard-math.ts";

// The editor configuration WordgardEditor installs, minus the DOM.
const editorConfig = () => [
  GardState.schemaElement.of(schema.elements),
  heading(),
  code(),
  bulletList(),
  orderedList(),
  taskLists(),
  blockquote(),
  codeBlock(),
  markdownShortcuts(),
  mathInputRule,
  wordgardCodeNewlines,
  wordgardListStarts,
  history(),
];

function fixture(markdown, { comment, extra = [] } = {}) {
  let doc = A.from(createPageData({ pageId: "page_fixture", title: "Shortcuts" }));
  doc = A.change(doc, (d) => initializePage(d, markdown));
  const id = orderedBlockIds(doc)[0];
  // Comments live beside the Page; anchors resolve against it.
  const comments = comment
    ? addComment(
        doc,
        newCommentsDoc(),
        { action: "add", block_id: id, selected_text: comment, body: "About this" },
        { principal: "account:one", displayName: "Kyle", driver: "Browser" },
      ).comments
    : newCommentsDoc();
  const path = textPath(id);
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
    config: [editorConfig(), extra],
  });
  const editor = {
    get state() {
      return state;
    },
    dispatch(spec) {
      for (const tr of Transaction.append(state.update(spec))) {
        binding.applyEditorTransaction(tr);
        state = tr.state;
      }
      assert.ok(decode(A.spans(doc, path)).doc.eq(state.doc), "editor and native document agree");
      validateRich(doc.blocks[id]);
    },
    select(anchor, head = anchor) {
      this.dispatch({ selection: GardSelection.Text.create({ anchor, head }) });
    },
    type(text) {
      for (const character of text) {
        const from = state.selection.from,
          to = state.selection.to;
        this.dispatch({
          changes: { from, to, insert: [Leaf.text(character, state.sel.activeMarks)] },
          selection: { anchor: from + character.length },
          userEvent: "input.type",
        });
      }
    },
    run(command, param) {
      return Command.dispatch(this, command, param);
    },
  };
  // Every Automerge character of the block text, by its current offset.
  const markdownOf = () => blockMarkdown(doc.blocks[id]);
  return { binding, editor, id, path, replica, markdownOf, comments };
}

function countBreaks(doc) {
  let count = 0;
  doc.iterate((node) => {
    if (node.type === LineBreak.type) count++;
  });
  return count;
}

const outline = (doc) =>
  doc.content.map((node) => {
    const name = node.type === Heading ? `h${node.tag.param}` : node.name;
    return node.isTextblock
      ? [name, node.content.map((child) => (child.isText ? child.param : "<br>")).join("")]
      : [name, outline(node)];
  });

function at(state, text, offset = 0) {
  let found;
  state.doc.iterate((node, position) => {
    if (found === undefined && node.isText && String(node.param).includes(text))
      found = position + String(node.param).indexOf(text) + offset;
  });
  assert.notEqual(found, undefined, text);
  return found;
}

// Native text identity is the contract: each recorded character survives by
// Automerge identity, not as an equal character written in its place.
function cursorsFor(fixture, words) {
  const { replica, path, id } = fixture;
  const text = replica.doc.blocks[id].richText;
  return words.flatMap((word) => {
    const start = text.indexOf(word);
    assert.ok(start >= 0, word);
    return [...word].map((character, i) => ({
      character,
      cursor: A.getCursor(replica.doc, path, start + i),
    }));
  });
}
function assertSameCharacters(fixture, recorded) {
  const { replica, path, id } = fixture;
  const native = replica.doc,
    text = native.blocks[id].richText;
  for (const { character, cursor } of recorded) {
    const position = A.getCursorPosition(native, path, cursor);
    assert.equal(text[position], character, `${character} at ${position}`);
    assert.equal(A.getCursor(native, path, position), cursor, `${character} keeps its identity`);
  }
}

test("Enter splits the textblock in every editing state", () => {
  const cases = [
    [
      "middle of a paragraph",
      "alpha beta",
      (s) => at(s, "beta"),
      [
        ["Paragraph", "alpha "],
        ["Paragraph", "beta"],
      ],
    ],
    [
      "end of the document",
      "alpha",
      (s) => at(s, "alpha", 5),
      [
        ["Paragraph", "alpha"],
        ["Paragraph", ""],
      ],
    ],
    [
      "empty new Page",
      "",
      () => 1,
      [
        ["Paragraph", ""],
        ["Paragraph", ""],
      ],
    ],
    [
      "end of a heading",
      "# Title",
      (s) => at(s, "Title", 5),
      [
        ["h1", "Title"],
        ["Paragraph", ""],
      ],
    ],
    [
      "after a hard break",
      "alpha\\\nbeta",
      (s) => at(s, "beta"),
      [
        ["Paragraph", "alpha<br>"],
        ["Paragraph", "beta"],
      ],
    ],
    [
      "end of a list item",
      "- one",
      (s) => at(s, "one", 3),
      [
        [
          "BulletList",
          [
            ["ListItem", [["Paragraph", "one"]]],
            ["ListItem", [["Paragraph", ""]]],
          ],
        ],
      ],
    ],
  ];
  for (const [name, markdown, cursor, expected] of cases) {
    const { binding, editor } = fixture(markdown);
    const breaks = countBreaks(editor.state.doc);
    editor.select(cursor(editor.state));
    assert.equal(editor.run(enter), true, name);
    assert.deepEqual(outline(editor.state.doc), expected, name);
    assert.equal(countBreaks(editor.state.doc), breaks, `${name}: Enter adds no LineBreak`);
    binding.destroy();
  }
});

test("Enter then ## makes a heading; Shift+Enter then ## does too", () => {
  for (const newline of [enter, insertPlainLineBreak]) {
    const f = fixture("");
    f.editor.select(1);
    f.editor.type("Intro");
    f.editor.run(newline);
    f.editor.type("## Title");
    assert.deepEqual(outline(f.editor.state.doc), [
      ["Paragraph", "Intro"],
      ["h2", "Title"],
    ]);
    assert.equal(f.markdownOf(), "Intro\n\n## Title");
    f.binding.destroy();
  }
});

test("a block shortcut after a hard break splits out only that line", () => {
  const cases = [
    ["# ", [["h1", "new"]]],
    ["###### ", [["h6", "new"]]],
    ["- ", [["BulletList", [["ListItem", [["Paragraph", "new"]]]]]]],
    ["* ", [["BulletList", [["ListItem", [["Paragraph", "new"]]]]]]],
    ["+ ", [["BulletList", [["ListItem", [["Paragraph", "new"]]]]]]],
    ["1. ", [["OrderedList", [["ListItem", [["Paragraph", "new"]]]]]]],
    ["[ ] ", [["PagesTaskList", [["ListItem", [["Paragraph", "new"]]]]]]],
    ["- [x] ", [["PagesTaskList", [["ListItem", [["Paragraph", "new"]]]]]]],
    ["* [x] ", [["PagesTaskList", [["ListItem", [["Paragraph", "new"]]]]]]],
    ["> ", [["Blockquote", [["Paragraph", "new"]]]]],
  ];
  for (const [prefix, middle] of cases) {
    const f = fixture("alpha\\\n\\\nomega", { comment: "omega" });
    const before = cursorsFor(f, ["alpha", "omega"]);
    // The caret sits on the blank line between the two hard breaks.
    f.editor.select(at(f.editor.state, "alpha", 6));
    f.editor.type(prefix + "new");
    assert.deepEqual(
      outline(f.editor.state.doc),
      [["Paragraph", "alpha"], ...middle, ["Paragraph", "omega"]],
      prefix,
    );
    assertSameCharacters(f, before);
    const [thread] = projectComments(f.replica.doc, f.comments);
    assert.equal(thread.selectionContext.status, "attached", prefix);
    assert.equal(thread.selectionContext.text, "omega", prefix);
    f.binding.destroy();
  }
});

test("a heading shortcut typed into Kyle's double-break layout converts the line", () => {
  const f = fixture("Intro text\\\n\\\nmore text", { comment: "Intro" });
  const before = cursorsFor(f, ["Intro text", "more text"]);
  f.editor.select(at(f.editor.state, "Intro text", 10));
  f.editor.run(insertPlainLineBreak);
  f.editor.run(insertPlainLineBreak);
  f.editor.type("## Heading");
  assert.deepEqual(outline(f.editor.state.doc), [
    ["Paragraph", "Intro text"],
    ["h2", "Heading"],
    ["Paragraph", "more text"],
  ]);
  assertSameCharacters(f, before);
  assert.equal(projectComments(f.replica.doc, f.comments)[0].selectionContext.status, "attached");
  // The first undo removes the heading text; the second restores the typed
  // prefix and the hard breaks.
  f.editor.run(undo);
  assert.deepEqual(outline(f.editor.state.doc)[1], ["h2", ""]);
  f.editor.run(undo);
  assert.deepEqual(outline(f.editor.state.doc), [
    ["Paragraph", "Intro text<br><br>## <br><br>more text"],
  ]);
  f.binding.destroy();
});

test("* and + start a bulleted list at a paragraph start, as - does", () => {
  for (const prefix of ["- ", "* ", "+ ", " * "]) {
    const f = fixture("");
    f.editor.select(1);
    f.editor.type(prefix + "note");
    assert.deepEqual(
      outline(f.editor.state.doc),
      [["BulletList", [["ListItem", [["Paragraph", "note"]]]]]],
      prefix,
    );
    assert.equal(f.markdownOf(), "- note", prefix);
    f.binding.destroy();
  }
});

test("* and + inside a list item do what - does there", () => {
  const result = (prefix) => {
    const f = fixture("- one");
    f.editor.select(at(f.editor.state, "one", 3));
    f.editor.run(enter);
    f.editor.type(prefix + "two");
    const shape = outline(f.editor.state.doc);
    f.binding.destroy();
    return shape;
  };
  const dash = result("- ");
  assert.notDeepEqual(dash, result("x "), "- converts inside a list item");
  assert.deepEqual(result("* "), dash);
  assert.deepEqual(result("+ "), dash);
});

test("* stays text mid-line, before existing text, and as an emphasis or bold opener", () => {
  for (const [markdown, cursor, typed, expected] of [
    ["alpha", (s) => at(s, "alpha", 5), " * beta", [["Paragraph", "alpha * beta"]]],
    ["alpha", (s) => at(s, "alpha", 2), "* ", [["Paragraph", "al* pha"]]],
    ["beta", (s) => at(s, "beta"), "* ", [["Paragraph", "* beta"]]],
    ["beta", (s) => at(s, "beta"), "+ ", [["Paragraph", "+ beta"]]],
    ["", () => 1, "*em*", [["Paragraph", "em"]]],
    ["", () => 1, "**bold**", [["Paragraph", "bold"]]],
    ["", () => 1, "** ", [["Paragraph", "** "]]],
  ]) {
    const f = fixture(markdown);
    f.editor.select(cursor(f.editor.state));
    f.editor.type(typed);
    assert.deepEqual(outline(f.editor.state.doc), expected, typed);
    f.binding.destroy();
  }
  const f = fixture("");
  f.editor.select(1);
  f.editor.type("*em* and **bold**");
  assert.deepEqual(markedRuns(f.editor.state.doc), [
    ["em", ["em"]],
    [" and ", []],
    ["bold", ["strong"]],
  ]);
  assert.equal(f.markdownOf(), "*em* and **bold**");
  f.binding.destroy();
});

test("a block shortcut in the middle of a line, or with text after it, stays text", () => {
  const f = fixture("alpha\\\nbeta");
  f.editor.select(at(f.editor.state, "beta", 2));
  f.editor.type("## ");
  assert.deepEqual(outline(f.editor.state.doc), [["Paragraph", "alpha<br>be## ta"]]);
  f.binding.destroy();
  const g = fixture("alpha\\\nbeta");
  g.editor.select(at(g.editor.state, "beta"));
  g.editor.type("## ");
  assert.deepEqual(outline(g.editor.state.doc), [["Paragraph", "alpha<br>## beta"]]);
  g.binding.destroy();
});

test("``` and Enter after a hard break opens a code block for that line", () => {
  const f = fixture("alpha\\\nomega");
  f.editor.select(at(f.editor.state, "alpha", 5));
  f.editor.run(insertPlainLineBreak);
  f.editor.type("```python");
  assert.equal(f.editor.run(enter), true);
  assert.deepEqual(outline(f.editor.state.doc), [
    ["Paragraph", "alpha"],
    ["CodeBlock", ""],
    ["Paragraph", "omega"],
  ]);
  f.editor.type("x = 1");
  assert.match(f.markdownOf(), /```python\nx = 1\n```/);
  f.binding.destroy();
});

test("a block command on one line of a hard-break paragraph converts only that line", () => {
  const f = fixture("first\\\nsecond\\\nthird", { comment: "second" });
  const before = cursorsFor(f, ["first", "second", "third"]);
  f.editor.select(at(f.editor.state, "second", 2));
  assert.equal(f.editor.run(setTextblockType, Heading.of(1)), true);
  assert.deepEqual(outline(f.editor.state.doc), [
    ["Paragraph", "first"],
    ["h1", "second"],
    ["Paragraph", "third"],
  ]);
  assert.equal(f.markdownOf(), "first\n\n# second\n\nthird");
  assertSameCharacters(f, before);
  const [thread] = projectComments(f.replica.doc, f.comments);
  assert.equal(thread.selectionContext.status, "attached");
  assert.equal(thread.selectionContext.text, "second");
  // One undo puts the line back into the paragraph.
  f.editor.run(undo);
  assert.deepEqual(outline(f.editor.state.doc), [["Paragraph", "first<br>second<br>third"]]);
  f.binding.destroy();
});

test("a selection across lines splits at the surrounding breaks only", () => {
  const f = fixture("one\\\ntwo\\\nthree\\\nfour");
  const before = cursorsFor(f, ["one", "two", "three", "four"]);
  f.editor.select(at(f.editor.state, "two", 1), at(f.editor.state, "three", 2));
  assert.equal(f.editor.run(toggleList, BulletList), true);
  assert.deepEqual(outline(f.editor.state.doc), [
    ["Paragraph", "one"],
    ["BulletList", [["ListItem", [["Paragraph", "two<br>three"]]]]],
    ["Paragraph", "four"],
  ]);
  assertSameCharacters(f, before);
  f.binding.destroy();
});

test("a selection that ends at the start of the next line leaves that line alone", () => {
  const f = fixture("one\\\ntwo\\\nthree");
  // From the start of "two" to the start of "three", as a line selection reports it.
  f.editor.select(at(f.editor.state, "two"), at(f.editor.state, "three"));
  f.editor.run(toggleList, TaskList);
  assert.deepEqual(outline(f.editor.state.doc), [
    ["Paragraph", "one"],
    ["PagesTaskList", [["ListItem", [["Paragraph", "two"]]]]],
    ["Paragraph", "three"],
  ]);
  f.binding.destroy();
});

test("block commands keep whole-paragraph behavior without breaks or with all lines selected", () => {
  const f = fixture("one\\\ntwo");
  f.editor.select(at(f.editor.state, "one"), at(f.editor.state, "two", 3));
  f.editor.run(setTextblockType, Heading.of(2));
  assert.deepEqual(outline(f.editor.state.doc), [["h2", "one<br>two"]]);
  f.binding.destroy();
  const g = fixture("plain words");
  g.editor.select(at(g.editor.state, "words"));
  g.editor.run(setTextblockType, CodeBlock);
  assert.deepEqual(outline(g.editor.state.doc), [["CodeBlock", "plain words"]]);
  g.binding.destroy();
  // Paragraph on a paragraph line is a no-op and does not split.
  const h = fixture("one\\\ntwo");
  h.editor.select(at(h.editor.state, "two"));
  assert.equal(h.editor.run(setTextblockType, Paragraph), false);
  assert.deepEqual(outline(h.editor.state.doc), [["Paragraph", "one<br>two"]]);
  h.binding.destroy();
});

test("typing `text` makes inline code, and undo brings the backticks back", () => {
  const f = fixture("Run");
  f.editor.select(at(f.editor.state, "Run", 3));
  f.editor.type(" `npm test`");
  assert.equal(f.editor.state.doc.textContent(), "Run npm test");
  assert.equal(f.markdownOf(), "Run `npm test`");
  // Typing continues as prose.
  f.editor.type(" now");
  assert.equal(f.markdownOf(), "Run `npm test` now");
  f.editor.run(undo);
  f.editor.run(undo);
  assert.equal(f.editor.state.doc.textContent(), "Run `npm test`");
  assert.equal(f.markdownOf(), "Run \\`npm test\\`");
  f.binding.destroy();
});

test("inline code keeps the typed characters' Automerge identity", () => {
  const f = fixture("say");
  f.editor.select(at(f.editor.state, "say", 3));
  f.editor.type(" `hel");
  const before = cursorsFor(f, ["say ", "hel"]);
  f.editor.type("lo`");
  assertSameCharacters(f, before);
  const spans = A.spans(f.replica.doc, f.path).filter((span) => span.type === "text");
  assert.deepEqual(
    spans.map((span) => [span.value, span.marks ?? {}]),
    [
      ["say ", {}],
      ["hello", { code: true }],
    ],
  );
  f.binding.destroy();
});

test("backticks stay literal in code, empty spans, fences, and across breaks; only equation delimiters convert", () => {
  for (const [markdown, typed, expected] of [
    ["", "``", "\\`\\`"],
    ["", "` `", "\\` \\`"],
    ["", "```", "\\`\\`\\`"],
    ["", "spent $30 and $25", "spent $30 and $25"],
    ["", "$x$", "$x$"],
    ["", "$2x$", "$2x$"],
    ["", "$$x^2$$", "$$\nx^2\n$$"],
    ["", "Between $5-$10", "Between $5-$10"],
  ]) {
    const f = fixture(markdown);
    f.editor.select(1);
    f.editor.type(typed);
    assert.equal(f.markdownOf(), expected, typed);
    f.binding.destroy();
  }
  const g = fixture("```\nlet\n```");
  g.editor.select(at(g.editor.state, "let", 3));
  g.editor.type(" `a`");
  assert.equal(g.markdownOf(), "```\nlet `a`\n```");
  g.binding.destroy();
  const h = fixture("`open\\\nclose");
  h.editor.select(at(h.editor.state, "close", 5));
  h.editor.type("`");
  assert.ok(!h.editor.state.doc.content[0].content.some((n) => Code.isInSet(n.marks)));
  h.binding.destroy();
});

const codeText = (doc) => {
  const result = [];
  doc.iterate((node) => {
    if (node.isText && Code.isInSet(node.marks)) result.push(node.param);
  });
  return result;
};

test("an opening backtick after an odd run of backslashes stays literal", () => {
  for (const [typed, text, coded] of [
    ["\\`text`", "\\`text`", []],
    ["\\\\`text`", "\\\\text", ["text"]],
    ["\\\\\\`text`", "\\\\\\`text`", []],
  ]) {
    const f = fixture("");
    f.editor.select(1);
    f.editor.type(typed);
    assert.equal(f.editor.state.doc.textContent(), text, typed);
    assert.deepEqual(codeText(f.editor.state.doc), coded, typed);
    f.binding.destroy();
  }
});

// One keystroke through Wordgard's input-rule pipeline, without the Automerge
// binding, so the time is the rules' own cost.
const cpuMs = () => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
};
const bestCpuMs = (run) => {
  let best = Infinity;
  let value;
  for (let i = 0; i < 3; i++) {
    const start = cpuMs();
    value = run();
    best = Math.min(best, cpuMs() - start);
  }
  return { ms: best, value };
};

function keystroke(text, typed) {
  const base = GardState.create({
    doc: decode([{ type: "text", value: text }]).doc,
    config: editorConfig(),
  });
  const end = base.doc.length - 1;
  const { ms, value: state } = bestCpuMs(() => {
    let next = base;
    for (const tr of Transaction.append(
      next.update({
        changes: { from: end, insert: [Leaf.text(typed)] },
        selection: { anchor: end + typed.length },
        userEvent: "input.type",
      }),
    ))
      next = tr.state;
    return next;
  });
  return { ms, state };
}

test("long runs cost one linear pass per keystroke", () => {
  const run = 100_000;
  keystroke("`warm", "`");
  keystroke("a\n1", " ");
  const baseline = Math.max(keystroke("x".repeat(run), "y").ms, 2);
  const budget = Math.max(baseline * 15, 25);
  for (const [name, text, typed, coded] of [
    ["no closing backtick", "`" + "x".repeat(run), "y", 0],
    ["closing backtick", "`" + "x".repeat(run), "`", run],
    ["no opening backtick", "x".repeat(run), "`", 0],
    ["U+2028 run", "`" + "\u2028".repeat(run), "y", 0],
    ["U+2028 run closed", "`" + "\u2028".repeat(run), "`", 0],
    ["U+2029 run", "`" + "a\u2029".repeat(run / 2), "y", 0],
    ["U+2029 run closed", "`" + "a\u2029".repeat(run / 2), "`", run],
    ["backslash run", "\\".repeat(run) + "`x", "`", run % 2 ? 0 : 1],
    ["digits after a hard break", "a\n" + "1".repeat(run), " ", 0],
    ["hashes after a hard break", "a\n" + "#".repeat(run), " ", 0],
  ]) {
    const { ms, state } = keystroke(text, typed);
    assert.ok(
      ms < budget,
      `${name}: ${ms.toFixed(1)} ms CPU, budget ${budget.toFixed(1)} ms (baseline ${baseline.toFixed(1)} ms)`,
    );
    assert.equal(codeText(state.doc).join("").length, coded, name);
  }
});

// Text runs of the first textblock, as [text, mark names].
const markedRuns = (doc) => {
  const runs = [];
  doc.iterate((node) => {
    if (node.isText)
      runs.push([
        node.param,
        node.marks
          .map((mark) =>
            mark.type === Strong.type
              ? "strong"
              : mark.type === Emphasis.type
                ? "em"
                : mark.type === Strikethrough.type
                  ? "strike"
                  : mark.type === Code.type
                    ? "code"
                    : "other",
          )
          .sort(),
      ]);
  });
  return runs;
};

test("typing a closing delimiter marks the span: *em*, _em_, **strong**, ~~strike~~", () => {
  for (const [typed, runs, markdown] of [
    [
      "say *this*",
      [
        ["say ", []],
        ["this", ["em"]],
      ],
      "say *this*",
    ],
    [
      "say _this_",
      [
        ["say ", []],
        ["this", ["em"]],
      ],
      "say *this*",
    ],
    [
      "say **this**",
      [
        ["say ", []],
        ["this", ["strong"]],
      ],
      "say **this**",
    ],
    [
      "say ~~this~~",
      [
        ["say ", []],
        ["this", ["strike"]],
      ],
      "say ~~this~~",
    ],
    [
      "(*a b*)",
      [
        ["(", []],
        ["a b", ["em"]],
        [")", []],
      ],
      "(*a b*)",
    ],
    [
      "*one* and *two*",
      [
        ["one", ["em"]],
        [" and ", []],
        ["two", ["em"]],
      ],
      "*one* and *two*",
    ],
  ]) {
    const f = fixture("");
    f.editor.select(1);
    f.editor.type(typed);
    assert.deepEqual(markedRuns(f.editor.state.doc), runs, typed);
    assert.equal(f.markdownOf(), markdown, typed);
    f.binding.destroy();
  }
});

test("text typed after a converted span is not marked", () => {
  const f = fixture("");
  f.editor.select(1);
  f.editor.type("**bold** plain");
  assert.deepEqual(markedRuns(f.editor.state.doc), [
    ["bold", ["strong"]],
    [" plain", []],
  ]);
  f.binding.destroy();
});

test("delimiters inside words, code, escapes and unbalanced runs stay literal", () => {
  for (const typed of [
    "snake_case_name",
    "a_b_",
    "2*3*4",
    "x**y**",
    "a * not em*",
    "*not em *",
    "**",
    "~~~a~~~",
    "~one~",
    "\\*lit*",
    "*a **b*",
    "word*em*",
  ]) {
    const f = fixture("");
    f.editor.select(1);
    f.editor.type(typed);
    assert.ok(
      markedRuns(f.editor.state.doc).every(([, marks]) => marks.length === 0),
      `${typed}: ${JSON.stringify(markedRuns(f.editor.state.doc))}`,
    );
    f.binding.destroy();
  }
  // Inside a code block, nothing converts.
  const g = fixture("```\nlet\n```");
  g.editor.select(at(g.editor.state, "let", 3));
  g.editor.type(" *a* **b** ~~c~~ _d_");
  assert.equal(g.markdownOf(), "```\nlet *a* **b** ~~c~~ _d_\n```");
  g.binding.destroy();
  // A span that holds inline code does not convert either.
  const h = fixture("");
  h.editor.select(1);
  h.editor.type("*`x`*");
  assert.ok(markedRuns(h.editor.state.doc).some(([, marks]) => marks.includes("code")));
  assert.ok(!markedRuns(h.editor.state.doc).some(([, marks]) => marks.includes("em")));
  h.binding.destroy();
});

test("undo after a delimiter conversion restores the typed delimiters", () => {
  const f = fixture("");
  f.editor.select(1);
  f.editor.type("~~gone~~");
  assert.equal(f.markdownOf(), "~~gone~~");
  assert.ok(markedRuns(f.editor.state.doc).some(([, marks]) => marks.includes("strike")));
  f.editor.run(undo);
  assert.deepEqual(markedRuns(f.editor.state.doc), [["~~gone~~", []]]);
  f.binding.destroy();
});

test("the delimiter scan finds the nearest exact opener and refuses word-internal runs", () => {
  for (const [text, delimiter, expected] of [
    ["a **b**", "**", { open: 2, close: 5 }],
    ["**b*", "*", null],
    ["snake_case_", "_", null],
    ["x _y_", "_", { open: 2, close: 4 }],
    ["2*3*", "*", null],
    ["a ~~~b~~~", "~~", null],
    ["a * b*", "*", null],
    ["\\*x*", "*", null],
    ["\\\\*x*", "*", { open: 2, close: 4 }],
    ["***b**", "**", null],
    ["a **b** **c**", "**", { open: 8, close: 11 }],
  ])
    assert.deepEqual(delimitedSpan(text, delimiter), expected, `${text} ${delimiter}`);
  // A long line with no opener is one backward pass.
  const long = `${"x ".repeat(100_000)}y*`;
  const baseline = Math.max(bestCpuMs(() => long.split("*").length).ms, 2);
  const { ms, value } = bestCpuMs(() => delimitedSpan(long, "*"));
  assert.equal(value, null);
  const budget = Math.max(baseline * 25, 40);
  assert.ok(
    ms < budget,
    `delimitedSpan: ${ms.toFixed(1)} ms CPU, budget ${budget.toFixed(1)} ms (baseline ${baseline.toFixed(1)} ms)`,
  );
});

test("--- alone in a paragraph becomes a horizontal rule and round trips", () => {
  const f = fixture("");
  f.editor.select(1);
  f.editor.type("---");
  assert.ok(f.editor.state.doc.content.some((node) => node.type === HorizontalRule.type));
  assert.match(f.markdownOf(), /^---/);
  f.binding.destroy();
  // Not inside other text.
  const g = fixture("");
  g.editor.select(1);
  g.editor.type("a ---");
  assert.ok(!g.editor.state.doc.content.some((node) => node.type === HorizontalRule.type));
  g.binding.destroy();
});

test("emphasis delimiters typed one at a time inside URLs stay literal", () => {
  for (const typed of [
    "https://example.org/_draft_",
    "see https://example.org/_a_ now",
    "www.example.org/*x*",
    "(https://x.test/~~old~~)",
    "ftp://h/**b**",
  ]) {
    const f = fixture("");
    f.editor.select(1);
    f.editor.type(typed);
    assert.deepEqual(markedRuns(f.editor.state.doc), [[typed, []]], typed);
    f.binding.destroy();
  }
  // A URL elsewhere on the line doesn't stop a span outside it.
  const g = fixture("");
  g.editor.select(1);
  g.editor.type("https://x.test then _done_");
  assert.deepEqual(markedRuns(g.editor.state.doc), [
    ["https://x.test then ", []],
    ["done", ["em"]],
  ]);
  g.binding.destroy();
});

test("pasted <del> and <strike> tags read as strikethrough", async () => {
  const { Wordgard } = await import("wordgard/editor");
  const { pasteStrikethroughTags } = await import("./wordgard-shortcuts.ts");
  const state = GardState.create({ config: [...editorConfig(), pasteStrikethroughTags] });
  const filters = state.facet(Wordgard.clipboardInputHTMLFilter);
  const html = filters.reduce(
    (value, filter) => filter(value, state),
    '<p><del>a</del> <STRIKE class="x">b</STRIKE> <details>c</details> <delta>d</delta></p>',
  );
  assert.equal(html, '<p><s>a</s> <s class="x">b</s> <details>c</details> <delta>d</delta></p>');
});

test("typing -- makes an em dash, and Backspace right after brings back --", () => {
  const f = fixture("");
  f.editor.select(1);
  f.editor.type("a--b");
  assert.equal(f.markdownOf(), "a\u2014b");
  f.binding.destroy();
  const g = fixture("");
  g.editor.select(1);
  g.editor.type("a--");
  assert.equal(g.markdownOf(), "a\u2014");
  g.editor.run(deleteUnit, "backward");
  assert.equal(g.markdownOf(), "a--");
  assert.equal(g.editor.state.selection.head, 4);
  // A second Backspace deletes normally.
  g.editor.run(deleteUnit, "backward");
  assert.equal(g.markdownOf(), "a-");
  g.binding.destroy();
  // Backspace after other typing deletes the dash itself.
  const h = fixture("");
  h.editor.select(1);
  h.editor.type("a--x");
  h.editor.run(deleteUnit, "backward");
  h.editor.run(deleteUnit, "backward");
  assert.equal(h.markdownOf(), "a");
  h.binding.destroy();
  // Undo also restores the typed dashes.
  const u = fixture("");
  u.editor.select(1);
  u.editor.type("a--");
  u.editor.run(undo);
  assert.equal(u.markdownOf(), "a--");
  u.binding.destroy();
});

test("-- stays literal in inline code and code blocks", () => {
  const f = fixture("Run");
  f.editor.select(at(f.editor.state, "Run", 3));
  f.editor.type(" `npm`");
  // Caret back inside the code span, then type dashes there.
  f.editor.select(at(f.editor.state, "npm", 3));
  f.editor.dispatch({
    selection: GardSelection.Text.create({ anchor: at(f.editor.state, "npm", 3), marks: [Code] }),
  });
  f.editor.type("--");
  assert.equal(f.markdownOf(), "Run `npm--`");
  f.binding.destroy();
  const g = fixture("Run `npm x`");
  g.editor.select(at(g.editor.state, "npm", 3));
  g.editor.type("--");
  assert.match(g.markdownOf(), /`npm-- x`/);
  g.binding.destroy();
  const c = fixture("```\nx\n```");
  c.editor.select(at(c.editor.state, "x", 1));
  c.editor.type("--");
  assert.match(c.markdownOf(), /x--/);
  c.binding.destroy();
});

test("--- alone still makes a horizontal rule with the em dash rule", () => {
  const f = fixture("");
  f.editor.select(1);
  f.editor.type("--");
  assert.equal(f.editor.state.doc.textContent(), "--");
  f.editor.type("-");
  assert.ok(f.editor.state.doc.content.some((node) => node.type === HorizontalRule.type));
  f.binding.destroy();
});

test("agent edits containing -- are not rewritten", () => {
  const f = fixture("");
  f.editor.dispatch({ changes: { from: 1, to: 1, insert: [Leaf.text("a -- b")] } });
  assert.equal(f.markdownOf(), "a -- b");
  f.binding.destroy();
});

test("prefixing existing prose with an ordered-list marker keeps its text and anchors", () => {
  const f = fixture("Keep *these* words", { comment: "words" });
  const before = cursorsFor(f, ["Keep", "words"]);
  f.editor.select(at(f.editor.state, "Keep"));
  f.editor.type("1. ");
  assert.equal(f.markdownOf(), "1. Keep *these* words");
  assertSameCharacters(f, before);
  assert.equal(projectComments(f.replica.doc, f.comments)[0].selectionContext.status, "attached");
  f.binding.destroy();
});

test("typing a numbered prefix in an existing list label leaves it literal", () => {
  for (const source of ["- Label", "1. Label", "- [ ] Label"]) {
    const f = fixture(source);
    const list = f.editor.state.doc.content[0];
    f.editor.select(at(f.editor.state, "Label"));
    f.editor.type("1. ");
    const item = f.editor.state.doc.content[0].content[0];
    assert.equal(f.editor.state.doc.content[0].type, list.type);
    assert.equal(item.content[0].type.name, "Paragraph");
    assert.equal(item.textContent(), "1. Label");
    f.binding.destroy();
  }
});

test("numbering consecutive paragraphs joins them into a single list", () => {
  const f = fixture("First\n\nSecond");
  f.editor.select(at(f.editor.state, "First"));
  f.editor.type("1. ");
  f.editor.select(at(f.editor.state, "Second"));
  f.editor.type("2. ");
  assert.equal(f.markdownOf(), "1. First\n2. Second");
  f.binding.destroy();
});

test("promoting an item whose parent holds only the nested list removes the empty wrapper", () => {
  for (const first of ["- First", "1. First"]) {
    const f = fixture(first);
    f.editor.select(at(f.editor.state, "First", 5));
    f.editor.run(enter);
    const prefix = first.startsWith("-") ? "- " : "1. ";
    f.editor.type(prefix + "Second");
    f.editor.run(outdentListItem);
    assert.equal(f.markdownOf(), first + "\n" + (prefix === "- " ? "- " : "2. ") + "Second");
    f.binding.destroy();
  }
});

test("!=, <- and -> are drawn as symbols but stored as typed", () => {
  const f = fixture("a != b `x != y` c", { extra: displaySymbols });
  const pairs = symbolRanges(f.editor.state.doc).map(([, , pair]) => pair);
  assert.deepEqual(pairs, ["!="]);
  assert.equal(f.markdownOf(), "a != b `x != y` c");
  f.editor.select(at(f.editor.state, " c", 2));
  f.editor.type(" d->e<-f");
  assert.equal(f.markdownOf(), "a != b `x != y` c d->e<-f");
  assert.equal(f.editor.state.doc.textContent(), "a != b x != y c d->e<-f");
  assert.deepEqual(
    symbolRanges(f.editor.state.doc).map(([, , pair]) => pair),
    ["!=", "->", "<-"],
  );
  f.binding.destroy();
  const c = fixture("```\na != b\n```", { extra: displaySymbols });
  assert.equal(symbolRanges(c.editor.state.doc).length, 0);
  c.binding.destroy();
});

test("the caret steps over a drawn symbol as one unit", () => {
  const f = fixture("a!=b", { extra: displaySymbols });
  const bang = at(f.editor.state, "!=");
  // Arrow right from before the symbol lands after it, not between `!` and `=`.
  f.editor.select(bang);
  f.editor.select(bang + 1);
  assert.equal(f.editor.state.selection.head, bang + 2);
  // Arrow left from after it lands before it.
  f.editor.select(bang + 1);
  assert.equal(f.editor.state.selection.head, bang);
  // Typing right after the symbol keeps the caret after the typed character.
  f.editor.select(bang + 2);
  f.editor.type("c");
  assert.equal(f.editor.state.selection.head, bang + 3);
  assert.equal(f.editor.state.doc.textContent(), "a!=cb");
  // Shift+Right into the symbol extends over both stored characters.
  f.editor.select(bang - 1);
  f.editor.select(bang - 1, bang + 1);
  const { from, to } = f.editor.state.selection;
  assert.deepEqual([from, to], [bang - 1, bang + 2]);
  f.binding.destroy();
});
