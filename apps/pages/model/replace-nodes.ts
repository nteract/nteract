// replace_nodes: replace a run of top-level nodes (node_id through
// through_node_id, or node_id alone) with Markdown, keeping every node
// outside the run, its node_id and its comment anchors intact. The run may
// reach several blocks (model/node-range.ts); the new nodes are written in
// its first.
//
// The write is targeted: in the run's first block one A.splice removes the
// run's segment [first.start, last.end), then one A.splitBlock per marker
// and one A.splice per text run writes the new spans at first.start. One
// A.splice removes the run's segment from each block after. Marks inherited across [start, end) are cleared with
// expand: "after" and each run's marks are applied with markExpand(name), as
// in model/insert-in-place.ts.
//
// The block is decoded after the write and the replacement is refused,
// aborting the whole Automerge change, unless every node before first.index
// and after last.index keeps its exact node_id, every added node gets a new
// non-null id, and every added node reads back with its expected fingerprint.
import * as A from "@automerge/automerge/slim";
import { UNREADABLE_NAME, markerParents, textPath } from "./richtext-format.ts";
import { markExpand } from "./marks.ts";
import { stampSpans } from "./schema-features.ts";
import { quotableNodeType } from "./richtext-notices.ts";
import { newerContent } from "./richtext-spans.ts";
import { markdownSpans } from "./richtext-page.ts";
import { nativeReadSpans, readChildren, readFingerprint, readKind } from "./native-read.ts";
import { isKnownBlock, markerType } from "./node-registry.ts";
import { nodeIds } from "./node-ids.ts";
import { refused } from "./edit-refusals.ts";
import { blockReads } from "./block-reads.ts";
import { spendInPlaceRead } from "./insert-in-place.ts";
import { listStartWarning } from "./list-start-warning.ts";
import { componentFormattingWarning } from "./component-formatting-warning.ts";

import type { PageDoc } from "../types/pages.d.ts";
import type { BlockReads } from "./block-reads.ts";
import type { ResolvedTopNode } from "./move-nodes.ts";
import { rangeSegments, retireEmptied } from "./node-range.ts";
const width = (span: A.Span) => (span.type === "text" ? span.value.length : 1);
const article = (kind: string | null | undefined) =>
  quotableNodeType(kind)
    ? `${/^[aeiou]/.test(kind ?? "") ? "an" : "a"} ${kind}`
    : "a node this version of Pages doesn't know";
const canonical = (value: unknown) =>
  JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
const LISTS = new Set<string | undefined | null>(["bullet-list", "ordered-list", "task-list"]);
const MARKDOWNLESS = new Set<string | undefined>([
  "dataframe",
  "view",
  "aside",
  "unknown",
  "unknown-inline",
]);
const MARKDOWNLESS_MARKERS = new Set(["dataframe", "view", "aside"]);
const REPLACE_BUDGET =
  "This batch replaces nodes in large sections of the Page too many times. Send fewer replace_nodes per request.";

const refuse = (message: string, code = "invalid_replace", field?: string) =>
  Object.assign(Error(message), { status: 400, code }, field && { editField: field });

/** The first markdownless node kind in `node` or its descendants, or null. */
function markdownlessIn(node: import("wordgard/doc").Node): string | null | undefined {
  const kind = readKind(node);
  if (MARKDOWNLESS.has(kind)) return kind;
  for (const child of readChildren(node)) {
    const found = markdownlessIn(child);
    if (found) return found;
  }
  return null;
}

/** The first markdownless stored marker in `[start, end)`, catching unshown
 * dataframe/view/aside markers and unknown block or container markers. */
function markdownlessMarkerInRange(spans: readonly A.Span[], start: number, end: number) {
  let offset = 0;
  for (const span of spans) {
    const spanWidth = width(span);
    if (offset >= end) break;
    if (span.type === "block" && offset >= start && !span.value?.isEmbed) {
      const type = markerType(span.value) ?? UNREADABLE_NAME;
      if (MARKDOWNLESS_MARKERS.has(type)) return type;
      for (const name of [type, ...markerParents(span.value)]) {
        if (!isKnownBlock(name)) return name;
      }
    }
    offset += spanWidth;
  }
  return null;
}

