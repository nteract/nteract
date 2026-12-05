// @ts-check
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const TAILWIND_ENTRY = /(?:^|[/\\])viewer[/\\]tailwind\.css$/;
const IMPORT_SPECIFIER =
  /(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;
const STRING_LITERAL =
  /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|`([^`\\]*(?:\\.[^`\\]*)*)`/g;
const CLASS_SITE = /\b(?:[A-Za-z]*[cC]lassName\s*[=:]\s*|(?:cn|cva)\s*\()/g;
const TOKEN_SEPARATOR = /[\s"'`{};<>]+/;
const EDGE_COMMA = /^,+|,+$/g;
const VIEWER_SOURCE_FILE = /\.[jt]sx?$/;
const TEST_FILE = /\.test\./;
const EXTENSIONS = ["", ".tsx", ".ts", ".jsx", ".js", ".mjs"];

/** Resolve an `@/components/ui/*` specifier (or relative import within `src/components/ui/`)
 * to an existing file strictly inside `src/components/ui/`.
 * @param {string} root
 * @param {string} fromFile
 * @param {string} specifier
 */
function resolveSharedUiFile(root, fromFile, specifier) {
  const uiRoot = path.resolve(root, "src/components/ui");
  let base;
  if (specifier.startsWith("@/components/ui/")) {
    base = path.resolve(uiRoot, specifier.slice("@/components/ui/".length));
  } else if (specifier.startsWith(".") && fromFile.startsWith(uiRoot + path.sep)) {
    base = path.resolve(path.dirname(fromFile), specifier);
  } else {
    return undefined;
  }
  if (!base.startsWith(uiRoot + path.sep)) return undefined;
  const candidates = [
    ...EXTENSIONS.map((ext) => `${base}${ext}`),
    ...EXTENSIONS.slice(1).map((ext) => path.join(base, `index${ext}`)),
  ];
  return candidates.find((candidate) => existsSync(candidate) && lstatSync(candidate).isFile());
}

/** Collect all non-test source files in `apps/pages/viewer` and any
 * `src/components/ui/*` files they transitively import.
 * @param {string} app
 * @param {string} root
 */
export function tailwindSourceFiles(app, root) {
  const viewerDir = path.join(app, "viewer");
  /** @type {Set<string>} */
  const files = new Set();
  /** @type {string[]} */
  const queue = [];

  /** @param {string} file */
  const enqueue = (file) => {
    const resolved = path.resolve(file);
    if (files.has(resolved)) return;
    files.add(resolved);
    queue.push(resolved);
  };

  /** @param {string} dir */
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir).sort()) {
      const entry = path.join(dir, name);
      const stat = lstatSync(entry);
      if (stat.isDirectory()) walk(entry);
      else if (stat.isFile() && VIEWER_SOURCE_FILE.test(name) && !TEST_FILE.test(name))
        enqueue(entry);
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
      if (resolved) enqueue(resolved);
    }
  }
  return [...files].sort();
}

/** Advance past a balanced delimited expression (quotes or `{...}` / `(...)`)
 * starting at `start`, returning the exclusive end index.
 * @param {string} source
 * @param {number} start
 * @param {string} open
 * @param {string} close
 */
function scanBalanced(source, start, open, close) {
  let depth = 0;
  let quote = "";
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === "\\") {
        i++;
      } else if (ch === quote) {
        quote = "";
      }
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i + 2);
      if (nl < 0) return source.length;
      i = nl;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end < 0) return source.length;
      i = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return source.length;
}

/** Extract candidate Tailwind utility tokens from string and template literals.
 * @param {string} source
 * @param {Set<string>} out
 */
export function collectTailwindCandidates(source, out) {
  for (const match of source.matchAll(STRING_LITERAL)) {
    const literal = match[1] ?? match[2] ?? match[3] ?? "";
    for (const part of literal.split(TOKEN_SEPARATOR)) {
      const raw = part.replace(EDGE_COMMA, "");
      if (!raw || raw.length > 160) continue;
      out.add(raw);
    }
  }
}

/** Extract candidates only from `className` / `*ClassName` attributes and
 * `cn(...)` / `cva(...)` calls so plain prose strings in `apps/pages/viewer/`
 * do not emit unused Tailwind utilities (such as `.container` or `.table`).
 * @param {string} source
 * @param {Set<string>} out
 */
export function collectViewerClassCandidates(source, out) {
  for (const match of source.matchAll(CLASS_SITE)) {
    const endOfMatch = match.index + match[0].length;
    if (match[0].endsWith("(")) {
      const end = scanBalanced(source, endOfMatch - 1, "(", ")");
      collectTailwindCandidates(source.slice(endOfMatch - 1, end), out);
      continue;
    }
    const ch = source[endOfMatch];
    if (ch === "{") {
      const end = scanBalanced(source, endOfMatch, "{", "}");
      collectTailwindCandidates(source.slice(endOfMatch, end), out);
    } else if (ch === '"' || ch === "'" || ch === "`") {
      let i = endOfMatch + 1;
      while (i < source.length) {
        if (source[i] === "\\") i += 2;
        else if (source[i] === ch) {
          i++;
          break;
        } else i++;
      }
      collectTailwindCandidates(source.slice(endOfMatch, i), out);
    }
  }
}

/** Compile `viewer/tailwind.css` with Tailwind v4 (theme + shared tokens +
 * used utilities, without preflight) using the workspace root's `tailwindcss`.
 * @param {string} entryFile
 * @param {string} app
 * @param {{ root?: string, extraCandidates?: Iterable<string>, sourceFiles?: string[] }} [options]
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
  const uiRoot = path.resolve(root, "src/components/ui") + path.sep;
  for (const file of options.sourceFiles ?? tailwindSourceFiles(app, root)) {
    const src = readFileSync(file, "utf8");
    if (file.startsWith(uiRoot)) collectTailwindCandidates(src, candidates);
    else collectViewerClassCandidates(src, candidates);
  }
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
