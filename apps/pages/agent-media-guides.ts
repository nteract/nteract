import { standardImports, viewComponents } from "./shared/widget-imports.ts";
import { CHECK_VIEW_PATH } from "./agent-check-view.ts";
import { OUTPUT_ASSET_TYPES } from "./shared/output-view.ts";
import { CHART_MAX_ROWS } from "./shared/chart-spec.ts";
import { VIEW_SPEC_MAX_BYTES } from "./shared/view-spec.ts";
import { SOURCE_HISTORY_LIMIT } from "./model/sources-doc.ts";
import {
  DERIVE_AGGREGATES,
  DERIVE_STEPS,
  FILTER_OPS,
  MAX_DERIVED_PER_SOURCE,
} from "./model/derived-source.ts";
import { MAX_VIEWS } from "./shared/views.ts";
import {
  INLINE_SOURCE_BATCH_MAX_BYTES,
  INLINE_SOURCE_MAX_BYTES,
  INLINE_SOURCE_MEDIA_TYPES,
} from "./shared/sources.ts";
import { OUTPUT_STYLE_VARIABLES } from "@nteract/output-frame/context";

// Public, deployment-local documentation. Keep proposed schemas out of these
// guides: examples must pass the validators shipped with the same deployment.
const json = (value: unknown) => `\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n`;
const call = (operation: string, args: Record<string, unknown>) =>
  json({ operation, arguments: args });
const edit = (nonce: string, operations: readonly Record<string, unknown>[]) =>
  call("edit_page", {
    page_id: "<page_id>",
    revision: "<revision from read or receipt>",
    nonce,
    operations,
  });
const source = (source_id: string, name: string) => ({
  op: "set_source",
  source_id,
  name,
  asset_id: "<asset_id from this file's upload>",
  source_revision: null,
});
/** A set_source that carries its content inline. */
const textSource = (
  source_id: string,
  name: string,
  media_type: string,
  text: string,
  source_revision: string | null = null,
) => ({
  op: "set_source",
  source_id,
  name,
  text,
  media_type,
  source_revision,
});
const INLINE_LIMITS = `text holds up to ${INLINE_SOURCE_MAX_BYTES / 1024} KiB of UTF-8, and one batch up to ${INLINE_SOURCE_BATCH_MAX_BYTES / 1024} KiB of text in all, counted as JSON with its escapes (a control character takes six bytes)`;
const place = (view_id: string, after_node_id = "<node_id of the paragraph the view follows>") => ({
  op: "insert_node",
  type: "view",
  attrs: { view_id },
  after_node_id,
});
const link = (origin: string, path: string, title: string) => `[${title}](${origin}${path})`;

/** Which file format to upload for data, said wherever uploads and view
 * data are described. Each CSV statement is what viewer/csv-arrow.test.mjs
 * checks the conversion returns. */
export const DATA_FORMAT_ADVICE =
  "Prefer Parquet when you can write it: it stores each column's type, so dates, integers, decimals and text arrive exactly as written, and a module view can hand the file to Sift to read only the parts it needs. CSV (text/csv) is accepted for convenience, and its types are inferred when it is read, so check the result: a column of digits such as postal codes becomes numbers and loses its leading zero, the first row is always the header, only commas separate fields, the file must be UTF-8, and a timestamp with no zone is read as UTC. A value that looks like a date or timestamp but is not a real one, such as 2024-02-30, fails the whole file: fix the value, or write Parquet. JSON suits a small nested object, not a table of rows.";

/** When to render a visual as a view or Mermaid versus a raster image, and how
 * generated images blend with the Page's light and dark themes. */
export const VISUAL_CHOICE_ADVICE =
  "Prefer a view or Mermaid over an image for charts, tables, flow diagrams and UI mockups: views inherit the Page's live light and dark themes, fonts and width. Reserve images for photos, screenshots of external software and raster artwork. When you generate a diagram or illustration as an image, export it on a transparent background with neutral translucent surfaces rather than an opaque page color, and pair light and dark files with dark_asset_id. Do not embed a dark-themed third-party chart screenshot on a Page when you have the data: plot the numbers in a view and link the source.";

export const IMAGE_TRANSFER_PATHS = `- For a workspace image you can read in Codex, Claude Code, Kilo, OpenCode or another client with HTTP access to Pages, call create_page_asset_upload with page_id and content_type. POST the raw bytes to upload_url with the returned headers.
- For a chat attachment, call create_page_asset_upload with page_id and the client-supplied file alone. ChatGPT uses openai/fileParams for this handoff. A generated image also needs to be available to the tool as a file. A chat preview or a sandbox path alone cannot transfer it.
- If the attachment URL is refused, use the byte upload above when the original file is readable and Pages is reachable. Otherwise give the person the Page link and ask them to use Insert image in the browser. That action uploads and inserts the image. Read the Page back to confirm placement.`;

export const MEDIA_GUIDES = Object.freeze([
  {
    path: "/llms/assets-and-sources.txt",
    title: "Assets and sources",
    description: "Upload bytes, name sources, update and pin inputs.",
    body: assetsGuide,
  },
  {
    path: "/llms/views.txt",
    title: "Rendering and views",
    description:
      "Choose how to display data and build theme-aware JavaScript views with hosted libraries.",
    body: viewsGuide,
  },
  {
    path: "/llms/figures.txt",
    title: "Editorial figures",
    description: "Compare and trace series with React, Plot, D3 and Semiotic.",
    body: figuresGuide,
  },
  {
    path: "/llms/libraries.txt",
    title: "Hosted view libraries",
    description: "Exact bare import specifiers served by this deployment's view catalog.",
    body: librariesGuide,
  },
  {
    path: "/llms/components.txt",
    title: "View components and icons",
    description: "Import shadcn controls and Lucide icons in a React view.",
    body: componentsGuide,
  },
  {
    path: "/llms/anywidget.txt",
    title: "Anywidget",
    description: "Bring an existing AFM widget, stylesheet, binary data or child models.",
    body: anywidgetGuide,
  },
  {
    path: "/llms/vega-lite.txt",
    title: "Vega-Lite",
    description: "Chart specifications connected to named Parquet sources.",
    body: vegaGuide,
  },
]);

export function mediaGuideIndex(origin: string) {
  return MEDIA_GUIDES.map(
    ({ path, title, description }) => `- ${link(origin, path, title)}: ${description}`,
  ).join("\n");
}

function mediaGuideLinks(origin: string, excludePath: string) {
  return MEDIA_GUIDES.filter(({ path }) => path !== excludePath)
    .map(({ path, title }) => `- ${link(origin, path, title)}`)
    .join("\n");
}

/** What a guide's text depends on beyond its origin: the deployment settings
 * that decide which capabilities it may teach. `renderLinks` is
 * `renderLinksEnabled(env)` (worker/render-links.ts); off, no media guide
 * teaches `set_view`'s `preview` link or `read_page`'s `render` argument,
 * which `read_page` then refuses. */
export type MediaGuideSettings = { renderLinks: boolean };

export function mediaGuide(
  path: string,
  origin: string,
  settings: MediaGuideSettings = { renderLinks: false },
) {
  const guide = MEDIA_GUIDES.find((entry) => entry.path === path);
  if (!guide) return null;
  return `# Pages: ${guide.title}\n\nThese instructions describe the API supported by this deployment. Code examples use the HTTP tool envelope; in MCP, call the named tool with its arguments object. Replace angle-bracket placeholders with returned values. Do not send example placeholders literally.\n\n${guide.body(origin, settings)}\n\n## Related guides\n\n- ${link(origin, "/llms.txt", "Pages entry point and authentication")}\n${mediaGuideLinks(origin, guide.path)}\n`;
}

function assetsGuide(origin: string) {
  const counter = 'export default { render({ el }) { el.textContent = "Count: 0"; } };';
  return `An asset is immutable, content-addressed bytes stored on this Page. A source is a Page-scoped name whose revisioned record points to an asset, with the asset's media type. Neither storing nor naming an asset places anything in the document.

## Write a text source

For JavaScript, CSS, JSON or a small CSV you hold as text, send the content in set_source as text, with its media_type: ${INLINE_SOURCE_MEDIA_TYPES.map((type) => `\`${type}\``).join(", ")}. No upload is needed:
${edit("create-counter-module", [textSource("counter-module", "Counter module", "text/javascript", counter)])}
${INLINE_LIMITS}. Pages stores the text as it would store an upload of the same UTF-8 bytes, with the same checks: JavaScript, CSS and CSV must be non-empty UTF-8 without NUL bytes, and JSON must parse. The same bytes get the same asset_id, which read_page with source_id returns along with the inline text (bounded by max_bytes, with truncated: true if larger). On set_source, name defaults to source_id (or keeps the existing name on update) and omitting source_revision creates like null (refused with stale_source if the source already exists). One batch can write several sources, such as a module entry and its imports. Use an upload, below, for Parquet, images, audio, binary data and text over the limit.

## Upload a file

To inspect an existing image, take its asset_id from read_page's image outline and pass it with the same page_id or project_id to read_asset. The MCP result contains the image itself.

For an image upload, choose the path available in this session:

