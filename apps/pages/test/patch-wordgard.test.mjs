import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("installed wordgard@0.7.0 carries the staged editor and range set fixes", () => {
  const pkg = JSON.parse(
    readFileSync(new URL("../node_modules/wordgard/package.json", import.meta.url), "utf8"),
  );
  assert.equal(pkg.name, "wordgard");
  assert.equal(pkg.version, "0.7.0");
  const installed = readFileSync(
    new URL("../node_modules/wordgard/dist/editor.js", import.meta.url),
    "utf8",
  );
  assert.match(
    installed,
    /if \(cur != "inherit" \|\| \/\^\(br\|hr\|img\|input\|wbr\)\$\/i\.test\(dom\.nodeName\)\)/,
  );
  assert.match(installed, /: \(this\.reused\.set\(child, 1\), child\)\);/);
  assert.match(installed, /tile\.posAtCoords\(this\.flushedState, coords\.x, coords\.y\)/);
  const set = readFileSync(
    new URL("../node_modules/wordgard/dist/set.js", import.meta.url),
    "utf8",
  );
  assert.match(set, /endA = posA \+ len; let upto = i == sections\.length/);
});
