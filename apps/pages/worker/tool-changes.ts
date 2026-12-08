import * as A from "@automerge/automerge";
import { changeHistory, projectReadChanges } from "../model/read-changes.ts";
import { MAX_READ_BYTES, budgetAdvice } from "./tool-reads.ts";
import { fitActiveNodes } from "./active-nodes.ts";

export type PageDoc = import("../types/pages.d.ts").PageDoc;
export type RevisionTable = import("./tool-reads.ts").RevisionTable;
export type ReadChangesOptions = {
  activeNodes?: import("./active-nodes.ts").ActiveNodeSummary;
  revisions: RevisionTable;
  recovery?: unknown;
  historyIncomplete?:
    | ReturnType<typeof import("./history-admission.ts").incompleteHistory>
    | boolean;
  commentsDoc?: A.Doc<Record<string, unknown>> | null;
  writers?: (
    changes: A.DecodedChange[],
  ) => Promise<
    | ((change: A.DecodedChange) => Readonly<Record<string, unknown>> | null | undefined)
    | null
    | undefined
  >;
};

const DEFAULT_BYTES = 128 * 1024;

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
/** Change-feed refusals that reach the caller with their own code. */
export const CHANGE_ERROR_CODES = new Set([
  "invalid_change_selector",
  "resync_required",
  "changes_budget_exceeded",
]);

const invalid = (message: string): never => {
  throw Object.assign(Error(message), { status: 400, code: "invalid_change_selector" });
};

const overBudget = (maxBytes: number) =>
  `Changes exceed max_bytes (${maxBytes}); no partial delta was returned. ${budgetAdvice(maxBytes, "use comments:none, or read_page with section or node_ids for a new baseline.")}`;

/**
 * A captured revision supplies the complete net delta. `since_revision`
 * and `since_comment_revision` resolve through the host's handle table
 * (`revisions`, as readTool takes it); a handle it no longer holds is
 * `resync_required`. The result names the current revisions as handles.
 * Oversized results fail as a whole; current heads never imply a partial delta.
 * `writers(changes)` resolves the decoded changes since the baseline to a
 * function from one change to its writer (worker/host-writers.ts
 * resolveWriters); without it the result has no
 * attribution. The changes are decoded once, after the argument and revision
 * checks, and not at all past ATTRIBUTION_MAX_CHANGES.
 */
export async function readChangesTool(
  doc: A.Doc<PageDoc>,
  args: unknown,
  options: ReadChangesOptions,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const { revisions, recovery, historyIncomplete, commentsDoc, writers } =
    options ?? ({} as ReadChangesOptions);
  const heads = A.getHeads(doc);
  let maxBytes = DEFAULT_BYTES,
    payload: Record<string, unknown>,
    status = 200;
  try {
    if (!args || typeof args !== "object" || Array.isArray(args))
      invalid("Change-read arguments must be an object");
    const record = args as Record<string, unknown>;
    if (
      Object.keys(record).some(
        (key) =>
          ![
            "page_id",
            "since_revision",
            "since_comment_revision",
            "comments",
            "max_bytes",
          ].includes(key),
      )
    )
      invalid("Unknown change-read argument");
    if (
      record.max_bytes !== undefined &&
      (typeof record.max_bytes !== "number" ||
        !Number.isSafeInteger(record.max_bytes) ||
        record.max_bytes < 4096 ||
        record.max_bytes > MAX_READ_BYTES)
    )
      invalid(`max_bytes must be an integer from 4096 to ${MAX_READ_BYTES}`);
    maxBytes = typeof record.max_bytes === "number" ? record.max_bytes : DEFAULT_BYTES;
    if (record.since_revision === undefined) invalid("since_revision from a read is required");
    const since = await revisions.heads("page", record.since_revision, "since_revision");
    const sinceComments =
      record.since_comment_revision === undefined
        ? undefined
        : await revisions.heads(
            "comments",
            record.since_comment_revision,
            "since_comment_revision",
          );
    // Every argument is refused before a change is decoded.
    if (
      record.comments !== undefined &&
      (typeof record.comments !== "string" || !["none", "summary", "all"].includes(record.comments))
    )
      invalid("comments must be none, summary or all");
    const history = writers ? changeHistory(doc, since) : undefined;
    const resolve = writers && history?.changes ? await writers(history.changes) : undefined;
    const typedCommentsDoc = commentsDoc as unknown as
      | import("@automerge/automerge").Doc<import("../model/comments.ts").CommentsDoc>
      | null
      | undefined;
    const {
      since_heads: _since,
      heads: _heads,
      comment_heads: _commentHeads,
      ...delta
    } = projectReadChanges(
      doc,
      {
        since_heads: since,
        ...(sinceComments !== undefined && { since_comment_heads: sinceComments }),
        comments: record.comments,
        max_bytes: maxBytes,
      },
      typedCommentsDoc,
      history
        ? {
            history,
            writerOf: (change) => resolve?.(change) ?? null,
          }
        : {},
    );
    payload = { ...delta, since_revision: record.since_revision };
  } catch (error) {
    const changeError =
      error && typeof error === "object"
        ? (error as {
            code?: unknown;
            status?: unknown;
            message?: unknown;
            details?: { counts?: unknown };
          })
        : null;
    if (typeof changeError?.code !== "string" || !CHANGE_ERROR_CODES.has(changeError.code))
      throw error;
    status = typeof changeError.status === "number" ? changeError.status : 500;
    payload = {
      page_id: doc.page_id,
      error:
        changeError.code === "changes_budget_exceeded"
          ? overBudget(maxBytes)
          : typeof changeError.message === "string"
            ? changeError.message
            : "Change read failed",
      code: changeError.code,
      ...(changeError.code === "changes_budget_exceeded" && {
        max_bytes: maxBytes,
        ...(changeError.details?.counts ? { counts: changeError.details.counts } : {}),
      }),
    };
  }

  const revisionRequests: Array<readonly [string, readonly string[]]> = [["page", heads]];
  if (commentsDoc) revisionRequests.push(["comments", A.getHeads(commentsDoc)]);
  const [revision, comment_revision] = await revisions.handles(revisionRequests);
  const common = {
    revision,
    ...(comment_revision && { comment_revision }),
    ...(recovery ? { recovery } : {}),
    ...(historyIncomplete && { history_incomplete: historyIncomplete }),
  };

  let body: Record<string, unknown> = {
    ...payload,
    ...common,
    ...(status === 200 && options.activeNodes),
  };
  // The MCP transport adds its public Page URL to this JSON envelope.

  const fits = (value: unknown) => bytes(value) + 512 <= maxBytes;
  fitActiveNodes(body, fits);
  if (!fits(body)) {
    status = 413;
    const payloadChanges = Array.isArray(payload.changes) ? payload.changes : null;
    const payloadComments = Array.isArray(payload.comments) ? payload.comments : null;
    body = {
      page_id: doc.page_id,
      error: overBudget(maxBytes),
      code: "changes_budget_exceeded",
      max_bytes: maxBytes,
      ...(payloadChanges && {
        counts: { changes: payloadChanges.length, comments: payloadComments?.length ?? 0 },
      }),
      ...common,
    };
    if (!fits(body))
      body = {
        error: "Revision metadata exceeds max_bytes; retry with a larger budget.",
        code: "read_metadata_budget_exceeded",
        max_bytes: maxBytes,
      };
  }
  return { status, body };
}
