import test from "node:test";
import assert from "node:assert/strict";
import { Leaf } from "wordgard/doc";
import { GardState, GardSelection, Transaction } from "wordgard/state";
import {
  schema,
  Paragraph,
  Heading,
  BulletList,
  ListItem,
  Strong,
  PagesLink,
  PagesImage,
} from "./wordgard-model.ts";
import { projectChanges } from "./wordgard-projection.ts";
const doc = (...nodes) => schema.doc([Paragraph.create(nodes)]);
test("reordered image attrs beside remote text preserve the image and its node selection", () => {
  for (const opaque of [{}, { future: "opaque", count: 2, enabled: false, empty: null }]) {
    const attrs = { src: "https://example.com/image.png", alt: "Diagram", title: null, ...opaque };
    const image = PagesImage.of(attrs);
    const reordered = PagesImage.of(Object.fromEntries(Object.entries(attrs).reverse()));
    assert.ok(image.eq(reordered));
    const before = doc(Leaf.text("Before"), image);
    const after = doc(Leaf.text("Before"), reordered, Leaf.text("After"));
    const changes = projectChanges(before, after);
    const ranges = [];
    changes.iterChanges((from, to, fromB, toB) => ranges.push([from, to, fromB, toB]));
    assert.deepEqual(ranges, [[8, 8, 8, 13]], "only adjacent text is inserted");
    const state = GardState.create({
      doc: before,
      selection: GardSelection.node(7, image),
      config: schema.elements.map((e) => GardState.schemaElement.of(e)),
    });
    const updated = state.update({ changes, annotations: [Transaction.remote.of(true)] }).state;
    assert.ok(updated.selection.eq(state.selection), "remote text keeps the selected image");
    assert.ok(updated.doc.eq(after));
  }
});
test("mark-only projections preserve text positions without replacement", () => {
  const before = doc(Leaf.text("hello 🌊 world")),
    after = doc(Leaf.text("hello 🌊", [Strong]), Leaf.text(" world"));
  const changes = projectChanges(before, after);
  let replacements = 0;
  changes.iterChanges(() => replacements++);
  assert.equal(replacements, 0);
  assert.equal(changes.mapPos(9), 9);
  assert.ok(changes.apply(before).eq(after));
});
test("disjoint changes map untouched selections and preserve link titles", () => {
  const before = doc(Leaf.text("one 🌊 two three"));
  const after = doc(
    Leaf.text("ONE 🌊 two "),
    Leaf.text("THREE", [PagesLink.of({ href: "https://example.com", title: "Named" })]),
  );
  const changes = projectChanges(before, after);
  assert.ok(changes.apply(before).eq(after));
  assert.equal(changes.mapPos(8), 8);
});
test("a changed opaque image attr still replaces the image", () => {
  const attrs = { src: "https://example.com/image.png", alt: "Diagram", future: "before" };
  const before = doc(PagesImage.of(attrs));
  const after = doc(PagesImage.of({ ...attrs, future: "after" }));
  const changes = projectChanges(before, after);
  const ranges = [];
  changes.iterChanges((from, to) => ranges.push([from, to]));
  assert.deepEqual(ranges, [[1, 2]]);
  assert.ok(changes.apply(before).eq(after));
});
test("hierarchical diffing inside a bullet list leaves untouched items unreplaced", () => {
  const items = Array.from({ length: 20 }, (_, i) =>
    ListItem.create([Paragraph.create([Leaf.text(`Item ${i}: steady content.`)])]),
  );
  const edited = items.map((item, i) =>
    i === 10
      ? ListItem.create([Paragraph.create([Leaf.text(`Item 10: updated content.`, [Strong])])])
      : item,
  );
  const before = schema.doc([Heading.of(2).create([Leaf.text("Notes")]), BulletList.create(items)]);
  const after = schema.doc([Heading.of(2).create([Leaf.text("Notes")]), BulletList.create(edited)]);
  const changes = projectChanges(before, after);
  assert.ok(changes.apply(before).eq(after));
  const ranges = [];
  changes.iterChanges((from, to) => ranges.push([from, to]));
  // Every replacement stays strictly inside item 10.
  let item10Start = before.content[0].length + 1;
  for (let i = 0; i < 10; i++) item10Start += items[i].length;
  const item10End = item10Start + items[10].length;
  assert.ok(ranges.length > 0);
  for (const [from, to] of ranges)
    assert.ok(from >= item10Start && to <= item10End, `range [${from}, ${to}] outside item 10`);
});
test("large (>512-char) interior rewrite preserves an embedded image and marks", () => {
  const image = PagesImage.of({ src: "https://example.com/a.png", alt: "A", title: null });
  const reordered = PagesImage.of({ title: null, alt: "A", src: "https://example.com/a.png" });
  const before = doc(
    Leaf.text("Prefix. "),
    Leaf.text("Old prose sentence with many words. ".repeat(20)),
    image,
    Leaf.text(" More old prose after image. ".repeat(20)),
    Leaf.text(" Suffix."),
  );
  const after = doc(
    Leaf.text("Prefix. "),
    Leaf.text("Rewritten summary text with different wording. ".repeat(18), [Strong]),
    reordered,
    Leaf.text(" Fresh explanation following the diagram. ".repeat(18)),
    Leaf.text(" Suffix."),
  );
  const changes = projectChanges(before, after);
  assert.ok(changes.apply(before).eq(after));
  // The image itself must not be replaced when only surrounding prose changed.
  const imgPos = before.content[0].content[0].length + before.content[0].content[1].length + 1;
  let touchesImage = false;
  changes.iterChanges((from, to) => {
    if (from <= imgPos && to > imgPos) touchesImage = true;
  });
  assert.equal(touchesImage, false, "embedded image is preserved across large prose rewrite");
});
