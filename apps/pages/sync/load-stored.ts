import * as A from "@automerge/automerge";
import { concat } from "./doc-store.ts";

/**
 * Readies a document for a change that touches much of it. Called with it
 * before one is applied; it must leave the document's content and heads alone.
 */
export type ReadyForChanges = (doc: A.Doc<unknown>) => void;

/** Incoming bytes worth readying a document for. */
export const LARGE_CHANGE_BYTES = 4096;

/** The document a store holds: its snapshot, then the chunks written since.
 * `ready` runs on what is loaded first. */
export function loadStored<T>(
  stored: { snapshot: Uint8Array | null; chunks: readonly Uint8Array[] },
  ready?: ReadyForChanges,
): A.Doc<T> {
  const { snapshot, chunks } = stored;
  if (!ready) return A.load<T>(concat(snapshot ? [snapshot, ...chunks] : [...chunks]));
  const doc = A.load<T>(snapshot ?? concat([...chunks]));
  ready(doc);
  return snapshot && chunks.length ? A.loadIncremental(doc, concat([...chunks])) : doc;
}
