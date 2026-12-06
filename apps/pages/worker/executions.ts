// Immutable execution-record storage and validation for a Page host.
//
// Normative record bytes live in R2 (`PAGES_ASSETS`) under
// `pages/${pageId}/executions/${executionId}.json`. The Page host DO stores a
// normative summary index (`exec/index/${executionId}`) and idempotency
// receipts (`exec/nonce/${principal}:${nonce}`) so retries return the recorded
// receipt, listing does not scan R2, and `insert_node` checks existence in one
// local storage read.

import { HttpError } from "./auth.ts";
import { imageAssetKey } from "./image-assets.ts";
import { validAssetId } from "../shared/image-assets.ts";
import { validNonce } from "../model/nonce.ts";
import {
  DEFAULT_EXECUTION_LIST_LIMIT,
  EXECUTION_SCHEMA_VERSION,
  EXECUTION_STATUSES,
  MAX_EXECUTION_ARTIFACTS,
  MAX_EXECUTION_CODE_CHARS,
  MAX_EXECUTION_JSON_DEPTH,
  MAX_EXECUTION_LIST_LIMIT,
  MAX_EXECUTION_OUTPUTS,
  MAX_EXECUTION_RECORD_BYTES,
  MAX_EXECUTION_RUNTIME_CHARS,
  MAX_EXECUTIONS_PER_PAGE,
  executionReferencedAssetIds,
  validExecutionId,
  validMimeType,
  validSourceRevisionsMap,
} from "../shared/executions.ts";
import type {
  ExecutionArtifact,
  ExecutionContentRef,
  ExecutionOutput,
  ExecutionRecord,
  ExecutionRecorder,
  ExecutionStatus,
  ExecutionSummary,
} from "../shared/executions.ts";
import type { AssetR2Bucket } from "./image-assets.ts";
import type { PagesR2Bucket } from "../types/pages.d.ts";

export type ExecutionStorage = {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  put(entries: Record<string, unknown>): Promise<void>;
  list<T = unknown>(options?: { prefix?: string; limit?: number }): Promise<Map<string, T>>;
  delete(key: string | string[]): Promise<boolean | number>;
};

type StoredNonceState =
  | {
      state: "pending";
      fingerprint: string;
      execution_id: string;
      created_at: string;
    }
  | {
      state: "committed";
      fingerprint: string;
      receipt: RecordExecutionReceipt;
    };

export type ValidatedRecordExecutionInput = {
  nonce: string;
  execution_id?: string;
  runtime: string;
  status: ExecutionStatus;
  code: string;
  inputs?: Record<string, unknown>;
  source_revisions?: Record<string, string>;
  outputs: ExecutionOutput[];
  artifacts?: ExecutionArtifact[];
};

export type RecordExecutionReceipt = {
  page_id: string;
  execution_id: string;
  created_at: string;
  runtime: string;
  status: ExecutionStatus;
  output_count: number;
  artifact_count: number;
  size: number;
};

export const EXECUTION_INDEX_PREFIX = "exec/index/";
export const EXECUTION_NONCE_PREFIX = "exec/nonce/";
const EXECUTION_DELETE_PAGES = 16;

export const executionRecordKey = (pageId: string, executionId: string): string =>
  `pages/${pageId}/executions/${executionId}.json`;

export const executionIndexKey = (executionId: string): string =>
  `${EXECUTION_INDEX_PREFIX}${executionId}`;

export const executionNonceKey = (principal: string, nonce: string): string =>
  `${EXECUTION_NONCE_PREFIX}${principal}:${nonce}`;

const isMap = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const RECORD_FIELDS = new Set([
  "page_id",
  "project_id",
  "nonce",
  "execution_id",
  "runtime",
  "status",
  "code",
  "inputs",
  "source_revisions",
  "outputs",
  "artifacts",
]);

function invalid(message: string, code = "invalid_arguments"): never {
  throw new HttpError(400, message, code);
}