${IMAGE_TRANSFER_PATHS}

After an agent upload returns asset_id, call read_page for the latest revision. Pass the receipt's insert operation and descriptive alt text to edit_page, then confirm the asset_id and alt text with read_page. A stale_revision on insertion only requires a fresh read and edit with a new nonce. Reuse the stored asset.

For a workspace file, request an upload capability on the destination Page. For example, to upload a Parquet dataset:
${call("create_page_asset_upload", { page_id: "<page_id>", content_type: "application/vnd.apache.parquet", source: { source_id: "daily", name: "Daily usage" } })}
POST that file's raw bytes to the returned upload_url using the returned headers. Use the returned example command as a template. Do not send multipart or base64, and do not send your account credential to that URL. With source, the transfer also creates the named source and returns source_id and source_revision. Omit source to store bytes alone. A capability expires within ten minutes; request a new one if it expires. Identical bytes reuse the same asset ID.

Supported view input types are ${OUTPUT_ASSET_TYPES.map((type) => `\`${type}\``).join(", ")}. For nested objects, lists and settings, write UTF-8 JSON as an application/json source. Readers can inspect the fields and original JSON in the browser’s Sources pane. For tabular records, upload Parquet, or write a CSV as a text/csv source, whose header and first rows the Sources pane shows. ${DATA_FORMAT_ADVICE} Use application/octet-stream for untyped bytes. The main guide covers image, Parquet and CSV insertion. For a client-attached image, Parquet file or file declared as application/json or text/csv, pass the attachment in file. For WAV, untyped bytes, or JavaScript or CSS over the text limit, request an upload_url with the matching content_type and POST the bytes.

Independent files can request capabilities and upload in parallel. For Parquet or CSV, send the returned insert operation to place a table. A named upload gives you a table that follows the source on refresh. An unnamed upload gives you a table pinned to those bytes. JSON, JavaScript, CSS, WAV and binary upload receipts have insert:null: use sources and a view to display them.

## Refresh an existing source

To publish a new version of counter-module, send set_source again with the new text and the source's current source_revision. The write that created it returned source_revision "1" in result.edits; without that receipt, read the source:
${call("read_page", { page_id: "<page_id>", source_id: "counter-module" })}
If that revision is "1", the refresh looks like this. Use the revision you actually have.
${edit("refresh-counter-001", [textSource("counter-module", "Counter module", "text/javascript", counter.replace("0", "1"), "1")])}
An uploaded source refreshes the same way, with the replacement's asset_id in place of text and media_type. The receipt's result.edits entry gives the new source_revision, so the next refresh needs no read. A stale_source refusal means another edit won: it carries the current source_revision. Read the source again and decide whether to update it. Reuse a nonce for an exact retry and choose a new nonce for a changed request.

## Derive a source from another

To filter, sort or summarize a Parquet source, give set_source \`derive\` in place of text or asset_id. Pages computes the result, stores it as a Parquet source, and computes it again whenever the input changes. Bind tables and views to it by source_id like any other source:
${edit("derive-daily-001", [
  {
    op: "set_source",
    source_id: "daily",
    name: "Daily pass rate",
    derive: {
      from: "runs",
      where: [{ column: "model", op: "eq", value: "Sol" }],
      every: { column: "started_at", step: "day", last: 30 },
      aggregate: [
        { fn: "mean", column: "pass", as: "pass_rate" },
        { fn: "count", as: "runs" },
      ],
    },
  },
])}
Steps run in this order, each optional: where; aggregate, with group_by and every; select; sort; first or last.

- where: every condition must hold. op is ${FILTER_OPS.map((op) => `\`${op}\``).join(", ")}; \`in\` takes values, \`null\` and \`not_null\` take neither, the rest take value. Compare dates to an ISO date or time.
- group_by: a list of columns. every: \`{column, step, last}\` with step ${DERIVE_STEPS.join(", ")}, in UTC. last is optional: 30 keeps the latest 30 steps in every group, counted back from the latest one with rows after where, and leaves out a group with no rows in them. Each step from the first to the last gets a row in each group. A step with no rows is null in every aggregate, count included: a gap, not a zero.
- aggregate: a list of \`{fn, column, as}\`, fn ${DERIVE_AGGREGATES.join(", ")}. A boolean column counts as 1 and 0, so its mean is a rate. Without group_by or every the result is one row, for one overall number; with no rows to count, count is 0 and the rest is null.
- select: the columns to keep, without aggregate. sort: a list of \`{column, order}\`, order asc or desc.
- first or last: how many rows to keep from one end of the whole result. With both group_by and every, sort by an aggregate first.

There is no relative date; use every.last for "the latest 30 days". The input is an uploaded Parquet source on the same Page, not CSV and not another derived source. Up to ${MAX_DERIVED_PER_SOURCE} sources can derive from one input.

A write that changes an input returns \`derived\` on that edit: each recomputed source with its new source_revision. If the new input gives no result, such as a missing column, the write still lands and that entry carries a \`problem\`. Tables and views then say why instead of showing old rows, until the input or the definition is fixed. read_page with source_id returns the definition as derive, plus input_revision and any problem. To change a definition, write it back without those two.

Deriving is not a permission: anyone who can read the Page can read the input too. To share a summary without its input, copy the derived source to another Page with source_from. That copies the current result alone, without the definition, and it doesn't update.

## Name bytes you uploaded earlier

If your upload receipt has only an asset_id and the Page still needs a new source, use set_source with the asset_id, a new source_id, a display name and source_revision:null. You can also resubmit the same bytes with source on the upload. Identical bytes reuse the asset. A single edit_page batch can register several sources. Send view and body edits in their own batches.

## Sharing sources and components across Pages

To copy any named source (JavaScript module, CSS, JSON, CSV, Parquet, WAV, or binary) from a readable Project or Page onto your Page with provenance tracking, pass source_from on set_source:
${edit("install-component-001", [{ op: "set_source", source_id: "pareto-quadrant", source_from: { project_id: "<project_id>", source_id: "pareto-quadrant", revision: "1" } }])}
Use the inspected source_revision as source_from.revision ("1" here). Omit it to copy the latest version. Use page_id instead of project_id to copy from a Page. On create, name defaults to the upstream source's name. Pages copies the underlying asset to your Page, stores upstream: { from, source_id, revision, asset_id }, and derives modified on read (true when local bytes diverge from the copied asset_id). Editing the local copy preserves upstream and flips modified to true. Running set_source with source_from on a pristine copy fast-forwards it cleanly; on a locally modified copy (modified: true), Pages refuses with 409 modified_source so local tailoring is not silently overwritten—inspect the diff and merge, or pass replace_modified: true to replace it and reset modified to false. To promote a local improvement back up to the canonical Project component, write to the Project with text or asset_id rather than source_from.

## Datasets from another Page or Project

To chart a Parquet dataset that is on another Page or a Project, don't download it. Read its asset_id from that Page's or Project's source, then add asset_from with that Page's or Project's id to the set_source on your Page:
${edit("reuse-daily-001", [{ ...source("daily", "Daily usage"), asset_id: "<asset_id read from the other source>", asset_from: "<other Page's or Project's id>" }])}
Pages copies the dataset to your Page under the same asset_id first. You need read access to the other Page or Project. Only Parquet copies.

## Following and pinning

A binding {"source_id":"counter-module"} follows current bytes. Adding "revision":"1" selects that retained source version. History holds the newest ${SOURCE_HISTORY_LIMIT} states: a pin is not a permanent archive. For a dataframe that must name immutable data directly, use its asset_id form.

A live table's table_id works as a source_id in a view's data or a dataframe, without a revision: the picture follows each edit to its rows. See ${link(origin, "/llms/tables.txt", "Live tables")}.

## Images and theme matching

${VISUAL_CHOICE_ADVICE}

Images can be inserted directly from an asset. A Parquet or CSV dataframe can use asset_id or a source binding; an edit that sets a binding takes the source's media_type, while a CSV asset_id needs media_type text/csv. There is no generic render-any-media block or direct WAV player block. For custom combinations, follow ${link(origin, "/llms/views.txt", "Rendering and views")}.
`;
}

