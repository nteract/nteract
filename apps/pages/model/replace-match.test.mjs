import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import {
  createPageData,
  initializePage,
  applyPageOperation,
  orderedBlockIds,
  projectPage,
} from "./page.ts";
import { projectComments } from "./comments.ts";
import { comment, newCommentsDoc } from "./comments-test-support.mjs";
import { richDoc, textPath } from "./richtext.ts";
import { MAX_PASSAGE_BLOCK_LENGTH, textSplices } from "./replace-match.ts";
import { nodeAddresses } from "./addresses.ts";

function fixture(markdown) {
  let doc = A.from(createPageData({ pageId: "page_fixture", title: "Original" }));
  doc = A.change(doc, (draft) => initializePage(draft, markdown));
  return { doc, id: orderedBlockIds(doc)[0] };
}
function replace(doc, id, input) {
  let result;
  const after = A.change(doc, (draft) => {
    result = applyPageOperation(draft, {
      operation: "edit_page",
      arguments: {
        operations: [{ op: "replace_match", node_id: nodeAddresses(doc, id)[0], ...input }],
      },
    });
  });
  return { after, result };
}

test("visible text replacement crosses marks while preserving untouched marks, objects, and comment anchors", () => {
  let { doc, id } = fixture(
    "Before **hello** *world* — [🌊 passage](https://example.com).\n\nLater.",
  );
  const { comments } = comment(
    doc,
    newCommentsDoc(),
    { action: "add", block_id: id, selected_text: "🌊 passage", body: "Keep this" },
    { principal: "user:one", displayName: "Kyle", driver: "Browser" },
  );
  const object = A.getObjectId(doc.blocks[id], "richText");
  const cursor = A.getCursor(doc, textPath(id), doc.blocks[id].richText.indexOf("🌊"));
  const markers = A.spans(doc.blocks[id], ["richText"]).filter((span) => span.type === "block");
  const { after, result } = replace(doc, id, { match_text: "hello world", replacement: "friends" });
  const [{ warnings, ...edit }] = result.edits;
  assert.deepEqual(edit, { op: "replace_match", node_id: nodeAddresses(doc, id)[0], matched: 1 });
  // Neither mark covered the whole match, so neither survives; the receipt says so.
  assert.deepEqual(
    warnings.map(({ code, marks }) => ({ code, marks })),
    [{ code: "marks_dropped", marks: ["strong", "em"] }],
  );
  assert.equal(A.getObjectId(after.blocks[id], "richText"), object);
  assert.equal(
    A.getCursorPosition(after, textPath(id), cursor),
    after.blocks[id].richText.indexOf("🌊"),
  );
  assert.deepEqual(
    A.spans(after.blocks[id], ["richText"]).filter((span) => span.type === "block"),
    markers,
  );
  assert.equal(projectComments(after, comments)[0].selectionContext.text, "🌊 passage");
  assert.equal(projectComments(after, comments)[0].selectionContext.status, "attached");
  assert.ok(projectPage(after).blocks[0].markdown.includes("[🌊 passage](https://example.com)"));
  assert.match(
    richDoc(after.blocks[id]).textContent({ blockSeparator: "", leafText: "" }),
    /Before friends — 🌊 passage.Later./,
  );
  richDoc(after.blocks[id]).schema.validate(richDoc(after.blocks[id]));
});

// A comment on `selected_text`, then one replace_match; returns the anchor's
// projection afterwards.
function anchorAfter(markdown, selected_text, input) {
  const { doc, id } = fixture(markdown);
  const { comments } = comment(doc, newCommentsDoc(), {
    action: "add",
    block_id: id,
    selected_text,
    body: "Keep this",
  });
  const { after } = replace(doc, id, input);
  return { after, context: projectComments(after, comments)[0].selectionContext };
}

