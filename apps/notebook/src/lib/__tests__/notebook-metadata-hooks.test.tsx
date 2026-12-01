// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { NotebookHandle } from "../../wasm/runtimed-wasm/runtimed_wasm.js";
import {
  setNotebookHandle,
  useCondaDeps,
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
  const result = { uv: useUvDependencies(), conda: useCondaDeps(), pixi: usePixiDeps() };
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
        conda: { dependencies: ["numpy"], channels: ["conda-forge"] },
      },
    });

    expect(readHooks()).toEqual({
      uv: { dependencies: ["pandas"], requiresPython: ">=3.10", prerelease: null },
      conda: { dependencies: ["numpy"], channels: ["conda-forge"], python: null },
      pixi: null,
    });
  });

  it("read a raw section without string lists as absent", () => {
    installSnapshot({
      runt: {
        schema_version: "1",
        uv: { dependencies: "pandas" },
        conda: { dependencies: ["numpy"], channels: "conda-forge" },
        pixi: { dependencies: [1], channels: [] },
      },
    });

    expect(readHooks()).toEqual({ uv: null, conda: null, pixi: null });
  });
});
