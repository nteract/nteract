import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lexModuleImports } from "../shared/module-imports.ts";
import { buildLibraryCatalog } from "./library-catalog.mjs";

const app = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

// The wasm loads outside import map integrity (shared/verified-wasm.ts), so
// the hashed Parquet entry must carry the wasm's own hash.
test("the Parquet entry carries the integrity of the catalog's sift.wasm", async () => {
  const { files } = await buildLibraryCatalog(app, { entries: ["@nteract/sift/parquet"] });
  const integrity =
    "sha256-" + createHash("sha256").update(files.get("sift.wasm")).digest("base64");
  const entry = new TextDecoder().decode(files.get("nteract-sift-parquet.js"));
  assert.ok(entry.includes(JSON.stringify(integrity)));
  assert.ok(!entry.includes(app), "the entry names no build path");
});

test("each Semiotic family has browser code that stays unloaded by the other families and Plot", async () => {
  const { files, manifest } = await buildLibraryCatalog(app);
  const { imports } = JSON.parse(manifest);
  function staticFiles(entry) {
    const loaded = new Set([imports[entry]]);
    for (const name of loaded) {
      const source = new TextDecoder().decode(files.get(name));
      const parsed = lexModuleImports(source);
      assert.ok(parsed.imports, parsed.unparsed);
      for (const dependency of parsed.imports) {
        if (dependency.kind === "static") {
          assert.ok(dependency.specifier.startsWith("./"));
          loaded.add(dependency.specifier.slice(2));
        }
      }
    }
    // Compare implementation chunks as well as the catalog entry wrappers.
    loaded.delete(imports[entry]);
    return loaded;
  }
  const plot = staticFiles("@observablehq/plot");
  const families = ["semiotic/network", "semiotic/xy", "semiotic/ordinal"].map(staticFiles);
  for (const family of families) {
    const others = families.filter((files) => files !== family);
    assert.ok(
      [...family].some((file) => !plot.has(file) && others.every((other) => !other.has(file))),
    );
  }
});