function normalizeContentRef(
  raw: unknown,
  label: string,
  allowString = false,
): ExecutionContentRef {
  if (allowString && typeof raw === "string") {
    return { inline: raw };
  }
  if (!isMap(raw)) invalid(`${label} must be { inline } or { asset_id }`);
  const keys = Object.keys(raw);
  const hasInline = Object.hasOwn(raw, "inline");
  const hasAsset = Object.hasOwn(raw, "asset_id");
  if (hasInline === hasAsset) invalid(`${label} must supply exactly one of inline or asset_id`);
  if (hasInline) {
    if (keys.some((k) => k !== "inline")) invalid(`${label} inline ref allows only the inline key`);
    if (raw.inline === undefined) invalid(`${label} inline value is required`);
    return { inline: raw.inline };
  }
  if (keys.some((k) => !["asset_id", "media_type", "size"].includes(k)))
    invalid(`${label} asset ref allows only asset_id, media_type, and size`);
  if (!validAssetId(raw.asset_id)) invalid(`${label} asset_id must be a 64-hex SHA-256 asset ID`);
  if (raw.media_type !== undefined && !validMimeType(raw.media_type))
    invalid(`${label} media_type must be a valid MIME type`);
  if (
    raw.size !== undefined &&
    (typeof raw.size !== "number" || !Number.isSafeInteger(raw.size) || raw.size < 0)
  )
    invalid(`${label} size must be a non-negative integer`);
  return {
    asset_id: raw.asset_id,
    ...(raw.media_type !== undefined && { media_type: raw.media_type }),
    ...(raw.size !== undefined && { size: raw.size }),
  };
}

function normalizeDataBundle(raw: unknown, label: string): Record<string, ExecutionContentRef> {
  if (!isMap(raw)) invalid(`${label} must be an object mapping MIME types to content refs`);
  const entries = Object.entries(raw);
  if (entries.length === 0) invalid(`${label} must include at least one MIME type`);
  if (entries.length > 32) invalid(`${label} may include at most 32 MIME types`);
  const bundle: Record<string, ExecutionContentRef> = {};
  for (const [mime, value] of entries) {
    if (!validMimeType(mime)) invalid(`${label} key "${mime}" is not a valid MIME type`);
    bundle[mime] = normalizeContentRef(value, `${label}[${mime}]`);
  }
  return bundle;
}

function assertMaxDepth(value: unknown, label: string, maxDepth = MAX_EXECUTION_JSON_DEPTH): void {
  const stack: Array<{ node: unknown; depth: number }> = [{ node: value, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (node === null || typeof node !== "object") continue;
    if (depth >= maxDepth) invalid(`${label} exceeds maximum nesting depth of ${maxDepth}`);
    if (Array.isArray(node)) {
      for (const item of node) stack.push({ node: item, depth: depth + 1 });
    } else {
      for (const item of Object.values(node)) stack.push({ node: item, depth: depth + 1 });
    }
  }
}

function normalizeOutputId(raw: unknown, label: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !raw.trim() || raw.length > 128)
    invalid(`${label}.output_id must be a non-empty string up to 128 characters`);
  return raw;
}