/** The top-level nodes of block `key` as readers draw them, with their ids. */
function readBlock(key: string, doc: A.Doc<PageDoc>, reads: BlockReads) {
  const tree = reads.tree(key);
  try {
    return { tree, ids: nodeIds(doc, key, tree, reads.nodeIds(key)).map(({ id }) => id) };
  } catch {
    throw Object.assign(
      Error(
        "These nodes sit beside content this version of Pages reads differently from how it's stored, so replace_nodes can't write here.",
      ),
      { code: "node_not_found", editField: "node_id" },
    );
  }
}

const withMarkdownWarnings = <T extends object>(result: T, markdown: string) => {
  const warnings = [listStartWarning(markdown), componentFormattingWarning(markdown)].filter(
    (w): w is NonNullable<typeof w> => w !== null,
  );
  return warnings.length ? { ...result, warnings } : result;
};

/**
 * Replace the top-level nodes `first` through `last` (resolved nodes:
 * `{ key, index, start, end }`) with `op.markdown`, inside the caller's
 * change. Untouched neighbours keep their node_ids and comment anchors.
 *
 * A run that reaches more than one block (model/node-range.ts) is written
 * where it starts: the new nodes take the place of the run's segment in its
 * first block, and its segments in the blocks after are deleted. Blocks the
 * run empties are removed and listed in `context.touched`.
 *
 * `context.reads` are the batch's reads (model/block-reads.ts); the
 * replacement leaves a fresh read of each block it wrote there.
 */