test("anchors on words the replacement keeps survive, including a no-op replacement", () => {
  const expanded = anchorAfter("The room has oak table legs in it.", "oak table legs", {
    match_text: "oak table legs in it",
    replacement: "oak table legs and chairs in it",
  });
  assert.equal(
    projectPage(expanded.after).blocks[0].markdown,
    "The room has oak table legs and chairs in it.",
  );
  assert.equal(expanded.context.status, "attached");
  assert.equal(expanded.context.text, "oak table legs");

  const unchanged = anchorAfter("The room has oak table legs in it.", "oak table legs", {
    match_text: "oak table legs in it",
    replacement: "oak table legs in it",
  });
  assert.equal(unchanged.context.status, "attached");
  assert.equal(unchanged.context.text, "oak table legs");
  assert.equal(
    projectPage(unchanged.after).blocks[0].markdown,
    "The room has oak table legs in it.",
  );
});

test("an anchor on a changed word detaches; one that starts in it shrinks to the words left", () => {
  const changed = anchorAfter("The room has oak table legs in it.", "table", {
    match_text: "oak table legs",
    replacement: "oak desk legs",
  });
  assert.equal(projectPage(changed.after).blocks[0].markdown, "The room has oak desk legs in it.");
  assert.equal(changed.context.status, "detached");

  const shrunk = anchorAfter("The room has oak table legs in it.", "table legs", {
    match_text: "oak table legs",
    replacement: "oak desk legs",
  });
  assert.equal(shrunk.context.status, "attached");
  assert.equal(shrunk.context.text, " legs");
});

test("removing the tail of a commented passage shrinks it to surviving text", () => {
  const { context } = anchorAfter(
    "So it looks like the Page is broken.",
    "So it looks like the Page is broken",
    {
      match_text: "So it looks like the Page is broken.",
      replacement: "So it looks like the Page lost your edit.",
    },
  );
  assert.equal(context.status, "attached");
  // replace_match keeps the space between “is” and “broken”. Text inserted
  // inside the surviving range stays in the contiguous quote.
  assert.equal(context.text, "So it looks like the Page lost ");

  const emoji = anchorAfter("🌈 broken 🌈", "🌈 broken", {
    match_text: " broken",
    replacement: " repaired",
  });
  assert.equal(emoji.context.text, "🌈 ");

  const blockEnd = anchorAfter("Start 🌈broken", "🌈broken", {
    match_text: "broken",
    replacement: "new",
  });
  assert.equal(blockEnd.context.text, "🌈");
});

test("a typo fix inside a commented word keeps the anchor on the characters it had", () => {
  const plural = anchorAfter("The room has oak table legs in it.", "table", {
    match_text: "oak table legs",
    replacement: "oak tables legs",
  });
  assert.equal(projectPage(plural.after).blocks[0].markdown, "The room has oak tables legs in it.");
  assert.equal(plural.context.status, "attached");
  assert.equal(plural.context.text, "table");

  const spelling = anchorAfter("The room has oak tabel legs in it.", "oak tabel legs", {
    match_text: "oak tabel legs",
    replacement: "oak table legs",
  });
  assert.equal(spelling.context.status, "attached");
  assert.equal(spelling.context.text, "oak table legs");
});

