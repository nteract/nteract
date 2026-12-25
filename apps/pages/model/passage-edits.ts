import * as A from "@automerge/automerge/slim";
import {
  findUniqueVisibleRange,
  locateRange,
  withinNode,
  withinRow,
  withinListItem,
  formatChanges,
  formatMatch,
  planFormatMatch,
  planReplaceMatch,
  replacementOf,
  replaceMatch,
  visibleRangeAddress,
} from "./replace-match.ts";
import { nodeChange, planSetNode, setNode } from "./set-node.ts";
import { textPath } from "./richtext-format.ts";
import { repairBlockMarkers } from "./richtext-page.ts";
import { addressIndex, resolveAddressFor } from "./addresses.ts";
import { blockReads, spliceRuns } from "./block-reads.ts";
import { validateEditFields } from "./page.ts";
import { atOperation, refused, withRefusal } from "./edit-refusals.ts";

export type PageDoc = import("../types/pages.d.ts").PageDoc;
export type BlockReads = import("./block-reads.ts").BlockReads;
export type TextRun = import("./block-reads.ts").TextRun;
export type EditRefusalReason = import("./edit-refusals.ts").EditRefusalReason;
export type EditRefusalMeta = import("./edit-refusals.ts").EditRefusalMeta;
export type PassageInput = import("./replace-match.ts").PassageInput;
export type OccurrenceAnchor = import("./replace-match.ts").OccurrenceAnchor;
export type MarkBudget = import("./replace-match.ts").MarkBudget;
export type VisibleRange = import("./replace-match.ts").VisibleRange;
export type AddressIndex = ReturnType<typeof addressIndex>;
export type ResolvedAddress = ReturnType<typeof resolveAddressFor>;
export type TargetAddress = {
  index: number;
  start: number;
  end: number;
  ancestry: unknown;
};
export type GuardTarget = {
  input: PassageInput;
  key: string;
  path: ["blocks", string, "richText"];
  start: number;
  end: number;
  code?: boolean;
  wholeCell?: boolean;
  padded?: boolean;
  resolved?: VisibleRange["resolved"];
  directListItem: boolean;
  emptyCell: boolean;
  expectedText: string;
  cellAnchor: A.Cursor | null;
  itemAnchor: A.Cursor | null;
  baseCellCount: number | null;
  childTarget: ResolvedAddress | null;
  address: TargetAddress;
  markers: number[];
  first: A.Cursor | null;
  last: A.Cursor | null;
};

// Operations a target-scoped batch may contain. Each finds one literal range
// the same way; replace_match changes its text, format_match its marks and
// set_node the attributes of the node that holds it.
export const PASSAGE_OPS = new Set(["replace_match", "format_match", "set_node"]);

const applyPassage = (
  doc: A.Doc<PageDoc>,
  key: string,
  input: PassageInput,
  context: { anchor?: OccurrenceAnchor; budget?: MarkBudget; reads?: BlockReads },
) =>
  input.op === "format_match"
    ? formatMatch(doc, key, input, undefined, context)
    : input.op === "set_node"
      ? setNode(doc, key, input, undefined, context)
      : replaceMatch(doc, key, input, undefined, context);
/**
 * Where passage operation `input` matches in `index`'s document: its
 * block's key, and the input scoped to the node its node_id names, if any.
 * Throws node_not_found or wrong_address_kind as page scope does.
 */
function passageTarget(
  index: AddressIndex,
  doc: A.Doc<PageDoc>,
  input: PassageInput,
): { key: string; target: ResolvedAddress; scoped: PassageInput } {
  const kinds =
    input.op === "set_node"
      ? (["node", "list-item"] as const)
      : (["node", "table-row", "list-item"] as const);
  const target = resolveAddressFor(index, doc, input.node_id, {
    op: input.op ?? "",
    field: "node_id",
    kinds,
  });

  const scoped: PassageInput =
    target.kind === "table-row"
      ? {
          ...input,
          [withinNode]: { start: target.start, end: target.end },
          [withinRow]: {
            tableIndex: target.tableIndex,
            rowIndex: target.rowIndex,
            start: target.start,
            end: target.end,
          },
        }
      : target.kind === "list-item"
        ? {
            ...input,
            [withinNode]: { start: target.start, end: target.end },
            [withinListItem]: {
              listIndex: target.listIndex,
              itemIndex: target.itemIndex,
              listKind: target.listKind,
              start: target.start,
              end: target.end,
              outerAt: target.outerAt,
            },
          }
        : { ...input, [withinNode]: { start: target.start, end: target.end } };
  return {
    key: target.key,
    target,
    scoped,
  };
}
// The same input checks each operation makes, raised before any guard work.
// A target is one captured passage, so all (every match) is page-scoped only.

