/**
 * Automerge document module helpers for `pages.state` (format 1).
 * Shared across editors over PlainSync (`STATE_MODULE`) and MCP `set_view_state`.
 */
import * as A from "@automerge/automerge/slim";
import {
  VIEW_STATE_FORMAT,
  type PreparedStateMutation,
  type ViewStateDocShape,
} from "../shared/view-state.ts";

export * from "../shared/view-state.ts";

export interface ViewStateDoc {
  format: number;
  /** Genesis-only legacy field kept at 0 so the fixed genesis hash stays unchanged.
   * Use `stateSeq(doc)` to observe the monotonic mutation count across peers. */
  seq: number;
  values: Record<string, A.ImmutableString | string>;
}

/** Monotonic state sequence number for `read_page(projection: "annotated")`.
 * For Automerge `pages.state` documents, counts committed changes past the
 * fixed genesis so concurrent browser and host writes advance monotonically
 * without LWW conflicts on a shared `seq` scalar. Plain-object test fixtures
 * fall back to `doc.seq`. */
export function stateSeq(doc: ViewStateDocShape | null | undefined): number {
  if (!doc) return 0;
  if (A.isAutomerge(doc)) return Math.max(0, A.stats(doc).numChanges - 1);
  return typeof doc.seq === "number" ? doc.seq : 0;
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

/** Apply a prepared state mutation onto a mutable Automerge `ViewStateDoc`.
 * Only modifies `doc.values` so browser changes never emit `_root` operations.
 * A mutation with nothing to write leaves the document as it is. */
export function applyPreparedStateMutation(
  doc: ViewStateDoc,
  prepared: Pick<PreparedStateMutation, "sets" | "deletes">,
): void {
  const sets = Object.entries(prepared.sets);
  if (sets.length === 0 && prepared.deletes.length === 0) return;
  const values = doc.values;
  for (const key of prepared.deletes) delete values[key];
  for (const [key, encoded] of sets) values[key] = new A.ImmutableString(encoded);
}
