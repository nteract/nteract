import createDOMPurify from "dompurify";
import { mount, type MountOptions } from "pele";

const purifier = createDOMPurify(window);
const styleProperties = new Set([
  "color",
  "fill",
  "fill-opacity",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-linecap",
  "stroke-linejoin",
  "opacity",
  "rx",
  "ry",
  "font",
  "font-family",
  "font-size",
  "font-style",
  "font-weight",
  "letter-spacing",
  "word-spacing",
  "text-transform",
  "text-anchor",
  "direction",
  "dominant-baseline",
  "alignment-baseline",
  "paint-order",
  "max-width",
  "width",
  "height",
]);
const localReference = /^url\(\s*['"]?#[\w-]+['"]?\s*\)$/i;

// DOMPurify removes active SVG/HTML. Restrict CSS as well: SVG generated from a
// notebook must not load resources or position content over the surrounding app.
purifier.addHook("uponSanitizeAttribute", (_node, attribute) => {
  if (attribute.attrName === "style") {
    const style = document.createElement("span").style;
    style.cssText = attribute.attrValue;
    for (const property of Array.from(style)) {
      const value = style.getPropertyValue(property);
      if (
        (!styleProperties.has(property) && !/^--_[a-z]+$/.test(property)) ||
        /url\s*\(|\\|@/i.test(value)
      )
        style.removeProperty(property);
    }
    attribute.attrValue = style.cssText;
  } else if (
    [
      "fill",
      "stroke",
      "filter",
      "clip-path",
      "mask",
      "marker-start",
      "marker-mid",
      "marker-end",
      "cursor",
    ].includes(attribute.attrName)
  ) {
    if (/\\|url\s*\(/i.test(attribute.attrValue) && !localReference.test(attribute.attrValue)) {
      attribute.keepAttr = false;
    }
  }
});

export function sanitizeMermaidSvg(svg: string): DocumentFragment {
  return purifier.sanitize(svg, {
    USE_PROFILES: { svg: true },
    RETURN_DOM_FRAGMENT: true,
    ALLOW_DATA_ATTR: false,
    FORBID_TAGS: [
      "style",
      "foreignObject",
      "a",
      "image",
      "use",
      "animate",
      "animateMotion",
      "animateTransform",
      "set",
    ],
    FORBID_ATTR: ["href", "xlink:href"],
  });
}

export type MermaidEquation = { math: MathMLElement; width: number; height: number };
export type MermaidTypesetter = (
  tex: string,
  size: number,
  document: Document,
) => MermaidEquation | null;

// Only a MathML element built locally by the trusted typesetter can occupy a
// label. Pele positions an empty SVG placeholder. All diagram markup passes
// through the ordinary SVG sanitizer before we attach that element.
function equationLabels(document: Document, typeset: MermaidTypesetter) {
  const prefix = "math-" + crypto.randomUUID() + "-";
  const labels = new Map<string, MermaidEquation>();
  const bySource = new Map<string, string>();
  const svgNS = "http://www.w3.org/2000/svg";
  return {
    math(tex: string, size: number) {
      const key = JSON.stringify([size, tex]);
      let id = bySource.get(key);
      if (!id) {
        if (labels.size >= 500) return null;
        const label = typeset(tex, size, document);
        if (!label) return null;
        id = prefix + labels.size;
        bySource.set(key, id);
        labels.set(id, label);
      }
      const { width, height } = labels.get(id)!;
      return {
        svg: '<svg id="' + id + '" width="' + width + '" height="' + height + '"></svg>',
        width,
        height,
      };
    },
    sanitize(svg: string) {
      const fragment = sanitizeMermaidSvg(svg);
      for (const slot of fragment.querySelectorAll("svg[id]")) {
        const label = labels.get(slot.id);
        if (!label) continue;
        slot.removeAttribute("id");
        const box = document.createElementNS(svgNS, "foreignObject");
        box.setAttribute("width", String(label.width));
        box.setAttribute("height", String(label.height));
        box.append(label.math.cloneNode(true));
        slot.append(box);
      }
      return fragment;
    },
  };
}

export function mountMermaid(
  element: HTMLElement,
  source: string,
  id: string,
  callbacks: Pick<MountOptions, "onRender" | "onError"> & {
    typeset?: MermaidTypesetter;
    zoomControls?: boolean;
  },
) {
  const { typeset, zoomControls = true, ...events } = callbacks;
  return mount(element, source, {
    ...events,
    idPrefix: `nteract-mermaid-${id.replace(/[^a-zA-Z0-9_-]/g, "")}`,
    autoDirection: false,
    links: false,
    images: false,
    limit: 50_000,
    maxEdges: 500,
    outputLimit: 1_000_000,
    ...(typeset
      ? equationLabels(element.ownerDocument, typeset)
      : { sanitize: sanitizeMermaidSvg }),
    zoom: zoomControls ? "auto" : { controls: false },
  });
}
