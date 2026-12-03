// @ts-check
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const TAILWIND_ENTRY = /(?:^|[/\\])viewer[/\\]tailwind\.css$/;
const IMPORT_SPECIFIER =
  /(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;
const STRING_LITERAL =
  /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|`([^`\\]*(?:\\.[^`\\]*)*)`/g;
const TOKEN_SEPARATOR = /[\s"'`{};,<>]+/;
const TSX_FILE = /\.tsx$/;
const TS_OR_TSX_FILE = /\.tsx?$/;
const TEST_FILE = /\.test\./;

/** Resolve an `@/components/ui/*` specifier (or relative import within `src/components/ui/`)
 * to an existing file under `src/components/ui/`.
 * @param {string} root
 * @param {string} fromFile
 * @param {string} specifier
 */
function resolveSharedUiFile(root, fromFile, specifier) {
  const uiRoot = path.join(root, "src/components/ui");
  let base;
  if (specifier.startsWith("@/components/ui/")) {
    base = path.join(uiRoot, specifier.slice("@/components/ui/".length));
  } else if (specifier.startsWith(".") && fromFile.startsWith(uiRoot + path.sep)) {
    base = path.resolve(path.dirname(fromFile), specifier);
    if (!base.startsWith(uiRoot + path.sep)) return undefined;
  } else {
    return undefined;
  }
  return [
    base,
    `${base}.tsx`,
    `${base}.ts`,
    path.join(base, "index.tsx"),
    path.join(base, "index.ts"),
  ].find((candidate) => existsSync(candidate) && lstatSync(candidate).isFile());
}

/** Collect all `.tsx` files in `apps/pages/viewer` (excluding tests) and any
 * `src/components/ui/*` files transitively imported from `apps/pages/viewer/*.{ts,tsx}`.
 * @param {string} app
 * @param {string} root
 */
export function tailwindSourceFiles(app, root) {
  const viewerDir = path.join(app, "viewer");
  /** @type {Set<string>} */
  const candidateFiles = new Set();
  /** @type {Set<string>} */
  const visited = new Set();
  /** @type {string[]} */
  const queue = [];

  /** @param {string} file
   * @param {boolean} collectCandidates */
  const enqueue = (file, collectCandidates) => {
    const resolved = path.resolve(file);
    if (collectCandidates) candidateFiles.add(resolved);
    if (visited.has(resolved)) return;
    visited.add(resolved);
    queue.push(resolved);
  };

  /** @param {string} dir */
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir).sort()) {
      const entry = path.join(dir, name);
      const stat = lstatSync(entry);
      if (stat.isDirectory()) walk(entry);
      else if (stat.isFile() && TS_OR_TSX_FILE.test(name) && !TEST_FILE.test(name))
        enqueue(entry, TSX_FILE.test(name));
    }
  };
  walk(viewerDir);

  while (queue.length) {
    const file = /** @type {string} */ (queue.shift());
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(IMPORT_SPECIFIER)) {
      const specifier = match[1] ?? match[2];
      if (!specifier) continue;
      const resolved = resolveSharedUiFile(root, file, specifier);
      if (resolved) enqueue(resolved, true);
    }
  }
  return [...candidateFiles].sort();
}

/** Extract candidate Tailwind utility tokens from string and template literals.
 * @param {string} source
 * @param {Set<string>} out
 */
export function collectTailwindCandidates(source, out) {
  for (const match of source.matchAll(STRING_LITERAL)) {
    const literal = match[1] ?? match[2] ?? match[3] ?? "";
    for (const raw of literal.split(TOKEN_SEPARATOR)) {
      if (!raw || raw.length > 160) continue;
      out.add(raw);
    }
  }
}

/** Compile `viewer/tailwind.css` with Tailwind v4 (theme + shared tokens +
 * used utilities, without preflight) using the workspace root's `tailwindcss`.
 * @param {string} entryFile
 * @param {string} app
 * @param {{ root?: string, extraCandidates?: Iterable<string> }} [options]
 */
export async function compilePagesTailwind(entryFile, app, options = {}) {
  const root = path.resolve(options.root ?? path.resolve(app, "../.."));
  const rootRequire = createRequire(path.join(root, "package.json"));
  const twDir = path.dirname(rootRequire.resolve("tailwindcss/package.json"));
  /** @type {{ compile: (css: string, opts?: { base?: string, loadStylesheet?: (id: string, base: string) => Promise<{ path: string, base: string, content: string }> }) => Promise<{ build: (candidates: string[]) => string }> }} */
  const { compile } = rootRequire("tailwindcss");

  const entryCss = readFileSync(entryFile, "utf8");
  const compiler = await compile(entryCss, {
    base: path.dirname(entryFile),
    loadStylesheet: async (id, base) => {
      const resolved =
        id === "tailwindcss/theme.css"
          ? path.join(twDir, "theme.css")
          : id === "tailwindcss/utilities.css"
            ? path.join(twDir, "utilities.css")
            : id === "tailwindcss"
              ? path.join(twDir, "index.css")
              : path.resolve(base, id);
      return {
        path: resolved,
        base: path.dirname(resolved),
        content: readFileSync(resolved, "utf8"),
      };
    },
  });

  /** @type {Set<string>} */
  const candidates = new Set();
  for (const file of tailwindSourceFiles(app, root))
    collectTailwindCandidates(readFileSync(file, "utf8"), candidates);
  if (options.extraCandidates) for (const token of options.extraCandidates) candidates.add(token);

  return compiler.build([...candidates]);
}

/** esbuild plugin compiling `viewer/tailwind.css` through Tailwind v4.
 * @param {string} app
 * @returns {import("esbuild").Plugin}
 */
export function browserTailwindPlugin(app) {
  return {
    name: "pages-browser-tailwind",
    setup(build) {
      build.onLoad({ filter: TAILWIND_ENTRY }, async (args) => {
        const contents = await compilePagesTailwind(args.path, app);
        return { contents, loader: "css", resolveDir: path.dirname(args.path) };
      });
    },
  };
}