function librariesGuide(origin: string) {
  const componentSet = new Set(Object.keys(viewComponents));
  const core = standardImports.filter((name) => !componentSet.has(name));
  const ui = standardImports.filter((name) => componentSet.has(name));
  const list = (names: readonly string[]) => names.map((name) => `- \`${name}\``).join("\n");
  return `Exact bare import specifiers served by this deployment's view catalog. \`read_page\` also returns this array as \`libraries\` when called with \`views: true\` or \`view_id\`.

Import names match exactly: subpaths such as \`d3/array\` and relative paths fail.

## Libraries

${list(core)}

## Upstream documentation

Use these references for APIs and examples. For Pages views, use the exact import names listed above. Upstream examples may use additional packages or newer APIs.

- [Semiotic agent guide](https://semiotic.nteract.io/llms.txt) and [chart reference](https://semiotic.nteract.io/api/charts) for XY, ordinal, and network charts.
- [Observable Plot marks and transforms](https://observablehq.com/plot/api) and [D3 API](https://d3js.org/api) for charts, scales, projections, and brushing.
- [Plotly JavaScript figure reference](https://plotly.com/javascript/reference/) for traces, layout, and interactions.
- [MapLibre GL JS API](https://maplibre.org/maplibre-gl-js/docs/API/) and [MapLibre style specification](https://maplibre.org/maplibre-style-spec/) for maps and layers.
- [TopoJSON Client API](https://github.com/topojson/topojson-client/tree/v3.1.0#api-reference) for features, borders, and neighbors.
- [React API](https://react.dev/reference/react), [Lucide React icons](https://lucide.dev/guide/packages/lucide-react), and [KaTeX supported functions](https://katex.org/docs/supported.html).

## Audio excerpts

Import WaveSurfer from \`wavesurfer.js\` to draw and seek through a waveform. Add the optional Regions plugin from \`wavesurfer.js/dist/plugins/regions.esm.js\` for draggable time intervals. Bind the recording as a Page source, load its bytes with \`await wave.loadBlob(new Blob([await model.get("recording").arrayBuffer()], {type:"audio/wav"}))\`, and call \`wave.destroy()\` on disposal. Match the Blob type to your source. This example reads the whole source and accepts clips up to 5 MiB. For longer recordings, bind an excerpt or use a CORS-enabled media URL that the reader can access. With a media URL, supplying precomputed peaks and duration lets WaveSurfer draw the waveform without decoding the entire recording. Start playback from a reader gesture.

\`\`\`js
import WaveSurfer from "wavesurfer.js";
import Regions from "wavesurfer.js/dist/plugins/regions.esm.js";

export async function render({ el, model, signal }) {
  const bytes = await model.get("recording").arrayBuffer();
  if (signal.aborted) return;
  const container = document.createElement("div");
  const replay = document.createElement("button");
  replay.textContent = "Replay excerpt";
  replay.disabled = true;
  el.append(container, replay);
  const wave = WaveSurfer.create({ container });
  signal.addEventListener("abort", () => wave.destroy(), { once: true });
  const regions = wave.registerPlugin(Regions.create());
  try {
    await wave.loadBlob(new Blob([bytes], { type: "audio/wav" }));
    if (signal.aborted) return;
    const clip = regions.addRegion({ start: 0, end: Math.min(1, wave.getDuration()), color: "rgba(30,160,140,0.25)" });
    replay.onclick = () => clip.play(true);
    replay.disabled = false;
  } catch (error) {
    if (signal.aborted) return;
    wave.destroy();
    throw error;
  }
}
\`\`\`

[WaveSurfer documentation and examples](https://wavesurfer.xyz/) · [Regions API](https://wavesurfer.xyz/docs/modules/plugins_regions.html)

## Street maps

Import \`maplibre-gl\` for a pannable WebGL map. Its controls stylesheet and worker load with the library. Give the map container an explicit height, pass a CORS-enabled HTTPS style URL (and retain the provider attribution), and return a cleanup function that calls \`map.remove()\`. A D3 histogram can update an existing map layer with \`map.setFilter\` on each brush event. Test rendering in a browser with WebGL.

## Plotly in both themes

Plotly can't parse the frame's oklch() colors, so convert each token with a one-pixel canvas and relayout on a theme change.

\`\`\`js
import Plotly from "plotly.js";

function rgb(color) {
  const context = Object.assign(document.createElement("canvas"), { width: 1, height: 1 })
    .getContext("2d", { willReadFrequently: true });
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
  return \`rgba(\${r}, \${g}, \${b}, \${a / 255})\`;
}
export async function render({ el, host }) {
  const trace = { type: "bar", x: ["Mon", "Tue", "Wed"], y: [4, 7, 5] };
  function layout({ styles }) {
    const color = (token) => rgb(styles.variables[token]);
    return {
      height: 300,
      paper_bgcolor: "transparent",
      plot_bgcolor: "transparent",
      font: { color: color("--foreground") },
      colorway: [color("--primary")],
      xaxis: { gridcolor: color("--border") },
      yaxis: { gridcolor: color("--border"), zerolinecolor: color("--border") },
      hoverlabel: { bgcolor: color("--card"), font: { color: color("--card-foreground") } }
    };
  }
  await Plotly.newPlot(el, [trace], layout(host.getContext()), { responsive: true });
  const unsubscribe = host.onContextChange(context => Plotly.relayout(el, layout(context)));
  return () => { unsubscribe(); Plotly.purge(el); };
}
\`\`\`

## Map boundaries

Bind a TopoJSON file as a data source (here, \`boundaries\`). Choose the named object from the file. For a GeometryCollection, \`feature\` returns a GeoJSON FeatureCollection; \`mesh\` with the filter below draws each border shared by two districts once. For a GeoJSON source, pass its features through the same districtFeature helper. Omit the mesh and set a stroke on Plot.geo to outline the districts.

If a Mercator map fills the frame and the districts shrink to a dot, check polygon winding before changing the projection or zoom. RFC 7946 specifies counterclockwise exterior rings. D3 spherical projections (including Plot’s Mercator) expect clockwise exteriors for regions smaller than a hemisphere. With the exterior wound the other way, D3 measures the rest of the globe as the district’s interior. A reading above 2π steradians (half the globe) flags this for district-sized polygons. Check each polygon separately and reverse its holes along with its exterior. For regions that can cover a hemisphere or more, choose winding from the intended interior instead of using this size check.

[D3 spherical geometry](https://d3js.org/d3-geo) · [RFC 7946 polygon rings](https://www.rfc-editor.org/rfc/rfc7946#section-3.1.6)

\`\`\`js
import { geoArea } from "d3";
import { feature, mesh } from "topojson-client";
import * as Plot from "@observablehq/plot";

function districtRings(rings) {
  const exterior = { type: "Polygon", coordinates: [rings[0]] };
  return geoArea(exterior) > 2 * Math.PI
    ? rings.map(ring => [...ring].reverse())
    : rings;
}

function districtFeature(f) {
  const g = f.geometry;
  if (g?.type === "Polygon")
    return { ...f, geometry: { ...g, coordinates: districtRings(g.coordinates) } };
  if (g?.type === "MultiPolygon")
    return { ...f, geometry: { ...g, coordinates: g.coordinates.map(districtRings) } };
  return f;
}

export async function render({ model, el }) {
  const topology = await model.get("boundaries").json();
  const districts = topology.objects.districts;
  const geo = feature(topology, districts);
  const features = geo.type === "FeatureCollection" ? geo.features : [geo];
  const areas = { type: "FeatureCollection", features: features.map(districtFeature) };
  const borders = mesh(topology, districts, (a, b) => a !== b);
  el.append(Plot.plot({
    projection: { type: "mercator", domain: areas },
    marks: [Plot.geo(areas, { fill: "lightblue" }), Plot.geo(borders, { stroke: "currentColor" })],
  }));
}
\`\`\`

## UI components

See ${link(origin, "/llms/components.txt", "View components and icons")} for named exports and React examples.

${list(ui)}

See ${link(origin, "/llms/views.txt", "Rendering and views")} for saving, placing and theming views, and ${link(origin, CHECK_VIEW_PATH, "check-view.mjs")} to dry-run a view locally.`;
}

const comparisonAdvice =
  "Choose the composition that best answers the reader’s question. Show the values needed to check the claim without hovering. Label units and denominators. Use a common scale for like quantities and distinguish different units. Keep the evidence legible on a phone. A Slider can explore a numeric threshold or time. For named choices, FigureControls from `@/components/ui/figure` uses an underline by default. Keep the comparison visible as the selection changes.";