test("textSplices keeps shared words, never splits a grapheme, and spans the changed words", () => {
  const splices = (before, after) => textSplices(before, after).splices;
  assert.deepEqual(textSplices("same", "same"), { splices: [], changed: null });
  assert.deepEqual(textSplices("oak table legs in it", "oak table legs and chairs in it"), {
    splices: [{ at: 15, remove: 0, insert: "and chairs " }],
    changed: { start: 15, end: 26 },
  });
  assert.deepEqual(textSplices("old words", "new phrase"), {
    splices: [
      { at: 0, remove: 3, insert: "new" },
      { at: 4, remove: 5, insert: "phrase" },
    ],
    changed: { start: 0, end: 10 },
  });
  // The splice is narrowed to the letters that differ; the changed span is the word.
  assert.deepEqual(textSplices("Monday", "Tuesday"), {
    splices: [{ at: 0, remove: 3, insert: "Tues" }],
    changed: { start: 0, end: 7 },
  });
  assert.deepEqual(splices("table", "tables"), [{ at: 5, remove: 0, insert: "s" }]);
  assert.deepEqual(textSplices("drop it", ""), {
    splices: [{ at: 0, remove: 7, insert: "" }],
    changed: { start: 0, end: 0 },
  });
  // 😀 and 😁 share a high surrogate; the whole pair is replaced.
  assert.deepEqual(splices("a 😀 b", "a 😁 b"), [{ at: 2, remove: 2, insert: "😁" }]);
  assert.deepEqual(splices("🌊", "🌋"), [{ at: 0, remove: 2, insert: "🌋" }]);
  assert.deepEqual(splices("x🌊", "y🌊"), [{ at: 0, remove: 1, insert: "y" }]);
  // A decomposed accent is part of its letter's cluster: the cluster changes whole.
  assert.deepEqual(splices("caf\u0065\u0301 au lait", "caf\u006f\u0301 au lait"), [
    { at: 3, remove: 2, insert: "o\u0301" },
  ]);
  // A ZWJ family and a flag pair are one cluster each, even when they share code points.
  assert.deepEqual(splices("hi 👨‍👩‍👧!", "hi 👨‍👩‍👦!"), [{ at: 3, remove: 8, insert: "👨‍👩‍👦" }]);
  assert.deepEqual(splices("from 🇺🇸", "from 🇺🇦"), [{ at: 5, remove: 4, insert: "🇺🇦" }]);
  for (const [before, after] of [
    ["a 😀 b", "a 😁 b"],
    ["🌊 Keep 🌳 target", "🌊 Keep 🪴 garden"],
    ["caf\u0065\u0301", "caf\u006f\u0301"],
    ["👨‍👩‍👧 🇺🇸", "👨‍👩‍👦 🇺🇦"],
    ["x".repeat(5000), "y".repeat(5000)],
  ]) {
    let text = before;
    for (const splice of splices(before, after).reverse())
      text = text.slice(0, splice.at) + splice.insert + text.slice(splice.at + splice.remove);
    assert.equal(text, after);
  }
});

test("a comment on an accented letter detaches when the letter changes, instead of clinging to the accent", () => {
  const { context } = anchorAfter("Order a caf\u0065\u0301 au lait.", "\u0065\u0301", {
    match_text: "caf\u0065\u0301 au lait",
    replacement: "caf\u006f\u0301 au lait",
  });
  assert.equal(context.status, "detached");
  const kept = anchorAfter("Order a caf\u0065\u0301 au lait.", "caf\u0065\u0301", {
    match_text: "caf\u0065\u0301 au lait",
    replacement: "caf\u0065\u0301 con leche",
  });
  assert.equal(kept.context.status, "attached");
  assert.equal(kept.context.text, "caf\u0065\u0301");
});

test("a match_text that cuts a character is refused, for replace_match and format_match alike", () => {
  const family = "👨‍👩‍👧";
  const flag = "🇺🇸";
  for (const [markdown, match_text, where] of [
    ["Order a caf\u0065\u0301 au lait.", "cafe", "ends"],
    ["Order a caf\u0065\u0301 au lait.", "\u0301 au", "starts"],
    [`The ${family} waved.`, `The ${family.slice(0, 2)}`, "ends"],
    [`The ${family} waved.`, `${family.slice(-2)} waved`, "starts"],
    [`From ${flag} with love.`, `From ${flag.slice(0, 2)}`, "ends"],
    [`From ${flag} with love.`, `${flag.slice(2)} with`, "starts"],
  ]) {
    const { doc, id } = fixture(markdown);
    const heads = A.getHeads(doc);
    const raw = doc.blocks[id].richText;
    assert.ok(
      raw.includes(match_text),
      "the cut text is a substring, so only the check refuses it",
    );
    assert.throws(
      () => replace(doc, id, { match_text, replacement: "x" }),
      new RegExp(
        `replace_match match_text ${where} inside a character; include the whole character`,
      ),
    );
    assert.throws(
      () =>
        A.change(doc, (draft) =>
          applyPageOperation(draft, {
            operation: "edit_page",
            arguments: {
              operations: [
                {
                  op: "format_match",
                  node_id: nodeAddresses(doc, id)[0],
                  match_text,
                  add: { strong: true },
                },
              ],
            },
          }),
        ),
      new RegExp(`format_match match_text ${where} inside a character`),
    );
    assert.deepEqual(A.getHeads(doc), heads);
    assert.equal(doc.blocks[id].richText, raw);
  }
  // Whole characters at either end are fine, including the accent's letter.
  const { doc, id } = fixture(`Order a caf\u0065\u0301 ${family} ${flag} au lait.`);
  const { after } = replace(doc, id, {
    match_text: `caf\u0065\u0301 ${family} ${flag}`,
    replacement: `th\u0065\u0301 ${family} 🇺🇦`,
  });
  assert.equal(
    richDoc(after.blocks[id]).textContent({ blockSeparator: "", leafText: "" }),
    `Order a th\u0065\u0301 ${family} 🇺🇦 au lait.`,
  );
  const anchored = anchorAfter("Order a caf\u0065\u0301 au lait.", "caf\u0065\u0301", {
    match_text: "caf\u0065\u0301",
    replacement: "caf\u0065\u0301s",
  });
  assert.equal(anchored.context.status, "attached");
  assert.equal(anchored.context.text, "caf\u0065\u0301");
});

