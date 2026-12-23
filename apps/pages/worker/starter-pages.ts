// Writing a copy of a starter Page. create_page makes the Page from the
// starter's first Markdown part; the edits here add what Markdown can't
// carry (named sources, views, tables, pictures) and the text around them, in
// the order shared/starter-content.ts lists the parts.
import { configuredStarterMarkdown, configuredStarters } from "../shared/starter-pages.ts";
import type { StarterId, StarterOffer } from "../shared/starter-pages.ts";
import { starterContent, starterParts } from "../shared/starter-content.ts";
import {
  VEGA_LITE_MEDIA_TYPE,
  partsAssets,
  partsSources,
  partsViews,
} from "../shared/starter-parts.ts";
import type { StarterPart } from "../shared/starter-parts.ts";
import { forwarded } from "./gateway-forward.ts";

type Operation = Record<string, unknown>;

/**
 * What `/api/starters` answers: the starters this deployment offers, in its
 * order. A starter whose copy stores assets is left out where the asset
 * bucket is not bound. The deployment's own Markdown is included only for a
 * signed-in caller.
 */
export function starterOffers(
  env: Readonly<Record<string, unknown>>,
  signedIn: boolean,
): StarterOffer[] {
  return configuredStarters(env.PAGES_STARTERS).flatMap((id) => {
    const markdown = configuredStarterMarkdown(env, id);
    const needsAssets = partsAssets(starterContent[id], starterParts(id, markdown)).length > 0;
    if (needsAssets && !env.PAGES_ASSETS) return [];
    return [markdown === undefined || !signedIn ? { id } : { id, markdown }];
  });
}

/** The Markdown create_page makes the Page from: the first Markdown part. */
export function starterLead(parts: readonly StarterPart[]): string {
  const lead = parts.find((part) => part.kind === "markdown");
  if (lead?.kind !== "markdown") throw new Error("A starter needs a Markdown part");
  return lead.markdown;
}

/**
 * The parts a reserved creation writes. Its journal entry keeps the Markdown
 * the Page was made from, and whether that was the deployment's own.
 */
export function creationParts(
  id: StarterId,
  intent: Readonly<Record<string, unknown>>,
): StarterPart[] {
  return starterParts(
    id,
    intent.starterOverride === true && typeof intent.templateBody === "string"
      ? intent.templateBody
      : undefined,
  );
}

/** Whether a copy needs edits after create_page. */
export const starterStaged = (parts: readonly StarterPart[]) => parts.length > 1;

function insertion(
  id: StarterId,
  part: StarterPart,
  assets: Readonly<Record<string, string>>,
): Operation {
  if (part.kind === "markdown") return { op: "insert_markdown", markdown: part.markdown };
  if (part.kind === "view")
    return { op: "insert_node", type: "view", attrs: { view_id: part.view_id } };
  if (part.kind === "dataframe")
    return {
      op: "insert_node",
      type: "dataframe",
      attrs: { binding: { source_id: part.source_id }, title: part.title },
    };
  const assetId = assets[part.asset];
  if (!assetId) throw new Error(`Starter ${id} has no stored ${part.asset}`);
  return { op: "insert_image", asset_id: assetId, alt: part.alt };
}

/**
 * The edit_page batches that finish a copy, in order: its sources, then its
 * views, then the parts around the first Markdown part. A part before it is
 * placed at the start; the rest are appended.
 */
export function starterStages(
  id: StarterId,
  parts: readonly StarterPart[],
  assets: Readonly<Record<string, string>>,
): Operation[][] {
  const views = partsViews(starterContent[id], parts);
  const sources = partsSources(starterContent[id], parts);
  const lead = parts.findIndex((part) => part.kind === "markdown");
  const before = parts
    .slice(0, lead)
    .reverse()
    .map((part) => ({ ...insertion(id, part, assets), after_node_id: null }));
  const after = parts.slice(lead + 1).map((part) => insertion(id, part, assets));
  return [
    sources.map((source) => {
      const assetId = assets[source.asset];
      if (!assetId) throw new Error(`Starter ${id} has no stored ${source.asset}`);
      return {
        op: "set_source",
        source_id: source.source_id,
        name: source.name,
        asset_id: assetId,
        source_revision: null,
      };
    }),
    views.map((view) => ({
      op: "set_view",
      view_id: view.view_id,
      title: view.title,
      media_type: VEGA_LITE_MEDIA_TYPE,
      view_revision: null,
      ...(view.data && { data: view.data }),
      spec: view.spec,
    })),
    [...before, ...after],
  ].filter((operations) => operations.length > 0);
}

/**
 * Apply a copy's stages to its new Page and answer the final revision, or
 * the Page host's refusal. Catalog publishes the Page only after every
 * stage finishes. Each stage's nonce is fixed by the Page, the starter and
 * the stage, so a retry replays the stage's journal receipt instead of
 * writing it twice. The starter is part of it because the Page's journal
 * refuses a nonce whose operations differ: a reservation made for a starter
 * this one replaced finishes with this starter's stages under new nonces.
 */
export async function populateStarter(
  request: Request,
  host: { fetch(request: Request): Promise<Response> },
  {
    id,
    parts,
    assets,
    pageId,
    revision,
  }: {
    id: StarterId;
    parts: readonly StarterPart[];
    assets: Readonly<Record<string, string>>;
    pageId: string;
    revision: string;
  },
): Promise<string | Response> {
  const stages = starterStages(id, parts, assets);
  let finalRevision = revision;
  for (const [index, operations] of stages.entries()) {
    const response = await host.fetch(
      forwarded(request, "/internal/tool", {
        operation: "edit_page",
        arguments: {
          page_id: pageId,
          revision,
          nonce: `starter_${pageId}_${id}_${index}`,
          operations,
        },
      }),
    );
    if (!response.ok) return response;
    const receipt = await response.json();
    if (index === stages.length - 1) {
      if (typeof receipt.revision !== "string") throw new Error("Missing starter Page revision");
      finalRevision = receipt.revision;
    }
  }
  return finalRevision;
}
