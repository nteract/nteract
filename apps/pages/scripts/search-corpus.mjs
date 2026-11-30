// The search prototypes' corpus: the repository's own Markdown docs
// (apps/pages/*.md and docs/**/*.md), each imported through Pages' Markdown
// import into a Page document (model/page.mjs) and projected into search
// sections (model/search-sections.mjs). Its model imports need the tsconfig
// paths, so a script that imports this module runs under tsx.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as A from "@automerge/automerge";
import { createPageData, initializePage } from "../model/page.mjs";
import { pageSearchSections } from "../model/search-sections.mjs";

export const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const root = path.resolve(app, "../..");

async function markdownFiles(directory) {
  const out = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) out.push(...(await markdownFiles(file)));
    else if (entry.name.endsWith(".md")) out.push(file);
  }
  return out;
}

/**
 * Import every corpus file as a Page. Returns `{ corpus, failed, importMs }`:
 * `corpus` is `[{ title, sections, truncated }]` in path order, with the
 * repository-relative path as the title; `failed` names each file the import
 * refused, with its error. `pageId(n)` is the id the n-th imported Page's
 * document is created with.
 */
export async function loadCorpus(pageId) {
  const files = [
    ...(await readdir(app))
      .filter((name) => name.endsWith(".md"))
      .map((name) => path.join(app, name)),
    ...(await markdownFiles(path.join(root, "docs"))),
  ].sort();
  const corpus = [];
  const failed = [];
  let importMs = 0;
  for (const file of files) {
    const markdown = await readFile(file, "utf8");
    const title = path.relative(root, file);
    const started = performance.now();
    try {
      const doc = A.change(
        A.from(createPageData({ pageId: pageId(corpus.length), title })),
        (draft) => initializePage(draft, markdown),
      );
      const projected = await pageSearchSections(doc);
      A.free(doc);
      corpus.push({ title, ...projected });
    } catch (error) {
      failed.push(`${title}: ${error.message}`);
    }
    importMs += performance.now() - started;
  }
  return { corpus, failed, importMs };
}