test("an edit past the diff budget is split at words unique to both sides, so interior anchors survive", () => {
  const before = `${"old ".repeat(501)}KEEP ${"old ".repeat(500)}`.trim();
  const after = `${"new ".repeat(501)}KEEP ${"new ".repeat(500)}`.trim();
  const { splices, changed } = textSplices(before, after);
  assert.equal(splices.length, 1001, "one splice per changed word");
  assert.ok(splices.every((splice) => splice.remove === 3 && splice.insert === "new"));
  assert.deepEqual(changed, { start: 0, end: after.length });
  const { after: doc, context } = anchorAfter(before, "KEEP", {
    match_text: before,
    replacement: after,
  });
  assert.equal(context.status, "attached");
  assert.equal(context.text, "KEEP");
  assert.equal(projectPage(doc).blocks[0].markdown, after);
});

test("an edit past the diff budget with nothing unique to split on is refused, and the batch rolls back", () => {
  const before = "w ".repeat(3000).trim();
  const after = "v ".repeat(3000).trim();
  assert.throws(() => textSplices(before, after), {
    code: "replace_match_too_large",
    status: 400,
    message: /smaller replace_match operations/,
  });
  const { doc, id } = fixture(before);
  const heads = A.getHeads(doc);
  assert.throws(() => replace(doc, id, { match_text: before, replacement: after }), {
    code: "replace_match_too_large",
  });
  assert.deepEqual(A.getHeads(doc), heads);
});

test("unchanged words inside the match keep their own marks; inserted text gets the shared ones", () => {
  for (const [source, input, expected] of [
    [
      "Before **keep old** words after.",
      { match_text: "old words", replacement: "old phrase" },
      "Before **keep old** phrase after.",
    ],
    [
      "Before **old words** after.",
      { match_text: "old words", replacement: "new words" },
      "Before **new words** after.",
    ],
    [
      'Before [old words](https://example.com "Title") after.',
      { match_text: "old words", replacement: "old phrase" },
      'Before [old phrase](https://example.com "Title") after.',
    ],
  ]) {
    const { doc, id } = fixture(source);
    const { after } = replace(doc, id, input);
    assert.equal(projectPage(after).blocks[0].markdown, expected, source);
    richDoc(after.blocks[id]).schema.validate(richDoc(after.blocks[id]));
  }
});

test("context disambiguates repeated visible text without becoming replacement content", () => {
  const { doc, id } = fixture("First apple, middle apple, last apple.");
  const { after } = replace(doc, id, {
    match_text: "apple",
    replacement: "pear",
    context_before: "middle",
    context_after: ", last",
  });
  assert.equal(projectPage(after).blocks[0].markdown, "First apple, middle pear, last apple.");
});

test("UTF-16 offsets preserve emoji and reject unpaired surrogate input", () => {
  const { doc, id } = fixture("🌊 Keep 🌳 target and 🌞 tail.");
  const { after } = replace(doc, id, { match_text: "🌳 target", replacement: "🪴 garden" });
  assert.equal(projectPage(after).blocks[0].markdown, "🌊 Keep 🪴 garden and 🌞 tail.");
  for (const input of [
    { match_text: "\ud83c", replacement: "x" },
    { match_text: "target", replacement: "\ud800" },
    { match_text: "target", replacement: "x", context_before: "\udc00" },
  ])
    assert.throws(() => replace(A.clone(doc), id, input), /unpaired surrogate/);
});

