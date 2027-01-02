// What agents are told about rich content. The MCP server instructions read
// markdownRules(); /llms.txt reads the full guide in this
// module, so an agent learns about every mark, block and diagram language the
// editor offers people. The lists derive from marks.json, features.json and
// shared/code-languages.ts; rich-content-guide.test.mjs fails when one of
// them gains an entry this module can't describe.
import featureFile from "./features.json" with { type: "json" };
import { HIGHLIGHT_COLORS, TEXT_COLORS, MARK_REGISTRY } from "./marks.ts";
import { ICON_COLORS, ICON_NAMES } from "./icon-catalog.ts";
import { CODE_LANGUAGES, DIAGRAM_LANGUAGE } from "../shared/code-languages.ts";
import { OUTLINE_MAX_ITEMS } from "./read-content.ts";

export type GuideMarkRegistry = { marks: readonly { name: string }[] };
export type GuideFeatureFile = { features: readonly { blocks?: readonly string[] }[] };

/**
 * Markdown for each inline mark in marks.json.
 */
export const MARK_SYNTAX: Readonly<Record<string, string>> = Object.freeze({
  link: "[text](url)",
  em: "*italic*",
  strong: "**bold**",
  strike: "~~strike~~",
  color: '<span data-text-color="green">+12%</span>',
  highlight: '<mark data-color="yellow">highlight</mark>',
  code: "`code`",
});

/**
 * Markdown for each block type, in reading order. Every block a features.json
 * feature lists needs an entry.
 */
export const BLOCK_SYNTAX: readonly (readonly [string, string])[] = Object.freeze([
  ["heading", "# … ###### headings"],
  ["unordered-list-item", "- bulleted lists"],
  ["ordered-list-item", "1. numbered lists"],
  ["task-list-item", "- [ ] / - [x] task lists"],
  ["blockquote", "> quotes"],
  [
    "callout",
    '<Callout tone="neutral|info|success|warning|destructive|accent" icon="…|none">…</Callout> editable callout containers holding full Markdown blocks (paragraphs, headings, lists, code, inline components); omit tone for neutral, omit icon for the tone\'s default Lucide icon, or pass icon="none" to hide it (set_node accepts attrs {tone, icon} with or without match_text; pass icon: "default" or null to restore the tone default)',
  ],
  ["table", "pipe tables (the first row is the header; |:---:| aligns a column)"],
  ["horizontal-rule", "--- rules"],
  [
    "footnote-ref",
    "[^label] footnote references with one-line [^label]: note definitions (or edit_page set_footnote with a lowercase UUID v4 note_id)",
  ],
  ["inline-math", "$x^2$ inline LaTeX"],
  ["display-math", "$$ on separate lines around display LaTeX"],
  [
    "icon",
    '<Icon name="…" /> or <Icon name="…" color="muted|success|warning|destructive|info|accent" /> inline Lucide icons; leading - <Icon name="…" /> swaps a bullet list item\'s marker (also settable via set_node attrs {icon, icon_color})',
  ],
  [
    "component",
    '<Sparkline source="…" column="…" /> (optional by; where="column=value"; type="line|bar"; color) and <Stat source="…" column="…" agg="last|first|mean|median|sum|min|max|count" /> (optional by, where, format="number|compact|percent|usd", color) inline figures that follow a Parquet or CSV source on this Page. <Text source="runs" column="model" /> and <Badge source="runs" column="status" /> select the last nonblank string (optional agg="first|last", by, where). <Badge text="Beta" color="info" /> draws a static inline pill. <Stat channel="demo.count" />, <Text channel="demo.team" />, <Badge channel="demo.status" />, and <Sparkline channel="demo.series" /> follow a shared number, string (or {text, color} for Badge), or numeric array instead of a source. Missing or mismatched values draw a dash. Stat and Text inherit typography and accept weight="bold|normal" and color; Stat also accepts format; Sparkline accepts type="line|bar" and color; Badge accepts color. <User id="user:…" /> and <Agent slug="…" owner="user:…" /> are inline mention chits allowed in prose, table cells and comments; read_page returns a resolved profiles map for authorized mentioned users',
  ],
  ["code-block", "fenced code blocks with a language"],
]);

/**
 * Block types with no Markdown form, and the node operation that writes
 * each. A feature block needs an entry here or in BLOCK_SYNTAX.
 */
