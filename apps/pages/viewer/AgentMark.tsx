// LobeHub Icons 1.102.0 supplies the agent marks (MIT, © 2023 LobeHub,
// https://github.com/lobehub/lobe-icons), except for the Kilo tile from
// https://kilo.ai/favicon/favicon.svg and Pi from https://pi.dev/logo-auto.svg.
// Pi's viewBox is cropped to the artwork for use at avatar size.
import { createElement, useId } from "react";
import { ICON_NODES, normalizeIconName } from "../model/icon-catalog.ts";
import antigravitySvg from "./agent-marks/antigravity.svg" with { type: "text" };
import openclawSvg from "./agent-marks/openclaw.svg" with { type: "text" };
import copilotSvg from "./agent-marks/copilot.svg" with { type: "text" };
import kiloSvg from "./agent-marks/kilo.svg" with { type: "text" };
import piSvg from "./agent-marks/pi.svg" with { type: "text" };

export type AgentIconName = string;

export type AgentMarkName =
  | "claude"
  | "codex"
  | "kilo"
  | "openai"
  | "cursor"
  | "copilot"
  | "gemini"
  | "antigravity"
  | "opencode"
  | "pi"
  | "cline"
  | "openclaw"
  | "goose"
  | "githubcopilot";
export type MarkPath = { d: string; fill?: string; fillRule?: "nonzero" | "evenodd" | "inherit" };
export type MarkStop = { offset?: string; "stop-color": string; "stop-opacity"?: string };
export type MarkGradient = {
  id: string;
  x1: string;
  x2: string;
  y1: string;
  y2: string;
  stops: MarkStop[];
};
export type MarkDef = {
  label: string;
  tile: boolean;
  paths: MarkPath[];
  gradients: MarkGradient[];
};

type ImageMark = { label: string; tile: boolean; src: string };

function svgImage(source: string): string {
  return `data:image/svg+xml,${encodeURIComponent(source)}`;
}

