/**
 * Row writes to a keyed source: edit_page `upsert_rows`, `patch_rows` and
 * `delete_rows`, and the browser's POST /api/pages/<id>/source-rows.
 *
 * A write sends rows, never the file. The Page host reads the source's
 * current file, merges the rows (model/source-rows.ts), stores the result as
 * a new content-addressed asset and points the source at it. All of that runs
 * in the Page's queue, so two writers never merge into the same file: each
 * write sees the one before it, neither names a source revision, and two
 * writes to one cell keep the later. The whole file is read and stored again
 * for every write, whatever its size.
 *
 * The journal's fingerprint covers the rows as sent, and a retry under the
 * same nonce replays its receipt without merging again. The merged file is
 * stored in `prepare`, after every check that can refuse the write and before
 * the intent is journaled, as inline source text is (inline-sources.ts): a
 * write that stops between the two leaves an asset nothing names.
 */
import * as A from "@automerge/automerge";
import { agentFromProvenance } from "./client-provenance.ts";
import { publicIdentity } from "./gateway.ts";
import { HttpError } from "./auth.ts";
import { sourceRefusal } from "./host-support.ts";
import { imageAssetKey, persistPageAsset } from "./image-assets.ts";
import { SOURCES_DOC, PAGE_DOC, documentMutation, recoverDocumentMutations } from "./mutations.ts";
import { loadedPageValue, type PageIdentity, type PageToolCall } from "./page-host-types.ts";
import { parquetRows } from "./parquet-rows.ts";
import { authorOf } from "../model/author.ts";
import { requireSupportedSchema } from "../model/schema-features.ts";
import {
  applyRows,
  checkRowOperation,
  MAX_ROW_OPERATIONS,
  checkRowSelection,
  checkExactNumbers,
  readTable,
  selectRows,
  writeTable,
  type CellValue,
  type Column,
  type RowCounts,
  type SourceTable,
} from "../model/source-rows.ts";
import {
  readSource,
  setSourceRows,
  type KeyedAsset,
  type SourceOperation,
  type SourceRecord,
  type SourcesDoc,
} from "../model/sources-doc.ts";
import { JSON_MEDIA_TYPE } from "../shared/output-view.ts";
import { DATASET_MAX_BYTES, PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.ts";

type Host = import("./page-tools.ts").PageToolsHost;

const pageIdOf = (host: Host) => loadedPageValue(host.metadata, "metadata").pageId;
const missingFile = () => new HttpError(404, "Dataset not found in this Page", "dataset_not_found");

async function storedText(host: Host, assetId: string): Promise<string> {
  const read = await host.sourceBytesCache()?.readText(assetId, DATASET_MAX_BYTES);
  if (!read) throw missingFile();
  if (read.truncated) throw Error("A stored source is past the dataset size limit");
  return read.text;
}

/** Refuse a file whose bytes aren't UTF-8. Decoding put U+FFFD in their place,
 * and the next row write would store it over them. */
async function checkKeepsText(host: Host, assetId: string, text: string): Promise<void> {
  if (!text.includes("\uFFFD")) return;
  const object = await host.env.PAGES_ASSETS?.get(imageAssetKey(pageIdOf(host), assetId));
  if (!object?.body) throw missingFile();
  const bytes = await new Response(object.body as BodyInit).arrayBuffer();
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new HttpError(
      400,
      "This file isn't UTF-8 text, so writing its rows would lose characters. Save it as UTF-8 first.",
      "invalid_rows",
    );
  }
}

async function readRows(host: Host, source: SourceRecord): Promise<SourceTable> {
  if (!source.key)
    throw new HttpError(
      400,
      `${source.source_id} has no key column, so its rows can't be read or written one at a time. Declare one with set_source and key.`,
      "invalid_source",
    );
  return readTable(
    await storedText(host, source.asset_id),
    source.media_type,
    source.key,
    source.columns,
  );
}

/** Store `text` as this Page's asset, under the checks and the 5 MiB cap an
 * upload of the same bytes gets. */
