// @ts-check
// The celld release that local development, the E2E harness and CI run Pages
// on: the official v0.6.3 Linux x86_64 executable (decompressed release asset).
// https://github.com/denoland/celld/releases/tag/v0.6.3
export const CELLD_RELEASE = Object.freeze({
  version: "celld 0.6.3",
  sha256: "eb0a8158421b69d68dd5d28f2298a7d411dde498295833deeb1cc5ce53b7eb75",
});

// Allocator diagnostics can precede --version on stdout. Require one complete
// release line rather than accepting a debug suffix or conflicting versions.
/** @param {string} output */
export function parseRuntimeVersion(output) {
  const lines =
    typeof output === "string"
      ? output.split(/\r?\n/).filter((line) => line.startsWith("celld "))
      : [];
  if (lines.length !== 1 || !/^celld (0|[1-9]\d*)[.](0|[1-9]\d*)[.](0|[1-9]\d*)$/.test(lines[0]))
    throw new Error("Expected exactly one canonical celld release version line");
  return lines[0];
}