const MARKS: Record<string, MarkDef | ImageMark> = {
  claude: {
    label: "Claude",
    tile: true,
    paths: [
      {
        d: "M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z",
        fill: "#D97757",
      },
    ],
    gradients: [],
  },
  codex: {
    label: "Codex",
    tile: false,
    paths: [
      {
        d: "M19.503 0H4.496A4.496 4.496 0 000 4.496v15.007A4.496 4.496 0 004.496 24h15.007A4.496 4.496 0 0024 19.503V4.496A4.496 4.496 0 0019.503 0z",
        fill: "#fff",
      },
      {
        d: "M9.064 3.344a4.578 4.578 0 012.285-.312c1 .115 1.891.54 2.673 1.275.01.01.024.017.037.021a.09.09 0 00.043 0 4.55 4.55 0 013.046.275l.047.022.116.057a4.581 4.581 0 012.188 2.399c.209.51.313 1.041.315 1.595a4.24 4.24 0 01-.134 1.223.123.123 0 00.03.115c.594.607.988 1.33 1.183 2.17.289 1.425-.007 2.71-.887 3.854l-.136.166a4.548 4.548 0 01-2.201 1.388.123.123 0 00-.081.076c-.191.551-.383 1.023-.74 1.494-.9 1.187-2.222 1.846-3.711 1.838-1.187-.006-2.239-.44-3.157-1.302a.107.107 0 00-.105-.024c-.388.125-.78.143-1.204.138a4.441 4.441 0 01-1.945-.466 4.544 4.544 0 01-1.61-1.335c-.152-.202-.303-.392-.414-.617a5.81 5.81 0 01-.37-.961 4.582 4.582 0 01-.014-2.298.124.124 0 00.006-.056.085.085 0 00-.027-.048 4.467 4.467 0 01-1.034-1.651 3.896 3.896 0 01-.251-1.192 5.189 5.189 0 01.141-1.6c.337-1.112.982-1.985 1.933-2.618.212-.141.413-.251.601-.33.215-.089.43-.164.646-.227a.098.098 0 00.065-.066 4.51 4.51 0 01.829-1.615 4.535 4.535 0 011.837-1.388zm3.482 10.565a.637.637 0 000 1.272h3.636a.637.637 0 100-1.272h-3.636zM8.462 9.23a.637.637 0 00-1.106.631l1.272 2.224-1.266 2.136a.636.636 0 101.095.649l1.454-2.455a.636.636 0 00.005-.64L8.462 9.23z",
        fill: "url(#codex)",
      },
    ],
    gradients: [
      {
        id: "codex",
        x1: "12",
        x2: "12",
        y1: "3",
        y2: "21",
        stops: [
          { "stop-color": "#B1A7FF" },
          { offset: ".5", "stop-color": "#7A9DFF" },
          { offset: "1", "stop-color": "#3941FF" },
        ],
      },
    ],
  },
  kilo: {
    label: "Kilo",
    tile: false,
    src: svgImage(kiloSvg),
  },
  openai: {
    label: "ChatGPT",
    tile: true,
    paths: [
      {
        d: "M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z",
      },
    ],
    gradients: [],
  },
  cursor: {
    label: "Cursor",
    tile: true,
    paths: [
      {
        d: "M22.106 5.68L12.5.135a.998.998 0 00-.998 0L1.893 5.68a.84.84 0 00-.419.726v11.186c0 .3.16.577.42.727l9.607 5.547a.999.999 0 00.998 0l9.608-5.547a.84.84 0 00.42-.727V6.407a.84.84 0 00-.42-.726zm-.603 1.176L12.228 22.92c-.063.108-.228.064-.228-.061V12.34a.59.59 0 00-.295-.51l-9.11-5.26c-.107-.062-.063-.228.062-.228h18.55c.264 0 .428.286.296.514z",
      },
    ],
    gradients: [],
  },
  copilot: {
    label: "Copilot",
    tile: true,
    src: svgImage(copilotSvg),
  },
  antigravity: {
    label: "Antigravity",
    tile: true,
    src: svgImage(antigravitySvg),
  },
  opencode: {
    label: "OpenCode",
    tile: true,
    paths: [
      {
        d: "M16 6H8v12h8V6zm4 16H4V2h16v20z",
        fillRule: "evenodd",
      },
    ],
    gradients: [],
  },
  pi: {
    label: "Pi",
    tile: true,
    src: svgImage(piSvg),
  },
  cline: {
    label: "Cline",
    tile: true,
    paths: [
      {
        d: "M17.035 3.991c2.75 0 4.98 2.24 4.98 5.003v1.667l1.45 2.896a1.01 1.01 0 01-.002.909l-1.448 2.864v1.668c0 2.762-2.23 5.002-4.98 5.002H7.074c-2.751 0-4.98-2.24-4.98-5.002V17.33l-1.48-2.855a1.01 1.01 0 01-.003-.927l1.482-2.887V8.994c0-2.763 2.23-5.003 4.98-5.003h9.962zM8.265 9.6a2.274 2.274 0 00-2.274 2.274v4.042a2.274 2.274 0 004.547 0v-4.042A2.274 2.274 0 008.265 9.6zm7.326 0a2.274 2.274 0 00-2.274 2.274v4.042a2.274 2.274 0 104.548 0v-4.042A2.274 2.274 0 0015.59 9.6z",
        fillRule: "evenodd",
      },
      {
        d: "M12.054 5.558a2.779 2.779 0 100-5.558 2.779 2.779 0 000 5.558z",
        fillRule: "evenodd",
      },
    ],
    gradients: [],
  },
  openclaw: {
    label: "OpenClaw",
    tile: true,
    src: svgImage(openclawSvg),
  },
  goose: {
    label: "Goose",
    tile: true,
    paths: [
      {
        d: "M21.595 23.61c1.167-.254 2.405-.944 2.405-.944l-2.167-1.784a12.124 12.124 0 01-2.695-3.131 12.127 12.127 0 00-3.97-4.049l-.794-.462a1.115 1.115 0 01-.488-.815.844.844 0 01.154-.575c.413-.582 2.548-3.115 2.94-3.44.503-.416 1.065-.762 1.586-1.159.074-.056.148-.112.221-.17.003-.002.007-.004.009-.007.167-.131.325-.272.45-.438.453-.524.563-.988.59-1.193-.061-.197-.244-.639-.753-1.148.319.02.705.272 1.056.569.235-.376.481-.773.727-1.171.165-.266-.08-.465-.086-.471h-.001V3.22c-.007-.007-.206-.25-.471-.086-.567.35-1.134.702-1.639 1.021 0 0-.597-.012-1.305.599a2.464 2.464 0 00-.438.45l-.007.009c-.058.072-.114.147-.17.221-.397.521-.743 1.083-1.16 1.587-.323.391-2.857 2.526-3.44 2.94a.842.842 0 01-.574.153 1.115 1.115 0 01-.815-.488l-.462-.794a12.123 12.123 0 00-4.049-3.97 12.133 12.133 0 01-3.13-2.695L1.332 0S.643 1.238.39 2.405c.352.428 1.27 1.49 2.34 2.302C1.58 4.167.73 3.75.06 3.4c-.103.765-.063 1.92.043 2.816.726.317 1.961.806 3.219 1.066-1.006.236-2.11.278-2.961.262.15.554.358 1.119.64 1.688.119.263.25.52.39.77.452.125 2.222.383 3.164.171l-2.51.897a27.776 27.776 0 002.544 2.726c2.031-1.092 2.494-1.241 4.018-2.238-2.467 2.008-3.108 2.828-3.8 3.67l-.483.678c-.25.351-.469.725-.65 1.117-.61 1.31-1.47 4.1-1.47 4.1-.154.486.202.842.674.674 0 0 2.79-.861 4.1-1.47.392-.182.766-.4 1.118-.65l.677-.483c.227-.187.453-.37.701-.586 0 0 1.705 2.02 3.458 3.349l.896-2.511c-.211.942.046 2.712.17 3.163.252.142.509.272.772.392.569.28 1.134.49 1.688.64-.016-.853.026-1.956.261-2.962.26 1.258.75 2.493 1.067 3.219.895.106 2.051.146 2.816.043a73.87 73.87 0 01-1.308-2.67c.811 1.07 1.874 1.988 2.302 2.34h-.001z",
        fillRule: "evenodd",
      },
    ],
    gradients: [],
  },
  githubcopilot: {
    label: "GitHub Copilot",
    tile: true,
    paths: [
      {
        d: "M19.245 5.364c1.322 1.36 1.877 3.216 2.11 5.817.622 0 1.2.135 1.592.654l.73.964c.21.278.323.61.323.955v2.62c0 .339-.173.669-.453.868C20.239 19.602 16.157 21.5 12 21.5c-4.6 0-9.205-2.583-11.547-4.258-.28-.2-.452-.53-.453-.868v-2.62c0-.345.113-.679.321-.956l.73-.963c.392-.517.974-.654 1.593-.654l.029-.297c.25-2.446.81-4.213 2.082-5.52 2.461-2.54 5.71-2.851 7.146-2.864h.198c1.436.013 4.685.323 7.146 2.864zm-7.244 4.328c-.284 0-.613.016-.962.05-.123.447-.305.85-.57 1.108-1.05 1.023-2.316 1.18-2.994 1.18-.638 0-1.306-.13-1.851-.464-.516.165-1.012.403-1.044.996a65.882 65.882 0 00-.063 2.884l-.002.48c-.002.563-.005 1.126-.013 1.69.002.326.204.63.51.765 2.482 1.102 4.83 1.657 6.99 1.657 2.156 0 4.504-.555 6.985-1.657a.854.854 0 00.51-.766c.03-1.682.006-3.372-.076-5.053-.031-.596-.528-.83-1.046-.996-.546.333-1.212.464-1.85.464-.677 0-1.942-.157-2.993-1.18-.266-.258-.447-.661-.57-1.108-.32-.032-.64-.049-.96-.05zm-2.525 4.013c.539 0 .976.426.976.95v1.753c0 .525-.437.95-.976.95a.964.964 0 01-.976-.95v-1.752c0-.525.437-.951.976-.951zm5 0c.539 0 .976.426.976.95v1.753c0 .525-.437.95-.976.95a.964.964 0 01-.976-.95v-1.752c0-.525.437-.951.976-.951zM7.635 5.087c-1.05.102-1.935.438-2.385.906-.975 1.037-.765 3.668-.21 4.224.405.394 1.17.657 1.995.657h.09c.649-.013 1.785-.176 2.73-1.11.435-.41.705-1.433.675-2.47-.03-.834-.27-1.52-.63-1.813-.39-.336-1.275-.482-2.265-.394zm6.465.394c-.36.292-.6.98-.63 1.813-.03 1.037.24 2.06.675 2.47.968.957 2.136 1.104 2.776 1.11h.044c.825 0 1.59-.263 1.995-.657.555-.556.765-3.187-.21-4.224-.45-.468-1.335-.804-2.385-.906-.99-.088-1.875.058-2.265.394zM12 7.615c-.24 0-.525.015-.84.044.03.16.045.336.06.526l-.001.159a2.94 2.94 0 01-.014.25c.225-.022.425-.027.612-.028h.366c.187 0 .387.006.612.028-.015-.146-.015-.277-.015-.409.015-.19.03-.365.06-.526a9.29 9.29 0 00-.84-.044z",
        fillRule: "evenodd",
      },
    ],
    gradients: [],
  },
  gemini: {
    label: "Gemini",
    tile: true,
    paths: [
      {
        d: "M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z",
        fill: "#3186FF",
      },
      {
        d: "M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z",
        fill: "url(#gemini-0)",
      },
      {
        d: "M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z",
        fill: "url(#gemini-1)",
      },
      {
        d: "M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z",
        fill: "url(#gemini-2)",
      },
    ],
    gradients: [
      {
        id: "gemini-0",
        x1: "7",
        x2: "11",
        y1: "15.5",
        y2: "12",
        stops: [
          { "stop-color": "#08B962" },
          { offset: "1", "stop-color": "#08B962", "stop-opacity": "0" },
        ],
      },
      {
        id: "gemini-1",
        x1: "8",
        x2: "11.5",
        y1: "5.5",
        y2: "11",
        stops: [
          { "stop-color": "#F94543" },
          { offset: "1", "stop-color": "#F94543", "stop-opacity": "0" },
        ],
      },
      {
        id: "gemini-2",
        x1: "3.5",
        x2: "17.5",
        y1: "13.5",
        y2: "12",
        stops: [
          { "stop-color": "#FABC12" },
          { offset: ".46", "stop-color": "#FABC12", "stop-opacity": "0" },
        ],
      },
    ],
  },
};

