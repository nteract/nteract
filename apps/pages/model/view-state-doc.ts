/**
 * Automerge document module helpers for `pages.state` (format 1).
 * Host-authored via `admitTrusted`; browsers sync read-only.
 */
import * as A from "@automerge/automerge/slim";
import { VIEW_STATE_FORMAT, type PreparedStateMutation } from "../shared/view-state.ts";

export * from "../shared/view-state.ts";

export interface ViewStateDoc {
  format: number;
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
      doc.values = {};
    },
  );
}

/** Apply a prepared state mutation onto a mutable Automerge `ViewStateDoc`. */
export function applyPreparedStateMutation(
  doc: ViewStateDoc,
  prepared: Pick<PreparedStateMutation, "sets" | "deletes">,
): void {
  if (!doc.values) doc.values = {};
  for (const key of prepared.deletes) delete doc.values[key];
  for (const [key, encoded] of Object.entries(prepared.sets)) {
    doc.values[key] = new A.ImmutableString(encoded);
  }
}
