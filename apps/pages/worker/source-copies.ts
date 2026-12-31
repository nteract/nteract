/**
 * edit_page `set_source` with `source_from`: copy a named source from another
 * readable Project or Page onto the edited Page and record its upstream
 * provenance (`upstream: { from, source_id, revision, asset_id }`).
 *
 * Follows the same two-pass gateway/host contract as `asset_from`
 * (dataset-copies.ts):
 * - Pass 1 forwards the caller's original `operations` (with `source_from`
 *   intact) to the destination Page host so journal receipt replay and local
 *   precondition checks (access, source_revision, tombstones, caps) run first.
 *   A retry with the same nonce replays its recorded receipt without touching
 *   the upstream Page or R2, even if upstream has since changed or been deleted.
 * - For a new intent, the host answers `409` with `x-pages-source-copy: required`
 *   before journaling anything.
 * - The gateway resolves each upstream source with the caller's credentials,
 *   copies the underlying asset bytes into the destination Page's R2 prefix
 *   outside the host's queue, and forwards the same `arguments` beside a
 *   host-only `source_copies` sidecar.
 * - Pass 2 verifies the copied assets on the destination Page and writes the
 *   source entries with their `upstream` provenance in one Automerge change.
 */
import { HttpError } from "./auth.ts";
import { copySourceAsset } from "./image-assets.ts";
import {
  checkSourceFrom,
  type ResolvedSourceCopy,
  type SourceFromRef,
} from "../model/sources-doc.ts";
import { validAssetId } from "../shared/image-assets.ts";
import { isPageId, isProjectId } from "../shared/routes.ts";
import { validSourceId, validSourceName } from "../shared/sources.ts";

export type AssetR2Bucket = import("./image-assets.ts").AssetR2Bucket;

export const SOURCE_COPY_REQUIRED_HEADER = "x-pages-source-copy";
export const MAX_SOURCE_COPIES = 8;
const COPY_CONCURRENCY = 2;

export const SOURCE_COPY_ERROR_CODES = Object.freeze([
  "source_not_readable",
  "source_not_found",
  "unknown_source_revision",
  "source_unavailable",
  "not_a_dataset",
  "dataset_not_found",
  "dataset_too_large",
  "too_many_copies",
  "invalid_source",
]);

/** Thrown by the Page host when a batch has `source_from` ops that haven't been resolved yet. */
export class SourceCopyRequired extends Error {
  declare sourceIds: string[];

  constructor(sourceIds: string[]) {
    super("Source copy required");
    this.sourceIds = sourceIds;
  }
}

/** The host's answer to SourceCopyRequired; only the gateway sees it. */
export const sourceCopyRequiredResponse = (error: SourceCopyRequired): Response =>
  Response.json(
    { source_ids: error.sourceIds },
    { status: 409, headers: { [SOURCE_COPY_REQUIRED_HEADER]: "required" } },
  );

export const upstreamSourceNotReadable = (): HttpError =>
  new HttpError(
    403,
    "source_from names a Page or Project you can't read, or one that doesn't exist",
    "source_not_readable",
  );

/**
 * Validate `source_from` fields on an edit_page batch at the gateway boundary.
 * Returns a map from target `op.source_id` to its validated `SourceFromRef`.
 * Does not mutate `args` so the host fingerprints the caller's exact request.
 */
export function collectSourceCopies(
  args: Record<string, unknown> | null | undefined,
  destination: { page_id: string; project_id?: string | null },
): Map<string, SourceFromRef> {
  const refs = new Map<string, SourceFromRef>();
  if (!args || !Array.isArray(args.operations)) return refs;
  for (const op of args.operations) {
    if (!op || typeof op !== "object" || !Object.hasOwn(op, "source_from")) continue;
    const record = op as Record<string, unknown>;
    if (record.op !== "set_source")
      throw new HttpError(400, "source_from goes on set_source", "invalid_arguments");
    if (Object.hasOwn(record, "asset_from"))
      throw new HttpError(
        400,
        "source_from cannot be combined with asset_from",
        "invalid_arguments",
      );
    let ref: SourceFromRef;
    try {
      ref = checkSourceFrom(record.source_from);
    } catch (error) {
      const err = error as { status?: number; message?: string; code?: string };
      throw new HttpError(
        typeof err.status === "number" ? err.status : 400,
        typeof err.message === "string" ? err.message : "Invalid source_from",
        typeof err.code === "string" ? err.code : "invalid_source",
      );
    }
    if (
      (ref.project_id !== undefined && ref.project_id === destination.project_id) ||
      (ref.page_id !== undefined && ref.page_id === destination.page_id)
    )
      throw new HttpError(400, "source_from must name another Page or Project", "invalid_source");
    if (validSourceId(record.source_id) && !refs.has(record.source_id))
      refs.set(record.source_id, ref);
  }
  return refs;
}

export type UpstreamSourceResolution = {
  upstreamPageId: string;
  resolved: ResolvedSourceCopy;
};

export type UpstreamContainer =
  | { project_id: string; page_id?: undefined }
  | { page_id: string; project_id?: undefined };