function figuresGuide(origin: string) {
  return `Choose the simplest form that makes the claim clear. State the claim in the Page text and give Figure a numbered source caption. Each module stands alone. ${link(origin, "/llms/views.txt", "Save and place a view")}.

## Compare two metrics with Plot

${comparisonAdvice}

Bind a CSV or JSON array as \`results\`. Give each row a distinct run label and numeric Tasks and Minutes, with the highlighted run last. FigurePlot redraws on width or draw changes.

\`\`\`js
import { useState } from "react";
import { createRender, useData } from "@nteract/view";
import * as Plot from "@observablehq/plot";
import { Figure, FigureHeader, FigurePlot, FigureReadout } from "@/components/ui/figure";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "@/components/ui/select";

export function Compare({ rows, highlight = rows.at(-1)?.run }) {
  const [metric, select] = useState("Tasks");
  const label = (d) => d.run + " " + d[metric];
  return (
    <Figure>
      <FigureHeader title="Run comparison" />
      <Select value={metric} onValueChange={select}>
        <SelectTrigger aria-label="Plot metric"><SelectValue /></SelectTrigger>
        <SelectContent>{["Tasks", "Minutes"].map((m) => <SelectItem key={m} value={m}>{m}</SelectItem>)}</SelectContent>
      </Select>
      <FigurePlot draw={(width) => Plot.plot({
        width, height: 132, marginLeft: 80, x: { grid: true, label: null, ticks: 4 }, y: { domain: rows.map((d) => d.run), label: null },
        color: { type: "identity" }, marks: [
          Plot.barX(rows, { y: "run", x: metric, fill: (d) => (d.run === highlight ? "var(--figure-accent)" : "var(--figure-muted)") }),
          Plot.tip(rows, Plot.pointerY({ y: "run", x: metric, title: (d) => metric + " · " + label(d) })),
        ],
      })} />
      <FigureReadout aria-live="polite">{rows.map((d) => d.run + ": " + d.Tasks + " tasks in " + d.Minutes + " minutes").join(" · ")}</FigureReadout>
    </Figure>
  );
}
export default { render: createRender(() => <Compare rows={useData("results")} />) };
\`\`\`

## Reuse a Project figure

Save the module above on the Project as \`team-figures\`, then copy it and bind the Page’s \`scores\`. Substitute your IDs and the module’s \`source_revision\` for "1". Send each line alone in edit_page with the current revision and a fresh nonce.

\`\`\`jsonl
{"op":"set_source","source_id":"runs","source_from":{"project_id":"<project_id>","source_id":"team-figures","revision":"1"}}
{"op":"set_view","view_id":"comparison","module":{"source_id":"runs"},"data":{"results":{"source_id":"scores"}}}
{"op":"insert_node","type":"view","attrs":{"view_id":"comparison"}}
\`\`\`

For custom layouts, add \`"imports":{"team-figures":{"source_id":"runs"}}\` to set_view, then \`import { Compare } from "team-figures"\` and render \`<Compare rows={rows} highlight="Tuned" />\`. ${link(origin, "/llms/assets-and-sources.txt", "Update a Project copy")}.

## Use color consistently

Keep direct labels and patterns legible in grayscale.

- Peers: pair \`var(--figure-1)\` through \`var(--figure-4)\` with names, shapes or line styles. Keep colors stable across panels and filters.
- Emphasis: \`var(--figure-accent)\` for focus, \`var(--figure-muted)\` for context and \`var(--figure-ink)\` for text or rules. For a hollow bar use \`fill:"none", stroke:"var(--figure-muted)", inset:1\`.
- Pair --figure-positive and --figure-negative with +/− signs.

Override on Figure. Set Plot color:{type:"identity"} for CSS color accessors.

## Compare two lines with Plot and D3

D3 uses Plot’s scale for a shared cursor. Keep draw stable on hover. Label the lines directly. The slider supports touch and keyboard use.

\`\`\`js
import { useCallback, useLayoutEffect, useState } from "react";
import { createRender } from "@nteract/view";
import * as Plot from "@observablehq/plot";
import { pointer, select } from "d3";
import { Figure, FigureHeader, FigurePlot, FigureReadout } from "@/components/ui/figure";

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun"];
const series = [
  { name: "East", color: "var(--figure-1)", values: [54, 62, 61, 74, 82, 86] },
  { name: "West", color: "var(--figure-2)", values: [66, 68, 65, 70, 72, 73], dash: "4,3" },
];
function Trend() {
  const last = months.length - 1;
  const [i, choose] = useState(last);
  const [cursor, setCursor] = useState(null);
  useLayoutEffect(() => {
    if (!cursor) return;
    const x = cursor.scale.apply(i);
    cursor.line.attr("x1", x).attr("x2", x);
  }, [cursor, i]);
  const draw = useCallback((width) => {
    const svg = Plot.plot({
      width, height: 182, marginRight: 48, style: { fontFamily: "inherit" },
      x: { label: null, ticks: months.map((_, j) => j), tickFormat: (j) => months[j] },
      y: { label: null, grid: true, ticks: 4, tickFormat: (n) => n + "%" },
      marks: series.flatMap((s) => [
        Plot.lineY(s.values, { stroke: s.color, strokeDasharray: s.dash }),
        Plot.text([s.name], { x: last, y: s.values[last], text: (d) => d, dx: 8, textAnchor: "start", fill: s.color }),
      ]),
    });
    const x = svg.scale("x"), [a, b] = svg.scale("y").range;
    const line = select(svg).append("line").attr("y1", a).attr("y2", b).attr("stroke", "var(--figure-muted)").attr("pointer-events", "none");
    setCursor({ line, scale: x });
    select(svg).on("pointermove", (e) => choose(Math.max(0, Math.min(last, Math.round(x.invert(pointer(e, svg)[0]))))));
    return svg;
  }, [last]);
  const label = months[i] + ", " + series.map((s) => s.name + " " + s.values[i] + "%").join(", ");
  return (
    <Figure>
      <FigureHeader title="On-time deliveries" meta="Monthly share" />
      <FigurePlot draw={draw} />
      <FigureReadout style={{ display: "flex", gap: 18 }}>
        <span style={{ width: "4ch" }}>{months[i]}</span>
        {series.map((s) => <span key={s.name} style={{ color: s.color }}>{s.name} <strong style={{ color: "var(--figure-ink)" }}>{s.values[i]}%</strong></span>)}
      </FigureReadout>
      <label style={{ display: "grid", gridTemplateColumns: "max-content minmax(0,1fr)", gap: 12, alignItems: "center", maxWidth: 360 }}>
        Month <input type="range" min={0} max={last} value={i} aria-valuetext={label} onChange={(e) => choose(e.target.valueAsNumber)} />
      </label>
    </Figure>
  );
}
export default { render: createRender(Trend) };
\`\`\`

## Trace a series with Semiotic

Prefer native axes. For custom ticks, reserve label width and use whiteSpace:"nowrap" so 90% stays on one line. Keep the same values available by pointer and keyboard. FigureReadout defaults to aria-live="off" for frequent pointer updates.

\`\`\`js
import { useState } from "react";
import { createRender } from "@nteract/view";
import { LineChart } from "semiotic/xy";
import { Figure, FigureHeader, FigureReadout } from "@/components/ui/figure";

function Trace() {
  const data = [32, 48, 43, 58, 65].map((score, step) => ({ score, step }));
  const [i, select] = useState(data.length - 1);
  return (
    <Figure>
      <FigureHeader title="Validation score" meta="Percent" />
      <LineChart data={data} xAccessor="step" yAccessor="score" stroke="var(--figure-accent)" responsiveWidth height={180} />
      <input type="range" aria-label="Step" min={0} max={data.length - 1} value={i} aria-valuetext={"Step " + i + " · " + data[i].score + "%"} onChange={(e) => select(e.target.valueAsNumber)} />
      <FigureReadout>Step {i} · {data[i].score}%</FigureReadout>
    </Figure>
  );
}
export default { render: createRender(Trace) };
\`\`\`

## Show a distribution

FigureKey takes a CSS color and a mark (square, hatched, dot, line or dashed).

\`\`\`js
import { createRender } from "@nteract/view";
import * as Plot from "@observablehq/plot";
import { Figure, FigureHeader, FigureLegend, FigureKey, FigurePlot } from "@/components/ui/figure";

function Distribution() {
  const mixed = "var(--figure-1)", extreme = "var(--figure-2)";
  const data = [18, 14, 13, 19, 36].map((count, i) => ({ count, wins: String(i) }));
  return (
    <Figure>
      <FigureHeader title="Wins per task" meta="Four attempts" />
      <FigureLegend><FigureKey color={mixed}>Mixed (1–3)</FigureKey><FigureKey color={extreme}>None or all (0, 4)</FigureKey></FigureLegend>
      <FigurePlot draw={(width) => Plot.plot({
        width, height: 180, marginBottom: 40, color: { type: "identity" }, x: { label: "Wins", type: "band" }, y: { label: "Tasks", grid: true },
        marks: [
          Plot.barY(data, { x: "wins", y: "count", tip: true, ariaLabel: (d) => d.wins + " wins · " + d.count + " tasks", fill: (d) => (["0", "4"].includes(d.wins) ? extreme : mixed) }),
          Plot.text(data, { x: "wins", y: "count", text: "count", dy: -9 }),
        ],
      })} />
    </Figure>
  );
}
export default { render: createRender(Distribution) };
\`\`\`

## Before-and-after comparison SVG with D3

Direct-labeled horizontal comparison bars let readers verify every claim without hovering. Pair \`var(--muted-foreground)\` for the baseline with \`var(--figure-accent)\` for the updated run and \`var(--foreground)\` + \`var(--output-ui-font)\` for legible labels in both themes.

\`\`\`js
import { createRender } from "@nteract/view";
import { max, scaleLinear } from "d3";
import { Figure, FigureHeader } from "@/components/ui/figure";

const stages = [
  { name: "Cold start", before: 420, after: 180 },
  { name: "Query", before: 290, after: 165 },
  { name: "Render", before: 140, after: 95 },
];
function BeforeAfter() {
  const w = 520, left = 88, row = 42, h = stages.length * row + 24;
  const x = scaleLinear([0, max(stages, (d) => Math.max(d.before, d.after)) || 1], [left, w - 68]);
  return (
    <Figure>
      <FigureHeader title="Stage p95 latency" meta="ms · Before vs. after" />
      <svg viewBox={"0 0 " + w + " " + h} style={{ width: "100%", fontFamily: "var(--output-ui-font)" }} fontSize="12">
        {stages.map((d, i) => {
          const y = 8 + i * row;
          const pct = Math.round(((d.after - d.before) / d.before) * 100);
          return (
            <g key={d.name} transform={"translate(0," + y + ")"}>
              <text x={left - 8} y={16} textAnchor="end" fill="var(--foreground)">{d.name}</text>
              <rect x={left} y={0} width={x(d.before) - left} height={11} rx={2} fill="var(--muted-foreground)" opacity={0.45} />
              <text x={x(d.before) + 6} y={9} fill="var(--muted-foreground)">{d.before} ms</text>
              <rect x={left} y={14} width={x(d.after) - left} height={11} rx={2} fill="var(--figure-accent)" />
              <text x={x(d.after) + 6} y={23} fill="var(--foreground)" fontWeight="600">{d.after} ms ({pct}%)</text>
            </g>
          );
        })}
      </svg>
    </Figure>
  );
}
export default { render: createRender(BeforeAfter) };
\`\`\``;
}

