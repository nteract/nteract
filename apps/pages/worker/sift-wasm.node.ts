// Sift's WASM under Node, for tests and scripts, as `#sift-wasm` resolves
// without the workerd condition. It compiles the same published binary the
// Worker bundles (sift-wasm.workerd.ts).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { initSync, parquet_footer_length, parquet_footer_summary } from "@nteract/sift/wasm";

const binary = readFileSync(fileURLToPath(import.meta.resolve("@nteract/sift/sift.wasm")));
initSync({ module: new WebAssembly.Module(binary) });

export { parquet_footer_length, parquet_footer_summary };
export {
  derive_parquet,
  parquet_open,
  parquet_close,
  parquet_create_store,
  parquet_file_info,
  parquet_row_group_ranges,
  parquet_append_row_group,
  parquet_to_ipc_bounded,
  write_parquet_from_sqlite,
  get_viewport,
  load_parquet_bounded,
  free,
  allocated_bytes,
  set_allocation_cap,
} from "@nteract/sift/wasm";
