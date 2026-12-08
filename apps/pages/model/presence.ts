import * as A from "@automerge/automerge/slim";
import { selectionContext } from "./comments.ts";
import { findUniqueVisibleRange, withinNode } from "./replace-match.ts";
import { addressIndex, resolveAddressFor } from "./addresses.ts";

export type PageDoc = import("../types/pages.d.ts").PageDoc;
export type PresencePageDoc = A.Doc<PageDoc> | PageDoc;
export type CommentEndpoint = import("./comments-doc.ts").CommentEndpoint;
export type SelectionAnchor = import("./comments.ts").SelectionAnchor;
export type ProgressAnchor = {
  block_id: string;
  quote: string;
  target: SelectionAnchor;
};
export type ResolvedProgressTarget =
  | { block_id: string | undefined; status: "detached" }
  | {
      block_id: string | undefined;
      status: "attached";
      start_utf16: number;
      end_utf16: number;
      quote: string;
    };
export type PeerSelectionPayload = {
  block_id: string;
  start: string;
  end: string;
  backward: boolean;
  heads: string[];
};
export type ResolvedPeerSelection =
  | { block_id: string; status: "detached" | "pending" }
  | {
      block_id: string;
      status: "attached";
      kind: "caret" | "selection";
      start_utf16: number;
      end_utf16: number;
      caret_utf16: number;
      backward: boolean;
      quote?: string;
    };

const plain = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const bounded = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;

const headsValid = (value: unknown): value is A.Heads =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.length <= 100 &&
  value.every((head) => typeof head === "string" && /^[a-f0-9]{64}$/.test(head)) &&
  new Set(value).size === value.length;

function fail(status: number, code: string, message: string): never {
  throw Object.assign(new Error(message), { status, code });
}

function invalid(message: string): never {
  return fail(400, "invalid_presence_target", message);
}

const quote = (text: string): string => {
  const visible = text.replaceAll("\ufffc", "\n");
  // Slice at a Unicode code-point boundary while retaining a UTF-16 budget.
  const end = visible.length > 256 && /[\ud800-\udbff]/.test(visible[255]) ? 255 : 256;
  return visible.slice(0, end);
};

const boundary = (text: string, offset: number): boolean =>
  Number.isSafeInteger(offset) &&
  offset >= 0 &&
  offset <= text.length &&
  !(offset > 0 && /[\ud800-\udbff]/.test(text[offset - 1]) && /[\udc00-\udfff]/.test(text[offset]));

const lastOffset = (text: string, end: number): number =>
  end -
  (end > 1 && /[\udc00-\udfff]/.test(text[end - 1]) && /[\ud800-\udbff]/.test(text[end - 2])
    ? 2
    : 1);

/**
 * Pure, server-side passage capture. These private cursors are never document
 * changes and should only be sent to authenticated readers of the same Page.
 *
 * Passages are found at expectedHeads, the revision the caller read (the host
 * resolves its handle), and must still resolve in `doc`. Unknown heads or a
 * detached passage need a new read.
 */
export function createProgressTargets(
  doc: PresencePageDoc,
  targets: unknown,
  expectedHeads: unknown,
): ProgressAnchor[] {
  if (targets === undefined) return [];
  if (!Array.isArray(targets) || targets.length > 3)
    invalid("targets must contain at most 3 unique passages");
  if (!targets.length) return [];
  if (!headsValid(expectedHeads)) invalid("revision from a Page read is required for targets");
  if (!A.hasHeads(doc, expectedHeads))
    fail(
      409,
      "presence_revision_changed",
      "The read revision is unavailable; read the Page again before choosing a progress target",
    );
  const exact =
    JSON.stringify([...expectedHeads].sort()) === JSON.stringify(A.getHeads(doc).sort());
  // Pin an owned backend to the historical snapshot, then re-view it. See
  // guardPassageEdits: path helpers on a plain view can read latest state.
  const owned = exact ? null : A.clone(A.view(doc, expectedHeads));
  try {
    const base = owned ? A.view(owned, A.getHeads(owned)) : doc;
    const anchors = captureProgressTargets(base, targets);
    if (resolveProgressTargets(doc, anchors).some((target) => target.status !== "attached"))
      fail(
        409,
        "presence_revision_changed",
        "A progress target passage changed since that read; read the Page again",
      );
    return anchors;
  } finally {
    if (owned) A.free(owned);
  }
}

/**
 * The top-level node a progress target's node_id names: its block's key and
 * its UTF-16 range inside the block.
 */
function targetNode(
  index: ReturnType<typeof addressIndex>,
  doc: PresencePageDoc,
  address: string,
): { key: string; start: number; end: number } {
  try {
    return resolveAddressFor(index, doc, address, {
      op: "report_page_progress",
      field: "node_id",
      kinds: ["node"],
    });
  } catch (error) {
    const err = error as { code?: unknown; status?: unknown; message?: unknown } | null | undefined;
    const message = typeof err?.message === "string" ? err.message : String(error);
    if (err?.code === "node_not_found")
      fail(404, "presence_target_not_found", "Progress target node not found");
    if (typeof err?.code === "string")
      fail(typeof err.status === "number" ? err.status : 400, err.code, message);
    invalid(message);
  }
}