export const NODE_OPERATIONS: readonly (readonly [string, string])[] = Object.freeze([
  [
    "dataframe",
    'insert_node with type "dataframe" and attrs {asset_id, title} shows an uploaded Parquet or CSV dataset as a table (add media_type text/csv for a CSV asset); attrs {binding: {source_id, revision?}, title?} follows a Parquet or CSV source or pins a retained revision; omit media_type, which the edit takes from it. A revision pin draws only while the history of the source still holds that revision (its newest 50 states), so a table that must keep its data names the dataset with asset_id. set_node with its node_id and attrs changes either reference in place, without match_text',
  ],
  ["view", 'insert_node with type "view" and attrs {view_id} places a view defined by set_view'],
]);

const markNames = (marks: GuideMarkRegistry = MARK_REGISTRY): string[] =>
  marks.marks.map((mark) => mark.name);

/**
 * Throws when a registry entry has no agent write path here: Markdown syntax,
 * or for a block, a node operation. Runs at import, so a new mark or feature
 * block can't ship without agent guidance.
 */
export function checkCoverage(
  marks: GuideMarkRegistry = MARK_REGISTRY,
  features: GuideFeatureFile = featureFile,
): void {
  const unmarked = markNames(marks).filter((name) => !Object.hasOwn(MARK_SYNTAX, name));
  if (unmarked.length) throw Error(`No agent syntax for marks: ${unmarked.join(", ")}`);
  const known = new Set([...BLOCK_SYNTAX, ...NODE_OPERATIONS].map(([type]) => type));
  const blocks = features.features
    .flatMap((feature) => feature.blocks ?? [])
    .filter((type) => !known.has(type));
  if (blocks.length) throw Error(`No agent write path for blocks: ${blocks.join(", ")}`);
}
checkCoverage();

const inlineList = () => markNames().map((name) => MARK_SYNTAX[name]);
const blockList = () => BLOCK_SYNTAX.map(([, syntax]) => syntax);

const join = (items: readonly string[]) => `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
const diagram = `A \`\`\`${DIAGRAM_LANGUAGE} code block renders as a diagram for people (its language must be exactly ${DIAGRAM_LANGUAGE})`;

/** How to link to a heading (model/heading-anchors.ts), in one sentence. */
export function headingLinks() {
  return "Link to a heading with [text](#anchor), using the anchor read_page's outline reports for it, or [text](/p/<page_id>#anchor) for a heading on another Page; people go straight to it.";
}

/** How to link another Page or a Project (viewer/page-chits.ts), in a few
 * sentences. A bare link, whose text is its URL, draws for each person as a
 * chit with the target's current title; a label freezes one title for
 * everyone. */
export function pageLinks() {
  return "To link another Page or a Project, write its full URL as an autolink, <https://…/p/<page_id>> (a result's url may add the title after the id; either opens the Page) or <https://…/project/<project_id>>: each person sees it as a chip with the title they can see now, or Page unavailable, so a rename never leaves it stale. Write [label](url) only when the sentence needs other words, and don't turn an autolink into [Title](url). Its stored text is the URL, so match_text and selected_text use the URL, not the title people see.";
}

/** The Markdown Pages accepts, as scannable bullets. */
export function markdownSyntax() {
  return [
    "Pages stores Markdown as native rich text:",
    `- **Inline marks:** ${join(inlineList())}. Text colors: ${TEXT_COLORS.join(", ")}. Each has a lighter variant, e.g. <span data-text-color="green" data-variant="light">+4%</span>. For muted notes use <span data-text-color="gray" data-variant="light">note</span>. Background highlights: ${HIGHLIGHT_COLORS.join(", ")} or #rrggbb.`,
    `- **Blocks:** ${join(blockList())}.`,
    `- **Diagrams:** ${diagram}.`,
    `- **Links:** ${headingLinks()} ${pageLinks()}`,
    '- **Escaping & HTML:** Prices such as $5 and $10 stay literal. Use <Callout>…</Callout> for callouts, <span data-text-color="green"> for text color, <mark> for highlights, <Icon /> for icons and <br> for line breaks in tables. Other raw HTML returns unsupported_markdown. Escape a literal $ or < with a backslash.',
  ].join("\n");
}

