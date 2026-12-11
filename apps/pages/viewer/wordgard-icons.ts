import { Elt } from "wordgard/doc";
import { Decoration, Widget } from "wordgard/editor";
import { ICON_NODES } from "../model/icon-catalog.ts";
import { InlineIcon, parseIconParam } from "../model/icon-nodes.ts";

const SVG_NS = "http://www.w3.org/2000/svg";

/** Build an accessible decorative 24x24 Lucide `<svg>` element from catalog primitives. */
export function buildIconSvg(name: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "1em");
  svg.setAttribute("height", "1em");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const elements = ICON_NODES[name];
  if (elements) {
    for (const [tag, attrs] of elements) {
      const child = document.createElementNS(SVG_NS, tag);
      for (const [key, value] of Object.entries(attrs)) child.setAttribute(key, value);
      svg.appendChild(child);
    }
  }
  return svg;
}

const iconSvgWidget: Widget.Type<string> = Widget.define({
  eq: (a, b) => a === b,
  render(name) {
    return buildIconSvg(name);
  },
});

export const listIconMarker: Widget.Type<string> = Widget.define({
  eq: (a, b) => a === b,
  render(name) {
    const marker = document.createElement("span");
    marker.className = "wordgard-icon-marker wordgard-widget";
    marker.setAttribute("aria-hidden", "true");
    marker.appendChild(buildIconSvg(name));
    return marker;
  },
  propagateEvent: false,
});

/** Wordgard inline icon leaf rendering, shared by editor, card shell, and render page. */
export const iconShapes = [
  Decoration.Tag.shape.derived(
    InlineIcon,
    () => (tag) => {
      const parsed = parseIconParam(tag.param);
      const name = parsed?.name ?? "";
      return Elt.mk(
        "span",
        {
          class: "pages-icon",
          "data-pages-icon": name,
          ...(parsed?.color ? { "data-pages-icon-color": parsed.color } : {}),
          role: "img",
          "aria-label": name || "icon",
        },
        name ? [iconSvgWidget.of(name)] : [],
      );
    },
    { atom: true },
  ),
];
