import { markerType } from "./node-registry.ts";
import * as A from "@automerge/automerge/slim";
import { textPath } from "./richtext-format.ts";
import { readKind, readDescendants } from "./native-read.ts";

export type ImageIdEntry = { id: A.Cursor; at: number; index: number };

/**
 * Each live image embed in block `blockId`: `{ id, at, index }`, its id
 * (the cursor on its embed character), offset and span index. Ids come from
 * the live embeds, never from resolving a cursor: Automerge slides a deleted
 * cursor to a surviving neighbour.
 */
export function imageIds(doc: A.Doc<unknown>, blockId: string): ImageIdEntry[] {
  const path = textPath(blockId);
  return spanImageIds(doc, path, A.spans(doc, path));
}

/**
 * imageIds for the text at `path`, from `spans` the caller already read
 * from it.
 */
export function spanImageIds(
  doc: A.Doc<unknown>,
  path: A.Prop[],
  spans: readonly A.Span[],
): ImageIdEntry[] {
  const result: ImageIdEntry[] = [];
  let at = 0;
  for (const [index, span] of spans.entries()) {
    if (span.type === "block" && markerType(span.value) === "image" && span.value.isEmbed)
      result.push({ id: A.getCursor(doc, path, at), at, index });
    at += span.type === "text" ? span.value.length : 1;
  }
  return result;
}

export function readableImageIds<T>(
  doc: A.Doc<unknown>,
  blockId: string,
  tree: { nodes: readonly T[]; source: { get(node: T): number | null | undefined } },
  spans?: readonly A.Span[],
): Map<T, A.Cursor> {
  const result: Map<T, A.Cursor> = new Map();

  const nodes: T[] = [];
  for (const root of tree.nodes) {
    if (readKind(root) === "image") nodes.push(root);
    readDescendants(root, (node: T) => {
      if (readKind(node) === "image") nodes.push(node);
    });
  }
  if (!nodes.length) return result;
  const ids = spans ? spanImageIds(doc, textPath(blockId), spans) : imageIds(doc, blockId);
  // Unknown-node projections can change the tree. Never guess an identity.
  if (nodes.length !== ids.length) return result;
  const byOffset = new Map(ids.map((entry) => [entry.at, entry.id]));
  for (const node of nodes) {
    const offset = tree.source.get(node);
    const id = offset == null ? undefined : byOffset.get(offset);
    if (!id) return new Map();
    result.set(node, id);
  }
  return result;
}