test("zero, ambiguous, overlapping and contextual misses reject the whole batch", () => {
  for (const input of [
    { match_text: "missing", replacement: "x" },
    { match_text: "apple", replacement: "x" },
    { match_text: "apple", replacement: "x", context_before: "missing" },
    { match_text: "aa", replacement: "x" },
  ]) {
    const { doc, id } = fixture("apple apple aaa");
    const before = A.getHeads(doc);
    assert.throws(
      () =>
        A.change(doc, (draft) =>
          applyPageOperation(draft, {
            operation: "edit_page",
            arguments: {
              operations: [
                { op: "set_title", title: "Must roll back" },
                { op: "replace_match", node_id: nodeAddresses(doc, id)[0], ...input },
              ],
            },
          }),
        ),
      /found 0 matches|exactly one is required/,
    );
    assert.deepEqual(A.getHeads(doc), before);
    assert.equal(doc.title, "Original");
    assert.equal(projectPage(doc).blocks[0].markdown, "apple apple aaa");
  }
});

test("rich structural markers and embedded nodes cannot be matched or deleted", () => {
  for (const markdown of [
    "before\n\nafter",
    "before ![image](https://example.com/image.png) after",
    "before  \nafter",
  ]) {
    const { doc, id } = fixture(markdown);
    const raw = doc.blocks[id].richText;
    assert.ok(raw.includes("\ufffc"));
    assert.throws(
      () => replace(A.clone(doc), id, { match_text: raw, replacement: "flatten" }),
      /found 0 matches/,
    );
    assert.throws(
      () => replace(A.clone(doc), id, { match_text: "\ufffc", replacement: "" }),
      /found 0 matches/,
    );
    assert.throws(
      () =>
        replace(A.clone(doc), id, {
          match_text: "after",
          replacement: "changed",
          context_before: "before",
        }),
      /found 0 matches/,
    );
    assert.equal(doc.blocks[id].richText, raw);
  }
});

test("replacement is literal text, can delete a match, and leaves the next paragraph intact", () => {
  const { doc, id } = fixture("Keep word here.\n\nOther paragraph.");
  const { after } = replace(doc, id, { match_text: "word", replacement: "**literal** $1" });
  assert.ok(
    richDoc(after.blocks[id])
      .textContent({ blockSeparator: "", leafText: "" })
      .includes("**literal** $1"),
  );
  const deleted = replace(after, id, { match_text: "**literal** $1 ", replacement: "" }).after;
  assert.equal(projectPage(deleted).blocks[0].markdown, "Keep here.\n\nOther paragraph.");
});

test("targeted replacement merges with concurrent edits to untouched characters", () => {
  const { doc, id } = fixture("First target. Last text.");
  const left = replace(A.clone(doc), id, { match_text: "target", replacement: "edited" }).after;
  const right = A.change(A.clone(doc), (draft) =>
    A.splice(draft, textPath(id), draft.blocks[id].richText.indexOf("Last"), 0, "New "),
  );
  const merged = A.merge(left, right);
  assert.equal(projectPage(merged).blocks[0].markdown, "First edited. New Last text.");
});

test("matching rejects malformed or unbounded requests before editing", () => {
  const { doc, id } = fixture("small");
  for (const input of [
    { match_text: "", replacement: "x" },
    { match_text: null, replacement: "x" },
    { match_text: "small" },
    { match_text: "small", replacement: "x", context_before: 1 },
    { match_text: "small", replacement: "x".repeat(262145) },
  ])
    assert.throws(() => replace(A.clone(doc), id, input));
  const many = fixture("a".repeat(10001));
  assert.throws(
    () => replace(many.doc, many.id, { match_text: "a", replacement: "b" }),
    /Too many matches/,
  );
});

test("whole formatted runs preserve their shared marks, including link destinations and titles", () => {
  for (const [source, expected] of [
    ["Before **old words** after.", "Before **new phrase** after."],
    ["Before *old words* after.", "Before *new phrase* after."],
    ["Before `old words` after.", "Before `new phrase` after."],
    [
      'Before [old words](https://example.com "Title") after.',
      'Before [new phrase](https://example.com "Title") after.',
    ],
    [
      'Before [**old words**](https://example.com "Title") after.',
      'Before [**new phrase**](https://example.com "Title") after.',
    ],
  ]) {
    const { doc, id } = fixture(source);
    const { after } = replace(doc, id, { match_text: "old words", replacement: "new phrase" });
    assert.equal(projectPage(after).blocks[0].markdown, expected, source);
    richDoc(after.blocks[id]).schema.validate(richDoc(after.blocks[id]));
  }
});

