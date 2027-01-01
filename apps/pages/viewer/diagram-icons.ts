// Wordgard owns the diagram DOM. Use the same small stroke icons as the React
// toolbar (Lucide paths) without mounting a second React root inside an editor
// decoration, a chart (vega-chart.ts) or the expanded viewer.
const PATHS = {
  code: ["m16 18 6-6-6-6", "m8 6-6 6 6 6"],
  preview: [
    "M2.1 12a1 1 0 0 1 0-.7 10.8 10.8 0 0 1 19.8 0 1 1 0 0 1 0 .7 10.8 10.8 0 0 1-19.8 0",
    "M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
  ],
  copy: ["M9 9h11v11H9z", "M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"],
  check: ["m20 6-11 11-5-5"],
  openPage: ["M7 7h10v10", "M7 17 17 7"],
  maximize: ["M15 3h6v6", "m21 3-7 7", "m3 21 7-7", "M9 21H3v-6"],
  expandWidth: [
    "M16 12h6",
    "M8 12H2",
    "M12 2v2",
    "M12 8v2",
    "M12 14v2",
    "M12 20v2",
    "m19 15 3-3-3-3",
    "m5 9-3 3 3 3",
  ],
  fitWidth: [
    "M2 12h6",
    "M22 12h-6",
    "M12 2v2",
    "M12 8v2",
    "M12 14v2",
    "M12 20v2",
    "m19 9-3 3 3 3",
    "m5 15 3-3-3-3",
  ],
  comment: [
    "M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z",
    "M12 8v6",
    "M9 11h6",
  ],
  discussion: [
    "M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z",
  ],
  zoomIn: ["M5 12h14", "M12 5v14"],
  zoomOut: ["M5 12h14"],
  resetZoom: ["M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8", "M3 3v5h5"],
  close: ["M18 6 6 18", "m6 6 12 12"],
};

export type DiagramIconKind = keyof typeof PATHS;

/**
 * A decorative 24×24 stroke icon; `kind` is a key of PATHS.
 */
export function diagramIcon(kind: DiagramIconKind, doc: Document = document): SVGSVGElement {
  const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [name, value] of Object.entries({
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "2",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
    focusable: "false",
  }))
    svg.setAttribute(name, value);
  for (const d of PATHS[kind]) {
    const path = doc.createElementNS(svg.namespaceURI ?? "http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

/**
 * An icon button in a diagram's or chart's action group.
 */
export function diagramButton(
  label: string,
  icon: DiagramIconKind,
  className: string = "",
  doc: Document = document,
): HTMLButtonElement {
  const button = doc.createElement("button");
  button.type = "button";
  button.className = `icon-button wordgard-diagram-action ${className}`;
  button.setAttribute("aria-label", label);
  button.title = label;
  button.append(diagramIcon(icon, doc));
  return button;
}

/**
 * Maximize opens a rendered diagram or chart in the expanded viewer
 * (diagram-viewer.ts). It stays hidden until there is a rendered SVG to show.
 */
export function maximizeButton(
  label: string = "Maximize diagram",
  doc: Document = document,
): HTMLButtonElement {
  const button = diagramButton(label, "maximize", "wordgard-diagram-maximize", doc);
  button.setAttribute("aria-haspopup", "dialog");
  button.hidden = true;
  return button;
}
