import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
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
    "src/index.d.ts",
    "src/session.cjs",
    "src/session.d.ts",
    "src/relay.cjs",
    "src/relay.d.ts",
    "src/relay-session.cjs",
    "src/relay-session.d.ts",
    "src/electron.cjs",
    "src/electron.d.ts",
    "src/napi-observables.cjs",
  ]) {
    expect(manifest.files).toContain(file);
  }
});
