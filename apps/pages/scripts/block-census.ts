// Count how each stored Page of a local celld deployment is split into storage
// blocks. Read-only: it copies each Page's Durable Object SQLite file (with its
// WAL) into a temporary directory and reads the copy, and opens the celld
// object store as immutable. It never writes to the deployment.
//
//   tsx --tsconfig tsconfig.runtime.json scripts/block-census.ts \
//     [--data ~/.local/share/pages-tailnet/app/.celld/dev] [--json census.json]
//
// `--data` is celld's state directory: `objects.sqlite3` plus `runtime/`, where
// each woken Durable Object keeps its SQLite file at
// `runtime/<Class>:<hash>/ltx/e<epoch>/db.sqlite`. A Page whose cell is in the
// object store but has no runtime file (such as a Page id that was looked up but never created) is counted as `no_storage` and
// left out of the block figures.
//
// The report holds counts and Page ids only, never titles or text.
import { copyFile, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { deserialize } from "node:v8";
import * as A from "@automerge/automerge";
import { nodeAddresses } from "../model/addresses.ts";
import { orderedBlockIds } from "../model/order.ts";
import type { PageDoc } from "../types/pages.d.ts";
import { isBlankBlock } from "../model/richtext-format.ts";
import { pageState } from "../worker/authz.ts";
import { concat, DocStore, type ByteStore } from "../sync/doc-store.ts";
import { hostTreeOf } from "../sync/host-handle.ts";

export type BlockReport = {
  blocks: number;
  /** Top-level node count of each block, in flow order. */
  nodes_per_block: number[];
  /** Blocks whose only content is an empty paragraph. */
  blank_blocks: number;
  /** More than one block, and every block holds exactly one top-level node. */
  one_node_per_block: boolean;
};

export type PageCensus =
  | ({ object: string; page_id: string; state: string; read: "ok" } & BlockReport)
  | { object: string; page_id: string | null; state: string | null; read: string; error?: string };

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

/** How one Page document is split into storage blocks. */
export function blockReport(doc: A.Doc<PageDoc>): BlockReport {
  const ids = orderedBlockIds(doc);
  const nodes = ids.map((id) => nodeAddresses(doc, id).length);
  return {
    blocks: ids.length,
    nodes_per_block: nodes,
    blank_blocks: ids.filter((id) => isBlankBlock(doc.blocks[id] as A.Doc<{ richText: string }>))
      .length,
    one_node_per_block: ids.length > 1 && nodes.every((n) => n === 1),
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
    count(summary.by_state, page.state ?? "unknown");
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

const PLAIN = "plain/";

/** DocStore's byte store over a Page object's `_cf_KV` rows, under `plain/`. */
function rowStore(values: ReadonlyMap<string, unknown>): ByteStore {
  const refuse = () => Promise.reject(new Error("block census is read-only"));
  return {
    load: async (key) => {
      const value = values.get(PLAIN + key);
      return value === undefined ? undefined : new Uint8Array(value as Uint8Array);
    },
    list: async (prefix) =>
      [...values.keys()]
        .filter((key) => key.startsWith(PLAIN + prefix))
        .map((key) => key.slice(PLAIN.length))
        .sort(),
    saveMany: refuse,
    remove: refuse,
  };
}

/**
 * Read one Page from its Durable Object storage rows: `host/document` names
 * the Page document, whose history DocStore reads from `plain/sync/`. Values
 * are V8-serialized, as the Durable Object storage API writes them.
 */
export async function censusFromRows(
  object: string,
  rows: Iterable<{ k: string; v: Uint8Array }>,
): Promise<PageCensus> {
  const values = new Map<string, unknown>();
  for (const { k, v } of rows) values.set(k, deserialize(v));
  const record = values.get("host/document") as
    | { pageId?: string; documentId?: string; deleted?: boolean; trash?: unknown; purged?: unknown }
    | undefined;
  if (!record?.documentId)
    return { object, page_id: record?.pageId ?? null, state: null, read: "no_host_record" };
  const base = {
    object,
    page_id: String(record.pageId),
    state: pageState(record as Parameters<typeof pageState>[0]),
  };
  const stored = await new DocStore(rowStore(values)).read(hostTreeOf(record.documentId));
  if (!stored) return { ...base, read: "no_history" };
  if (stored.manifest.format !== "automerge") return { ...base, read: "not_automerge" };
  const doc = A.load<PageDoc>(
    concat([stored.snapshot, ...stored.chunks].filter((p): p is Uint8Array => p !== null)),
  );
  return { ...base, read: "ok", ...blockReport(doc) };
}

/** Copy a live SQLite file and its WAL into `into`, and open the copy. */
async function openCopy(file: string, into: string): Promise<DatabaseSync> {
  for (const suffix of ["", "-wal", "-shm"])
    await copyFile(file + suffix, join(into, `db.sqlite${suffix}`)).catch((error) => {
      if (suffix === "" || error.code !== "ENOENT") throw error;
    });
  return new DatabaseSync(join(into, "db.sqlite"));
}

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

/** Page object names (`Page:<hash>`) that have cells in celld's object store. */
function storedPageObjects(dataDir: string): string[] {
  const db = new DatabaseSync(new URL(`file://${join(dataDir, "objects.sqlite3")}?immutable=1`), {
    readOnly: true,
  });
  try {
    const rows = db
      .prepare(
        "SELECT DISTINCT substr(key, 7, instr(substr(key, 7), '/') - 1) AS object FROM objects WHERE key LIKE 'cells/Page:%'",
      )
      .all() as Array<{ object: string }>;
    return rows.map((row) => row.object);
  } finally {
    db.close();
  }
}

export async function celldCensus(dataDir: string): Promise<PageCensus[]> {
  const runtime = join(dataDir, "runtime");
  const objects = new Set([
    ...storedPageObjects(dataDir),
    ...(await readdir(runtime)).filter((name) => name.startsWith("Page:")),
  ]);
  const scratch = await mkdtemp(join(tmpdir(), "pages-block-census-"));
  const pages: PageCensus[] = [];
  try {
    for (const object of [...objects].sort()) {
      const file = await newestEpoch(join(runtime, object));
      if (!file) {
        pages.push({ object, page_id: null, state: null, read: "no_storage" });
        continue;
      }
      const into = await mkdtemp(join(scratch, "page-"));
      let db: DatabaseSync | undefined;
      try {
        db = await openCopy(file, into);
        const rows = db
          .prepare("SELECT k, v FROM _cf_KV WHERE k = 'host/document' OR k LIKE 'plain/sync/%'")
          .all() as Array<{ k: string; v: Uint8Array }>;
        pages.push(await censusFromRows(object, rows));
      } catch (error) {
        pages.push({ object, page_id: null, state: null, read: "error", error: String(error) });
      } finally {
        db?.close();
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return pages;
}

export function formatTable(pages: readonly PageCensus[], summary: CensusSummary): string {
  const lines = ["page_id                               state    blocks  blank  nodes per block"];
  for (const page of pages) {
    const id = (page.page_id ?? page.object.slice(0, 36)).padEnd(36);
    if (!("blocks" in page)) {
      lines.push(`${id}  ${(page.state ?? "-").padEnd(7)}  (${page.read})`);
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
  const dataDir =
    option(args, "--data") ?? join(homedir(), ".local/share/pages-tailnet/app/.celld/dev");
  const jsonPath = option(args, "--json") ?? "block-census.json";
  const pages = await celldCensus(dataDir);
  const summary = summarize(pages);
  console.log(formatTable(pages, summary));
  await writeFile(
    jsonPath,
    `${JSON.stringify({ generated_at: new Date().toISOString(), summary, pages }, null, 2)}\n`,
  );
  console.log(`\nWrote ${jsonPath}`);
}

if (import.meta.url === `file://${process.argv[1]}`) await main(process.argv.slice(2));