async function storeRows(host: Host, text: string, mediaType: string): Promise<string> {
  const bucket = host.env.PAGES_ASSETS;
  if (!bucket) throw new HttpError(503, "Image storage is unavailable");
  const bytes = new TextEncoder().encode(text);
  const { asset } = await persistPageAsset(bucket, {
    pageId: pageIdOf(host),
    bytes,
    contentTypes: [mediaType],
    expect: { content_type: mediaType },
  });
  host.sourceBytesCache()?.put(asset.asset_id, bytes);
  return asset.asset_id;
}

/** The set_source operations of a batch that leave their source keyed: those
 * that name a key, and those that replace a keyed source without naming one,
 * which keep its key. `key: null` makes a source plain again. */
export function keyedOperations(
  operations: readonly SourceOperation[],
  previous: readonly (SourceRecord | null)[],
): { source_id: string; key: string; asset_id?: string }[] {
  return operations.flatMap((op, index) => {
    if (op.op !== "set_source" || op.key === null) return [];
    const key = op.key ?? previous[index]?.key;
    return key ? [{ source_id: op.source_id, key, asset_id: op.asset_id }] : [];
  });
}

/**
 * The file each keyed source of a set_source batch holds after it. Every
 * file is read and checked, so a source never takes a file without its key
 * column or with a repeated key; a Parquet file is stored again as CSV rows.
 */
export async function keyedAssets(
  host: Host,
  keyed: readonly { source_id: string; key: string; asset_id: string }[],
  mediaTypes: ReadonlyMap<string, string>,
): Promise<Map<string, KeyedAsset>> {
  const assets = new Map<string, KeyedAsset>();
  for (const { source_id, key, asset_id } of keyed) {
    try {
      let mediaType = mediaTypes.get(asset_id) ?? "",
        columns: Column[] | undefined,
        assetId = asset_id,
        text: string;
      if (mediaType === PARQUET_MEDIA_TYPE) {
        const object = await host.env.PAGES_ASSETS?.get(imageAssetKey(pageIdOf(host), asset_id));
        if (!object?.body) throw missingFile();
        ({ text, columns } = await parquetRows(
          new Uint8Array(await new Response(object.body as BodyInit).arrayBuffer()),
        ));
        mediaType = "text/csv";
      } else {
        text = await storedText(host, asset_id);
        await checkKeepsText(host, asset_id, text);
        if (mediaType === JSON_MEDIA_TYPE) checkExactNumbers(text);
      }
      const { shape } = readTable(text, mediaType, key, columns);
      if (columns) assetId = await storeRows(host, text, mediaType);
      assets.set(source_id, { asset_id: assetId, media_type: mediaType, shape });
    } catch (error) {
      const refusal = sourceRefusal(error);
      if (refusal.status < 500) refusal.message = `${source_id}: ${refusal.message}`;
      throw refusal;
    }
  }
  return assets;
}

/** read_page's `rows` of one keyed source. */
export async function readSourceRows(host: Host, source: SourceRecord, selection: unknown) {
  const checked = checkRowSelection(selection);
  return selectRows(await readRows(host, source), checked);
}

const pinKey = (sourceId: unknown, revision: unknown) => `${sourceId}\0${revision}`;

/** Add every pinned source revision in `value`, any part of a document. */
function collectPins(value: unknown, pins: Set<string>): void {
  if (!value || typeof value !== "object") return;
  const { source_id, revision } = value as { source_id?: unknown; revision?: unknown };
  if (source_id && revision) pins.add(pinKey(source_id, revision));
  for (const part of Object.values(value)) collectPins(part, pins);
}

/** The source revisions a Page's tables are pinned to. A document object never
 * changes, so a run of row writes reads the Page's blocks once. */
const tablePins = new WeakMap<object, Set<string>>();
function pinsOfPage(doc: ReturnType<NonNullable<Host["handle"]>["doc"]>): Set<string> {
  let pins = tablePins.get(doc);
  if (pins) return pins;
  pins = new Set();
  for (const block of Object.keys((doc.blocks as object | undefined) ?? {}))
    for (const span of A.spans(doc, ["blocks", block, "richText"]))
      if (span.type === "block") collectPins(span.value, pins);
  tablePins.set(doc, pins);
  return pins;
}

