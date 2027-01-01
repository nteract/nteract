// Sift's WASM in the Worker, as `#sift-wasm` resolves under the workerd
// condition. The build bundles the binary as a compiled module beside
// index.js (scripts/worker-modules.mjs). Node resolves sift-wasm.node.ts.
import siftModule from "@nteract/sift/sift.wasm";
import { initSync, parquet_footer_length, parquet_footer_summary } from "@nteract/sift/wasm";

initSync({ module: siftModule });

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
