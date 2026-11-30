import assert from "node:assert/strict";
import test from "node:test";
import { Decoration } from "wordgard/editor";
import { Leaf } from "wordgard/doc";
import { schema, Paragraph, PagesView, Blockquote } from "./wordgard-model.mjs";
import { rangeHighlights } from "./range-highlights.mjs";

test("mixed selections preserve prose wrappers but apply attributes directly to views", () => {
  const doc = schema.doc([
    Paragraph.create([Leaf.text("Before")]),
    PagesView.of({ view_id: "one" }),
    Blockquote.create([PagesView.of({ view_id: "two" })]),
    Paragraph.create([Leaf.text("After")]),
  ]);
  const positions = [];
  doc.iterate((node, pos) => {
    if (node.type === PagesView) positions.push(pos);
  });
  const attributes = {
    class: "peer-selection",
    title: "A collaborator",
    style: "--peer-color: teal",
  };
  const entries = rangeHighlights(doc, 0, doc.length, attributes);
  assert.equal(positions.length, 2);
  for (const pos of positions) {
    const covering = entries.filter(([, from, to]) => from <= pos && to > pos);
    assert.equal(covering.length, 3);
    for (const [deco, from, to] of covering) {
      assert.equal(from, pos);
      assert.equal(to, pos + 1);
      assert.ok(
        Object.entries(attributes).some(([name, value]) =>
          deco.eq(Decoration.Range.attribute(name, value, { query: PagesView })),
        ),
      );
    }
  }
  const prose = entries.filter(([d]) => d.eq(Decoration.Range.wrapper("span", { attributes })));
  assert.equal(prose.length, 3);

  assert.deepEqual(rangeHighlights(doc, 0, 0, attributes), []);
  assert.deepEqual(rangeHighlights(doc, 5, 5, attributes), []);
  assert.deepEqual(rangeHighlights(doc, 8, 4, attributes), []);
});

test("rangeHighlights prunes subtrees outside [from, to] without visiting their children", () => {
  const doc = schema.doc([
    Blockquote.create([Paragraph.create([Leaf.text("Early")]), PagesView.of({ view_id: "one" })]),
    Paragraph.create([Leaf.text("Middle")]),
    Blockquote.create([PagesView.of({ view_id: "two" }), Paragraph.create([Leaf.text("Late")])]),
  ]);
  // Find the "Middle" paragraph's [from, to] range.
  let middleFrom, middleTo;
  doc.iterate((node, pos) => {
    if (node.isTextblock && node.textContent() === "Middle") {
      middleFrom = pos + 1;
      middleTo = pos + node.length - 1;
    }
  });
  const attributes = { class: "comment-passage" };
  const entries = rangeHighlights(doc, middleFrom, middleTo, attributes);
  assert.equal(entries.length, 1);
  assert.ok(entries[0][0].eq(Decoration.Range.wrapper("span", { attributes })));
  assert.equal(entries[0][1], middleFrom);
  assert.equal(entries[0][2], middleTo);

  // Also verify explicit pruning when iterate surfaces a node outside [from, to].
  let descended = false;
  const mockDoc = {
    iterate(_from, _to, fn) {
      const result = fn({ type: Blockquote, length: 4 }, 0);
      if (result !== false) descended = true;
      const after = fn({ type: Blockquote, length: 4 }, 12);
      if (after !== false) descended = true;
    },
  };
  const mockEntries = rangeHighlights(mockDoc, 4, 10, attributes);
  assert.equal(descended, false);
  assert.equal(mockEntries.length, 1);
  assert.equal(mockEntries[0][1], 4);
  assert.equal(mockEntries[0][2], 10);
});
