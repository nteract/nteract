import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tableFromArrays, tableFromIPC, tableToIPC } from "apache-arrow";
import { beforeAll, describe, expect, it } from "vite-plus/test";

const wasmPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../crates/sift-wasm/pkg/sift_wasm_bg.wasm",
);

type Wasm = {
  default(options: { module_or_path: Uint8Array }): Promise<unknown>;
  load_ipc(bytes: Uint8Array): number;
  free(handle: number): void;
  parquet_to_ipc_bounded(
    bytes: Uint8Array,
    rows: number,
    columns: number,
    decoded: number,
  ): Uint8Array;
  derive_parquet(
    handle: number,
    definition: string,
    maxRows: number,
    maxCells: number,
    maxTextBytes: number,
    maxBytes: number,
  ): Uint8Array;
};

// The rules live in crates/nteract-predicate/src/derive. This covers what only
// the WASM boundary can: JSON in, Parquet out, and a coded Error for a refusal.
describe.skipIf(!existsSync(wasmPath))("derive_parquet with real WASM", () => {
  let wasm: Wasm;
  let handle: number;
  const derive = (definition: object, cells = 100) =>
    wasm.derive_parquet(handle, JSON.stringify(definition), 100, cells, 1000, 10_000);

  beforeAll(async () => {
    wasm = (await import("sift-wasm/sift_wasm.js")) as unknown as Wasm;
    await wasm.default({ module_or_path: readFileSync(wasmPath) });
    const table = tableFromArrays({ model: ["Sol", "Luna", "Sol"], cost: [1.5, 4, 2.5] });
    handle = wasm.load_ipc(tableToIPC(table, "stream"));
    return () => wasm.free(handle);
  });

  it("computes a new Parquet file from a stored table", () => {
    const parquet = derive({
      group_by: ["model"],
      aggregate: [{ fn: "mean", column: "cost", as: "cost" }],
    });
    const result = tableFromIPC(wasm.parquet_to_ipc_bounded(parquet, 10, 10, 10_000));
    expect(result.toArray().map((row) => row.toJSON())).toEqual([
      { model: "Sol", cost: 2 },
      { model: "Luna", cost: 4 },
    ]);
  });

  it.each([
    ["missing_column", { select: ["price"] }, "There is no price column. It has model, cost."],
    ["type_mismatch", { aggregate: [{ fn: "sum", column: "model", as: "n" }] }, "holds text"],
    ["invalid_definition", { sql: "select 1" }, "unknown field `sql`"],
    ["result_too_large", { aggregate: [{ fn: "count", as: "n" }] }, "over 100 rows or 0 cells"],
  ])("throws an Error with code %s", (code, definition, message) => {
    let thrown: unknown;
    try {
      derive(definition, code === "result_too_large" ? 0 : 100);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).toMatchObject({ code, message: expect.stringContaining(message) });
  });
});