function validatePassage(input: PassageInput) {
  validateEditFields(input);
  if (input.all !== undefined)
    throw refused(
      "field_invalid",
      "all addresses every match, so it needs conflict_scope page",
      "all",
    );
  if (input.op === "format_match") formatChanges(input);
  else if (input.op === "set_node") nodeChange(input);
  else replacementOf(input);
}

function invalid(reason: EditRefusalReason, message: string): never {
  throw Object.assign(refused(reason, message), {
    status: 400 as const,
    code: "invalid_edit_selector" as const,
  });
}
/**
 * `error`, a refusal an operation raised, as invalid_edit_selector. It
 * keeps the reason and field the operation gave it.
 */
export const selectorRefusal = (error: unknown) => {
  const err = error as Error & EditRefusalMeta;
  return withRefusal(
    Object.assign(Error(err.message), {
      status: 400 as const,
      code: "invalid_edit_selector" as const,
    }),
    err,
  );
};

const samePath = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((part, i) => part === b[i]);

const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const lastWidth = (text: string) => (/^[\udc00-\udfff]$/.test(text.at(-1) ?? "") ? 2 : 1);

/**
 * The marks over `[start, end)` among a block's `marks` (A.marks), relative
 * to `start`.
 */
function clippedMarks(marks: readonly A.Mark[], start: number, end: number) {
  return marks
    .filter((mark) => mark.start < end && mark.end > start)
    .map((mark) => ({
      name: mark.name,
      value: mark.value,
      start: Math.max(start, mark.start) - start,
      end: Math.min(end, mark.end) - start,
    }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

/**
 * The offsets of the node markers in `spans`: a block's stored spans or its
 * text runs (model/block-reads.ts).
 */
function markerOffsets(spans: readonly (A.Span | TextRun)[]): number[] {
  const result: number[] = [];
  let offset = 0;
  for (const span of spans) {
    if (span.type === "block") result.push(offset++);
    else offset += span.value.length;
  }
  return result;
}

// Diff coordinates advance with each patch. Track both the target characters
// and their containing top-level node, so structural edits elsewhere can shift
// the address without making it point at a different paragraph.

function remapTarget(
  target: GuardTarget,
  patches: readonly A.Patch[],
  conflict: (target: { input: PassageInput }, reason: string) => never,
): { start: number; end: number } {
  let { start, end } = target;
  let nodeStart = target.address.start;
  let nodeEnd = target.address.end;
  let markers = target.markers;
  const childScoped = target.childTarget !== null && target.childTarget !== undefined;
  for (const patch of patches) {
    if (!samePath(patch.path.slice(0, 3), target.path)) continue;
    if (patch.action === "mark" && patch.path.length === 3) continue;
    const rawAt = patch.path[3];
    if (typeof rawAt !== "number" || !Number.isSafeInteger(rawAt) || rawAt < 0)
      conflict(target, "text_object_changed");
    const at = rawAt as number;
    if (patch.path.length > 4) {
      if (at >= nodeStart && at < nodeEnd) conflict(target, "target_structure_changed");
      continue;
    }
    let removed = 0;
    let inserted = 0;
    let structural = false;
    if (patch.action === "splice" && typeof patch.value === "string") inserted = patch.value.length;
    else if (patch.action === "del") removed = patch.length ?? 1;
    else if (patch.action === "insert" && Array.isArray(patch.values)) {
      inserted = patch.values.length;
      structural = true;
    } else conflict(target, "target_structure_changed");
    if (
      (structural && at > nodeStart && at < nodeEnd) ||
      (removed &&
        markers.some(
          (index) =>
            index >= at &&
            index < at + removed &&
            index >= nodeStart &&
            (childScoped ? index < nodeEnd : index <= nodeEnd),
        ))
    )
      conflict(target, "target_structure_changed");
    if (removed && at < end && at + removed > start) conflict(target, "target_text_changed");
    if (inserted && at > start && at < end) conflict(target, "target_text_changed");

    if (at + removed <= start) {
      start += inserted - removed;
      end += inserted - removed;
    }
    if (at + removed <= nodeStart) {
      nodeStart += inserted - removed;
      nodeEnd += inserted - removed;
    } else if (at < nodeEnd || (!structural && inserted > 0 && at === nodeEnd)) {
      nodeEnd += inserted - removed;
    }
    markers = markers
      .filter((index) => index < at || index >= at + removed)
      .map((index) => (index >= at + removed ? index + inserted - removed : index));
    if (structural) for (let index = 0; index < inserted; index++) markers.push(at + index);
  }
  return { start, end };
}

/**
 * `heads` as the heads of one revision a Page read gave, or null: 1 to 128
 * distinct change hashes.
 */
export function revisionHeads(heads: unknown): A.Heads | null {
  return Array.isArray(heads) &&
    heads.length > 0 &&
    heads.length <= 128 &&
    new Set(heads).size === heads.length &&
    heads.every((head) => typeof head === "string" && /^[a-f0-9]{64}$/.test(head))
    ? (heads as A.Heads)
    : null;
}

/**
 * `current` as it was at `heads`, which it holds (A.hasHeads), on a backend
 * of its own; `free()` releases it. A view of `current` is not enough: the
 * pinned SDK's path helpers may resolve a view's object path against the
 * latest heads. The owned backend is viewed again to rematerialize nested
 * values too: clone(view) can otherwise keep a nested object's cached
 * latest-state reference.
 */
export function revisionSnapshot(
  current: A.Doc<PageDoc>,
  heads: A.Heads,
): { doc: A.Doc<PageDoc>; free: () => void } {
  const owned = A.clone(A.view(current, heads));
  return { doc: A.view(owned, A.getHeads(owned)), free: () => A.free(owned) };
}

/**
 * Prepare a target-scoped batch of replace_match, format_match and set_node
 * operations against a
 * captured current snapshot. Text identity, current formatting and structure
 * must still match the historical target. Toggled-back identical formatting is
 * accepted: this is a net-state check, not an audit of every intermediate edit.
 *
 * The caller must synchronously construct its immutable edit from this same
 * current snapshot. This does not lock native peers or reserve text while the
 * resulting CRDT intent is persisted. Receipt/journal authority stays outside
 * this helper; it must never be called to reinterpret an existing receipt.
 */
export function guardPassageEdits(
  current: A.Doc<PageDoc>,
  baseHeads: unknown,
  operations: unknown,
): {
  operations: PassageInput[];
  rebased: boolean;
  base_heads: A.Heads;
  current_heads: A.Heads;
} {
  const currentHeads = A.getHeads(current);
  const validHeads =
    revisionHeads(baseHeads) ??
    invalid("revision_required", "A revision from a Page read is required");
  if (
    !Array.isArray(operations) ||
    !operations.length ||
    operations.length > 100 ||
    operations.some((op) => !op || !PASSAGE_OPS.has(op.op) || typeof op.node_id !== "string")
  )
    invalid(
      "target_scope_ops",
      "Target-scoped edits require 1 to 100 replace_match, format_match or set_node operations with node_id",
    );
  const ops = operations as PassageInput[];
  if (!A.hasHeads(current, validHeads))
    throw Object.assign(Error("The base revision is unavailable; read the Page again"), {
      status: 409,
      code: "resync_required",
      details: { current_heads: currentHeads },
    });

  function conflict(target: { input: PassageInput }, reason: string): never {
    throw Object.assign(Error("The selected passage changed; read changes before editing again"), {
      status: 409,
      code: "edit_conflict",
      details: {
        current_heads: currentHeads,
        conflicts: [{ node_id: target.input.node_id, reason }],
      },
    });
  }
  const sameRevision = equal([...validHeads].sort(), [...currentHeads].sort());
  const snapshot = sameRevision ? null : revisionSnapshot(current, validHeads);
  const base = snapshot ? snapshot.doc : current;
  try {
    const patches = sameRevision ? [] : A.diff(current, validHeads, currentHeads);
    if (patches.length > 10000) conflict({ input: ops[0] }, "change_set_too_large");
    // Each distinct document the guard reads (the base revision, the current
    // one when heads differ, and the dry run's draft) reads each block once.
    const baseReads = blockReads(base);
    const currentReads = sameRevision ? baseReads : blockReads(current);
    const baseIndex = addressIndex(base, baseReads);
    const currentIndex = sameRevision ? baseIndex : addressIndex(current, currentReads);
    const targets = ops.map((input, i) => {
      let id: string;

      let resolvedTarget: ResolvedAddress;

      let range: VisibleRange & { directListItem?: boolean };

      let address: TargetAddress;
      try {
        validatePassage(input);
        const found = passageTarget(baseIndex, base, input);
        id = found.key;
        resolvedTarget = found.target;
        const isDirectListItemSet =
          input.op === "set_node" &&
          resolvedTarget.kind === "list-item" &&
          input.match_text === undefined;
        if (isDirectListItemSet) {
          for (const field of ["context_before", "context_after", "occurrence", "all"]) {
            if (input[field] !== undefined)
              throw refused(
                "field_invalid",
                `set_node on a list item without match_text does not take ${field}`,
                field,
              );
          }
          if (resolvedTarget.outerAt === null || resolvedTarget.outerAt === undefined)
            throw refused(
              "node_type_mismatch",
              "This list item has no editable item marker",
              "node_id",
            );
          range = {
            path: textPath(id),
            start: resolvedTarget.start!,
            end: resolvedTarget.start,
            directListItem: true,
          };
          address = {
            index: resolvedTarget.listIndex,
            start: resolvedTarget.start!,
            end: resolvedTarget.end!,
            ancestry: null,
          };
        } else {
          range = findUniqueVisibleRange(base, id, found.scoped, baseReads);
          if (range.start === range.end) {
            if (input.op === "format_match")
              throw refused("match_zero", "format_match found an empty cell", "column");
            // Empty cell or short row: guard the addressed child container directly.
            address = {
              index: resolvedTarget.tableIndex!,
              start: resolvedTarget.start!,
              end: resolvedTarget.end!,
              ancestry: null,
            };
          } else {
            address = visibleRangeAddress(base, id, range.start, range.end, baseReads);
            if (resolvedTarget.kind === "table-row" || resolvedTarget.kind === "list-item") {
              // Narrow the conflict window to the addressed child so inserts/deletes
              // on other rows or list items merge without firing target_structure_changed.
              address = { ...address, start: resolvedTarget.start!, end: resolvedTarget.end };
            }
          }
        }
      } catch (error) {
        // A refusal with its own code (unsupported_markdown from
        // replacement_markdown, wrong_address_kind) keeps it, as in page
        // scope; so does an id that names nothing at the base revision.
        const err = error as Error & { status?: number; code?: string };
        if (err.status) throw atOperation(err, i, input);
        if (err.code === "node_not_found")
          throw atOperation(Object.assign(err, { status: 400 }), i, input);
        throw atOperation(selectorRefusal(err), i, input);
      }
      const directListItem = range.directListItem === true;
      const emptyCell = !directListItem && range.start === range.end;
      const expectedText =
        emptyCell || directListItem ? "" : base.blocks[id].richText.slice(range.start, range.end);
      const cellAnchor =
        emptyCell && range.resolved?.cell
          ? A.getCursor(base, range.path, range.resolved.cell.start)
          : null;
      const itemAnchor =
        directListItem && resolvedTarget.kind === "list-item" && resolvedTarget.outerAt !== null
          ? A.getCursor(base, range.path, resolvedTarget.outerAt)
          : null;
      const baseCellCount = emptyCell ? (range.resolved?.row?.cells.length ?? 0) : null;

      const target: GuardTarget = {
        input,
        key: id,
        ...range,
        directListItem,
        emptyCell,
        expectedText,
        cellAnchor,
        itemAnchor,
        baseCellCount,
        childTarget:
          resolvedTarget.kind === "table-row" || resolvedTarget.kind === "list-item"
            ? resolvedTarget
            : null,
        address,
        markers: markerOffsets(baseReads.runs(id)),
        first: emptyCell || directListItem ? null : A.getCursor(base, range.path, range.start),
        last:
          emptyCell || directListItem
            ? null
            : A.getCursor(base, range.path, range.end - lastWidth(expectedText)),
      };
      if (
        !current.blocks[id] ||
        A.getObjectId(current.blocks[id]) !== A.getObjectId(base.blocks[id]) ||
        A.getObjectId(current.blocks[id], "richText") !== A.getObjectId(base.blocks[id], "richText")
      )
        conflict(target, "text_object_changed");
      const mapped = remapTarget(target, patches, conflict);

      let scope: { key: string; target: ResolvedAddress; scoped: PassageInput };
      try {
        scope = passageTarget(currentIndex, current, input);
      } catch {
        conflict(target, "target_structure_changed");
      }
      if (directListItem) {
        if (
          scope.target.kind !== "list-item" ||
          scope.target.outerAt === null ||
          A.getCursor(current, range.path, scope.target.outerAt) !== itemAnchor
        )
          conflict(target, "target_structure_changed");
        return {
          ...target,
          currentStart: scope.target.start,
          currentEnd: scope.target.end,
          currentScope: scope.scoped,
        };
      }
      if (emptyCell) {
        let found: VisibleRange;
        try {
          found = findUniqueVisibleRange(current, id, scope.scoped, currentReads);
        } catch {
          conflict(target, "target_structure_changed");
        }
        if (cellAnchor !== null) {
          if (
            !found.resolved?.cell ||
            A.getCursor(current, range.path, found.resolved.cell.start) !== cellAnchor
          )
            conflict(target, "target_structure_changed");
          if (found.start !== found.end) conflict(target, "target_text_changed");
        } else {
          if (found.resolved?.row?.cells.length !== baseCellCount)
            conflict(target, "target_structure_changed");
        }
        return {
          ...target,
          currentStart: found.start,
          currentEnd: found.end,
          currentScope: scope.scoped,
        };
      }
      const firstCursor = target.first as A.Cursor;
      const lastCursor = target.last as A.Cursor;
      const start = A.getCursorPosition(current, range.path, firstCursor);
      const last = A.getCursorPosition(current, range.path, lastCursor);
      const end = last + lastWidth(expectedText);
      if (
        start !== mapped.start ||
        end !== mapped.end ||
        A.getCursor(current, range.path, start) !== firstCursor ||
        A.getCursor(current, range.path, last) !== lastCursor ||
        current.blocks[id].richText.slice(start, end) !== expectedText
      )
        conflict(target, "target_text_changed");
      const now = visibleRangeAddress(current, id, start, end, currentReads);
      if (!equal(address.ancestry, now.ancestry)) conflict(target, "target_structure_changed");
      if (
        !equal(
          clippedMarks(baseReads.marks(id), range.start, range.end),
          clippedMarks(currentReads.marks(id), start, end),
        )
      )
        conflict(target, "target_formatting_changed");

      let found: VisibleRange;
      try {
        found = findUniqueVisibleRange(current, id, scope.scoped, currentReads);
      } catch {
        conflict(target, "target_no_longer_unique");
      }
      if (found.start !== start || found.end !== end) conflict(target, "target_changed_identity");
      return { ...target, currentStart: start, currentEnd: end, currentScope: scope.scoped };
    });
    // set_node changes no text, so it may share its passage with another
    // operation ("check this task and strike it"). The dry run below still
    // refuses a batch whose earlier operation retargets a later one.
    for (let i = 0; i < targets.length; i++)
      for (let j = i + 1; j < targets.length; j++)
        if (
          targets[i].input.op !== "set_node" &&
          targets[j].input.op !== "set_node" &&
          targets[i].key === targets[j].key &&
          ((targets[i].start < targets[j].end && targets[j].start < targets[i].end) ||
            (targets[i].emptyCell &&
              targets[j].emptyCell &&
              targets[i].input.node_id === targets[j].input.node_id &&
              targets[i].resolved?.colIndex === targets[j].resolved?.colIndex))
        )
          conflict(targets[j], "overlapping_batch_targets");

    // Earlier replacements can change disambiguating context for later ones.
    // Dry-run the complete batch, checking the captured character identities
    // before each operation, so an input can never silently retarget another hit.
    // Most batches dry-run in memory against `current` and `currentReads`
    // without cloning the Automerge document; only blocks that need marker
    // repair, short-row padding, or same-block structural/column interaction
    // fall back to a disposable `A.clone(current)`.
    if (
      !canDryRunWithoutClone(targets, currentReads) ||
      !dryRunWithoutClone(current, currentReads, targets, conflict)
    ) {
      const clone = A.clone(current);

      let checked: A.Doc<PageDoc> | undefined;
      try {
        checked = A.change(clone, (draft) => {
          // As the write itself does (applyPageOperation in page.ts).
          const reads = blockReads(draft);
          for (const target of targets)
            if (repairBlockMarkers(draft, target.key, reads)) reads.forget(target.key);
          const index = addressIndex(draft, reads);
          const budget = { writes: 0 };
          for (const [i, target] of targets.entries()) {
            // An occurrence names a match in the batch's starting snapshot, as
            // in page scope: follow the captured characters, never recount.

            const anchor: OccurrenceAnchor | undefined =
              target.input.occurrence === undefined || target.first === null || target.last === null
                ? undefined
                : { path: target.path, first: target.first, last: target.last };

            let range: VisibleRange | undefined;

            let input: PassageInput;
            try {
              const found = passageTarget(index, draft, target.input);
              input = found.scoped;
              if (!target.directListItem)
                range = locateRange(draft, target.key, input, anchor, reads);
              else if (
                found.target.kind !== "list-item" ||
                found.target.outerAt === null ||
                A.getCursor(draft, target.path, found.target.outerAt) !== target.itemAnchor
              )
                conflict(target, "batch_changes_target_resolution");
            } catch (error) {
              const err = (error && typeof error === "object" ? error : null) as {
                code?: string;
              } | null;
              if (err?.code === "edit_conflict") throw error;
              conflict(target, "batch_changes_target_resolution");
            }
            if (!target.emptyCell && !target.directListItem) {
              if (
                !range ||
                A.getCursor(draft, target.path, range.start) !== target.first ||
                A.getCursor(draft, target.path, range.end - lastWidth(target.expectedText)) !==
                  target.last
              )
                conflict(target, "batch_changes_target_resolution");
            } else if (
              target.emptyCell &&
              target.cellAnchor !== null &&
              (!range?.resolved?.cell ||
                A.getCursor(draft, target.path, range.resolved.cell.start) !== target.cellAnchor ||
                range.start !== range.end)
            ) {
              conflict(target, "batch_changes_target_resolution");
            }
            try {
              applyPassage(draft, target.key, input, { anchor, budget, reads });
            } catch (error) {
              // A rule the operation enforces on the text it found, such as
              // format_match refusing code text: the caller's request, not a race.
              const err = error as Error & { status?: number };
              if (err.status) throw atOperation(err, i, target.input);
              throw atOperation(selectorRefusal(err), i, target.input);
            }
            reads.settle([target.key]);
          }
        });
      } finally {
        A.free(checked ?? clone);
      }
    }
    return {
      operations: targets.map((target) => target.input),
      rebased: !equal([...validHeads].sort(), [...currentHeads].sort()),
      base_heads: [...validHeads],
      current_heads: currentHeads,
    };
  } finally {
    snapshot?.free();
  }
}

// Conflicts that describe the batch or the guard's own limit, not a change
// to a passage since the read. The same request can still apply as sent at
// the current revision.
const BATCH_CONFLICTS = new Set([
  "change_set_too_large",
  "overlapping_batch_targets",
  "batch_changes_target_resolution",
]);

type ResolvedGuardTarget = GuardTarget & {
  currentStart: number;
  currentEnd: number;
  currentScope: PassageInput;
};

function needsMarkerRepair(decoded: ReturnType<BlockReads["decoded"]>): boolean {
  return (
    !(decoded.lossy && decoded.newer) && (decoded.moved.length > 0 || decoded.unmarked.length > 0)
  );
}

function canDryRunWithoutClone(
  targets: readonly ResolvedGuardTarget[],
  currentReads: BlockReads,
): boolean {
  const perBlock = new Map<
    string,
    { total: number; replaces: number; setNodes: number; columns: number }
  >();
  for (const target of targets) {
    if (target.emptyCell && target.cellAnchor === null) return false;
    let counts = perBlock.get(target.key);
    if (!counts) {
      if (needsMarkerRepair(currentReads.decoded(target.key))) return false;
      perBlock.set(target.key, (counts = { total: 0, replaces: 0, setNodes: 0, columns: 0 }));
    }
    counts.total += 1;
    if (target.input.op === "replace_match") counts.replaces += 1;
    if (target.input.op === "set_node") counts.setNodes += 1;
    if (target.input.column !== undefined) counts.columns += 1;
  }
  for (const counts of perBlock.values()) {
    if (counts.total <= 1) continue;
    if (counts.setNodes > 0 && (counts.replaces > 0 || counts.setNodes > 1)) return false;
    if (counts.columns > 0 && counts.replaces > 0) return false;
  }
  return true;
}

function dryRunWithoutClone(
  current: A.Doc<PageDoc>,
  currentReads: BlockReads,
  targets: readonly ResolvedGuardTarget[],
  conflict: (target: { input: PassageInput }, reason: string) => never,
): boolean {
  const lastIndexByBlock = new Map<string, number>();
  for (let i = 0; i < targets.length; i++) lastIndexByBlock.set(targets[i].key, i);

  const tracked = targets.map((target) => {
    const node = target.currentScope[withinNode];
    const item = target.currentScope[withinListItem];
    const lastW = target.expectedText ? lastWidth(target.expectedText) : 0;
    return {
      key: target.key,
      firstAt: target.currentStart,
      lastAt: target.currentEnd - lastW,
      firstAlive: true,
      lastAlive: true,
      nodeRange: node ? { start: node.start, end: node.end } : null,
      listItemRange: item
        ? { ...item, start: item.start, end: item.end, outerAt: item.outerAt }
        : null,
    };
  });

  const sim = new Map<string, { text: string; runs: TextRun[] }>();
  const budget: MarkBudget = { writes: 0 };

  for (const [i, target] of targets.entries()) {
    const state = sim.get(target.key);
    let splicesToApply: { at: number; remove: number; insert: string }[] | null = null;
    let spliceStart = 0;

    if (!state) {
      const anchor: OccurrenceAnchor | undefined =
        target.input.occurrence === undefined || target.first === null || target.last === null
          ? undefined
          : { path: target.path, first: target.first, last: target.last };
      try {
        if (target.input.op === "format_match") {
          planFormatMatch(current, target.key, target.currentScope, {
            anchor,
            budget,
            reads: currentReads,
          });
        } else if (target.input.op === "set_node") {
          planSetNode(current, target.key, target.currentScope, {
            anchor,
            reads: currentReads,
          });
        } else {
          const plan = planReplaceMatch(current, target.key, target.currentScope, {
            anchor,
            budget,
            reads: currentReads,
            pad: false,
          });
          if (i < (lastIndexByBlock.get(target.key) ?? -1)) {
            splicesToApply = plan.splices;
            spliceStart = plan.start;
          }
        }
      } catch (error) {
        const err = error as Error & { status?: number };
        if (err.status) throw atOperation(err, i, target.input);
        throw atOperation(selectorRefusal(err), i, target.input);
      }
    } else {
      // Splice simulation tracks positions but drops marks. A relative shade
      // needs the colors after earlier edits, so use the full draft dry run.
      if (target.input.op === "format_match" && formatChanges(target.input).lighten) return false;
      const simDoc = {
        blocks: { [target.key]: { richText: state.text } },
      } as unknown as A.Doc<PageDoc>;
      const simReads = {
        runs: () => state.runs,
      } as unknown as BlockReads;
      const tr = tracked[i];
      const shiftedInput: PassageInput = {
        ...target.currentScope,
        ...(tr.nodeRange && { [withinNode]: { ...tr.nodeRange } }),
        ...(tr.listItemRange && { [withinListItem]: { ...tr.listItemRange } }),
      };
      const lastW = lastWidth(target.expectedText);
      let range: VisibleRange;
      if (target.input.occurrence !== undefined) {
        if (
          !tr.firstAlive ||
          !tr.lastAlive ||
          state.text.slice(tr.firstAt, tr.lastAt + lastW) !== target.expectedText
        )
          conflict(target, "batch_changes_target_resolution");
        range = { path: target.path, start: tr.firstAt, end: tr.lastAt + lastW };
      } else {
        try {
          range = findUniqueVisibleRange(simDoc, target.key, shiftedInput, simReads);
        } catch {
          conflict(target, "batch_changes_target_resolution");
        }
        if (
          !tr.firstAlive ||
          !tr.lastAlive ||
          range.start !== tr.firstAt ||
          range.end - lastW !== tr.lastAt
        )
          conflict(target, "batch_changes_target_resolution");
      }
      try {
        if (target.input.op === "format_match") {
          planFormatMatch(simDoc, target.key, shiftedInput, {
            budget,
            reads: simReads,
            located: range,
          });
        } else {
          const plan = planReplaceMatch(simDoc, target.key, shiftedInput, {
            budget,
            reads: simReads,
            located: range,
            pad: false,
          });
          if (i < (lastIndexByBlock.get(target.key) ?? -1)) {
            splicesToApply = plan.splices;
            spliceStart = plan.start;
          }
        }
      } catch (error) {
        const err = error as Error & { status?: number };
        if (err.status) throw atOperation(err, i, target.input);
        throw atOperation(selectorRefusal(err), i, target.input);
      }
    }

    if (splicesToApply) {
      let entry = sim.get(target.key);
      if (!entry) {
        entry = {
          text: current.blocks[target.key].richText,
          runs: currentReads.runs(target.key),
        };
        sim.set(target.key, entry);
      }
      let shift = 0;
      for (const splice of splicesToApply) {
        const pos = spliceStart + splice.at + shift;
        const nextRuns = spliceRuns(entry.runs, pos, splice.remove, splice.insert);
        if (!nextRuns) return false;
        entry.runs = nextRuns;
        entry.text =
          entry.text.slice(0, pos) + splice.insert + entry.text.slice(pos + splice.remove);
        const delta = splice.insert.length - splice.remove;
        const spliceEnd = pos + splice.remove;
        for (let k = i + 1; k < tracked.length; k++) {
          const next = tracked[k];
          if (next.key !== target.key) continue;
          if (pos <= next.firstAt && next.firstAt < spliceEnd) next.firstAlive = false;
          else if (next.firstAt >= spliceEnd) next.firstAt += delta;
          if (pos <= next.lastAt && next.lastAt < spliceEnd) next.lastAlive = false;
          else if (next.lastAt >= spliceEnd) next.lastAt += delta;
          if (next.nodeRange) {
            if (spliceEnd <= next.nodeRange.start) {
              next.nodeRange.start += delta;
              next.nodeRange.end += delta;
            } else if (pos <= next.nodeRange.end) {
              next.nodeRange.end += delta;
            }
          }
          if (next.listItemRange) {
            if (spliceEnd <= next.listItemRange.start) {
              next.listItemRange.start += delta;
              next.listItemRange.end += delta;
            } else if (pos <= next.listItemRange.end) {
              next.listItemRange.end += delta;
            }
            if (next.listItemRange.outerAt !== null && next.listItemRange.outerAt >= spliceEnd) {
              next.listItemRange.outerAt += delta;
            }
          }
        }
        shift += delta;
      }
    }
  }
  return true;
}

/**
 * guardPassageEdits for a batch that names no conflict_scope and read a
 * revision the Page has moved past. Returns the guarded batch when every
 * operation's passage is unchanged since that revision. Throws edit_conflict
 * when one changed.
 *
 * Returns null when the guard can't decide either: the batch holds an
 * operation or field only page scope takes (`all`, a dataframe's set_node),
 * an operation the guard refuses as written (a selector that finds nothing
 * at the base revision), that revision is unavailable (resync_required),
 * two operations overlap or one depends on another's result, or the Page
 * changed more than the guard compares. The caller refuses null as page
 * scope refuses any stale revision. That hides the guard's own refusal on
 * purpose: the same request may apply as sent at the current revision, and
 * one that can't is refused there by the operation itself.
 */
export function rebasePassageEdits(
  current: A.Doc<PageDoc>,
  baseHeads: unknown,
  operations: unknown,
): ReturnType<typeof guardPassageEdits> | null {
  try {
    return guardPassageEdits(current, baseHeads, operations);
  } catch (error) {
    const refusal = error as {
      code?: unknown;
      details?: { conflicts?: { reason?: unknown }[] };
    } | null;
    // An error with no code is a defect in the guard, not a decision.
    if (typeof refusal?.code !== "string") throw error;
    if (
      refusal.code === "edit_conflict" &&
      !refusal.details?.conflicts?.some((conflict) => BATCH_CONFLICTS.has(String(conflict.reason)))
    )
      throw error;
    return null;
  }
}
