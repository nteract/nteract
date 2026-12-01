// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { NotebookHandle } from "../../wasm/runtimed-wasm/runtimed_wasm.js";
import {
  setNotebookHandle,
  useCondaDeps,
  useDenoFlexibleNpmImports,
  usePixiDeps,
  useUvDependencies,
} from "../notebook-metadata";

function installSnapshot(snapshot: unknown) {
  const handle = {
    get_metadata_fingerprint: () => JSON.stringify(snapshot),
    get_metadata_snapshot: () => snapshot,
  };
  setNotebookHandle(handle as unknown as NotebookHandle);
}

function Probe() {
  const result = {
    uv: useUvDependencies(),
    conda: useCondaDeps(),
    pixi: usePixiDeps(),
    deno: useDenoFlexibleNpmImports(),
  };
  return <pre data-testid="result">{JSON.stringify(result)}</pre>;
}

function readHooks() {
  const { getByTestId } = render(<Probe />);
  return JSON.parse(getByTestId("result").textContent ?? "null");
}

describe("notebook metadata dependency hooks", () => {
  afterEach(() => {
    cleanup();
    setNotebookHandle(null);
  });

  it("read typed sections", () => {
    installSnapshot({
      runt: {
        schema_version: "1",
        uv: { dependencies: ["pandas"], "requires-python": ">=3.10" },
        conda: { dependencies: ["numpy"], channels: ["conda-forge"], python: null },
        deno: { permissions: [], flexible_npm_imports: false },
      },
    });

    expect(readHooks()).toEqual({
      uv: { dependencies: ["pandas"], requiresPython: ">=3.10", prerelease: null },
      conda: { dependencies: ["numpy"], channels: ["conda-forge"], python: null },
      pixi: null,
      deno: false,
    });
  });

  it("read a section with a known field of the wrong type as absent", () => {
    installSnapshot({
      runt: {
        schema_version: "1",
        uv: { dependencies: ["evil"], "requires-python": 5 },
        conda: { dependencies: ["numpy"], channels: "conda-forge" },
        pixi: { dependencies: null, channels: [] },
        deno: { permissions: [], flexible_npm_imports: "yes" },
      },
    });

    expect(readHooks()).toEqual({ uv: null, conda: null, pixi: null, deno: null });
  });
});
