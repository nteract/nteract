import { defineConfig } from "vite-plus";

const ignoreNonSource = [
  "packages/runtimed-node/src/*.cjs",
  "packages/runtimed-node/src/*.d.cts",
  "packages/runtimed-node/src/*.d.ts",
  ".claude/**",
  ".codex/**",
  ".github/**",
  ".zed/**",
  "contributing/**",
  "scripts/**",
  "crates/**",
  "e2e/**",
  "python/**",
  "**/*.md",
  "**/*.yml",
  "**/*.yaml",
  "**/*.json",
  "**/*.toml",
  "**/wasm/**",
  "**/renderer-plugins/**",
  "**/dist/**",
  "apps/authsu/target/**",
  "packages/sift/lib/**",
  "packages/sift-csv/lib/**",
  "packages/runtimed-wasm/lib/**",
  "**/node_modules/**",
];

export default defineConfig({
  fmt: {
    ignorePatterns: ignoreNonSource,
  },
  lint: {
    ignorePatterns: ignoreNonSource,
  },
});