test("replacement at either link boundary stays linked without absorbing adjacent text", () => {
  for (const [match_text, expected] of [
    ["old", '[new words](https://example.com "Title")'],
    ["words", '[old new](https://example.com "Title")'],
  ]) {
    const { doc, id } = fixture('Before [old words](https://example.com "Title") after.');
    const { after } = replace(doc, id, { match_text, replacement: "new" });
    assert.equal(projectPage(after).blocks[0].markdown, `Before ${expected} after.`);
    const mark = A.marks(after, textPath(id)).find((value) => value.name === "link");
    assert.equal(
      after.blocks[id].richText.slice(mark.start, mark.end),
      "old" === match_text ? "new words" : "old new",
    );
  }
});

test("a marked word replaced whole keeps its mark, as retyping it would; neighbors are untouched", () => {
  // Each word is replaced within its own run, so each run continues through
  // the new word and nothing is reported.
  for (const [source, expected] of [
    ["Before **old** *words* after.", "Before **new** *phrase* after."],
    ["Before **keep old** words after.", "Before **keep new** phrase after."],
    [
      'Before [old **words**](https://example.com "Title") after.',
      'Before [new **phrase**](https://example.com "Title") after.',
    ],
    [
      "Before [old](https://example.com) words after.",
      "Before [new](https://example.com) phrase after.",
    ],
  ]) {
    const { doc, id } = fixture(source);
    const { after, result } = replace(doc, id, {
      match_text: "old words",
      replacement: "new phrase",
    });
    assert.equal(projectPage(after).blocks[0].markdown, expected, source);
    assert.deepEqual(
      result.edits,
      [{ op: "replace_match", node_id: nodeAddresses(doc, id)[0], matched: 1 }],
      source,
    );
    richDoc(after.blocks[id]).schema.validate(richDoc(after.blocks[id]));
  }
  // Rewritten as one run, the marks are crossed: the new text is plain and
  // every partial mark is reported.
  for (const [source, expected, dropped] of [
    ["Before **old** *words* after.", "Before brand-new after.", ["strong", "em"]],
    ["Before **keep old** words after.", "Before **keep** brand-new after.", ["strong"]],
    ["Before [old](https://example.com) words after.", "Before brand-new after.", ["link"]],
  ]) {
    const { doc, id } = fixture(source);
    const { after, result } = replace(doc, id, {
      match_text: "old words",
      replacement: "brand-new",
    });
    assert.equal(projectPage(after).blocks[0].markdown, expected, source);
    const [edit] = result.edits;
    assert.equal(edit.warnings.length, 1, source);
    assert.equal(edit.warnings[0].code, "marks_dropped");
    assert.deepEqual(edit.warnings[0].marks, dropped, source);
  }
});

test("text inserted inside a mark run continues it; the audit repro stays code with no warning", () => {
  // Both code spans sit inside the match, neither covers it; each insertion
  // lands strictly inside one, so the run continues through the new letters.
  const { doc, id } = fixture("The `rotate()` helper is in `worker/keys.mjs`.");
  const match_text = "The rotate() helper is in worker/keys.mjs.";
  const replacement = "The rotateKey() helper is in worker/signing-keys.mjs.";
  const { after, result } = replace(doc, id, { match_text, replacement });
  assert.equal(
    projectPage(after).blocks[0].markdown,
    "The `rotateKey()` helper is in `worker/signing-keys.mjs`.",
  );
  assert.deepEqual(result.edits, [
    { op: "replace_match", node_id: nodeAddresses(doc, id)[0], matched: 1 },
  ]);
  richDoc(after.blocks[id]).schema.validate(richDoc(after.blocks[id]));

  // A word changed inside a link keeps the href; the link is partial to the match.
  const linked = fixture('See [the old words here](https://example.com "Title") now.');
  const relinked = replace(linked.doc, linked.id, {
    match_text: "See the old words here now.",
    replacement: "See the new words here now.",
  });
  assert.equal(
    projectPage(relinked.after).blocks[0].markdown,
    'See [the new words here](https://example.com "Title") now.',
  );
  assert.equal(relinked.result.edits[0].warnings, undefined);

  // A whole word replaced inside a bold run stays bold; two words, too.
  const bold = fixture("Say **one two three** now.");
  const rebold = replace(bold.doc, bold.id, {
    match_text: "Say one two three now.",
    replacement: "Say one 2 3 now.",
  });
  assert.equal(projectPage(rebold.after).blocks[0].markdown, "Say **one 2 3** now.");
  assert.equal(rebold.result.edits[0].warnings, undefined);
});

