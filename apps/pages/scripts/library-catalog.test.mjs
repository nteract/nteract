import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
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

test("a map-only catalog decodes polygons and draws their shared border without other JS", async () => {
  const { files } = await buildLibraryCatalog(app, { entries: ["topojson-client"] });
  assert.deepEqual(
    [...files.keys()].filter((name) => name.endsWith(".js")),
    ["topojson-client.js"],
  );
  const bundle = Buffer.from(files.get("topojson-client.js")).toString("base64");
  const { feature, mesh, neighbors } = await import("data:text/javascript;base64," + bundle);
  // Two districts share arc 0 in opposite directions.
  const districts = {
    type: "GeometryCollection",
    geometries: [
      { type: "Polygon", arcs: [[0, 1]], id: "west" },
      { type: "Polygon", arcs: [[-1, 2]], id: "east" },
    ],
  };
  const topology = {
    type: "Topology",
    objects: { districts },
    arcs: [
      [
        [1, 0],
        [1, 1],
      ],
      [
        [1, 1],
        [0, 1],
        [0, 0],
        [1, 0],
      ],
      [
        [1, 0],
        [2, 0],
        [2, 1],
        [1, 1],
      ],
    ],
  };
  assert.deepEqual(
    feature(topology, districts).features.map((area) => area.id),
    ["west", "east"],
  );
  assert.deepEqual(mesh(topology, districts, (a, b) => a !== b).coordinates, [
    [
      [1, 0],
      [1, 1],
    ],
  ]);
  assert.deepEqual(neighbors(districts.geometries), [[1], [0]]);
});

