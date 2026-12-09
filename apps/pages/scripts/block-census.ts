// Report how a deployment's Pages are split into storage blocks, from the
// block stats projection each Page host writes into the catalog D1
// (worker/block-stats.ts). Read-only: one SELECT, and nothing is written.
//
// Local celld: copies the catalog D1's SQLite file (and WAL) into a temporary
// directory and reads the copy.
//
//   tsx --tsconfig tsconfig.runtime.json scripts/block-census.ts \
//     --celld ~/.local/share/pages-tailnet/app/.celld/dev [--json census.json]
//
// Cloudflare: runs `wrangler d1 execute --remote --json` against the catalog
// database (the one bound as DB). Wrangler uses whatever login its
// environment selects, so set XDG_CONFIG_HOME to the deployment's account
// first and check `wrangler whoami`.
//
//   tsx --tsconfig tsconfig.runtime.json scripts/block-census.ts \
//     --wrangler <database name> [--config wrangler.jsonc] [--json census.json]
//
// A Page without a row has not been written since this build landed and not
// yet reached by the hourly backfill; it is counted under `unread`. The report
// holds counts and Page ids only.
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import type { BlockReport } from "../model/block-stats.ts";

export type PageCensus =
  | ({ page_id: string; state: string; read: "ok"; stats_version: number } & BlockReport)
  | { page_id: string; state: string; read: string };

export type CensusSummary = {
  pages: number;
  read: number;
  unread: Record<string, number>;
  by_state: Record<string, number>;
  multi_block: number;
  with_blank_block: number;
  one_node_per_block: number;
  /** Block count → number of Pages with that many blocks. */
  blocks_per_page: Record<string, number>;
};

export type CensusRow = {
  page_id: string;
  state: string;
  stats_version: number | null;
  blocks: number | null;
  blank_blocks: number | null;
  one_node_per_block: number | null;
  nodes_per_block: string | null;
};

export const CENSUS_QUERY = `SELECT p.page_id AS page_id, p.state AS state,
  b.stats_version AS stats_version, b.blocks AS blocks, b.blank_blocks AS blank_blocks,
  b.one_node_per_block AS one_node_per_block, b.nodes_per_block AS nodes_per_block
FROM pages_catalog_pages p
LEFT JOIN pages_catalog_page_blocks b ON b.page_id = p.page_id
WHERE p.kind = 'page' AND p.state != 'deleted'
ORDER BY p.page_id`;

export function censusFromRow(row: CensusRow): PageCensus {
  if (row.blocks === null || row.stats_version === null)
    return { page_id: row.page_id, state: row.state, read: "no_row" };
  return {
    page_id: row.page_id,
    state: row.state,
    read: "ok",
    stats_version: row.stats_version,
    blocks: row.blocks,
    nodes_per_block: JSON.parse(row.nodes_per_block ?? "[]") as number[],
    blank_blocks: row.blank_blocks ?? 0,
    one_node_per_block: row.one_node_per_block === 1,
  };
}

export function summarize(pages: readonly PageCensus[]): CensusSummary {
  const count = (into: Record<string, number>, key: string) => {
    into[key] = (into[key] ?? 0) + 1;
  };
  const summary: CensusSummary = {
    pages: pages.length,
    read: 0,
    unread: {},
    by_state: {},
    multi_block: 0,
    with_blank_block: 0,
    one_node_per_block: 0,
    blocks_per_page: {},
  };
  for (const page of pages) {
    count(summary.by_state, page.state);
    if (!("blocks" in page)) {
      count(summary.unread, page.read);
      continue;
    }
    summary.read++;
    count(summary.blocks_per_page, String(page.blocks));
    if (page.blocks > 1) summary.multi_block++;
    if (page.blank_blocks > 0) summary.with_blank_block++;
    if (page.one_node_per_block) summary.one_node_per_block++;
  }
  summary.blocks_per_page = Object.fromEntries(
    Object.entries(summary.blocks_per_page).sort(([a], [b]) => Number(a) - Number(b)),
  );
  return summary;
}

/** A celld D1 database's newest SQLite file, by epoch. */
async function newestEpoch(dir: string): Promise<string | null> {
  const epochs = (await readdir(join(dir, "ltx")).catch(() => []))
    .filter((name) => /^e\d+$/.test(name))
    .sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)));
  for (const epoch of epochs) {
    const file = join(dir, "ltx", epoch, "db.sqlite");
    if (
      await stat(file).then(
        () => true,
        () => false,
      )
    )
      return file;
  }
  return null;
}

/** Size and modification time of a file and its WAL, to see whether they changed. */
async function fingerprint(file: string): Promise<string> {
  const parts = [];
  for (const suffix of ["", "-wal"]) {
    const info = await stat(file + suffix).catch(() => null);
    parts.push(info ? `${info.size}:${info.mtimeMs}` : "-");
  }
  return parts.join("/");
}