function componentsGuide(origin: string) {
  const rows = Object.entries(viewComponents).map(
    ([path, names]) => `| \`${path}\` | ${names.map((name) => `\`${name}\``).join(", ")} |`,
  );
  return `Import shared shadcn controls by their usual paths and Lucide icons by name from \`lucide-react\`. Pages resolves these names through the view's catalog. See ${link(origin, "/llms/libraries.txt", "Hosted view libraries")} for every import path available on this deployment.

| Import path | Named exports |
| --- | --- |
${rows.join("\n")}

## Choose the right control

Use hosted controls from \`@/components/ui/*\` instead of hand-styling raw \`<button>\` or \`<Badge>\` elements as clickable pill bubbles (\`border-radius: 999px\`). Shipped controls match the Page's \`rounded-md\` radius, focus ring, keyboard navigation, and light/dark theme automatically:

| Interaction | Control |
| --- | --- |
| Tabbed panels | \`Tabs\` (\`TabsList\`, \`TabsTrigger\`, \`TabsContent\`) from \`@/components/ui/tabs\` |
| Segmented single- or multi-choice filter | \`ToggleGroup\` (\`ToggleGroupItem\`, \`variant="outline"\`) from \`@/components/ui/toggle-group\` |
| Binary on/off setting | \`Switch\` + \`Label\` from \`@/components/ui/switch\` and \`@/components/ui/label\` |
| Mutually exclusive list of options | \`RadioGroup\` (\`RadioGroupItem\`) from \`@/components/ui/radio-group\` |
| Multi-select filter or boolean flag | \`Checkbox\` + \`Label\` from \`@/components/ui/checkbox\` and \`@/components/ui/label\` |
| Numeric threshold or range | \`Slider\` from \`@/components/ui/slider\` |
| Compact single choice | \`Select\` from \`@/components/ui/select\` |

Reserve \`Badge\` for non-interactive status labels and \`Button\` for one-shot actions (reset, export, bookmark).

For grouped chart controls and a compact header, see ${link(origin, "/llms/figures.txt", "editorial figures")} (\`@/components/ui/figure\`).

## A binary chart setting

Pair a Switch with a visible Label. Here the reader can change the scale while exploring a metric.

\`\`\`js
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";

function ScaleControl({ logScale, onLogScaleChange }) {
  return (
    <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
      <Switch id="log-scale" checked={logScale} onCheckedChange={onLogScaleChange} />
      <Label htmlFor="log-scale">Log scale</Label>
    </div>
  );
}
\`\`\`

## Filter a chart

Use a single-thumb Slider for a numeric cutoff. Pass a one-element array as its value and unpack the array in onValueChange. For a category filter, give Checkbox a visible label and use onCheckedChange to update the selection. Filter the chart rows from the same React state.

\`\`\`js
const [minimum, setMinimum] = useState(0);
const [openOnly, setOpenOnly] = useState(false);
const controls = (
  <div>
    <Slider aria-label="Minimum score" min={0} max={100} value={[minimum]} onValueChange={([value]) => setMinimum(value)} />
    <Checkbox id="open-only" checked={openOnly} onCheckedChange={(value) => setOpenOnly(value === true)} />
    <Label htmlFor="open-only">Open weights only</Label>
  </div>
);
const visible = rows.filter((row) => row.score >= minimum && (!openOnly || row.open));
\`\`\`

## A searchable multi-select picker

Use PopoverTrigger with asChild around a Button that reports the selection count. Inside PopoverContent, keep an Input for search, a scrollable checkbox list, and ordinary buttons for bulk selection. Give every checkbox a visible label. Use DropdownMenu inside the popover for discrete filter commands. DropdownMenuSubTrigger and DropdownMenuSubContent open a nested list of choices. Keep query, filter and selected IDs in the view so changing the query preserves the selection.

For keyboard search, compose CommandInput, CommandList, CommandEmpty and CommandItem inside a Command. Give each item a stable value and use onSelect to update the selected ID. Use Select for a fixed single-choice layer, Dialog with DialogTitle for details, and TooltipProvider around labeled toolbar buttons with TooltipTrigger asChild.

Floating panels stay within the iframe. Prefer inline controls (\`Tabs\`, \`ToggleGroup\`, \`Toggle\`, \`Switch\`, \`RadioGroup\`, \`Accordion\`, \`Collapsible\`, \`Textarea\`, \`Separator\`, \`Progress\`, and \`Notice\` with default \`variant="card"\`) when a compact view does not need a floating overlay; use \`Skeleton\` for known loading shapes and \`Spinner\` only in tight spaces. \`CollapsibleTrigger\` is unstyled by default, so wrap a \`Button\` with \`asChild\` or style it directly.

When a view does use \`Popover\`, \`Select\`, \`DropdownMenu\`, or \`Dialog\`, give the container enough height for the picker, constrain the panel width and height to the available viewport, and make the list scroll. For hover tooltips that must overhang a short iframe, use \`host.setTooltip?.(...)\` as shown in ${link(origin, "/llms/views.txt", "Rendering and views")}. Save and load need a storage choice: React state lasts for one mount, while a preset intended to survive remounts can be supplied as a Page source.

## A bookmark button

Save this JavaScript (JSX compiles automatically) as the entry source of a module view. Clicking the button updates its accessible pressed state, icon and label. Each reader starts with a fresh selection when the view mounts.

\`\`\`js
import { useState } from "react";
import { createRender } from "@nteract/view";
import { Bookmark, BookmarkCheck } from "lucide-react";
import { Button } from "@/components/ui/button";

function BookmarkButton() {
  const [saved, setSaved] = useState(false);
  const Icon = saved ? BookmarkCheck : Bookmark;
  return (
    <Button variant="outline" aria-pressed={saved} onClick={() => setSaved((value) => !value)}>
      <Icon aria-hidden />
      {saved ? "Bookmarked" : "Bookmark"}
    </Button>
  );
}

export default { render: createRender(BookmarkButton) };
\`\`\`

The controls load their styles in the frame and follow the Page theme. For custom layout, use CSS and the frame's semantic variables such as \`--border\` and \`--foreground\`. The catalog compiles the Tailwind utilities used by the shipped components. Chart libraries load independently of the controls and icons.

Use ${link(origin, "/llms/check-view.mjs", "check-view.mjs")} to check the module before uploading it. See ${link(origin, "/llms/views.txt", "Rendering and views")} for saving and placing the view, theme tokens and cleanup.`;
}

/** The views guide's section on render links (worker/render-links.ts,
 * viewer/render-page.ts), for a deployment with them on. The widget states
 * and what each widget's message holds are viewer/widget-report.ts's
 * `renderWidgets`; a blocked view's causes are the unavailable projections
 * of viewer/view-store.ts and the chart check of viewer/view-draw.ts. */
const renderSection = () => `
## See what a view draws

check-view.mjs is the check before upload; a render link is the check after. Each set_view receipt carries preview: { url, expires_at, hint }, which draws that saved view, placed or not. Open it, fix and save again if needed, then place the view. For the whole Page, or one view with view_id, ask read_page with only these arguments:
${call("read_page", { page_id: "<page_id>", render: "link" })}
A link is read-only, needs no sign-in, opens once (that browser can then reload it) and lasts at most ten minutes. Its url carries a token: don't paste it into a Page, a comment or a log. Project content gets no link.

Wait until data-render-state on the root element reads settled or failed, then read the JSON in script#pages-render-report. error is null or { code, message }. widgets lists { kind, id, state, message, height }, where a view's id is its view_id and message explains a failure:

- drawn: it drew.
- failed: it threw, its data didn't load, or its renderer didn't load.
- blocked: the view is missing, unreadable, refused by the chart check, or past the Page's view limit.
- waiting: it hadn't finished 20 seconds after the draw.

Then take a screenshot, with the viewport at least the report's document.height so every frame paints. To check the other theme, add theme=dark or theme=light to the query, before the #, and reload.
`;

