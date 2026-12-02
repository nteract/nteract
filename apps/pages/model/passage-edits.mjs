// @ts-check
import * as A from "@automerge/automerge/slim";
import {
  findUniqueVisibleRange,
  locateRange,
  withinNode,
  withinRow,
  withinListItem,
  formatChanges,
  formatMatch,
  replacementOf,
  replaceMatch,
  visibleRangeAddress,
} from "./replace-match.mjs";
import { nodeChange, setNode } from "./set-node.mjs";
import { textPath } from "./richtext-format.mjs";
import { repairBlockMarkers } from "./richtext-page.mjs";
import { addressIndex, resolveAddressFor } from "./addresses.mjs";
import { blockReads } from "./block-reads.mjs";
import { validateEditFields } from "./page.mjs";
import { atOperation, refused, withRefusal } from "./edit-refusals.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PageDoc} PageDoc
 * @typedef {import("./block-reads.mjs").BlockReads} BlockReads
 * @typedef {import("./block-reads.mjs").TextRun} TextRun
 * @typedef {import("./edit-refusals.mjs").EditRefusalReason} EditRefusalReason
 * @typedef {import("./edit-refusals.mjs").EditRefusalMeta} EditRefusalMeta
 * @typedef {import("./replace-match.mjs").PassageInput} PassageInput
 * @typedef {import("./replace-match.mjs").OccurrenceAnchor} OccurrenceAnchor
 * @typedef {import("./replace-match.mjs").MarkBudget} MarkBudget
 * @typedef {import("./replace-match.mjs").VisibleRange} VisibleRange
 * @typedef {ReturnType<typeof addressIndex>} AddressIndex
 * @typedef {ReturnType<typeof resolveAddressFor>} ResolvedAddress
 * @typedef {{
 *   index: number;
 *   start: number;
 *   end: number;
 *   ancestry: unknown;
 * }} TargetAddress
 * @typedef {{
 *   input: PassageInput;
 *   key: string;
 *   path: ["blocks", string, "richText"];
 *   start: number;
 *   end: number;
 *   code?: boolean;
 *   wholeCell?: boolean;
 *   padded?: boolean;
 *   resolved?: VisibleRange["resolved"];
 *   directListItem: boolean;
 *   emptyCell: boolean;
 *   expectedText: string;
 *   cellAnchor: A.Cursor | null;
 *   itemAnchor: A.Cursor | null;
 *   baseCellCount: number | null;
 *   childTarget: ResolvedAddress | null;
 *   address: TargetAddress;
 *   markers: number[];
 *   first: A.Cursor | null;
 *   last: A.Cursor | null;
 * }} GuardTarget
 */

// Operations a target-scoped batch may contain. Each finds one literal range
// the same way; replace_match changes its text, format_match its marks and
// set_node the attributes of the node that holds it.
export const PASSAGE_OPS = new Set(["replace_match", "format_match", "set_node"]);
/**
 * @param {A.Doc<PageDoc>} doc
 * @param {string} key
 * @param {PassageInput} input
 * @param {{ anchor?: OccurrenceAnchor; budget?: MarkBudget; reads?: BlockReads }} context
 */
const applyPassage = (doc, key, input, context) =>
  input.op === "format_match"
    ? formatMatch(doc, key, input, undefined, context)
    : input.op === "set_node"
      ? setNode(doc, key, input, undefined, context)
      : replaceMatch(doc, key, input, undefined, context);
/** Where passage operation `input` matches in `index`'s document: its
 * block's key, and the input scoped to the node its node_id names, if any.
 * Throws node_not_found or wrong_address_kind as page scope does.
 * @param {AddressIndex} index
 * @param {A.Doc<PageDoc>} doc
 * @param {PassageInput} input
 * @returns {{ key: string; target: ResolvedAddress; scoped: PassageInput }}
 */