test("replace_match reports partial marks that inserted text started at, ended at or crossed", () => {
  // An insertion at the end of a bold run stays plain, and the run is reported.
  const edge = fixture("Some **bold** rest.");
  const extended = replace(edge.doc, edge.id, {
    match_text: "bold rest",
    replacement: "bolder rest",
  });
  assert.equal(projectPage(extended.after).blocks[0].markdown, "Some **bold**er rest.");
  assert.deepEqual(extended.result.edits[0].warnings, [
    {
      code: "marks_dropped",
      marks: ["strong"],
      ranges: [{ mark: "strong", start: 0, end: 4 }],
      suggested_action:
        "The replacement is plain where these marks covered only part of the match. If it should keep them, apply format_match over the right ranges of the new text.",
    },
  ]);
  // A replacement that crosses a mark's edge is plain there, and the run is
  // reported with the range it covered in match_text.
  const crossing = fixture("Call `rotate()` now.");
  const crossed = replace(crossing.doc, crossing.id, {
    match_text: "rotate() now",
    replacement: "rotateNow",
  });
  assert.equal(projectPage(crossed.after).blocks[0].markdown, "Call `rotate`Now.");
  const [warning] = crossed.result.edits[0].warnings;
  assert.deepEqual(warning.marks, ["code"]);
  assert.deepEqual(warning.ranges, [{ mark: "code", start: 0, end: 8 }]);
  // Two code spans rewritten away together are both reported.
  const match_text = "The rotate() helper is in worker/keys.mjs.";
  const both = fixture("The `rotate()` helper is in `worker/keys.mjs`.");
  const rewritten = replace(both.doc, both.id, { match_text, replacement: "Rewritten entirely" });
  assert.equal(projectPage(rewritten.after).blocks[0].markdown, "Rewritten entirely");
  assert.deepEqual(rewritten.result.edits[0].warnings[0].ranges, [
    { mark: "code", start: 4, end: 12 },
    { mark: "code", start: 26, end: 41 },
  ]);
  for (const range of rewritten.result.edits[0].warnings[0].ranges)
    assert.ok(["rotate()", "worker/keys.mjs"].includes(match_text.slice(range.start, range.end)));

  // A mark reaching past the match is clamped to the part it covered.
  const partial = fixture("Before **keep old** words after.");
  const clamped = replace(partial.doc, partial.id, { match_text: "old words", replacement: "x" });
  assert.deepEqual(clamped.result.edits[0].warnings[0].ranges, [
    { mark: "strong", start: 0, end: 3 },
  ]);

  // Marks shared by the whole match are kept, so nothing is reported; nor is
  // anything reported when the match is deleted, or when the partial mark's
  // own words didn't change: it still covers every character it did.
  for (const [source, input, expected] of [
    [
      "Before `old words` after.",
      { match_text: "old words", replacement: "new phrase" },
      "Before `new phrase` after.",
    ],
    [
      "Before plain words after.",
      { match_text: "plain words", replacement: "new phrase" },
      "Before new phrase after.",
    ],
    [
      "Before **old** *words* after.",
      { match_text: "old words", replacement: "" },
      "Before  after.",
    ],
    [
      "Before **keep old** words after.",
      { match_text: "old words", replacement: "old phrase" },
      "Before **keep old** phrase after.",
    ],
    [
      "The `rotate()` helper is in `worker/keys.mjs`.",
      { match_text: "helper is in", replacement: "helper lives in" },
      "The `rotate()` helper lives in `worker/keys.mjs`.",
    ],
    [
      "The `rotate()` helper is in `worker/keys.mjs`.",
      { match_text, replacement: "The rotate() helper is in worker/keys.mjs!" },
      "The `rotate()` helper is in `worker/keys.mjs`!",
    ],
  ]) {
    const kept = fixture(source);
    const { after: quietAfter, result: quiet } = replace(kept.doc, kept.id, input);
    assert.equal(projectPage(quietAfter).blocks[0].markdown, expected, source);
    assert.equal(quiet.edits[0].warnings, undefined, source);
  }
});

