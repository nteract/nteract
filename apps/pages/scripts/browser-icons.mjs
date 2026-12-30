// @ts-check
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

/**
 * The home shell's files that draw icons, relative to the app. esbuild's code
 * splitting puts every icon the viewer uses into each entry that reaches
 * lucide-react's index, so one import of the index here would put the editor's
 * icons on the home route's critical path. These files import a small index of
 * just their own icons instead. scripts/build.test.mjs fails when a shell file
 * that imports lucide-react is missing from this list.
 */
export const SHELL_ICON_FILES = Object.freeze([
  "viewer/main.tsx",
  "viewer/AccountMenu.tsx",
  "viewer/AppearanceControls.tsx",
  "viewer/BuildUpdate.tsx",
  "viewer/IndexViews.tsx",
  "viewer/Library.tsx",
  "viewer/LibraryHome.tsx",
  "viewer/PageCardPreview.tsx",
  "viewer/SessionGate.tsx",
  "../../src/components/ui/notice.tsx",
]);

/** The names a source file imports from lucide-react as values.
 * @param {string} source
 */
export function iconNames(source) {
  const names = [];
  for (const [, list] of source.matchAll(/\bimport\s*\{([^}]*)\}\s*from\s*"lucide-react"/g))
    for (const item of list.split(",")) {
      const name = item.trim().split(/\s+as\s+/)[0];
      if (name && !name.startsWith("type ")) names.push(name);
    }
  return names;
}

/** Give the shell's files an index of their own icons.
 * @param {string} app
 * @returns {import("esbuild").Plugin}
 */
export function browserIconsPlugin(app) {
  const shell = new Set(SHELL_ICON_FILES.map((file) => path.resolve(app, file)));
  return {
    name: "pages-shell-icons",
    setup(build) {
      build.onResolve({ filter: /^lucide-react$/ }, (args) =>
        shell.has(path.resolve(args.importer))
          ? { path: "shell", namespace: "pages-shell-icons", sideEffects: false }
          : undefined,
      );
      build.onLoad({ filter: /.*/, namespace: "pages-shell-icons" }, async () => {
        const root = path.dirname(
          createRequire(path.join(app, "package.json")).resolve("lucide-react/package.json"),
        );
        const index = await readFile(path.join(root, "dist/esm/lucide-react.mjs"), "utf8");
        /** @type {Map<string, string>} */
        const files = new Map();
        for (const [, list, file] of index.matchAll(/export \{([^}]*)\} from '(\.[^']+)'/g))
          for (const [, name] of list.matchAll(/default as (\w+)/g)) files.set(name, file);
        const sources = await Promise.all([...shell].map((file) => readFile(file, "utf8")));
        const names = [...new Set(sources.flatMap(iconNames))].sort();
        return {
          contents: names
            .map((name) => {
              const file = files.get(name);
              if (!file) throw new Error(`lucide-react has no icon ${name}`);
              return `export { default as ${name} } from ${JSON.stringify(file)};`;
            })
            .join("\n"),
          loader: "js",
          resolveDir: path.join(root, "dist/esm"),
        };
      });
    },
  };
}
