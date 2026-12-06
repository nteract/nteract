import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vite-plus/test";

it("ships current CommonJS and declarations from TypeScript wrapper sources", () => {
  const directory = path.dirname(fileURLToPath(import.meta.url));
  const script = path.resolve(directory, "../scripts/build-wrappers.mjs");
  execFileSync(process.execPath, [script, "--check"]);
  const manifest = JSON.parse(readFileSync(path.resolve(directory, "../package.json"), "utf8"));
  for (const file of [
    "src/index.cjs",
    "src/index.d.cts",
    "src/session.cjs",
    "src/session.d.cts",
    "src/relay.cjs",
    "src/relay.d.cts",
    "src/relay-session.cjs",
    "src/relay-session.d.cts",
    "src/electron.cjs",
    "src/electron.d.cts",
    "src/napi-observables.cjs",
  ]) {
    expect(manifest.files).toContain(file);
  }
});

it("resolves all published entry points for Node ESM and CommonJS consumers", () => {
  const require = createRequire(import.meta.url);
  const fixtures = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "fixtures/node-consumer",
  );
  execFileSync(
    process.execPath,
    [
      require.resolve("typescript/bin/tsc"),
      "--noEmit",
      "--strict",
      "--target",
      "ES2022",
      "--module",
      "Node16",
      path.join(fixtures, "import.mts"),
      path.join(fixtures, "require.cts"),
    ],
    { timeout: 30_000 },
  );
}, 35_000);