function normalizeOutput(raw: unknown, index: number): ExecutionOutput {
  const label = `outputs[${index}]`;
  if (!isMap(raw)) invalid(`${label} must be an object`);
  const outputType = raw.output_type;
  const outputId = normalizeOutputId(raw.output_id, label);
  if (outputType === "stream") {
    if (Object.keys(raw).some((k) => !["output_id", "output_type", "name", "text"].includes(k)))
      invalid(`${label} stream output allows only output_id, output_type, name, and text`);
    if (raw.name !== "stdout" && raw.name !== "stderr")
      invalid(`${label} stream name must be "stdout" or "stderr"`);
    return {
      ...(outputId !== undefined && { output_id: outputId }),
      output_type: "stream",
      name: raw.name,
      text: normalizeContentRef(raw.text, `${label}.text`, true),
    };
  }
  if (outputType === "execute_result") {
    if (
      Object.keys(raw).some(
        (k) => !["output_id", "output_type", "data", "metadata", "execution_count"].includes(k),
      )
    )
      invalid(
        `${label} execute_result allows only output_id, output_type, data, metadata, and execution_count`,
      );
    if (raw.metadata !== undefined && !isMap(raw.metadata))
      invalid(`${label}.metadata must be an object`);
    if (
      raw.execution_count !== undefined &&
      (typeof raw.execution_count !== "number" ||
        !Number.isSafeInteger(raw.execution_count) ||
        raw.execution_count < 0)
    )
      invalid(`${label}.execution_count must be a non-negative integer`);
    return {
      ...(outputId !== undefined && { output_id: outputId }),
      output_type: "execute_result",
      data: normalizeDataBundle(raw.data, `${label}.data`),
      ...(raw.metadata !== undefined && { metadata: raw.metadata }),
      ...(raw.execution_count !== undefined && { execution_count: raw.execution_count }),
    };
  }
  if (outputType === "display_data") {
    if (Object.keys(raw).some((k) => !["output_id", "output_type", "data", "metadata"].includes(k)))
      invalid(`${label} display_data allows only output_id, output_type, data, and metadata`);
    if (raw.metadata !== undefined && !isMap(raw.metadata))
      invalid(`${label}.metadata must be an object`);
    return {
      ...(outputId !== undefined && { output_id: outputId }),
      output_type: "display_data",
      data: normalizeDataBundle(raw.data, `${label}.data`),
      ...(raw.metadata !== undefined && { metadata: raw.metadata }),
    };
  }
  if (outputType === "error") {
    if (
      Object.keys(raw).some(
        (k) => !["output_id", "output_type", "ename", "evalue", "traceback"].includes(k),
      )
    )
      invalid(
        `${label} error output allows only output_id, output_type, ename, evalue, and traceback`,
      );
    if (typeof raw.ename !== "string" || !raw.ename.trim())
      invalid(`${label}.ename must be a non-empty string`);
    if (typeof raw.evalue !== "string") invalid(`${label}.evalue must be a string`);
    const traceback = Array.isArray(raw.traceback)
      ? raw.traceback.every((line) => typeof line === "string")
        ? raw.traceback
        : invalid(`${label}.traceback array entries must be strings`)
      : normalizeContentRef(raw.traceback, `${label}.traceback`);
    return {
      ...(outputId !== undefined && { output_id: outputId }),
      output_type: "error",
      ename: raw.ename,
      evalue: raw.evalue,
      traceback,
    };
  }
  invalid(`${label}.output_type must be stream, execute_result, display_data, or error`);
}

function normalizeArtifacts(raw: unknown): ExecutionArtifact[] {
  if (!Array.isArray(raw)) invalid("artifacts must be an array");
  if (raw.length > MAX_EXECUTION_ARTIFACTS)
    invalid(`artifacts may hold at most ${MAX_EXECUTION_ARTIFACTS} entries`);
  return raw.map((item, i) => {
    const label = `artifacts[${i}]`;
    if (!isMap(item)) invalid(`${label} must be an object`);
    if (Object.keys(item).some((k) => !["name", "media_type", "asset_id"].includes(k)))
      invalid(`${label} allows only name, media_type, and asset_id`);
    if (typeof item.name !== "string" || !item.name.trim() || item.name.length > 200)
      invalid(`${label}.name must be a non-empty string up to 200 characters`);
    if (!validMimeType(item.media_type)) invalid(`${label}.media_type must be a valid MIME type`);
    if (!validAssetId(item.asset_id))
      invalid(`${label}.asset_id must be a 64-hex SHA-256 asset ID`);
    return { name: item.name, media_type: item.media_type, asset_id: item.asset_id };
  });
}