/** Whether a view or a table on this Page is pinned to a source revision. */
function revisionPinned(host: Host, sourceId: string, revision: string): boolean {
  const pins = new Set<string>();
  for (const [id] of host.servedViews()) collectPins(host.viewDoc(id), pins);
  const pin = pinKey(sourceId, revision);
  return (
    pins.has(pin) || pinsOfPage(loadedPageValue(host.handle, "document handle").doc()).has(pin)
  );
}

type Rows = Map<string, readonly CellValue[]>;
type Merge = { from: string; table: SourceTable; rows: Rows; assetId: string };

/** One batch of row operations, applied in order and journaled as one write.
 * A batch that names one source several times raises its revision once. */
export async function writeSourceRows(
  host: Host,
  request: Request,
  identity: PageIdentity,
  body: PageToolCall,
) {
  const args = body.arguments ?? {};
  const agent = agentFromProvenance(
    "clientProvenance" in identity ? identity.clientProvenance : undefined,
  );
  const page = () => loadedPageValue(host.handle, "document handle").doc();
  const editor = async () =>
    loadedPageValue(host.policy, "access policy").account(await host.identify(request), true);
  const handle = host.sourcesHandle;
  if (!host.sourcesView() || !handle)
    throw new HttpError(404, "No source with this ID on this Page", "source_not_found");
  if (host.pageEditable())
    await recoverDocumentMutations(host.ctx.storage, handle, () => host.flush(), SOURCES_DOC);

  const merges = new Map<string, Merge>();
  let edits: ({ op: string; source_id: string } & RowCounts)[] = [];
  return await documentMutation({
    storage: host.ctx.storage,
    hostActorPrefix: loadedPageValue(host.plain, "sync host").hostActorPrefix,
    handle,
    doc: SOURCES_DOC,
    // edit_page's nonces share one lane, whichever document a batch writes.
    lane: PAGE_DOC,
    // A row names itself by its key, so a write depends on no Page revision.
    baseRevision: () => undefined,
    pageId: pageIdOf(host),
    operation: body.operation,
    // No revision or conflict_scope: a row write depends on neither, and a
    // retry that read the Page again in between is still the same write.
    args: { nonce: args.nonce, operations: args.operations },
    identity,
    agent,
    guard: (input) => {
      requireSupportedSchema(page());
      return input;
    },
    schemaDoc: page,
    pageHeads: () => A.getHeads(page()),
    prepare: async () => {
      try {
        if (
          !Array.isArray(args.operations) ||
          !args.operations.length ||
          args.operations.length > MAX_ROW_OPERATIONS
        )
          throw new HttpError(
            400,
            `Provide 1 to ${MAX_ROW_OPERATIONS} row operations; one operation takes many rows`,
            "invalid_rows",
          );
        edits = [];
        for (const raw of args.operations) {
          const op = checkRowOperation(raw);
          let merge = merges.get(op.source_id);
          if (!merge) {
            const source = readSource(host.sourcesView() as SourcesDoc, op.source_id);
            const table = await readRows(host, source);
            merge = { from: source.asset_id, table, rows: table.rows, assetId: "" };
            merges.set(op.source_id, merge);
          }
          const { table, counts } = applyRows(merge.table, op, merge.rows);
          merge.table = table;
          edits.push({ op: op.op, source_id: op.source_id, ...counts });
        }
      } catch (error) {
        throw sourceRefusal(error);
      }
      await editor();
      for (const merge of merges.values())
        merge.assetId = await storeRows(host, writeTable(merge.table), merge.table.mediaType);
      // Access can change while the files are stored.
      await editor();
    },
    apply: (draft) => {
      const by = authorOf(publicIdentity(identity), agent);
      const at = new Date().toISOString();
      const revisions = new Map(
        Array.from(merges, ([id, { from, assetId }]) => [
          id,
          setSourceRows(draft as SourcesDoc, id, {
            from,
            assetId,
            by,
            at,
            pinned: (revision) => revisionPinned(host, id, revision),
          }),
        ]),
      );
      const cache = host.sourceBytesCache();
      for (const { from, assetId } of merges.values()) if (from !== assetId) cache?.drop(from);
      return {
        edits: edits.map(({ op, source_id, ...counts }) => ({
          op,
          source_id,
          source_revision: revisions.get(source_id),
          ...Object.fromEntries(Object.entries(counts).filter(([, count]) => count > 0)),
        })),
      };
    },
    flush: () => host.flush(),
  });
}
