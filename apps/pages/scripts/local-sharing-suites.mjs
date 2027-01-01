// @ts-check

/**
 * @typedef {{
 *   flag: string | null,
 *   script: string,
 *   label: string,
 *   worker: string,
 *   ipc: boolean,
 *   longTimeout: boolean,
 *   domainView: boolean,
 *   renderLinks: boolean,
 *   imageSource: boolean,
 *   needsReceipt: boolean,
 * }} LocalSharingSuite
 */

/** @type {Omit<LocalSharingSuite, "flag" | "script">} */
const SUITE_DEFAULTS = {
  label: "Local OIDC, sharing and MCP",
  worker: "local-sharing-worker.mjs",
  ipc: false,
  longTimeout: false,
  domainView: false,
  renderLinks: false,
  imageSource: false,
  needsReceipt: false,
};

/** @type {LocalSharingSuite} */
export const DEFAULT_SUITE = Object.freeze({
  ...SUITE_DEFAULTS,
  flag: null,
  script: "scripts/sharing-smoke.mjs",
});

/**
 * Declarative registry of `--<suite>` qualifications runnable under
 * `scripts/local-sharing-e2e.mjs`. Each entry overrides only what differs from
 * `SUITE_DEFAULTS`.
 *
 * @type {readonly LocalSharingSuite[]}
 */
export const SUITES = Object.freeze(
  [
    { flag: "--sources-panel", script: "scripts/sources-panel-smoke.mjs" },
    { flag: "--derived-sources", script: "scripts/derived-sources-smoke.mjs" },
    {
      flag: "--domain-view",
      script: "scripts/domain-sharing-smoke.mjs",
      worker: "local-domain-sharing-worker.mjs",
      domainView: true,
    },
    { flag: "--images", script: "scripts/images-smoke.mjs" },
    { flag: "--datasets", script: "scripts/datasets-smoke.mjs" },
    { flag: "--starter-pages", script: "scripts/starter-pages-smoke.mjs", ipc: true },
    { flag: "--views", script: "scripts/views-smoke.mjs" },
    { flag: "--views-layout", script: "scripts/views-layout-smoke.mjs" },
    { flag: "--views-stored", script: "scripts/views-stored-smoke.mjs" },
    { flag: "--live-tables", script: "scripts/live-tables-smoke.mjs" },
    {
      flag: "--mcp-images",
      script: "scripts/mcp-image-import-smoke.mjs",
      worker: "local-mcp-image-worker.mjs",
      imageSource: true,
    },
    { flag: "--task-lists", script: "scripts/task-lists-smoke.mjs" },
    {
      flag: "--admission",
      script: "scripts/admission-smoke.mjs",
      label: "Local admission and reconnect",
      ipc: true,
    },
    {
      flag: "--build-update",
      script: "scripts/build-update-smoke.mjs",
      label: "Deploy while open",
      ipc: true,
      needsReceipt: true,
    },
    { flag: "--trash", script: "scripts/trash-smoke.mjs" },
    {
      flag: "--unopened",
      script: "scripts/unopened-page-smoke.mjs",
      worker: "local-unopened-worker.mjs",
      ipc: true,
    },
    {
      flag: "--schema-features",
      script: "scripts/schema-features-smoke.mjs",
      worker: "local-schema-features-worker.mjs",
    },
    { flag: "--listing-return", script: "scripts/listing-return-smoke.mjs" },
    { flag: "--projects", script: "scripts/projects-smoke.mjs" },
    { flag: "--dashboard", script: "scripts/dashboard-smoke.ts" },
    { flag: "--home", script: "scripts/home-smoke.ts" },
    { flag: "--lists", script: "scripts/list-screens-smoke.ts" },
    { flag: "--revocation", script: "scripts/revocation-smoke.mjs" },
    {
      flag: "--cold-open",
      needsReceipt: true,
      script: "scripts/cold-open-benchmark.mjs",
      label: "Cold-open benchmark",
      longTimeout: true,
    },
    { flag: "--commenter", script: "scripts/commenter-smoke.mjs" },
    { flag: "--content-activity", script: "scripts/content-activity-smoke.mjs" },
    { flag: "--search", script: "scripts/search-smoke.mjs", ipc: true },
    { flag: "--cards", script: "scripts/cards-smoke.mjs" },
    { flag: "--card-images", script: "scripts/card-images-smoke.mjs" },
    { flag: "--card-alarm", script: "scripts/card-alarm-smoke.mjs" },
    { flag: "--card-backfill", script: "scripts/card-backfill-smoke.mjs" },
    { flag: "--render-link", script: "scripts/render-link-smoke.mjs", renderLinks: true },
    {
      flag: "--listing-bench",
      script: "scripts/listing-benchmark.mjs",
      label: "Listing benchmark",
      ipc: true,
      longTimeout: true,
    },
    { flag: "--home-boot", script: "scripts/home-boot-smoke.mjs" },
    {
      flag: "--library-lcp",
      script: "scripts/library-lcp-benchmark.mjs",
      longTimeout: true,
    },
  ].map((entry) => Object.freeze({ ...SUITE_DEFAULTS, ...entry })),
);

/**
 * Resolve the single requested suite from CLI argv, or `DEFAULT_SUITE` when no
 * suite flag is present.
 *
 * @param {readonly string[]} argv
 * @returns {LocalSharingSuite}
 */
export function selectSuite(argv) {
  const matched = SUITES.filter((suite) => suite.flag !== null && argv.includes(suite.flag));
  if (matched.length > 1) {
    const flags = SUITES.map((suite) => suite.flag).filter(Boolean);
    const last = flags.pop();
    throw new Error(`Choose one qualification: ${flags.join(", ")} or ${last}`);
  }
  return matched[0] ?? DEFAULT_SUITE;
}