export function validateRecordExecutionArgs(
  args: Record<string, unknown>,
): ValidatedRecordExecutionInput {
  if (!isMap(args)) invalid("Expected arguments object");
  for (const key of Object.keys(args)) {
    if (!RECORD_FIELDS.has(key)) invalid(`Unknown argument "${key}"`);
  }
  if (!validNonce(args.nonce))
    invalid("nonce must be 6-64 letters, digits, underscores, or hyphens", "invalid_nonce");
  if (args.execution_id !== undefined && !validExecutionId(args.execution_id))
    invalid("execution_id must be 1-128 safe identifier characters", "invalid_execution_id");
  if (
    typeof args.runtime !== "string" ||
    !args.runtime.trim() ||
    args.runtime.length > MAX_EXECUTION_RUNTIME_CHARS
  )
    invalid(`runtime must be a non-empty string up to ${MAX_EXECUTION_RUNTIME_CHARS} characters`);
  if (typeof args.code !== "string" || args.code.length > MAX_EXECUTION_CODE_CHARS)
    invalid(`code must be a string up to ${MAX_EXECUTION_CODE_CHARS} characters`);
  if (args.inputs !== undefined && !isMap(args.inputs))
    invalid("inputs must be a JSON object when provided");
  if (args.inputs !== undefined) assertMaxDepth(args.inputs, "inputs");
  if (args.source_revisions !== undefined && !validSourceRevisionsMap(args.source_revisions))
    invalid("source_revisions must map valid source_ids to numeric source revisions");
  if (!Array.isArray(args.outputs)) invalid("outputs must be an array");
  if (args.outputs.length > MAX_EXECUTION_OUTPUTS)
    invalid(`outputs may hold at most ${MAX_EXECUTION_OUTPUTS} entries`);
  assertMaxDepth(args.outputs, "outputs");
  const outputs = args.outputs.map(normalizeOutput);
  const artifacts = args.artifacts !== undefined ? normalizeArtifacts(args.artifacts) : undefined;
  let status: ExecutionStatus;
  if (args.status !== undefined) {
    if (
      typeof args.status !== "string" ||
      !(EXECUTION_STATUSES as readonly string[]).includes(args.status)
    )
      invalid('status must be "done" or "error"');
    status = args.status as ExecutionStatus;
  } else {
    status = outputs.some((o) => o.output_type === "error") ? "error" : "done";
  }
  return {
    nonce: args.nonce,
    ...(args.execution_id !== undefined && { execution_id: args.execution_id }),
    runtime: args.runtime,
    status,
    code: args.code,
    ...(args.inputs !== undefined && { inputs: args.inputs }),
    ...(args.source_revisions !== undefined && { source_revisions: args.source_revisions }),
    outputs,
    ...(artifacts !== undefined && { artifacts }),
  };
}

export function validateReadExecutionArgs(args: Record<string, unknown>): { execution_id: string } {
  if (!isMap(args)) invalid("Expected arguments object");
  for (const key of Object.keys(args)) {
    if (!["page_id", "project_id", "execution_id"].includes(key))
      invalid(`Unknown argument "${key}"`);
  }
  if (!validExecutionId(args.execution_id))
    invalid("execution_id must be 1-128 safe identifier characters", "invalid_execution_id");
  return { execution_id: args.execution_id };
}