function captureProgressTargets(
  doc: PresencePageDoc,
  targets: readonly unknown[],
): ProgressAnchor[] {
  const seen: Set<string> = new Set();
  const index = addressIndex(doc);
  return targets.map((input) => {
    if (
      !plain(input) ||
      Object.keys(input).some(
        (key) => !["node_id", "match_text", "context_before", "context_after"].includes(key),
      ) ||
      typeof input.node_id !== "string" ||
      !bounded(input.match_text, 1024) ||
      [input.context_before, input.context_after].some(
        (context) => context !== undefined && (typeof context !== "string" || context.length > 256),
      )
    )
      invalid(
        "Each target requires a node_id and match_text (1–1024 UTF-16 units), with optional context up to 256 units",
      );
    const target = targetNode(index, doc, input.node_id);
    const id = target.key;
    let range;
    try {
      range = findUniqueVisibleRange(doc, id, {
        ...input,
        [withinNode]: { start: target.start, end: target.end },
      });
    } catch (error) {
      invalid(
        (error instanceof Error ? error.message : String(error)).replaceAll(
          "replace_match",
          "Progress target",
        ),
      );
    }
    const { path, start, end } = range,
      textObjectId = A.getObjectId(doc.blocks[id], "richText") as string,
      key = JSON.stringify([id, textObjectId, start, end]);
    if (seen.has(key)) invalid("targets must identify distinct passages");
    seen.add(key);

    const endpoint = (offset: number): CommentEndpoint => ({
      blockId: id,
      textObjectId,
      relativePositionBase64: btoa(A.getCursor(doc, path, offset)),
    });
    return {
      block_id: id,
      quote: input.match_text,
      target: {
        kind: "selection",
        anchor: endpoint(start),
        head: endpoint(lastOffset(doc.blocks[id].richText, end)),
      },
    };
  });
}

/**
 * Resolve against one captured document version. A detached quote is never
 * searched again; a replacement passage is a new target requiring a new read.
 */
export function resolveProgressTargets(
  doc: PresencePageDoc,
  anchors: readonly ProgressAnchor[] | null | undefined,
): ResolvedProgressTarget[] {
  return (anchors ?? []).slice(0, 3).map((anchor) => {
    // A progress indicator marks the agent's exact target and disappears when its end is gone.
    const context =
      anchor?.target && selectionContext(doc, anchor.target, { requireOriginalEnd: true });

    const base: ResolvedProgressTarget = { block_id: anchor?.block_id, status: "detached" };
    if (context?.status !== "attached" || context.start.blockId !== anchor.block_id) return base;
    return {
      ...base,
      status: "attached",
      start_utf16: context.start.offsetUtf16,
      end_utf16: context.end.offsetUtf16,
      quote: quote(context.text),
    };
  });
}

/**
 * Validate only the bounded selection payload. Identity and access come from
 * the authenticated native sender binding, never fields supplied by the peer.
 */
export function validatePeerSelection(value: unknown): PeerSelectionPayload | null {
  if (
    !plain(value) ||
    !bounded(value.block_id, 128) ||
    !bounded(value.start, 512) ||
    !bounded(value.end, 512) ||
    (value.backward !== undefined && typeof value.backward !== "boolean") ||
    !headsValid(value.heads)
  )
    return null;
  return {
    block_id: value.block_id,
    start: value.start,
    end: value.end,
    backward: value.backward ?? false,
    heads: [...value.heads],
  };
}

// Cursor resolution is object-specific, but a malformed cursor can still name
// a deleted character. Require a genuine endpoint in the published revision.

const validCursor = (
  doc: PresencePageDoc,
  path: A.Prop[],
  cursor: string,
  offset: number,
): boolean =>
  [A.getCursor(doc, path, offset, "after"), A.getCursor(doc, path, offset, "before")].includes(
    cursor,
  );

/**
 * Compact, revision-bound browser presence for agents. Selection is observed
 * UI state, not an assertion that the person is typing or committing an edit.
 */
export function resolvePeerSelection(
  doc: PresencePageDoc,
  input: unknown,
): ResolvedPeerSelection | null {
  const value = validatePeerSelection(input);
  if (!value) return null;

  const base: ResolvedPeerSelection = { block_id: value.block_id, status: "detached" };
  try {
    if (!A.hasHeads(doc, value.heads)) return { ...base, status: "pending" };
    const original = A.view(doc, value.heads),
      id = value.block_id;
    if (!Object.hasOwn(original.blocks ?? {}, id) || !Object.hasOwn(doc.blocks ?? {}, id))
      return base;
    const name = "richText",
      path = ["blocks", id, name],
      before = original.blocks[id][name],
      current = doc.blocks[id][name];
    if (
      typeof before !== "string" ||
      typeof current !== "string" ||
      A.getObjectId(original.blocks[id], name) !== A.getObjectId(doc.blocks[id], name)
    )
      return base;
    const initialStart = A.getCursorPosition(original, path, value.start),
      initialEnd = A.getCursorPosition(original, path, value.end);
    if (
      !boundary(before, initialStart) ||
      !boundary(before, initialEnd) ||
      initialStart > initialEnd ||
      !validCursor(original, path, value.start, initialStart) ||
      !validCursor(original, path, value.end, initialEnd)
    )
      return base;
    const caret = initialStart === initialEnd,
      start = A.getCursorPosition(doc, path, value.start),
      // Older publishers use opposite endpoint affinity even for a caret.
      // Typing there must not turn that collapsed selection into a range.
      end = caret ? start : A.getCursorPosition(doc, path, value.end);
    if (!boundary(current, start) || !boundary(current, end) || start > end) return base;
    if (!caret) {
      if (start === end) return base;
      const last = A.getCursor(original, path, lastOffset(before, initialEnd)),
        at = A.getCursorPosition(doc, path, last);
      if (A.getCursor(doc, path, at) !== last) return base;
    }
    return {
      ...base,
      status: "attached",
      kind: caret ? "caret" : "selection",
      start_utf16: start,
      end_utf16: end,
      caret_utf16: value.backward ? start : end,
      backward: value.backward,
      ...(caret ? {} : { quote: quote(current.slice(start, end)) }),
    };
  } catch {
    return base;
  }
}