/** Where Pages Markdown differs from what an agent already writes, in a few
 * sentences. The MCP server instructions carry this; the full syntax list
 * stays in /llms.txt. */
export function markdownRules() {
  return `Pages Markdown: ${MARK_SYNTAX.color} (${TEXT_COLORS.join("/")}, data-variant="light"), ${MARK_SYNTAX.highlight} (${HIGHLIGHT_COLORS.join("/")}/#rrggbb), \`\`\`${DIAGRAM_LANGUAGE} diagrams, [text](#anchor) headings, autolinks <https://…/p/<id>> or <https://…/project/<id>> (live chips; don't label). Footnotes: [^label] + [^label]: note. Math: $x^2$ inline, $$ display. <Callout>, <Icon /> in guide; other HTML: unsupported_markdown (escape < with \\).`;
}

/** The typed fields read_page's outline entries and read_page_changes'
 * changed nodes carry, in one paragraph. Every description of them reads this
 * function, so they can't disagree. */
export function typedReadFields() {
  return `read_page's outline entries and read_page_changes' changed nodes carry typed fields beside the Markdown. node_id names a top-level node for as long as it exists: it stays the same while the node's text, marks and attributes change and nodes are added or removed around it. It is null for nodes stored beside one this version can't place, and for a paragraph of unmarked text: content a merge left with no marker of its own, as when one person deletes a paragraph while another types or puts an image into it. Text-matching operations still reach such a paragraph, and the next edit_page write beside it gives it a node_id. Two writers that do that at once can leave an empty paragraph beside it; delete_node removes it. A merge can also leave a node stored inside containers that can't hold it, as when two people indent the same list item at once. Every read shows it where it fits, and the next edit_page write beside it stores it there; its node_id almost always stays the same. A list has no marker of its own, so its id is its first item's: when that item goes (deleted, moved, or replaced by replace_nodes), the list gets a new id. A quote has its own marker. If a peer types into a node while it's deleted, the new characters survive at the end of the node before it. Their type is the name set_node and insert_node take: the stored block name (code-block, heading, dataframe), bullet-list, ordered-list or task-list for a list, and unknown for a node this version doesn't know or whose stored values it can't read, including a pages-opaque block an older build stored. attrs holds a node's own stored attributes under the names set_node and insert_node take: {level} for a heading, {language} for a code block, {asset_id, src, media_type, title} or {binding: {source_id, revision?}, media_type, title} for a dataframe on this Page, {view_id} for a view. summary holds values computed from a node's children: {items, checked_count, checked} for a task list (one boolean per direct item) and {rows, columns, align} for a table (rows counts the header row, columns is the widest row, align has one entry per column); for a view, its {title, media_type}. An outline lists at most ${OUTLINE_MAX_ITEMS} values in checked or align, with checked_truncated or align_truncated past that; read_page_changes lists all of them, and they count toward its max_bytes. A dataframe this version can't show, such as one naming another Page's asset, reads as an [Unsupported node: dataframe] paragraph with none of its stored values, and a node this version doesn't know carries node_type.`;
}

/** The targeted rich-text operations, as scannable bullets. */
export function richEditOperations() {
  return [
    "To change existing content without rewriting it, use edit_page:",
    "- `format_match`: add or remove formatting on matched text (`occurrence:n` picks one match, `all:true` formats every match in the node).",
    "- `replace_match`: replace matched text; pass `replacement_markdown` for inline formatting.",
    '- `set_node`: takes `{node_id, match_text, type?, attrs?}` (omit `match_text` for callouts and dataframes) using names `read_page` reports—checks a task (`attrs.checked`), sets a code block\'s language (`attrs.language`), restyles a callout (`attrs.tone`, `attrs.icon`), converts paragraph/heading (`type: "heading"`, `attrs.level`), or aligns a table column (`attrs.align`).',
    "- `delete_node`: removes one top-level node by `node_id` or a run through `through_node_id`, including textless nodes like rules or dataframes.",
    "- `replace_nodes`: rewrites one node or a run (`node_id` through `through_node_id`) with Markdown while keeping untouched neighbours and their comment anchors.",
    "- `move_nodes`: moves a run (`node_id` through `through_node_id`) after `after_node_id`, keeping comments attached.",
  ].join("\n");
}

/**
 * The rich-content paragraph for the MCP server instructions.
 */
