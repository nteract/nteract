import { defineConfig } from "vite-plus";

const ignoreNonSource = [
  "packages/runtimed-node/src/execution-store.cjs",
  "packages/runtimed-node/src/execution-store.d.cts",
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