/**
 * Resolve every requested `source_from` grouped by upstream container so
 * multiple unpinned refs from the same Project or Page resolve against a
 * single consistent snapshot, then copy each distinct asset onto
 * `destination.page_id`.
 */
export async function resolveAndCopySources({
  sourceIds,
  refs,
  destination,
  bucket,
  readUpstreamGroup,
}: {
  sourceIds: string[];
  refs: Map<string, SourceFromRef>;
  destination: { page_id: string; project_id?: string | null };
  bucket: AssetR2Bucket | null | undefined;
  readUpstreamGroup: (
    container: UpstreamContainer,
    items: Array<{ targetId: string; ref: SourceFromRef }>,
  ) => Promise<Array<{ targetId: string; upstreamPageId: string; resolved: ResolvedSourceCopy }>>;
}): Promise<Record<string, ResolvedSourceCopy>> {
  const wanted = sourceIds.filter((id) => refs.has(id));
  if (wanted.length > MAX_SOURCE_COPIES)
    throw new HttpError(
      400,
      `One edit_page batch copies up to ${MAX_SOURCE_COPIES} sources; this one needs ${wanted.length}. Send the rest in another batch.`,
      "too_many_copies",
    );
  if (!bucket) throw new HttpError(503, "Image storage is unavailable");

  // Group by upstream container so all unpinned refs from the same Project or
  // Page resolve from one consistent snapshot.
  const groups = new Map<
    string,
    { container: UpstreamContainer; items: Array<{ targetId: string; ref: SourceFromRef }> }
  >();
  for (const targetId of wanted) {
    const ref = refs.get(targetId) as SourceFromRef;
    const key = ref.project_id ? `project:${ref.project_id}` : `page:${ref.page_id}`;
    let group = groups.get(key);
    if (!group) {
      const container: UpstreamContainer = ref.project_id
        ? { project_id: ref.project_id }
        : { page_id: ref.page_id as string };
      group = { container, items: [] };
      groups.set(key, group);
    }
    group.items.push({ targetId, ref });
  }

  const resolvedEntries: Array<{
    targetId: string;
    upstreamPageId: string;
    resolved: ResolvedSourceCopy;
  }> = [];
  for (const { container, items } of groups.values()) {
    const entries = await readUpstreamGroup(container, items);
    for (const entry of entries) {
      if (entry.upstreamPageId === destination.page_id)
        throw new HttpError(400, "source_from must name another Page or Project", "invalid_source");
      resolvedEntries.push(entry);
    }
  }

  // Deduplicate identical (upstreamPageId, asset_id) copies within one batch.
  const copyJobs: Array<{ upstreamPageId: string; assetId: string }> = [];
  const seen = new Set<string>();
  for (const entry of resolvedEntries) {
    const key = `${entry.upstreamPageId}:${entry.resolved.asset_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    copyJobs.push({ upstreamPageId: entry.upstreamPageId, assetId: entry.resolved.asset_id });
  }

  const queue = [...copyJobs];
  const worker = async () => {
    while (queue.length) {
      const job = queue.shift() as { upstreamPageId: string; assetId: string };
      await copySourceAsset(bucket, {
        pageId: destination.page_id,
        assetId: job.assetId,
        sourceId: job.upstreamPageId,
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(COPY_CONCURRENCY, queue.length) }, worker));

  const out: Record<string, ResolvedSourceCopy> = {};
  for (const entry of resolvedEntries) out[entry.targetId] = entry.resolved;
  return out;
}

/**
 * A refusal with one of SOURCE_COPY_ERROR_CODES, serialized as JSON; any
 * other error is rethrown.
 */
export function sourceCopyRefusal(error: unknown): Response {
  const err = error as { code?: string; message?: string; status?: number } | null | undefined;
  if (
    typeof err?.code !== "string" ||
    !(SOURCE_COPY_ERROR_CODES as readonly string[]).includes(err.code)
  )
    throw error;
  return Response.json(
    { error: err.message, code: err.code },
    { status: typeof err.status === "number" ? err.status : 400 },
  );
}

/**
 * Parse the host-only `source_copies` sidecar sent by the gateway on Pass 2.
 */
export function parseSourceCopies(raw: unknown): Map<string, ResolvedSourceCopy> {
  const map = new Map<string, ResolvedSourceCopy>();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return map;
  for (const [targetId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!validSourceId(targetId) || !value || typeof value !== "object" || Array.isArray(value))
      continue;
    const record = value as Record<string, unknown>;
    const upstream = record.upstream as Record<string, unknown> | undefined;
    if (
      !validAssetId(record.asset_id) ||
      !validSourceName(record.name) ||
      !upstream ||
      typeof upstream !== "object" ||
      Array.isArray(upstream) ||
      !(isPageId(upstream.from) || isProjectId(upstream.from)) ||
      !validSourceId(upstream.source_id) ||
      typeof upstream.revision !== "string" ||
      !validAssetId(upstream.asset_id)
    )
      continue;
    map.set(targetId, {
      asset_id: record.asset_id,
      name: record.name,
      upstream: {
        from: upstream.from as string,
        source_id: upstream.source_id,
        revision: upstream.revision,
        asset_id: upstream.asset_id,
      },
    });
  }
  return map;
}
