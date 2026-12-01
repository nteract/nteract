// @ts-check
import { markerType } from "./node-registry.mjs";
import * as A from "@automerge/automerge/slim";
import { textPath } from "./richtext-format.mjs";
import { readKind, readDescendants } from "./native-read.mjs";

/** @typedef {{ id: A.Cursor; at: number; index: number }} ImageIdEntry */

/** Each live image embed in block `blockId`: `{ id, at, index }`, its id
 * (the cursor on its embed character), offset and span index. Ids come from
 * the live embeds, never from resolving a cursor: Automerge slides a deleted
 * cursor to a surviving neighbour.
 * @param {A.Doc<unknown>} doc
 * @param {string} blockId
 * @returns {ImageIdEntry[]}
 */
export function imageIds(doc, blockId) {
  const path = textPath(blockId);
  return spanImageIds(doc, path, A.spans(doc, path));
}

/** imageIds for the text at `path`, from `spans` the caller already read
 * from it.
 * @param {A.Doc<unknown>} doc
 * @param {A.Prop[]} path
 * @param {readonly A.Span[]} spans
 * @returns {ImageIdEntry[]}
 */
export function spanImageIds(doc, path, spans) {
  /** @type {ImageIdEntry[]} */
  const result = [];
  let at = 0;
  for (const [index, span] of spans.entries()) {
    if (span.type === "block" && markerType(span.value) === "image" && span.value.isEmbed)
      result.push({ id: A.getCursor(doc, path, at), at, index });
    at += span.type === "text" ? span.value.length : 1;
  }
  return result;
}

/**
 * @template T
 * @param {A.Doc<unknown>} doc
 * @param {string} blockId
 * @param {{ nodes: readonly T[]; source: { get(node: T): number | undefined } }} tree
 * @returns {Map<T, A.Cursor>}
 */
export function readableImageIds(doc, blockId, tree) {
  /** @type {Map<T, A.Cursor>} */
  const result = new Map();
  /** @type {T[]} */
  const nodes = [];
  for (const root of tree.nodes) {
    if (readKind(root) === "image") nodes.push(root);
    readDescendants(root, (/** @type {T} */ node) => {
      if (readKind(node) === "image") nodes.push(node);
    });
  }
  const ids = imageIds(doc, blockId);
  // Unknown-node projections can change the tree. Never guess an identity.
  if (nodes.length !== ids.length) return result;
  const byOffset = new Map(ids.map((entry) => [entry.at, entry.id]));
  for (const node of nodes) {
    const offset = tree.source.get(node);
    const id = offset === undefined ? undefined : byOffset.get(offset);
    if (!id) return new Map();
    result.set(node, id);
  }
  return result;
}
