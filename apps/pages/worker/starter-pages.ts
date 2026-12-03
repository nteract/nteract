import type { StarterId } from "../shared/starter-pages.ts";
import { forwarded } from "./gateway-forward.ts";
import { persistPageAsset } from "./image-assets.ts";
import type { AssetR2Bucket } from "./image-assets.ts";

export const starterMarkdown: Record<StarterId, string> = {
  focus:
    "## Today’s focus\n\nWho should get the next search beta invite?\n\n- [ ] Choose the next team to invite.\n- [ ] Ask my agent to compare the last four cohorts.\n\n## Notes\n\nWhat would change my decision?",
  design:
    "## Decision to make\n\nHow should teams join the search beta?\n\n### Team invites\n\nA small cohort is easier to support. Someone needs to choose each team.\n\n### Open enrollment\n\nA sign-up link reaches more teams. Demand could exceed support capacity.\n\n## Decision\n\nRecord the rollout you chose and what would make you revisit it.",
  dashboard:
    "## Weekly activity\n\nEach fictional cohort counts people invited to the search beta and those who ran their first search within seven days.",
};

// Four fictional cohorts, stored as Parquet so the chart and table use the same dataset.
const weeklyParquet =
  "UEFSMRUEFVAVUEwVCBUAEgAABgAAAFdlZWsgMQYAAABXZWVrIDIGAAAAV2VlayAzBgAAAFdlZWsgNBUAFRQVFCwVCBUQFQYVBhw2ACgGV2VlayA0GAZXZWVrIDEREQAAAAIAAAAIAQID5AAVBBVAFUBMFQgVABIAABQAAAAAAAAAGQAAAAAAAAAeAAAAAAAAACgAAAAAAAAAFQAVFBUULBUIFRAVBhUGHBgIKAAAAAAAAAAYCBQAAAAAAAAAFgAoCCgAAAAAAAAAGAgUAAAAAAAAABERAAAAAgAAAAgBAgPkABUEFUAVQEwVCBUAEgAACgAAAAAAAAAPAAAAAAAAABUAAAAAAAAAIAAAAAAAAAAVABUUFRQsFQgVEBUGFQYcGAggAAAAAAAAABgICgAAAAAAAAAWACgIIAAAAAAAAAAYCAoAAAAAAAAAEREAAAACAAAACAECA+QAFQQZTDUAGAZzY2hlbWEVBgAVDCUCGAR3ZWVrJQBMHAAAABUEJQIYB2ludml0ZWQAFQQlAhgJYWN0aXZhdGVkABYIGRwZPCYAHBUMGTUABhAZGAR3ZWVrFQAWCBbOARbOASZ0JggcNgAoBldlZWsgNBgGV2VlayAxEREAGSwVBBUAFQIAFQAVEBUCADwWMBkGGSYACAAAACYAHBUEGTUABhAZGAdpbnZpdGVkFQAWCBbuARbuASayAibWARwYCCgAAAAAAAAAGAgUAAAAAAAAABYAKAgoAAAAAAAAABgIFAAAAAAAAAAREQAZLBUEFQAVAgAVABUQFQIAPCkGGSYACAAAACYAHBUEGTUABhAZGAlhY3RpdmF0ZWQVABYIFu4BFu4BJqAEJsQDHBgIIAAAAAAAAAAYCAoAAAAAAAAAFgAoCCAAAAAAAAAAGAgKAAAAAAAAABERABksFQQVABUCABUAFRAVAgA8KQYZJgAIAAAAFqoFFggmCBaqBQAoIHBhcnF1ZXQtY3BwLWFycm93IHZlcnNpb24gMjYuMC4xGTwcAAAcAAAcAAAAqgEAAFBBUjE=";

export async function storeDashboardDataset(bucket: AssetR2Bucket, pageId: string) {
  const bytes = Uint8Array.from(atob(weeklyParquet), (ch) => ch.charCodeAt(0));
  const { asset } = await persistPageAsset(bucket, { pageId, bytes });
  return asset.asset_id;
}

export async function populateStarterDashboard(
  request: Request,
  host: { fetch(request: Request): Promise<Response> },
  assetId: string,
  pageId: string,
  revision: string,
) {
  const source = { source_id: "cohorts" };
  const stages = [
    [
      {
        op: "set_source",
        ...source,
        name: "Weekly cohorts",
        asset_id: assetId,
        source_revision: null,
      },
    ],
    [
      {
        op: "set_view",
        view_id: "weekly_activity",
        title: "First searches by week",
        media_type: "application/vnd.vegalite.v6+json",
        view_revision: null,
        data: { cohorts: source },
        spec: {
          data: { name: "cohorts" },
          mark: "bar",
          encoding: {
            x: { field: "week", type: "ordinal", title: "Cohort" },
            y: { field: "activated", type: "quantitative", title: "First searches" },
          },
        },
      },
    ],
    [
      { op: "insert_node", type: "view", attrs: { view_id: "weekly_activity" } },
      { op: "insert_node", type: "dataframe", attrs: { binding: source, title: "Weekly cohorts" } },
    ],
  ];
  // Catalog publishes the Page only after all stages finish. Each step replays
  // its original journal receipt if a response gets lost before publication.
  let finalRevision = revision;
  for (const [index, operations] of stages.entries()) {
    const response = await host.fetch(
      forwarded(request, "/internal/tool", {
        operation: "edit_page",
        arguments: {
          page_id: pageId,
          revision,
          nonce: `starter_${pageId}_${index}`,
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
