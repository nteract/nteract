import { describe, expect, it, vi } from "vite-plus/test";
import { mount, render as renderMermaid } from "pele";
import { mountMermaid, sanitizeMermaidSvg } from "@nteract/mermaid-renderer";

vi.mock("pele", async (importOriginal) => {
  const pele = await importOriginal<typeof import("pele")>();
  return { ...pele, mount: vi.fn(pele.mount) };
});

describe("Mermaid SVG admission", () => {
  it("removes active markup, external resources, and page-level CSS", () => {
    const result = sanitizeMermaidSvg(`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">
      <script>alert(1)</script><style>body{display:none}</style>
      <foreignObject><iframe src="https://example.com"></iframe></foreignObject>
      <a href="javascript:alert(1)"><text>link label</text></a>
      <image href="https://example.com/image"/><use href="https://example.com/icon#x"/>
      <rect style="position:fixed;fill:#123456;stroke:url(https://example.com/paint);opacity:0.5" onmouseover="alert(1)"/>
      <path fill="url(https://example.com/paint)"/>
      <animate attributeName="href" values="javascript:alert(1)"/>
    </svg>`);
    expect(
      result.querySelector("script, style, foreignObject, iframe, a, image, use, animate"),
    ).toBeNull();
    expect(result.querySelector("[onload], [onmouseover], [href]")).toBeNull();
    expect(result.querySelector("rect")?.getAttribute("style")).toContain("fill: #123456");
    expect(result.querySelector("rect")?.getAttribute("style")).not.toMatch(/position|url/);
    expect(result.querySelector("path")?.hasAttribute("fill")).toBe(false);
  });

  it("preserves Pele geometry, theme variables, accessible titles, and class styling", () => {
    // jsdom has no canvas; Pele falls back to its built-in text metrics.
    const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    try {
      const { svg } = renderMermaid(
        "flowchart LR\naccTitle: Notebook flow\nA[Start] --> B[Done]\nclassDef highlight fill:#dbeafe,stroke:#2563eb\nclass B highlight",
      );
      const result = sanitizeMermaidSvg(svg);
      expect(result.querySelector("svg")?.getAttribute("viewBox")).toBeTruthy();
      expect(result.querySelector("svg")?.getAttribute("style")).toContain("--_fg");
      expect(result.querySelector("title")?.textContent).toBe("Notebook flow");
      expect(result.querySelectorAll("path").length).toBeGreaterThan(0);
      expect(result.querySelector(".highlight rect")?.getAttribute("style")).toContain("#dbeafe");
    } finally {
      context.mockRestore();
    }
  });

  it("fills only issued slots with independent copies of locally typeset math", () => {
    const element = document.createElement("div");
    const typeset = vi.fn((source: string) => {
      if (source === "unknown") return null;
      const math = document.createElementNS("http://www.w3.org/1998/Math/MathML", "math");
      math.textContent = source;
      return { math, width: 24, height: 16 };
    });
    const diagram = mountMermaid(element, "", "equations", { typeset });
    try {
      const options = vi.mocked(mount).mock.lastCall?.[2];
      if (!options || typeof options.math !== "function" || !options.sanitize)
        throw new Error("Expected Pele math and admission callbacks");
      const first = options.math("x", 16);
      expect(options.math("x", 16)).toEqual(first);
      expect(typeset).toHaveBeenCalledTimes(1);
      expect(options.math("unknown", 16)).toBeNull();
      const fragment = options.sanitize(`<svg>${first?.svg}${first?.svg}<svg id="unknown"/>
        <foreignObject><p>outside label</p></foreignObject></svg>`) as DocumentFragment;
      const maths = fragment.querySelectorAll("foreignObject math");
      expect(maths).toHaveLength(2);
      expect(maths[0]).not.toBe(maths[1]);
      expect(fragment.textContent?.trim()).toBe("xx");
      expect(fragment.querySelector("#unknown")?.children.length).toBe(0);
      for (let i = 1; i < 500; i++) expect(options.math(String(i), 16)).toBeTruthy();
      expect(options.math("over limit", 16)).toBeNull();
      expect(options.math("x", 16)).toEqual(first);
    } finally {
      diagram.destroy();
    }
  });

  it("reports oversized source through onError without admitting SVG", () => {
    const element = document.createElement("div");
    document.body.append(element);
    const onError = vi.fn();
    const onRender = vi.fn();
    let diagram: ReturnType<typeof mountMermaid> | undefined;
    try {
      diagram = mountMermaid(element, "flowchart LR\n" + "A".repeat(50_001), "limits", {
        onError,
        onRender,
      });
      expect(onError).toHaveBeenCalledOnce();
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: "limit" }));
      expect(diagram.error).toBe(onError.mock.calls[0][0]);
      expect(diagram.result).toBeUndefined();
      expect(onRender).not.toHaveBeenCalled();
      expect(element.querySelector("svg")).toBeNull();
    } finally {
      diagram?.destroy();
      element.remove();
    }
  });

  it("keeps Pele zoom controls enabled by default and disables them when requested", () => {
    const element = document.createElement("div");
    const defaultDiagram = mountMermaid(element, "", "default-zoom", {});
    try {
      expect(vi.mocked(mount).mock.lastCall?.[2]?.zoom).toBe("auto");
    } finally {
      defaultDiagram.destroy();
    }
    const headlessDiagram = mountMermaid(element, "", "external-zoom", { zoomControls: false });
    try {
      expect(vi.mocked(mount).mock.lastCall?.[2]?.zoom).toEqual({ controls: false });
    } finally {
      headlessDiagram.destroy();
    }
  });
});