function viewsGuide(origin: string, { renderLinks }: MediaGuideSettings) {
  return `For inline prose figures, use \`<Sparkline />\`, \`<Stat />\` or \`<Text />\` (${link(origin, "/llms/rich-content.txt", "Rich content")}). For a Parquet or CSV table, use insert_node with type dataframe. For a static chart, use a ${link(origin, "/llms/vega-lite.txt", "Vega-Lite")} \`spec\`. For anything interactive, write a JavaScript view. Prefer a view or Mermaid over an image (${link(origin, "/llms/assets-and-sources.txt", "image advice")}).

## Quick start

JSX compiles automatically; TypeScript does not. Export through \`createRender\`: a bare \`export default function App()\` fails. Bound data is not a prop: read it with \`useData("<alias>")\`.

\`\`\`js
import { useState } from "react";
import { createRender, useData } from "@nteract/view";
import * as Plot from "@observablehq/plot";
import { Figure, FigureHeader, FigurePlot } from "@/components/ui/figure";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";

function App() {
  const rows = useData("results") ?? [];
  const [activeOnly, setActiveOnly] = useState(false);
  const shown = activeOnly ? rows.filter((r) => r.active) : rows;
  return (
    <Figure>
      <FigureHeader title="Score by cost" meta={shown.length + " of " + rows.length + " runs"} />
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <Switch id="active" checked={activeOnly} onCheckedChange={setActiveOnly} />
        <Label htmlFor="active">Active only</Label>
      </div>
      <FigurePlot draw={(width) => Plot.plot({
        width, height: 220, x: { label: "Cost (USD)" }, y: { label: "Score", grid: true },
        marks: [Plot.dot(shown, { x: "cost", y: "score", fill: "var(--figure-accent)", tip: true })],
      })} />
    </Figure>
  );
}
export default { render: createRender(App) };
\`\`\`

Send three separate \`edit_page\` requests — never mix \`set_source\`, solo \`set_view\`, and body ops (\`insert_node\` / Markdown) in one batch. Pass the latest revision (\`r…\`) and a fresh nonce each time (\`results\` is the data alias; \`scores\` is a Page source):

1. Save the module: \`{"op":"set_source","source_id":"app","media_type":"text/javascript","text":"<module>"}\`
2. Save the view: \`{"op":"set_view","view_id":"explorer","module":{"source_id":"app"},"data":{"results":{"source_id":"scores"}}}\`
3. Place it: \`{"op":"insert_node","type":"view","attrs":{"view_id":"explorer"}}\`

Check the Page read's \`project_sources\` for a reusable renderer first. To copy one, replace step 1 with \`{"op":"set_source","source_id":"app","source_from":{"project_id":"<project_id>","source_id":"<source_id>","revision":"<source_revision>"}}\` and bind the aliases it expects.

Next: ${link(origin, "/llms/figures.txt", "Editorial figures")} for chart recipes and color, ${link(origin, "/llms/components.txt", "View components and icons")} for controls. Use hosted controls, not hand-styled \`<button>\` pills.

## Data and state

A view is a module plus a model. \`data\` binds sources to model keys and \`state\` gives other keys initial JSON values.

- \`useData("name")\` returns Parquet or CSV rows, parsed JSON, or text, and redraws when the source changes.
- \`useModelState("key")\` returns \`[value, setValue]\` for a key in \`state\`.
- \`useLocalState("key")\` is for hover and other values that must never sync.

State is local unless \`set_view\` declares it in \`persistence\`: \`{"threshold":{"scope":"shared"}}\` syncs across editors and reloads; \`{"region":{"scope":"channel","name":"filters.region"}}\` links \`useChannel("region")\` to \`<Text channel="filters.region" />\` for strings or \`<Stat channel="filters.region" />\` for numbers (${link(origin, "/llms/rich-content.txt", "Rich content")}; channels start unset until written, not from \`state\`). Either rule takes \`type\`; channels also take \`mode: "read"\`. \`read_page\` with \`view_id\` returns \`live_state: { shared, channels }\` (untrusted data).

Batch \`set_view_state\` ops in state-only \`edit_page\` calls. Optional \`expected\` mirrors \`patch\`. Either target updates the channel.

- View key — \`view_id:"map"\`, \`patch:{region:"West"}\` or \`reset:["region"]\`.
- Channel — \`channel:"filters.region"\`, \`patch:{value:"West"}\` or \`reset:["value"]\`.

\`reset_state: true\` on \`set_view\` resets shared keys, not channels.

Without React, export \`render({ model, el, signal, host })\`, which may return a cleanup function. Listen for \`change:<name>\`; a view that doesn't listen starts again when its data changes:

\`\`\`js
import * as Plot from "@observablehq/plot";
export async function render({ model, el, signal }) {
  const draw = async () => {
    const file = model.get("activity");
    const stale = () => signal.aborted || file !== model.get("activity");
    try {
      const table = await file.parquet();
      if (!stale()) el.replaceChildren(Plot.barY(table, { x: "day", y: "people" }).plot());
    } catch (error) {
      if (!stale()) throw error;
    }
  };
  model.on("change:activity", draw);
  await draw();
}
\`\`\`

A newer file ends reads of the old one, so ignore a stale read's error. An uncaught error stops the view and shows its message.

\`model.get(name)\` is a file: await \`.parquet()\`, \`.csv()\`, \`.json()\`, \`.text()\` or \`.arrayBuffer()\`. \`.csv()\` gives row objects; \`.parquet()\` gives a table that Plot takes directly, with \`toArray()\` for rows. Dates are UTC \`Date\` objects — never render a \`Date\` directly in JSX (throws React #31) or concatenate it into labels (prints long local-timezone strings and shifts UTC dates); format with \`d instanceof Date ? d.toISOString().slice(0, 10) : String(d)\` for JSX and \`Plot.barY\`/\`barX\` band axes, or use \`Plot.rectY\`/\`rectX\` with an interval and \`type: "utc"\` scale. Missing values are null, and 64-bit integers past ±(2^53 − 1) make a BigInt column. A table holds up to 250,000 rows and 256 columns. Whole-file reads are at most 5 MiB each and 32 MiB per view; \`.slice(start, end).arrayBuffer()\` reads only those bytes. Prefer Parquet over CSV, whose types are inferred (${link(origin, "/llms/assets-and-sources.txt", "formats and uploads")}). For an existing widget, \`stylesheet\`, \`as: "bytes"\` or child \`models\`, see ${link(origin, "/llms/anywidget.txt", "Anywidget")}.

## Shared channels driving live prose

Drive inline \`<Text channel="..." />\` and \`<Stat channel="..." />\` figures in the surrounding Page from a real interactive chart or figure (avoid standalone control-only iframes). Always pass the local alias from \`persistence\` to \`useChannel("<alias>")\`, not the dotted global channel name:

\`\`\`js
import { createRender, useChannel, useModel } from "@nteract/view";
import * as Plot from "@observablehq/plot";
import { Figure, FigureControls, FigureHeader, FigurePlot } from "@/components/ui/figure";

const REGIONS = [
  { region: "North", total: 16800, delta: 0.18 },
  { region: "South", total: 11200, delta: 0.14 },
  { region: "West", total: 21500, delta: 0.17 },
];
function RegionFigure() {
  const model = useModel();
  const [region] = useChannel("region");
  const active = REGIONS.find((r) => r.region === region)?.region ?? "North";
  const choose = (next) => {
    const row = REGIONS.find((r) => r.region === next);
    if (!row) return;
    model.set("region", row.region);
    model.set("total", row.total);
    model.set("delta", row.delta);
    model.save_changes();
  };
  return (
    <Figure>
      <FigureHeader title="Regional volume" meta={"Selected: " + active} />
      <FigureControls label="Region" options={REGIONS.map((r) => r.region)} value={active} onValueChange={choose} />
      <FigurePlot draw={(width) => Plot.plot({
        width, height: 150, marginLeft: 56, x: { grid: true, label: "Visits" }, y: { label: null },
        marks: [Plot.barX(REGIONS, { y: "region", x: "total", fill: (d) => d.region === active ? "var(--figure-accent)" : "var(--figure-muted)", tip: true })],
      })} />
    </Figure>
  );
}
export default { render: createRender(RegionFigure) };
\`\`\`

Every key in \`persistence\` must have a matching default in \`state\` on \`set_view\`:
${edit("save-region-picker", [
  {
    op: "set_view",
    view_id: "region-picker",
    module: { source_id: "region-picker-js" },
    state: { region: "North", total: 16800, delta: 0.18 },
    persistence: {
      region: { scope: "channel", name: "filters.region", type: "string" },
      total: { scope: "channel", name: "summary.total", type: "number" },
      delta: { scope: "channel", name: "summary.delta", type: "number" },
    },
  },
])}
Because channels start unset until written, initialize all linked channels in one state-only \`edit_page\` call so inline prose renders values immediately instead of dashes:
${edit("init-region-channels", [
  { op: "set_view_state", channel: "filters.region", patch: { value: "North" } },
  { op: "set_view_state", channel: "summary.total", patch: { value: 16800 } },
  { op: "set_view_state", channel: "summary.delta", patch: { value: 0.18 } },
])}
Then reference them in Page Markdown: \`Active region: <Text channel="filters.region" weight="bold" /> with <Stat channel="summary.total" format="compact" weight="bold" /> visits (<Stat channel="summary.delta" format="percent" /> YoY).\`.

## Interactive controls with FigureControls

Pass \`options\` to \`FigureControls\` for a single underline choice, or pass child controls (\`ToggleGroup\`, \`Switch\`, \`Slider\`, \`Select\`) directly inside \`<FigureControls>...</FigureControls>\` to lay out a responsive toolbar above \`<FigurePlot>\`. Never hand-style raw \`<button>\` pill or bubble selector rows—use \`FigureControls\`, \`Tabs\`, \`ToggleGroup\`, or \`Select\` from \`@/components/ui/*\`:

\`\`\`js
import { useState } from "react";
import { createRender, useData } from "@nteract/view";
import * as Plot from "@observablehq/plot";
import { Figure, FigureControls, FigureHeader, FigurePlot } from "@/components/ui/figure";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

function Explorer() {
  const rows = useData("results") ?? [];
  const [metric, setMetric] = useState("score");
  const [tier, setTier] = useState("all");
  const [showBaseline, setShowBaseline] = useState(true);
  const shown = rows.filter((r) => (tier === "all" || r.tier === tier) && (showBaseline || !r.baseline));
  return (
    <Figure>
      <FigureHeader title="Run explorer" meta={shown.length + " runs"} />
      <FigureControls label="Metric" options={[{ value: "score", label: "Score" }, { value: "latency", label: "Latency (ms)" }]} value={metric} onValueChange={setMetric} />
      <FigureControls>
        <ToggleGroup type="single" size="sm" variant="outline" aria-label="Tier" value={tier} onValueChange={(v) => v && setTier(v)}>
          <ToggleGroupItem value="all">All</ToggleGroupItem>
          <ToggleGroupItem value="prod">Prod</ToggleGroupItem>
        </ToggleGroup>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <Switch id="baseline" checked={showBaseline} onCheckedChange={setShowBaseline} />
          <Label htmlFor="baseline">Include baseline</Label>
        </div>
      </FigureControls>
      <FigurePlot draw={(width) => Plot.plot({
        width, height: 180, marginLeft: 84, color: { type: "identity" }, x: { grid: true, label: null }, y: { label: null },
        marks: [Plot.barX(shown, { y: "run", x: metric, fill: (d) => (d.baseline ? "var(--figure-muted)" : "var(--figure-accent)"), tip: true })],
      })} />
    </Figure>
  );
}
export default { render: createRender(Explorer) };
\`\`\`

## Choose a charting library

| Visual | Import |
| --- | --- |
| Bars, lines, areas, dots, heatmaps, facets, choropleths | \`@observablehq/plot\` |
| Slopegraphs, annotations, custom layouts | SVG with \`d3\` |
| Networks and flows | \`semiotic/network\`: \`SankeyDiagram\`, \`ForceDirectedGraph\`, \`ChordDiagram\`, \`TreeDiagram\`, \`Treemap\`, \`CirclePack\` |
| Rich XY charts | \`semiotic/xy\`: \`LineChart\`, \`AreaChart\`, \`Scatterplot\`, \`BubbleChart\`, \`Heatmap\`, \`WaterfallChart\` |
| Distributions and categories | \`semiotic/ordinal\`: \`BarChart\`, \`GroupedBarChart\`, \`StackedBarChart\`, \`BoxPlot\`, \`ViolinPlot\`, \`SwarmPlot\`, \`DotPlot\`, \`RidgelinePlot\` |
| 3D, scientific, zoom and pan | \`plotly.js\` |
| Street maps, boundaries | \`maplibre-gl\`, \`topojson-client\` |
| Flowcharts, sequence, state, ER, Gantt | \`pele\`, or a fenced mermaid block in the Page |

\`Plot.plot(...)\` returns a DOM element: inside JSX, mount it with \`<FigurePlot draw={(width) => Plot.plot(...)} />\`. \`SankeyDiagram\` takes \`nodes\` (\`{id}\`) and \`edges\` (\`{source, target, value}\`). Label values and units so a reader can check the claim without hovering.

A view can import the names in ${link(origin, "/llms/libraries.txt", "Hosted view libraries")}, a name bound in \`imports\`, or an https: URL. Names match exactly: \`d3/array\` and relative paths fail. set_view refuses a view whose static import can't load, naming each one. To share a component between views, save it once as a source and bind it: \`"imports":{"activity-controls":{"source_id":"controls"}}\` allows \`import { ChoiceGroup } from "activity-controls"\`.

## Custom SVG with D3

Compute scales and layouts with \`d3\` and render the SVG in JSX:

\`\`\`js
import { createRender, useData, useHost } from "@nteract/view";
import { max, scaleBand, scaleLinear } from "d3";
import { Figure, FigureHeader } from "@/components/ui/figure";

function RankedBars() {
  const host = useHost();
  const rows = (useData("metrics") ?? []).map((d) => ({ ...d, value: parseFloat(d.value) })).filter((d) => d.label && d.value >= 0).sort((a, b) => b.value - a.value);
  const w = 540, left = 110, h = rows.length * 26 + 12;
  const x = scaleLinear([0, max(rows, (d) => d.value) || 1], [left, w - 42]);
  const y = scaleBand(rows.map((d) => d.label), [6, h - 6]).padding(0.24);
  const tip = (e, d) => host.setTooltip?.({ x: e.clientX, y: e.clientY, title: d.label, rows: [{ key: "Value", value: String(d.value) }] });
  return (
    <Figure>
      <FigureHeader title="Ranked values" />
      <svg viewBox={"0 0 " + w + " " + h} style={{ width: "100%" }} fill="currentColor" fontSize="12" onPointerLeave={() => host.setTooltip?.(null)}>
        {rows.map((d, i) => (
          <g key={d.label} transform={"translate(0," + y(d.label) + ")"} onPointerMove={(e) => tip(e, d)}>
            <text x={left - 8} y={y.bandwidth() / 2} dy="0.35em" textAnchor="end">{d.label}</text>
            <rect x={left} width={x(d.value) - left} height={y.bandwidth()} rx="3" fill={i ? "var(--figure-muted)" : "var(--figure-accent)"} />
            <text x={x(d.value) + 6} y={y.bandwidth() / 2} dy="0.35em">{d.value}</text>
          </g>
        ))}
      </svg>
    </Figure>
  );
}
export default { render: createRender(RankedBars) };
\`\`\`

For transitions, brushes or force layouts, let D3 own the DOM. Read the bound file from the model, bind its rows with \`.data(rows, key)\`, and join again when the source changes. The key keeps each row's element across updates:

\`\`\`js
import { max, scaleBand, scaleLinear, select } from "d3";

export async function render({ model, el, signal }) {
  const svg = select(el).append("svg").style("width", "100%").attr("fill", "currentColor").attr("font-size", 12);
  let rows = [];
  const draw = () => {
    const w = Math.max(300, el.clientWidth), left = 110, h = rows.length * 26 + 12;
    const x = scaleLinear([0, max(rows, (d) => d.value) || 1], [left, w - 42]);
    const y = scaleBand(rows.map((d) => d.label), [6, h - 6]).padding(0.24);
    svg.attr("viewBox", [0, 0, w, h].join(" "));
    const bars = svg.selectAll("g").data(rows, (d) => d.label).join((enter) => {
      const g = enter.append("g");
      g.append("rect").attr("x", left).attr("rx", 3).attr("fill", "var(--primary)");
      g.append("text").attr("x", left - 8).attr("dy", "1em").attr("text-anchor", "end").text((d) => d.label);
      return g;
    });
    bars.attr("transform", (d) => "translate(0," + y(d.label) + ")");
    bars.select("rect").attr("width", (d) => x(d.value) - left).attr("height", y.bandwidth());
  };
  const load = async () => {
    const file = model.get("metrics");
    const stale = () => signal.aborted || file !== model.get("metrics");
    try {
      const next = await file.csv(); // Parquet: (await file.parquet()).toArray()
      if (stale()) return;
      rows = next.map((d) => ({ ...d, value: parseFloat(d.value) })).filter((d) => d.label && d.value >= 0);
      draw();
    } catch (error) {
      if (!stale()) throw error;
    }
  };
  model.on("change:metrics", load);
  const resize = new ResizeObserver(draw);
  resize.observe(el);
  signal.addEventListener("abort", () => resize.disconnect());
  await load();
}
\`\`\`

\`host.setTooltip?.(...)\` draws above the frame, so a short chart never clips it. Coordinates are the event's \`clientX\` and \`clientY\`; row keys and values are strings. Clear it with null.

## Match the Page appearance

The frame follows the Page's light or dark theme. Let text and axes inherit currentColor, pair each surface with its text color, and check both themes. The CSS variables are ${OUTPUT_STYLE_VARIABLES.join(", ")}. Inside Figure, also use --figure-1 through --figure-4 for series, --figure-accent for emphasis and --figure-muted for context.

CSS needs no code to follow the theme. Canvas and WebGL do: read \`host.getContext()\`, which returns \`{ theme, styles: { variables } }\`, and redraw in \`host.onContextChange(listener)\`, which returns an unsubscribe function. Colors arrive as oklch() strings; the Plotly recipe in ${link(origin, "/llms/libraries.txt", "Hosted view libraries")} converts them.

## Save and place

Each kind of document takes its own request: one set_view alone; set_source and delete_source together; or body edits such as insert_node and insert_markdown together. ${INLINE_LIMITS}. To update a view, read it and send the complete set_view with its revision as view_revision; omit view_revision to create. A Page holds up to ${MAX_VIEWS} views.

To put a view between two passages, give insert_node the node_id of the top-level node it follows, from the outline or a receipt. Markdown can't place a view: \`[View: explorer]\` is how read_page shows one, and writing it makes plain text. Omit after_node_id to append, or pass null for the start of the Page:
${edit("place-between", [place("explorer")])}
Inserts after the same node read in reverse order, so for a new Page, append insert_node and insert_markdown alternately in one batch.

## Frame limits

- No eval or new Function. Scripts, fetch, images and media may use any https: host; fetch needs CORS that allows Origin: null. Workers load only from a blob, and nested frames are refused.
- The frame grows to the body's height by itself. Don't set a height on the view or scroll inside it. Content below the body, such as an open menu, is cut off, so prefer inline controls.
- set_view checks imports but never runs the view. A view that throws shows its message on the Page, and no tool returns it to you, so check it first.

## Dry-run locally

With Node 20.6+, ${link(origin, CHECK_VIEW_PATH, "check-view.mjs")} mounts the view against local files, switches the theme and checks cleanup:

\`\`\`sh
curl -sS ${origin}${CHECK_VIEW_PATH} -o check-view.mjs
node check-view.mjs app.js --data results=scores.csv --import activity-controls=controls.js
\`\`\`

Add \`--state '{...}'\` for initial state, \`--bytes clip=clip.wav\` for an \`as: "bytes"\` key, and \`--json\` for a machine-readable report. It is not a sandbox: the view runs with your file and network access, so check only code you trust.
${renderLinks ? renderSection() : ""}
## Update and recover

A followed source updates every view bound to it. New data reaches the mounted view in place; new code, imports, styles or state start it again. Add \`"revision":"3"\` to a binding to pin it. If view.snapshot is present, read_asset shows a saved picture of the view, which doesn't prove a fresh render.

- Retry an unknown outcome with the same nonce and payload. If only placement failed, retry the placement, not the view.
- stale_view or stale_source: read it again and reconcile before a new request.
- unknown_source or unknown_source_revision: the binding names a source or a pin this Page doesn't hold.
- unknown_view on insert_node: save the view first.
`;
}

