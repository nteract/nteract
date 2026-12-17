// @ts-check
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

// Fixes to Wordgard 0.7.0's dist/editor.js and dist/set.js, applied to the
// pinned sources only. Remove each when upgrading to a release that has it.
//
// - setUneditable marks a rendered widget's DOM contenteditable="false"
//   unless it is a void element (br, hr, img, input, wbr). Its tag test is
//   inverted, so every other widget stays editable: a click inside one, such
//   as a rendered diagram, places a text caret there instead of focusing it.
// - posAtCoords walks the drawn tiles, which describe the flushed state, then
//   maps the result through the pending transactions. It passes the current
//   state to the walk instead. Between a dispatched document change and the
//   next flush (a remote edit landing mid-gesture), a textblock lookup then
//   reads the new document at an old position and throws on a null node.
// - When an update changes a node's content but keeps its shape, the content
//   update copies the shape's tiles with copyEltStructure. It keeps each inner
//   child without content (a widget beside the content hole) as the same tile,
//   but doesn't mark it reused, so the update then disconnects a widget that
//   stays drawn and never connects it again. A Mermaid diagram stops at
//   "Rendering diagram…" when a peer's selection moves inside its source.
// - Nested shape elements also own inner children. Copy them recursively so
//   focusing or editing a table keeps its table and tbody around the rows.
//
// In dist/set.js:
//
// - RangeSet.mapInner merges adjacent unchanged sections of a change set, such
//   as a mark change and the text after it, but keeps the end position of the
//   first. Every range after the next replacement then moves too far right:
//   formatting and editing text in one change displaces the syntax colors of
//   the code blocks below. Wordgard 0.8.0 has this fix.
//
// The published JS has no sourceMappingURL, and each edit stays on its own
// line, so no other source line moves.
export const WORDGARD_PATCHES = Object.freeze([
  [
    '    if (cur != "inherit" || !/^(br|hr|img|input|wbr)$/i.test(dom.nodeName))',
    "|| !/^(br",
    "|| /^(br",
  ],
  [
    "        let result = tile.posAtCoords(this.state, coords.x, coords.y);",
    "tile.posAtCoords(this.state,",
    "tile.posAtCoords(this.flushedState,",
  ],
  [
    "        if (tile.isNodeOuter)\n            for (let child of tile.children)",
    "if (tile.isNodeOuter)",
    "if (tile.isNodeOuter || tile.isNodeInner)",
  ],
  [
    "                    copy.addChild((child.flags & 2048) ? this.copyEltStructure(child) : child);",
    ": child);",
    ": (this.reused.set(child, 1), child));",
  ],
]);

export const WORDGARD_SET_PATCHES = Object.freeze([
  [
    "                let upto = i == sections.length ? 1e9 : endA, off = posB - posA;",
    "let upto",
    "endA = posA + len; let upto",
  ],
]);

const PATCHED_FILES = Object.freeze([
  {
    file: "editor.js",
    hash: "22fa33d59899e2068fbe1107d925f6eda171e8fd988fe25e0cecb9537ef8b36f",
    patches: WORDGARD_PATCHES,
  },
  {
    file: "set.js",
    hash: "07d9d94aab5d109965d395eae75924c0aca30a190a76e311dcdd2a0145763db6",
    patches: WORDGARD_SET_PATCHES,
  },
]);

/** @param {string} root */
export function patchWordgard(root) {
  /** @type {unknown} */
  const pkg = JSON.parse(readFileSync(`${root}/package.json`, "utf8"));
  if (
    typeof pkg !== "object" ||
    pkg === null ||
    !("name" in pkg) ||
    pkg.name !== "wordgard" ||
    !("version" in pkg) ||
    pkg.version !== "0.7.0"
  )
    throw new Error("Unexpected Wordgard package version");
  for (const { file, hash, patches } of PATCHED_FILES) {
    const path = `${root}/dist/${file}`;
    let source = readFileSync(path, "utf8");
    if (createHash("sha256").update(source).digest("hex") !== hash)
      throw new Error(`Unexpected Wordgard ${file} source hash`);
    for (const [before, from, to] of patches) {
      if (source.split(before).length !== 2) throw new Error("Wordgard patch mismatch");
      source = source.replace(before, before.replace(from, to));
    }
    writeFileSync(path, source);
  }
}
