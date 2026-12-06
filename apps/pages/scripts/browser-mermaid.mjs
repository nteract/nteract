// @ts-check
import path from "node:path";

/** @param {string} app */
export const mermaidSource = (app) =>
  path.resolve(app, "../../packages/mermaid-renderer/src/index.ts");

// Keep the package import intact for sourceFingerprint, but serve the shared
// renderer as a separate local module loaded only by Mermaid blocks.
// scripts/build.mjs passes the renderer's content-hashed URL.
/** @param {string} app
 * @returns {import("esbuild").Plugin} */
export function browserMermaidPlugin(app, url = "/mermaid.js") {
  const source = mermaidSource(app);
  return {
    name: "lazy-local-mermaid",
    setup(b) {
      b.onResolve({ filter: /^@nteract\/mermaid-renderer$|mermaid-renderer/ }, (args) => {
        if (
          args.path !== "@nteract/mermaid-renderer" &&
          path.resolve(args.resolveDir, args.path) !== source
        )
          return;
        if (args.kind !== "dynamic-import")
          throw new Error("The Mermaid renderer must remain a dynamic import");
        return { path: url, external: true };
      });
    },
  };
}