function anywidgetGuide(origin: string, { renderLinks }: MediaGuideSettings) {
  const counter = {
    op: "set_view",
    view_id: "counter",
    title: "Local counter",
    module: { source_id: "counter-module" },
    state: { count: 0 },
    view_revision: null,
  };
  const binary = {
    op: "set_view",
    view_id: "audio",
    title: "Recording",
    module: { source_id: "audio-module" },
    stylesheet: { source_id: "audio-style" },
    data: { audio: { source_id: "recording", as: "bytes" } },
    view_revision: null,
  };
  return `Every JavaScript view on Pages runs an [Anywidget Front-End Module](https://anywidget.dev/en/afm/) inside an isolated iframe. Write new views with \`@nteract/view\` (${link(origin, "/llms/views.txt", "Rendering and views")}). Use this page to bring an existing AFM widget.

## State and local model

Pass initial JSON values in \`state\` beside \`module\`:

\`\`\`js
export default {
  render({ model, el, signal }) {
    const button = document.createElement("button");
    const update = () => { button.textContent = "Count: " + model.get("count"); };
    model.on("change:count", update);
    button.addEventListener("click", () => {
      model.set("count", model.get("count") + 1);
      model.save_changes();
    }, { signal });
    update();
    el.append(button);
    return () => { model.off("change:count", update); button.remove(); };
  }
};
\`\`\`

Write the module as source \`counter-module\` (\`text/javascript\`), save the view, and place it:
${edit("create-counter-001", [counter])}
${edit("place-counter-001", [place("counter")])}
Read back the view and Page outline. In a browser, check that the counter appears and increments. That browser check establishes rendering; successful storage alone does not.${renderLinks ? ` To open the saved view or the whole Page in a browser with no sign-in, follow ${link(origin, "/llms/views.txt", "See what a view draws")}.` : ""}

## CSS, binary bytes, and JSON values

Attach a \`text/css\` source with \`stylesheet\`. By default, a \`data\` entry delivers a file object (\`.parquet()\`, \`.csv()\`, \`.json()\`, \`.text()\`, \`.arrayBuffer()\`). Add \`as: "bytes"\` to receive a \`DataView\` directly on \`model.get(key)\` (up to 5 MiB), or \`as: "json"\` to receive the parsed JSON value synchronously:
${edit("create-audio-001", [binary])}

\`\`\`js
export default {
  render({ model, el }) {
    const bytes = model.get("audio"); // DataView
    const url = URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
    const player = document.createElement("audio");
    player.controls = true;
    player.src = url;
    el.append(player);
    return () => {
      player.pause();
      player.removeAttribute("src");
      player.load();
      player.remove();
      URL.revokeObjectURL(url);
    };
  }
};
\`\`\`

## Composition and lifecycle

- **Exports**: default ESM export is an AFM object (\`{ initialize?, render }\`) or async factory, or a named \`render\` function. \`initialize\` runs once before \`render\`; returned cleanup functions run on disposal.
- **Model events**: \`model.get/set/on/off\` operate locally. \`model.on("change:<key>", fn)\` fires synchronously on set; bare \`model.on("change", fn)\` fires once per microtask batch. \`save_changes()\` persists changed keys declared in \`persistence\` on the root model; every other key, and every child model, stays local. \`send()\` logs a warning and is a no-op, because Pages has no Python kernel.
- **Child widgets**: optional \`models\` maps child IDs to \`{ module, stylesheet?, state?, data? }\`. Reference them from \`state\` as \`"anywidget:<id>"\` and resolve them via \`host.getWidget(id)\` or \`host.getModel(id)\`.
- **Imports and updates**: static imports follow the same catalog and \`imports\` rules as every view. A followed \`data\` source updating delivers a new value and fires \`change:<key>\` (and \`change\`) when the view listens; otherwise the view remounts.

For pinning, updating, theme tokens, and retrying, see ${link(origin, "/llms/views.txt", "Rendering and views")}.
`;
}

