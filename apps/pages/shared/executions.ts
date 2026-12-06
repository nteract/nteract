// Immutable code-execution records scoped to a Page (or Project content
// document), using nteract's OutputManifest envelope so outputs carry real
// MIME types and inline or Page-asset refs. Shared by the Worker, model,
// MCP tool schemas, and browser viewer.

import { validAssetId } from "./image-assets.ts";
import { SOURCE_REVISION_PATTERN, validSourceId } from "./sources.ts";

/** Current execution record envelope schema version. */
export const EXECUTION_SCHEMA_VERSION = 1 as const;
/** Pattern for an execution_id (UUID, SHA-256 hex, or safe slug). */
export const EXECUTION_ID_PATTERN = "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$";
/** Maximum serialized byte length of one stored execution record JSON object. */
export const MAX_EXECUTION_RECORD_BYTES = 512 * 1024;
/** Maximum executed code length in UTF-16 code units. */
export const MAX_EXECUTION_CODE_CHARS = 256 * 1024;
/** Maximum runtime identifier length. */
export const MAX_EXECUTION_RUNTIME_CHARS = 128;
/** Maximum outputs in one execution record. */
export const MAX_EXECUTION_OUTPUTS = 64;
/** Maximum named artifacts in one execution record. */
export const MAX_EXECUTION_ARTIFACTS = 32;
/** Maximum source revisions recorded on one execution. */
export const MAX_EXECUTION_SOURCE_REVISIONS = 64;
/** Maximum stored executions indexed per Page. */
export const MAX_EXECUTIONS_PER_PAGE = 500;
/** Maximum JSON nesting depth for inputs, metadata, and inline payloads. */
export const MAX_EXECUTION_JSON_DEPTH = 32;
/** Default and maximum page size for list_executions. */
export const DEFAULT_EXECUTION_LIST_LIMIT = 20;
export const MAX_EXECUTION_LIST_LIMIT = 100;

/** Block marker type of a pinned execution node, in spans and features.json. */
export const EXECUTION_BLOCK = "execution";
/** DOM figure attributes for a rendered execution node. */
export const EXECUTION_ATTR = "data-pages-execution";
export const EXECUTION_ID_ATTR = "data-execution-id";

export const EXECUTION_STATUSES = Object.freeze(["done", "error"] as const);
export type ExecutionStatus = (typeof EXECUTION_STATUSES)[number];

export const EXECUTION_OUTPUT_TYPES = Object.freeze([
  "stream",
  "execute_result",
  "display_data",
  "error",
] as const);
export type ExecutionOutputType = (typeof EXECUTION_OUTPUT_TYPES)[number];

export type ExecutionContentRef =
  | { inline: unknown }
  | { asset_id: string; media_type?: string; size?: number };

export type ExecutionStreamOutput = {
  output_id?: string;
  output_type: "stream";
  name: "stdout" | "stderr";
  text: ExecutionContentRef;
};

export type ExecutionExecuteResultOutput = {
  output_id?: string;
  output_type: "execute_result";
  data: Record<string, ExecutionContentRef>;
  metadata?: Record<string, unknown>;
  execution_count?: number;
};

export type ExecutionDisplayDataOutput = {
  output_id?: string;
  output_type: "display_data";
  data: Record<string, ExecutionContentRef>;
  metadata?: Record<string, unknown>;
};

export type ExecutionErrorOutput = {
  output_id?: string;
  output_type: "error";
  ename: string;
  evalue: string;
  traceback: string[] | ExecutionContentRef;
};

export type ExecutionOutput =
  | ExecutionStreamOutput
  | ExecutionExecuteResultOutput
  | ExecutionDisplayDataOutput
  | ExecutionErrorOutput;

export type ExecutionArtifact = {
  name: string;
  media_type: string;
  asset_id: string;
};

export type ExecutionRecorder = {
  principal: string;
  displayName: string;
  driver: string;
};

export type ExecutionRecord = {
  schema_version: typeof EXECUTION_SCHEMA_VERSION;
  execution_id: string;
  page_id: string;
  created_at: string;
  recorded_by: ExecutionRecorder;
  runtime: string;
  status: ExecutionStatus;
  code: string;
  inputs?: Record<string, unknown>;
  source_revisions?: Record<string, string>;
  outputs: ExecutionOutput[];
  artifacts?: ExecutionArtifact[];
};

export type ExecutionSummary = {
  execution_id: string;
  created_at: string;
  runtime: string;
  status: ExecutionStatus;
  output_count: number;
  artifact_count: number;
  source_revisions?: Record<string, string>;
  size: number;
  recorded_by: ExecutionRecorder;
};

const EXECUTION_ID = new RegExp(EXECUTION_ID_PATTERN);
const SOURCE_REVISION = new RegExp(SOURCE_REVISION_PATTERN);
const MIME_TYPE_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,127}$/i;
const RESERVED = new Set(["constructor", "prototype", "__proto__"]);

export const validExecutionId = (id: unknown): id is string =>
  typeof id === "string" && EXECUTION_ID.test(id) && !RESERVED.has(id);

export const validMimeType = (mime: unknown): mime is string =>
  typeof mime === "string" && MIME_TYPE_PATTERN.test(mime);

export const validSourceRevision = (rev: unknown): rev is string =>
  typeof rev === "string" && SOURCE_REVISION.test(rev) && Number.isSafeInteger(Number(rev));

/** Markdown line for a pinned execution node: `[Execution: <execution_id>]`. */
export const executionLine = (executionId: string): string => `[Execution: ${executionId}]`;

/** Read a stored execution node's attrs leniently for decode and validation. */
export function readExecutionNode(value: unknown): { execution_id: string } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const executionId = (value as { execution_id?: unknown }).execution_id;
  return validExecutionId(executionId) ? { execution_id: executionId } : null;
}

/** Collect every Page asset_id referenced by an execution's outputs and artifacts. */
export function executionReferencedAssetIds(
  outputs: readonly ExecutionOutput[],
  artifacts?: readonly ExecutionArtifact[],
): string[] {
  const ids = new Set<string>();
  const addRef = (ref: ExecutionContentRef) => {
    if ("asset_id" in ref && validAssetId(ref.asset_id)) ids.add(ref.asset_id);
  };
  for (const output of outputs) {
    if (output.output_type === "stream") {
      addRef(output.text);
    } else if (output.output_type === "execute_result" || output.output_type === "display_data") {
      for (const ref of Object.values(output.data)) addRef(ref);
    } else if (output.output_type === "error" && !Array.isArray(output.traceback)) {
      addRef(output.traceback);
    }
  }
  if (artifacts) {
    for (const artifact of artifacts) {
      if (validAssetId(artifact.asset_id)) ids.add(artifact.asset_id);
    }
  }
  return [...ids];
}

export function validSourceRevisionsMap(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > MAX_EXECUTION_SOURCE_REVISIONS) return false;
  return entries.every(([sourceId, rev]) => validSourceId(sourceId) && validSourceRevision(rev));
}