export function richContentInstructions(origin: string): string {
  return `${markdownRules()} Guide: ${origin}/llms/rich-content.txt.`;
}

/** The rich-content section of /llms.txt. */
export function richContentGuide() {
  return `## Rich content

${markdownSyntax()}

### Callouts
Put \`<Callout ...>\` and \`</Callout>\` on their own lines for any multi-line body (paragraphs, headings, lists, code, or inline components):

\`\`\`markdown
<Callout tone="warning">
**Pause.** Tray 4 is empty.

- Use Tray 1.
- Check the size.
</Callout>
\`\`\`

Tones: \`neutral\` (default when omitted), \`info\`, \`success\`, \`warning\`, \`destructive\`, \`accent\`. Omit \`icon\` for the tone's default Lucide icon, pass a curated name from the list below, or pass \`icon="none"\` to hide it. Single-line shorthand (\`<Callout tone="info">Short note</Callout>\`) works only when there are no line breaks. Restyle an existing callout in place with \`edit_page\` \`set_node\` (\`attrs: {tone, icon}\`, no \`match_text\` needed; \`icon: "default"\` or \`null\` restores the tone default) without disturbing comment anchors.

### Footnotes
Write \`Result.[^timing]\` with a separate one-line definition \`[^timing]: Note text\`; Pages assigns the note a stable UUID. To address it directly, generate a lowercase UUID v4 and call \`edit_page\` \`set_footnote\` with that \`note_id\` and one paragraph of inline Markdown (inserting its reference with \`insert_markdown\` or \`replace_nodes\` in the same batch; reuse the ID to revise or cite the same note).

### Code blocks and icons
- **Code block languages** in the editor's menu: ${CODE_LANGUAGES.join(", ")}. Other languages are stored as written; known languages get syntax highlighting.
- **Curated Lucide icons** (${ICON_COLORS.join(", ")} colors): ${ICON_NAMES.join(", ")}.
  Use <Icon /> sparingly for semantic status markers and key callouts rather than every bullet. The same icon names work in X-Pages-Agent-Icon and _meta.agent.icon for custom agents and personas (built-in harnesses like Claude Code, Kilo, Codex, ChatGPT, and OpenCode already get their own brand mark).

### Diagrams and images
Mermaid diagrams render from the code block's source when people view the Page; the rendered SVG is never stored. Upload images to the Page and place them with \`insert_image\` (see /llms/images-and-datasets.txt). Its optional \`dark_asset_id\` names a second image uploaded to the same Page. \`summary.images\` includes bounded \`src\`, \`dark_src\`, \`asset_id\`, \`dark_asset_id\`, \`alt\`, \`title\`, optional \`align\`, and \`node_id\` facts; \`images_truncated\` or \`truncated\` signals omitted data. An image's \`node_id\` names its inline marker, not the top-level node holding it—pass it to \`edit_page\` \`set_image\` at the current revision to change a source or metadata (\`dark_asset_id: null\` removes the alternate).

### Native nodes without Markdown
Pages stores native nodes, not Markdown. Some nodes have no Markdown form: ${NODE_OPERATIONS.map(([, text]) => text).join("; ")} (see /llms/images-and-datasets.txt and /llms/views.txt). They read back as a line of their own: a source-bound dataframe as \`[Dataframe: <title>; source: <source_id>]\` (an asset-bound one as a labeled link), a view as \`[View: <view_id>]\`. Markdown never creates or copies them, and \`replace_nodes\` refuses with \`markdownless_node\` any range holding a dataframe, view, aside, or unknown node—exclude it or manage it with \`insert_node\`, \`move_nodes\`, \`set_node\`, and \`delete_node\`.

See /llms/reading.txt for \`node_id\` stability and typed outline fields (\`type\`, \`attrs\`, \`summary\`).

### Targeted edits
${richEditOperations()}

For interactive charts or controls, save a JavaScript view with \`set_view\` and place it with \`insert_node\` (\`module\` is a JS source, \`data\` binds sources, \`imports\` names shared JS sources). See /llms/views.txt for a working example, /llms/libraries.txt (or \`read_page\` with \`views: true\`) for host libraries, and /llms/anywidget.txt to bring an existing AFM widget.

Targeted operations keep comment anchors and untouched characters in place—prefer \`replace_match\`, \`format_match\`, and \`set_node\` over \`replace_nodes\` for small changes.
`;
}