test("each Semiotic family has browser code that stays unloaded by the other families and Plot", async () => {
  const { files, manifest, staticChunks } = await buildLibraryCatalog(app);
  const { imports } = JSON.parse(manifest);
  // Adding optional libraries must leave every existing artifact byte-identical,
  // including split chunks and assets reached by dynamic imports.
  const established = Object.keys(imports).filter(
    (id) =>
      !id.startsWith("semiotic/") &&
      !id.startsWith("@/components/ui/") &&
      id !== "@nteract/view" &&
      id !== "lucide-react" &&
      id !== "pele" &&
      id !== "katex" &&
      id !== "topojson-client" &&
      !id.startsWith("wavesurfer.js") &&
      id !== "maplibre-gl",
  );
  const baseline = await buildLibraryCatalog(app, { entries: established });
  for (const [name, bytes] of baseline.files) {
    if (name !== "manifest.json") assert.deepEqual(files.get(name), bytes, name);
  }
  const css = new TextDecoder().decode(files.get("katex.css"));
  const fonts = [...css.matchAll(/url\((?:["']?)([^)'"]+)["']?\)/g)].map((match) =>
    match[1].replace(/^\.\//, ""),
  );
  assert.ok(fonts.some((name) => name.endsWith(".woff2")));
  for (const name of fonts) assert.ok(files.has(name), name);
  const integrity =
    "sha256-" + createHash("sha256").update(files.get("katex.css")).digest("base64");
  assert.ok(new TextDecoder().decode(files.get(imports.katex)).includes(integrity));
  for (const id of [
    "wavesurfer.js",
    "wavesurfer.js/dist/plugins/regions.esm.js",
    "topojson-client",
    "katex",
    "pele",
    "semiotic/network",
    "semiotic/xy",
    "semiotic/ordinal",
  ]) {
    const license = await readFile(
      path.join(app, "node_modules", id.split("/")[0], "LICENSE"),
      "utf8",
    );
    assert.ok(new TextDecoder().decode(files.get(imports[id])).includes(license.trim()), id);
  }
  function staticFiles(entry) {
    const loaded = new Set([imports[entry]]);
    for (const name of loaded) {
      assert.ok(files.has(name), name);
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
  // A chart-only view and a controls-only view must never fetch each
  // other's entries. esbuild runtime helper chunks can be shared.
  const plotly = staticFiles("plotly.js");
  for (const id of Object.keys(imports).filter(
    (id) => id.startsWith("@/components/ui/") || id === "lucide-react",
  )) {
    assert.ok(!plotly.has(imports[id]), id);
    assert.ok(!staticFiles(id).has(imports["plotly.js"]), id);
  }
  assert.deepEqual([...staticFiles("topojson-client")], []);
  for (const id of Object.keys(imports).filter((id) => id !== "topojson-client")) {
    assert.ok(!staticFiles(id).has(imports["topojson-client"]), id);
  }
  assert.deepEqual([...staticFiles("maplibre-gl")], []);
  for (const id of Object.keys(imports).filter((id) => id !== "maplibre-gl")) {
    assert.ok(!staticFiles(id).has(imports["maplibre-gl"]), id);
  }
  for (const audio of ["wavesurfer.js", "wavesurfer.js/dist/plugins/regions.esm.js"]) {
    assert.deepEqual([...staticFiles(audio)], []);
    const bundle = Buffer.from(files.get(imports[audio])).toString("base64");
    const { default: api } = await import("data:text/javascript;base64," + bundle);
    assert.equal(typeof api.create, "function", audio);
    for (const id of Object.keys(imports).filter((id) => id !== audio)) {
      assert.ok(!staticFiles(id).has(imports[audio]), id);
    }
  }
  // A preload must never pull in a lazy branch or a different family.
  const hintsFor = (id) => {
    const hash = createHash("sha256").update(files.get(imports[id])).digest("base64");
    return staticChunks["sha256-" + hash] ?? [];
  };
  // React peer entries are external to the split groups, not shared chunks.
  const entries = new Set(Object.values(imports));
  for (const id of Object.keys(imports)) {
    const source = new TextDecoder().decode(files.get(imports[id]));
    const direct = lexModuleImports(source).imports.filter(
      (item) =>
        item.kind === "static" &&
        item.specifier.startsWith("./") &&
        !entries.has(item.specifier.slice(2)),
    );
    assert.deepEqual(
      new Set(hintsFor(id)),
      new Set(direct.map((item) => item.specifier.slice(2))),
      id,
    );
  }
  assert.ok(hintsFor("@observablehq/plot").length > 0);
  const plot = staticFiles("@observablehq/plot");
  const families = ["semiotic/network", "semiotic/xy", "semiotic/ordinal"].map(staticFiles);
  for (const family of families) {
    const others = families.filter((files) => files !== family);
    assert.ok(
      [...family].some((file) => !plot.has(file) && others.every((other) => !other.has(file))),
    );
  }
});

test("a focused Semiotic catalog carries its React peers and exposes only the requested entry", async () => {
  const { files, manifest } = await buildLibraryCatalog(app, { entries: ["semiotic/network"] });
  assert.deepEqual(Object.keys(JSON.parse(manifest).imports), ["semiotic/network"]);
  for (const [name, bytes] of files) {
    if (!name.endsWith(".js")) continue;
    const parsed = lexModuleImports(new TextDecoder().decode(bytes));
    assert.ok(parsed.imports, parsed.unparsed);
    for (const { specifier } of parsed.imports) {
      assert.ok(
        specifier.startsWith("./") && files.has(specifier.slice(2)),
        name + " imports " + specifier,
      );
    }
  }
});

test("compiled view-components.css resets inline button primitives and includes accordion animations", async () => {
  const { files } = await buildLibraryCatalog(app, {
    entries: ["@/components/ui/radio-group", "@/components/ui/toggle", "@/components/ui/accordion"],
  });
  const combined = [...files.entries()]
    .filter(([name]) => name.endsWith(".js"))
    .map(([, bytes]) => new TextDecoder().decode(bytes))
    .join("\n");
  for (const pattern of [
    /button\[role=\\?["']?radio\\?["']?\]/,
    /button\[aria-pressed\]/,
    /button\[aria-expanded\]/,
    /animate-accordion-down/,
    /animate-accordion-up/,
    /@keyframes accordion-down/,
    /@keyframes accordion-up/,
  ]) {
    assert.match(combined, pattern, `compiled view-components bundle missing ${pattern}`);
  }
});
