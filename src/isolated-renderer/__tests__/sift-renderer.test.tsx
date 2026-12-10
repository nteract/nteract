import { render, screen } from "@testing-library/react";
import type { ComponentType } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import type {
  RendererHostContext,
  RendererInstallContext,
  RendererProps,
} from "@/lib/renderer-registry";
import { install } from "../sift-renderer";

const siftMocks = vi.hoisted(() => ({
  setWasmUrl: vi.fn(),
}));

vi.mock("@nteract/sift", () => ({
  setWasmUrl: siftMocks.setWasmUrl,
  SiftFocusStatus: () => null,
  SiftTable: ({ source }: { source: unknown }) => (
    <div data-testid="sift-table" data-source={JSON.stringify(source)} />
  ),
}));

describe("Sift renderer plugin", () => {
  it.each([
    "data:application/vnd.apache.arrow.stream;base64,/////w==",
    "blob:null/6b85da0f-e0ac-4a82-87a5-a7f0379e62ea",
  ])("retries opaque table configuration when context arrives late: %s", async (tableUrl) => {
    vi.resetModules();
    const { install: installFresh } = await import("../sift-renderer");
    let hostContext: RendererHostContext | undefined;
    let Renderer!: ComponentType<RendererProps>;
    const listeners = new Set<Parameters<RendererInstallContext["subscribeHostContext"]>[0]>();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    siftMocks.setWasmUrl.mockClear();
    try {
      installFresh({
        register: (_mimeTypes, component) => {
          Renderer = component;
        },
        registerPattern: vi.fn(),
        getHostContext: () => hostContext,
        subscribeHostContext: (listener) => {
          listeners.add(listener);
          return () => {
            listeners.delete(listener);
          };
        },
      });
      render(<Renderer data={tableUrl} mimeType="application/vnd.apache.arrow.stream" />);
      expect(warn).toHaveBeenCalledWith(
        "[sift-renderer] configureWasm failed, using defaults:",
        expect.objectContaining({ name: "TypeError" }),
      );
      expect(siftMocks.setWasmUrl).not.toHaveBeenCalled();
      hostContext = {
        nteract: {
          rendererAssetsBaseUrl: "https://outputs.example/renderer-assets/",
          siftWasmAssetName: "sift_wasm.0123456789abcdef.wasm",
        },
      };
      warn.mockClear();
      for (const listener of listeners) listener(hostContext);
      expect(siftMocks.setWasmUrl).toHaveBeenCalledWith(
        "https://outputs.example/renderer-assets/sift_wasm.0123456789abcdef.wasm",
        "https://outputs.example/renderer-assets/sift_wasm.wasm?v=dev",
      );
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("reconfigures WASM when a renderer asset base arrives after first render", () => {
    let hostContext: RendererHostContext | undefined;
    const hostContextListeners = new Set<
      Parameters<RendererInstallContext["subscribeHostContext"]>[0]
    >();
    let Renderer: ComponentType<RendererProps> | undefined;

    install({
      register: (_mimeTypes, component) => {
        Renderer = component;
      },
      registerPattern: vi.fn(),
      getHostContext: () => hostContext,
      subscribeHostContext: (listener) => {
        hostContextListeners.add(listener);
        return () => hostContextListeners.delete(listener);
      },
    });

    expect(Renderer).toBeDefined();
    render(
      <Renderer
        data="https://notebooks.example/api/n/demo/blobs/sha256-abc"
        mimeType="application/vnd.apache.parquet"
      />,
    );

    // Stable names carry no hashed fallback URL.
    expect(siftMocks.setWasmUrl).toHaveBeenLastCalledWith(
      "https://notebooks.example/plugins/sift_wasm.wasm?v=dev",
      undefined,
    );

    hostContext = {
      nteract: {
        rendererAssetsBaseUrl: "https://outputs.example/renderer-assets/",
      },
    };
    for (const listener of hostContextListeners) {
      listener(hostContext);
    }

    expect(siftMocks.setWasmUrl).toHaveBeenLastCalledWith(
      "https://outputs.example/renderer-assets/sift_wasm.wasm?v=dev",
      undefined,
    );
  });

  it("threads the stable fallback URL alongside a hashed manifest name", () => {
    let Renderer: ComponentType<RendererProps> | undefined;

    install({
      register: (_mimeTypes, component) => {
        Renderer = component;
      },
      registerPattern: vi.fn(),
      getHostContext: () => ({
        nteract: {
          rendererAssetsBaseUrl: "https://outputs.example/renderer-assets/",
          siftWasmAssetName: "sift_wasm.0123456789abcdef.wasm",
        },
      }),
      subscribeHostContext: () => () => {},
    });

    expect(Renderer).toBeDefined();
    render(
      <Renderer
        data="https://notebooks.example/api/n/demo/blobs/sha256-abc"
        mimeType="application/vnd.apache.parquet"
      />,
    );

    expect(siftMocks.setWasmUrl).toHaveBeenLastCalledWith(
      "https://outputs.example/renderer-assets/sift_wasm.0123456789abcdef.wasm",
      "https://outputs.example/renderer-assets/sift_wasm.wasm?v=dev",
    );
  });

  it("uses host sidecars while passing authenticated Arrow data URLs to Sift", () => {
    let Renderer: ComponentType<RendererProps> | undefined;
    const tableUrl = "data:application/vnd.apache.arrow.stream;base64,/////w==";
    siftMocks.setWasmUrl.mockClear();

    install({
      register: (_mimeTypes, component) => {
        Renderer = component;
      },
      registerPattern: vi.fn(),
      getHostContext: () => ({
        nteract: {
          rendererAssetsBaseUrl: "https://authenticated-outputs.example/renderer-assets/",
          siftWasmAssetName: "sift_wasm.0123456789abcdef.wasm",
        },
      }),
      subscribeHostContext: () => () => {},
    });

    expect(Renderer).toBeDefined();
    render(<Renderer data={tableUrl} mimeType="application/vnd.apache.arrow.stream" />);

    expect(siftMocks.setWasmUrl).toHaveBeenLastCalledWith(
      "https://authenticated-outputs.example/renderer-assets/sift_wasm.0123456789abcdef.wasm",
      "https://authenticated-outputs.example/renderer-assets/sift_wasm.wasm?v=dev",
    );
    expect(JSON.parse(screen.getByTestId("sift-table").dataset.source ?? "null")).toEqual({
      kind: "url",
      url: tableUrl,
    });
  });

  it("fits the table inside the iframe max height from host context", () => {
    let Renderer: ComponentType<RendererProps> | undefined;

    install({
      register: (_mimeTypes, component) => {
        Renderer = component;
      },
      registerPattern: vi.fn(),
      getHostContext: () => ({
        containerDimensions: {
          maxHeight: 400,
        },
      }),
      subscribeHostContext: () => () => undefined,
    });

    expect(Renderer).toBeDefined();
    render(
      <Renderer
        data="https://notebooks.example/api/n/demo/blobs/sha256-host-height"
        mimeType="application/vnd.apache.parquet"
      />,
    );

    expect(screen.getByTestId("sift-table").parentElement).toHaveStyle({ height: "398px" });
  });

  it("subtracts earlier iframe outputs from the table max height", () => {
    let Renderer: ComponentType<RendererProps> | undefined;
    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
      if (this.id === "root") {
        return { ...originalGetBoundingClientRect.call(this), top: 0, bottom: 400 };
      }
      if (this instanceof HTMLElement && this.dataset.slot === "sift-output") {
        return { ...originalGetBoundingClientRect.call(this), top: 80, bottom: 400 };
      }
      return originalGetBoundingClientRect.call(this);
    };

    try {
      install({
        register: (_mimeTypes, component) => {
          Renderer = component;
        },
        registerPattern: vi.fn(),
        getHostContext: () => ({
          containerDimensions: {
            maxHeight: 400,
          },
        }),
        subscribeHostContext: () => () => undefined,
      });

      expect(Renderer).toBeDefined();
      render(
        <div id="root">
          <div style={{ height: 80 }}>stream text</div>
          <Renderer
            data="https://notebooks.example/api/n/demo/blobs/sha256-host-offset"
            mimeType="application/vnd.apache.parquet"
          />
        </div>,
      );

      expect(screen.getByTestId("sift-table").parentElement).toHaveStyle({ height: "318px" });
    } finally {
      HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
    }
  });

  it("passes capped-sample summary metadata through to Sift", () => {
    let Renderer: ComponentType<RendererProps> | undefined;
    install({
      register: (_mimeTypes, component) => {
        Renderer = component;
      },
      registerPattern: vi.fn(),
      getHostContext: () => undefined,
      subscribeHostContext: () => () => undefined,
    });

    expect(Renderer).toBeDefined();
    render(
      <Renderer
        data={{
          chunks: [{ url: "https://notebooks.example/blobs/capped-head", row_count: 50_000 }],
          complete: true,
          summary: {
            total_rows: 100_000,
            included_rows: 50_000,
            sampled: true,
            sample_strategy: "head",
          },
        }}
        mimeType="application/vnd.nteract.arrow-stream-manifest+json"
      />,
    );

    expect(JSON.parse(screen.getByTestId("sift-table").dataset.source ?? "null")).toMatchObject({
      kind: "arrow-stream-manifest",
      manifest: {
        complete: true,
        summary: {
          total_rows: 100_000,
          included_rows: 50_000,
          sampled: true,
          sample_strategy: "head",
        },
      },
    });
  });
});