// Match short names such as Pi exactly. Driver labels can also be free text.
const driverAliases = new Map<string, AgentMarkName>([
  ["antigravity", "antigravity"],
  ["google antigravity", "antigravity"],
  ["antigravity client", "antigravity"],
  ["opencode", "opencode"],
  ["pi", "pi"],
  ["pi coding agent", "pi"],
  ["cline", "cline"],
  ["openclaw", "openclaw"],
  ["goose", "goose"],
  ["copilot cli", "githubcopilot"],
]);

/**
 * The mark for an agent driver name ("Kilo", "Claude Code", "ChatGPT"…), or null.
 */
export function agentMarkFor(driver: string | null | undefined): AgentMarkName | null {
  const name = String(driver ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s._-]+/g, " ");
  const alias = driverAliases.get(name) ?? driverAliases.get(name.replace(/ cli$/, ""));
  if (alias) return alias;
  if (!name || name === "browser") return null;
  if (name.includes("claude")) return "claude";
  if (name.includes("codex")) return "codex";
  if (name.includes("kilo")) return "kilo";
  if (/chatgpt|openai|\bgpt/.test(name)) return "openai";
  if (name.includes("cursor")) return "cursor";
  if (/\bgithub ?copilot\b/.test(name)) return "githubcopilot";
  if (name.includes("copilot")) return "copilot";
  if (name.includes("gemini")) return "gemini";
  return null;
}