export function validateListExecutionsArgs(args: Record<string, unknown>): { limit: number } {
  if (!isMap(args)) invalid("Expected arguments object");
  for (const key of Object.keys(args)) {
    if (!["page_id", "project_id", "limit"].includes(key)) invalid(`Unknown argument "${key}"`);
  }
  const limit = args.limit ?? DEFAULT_EXECUTION_LIST_LIMIT;
  if (
    typeof limit !== "number" ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_EXECUTION_LIST_LIMIT
  )
    invalid(`limit must be an integer from 1 to ${MAX_EXECUTION_LIST_LIMIT}`);
  return { limit };
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

async function fingerprintRequest(input: ValidatedRecordExecutionInput): Promise<string> {
  const bytes = new TextEncoder().encode(stableJson(input));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Record an immutable execution artifact for `pageId`. Enforces idempotency by
 * `(principal, nonce)`, immutability per `execution_id`, Page-local asset
 * verification, and size/count bounds.
 */
export async function recordExecution({
  storage,
  bucket,
  pageId,
  recorder,
  args,
  now = new Date().toISOString(),
  beforeCommit,
}: {
  storage: ExecutionStorage;
  bucket: AssetR2Bucket | undefined;
  pageId: string;
  recorder: ExecutionRecorder;
  args: Record<string, unknown>;
  now?: string;
  beforeCommit?: () => Promise<void>;
}): Promise<RecordExecutionReceipt> {
  if (!bucket) throw new HttpError(503, "Execution storage is unavailable");
  const input = validateRecordExecutionArgs(args);
  const fingerprint = await fingerprintRequest(input);
  const nonceKey = executionNonceKey(recorder.principal, input.nonce);

  const prior = await storage.get<StoredNonceState>(nonceKey);
  let resumingPending = false;
  let executionId: string;
  let createdAt: string;

  if (prior) {
    if (prior.fingerprint !== fingerprint) {
      throw new HttpError(
        409,
        "This nonce was already used for a different execution record. Use a new nonce.",
        "nonce_reused",
      );
    }
    if (prior.state === "committed") {
      return prior.receipt;
    }
    resumingPending = true;
    executionId = prior.execution_id;
    createdAt = prior.created_at;
  } else {
    executionId = input.execution_id ?? crypto.randomUUID();
    createdAt = now;
    const existing = await storage.get<ExecutionSummary>(executionIndexKey(executionId));
    if (existing) {
      throw new HttpError(
        409,
        `Execution "${executionId}" already exists on this Page. Execution records are immutable.`,
        "execution_exists",
      );
    }
    const currentCount = (await storage.list({ prefix: EXECUTION_INDEX_PREFIX })).size;
    if (currentCount >= MAX_EXECUTIONS_PER_PAGE) {
      throw new HttpError(
        400,
        `This Page already holds the maximum of ${MAX_EXECUTIONS_PER_PAGE} execution records.`,
        "execution_limit_reached",
      );
    }
  }

  // Verify every referenced asset belongs to this Page before storing.
  const referencedAssets = executionReferencedAssetIds(input.outputs, input.artifacts);
  for (const assetId of referencedAssets) {
    const head = await bucket.head(imageAssetKey(pageId, assetId));
    if (!head) {
      throw new HttpError(
        400,
        `Referenced asset "${assetId}" was not found in this Page.`,
        "asset_not_found",
      );
    }
  }

  // Re-verify caller auth/ACL after async R2 reads, right before durable writes.
  if (beforeCommit) await beforeCommit();

  const record: ExecutionRecord = {
    schema_version: EXECUTION_SCHEMA_VERSION,
    execution_id: executionId,
    page_id: pageId,
    created_at: createdAt,
    recorded_by: recorder,
    runtime: input.runtime,
    status: input.status,
    code: input.code,
    ...(input.inputs !== undefined && { inputs: input.inputs }),
    ...(input.source_revisions !== undefined && { source_revisions: input.source_revisions }),
    outputs: input.outputs,
    ...(input.artifacts !== undefined && { artifacts: input.artifacts }),
  };

  const serialized = JSON.stringify(record);
  const size = new TextEncoder().encode(serialized).byteLength;
  if (size > MAX_EXECUTION_RECORD_BYTES) {
    throw new HttpError(
      413,
      `Execution record exceeds ${MAX_EXECUTION_RECORD_BYTES} bytes (${size} bytes). Store large payloads as Page assets and reference them by asset_id.`,
      "execution_too_large",
    );
  }

  const indexKey = executionIndexKey(executionId);

  // Persist pending intent before R2 write so a crash mid-write resumes with
  // the exact same execution_id and created_at on retry.
  if (!resumingPending) {
    await storage.put(nonceKey, {
      state: "pending",
      fingerprint,
      execution_id: executionId,
      created_at: createdAt,
    } satisfies StoredNonceState);
  }

  await bucket.put(executionRecordKey(pageId, executionId), serialized, {
    httpMetadata: { contentType: "application/json; charset=utf-8" },
  });

  const summary: ExecutionSummary = {
    execution_id: executionId,
    created_at: createdAt,
    runtime: input.runtime,
    status: input.status,
    output_count: input.outputs.length,
    artifact_count: input.artifacts?.length ?? 0,
    ...(input.source_revisions !== undefined && { source_revisions: input.source_revisions }),
    size,
    recorded_by: recorder,
  };
  const receipt: RecordExecutionReceipt = {
    page_id: pageId,
    execution_id: executionId,
    created_at: createdAt,
    runtime: input.runtime,
    status: input.status,
    output_count: summary.output_count,
    artifact_count: summary.artifact_count,
    size,
  };

  // Atomically commit both the index entry and the committed nonce receipt.
  await storage.put({
    [indexKey]: summary,
    [nonceKey]: {
      state: "committed",
      fingerprint,
      receipt,
    } satisfies StoredNonceState,
  });
  return receipt;
}

/** Read one committed execution record from R2. */
export async function readExecution({
  storage,
  bucket,
  pageId,
  executionId,
}: {
  storage: ExecutionStorage;
  bucket: AssetR2Bucket | undefined;
  pageId: string;
  executionId: string;
}): Promise<ExecutionRecord> {
  if (!validExecutionId(executionId))
    invalid("execution_id must be 1-128 safe identifier characters", "invalid_execution_id");
  if (!bucket) throw new HttpError(503, "Execution storage is unavailable");
  if (!(await hasExecution(storage, executionId)))
    throw new HttpError(
      404,
      `Execution "${executionId}" not found on this Page`,
      "execution_not_found",
    );
  const object = await bucket.get(executionRecordKey(pageId, executionId));
  if (!object)
    throw new HttpError(
      404,
      `Execution "${executionId}" not found on this Page`,
      "execution_not_found",
    );
  const text = await new Response(object.body).text();
  return JSON.parse(text) as ExecutionRecord;
}

/** List recent execution summaries for a Page, newest first. */
export async function listExecutions({
  storage,
  limit = DEFAULT_EXECUTION_LIST_LIMIT,
}: {
  storage: ExecutionStorage;
  limit?: number;
}): Promise<ExecutionSummary[]> {
  const entries = await storage.list<ExecutionSummary>({ prefix: EXECUTION_INDEX_PREFIX });
  const summaries = [...entries.values()];
  summaries.sort((a, b) => {
    if (a.created_at !== b.created_at) return a.created_at > b.created_at ? -1 : 1;
    return a.execution_id < b.execution_id ? -1 : a.execution_id > b.execution_id ? 1 : 0;
  });
  return summaries.slice(0, limit);
}

/** Check whether an execution_id is indexed on this Page. */
export async function hasExecution(
  storage: ExecutionStorage,
  executionId: string,
): Promise<boolean> {
  if (!validExecutionId(executionId)) return false;
  return (await storage.get<ExecutionSummary>(executionIndexKey(executionId))) !== undefined;
}

/** Delete a Page's stored execution records from R2 on purge. */
export async function deleteExecutionRecords(
  bucket: PagesR2Bucket | null | undefined,
  pageId: string,
): Promise<void> {
  if (typeof bucket?.list !== "function") return;
  const prefix = `pages/${pageId}/executions/`;
  let cursor: string | undefined;
  for (let page = 0; page < EXECUTION_DELETE_PAGES; page++) {
    const listed = await bucket.list({ prefix, cursor });
    const keys = (listed.objects ?? [])
      .map((object) => object.key)
      .filter((key) => typeof key === "string");
    if (keys.length) await bucket.delete(keys);
    if (!listed.truncated) return;
    cursor = listed.cursor;
  }
}