/** Copy a live SQLite file and its WAL into `into`, and open the copy. A copy
 * counts only if neither file changed while it was taken; otherwise a
 * checkpoint could leave frames in neither copy, so it tries again. SQLite
 * rebuilds the shared-memory index from the WAL, so that is not copied. */
async function openCopy(file: string, into: string, attempts = 5): Promise<DatabaseSync> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const before = await fingerprint(file);
    await rm(join(into, "db.sqlite-wal"), { force: true });
    for (const suffix of ["", "-wal"])
      await copyFile(file + suffix, join(into, `db.sqlite${suffix}`)).catch((error) => {
        if (suffix === "" || error.code !== "ENOENT") throw error;
      });
    if ((await fingerprint(file)) === before) return new DatabaseSync(join(into, "db.sqlite"));
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${file} kept changing while it was copied; try again`);
}

/** Rows from the celld D1 database that holds the catalog tables. */
export async function celldRows(dataDir: string): Promise<CensusRow[]> {
  const runtime = join(dataDir, "runtime");
  const scratch = await mkdtemp(join(tmpdir(), "pages-block-census-"));
  try {
    for (const name of (await readdir(runtime)).filter((n) => n.startsWith("__D1Database:"))) {
      const file = await newestEpoch(join(runtime, name));
      if (!file) continue;
      const db = await openCopy(file, await mkdtemp(join(scratch, "d1-")));
      try {
        const tables = db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('pages_catalog_pages', 'pages_catalog_page_blocks')",
          )
          .all();
        if (tables.length < 2) continue;
        return db.prepare(CENSUS_QUERY).all() as CensusRow[];
      } finally {
        db.close();
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  throw new Error(
    "No celld D1 database holds pages_catalog_page_blocks; the deployment runs an older build",
  );
}

/** Rows from a Cloudflare D1 database through `wrangler d1 execute --remote`. */
export async function wranglerRows(database: string, config?: string): Promise<CensusRow[]> {
  const args = ["--no-install", "wrangler", "d1", "execute", database, "--remote", "--json"];
  if (config) args.push("--config", config);
  args.push("--command", CENSUS_QUERY.replace(/\s+/g, " "));
  const { stdout } = await promisify(execFile)("npx", args, { maxBuffer: 64 * 1024 * 1024 });
  const results = JSON.parse(stdout) as Array<{ results?: CensusRow[] }>;
  return results.flatMap((result) => result.results ?? []);
}

export function formatTable(pages: readonly PageCensus[], summary: CensusSummary): string {
  const lines = ["page_id                               state    blocks  blank  nodes per block"];
  for (const page of pages) {
    const id = page.page_id.padEnd(36);
    if (!("blocks" in page)) {
      lines.push(`${id}  ${page.state.padEnd(7)}  (${page.read})`);
      continue;
    }
    const nodes = page.nodes_per_block.join(",");
    lines.push(
      `${id}  ${page.state.padEnd(7)}  ${String(page.blocks).padStart(6)}  ${String(page.blank_blocks).padStart(5)}  ${nodes.length > 60 ? `${nodes.slice(0, 57)}...` : nodes}`,
    );
  }
  const distribution = Object.entries(summary.blocks_per_page)
    .map(([blocks, n]) => `${blocks}:${n}`)
    .join("  ");
  lines.push(
    "",
    `Pages: ${summary.pages} (read ${summary.read}${Object.keys(summary.unread).length ? `; unread ${JSON.stringify(summary.unread)}` : ""})`,
    `States: ${JSON.stringify(summary.by_state)}`,
    `More than one block: ${summary.multi_block}`,
    `One node per block: ${summary.one_node_per_block}`,
    `With a blank block: ${summary.with_blank_block}`,
    `Blocks per Page (blocks:Pages): ${distribution}`,
  );
  return lines.join("\n");
}

function option(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

async function main(args: readonly string[]) {
  const celld = option(args, "--celld");
  const database = option(args, "--wrangler");
  if (!celld === !database) throw new Error("Pass one of --celld <dir> or --wrangler <database>");
  const rows = celld
    ? await celldRows(celld)
    : await wranglerRows(database as string, option(args, "--config"));
  const pages = rows.map(censusFromRow);
  const summary = summarize(pages);
  console.log(formatTable(pages, summary));
  const jsonPath = option(args, "--json") ?? "block-census.json";
  await writeFile(
    jsonPath,
    `${JSON.stringify({ generated_at: new Date().toISOString(), summary, pages }, null, 2)}\n`,
  );
  console.log(`\nWrote ${jsonPath}`);
}

if (import.meta.url === `file://${process.argv[1]}`) await main(process.argv.slice(2));