export function replaceNodes(
  doc: A.Doc<PageDoc>,
  op: { markdown?: unknown; node_id?: unknown; through_node_id?: unknown },
  { first, last: through }: { first: ResolvedTopNode; last: ResolvedTopNode },
  context: {
    trace?: import("./agent-presence.ts").EditTraceEntry[];
    touched?: string[];
    budget?: { inPlace?: number };
    reads?: BlockReads;
  } = {},
) {
  const { trace, touched, budget, reads = blockReads(doc) } = context;
  if (typeof op.markdown !== "string")
    throw refused("field_invalid", "replace_nodes requires a markdown string", "markdown");
  if (!op.markdown.trim())
    throw refuse(
      "replace_nodes requires non-empty Markdown. Use delete_node to remove nodes.",
      "invalid_replace",
      "markdown",
    );
  const segments = rangeSegments(doc, first, through, reads, "replace_nodes", (message, field) =>
    refuse(message, "invalid_replace", field),
  );
  // The new nodes go where the run starts: `last` is the run's last node in
  // that block.
  const [head, ...rest] = segments;
  const last = { index: head.through, end: head.end };

  const id = head.key;
  const path = textPath(id);
  // Every segment is checked before any is written.
  const befores = segments.map((segment) => {
    const decoded = reads.decoded(segment.key);
    if (decoded.lossy && decoded.newer)
      throw newerContent(
        "These nodes sit beside content from a newer version of Pages that this version can't read, so replace_nodes can't write here.",
      );
    const read = readBlock(segment.key, doc, reads);
    const markerKind = markdownlessMarkerInRange(
      reads.spans(segment.key),
      segment.start,
      segment.end,
    );
    const kind =
      markerKind ??
      read.tree.nodes
        .slice(segment.index, segment.through + 1)
        .map(markdownlessIn)
        .find(Boolean);
    if (kind)
      throw Object.assign(
        Error(
          `replace_nodes would lose ${article(kind)}, which has no Markdown form. Remove it with delete_node first.`,
        ),
        { status: 400, code: "markdownless_node", editField: "node_id" },
      );
    return read;
  });
  const before = befores[0];
  for (const segment of segments)
    spendInPlaceRead(budget, doc, segment.key, REPLACE_BUDGET, "node_id");

  const spans = markdownSpans(op.markdown, doc);
  if (spans[0]?.type !== "block") throw Error("New content opens with a node marker");
  const expected = nativeReadSpans(spans, doc.page_id);
  const added = expected.nodes.length;
  const removed = last.index - first.index + 1;

  const start = first.start;
  A.splice(doc, path, start, last.end - start);
  let at = start;
  const runs = [];
  for (const span of spans) {
    if (span.type === "block") A.splitBlock(doc, path, at, span.value);
    else {
      A.splice(doc, path, at, 0, span.value);
      runs.push({ at, length: span.value.length, marks: span.marks ?? {} });
    }
    at += width(span);
  }
  const end = at;
  const present = new Set(
    A.marks(doc, path)
      .filter((mark) => mark.start < end && mark.end > start)
      .map((mark) => mark.name),
  );
  for (const name of present) A.unmark(doc, path, { start, end, expand: "after" }, name);
  for (const run of runs)
    for (const name of Object.keys(run.marks))
      if (run.marks[name] !== undefined && run.marks[name] !== null)
        A.mark(
          doc,
          path,
          { start: run.at, end: run.at + run.length, expand: markExpand(name) },
          name,
          run.marks[name],
        );
  stampSpans(doc, spans);
  reads.wrote(id);

  const after = readBlock(id, doc, reads);
  const keptBefore = before.ids.slice(0, first.index);
  const keptAfter = before.ids.slice(last.index + 1);
  const keptIds = new Set([...keptBefore, ...keptAfter]);
  const fresh = after.ids.slice(first.index, first.index + added);
  const kept =
    after.ids.length === before.ids.length - removed + added &&
    keptBefore.every((nodeId, i) => after.ids[i] === nodeId) &&
    keptAfter.every((nodeId, i) => after.ids[first.index + added + i] === nodeId) &&
    fresh.every((nodeId) => nodeId !== null && !keptIds.has(nodeId));
  if (!kept) {
    const firstKind = readKind(expected.nodes[0]);
    const lastKind = readKind(expected.nodes.at(-1));
    const prev = first.index > 0 ? before.tree.nodes[first.index - 1] : null;
    const next = before.tree.nodes[last.index + 1];
    const joined =
      prev && LISTS.has(firstKind) && firstKind === readKind(prev)
        ? `the new ${firstKind} and the ${firstKind} before it`
        : next && LISTS.has(lastKind) && lastKind === readKind(next)
          ? `the new ${lastKind} and the ${lastKind} after it`
          : "a new node and its neighbour";
    throw Object.assign(
      Error(
        `replace_nodes would join ${joined} into one. Include the adjacent list in the replaced range, or separate them with another kind of node such as a paragraph.`,
      ),
      { status: 400, code: "nodes_would_join", editField: "node_id" },
    );
  }
  const same = expected.nodes.every(
    (node, i) =>
      canonical(readFingerprint(node, expected.metadata)) ===
      canonical(readFingerprint(after.tree.nodes[first.index + i], after.tree.metadata)),
  );
  if (!same)
    throw Object.assign(
      Error(`replace_nodes could not write ${article(readKind(expected.nodes[0]))} here as given.`),
      { status: 400, code: "nodes_would_join", editField: "node_id" },
    );

  // The rest of the run goes after the new nodes are checked in place. A
  // segment that opens a block has no node before it, so nothing joins.
  for (const segment of rest) {
    A.splice(doc, textPath(segment.key), segment.start, segment.end - segment.start);
    if (!doc.blocks[segment.key].richText.length) retireEmptied(doc, segment.key, true);
    reads.wrote(segment.key);
    touched?.push(segment.key);
  }

  trace?.push({ type: "text", block_id: id, start, end });
  return withMarkdownWarnings(
    {
      op: "replace_nodes",
      node_id: op.node_id,
      ...(op.through_node_id !== undefined && { through_node_id: op.through_node_id }),
      nodes: fresh,
    },
    op.markdown,
  );
}
