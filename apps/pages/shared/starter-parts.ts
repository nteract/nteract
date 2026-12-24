// The shape of a starter Page's content, and the files it may use. The
// content itself is in starter-content.ts. This module holds no content, so
// the editor chunk can draw a starter's preview without carrying every
// starter's text.
import { CSV_MEDIA_TYPE } from "./dataset-assets.ts";

export const STARTER_ASSET_PATH = "/api/starters/assets/";

/** A starter's files, stored in worker/starter-assets.ts. The Worker serves
 * them at STARTER_ASSET_PATH for the preview and stores them in the new Page
 * for a copy. */
export const STARTER_ASSETS = Object.freeze({
  "signups.csv": CSV_MEDIA_TYPE,
  "coast.webp": "image/webp",
  "route.webp": "image/webp",
} as const);
export type StarterAssetName = keyof typeof STARTER_ASSETS;
export const isStarterAsset = (value: unknown): value is StarterAssetName =>
  typeof value === "string" && Object.hasOwn(STARTER_ASSETS, value);

export type StarterSource = { source_id: string; name: string; asset: StarterAssetName };
export type StarterView = {
  view_id: string;
  title: string;
  /** A Vega-Lite spec. `data` maps each dataset it names to a source. */
  spec: Record<string, unknown>;
  data?: Record<string, { source_id: string }>;
};
export type StarterPart =
  | { kind: "markdown"; markdown: string }
  | { kind: "view"; view_id: string }
  | { kind: "dataframe"; source_id: string; title: string }
  | { kind: "image"; asset: StarterAssetName; alt: string };
/** The sources and views a starter's parts can name. */
export type StarterData = {
  sources?: readonly StarterSource[];
  views?: readonly StarterView[];
};
export type StarterContent = StarterData & {
  /** What a person would say to their agent to get this Page. */
  prompt: string;
  /** What the agent reads to write it, after "Reads ". */
  reads: string;
  /** The Page's content in reading order. At least one part is Markdown. */
  parts: readonly StarterPart[];
};

export const VEGA_LITE_MEDIA_TYPE = "application/vnd.vegalite.v6+json";

/** The sources these parts read: a table's, and each placed view's. */
export function partsSources(data: StarterData, parts: readonly StarterPart[]): StarterSource[] {
  const bound = new Set(
    parts.flatMap((part) =>
      part.kind === "dataframe"
        ? [part.source_id]
        : part.kind === "view"
          ? Object.values(
              data.views?.find((view) => view.view_id === part.view_id)?.data ?? {},
            ).map((entry) => entry.source_id)
          : [],
    ),
  );
  return (data.sources ?? []).filter((source) => bound.has(source.source_id));
}

/** The views these parts place. */
export function partsViews(data: StarterData, parts: readonly StarterPart[]): StarterView[] {
  const placed = new Set(parts.flatMap((part) => (part.kind === "view" ? [part.view_id] : [])));
  return (data.views ?? []).filter((view) => placed.has(view.view_id));
}

/** The assets a copy of these parts stores in its Page. An empty list means
 * the copy needs no asset bucket. */
export function partsAssets(data: StarterData, parts: readonly StarterPart[]): StarterAssetName[] {
  return [
    ...new Set([
      ...partsSources(data, parts).map((source) => source.asset),
      ...parts.flatMap((part) => (part.kind === "image" ? [part.asset] : [])),
    ]),
  ];
}
