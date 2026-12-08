import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("installed @nerd-bible/wordgard@0.7.0-1122-gf631d2e carries the #211 editor fix", () => {
  const pkg = JSON.parse(
    readFileSync(new URL("../node_modules/wordgard/package.json", import.meta.url), "utf8"),
  );
  assert.equal(pkg.name, "@nerd-bible/wordgard");
  assert.equal(pkg.version, "0.7.0-1122-gf631d2e");
  const installed = readFileSync(
    new URL("../node_modules/wordgard/dist/editor.js", import.meta.url),
    "utf8",
  );
  assert.match(installed, /tile\.posAtCoords\(this\.flushedState, coords\.x, coords\.y\)/);
});
