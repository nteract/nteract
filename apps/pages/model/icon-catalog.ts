// Curated Lucide inline & list-marker icon catalog.
//
// Plain data with no React or Wordgard import, so the Worker, MCP validation,
// Markdown projection, and browser editor share one validated icon vocabulary.
// SVG primitives are sourced verbatim from lucide-react (24x24 viewBox, stroke
// currentColor) and verified by model/icon-catalog.test.mjs.

export const ICON_COLORS = Object.freeze([
  "muted",
  "success",
  "warning",
  "destructive",
  "info",
  "accent",
] as const);

export type IconColor = (typeof ICON_COLORS)[number];
export type IconSvgElement = readonly [tag: string, attrs: Readonly<Record<string, string>>];

export const ICON_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  "alert-circle": "circle-alert",
  "alert-triangle": "triangle-alert",
  "bar-chart-2": "chart-column",
  "bar-chart-3": "chart-bar",
  "check-circle": "circle-check",
  "check-circle-2": "circle-check",
  "check-square": "square-check",
  "circle-help": "circle-question-mark",
  "file-warning": "file-exclamation-point",
  filter: "funnel",
  "git-commit": "git-commit-horizontal",
  "help-circle": "circle-question-mark",
  home: "house",
  "line-chart": "chart-line",
  "pie-chart": "chart-pie",
  settings: "cog",
  unlock: "lock-open",
  "x-circle": "circle-x",
});