function vegaGuide(origin: string, { renderLinks }: MediaGuideSettings) {
  const view = {
    op: "set_view",
    view_id: "daily-chart",
    title: "Daily usage",
    spec: {
      width: "container",
      data: { name: "usage" },
      mark: "bar",
      encoding: {
        x: { field: "day", type: "temporal" },
        y: { field: "count", type: "quantitative" },
      },
    },
    data: { usage: { source_id: "daily" } },
    view_revision: null,
  };
  return `Pages renders interactive Vega-Lite v6 charts in an isolated output frame. Upload a Parquet file with day and count columns and register it as source daily using ${link(origin, "/llms/assets-and-sources.txt", "Assets and sources")}. A chart's dataset may be a Parquet or a CSV source. The chart specification stays in the view; the dataset stays in its source.

## Create and place a chart
${edit("create-daily-chart-001", [view])}
After creation succeeds, use the latest Page revision in a separate request:
${edit("place-daily-chart-001", [place("daily-chart")])}
The spec's data.name is a chart-local name; the outer data map binds it to a Page source. Here usage and daily are deliberately different. Match every name read by spec exactly, with no missing or extra bindings. A source can feed multiple charts or a dataframe with different presentations.

## Supported behavior

Data references may be named datasets ({"name":"usage"}, bound to a Page source in data) or small inline data.values (spec <= 64 KiB, data omitted or {}). Inline datasets maps and URL data loading are not supported. Charts support interactive params (point and interval selections, bind: "scales" pan/zoom, and bound sliders, dropdowns, radios, and checkboxes), hover tooltips, transforms, and multi-view compositions.

Single-panel specs fill the Page column automatically when \`width\` is \`"container"\` or omitted; avoid hardcoded narrow pixel widths (such as \`520\`) that leave dead whitespace. Prefer vertical stacking (\`vconcat\` with a shared x-axis, or separate full-width views) over cramped side-by-side \`hconcat\` panels. Use \`quantitative\` or \`temporal\` x-axes (not \`ordinal\`) when intervals are uneven (for example, years \`0, 10, 20, 35, 50\`).

A spec is limited to ${VIEW_SPEC_MAX_BYTES / 1024} KiB and each dataset to ${CHART_MAX_ROWS.toLocaleString("en-US")} input rows. Data-dependent or Vega-Lite compile errors appear when drawing, so verify in a browser after reading back the saved view${renderLinks ? `, as ${link(origin, "/llms/views.txt", "See what a view draws")} describes` : ""}.

To refresh data, upload a replacement Parquet file and update source daily with its observed source_revision. The chart follows without a view edit. To change the chart configuration, read view_id:daily-chart and send the complete set_view using its revision as view_revision. Bind {source_id, revision} to pin a retained source version; history retention still applies.

See ${link(origin, "/llms/views.txt", "Rendering and views")} for identity, placement, batching and error recovery.
`;
}
