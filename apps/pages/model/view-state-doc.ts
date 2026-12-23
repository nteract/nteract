/**
 * Automerge document module helpers for `pages.state` (format 1).
 * Host-authored via `admitTrusted`; browsers sync read-only.
 */
import * as A from "@automerge/automerge/slim";
import { VIEW_STATE_FORMAT, type PreparedStateMutation } from "../shared/view-state.ts";

export * from "../shared/view-state.ts";

export interface ViewStateDoc {
  format: number;
  /** Counts the mutations this document holds, so an HTTP answer can be ordered
   * against a synced copy. Only the host writes it. */
  seq: number;
  values: Record<string, A.ImmutableString | string>;
}

function genesisActor(uuid: string): string {
  const hex = String(uuid).replaceAll("-", "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) throw Error("Invalid state document id");
  return hex;
}

/** Deterministic genesis for `pages.state`: pure function of the derived UUID. */
export function stateGenesis(uuid: string): A.Doc<ViewStateDoc> {
  return A.change(
    A.init({ actor: genesisActor(uuid) }) as A.Doc<ViewStateDoc>,
    { time: 0, message: "state document" },
    (doc) => {
      doc.format = VIEW_STATE_FORMAT;
      doc.seq = 0;
      doc.values = {};
    },
  );
}

/** Apply a prepared state mutation onto a mutable Automerge `ViewStateDoc` and
 * advance `seq`. A mutation with nothing to write leaves the document as it is. */
export function applyPreparedStateMutation(
  doc: ViewStateDoc,
  prepared: Pick<PreparedStateMutation, "sets" | "deletes">,
): void {
  const sets = Object.entries(prepared.sets);
  if (sets.length === 0 && prepared.deletes.length === 0) return;
  if (!doc.values) doc.values = {};
  for (const key of prepared.deletes) delete doc.values[key];
  for (const [key, encoded] of sets) doc.values[key] = new A.ImmutableString(encoded);
  doc.seq = (doc.seq ?? 0) + 1;
}