function passageTarget(index, doc, input) {
  const kinds =
    input.op === "set_node"
      ? ["block", "node", "list-item"]
      : ["block", "node", "table-row", "list-item"];
  const target = resolveAddressFor(index, doc, input.node_id, {
    op: input.op,
    field: "node_id",
    kinds,
  });
  /** @type {PassageInput} */
  const scoped =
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
        : target.kind === "node"
          ? { ...input, [withinNode]: { start: target.start, end: target.end } }
          : input;
  return {
    key: target.key,
    target,
    scoped,
  };
}
// The same input checks each operation makes, raised before any guard work.
// A target is one captured passage, so all (every match) is page-scoped only.
/** @param {PassageInput} input */
function validatePassage(input) {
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

/**
 * @param {EditRefusalReason} reason
 * @param {string} message
 * @returns {never}
 */
const invalid = (reason, message) => {
  throw Object.assign(refused(reason, message), {
    status: /** @type {const} */ (400),
    code: /** @type {const} */ ("invalid_edit_selector"),
  });
};
/** `error`, a refusal an operation raised, as invalid_edit_selector. It
 * keeps the reason and field the operation gave it.
 * @param {unknown} error
 */
const selectorRefusal = (error) => {
  const err = /** @type {Error & EditRefusalMeta} */ (error);
  return withRefusal(
    Object.assign(Error(err.message), {
      status: /** @type {const} */ (400),
      code: /** @type {const} */ ("invalid_edit_selector"),
    }),
    err,
  );
};
/**
 * @param {readonly unknown[]} a
 * @param {readonly unknown[]} b
 */
const samePath = (a, b) => a.length === b.length && a.every((part, i) => part === b[i]);
/**
 * @param {unknown} a
 * @param {unknown} b
 */
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** @param {string} text */
const lastWidth = (text) => (/^[\udc00-\udfff]$/.test(text.at(-1) ?? "") ? 2 : 1);

/** The marks over `[start, end)` among a block's `marks` (A.marks), relative
 * to `start`.
 * @param {readonly A.Mark[]} marks
 * @param {number} start
 * @param {number} end
 */
function clippedMarks(marks, start, end) {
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

/** The offsets of the node markers in `spans`: a block's stored spans or its
 * text runs (model/block-reads.mjs).
 * @param {readonly (A.Span | TextRun)[]} spans
 * @returns {number[]}
 */
function markerOffsets(spans) {
  /** @type {number[]} */
  const result = [];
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
/**
 * @param {GuardTarget} target
 * @param {readonly A.Patch[]} patches
 * @param {(target: { input: PassageInput }, reason: string) => never} conflict
 * @returns {{ start: number; end: number }}
 */
function remapTarget(target, patches, conflict) {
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
    const at = /** @type {number} */ (rawAt);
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

/** Prepare an explicitly target-scoped batch of replace_match, format_match and set_node
 * operations against a
 * captured current snapshot. Text identity, current formatting and structure
 * must still match the historical target. Toggled-back identical formatting is
 * accepted: this is a net-state check, not an audit of every intermediate edit.
 *
 * The caller must synchronously construct its immutable edit from this same
 * current snapshot. This does not lock native peers or reserve text while the
 * resulting CRDT intent is persisted. Receipt/journal authority stays outside
 * this helper; it must never be called to reinterpret an existing receipt.
 * @param {A.Doc<PageDoc>} current
 * @param {unknown} baseHeads
 * @param {unknown} operations
 * @returns {{
 *   operations: PassageInput[];
 *   rebased: boolean;
 *   base_heads: A.Heads;
 *   current_heads: A.Heads;
 * }}
 */
export function guardPassageEdits(current, baseHeads, operations) {
  const currentHeads = A.getHeads(current);
  if (
    !Array.isArray(baseHeads) ||
    !baseHeads.length ||
    baseHeads.length > 128 ||
    new Set(baseHeads).size !== baseHeads.length ||
    baseHeads.some((head) => typeof head !== "string" || !/^[a-f0-9]{64}$/.test(head))
  )
    invalid("revision_required", "A revision from a Page read is required");
  const validHeads = /** @type {A.Heads} */ (baseHeads);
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
  const ops = /** @type {PassageInput[]} */ (operations);
  if (!A.hasHeads(current, validHeads))
    throw Object.assign(Error("The base revision is unavailable; read the Page again"), {
      status: 409,
      code: "resync_required",
      details: { current_heads: currentHeads },
    });
  /**
   * @param {{ input: PassageInput }} target
   * @param {string} reason
   * @returns {never}
   */
  const conflict = (target, reason) => {
    throw Object.assign(Error("The selected passage changed; read changes before editing again"), {
      status: 409,
      code: "edit_conflict",
      details: {
        current_heads: currentHeads,
        conflicts: [{ node_id: target.input.node_id, reason }],
      },
    });
  };
  // Pin an owned backend to the historical snapshot. The pinned SDK's path
  // helpers may otherwise resolve a view's object path against latest heads.
  const ownedBase = A.clone(A.view(current, validHeads));
  // Re-view the owned backend to rematerialize nested values too: clone(view)
  // can otherwise retain a nested object's cached latest-state reference.
  const base = A.view(ownedBase, A.getHeads(ownedBase));
  try {
    const patches = A.diff(current, validHeads, currentHeads);
    if (patches.length > 10000) conflict({ input: ops[0] }, "change_set_too_large");
    // Each of the three documents the guard reads (the base revision, the
    // current one, the dry run's draft) reads each block once.
    const baseReads = blockReads(base);
    const currentReads = blockReads(current);
    const baseIndex = addressIndex(base, baseReads);
    const currentIndex = addressIndex(current, currentReads);
    const targets = ops.map((input, i) => {
      /** @type {string} */
      let id;
      /** @type {ResolvedAddress} */
      let resolvedTarget;
      /** @type {VisibleRange & { directListItem?: boolean }} */
      let range;
      /** @type {TargetAddress} */
      let address;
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
            start: resolvedTarget.start,
            end: resolvedTarget.start,
            directListItem: true,
          };
          address = {
            index: resolvedTarget.listIndex,
            start: resolvedTarget.start,
            end: resolvedTarget.end,
            ancestry: null,
          };
        } else {
          range = findUniqueVisibleRange(base, id, found.scoped, baseReads);
          if (range.start === range.end) {
            if (input.op === "format_match")
              throw refused("match_zero", "format_match found an empty cell", "column");
            // Empty cell or short row: guard the addressed child container directly.
            address = {
              index: resolvedTarget.tableIndex,
              start: resolvedTarget.start,
              end: resolvedTarget.end,
              ancestry: null,
            };
          } else {
            address = visibleRangeAddress(base, id, range.start, range.end, baseReads);
            if (resolvedTarget.kind === "table-row" || resolvedTarget.kind === "list-item") {
              // Narrow the conflict window to the addressed child so inserts/deletes
              // on other rows or list items merge without firing target_structure_changed.
              address = { ...address, start: resolvedTarget.start, end: resolvedTarget.end };
            }
          }
        }
      } catch (error) {
        // A refusal with its own code (unsupported_markdown from
        // replacement_markdown, wrong_address_kind) keeps it, as in page
        // scope; so does an id that names nothing at the base revision.
        const err = /** @type {Error & { status?: number; code?: string }} */ (error);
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
      const itemAnchor = directListItem
        ? A.getCursor(base, range.path, resolvedTarget.outerAt)
        : null;
      const baseCellCount = emptyCell ? (range.resolved?.row?.cells.length ?? 0) : null;
      /** @type {GuardTarget} */
      const target = {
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
      /** @type {{ key: string; target: ResolvedAddress; scoped: PassageInput }} */
      let scope;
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
        return { ...target, currentStart: scope.target.start, currentEnd: scope.target.end };
      }
      if (emptyCell) {
        /** @type {VisibleRange} */
        let found;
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
        return { ...target, currentStart: found.start, currentEnd: found.end };
      }
      const firstCursor = /** @type {A.Cursor} */ (target.first);
      const lastCursor = /** @type {A.Cursor} */ (target.last);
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
      /** @type {VisibleRange} */
      let found;
      try {
        found = findUniqueVisibleRange(current, id, scope.scoped, currentReads);
      } catch {
        conflict(target, "target_no_longer_unique");
      }
      if (found.start !== start || found.end !== end) conflict(target, "target_changed_identity");
      return { ...target, currentStart: start, currentEnd: end };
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
    const clone = A.clone(current);
    /** @type {A.Doc<PageDoc> | undefined} */
    let checked;
    try {
      checked = A.change(clone, (draft) => {
        // As the write itself does (applyPageOperation in page.mjs).
        const reads = blockReads(draft);
        for (const target of targets)
          if (repairBlockMarkers(draft, target.key, reads)) reads.forget(target.key);
        const index = addressIndex(draft, reads);
        const budget = { writes: 0 };
        for (const [i, target] of targets.entries()) {
          // An occurrence names a match in the batch's starting snapshot, as
          // in page scope: follow the captured characters, never recount.
          /** @type {OccurrenceAnchor | undefined} */
          const anchor =
            target.input.occurrence === undefined || target.first === null || target.last === null
              ? undefined
              : { path: target.path, first: target.first, last: target.last };
          /** @type {VisibleRange | undefined} */
          let range;
          /** @type {PassageInput} */
          let input;
          try {
            const found = passageTarget(index, draft, target.input);
            input = found.scoped;
            if (!target.directListItem)
              range = locateRange(draft, target.key, input, anchor, reads);
            else if (
              found.target.outerAt === null ||
              A.getCursor(draft, target.path, found.target.outerAt) !== target.itemAnchor
            )
              conflict(target, "batch_changes_target_resolution");
          } catch (error) {
            const err = /** @type {{ code?: string } | null} */ (
              error && typeof error === "object" ? error : null
            );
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
            const err = /** @type {Error & { status?: number }} */ (error);
            if (err.status) throw atOperation(err, i, target.input);
            throw atOperation(selectorRefusal(err), i, target.input);
          }
          reads.settle([target.key]);
          index.forget(target.key);
        }
      });
    } finally {
      A.free(checked ?? clone);
    }
    return {
      operations: targets.map((target) => target.input),
      rebased: !equal([...validHeads].sort(), [...currentHeads].sort()),
      base_heads: [...validHeads],
      current_heads: currentHeads,
    };
  } finally {
    A.free(ownedBase);
  }
}
