import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { NotebookHandle } from "../../wasm/runtimed-wasm/runtimed_wasm.js";
import { setDenoFlexibleNpmImports, setNotebookHandle } from "../notebook-metadata";

function installSnapshot(snapshot: unknown) {
  const written: unknown[] = [];
  const handle = {
    get_metadata_fingerprint: () => JSON.stringify(snapshot),
    get_metadata_snapshot: () => snapshot,
    set_metadata_snapshot_value: vi.fn((value: unknown) => {
      written.push(value);
    }),
    flush_local_changes: () => undefined,
  };
  setNotebookHandle(handle as unknown as NotebookHandle);
  return written;
}

describe("setDenoFlexibleNpmImports", () => {
  afterEach(() => {
    setNotebookHandle(null);
  });

  it("creates the runt section on a notebook whose snapshot omits it", async () => {
    // The Rust snapshot skips `runt` when it is empty, so a vanilla Jupyter
    // notebook arrives with only kernelspec and language_info.
    const written = installSnapshot({ kernelspec: { name: "python3", display_name: "Python 3" } });

    await expect(setDenoFlexibleNpmImports(true)).resolves.toBe(true);

    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      kernelspec: { name: "python3" },
      runt: { deno: { permissions: [], flexible_npm_imports: true } },
    });
  });

  it("keeps the existing deno fields when the runt section is present", async () => {
    const written = installSnapshot({
      runt: {
        schema_version: "1",
        deno: { permissions: ["--allow-net"], flexible_npm_imports: true },
      },
    });

    await expect(setDenoFlexibleNpmImports(false)).resolves.toBe(true);

    expect(written[0]).toMatchObject({
      runt: { deno: { permissions: ["--allow-net"], flexible_npm_imports: false } },
    });
  });
});