/**
 * The mark for the maker of a reported model ("claude-opus-5.5", "gpt-5",
 * "gemini-2.5-pro"…), or null. A model names who trained it, so a Codex
 * model gets OpenAI's mark, not the Codex harness's.
 */
export function modelMarkFor(model: string | null | undefined): AgentMarkName | null {
  const name = String(model ?? "").toLowerCase();
  if (!name) return null;
  if (/claude|anthropic|\b(?:opus|sonnet|haiku)\b/.test(name)) return "claude";
  if (name.includes("gemini")) return "gemini";
  if (/\bgpt|openai|codex|\bo[1-9]\b/.test(name)) return "openai";
  return null;
}

/**
 * Whether a mark draws its own tile (Codex, Kilo) or sits on one.
 */
export const markHasTile = (mark: string | null | undefined): boolean =>
  mark && MARKS[mark] ? !MARKS[mark].tile : false;

/**
 * An agent's mark as an inline SVG, `size` pixels square.
 */
export function AgentMark({
  mark,
  size = 16,
  className = "",
}: {
  mark: string | null | undefined;
  size?: number;
  className?: string;
}) {
  const prefix = useId().replace(/:/g, "");
  const data = mark ? MARKS[mark] : undefined;
  if (!data) return null;

  const classes = "agent-mark agent-mark-" + mark + (className ? " " + className : "");
  if ("src" in data)
    return (
      <img
        src={data.src}
        width={size}
        height={size}
        className={classes}
        alt=""
        aria-hidden="true"
      />
    );

  const ref = (fill: string | undefined) =>
    fill?.startsWith("url(#") ? `url(#${prefix}-${fill.slice(5, -1)})` : fill;
  // Inline width/height style keeps the requested size inside `<button>`/`<summary>`
  // elements where `@layer base { button svg { width: 18px; height: 18px; } }`
  // otherwise overrides SVG presentation attributes.
  const box = { width: size, height: size };
  return (
    <svg
      className={classes}
      width={size}
      height={size}
      style={box}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      focusable="false"
    >
      {data.gradients.length > 0 && (
        <defs>
          {data.gradients.map((gradient) => (
            <linearGradient
              key={gradient.id}
              id={`${prefix}-${gradient.id}`}
              gradientUnits="userSpaceOnUse"
              x1={gradient.x1}
              x2={gradient.x2}
              y1={gradient.y1}
              y2={gradient.y2}
            >
              {gradient.stops.map((stop, index) => (
                <stop
                  key={index}
                  offset={stop.offset ?? 0}
                  stopColor={stop["stop-color"]}
                  stopOpacity={stop["stop-opacity"]}
                />
              ))}
            </linearGradient>
          ))}
        </defs>
      )}
      {data.paths.map((path, index) => (
        <path key={index} d={path.d} fill={ref(path.fill)} fillRule={path.fillRule} />
      ))}
    </svg>
  );
}

/**
 * The canonical Lucide catalog icon name for a client-asserted agent persona,
 * or null when absent or outside the curated allowlist.
 */
export function agentIconFor(value: unknown): AgentIconName | null {
  return typeof value === "string" && normalizeIconName(value) === value
    ? (value as AgentIconName)
    : null;
}

/**
 * A curated Lucide persona icon as an inline stroke SVG in `currentColor`.
 */
export function AgentIcon({
  icon,
  size = 14,
  strokeWidth = 2.1,
  className = "",
}: {
  icon: AgentIconName | null | undefined;
  size?: number;
  strokeWidth?: number;
  className?: string;
}) {
  const nodes = icon ? ICON_NODES[icon] : undefined;
  if (!nodes) return null;
  const classes = "agent-icon agent-icon-" + icon + (className ? " " + className : "");
  const box = { width: size, height: size };
  return (
    <svg
      className={classes}
      width={size}
      height={size}
      style={box}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {nodes.map(([tag, attrs], index) => createElement(tag, { key: index, ...attrs }))}
    </svg>
  );
}
