// @ts-check
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";

// One fix to the pinned Wordgard main trial build
// (`npm:@nerd-bible/wordgard@0.7.0-1122-gf631d2e`, matching upstream Wordgard
// commit 21f88afae517b15d2df65c2e8092341b8082a48d), applied to the pinned
// dist/editor.js only. Remove when upgrading to a release that has it.
//
// - Wordgard #211: posAtCoords walks the drawn tiles, which describe the
//   flushed state, then maps the result through the pending transactions. It
//   passes the current state to the walk instead. Between a dispatched
//   document change and the next flush (a remote edit landing mid-gesture), a
//   textblock lookup then reads the new document at an old position and throws
//   on a null node.
//
// The published JS has no sourceMappingURL, and the edit stays on its own
// line, so no other source line moves.
export const WORDGARD_PATCHES = Object.freeze([
  [
    "        let result = tile.posAtCoords(this.state, coords.x, coords.y);",
    "tile.posAtCoords(this.state,",
    "tile.posAtCoords(this.flushedState,",
  ],
]);

/** @param {string} root */
export function patchWordgard(root) {
  /** @type {unknown} */
  const pkg = JSON.parse(readFileSync(`${root}/package.json`, "utf8"));
  if (
    typeof pkg !== "object" ||
    pkg === null ||
    !("name" in pkg) ||
    pkg.name !== "@nerd-bible/wordgard" ||
    !("version" in pkg) ||
    pkg.version !== "0.7.0-1122-gf631d2e"
  )
    throw new Error("Unexpected Wordgard package version");
  const path = `${root}/dist/editor.js`;
  let source = readFileSync(path, "utf8");
  if (
    createHash("sha256").update(source).digest("hex") !==
    "1f5541885eb2fc5a7ba34e737829bdcff7a662acb8eb2df23b0331cb24d47a8b"
  )
    throw new Error("Unexpected Wordgard editor source hash");
  for (const [before, from, to] of WORDGARD_PATCHES) {
    if (source.split(before).length !== 2) throw new Error("Wordgard patch mismatch");
    source = source.replace(before, before.replace(from, to));
  }
  writeFileSync(path, source);
}
