import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ICON_ALIASES,
  ICON_COLORS,
  ICON_NAMES,
  ICON_NODES,
  normalizeIconColor,
  normalizeIconName,
} from "./icon-catalog.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LUCIDE_DIR = path.resolve(__dirname, "../node_modules/lucide-react/dist/esm/icons");

test("every curated icon in icon-catalog.ts matches lucide-react's SVG primitives verbatim", () => {
  assert.ok(ICON_NAMES.length >= 90, `expected curated catalog, got ${ICON_NAMES.length}`);
  for (const name of ICON_NAMES) {
    const file = path.join(LUCIDE_DIR, `${name}.mjs`);
    assert.ok(fs.existsSync(file), `missing lucide-react icon file for ${name}`);
    const source = fs.readFileSync(file, "utf8");
    const match = source.match(/const __iconNode = (\[[\s\S]*?\]);/);
    assert.ok(match, `expected __iconNode in ${name}.mjs`);
    const expected = JSON.parse(
      match[1].replace(/(\w+):/g, '"$1":').replace(/,\s*([}\]])/g, "$1"),
    ).map(([tag, attrs]) => {
      const clean = {};
      for (const [k, v] of Object.entries(attrs)) if (k !== "key") clean[k] = v;
      return [tag, clean];
    });
    assert.deepEqual(ICON_NODES[name], expected, `SVG drift for icon ${name}`);
    for (const [, attrs] of ICON_NODES[name]) {
      for (const attr of Object.keys(attrs)) {
        assert.match(
          attr,
          /^[a-z][a-zA-Z0-9]*$/,
          `${name} attribute ${attr} must be a valid React SVG prop name`,
        );
      }
    }
  }
  for (const [alias, target] of Object.entries(ICON_ALIASES)) {
    assert.ok(Object.hasOwn(ICON_NODES, target), `alias ${alias} -> missing target ${target}`);
    assert.equal(normalizeIconName(alias), target);
  }
});

test("normalizeIconName and normalizeIconColor validate strictly", () => {
  assert.equal(normalizeIconName("check-circle-2"), "circle-check");
  assert.equal(normalizeIconName("  Alert-Triangle  "), "triangle-alert");
  assert.equal(normalizeIconName("database"), "database");
  assert.equal(normalizeIconName("microphone"), "mic");
  assert.equal(normalizeIconName("audio-lines"), "audio-lines");
  assert.equal(normalizeIconName("graduation-cap"), "graduation-cap");
  assert.equal(normalizeIconName("feather"), "feather");
  assert.equal(normalizeIconName("not-an-icon"), null);
  assert.equal(normalizeIconName(""), null);
  assert.equal(normalizeIconName(null), null);

  for (const color of ICON_COLORS) {
    assert.equal(normalizeIconColor(color), color);
    assert.equal(normalizeIconColor(` ${color.toUpperCase()} `), color);
  }
  assert.equal(normalizeIconColor("purple"), null);
  assert.equal(normalizeIconColor("#ff0000"), null);
  assert.equal(normalizeIconColor(undefined), null);
});