export const ICON_NODES: Readonly<Record<string, readonly IconSvgElement[]>> = Object.freeze({
  activity: [
    [
      "path",
      {
        d: "M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2",
      },
    ],
  ],
  "arrow-down": [
    [
      "path",
      {
        d: "M12 5v14",
      },
    ],
    [
      "path",
      {
        d: "m19 12-7 7-7-7",
      },
    ],
  ],
  "arrow-left": [
    [
      "path",
      {
        d: "m12 19-7-7 7-7",
      },
    ],
    [
      "path",
      {
        d: "M19 12H5",
      },
    ],
  ],
  "arrow-right": [
    [
      "path",
      {
        d: "M5 12h14",
      },
    ],
    [
      "path",
      {
        d: "m12 5 7 7-7 7",
      },
    ],
  ],
  "arrow-up": [
    [
      "path",
      {
        d: "m5 12 7-7 7 7",
      },
    ],
    [
      "path",
      {
        d: "M12 19V5",
      },
    ],
  ],
  "arrow-up-right": [
    [
      "path",
      {
        d: "M7 7h10v10",
      },
    ],
    [
      "path",
      {
        d: "M7 17 17 7",
      },
    ],
  ],
  "badge-alert": [
    [
      "path",
      {
        d: "M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z",
      },
    ],
    [
      "line",
      {
        x1: "12",
        x2: "12",
        y1: "8",
        y2: "12",
      },
    ],
    [
      "line",
      {
        x1: "12",
        x2: "12.01",
        y1: "16",
        y2: "16",
      },
    ],
  ],
  "badge-check": [
    [
      "path",
      {
        d: "M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z",
      },
    ],
    [
      "path",
      {
        d: "m9 12 2 2 4-4",
      },
    ],
  ],
  ban: [
    [
      "circle",
      {
        cx: "12",
        cy: "12",
        r: "10",
      },
    ],
    [
      "path",
      {
        d: "M4.929 4.929 19.07 19.071",
      },
    ],
  ],
  bell: [
    [
      "path",
      {
        d: "M10.268 21a2 2 0 0 0 3.464 0",
      },
    ],
    [
      "path",
      {
        d: "M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326",
      },
    ],
  ],
  "book-open": [
    [
      "path",
      {
        d: "M12 7v14",
      },
    ],
    [
      "path",
      {
        d: "M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z",
      },
    ],
  ],
  bookmark: [
    [
      "path",
      {
        d: "M17 3a2 2 0 0 1 2 2v15a1 1 0 0 1-1.496.868l-4.512-2.578a2 2 0 0 0-1.984 0l-4.512 2.578A1 1 0 0 1 5 20V5a2 2 0 0 1 2-2z",
      },
    ],
  ],
  briefcase: [
    [
      "path",
      {
        d: "M16 20V4a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16",
      },
    ],
    [
      "rect",
      {
        width: "20",
        height: "14",
        x: "2",
        y: "6",
        rx: "2",
      },
    ],
  ],
  bug: [
    [
      "path",
      {
        d: "M12 20v-9",
      },
    ],
    [
      "path",
      {
        d: "M14 7a4 4 0 0 1 4 4v3a6 6 0 0 1-12 0v-3a4 4 0 0 1 4-4z",
      },
    ],
    [
      "path",
      {
        d: "M14.12 3.88 16 2",
      },
    ],
    [
      "path",
      {
        d: "M21 21a4 4 0 0 0-3.81-4",
      },
    ],
    [
      "path",
      {
        d: "M21 5a4 4 0 0 1-3.55 3.97",
      },
    ],
    [
      "path",
      {
        d: "M22 13h-4",
      },
    ],
    [
      "path",
      {
        d: "M3 21a4 4 0 0 1 3.81-4",
      },
    ],
    [
      "path",
      {
        d: "M3 5a4 4 0 0 0 3.55 3.97",
      },
    ],
    [
      "path",
      {
        d: "M6 13H2",
      },
    ],
    [
      "path",
      {
        d: "m8 2 1.88 1.88",
      },
    ],
    [
      "path",
      {
        d: "M9 7.13V6a3 3 0 1 1 6 0v1.13",
      },
    ],
  ],
  "building-2": [
    [
      "path",
      {
        d: "M10 12h4",
      },
    ],
    [
      "path",
      {
        d: "M10 8h4",
      },
    ],
    [
      "path",
      {
        d: "M14 21v-3a2 2 0 0 0-4 0v3",
      },
    ],
    [
      "path",
      {
        d: "M6 10H4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-2",
      },
    ],
    [
      "path",
      {
        d: "M6 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16",
      },
    ],
  ],
  calendar: [
    [
      "path",
      {
        d: "M8 2v4",
      },
    ],
    [
      "path",
      {
        d: "M16 2v4",
      },
    ],
    [
      "rect",
      {
        width: "18",
        height: "18",
        x: "3",
        y: "4",
        rx: "2",
      },
    ],
    [
      "path",
      {
        d: "M3 10h18",
      },
    ],
  ],
  "chart-bar": [
    [
      "path",
      {
        d: "M3 3v16a2 2 0 0 0 2 2h16",
      },
    ],
    [
      "path",
      {
        d: "M7 16h8",
      },
    ],
    [
      "path",
      {
        d: "M7 11h12",
      },
    ],
    [
      "path",
      {
        d: "M7 6h3",
      },
    ],
  ],
  "chart-column": [
    [
      "path",
      {
        d: "M3 3v16a2 2 0 0 0 2 2h16",
      },
    ],
    [
      "path",
      {
        d: "M18 17V9",
      },
    ],
    [
      "path",
      {
        d: "M13 17V5",
      },
    ],
    [
      "path",
      {
        d: "M8 17v-3",
      },
    ],
  ],
  "chart-line": [
    [
      "path",
      {
        d: "M3 3v16a2 2 0 0 0 2 2h16",
      },
    ],
    [
      "path",
      {
        d: "m19 9-5 5-4-4-3 3",
      },
    ],
  ],
  "chart-pie": [
    [
      "path",
      {
        d: "M21 12c.552 0 1.005-.449.95-.998a10 10 0 0 0-8.953-8.951c-.55-.055-.998.398-.998.95v8a1 1 0 0 0 1 1z",
      },
    ],
    [
      "path",
      {
        d: "M21.21 15.89A10 10 0 1 1 8 2.83",
      },
    ],
  ],
  check: [
    [
      "path",
      {
        d: "M20 6 9 17l-5-5",
      },
    ],
  ],
  "circle-alert": [
    [
      "circle",
      {
        cx: "12",
        cy: "12",
        r: "10",
      },
    ],
    [
      "line",
      {
        x1: "12",
        x2: "12",
        y1: "8",
        y2: "12",
      },
    ],
    [
      "line",
      {
        x1: "12",
        x2: "12.01",
        y1: "16",
        y2: "16",
      },
    ],
  ],
  "circle-check": [
    [
      "circle",
      {
        cx: "12",
        cy: "12",
        r: "10",
      },
    ],
    [
      "path",
      {
        d: "m9 12 2 2 4-4",
      },
    ],
  ],
  "circle-dashed": [
    [
      "path",
      {
        d: "M10.1 2.182a10 10 0 0 1 3.8 0",
      },
    ],
    [
      "path",
      {
        d: "M13.9 21.818a10 10 0 0 1-3.8 0",
      },
    ],
    [
      "path",
      {
        d: "M17.609 3.721a10 10 0 0 1 2.69 2.7",
      },
    ],
    [
      "path",
      {
        d: "M2.182 13.9a10 10 0 0 1 0-3.8",
      },
    ],
    [
      "path",
      {
        d: "M20.279 17.609a10 10 0 0 1-2.7 2.69",
      },
    ],
    [
      "path",
      {
        d: "M21.818 10.1a10 10 0 0 1 0 3.8",
      },
    ],
    [
      "path",
      {
        d: "M3.721 6.391a10 10 0 0 1 2.7-2.69",
      },
    ],
    [
      "path",
      {
        d: "M6.391 20.279a10 10 0 0 1-2.69-2.7",
      },
    ],
  ],
  "circle-dot": [
    [
      "circle",
      {
        cx: "12",
        cy: "12",
        r: "10",
      },
    ],
    [
      "circle",
      {
        cx: "12",
        cy: "12",
        r: "1",
      },
    ],
  ],
  "circle-minus": [
    [
      "circle",
      {
        cx: "12",
        cy: "12",
        r: "10",
      },
    ],
    [
      "path",
      {
        d: "M8 12h8",
      },
    ],
  ],
  "circle-plus": [
    [
      "circle",
      {
        cx: "12",
        cy: "12",
        r: "10",
      },
    ],
    [
      "path",
      {
        d: "M8 12h8",
      },
    ],
    [
      "path",
      {
        d: "M12 8v8",
      },
    ],
  ],
  "circle-question-mark": [
    [
      "circle",
      {
        cx: "12",
        cy: "12",
        r: "10",
      },
    ],
    [
      "path",
      {
        d: "M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3",
      },
    ],
    [
      "path",
      {
        d: "M12 17h.01",
      },
    ],
  ],
  "circle-x": [
    [
      "circle",
      {
        cx: "12",
        cy: "12",
        r: "10",
      },
    ],
    [
      "path",
      {
        d: "m15 9-6 6",
      },
    ],
    [
      "path",
      {
        d: "m9 9 6 6",
      },
    ],
  ],
  clipboard: [
    [
      "rect",
      {
        width: "8",
        height: "4",
        x: "8",
        y: "2",
        rx: "1",
        ry: "1",
      },
    ],
    [
      "path",
      {
        d: "M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2",
      },
    ],
  ],
  "clipboard-check": [
    [
      "rect",
      {
        width: "8",
        height: "4",
        x: "8",
        y: "2",
        rx: "1",
        ry: "1",
      },
    ],
    [
      "path",
      {
        d: "M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2",
      },
    ],
    [
      "path",
      {
        d: "m9 14 2 2 4-4",
      },
    ],
  ],
  clock: [
    [
      "circle",
      {
        cx: "12",
        cy: "12",
        r: "10",
      },
    ],
    [
      "path",
      {
        d: "M12 6v6l4 2",
      },
    ],
  ],
  cloud: [
    [
      "path",
      {
        d: "M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z",
      },
    ],
  ],
  code: [
    [
      "path",
      {
        d: "m16 18 6-6-6-6",
      },
    ],
    [
      "path",
      {
        d: "m8 6-6 6 6 6",
      },
    ],
  ],
  cog: [
    [
      "path",
      {
        d: "M11 10.27 7 3.34",
      },
    ],
    [
      "path",
      {
        d: "m11 13.73-4 6.93",
      },
    ],
    [
      "path",
      {
        d: "M12 22v-2",
      },
    ],
    [
      "path",
      {
        d: "M12 2v2",
      },
    ],
    [
      "path",
      {
        d: "M14 12h8",
      },
    ],
    [
      "path",
      {
        d: "m17 20.66-1-1.73",
      },
    ],
    [
      "path",
      {
        d: "m17 3.34-1 1.73",
      },
    ],
    [
      "path",
      {
        d: "M2 12h2",
      },
    ],
    [
      "path",
      {
        d: "m20.66 17-1.73-1",
      },
    ],
    [
      "path",
      {
        d: "m20.66 7-1.73 1",
      },
    ],
    [
      "path",
      {
        d: "m3.34 17 1.73-1",
      },
    ],
    [
      "path",
      {
        d: "m3.34 7 1.73 1",
      },
    ],
    [
      "circle",
      {
        cx: "12",
        cy: "12",
        r: "2",
      },
    ],
    [
      "circle",
      {
        cx: "12",
        cy: "12",
        r: "8",
      },
    ],
  ],
  compass: [
    [
      "circle",
      {
        cx: "12",
        cy: "12",
        r: "10",
      },
    ],
    [
      "path",
      {
        d: "m16.24 7.76-1.804 5.411a2 2 0 0 1-1.265 1.265L7.76 16.24l1.804-5.411a2 2 0 0 1 1.265-1.265z",
      },
    ],
  ],
  cpu: [
    [
      "path",
      {
        d: "M12 20v2",
      },
    ],
    [
      "path",
      {
        d: "M12 2v2",
      },
    ],
    [
      "path",
      {
        d: "M17 20v2",
      },
    ],
    [
      "path",
      {
        d: "M17 2v2",
      },
    ],
    [
      "path",
      {
        d: "M2 12h2",
      },
    ],
    [
      "path",
      {
        d: "M2 17h2",
      },
    ],
    [
      "path",
      {
        d: "M2 7h2",
      },
    ],
    [
      "path",
      {
        d: "M20 12h2",
      },
    ],
    [
      "path",
      {
        d: "M20 17h2",
      },
    ],
    [
      "path",
      {
        d: "M20 7h2",
      },
    ],
    [
      "path",
      {
        d: "M7 20v2",
      },
    ],
    [
      "path",
      {
        d: "M7 2v2",
      },
    ],
    [
      "rect",
      {
        x: "4",
        y: "4",
        width: "16",
        height: "16",
        rx: "2",
      },
    ],
    [
      "rect",
      {
        x: "8",
        y: "8",
        width: "8",
        height: "8",
        rx: "1",
      },
    ],
  ],
  database: [
    [
      "ellipse",
      {
        cx: "12",
        cy: "5",
        rx: "9",
        ry: "3",
      },
    ],
    [
      "path",
      {
        d: "M3 5V19A9 3 0 0 0 21 19V5",
      },
    ],
    [
      "path",
      {
        d: "M3 12A9 3 0 0 0 21 12",
      },
    ],
  ],
  "dollar-sign": [
    [
      "line",
      {
        x1: "12",
        x2: "12",
        y1: "2",
        y2: "22",
      },
    ],
    [
      "path",
      {
        d: "M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6",
      },
    ],
  ],
  "external-link": [
    [
      "path",
      {
        d: "M15 3h6v6",
      },
    ],
    [
      "path",
      {
        d: "M10 14 21 3",
      },
    ],
    [
      "path",
      {
        d: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6",
      },
    ],
  ],
  eye: [
    [
      "path",
      {
        d: "M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0",
      },
    ],
    [
      "circle",
      {
        cx: "12",
        cy: "12",
        r: "3",
      },
    ],
  ],
  "file-check": [
    [
      "path",
      {
        d: "M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z",
      },
    ],
    [
      "path",
      {
        d: "M14 2v5a1 1 0 0 0 1 1h5",
      },
    ],
    [
      "path",
      {
        d: "m9 15 2 2 4-4",
      },
    ],
  ],
  "file-code": [
    [
      "path",
      {
        d: "M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z",
      },
    ],
    [
      "path",
      {
        d: "M14 2v5a1 1 0 0 0 1 1h5",
      },
    ],
    [
      "path",
      {
        d: "M10 12.5 8 15l2 2.5",
      },
    ],
    [
      "path",
      {
        d: "m14 12.5 2 2.5-2 2.5",
      },
    ],
  ],
  "file-exclamation-point": [
    [
      "path",
      {
        d: "M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z",
      },
    ],
    [
      "path",
      {
        d: "M12 9v4",
      },
    ],
    [
      "path",
      {
        d: "M12 17h.01",
      },
    ],
  ],
  "file-spreadsheet": [
    [
      "path",
      {
        d: "M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z",
      },
    ],
    [
      "path",
      {
        d: "M14 2v5a1 1 0 0 0 1 1h5",
      },
    ],
    [
      "path",
      {
        d: "M8 13h2",
      },
    ],
    [
      "path",
      {
        d: "M14 13h2",
      },
    ],
    [
      "path",
      {
        d: "M8 17h2",
      },
    ],
    [
      "path",
      {
        d: "M14 17h2",
      },
    ],
  ],
  "file-text": [
    [
      "path",
      {
        d: "M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z",
      },
    ],
    [
      "path",
      {
        d: "M14 2v5a1 1 0 0 0 1 1h5",
      },
    ],
    [
      "path",
      {
        d: "M10 9H8",
      },
    ],
    [
      "path",
      {
        d: "M16 13H8",
      },
    ],
    [
      "path",
      {
        d: "M16 17H8",
      },
    ],
  ],
  flag: [
    [
      "path",
      {
        d: "M4 22V4a1 1 0 0 1 .4-.8A6 6 0 0 1 8 2c3 0 5 2 7.333 2q2 0 3.067-.8A1 1 0 0 1 20 4v10a1 1 0 0 1-.4.8A6 6 0 0 1 16 16c-3 0-5-2-8-2a6 6 0 0 0-4 1.528",
      },
    ],
  ],
  flame: [
    [
      "path",
      {
        d: "M12 3q1 4 4 6.5t3 5.5a1 1 0 0 1-14 0 5 5 0 0 1 1-3 1 1 0 0 0 5 0c0-2-1.5-3-1.5-5q0-2 2.5-4",
      },
    ],
  ],
  folder: [
    [
      "path",
      {
        d: "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
      },
    ],
  ],
  funnel: [
    [
      "path",
      {
        d: "M10 20a1 1 0 0 0 .553.895l2 1A1 1 0 0 0 14 21v-7a2 2 0 0 1 .517-1.341L21.74 4.67A1 1 0 0 0 21 3H3a1 1 0 0 0-.742 1.67l7.225 7.989A2 2 0 0 1 10 14z",
      },
    ],
  ],
  gauge: [
    [
      "path",
      {
        d: "m12 14 4-4",
      },
    ],
    [
      "path",
      {
        d: "M3.34 19a10 10 0 1 1 17.32 0",
      },
    ],
  ],
  "git-branch": [
    [
      "path",
      {
        d: "M15 6a9 9 0 0 0-9 9V3",
      },
    ],
    [
      "circle",
      {
        cx: "18",
        cy: "6",
        r: "3",
      },
    ],
    [
      "circle",
      {
        cx: "6",
        cy: "18",
        r: "3",
      },
    ],
  ],
  "git-commit-horizontal": [
    [
      "circle",
      {
        cx: "12",
        cy: "12",
        r: "3",
      },
    ],
    [
      "line",
      {
        x1: "3",
        x2: "9",
        y1: "12",
        y2: "12",
      },
    ],
    [
      "line",
      {
        x1: "15",
        x2: "21",
        y1: "12",
        y2: "12",
      },
    ],
  ],
  "git-pull-request": [
    [
      "circle",
      {
        cx: "18",
        cy: "18",
        r: "3",
      },
    ],
    [
      "circle",
      {
        cx: "6",
        cy: "6",
        r: "3",
      },
    ],
    [
      "path",
      {
        d: "M13 6h3a2 2 0 0 1 2 2v7",
      },
    ],
    [
      "line",
      {
        x1: "6",
        x2: "6",
        y1: "9",
        y2: "21",
      },
    ],
  ],
  globe: [
    [
      "circle",
      {
        cx: "12",
        cy: "12",
        r: "10",
      },
    ],
    [
      "path",
      {
        d: "M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20",
      },
    ],
    [
      "path",
      {
        d: "M2 12h20",
      },
    ],
  ],
  hash: [
    [
      "line",
      {
        x1: "4",
        x2: "20",
        y1: "9",
        y2: "9",
      },
    ],
    [
      "line",
      {
        x1: "4",
        x2: "20",
        y1: "15",
        y2: "15",
      },
    ],
    [
      "line",
      {
        x1: "10",
        x2: "8",
        y1: "3",
        y2: "21",
      },
    ],
    [
      "line",
      {
        x1: "16",
        x2: "14",
        y1: "3",
        y2: "21",
      },
    ],
  ],
  hourglass: [
    [
      "path",
      {
        d: "M5 22h14",
      },
    ],
    [
      "path",
      {
        d: "M5 2h14",
      },
    ],
    [
      "path",
      {
        d: "M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22",
      },
    ],
    [
      "path",
      {
        d: "M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2",
      },
    ],
  ],
  house: [
    [
      "path",
      {
        d: "M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8",
      },
    ],
    [
      "path",
      {
        d: "M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
      },
    ],
  ],
  info: [
    [
      "circle",
      {
        cx: "12",
        cy: "12",
        r: "10",
      },
    ],
    [
      "path",
      {
        d: "M12 16v-4",
      },
    ],
    [
      "path",
      {
        d: "M12 8h.01",
      },
    ],
  ],
  key: [
    [
      "path",
      {
        d: "m15.5 7.5 2.3 2.3a1 1 0 0 0 1.4 0l2.1-2.1a1 1 0 0 0 0-1.4L19 4",
      },
    ],
    [
      "path",
      {
        d: "m21 2-9.6 9.6",
      },
    ],
    [
      "circle",
      {
        cx: "7.5",
        cy: "15.5",
        r: "5.5",
      },
    ],
  ],
  landmark: [
    [
      "path",
      {
        d: "M10 18v-7",
      },
    ],
    [
      "path",
      {
        d: "M11.119 2.205a2 2 0 0 1 1.762 0l7.84 3.846A.5.5 0 0 1 20.5 7h-17a.5.5 0 0 1-.22-.949z",
      },
    ],
    [
      "path",
      {
        d: "M14 18v-7",
      },
    ],
    [
      "path",
      {
        d: "M18 18v-7",
      },
    ],
    [
      "path",
      {
        d: "M3 22h18",
      },
    ],
    [
      "path",
      {
        d: "M6 18v-7",
      },
    ],
  ],
  layers: [
    [
      "path",
      {
        d: "M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z",
      },
    ],
    [
      "path",
      {
        d: "M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12",
      },
    ],
    [
      "path",
      {
        d: "M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17",
      },
    ],
  ],
  lightbulb: [
    [
      "path",
      {
        d: "M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5",
      },
    ],
    [
      "path",
      {
        d: "M9 18h6",
      },
    ],
    [
      "path",
      {
        d: "M10 22h4",
      },
    ],
  ],
  link: [
    [
      "path",
      {
        d: "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71",
      },
    ],
    [
      "path",
      {
        d: "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71",
      },
    ],
  ],
  lock: [
    [
      "rect",
      {
        width: "18",
        height: "11",
        x: "3",
        y: "11",
        rx: "2",
        ry: "2",
      },
    ],
    [
      "path",
      {
        d: "M7 11V7a5 5 0 0 1 10 0v4",
      },
    ],
  ],
  "lock-open": [
    [
      "rect",
      {
        width: "18",
        height: "11",
        x: "3",
        y: "11",
        rx: "2",
        ry: "2",
      },
    ],
    [
      "path",
      {
        d: "M7 11V7a5 5 0 0 1 9.9-1",
      },
    ],
  ],
  mail: [
    [
      "path",
      {
        d: "m22 7-8.991 5.727a2 2 0 0 1-2.009 0L2 7",
      },
    ],
    [
      "rect",
      {
        x: "2",
        y: "4",
        width: "20",
        height: "16",
        rx: "2",
      },
    ],
  ],
  "map-pin": [
    [
      "path",
      {
        d: "M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0",
      },
    ],
    [
      "circle",
      {
        cx: "12",
        cy: "10",
        r: "3",
      },
    ],
  ],
  "message-square": [
    [
      "path",
      {
        d: "M22 17a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 21.286V5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2z",
      },
    ],
  ],
  milestone: [
    [
      "path",
      {
        d: "M12 13v8",
      },
    ],
    [
      "path",
      {
        d: "M12 3v3",
      },
    ],
    [
      "path",
      {
        d: "M18.172 6a2 2 0 0 1 1.414.586l2.06 2.06a1.207 1.207 0 0 1 0 1.708l-2.06 2.06a2 2 0 0 1-1.414.586H4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1z",
      },
    ],
  ],
  notebook: [
    [
      "path",
      {
        d: "M2 6h4",
      },
    ],
    [
      "path",
      {
        d: "M2 10h4",
      },
    ],
    [
      "path",
      {
        d: "M2 14h4",
      },
    ],
    [
      "path",
      {
        d: "M2 18h4",
      },
    ],
    [
      "rect",
      {
        width: "16",
        height: "20",
        x: "4",
        y: "2",
        rx: "2",
      },
    ],
    [
      "path",
      {
        d: "M16 2v20",
      },
    ],
  ],
  percent: [
    [
      "line",
      {
        x1: "19",
        x2: "5",
        y1: "5",
        y2: "19",
      },
    ],
    [
      "circle",
      {
        cx: "6.5",
        cy: "6.5",
        r: "2.5",
      },
    ],
    [
      "circle",
      {
        cx: "17.5",
        cy: "17.5",
        r: "2.5",
      },
    ],
  ],
  quote: [
    [
      "path",
      {
        d: "M16 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z",
      },
    ],
    [
      "path",
      {
        d: "M5 3a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2 1 1 0 0 1 1 1v1a2 2 0 0 1-2 2 1 1 0 0 0-1 1v2a1 1 0 0 0 1 1 6 6 0 0 0 6-6V5a2 2 0 0 0-2-2z",
      },
    ],
  ],
  rocket: [
    [
      "path",
      {
        d: "M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5",
      },
    ],
    [
      "path",
      {
        d: "M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09",
      },
    ],
    [
      "path",
      {
        d: "M9 12a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.4 22.4 0 0 1-4 2z",
      },
    ],
    [
      "path",
      {
        d: "M9 12H4s.55-3.03 2-4c1.62-1.08 5 .05 5 .05",
      },
    ],
  ],
  scale: [
    [
      "path",
      {
        d: "M12 3v18",
      },
    ],
    [
      "path",
      {
        d: "m19 8 3 8a5 5 0 0 1-6 0zV7",
      },
    ],
    [
      "path",
      {
        d: "M3 7h1a17 17 0 0 0 8-2 17 17 0 0 0 8 2h1",
      },
    ],
    [
      "path",
      {
        d: "m5 8 3 8a5 5 0 0 1-6 0zV7",
      },
    ],
    [
      "path",
      {
        d: "M7 21h10",
      },
    ],
  ],
  "scroll-text": [
    [
      "path",
      {
        d: "M15 12h-5",
      },
    ],
    [
      "path",
      {
        d: "M15 8h-5",
      },
    ],
    [
      "path",
      {
        d: "M19 17V5a2 2 0 0 0-2-2H4",
      },
    ],
    [
      "path",
      {
        d: "M8 21h12a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1H11a1 1 0 0 0-1 1v1a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v2a1 1 0 0 0 1 1h3",
      },
    ],
  ],
  search: [
    [
      "path",
      {
        d: "m21 21-4.34-4.34",
      },
    ],
    [
      "circle",
      {
        cx: "11",
        cy: "11",
        r: "8",
      },
    ],
  ],
  server: [
    [
      "rect",
      {
        width: "20",
        height: "8",
        x: "2",
        y: "2",
        rx: "2",
        ry: "2",
      },
    ],
    [
      "rect",
      {
        width: "20",
        height: "8",
        x: "2",
        y: "14",
        rx: "2",
        ry: "2",
      },
    ],
    [
      "line",
      {
        x1: "6",
        x2: "6.01",
        y1: "6",
        y2: "6",
      },
    ],
    [
      "line",
      {
        x1: "6",
        x2: "6.01",
        y1: "18",
        y2: "18",
      },
    ],
  ],
  shield: [
    [
      "path",
      {
        d: "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z",
      },
    ],
  ],
  "shield-alert": [
    [
      "path",
      {
        d: "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z",
      },
    ],
    [
      "path",
      {
        d: "M12 8v4",
      },
    ],
    [
      "path",
      {
        d: "M12 16h.01",
      },
    ],
  ],
  "shield-check": [
    [
      "path",
      {
        d: "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z",
      },
    ],
    [
      "path",
      {
        d: "m9 12 2 2 4-4",
      },
    ],
  ],
  sigma: [
    [
      "path",
      {
        d: "M18 7V5a1 1 0 0 0-1-1H6.5a.5.5 0 0 0-.4.8l4.5 6a2 2 0 0 1 0 2.4l-4.5 6a.5.5 0 0 0 .4.8H17a1 1 0 0 0 1-1v-2",
      },
    ],
  ],
  "sliders-horizontal": [
    [
      "path",
      {
        d: "M10 5H3",
      },
    ],
    [
      "path",
      {
        d: "M12 19H3",
      },
    ],
    [
      "path",
      {
        d: "M14 3v4",
      },
    ],
    [
      "path",
      {
        d: "M16 17v4",
      },
    ],
    [
      "path",
      {
        d: "M21 12h-9",
      },
    ],
    [
      "path",
      {
        d: "M21 19h-5",
      },
    ],
    [
      "path",
      {
        d: "M21 5h-7",
      },
    ],
    [
      "path",
      {
        d: "M8 10v4",
      },
    ],
    [
      "path",
      {
        d: "M8 12H3",
      },
    ],
  ],
  sparkles: [
    [
      "path",
      {
        d: "M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z",
      },
    ],
    [
      "path",
      {
        d: "M20 2v4",
      },
    ],
    [
      "path",
      {
        d: "M22 4h-4",
      },
    ],
    [
      "circle",
      {
        cx: "4",
        cy: "20",
        r: "2",
      },
    ],
  ],
  "square-check": [
    [
      "rect",
      {
        width: "18",
        height: "18",
        x: "3",
        y: "3",
        rx: "2",
      },
    ],
    [
      "path",
      {
        d: "m9 12 2 2 4-4",
      },
    ],
  ],
  star: [
    [
      "path",
      {
        d: "M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z",
      },
    ],
  ],
  table: [
    [
      "path",
      {
        d: "M12 3v18",
      },
    ],
    [
      "rect",
      {
        width: "18",
        height: "18",
        x: "3",
        y: "3",
        rx: "2",
      },
    ],
    [
      "path",
      {
        d: "M3 9h18",
      },
    ],
    [
      "path",
      {
        d: "M3 15h18",
      },
    ],
  ],
  tag: [
    [
      "path",
      {
        d: "M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z",
      },
    ],
    [
      "circle",
      {
        cx: "7.5",
        cy: "7.5",
        r: ".5",
        fill: "currentColor",
      },
    ],
  ],
  target: [
    [
      "circle",
      {
        cx: "12",
        cy: "12",
        r: "10",
      },
    ],
    [
      "circle",
      {
        cx: "12",
        cy: "12",
        r: "6",
      },
    ],
    [
      "circle",
      {
        cx: "12",
        cy: "12",
        r: "2",
      },
    ],
  ],
  terminal: [
    [
      "path",
      {
        d: "M12 19h8",
      },
    ],
    [
      "path",
      {
        d: "m4 17 6-6-6-6",
      },
    ],
  ],
  timer: [
    [
      "line",
      {
        x1: "10",
        x2: "14",
        y1: "2",
        y2: "2",
      },
    ],
    [
      "line",
      {
        x1: "12",
        x2: "15",
        y1: "14",
        y2: "11",
      },
    ],
    [
      "circle",
      {
        cx: "12",
        cy: "14",
        r: "8",
      },
    ],
  ],
  "trending-down": [
    [
      "path",
      {
        d: "M16 17h6v-6",
      },
    ],
    [
      "path",
      {
        d: "m22 17-8.5-8.5-5 5L2 7",
      },
    ],
  ],
  "trending-up": [
    [
      "path",
      {
        d: "M16 7h6v6",
      },
    ],
    [
      "path",
      {
        d: "m22 7-8.5 8.5-5-5L2 17",
      },
    ],
  ],
  "triangle-alert": [
    [
      "path",
      {
        d: "m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3",
      },
    ],
    [
      "path",
      {
        d: "M12 9v4",
      },
    ],
    [
      "path",
      {
        d: "M12 17h.01",
      },
    ],
  ],
  user: [
    [
      "path",
      {
        d: "M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2",
      },
    ],
    [
      "circle",
      {
        cx: "12",
        cy: "7",
        r: "4",
      },
    ],
  ],
  users: [
    [
      "path",
      {
        d: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2",
      },
    ],
    [
      "path",
      {
        d: "M16 3.128a4 4 0 0 1 0 7.744",
      },
    ],
    [
      "path",
      {
        d: "M22 21v-2a4 4 0 0 0-3-3.87",
      },
    ],
    [
      "circle",
      {
        cx: "9",
        cy: "7",
        r: "4",
      },
    ],
  ],
  wrench: [
    [
      "path",
      {
        d: "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.106-3.105c.32-.322.863-.22.983.218a6 6 0 0 1-8.259 7.057l-7.91 7.91a1 1 0 0 1-2.999-3l7.91-7.91a6 6 0 0 1 7.057-8.259c.438.12.54.662.219.984z",
      },
    ],
  ],
  x: [
    [
      "path",
      {
        d: "M18 6 6 18",
      },
    ],
    [
      "path",
      {
        d: "m6 6 12 12",
      },
    ],
  ],
  zap: [
    [
      "path",
      {
        d: "M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z",
      },
    ],
  ],
});

export const ICON_NAMES: readonly string[] = Object.freeze(Object.keys(ICON_NODES));

const ICON_COLOR_SET = new Set<string>(ICON_COLORS);

/** Normalize a Lucide kebab-case name (or classic alias) to its canonical catalog name, or null. */
export function normalizeIconName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return null;
  if (Object.hasOwn(ICON_NODES, trimmed)) return trimmed;
  if (Object.hasOwn(ICON_ALIASES, trimmed)) return ICON_ALIASES[trimmed];
  return null;
}

/** Normalize an optional semantic icon color, or null when invalid. */
export function normalizeIconColor(value: unknown): IconColor | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return ICON_COLOR_SET.has(trimmed) ? (trimmed as IconColor) : null;
}
