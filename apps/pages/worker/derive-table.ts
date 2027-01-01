// Computes derived sources (model/derived-source.ts) from one Parquet input.
// Sift does the work (crates/nteract-predicate/src/derive.rs); this loads the
// input, sets the limits, and turns a refusal into the problem its source
// reports. Synchronous, so the allocation cap it sets on the shared Sift
// instance covers this work alone.
import {
  MAX_DERIVED_ROWS,
  type DeriveDefinition,
  type DeriveProblem,
  type DeriveProblemCode,
} from "../model/derived-source.ts";
import { DATASET_MAX_BYTES } from "../shared/dataset-assets.ts";
import { markSiftTrapped, siftTrapped } from "./sift-health.ts";

type Sift = Pick<
  typeof import("#sift-wasm"),
  "allocated_bytes" | "set_allocation_cap" | "load_parquet_bounded" | "derive_parquet" | "free"
>;

// The Page host shares 128 MB with everything else in its isolate, and WASM
// memory never shrinks. An allocation past the cap aborts Sift for the whole
// isolate, so the limits below keep a result well inside it: 16 MiB of input
// decoded, 8 MiB of repeated text, and a file's pages.
const MAX_ALLOCATION = 48 * 1024 * 1024;
const MAX_DECODED = 16 * 1024 * 1024;
const MAX_TEXT = 8 * 1024 * 1024;
const MAX_COLUMNS = 256;
/** The most cells a grouped result holds. */
export const MAX_GROUPED_CELLS = 1_000_000;

export type DerivedResult = { bytes: Uint8Array } | { problem: DeriveProblem };

const problem = (code: DeriveProblemCode, message: string): DerivedResult => ({
  problem: { code, message: message.slice(0, 500) },
});
const REFUSALS: readonly DeriveProblemCode[] = [
  "missing_column",
  "type_mismatch",
  "result_too_large",
];

/**
 * Each of `definitions` over the Parquet file `input`, in order: the result
 * as Parquet bytes, or the problem that stopped it. One definition's problem
 * leaves the others' results alone. The same input and definition give the
 * same bytes.
 */
export function deriveTables(
  sift: Sift,
  input: Uint8Array,
  definitions: readonly DeriveDefinition[],
): DerivedResult[] {
  const unavailable = () =>
    definitions.map(() =>
      problem(
        "unreadable_input",
        "The Page host couldn't compute this source. Set its input again to retry.",
      ),
    );
  if (siftTrapped(sift)) return unavailable();
  let handle: number | undefined;
  try {
    sift.set_allocation_cap(sift.allocated_bytes() + MAX_ALLOCATION);
    try {
      handle = sift.load_parquet_bounded(input, MAX_DERIVED_ROWS, MAX_COLUMNS, MAX_DECODED);
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) throw error;
      const why = String(error instanceof Error ? error.message : error).slice(0, 200);
      const result = /limit|exceed|memory|too (many|large)/i.test(why)
        ? problem("input_too_large", `The input is too large to compute from: ${why}`)
        : problem("unreadable_input", `The input can't be read as Parquet: ${why}`);
      return definitions.map(() => result);
    }
    const table = handle;
    return definitions.map((definition) => deriveOne(sift, table, definition));
  } catch (error) {
    if (!(error instanceof WebAssembly.RuntimeError)) throw error;
    markSiftTrapped(sift);
    return unavailable();
  } finally {
    if (!siftTrapped(sift)) {
      if (handle !== undefined) sift.free(handle);
      sift.set_allocation_cap(0);
    }
  }
}

function deriveOne(
  sift: Sift,
  table: number,
  { from: _from, ...steps }: DeriveDefinition,
): DerivedResult {
  try {
    return {
      bytes: sift.derive_parquet(
        table,
        JSON.stringify(steps),
        MAX_DERIVED_ROWS,
        MAX_GROUPED_CELLS,
        MAX_TEXT,
        DATASET_MAX_BYTES,
      ),
    };
  } catch (error) {
    if (!(error instanceof Error) || error instanceof WebAssembly.RuntimeError) throw error;
    const code = REFUSALS.find((refusal) => refusal === (error as { code?: unknown }).code);
    // Sift names its other refusals `internal` and `invalid_definition`;
    // checkDerive passes no definition that gives the second.
    if (!code) console.error("Sift couldn't compute a derived source", error);
    return code
      ? problem(code, error.message)
      : problem("unreadable_input", "The Page host couldn't compute this source.");
  }
}
