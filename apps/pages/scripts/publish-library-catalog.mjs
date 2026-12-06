// @ts-check
// Publish a build's view library catalog to an R2 bucket that serves a
// library origin (PAGES_LIBRARY_ORIGIN, DEPLOYMENT.md "Library origin").
//
//   node scripts/publish-library-catalog.mjs <bucket> [--dist dist] [--dry-run]
//
// Every file of each revision under <dist>/public/catalog/ goes to
// catalog/<revision>/<file> with its content type and an immutable cache
// header. A revision names its bytes, so publishing one again writes the same
// objects. Uploads run through wrangler and its current login.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { LIBRARY_CONTENT_TYPES, LIBRARY_REVISION } from "../shared/library-catalog.ts";
import {
  LIBRARY_CATALOG_DIRECTORY,
  LIBRARY_FILE,
  katexAssetDirectory,
} from "./library-catalog.mjs";

export const CATALOG_CACHE_CONTROL = "public, max-age=31536000, immutable";

/** The objects to upload for the catalogs in `dist`: {key, file, contentType},
 * manifest.json last in each revision, so a reader that finds a manifest finds
 * its files. Refuses a directory that is not a revision or a file the catalog
 * cannot hold.
 * @param {string} dist
 */
export async function catalogUploads(dist) {
  const root = path.join(dist, LIBRARY_CATALOG_DIRECTORY);
  const uploads = [];
  const publishedStyles = new Set();
  for (const revision of (await readdir(root)).sort()) {
    if (!LIBRARY_REVISION.test(revision))
      throw Error(`${root} holds ${revision}, which is not a catalog revision`);
    const names = (await readdir(path.join(root, revision))).sort((a, b) =>
      a === "manifest.json" ? 1 : b === "manifest.json" ? -1 : a.localeCompare(b, "en"),
    );
    const directory = path.join(root, revision);
    if (names.includes("katex.css")) {
      const css = await readFile(path.join(directory, "katex.css"));
      const prefix = katexAssetDirectory(createHash("sha256").update(css).digest("hex"));
      if (!publishedStyles.has(prefix)) {
        // Put the fonts before the stylesheet that references them.
        const fonts = names.filter((name) => /^KaTeX_[\w-]+\.(woff2?|ttf)$/.test(name));
        for (const name of [...fonts, "katex.css"]) {
          uploads.push({
            key: prefix + "/" + name,
            file: path.join(directory, name),
            contentType: LIBRARY_CONTENT_TYPES[path.extname(name).slice(1)],
          });
        }
        publishedStyles.add(prefix);
      }
    }
    for (const name of names) {
      if (!LIBRARY_FILE.test(name)) throw Error(`The library catalog cannot hold ${name}`);
      uploads.push({
        key: `catalog/${revision}/${name}`,
        file: path.join(root, revision, name),
        contentType: LIBRARY_CONTENT_TYPES[path.extname(name).slice(1)],
      });
    }
  }
  return uploads;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { dist: { type: "string", default: "dist" }, "dry-run": { type: "boolean" } },
  });
  const [bucket, ...extra] = positionals;
  const dist = values.dist;
  if (!bucket || extra.length) {
    console.error(
      "usage: node scripts/publish-library-catalog.mjs <bucket> [--dist dist] [--dry-run]",
    );
    process.exit(2);
  }
  for (const { key, file, contentType } of await catalogUploads(dist)) {
    const command = [
      "wrangler",
      "r2",
      "object",
      "put",
      `${bucket}/${key}`,
      "--remote",
      `--file=${file}`,
      `--content-type=${contentType}`,
      `--cache-control=${CATALOG_CACHE_CONTROL}`,
    ];
    console.log(command.join(" "));
    if (!values["dry-run"]) execFileSync("pnpm", ["exec", ...command], { stdio: "inherit" });
  }
}
