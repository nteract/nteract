import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { RoomReadProjection } from "./room-read-projection.ts";
import { projectReadContent } from "./read-content.ts";
import { richFromSource } from "./richtext-test-support.mjs";
function page() {
  return A.change(A.from({ page_id: "projection", title: "Projection", blocks: {} }), (d) => {
    for (const [id, markdown, position] of [
      ["one", "# Repeat\n\nFirst", "a0"],
      ["two", "# Repeat\n\nSecond", "a1"],
    ]) {
      d.blocks[id] = { markdown, position: new A.RawString(position) };
      richFromSource(d, id);
    }
  });
}
const read = (doc, cache, args = {}) =>
  projectReadContent(doc, args, { projection: cache.read(doc) });
test("unchanged heads reuse trees and addresses; missed invalidations cannot serve stale content", () => {
  const doc = page(),
    cache = new RoomReadProjection();
  const first = cache.read(doc);
  assert.equal(cache.read(doc), first);
  const changed = A.change(doc, (d) => {
    A.splice(d, ["blocks", "one", "richText"], 1, 6, "Renamed");
  });
  const next = cache.read(changed);
  assert.notEqual(next, first);
  const result = read(changed, cache);
  assert.equal(result.outline[0].heading, "Renamed");
  assert.equal(result.outline[2].anchor, "repeat", "other blocks' duplicate anchors rebuild too");
  assert.match(result.blocks[0].markdown, /Renamed/);
  assert.equal(cache.read(changed), next);
});
test("block order rebuilds the global outline and lifecycle reset drops unchanged heads", () => {
  const doc = page(),
    cache = new RoomReadProjection();
  cache.read(doc);
  const moved = A.change(doc, (d) => {
    d.blocks.two.position = new A.RawString("Zz");
  });
  const result = read(moved, cache);
  assert.match(result.blocks[0].markdown, /Second/);
  assert.equal(result.outline[0].anchor, "repeat");
  assert.equal(result.outline[2].anchor, "repeat-1");
  const before = cache.read(moved);
  cache.invalidate();
  assert.notEqual(cache.read(moved), before);
});
test("oversized projections read without retention; named reads reuse the address index", () => {
  const doc = page(),
    cache = new RoomReadProjection(1);
  assert.notEqual(cache.read(doc), cache.read(doc));
  assert.equal(read(doc, cache).blocks.length, 2);
  const warm = new RoomReadProjection();
  const outline = read(doc, warm).outline;
  const named = read(doc, warm, { node_ids: [outline[1].node_id] });
  assert.equal(named.nodes[0].markdown, "First");
  assert.equal(read(doc, warm, { node_ids: [outline[1].node_id] }).nodes[0].markdown, "First");
});

test("response edits cannot poison a later read of the room projection", () => {
  const doc = page(),
    cache = new RoomReadProjection();
  const first = read(doc, cache);
  first.outline[0].heading_path.push("Not in the document");
  first.blocks[0].markdown = "Not in the document";
  const next = read(doc, cache);
  assert.deepEqual(next.outline[0].heading_path, ["Repeat"]);
  assert.match(next.blocks[0].markdown, /First/);
});