test("mark reconciliation merges with a peer edit to untouched neighboring text", () => {
  const { doc, id } = fixture('Before [old **words**](https://example.com "Title") after.');
  const afterOffset = doc.blocks[id].richText.indexOf("after");
  const cursor = A.getCursor(doc, textPath(id), afterOffset);
  const tool = replace(A.clone(doc), id, {
    match_text: "old words",
    replacement: "new phrase",
  }).after;
  const human = A.change(A.clone(doc), (draft) =>
    A.splice(draft, textPath(id), afterOffset, 0, "still "),
  );
  const merged = A.merge(tool, human);
  assert.equal(
    projectPage(merged).blocks[0].markdown,
    'Before [new **phrase**](https://example.com "Title") still after.',
  );
  assert.equal(
    A.getCursorPosition(merged, textPath(id), cursor),
    merged.blocks[id].richText.indexOf("after"),
  );
  assert.deepEqual(
    A.getHeads(A.merge(A.clone(human), A.clone(tool))).sort(),
    A.getHeads(merged).sort(),
  );
});

test("a passage edit refuses a block longer than MAX_PASSAGE_BLOCK_LENGTH", () => {
  const paragraphs = Array.from(
    { length: 7500 },
    (_, i) => `Paragraph p${i}q says what it says.`,
  ).join("\n\n");
  const { doc, id } = fixture(paragraphs);
  assert.ok(doc.blocks[id].richText.length > MAX_PASSAGE_BLOCK_LENGTH);
  assert.throws(
    () => replace(doc, id, { match_text: "p7499q", replacement: "last" }),
    /Block is too large for replace_match/,
  );
});

test("match_zero stays strict and hints plain visible text when stripping Markdown delimiters matches once", () => {
  const { doc, id } = fixture("Keep **bold** and `code` here");
  const nodeId = nodeAddresses(doc, id)[0];
  const beforeHeads = A.getHeads(doc);

  assert.throws(
    () => replace(doc, id, { match_text: "**bold**", replacement: "strong" }),
    (error) =>
      error?.editReason === "match_zero" &&
      error.message.includes("found 0 matches") &&
      error.message.includes('Plain visible text "bold" matches once in this node.'),
  );
  assert.deepEqual(A.getHeads(doc), beforeHeads);
  assert.equal(projectPage(doc).blocks[0].markdown, "Keep **bold** and `code` here");

  assert.throws(
    () =>
      A.change(doc, (draft) => {
        applyPageOperation(draft, {
          operation: "edit_page",
          arguments: {
            operations: [
              { op: "format_match", node_id: nodeId, match_text: "`code`", add: { strong: true } },
            ],
          },
        });
      }),
    (error) =>
      error?.editReason === "match_zero" &&
      error.message.includes("found 0 matches") &&
      error.message.includes('Plain visible text "code" matches once in this node.'),
  );

  // No hint when stripped text matches 0 times.
  assert.throws(
    () => replace(doc, id, { match_text: "**missing**", replacement: "other" }),
    (error) =>
      error?.editReason === "match_zero" &&
      error.message.includes("found 0 matches") &&
      !error.message.includes("Plain visible text"),
  );

  // No hint when stripped text matches more than once.
  const dup = fixture("Repeat **bold** and **bold** again");
  assert.throws(
    () => replace(dup.doc, dup.id, { match_text: "**bold**", replacement: "strong" }),
    (error) =>
      error?.editReason === "match_zero" &&
      error.message.includes("found 0 matches") &&
      !error.message.includes("Plain visible text"),
  );
});
