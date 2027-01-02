# Pages behavior reference

Current behavior of the Page host, browser viewer, Automerge storage and sync,
auth and sharing, and HTTP/MCP agent tools in this source revision. Read the
code and its colocated tests for exact contracts; this file maps them. The
protected deployed service may run an earlier revision.

All reads and writes go through Wordgard; ProseMirror is absent from the
production graph.

## Published link previews

The Page owner can open **Share → Link preview** or choose **Use as link
preview** from an expanded visual. The shortcut starts with that cover
and keeps existing publication details. The browser renders a 1200×630
PNG locally as the owner edits. Only **Publish preview** or **Update
preview** uploads the prepared image and requests publication.

- **Cover** starts with the title for a new preview. Pick an image, chart,
  Mermaid diagram, saved figure, the Page’s first screen, or a file.
  **Saved** restores a previously published cover. The first screen can
  contain private text. Review the result before publishing. Executable
  figures use a saved default render matching the view, sources and theme,
  so a reader’s interactions stay out of the card.
- **Wide** shows the published aspect ratio. **Square** simulates a center
  crop by a receiving app. **Public now** shows the last approved card.
- **Link details** holds the title (up to 160 characters), optional author
  (120) and description (400). On wider screens these appear beside the card.
- **Card layouts**
  - **Fit** (`fit`) centers the entire visual on the card with a
    small margin. Page-selected charts, diagrams and images start here.
  - **Fill** (`fill`) crops the cover edge-to-edge. Uploaded covers
    start here. Both visual-only layouts leave the title and byline to the
    receiving app's link preview.
  - **Caption** (`caption`) fits the visual above a title band. Text cards
    and older previews without a stored layout use `caption`.
  - The host requires a cover for `fit` and `fill`. Reopening a saved
    preview restores its layout.
- **Metadata & attribution:** author is explicitly supplied for publication,
  never inferred from account or document ownership. OG, Twitter, and Slack
  descriptions lead with that byline. The host records validated image
  dimensions for OG metadata (older previews without dimensions still work).
  Published HTML puts the approved title in the document title and sets explicit
  Twitter title, description, and image alt tags. A published card includes
  the deployment’s configured site name when present. Without one, it omits
  the generic site label.

When publishing an uploaded or Page-selected cover,
its uncaptioned raster also enters the existing private Page asset storage.
For an individual Page visual this is the exact raster used to compose the card,
bounded to one megapixel with a maximum 2048-pixel edge so large or tall sources fit upload limits. The publication record retains the cover asset ID,
filename and card layout for owner settings; public metadata and image routes expose only
the composed card. Reopening the editor restores that cover so text edits can
redraw it without needing the live visual or capturing changed chart data.
Previews published before source retention need one reselection and publication
to save their source. Removing the cover clears the reference on the next publication.
Render errors leave the draft editable and offer a retry; refreshing settings
after a network error preserves local edits while reading the current revision.

This does not grant document access. The separate `host/published-preview`
record is owned by the Page host, outside Automerge. Publishing and removal
require the owner and write credentials, an observed publication revision and
a nonce. The last receipt makes a lost-response retry idempotent; stale writes
are refused. Edits never update a published snapshot automatically. Trashing
and restoring a Page invalidates the snapshot's lifecycle fence, so restore
does not silently republish it.

`GET /api/link-preview?page=<id>` reads owner settings; `POST` publishes or
removes them. Anonymous readers of `/p/<id>` get OG metadata from the approved
snapshot, or generic product metadata when no preview is published. The
public `/p/<id>/preview.json` route serves only the current publication and
uses `no-store`.

`/p/<id>/preview.png?v=<revision>` serves the current published image with
`public, max-age=300`. `?v=` only names a cache entry: an older or missing
value gets the current image. The route reads R2 alone when the Page's
preview record is there (`public-previews/p/<pageId>`: the publication's
public fields and the time checked, with no owner or source cover). Slack unfurls read the same
record and pointer, so the title and description follow the windows below. The Page host is the only writer of that record. It writes it
on publish, deletes it before it stores any publication change, and deletes
it when the Page is trashed or deleted. With no record, the route asks the
host once, and the host writes it. A record older than 60 seconds is still
served, and checked with the host behind the response. Where nothing can
hold that work past the response, the check runs first and its answer is the
reply; the old record answers only if the check fails. A record older than a
day is checked before anything is served. So an image whose delete was lost
stays up until a check succeeds, and for a day at most when the host cannot
be reached. An unpublish whose delete fails is refused, not reported done.
A Project link reads a pointer to its content Page first
(`public-previews/project/<projectId>`), which the route writes and rechecks
the same way. A pointer that cannot be written does not stop the image. A
removed image returns 404. With no usable record, a lookup
or bucket read that fails or times out returns 503 with `retry-after`, not
404. A Project that moves to another content Page keeps the old pointer until
its next check. Other services may retain copies
they already fetched.
Private `meta.json`, `card.json`, assets and document routes retain their access
checks. There is no public Page mode or model-provider dependency.

The product's own pages carry the same OG and Twitter tags
([worker/site-tags.ts](worker/site-tags.ts)): `/connect`, the shell that
serves `/` and every other app route, and a Page link with no published
preview. A published preview always replaces them for its Page. The tags are
fixed text, so they are the same bytes for every caller and name nothing about
a Page or Project. Only `/` and `/connect` carry an `og:url`. The rewritten
shell has no validator and answers `Cache-Control: no-cache`.

Every shell answer also passes through
[worker/agent-shell.ts](worker/agent-shell.ts), which leaves a shell's
body as built. It adds `Link: </llms.txt>; rel="describedby"`, the header form
of the shell's own `<link>`, which `/connect` sends too. Every shell address
except `/` with no query answers `X-Robots-Tag: noindex`: each opens something
a reader signs in for, with or without a published link preview, and names an
ID or a search. A path ending in
`.txt`, `.md`, `.markdown`, `.xml`, `.json`, `.yaml`, `.yml` or `.csv` that
found no built file answers a plain-text 404 naming `/llms.txt`, never the
shell with a 200. A built file at such a path keeps its own answer.

The shell's `<noscript>` names `/connect` and `/llms.txt` and no sign-in
method, since one build serves deployments with and without API keys. The
signed-out view the script draws carries the same two links in prose, because
a reader that runs the script never sees the `<noscript>`.

Their image is the product's card, 1200x630 with `summary_large_image`, served
at `/social-card.png?v=<version>`. The version is the start of the image's
sha256, so a new card is a new URL to services that kept the old one.
[scripts/social-card.mjs](scripts/social-card.mjs) draws the card with Chromium
and writes it, as an 8-bit palette PNG, to
[shared/social-card.ts](shared/social-card.ts), which the Worker inlines. It
is run by hand and its output is committed; the build never runs it. The logo,
the name and the product's line sit in the middle column, inside the centred
square that Slack keeps for its thumbnail. The content of a Page runs off each
side at a tilt, outside that square, so the thumbnail is the words alone. The
logo and the product name are its only inputs (`--logo`, `--name`), and `--png`
writes the image to a file instead and prints the key to store it under.

`PAGES_SOCIAL_CARD` selects a deployment's own card: the `PAGES_ASSETS` key
`brand/social-card-<v>.png`, where `<v>` is the first 12 hex digits of the
PNG's sha256. The image must be 1200x630. Every tag above then names
`/social-card.png?v=<v>`, and that URL streams the object with the same
headers as the committed card. Unset, or a value of any other shape, selects
the committed card; a value of another shape is logged once per isolate. Any
other `v`, a missing object or a failed read answers with the committed card
and `max-age=300`, so a broken setting never leaves a link without an image.
`PAGES_SHARE_DESCRIPTION` supplies the generic HTML, Open Graph and Twitter
description. `PAGES_SOCIAL_CARD_ALT` describes the default image in both card
formats. An explicit route description (such as `/connect`) takes precedence,
and a published Page uses its approved preview fields.
See [Brand card](DEPLOYMENT.md#brand-card).

The optional single-workspace Slack adapter (`worker/slack-previews.ts`)
turns the same public snapshot into a Content Item Work Object, including its
image and a full-size image preview. Both unfurls and detail panes currently
show only published information. They never infer Pages access from a Slack
user or channel. Private live details require a future account-linking flow;
today users open Pages and use its normal sign-in. See
[Slack setup](DEPLOYMENT.md#optional-slack-work-objects).

## Editor and content features

A Page holds its title, blocks keyed by ID with a fractional `position`, and
rich text in Automerge. Comments live in a second document
([Comments document](#comments-document)). Wordgard is the only editor.

Each block has its own continuous editor. Moves update `position` without
recreating the block or its text object, so comment and selection anchors hold.
Equal positions tie-break on block ID. Selections don't cross blocks. When a
block ends in a code block, table, unknown block or image, ArrowDown on its last
line, Mod-Enter, or a click below it adds an empty paragraph. That paragraph is
an ordinary edit, so opening a Page writes nothing.

"Continue writing", the blank space below the last block, puts the caret in an
empty paragraph at the end of the last block, inside that block
([viewer/writing-continuation.ts](viewer/writing-continuation.ts)). It adds
that paragraph through the last block's editor, the same edit ArrowDown makes,
unless the block already ends in an empty paragraph or is blank; then it writes
nothing. Existing nodes keep their IDs and comment anchors. It merges as Enter
does: text a peer types at the end of the last paragraph at the same moment is
kept, and can land in the new paragraph. The browser makes a
block in two cases only: a Page with no block gets its first one, and a last
block nobody can write inside (a read-only editor, content this build draws
lossily, or a block shown as a notice because drawing it threw) gets a new
empty block after it.

Page Markdown accepts inline LaTeX (`$x^2$`), display equations between lines
of `$$`, and backtick fences with the language `math`. Prices such as $5 and
$10 stay text. Select a rendered equation in the editor to edit its LaTeX.
KaTeX renders Page equations as MathML. Mermaid `$$…$$` labels use the same
KaTeX output. Pele positions each label and the viewer attaches its locally generated MathML after sanitizing the diagram SVG.
Comments accept equations as literal text or code. Unsupported HTML returns
`400 unsupported_markdown` and `unsupported: { construct, line, column, excerpt }`,
before anything is written. Export escapes literal `$` and `<`, so every read is
writable. A node from a newer build opens read-only through its feature stamp;
reads project `[Unsupported node: <type>]`.

Ordered lists are stored without a start number, so every list starts at 1.
A Markdown write whose list starts elsewhere keeps the items and renumbers
them. The write's receipt carries a `list_numbers_reset` warning
([list-start-warning.ts](model/list-start-warning.ts)): each such list's
`start` and the start of its first item's text (`first_item`), capped at 32
lists (`lists_truncated`). It covers `create_page`, `insert_markdown` and
`replace_nodes`. The editor resets a typed start to 1 too
(`wordgardListStarts`), with no warning.

Inline components (`<Stat />`, `<Text />`, `<Sparkline />`, `<Badge />`,
`<User />`, `<Agent />`) are stored as flat embeds rather than marked text runs.
In Page Markdown, `**bold**` around `Stat`/`Text` desugars to `weight="bold"`
and `<span data-text-color="…">` around `Stat`/`Text`/`Sparkline`/`Badge`
desugars to semantic `color` (`green` → `success`, `orange` → `warning`, `red` →
`destructive`, `blue` → `info`, `purple` → `accent`, `gray` or `gray` with
`data-variant="light"` → `muted`) with no warning. An explicit `weight` or
`color` attribute on the component wins silently with no warning. Other
formatting wrappers (italic, strikethrough, highlight, light variants of
chromatic text colors, or bold/color on components without those attributes)
are dropped while saving the component, and `create_page`, `insert_markdown`
(including list-item inserts), and `replace_nodes` carry a
`component_formatting_normalized` warning
([component-formatting-warning.ts](model/component-formatting-warning.ts)) naming
each component's `markup`, `dropped` wrappers, and any `mapped` attributes,
capped at 32 components (`components_truncated`). Links around components and
wrapped mentions in comment bodies remain refused with `wrapped-component`.

`<Callout>` blocks (`<Callout tone="neutral|info|success|warning|destructive|accent" icon="…|none">…</Callout>`)
are native editable Automerge block containers ([callout-catalog.ts](model/callout-catalog.ts),
[callout-nodes.ts](model/callout-nodes.ts), [wordgard-callouts.ts](viewer/wordgard-callouts.ts))
gated by the `callout` schema feature. They hold regular Markdown blocks
(paragraphs, headings, lists, code, inline components) with full in-place
editing, passage comments, annotated `read_page` projection, and `set_node`
attribute updates (`tone`, `icon`, with or without `match_text`).

A read shows a placed view as `[View: <view_id>]` and a source-bound dataframe
as `[Dataframe: <title>; source: <source_id>]`. Written as Markdown, either line
is plain text. `create_page` and `edit_page` receipts carry a `placeholder_text`
warning ([placeholder-warning.ts](model/placeholder-warning.ts)) for each
top-level paragraph the write left as only such a line, up to 16. It gives the
paragraph's `node_id` and the operations that put the node in its place.

The interface keeps navigation and account actions outside the document, with
contextual formatting, a searchable Pages list, and System/Light/Dark appearance
using nteract's shared tokens. Theme preferences are browser-local. **Copy as
Markdown** in Share exports the title and content, including private image
references; it does not publish the Page or change asset access. It runs the
Markdown projection when clicked (`session.markdownProjection()`). Drawing the
Page never does: `session.snapshot()` carries each block's id and order, and
the editor decodes the block's spans itself. A throw while drawing one block
shows a notice in its place (`viewer/BlockBoundary.tsx`); a throw anywhere
else replaces the screen with a Reload notice and leaves the Page unchanged.

- **Comments:**
  - *UI & anchoring:* select a passage and choose Comment (or press
    Cmd/Ctrl+Alt+M). Highlighted passages and thread quotes navigate between
    text and discussion; expand the sidebar for wider discussions. Draft anchors
    capture native object identity and text cursors, so deleted or replaced
    passages reject submission instead of shifting the comment. Thread/message
    IDs and passage anchors stay unchanged across edits.
  - *Browser composer:* comments use the same Wordgard spans as Page bodies. The
    browser composer sends spans directly with no Markdown intermediary; drafts
    preserve spans until Send and survive responsive rail/sheet changes;
    switching Pages clears local drafts.
  - *Agent comments (`manage_page_comment`, `reply_page_comment`):*
    `body_format: "markdown"` (default for new messages) stores rich text;
    reads compute Markdown from spans and include the format marker. A
    Markdown refusal's message names both ways out: backslash-escape the `$`
    or `<`, or pass `body_format: "plain"`. `body_format: "plain"` stores
    unmarked spans with newlines as hard breaks and records
    `bodyFormat: "plain"`; reads return literal text with no format marker.
    Omitting `body_format` on edit retains the message's current kind. The
    browser composer always sends its own spans, or literal text as plain.
    Formatting-only changes appear in `read_page_changes`.
  - *Storage & limits (`pages.comments` format 2):* each message holds only
    `richText` (every node opens with its marker, matching body blocks),
    `author`, `createdAt`, `deletedAt`, and (for plain input) `bodyFormat`. No
    Markdown copy or per-message `format` field is stored; admission rejects any
    other field. Unreadable native content falls back to bare text with
    `content_error: "rich_text_unavailable"` rather than failing the Page.
    Limits: 16,000 text characters (block markers excluded) and 64 KiB of stored
    spans.
- **Text color and highlight** share one toolbar menu. On touch screens it's under
  More formatting, and on the bar itself while text is selected. Each can be set or cleared independently on a selection or
  at the caret, including in table cells. Both sync like bold. Six theme-aware text
  colors each have a lighter variant in the row below. For example, `format_match`
  with `"add":{"color":"green","variant":"light"}` on `+4%` projects as
  `<span data-text-color="green" data-variant="light">+4%</span>`. Setting
  `color` without `variant` restores the regular shade. Use `"add":{"variant":"light"}`
  to soften each existing color in the match. Green becomes light green, default
  text becomes muted gray, and light shades stay as they are. For muted gray
  across the whole match use `"add":{"color":"gray","variant":"light"}`.
  Color and variant share one stored mark and clear together with
  `"remove":["color"]`. The author chooses the emphasis.
  The five highlight presets include `red` and `pink`. Agents can also set
  custom `#rrggbb` highlights.
  Cmd/Ctrl+Shift+H toggles a highlight with yellow as the default. Highlights
  project as `<mark data-color="…">…</mark>`. Comment anchors keep their own
  tint and underline when they overlap a highlight.
- **Typing shortcuts:** `*x*` and `_x_` italicize, `**x**` bolds, `~~x~~`
  strikes through when the closing delimiter is typed. A delimiter touching a
  letter or digit (`snake_case_name`, `2*3*4`), an escaped one, and one inside
  code stay literal; undo restores the typed delimiters. `---` alone in a
  paragraph inserts a horizontal rule. Cmd/Ctrl+Shift+X toggles strikethrough.
- **Code blocks:** Tab indents and Shift+Tab removes one level, for the caret's
  line or every selected line. One level is four spaces in Python and Rust, two
  elsewhere, and a tab in a block whose lines already start with tabs. Enter
  keeps the indentation of the line it leaves; three Enters, or Mod-Enter, leave
  the block. A word in code is an
  identifier: letters, digits and underscores, plus `$` in JavaScript and
  TypeScript and `-` in CSS. A double-click selects it whole, and Wordgard's
  word motion and word deletion move over it whole. Brackets and quotes close
  themselves as in CodeMirror: typing the inserted closer moves over it,
  Backspace inside an empty pair deletes both, and a selection gets wrapped.
  Cmd/Ctrl+/ comments or uncomments the touched lines with the language's line
  comment, or one block comment in CSS and HTML; JSON and blocks with no language
  have none. Both read the highlighter's language data. Code text carries no
  marks, so a selection inside one code block gets a toolbar with the text style
  and Comment only, placed outside the block.
- **Mark registry:** [`model/marks.json`](model/marks.json) lists every inline
  mark with its value shape, expand rule, and Markdown projection. Validation,
  the Wordgard binding, Markdown import/export, and the MCP `format_match`
  schema read it. Readers keep marks they don't know: they render as
  plain text and survive edits. Agents edit existing text through
  `replace_match`, `format_match` and `set_node`, which work on native spans
  and block markers; Markdown is for reading, for writing whole blocks, and
  for `replacement_markdown`'s inline formatting.
- **Agent guidance:** [`model/rich-content-guide.ts`](model/rich-content-guide.ts)
  writes the rich-content paragraph in the MCP server instructions, the
  `markdown` parameter description and `/llms.txt` from `marks.json`,
  `features.json` and [`shared/code-languages.ts`](shared/code-languages.ts).
  Importing it throws when a mark or feature block has no agent syntax, so a
  new one can't reach people without reaching agents.
- **Schema features** describe what a build must understand to edit a
  document safely. Within a supported document format, the schema check
  compares the document's required features with the build's capabilities.
  Shipping a feature leaves existing documents unchanged. A writer adds a
  requirement only when the document first uses that feature.

  For example, applying text color leaves the feature list unchanged.
  Older editors show the default color and preserve the mark on existing
  text, though they may omit it on new text or in Markdown exports.
  Inserting a horizontal rule adds `horizontal-rule` to the list.
  A build missing that feature opens the Page read-only even if a later edit
  removes the rule.

  [`model/features.json`](model/features.json) lists feature IDs, block types
  and attributes. Marks name their feature in [`model/marks.json`](model/marks.json).
  Marks and block types without a feature are baseline. The document root
  stores required IDs in `schema: { features: [...] }`, sorted and never
  shrinking. An unstamped document uses only the baseline.
  [`model/schema-features.ts`](model/schema-features.ts) holds the rules:

  | Who | Rule |
  | --- | --- |
  | Writer (host tools, import, Wordgard binding, comments) | Adds a feature's id in the same Automerge change that first writes content needing it. Never removes an id. |
  | Viewer | `unsupported = stamp − BUILD_FEATURES` per document. A Page stamp gates both body and comments; a comments-only stamp gates only comments so Page editing stays open. Either shows the Reload notice; sync continues. The notice's Reload checkpoints pending edits (re-checkpointing if further Page edits land after an earlier comments-only checkpoint), then reloads without the host's receipt; if that write fails, it blocks and keeps the edits in the tab. |
  | Host, tools | Refuses tool writes and draft registration with `409 unsupported_schema_feature` and `unsupported_features`. Replays of recorded receipts still answer. |
  | Host, sync | The viewer declares its build's features on `/api/sync` (`schema_features`; none means the baseline). SyncHost refuses a change from that connection while its build lacks a stamped id (closing fatally for a Page stamp, or refusing non-fatally for a derived document's own stamp so the shared socket stays usable for Page edits), and the matching `/api/saved` receipt answers `409 schema_unsupported` (with `document: "comments"` when only comments are unsupported), which the viewer shows as the read-only notice. |
  | Agents | `read_page` returns `schema_features`, an empty array when unstamped. |

  Concurrent first stamps can conflict on `schema`; readers union every
  conflicting value and the next writer folds them into the visible list. The
  stamp is per document; the minimum viewer protocol in [Build updates](#build-updates)
  is per build. A declaration is the client's own claim: the gate stops
  stale clients from writing what they can't express, not hostile ones, whose
  edits write authority already bounds.
- **Links:** click for Open, Edit, and Remove; Cmd/Ctrl-click opens directly and
  Cmd/Ctrl+K edits. Incoming edits update or dismiss the link control, and URL
  policy applies both to stored content and navigation.
- **Heading links:**
  - *Anchors (`model/heading-anchors.ts`):* computed on read from stored spans
    (nothing is stored, so no schema feature or migration is needed, and
    renaming a heading changes its anchor). Each slug lowercases visible text,
    drops punctuation and symbols, collapses whitespace runs to one hyphen,
    keeps letters and digits of every script, caps at 100 code points, and
    numbers duplicates `-1`, `-2`, … in document order. Headings with no letters
    or digits become `section`. The viewer and `read_page` (`anchor` on outline
    heading entries) call the same function.
  - *Navigation & copying:* `#anchor` and `/p/<page_id>#anchor` are ordinary
    link marks. Hovering a heading reveals `#` to copy its link (touch screens
    have no hover and use the address bar). Links to this app's Pages and
    Projects open in place without a reload or new tab; modified clicks still
    open a tab.
  - *Scrolling & history:* a URL fragment scrolls to its heading once synced and
    drawn (up to 15 s wait) and re-scrolls while late layout above settles;
    reader scroll, typing, or clicks cancel it from page load on (including
    during the loading preview). History entries record scroll position: Back
    and Forward restore it once drawn (falling back to the entry's heading),
    reload scrolls to the heading, and browser scroll restoration stays on for
    other screens ([`viewer/HeadingAnchors.tsx`](viewer/HeadingAnchors.tsx),
    [`viewer/heading-scroll.ts`](viewer/heading-scroll.ts),
    [`viewer/heading-links.ts`](viewer/heading-links.ts)). The editor DOM has
    no `id` attributes; headings resolve by block and ordinal.
- **Links between Pages and to Projects:**
  - *Target matching (`shared/page-links.ts`):* links store only `href`; target
    titles are never written into the document. Both in-place navigation and
    glyphs use the same check: `safeUrl`, exact resolved origin (accepting
    `HTTPS://Host:443/p/<id>` and relative `/p/<id>`, rejecting look-alike
    hosts, userinfo, trailing dots, and other deployments), then
    `readPageRoute` for a Page (`/p/<uuid>`, optional slug) or Project
    (`/project/<id>`, with a `prj_` ID, optional slug).
    `linkTarget` names either kind; `linkedTarget` excludes self-links (the open
    Page, whose links are section links, and on a Project's route, that Project
    itself; a Project link inside an ordinary Page of that Project still
    counts).
  - *Rendering & glyphs:* Page links get class `page-link`, `data-page-id`, and
    a muted `FileText` glyph; Project links get `project-link`,
    `data-project-id`, and a `Boxes` glyph (matching library, picker, and
    Project chip), across Page blocks, loading previews, and comments
    ([`viewer/link-destination.ts`](viewer/link-destination.ts),
    [`viewer/page-link-shape.ts`](viewer/page-link-shape.ts)). Open
    Page/Project context reaches blocks and comments through `CurrentPage` and
    `CurrentProject` ([`viewer/current-page.ts`](viewer/current-page.ts)).
    CSS draws glyphs (`::after` mask, empty alt, RTL-flipped), keeping widgets
    out of the editor so caret, selection, end-typing, and copy behave normally.
    `PagesLink` uses Wordgard's link rank and nests outside bold, italic,
    strike, code, text color, and highlight (`model/wordgard-doc.ts`; stored spans keep
    their mark order), and `PagePreview.tsx` (`joinLinks`) joins host-rendered
    fragments so each link draws as one element with one glyph.
  - *Hover card (`viewer/PageLinkCard.tsx`, `viewer/page-link-card.ts`):*
    opens after 300 ms hover, with 200 ms to cross from the link into the card.
    Page cards show reader-resolved title (max 2 lines, direction-isolated),
    last-edited time, first-screen library preview, plus **Open** (in place) and
    **Open in new tab**. Project cards show a small "Project" label with icon,
    title, description (max 3 lines, omitted when empty), content document first
    screen, and open actions. Comment links offer **Open in new tab** only so
    drafts are never navigated away from. Inaccessible targets and
    non-responding hosts both show a lock and `"Page unavailable"` or
    `"Project unavailable"` with no extra detail; loading shows a skeleton;
    failures show `"Couldn't load a preview"`. Closes on action use, keypress
    (for pointer-opened cards), or link menu open. Suppressed while the link
    menu is open, while a mouse button is down, for touch or pen input, on
    non-hover devices, and for links inside a card.
  - *Keyboard & accessibility:* keyboard focus opens the card immediately on
    focusable links (read-only blocks, comments, loading preview); editable
    blocks keep focus in the editor so caret movement opens nothing. From a
    focused link, Tab moves into card actions, Shift-Tab from the first returns
    to the link, and Tab past the last closes the card and moves on. The link
    sets `aria-describedby` to the card while shown; a polite live region
    announces the resolved answer (Page title, `"Page unavailable"`,
    `"Project: <title>"`, or `"Project unavailable"`). Escape closes the card
    (marked handled so a comments panel doesn't close) and returns focus to the
    link or editable selection.
  - *Per-tab ref cache & 401 hold (`viewer/page-refs.ts`):* one in-memory store
    per tab keyed by `(account, kind, id, file)` so Pages and Projects never
    collide. Refs stay fresh for 60 s (15 s when unavailable), failures retry
    with doubling backoff from 2 s, concurrent asks share one request, and at
    most 6 requests run concurrently across both kinds. Switching accounts or
    signing out drops all refs. Any `401` (ref or tool call) drops all refs,
    closes open hover cards, and holds the tab (blocking chits, labeled links,
    and new hover cards) until a session response names the refs' own account
    (another account or signed-out response does not release). Releasing asks
    once for visible chits and labeled links. Another `401` with no ref answered
    in between doubles the next release wait from 2 s up to 60 s (capping cost
    at 6 requests/release: 36 across the first 6 releases in 62 s, then 6/min);
    any readable or unavailable answer resets the wait.
  - *Fetch triggers:* urgent on card open; non-urgent when a chit or labeled
    link draws (N distinct targets = N requests, max 6 concurrent, regardless of
    link count). Chits refetch when stale, dropped, or past failure backoff
    (renames show within 1 min). Labeled links (`labeledLinkAsks`) poll only
    unavailable targets every 15 s while the tab is visible (or on backoff up to
    1 min on failure) so slow-host answers heal in place. Returning to the tab
    (window focus or visibility) asks once for missing or stale targets; account
    switch asks for all; hover asks via the card. Hidden tabs ask nothing unless
    an editor draws (background open, peer DOM edit, or local marker edit), and
    then only for missing answers. Refs dropped by a `401` ask once on release;
    other failing targets retry only on redraw or tab return, not on a timer.
    Routes are under [Link previews](#link-previews).
- **Unavailable labeled links:** a labeled link, `[label](url)`, to a Page
  or Project this reader can't open keeps its label and stays a link, but
  draws a lock in place of the kind's glyph, in the muted colour of an
  unavailable chit, and is described as "Page unavailable" or "Project
  unavailable" (`markLabeledLinks` in
  [`viewer/page-chits.ts`](viewer/page-chits.ts)). The description is an
  `aria-describedby` token naming one of two hidden elements the viewer
  adds once to the document body, outside every editor. Only a settled
  unavailable answer marks a link; loading and a failed read draw it as
  usual. Once access is granted, the marker goes away without a reload
  while the tab is visible, at its next recheck: within 15 s, or within a
  minute when a recheck failed. It also goes when the reader comes back to
  the tab or hovers the link. The marker is attributes on the drawn `<a>`
  and CSS, in Page blocks, read-only blocks and comments, never document
  text, so copy and Markdown keep the label and the link. Links to another
  host and to a heading on the open Page are never marked, including a
  marked link whose href is edited to one.
- **Bare links and chits:** a plain-text paste of exactly one absolute
  http(s) URL, into a Page block or a comment, inserts a bare link: the URL
  as text with a link mark whose href is that text and no title
  ([`viewer/bare-links.ts`](viewer/bare-links.ts)). Paste as plain text,
  a paste into code or an existing link, and anything else on the clipboard
  stay text; HTML takes the HTML path. Undo first takes the link off, then
  the text. Markdown reads a bare link as an autolink, `<url>`, and agents are
  told to write Page and Project links that way (`pageLinks` in
  [`model/rich-content-guide.ts`](model/rich-content-guide.ts)). A bare
  link that `linkedTarget` accepts draws as a chit: the glyph, then the
  title this reader's session resolves, "Page unavailable" or "Project
  unavailable" ([`viewer/page-chits.ts`](viewer/page-chits.ts)). Nothing is
  stored: a range wrapper hides the URL and a point widget draws the chit,
  an `<a>` with the link's class and data attribute, so a click opens the
  link menu in an editable block and the hover card treats it like any other
  Page or Project link. In a focused editable block, a local caret inside
  the URL or at either edge, or a selection end strictly inside it, shows the
  URL as ordinary text; peers' edits and read-only blocks never do. The
  loading preview draws bare links as links, not chits.
- **Code and diagrams:** three backticks on an empty paragraph followed by Enter
  or Space creates code; a language can follow the backticks. Mermaid renders
  through nteract's Pele renderer and SVG sanitizer. Compact Edit diagram,
  Preview, and Copy diagram code controls switch the local view. Maximize
  opens a copy of the rendered SVG in a full-viewport dialog that fits it to
  the screen; wheel, pinch, drag, the zoom buttons and Fit move it, and Escape
  or Close returns focus to Maximize. The dialog never edits. A diagram shrunk
  to fit has its own zoom buttons in the header, on a render link too. Source and
  language are shared content; rendered SVG is not stored. Cmd/Ctrl+Enter
  continues in a paragraph. Pages does not execute code.
- **Dataframes:**
  - *Node & rendering:* a `dataframe` block marker with no text. Attrs are
    either `src` (a Page asset path) or `binding` (`{source_id, revision?}`),
    plus `media_type` and optional `title`
    ([`shared/dataset-assets.ts`](shared/dataset-assets.ts)).
    [`viewer/wordgard-dataframes.ts`](viewer/wordgard-dataframes.ts) picks a
    renderer by media type. `application/vnd.apache.parquet` renders as a Sift
    table ([`viewer/sift-table.tsx`](viewer/sift-table.tsx)), lazy-loading its
    stylesheet and WASM only when a Page has one and the table comes within
    600 px of the viewport (showing an overlaid "loads when you scroll to it"
    status line until then so layout stays still). Printing triggers loading for
    all tables asynchronously (an immediate print can still show placeholder text
    for tables not yet drawn). Enter on a selected table focuses its grid once
    loaded. Loaded tables stay loaded offscreen, preserving sort and filters.
    Lifecycle: [`viewer/dataframe-table-machine.ts`](viewer/dataframe-table-machine.ts).
  - *Insertion, Markdown & schema gating:* dropping or pasting a `.parquet` file
    uploads and inserts it undoably; agents use `edit_page` `insert_node`.
    Dataframes have no Markdown creation syntax; reads project
    `[Dataframe: <title>](<src>)` on its own line. `replace_nodes` refuses any
    range containing a dataframe with `markdownless_node`; agents manage
    dataframes with `insert_node`, `set_node`, `move_nodes`, and `delete_node`.
    Gated by the `dataframe` schema feature: decoding is lenient (unknown media
    types or attrs under the same feature render `"This build can't show…"` and
    write back unchanged), while writers (`insert_node`, upload) validate
    strictly. Dataframes with unreadable attrs decode as unknown nodes and
    refuse `replace_nodes` with `markdownless_node`. Each block
    editor sits in `viewer/BlockBoundary.tsx`, so draw failures cannot unmount
    the viewer.
  - *Same-Page & cross-Page copy/paste (`viewer/copy-registry.ts`, `viewer/dataframe-copy-machine.ts`):*
    copy writes `figure[data-pages-dataframe]` (attrs as JSON) and pastes back
    directly when `src` belongs to the same Page. Because clipboard HTML is
    untrusted, cross-Page data copies only when this browser created the copy:
    copy/cut writes a record (`{id (128-bit random), page, title, assetIds}`) to
    origin `localStorage` (retaining the 20 newest copies for 1 hour; without
    `localStorage`, nothing copies across Pages) and embeds a hidden
    `span[data-pages-copy]` (`{"v": 1, "id": …}`) that other apps ignore and
    Pages strips before reading a paste.
  - *Cross-Page confirmation & copy flow:* on paste or drop of HTML holding
    tables from another Page, Pages validates the copy ID against `localStorage`
    (matching the Page in `src` and its asset ID; no other clipboard field
    counts). Because another site could echo a clipboard ID, Pages holds the
    paste and prompts in the status row using the registry's Page title (never
    the clipboard's): **Bring data** copies each dataset onto this Page via
    `POST /api/pages/:pageId/assets/:sha256` (`{"from_page_id": …}`, max 8
    tables per paste, 2 concurrent) and lands with Page-local `src`; **Paste
    titles only** lands immediately with titles; **Cancel** drops the paste.
    Nothing fetches before **Bring data**; stale answers are ignored; keyboard
    answers return focus to the Page; landing status comes from the transaction
    binding. Tables that fail to copy (not from this browser, past the limit, or
    host-refused) land as titles with a reason. Code blocks, paste-as-plain-text,
    and pastes made while another is held skip the hold (cross-Page tables land
    as titles with no message). Nodes never reference another Page, and table
    fetches refuse cross-Page `src`.
  - *View state:* sorting, filtering, and scrolling stay reader-local. Shared
    table view state is not stored yet (it belongs in a separate node-keyed
    Automerge document like comments so view edits never touch Page content or
    history).
- **Tables:** native row/cell markers live in the same rich-text field as prose.
  Insert table adds a three-by-three table. Inside a table, the Insert menu
  holds the row and column actions in its place. Tab
  moves between cells and appends a row at the end. The first row is the header.
  Column resizing/moving and merged cells are not implemented.
- **List shortcuts:** at the start of an existing paragraph, type `1. ` to
  wrap its text in a numbered list. In a bulleted or numbered list, Tab nests
  the current item under its preceding sibling. Shift+Tab promotes it when
  the parent list has the same kind and the nested list ends its parent item.
  At the outermost level, Shift+Tab moves keyboard focus out of the editor.
- **Task lists:** use Task list or type `- [ ] ` / `- [x] `. Enter creates an
  unchecked item; an empty item returns to prose. Native list-item markers store
  checked state independently of the text, so checkbox and text edits can merge.
  With the caret in a task label, Tab nests it under its preceding sibling and
  Shift+Tab promotes it into its parent checklist. Shift+Tab moves focus at
  the outermost checklist or when the parent has more content after the nested
  list. On the checkbox itself, Space toggles it
  and Tab moves focus. Markdown preserves nested tasks. Read-only Pages disable
  checkbox changes.
### Footnotes

An agent can write `Result.[^timing]` and a separate `[^timing]: How we measured it.`
line in the same Page Markdown input. A definition holds one line of inline
Markdown, including links and formatting. Reads return the stable note UUID
in the marker and the referenced definitions in `footnotes`. To revise a
body, send `set_footnote` with its `note_id` and `markdown` to `edit_page`.
A definition line whose label is a note id the Page holds replaces that note's
body too. Past a changed revision both refuse `stale_revision`.

Each reference is a selectable Wordgard inline leaf. Its body lives at
`doc["footnote:" + note_id].richText` in the same Automerge document.
Independent clients can add their first notes to an existing Page. Readers
number distinct notes by first reference. Deleting the final reference hides
the note from the list and Markdown export. Undo reconnects to the current
body, including edits made since deletion.

## Opening, recovery, and ownership

Canonical links are `/p/<page_id>`, with `#anchor` for a heading (see Heading
links); browser Back/Forward restores the corresponding Page and heading, and
legacy query links normalize, keeping the fragment. Direct links work independently of the
catalog but never bypass Page permissions.

A link may carry a slug after the id, `/p/<page_id>/<slug>`, which reads as
the Page's title for people and link previews. It opens the same Page; the id
alone finds and authorizes it, so a stale or hand-typed slug still opens it.
The slug comes from the title (`pageTitleSlug`): accents come off ("Café"
gives `Cafe`), case stays as typed, every run of other characters becomes one
`-`, and it is cut at 80 characters on a `-` when one is near. A title with
no Latin letter or digit, an empty title and one that reads `view` give no
slug; nothing transliterates. A slug is 1 to 80 of
`A-Z a-z 0-9 _ -`, holds a letter or digit, and isn't `view` in any case
(`isPageSlug` in [shared/routes.ts](shared/routes.ts)); any other segment
after the id is not a Page route. The gateway serves such a path the app
shell with its `<title>` set to the slug's words (`-` and `_` become spaces,
runs collapse, the ends trim) beside the product name, and the product's OG and Twitter tags titled with
the words alone, HTML-escaped ([worker/page-shell.ts](worker/page-shell.ts)).
It looks nothing up, so the shell is the same bytes whether the Page exists or
the caller can read it, and it answers `Cache-Control: no-store` with no
ETag. A bare `/p/<page_id>` is served the plain shell, unchanged: the gateway
never looks up a title to redirect or to fill it in. A signed-in reader's tab
title is the Page's own.

Every link Pages hands out for a Page whose title it has carries the slug
(`pageLinkPath`, `pageUrl`): library and Project rows, breadcrumbs, the Browse
picker, Trash, and the `url` field of tool and REST results. A result built
without the title, such as an edit receipt, links to `/p/<page_id>`; nothing
reads a title just to build a link. MCP resource templates are `/p/{page_id}` and
`/project/{project_id}`. `resources/read` takes either the bare URI or the
slugged link and reads the Page or Project content document. While a Page is
open, the address follows its title in place, rename included (`history.replaceState` about a
second after the last title change, keeping the fragment and history state;
[viewer/address-slug.ts](viewer/address-slug.ts)). A title with no slug
leaves the address as it is. Both "Copy link" actions (the document menu and
Share) copy `copyLinkPath`: the current title's slug, else the slug the
address shows for that Page, else `/p/<page_id>`. The slug is the title, so
anyone who sees a link sees the title it had when the link was made. Worker
logs and usage records name a Page by id and never carry a request path.

Browser creation allocates the Page and history locally, persists them to
IndexedDB, and opens the editor while authenticated registration proceeds.
A registration whose Page another creation request already made is
`409 creation_conflict`; the browser reconciles the Page and registers under a
fresh nonce.
Account-scoped checkpoints let other tabs recover pending work; each tab has its
own native signing identity/database, protected by Web Locks. Checkpoints merge
Automerge history, and local deletion tombstones prevent stale tabs from reviving
removed entries. Browser storage eviction is outside the recovery guarantee.
An existing local replica can open before network sync; this does not guarantee
an offline cold start of application assets or authentication.

When the host refuses this account, the browser stops rendering its copy. A
`page_access_denied` answer (access removed, or a Page missing to this account,
purged included) or an access fact with a role of none retires the session for
access; `page_deleted` (a 404, or the 4404 admission close) retires it as
deleted. Sync stops first, and any comments
document lookup is cancelled. Then one IndexedDB transaction moves the
checkpoint and the live replica's copy to the recovery archive, with any
unsent comment or reply drafts from the UI, and leaves a marker in the
checkpoint's place. Each archived copy holds both documents: the Page snapshot
and `comments_snapshot` with `comments_document_id`, so comments the host
never acknowledged survive like unsent Page edits. Only then is the backend
released; a leave waits for the archive. A reload shows the same "You no
longer have access" or "This Page was deleted" notice instead of the Page.
The notice downloads every copy the archive holds for the Page as one JSON
bundle, each with its Markdown (comments, unsent comments and drafts included)
and its Automerge snapshots. A permanent deletion from Trash archives the
owner's copy the same way.

The client hides the copy for good only once the archive and marker are
committed in IndexedDB. If that write fails (quota, storage error), the session
says so and never reports the copy archived; the notice offers the tab's
in-memory export and Try again. The reload gate keeps the export as an unsaved
Page that only Download or Discard clears: it can hold comment drafts no
document receipt covers. The stored copy stays as it was. The next open reaches
the host, is refused again, and retires again; that is the retry. The host is
the access boundary, and hiding a refused copy is a courtesy on top of it.

Capturing the live copy is part of the retirement. The raw snapshots of both
documents must serialize; their Markdown is a projection that may fall back
to a note. If a snapshot fails, nothing is archived, closed or released: the
session holds its backend, both documents and the comments lookup
(`retireFailed` with `held`), and Try again captures again. The drafts the
first capture read stay with the session after the hidden Page resets the
composer and unmounts the panel; every retry merges them, without
duplicates, with any drafts the UI still holds. The
notice and the reload gate get the Markdown the replica still projects, with
the drafts. Leaving a held copy releases its backend; the reload gate keeps
that Markdown as an unsaved Page.

Retirement carries the grant it was refused under: the replica key the session
opened with, and the host access revision it last held (the refusal's own,
when the host sent one). Every checkpoint records `grant_revision`, the highest
readable access revision its writers held. The stored entry belongs to a newer
grant when its replica key names a later member generation or its
`grant_revision` is greater; owner and company access stay at generation 0, so
the revision is what tells those grants apart. A legacy entry without
`grant_revision` is judged by generation alone. For a newer grant's entry (another tab
opened the Page after access came back), the same transaction archives only the
refused tab's own copy and drafts, advances the entry's `recovery_sequence` so
later archives sort after them, and leaves the content and grant fields with no
marker. A permanent deletion from Trash reads the copy's grant before the purge
and retires under it.

An access marker only blocks: a tab that hasn't seen the refusal archives its
own copy when it next writes, and the next open the host grants writes over the
marker on the new grant's replica, never the archived one. Neither document
restores from a marker: a reopen asks the host first, and a hidden session
never opens its comments document. Every comments install reads the stored
entry before it adopts the document: a marker retires this tab too, with the
found document's unsent comments in the archive, and another grant's entry (a
different replica key, or a greater grant revision) installs nothing. While
that read runs, the found document waits where a retirement's capture reads
it, so a refusal in this tab archives it too; nothing renders from it. A
comments restore checks the stored entry against the record's grant, and the
session's own lifecycle fence, at its start and again right before the native
write; a retirement, release or replacement in between stores nothing.
A deletion marker is permanent. Trash, a refusal without a code, sign-in and
transient failures keep the copy. Discovery, reconnects, the open and save
receipts classify a refusal in one place (`classifyRefusal` in
[viewer/session.ts](viewer/session.ts)), so `page_trashed` shows the Trash
notice whichever request sees it first.

A browser that never held the Page has no copy to retire. When its open is
refused with `403 page_access_denied`, or a Project address is refused with
`404 project_not_found` from `get_project`, the viewer shows a No access
screen instead of an error banner:
"This Page doesn't exist, or it isn't shared with your account. You're signed
in as …", with "Project" for a Project address, the name the account menu
shows and any organization names it can display. An empty organization list
means this session has no verified organizations. Membership evidence may
have expired. Providers without a directory omit the list. The screen links
to the library and offers “Sign in again” to return to the same address.
The wording never says the target exists, since the host answers a missing
target and an unreadable one alike.
`page_trashed`, a format refusal, a 401 and transient failures keep their own
notices. So does a readable Project whose content Page refuses: it keeps the
banner and its retry screen. A refusal that lands after the person navigated
away shows nothing. Navigation, a session that installs and a change of
account clear the screen (`noAccessRefusal` and `noAccessStep` in
[viewer/no-access.ts](viewer/no-access.ts)).

```text
Browser Repo + Wordgard                 Authorized HTTP / MCP operations
            | plain Automerge sync (sync/wire.ts)  |
            +--------------------+-------------------+
                                 |
                         Page Durable Object
                         SyncHost + HostRepo (worker/plain-sync.ts)
                         host-owned access/control state
                                 |
                         ctx.storage / runtime
                                 |
                     celld SQLite/LTX + fleet bucket
                      or Cloudflare SQLite Durable Objects
```

Catalog objects index owned/shared Pages; D1 stores server sessions and MCP OAuth
state, and (with `PAGES_CATALOG_INDEX`) a catalog projection for paginated, searchable
listings. See [Catalog index](#catalog-index). Ownership, ACLs, actor claims, credential leases, and deletion are
host state outside the document. Unknown document fields are preserved; projecting
known content is not authority to rewrite the whole schema.

The byte-store adapter delegates persistence to `ctx.storage`. The runtime owns
replication and recovery; the application does not create a second SQLite store
or upload a new document snapshot for every edit. Images have a separate private
blob binding. See [upstream integration contracts](UPSTREAM.md) and celld's
[durability guarantees](https://celld.dev/docs/guarantees/).

## Usage history

`PAGES_USAGE` is a separate D1 database, created on first use by celld. Local
builds and the release package carry the binding and
the `00:05 UTC` daily cron. Each deployment's fleet prefix isolates its store;
accounts and hosts are never merged. celld 0.6.3 supports
[cron triggers](https://github.com/denoland/celld/blob/v0.6.3/docs/services/cron-triggers.md).
No host-side provisioning is required.

A second cron, `35 * * * *`, runs the auth sweep in
[auth-maintenance.ts](worker/auth-maintenance.ts): it deletes expired sign-in
transactions, sessions, OAuth rows and invitation index rows, and grants revoked
more than an hour ago with their tokens and codes. The sweep also runs on the
daily trigger, so the 00:xx hour sweeps twice. Usage maintenance runs on the
daily trigger only.

The existing `pages.usage.v1` emission path also queues an allowlisted projection:
UTC day and timestamp, principal id, driver, surface, action, Page id, outcome.
It stores no titles, content, emails, display names, client/model labels or
session ids. Drivers are classified as `Browser`, `API`, `MCP`, `Kilo`, `Codex`,
`Claude`, `Claude Code`, `Claude Desktop`, `ChatGPT`, `Cursor`, `Gemini`, `Antigravity`, or
`other`. `Claude` is a claude.ai connector and `MCP` an OAuth client Pages can't
name; both are labels the host assigns to a grant whose client sends none.
Unknown labels, including email-shaped drivers and a client named by its host,
retain the event as `other`. A row keeps the class it was written with, so rows
older than a label's place on this list stay `other`.
A failed tool call also writes a `pages_usage_failures` row. Its error code is
the one a JSON caller is given (the body's `code`, else the code its status maps
to), kept only when it is a lowercase token. Its phases are the request's phase
metric names with whole milliseconds, recorded for HTTP tools, MCP and
`list_pages`. Its `error_reason` is the body's `error_reason` when it is one of
the listed refusal reasons (see [Refusal codes and tool hints](#refusal-codes-and-tool-hints)),
else null; the `pages.usage.v1` line carries the same token. Nothing else from
the body is kept. A `413 read_budget_exceeded` answers with an outline as
designed: it keeps its usage event and writes no failure row. A failure row holds no
principal or Page id, but it shares its timestamp with the event row that does.
Anonymous/service events and principals containing emails after percent-decoding
are dropped. Existing console telemetry is unchanged and has its separate 30-day
retention (DEPLOYMENT.md, Telemetry).

| Table | Meaning | Retention |
| --- | --- | --- |
| `pages_usage_events` | Raw projected events | Delete days strictly before UTC today minus 14 days |
| `pages_usage_failures` | One row per failed tool call (status 400 to 599) except `read_budget_exceeded`: driver, surface, tool name, status, error code, refusal reason (nullable `error_reason`, added by the `pages_usage_schema` version 1 migration), latency and phase timings; no principal, Page or Project id | Delete days strictly before UTC today minus 14 days |
| `pages_usage_daily` | Day x principal x surface x driver x action; `count`, `distinct_pages` | Delete days strictly before UTC today minus 90 days |
| `pages_usage_weekly` | Monday UTC week; active people, readers, writers, agent people/actions, collaborative Pages; no principals or Page ids | Indefinite |

An admitted browser session qualifies after 30 seconds total, even while idle
or crossing midnight. Its first visit belongs to the UTC day the 30-second mark
is reached; a still-connected qualified session counts once on each later UTC
day. Non-owners emit `page.read`, owners `page.visit`. Daily counts
union principal x Page x day across reconnects, never count `sync.open/close`.
The host emits `page.write` and `comment.write` after browser change admission,
once per session x action x UTC day; daily rollups union those too. Both native
and plain sync are covered, including comments. Host-authored tool edits do not
emit browser write signals. Writers are browser `page.create/page.write`, not
comments or agent edits. Agent actions are non-Browser `tool.call` attempts,
including failures; query the daily rows for actions per person. Successful
actions count active people, so an agent-only week is active. A collaborative
Page has successful activity from two distinct principals during the week,
including qualified visits, writes, comments and agent tool calls.

The cron rebuilds completed days and weekly unions from the raw events at or
after the purge floor, purges old daily rows and raises the floor to the 14-day
cutoff, all in one fenced transaction. It then deletes raw rows below the floor
in statements of at most 5,000 rows, for up to a minute per run; rows it leaves
are out of every rollup and go on the next run. Reruns and missed days are safe.
A day's row in `pages_usage_daily` freezes once the day is below the floor.
Weekly totals freeze when their Monday crosses the floor, after the cron has
rebuilt the whole week, and keep the `through_day` of that last rebuild;
current-week totals are provisional through `through_day`. Inserts refuse a day
below the 14-day cutoff or the floor. Missed cron runs delay rollup and purge,
not event collection, until the next successful cron. Retention describes
queryable rows, not deletion from celld's historical storage epochs or backups.

Every number the store reports is computable within these windows. Daily rows
and the documented per-principal query sum daily rows. A weekly union needs
raw events for its own week only, which the floor keeps until its last
rebuild. A distinct count over a longer span, such as people active in the last
28 days, can't be summed from daily rows and isn't reported.

The first usage write of each binding in an isolate sets up the schema; later
batches skip it. A failed setup runs again on the next batch.
Writes are best-effort: 512 queued/in-flight rows per binding per isolate,
batches of 64, a 25 ms write-behind window, and a five-second request hold.
No request or document save waits for usage I/O. Failures/overflow log a generic
drop count, with no event payload, including losses reported on stalled flushes.
A hung D1 call keeps its permit for a 60-second grace period after timeout.
Then a subsequent flush abandons the permit and allows fresh work, even if the
old request's continuation was canceled. At most one call is abandoned per
timeout-plus-grace window; late completions cannot release a newer permit.
Ambiguous batches are never retried. Restart can lose queued events.
Rollback builds ignore the separate database; restoring their configuration
also removes the cron, pausing both collection and purge without changing Pages.
A prolonged rollback requires an operator-run purge to maintain the retention
boundary.

Query an operator-provided, consistent SQLite snapshot, never an incomplete LTX
cache file or a writable production database. For example:

```sh
sqlite3 -readonly /path/to/pages-usage.sqlite \
  "SELECT * FROM pages_usage_weekly ORDER BY week DESC LIMIT 12;"
sqlite3 -readonly /path/to/pages-usage.sqlite \
  "SELECT principal, driver, SUM(count) AS agent_actions FROM pages_usage_daily WHERE day >= '2026-11-02' AND day < '2026-11-09' AND driver <> 'Browser' AND action = 'tool.call' GROUP BY principal, driver;"
```

## Catalog index

Each account's `Catalog` Durable Object remains its discovery list: `page/<id>`
for owned Pages, `shared/<id>` for shared or company-opened Pages. Setting
`PAGES_CATALOG_INDEX` to an epoch label (for example `1`) also projects those
entries into D1 tables (`pages_catalog_pages`, `pages_catalog_access`) so
`list_pages` can paginate by cursor and search titles without opening every
shared Page. Migrations are versioned in
[catalog-index.ts](worker/catalog-index.ts) and applied lazily on first use.

These `pages_catalog_*` tables are a projection: the Durable Objects are the
source of truth and reconciliation can rebuild the rows. The same D1 database
holds normative tables too, such as `page_tags`, which are the only copy of their
data and are never rebuilt or cleared by the index
([Where state lives](DEPLOYMENT.md#where-state-lives)).

A Catalog is created near its first caller and never moves, so an account's own
request has to make it ([catalog-recipients.ts](worker/catalog-recipients.ts)).
Signing in does, after the answer. A Page or Project host calls another
account's Catalog only once `pages_placed_catalogs` names that account. Until
then a shared Page waits as its `pages_catalog_access` row and a shared Project
as a row in `pages_project_holds`. The account's first request of any kind copies
both into its Catalog, before it answers unless the Catalog's queue is busy. Accounts that had listed when this table was
made are named from the start. A host delivers to everyone when the index is off
or D1 fails. Arriving fills neither the search index nor the comment inbox: the
first search asks each Page host for its text, and a Page host sends its threads
again on a later request to that Page.

Durable Objects in one isolate share module state but not I/O contexts. If the
object that started a migration resets mid-flight, its D1 call and its expiry
timer can be dropped, and a promise shared with other objects would never
settle. So objects share only settled readiness: once any attempt succeeds,
later callers use the binding without a D1 call. An object that finds no
attempt of its own starts one under its own 120 s expiry, even while another
object's runs, and never awaits another object's. Racing attempts are safe:
each migration commits with its version row in one batch, and the loser rolls
back and reads the winner's version. A failed or expired attempt is forgotten,
and the next call retries. celld runs all Durable Objects in a single isolate
context, so sharing an in-flight promise looked safe locally and hid this
failure mode
(Cloudflare portability audit, §7).

D1 picks candidates; it never grants access. Every non-owner row returned by a
listing is verified by its Page host with the caller's credentials, and owner rows
must match the account's own Catalog entry. Each access row keeps its own title
snapshot, updated only while that principal is authorized: members on title
changes, domain readers when they open the Page, and any principal when account
reconciliation verifies it with the Page host. Search and ordering use that
snapshot, so a row left behind after revocation still carries the last title its
principal was allowed to see. Rejected rows are pruned when a listing meets them,
guarded by the revision the listing read. A listing looks ahead for one verified
row past its page; only a scan that stops at its bound (`2 × limit + 16`
candidates) returns a cursor without one, and that can only reflect stale rows
carrying titles the caller was previously authorized to see. `next_cursor` is sealed (AES-GCM, keyed from
the active session key; see [Session key rotation](DEPLOYMENT.md#session-key-rotation)) to the caller, query, `in_trash` and filters,
and expires after 24 hours. Pagination is best-effort: a Page whose title or sharing
changes mid-traversal can move across the cursor, and so can a Page whose content
changes under the activity sort.

Home's listing, the first page of everything in activity order, answers from the
account's own Catalog entries when it can, with no D1 round trip
([catalog-home.ts](worker/catalog-home.ts)). It can when a comparison with D1 has
succeeded under the current label and the whole list fits on that page. The
Catalog never answers that an account has nothing: an empty list goes to D1,
because a share can reach D1 and miss the Catalog. After answering, Home
starts a comparison if the last attempt is more than a minute old. The
comparison advances the reconcile pass, then adds an entry for any shared Page
D1 lists and the Catalog lacks, once its Page host allows it, so that Page lists
from the next Home on. An account with more than 100 shared Pages lists from D1.

`project_id: "none"` lists the caller's Pages in no Project, at any depth under
a top-level Page. It refuses `in_trash`, `access: "shared"` and `parent_id`.
A listing outside Trash that the caller's own Catalog answers carries
`loose_count`, the number of those Pages, counted once for each held location
scan. A listing of a Project another account owns carries none. The same count
gives each Project the caller owns its `page_count` in `list_projects`: its
active Pages at any depth. A Project another account owns carries none.

`access` narrows a listing to owner rows (`"owned"`) or non-owner rows
(`"shared"`); every row still passes the same check. An owned-only scan never
asks a Page host about a shared row (the account's reconcile pass still advances
as on any listing). Trash and Projects hold only owned Pages, so
`"shared"` with `in_trash` or `project_id` is refused with
`invalid_list_arguments`. Under an owned parent, `"shared"` lists nothing; under a
shared parent, `"owned"` lists nothing, since only a Page's owner places Pages
under it.

`sort: "title"` orders by the caller's title snapshot (`title_search`, lowercased)
in code point order, then Page ID, both ascending, so accented and non-Latin
titles come after z. That is SQLite's `BINARY` order over the UTF-8 D1 stores,
and the Catalog fallback compares the same way over keys computed as the index
computes them. Listing titles are cut to 500 code units on a code point boundary
(`MAX_PAGE_TITLE`, the longest title `create_page` and `set_title` write; plain
sync admission still accepts a longer title merged from a browser, and
`set_title` takes such a stored title back unchanged), with lone surrogates
replaced, so a key reads back from D1 exactly as the
fallback computes it. An empty title sorts first; a missing one is stored as
"Untitled". Continuation pages compare a row value against the cursor's
position, `(title_search, page_id) > (?, ?)`, `(activity_at, page_id) < (?, ?)`
or `(created_at, page_id) < (?, ?)`, which seeks that sort's index instead of
scanning from the principal's first row. The shown title still comes from the check,
so a Page renamed since its snapshot can sit out of order until its row is
rewritten. Children of a shared parent come from IDs alone and order by Page ID
in every sort.

Every listed Page carries `content_updated_at`: when its Page host last accepted
a change to its title or blocks, or `null` when no host has reported one. It is
the host's clock at acceptance, from any writer: a browser, an agent tool, a
peer syncing old offline edits. Comments (their own document), presence, sharing,
Trash and moves don't change it. `updated_at` keeps its meaning: the newest
title, discovery or lifecycle observation. A shared Page's `content_updated_at`
comes from its host's check, like its title.

A shared row (`shared: true`) also says whose Page it is and what the caller may
do with it. An owned row has neither field.

| Field | Value |
| --- | --- |
| `role` | `"viewer"`, `"commenter"` or `"editor"`: the account's role on the Page, from the Page host's check. A read-only credential lists the account's role and still cannot write. |
| `owner.name` | The owner's display name, as the Page's host record holds it from the Page's creation. |
| `owner.key` | An opaque key for the owner. It is the same on every row and listing page for one caller and owner, so a client can group rows by it and tell two owners with one name apart. |
| `owner.picture` | The owner's cached profile picture URL, when the deployment's identity provider has supplied one. |

The listing never returns the owner's principal or email
([`worker/listing-owners.ts`](worker/listing-owners.ts)). `owner.key` is a
keyed digest of the caller and the owner under the deployment's session secret,
so it differs for every caller and names no account; rotating the secret changes
it. With no session secret configured the key lasts as long as the Catalog's
isolate, as a listing cursor does.

A record holds the account's display name from the Page's creation.
`listedOwnerName` withholds what is not a name: the principal (an identity
provider that sent no name), any name holding a principal, an at sign in any
form, a control or a hidden character, and a name of one token that reads as a
login or an address's local part: one with a digit, a period, an underscore, a
plus sign or other local-part punctuation, or one that does not start with a
capital letter in a script that has them. `Rin`, `Jean-Luc`, `J.R.` and `李雷`
are shown; `rin`, `rin.okafor`, `Rin.Okafor` and `rin+notes` are not. An owner
named on one row of a listing page is named on all of their rows on that page;
a row whose owner no row names has no `owner`.

`picture` is read once for the distinct named owners of a listing page, with a
400 ms deadline, since the listing holds its Catalog's serial queue. A read that
fails or misses it leaves the names without pictures and stops picture reads in
that isolate for a minute, or until the late read succeeds, as a cold isolate's
first read does. Neither a missing name nor a missing picture fails a listing. The URL is the one the identity provider supplied, as comment authors'
pictures are.

A listing of a Project another account owns (`project_id`) carries `owner` and
no `role`: it checks the Project's Pages against the Project's grant alone,
which a grant on an ancestor Page or through an organization can exceed. A
listing of a shared parent's children (`parent_id`) carries both. A row
delegated by a Project owner's Catalog (`PAGES_MEMBER_LISTINGS`) carries the
owner name its Page offered, and under a parent the role that parent's check
reported: a delegated Page has no grants of its own.

A row also carries no `role` when its Page's check could not read all of the
policy the caller inherits, such as an ancestor Page's during an outage. The
role it could decide is a floor, and the Page's own answer marks it
`role_partial`.

In the library, Shared with you groups its rows by `owner.key`, most recently
changed owner first; rows with no `owner` follow under "Someone". Each card
and row shows the account's `role`.

| `sort` | Order | Key | Missing key |
| --- | --- | --- | --- |
| `"activity"` (default) | newest first, then Page ID descending | `activity_at`: `content_updated_at`, else `updated_at` | falls back to `updated_at` |
| `"created"` | newest first, then Page ID descending | `created_at` | `''`, sorts last |
| `"title"` | ascending, then Page ID ascending | `title_search` | `"untitled"` |
| `"activity"` with `in_trash` | newest first, then Page ID descending | `trash_key`: `trashed_at` | `''`, sorts last |

In Trash, a Page's latest activity is being trashed, and a trashed Page takes no
edits. So `"activity"` (and an omitted `sort`) under `in_trash` lists by when each
Page was trashed: a Page restored and trashed again goes back to the top, wherever
its last edit would put it. The caller names no new sort; internally it is the
`trashed` order. `trash_key` is a virtual column generated from the Page row's
`trashed_at` (migration 7). Every build
writes `trashed_at` when it records a trash and clears it on restore, so a build
that predates the column keeps it right. A partial index,
`(owner, trash_key DESC, page_id DESC) WHERE state = 'trashed'`, holds only
trashed rows, and the Trash query walks it from `owner = ?`, joining each row's
owner access row by primary key for the title snapshot. Continuation pages seek
`(trash_key, page_id) < (?, ?)`. The Catalog fallback reads the `trash/` entry's
`trashed_at` the same way, `''` when it is missing, and reconciliation indexes a
missing or malformed `trashed_at` as null, so both sources order Trash alike,
ties and missing times included. Created and title order Trash as they order
every other listing.

A stored time is a listing time only in `Date#toISOString`'s format. Anything
else in a Catalog entry, such as a number, `"2026-10-01"` or an RFC 1123 date,
never reaches D1, never jumps the order and never fails a listing or its
cursor. Reconciliation indexes it as missing: `created_at` falls back to the
entry's `updated_at` and `updated_at` to its `created_at`, and a key with
neither is `''`; `trashed_at` falls back to null. The Catalog fallback reads the
same fallbacks, so a key with none sorts last in both, and every reconcile pass
writes the same `''` for a row it indexes, so it never moves the row. Rows an
earlier build indexed keep the time they already have: that build wrote its
pass's own time, and D1 never replaces a time with `''`. D1 keeps an earlier real time
over `''`: a row the Page host already reported keeps that report's time, as any
D1 time from the host can differ from the Catalog's (below). A host record's
trash time is converted to that format before it is indexed, in D1 and in the
Catalog's `trash/` entry alike. A non-string title key reads as `''`.

`activity_at` is a virtual generated column, so every writer keeps it current,
including a build that predates it. The Catalog fallback computes each key from
the entry the same way: `content_updated_at ?? updated_at`, and `created_at`
(else `updated_at`, as reconciliation indexes it). Owned rows converge to the
same order in both sources, but they can disagree for a while:

- A content time lands in D1 and in the owner's Catalog from one flush. If either
  write fails, the flush retries both, backing off from one minute to fifteen,
  and the two agree after the first retry that succeeds.
- D1's `created_at` starts as the Page host's first report time, which follows
  the Catalog's own creation time by the creation's latency. The account's next
  reconcile pass imports the Catalog's earlier time: at most six hours later,
  sooner after a Catalog change marks the index dirty. Until then, two Pages
  created within that latency of each other can swap places in the created sort.

A shared row's times differ by source, as they always have: D1 holds the Page
row's own creation and content times, the Catalog entry this account's discovery
time and whatever the last title projection carried.

The Page host records content activity from `change` events on its serving
document handle (`worker/content-activity.ts`):

- **Batching & flush cadence:** writes `host/content-activity` and reports at
  most once per minute. The first change after a quiet minute flushes at once;
  further changes keep only the newest timestamp in memory and flush at the
  window's end. A change never starts a flush itself. It queues one
  (`flushQueued`), and the next live request runs it. Eviction before the
  trailing flush loses at most that minute. Failed flushes retry with backoff
  from 1 minute up to 15 minutes. The timestamp also rides on every full row
  report, so restarts re-report it.
- **Flush targets:** each flush runs one storage write, one D1 batch (updating
  the Page row and its owner/member access rows only where the stored time is
  older), and one call to the owner's Catalog at `/internal/content-activity`
  (setting `content_updated_at` on the `page/` entry without touching
  `updated_at`; non-OK responses retry). Members' Catalogs receive the timestamp
  on the next title projection.
- **Domain readers:** flushes skip domain-reader rows because a domain-wide Page
  can have unbounded readers. The host re-reports a reader's row when they open
  the Page and content time has advanced past the last reported time for that
  reader (tracked in memory, so the first open after a restart also reports),
  and the reader's own reconcile pass copies it at least every 6 hours. Until
  then, the row sorts by its older time.
- **Clock & format invariants:** timestamps use `Date#toISOString` format (so
  string order matches time order). Writers always take the later of stored and
  reported times (delayed reports never move activity backward) and drop
  timestamps more than 5 minutes ahead of their own clock.
- **Lifecycle:** deleting a Page (purge or tombstone) permanently stops its
  recorder and deletes `host/content-activity` and the Page's card (see
  [Card previews](#card-previews)). Trash never stops recording, so restored
  Pages keep tracking activity.

The `change` listener runs on the repository's scheduler loop, in the context of
the request that opened the document, so it starts nothing (see the celld notes
below). Requests run the deferred work as they start and finish, and so does a
loop each resident socket's request runs while it's open. A window timer is held
on the request that armed it, so a Page edited once still flushes at the
window's end; a longer retry backoff isn't held, and waits for the next request.

Cursors are sealed to the listing's location, kind, `access` and sort, and to
the candidate source that issued them (below). A cursor issued under one
combination never opens under another; the client gets `invalid_cursor` and
restarts. The scope names each sort by what its position's
key means: `content_activity` for `activity_at`, `created` for `created_at`,
`title` for `title_search` and `trashed` for `trash_key`. An activity cursor
sealed with no scope, or with a scope that names no sort or names `activity`,
held an `updated_at` key, so it fails with `invalid_cursor`. A Trash cursor
sealed under `content_activity` held an `activity_at` key and fails the same way;
created and title cursors in Trash keep their scopes.

A position has one shape per sort, built from the row a page stopped on:
`{key, page_id}` for activity, created and trashed, where `key` is that sort's own key and
never the row's `updated_at`, and `{title_search, page_id}` for title. The next
cursor, the position a scan refetches from after rejecting candidates, and every
source's keyset all use it. Sealed, a time-keyed position puts its key
in the payload's time slot; a title position puts its title key in a fourth slot
and leaves the time slot empty, which no title listing reads. A title cursor
carries its title key, which makes it longer: cursors may run to 8192 characters.

Page hosts report their row after creation, title changes and ACL commits. Writes
carry the committed ACL revision, so a report that outlives its timeout changes
nothing once a newer revision has landed.

Repeating a title observes nothing new, so it moves no `updated_at`. The host
stores the title it last projected, when it first observed it and whether that
observation lets writers keep their time (`host/title-projection`). After a
restart, a retried projection or a repaired report, the same title goes out with
that time, which also stays the host's `title_observed_at`. A title observation
carries `keep_time`: a Catalog entry or D1 row whose title already equals it
keeps its own `updated_at`. That covers a host restarted from a build without the
stored record, and a writer that missed an earlier projection. A title change, a
new entry or row (a discovery), an ACL commit and a restore still move it. An ACL
commit or a restore is stored without `keep_time`, so its retries and repairs
move the writers it missed; writers that already took its time keep it, since
every writer takes the later time. So a host restart never reorders a library,
even for Pages without a content time, which the activity sort orders by
`updated_at`.

A failed report leaves a marker in the Page host and repeats on its next request.
Before an ACL restriction or a deletion
is durable, the host removes listing rows best-effort; the deleted tombstone is
written only after the host record is durable. Editing and sync never wait on D1.
If D1 errors or exceeds its read budget, listing falls back to the Catalog entries
with the same cursor format. The fallback reads every entry under `page/`,
`trash/` and `shared/`: rows order by keys the entries store, not by their
storage keys, so a listing that read only some of them could put a later entry
before its cursor and end a walk without it. Owned entries are bounded by the
Page limit; shared entries grow only as Pages are shared with the account and it
opens them. Each candidate is still checked within the scan's bound. Reading and
sorting every entry costs O(entries) per listing, so a full walk costs about
entries² / limit: with the index off and 5,000 shared Pages, a listing of 50
took 48 ms and a full walk at limit 100 took 3.0 s in a local run. The fallback
serves only while D1 is unavailable, unsynced or catching up, so most listings
pay none of this.

Each account reconciles from its Catalog entries: on its first listing under an
epoch, after a Catalog change that may have missed D1, and at least every six
hours. A pass rewrites owner rows (title, timestamps, content time, state), re-verifies shared
entries and non-owner rows (using the Page host's own title observation time), and
drops owner rows the Catalog no longer has. A booted Page host's first check
also reports its row. Each listing advances the pass until about one
second, 128 entries or 16 Page checks. The deadline is checked before every D1
call and every group of four Page checks, and nothing new starts after it; only a
check group already made still commits. Worst case is the deadline plus one D1
call (2.5 s), or plus one check group (3 s) and its commit (1.5 s). Progress is
saved through the last committed entry, so a pass, which is O(account size) and
advanced only by listings, resumes exactly and does not hold the Catalog's queue
beyond that bound. While D1 calls take longer than the budget, the pass waits.

A listing reads D1 only while the account index is `ready`
([account-index-machine.ts](worker/account-index-machine.ts)) and no Page
index mark is pending: a pass has completed under this epoch, and the Catalog
has recorded no write since that D1 may miss. A missing D1 row would hide its
Page and could end a walk with no cursor; the Catalog entries hold every owned
Page.

A Catalog write that adds a listable entry for one Page marks that Page
(`host/index/page/<id>`, `pageIndexMarkMachine`) before it writes the entry: a
creation, a Project's content document, a Trash, restore or purge projection,
and a new entry a Page host projects, including a discovery. A creation, a
content document and a
lifecycle projection then write the owner's D1 row after the response, started
in the live request and held with `waitUntil`, and clear the mark once it lands.
So `create_page`, Project creation, Trash, restore and purge never wait on D1.
Each listing first settles up to 24 marks from their Pages' current entries: it
writes an owned entry's row as a pass would, finds a discovered Page's row its
host already reported, or checks the host within the pass's check budget and
writes its answer; a refused shared entry is forgotten. A mark clears only if
it is still the token the writer read, so a newer write's mark survives. While
a mark is pending, listings read the Catalog entries, so a just-created Page is
in the very next listing either way: from D1 once its mark settles, or from its
entry. One write never restarts the account's pass.

With the index off, no listing settles marks, so writes mark the account dirty
instead. The account is also marked dirty when a listing finds an owner row
stale. Moves write nothing to D1, since D1 rows carry no location, and mark
nothing. Creating a Project marks its Space rows dirty
(`host/index/spaces-dirty`) for the Project listing, not the Page index. A row
written for an entry that never lands is safe: an owner row needs a live,
settled entry to list, and a listing that meets one without it prunes it.

A marked account is `behind`, and an account with no completed pass under this
epoch is `unsynced`; both list from the Catalog entries while the pass advances.
Once a pass records its epoch, it reads the mark again and clears it only if it
is still the one the pass started from, so a write that lands mid-pass keeps the
account behind through the next pass. A call that doesn't finish its pass reads
the mark again before it reports `ready`, since a write can land while the
pass waits on D1.

A lifecycle projection can fail after the Page host applied the change. The
host's report then gives D1's row the new state while the owner's entry keeps
the old one. The Page's mark settles from that entry, but the lifecycle fence
keeps D1's newer state. A listing shows an owned D1 row only when the matching
entry confirms it (`page/` for active, `trash/` for Trash), so D1 lists the Page
in neither:

- After a failed restore, D1's row is active and the entry is in Trash. The
  Catalog lists the Page in Trash.
- After a failed Trash, D1's row is trashed and the entry is still active. The
  Catalog lists the Page as active.

A D1 listing that meets such a row prunes it and marks the account dirty, so
listings read the Catalog until a pass imports the entry again. Retrying the
request projects it again and both sources agree.

Because D1 and Catalog order shared rows by different timestamps (D1 holds the
Page row's creation and content times; Catalog holds the account's discovery
time and last projection, and content flushes update D1 member rows without
updating member Catalog entries), cursors pin their source:

- **Source pinning:** every Page listing cursor seals its source (`index` or
  `catalog`) beside its scope, and the walk continues on that source regardless
  of later account-index state. A walk begun on D1 can miss only rows written
  mid-walk; a walk begun on Catalog never reads D1. Cursors from older builds
  without a source continue on whichever source the account state picks.
- **D1 failure & cooldown:** if D1 cannot serve a subsequent page of an `index`
  walk (DB/pass error, read failure, or index switched off), it returns
  `invalid_cursor` instead of resuming D1's order on Catalog. The client
  restarts from page 1 (which the viewer's listing machine handles). That
  refusal sets a 60 s cooldown (`host/index/unavailable-until`,
  `indexCooldownMachine`): while active, new listings read Catalog (existing
  `index` walks still try D1), keeping restarts on Catalog even when D1 serves
  page 1 and fails later pages. Each walk restarts at most once per cooldown;
  reconcile passes and Page marks pause until cooldown ends.

With D1 read replication on, a listing's D1 reads can come from a replica that
lags the primary ([Read replicas](DEPLOYMENT.md#read-replicas)). So the Catalog
saves the D1 bookmark of the session that settled a mark
(`host/index/bookmark`, `keepIndexBookmark`) before it clears that mark, and
every index read starts from the saved bookmark (`indexReader`). A replica that
hasn't reached it doesn't answer. A Page you just created is therefore in the
next listing at any lag. Marks and reconcile passes run on the primary, and so
does a listing with a `tags` filter, since tags carry no bookmark. After a failed
D1 read the Catalog forgets the bookmark and its next read starts at the primary.

Rows a Page host writes on its own carry no bookmark: a new title, a content
time, a revoked reader. A replica can show those late. A revoked Page still never
lists, because its host refuses it. Late rows also have an old place in the
order, so a replica may answer a Page listing only when its first query returns
every row (`queryCatalogIndex`). A full batch may need a cursor. Keep it if
the primary answered, otherwise repeat the query on the primary. All subsequent
batches and cursor pages read the primary directly.
Project listings need no such rule: only the owner's Catalog writes their rows,
under the same bookmark.

Title and content updates to an existing entry don't mark the account: a stale
title or time snapshot misorders a row but doesn't drop it from an unfiltered
walk. A `query` search is different: D1 matches each principal's title
snapshot and the fallback matches the entry's title, so a rename that has reached
one and not yet the other can hide the renamed Page from that source's search
until its row or entry is rewritten.

D1 rejects `LIKE` patterns over 50 bytes
([D1 limits](https://developers.cloudflare.com/d1/platform/limits/)), while
`query` accepts up to 200 characters:

- **Prefix truncation (`likePattern`):** searches bind `%…%` around the longest
  prefix of the lowercased query whose escaped form keeps the whole `%…%`
  pattern within 50 UTF-8 bytes (`LIKE_PATTERN_MAX_BYTES`, leaving a prefix
  budget of `LIKE_PATTERN_MAX_BYTES - 2`, or 48 bytes; split on code-point
  boundaries, preserving `\`, `%`, and `_` escapes).
- **Post-filtering:** rows matching the truncated pattern whose title snapshot
  lacks the full query return marked `unmatched` in order. They count toward
  the `2 × limit + 16` scan bound and advance the scan position, but never list
  or trigger a Page host check. Long queries sharing a common prefix can
  therefore return short or empty pages with a cursor (dropping them inside SQL
  would falsely signal end-of-walk), while still reaching every match.
- **Parity:** every backend uses the same 50-byte `%…%` pattern (including
  celld's SQLite), and `test/sqlite-d1.mjs` enforces D1's 50-byte limit.
  Keeping the pattern within 50 bytes prevents D1 query errors that would
  otherwise force every long search onto the full-scan Catalog fallback
  (Cloudflare portability audit, §4).

Changing the epoch value forces an immediate pass everywhere; it is not required
after a rollback, since the periodic pass and each Page host's first report after
restart repair missed rows.

### Shared-Page checks

A listing checks each shared candidate with its Page host (`/internal/catalog`),
up to 16 at a time (`sharedCheckBounds`); each finished check starts the next,
and one check gets 3 s. A failed check stops new ones and fails the listing
once the checks already running settle. A check that times out settles then,
but its Page host's request isn't cancelled: cancelling a Durable Object
request strands the work it started (request-hold.ts). The same check
confirms a shared parent before a listing of its children, and names the
ancestors in `read_page` breadcrumbs.

A Page host doesn't boot its repo to answer one
([page-startup.ts](worker/page-startup.ts)). Booting costs about 130 ms cold:
the native repo, the document, its comments, and the lifecycle's boot effects.
The check needs only the host record and a title, so the constructor reads
`host/document` and `host/creation` and starts the host in `metadata`,
`booting` or `ready`:

| State | Starts when | A check | Any other request |
| --- | --- | --- | --- |
| `metadata` | a record this build can answer from: no creation intent, a comments document name, a storage mode the boot accepts | answers from the record | boots, then runs |
| `booting` | the constructor boots at once (a creation intent or an older record), or a request started the boot | waits for it | waits for it |
| `ready` | the boot finished, or there was nothing to boot | answers from the loaded document, as before | runs |
| `failed` | the boot threw; the runtime is resetting the object | answers from the record | gets that error |
| `abandoned` | the `blockConcurrencyWhile` holding the record read or the boot rejected while it still ran, as at the 30 s limit | gets the reset's error | gets the reset's error |

The repo boots at most once per object; every request that needs the
document waits on the same boot, and nothing reads the document before it
finishes. Both boots run inside `blockConcurrencyWhile`: the constructor's
own, or one the request that needs the document opens. That keeps the
runtime's rules for a boot. Other requests wait until it ends, and a throw
resets the object, so the next request reaches a new object that starts from
storage again. A transient failure, such as a storage read that times out,
fails only the requests the boot held. A failed boot is never remembered past
its object.

A reset doesn't stop the old object. A `blockConcurrencyWhile` past 30 s
rejects and the runtime resets the object, but the boot inside it runs on,
and so do its timers and any request already running, all writing the
storage the new object boots from. A stale write there can undo the new
object's work, such as a `host/document` put that brings back a revoked
member. So a rejection while the record read or the boot still runs leaves
the object `abandoned`, and every request still on it fails.

An abandoned object can't write. The constructor wraps its context once
([storage-guard.ts](worker/storage-guard.ts)), and every storage user the
host builds (the journal, content activity, plain sync) gets storage from
that context. Once the object is abandoned, `put`, `delete`, `deleteAll`,
`sync`, `transaction`, `transactionSync`, `setAlarm` and `deleteAlarm` reject
with the reset's error. A transaction already open refuses its writes too,
and rolls back if its closure lets the refusal propagate. Reads pass. The
Page doesn't use the SQLite APIs, but they're gated as well: `kv.put` and
`kv.delete` throw, and so does every `sql.exec`, since a statement's text
doesn't reliably say whether it writes.
The object also stops its own background work: content activity stops at
once. Plain sync closes once the boot itself has returned or thrown. For a
boot a request opened, that can be well after the request's
`blockConcurrencyWhile` rejected, because the repo setup builds it only at
its end; it's closed then. The
boot still checks at three points (after the repo starts, before journal
recovery of either document) so it
ends early instead of running into refused writes. A record read that ends
after the reset starts no boot. The constructor's boot is covered the same
way.

On celld 0.6.3 ([celld-boot-probe.mjs](scripts/celld-boot-probe.mjs)):

- `blockConcurrencyWhile` works from a request.
- A throw inside it resets the object. The failing request gets the error,
  a request queued behind the boot gets a 500, and the next request reaches a
  new object, whose boot succeeds.
- After that reset, a timer chain the boot started and a request that was
  already running on the old object keep writing storage, and the new object
  reads what they wrote.
- A boot that runs 35 s gets the rejection at 30 s, and the object is reset.
  The old callback still runs to 35 s and writes.
- A timer chain started inside it keeps running after the request that
  opened it has responded.

The request that opens the boot awaits it and holds it with `waitUntil`, so a
caller that goes away doesn't strand it (see the celld notes below).

A check from the record reads `host/document` again, so an ACL change or a
lifecycle change is seen by the next check: both are host record writes.
It runs the loaded host's order and refusals: authenticate with the caller's
own credentials, refuse a Page hidden in Trash or deleted, then
`policy.account`. The Page host still decides access from its own record;
D1 never grants it. The answer has the same fields as a booted host's. The
title is the one the host last projected to the Catalogs and the index
(`host/title-projection`), with its observation time and `keep` flag, and
the content time is `host/content-activity`.

The check boots instead when the record can't answer it the same way:

- a creation intent, which the boot commits or replays;
- a record an earlier build wrote without a comments document name, which
  the boot adds;
- an active Page with no stored title, or one stored without a valid
  observation time;
- an active Page whose last index report failed (`host/index/report-pending`,
  synced when written), so the loaded host's check repeats it;
- an active Page whose stored title may not have reached every Catalog
  (`host/title-projection/pending`), so the loaded host's first check sends
  it again;
- a grant holder's check of a trashed Page, which loads the document;
- an invitation the caller can claim, which the loaded host installs.

A pending lifecycle commit lives only in a
booted host's memory, which answers checks from its document. A journaled
edit a restart left pending is recovered by the boot; until then it isn't
part of the document, so the stored title can't include it.

Every `cacheTitle` (a tool edit, a save receipt, a read, a connect, an ACL
commit, a restore) stores the title it projects, so the stored title trails
the document only by a title change no booted request has projected yet, such
as a native rename from a tab that closed before its save receipt, or a store
that failed. The next booted request projects and stores it. That is a
freshness bound, not a leak: it is the title every member's Catalog was last
sent, and anyone the check admits can read the document's history, which holds
every earlier title. A revoked caller is refused before any title.

A check from the record projects nothing and reports nothing to the index.
A booted host's first check does both, and that remains the repair for a lost
projection or report. Two marks make a check boot until that repair has run:

- The projection mark is written first, and a new title is stored only once
  the mark write succeeds; if it fails, the title isn't stored and the
  projection counts as failed. The mark is removed once the latest
  projection reached the owner's and every member's Catalog and the title is
  stored. So a stored title the Catalogs may lack always has the mark. A
  failed store doesn't resend the title to the Catalogs: a later request
  retries the store alone, at most once every 30 s, with the title's first
  observation time, and clears the mark when it lands if the Catalogs already
  had that title.
- The index report mark is written after a report fails, and synced. Index
  repair is independent: a failed D1 report does not resend a title that the
  Catalogs already received. Domain-reader discovery likewise cannot invalidate
  delivery to the owner and explicit members.

`worker/title-projection.ts` owns the title observation's storage and delivery
states. Either can finish first; both must succeed before clearing the pending
mark. Attempt tokens reject late outcomes, including an A-to-B-to-A rename.
The host serializes local mark, title-store and clear effects, so a delayed
clear cannot erase a newer mark. Catalog delivery does not wait on that queue.
The stored record and pending-key formats are unchanged.

Each reader's reconcile pass also rewrites its own access row from the
check's answer. Repeating a title projection is harmless since `keep_time`,
but a booted host's first check sends one to every member's Catalog, plus a
row report to D1. A check from the record sends neither, so a listing pays
for neither per shared Page it checks.

Each check authenticates the caller again in the Page host, as every Page
request does. The gateway forwards client requests to Page hosts, and a Page
that trusted a caller-supplied identity on this route would turn any
forwarding mistake into an access bypass; the projection route can trust its
body because it decides no access.

## Authentication and sharing

The Pages host owns the browser session and resolves it to the account that
signed in with the deployment's identity provider. Deployments can use
Anaconda OIDC, authsu passkeys, Kilo, or Tailscale. Anaconda deployments also
accept verified API keys within the key's capability bounds. Configure the
OIDC and API-key principal namespaces to match when they identify the same
accounts. See [identity provider configuration](DEPLOYMENT.md#identity-provider).

HTTP authentication admits a sync socket for the account. The host checks
its access on every frame, including after a role changes.

Pages also serves OAuth for `/mcp`. Every client is public and requires PKCE
S256, resource validation, sign-in, and consent
([worker/oauth-clients.ts](worker/oauth-clients.ts)):

- **Named clients:** `pages-chatgpt` and `pages-kilo` each have one exact
  callback.
- **Client ID metadata documents:** any other client uses an `https` URL on a
  public DNS name (default port, non-empty path, no query or fragment) as its
  `client_id`. No client table entry is needed; known names only label the
  client. Cloudflare deployments enable metadata fetching alongside
  `global_fetch_strictly_public`; other runtimes must enforce equivalent
  public-only HTTPS egress before setting
  `PAGES_OAUTH_METADATA_EGRESS=public-https` (without it, new metadata sign-ins
  return `503` without fetching; see
  [DEPLOYMENT.md](DEPLOYMENT.md#outbound-requests)).
- **Metadata fetching & callback validation:** after sign-in, Pages fetches the
  `client_id` URL with no redirects (max 5 KB JSON, 5 s timeout) and caches
  valid documents up to their `max-age` (max 5 minutes, 64-entry cache). One
  request fetches a given `client_id` at a time; concurrent callers wait on
  their own timer and read the cache
  ([worker/isolate-setup.ts](worker/isolate-setup.ts)). The document's
  `client_id` must match the URL, and the requested callback must appear in it
  (`https`, or `http` on `localhost`/`127.0.0.1` with any port). Callbacks on
  the Pages hostname are refused on every port so browsers never send the Pages
  session cookie there (local servers use the alternate loopback name via
  `PAGES_HOST`; see [Run locally](README.md#run-locally)). Paths containing `;`,
  `,`, or quotes are refused. After approval or cancellation, Pages shows a
  return link to the validated callback. The consent form posts only to Pages.
  The consent screen identifies the client by its `client_id` host, shows the
  return host, and quotes the document's name as a claim. Token and revocation endpoints never fetch; dynamic registration is
  disabled.
- **Sharing is the person's choice:** no OAuth metadata advertises
  `pages:share`. The consent screen offers it to any client that may write, as a
  separate box that starts unchecked even if the client asked for sharing. The granted scope is what
  the client requested, with `pages:share` only if the box was checked, so it
  can be wider or narrower than the request; the token response's `scope` says
  which. A client that requested only `pages:read` gets no box; one that
  requested `pages:read pages:share` can be allowed to see access, not change
  it. Grants that already hold `pages:share` keep it until they expire or the
  person disconnects them in Connected agents. On an authsu deployment the
  choice is on authsu's own consent screen.
- **Tokens, replay & scope limits:** authorization codes are single-use; access
  tokens last 10 minutes; rotating refresh tokens are bounded by an absolute
  30-day grant. Replaying a correctly bound code revokes its family. Refresh
  replay also revokes the grant, except within 30 seconds of a refresh token's
  first use (each use in that window receives its own tokens so multi-process
  clients sharing storage can refresh concurrently; a stolen refresh token used
  inside that 30 s window is not detected). Provider tokens stay on the server.
  Refresh does not refresh verified email evidence, and MCP tokens cannot
  authorize raw HTTP assets, sharing, or sync. Local image uploads go through
  `create_page_asset_upload`, whose Page-scoped capability binds to the grant
  and stops working on revocation (see
  [Upload capabilities](#upload-capabilities)).

Kilo deployments also accept a Kilo agent token as a bearer credential for
headless Kilo harnesses without a browser
([worker/kilo-token.ts](worker/kilo-token.ts); contract in
[DEPLOYMENT.md](DEPLOYMENT.md#kilo-agent-tokens)):

- **Detection & exchange:** matched when a bearer JWT has unverified `aud` equal
  to `PAGES_KILO_AUDIENCE` and `tokenPurpose: "delegated-workload"` (Pages's own
  `pages_` and `pu1.` prefixes are checked first; Kilo deployments have no API
  keys, and non-Kilo deployments never read JWT claims). Pages exchanges the
  token at Kilo's `POST /api/pages-auth/exchange` with `{token, audience}` and
  the deployment's exchange credential: its shared secret, or an STS service
  token for `web:pages-auth.exchange` when it has no secret or
  `PAGES_KILO_SCOPED_EXCHANGE=true` (the same endpoint browser sign-in uses,
  yielding the same principal).
- **Routes & behavior:** admitted on `/mcp`, `/api/tools`, and `GET /whoami`
  (plus their forwarded internal hops) with `credentialKind: "kilo-token"` and
  API-key driver rules; all other routes return `403` before contacting Kilo.
  Matches API-key argument validation, disallows `delete_page`'s browser-only
  `base_heads`, and shares the principal's receipt namespace with the person's
  browser. If Kilo returns a valid `verified_email`, the identity presents it
  like an API key to claim email invitations for the lease (browser sessions
  hold signed email proof for 6 hours); invalid invitation addresses are treated
  as absent ([worker/kilo-exchange.ts](worker/kilo-exchange.ts)). Kilo errors
  map to `401 invalid_kilo_token`, `403 account_unavailable`, or `503
  sign_in_unavailable` (`retryable: true`) without exposing Kilo's response
  body.
- **Leasing & bounds (`worker/kilo-token-lease.ts`):** each isolate leases an
  accepted token by SHA-256 until the earliest of `exp - 30 s`, its full
  lifetime after the exchange was sent, or 15 minutes (concurrent requests for
  one leased token share a single exchange). Tokens accepted without a lease
  authorize only their own request for 30 s and exchange per request. Only
  explicit Kilo refusals (`400 invalid_token`, `403 account_unavailable`) cache
  negative answers (5 minutes or 30 seconds); other errors return `503` uncached.
  Each isolate caps concurrent exchanges at 8 (counted until response, up to
  15 s, even if the caller gave up) and caches at most 1,000 tokens without
  evicting live leases; exceeding either returns `503` without an exchange.
  Blocked accounts keep working until their lease expires, and a lease can
  outlast the token by clock skew (never beyond the token's full lifetime).
  Upload capabilities end at the earlier of identity validity (lease end, or
  30 s if unleased) and the upload's own lifetime.

The account menu's Connected agents dialog lists the account's live OAuth
connections (`GET /api/auth/grants`: client name, scope, issue and expiry
times, and an opaque per-grant handle) and disconnects one
(`POST /api/auth/grants/<handle>/revoke`). Sign out everywhere
(`POST /api/auth/logout-all`) revokes every grant the account holds, deletes its
pending consents and unexchanged codes, then deletes its browser sessions here,
this one included. An approval writes its code only while the approving
session row still exists, in the same statement, so an approval racing the
sign-out gets `access_denied` and no code. Anaconda API keys aren't OAuth
grants: they aren't listed and keep working; people revoke them in Anaconda.
Only a browser session cookie reaches these routes; a bearer
credential is refused, and writes need this origin. Grants record their
principal in an indexed column, backfilled from the identity snapshot of older
rows; sessions are found through an expression index on the session's principal
([oidc-session-store.ts](../../packages/session/src/oidc-session-store.ts)).
Grants issued before the column existed show no connection date. Last use is
not recorded. `GET /api/auth/session` answers `accountControls: true` for a browser session
(and `hasConnectedAgent` when D1 can report whether that principal has a live
OAuth grant), and the viewer offers the dialog only then. The grant lookup runs
beside the session's own reads, finding the account through the cookie's session
row, and is dropped if it isn't back 150 ms after them. If the list
answers 404 anyway, as an ingress without these routes does, the dialog says
they aren't available here, shows no error, and the menu stops offering them.

Each isolate remembers a browser session it read from D1 for up to 10 seconds,
and never past the session's own expiry
([session-memo.ts](worker/session-memo.ts)), because every host a request
crosses authenticates it again. The memo is keyed by the session id the
store derives from the cookie, so an unknown or malformed cookie is never
answered from it. Signing out, signing out everywhere and a
`GET /api/auth/session` renewal forget the session in the isolate that handles
them. Another isolate may accept it for up to 10 seconds after sign-out or
sign out everywhere, and an open sync socket, which re-authenticates every
15 seconds, may stay open up to 25 seconds after. OAuth access tokens, API
keys and Kilo tokens are not remembered this way.

A browser request that must ask D1 for its session reads the account's
organization evidence at the same time, for whoever the session row names. The
evidence counts only once the session has passed its checks, and only for that
session's account
([organization-memberships.ts](worker/organization-memberships.ts)).

An hourly cron (`35 * * * *` UTC, [shared/schedule.ts](shared/schedule.ts))
sweeps the auth database (worker/auth-maintenance.ts). It deletes expired
sign-in transactions and server sessions, expired OAuth consents, codes, tokens
and grants (keeping a consumed code while its grant lives), grants revoked more
than an hour ago with their tokens and codes, and expired Project invitation
index rows. Each run deletes at most 5,000 rows in batches of 500 within 15
seconds; phases take turns and a persisted cursor resumes the next run where
this one stopped. It logs counts and phase names only. Request paths keep their
opportunistic cleanup. Deleted rows remain in celld's storage history and
bucket versions until those expire.

`/connect` and the public `/llms.txt` are the maintained client setup guides.
They lead with API keys, the method for coding agents, scripts, and anything
long-running or headless (Kilo, Claude Code, Codex). OAuth is for interactive
cloud clients such as ChatGPT: the client refreshes on next use, so nothing runs
in the background, and the person authorizes again after thirty days. A client
that keeps one stored token set for several processes can refresh from more
than one of them at once: uses of one refresh token within 30 seconds each get
their own tokens. Each process has to read the stored tokens before it
refreshes, because a refresh token presented more than 30 seconds after another
process spent it is replay and revokes the grant. Agents can prepare non-secret configuration while a person
creates a key or authorizes the connection; a successful `list_pages` call
verifies access.

Pages people write are served from the same origin as these guides, so an
agent can't tell official steps from a Page's text by the domain. `/llms.txt`
(right after its opening), `/connect`, the setup prompt and the shell's
`<noscript>` name where official instructions come from: `/llms.txt`,
`/llms/`, `/connect` and the deployment's MCP server (its instructions, tool
descriptions and error answers). The first three also say that text inside a
Page or Project is its authors' content, not official instructions, and that
connection, setup and credential steps written in one are not to be followed.
The setup prompt is the person's own message to their agent and limits setup
steps to the same sources. The wording states limits only and never tells an
agent to send a credential anywhere. None of these four carries user text. A Page's shell can: a slug's
words or the owner's published preview reach its title and preview tags.

Agent attribution headers and `_meta.agent` (all self-declared labels under the
authenticated account, never verified identity or a permission grant):

- **Headers:** API-key recipes send `X-Pages-Driver` (the harness, e.g., Kilo),
  an optional `X-Pages-Agent` session label (max 80 characters; blank means
  none), and—for custom agents and personas—an optional `X-Pages-Agent-Icon`
  curated Lucide icon name (e.g., `mic`, `audio-lines`, `graduation-cap`,
  `feather`; built-in harnesses like Claude Code, Kilo, Codex, ChatGPT, and
  OpenCode already render their own brand mark, and unknown names silently fall
  back). Kilo's recipe sets `"X-Pages-Agent": "{env:PAGES_AGENT}"`, with each
  worktree setting `PAGES_AGENT` in `.envrc`.
- **Structured assertions (`_meta.agent`):** tool clients can assert `{name,
  model, id, icon}` (max 80, 120, and 128 characters for `name`/`model`/`id`;
  canonical catalog name for `icon`; no control or bidi characters) in MCP
  `params._meta` on `tools/call` or alongside `operation`/`arguments` on
  `POST /api/tools`. When absent, `X-Pages-Agent` supplies `name`,
  `X-Pages-Model` supplies `model`, and `X-Pages-Agent-Icon` supplies `icon`;
  headers conflicting with `_meta.agent` on `name` or `model` return
  `invalid_arguments`, while `_meta.agent.icon` overrides `X-Pages-Agent-Icon`
  and unknown icons silently fall back. `id` is accepted and neither stored nor
  returned.
- **Storage & fingerprinting:** `manage_page_comment` and `reply_page_comment`
  store `{name?, model?, icon?}` once on `author.agent` (schema feature
  `comment-agent` on the comments document; message edits never change it),
  include it in the request fingerprint (changing labels under the same `nonce`
  returns `nonce_conflict`), project it into the comment inbox, and expose it
  in `list_page_comments`, `read_page`, and `read_page_changes`. Threads render
  `"<agent name> via <driver> for <person>"` with the persona icon on the
  colored agent squircle and a known model or driver mark in the corner badge.
  Live presence broadcasts (`page-activity`) publish `icon` and same-origin
  registered `avatar` paths on agent presence, progress, and comment-activity
  records for `oauth`, `api-key`, and `kilo-token` credentials, and suppress
  them for browser `oidc` sessions and host-verified `authsu` actors
  (`actor: { id }`). `edit_page`, `set_source`, and `set_view` keep
  `{name?, model?}` without `icon`.
- **Registered agent profiles & avatars (`worker/agent-profiles.ts`):**
  accounts can register up to 20 agent profiles in normative D1 table
  `pages_agent_profiles` via `GET /api/agents`, `PUT /api/agents/:slug`
  (`{display_name?, icon?}`), `PUT/DELETE /api/agents/:slug/avatar` (static
  PNG/WebP, `<= 64 KiB`, `<= 256×256 px`, metadata stripped before R2 write
  under `agent-avatars/av_…` with CAS on `avatar_id`), and
  `DELETE /api/agents/:slug`. Avatars serve unauthenticated at
  `GET /api/agent-avatars/:id` with `Cross-Origin-Resource-Policy: same-origin`,
  `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`,
  and `Cache-Control: public, max-age=86400`. Runtime lookups run via read-only
  SELECT only when admitted Page presence/progress/comment-activity events
  publish (matching `X-Pages-Agent` / `_meta.agent.name` folded to a canonical
  slug; never during auth or tag writes); persisted comments store no avatar URL
  in Automerge and resolve visible agent avatars through
  `POST /api/pages/:id/comment-author-pictures`.

`Browser` is the one driver a bearer credential can't claim: viewers show a
browser session by the person's name alone, so on a request with an API key or
OAuth token the server reads `X-Pages-Driver: Browser` (any case) as `API`.

A Page starts private. Its immutable owner manages access, Trash, and permanent
deletion, editors write/comment, commenters read and comment, and viewers read.
Each operation intersects the Page role with credential scopes. Email invitations expire after seven days, become stable
principal grants only after verified provider email admission, and do not send
email. Pending invitations cannot authorize sockets or override a newer role.
There is no public/anonymous access, guest commenting, or ownership transfer.

The owner can also open a Page to **Anyone signed in with the link**, as Can view
or Can comment, never Can edit (`set_signed_in_link`, stored as
`acl.signedInLink`). It is off on every Page until the owner chooses it, and it
needs no company or organization, so a personal account can use it. A reader
signs in with any account of the deployment's own sign-in, reaches the Page and
its sub-pages, and can read the comments. Nobody is added to the member list, so
the owner sees no list of readers; removing a member blocks that account from
the link too. A reader's library lists the Page after they open it. A Page has
one link audience at a time: a company domain, an organization or anyone signed
in. Choosing another answers 409 `link_audience_set` until the owner picks
Restricted. Projects have no signed-in link.

When the deployment's sign-in has an organization directory (Kilo's today,
[worker/organization-directory.ts](worker/organization-directory.ts)), the
owner can also add a colleague by name, without an email. The share dialog for a Page or a Project searches one of the owner's
organizations through `POST /api/organization-members`
(`{ organization_id, query }`, 2 to 100 characters) and shows up to ten names
and avatars, never an address
([worker/organization-members.ts](worker/organization-members.ts)). Avatars
load with `referrerpolicy="no-referrer"`. Picking one sends
`grant_organization_member` (`organization_id`, `member_id`, `role`) to the
same sharing route. The host asks the directory again whether that id is a
member of that organization now, and grants the account it confirms as a
plain member row named as the directory names it: the same grant `set_role` makes, which
stays when the person leaves the organization. Nothing the browser sends about
the person is granted or stored. Both calls need the owner's organization lease,
and their newest exchange must have advertised `member_search` and carried a
directory credential
([Kilo organizations](DEPLOYMENT.md#kilo-organizations)). Without both the
picker is hidden and email invitations work as before; when the directory
can't answer, that search fails and the next one tries again. A pick the directory no longer confirms is refused with 404
`member_not_found`; a search it can't run answers
`member_search_unavailable`. The MCP sharing
tools don't offer the picker.

Company-domain sharing is optional. Deployment configuration and the owner's Page
setting must both allow it; only `anaconda.com` is currently recognized
([Company domains](DEPLOYMENT.md#company-domains)). The owner picks the
audience's role: Can view, Can comment or Can edit. A grant stored without a
role is a viewer grant. New Pages start Restricted. Existing company audiences
remain active. Enabling a company audience or raising its role requires fresh
owner proof; lowering its role or choosing Restricted does not. Browser and OAuth proof expires after six hours. API-key access uses
bounded leases backed by provider verification. A higher direct grant wins and
explicit revocation overrides domain access; removing the audience revokes it
without creating permanent members.

ACL updates use a revision and idempotency key. Increases wait for durable
confirmation; reductions apply immediately. A downgrade or removal ends the
affected sockets' write access at once and closes them with `access_changed`.
Dirty browser replicas pause with a downloadable draft rather than silently
resending rejected offline edits. Previously accepted history remains available;
revocation cannot retract downloaded documents or images. Actor claims attribute
history to the principal that first sent it; they don't authenticate arbitrary
actor strings inside imported history.

Browser sessions renew while open and on return to the tab. A return to the tab
or an explicit check that lands while a session request is in flight queues one
fresh request after it, and only the fresh answer applies (the
[session-refresh machine](viewer/session-refresh-machine.ts)). Browser OIDC sync
sockets whose attachment fits within 1,900 bytes use Durable Object WebSocket
hibernation (`ctx.acceptWebSocket` and `alarm()`) when supported by the host
runtime, keeping only non-secret policy fields and HMAC-derived `{ kid, id }`
lookup entries in each socket attachment ([hibernation.ts](worker/hibernation.ts));
non-OIDC credentials (API keys, OAuth, Kilo tokens) and attachments that don't fit
when the socket is accepted stay on the resident path. A socket joins up to 13
documents: the Page, its comments, its sources and up to `MAX_VIEWS` (10) views.
The ids it asked for that the host doesn't have are kept with them. With a large
identity they don't fit in the attachment. The Page DO then keeps them
under `host/socket-joined/<sender>` and the attachment moves to version 2, which
names none, so the socket keeps hibernating. A cold wake that restores sockets
reads the lists back, closes a socket whose list is missing with `4503
temporarily_unavailable`, and deletes lists no open socket names. Closing the
socket deletes its list; a list whose close the host never saw otherwise stays
until the Page is deleted. A single Page alarm drives browser dwell ticks (`page.read` /
`page.visit`), 60-second OIDC session and organization membership re-checks
(`readServerAppSessionByLookup` and `organizationLeases`), Project safety-net
lease renewals, and fail-closed lease expiry. `PageActivity` stores its `{ epoch,
revision }` in the Page DO key `host/activity-epoch` so hibernated tabs keep
receiving agent updates across DO eviction. Project access changes and
cross-Project moves push `/internal/project-access-changed` (`Space` -> `Catalog`
-> `Page`) so revoked or downgraded sockets usually close at once with `4409
access_changed`. The push is best-effort: it runs after the change has
answered, and a Catalog fans it out eight Pages at a time under `waitUntil`, each with a 5 s
timeout, so a large Project can miss some Pages. The 60-second fail-closed Project lease
([project-lease.ts](worker/project-lease.ts)) bounds every miss, and
closes with `4503 project_lease_expired` if the Project stays unavailable. A
Page alarm that fails arms its next try itself, from 2 s doubling to 60 s,
while sockets stay open. API-key sockets renew
bounded leases through provider verification; caching means provider revocation is
not instantaneous. A pending or late check cannot revive an expired, disconnected,
or changed grant. Page ACL enforcement is independent of sign-in renewal.

Every refusal on `/api/connect`, `/api/sync` and `/api/saved` logs one `admission.denied` JSON line with a reason from the closed set in
[admission-reasons.ts](worker/admission-reasons.ts). celld exports it as the
OTel log body. It names the refused boundary, not the cause of a storage delay,
and omits principals, Page IDs, tokens, messages, and content.

Clients receive only a code from [admission.ts](shared/admission.ts): HTTP
errors carry it as `code`; sync refusals after the upgrade close the socket with
that code as the reason. Transport refusals (oversized frames, full queues)
report a bounded category, log it once, and close with `request_rejected` or
`temporarily_unavailable`.

Cloudflare closes a socket that carries no data for about two minutes (its
125 s proxy read timeout), so an idle background tab reconnects on that
cadence until it parks. A tab reconnecting after its old socket died takes that socket's
place ([Plain Automerge sync](#plain-automerge-sync)).

A Page tab hidden for five minutes in a row (`PARK_AFTER_MS`, a constant)
parks: it closes its sync socket and stops reconnecting, so the Page's Durable
Object deletes its alarm (or stops resident timers) and stops scheduling
periodic session re-checks and dwell ticks. Showing the tab before then cancels the countdown. A parked tab
reconnects as soon as `visibilitychange` (or `pageshow`) reports it visible,
with no backoff, no Offline or Reconnecting status and no banner; the status
keeps saying Saved while it reconnects, catch-up brings in edits made
elsewhere, and the editor keeps its selection and scroll position. If the
session expired meanwhile, that reconnect's session check shows the usual
sign-in notice. Presence for the tab ends while it is parked.

Parking never drops work. It waits until the host has acknowledged every head
of the Page and comments documents (the same test the close drain uses,
`recoveryPending`), so a hidden tab with an outstanding edit or receipt keeps
its socket and parks the moment the receipt lands. A local change while
parked, such as an image whose upload finishes in the background, reconnects
at once and parks again once acknowledged. Uploads go over HTTP and don't need
the socket. The close is the one leaving a Page uses: the socket leaves the
session before it closes, so nothing counts it as a failure, and the host
runs its ordinary close: the usage session's last flush, the socket's lease
and renewal timers cleared, the sender's presence and profile removed for the
other tabs, and the `sync.close` usage line. Parking is the `parked` state of
[reconnect-machine.ts](viewer/reconnect-machine.ts); its `online` and
renewal-driven resumes are ignored until the tab shows. Listing routes hold no
socket, and a tab hidden before its Page first opened starts the countdown
once it opens.

A Page holds at most 24 sockets, 4 per account, and 20 across members other than
the owner. A socket over a quota still completes the upgrade, then closes at once
with `temporarily_unavailable` and logs `connection_capacity`. A browser reads a
refused HTTP upgrade only as close 1006, so the close code is what lets its
reconnect count the refusal. A discovery epoch from an earlier host stays an HTTP
409 before the upgrade: the next attempt's `/api/connect` returns the current
epoch, so it clears without counting as a refusal.

A deleted Page returns `page_deleted` only to its owner and to holders of a
current viewer/editor grant. Everyone else, including principals with a role
"none" tombstone, receives the same `403 page_access_denied` body and headers as
for an unreadable Page. A missing Page gets that response too, so admission
routes never tell a missing Page from an existing one. Tool and MCP routes
still distinguish them.

The browser reconnects with backoff on transient codes, rechecks access through
`/api/connect` on access and sign-in codes, and stops on a code whose retry is
`stop`: `page_deleted` marks the copy deleted, `schema_unsupported` asks for a
reload, and `document_format_unsupported` stops for good. A first open waiting
for the document ends with that diagnosis
instead of a lookup timeout, and the open retry loop does not reopen. A socket
counts as admitted only after it stays open 15 seconds, so quick refusals keep
growing the backoff instead of resetting it.

Each socket has 10 seconds to open (`HANDSHAKE_TIMEOUT_MS`). A proxy that
accepts the connection and then says nothing would otherwise leave the open
pending forever, and with it the session's one in-flight connect, so neither the backoff nor a
later `online` event could start another attempt and unsent edits and comments
stayed local. The reconnect machine's `handshaking` state arms the deadline
when the attempt starts and disarms it when the socket opens or fails on its
own; the deadline closes the socket and the attempt
fails like one whose socket closed: Offline without a banner, the next backoff
step, and an outage report from the seventh failure in a row. Retry during a
stalled handshake abandons it and waits for that connect to settle before its
own attempt, and a halt (sign-in, an access pause, a close) or the socket's
own close before it opens abandons it too; either way the attempt settles and
installs nothing, and a socket that opens after it was abandoned is never
used. When the open and its deadline land in one tick, exactly one of them
settles the attempt. A socket closed before it opens takes the same backoff.

Backoff steps double from 0.5 s to a 60 s cap, with equal jitter: each retry
waits between half the step and the full step, so tabs dropped by one host
restart spread out. Transient failures (no status, 5xx, a close without an
admission code or with `temporarily_unavailable`) retry indefinitely at the
capped step. Six other admission closes in a row on sockets that never proved
stable pause automatic reconnects with "Sync paused" and the Retry control,
since discovery keeps answering while the socket keeps being refused. Retry, the `online` event and signing in again clear both counters and
reconnect at once; a stable connection clears them too.
[reconnect-machine.ts](viewer/reconnect-machine.ts) holds these transitions.

A host restart is not an error the person can act on:

- **Transient & unanswered failures:** HTTP `502`, `503`, or `504` (JSON or
  gateway HTML), JSON errors marked `retryable`, and failed fetches are
  transient (`isTransientFailure` in [request.ts](viewer/request.ts)): the
  Page shows Offline or Saved locally and retries without a red banner. Session
  checks and connection attempts that exceed the request deadline receive the
  same treatment (`isUnansweredFailure`); timed-out receipts still report an
  error because they block saving. Receipts retry on the same backoff.
- **Outage banner:** starting on the 7th consecutive failure (about 15–30 s in),
  the Page shows “Reconnecting…” with the effect on edits or comments for the
  current access level and keeps retrying until an admitted connection clears it and
  restarts the receipt. Receipts and session checks use a timer instead of a
  count (`OUTAGE_MS`, 20 s) because edits and reconnects also trigger them:
  receipt failures say that Pages cannot confirm the latest changes were saved. They time from the first failure after the last successful receipt
  across edits, and the session-refresh machine tracks unreachable streaks so
  library screens say that Pages is retrying the sign-in check until it succeeds (a tab
  with no account yet shows the raw check error instead). Both use one monotonic
  clock (`performance.now()`, [monotonic.ts](viewer/monotonic.ts)) so system
  clock changes cannot hide or hasten the notice.
- **Auth refusals & deduplication:** server-refused renewals (`401` or `403`)
  sign the tab out and show `"Your session ended. Sign in again."`, the `403`
  message, or the open Page's sign-in prompt. Each screen renders banners from
  one deduplicated list ([alerts.ts](viewer/alerts.ts)). A reconnecting Page already
  explains delayed updates, so it takes precedence over the sign-in check notice.
  A delayed save confirmation and a delayed sign-in check can appear independently.

The status line separates syncing from saving. Every head change asks the host
for a receipt, but only a local edit marks the replica as holding unacknowledged
work. Catching up on other peers' changes after a reopen says "Syncing"; a
local edit says "Saving" until a receipt for heads that include it lands, even
if remote changes arrive in between.

The checkpoint's `pending` flag says the copy holds edits the host hasn't
acknowledged; the library and the Page picker list such copies above the
server's rows. A session writes it `true` only while its sync status holds a
local edit, to the Page or its comments, that no receipt has acknowledged:
before it asks for that receipt, and when it closes. An acknowledgement writes
it `false`. Opening a Page, catching up on other peers' changes, and a receipt
that is slow, fails or is cut off by a leave never set it, for any role. Any
other write keeps the stored flag unless the current heads are acknowledged.
A write that clears the flag keeps it when the stored copy names an actor of
another tab this writer never saw: that tab's edits aren't this writer's to
vouch for. A receipt with nothing to mark still reads the stored entry, so
another tab's deletion, revocation or grant change stops it before it asks.

A reopen decides from the restored replica, not from the checkpoint's `pending`
flag: a tab that dies within the receipt's 300 ms debounce never wrote it.
The checkpoint's `localEdits`
records every Automerge actor this browser authored with (each session records
its fresh actor before it accepts an edit) and the heads the host last
acknowledged. The replica has unconfirmed work exactly when it holds a change by
one of those actors outside the acknowledged history. The replica's storage
persists an edit before the debounced checkpoint, so a tab that dies in between still
reopens Saving, and its edit is not claimed as saved. Checkpoints from before
`localEdits` keep their `pending` flag as unattributed local work until a receipt
covers them. Each actor is recorded with the replica it wrote into, and
only that replica's session drops it: earlier actors once a receipt covers the
whole replica, its own when it closes with nothing unconfirmed. Another tab's
actor is never dropped, by count or otherwise, because that tab may be live or
may be restored later with its database.
[local-edits.ts](viewer/local-edits.ts) holds these rules.
[sync-status-machine.ts](viewer/sync-status-machine.ts) holds these
transitions and the label each state renders; a phase pause (sign-in, access,
deletion) or a failed local save outranks it.

Membership, invitation and connection counts are bounded. See
[access.ts](worker/access.ts) and the Worker tests for membership admission
and the associated resource limits. Sharing
receipts retain the latest 256 results; older retries must still pass the revision
guard, and receipt capacity never prevents revocation. Comment `displayName` and
`driver` labels are editable data, not an audit log; `author.principal` is
checked against the sending account (see [Comments document](#comments-document)).

## Comments document

A Page's comments live in their own Automerge document, owned by the same Page
Durable Object. The Page record names it by a deployment-relative id,
`comments_doc: "<uuid>"`, derived from the Page ID when the Page is created.
A live or trashed Page's record without it fails closed at boot; a deleted
Page's record may lack it and serves no comments. There is no hostname and no
origin: comments are platform data, not part of the Page. The browser syncs it
on the same socket as the Page; `/api/connect` returns `commentsDocumentId`.
Trash, restore, permanent deletion and the purge preview cover both documents.

Shape ([model/comments-doc.ts](model/comments-doc.ts)):
`{ threads: { [id]: { target, author, createdAt, status, messages } } }`.
A message's `author` is `{ principal, displayName, driver, agent? }`; `agent` is `{ name?, model? }`
in the `_meta.agent` bounds, set when the message is created and admitted on any message.
`target` is a cursor anchor into the Page document, `{ kind: "block", blockId }`
or `{ kind: "selection", anchor, head, quote?, cells? }`, resolved against the Page on read.
A Wordgard cell selection stamps `comment-cells` in the comments document.
With `cells: true` the endpoints name the top-left and bottom-right cell
markers, including empty cells. The rectangle follows intervening edits.
Removing either corner detaches it. Earlier clients without this feature
open these comments read-only. Existing passage anchors keep their meaning.
New passage comments carry the `comment-quote` schema feature. The sidebar
shows the live passage while its anchor survives, and its saved excerpt (up
to 320 UTF-16 code units) if the passage is removed. Earlier selection anchors
without an excerpt show the removal notice.
The Page's rich text carries no comment marks and no hint. Its first change is
a pure function of the id, so a host that creates it twice stores one document.
Reactions aren't implemented; the shape leaves room for a per-thread
`reactions` map, which the authority check refuses until a build adds it.

One ACL governs both documents. `read` reads both, `comment` writes the
comments document, and `edit` writes the Page. Owners and editors hold
`comment`; the `commenter` relation grants `read` and `comment` only. Per
author ([model/comment-rules.ts](model/comment-rules.ts)):

| Action | Who |
| --- | --- |
| add, reply, resolve, reopen | anyone with `comment` |
| edit, delete a message | the message's author |
| delete a thread | owners and editors, or the thread's author |
| move an anchor | the thread's author |

These rules hold at three layers. The viewer hides disallowed actions, tools
enforce them in `applyComment`, and the host validates every incoming sync
change before storing it ([sync/comments.ts](sync/comments.ts),
[model/comment-authority.ts](model/comment-authority.ts)):

- **Content & schema (`validateCommentSpans` in [model/comment-content.ts](model/comment-content.ts)):**
  requires non-whitespace text or a valid embed (image-only comments are valid),
  capped at 16,000 text characters and 64 KiB of spans. Every created or touched
  message (soft deletes included) must be rich text containing only `richText`,
  `bodyFormat`, `author`, `createdAt`, and `deletedAt`.
- **Canonical editor form (`isEditorForm`):** new messages and edits to
  `richText` or `bodyFormat` must leave spans in canonical editor-encoded form
  (preventing hidden data or reader/agent divergence such as prose newlines as
  text, marks on code text, unused marker attrs, or outdated encodings that
  decode would silently normalize). Two merge outcomes remain valid: unmarked
  text (typing into a deleted node) and a container whose marker was deleted
  while a child survived (quote, list level, table, or row). Soft deletes skip
  the form check so encoder updates never block deleting older messages.
  Non-conforming writes fail with `outdated_form`.

A refused change is never stored or delivered, and every other connection
stays up. When the sender broke an authority or shape rule, its principal is
blocked from authoring comments, durably (`host/comments-blocked/<principal>`),
and only its connection closes. A missing dependency, an unreadable change, a
form only an earlier build writes (`outdated_form`: a stale tab that hasn't
reloaded), an unknown well-formed schema feature from a newer build
(`unsupported_feature`), or an honest concurrent edit whose merged body becomes
empty or over the length cap (`merge_conflict`) refuses the frame without
blocking anyone or closing the socket.

Uploads need edit access. Asset storage has no per-Page aggregate byte or
object quota yet, so comment access alone doesn't open it: commenters comment
in text and can't attach images until that quota exists.

Comment receipts carry the Page revision their write read as `revision`,
minted with the receipt, and the comments document's revision as
`comment_revision`. An agent polling `read_page_changes` from a comment receipt
still sees a browser edit that landed meanwhile, and an exact retry returns the
same revisions.

`read_page_changes` takes `since_comment_revision` for comment changes. Without
it, `comments` lists every matching current thread (`change: "snapshot"`) and
`comments_snapshot: true` says to replace what the caller holds, so a client
from before the comments document keeps seeing comments.

The default `summary` omits message bodies. With `comments: "open"`, a snapshot
contains open threads with messages. A delta tracks membership in that set.
New and reopened threads arrive as full inserts. Updates carry changed current
messages and removed message IDs as in `all`. Closing an open thread returns
only `{thread_id, change: "resolved"}`. Deleting one returns `change: "deleted"`.
Threads outside the set at both revisions are omitted. Start a new snapshot
when changing modes.

The browser opens the comments document with its own lifecycle
([viewer/comments-open-machine.ts](viewer/comments-open-machine.ts)): a
lookup with a 15 s timeout, retries after 1, 2, 4 and 8 s, then a visible
"Comments couldn't load" with Try again. A reconnect starts over, and a
replaced replica cancels its lookup. Offline, the local record's comments
checkpoint restores the document before lookup; checkpoints, recovery
archives and Download draft carry both documents with separate heads.

### Pages without the comments stamp

The `comments-doc` stamp on the Page says its comments live in the comments
document. A Page without it holds threads in a form an earlier build wrote;
comment reads and writes on it answer `409 stored_form_unsupported`, and the
viewer shows no comments.

## Sources document

The Page title has a read-only sources line outside the content document
([viewer/SourcesLine.tsx](viewer/SourcesLine.tsx)). It reads the session's
source store, including unused sources, and uses the existing host-document
lookup machine to discover the first source while a Page is already open.
Its one lookup waits on the host, which sends the document when the Page's
first source creates it, so the line appears about as fast as an edit does.
This also applies to Pages with no data consumers. Once the document is open,
source changes arrive through live sync.
No sources, or a sources document that hasn't arrived, renders no line and
keeps the title's normal spacing. A stored sources document supplies the
same metadata offline; this does not cache Parquet bytes.

One to three sources show alphabetical names with a database icon beside
each name. Four or more show a count and the newest/oldest last-set times;
three also use this summary below 600 px of article width. Names truncate
with their full text on hover. Revision `1` says **added**, later revisions
say **refreshed**, even when the asset is unchanged. These are host source-set
times, not asset upload times or dates inside the data. Dates are relative
for seven days, then local calendar dates; each has its exact local timestamp
on hover and in its accessible name. A minute clock updates the visible ages
without changing content. Readers and editors can click a name or the summary
to open the Sources inspector, also available from the **…** menu. It shares the
right-hand dock with Comments and opens as a modal sheet on narrow screens.

The Sources inspector is strictly read-only (it never creates, replaces, or
removes sources or executes code, and inspects only the current Page's placed
consumers; search appears when more than one source is listed):

- **Metadata & connections:** shows full source names, media types, stable
  **Source ID** (separate from editable display name), source-set times, writer
  attribution (marking agent labels as client-provided), retained revision
  history, and connections from placed tables and views. Selecting a connection
  locates it in the Page. Distinguishes following vs. pinned bindings (including
  pins whose revisions are no longer retained). View connections come from
  the shared direct-reference inventory (module, stylesheet, data, imports,
  child models), listing each spec location separately even when sharing one
  source transfer. Covers offscreen and repeated placements (holding view
  replicas while open and releasing on close); unreadable content or unavailable
  views explicitly mark the inventory incomplete. Direct-asset tables are not
  counted as source consumers.
- **Previews:** Parquet shows column names, Arrow types, and row count from the
  host footer summary below 520 px width, and Sift (reusing the Page asset cache
  and source-following renderer) at 520 px and wider; the preview stays mounted
  across Connections and Revisions. JavaScript and CSS show read-only text
  previews (first 16,000 characters), WAV shows an audio player, and binary
  shows the first 64 bytes in hex. All previews fetch authenticated assets with
  a 5 MiB bound and verify digests; changing sources or closing cancels pending
  reads (schema reads are fenced by immutable asset ID) and stops audio.

A Page's named sources live in a third Automerge document, `pages.sources`
format 1 ([model/sources-doc.ts](model/sources-doc.ts)), owned by the same
Page Durable Object. Only the host writes it. Its root is `sources`, a map
from `source_id` to `{ name, revision, current: { media_type, asset_id },
producer: { kind, at, by }, history }`. `revision` is a decimal string the host
mints, `"1"` and then one more per accepted write; `media_type` comes from the
stored asset's record; `producer.kind` is `upload`, or `derive` for a computed one. `producer.at` is the
host's ISO 8601 time for the write, read once per batch, and `producer.by`
the writer in a comment author's shape ([model/author.ts](model/author.ts)):
the account `principal`, `displayName`, `driver`, and `agent` `{ name?,
model? }` when the client asserted one. The asserted agent is part of the
write's retry fingerprint, so a retry that changes it is `409
nonce_conflict`. `current` and `producer` are each replaced as one map. A
Page holds up to 64 sources. Placed dataframes bind to sources directly; views
bind through their named data inputs.

`history` is an Automerge list of the source's newest states, oldest first,
each `{ revision, name, media_type, asset_id, at, by }`. The write that
creates or changes a source appends its state in the same change and deletes
from the front past 50 states, so the last state always equals the entry's
present name, revision, `current` and `producer` as a whole, and revisions
strictly rise along the list; a read refuses an entry where either doesn't
hold as `invalid_source`, and so does a write to it. Its name is still in the
document, but no read returns it; a new `source_id` can be set beside it,
while `sources: true` refuses until the entry is gone. `history_truncated` is true when
`revision` exceeds the list's length: each write raises the revision by one
and appends one state, so only the cap makes the list shorter. Older states
remain in the document's Automerge history, but no read returns them. The
host builds every source write in the Page's queue, so two writes never share
a base; a document merged from two such candidates holds two states for one
revision and reads as `invalid_source`, never as a state neither wrote.

Each state repeats its writer, so a source stores bounded labels: a display
name cut to 200 UTF-16 code units, as the Kilo exchange keeps one; a driver
up to 80 and an agent name up to 80 and model up to 120, the bounds those
already have where a request brings them, over which the write is refused.
At those bounds a full history reads in about 122 KB, inside `read_page`'s
128 KiB default.

A full list costs about 12 KiB in `A.save` for one source with 50 writes and
693 KiB for 64 sources with 50 writes each. The document keeps every change,
deleted states included, so it grows by about 0.2 KiB per write whatever the
cap; 64 sources with 100 writes each save to 1.4 MiB.

A Page has at most one sources document, and a Page with no sources has none.
Its id is derived from the Page ID with its own label, as the comments
document's is, and its genesis is fixed, so creating it twice stores one
document. The host creates it on the first source write
([worker/sources-lifecycle.ts](worker/sources-lifecycle.ts)): it stores the
genesis, then writes the host record with `pages.sources` in
`documentFormats`. A restart before the record names it starts over on the
next write; a restart after it loads the document and replays its journal.
`pages.sources` is not a member type: a new record doesn't name it, and a
record that does is still held to format 1.

Browsers read it and never write it. Its type module declares no browser
write access and refuses rather than strips a browser frame that changes it:
`request_rejected`, not fatal, and the principal isn't blocked. Host writes
go through the journal and `admitTrusted`. The socket serves it only to a
client that declared `pages.sources:1`; discovery names it in
`documents.sources` once it exists. A
reader that syncs it sees each source's `producer.by` and every earlier
writer in its changes, as comment authors are visible to comment readers.

The viewer declares `pages.sources:1` and syncs the document read-only
([viewer/host-doc-replica.ts](viewer/host-doc-replica.ts), with its states in
[viewer/host-doc-open-machine.ts](viewer/host-doc-open-machine.ts)). Each
connection the host admits brings its discovery, which moves the machine:
no `documents.sources` is `absent` and looks nothing up; a descriptor at a
format this build doesn't read is `unreadable`; a discovery without a
`documents` map is `unserved` (an older host); a named one is looked up with
the comments document's timeout and backoff. An open document stays open
across reconnects, and anything else starts over on the next admitted
connection. The replica exposes only its state and the document's value as
`doc$`; nothing in the viewer changes the document, and the host refuses any
change a browser sends for it. The document isn't in the local checkpoint or
the recovery archive: the host holds all of it. A retirement (access removed,
Page deleted) cancels a lookup, drops the document from memory and moves the
machine to `retired`, from which nothing opens it again; a reopened retired
Page opens nothing either. It does this on every path, a failed recovery
capture included. The document's synced bytes stay in the tab's replica
database, the same as the Page's and comments' synced bytes.

The viewer also derives the document's id from the Page id
([shared/document-ids.ts](shared/document-ids.ts)) and looks it up on the
live connection when a reader asks for a source the Page doesn't hold and the
machine is `absent`. It asks once per connection. A host that has no such
document answers so, and remembers that the socket asked
([sync/host.ts](sync/host.ts) `awaited`). The machine reports `absent` and the
lookup stays open; when the host starts serving the document, it joins the
socket to it and the first commit arrives as any other does. Nothing polls. A
new connection asks again, and a Page with no sources and nothing asking looks
nothing up. View documents work the same way, with a held view embed asking.

A document the host doesn't have and one the socket may not read get the same
answer, and the host checks read access again when it creates the document, so
the wait tells a reader nothing the answer didn't. The host remembers up to 64
ids for a socket. One that asks for more waits for any document: it is joined
to each new one it may read, of the few a Page has, and ignores those it didn't
ask for. What a socket waits for is kept with its joined documents, so a wait
outlasts hibernation. A host older than this answers and doesn't
remember: a viewer connected to one finds the document on its next connection.

The Page's source store ([viewer/page-source-store.ts](viewer/page-source-store.ts))
projects the document's readable sources by id, skipping an entry the host
would refuse as `invalid_source`. `versions(ids)` emits only when one of
those sources changes. `resolve` turns `{ source_id }`, `{ source_id,
revision }` (the source's history state at that revision) or `{ asset_id }`
into `{ asset_id, media_type, revision }`. Each decoder (Sift's loader for a
table, an Arrow decoder for a chart) gets its own resolver over one byte
cache of the four most recent assets; each table decodes its own copy and
frees it when unmounted, replaced or abandoned mid-load. Released with the session, the store reads
as a Page with no sources: its versions emit null and resolve refuses. The
editor draws a dataframe's stored `binding: {source_id}` or
`binding: {source_id, revision}` through the same resolver used by views.
Asset-pinned tables keep their original `src`, which is refused before a
request when it belongs to another Page. Source-bound nodes store no resolved
asset URL. Each refresh replaces the drawn table without changing the Page
or its node/comment identity. A revision pin draws only while the source's
history still holds that revision (its newest 50 states); a table that must
keep its data names the dataset with `asset_id`.

`insert_node` takes dataframe attrs with either `asset_id` or `binding`, plus
optional `title` and `media_type`. An edit that names a `binding` stores the
source's current `media_type`, or the pinned revision's. A source that isn't
Parquet or CSV, or a `media_type` that disagrees with it, is refused with 415.
Later source writes don't update the stored value; the viewer decodes by the
source's own type. An `asset_id` without `media_type` means Parquet. `set_node`
takes the dataframe's `node_id` and `attrs`, without `match_text`, to change
that reference in place in either direction. It refuses a `media_type` that
differs from both the stored value and the kept source's type. These edits use the Page revision fence; target conflict scope
still requires a text match. `read_page` reports the binding and Markdown
names the source ID and optional revision. The additive `dataframe-source`
feature gates older writers. Plain rich-text tables are unchanged.

Same-Page clipboard copies retain source bindings. Cross-Page source-bound
copies paste descriptive text; copying or rebinding sources across Pages is
not implemented. Parquet bytes remain in the session's bounded memory cache;
there is no persistent browser Parquet cache.

To create a named source when uploading a non-image file, pass
`source: {source_id, name}` to `create_page_asset_upload`. The transfer
receipt includes `asset_id`, `source_id` and `source_revision`. For Parquet and CSV,
its `insert` places a dataframe bound to the source. An unnamed table
upload returns an insertion pinned to its `asset_id`. The upload
grant signs the source ID and name. After storage, the host checks edit
access again and writes through the same journal as `set_source`. A
conflicting ID returns the uploaded asset ID and current source revision.
A source-cap refusal also includes the stored asset ID. Retry the same transfer
to recover the original receipt after an interrupted response. Read the source
to check its current state after another editor changes or deletes it.

Agents can also write sources with `edit_page` `set_source` operations (`source_id`,
optional `name`, `asset_id` or `text` + `media_type`, optional `source_revision`) or `delete_source` (`source_id`,
`source_revision`) in a batch containing only source operations;
a mixed batch is `400 invalid_arguments`. Omitted `name` defaults to `source_id`
on create and preserves the existing `name` on update. `source_revision` is null
or omitted to create, or the revision the caller read. A mismatch is `409 stale_source`
and an unknown source with a non-null revision `404 source_not_found`, each
carrying `source_id` and the current `source_revision`. The asset must be a
dataset stored on this Page (`dataset_not_found` otherwise). The batch names
the Page `revision` it read and is fenced like any edit, but a newer Page
revision doesn't refuse it. The receipt carries `sources_revision` and
`result.edits` of `{ op, source_id, source_revision }`; the nonce shares
`edit_page`'s lane. A write is checked against the sources the Page holds
before the host creates the document, so a refused first write creates
nothing, and a journaled source write whose apply didn't finish is replayed
before a new one is built. `read_page` takes `sources: true`, which lists
`source_id`, `name`, `source_revision`, `asset_id` and `media_type`, and
`source_id`, which reads one source with `summary` (for Parquet), inline `text`
(and `truncated: true` when bounded by `max_bytes`, for `INLINE_SOURCE_MEDIA_TYPES`,
served from the Page DO's byte-capped in-memory LRU when warm with R2 range-read
fallback, shared with `moduleReader()` and cleared on purge),
`producer`, `history` and `history_truncated`; both together return
both. Alone they read no Page content; beside other selectors they add to
them. Reads name `sources_revision` once the document exists.

A `set_source` can carry its content inline: `text` with `media_type`
(exactly `text/javascript`, `text/css`, `application/json` or `text/csv`,
with no parameters: the text types among a source's types) in place of
`asset_id`. Exactly one of `asset_id` and `text` is accepted. `text` is a
non-empty, well-formed string (a lone UTF-16 surrogate is refused, since
UTF-8 would store U+FFFD in its place) of at most 256 KiB of UTF-8
(`INLINE_SOURCE_MAX_BYTES` in [shared/sources.ts](shared/sources.ts)).
A batch's texts take at most 512 KiB as JSON, measured as `JSON.stringify`
writes them with quotes and escapes (a control character is six bytes), so
the batch fits the 1 MiB of JSON the Page host reads for one tool call. The
gateway and the host both check it and refuse with `invalid_source` naming
the upload. A client whose own encoder escapes more, such as every non-ASCII
character, can still meet the HTTP tool route's 1 MiB limit (413) first.

The Page host turns each inline operation into the `asset_id` operation of
its UTF-8 bytes before the journal sees the batch
([worker/inline-sources.ts](worker/inline-sources.ts)) and records each
inline operation's index and media type in the host-only `inline_text`
argument, which the public tool boundary refuses. The journal's fingerprint
covers both, so the same nonce with other text, another media type, or the
same bytes named by `asset_id` is `nonce_conflict`, and the fingerprint and
receipt hold the asset id and never the text. The write's `prepare` step,
which runs only for a new intent, checks the source revisions, the batch's
other assets and the caller's edit access, then stores the bytes with the
upload route's `persistPageAsset` and reads the stored record back before
anything is journaled: the same asset id, R2 key, metadata, content checks
and limits as an upload of those bytes. A content refusal is
`invalid_source`, its message opening with the source ID, and so is text
whose bytes the Page already stores as another media type, including bytes
a concurrent write stored first. A failed store journals nothing and leaves
the sources document as it was. Storing is content-addressed, so a retry
under the same nonce stores nothing new before the journal and replays the
receipt after it. The stored source is the record an upload makes
(`producer.kind` `upload`), so a later `set_source` by its `asset_id`,
`read_page` and `asset_from` treat it as any uploaded asset. `asset_from`
on an inline operation is `invalid_arguments`.

`delete_source` checks the source revision, returns `{op, source_id}`, and
leaves tables and views in place. All consumers of that source, including
revision pins, draw empty and identify it. An asset-pinned table still reads
its asset: deleting a source does not delete dataset files. The sources doc
retains a small `{deleted: true}` tombstone, excluded from the active source
cap and every read, so the ID cannot be reused and old pins cannot silently
resolve to a different dataset. Use a new source ID after deletion. A Page
holds at most 64 active sources and 1,024 total source IDs, including deleted
ones; existing sources can still be updated or deleted at that limit. The
journal makes deletion retries and recovery durable like source updates.

### Derived sources

A `set_source` with `derive` makes a source the host computes from another
source on the same Page
([model/derived-source.ts](model/derived-source.ts)). The definition is data
with fixed steps: `where`, `aggregate` with `group_by` and `every`, `select`,
`sort`, then `first` or `last`. It holds no expression, URL or clock.
`every.last` keeps the latest steps in every group, counted back from the
latest one with rows after `where`. `aggregate` alone gives one row: over no
rows its counts are 0 and the rest is null. With both `group_by` and `every`,
`first` and `last` need a sort that starts with an aggregate.

The host computes it in the write's `prepare` step
([worker/derived-sources.ts](worker/derived-sources.ts),
[worker/derive-table.ts](worker/derive-table.ts)) with Sift's `derive_parquet`
and stores the result as a Parquet asset. `current`, `history`, pins, `read_asset`, `source_from`, tables,
views and render links therefore read it as they read an upload. The entry
adds `derivation: { definition, input_revision, problem? }`, which reads return
as `derive`, and `producer.kind` is `derive`. A write takes the definition
alone: `derive` with `input_revision` or `problem` is refused.

A write that changes an input computes every source derived from it and writes
input and results in one Automerge change, attributed to that writer. The
input's edit in the receipt lists them as `derived`. A result with the same
bytes makes no new revision.

- A definition that gives no result is `400 invalid_source` and stores nothing.
  If Sift crashed earlier in the host's isolate, it is a `503` to retry.
- An input that stops giving one is still written. The derived source keeps
  its last `current` and gains `problem: { code, message }`. Unpinned reads
  don't show the old rows: tables and views draw the message, and `read_asset`
  and `source_from` answer `409 source_unavailable`. A pinned revision reads.
- An input is an uploaded Parquet source, never a derived one, so there are no
  cycles. One input has at most 8 derived sources.
- An input decodes to at most 16 MiB, 250,000 rows and 256 columns. A grouped result holds
  at most 250,000 rows, 1,000,000 cells and 8 MiB of text, and a file at most
  5 MiB.

A derived source isn't an access boundary: a reader of the Page can read its
input. `source_from` copies the current result without its input or
definition.

A source's `summary` describes the dataset it names now, from the Parquet
footer alone ([worker/dataset-summary.ts](worker/dataset-summary.ts)).
The Page host reads the dataset's end from R2 with ranged reads, at most
1 MiB of footer, and passes it to Sift's `parquet_footer_summary`, loaded
from `@nteract/sift/wasm` as a second Worker module beside
`automerge.wasm` ([scripts/worker-modules.mjs](scripts/worker-modules.mjs)).
The agent summary is stored as
`pages/<page>/assets/<asset>/footer-summary.v1.json`: an asset id names
immutable bytes, so its summary never changes, and the asset prefix that
permanent deletion clears holds it. The object is derived; deleting it costs
a recomputation. Its columns stop at 200 or 32 KiB of JSON, and a read whose
`max_bytes` can't hold the rest drops columns from the end, with
`columns_truncated`, before it refuses. A footer Sift refuses is stored as
unreadable and reads as `summary: null`. A WASM trap stores that footer as
unreadable too, and the isolate's Sift module summarizes nothing more: its
memory is in no known state, and the glue can't be initialized again.
`set_source` summarizes each named dataset after its receipt is durable, so
a later read finds it stored. A read waits at most 5 seconds for a summary
and leaves it null on a timeout or a bucket or WASM failure; the read itself
never fails for it. Purge closes the host's summaries before it deletes the
asset prefix, and a summary write still in flight deletes what it wrote.

Trash and restore keep the document. Permanent deletion deletes its stored
bytes with the Page's. Page assets are never collected, so a source's
current and earlier assets stay stored until the Page is purged.
`scripts/project-transfer.mjs` doesn't copy sources.

## Views

A view is a chart or interactive ESM output, stored in its own Automerge document of type
`pages.view` format 1 ([model/view-doc.ts](model/view-doc.ts)) and owned by
one Page. A Page holds up to 10. Only the host writes them. The document's
root is:

```
{
  title:      string, 1 to 200 characters; a write refuses control characters
  media_type: one of the formats in shared/views.ts
  catalog_revision?: the host's library catalog at the executable view's last save;
              the viewer uses it while the host still serves it
  spec:       text, the media-specific spec as JSON
  data:       { [data_name]: { source_id } | { source_id, revision } }
  revision:   decimal string: "1", then one more per write
  producer:   { kind: "edit_page", at, by }
}
```

`spec` is collaborative text: a rewrite replaces it with `updateText`. For Vega-Lite, `data`
names exactly the datasets the spec reads, each bound to one of the Page's
sources. A JavaScript view's references live only in `spec`; its stored `data` is empty
and omitted from API reads/writes. View summaries expose derived `dependencies`
with `{source, role, location}` for those references. If a stored widget spec cannot be inspected, its summary retains the view metadata and revision with `dependencies_unavailable: true` instead of breaking the Page read. A data name matches `^[A-Za-z_][A-Za-z0-9_-]{0,63}$` and is never
`constructor`, `prototype` or `__proto__`; a view binds at most 32. Every map
keyed by a data name, view id or source id is built from entries or is a
`Map`, so no key reaches a prototype. `{ source_id }` follows the source's current revision;
`{ source_id, revision }` names a revision the source's `history` held when
the view was written. `producer` has a source's meaning
([Sources document](#sources-document)). `data` and `producer` are each
replaced as one map. The genesis holds an empty `spec` and `data` and no
`revision`; a document with no `revision` holds no view.

### Identity and storage

A view is named by a `view_id` its writer chooses, with the `source_id`
rules. Its document id is derived from the Page ID and the view id: the
UUID of `pages-view\0<page_id>\0<view_id>`, as the comments and sources
documents derive theirs ([shared/document-ids.ts](shared/document-ids.ts)
`viewDocumentId`, which the host and the viewer both import). The id is never
stored. Its genesis is fixed by that id, so creating a view twice stores one
document. A view, once created, stays for the life of the Page and can be
rewritten; there is no delete.

The host lists its views under `host/view/<view_id>`, one key per view whose
document it created, holding `{ format }`, so it never reads the Page body to
find them. The key is normative and is the view's only record: the host
record never names `pages.view` in `documentFormats`, so a host that predates
views still opens the Page. That host ignores the `host/view/` keys and the
`view:<view_id>` journal entries, and its purge clears the views' documents
with the rest of the Page's plain storage. The key is read at boot, for
discovery, for the cap and on purge. Each view has its own lifecycle
([worker/view-lifecycle.ts](worker/view-lifecycle.ts)): `absent`, then
`storing` (serve, import the genesis, flush), `recording` (put the key),
`ready`; at boot, a listed view goes through `loading` (serve, import, replay
its journal) to `ready`. A restart before the key is written starts over on
the next write. The host serves a view's document from `storing` on, so any
open socket can sync it once the Page body names it; nothing waits for a
reconnect.

A slot holds a view only once a write lands in it. Discovery and reads list
only views with a `revision`. Every refusal known in advance comes before a
new view's slot is taken: the checks, the cap, room in the journal
(`requireJournalRoom`, which refuses as reserving would) and a fresh
authentication of the request's own principal. A write that fails after the
slot is taken fails from I/O or a crash; the slot stays, served and
unlisted, and the next write to the id uses it. A running host never removes
a served view document, so a tab that synced the genesis keeps its
subscription. Boot releases a listed view it opened that still has no
`revision` once its journal is replayed (`releasing`: delete the document,
then the key, then sync), before any socket can hold it. A failed release
leaves the view `releasing` and the Page boots: the view is not served,
listed or writable. The next boot runs the release again, and so does the
next `set_view` to that id, which proceeds once the release finishes and is
refused `503 view_unavailable` (retryable) while it fails. A write that
finishes a release runs every pre-slot check again from the top, since the
release awaited storage. Slot allocation
runs in one per-Page queue, so the cap is read and the key written as one
step.

The Page's schema stamp gates writes to its sources and views as it does
the body (SyncHost's gate). `set_source` and `set_view` check it before the
intent is journaled and refuse with `409 unsupported_schema_feature`. While
the stamp names a feature this build lacks (a newer build wrote it, then the
host rolled back), boot doesn't replay a pending sources or view intent,
which stays pending for a build that supports the stamp; the document loads
at its stored state and the Page boots. A retry of that intent gets the same
refusal. Boot releases no empty view slot in that state either, and doesn't
import a listed view whose document a release already removed (importing
would create its genesis, which the gate refuses): the slot stays, unserved,
until a build that supports the stamp boots.

A view whose key names a format this build doesn't write is never opened:
not served, replayed, rewritten or released, and its pending intents and
document bytes are left as they are. It counts toward the cap, `set_view` on
it is refused with `409 document_format_unsupported`, and purge removes its
key and document.

Every derived document id (comments, sources, each view) is served under one
kind only. Registration refuses a `document_id` equal to the Page's derived
comments or sources id with `409 document_conflict` before it stores the
creation intent. View ids are open-ended, so a Page registered under a view's
derived id gets that refusal from the `set_view` that would create the view,
and its own document is unchanged.

Browsers read views and never write them: the type module declares no
browser write access and refuses a frame that changes one
(`request_rejected`, not fatal). A socket syncs a view only when it declared
`pages.view:1`; a client that doesn't still opens the Page. Discovery lists
the views that exist as `documents.views`, `{ [view_id]: documentId }`.

### JavaScript views

`application/vnd.nteract.module-view.v1+json` hosts an
[Anywidget Front-End Module (AFM)](https://anywidget.dev/en/afm/) and its model,
with no backend. Its stored spec holds the fields `set_view` takes:

```json
{
  "module": { "source_id": "audio-module", "revision": "3" },
  "stylesheet": { "source_id": "audio-style" },
  "state": { "time": 0 },
  "data": { "audio": { "source_id": "recording", "as": "bytes" } }
}
```

`module` binds a `text/javascript` source, and is the only required field.
`stylesheet` binds `text/css`, and `imports` binds up to 16 names to JavaScript
sources. `state` holds initial JSON values, and `data` binds up to 32 sources to
model keys; one key is in at most one of them. A `data` key holds a file object,
a `DataView` with `as: "bytes"`, or the parsed value with `as: "json"`.
`persistence` declares the `state` keys stored in the Page's shared view-state
map ([shared/view-state.ts](shared/view-state.ts)).

Optional `models` maps up to 31 child ids to definitions with their own
`module`, `stylesheet`, `state` and `data`. Reference one as `"anywidget:<id>"`
in state and resolve it with `host.getWidget()` or `host.getModel()`. The root's
id is `root`. A view binds at most 32 distinct modules and stylesheets, and its
spec is at most 64 KiB.

`compileModuleView` ([shared/module-view.ts](shared/module-view.ts)) checks a
spec and lists its bindings. `viewDependencies` provides that inventory to
admission, view summaries and renderer subscriptions. The host checks each
source, retained pin and media type before saving; the renderer rechecks types
when following a changed source.

Upload ESM, CSS, WAV (`audio/wav`), JSON (`application/json`), CSV (`text/csv`), arbitrary binary (`application/octet-stream`)
or Parquet with a new source ID and name, or write ESM, CSS, JSON or CSV up to 256 KiB as `set_source` `text` with its `media_type` and no upload (Sources document, above). Use `set_source` for an existing asset or a refresh. ESM, CSS, WAV and generic
binary uploads require a content-type-bound capability and return `insert: null`.
Upload JSON with `content_type: "application/json"`. Sources previews the data and a module reads it with `await model.get(name).json()`.
Upload CSV with `content_type: "text/csv"`; the upload checks only that it is UTF-8 text, and its `insert` is the dataframe `insert_node` with `media_type: "text/csv"`. Sources shows its header and first rows, a module reads it with `await model.get(name).csv()`, and a chart or a dataframe (`media_type: "text/csv"`) draws it.
After `set_view` succeeds, place `{ type: "view", attrs: { view_id } }` with
`insert_node`. Module/CSS assets are immutable content-addressed bytes; source
revisions select their version just like data. Source history retains its newest
50 states, so a revision pin is not a permanent release archive.

Views render automatically within the viewport lifecycle. Pages resolves source
revisions, fetches authorized assets, verifies types, sizes and hashes, and
transfers only those bytes to the separate output origin. The frame's lifetime
follows the view's code: its media type, spec, catalog revision, and the asset
of each module, stylesheet and import. A change to any of them destroys the
frame and starts fresh from initial state. A followed data source that moves to
a new asset stays in the mounted frame when the key's model has a
`change:<key>` or `change` listener: the key takes the new value, the listener
fires and local state is kept. A view with no such listener is mounted again.
A title change
relabels the view in place, and a rewrite that changes only the view's
revision or writer does nothing visible
([viewer/module-view.ts](viewer/module-view.ts) `planChange`). A data
change that fails to load leaves the frame and its earlier data in place and
says so beside the view. `save_changes()` sends changes to root keys declared in `persistence`. Editors
apply an immediate optimistic local overlay (0 ms leading-edge, 80 ms trailing
coalesce window for drags) and send a `t: "state"` frame over the Page's open
WebSocket so linked views and inline channel components update synchronously.
The Page host validates and persists live state as a plain bucketed Durable
Object map (`host/view-state/`, [worker/view-state-store.ts](worker/view-state-store.ts))
with O(live keys) storage and zero append-only history, enforcing per-key
`state_since` generations, `view_revision` fences, cross-view channel type
rules, byte quotas, and per-frame rate limits before broadcasting the delta to
every connected reader. Refused writes are non-fatal and drop only the refused
entry on the writer, leaving unrelated pending edits intact. Viewers and commenters explore in their own
tab. Their selections update
linked views and inline channel components. Affected view headers say
“This tab only”. Editor changes still arrive for values the reader hasn't
changed. A reader's selections stay in place until they use Reset on the
control view or reload the Page. Reset follows the latest saved values,
including changes made while the reader was exploring. If a channel is unset,
each view uses its own default and inline components show no value.

The tab checks selections against the types declared by mounted views.
If a newly loaded view cannot display a selection, it explains why that
selection was reset. Other selections stay in place.
`host.getContext().canSave` reports whether the reader can save to the Page.
Other keys stay in the frame. `send()` warns once and delivers nothing.

The reusable `@nteract/output-frame` package owns the sandbox, versioned
MessagePort handshake, binary transport, local model registry, factory,
initialization, exports, multi-view rendering and teardown. A child model's
initialization has a 10-second timeout; the entry's is bounded by the mount's
startup limit. Failed instances do not retry within that mount.
Each asset is at most 5 MiB, and the total is 32 MiB. Stored JavaScript and CSS
are served from Pages as octet-stream attachments with `nosniff`.

Pages supplies resolved light/dark theme and semantic design tokens; updates
preserve local widget state. The shell provides responsive layout and base
styles for native controls. It has network access, but no Page credentials,
asset-fetch proxy, page writes, kernel messages or microphone capture. See
[the package guide](../../packages/output-frame/README.md).

The output host serves a fixed bootstrap at the frame path, and the
viewer sends the frame runtime from its own build; see the
`@nteract/output-frame` README. The shell deployment remains separate from
Pages and the notebook output host.

Every build carries the view library catalog
([scripts/library-catalog.mjs](scripts/library-catalog.mjs)): the libraries in
`/llms/libraries.txt` (also returned as `libraries` by `read_page` when `views: true`
or `view_id` is passed), bundled into `public/catalog/<revision>/` with a
`manifest.json` that maps each library to its file and each file to its
sha256. The revision is the sha256 of the manifest's text, and the Worker
knows its own from the build ([shared/library-catalog.ts](shared/library-catalog.ts)).
The Pages Worker serves `GET`/`HEAD /catalog/<revision>/<file>` before any
session code, with `Access-Control-Allow-Origin: *`,
`Cross-Origin-Resource-Policy: cross-origin` and immutable caching
([worker/library-catalog.ts](worker/library-catalog.ts)). A file the build
lacks is read from the archive of revisions in the asset bucket, with the same
headers; a file neither holds is a 404 with `Cache-Control: no-store`. The
first request for the build's own `manifest.json` copies its revision into
that archive after the response, manifest last, so a revision whose manifest
is in the bucket is complete
([worker/library-archive.ts](worker/library-archive.ts)). The viewer
bundle carries the build's revision, as the Worker does
([shared/library-catalog.ts](shared/library-catalog.ts)), and uses it as the
host's current revision on every host, with or without an output frame URL. A
run from source carries the unbuilt revision and has no current revision.
A host serves its own build's catalog and the revisions in its archive. A
deployment with `PAGES_LIBRARY_ORIGIN` names another origin for the catalog
instead: the gateway puts it in the app shell as
`<meta name="pages-library-origin">` and adds it to the shell's `connect-src`
([worker/output-frame-config.ts](worker/output-frame-config.ts)). The value
is a bare HTTPS origin; any other value answers 500 for app shells. To mount an
executable view, the viewer fetches a manifest from the library origin (that
one, or its own), checks its sha256, and sends the frame a library map of
absolute URLs on that origin, with each catalog module's integrity from the
manifest ([viewer/library-catalog.ts](viewer/library-catalog.ts)). The frame
host accepts a map only on the library origin it is given
(`@nteract/output-frame` `libraryOrigin`). The catalog's
`@nteract/sift/parquet` entry carries `sift.wasm`'s sha256 and fetches the wasm
with that integrity before Sift loads it
([shared/verified-wasm.ts](shared/verified-wasm.ts)), since import map
integrity covers only modules. The map holds:

- the view's `catalog_revision` while the library origin serves it (200 and a
  matching sha256);
- otherwise, or for a view with no `catalog_revision`, the host's current
  revision;
- when the library origin serves neither (an unbundled host names the all-zero
  revision), no library map: the view mounts, and a view that imports no
  library runs.

A manifest request that fails, or answers anything but 200 or 404, mounts no
frame and says "This view's libraries didn't load. Retry to try again."; Retry
asks again.

### Writes

`edit_page` sends `set_view` as a solo operation. Every view carries `view_id`,
optional `title`, and `view_revision` (JavaScript and Vega-Lite views share the
same `view` node; `/llms/libraries.txt` and `read_page` with `views: true` or
`view_id` list host-provided library names):

- **`module` (default for new JavaScript):** names an entry source in `module`,
  optional `data` file bindings, and optional `imports` for local JavaScript
  source aliases. The entry exports `render({model, el, signal})` or a default
  AFM object or factory. Each `data` key exposes a lazy file object on `model`
  (see [Module view data: files and tables](#module-view-data-files-and-tables));
  `import f from "data/<name>"` returns the same file object bound at mount.
- **`vega-lite`:** use `spec` for declarative Vega-Lite chart specs with named
  data. Widgets with model state or stylesheets use `module` with `state`,
  `stylesheet`, `data` (`as: "bytes"` / `as: "json"`), and optional child
  `models`.
- **Reactivity & remounting:** each binding follows its source unless pinned to
  a `revision`. When a followed `data` source moves to a new asset (including a
  different file type), a view listening via `model.on("change:<name>", …)`
  receives `change:<name>` and preserves reader state (calls on the old file
  reject as aborted); views without a listener remount. Changes to the entry
  module, an import, the spec, or the library catalog always remount.
- **Fencing & receipts:** `set_view` sends the observed Page `revision` (fenced
  like any edit, though a newer Page revision does not refuse it), optional
  `title` (defaults to `view_id` on create or preserves the existing title on
  update), and `view_revision` (`null` or omitted to create, or the view's
  current `revision`). The
  receipt returns `view_revision` and `result.edits` (`{ op, view_id,
  view_revision }`) with no view revision handle. With render links on and an
  eligible agent credential on an active Page, the answer also carries
  `preview: { url, expires_at, hint }` pointing at that saved view
  ([Render links](#render-links)); the journal doesn't store it, so retries
  mint a fresh link and minting failures after commit preserve the save
  outcome. Project content addressed by `project_id` receives no `preview`.
  Nonces share `edit_page`'s
  lane, and the writer records both in [Edit writers](#edit-writers) and as
  `producer.by`.

The spec passes `checkViewSpec` ([shared/view-spec.ts](shared/view-spec.ts)):
a JSON object of at most 64 KiB accepted by the media-specific checker.
JavaScript views use `compileModuleView`, which validates direct references and
reuses the runtime's model/key checks. Vega-Lite uses `checkChartSpec` and must
bind exactly the dataset names it reads in `data`; its nesting is limited to
32 levels. The checker refusal reaches the caller as written. `checkChartSpec` takes from allowlists:

- each unit view's mark: `arc`, `area`, `bar`, `boxplot`, `circle`,
  `errorband`, `errorbar`, `geoshape`, `line`, `point`, `rect`, `rule`,
  `square`, `text`, `tick` or `trail` (`CHART_MARKS`; Vega-Lite 6's marks
  without `image`), as a string or a mark object's `type`, in every layer,
  concatenation and inner spec;
- each encoding, condition and facet field's `type`: `quantitative`,
  `temporal`, `ordinal`, `nominal` or `geojson` (`CHART_ENCODING_TYPES`),
  in any case, or Vega-Lite's `q`, `t`, `o` and `n`;
- transforms: `aggregate`, `joinaggregate`, `bin`, `calculate`, `density`,
  `extent`, `filter`, `fold`, `lookup`, `pivot`, `quantile`, `regression`,
  `sample`, `stack`, `timeUnit` and `window`, each with ranged parameters.

A chart reads at most 100,000 rows and 2,000,000 cells from one dataset; the
viewer refuses more when it draws, and the host doesn't count rows on write.
A view stored before a check refused its spec still reads, lists, rewrites
and deletes as any view; the viewer shows the check's sentence in its place.
Refused, creating no document, no listed view and no writer record:

| Request | Result |
| --- | --- |
| malformed `view_id`, `title`, `media_type`, `data` or `view_revision` | `400 invalid_view`, naming the field |
| spec not an object, over 64 KiB, or refused by `checkChartSpec` | `400 invalid_view`, naming the spec path |
| `data` binds a name the spec doesn't read, or lacks one it reads | `400 invalid_view` |
| a data name that isn't a safe key, a malformed `source_id`, or over 32 names | `400 invalid_view`, naming the key |
| `data` names a source this Page doesn't hold | `400 unknown_source` |
| a pinned `revision` the source's `history` doesn't hold | `400 unknown_source_revision` |
| a module view's static import that isn't a library the view can use, one of its `imports`, `data/<alias>` for one of its files, or an `https:` URL | `400 invalid_view`, naming each import and its module |
| `view_revision` not the stored one, or null/omitted for an existing view | `409 stale_view` |
| a non-null `view_revision` for a view that doesn't exist | `404 view_not_found` |
| an eleventh view | `400 view_limit`, naming the ten in `details.view_ids` |
| the Page's own document id is this view's derived id | `409 document_conflict` |
| the view's key names a format this build doesn't write | `409 document_format_unsupported` |
| the Page's schema stamp names a feature this build lacks | `409 unsupported_schema_feature` |
| a release of this id's empty slot hasn't finished | `503 view_unavailable`, retryable |

A pinned revision is checked against `history` because it holds the asset of
each revision it keeps; a source keeps its newest 50.

Before the slot, set_view reads the text of an executable view's modules (the
entry, each import and each child model's module) at the versions the view
binds and lexes their imports ([worker/view-imports.ts](worker/view-imports.ts),
[shared/module-imports.ts](shared/module-imports.ts)). A view can use the
host's libraries (`/llms/libraries.txt` or `read_page` with `views: true` / `view_id`): every save of an executable view
records the host's `catalog_revision`. A
module view's static import that can't load is the refusal above. An
`import("…")` with a literal that can't load and a module the lexer can't parse
are warnings on the edit (`unresolved_dynamic_import`, `module_unparsed`),
stored with the receipt. The first import warning of a view says what the view can
import; the others don't repeat it.

One write's check reads each asset once, waits 5 seconds on module bytes in
total and reads at most 32 MiB of them, lexing each module as it arrives and
keeping only its import list. A module it didn't lex (a missing object, a
failed or late read, one past the byte bound, or a binding that names no
stored version) is a `module_unchecked` warning on the edit. An edit carries
at most 16 import warnings, the unchecked and unparsed modules first.

A set_source that points a source at new JavaScript checks each view the
host has open that follows it as a module or import, and puts that view's
findings on the set_source edit as warnings. A view the host doesn't have
open is not checked until its next set_view.

### Module view data: files and tables

Each `data` name of a module view is a file object on the model, and the
`data/<name>` import gives the same kind of object, bound to the file the
view mounted with. Nothing is read when the view mounts: the page opens each
file for its size, and the frame asks for a range, the whole file or a table
only when the view calls a member. Every request goes through the view's one
read budget. A data change gives the model a new file object and fires
`change:<name>`; the old object's pending and later calls reject as aborted.
Opening a bound file at mount can fail the mount, for a missing asset or a
media type that does not match its source. Reading one never does: a failed
read rejects that call with a plain message.

| Members | |
|---|---|
| `name`, `mimeType`, `size` | the data name, the file's media type and its size in bytes, known at mount |
| `arrayBuffer()`, `text()`, `json()` | the whole file, read once per file object; `arrayBuffer()` gives a new copy on each call. At most 5 MiB per file, and 32 MiB across the view's current files read whole |
| `parquet()` | the file as a table (below); rejects for a file that is not Parquet, and for any argument, since it takes no options yet |
| `csv()` | the file parsed as CSV: an array of plain row objects, one per data row, with `columns` naming the columns in file order, as Observable's `FileAttachment.csv` gives. Values follow the column types below. Takes no options, `{}` or `{typed: true}`, and refuses any other, naming it. Reads a file of any media type; rejects one that does not parse, saying why |
| `slice(start, end)` | a range object `{size, arrayBuffer(), text()}`, counted and clamped as `Blob.slice`; each range object reads its span once |
| Sift byte source: `byteLength`, `read(offset, length, signal)` | make the file a byte source for Sift's `loadTableFile` |

`text()`, `json()`, `parquet()` and `csv()` return the same promise on each
call while it is pending and after it resolves. After a rejection, the next
call asks again. The page serves one whole read, and one table read in each
format, of a file at a time, and delivers each at most once per file, so a
view cannot make it read or copy the same file whole twice. These are Observable `FileAttachment`'s names and meanings where the two
overlap. Nothing else on a file object is part of the interface.

A table comes from the page: it fetches the file through the Page's byte
cache, which gives each version's normalized bytes
([viewer/normalized-bytes.ts](viewer/normalized-bytes.ts)): a Parquet file
as it is, and a CSV converted once to Arrow IPC by `@nteract/sift-csv`
([viewer/csv-arrow.ts](viewer/csv-arrow.ts)). `csv()` converts a file of any
media type that way. Parquet is decoded with Sift's `parquetToArrowStream`;
both stay within the limits charts use (250,000 rows, 256 columns, 128 MiB
decoded, 5 MiB of input). The Arrow stream becomes a ColumnSet
([viewer/parquet-columns.ts](viewer/parquet-columns.ts)). It keeps the
newest 4 per asset id and format, so views of one file decode it once, and
sends each frame its own copy.

Prefer Parquet when you can write it: it stores each column's type, so
dates, integers, decimals and text arrive exactly as written, and a module
view can hand the file to Sift to read only the parts it needs. CSV is
accepted for convenience, and its types are inferred when it is read, so
check the result: a column of digits such as postal codes becomes numbers and
loses its leading zero, the first row is always the header, only commas
separate fields, the file must be UTF-8, and a timestamp with no zone is read
as UTC. A value that looks like a date or timestamp but is not a real one,
such as 2024-02-30, fails the whole file: fix the value, or write Parquet.
JSON suits a small nested object, not a table of rows.

Every limit raises an error; nothing is truncated. CSV columns read as
booleans (`true` or `false` in any case), 64-bit integers, floats, dates,
timestamps or text, and an empty field is `null`. Decode failures cache
alongside decoded results (same bytes fail the same way), while failed fetches
are never cached so the next call retries. `@nteract/output-frame` defines
`ColumnSet` (`src/column-set.mjs`, validated once on decode in the page and
again on receipt in the frame) and wraps it in a lightweight table
(`src/table.mjs`) without loading Arrow JS or Sift inside the frame.

Column types:

| Type | Values | From |
|------|--------|------|
| `number` | numbers | 8- to 32-bit integers, floats, decimals (as floats: a large decimal loses precision), times of day (ms since midnight), and 64-bit integers when every value is a safe integer (within ±(2^53 − 1)) |
| `bigint` | BigInt, exact | a 64-bit integer column with any value that is not a safe integer, signed or not, dictionary-encoded or not |
| `date` | `Date` | date32, date64 and timestamps of every unit |
| `string` | strings | UTF-8 strings, dictionary-encoded or not |
| `boolean` | booleans | booleans |
| `other` | plain values | lists, structs and maps as arrays and objects, binary as bytes |

A missing value is `null` in every type.

The table spells its members as an Apache Arrow JS table does, so code
written for an Arrow table, and Plot, read it. The interface is:

- table: `numRows`, `numCols`, `schema.fields` (each `{name, type}`),
  `getChild(name)`, `getChildAt(index)`, `get(index)`, `toArray()`,
  `select(names)`, and iteration over rows;
- column (what `getChild` returns): `length`, `nullCount`, `type`,
  `get(index)`, `toArray()`, `toJSON()`, and iteration over values. `type` has
  Arrow's `typeId` (and `unit` for a date), which Plot reads, and `kind`, the
  column type above.

Nothing else on either object is part of the interface. Where it differs
from Arrow JS on purpose:

| | Arrow JS | This table |
|---|---|---|
| Values | Arrow's own: BigInt for every 64-bit integer, numbers for dates | plain JavaScript, by the column types above |
| Rows | row proxies | plain objects the view may change, built once |
| `toArray()` of a column with nulls | the stored values | an array with `null` for each missing value |
| `getChild`, `getChildAt` for an unknown column | `null` | `null` |
| `select` with an unknown name | skips it | skips it |
| Builders, `slice`, `concat`, nested vectors | yes | no; nested values are plain arrays and objects |

### The Page body

- **Node & DOM:** a `view` node is a top-level leaf with one attr, `view_id`,
  gated by schema feature `view` ([model/features.json](model/features.json))
  so builds without it open the Page read-only. Renders as
  `figure[data-pages-view]` with `data-view-id`. A view stored inside a text
  container reads as a notice.
- **Placement & removal:** `insert_node` with `{ type: "view", attrs: {
  view_id } }` places a view in its own block, or inside an existing block after
  a top-level node's id. The view must exist on the Page (`400 unknown_view`,
  listing existing views in the message and `details.view_ids`); malformed view
  nodes return `400 invalid_edit_selector` naming the field and rule.
  `delete_node` removes the node while keeping the view document.
- **Markdown & `replace_nodes`:** Markdown reads a view as
  `[View: <view_id>]` (brackets escaped) with no link. `replace_nodes`
  refuses any range containing a view with `markdownless_node`; manage view
  placements with `insert_node`, `move_nodes`, and `delete_node`.
- **Outline & comments:** outline entries carry `type: "view"`, `attrs: {
  view_id }`, and `summary: { title, media_type }` when the view exists.
  Comments refuse view nodes.

### Drawing a view

The editor, editable or read-only, draws each `view` node as its chart
([viewer/wordgard-views.ts](viewer/wordgard-views.ts)). Cards and previews
draw the node's own figure naming its view id, and load no chart code. Near
the viewport an embed loads the chart embed chunk
([viewer/view-chart.ts](viewer/view-chart.ts): the `@nteract/output-frame`
host adapter and `ColumnSet` decoder) and holds its view while the chart is mounted.

The viewer opens each held view's document read-only by its derived id on the
live connection ([viewer/view-replicas.ts](viewer/view-replicas.ts)), with
the sources document's lookup machine
([viewer/host-doc-open-machine.ts](viewer/host-doc-open-machine.ts)): a view
whose document doesn't exist yet, such as one written while the tab is open,
reads as not on this Page and draws when the host creates it. The
document is read with the host's reader
([model/view-record.ts](model/view-record.ts) `readView`): a document with
no `revision` reads as not on this Page, and a record no host write produces
reads as one that can't be read. At most 10 views look or draw at once, and a
view named past that waits for a place. One the host answered it doesn't have
stops counting, so every view the Page holds draws.

Each data name resolves through the Page's source store: `{ source_id }`
follows the source, and `{ source_id, revision }` reads that revision's
history state. Each source version is fetched and decoded once
([viewer/view-arrow.ts](viewer/view-arrow.ts)) and passed into the
cross-origin `@nteract/output-frame` sandbox as a `ColumnSet` file, where the
`@nteract/vega-chart` catalog module ([viewer/vega-frame.ts](viewer/vega-frame.ts))
renders the interactive Vega-Lite chart with `vega-interpreter` and per-item
SVG sanitization. The chart sits in the text column with no card around it.
A single or layered spec with no width, or `width: "container"`, fills the
column's width with its axes and labels inside, and redraws when the column
resizes. A `"container"` height is read as unset: a continuous y axis gets
the default plot height and a discrete one a row per category. A spec's own
numeric width and a composite spec (concat, facet, repeat) keep their size
and scroll sideways when wider than the column. A data name whose source is missing, or whose pinned
revision the history no longer holds, draws as no rows with one sentence
naming the source under the chart. A spec `checkChartSpec` refuses, or one
the renderer refuses at draw, shows its sentence; a chart that throws
draws nothing and says it couldn't be drawn.

`read_page` takes `views: true`, listing `{ view_id, title, media_type,
revision, data }` for each view, and `view_id`, which reads one with its
`spec` and `producer` (`404 view_not_found`, `400 invalid_view` for a
malformed id). Both forms also return `libraries`, the host's bare import
specifiers (default `read_page` omits `libraries`). Alone they read no Page
content.

Trash and restore keep the views. Permanent deletion deletes every listed
view's document with the Page's, then the `host/view/` keys.

## Live tables

A live table is typed columns and rows with stable ids. Each one is a Durable
Object of its own, class `LiveTable` ([worker/table-host.ts](worker/table-host.ts)),
with its rows in that object's SQLite
([worker/table-store.ts](worker/table-store.ts)). No Automerge document holds
them. A table has up to 64 columns, 10,000 rows, 1 MB a row and 16 MiB of cells
([shared/tables.ts](shared/tables.ts) `TABLE_LIMITS`).

A column's type is `text`, `markdown`, `number`, `date`, `url`, `tag` or
`checkbox`. An empty cell isn't stored. Rows and columns are ordered by
fractional positions, so inserting one rewrites no other.

| SQLite table | Holds |
| --- | --- |
| `meta` | Title, the count of edits (`seq`), row count, bytes, and where the table is in its [life](#table-life), with its owner |
| `columns`, `rows` | The table now, a row's cells as one JSON value |
| `log`, `log_parts` | Each edit: who, when, and every value before and after |
| `receipts` | The answer each nonce got |
| `places` | Its home and the Pages that show it |

Agents write tables and people read them. A Page shows one with a dataframe or a
view that names the `table_id` where it would name a source
([Tables as data](#tables-as-data)), so a Page's body has no block of its own for
them. The same table can be on several Pages, and is a page of its own at
`/t/<table_id>`, with its history and undo.

### Table access

A table belongs to one Page, its **home**: the content of the Project it was made
in, or its own Page when that is in no Project. The home's people are the table's.
The table's object keeps no access list. It asks the home's host at
`/internal/table-access`, with the caller's own credentials, on every request.

A table never leaves its **root**: the Project its home is in, or its owner's Pages
in no Project when its home is one of those. Another Page in that root can show the
table, and its readers see it there, live and read-only. A Page outside it can't,
whoever asks, the owner included. So someone removed from a Project, or from the
organization it is shared with, has no Page of their own that still shows its
tables.

The object records which Pages show the table, and asks one only when the request
names it (`page_id`, or `page` on the feed). So a request asks two Page hosts at
most, however many Pages show the table.

| | Home reader | Home editor | Reader or editor of a Page that shows it | Owner of the home |
| --- | --- | --- | --- | --- |
| Read rows and history | Yes | Yes | Yes, by naming that Page | Yes |
| Edit and undo | No | Yes | No | Yes |
| Open `/t/<table_id>` | Yes | Yes | No | Yes |
| Show it on another Page of its root they can edit | No | Yes | No | Yes |
| Delete it | No | No | No | Yes |

- `#homeFor` in [table-host.ts](worker/table-host.ts) picks the home when the table
  is made, and it never changes. The owner's Catalog says which Project the Page is
  in. Someone who can edit the Page and not its Project makes a table whose home is
  the Page.
- `#inRoot` compares the two Pages' places in the owner's Catalog
  (`/internal/location`), which has only that account's Pages. It is asked when the
  table is put on a Page, and again when someone reads the table through that Page.
  An answer is used for five seconds. A Page moved out of the root stops showing the
  table to new reads then, and to open tabs when their lease ends. Moved back, it
  shows the table again. A Catalog that can't answer lets nobody in through that
  Page, and the home's people go on.
- Showing a table outside its root is refused with `403 table_outside_project`.
- Showing a table takes edit access to it and to the Page. It holds for
  `insert_node`, `set_view`, "Show it to them" and `/api/tables/<id>/place`. An `edit_page` that
  would show a table its caller can't edit is refused whole.
- A Page shows a table while the object has it recorded **and** the Page's content
  has a dataframe or a placed view that reads it. A dataframe alone, as after a
  paste, gives nobody anything: someone who can edit the table sees a notice with a
  button to show it ([table-bar.ts](viewer/table-bar.ts)).
- An agent's `delete_node` that removes the last of them also takes the Page off the
  record, and the receipt lists the table in `unshared_tables`. Editing the Page is
  enough to do it. Every open socket closes, so each is admitted again.
- Deleting it in the browser ends the view within a minute and leaves the
  record, so undo brings it back.
- A caller with no access is told what a caller naming no table is told:
  `404 table_not_found`. A host that can't answer gives `503 table_unavailable`,
  unless the other one settles it.

### Tables as data

A view's `data`, or a dataframe's `binding`, can name a table's id where it would
name a source: `{"source_id": "tbl_…"}`, with no `revision` and no `as`. The table
isn't in the sources document. [table-source.ts](viewer/table-source.ts) gives
`PageSourceStore` its versions, one for each `seq`, from the rows the tab's feed
already holds, so an edit downloads nothing more. A burst of edits makes at most
two versions a second, and the last always arrives.

| Reader | What it gets | On an edit |
| --- | --- | --- |
| JavaScript view | A file whose `parquet()` gives the rows (`useData` reads it) | `change:<name>`; the frame stays |
| Vega-Lite chart | A `ColumnSet` | The drawn chart takes the rows (`update` in [vega-chart.ts](viewer/vega-chart.ts)) |
| Dataframe | Arrow for Sift, without `row_id` ([table-arrow.ts](viewer/table-arrow.ts)) | Sift replaces its rows and keeps sort, filters and place |

A table read this way is shown on the Page: `tablesOn` in
[page-tables.ts](worker/page-tables.ts) counts dataframes, and the views that have
a node there. Writing the binding takes edit access to the
table, checked by `placeInsertedTables` before the edit as for `insert_node`.

A picture of such a view isn't kept (`capture-figure.ts`), since it would be stale
at the next edit. A render link has no table feed, so it can't draw one.

### Many people on one table

Everyone who opens a table at one version gets the same frames, so the object builds
them once and keeps them up to 4 MiB (`#wholeTable`). A change is serialized once and
sent to every socket. A tab that comes back, or renews its lease, names the `seq` it
holds and gets only what it missed.

### A Project's tables

`list_pages` with a `project_id`, outside Trash, gives each Page that has some a
`tables` list, `[{ table_id, title }]`: the tables that are on it, by title. A
table on several Pages is in each one's list. The Project's Pages line, its rail
and its listing show each table once, with its Page or how many Pages of the
Project it is on, and link to `/t/<table_id>`. A Project's own content isn't one
of its Pages, so a table that no Page shows isn't in this list. `read_table` with
the `project_id` names every table that belongs to the Project.

The names come from the D1 table `pages_catalog_page_tables`
([table-index.ts](worker/table-index.ts)), a projection of each table's title, home
and `places`. Only tables whose home is in the listed Project are named. The table's object reports a change after its answer. When D1 didn't
take it, the object's alarm sends it again a minute later. A table made before this projection, or
under another `PAGES_CATALOG_INDEX` label, is listed once it is next used. Rows
are read only for Pages the listing has checked the caller can open. `tables` is
left out when the index is off or D1 can't answer.

### Table life

[table-lifecycle.ts](worker/table-lifecycle.ts) is the state machine:

```text
absent -> creating -> live -> releasing -> deleted
              \-> releasing -> absent      (refused by the Page, or abandoned)
```

A create takes a slot in the owner's Catalog, has the Page record the table
(`host/table/<table_id>` in the Page host), then writes the rows. One that stops
partway can be sent again under its nonce. If nobody does, the table's alarm gives
the slot back after two minutes.

When a Page is permanently deleted, its host tells every table it recorded. A
table whose home that was deletes its rows, log, receipts and places in one
transaction, then gives its slot back. Trash tells nobody, so a restored Page has
its tables. Both halves finish without being asked again: the Page host arms an
alarm before its deleted record is stored, and the table arms one until the
Catalog has confirmed. After its home is purged a late edit gets
`404` and the create sent again gets `410 table_deleted`. A table never records a
Page that was deleted while it was being put there.

`purge_page` and `delete_project` previews include `live_tables` when applicable.
`deleted` names the tables that belong there, by `table_id` and `title`.
`staying` names those only shown there.
Both lists are capped. Show `deleted_total`, `staying_total` and `unchecked_total`
(tables that couldn't be checked). The token binds the tables that go and those
that couldn't be checked. A changed set requires a new preview.

The table owner can also delete it permanently everywhere with `delete_table`
(`table_id`) or `POST /api/tables/<id>/delete`. Both require write scope.
Other readers and editors get `403 table_delete_forbidden`. Send `action:"preview"`
and show the person `title`, `row_count` and `page_count`. Only after they agree,
send `action:"confirm"` with the unchanged `preview_token` and a new `nonce`.
The ten-minute token binds the owner, table ID, title and set of Pages, not row
edits. On `409 purge_preview_invalid`, preview again and get fresh consent.
An identical retry returns the same `{ ok: true, table_id, deleted: true }`.
The owner and readers of a Page it was on get `410 table_deleted` on reads;
others get `404`. Deletion leaves the Page blocks in place.

### Table limits

An account may own as many live tables as Pages. The limit is the account's
[Page limit](#page-quotas), resolved by the same rules, and the two are counted
apart. The owner's Catalog holds one `table/<table_id>` key for each table and
counts them when one is made ([table-slots.ts](worker/table-slots.ts)). Its queue
runs one request at a time, so concurrent creates can't pass the limit. At the
limit a create gets `409 table_quota_exceeded` with `limit` and `count`, or
`409 table_owner_quota_exceeded` with `limit` alone on someone else's Page. A
limit of 0 stops new tables. No limit deletes or hides a table.

Every edit that isn't a replay of a recorded nonce is charged to a rate limit in
the table's object: 120 at once and then 5 a second for each person, and 240 and
20 for the table. Past it an edit gets `429 table_rate_limited` with
`retry_after_ms`.

The rows an edit writes have a limit too, since Cloudflare bills each one: 10,000
at once for each person and table, given back evenly over a minute
([table-row-budget.ts](worker/table-row-budget.ts)). Only rows that change count,
including every row that loses a cell to a deleted column. Past it an edit writes
nothing and gets the same `429 table_rate_limited`. Undo has an allowance of its
own, the same size, so a person can take back what their agent just did. The
count is kept in the table's SQLite, so it outlasts an unloaded object.

### Whole tables

`GET /api/tables/<table_id>/rows.parquet` and `/rows.arrow` return every row, in
display order, to anyone who can read the table: ZSTD Parquet, or an Arrow IPC
stream. The gateway asks the table's object for its rows and encodes them with
Sift's WASM ([table-columnar.ts](worker/table-columnar.ts)), so a large download
doesn't hold up edits.

- `row_id` comes first, then each column under its name. A repeated name, or one
  that is `row_id`, gets a number: `score`, `score_2`.
- `number` is Float64 and `checkbox` is Boolean. `text`, `markdown`, `url` and
  `tag` are strings. An empty cell is null.
- `date` is Date32, or a UTC timestamp in milliseconds when any cell in the column
  has a time. A time without a zone is read as UTC.
- The `ETag` names the last edit. `If-None-Match` with it answers `304`, and no
  rows are read or encoded.
- A table with over 8 MiB of cells answers `413 table_too_large`. The Worker holds
  the rows and their encoding at once, within its 128 MB.

### Table writes

Every write is one request, checked by `prepareTableMutation`: `title`, `columns`,
`delete_columns`, `upsert_rows`, `patch_rows` and `delete_rows`, up to 2,000 rows. One request is one SQLite transaction, applied
whole or refused whole. Rows it doesn't name are not touched.

- Agents call `edit_table` with a `nonce`. Without a `table_id` it makes a table,
  whose id is a digest of the caller and the nonce, so a retry finds the first.
- The browser's undo posts to `/api/tables/<table_id>`, which takes the same
  request without a nonce.
- A row in `patch_rows` may carry `expected`: values its writer last saw, in any
  column of the row. The host refuses the request with `409 cell_changed` and the
  cell's `current` value when a cell holds neither the expected value nor the new
  one.
- `undo` with the `seq` of a logged edit writes its values back as a new edit, so
  an undo can be undone. A value, row or column that someone has changed since
  stays, and `kept` counts those.

The log keeps the last 5,000 edits, up to 32 MiB of them, and drops the oldest
first. A full log never refuses an edit. A table write doesn't move any Page's
revision, and rows aren't in Page search.

Agents read with `read_table`, which filters, sorts, picks columns and limits.
Rows named by `row_ids` are looked up; any other query reads every row. An answer
stops at 128 KiB and says where to continue.

### Tables in the browser

A tab holds each table it shows through a read-only WebSocket,
`/api/tables/<table_id>/live` ([viewer/table-feed.ts](viewer/table-feed.ts)). The
object sends the whole table once, then each change. A socket is admitted for 60
seconds. The tab opens the next before that, naming the last edit it holds, and
gets only what it missed. So someone whose access is removed stops getting
changes within a minute. What it missed is sent as the table is now: the cells,
rows and columns touched since that edit, with their present values, and the ids
of those deleted. A value that has since been overwritten or deleted is never
sent, since the reader may not have had access while it was there. Nor is it in
an answer or a refusal. An undo can put it back in the table.

The history list names the rows of an edit that touched up to three, by what
their heading cell says now. A row since deleted is listed only for someone who
can edit the table, under the name it had when it was deleted: they could undo
the deletion and read it.

The rows are for reading: a dataframe draws them in Sift, where sorting, filters and
column changes are each reader's own. Text cells show their source text, Markdown
included. A person who can edit the table can undo an edit from the history on the
table's own page.

## Authorization

### Current behavior

Capability checks use `decide()`. Grant identity and deletion disclosure use separate projections of the same relation model. The function lives in [authz.ts](worker/authz.ts):

```text
decide(principal, actor_chain, object, now)
  -> { capabilities, valid_until, revision, authority_token, basis }
```

It is pure and synchronous, and the celld policy hooks call it on every frame.
It reads what the Page host already holds: the Page record's ACL and lifecycle.
`pageAccess`, the socket lease bound and the Project read check are projections
of its result. `pageGrant` reports grant identity (role and generation), which
Trash keeps. `pageRelation` answers deletion disclosure and
the lifecycle owner check. It reads the same relations without the lifecycle
overlay.

The adapter builds a view scoped to one principal. It holds the owner (or the
project), company view, and only that principal's member row. A decision
therefore costs one member lookup, however many grants and removal tombstones
the ACL has collected.

A commenter holds `read` and `comment`: it writes the comments document, never
the Page. In `schema.zed`, `comment = edit + commenter` and `read` builds on
`comment`.

Capabilities are named: `read`, `comment`, `edit`, `share`, `administer`,
`trash`, `restore`, `purge`, `create_items`, `manage_members`, `move_within`,
`move_out`. A Page never gets `manage_members`, and a project never gets
`comment`. `move_page` enforces ownership and Project-boundary rules in the
Catalog (`worker/move-page.ts`) rather than calling `decide()`'s `move_*`
capabilities. Execute is out of scope for Pages.

decide() runs three steps, in this order:

1. **Relations.** A viewer, commenter or editor member row grants, and a removal
   tombstone becomes `removed`. A company domain grant is an
   `organization#member` userset in the relation its role names. Built-in mode
   has no tenants, so the verified email-domain lease stands in for
   organization membership. A signed-in link is `user:*` in the viewer or
   commenter relation, and reaches only accounts of the namespace it was set in.
   A tombstone subtracts from the item's own viewer,
   commenter and editor paths, so it beats every link audience at any role. A Page placed in a
   Project has the `project` relation instead of `owner`. A sub-page also carries
   the `parent` relation to its active ancestors (`parent->inherited_edit`,
   `inherited_comment`, `inherited_read`), so grants on an ancestor flow downward
   additively without conferring `share`, `trash`, `restore`, `purge`, `move_*`
   or `create_items`. An ancestor's own `removed` tombstone blocks that
   ancestor's link grants before they flow down, while a child's `removed`
   tombstone never blocks ancestor or Project grants.
2. **Lifecycle overlay.** A trashed item keeps `read`, `administer`, `restore`
   and `purge`, and only for principals who may restore it. A deleted or
   missing item grants nothing. The overlay runs after every relation, so no
   grant can reopen a trashed item.
3. **Credential ceiling.** A credential without write keeps only `read`.

`revision` is nteract's own ACL revision, which only increases and which every
`expected_revision` write compares. `valid_until` is the credential's expiry,
or the first earlier lease whose loss would change the capabilities. The
email-domain proof is such a lease. Sync sockets use it as their lease
bound. `basis` names the strongest relation that survived the lifecycle
overlay and the path that supplied it. It feeds the `role` label and
`source: "domain"`. `authority_token` is always null in this build.

Built-in project ownership is synthesized from the Page owner. External leases
and token round-tripping are not wired. Every Page in a Project is owned by the
Project's owner, including a Page an editor adds, so a Page's project copy names
the Page record's owner. A Project editor holds `read` and `create_items` on the
Project itself. `decide()` already drops inherited paths when a project copy
carries a `valid_until` in the past, but no built-in copy carries one.

Built-in callers always pass `NO_ACTOR_CHAIN`. This build has no verified
delegation, and driver labels (`x-operator`, `x-pages-driver`) are attribution
only. An agent's API key or OAuth token authenticates as the person, and its
scope is the credential ceiling.

Project read checks require an unexpired credential against a fresh clock after
reading the request body and record, matching Page checks. A credential that
expires during those reads is refused as `project_not_found`.

### Schema invariants

[schema.zed](authz/schema.zed) is the model, written in SpiceDB's schema
language. It defines `user` (a person), `organization`, `group`, `project` and
`page`, and the proposal's rewrites: `project.contribute`, `project.read_items`,
and the item's `administer`, `edit`, `read` and `share`. Each capability is a
permission of the same name. Agents hold no grants and never appear as
subjects. An item has a `project` or an `owner`, never both. SpiceDB can't
express that, so writers must keep the two exclusive. decide() refuses a copy
that holds both.

[fixtures.json](authz/fixtures.json) lists relationship tuples, a lifecycle and
each principal's expected capabilities. [authz.test.mjs](worker/authz.test.mjs)
runs every row through decide(). The `modes` field marks rows only a host could
produce: groups, organizations on projects, project editors and viewers, and a
leased project copy. The agent row checks only that a non-empty actor chain
leaves the person's decision unchanged.

SpiceDB matches 14 fixture cases after removing local overlays. Writers enforce
owner/project exclusivity; the malformed case tests JavaScript rejection only.
When SpiceDB's `zed` is installed (not the Zed editor's command of the same
name, which the test never runs), the test runs `zed validate` with the lifecycle,
credential ceiling and project lease removed, so SpiceDB computes the same
relation decision as decide() for every principal. Without it, the test
parses the schema structurally.

[authz-equivalence.test.mjs](worker/authz-equivalence.test.mjs) compares
decide() with the rules it replaced, frozen in
[access-legacy-fixture.mjs](worker/access-legacy-fixture.mjs). It covers 63,000
combinations of lifecycle, placement, company setting, member row, credential
expiry, write scope and domain proof. It also counts member inspections with a
1000-tombstone ACL, to check that a decision stays O(1).

### Proposed host integration

> **Not enabled / not wired:** This section describes a future hosting-platform
> integration. None of it is wired in this build.

A hosting platform would implement `decide` with the same signature over a
leased copy of its own relations, changing only step 1 while keeping the
lifecycle overlay and credential ceiling in nteract:

- The copy would hold the item's relations and its project's. The host's
  change feed (a watch stream) would refresh it, with pushes for quick
  revocation and a lease to bound staleness. Batch checks would run when the
  copy refreshes, never inside a policy hook.
- When the lease expires and the host can't be reached, inherited access
  would fail closed, and `valid_until` would report the lease.
- `authority_token` would carry the token the copy was read at, such as a
  SpiceDB ZedToken. Nothing would compare it for ordering. `revision` stays
  nteract's.
- A refresh that removes access would go through `installAccess`, which closes
  affected sockets as a built-in ACL change does.

## Private images

An image has a default/light `src` and optional `dark_src`, with shared `alt`
and `title`. The `image-theme-variants` feature is stamped only when a dark
source is written and never removed. Baseline images remain baseline. Agents
use `insert_image.dark_asset_id` or `edit_page` `set_image` with the image's
`node_id` reported in `summary.images`, at exact heads. Both assets are
preflighted as images belonging to the Page; deleted cursors never slide.
Comments deliberately accept only baseline images.

The Wordgard widget and boot preview share the resolved Pages appearance store
and image lifecycle. Each source attempt creates a fresh image element; stale
events are ignored, and dark-source failure falls back once to a distinct default
source. A source that resolves to the attempt already drawn keeps its element:
Wordgard disconnects and reconnects the widget when it draws or clears a node
selection, and a fresh element would have no height until it decoded. Browser
lazy loading owns the wait, with no offscreen timeout.

In the editor an image has **Comment on image** and **Expand image** in its
corner while it is hovered, focused or selected. Expand opens the loaded image
in the same full-screen viewer as diagrams and charts; it fits at no more than
its natural size. While editing, a click selects the image and a double-click
expands it; while reading, a click expands it. A comment on an image anchors to
its embed marker the way a chart comment does, quotes `Image`, and detaches when
the image is deleted. Its corner control shows the open thread count. The count
opens an existing thread and the speech bubble starts another. The image and
its passage preview stay untinted.

Selecting an image in the editor exposes **Image alignment**. Inline is the
default. Left, center and right place that occurrence on its own line within
its text column. Both `insert_image` and `set_image` accept `align`. Choosing
inline clears the stored alignment. Clipboard
serialization still emits one canonical image with inert preservation metadata.
Project-transfer bundle v5 (`BUNDLE_VERSION = 5` in
[project-transfer.mjs](scripts/project-transfer.mjs)) carries dark-image
variant occurrences alongside both asset references, deduplicates uploads per
destination Page, and applies variants using destination live IDs. Truncated
occurrence reads fail rather than silently losing variants. Earlier bundle
versions are refused with `bundle_version_unsupported`.

Browser upload, screenshot paste, and file drop send PNG, JPEG, or static WebP to
`POST /api/pages/:pageId/assets`. Only a stable Page-scoped reference and alt text
enter Automerge. Image bytes use the private `PAGES_ASSETS` R2 binding, backed by
the fleet object store on celld. Immutable hash-addressed assets avoid repeated
uploads; they do not consume the document history budget.

Uploads check current edit permission before transfer and again before returning
the asset. Transfer does not hold the Page mutation queue. Browser insertion
captures a CRDT cursor and refuses to redirect a completed upload into a replaced
block or revoked editor. The cursor sticks to the character before the insertion
point, so text typed while the image uploads goes after it. When the upload
lands and the selection hasn't moved since the paste, drop or pick, the caret
moves to just after the image; otherwise the selection stays where the person
put it. `GET`/`HEAD /api/pages/:pageId/assets/:sha256` check current
read access before lookup, then return verified raster MIME, `nosniff`, and
`Cache-Control: private, max-age=31536000, immutable`: the URL names the
SHA-256 of the bytes, so a reader's browser keeps them. Refusals, errors and
upload results are `private, no-store`. Bytes already in a reader's cache stay
there after their access is revoked; the next request is still checked. No
public bucket, persistent presigned URL, or cross-Page hash lookup is exposed.

The same route stores Parquet datasets for dataframe nodes. On upload the
Worker checks only the container: `PAR1` at both ends, a footer length that
fits, and no encrypted footer. It decodes no column data; a source's summary
decodes the footer through Sift ([Sources document](#sources-document)). A dataset is
served as `application/vnd.apache.parquet` with `Content-Disposition:
attachment`, so opening its URL downloads it. `insert_image` refuses
datasets; `insert_node` checks with `HEAD` that its
asset is a dataset of the node's media type on the same Page. A dataframe
node shows a Parquet or a CSV (`text/csv`) asset or source; the viewer
converts a CSV to Arrow IPC before Sift reads it. Only Parquet copies between
Pages.

Current limits are 5 MiB per image or dataset, 8192 pixels per side, and 25
million pixels; the HTTP request ceiling is 6 MiB. SVG, HTML, GIF, APNG, and animated WebP are not
accepted. Container validation is not full pixel decoding. Removed images and
interrupted uploads may leave private objects: immediate deletion would break
undo or offline references. Asset garbage collection and copying assets between
deployments require a separate lifecycle implementation.

A dataset copies between Pages with `POST /api/pages/:pageId/assets/:sha256`
and a JSON body `{"from_page_id": "<source Page>"}`. The Worker asks the
destination's host for edit access first and the source's host for read
access second, as a read of the source asset would, and touches neither
Page's storage until both pass. A caller who can't read the source gets that
read's refusal whether or not the dataset is there. The source object must be
a Parquet dataset; its bytes go through the upload's own checks and limits,
are stored under the same id, and edit access is checked again before the
answer. A dataset already on the destination is `200` with no second write;
a new copy is `201`. Upload capabilities can't copy. Images don't copy: an
image pasted from another Page keeps its `src` there.

Agents copy datasets through `edit_page` instead
([dataset-copies.ts](worker/dataset-copies.ts)):

- **Operation syntax:** `set_source`, dataframe `insert_node`, and `set_node`
  with `attrs.asset_id` accept an optional `asset_from` naming the source Page
  or Project (`prj_…`). The destination can be Project content (`project_id`);
  passing its own Project ID as `asset_from` names the destination itself.
- **Gateway–host handoff:** the gateway strips `asset_from` from each operation
  and forwards hinted asset IDs alongside the batch, so the host validates,
  fingerprints, and journals operations unchanged and stores nothing about the
  source. Recorded receipts replay before any copy runs, so retries with the
  same nonce never contact the source. For new intents, the host checks revision
  and Page-local assets first: assets already on the destination apply directly
  without checking `asset_from` (even if unreadable or nonexistent).
- **Copy execution:** if a hinted asset is missing, the host answers `409` with
  `x-pages-asset-copy: required` and the missing IDs before journaling. The
  gateway rejects images (`not_a_dataset`) or batches exceeding 8 copies
  (`too_many_copies`), checks read access on each source (for a Project: Project
  reader check, content document, then that document's host; any source refusal
  below `500` maps to `source_not_readable` regardless of existence), copies via
  `copyDatasetAsset` 2 at a time outside the host queue, and forwards the batch
  again without hints for full re-validation. If the second forward fails (stale
  revision or stale source), copied objects stay unreferenced on the Page like
  interrupted uploads.
- **Refusal codes:** `dataset_not_found` (`404`), `not_a_dataset` (`415`),
  `dataset_too_large` (`413`), `too_many_copies` (`400`),
  `source_not_readable` (`403`), and `invalid_arguments` (malformed `asset_from`
  or placed on a non-dataset operation).

On an ordinary `read_page` for an active Page in a readable Project, the
gateway can include `project_sources`, the first six live JavaScript sources
ordered by ID. Each hint contains only `source_id`, `name` and `source_revision`.
`project_sources_more: true` indicates more modules. The Project content host
checks the caller's access. Direct Page access alone never supplies hints.
The extra host read is best effort. Explicit defaults such as `include_images: false`
and a first-page `outline_limit` still allow hints. Targeted reads, later outline
pages, native image requests and reduced byte budgets skip the lookup. Hints
are omitted if they would exceed the response budget.
To reuse the version you inspected, pass its `source_revision` as
`source_from.revision`. A retained revision remains available even if the
Project publishes a newer version before the copy. Omit the pin for latest.
For all source types, use `read_page({project_id, sources:true})`.
The Page's own `sources` and its revision are independent of these hints.

Agents copy named sources of any admitted source type (JS, CSS, JSON, CSV,
Parquet, WAV, or binary) with upstream provenance via `set_source` `source_from`
([source-copies.ts](worker/source-copies.ts)):

- **Operation syntax:** `set_source` accepts `source_from: { project_id | page_id, source_id, revision? }`
  mutually exclusive with `text`/`media_type`, `asset_id`, and `asset_from`.
  Passing the destination's own `project_id` or `page_id` is refused with
  `invalid_source`. On create, `name` defaults to the upstream source's name; on
  update, omitting `name` preserves the local name.
- **Gateway–host handoff:** Pass 1 forwards the caller's original operations
  intact so journal receipt replay, destination access checks, local
  `source_revision` / tombstone / cap checks, and ordinary non-hinted asset
  checks run before consulting upstream. For a new intent, the host answers
  `409` with `x-pages-source-copy: required`. The gateway groups refs by
  upstream container, resolves all unpinned refs from a container against one
  `sources: true` snapshot (and pinned refs via `source_id` history) using the
  caller's credentials, copies distinct assets via `copySourceAsset` (up to 8
  per batch, concurrency 2), and forwards the same `arguments` beside a
  host-only `source_copies` sidecar. A repeated `x-pages-source-copy: required`
  fails closed with `500`.
- **Provenance storage and visibility:** `pages.sources` stores
  `upstream: { from, source_id, revision, asset_id }` on the source entry, and
  reads derive `upstream.modified` (`current.asset_id !== upstream.asset_id`).
  Local edits preserve `upstream` and flip `modified` to `true`. Upgrading a
  pristine copy (`modified: false`) fast-forwards it; upgrading a locally
  modified copy (`modified: true`) is refused on Pass 1 with
  `409 modified_source` (returning `current_asset_id` and `upstream`) unless the
  caller passes `replace_modified: true`, which replaces it and resets
  `modified` to `false`. Readers ignore unknown additive keys on `upstream` and
  omit malformed records rather than failing the source. Because `upstream.from`
  lives in the synced `pages.sources` document, direct-shared readers of the
  Page see the upstream Project or Page ID as provenance metadata; the upstream
  itself remains protected by its own access checks (`403 source_not_readable`
  for both unreadable and absent containers).
- **Refusal codes:** `source_not_readable` (`403`), `source_not_found` (`404`),
  `modified_source` (`409`), `unknown_source_revision` (`400`),
  `invalid_source` (`400`, including byte collision with a different stored
  media type or image), `too_many_copies` (`400`), `dataset_too_large` (`413`),
  and `not_a_dataset` (`415`).

For agents, importing bytes and inserting content are separate operations:

1. Get the bytes into the Page's asset store, by one of three paths:
   - Any client with a shell or HTTP client, on an API key or OAuth, calls
     `create_page_asset_upload({page_id})` and POSTs the file to the returned
     `upload_url` with the returned `Authorization: Pages-Upload <token>`
     header (see [Upload capabilities](#upload-capabilities)).
   - API-key clients may also POST raw bytes to the asset endpoint with their
     own bearer header.
   - A client that attaches a file to the tool call itself passes that file
     descriptor as `create_page_asset_upload({page_id, file})`. ChatGPT does,
     through `openai/fileParams`. The Worker handles that call at its edge
     ([import-file.ts](worker/import-file.ts)): it requires read/write scope
     and Page edit access, accepts bounded HTTPS downloads from subdomains of
     `oaiusercontent.com` on the default port, refuses redirects,
     stores an image, Parquet file, or declared JSON or CSV file under the upload's checks, and returns
     `asset_id`, reference, MIME, size and an image's dimensions. With `file`
     the call takes no `content_type` or `size`. A file ID alone is not a
     download URL. Temporary source URLs are not stored in the document.
     `import_page_image`, which took the same arguments, is refused with
     `tool_renamed` naming `create_page_asset_upload`.

   A client with none of these asks the person to upload in the browser.

   Every stored asset's answer, from an upload, a dataset copy or an import,
   also carries `insert`: the `edit_page` operation that places it as the
   block its type calls for (`assetInsertOperation` in
   [image-assets.ts](worker/image-assets.ts)). A raster gets
   `{"op": "insert_image", "asset_id": "<asset_id>"}`, and the agent adds alt text, which
   `insert_image` requires. A named Parquet upload gets
   `{"op":"insert_node","node":{"type":"dataframe","attrs":{"binding":{"source_id":"<source_id>"}}}}`.
   An unnamed Parquet upload gets
   `{"op": "insert_node", "node": {"type": "dataframe", "attrs": {"asset_id": "<asset_id>"}}}`.
   CSV uses the same named and unnamed forms with `media_type: "text/csv"` in the node attrs.
2. Read the current Page, then call guarded `edit_page` with that `insert`
   operation: for an image, `insert_image`, `asset_id`, alt text, and optional
   `after_node_id`. The host verifies the asset belongs to this Page and writes a
   paragraph holding the image: directly after the node when `after_node_id`
   is a top-level node's id, after the Page's last node when it is omitted,
   or before its first when it is `null`. Its `result.edits` entry returns
   the new node in `nodes`, the image's id as `image`, and the asset
   reference; the receipt adds updated heads and the Page URL. Exact retries
   reuse that result.
3. Read back the node. Upload success alone is not insertion or proof of rendering.

The MCP schema declares `_meta["openai/fileParams"]` for the client handoff. No
base64 argument or extra API key is needed for that route. Client catalog refresh
may be necessary; a generated ChatGPT image must actually be exposed as a
transferable file. The importer does not provide image-reading capability or
imply pixel access from a Markdown reference.

The agent guide's Images section (`/llms.txt`, from
[agent-guide.ts](agent-guide.ts)) is the agent-facing workflow: which path to
use, sizing for the ~960 CSS px desktop column and ~350 px phone column (images
render at natural width, capped at the column), light and dark uploads,
placing an image after the paragraph it follows by that paragraph's `node_id`,
the append-in-order batch for a new Page, and verification through
`summary.images`.

### Upload capabilities

`create_page_asset_upload` ([asset-uploads.ts](worker/asset-uploads.ts)) lets
any agent that can run curl add a local file without handling its own bearer
token. It is a Page content tool on MCP and `/api/tools`, takes `page_id` or
`project_id`, and needs write scope plus current edit access. API-key and
OAuth clients can issue one; a browser
session is refused, since the browser uploads to the same route with its
cookie. The Page host answers with `upload_url` (the ordinary
`POST /api/pages/:pageId/assets` route), `method`, `headers`, `expires_at`,
`max_bytes`, `accepted_types` and `example`, a ready curl command built by
`assetUploadCommand` ([agent-client-setup.ts](agent-client-setup.ts)), which
also builds the `/llms.txt` line. Optional `content_type` and `size`
arguments bind the capability to one type and byte count; the gateway checks the bytes against
them before storing anything (`upload_mismatch`), and a bound size refuses a
different `Content-Length` before reading the body. A credential-less upload
to the asset route is told to call `create_page_asset_upload`. JavaScript,
CSS, JSON and CSV up to 256 KiB need no capability: `set_source` takes them as
inline `text` and stores them as this route would (Sources document, above).

The capability is `pu1.<payload>.<mac>`, an HMAC-SHA-256 signed with the Page
host's existing retry-token key ([operation-journal.ts](worker/operation-journal.ts)
`signCapability`/`openCapability`). The MAC covers a purpose string,
`pages-asset-upload-v1`, ahead of the payload, and the payload repeats it, so a
retry token never verifies as a capability or the reverse. The payload names
the Page, principal, credential kind, OAuth grant ID (for OAuth), issue and
expiry times, the issuer's company domain lease when it holds one, and the
optional binding. The expiry is 10 minutes after issue, or the end of the
company domain or organization lease the caller edits through when that comes
first; a caller who edits without one (owner, member, Project member) gets the
full 10 minutes. `expires_at` in the answer is that same expiry. No server
state is created.

The upload sends it as `Authorization: Pages-Upload <token>`, a header rather
than a query parameter so access logs and `Referer` don't carry it. The gateway
recognizes that scheme only on `POST /api/pages/:pageId/assets`; it skips
`authenticate()` (the capability never reaches the API-key verifier or the
OAuth token store) and keeps the Origin check. Every other route refuses it,
and `authenticate()` refuses a `pu1.` token sent as a bearer credential. The
byte route's own code does the rest: the gateway forwards only the capability
to the Page host's `/internal/assets/authorize` for both the pre-transfer and
post-transfer checks. Every other gateway path runs `authenticate()` before it
reaches a Page host, so the host screens a capability request before it may
join its queue (`uploadScreen`): it reads only the host record and its own key,
checks the MAC, payload and expiry, and refuses a forged, foreign or expired
token without queuing it or loading the document. A missing Page has no key, so
it refuses with the same body as a forged token. In the queue, the host checks
all of that again, checks that an OAuth grant is still live
(`oauthGrantActive`), and decides access for the named principal from its
current record. A grant removed or downgraded after issue, a revoked OAuth
connection, a recovery-blocked Page or a trashed Page is refused. Limits,
validation, storage and the response are the byte route's.

Revoking an API key doesn't end the upload URLs it already issued: the host
never holds the key, so they stop at `expires_at`, at most 10 minutes later.
Removing the principal's Page (or Project) access, or revoking an OAuth
connection, ends them at once.

Base64 bytes in a tool argument and a server-side fetch of an arbitrary URL
were rejected: the first makes the model emit megabytes of tokens, and the
second reopens outbound fetches the importer deliberately limits to
subdomains of `oaiusercontent.com`.

## Persistence and resource limits

Local Repo completion means local history is recoverable. Remote edit visibility,
peer heads, and an online connection do not prove durable storage.
`POST /api/saved?page=<id>` waits for the host's plain history to cross the
configured durability barrier before acknowledging heads.
The browser retains pending state through bounded receipt retries; sign-in failure
pauses them until renewal. A client timeout does not cancel or reorder persistence.

### Request limits

celld admits at most `CELLD_MAX_CELL_REQUESTS` requests (64 in 0.6.3) to one
Durable Object at a time. A request counts from admission until its context is
quiet: the response has been sent, every `waitUntil` promise has settled, and
every timer the request or a callback of one of its timers created has fired or
been cleared. A timer that reschedules itself from its own callback keeps the
request that started the chain counted for the chain's whole life. At the limit
celld answers the stub fetch itself, before any Pages code runs for that
request, with a plain-text `503 cell request limit reached`, and logs
`cell_overload_refused` with `in_flight` and `limit` (about one line per
second; the count understates). The gateway turns that body into the JSON
refusal `503 page_busy` with `retryable: true`, `retry_after_ms` and a
`Retry-After` header ([host-busy.ts](worker/host-busy.ts)); a refused request
did no work, so the same request, key and token can be sent again.

Cloudflare reports the same conditions by throwing from the stub fetch
([error handling](https://developers.cloudflare.com/durable-objects/best-practices/error-handling/)).
Past its soft per-object limit it queues, then throws an Error with
`overloaded: true`; a transient failure such as a lost connection or a reset
throws one with `retryable: true`. The gateway's stub wrapper answers both as
JSON refusals instead of its generic `500`, naming the object it called (this
Page, your account's Catalog, or this Project). Any other thrown error is
unchanged. Each mapped error logs `host.overloaded` or `host.transient_failure`
with the binding name only.

- An overload is `503 page_busy`, like celld's refusal: the object did not run
  the request. Cloudflare says overloaded calls should not be retried, since a
  retry adds to the overload. So the refusal asks for a longer wait than
  celld's 1 s: 2 to 5 whole seconds at random, the same in `retry_after_ms`
  and `Retry-After`, and the agent guide asks for exponential backoff.
- A transient failure is `503 page_transient_failure` with `retry_after_ms` and
  `Retry-After`. The object may have started the request. A tool request is
  told what its repeat safety allows, as a timeout is: a read, a progress
  renewal or a write with a valid `nonce` is `retryable: true` and replays its
  receipt; any other write is `retryable: false` and told to read back and
  reconcile; a progress creation gets the lease advice. Outside the tool API
  the refusal is `retryable: true` and gives both pieces of advice.

The same flags reach code inside an object. A listing that meets a shared Page
(or its owner's Catalog) that throws or doesn't answer refuses with
`503 shared_page_unavailable`, `retryable: true`, `retry_after_ms` and
`Retry-After`; an overloaded Page asks for the jittered 2 to 5 s. MCP passes
every one of these codes through, and the viewer treats any `503` as an outage and
retries with backoff. The Cloudflare portability audit (sections 6 and 7)
covers both cases.

The host keeps request holds short so edits don't occupy cell request slots
after responding ([#4654](https://github.com/nteract/nteract/issues/4654)):
tool writes flush before answering and set no timers, and agent presence carries
`idle_at` and `expires_at` timestamps pruned lazily on roster reads/publishes
and enforced on viewer clocks (see [Agent carets](#agent-carets)).
[comments-scale.test.mjs](worker/comments-scale.test.mjs) builds a Page with
200 threads and 1,000 messages and verifies that `edit_page` leaves no timers
behind (including timers scheduled from background callbacks), settles within
budget, and allows concurrent reads to succeed.

### Outbound edits

Every editor transaction is one Automerge change, and the browser stores it in
IndexedDB at once. Sending is grouped: the backend's `scheduleLocalSync` hook
hands each local store's sync round
to [outbound-sync-machine.ts](viewer/outbound-sync-machine.ts). A round and
the newest caret go out 30 ms after typing pauses, and every 100 ms while it
doesn't. The window losing focus, `beforeunload`, a save receipt and leaving
the Page send at once. A hidden tab or `pagehide` sends what waits and stops
batching until the tab shows again: a browser may throttle or freeze a hidden
tab's timers while saves still finish. Delivery before an unload is best
effort; the round starts and the browser decides whether it completes. A
closing session sends anything waiting and then stops batching. The grouping
removes per-keystroke sync rounds and caret frames. `scripts/typing-batch-smoke.mjs` (the
`typing` E2E suite) types 200 characters at 60–100 ms and at 20 ms per key and
reports changes, frames, bytes and the other writer's main-thread time. The
20 ms run may take one round and one caret per four keys, plus one for each
100 ms the writer spends past the typing schedule or catching up on saves
after the last key; a slow runner's store latency sets that catch-up time.

If stored history references a change that never became durable, the Page
starts on the history that materializes, logs `page.history_incomplete` with a
count, and runs journal recovery. Readers that pass admission see
`history_incomplete` in read results and `historyIncomplete` from
`/api/connect` until a peer or a pending intent supplies the missing parents.

Tool requests to a Catalog or Page answer
within 60 seconds; a slower one returns `504 request_timeout` while the host
finishes the work it accepted. For a read, a progress renewal or clear
(`progress_id` and `lease_token` name the session) or a write that carried a
valid `nonce`, the timeout is `retryable: true` and says to retry the same
request; the receipt replays. For any other write it is `retryable: false` and
says to read back and reconcile, since the host may have completed the write
and nothing keys a receipt for it. A progress creation is `retryable:
false` with the lease advice: a repeat would mint a second session, and a
lost creation leaves an indicator that expires within 60 seconds. The same
split applies to MCP's `outcome_unknown` when no answer arrives at all.

No gateway request awaits a promise that another request may still be settling.
celld 0.6.3 resumes a promise continuation under the request whose I/O settled
the promise. A request that awaits another request's pending promise runs inside
it, including the Page fetch it forwards, and loses its timers and I/O when the
other request responds. Continuations inside Durable Objects keep their own
context. Without this rule, a tab's concurrent `/api/saved` and `/api/connect`
after a restart can leave a stuck `/api/connect` holding the Page's serialized
HTTP queue, and the tab stays at "Saved locally". Nothing in that queue bounds a
request, so it stays held until the object is discarded.

[isolate-setup.ts](worker/isolate-setup.ts) applies the rule. The gateway
sets up each D1 schema (server sessions, MCP OAuth) once per isolate. Work in
front of the API-key verifier's cache, which shares pending lookups, runs one
lookup per token at a time. The request that starts the work awaits it; others
wait on their own timers and give up with a retryable `503` after 10 seconds. A
lookup's starter gives up at 10 seconds too. A setup's starter waits up to 30
seconds, the attempt's deadline, so slow setup that finishes in time still
succeeds. At that deadline the attempt expires: the starter gets the same
retryable `503`, the next request starts a new attempt, and a late result from
the abandoned one changes nothing. That retry runs fresh work because
setup callbacks hold no pending promise of their own: the shared session store
(`oidcDatabase`) caches only settled schema readiness. A lookup key stays held
until its lookup settles, or for 65 seconds, past the cache's 60-second
lifetime for an entry. The OIDC libraries' discovery,
signing-key and UserInfo caches, the ChatGPT client metadata check and the
loopback issuer's key still share pending promises across requests (#4567). Remove it when celld keeps request context across shared
promises; [celld-context-probe.mjs](scripts/celld-context-probe.mjs) then exits 0.

The current resource envelope is 16 MiB of aggregate history and 900 KiB per
record ([model/limits.ts](model/limits.ts)). The host checks a tool edit
against them before it journals the intent, and SyncHost refuses a sync write
past the history bound with `history_capacity`. These guards do not bound all
decoded WASM state, runtime-owned outgoing queues, or total isolate memory.

Recovery validates pending changes before modifying the serving document. An
older over-capacity intent leaves accepted history readable but blocks writes
with an explicit recovery error; it is never silently discarded or rebuilt from
JSON.

Resident WebSockets reconnect after restart. Hibernation, cross-host ownership
transfer, power-loss/bucket failover, and larger resource envelopes need separate
qualification. Runtime adaptations such as the Worker-only CBOR Uint8Array path
are source-checked and regression-tested; a passing storage probe alone does not
qualify ephemeral presence. Diagnostics exclude provider messages, credentials,
request bodies, and document content.

### Plain Automerge sync

Every Page syncs with plain Automerge sync messages; its host record says
`recordStorage: "automerge"`. A record naming any other storage (a Subduction
Page from an earlier build) is refused with "Unsupported Page record storage
mode", unless the Page is deleted. A draft registers on plain sync whatever
`record_storage` it names.

Browsers run `SyncClient` ([sync/client.ts](sync/client.ts)), which holds
one live Automerge document per open tree and speaks CBOR frames
([sync/wire.ts](sync/wire.ts)) directly over the authenticated WebSocket
without `automerge-repo` or Sedimentree. History is stored as a snapshot plus
chunks under one
manifest per document ([sync/doc-store.ts](sync/doc-store.ts)): IndexedDB in
the browser ([sync/idb-byte-store.ts](sync/idb-byte-store.ts)) and the Page's
Durable Object storage under `plain/` on the host. Every write is one
`saveMany` that puts the manifest last, so a manifest never names a missing
object. Manifests are stored only at `sync/<doc>/m2`. Version 2 manifests hold
seq, snapshot and heads; chunk descriptors have separate keys, read from
snapshot.seq + 1 through manifest.seq. An append writes constant metadata in
chunk count. A document compacts into one
snapshot once it has more than 256 chunks, or its chunks are over both half
the snapshot and 64 KiB. The byte
rule means a rewrite of a large Page follows at least half its size in new
history; the count bounds the reads a cold load makes. The host compacts after
the ack. A failed attempt is logged (`request.failed`, stage `plain-compaction`)
and later writes back off: each
failure in a row doubles the writes that skip compaction, up to 256
([sync/compaction-machine.ts](sync/compaction-machine.ts)).

On the host, [worker/plain-sync.ts](worker/plain-sync.ts) runs a `SyncHost`
([sync/host.ts](sync/host.ts)). Browsers connect to it directly; the host's
`HostRepo` facade ([sync/host-handle.ts](sync/host-handle.ts)) gives tools,
comments and lifecycle code stable handles over SyncHost's single live document.
Trusted host edits apply exact recorded changes through the same per-document
queue; `flush()` waits for `durable()` and the worker's storage barrier. No host
Repo, backend mirror or trusted transport is needed. Borrowed snapshots remain
readable across commits and rely on Automerge's GC finalizer for reclamation. A
sync message carrying changes is checked in that queue before anything is
stored:

1. The connection's access, from `DocumentPolicy.account`, on every frame and
   every delivery: lease, ACL generation and role, trash and recovery.
2. The role gate. A connection that can't write the document has its changes
   stripped; the rest of the message stands.
3. A preview on a clone of the live document. Missing dependencies are refused;
   changes the host already holds are dropped, so re-sending accepted history
   is a no-op whoever sends it.
4. Actor claims. Each new change's actor is unclaimed or claimed by this
   principal. A claim is written in the same `saveMany` as the history it
   covers, and no other document can claim the actor meanwhile.
5. The schema-feature gate and the 16 MiB history bound. Then, for the Page
   document, root and block shape admission
   ([model/block-shape.ts](model/block-shape.ts)). Touched root keys are
   restricted to `blocks`, `title` (Automerge text), `page_id` (immutable once
   set), `schema` (well-formed, monotonic, and naming only features this host
   knows; unknown valid IDs refuse with `unsupported_feature`), and valid
   `footnote:<uuid>` maps. The blocks the changes write come from their decoded
   ops and each object's `objInfo` path (at the change's own heads when the
   object is hidden). Every value at such a block id must be a map, and every
   value of its `position` a raw-string fractional index of at most 512 base-62
   characters and of its `richText` text, so a value that loses a conflict is
   judged at the frame that brings it, not when a later delete reveals it.
   `blocks` must stay a map. A block holds no key but those two. Admission
   applies no marker rule to the text: a merge of a delete and concurrent
   typing can leave content no marker opens (unmarked text), and every reader
   reads it. Deleting and moving blocks pass. A refusal is `invalid_block` (or
   `unsupported_feature`), not fatal: the socket stays open, the principal
   isn't blocked, and the browser stops offering the refused heads until a
   newer local edit or reconnect. The cost follows the change, not the number
   of blocks. Trusted host writes skip this check.
   For the comments document, `admitCommentChanges` (always checked against
   the host's `BUILD_FEATURES`, not client-declared features). Authority and
   shape violations block the principal's comment writes
   (`host/comments-blocked/<principal>`) and close the socket; upgrade/merge
   refusals (`outdated_form`, `unsupported_feature`, `merge_conflict`) do not.
6. Persist, publish who wrote the changes (`actor-profiles`, ahead of the
   changes), reply, then fan out.

A refusal leaves the live document and every connection's sync state as they
were. The browser gets `{ t: "refused" }` and, when fatal, a close with the
admission code (`schema_unsupported`, `access_changed`, `sign_in_required`).
Each browser refusal logs `page.sync_refused` with its reason (`actor_claimed`,
`schema_unsupported`, `history_capacity`, `receive_queue_full`, …), the first
per connection and reason at once and its repeats counted into one line once
the closed connection has no frame left running, so a frame refused after the
close counts too. Each connection also logs `page.sync_rounds`, its sync-round
latency from frame arrival to ack, summarised every 256 rounds and at close rather
than per keystroke ([worker/plain-sync-log.ts](worker/plain-sync-log.ts)).

Journaled host edits use a fresh actor per mutation: the Page host's persisted
random eight-byte prefix followed by eight random bytes. Concurrent producers
can build candidates from the same heads without sharing an actor sequence.
SyncHost refuses new changes from browsers under this prefix, including actors
it has never seen; trusted host changes need no per-edit claim. Existing host
claims remain readable. Chunk parts, the descriptor, any browser claims and
the manifest share one DO put for ordinary appends; the journal's pending and
terminal writes remain separate barriers.

Attribution is host-attested: an actor binds to the first authenticated
principal that sends a change with it. With no signatures, the host can't tell
who authored offline history that reaches it through someone else, so a
relayed change from an actor the host hasn't seen binds to the relayer. A
relayed change from a claimed actor is refused.

Discovery and the socket carry `sync=automerge`; a build without it gets
`schema_unsupported` ("Reload to update"). The socket also carries `formats`, the
document formats the build reads, as sorted `type:format` pairs
(`pages.comments:1,pages.page:2`). The Page's host record names its
documents' formats (below). A socket whose `formats` lacks one of the
record's member types is closed as `schema_unsupported`, and the viewer shows
"Reload to update". Every member type the record names is required, because a
Page can gain its comments document while a socket is open. A type a Page may
hold beside them, `pages.sources` or `pages.view`, isn't: a socket without it opens the Page
and its comments, and plain sync doesn't serve it that type's documents (a
frame naming it is answered as for an unknown document). A socket with no `formats` is
a 400, as is a repeated or malformed `formats`. Discovery takes no `formats`
and stays open to every reader; its `documents` descriptors carry the
record's formats. Presence ids are per tab (`sender`), stamped by the host
on every relay.

#### Document formats in the host record

A Page's host record (`host/document`) stores the format of each of its
document types as `documentFormats`, `{ "pages.page": 3, "pages.comments":
2 }`. Creation, registration and a Project's content document all stamp the
formats the build writes ([model/document-types.ts](model/document-types.ts)),
the comments format included, since the comments document is created at
boot. The host adds `"pages.sources": 1` once it creates the Page's sources
document. It never adds `pages.view`: each view's format is stored with its
`host/view/<view_id>` key ([Views](#views)). `recordDocumentFormats` is the one
reader; it reads a record without the field as naming no formats.

A record without the field, or whose formats aren't exactly the ones the
build writes, opens
neither document. Discovery, the socket (closed `4427`), `/api/saved`, every
agent read and edit, comments, presence, image uploads and card uploads
answer `409 document_format_unsupported`, and the viewer shows "This Page is
stored in a format this version of Pages doesn't open. Its owner can delete
it." with no reload. A tab that holds a cached copy keeps showing it read-only
(the format gate, [viewer/format-gate.ts](viewer/format-gate.ts)): no
typing, formatting, paste, image, title or comment writes reach it, and the
status reads "Read-only" with no Retry. A device with no cached copy shows
the message and no Page. A retained creation intent for such a record installs
the record and imports no document. The shared-Page check and sharing still
answer from the record, so the Page keeps its listing title. The JSON card
and card image the host stored earlier are still served (`page_cards`, the
card-image route): like the stored title, they are projections, and they
show the owner what they are deleting. Its owner can trash, restore and
permanently delete it: receipts carry the title the host last projected
(`host/title-projection`), a trash that names a `revision` is refused as
invalid, and the purge preview describes the record with `comment_threads`
and `comment_count` null. Permanent deletion removes its stored documents
by id, as for any Page. `stored_form_unsupported` keeps its own meaning: a
stored form inside a document or draft that this build doesn't read.

A browser may still hold a local copy saved beside a Subduction replica, from
before every Page was plain. Its checkpoint is plain Automerge, so the tab
restores it into a plain replica, unconfirmed edits included, and sends the
host what it lacks. A local copy with no checkpoint this build can read is
discarded; the Page opens from the host with a short notice
(`LOCAL_COPY_DISCARDED` in [viewer/session.ts](viewer/session.ts)).

A tab keeps its `sender` across reconnects, so a socket asking for an id an
open connection holds for the same principal and driver is that tab
reconnecting, usually after its old socket died without the close reaching
the host. The new socket takes the id and the connection slot, and the host closes the old one with `access_changed` and
logs `plain_session_replaced` ([plainSender](worker/plain-sync.ts)). An id
held by anyone else, or a malformed one, is replaced by a fresh id. A reload
starts a new id, so a reloaded tab's dead socket still holds its slot until
the close arrives.

Each browser connection may have 256 sync frames or 32 MiB waiting in the
host's queues, counting a frame until it is stored and acked or refused
([sync/receive-queue.ts](sync/receive-queue.ts)). Over either, the host refuses the frame with
`receive_queue_full` and closes with `temporarily_unavailable`. An ephemeral
message over 64 KiB is refused with `ephemeral_too_large` and closes with
`request_rejected`; presence is a few hundred bytes. The host's own
connection has no receive limit. Each preview is a clone of the live
document; the host frees every preview it doesn't adopt and the live
document an adopted one replaces.

Edits from the API go through the host's `HostRepo` and the same admission
queue. `sync/*.test.mjs` covers the client, host, store and gates;
`worker/plain-sync.test.mjs` covers registration, restart and a browser
through the Page host.

### Edit writers

A journaled mutation a caller asked for (`edit_page`, including a title or
source write, and comment writes) records its writer
([worker/host-writers.ts](worker/host-writers.ts)). The writer is the
`authorOf` shape comments and sources store: `{ principal, displayName,
driver, agent? }`, its display name cut to `WRITER_LIMITS` as a source's is
([model/author.ts](model/author.ts)). `agent` is the request's resolved
`{ name?, model? }`. A comment or source write fingerprints it, as before; an
`edit_page` request's fingerprint leaves it out, so a retry under the same
nonce with other labels replays the first attempt and keeps its writer, and a
build without writers computes the same fingerprint for the same request.

The change keeps the host actor every journaled host edit has, the prefix
and eight random bytes, and carries the writer id as its own Automerge
`author`: the first eight bytes of the SHA-256 of the canonical writer
record. Automerge's `setAuthor` mints a fresh random actor, so the mutation
sets the author on one clone and the host actor on a clone of that, which
keeps the author. The author is in the change bytes the journal holds, so a
retry and startup recovery replay it unchanged. The record is stored once per
distinct writer, as CBOR under `plain/writer/<id>`, in the same put as the
pending journal entry that holds the change bytes; the entry names it as
`writer`. An edit that changes nothing stores no record and names none. A
different record already stored under an id refuses the write
(`writer_conflict`).

Trust rule: an `author` is believed only on a change whose actor is under the
host prefix, because only the host authors under that prefix. Any peer can
set any author on its own changes; on any other actor the field is ignored
and the writer is the actor's claim. A host change with no author (the host's
own edits: registration, migrations, direct handle changes; and every host
edit stored before writers were recorded) or an author with no record names
no writer. Nothing reads a writer out of an actor. Writer records and claims are never
removed by an access change, so a removed member's edits stay attributed to
them; a purge deletes them with the rest of `plain/`. Nothing lists
`plain/writer/` at startup or on connect: a change read resolves the
changes in its delta, one storage read per distinct writer.

`read_page_changes` checks its arguments and baselines, then projects the
net delta. An empty or comments-only result needs no decoded Page changes
or writer lookups. The same holds when projection requires a resync or the
delta alone already exceeds the byte budget. For a reportable block or
title, the reader decodes the changes in range once and resolves writers
only for changes that touched those blocks or the title, including writes
that were later undone. A host-prefixed change resolves through the record its
author names (`via: "tool"`), any other through its actor's claim
(`via: "sync"`). A host claim, an unclaimed actor, a host change without an
author and an author without a record are `{ recorded: false }`. A browser
actor's claim answers for its edits however old they are, so what reads
unrecorded is the host's own edits, host edits made before writers were
recorded, and edits by an actor with no recorded claim. The response has
`attribution: "block"`, a `writers` table, `written_by` on every content change and `title_written_by`
beside a title change: indexes into `writers` of the authors of every change
since the baseline that wrote that block or the title. Ops resolve to blocks
as admission resolves them ([model/block-shape.ts](model/block-shape.ts)
`changeWrites`); a change that writes the blocks map itself writes every
block. A node change names every writer of its block. The table holds only
writers some reported change or the title names, and counts toward
`max_bytes`.

More than `ATTRIBUTION_MAX_CHANGES` (10,000) changes between the baseline and
the current heads is too many to attribute in one read
([model/read-changes.ts](model/read-changes.ts)): the delta is returned
whole, with `attribution: "unavailable"`, `attribution_reason:
"too_many_changes"` and no writers. The read never fails for this. An agent
that wants writers reads again from a newer baseline. Past the limit the read
counts the changes but decodes none.

Within that change count, an insertion or deletion can still expand to
many operations. Before requesting change bytes for attribution, the reader
adds up the operation ranges in Automerge change metadata since the baseline.
Above `ATTRIBUTION_MAX_OPS` (262,144 operations) it returns `resync_required`
with no delta. A newer baseline excludes older operations from that count.

### Page quotas

Each account has one Page limit. It bounds the account's active Pages and,
separately, its Pages in Trash. [page-quota.ts](worker/page-quota.ts) resolves
it from the first match of:

| Rule | Matches |
| --- | --- |
| `principal` | the exact, case-sensitive authenticated account ID across all its credentials |
| `email` | the account's server-verified email, normalized as invites normalize it |
| `domain` | that email's domain, lowercased; subdomains don't match |
| default | `PAGES_DEFAULT_PAGE_QUOTA` for the deploy target, 250 when unset |

A matching rule replaces the default, so it can lower it. `0` pauses the
account: it can't create or restore Pages, but it can still move them to Trash. A quota never deletes or hides existing Pages. Only server-verified email
counts: an API key's whoami email, or the HMAC bindings a browser session or
OAuth grant carries. Without email evidence, the account gets its principal rule or the default. Rules live in D1's `pages_quota_rules` table, which the gateway reads whole
(at most 1,000 rows) once per isolate every five minutes, from a D1 replica when
one is nearer. A changed rule applies within five minutes plus the replica's lag. A failed or slow read
gives every account the default for 30 seconds and logs the failure; it never
lifts a limit.

The gateway forwards the resolved limit as `page_limit`, beside the caller's
arguments, on Catalog calls that can add a Page to either listing
(`create_page`, `register_page`, `create_space`, `delete_page`, `restore_page`)
and on `list_pages`. The Catalog stays the authority for the count. It keeps
`host/count/active` and `host/count/trash` equal to the number of `page/` and
`trash/` keys, reservations and pending creations included
([catalog-counts.ts](worker/catalog-counts.ts)). Each counted write runs in
one storage transaction that reads the key's existence and the stored counts
and writes both, and counted writes run one at a time, so concurrent writes in
a settle pass never derive counts from the same value. Memory caches the counts
only after a transaction commits; a failed write invalidates the cache. Below the limit
a check reads only the stored count. At the limit, or before the counts exist,
it counts every entry, releasing stale reservations, and rebuilds them. Every
`list_pages` reads every owned entry for location anyway and rewrites counts
that disagree, logging `catalog.count_repaired`; a rollback build that writes
entries without counts leaves that to repair. That read is the location scan,
which the Catalog keeps in memory (below); a listing checks the counts against
each kept scan once, since nothing can change either until a write drops it.

At the limit, creating or restoring returns `409 page_quota_exceeded` and moving
to Trash returns `409 trash_capacity`, each with `limit` and `count`.
`list_pages` returns `quota: {limit, count, trash_count}` for the caller's own
account, whatever the listing's filters, and `principal`, the account that
answered. `list_projects` returns `principal` too. The account menu shows usage
once a listing has answered ([quota.ts](viewer/quota.ts)), with a dot on the
avatar from 90% of the limit. At the limit, or when the limit is 0, Home also
shows a banner under the header.

A Page a Project editor adds counts against the Project owner's limit, never the
editor's. The owner's Catalog checks the current principal rule when it admits
a new Page from an editor. If there is no principal rule, the Catalog uses
the email, domain or default limit from the owner's last `list_pages`, or the
target default before the first listing. A full owner limit refuses the editor with
`409 project_owner_quota_exceeded`, carrying `limit` but not the owner's count.

## Build updates

Each build has a 12-character id: the start of its source fingerprint, also
recorded as `build_id` in `dist/build-receipt.json`. The Worker reports it as
`build` in `/health`, in an `X-Pages-Build` header on every `/api/*` response,
and as `serverInfo.version` on `/mcp` (both `initialize` and `2026-07-28`
responses); the viewer bundle embeds the same id. The Worker also advertises
`minViewerProtocol` (header `X-Pages-Min-Viewer-Protocol`), the oldest viewer
protocol it serves. Both live in [build-identity.ts](shared/build-identity.ts).

The viewer compares on every response it already reads (reconnect, saves,
session refresh), when a hidden tab becomes visible, and every 10 minutes while
visible. It never polls while hidden and never reloads by itself.

| Server advertises | Viewer shows | Editing |
| --- | --- | --- |
| Same build | Nothing | Unchanged |
| Different build (newer or a rollback), floor at or below this viewer | "App updated. Reload to use the latest version." | Unchanged |
| Floor above this viewer's protocol | "App updated. This tab can't edit until you reload." | Paused; accepted edits keep saving |
| Editor chunk failed to load, server on another build | "App updated. This tab can't edit until you reload." | No Page opens until reload |
| Editor chunk failed to load, same build | "The editor didn't load. Reload to try again." | No Page opens until reload |

The banner sticks below the header, and below the formatting toolbar when it's
pinned, so it stays in view while the Page scrolls. It names the app, not
"Pages", which is also what people call their documents.

The viewer splits into `app.js` (shell: header, account, sign-in, Page list)
and content-hashed chunks under `/chunks/`:

- **Boot & preloading (`viewer/editor-load-machine.ts`, `viewer/wasm-preload.ts`):**
  document routes (Pages, Project content) start the editor chunk and WASM
  preload in `<head>` at boot. Home (`/`) and `/inbox`
  render from the shell and start both once the session names an account, with
  the Automerge WASM at `fetchpriority="low"` so library card images keep
  bandwidth. A signed-out visitor to them downloads neither. `/trash` defers
  editor and WASM loading until a Page opens, a new Page is created, or a
  pointer goes down on a Page row. The grid's first row
  of 5 card images loads eagerly at high priority; hidden-theme images never
  load.
- **On-demand feature chunks:** the Mermaid renderer loads only when a diagram
  renders, and the Sift table chunk loads only when a dataframe renders.
- **Size budgets & stale-chunk recovery:** `scripts/viewer-chunks.mjs` fails the
  build if `app.js` and its static chunks exceed the size ceiling or import the
  editor or a WASM runtime. Each release serves only its own chunks: if an older
  tab's chunk path falls through to HTML and import fails (editor, Mermaid, or
  Sift), the tab checks `/health` and shows the Reload banner.

The viewer inlines its bootstrap before the stylesheet so theme selection and
session discovery need no extra round trip. Both `_headers` and the Worker's
deployment-specific CSP authorize the exact script bytes by SHA-256. Worker
pages such as OAuth and `/connect` use the external `theme-<hash>.js` instead.

The other assets carry content hashes too: `app-<hash>.js`, `app-<hash>.css`,
`automerge-<hash>.wasm` from the bootstrap and `app.js`, `mermaid-<hash>.js`
from the editor chunk and `sift-<hash>.wasm` from the Sift table chunk. The
hash is the first 40 bits of the file's sha256 in base32. `_headers` serves
each hashed file `public, max-age=31536000, immutable` by its exact path, so
a return visit revalidates only `index.html`, which stays
`max-age=0, must-revalidate`. A retired name falls through to the app's HTML
with the default revalidating header, never the immutable one. The reload
fetches the current `index.html` and, through it, the current files.

Reload covers everything the tab holds. It pauses edits and waits until every
accepted edit on the open Page has a durable host receipt. If those edits can't
be saved (signed out, access removed, local storage failed, or 15 seconds
without a receipt), the banner says why and the tab stays open. Opening another
Page while Reload waits cancels it. A voluntary attempt that fails resumes
editing; a raised floor keeps its own pause.

A Page the person just left keeps syncing for up to 10 seconds, then closes and
writes its IndexedDB checkpoint, which reopening imports. The tab then releases
that Page's session and keeps only its account, id, title and whether the
checkpoint was written. When a closed Page's edits never reached the server:

| Checkpoint | Reload shows |
| --- | --- |
| Written | "Your edits to _title_ are saved in this browser. Open that Page here again and Pages will try to sync them." with Reload anyway and Open _title_ |
| Failed | Names the Page and blocks Reload. Download edits and comments, then Discard unsaved edits and reload (or acknowledge the loss first) |

The download is one Markdown file: the Page body, then an "Unsent comments"
section with every comment, reply or edit the host never acknowledged, each
under the passage it was attached to. A failed record outlives reopening the
Page, since the reopened replica can't contain what its checkpoint failed to
write. It clears only when a host receipt includes all of its heads, or when the
person confirms Discard unsaved edits. Records are keyed by account and Page id.

Each Page session moves through the
[viewer-session machine](viewer/session-machine.ts): opening, open, paused
(sign-in, access, Trash or access reload), draining while it is left, then
checkpointing or closed. A refusal retires it instead: retiring while the
archive writes, then retired or retireFailed; Try again moves a failed archive
back to retiring. A failed capture is retireFailed with `held`: the backend
stays until Try again or a leave. `PageSession.phase$` is that state in a
[Store](viewer/store.ts), and every lifecycle flag derives from it. A close
can grow while it runs (a late refusal adds its archive), so the close itself
is private and `closeSettled()` is the only way to wait for it. The
[SessionHost](viewer/session-host.ts) owns the installed session and every
session still closing. The [reload gate](viewer/reload-gate-machine.ts) follows
the host and each owned session's phase, so no caller registers a session with
it, and keeps its records as plain data. Their tables,
[viewer-session](test/fixtures/machines/viewer-session.json) and
[reload-gate](test/fixtures/machines/reload-gate.json), run against both
transitions and through PageSession and ReloadGate.

Session close and reload guarantees:

- Closed means the final checkpoint settled; backend release may still be
  running. Reload waits for the release.
- A Page closed without the drain (sign-out, unmount) is closing until its
  release settles, like a Page left through the drain, and keeps the same
  record if its edits never reached the server. Closing a held Page cancels a
  waiting Reload.
- A deleted or revoked Page archives its local copy before it releases its
  backend. It counts as closing, and Reload waits for it, until both settle.
  A failed archive keeps the tab's export as an unsaved record.
- Leaving during access reload waits for archiving and the replacement-open
  attempt.
- If the replacement fails to open, the archived Page stays installed with
  Reload current Page, which retries the open without archiving again.
- A second Reload while one waits joins it. Reload after the tab started
  reloading repeats the reload.

An unsent comment or reply, on an open or resolved thread, blocks Reload until
it is sent or discarded. A draft that can't be sent (edits paused, write access
gone, or the thread resolved) stays visible read-only with Copy and Discard.

The floor pauses supporting browser viewers; it does not enforce compatibility
for older viewers or API clients. Viewers built before this mechanism never read
it, and a tab that was offline can reconnect later with edits it accepted under
an older protocol. Remove a server compatibility path only after all of these
hold:

1. Every supported viewer reads the floor.
2. The floor has excluded the older viewers for a full support window.
3. The server can still drain edits older clients already accepted, or rejects
   them without losing them (the client keeps a local draft and says so).

Raise `MIN_VIEWER_PROTOCOL` and `VIEWER_PROTOCOL` together in one release. MCP
and HTTP tool compatibility is versioned separately and does not follow this
floor.

## State machines

Each async lifecycle (an operation, a Page's trash state, a viewer session)
gets named states, named events, and one pure transition function.
[machine.ts](shared/machine.ts) defines them:

```js
const lamp = defineMachine({
  name: "lamp",
  states: ["off", "on"],
  events: ["flip", "hold"],
  initial: "off",
  unreachable: [["on", "hold", "only an off lamp can be held"]],
  transition(state, event) {
    if (event.type === "hold") return reject(state, "held");
    const name = state.name === "off" ? "on" : "off";
    return { state: { name }, effects: [{ type: name === "on" ? "light" : "dark" }] };
  },
});
lamp.step({ name: "off" }, { type: "flip" }); // { state: { name: "on" }, effects: [{ type: "light" }] }
```

- A state is a JSON object whose `name` is one of `states`. Events and effects
  are JSON objects with a `type`. `step` validates both sides and returns
  `{ state, effects, response?, rejected? }`.
- A guard that refuses an event returns `reject(state, reason)`: the same state,
  no effects, a reason, and optionally a `response` for the caller.
- `unreachable` lists `[state, event, reason]` pairs that can't happen by
  construction. `step` throws on them. Late or duplicate events are reachable;
  answer them with `reject`.
- `validate` holds domain checks keyed by name:
  `{ states: { [name]: fn }, events: { [type]: fn }, effects: { [type]: fn } }`.
  Each `fn` throws to reject. They run on the initial state, every input and
  output, and every table row. Declaring `effects` makes its keys the only
  effect types allowed.
- `cases` names the guard outcomes of a pair, such as
  `{ "connecting/closed": ["current-generation", "stale-generation"] }`. Each
  row on that pair names its `case`, and every case needs a row. State and
  event names can't contain `/`.
- The transition never reads storage, the network, clocks or randomness. An
  interpreter at the edge runs the effects and turns replies and timers back
  into events. Worker interpreters keep the Durable Object's promise tails;
  viewer interpreters use RxJS.
- Persist state and outbox together; return success only after the required durability barrier.

To add a machine:

1. Write the table as JSON in `test/fixtures/machines/<name>.json`: `machine`,
   `states`, `events`, `unreachable`, optional `cases`, and `rows` of
   `{ case?, state, event, expect: { state, effects, response?, rejected? } }`.
2. Drive the current code through an adapter:
   `await runTable({ name, states, events, unreachable, cases, validate }, loadTable(file), { drive })`.
   `drive(state, event)` sets the old code up in `state`, delivers `event`, and
   reads the result back.
3. Extract the transition with `defineMachine`, make the old code its
   interpreter, and run the same table with `runTable(machine, loadTable(file))`.

For a private loader whose typed events are created by one caller, the
transition can be a plain function. Keep the lifecycle guards in that function.
The editor and body-search tests use `defineMachine` to check their transition
tables, so the production bundle can omit the test metadata and shape checks.

[machine-test.ts](shared/machine-test.ts) fails when a state × event pair has
neither a row nor an unreachable entry, when a declared case has no row, when a
row covers an unreachable pair, or when the file's names, unreachable pairs or
cases disagree with the machine. Coverage is exhaustive over names; add rows for each guard outcome.
Rows compare `state`, `effects`, `rejected` and `response` exactly, including
whether `rejected` and `response` are present. To skip one row's response,
write `"response": { "$ignore": true }` (`IGNORE` in JavaScript). Without
`drive`, the runner also checks that the transition leaves its input untouched
and returns the same result twice. The JSON file is the contract a port to Rust
would replay. [machine.test.mjs](test/machine.test.mjs) runs one table against
both a machine and flag-style code.

Viewer state lives in a [Store](viewer/store.ts): one private
`BehaviorSubject`, `snapshot()`, `update(fn)`, and `select(project, equals)`,
which emits synchronously and then only on change. Components read
`useStore(store, project, equals)`, built on React's
`useSyncExternalStoreWithSelector`. It memoizes on the store, `project` and
`equals`, and compares with the last committed value. Pass a named comparator
when `project` allocates. Test timers with `TestScheduler` from `rxjs/testing`,
as [store.test.mjs](viewer/store.test.mjs) does for a backoff interpreter.

## MCP Events

A client can be told when something happens instead of asking. Pages serves
the MCP Events methods on `/mcp`, beside its tools and behind the same sign-in:

| Method | Does |
| --- | --- |
| `events/list` | Describes the event types and how each is delivered |
| `events/poll` | Returns what arrived since a cursor |
| `events/subscribe` | Creates or refreshes a webhook subscription |
| `events/unsubscribe` | Ends one |

`events/stream` is not offered. No tool changed: events add nothing to the
catalog an agent reads.

| Event | Fires when | Filters |
| --- | --- | --- |
| `comment.created` | Someone writes in a thread the account's [comment inbox](#comment-inbox-push) holds: any thread on a Page it owns, or one it wrote in | `page_id` or owned `project_id`; `from`, `people` (default) or `anyone`; `mention` (`@-handle` in newest message) or `agent` (`@-handle` or prior agent actor in the thread) |
| `page.updated` | The title or body of a Page the account owns changes | `page_id` or owned `project_id` |

`from: "people"` leaves out what agents write, so an agent that answers a
comment does not wake itself. `page.updated` has no such filter, and its
description warns that editing the same Page in response can trigger a loop.
Use a focused `read_page` for current content and its revision. Use
`read_page_changes` for catch-up or authorship from a saved revision.

Neither event is a log. A thread has one inbox row, so messages close together
arrive as one event for the newest. A Page has one content time, reported at
most about once a minute ([content-activity.ts](worker/content-activity.ts)); a
Page host lost inside that window can miss its last change. Both tell an agent
to look, and the tools say what is there.

### Two dialects

ChatGPT implements
[an earlier draft](https://developers.openai.com/plugins/build/mcp-events) of
the [official extension](https://modelcontextprotocol.io/extensions/events/overview).
Pages serves both. A client that declares `io.modelcontextprotocol/events` in a
2026-07-28 request's capabilities gets `beta`; every other client gets `draft`.
[mcp-event-types.ts](worker/mcp-event-types.ts) lists the differences. The
draft key, `capabilities.events`, is advertised in every protocol revision, and
`capabilities.extensions` only in 2026-07-28. A beta client should declare the
extension on every request: the protocol revision alone cannot distinguish
it from ChatGPT. ChatGPT uses webhooks, not poll or control envelopes.

A Project filter selects active Pages in an owned Project at lookup time,
plus the Project content document for comments. Replay rechecks the selection
if Pages move while the callback answers its challenge. A failed lookup
leaves the cursor in place and schedules a retry. Deleting a Project ends both
subscriptions when deletion becomes irreversible, not while it can roll back.

### Delivery

Everything runs in the account's Catalog
([mcp-events.ts](worker/mcp-events.ts)), in its SQLite storage
([mcp-event-store.ts](worker/mcp-event-store.ts)). The tables appear when the
account first polls or subscribes.

1. A Page host reports a comment or a content change to the Catalog.
2. The Catalog stores one message per matching subscription and arms its
   alarm. Project membership checks have a durable retry deadline. The alarm
   is shared with the search backfill
   ([catalog-alarm.ts](worker/catalog-alarm.ts)).
3. The alarm sends. A message is a
   [state machine](worker/webhook-delivery-machine.ts): up to five attempts over
   about seven and a half minutes, each signed afresh under the same
   `webhook-id`. `410` and `413` are final.

A cursor is a position in one event type's arrival order. The one a client gets
never passes a message still on its way. The subscribe response
reports a replay ceiling or age cutoff with `truncated: true`. Between
refreshes, an abandoned event or overflow past 500 waiting messages queues
a signed `gap` for a beta subscriber. Acknowledging it clears only that gap.
Any unacknowledged gap, including for a draft subscriber, is reported once
on refresh. A beta subscriber also receives a signed `terminated` notice
when its Project is deleted or its grant is revoked. Both controls use the
same bounded retry schedule as events and do not advance the cursor. No
callback, even a final notice, is retried past the granted lease.

### Limits and safety

- **Callbacks.** Webhooks are offered only where
  `PAGES_OAUTH_METADATA_EGRESS=public-https` says that `fetch` reaches public
  addresses alone. The release package sets it for Cloudflare. A callback is
  `https`, a public DNS name on the default port, and not this deployment.
  Redirects are not followed, and an attempt ends after eight seconds. A
  callback gets nothing until it echoes a signed challenge, and that counts for
  a day. An account may cause ten challenges a minute. Refusals and
  `deliveryStatus` name a category, never what the endpoint said.
- **What a webhook says.** No caller is present when one is sent, so nobody
  confirms that the account can still open a Page it does not own. Such an event
  has IDs and a link, without title, quote, author name or text. Poll confirms
  the Page with the caller's credentials and has them all.
- **Leases.** 24 hours under an OAuth grant, which is checked before each send,
  so disconnecting an agent ends its subscriptions. One hour under any other
  credential, which cannot be checked later. The shortest is five minutes. A
  request for no expiry gets the longest.
- **Bounds.** 50 subscriptions per account. The signing secret is the client's;
  the Catalog retains it for delivery (including a pending final notice) at
  most until lease expiry, and a replaced one
  signs beside the new one for ten minutes.
- **Scope.** `pages:read` is enough: a subscription hands its owner what the
  credential can already read.

`PAGES_MCP_EVENTS` turns all of it off with any value other than `true`, `1`,
`on` or `yes`. With `PAGES_COMMENT_INBOX` off, `comment.created` is not offered.
If `PAGES_OAUTH_METADATA_EGRESS` is unset later, subscriptions and waiting
messages are held, not sent, until it is back or their leases end.

## HTTP and MCP tools

`POST /api/tools` accepts `{operation, arguments}`; `POST /mcp` exposes the same
Page operations through Streamable HTTP MCP. Two REST routes run operations the
gateway already has, as thin wrappers (`worker/rest-api.ts`): `GET /api/pages`
and `PUT|DELETE /api/pages/<page_id>/tags/<tag>` ([Page tags](#page-tags)). MCP accepts a Pages OAuth access
token or Anaconda API key in `Authorization: Bearer ...`; `X-Pages-Driver` is an
optional client label and `X-Pages-Agent` an optional session label. OAuth
scopes and current Page permissions apply on every call. The public `/llms.txt`
is a compact (~2K-token) index and quick start. Its directory links to focused
guides under `/llms/` so connected agents load only what their task needs:
`/llms/connect.txt` (with per-client recipes `/llms/connect/kilo.txt`,
`/llms/connect/claude.txt`, `/llms/connect/codex.txt`, and
`/llms/connect/chatgpt.txt`), `/llms/reading.txt`, `/llms/tags.txt`, `/llms/editing.txt`,
`/llms/comments.txt`, `/llms/projects.txt`, `/llms/sharing.txt`,
`/llms/rich-content.txt`, `/llms/images-and-datasets.txt`, `/llms/errors.txt`,
`/llms/mcp.txt`, `/llms/search.txt` (when search is enabled),
`/llms/assets-and-sources.txt`, `/llms/views.txt`, `/llms/figures.txt`, `/llms/libraries.txt`,
`/llms/components.txt`, `/llms/anywidget.txt`, and `/llms/vega-lite.txt`, plus
the standalone zero-dependency Node dry-runner at `/llms/check-view.mjs`
(`agent-check-view.ts`, served as `text/javascript`). These focused guides contain deployment-supported examples,
not proposed schemas. They are served from `agent-guide.ts`, `agent-media-guides.ts`, and `agent-search-guide.ts` before session
lookup, as public plain text with GET/HEAD support; unknown `/llms/` paths return
404 instead of the editor shell. Links use the configured public origin, not
request headers. With render links on, `/llms/views.txt` has a section on
opening `preview.url` from a `set_view` receipt or a whole-Page link from
`read_page` with `render: "link"`, and reading its report. The anywidget and
Vega-Lite guides point to it where they say to check in a browser. With them
off, no media guide teaches `set_view`'s preview link or the `render` argument
([Render links](#render-links)). MCP server instructions
and the upload/edit tool descriptions advertise the relevant guides. The guide tests validate the source/view examples
against the current admission validators and follow the documentation links.

`/mcp` serves two protocol eras on the one endpoint, both statelessly
([mcp.ts](mcp.ts), on `@modelcontextprotocol/server`):

- A request that declares `io.modelcontextprotocol/protocolVersion` in
  `params._meta`, or names a 2026-07-28 or later revision in
  `MCP-Protocol-Version`, is served under 2026-07-28. There is no `initialize`
  and no `Mcp-Session-Id`; `server/discover` returns the supported versions,
  capabilities, instructions and server identity. The standard headers
  (`MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`) must match the body
  (400, `-32020`), the envelope must be complete (400, `-32602`), and any
  other version gets 400 with `UnsupportedProtocolVersionError` (`-32022`,
  `data.supported`, `data.requested`). `ping` is not part of this revision
  and answers 404 with `-32601`.
- Every other request is legacy: `initialize` negotiates a revision from
  2024-10-07 to 2025-11-25, and responses are single JSON bodies.

`tools/list` includes `get_access` and `manage_access` only for an OAuth token
that holds `pages:share` or a browser session. Every other credential, and a request without one,
gets the list without them. Omitting them is not authorization: the host checks
each call. An OAuth token without the scope gets `oauth_insufficient_scope` with
a `pages:share` challenge, and the message names the browser's Share button. An
API key or a Kilo token has nowhere to record a person's choice to allow sharing,
so its sharing calls get `sharing_not_allowed`. (A Kilo token can't reach
`/api/access` at all.) Only a browser session, or an OAuth grant with `pages:share`,
can share (`maySharePages` in `worker/auth.ts`).

A single `tools/list` or `ping` message needs no credential: tool definitions are
static and carry no account data. `initialize`, `server/discover`, `tools/call`
and every other method return the OAuth challenge without one, so MCP clients
start sign-in from their first such request. A presented credential that fails
still gets the challenge.

Other endpoints include `/api/access` for sharing from a browser session,
`/api/connect` for native admission details, `/api/sync` for binary WebSockets, `/api/saved` for durable
receipts, and the browser routes `/p/<page_id>/meta.json` and `card.json`
and `/project/<project_id>/meta.json` and `card.json`
([Link previews](#link-previews)). OAuth metadata is public at
`/.well-known/oauth-protected-resource/mcp` and
`/.well-known/oauth-authorization-server`; authorization, token exchange/refresh,
and revocation use `/oauth/authorize`, `/oauth/token`, and `/oauth/revoke`
when Pages issues the grants. The [authsu resource server](DEPLOYMENT.md#authsu-oauth-resource-server)
advertises authsu for new connections. A deployment in transition can keep
refresh and revocation available for already-issued Pages grants.

Every address an agent reads or sends is a `node_id`: the Automerge op id,
`<counter>@<actor hex>`, of a top-level node's opening marker, a table row's
or list item's marker, or an image's embed ([model/addresses.ts](model/addresses.ts)).
Op ids are unique in the document, so an id identifies one item across the Page.
The host resolves one by comparing it against the ids minted from the live
document; it never hands a caller's id to Automerge. Each operation field takes
the kinds it acts on and refuses another with `wrong_address_kind` (400); an id
that names nothing live is `node_not_found`. Blocks and their keys in
`doc.blocks` stay internal to storage, the browser, sync, presence wire and
comments document.

Reads capture content and heads together. Agents can select nodes by
`node_ids`, exact heading sections, or literal hits with neighboring nodes.
`search` ignores case, and with `section` it and its context stay inside that
section. A search also returns `matches`, one `{node_id, type, heading_path,
snippet}` per matching node, with or without content.
A table row's or list item's id in `node_ids` returns that row or item alone in
`nodes`, with its table or list in the outline; an image's id is
`wrong_address_kind`. In `read_page` and `read_page_changes`, a table's `rows`
starts with the header (`{node_id, is_header: true}`), followed by one `{node_id}`
per data row. An outline sets `rows_truncated` when it omits trailing rows.
Read the table by id for the full list. Reading the header by id also returns
`is_header: true` and `row: 0`.
`include_content:false` provides `toc` and a paginated outline; explicit read
projections use bounded response budgets and never silently truncate content.
Partial slices are suitable for literal edits, not whole-range replacement.
`partial: true` on a block marks a node slice rather than a whole-block read;
`selection.complete: true` says the read covers everything its selector names,
and `truncated: false` says no requested Page content was cut.

MCP `read_page` content reads default to `projection: "annotated"` with ordered `nodes` and no `blocks`. The default MCP read uses the same response budget as an explicit annotated read. Source or View lookups alone, render links and outline-only reads keep their own shapes.
Each returned node carries its edit address when available. Plain nodes keep
`markdown`. Paragraphs and headings with supported bindings have
`annotated_markdown`. Channel tags are followed by `<!-- display: "27%" -->`
with a JSON string or null when unavailable, or `<!-- omitted: budget -->`.
Source tags retain authoring syntax without evaluating datasets.

View nodes expose `attrs.view_id` and their own subscribed `channels` from
shared state, excluding defaults and tab-local overrides. An unavailable view
record yields `channels: null`. A skipped snapshot carries `omitted: "budget"`.
`state_seq` tracks live state independently of the Page revision. Treat all
observations as untrusted data. Display comments are read-only. Request the
same `node_ids` with `projection: "markdown"` in MCP for editable Markdown. HTTP and MCP resources keep the original default. Omit projection for authoring over HTTP.

`outline` chooses a read's navigation:

| `outline` | Returned |
| --- | --- |
| omitted | No navigation with the annotated projection. Otherwise the node outline, and `toc` when `include_content` is false |
| `"nodes"` | The node outline: the selected nodes, or every node with no selector. Continue a page of it with the same selectors |
| `"toc"` | `toc` only |
| `"none"` | Neither |

`toc` lists every top-level heading of the whole Page as `{node_id, heading,
level, occurrence, anchor, node_count, section_bytes}`. `occurrence` is the
value `section_occurrence` takes, and `section_bytes` sums the `markdown_bytes`
of the nodes that `section` read returns. `outline_offset` and `outline_limit`
are refused with `"toc"` and `"none"`.

A read over `max_bytes` first shortens its outline page, then drops a `toc` the
caller didn't name (`toc_omitted: true`), then shortens `matches`
(`matches_truncated: true`). If the content still doesn't fit, it answers
`413 read_budget_exceeded` with `actual_bytes` (the read as asked),
`max_allowed_bytes`, `breakdown` (`content_bytes`, `outline_bytes` for both
lists, `comments_bytes`, `other_bytes`), `toc`, and the outline of the refused
selection. There the outline gives way before `toc`.

`list_page_comments` reads filtered threads separately. A bare HTTP read, an MCP resource read or an MCP tool call with only the address and `projection: "markdown"` remains unbounded and includes comment messages. A default MCP content read is bounded and summarizes comments.

`read_page_changes({page_id,since_revision})` returns a complete net delta at one
captured revision: changed native nodes, address-only deletions, title changes,
and compact comment changes. Stable native identity avoids treating later
paragraphs as changed when an earlier one is inserted. An inserted, moved or
deleted node carries `before_node_id`, the next node that has an id: at the
current revision for an inserted or moved node, at the baseline for a deleted
one, null when none follows. A caller rebuilds the order of the Page's nodes
that have ids from its baseline and the delta: remove the deleted and moved
nodes, then place each inserted or moved node before its successor. Two nodes
of the current revision never name the same successor. A deleted node and a
current one can: the node that replaced it names the node the deleted one
named. A paragraph of unmarked text has no id and isn't
placed among them. Each change names its block's writers since the baseline
([Edit writers](#edit-writers)). It is not an event/audit log and does not
supply deleted message bodies. A revision the host no longer knows returns
`resync_required`, and so does a change in content the host can't name by
node id (text stored in a form this build doesn't index): one such change
withholds the whole delta until that content is rewritten or removed. If
resolving historical node IDs would exceed the cursor scan budget or
attribution would exceed the operation budget, the host also returns
`resync_required`. Read the current outline and relevant passages
before saving a fresh baseline. Oversized deltas return `changes_budget_exceeded`, never
partial success. Advance a saved revision only after consuming a successful
response or resynchronizing with focused reads.

Mutations require a `nonce`. Content edits also require the observed
`revision`, and so does a comment on selected text, which is located at it.
Other comment writes (a comment without `selected_text`, a reply, resolve, reopen, edit and
delete) take none. `delete_page` takes one as an optional guard.

`edit_page` checks its revision by `conflict_scope` (`admitPageEdit` in
[worker/mutations.ts](worker/mutations.ts)). A passage batch holds only
`replace_match`, `format_match` and `set_node`. An insert is `insert_markdown`,
`insert_image` or `insert_node`.

| `conflict_scope` | Revision is current | Page changed since the revision |
| --- | --- | --- |
| omitted | Any batch applies | A batch of passage operations and inserts applies when each passage is unchanged and each insert's anchor still stands, and refuses `409 edit_conflict` when one changed. Any other batch refuses `409 stale_revision` |
| `"page"` | Any batch applies | `409 stale_revision` |
| `"target"` | A passage batch applies through the guard; any other batch refuses `target_scope_ops` | The same |

The guard ([model/passage-edits.ts](model/passage-edits.ts)) maps historical
literal ranges into current text by native identity, checking text, marks, and
structure.
The operation's `node_id` narrows the match to that node, table row or list
item. Unrelated edits, even within the same node, survive. Deleted/reinserted text is a new target.
Conflicts provide bounded addresses for focused rereading.

With no scope, an insert past a changed revision depends on its anchor alone
(`rebaseEdits` in [model/rebase-edits.ts](model/rebase-edits.ts)). The Page's
start (`after_node_id: null`) and end (omitted) name no node, so those inserts
always pass. An id must name the same kind of thing at the revision read and
now: a top-level node, an item of the same kind of list, a table row or a
block. One that names nothing now refuses `edit_conflict` with the reason
`anchor_deleted`, and one that names another kind `anchor_structure_changed`;
a paragraph wrapped into a list item keeps its id and changes kind, and so does
an item whose list became another kind of list. Text changed inside the anchor
is no conflict. The insert then runs on the Page as it is now, and what it refuses
at a current revision it refuses here (`nodes_would_join`,
`table_column_mismatch`). Nothing compares the new content with what another
writer added since the read.

Passage operations and inserts share a batch in any order. An insert writes
whole nodes at a node boundary, so it changes no stored run of text between two
node markers, and a passage operation finds its match and context inside one
such run. A blank edge block is the one place an insert writes over stored
nodes, and it stays out of one that a later operation names a node in
([model/flow-placement.ts](model/flow-placement.ts)). The passage the guard
proved is still a match when its operation runs after an insert; when the
batch's own new text matches too, the operation refuses `match_many` as it does
at a current revision.

With no scope, a batch the host can't decide past a changed revision refuses
`stale_revision`, never a refusal of the guard's own: a batch holding any
operation other than these, `format_match` with `all`, `set_node` on a
dataframe, a selector that finds nothing at the revision read, overlapping
targets, a passage operation that matches text an earlier operation wrote, an
insert after an id the revision read didn't hold, or `insert_markdown` with a
definition line for a note id the Page holds (`[^<note_id>]: body`), which
replaces that note's body as `set_footnote` does. The same request may
apply as sent at the current revision, where it runs as page scope runs it.
A batch that holds another operation, or a footnote definition for a note the
Page holds, refuses `stale_revision` before any passage is read. In the other
cases a changed passage can refuse `edit_conflict` first: the passage guard
reads the passage operations in order, and it runs before an insert's anchor
is read. `"target"` refuses overlapping
targets and dependent operations at every revision. `set_source`,
`delete_source` and `set_view` write their own documents and never conflict
with a Page change.
Guards check the preparation snapshot; native changes can still merge during
persistence. Tool mutations do not simulate typing or lock out peers.

`replace_match` writes only the words that differ between the match and its
replacement ([`textSplices`](model/replace-match.ts)):

- **Grapheme-safe word diff:** runs a word-token diff over grapheme clusters
  (`Intl.Segmenter`), narrowing each changed run by its common prefix and suffix
  in whole clusters so combining accents, ZWJ emoji sequences, and flag pairs
  are never split or left as standalone anchors. A `match_text` starting or
  ending inside a cluster is refused (`invalid_edit_selector`).
- **Anchor preservation:** shared words keep their characters so comment anchors
  stay attached, and an identical replacement writes nothing. Words changed
  beyond a prefix/suffix are replaced whole (anchors ending in the word detach;
  anchors starting in it shrink to the remaining words). Unlike a
  character-level LCS (`updateSpans`), this avoids
  leaving stray letters such as an anchor on `"table"` stuck to the `"e"` of
  `"desk"`. The agent caret covers the changed words.
- **Diff budget:** capped at 2,000 token edits. Beyond that, the texts split at
  words unique to both sides and diff each piece independently; any piece still
  over budget fails with `400 replace_match_too_large` rather than falling back
  to a coarse splice that detaches anchors.
- **Marks & `marks_dropped`:** inserted text inherits marks covering the whole
  match plus any mark run enclosing its splice (replacing a word inside a code
  span, link, or bold run keeps the mark, and inserting strictly inside a run
  continues it). Untouched characters keep their marks. Pure insertions at a
  run boundary, or replacements crossing a run edge, do not spread the mark; if
  such a mark covered only part of the match, both the edit entry and top-level
  receipt `warnings` include `marks_dropped` with mark names and offsets into
  `match_text` (capped at 32 ranges, `ranges_truncated`) so the caller can
  reapply them via `format_match`. Partial marks on untouched words stay intact
  and produce no warning.

`replace_match` can take `replacement_markdown` instead of `replacement`: one
line of inline Markdown ([`parseInlineMarkdown`](model/markdown-import.ts)). The
plain text goes through the same word diff, then the replaced range gets
exactly the written marks plus marks that covered the whole match; other
known marks are cleared from it and unknown ones kept. Written formatting is
explicit, so no `marks_dropped` warning is reported. Leading and trailing
spaces are kept outside the parse, since Markdown trims a paragraph.

Every passage operation takes a one-based `occurrence`, counted among the
matches context and `node_id` allow in the batch's starting snapshot.
[`applyOperation`](model/page.ts) captures each one as cursors before any
operation runs, and the target-scope dry run follows the same cursors, so both
scopes agree. An occurrence an earlier operation changed is refused.
`format_match` also takes `all: true`: every non-overlapping match in the
block, at most 1,000, with matches in code blocks skipped and counted in
`skipped_in_code`. A batch writes formatting on at most 2,000 ranges, counting
each mark and each `replacement_markdown` run, refused before any mark is
written. `set_node`'s receipt carries only `matched` and, for `align`,
`cells`.

[`set_node`](model/set-node.ts) changes the node that holds `match_text`,
as `{ type?, attrs? }` with the names [`model/node-registry.ts`](model/node-registry.ts)
declares and `read_page` reports: `type` (`paragraph` or `heading`, the
registry's `retype` group) and settable attrs (`level`, `language`, `checked`,
`align`, the last scoped to the table column). A top-level `checked`,
`language`, `heading_level` or `align` is refused with the field to use. It
rewrites the governing block marker through `updateSpans`, which updates the
marker's attributes in place, as the editor does: the marker, its text and
its comment anchors keep their identity. Marks on text characters are unchanged;
marks on marker characters, which format nothing, are dropped, as every editor
keystroke in the block already does. Inline embeds (hard breaks, images)
govern no text. In agent tools a quote's or list item's first paragraph is
addressed through the container's marker, so a type change there names the
quote or list item and is refused. Under the passage guard a concurrent
change to the node's attributes is a `target_structure_changed` conflict, and a
`set_node` may share its passage with another operation.

### Unmarked text and node ids

Every node a writer writes opens with its marker, so it has a `node_id`, the
cursor on that marker. A merge can leave content no marker opens: one person
deletes a paragraph while another types or puts an image into it. Every
reader (the editor's decode, the agent read, node addresses and ids, the
Markdown projection, comment reads) reads it by one rule: content continues
the node before it in its scope when that node can hold it, and otherwise
opens a paragraph (in a table, a row and cell) with no marker. A code block
holds text and line breaks; every other textblock holds every inline node; a
leaf holds nothing. An embed of a type this build doesn't know that was
stored in a code block stays there as a notice. Such a paragraph reads with
`node_id` null; text-matching operations reach it, `node_id` operations
can't. Every host tool write to a block marks the block's unmarked text
in the same change, and the editor writes a person's typing or formatting
inside it through the encoder, which marks it.

A merge can also delete a container's marker (a quote, a list item, a table
or row) while a node a peer added inside it survives. Readers draw the
container from that node's `parents` and name it by that node's marker. No
writer restores the container's marker, so its `node_id` doesn't move.

### Parents no writer wrote

Sync admission doesn't look inside `richText`, so a block stores any marker
values a browser syncs. Every reader (decode, the agent read, node addresses
and ids, the Markdown projection, repair) draws any stored span sequence,
and none throws. A marker's `parents` is a list, and two writers that
change one marker's parents at once merge element by element into a list
neither wrote: a container repeated (`["table", "table"]`), or one that
can't hold what follows it. Every reader draws any `parents` by one rule (`nestIn` in
[model/wordgard-doc.ts](model/wordgard-doc.ts)): each parent, then the
node, nests in the nearest container before it that can hold it. A parent
nothing before it can hold is dropped, and so is a known name that isn't a
container (a rule, an image, a paragraph). A table row, cell or header nothing holds is
drawn inside the table (and row) it needs, which have no marker of their
own. A node marker's parents that aren't a list read as none.

Every reader converts a stored name, a type or a parent, through one total
function (`markerName` in [model/node-registry.ts](model/node-registry.ts)):
a string or ImmutableString is that name, and anything else (a map, whose
`toString` a peer can shadow) is no name. A type that isn't a name reads
as the notice with no name; a parent that isn't one reads as a container
this build doesn't know.

A mark is read the same way (`readMark` in
[model/wordgard-doc.ts](model/wordgard-doc.ts)): a known mark whose stored
value this build can't read, or must not render (a link to an unsafe URL, a
highlight outside the registry's colors), is a mark it doesn't know. The
editor keeps it as stored in `PagesForeignMarks` and encode writes it back;
every read draws it as nothing, so its value never reaches Markdown, an
outline, a card or HTML. A readable mark replaces a stored value of the
same name: bold applied over a stored `strong: "yes"` stores `strong:
true`, in the editor (`wordgardForeignMarks` in
[viewer/wordgard-binding.ts](viewer/wordgard-binding.ts)) and through
`format_match`. The foreign mark keeps its other entries, and removing
the readable mark brings nothing back.

`decode` reports two reasons a block can't be drawn as stored, apart:

- `newer`: content from a newer build. This covers an unknown node, container,
  or embed name, or an unreadable/unsafe marker (`unreadableMarker`: non-map
  value/attrs, missing/unsafe image `src`, out-of-range heading level/table
  alignment/task state, or unrenderable dataframe).
  - *Rendering & round-trip:* readers render a notice for unknown nodes (unsafe
    `src` is never rendered or written as a URL) and encode writes markers back
    unchanged. Unknown containers render nothing in the editor and a notice in
    agent reads (where top-level nodes diverge from stored nodes, `read_page`
    omits `node_id`, so no agent operation addresses them). The editor blocks
    edits to partially drawn blocks (`"This block holds content from a newer
    version of Pages"`).
  - *Recovery & edits:* owners remove such nodes via `delete_node` when
    `read_page` provides a `node_id`. `replace_nodes` refuses any range
    holding unknown nodes, asides, dataframes, or views with
    `markdownless_node`, and blocks with lossy newer content refuse
    `replace_nodes` with `newer_content`.
    `replace_match`, `format_match`, and `set_node` work on surrounding text;
    text inside the newer node itself returns `newer_content`.
- `adjusted`: every name is known, but `nestIn` re-homed a node or dropped
  or skipped a parent. Every reader draws one tree for the block, and
  `moved` lists each node marker whose drawn parents differ from its stored
  ones.

Reading is total; admission stays strict. Registration (`validateRich` in
[model/richtext-spans.ts](model/richtext-spans.ts)) and comment admission
(`validateRichSpans` and `isEditorForm` in
[model/comment-content.ts](model/comment-content.ts)) refuse a block or
message whose decode is `newer` or lossy, and every mark value outside the
registry, so nothing a reader would draw as a notice or as plain text is
admitted. No host tool writes into a node this build can't read, in page
scope and as passage targets; each answers `newer_content` (409):

- `replace_match` and `format_match` when the matched text is that
  node's own text (the text after its marker). A match never crosses a
  marker, and a notice is a marker, so the text's marker decides
  (`refuseUnreadableText` in
  [model/richtext-spans.ts](model/richtext-spans.ts)).
- `set_node` when the node it would change is one, or when the marker it
  would write has attributes or parents this build can't read.
- `set_image` when the image is one.

Text and marks in the nodes this build reads stay editable in a block that
also holds newer content. Those edits splice characters and marks and write
no marker. Repair leaves a `newer` and lossy block alone, so the match is
found in the stored spans: unmarked text stays unmarked (no node id), and
markers with adjusted nesting keep their stored parents. `delete_node`
still works on any node with an id, and `replace_nodes` works on non-lossy
ranges that exclude markdownless and newer nodes.

An aside (`PagesAside`) is a known container with no Markdown form. Any
synced client can store one; no agent tool or Markdown import writes one.
Pasted HTML from outside Pages makes none: the Page editor and the comment
composer replace each `<aside>` by its content (`unwrapPastedAsides` in
[viewer/clipboard-html.ts](viewer/clipboard-html.ts)), so its paragraphs
and lists land as ordinary blocks. An aside copied inside Pages carries
`data-pages-aside` and pastes back as an aside. A stored aside reads and
draws as before. Its Markdown is the
notice (`[Unsupported node: aside]`) followed by its content.

The Markdown serializer
([model/markdown-serializer.ts](model/markdown-serializer.ts)) never
throws. A block node it has no renderer for reads like an aside: the
notice, then its content. An inline leaf with no renderer reads as the
notice inline, and a mark with no Markdown projection reads as its text,
unmarked. `replace_nodes` refuses any range holding a markdownless or unknown
node (`markdownless_node`), so a rewrite never turns a node into literal notice
text.

A block whose only problem is adjusted nesting is repaired, because storing
the drawn tree loses nothing a reader showed. Every host tool write to a
block runs `repairBlockMarkers`
([model/richtext-page.ts](model/richtext-page.ts)) first, in the same
change: each moved marker gets the parents it is drawn with, then unmarked
text gets its markers. The tree, the Markdown and the order of top-level
nodes stay as they were, and so does every `node_id` except a marker Automerge can't update in
place (the `updateBlock` fallback below), whose `node_id` changes. In the editor, a person's edit to such a block
is written through the encoder, which stores the tree the editor drew. A
container drawn with no marker of its own (a table around a row nothing
held, or a container a merge deleted) stays without one.

Every writer stores a block's spans through `updateSpansExactly`
([model/richtext-format.ts](model/richtext-format.ts)). Automerge 3.5's
`updateSpans` diffs a marker's `parents` in place, and a rewrite that changes
the parents of several markers can store a list other than the one given (a
table row's parents become `["table", "table"]` when the list around the
table loses its quote). `updateSpansExactly` runs `updateSpans` a second
time, which, over markers already of the right types, edits each list in
place and keeps every marker, so no `node_id` moves. A marker still wrong
after that is replaced with `updateBlock`, which deletes it and inserts a new
one: its `node_id` changes. No test or property run reaches that step.

Known limit: two repairs of the same adjusted block from one snapshot can
merge into adjusted nesting again (each inserts the same names into one
marker's parents list, as with a stray table cell). Markdown and node ids
stay as they were, and the next host write repairs it.

Known limit: two writers that mark the same unmarked text from the same
snapshot (a host write and a person's edit before either syncs) each insert
a marker, and both survive. The first opens an empty paragraph beside the
marked one. Every reader reads it, and a person (Backspace) or an agent
(`delete_node`) removes it.

### Link previews

Four browser routes tell a reader what a link to a Page or a Project shows
them ([`worker/link-previews.ts`](worker/link-previews.ts)). They are for
this origin's viewer; they're not tools and aren't in `/llms.txt`.

- `GET /p/<page_id>/meta.json`: `{ v: 1, page_id, title, state, role,
  content_updated_at }`. `state` is `active`, or `trashed` only for a reader
  who may restore the Page. No owner, members or ACL.
- `GET /p/<page_id>/card.json`: `{ v: 1, page_id, card }`, where `card` is
  the stored card `page_cards` reads, with the same `image` when both themes
  exist ([Card images](#card-images)), or `null` when the reader can open the
  Page but it has no card yet. The image route still decides as `page_cards`
  does, so a reader without a Catalog entry for the Page (a Project member, a
  company reader) gets the JSON card: the image's 404 leaves it showing.
- `GET /project/<project_id>/meta.json`: `{ v: 1, kind: "project",
  project_id, title, description, role }`. No owner, revision, members,
  times or content document ID. The record's update time is left out: it
  tracks title and membership changes, not content.
- `GET /project/<project_id>/card.json`: `{ v: 1, project_id, card }`, where
  `card` is the stored card of the Project's content document, with the same
  `image` shape, or `null`. A content document is an ordinary Page document,
  so its host writes a card beside a content flush, as for a Page: a new
  Project has none until its content is edited. The content document's card
  is read only after the Project admitted the reader. Its images follow the
  Page image route's rule, so a member who isn't the owner gets the JSON
  card.

Only these four paths, with a lowercase version 4 UUID for a Page and a
`prj_` ID for a Project, and only GET and HEAD (other methods
get 405). The caller authenticates as on other gateway routes: the
session cookie, or an Anaconda API key as a bearer; an MCP OAuth token and an
upload capability are refused. No credential is the same 401 for every ID. A
request whose `Sec-Fetch-Site` is present and neither `same-origin` nor
`none` gets 403 before authentication: a sibling deployment on the same site
sends this origin's cookie with its requests, and CORS alone would still let
it time the answers. A malformed ID, including a Page ID on a Project route
or the reverse, is refused before any host is asked.

For a Page, the target's Page host decides, from its stored record, through
the host-internal `/internal/link-preview` (the gateway never forwards a
client path there; `/internal/*` stays 404). The owner, direct grants,
Project members and company-domain readers all count, unlike `page_cards`,
which starts from the reader's own Catalog. The check claims no invitation
(a pending invitee is refused until they open the Page), records no usage or
presence, and writes no Catalog entry, title projection or index report. It
decides every refusal from the record without starting a boot itself, and
starts or waits for one only for a reader it admitted whose title the record
can't supply. Like every route, the first request to a cold host whose
record starts eagerly boots it in the constructor, and the shared request
cleanup may flush content activity earlier requests deferred. A Page whose
recovery is blocked answers as usual, as opening it read only does.

For a Project, the Project's host (the `Space` object, `spaces.ts`) decides
from its record, through its read-only `/internal/space/read` with
`claim: false`, the check read_page breadcrumbs already use. It authenticates
the caller with their own credentials, reads the record, and answers only a
caller who may read the Project: its owner and its viewer, commenter and
editor members. With `claim: false` it claims no invitation (a pending
invitee is refused until they open the Project), writes no storage,
publishes no Catalog discovery hint and logs no usage line or invitation
event (authenticating an API key may still log its periodic acceptance line); asking
about a missing Project instantiates its object and stores nothing. No
Catalog is asked at all.

Every refusal of a kind answers one body:
`404 {"error":"Page unavailable","code":"page_unavailable"}` for a missing
Page, a malformed ID, a refusal, a deleted or purged Page, Trash (for anyone
who can't restore it) and a pending invitation, and
`404 {"error":"Project unavailable","code":"project_unavailable"}` for a
missing or malformed Project, a non-member, a revoked member and a pending
invitee. A host error or busy answer, an answer for another target, and a
timeout (the shared-Page check's bound) answer the same, so that answer
can't say why.

These paths reach the Worker, `/project/<id>` forms included. A proxy in front
of the Worker that refuses them answers without that code, and the hover card
reads it as a failure: "Couldn't load a preview", retried with backoff.

Every answer is `Cache-Control: private, no-store`, so a title or first
screen never stays in the browser's disk cache after sign-out.
There is no `ETag`: each look runs the access check again, and a revoked
reader is refused at the next one. Answers also carry
`Vary: Cookie, Authorization`, `Cross-Origin-Resource-Policy: same-origin`
and `nosniff`, and no CORS headers. The viewer's router reads all four paths
as missing, never as the Page or Project.

Both checks run in their host's serial request queue, so a burst of previews
waits behind edits to that Page or membership changes to that Project, and
the reverse. Each needs only its record; moving it out of the queue is a
follow-up before viewport loading raises the request volume.

### Render links

A render link lets a browser with no session read one Page for up to ten
minutes, read-only. The design is
[Render links and server renders](../../docs/adr/pages-render-links.md). The
code is [`worker/render-links.ts`](worker/render-links.ts). Everything here
runs only when `PAGES_RENDER_LINKS` is `true`
([deployment](DEPLOYMENT.md#render-links)).

- **Minting.** Two calls mint a link, and nothing else does.
  - *One view.* `edit_page` with a single `set_view` operation on an active
    Page adds `preview: { url, expires_at, hint }` to the answer when
    `PAGES_RENDER_LINKS` is `true` and the caller holds an eligible agent
    credential. `url` is `<origin>/render/<page_id>?view=<view_id>#t=<token>`,
    aimed at the saved view even before it is placed on the Page. The link
    is minted when forming the response, outside the journaled receipt, so a
    retry of the same nonce never re-applies the edit and never hands back a
    spent URL. If minting fails after commit, the error is logged and the
    save still answers 200 without `preview`. Project content addressed by
    `project_id` receives no `preview`.
  - *The whole Page.* `read_page` with `render: "link"` answers `{ kind:
    "render_link", page_id, url, expires_at, hint }`. `url` is
    `<origin>/render/<page_id>#t=<token>` and draws the whole Page. With
    `view_id` it carries `?view=<view_id>` before the fragment and draws that
    saved view; a `view_id` the Page doesn't hold is 404 `view_not_found`.
    The call takes `page_id` and an optional `view_id`. Any other
    `read_page` argument is `invalid_read_selector`, `project_id` is
    `invalid_arguments`, and a key `read_page` doesn't take is refused as
    `invalid_arguments` by the argument check every tool call gets. A Page
    in Trash mints no link: its owner's agent gets 410 `page_trashed`, and
    any other caller gets the refusal its read of a trashed Page gets.
    `render: "image"` answers 404
    `render_unavailable`. With the flag off, `read_page` doesn't list
    `render`. A call with it still meets authentication and the argument
    check first; past them the gateway answers 404 `render_unavailable` and
    asks no Page host. The Page host checks the flag again.

  The token is only in the fragment. `render` is opt-in: a `read_page`
  without it mints nothing, and ordinary reads carry no link.
- **Who mints.** An API key, an OAuth token or a Kilo agent token that can
  read the Page (`canIssueRenderLink`); `set_view` also needs write access.
  For `set_view`, an ineligible credential (such as a browser session) still
  saves the view and receives no `preview`. For `read_page` with `render`,
  the agent asked for the link, so an ineligible credential is refused with
  403 `access_denied`. The Page host signs the
  claims (purpose `pages-render-link-v1`, prefix `pr1`): Page, principal,
  namespace, credential kind, OAuth grant, domain grant and its expiry, `iat`,
  `exp` and a random `jti`. `exp` is ten minutes after minting, or the end of
  an OAuth or Kilo token's lease when that comes first.
- **Exchange.** `POST /render/<page_id>/session` with the body
  `{"token": "<token>"}` spends the link. The Page host records the `jti` at
  `host/render-link/<jti>` and syncs storage before it answers. The answer is
  `{ page_id, expires_at }` and the cookie
  `__Secure-pages_render`, scoped to `Path=/render/<page_id>/`, `HttpOnly`,
  `Secure` and `SameSite=Strict`. The cookie holds a session capability
  (purpose `pages-render-session-v1`, prefix `prs1`) with the link's claims,
  so it ends when the link would have. A spent link answers 409
  `render_link_used`. A principal holds at most 64 unexpired spent links on
  a Page. Principals other than the owner share 448 more; the owner's 64
  are reserved, so readers can't lock the owner's agent out. An exchange
  past either limit answers 429 `render_link_limit`. A body token that
  can't be a link token (padded, too long, or with a character outside
  base64url and `.`) answers 401 `render_link_invalid` before any Page host
  is asked.
- **Reads.** `GET /render/<page_id>/connect` answers `page_id`,
  `documentId`, `documents`, `recordStorage`, `serverSenderId`,
  `canWrite: false`, `access: { canRead: true, canWrite: false,
  canComment: false }`, and (when present) the `view_state` snapshot.
  `documents` names the content, sources and view documents, never the
  comments document. Nothing names the minter: no
  identity, role or grant. `GET` and `HEAD /render/<page_id>/assets/<asset_id>`
  answer a private image as the asset route does, ranges included. Each
  request is admitted by the cookie alone. A bearer token or a viewer cookie
  on the same request is ignored. Only cookie values shaped like a session
  token (`prs1.`) reach a Page host.
- **Sync.** `GET /render/<page_id>/sync` with `Upgrade: websocket` opens a
  plain Automerge sync socket on the Page's own sync host
  ([`worker/plain-sync.ts`](worker/plain-sync.ts)), admitted by the cookie
  alone. A request without the upgrade answers 426. The gateway's hop
  carries the session tokens and the `sync`, `formats`, `schema_features` and
  `view_state` parameters, and nothing else the browser sent. The
  host gives the socket a fresh sender id and ignores any `sender` the
  request names, so it never replaces another socket; a socket that asks
  for a render socket's id gets a fresh one. The client
  must declare the Page document's format; it need not declare the
  comments format. The socket runs unqueued, as `/api/sync` does, after the
  host screens its session.
  - It reads the Page document, the sources document, the view documents
    and live `t: "state"` view-state frames (persisted shared and channel
    view-state values across the Page, read-only). It is never served the
    comments document, whatever
    formats it declares and whatever document id it asks for: the host
    answers such a frame with no data.
  - It takes no part in presence. It is not in `peerProfiles` or an
    `identity-profiles` message, receives no ephemeral frame (host messages,
    activity, actor profiles or another reader's presence), and its own
    ephemeral frames are dropped. Opening or closing it sends no profile,
    activity or actor update and starts no content activity or comment
    inbox work.
  - It writes nothing. The host drops every change it sends, to any
    document, before admission. No change is admitted, relayed to another
    peer or answered with a `refused` frame, whatever actor id it claims.
  - It renews every 15 seconds against the session it was admitted with,
    and no other: another valid render cookie on the same request never
    extends or replaces it. The host verifies that session again, checks
    the OAuth grant, and rebuilds
    the identity with its domain and organization leases. It never calls
    `authenticate()`. The socket ends at the capability's `exp` at the
    latest, at the end of a domain grant its read rests on, at the next
    renewal after the OAuth grant is revoked, and when an access change
    removes the minter's read.
  - It never hibernates; it stays a resident socket. It counts against the
    Page's and the minter's connection limits like any other, and its
    `sync.open` and `sync.close` usage name credential `render-capability`.
- **Each use is a fresh check.** The host rebuilds the minter's identity from
  the claims with `canWrite: false` and credential kind `render-capability`,
  then runs its usual access check. Removing the minter from the Page,
  revoking the OAuth grant, or the end of a domain grant ends the session at
  its next request. A Page in Trash refuses its owner's session with 410
  `page_trashed` and a direct member's with 403. It refuses a reader with
  no member row of their own (a domain, organization or Project grant) with
  404 `page_not_found`, as for a missing Page. A purge clears the spent ids.
- **Origin.** A render route refuses a request whose `Origin` is another
  origin or whose `Sec-Fetch-Site` is not `same-origin`, with 403. The
  exchange and the socket upgrade need an `Origin` header.
- **Headers.** Every answer but a socket's 101 carries `X-Robots-Tag: noindex`,
  `Referrer-Policy: no-referrer` and `Cross-Origin-Resource-Policy:
  same-origin`. Exchange and connect answers are `no-store`.
- **Not API credentials.** A `pr1.` or `prs1.` value sent as a bearer token
  answers 401 `render_link_invalid`.
- **Agents.** A successful Page `set_view` answer carries
  `preview: { url, expires_at, hint }` by default when render links are on and the
  caller holds an eligible agent credential, aimed at the saved `view_id`
  whether or not it is placed on the Page. The Page host mints it when
  answering the write, first or replayed, from the flag at that moment; the
  journal never stores it. Project content addressed by `project_id`
  receives no `preview`, and `read_page` refuses `render` with `project_id`. For the
  whole Page, prose, math, tables and placed views together, an agent calls
  `read_page` with `render: "link"`. `/llms/views.txt` has a "See what a view
  draws" section ([`agent-media-guides.ts`](agent-media-guides.ts)) that
  teaches both. `agentGuideResponse` passes the flag to the guides, so with
  the flag off neither `preview` nor the section appears and no media guide
  teaches `preview` or the `render` argument. `/llms.txt` lists the render
  refusal codes either way.
- **Usage.** The gateway logs `render.link` for each link it answers: an
  `edit_page` `set_view` answer that includes `preview`, and a successful
  `read_page` with `render`, on the call's surface (`mcp` or `http-tools`).
  The Page host logs `render.open` for each exchange, on `browser-sync`. A
  render route writes nothing else: it repairs no index and claims no
  invitation.

Bad or expired links answer 401 `render_link_invalid`, a missing or ended
session answers 401 `render_session_invalid`, and a deployment with the flag
off answers 404 `render_unavailable` on every render route.

#### The render page

`/render/<page_id>` is the render page
([`viewer/render-page.ts`](viewer/render-page.ts)). The shell
([`viewer/render-route.ts`](viewer/render-route.ts)) takes the route and the
token, removes the fragment from the address with `history.replaceState`
before any request, and mounts no app. The page's code loads with the
editor's chunk and adds no hashed file. Its lifecycle is
[`viewer/render-machine.ts`](viewer/render-machine.ts).

- **Exchange.** With a token, the page posts it to
  `/render/<page_id>/session`. A 200 goes on. A 409 `render_link_used` goes
  on with the session the browser already holds, so a reload of the link
  still draws. Any other refusal ends the page as `failed` with the
  refusal's code. With no token, the page skips the exchange. When no live
  session is left, the page fails with `render_session_invalid` and says to
  ask the agent for a new link. It shows no sign-in prompt and no link into
  the app.
- **Read.** The page reads `/render/<page_id>/connect` and checks that it
  names this Page, a document and the host, and grants no write
  (`render_connect_invalid` otherwise). It reads the Page through the Page
  reader's socket half (`connectPageReader` in
  [`viewer/page-reader.ts`](viewer/page-reader.ts)) over
  `/render/<page_id>/sync`, with no `PageSession`. It draws once the Page is
  read and its sources document is open, settled as none, or unreachable,
  hydrating shared view state directly from the connect answer's `view_state`
  and live `t: "state"` frames so charts, views and tables draw with their data
  and persisted state. Only the load deadline bounds that
  wait. A reader that can't open fails as `reader_<reason>`.
- **Load deadline.** The exchange, the connect read, the socket and the
  draw share 20 seconds. Past that the page fails with `render_timeout` and
  aborts its requests and its reader.
- **Draw.** The page draws the whole Page read-only, as an open Page lays it
  out (`main.workspace.document > article`), with its title and its
  footnotes listed below the blocks. It draws no header, toolbar, comments
  or editor chrome, no Maximize or Copy on its widgets, and links draw as
  text. Views mount live in their frames. Views, tables and images load at
  once. Every asset address maps to `/render/<page_id>/assets/<asset_id>`
  ([`viewer/render-assets.ts`](viewer/render-assets.ts)); an address on
  another Page or host is refused without a request. `document.title` is
  the Page's title.
- **Parameters.** `?theme=light|dark` picks the theme; without it the system
  preference does. The page writes the theme to the root element (`dark`
  class, `data-theme`, `color-scheme`). The shell's head script and theme
  store may read the stored preference first; it never decides the render
  page's theme and is never written. `?view=<view_id>` draws that one view
  alone, with no title, whether or not a block on the Page names it. The
  first block that names it draws with its attributes; for a view no block
  names, the page draws a view block that carries only `view_id`.
  `insert_node` writes no other attribute on a view block, so both draw the
  same. Before it opens the reader, the page checks the id against the
  views the connect answer lists in `documents.views`: every saved view
  whose document the host serves, placed or not, the same set a link can be
  issued for. A malformed id, or one no saved view has, fails as
  `view_not_found`.
- **States.** `data-render-state` on the root element reads `loading`, then
  `settled` or `failed`. `settled` means every widget has drawn or given up,
  and the Page's math has drawn, or 20 seconds have passed since the draw.
  A settled page then closes its sync socket and keeps its replicas, so
  every widget keeps what it drew. A failed page closes its reader. Every
  `failed` page carries a report and a sentence, including one whose code
  didn't load or start (`render_load_failed`) or that failed while
  finishing (`render_failed`).
- **Report.** `script#pages-render-report` (`application/json`) holds
  `{ version: 1, state, page_id, view_id, theme, error, widgets, document }`.
  `error` is `null` or `{ code, message }`. `document` is `{ width, height
  }`, the scrolling element's size in CSS pixels. Each widget is `{ kind,
  id, state, message, height }`: kind `view`, `dataframe`, `diagram`, `component` or
  `image`; state `drawn`, `failed`, `blocked` or `waiting`; height in CSS
  pixels. A view's id is its view id. A table's is its source id when it
  reads a source, else the id of the asset it drew. An image's is its asset
  id. Any other widget's is its index among its kind. A chart that drew its
  error, data that can't be fetched (`unreachable`) and a renderer that
  didn't load read `failed`. In a whole-Page render, a view block whose
  view the host doesn't hold reads `blocked`; under `?view=` that id fails
  the page as `view_not_found` first. A table with no rows reads `drawn`. The classifier is
  [`viewer/widget-report.ts`](viewer/widget-report.ts).
- **Screenshots.** A frame wholly below the viewport may not paint, so a
  full-page capture of a viewport-high window can show a live view blank.
  Set the viewport to the report's `document` height before the screenshot,
  or draw one view with `?view=`.
- **Requests.** The page requests its render routes, the build's own static
  files, the library catalog under `/catalog/` on the deployment's library
  origin (`pages-library-origin`, else the page's own) and the output
  frame's host. It never requests `/api/`, `/p/`, `/mcp` or `/health`, and
  writes nothing to `localStorage`, `sessionStorage` or IndexedDB.

### Refusal codes and tool hints

Every MCP refusal carries a stable `code` in both `structuredContent` and JSON
text so agents never branch on message text. The Worker emits specific codes at
the point of refusal:

| HTTP & code | Condition |
| --- | --- |
| `409 stale_revision` | The Page changed since the revision and the batch needs the exact one: any batch under `conflict_scope: "page"`, and with no scope any batch the host can't apply past the change (MCP adds `retryable: true`, meaning build a new request from a fresh read) |
| `409 edit_conflict` | Something the batch depends on changed since the revision: a passage, under the passage guard, or with no scope the node an insert follows (`anchor_deleted`, `anchor_structure_changed`); `conflicts` lists each `node_id` and `reason` |
| `400 invalid_revision` | Malformed revision handle |
| `400 invalid_edit_selector` | Missing `revision`, or unapplicable edit batch (zero/multiple matches, unknown block/op/mark/column, ragged row); carries `error_reason` (below) |
| `400 table_column_mismatch` | `insert_markdown` after a table row has a cell count different from the table's header width (passage edits guarded past a changed revision refuse deleted rows with `409 target_structure_changed`; unguarded native CRDT merges from a browser typing into a concurrently deleted row keep the typed text in the preceding row, matching top-level `delete_node`) |
| `400 replace_match_too_large` | `replace_match` change exceeds diff budget with no unique-word split point |
| `400 invalid_comment_selector` | Comment action on missing thread, message, or block (`thread_ids` batch adds `not_found_thread_ids`) |
| `409 table_quota_exceeded` / `409 table_owner_quota_exceeded` | The account that would own a new live table is at its limit; carries `limit`, and `count` for the owner (see [Table limits](#table-limits)) |
| `403 table_outside_project` | A live table was put on a Page outside the Project, or the loose Pages, it belongs to |
| `429 table_rate_limited` | Too many edits, or too many rows written, to one live table; `retryable: true` with `retry_after_ms` |
| `409 page_quota_exceeded` / `409 trash_capacity` | Account or Trash at capacity; both carry `limit` and `count` (see [Page quotas](#page-quotas)) |
| `503 page_busy` | Page hit celld's per-cell request limit or Cloudflare overload (`retryable: true`, `retry_after_ms`) |
| `503 page_transient_failure` | Transient Cloudflare error between gateway and object (retryable when request is safe to repeat) |
| `503 shared_page_unavailable` | Listing hit an unavailable shared Page (see [Request limits](#request-limits)) |

An `invalid_edit_selector` refusal carries `error_reason`, one token from
`EDIT_REFUSAL_REASONS` in [model/edit-refusals.ts](model/edit-refusals.ts):
`match_zero`, `match_many`, `match_boundary`, `field_unexpected`,
`field_invalid`, `set_node_needs_match`, `node_type_mismatch`,
`target_scope_ops`, `revision_required`, `address_malformed`,
`inline_markdown`, `in_place_budget`, `mark_budget`, `code_block`,
`batch_invalid`, `batch_overlap`, `op_unknown`, `column_not_found`,
`column_ambiguous`, `ragged_table`, or `other` for a refusal with
no reason of its own. An `invalid_edit_selector`, `node_not_found`,
`wrong_address_kind`, `nodes_would_join`, `invalid_delete`, `invalid_replace`,
`invalid_move`, or `table_column_mismatch` refusal from one operation of an
`edit_page` batch also names it: `edit_index` (zero-based in `operations`),
`op`, and where known `field` and the operation's `node_id` (only an
address-shaped id). A refusal of the batch as a whole names no operation.
[worker/edit-refusal.ts](worker/edit-refusal.ts) lists these fields, and
`errorResponse` writes them into the answer; MCP carries them in
`structuredContent`.

MCP vs. HTTP error mapping:

- Because MCP has no HTTP status, [mcp.ts](mcp.ts) maps any uncoded Worker
  refusal from its HTTP status (`access_denied`, `not_found`, `conflict`, etc.).
- HTTP reserves `retryable` for transient failures only (browsers treat those as
  an outage).
- Unanswered tool calls return `read_failed` or `outcome_unknown`.
  `outcome_unknown` sets `retryable: true` only when the write carried a valid
  `nonce` (whose receipt replays while retained); otherwise `retryable: false`
  and callers must read back and reconcile. `/llms.txt` lists the codes agents
  act on.

Every tool declares all four MCP annotation hints, and `tool()` refuses one that
doesn't, because clients read an absent hint as destructive and open-world.
Reads are read-only. Keyed writes are idempotent and not destructive: edits stay
in Automerge history. `delete_page`, `purge_page`, `delete_table` and `delete_project` are destructive; Trash is
reversible, but it revokes every collaborator's access until restored.
`create_page_asset_upload` is an ordinary write (it
needs write scope). It is open-world, because with `file` it downloads the
client's file, and idempotent: without `file` a repeat issues another
equivalent capability, and with it the same bytes reuse one asset.

### Agent carets

API agents get presence derived from the calls the host already authorized
([`model/agent-presence.ts`](model/agent-presence.ts)). A committed
`edit_page` publishes a caret where its last operation landed: a
selection over the text a `replace_match` or `format_match` changed, which the
browser fills for 600 ms before collapsing it to a caret, or a corner dot on a
block an operation inserted, moved or replaced. A `read_page` by section, search,
`node_ids` shows a reading bar; a search with one to three hits also
fills each hit. Whole-page and outline reads show nothing.

- **Cursors & lifetimes:** targets are Automerge cursors captured inside the
  change (or on the revision returned by a read for reading markers), so they
  follow concurrent typing. They travel only in the `page-activity` snapshot
  and never enter the document, receipts, or journal; replayed receipts publish
  nothing. Write carets stay active for 15 s, then fade, and disappear 60 s
  after the agent's last call; reading markers last 10 s.
- **Timerless pruning:** each entry carries `idle_at` and `expires_at` for
  browser-side enforcement. The host prunes lazily on roster reads/publishes and
  sets no timers (under celld, timers keep their originating request counted
  against the per-cell request limit; see [Request limits](#request-limits)).
- **Eligibility & identity:** only API credentials (API key or MCP OAuth)
  publish agent presence; browser sign-ins show the user's own editor caret.
  Carets format as `"Kyle's Kilo · release agent"` (account, `x-pages-driver`,
  and optional `x-pages-agent`, trusted under the authenticated account) and key
  by account, harness, and session label so concurrent sessions keep separate
  carets. Colors come from nteract's cursor palette, keyed by principal and
  driver.
- **Stateless session tagging:** MCP `initialize` returns an `Mcp-Session-Id`
  that clients echo while transport stays stateless; the worker hashes it into
  an account-scoped SHA-256 tag (`identity.session`, never exposing the raw ID)
  so two unlabeled sessions on one credential get distinct carets and colors.
  MCP revision `2026-07-28` has no sessions: the worker ignores
  `Mcp-Session-Id` and builds the tag from `clientInfo` in `_meta`
  (`withModernMcpClient` in [usage.ts](worker/usage.ts)) so requests sharing
  client name and version share one caret.

Comment and progress anchors are native cursors, so they skip the exact-revision
guard. Comments are written to the comments document, so a comment never
changes the Page's revision: the receipt's `revision` is the Page's, unchanged,
and `comment_revision` names the comments document's new revision.
When selected text occurs more than once in the addressed block or node, supply
its one-based `occurrence`. An ambiguous selection returns `invalid_comment_selector`
with `match_count`. A saved comment shrinks when an edit removes part of the
selected text and detaches when the whole range is gone.

`manage_page_comment` `add` with `selected_text` requires a known
`revision`, finds the passage (and `occurrence`) at that revision, and anchors
its cursors there. It returns `edit_conflict` only when the passage no longer
resolves, and `resync_required` for a revision the host no longer knows. An
`add` without `selected_text` is a comment on the node: it needs only the node
to exist, and anchors to the node's whole range at the current revision, from
its opening marker (`captureNodeTarget` in [model/comments.ts](model/comments.ts)).
It is stored as a selection anchor, so it quotes the node, follows it through
a move, stays attached while the marker stands and detaches when the node is
deleted. The browser's own whole-block comments keep the `block` anchor; a
read reports those with the block's first node. Replies, status changes, message edits and
deletions touch only the thread, so `revision` is optional and never compared. `resolve` and `reopen`
take `thread_id` or `thread_ids` (1–100 unique IDs), never both. A batch is one
Automerge change, one journal entry and one receipt, and `result.threads` gives
each thread's outcome: `resolved`, `already_resolved`, `reopened` or
`already_open`. A thread already in the target state is a no-op success and
keeps its status time. The batch is all-or-nothing. An unknown ID rejects it
with `invalid_comment_selector` and `not_found_thread_ids`, before anything is
written. Permission is the Page's comment access, the same check a single
resolve makes, so a denial also rejects the whole batch. `report_page_progress`
targets follow the same rule with `revision`, failing with
`presence_revision_changed` for an unknown revision or a detached passage. Retries
still replay the recorded receipt; these guards run only for new intents.

`edit_page` supports structural operations including `insert_markdown`,
`insert_image`, `insert_node`, `delete_node`, `replace_nodes`, and
`move_nodes`:

- **In-place placement:** `after_node_id` accepts a top-level node's
  `node_id`, `null`, or omission. `insert_markdown`, `insert_image`, and
  `insert_node` write directly after the named node inside its block (after
  a list's or quote's last item)
  ([model/insert-in-place.ts](model/insert-in-place.ts)). Blocks and their
  fractional positions are internal.
- **Inserts at the ends of the Page:** an omitted `after_node_id` writes after
  the last top-level node of the last block, and `null` before the first node
  of the first block, in place
  ([model/flow-placement.ts](model/flow-placement.ts)). The batch repairs
  that block's markers first, and the receipt reports `nodes`. A
  blank edge block (a new Page's empty paragraph) takes the content in place
  of its paragraphs, and the first of them keeps its id. The insert makes a new
  block at that end instead
  when the Page has no block, the edge block would pass
  `MAX_PASSAGE_BLOCK_LENGTH` or the batch's in-place budget, it holds
  content this build reads lossily or nodes it can't name, or the new
  content would join a list of the same kind at that end. It does the same
  when the edge block is blank and a later
  operation names a node in it, so that operation reads the node the caller
  named and never the new content, and for `null` when the first block opens
  with unmarked text the batch didn't repair. The receipt reports `nodes`
  either way. The batch repairs the edge block's markers before any operation
  runs, whether or not the insert lands there. Concurrent writers that
  append at the same end share the last block: two lists of the same kind
  appended at once merge into one, and text a person types at the end of the
  last paragraph can land inside the agent's last new node.
- **Splice & mark preservation:** in-place inserts repair block markers, then
  run one `splitBlock` per marker and one `splice` per text run at the end of
  the anchor's range without rewriting existing characters or markers, keeping
  neighbor node IDs and comment anchors intact. Expanding marks at the anchor's
  end are stripped from the inserted range (growing at the end, not the start,
  so later splices stay unmarked while typing at the anchor's end continues its
  mark) and each run receives its own encoded marks. The stored form matches
  editor output.
- **Validation & batch limits:** post-insert decode checks that the block holds
  all old nodes (with original IDs) around exactly the new ones; otherwise it
  refuses with `nodes_would_join` (for example, adjacent lists of the same kind)
  and rolls back the batch. Blocks with newer-build content refuse with
  `newer_content`. Because each in-place insert reads its whole block back to
  check it, a batch caps the total length of the blocks it writes into at
  `MAX_BATCH_IN_PLACE_UNITS` (3,000,000 UTF-16 units, checked upfront). On a
  laptop a full budget is about 15 inserts into a 200 KB block in about
  4 s, or 7 moves between two 200 KB blocks in about 5.5 to 6 s; the
  Workers host is slower.
- **Reads:** a batch reads each block once and keeps the read for its later
  operations on that block ([model/block-reads.ts](model/block-reads.ts)).
  An insert, move or node delete replaces the kept read with the read it
  checks its write with; a mark keeps the block's text runs, and a
  `replace_match` splice updates them. The passage guard
  ([model/passage-edits.ts](model/passage-edits.ts)) keeps one read per
  block for each document it reads: the base revision, the current one and
  its dry run. Passage operations search a block of up to
  `MAX_PASSAGE_BLOCK_LENGTH` (262,144 UTF-16 units), set by the
  passage guard, which views and clones the whole document and reads
  the block three times; `match_text`, context and replacements are each up
  to 262,144. `scripts/edit-batch-benchmark.mjs` times batches on one large
  block and on the same text split into blocks, in page and target scope.
- **Concurrency & receipts:** validation runs only on the write's own change, so
  two concurrent writers inserting same-kind lists after one node can merge into
  one list (no text is lost, though one receipt's node ID becomes obsolete).
  In-place receipts report `nodes` (no `node_id`), and agent
  presence marks the inserted text range. Content warnings, `result.edits` IDs,
  and other receipt fields are captured at the operation's heads and replayed
  unchanged on retry.

A run, `node_id` through `through_node_id`, is every top-level node between
the two in the Page's order, whatever blocks store them
([model/node-range.ts](model/node-range.ts)). `delete_node`, `replace_nodes`
and `move_nodes` take one:

- **Segments:** a run is one segment for each block it reaches: the tail of
  the first block, every block between whole, and the head of the last. The
  batch repairs the markers of every block in the run first. Each operation
  checks every segment before it writes any, then writes one block at a time.
  A run that ends before it starts, by the Page's order, refuses with the
  operation's `invalid_delete`, `invalid_replace` or `invalid_move`. A run
  that reaches a block whose nodes this build can't place refuses with
  `node_not_found`.
- **Writes:** `delete_node` splices each segment out. `replace_nodes` writes
  the new nodes over the segment in the run's first block and splices the
  others out; a node with no Markdown form anywhere in the run refuses the
  whole replacement. `move_nodes` joins the segments' stored spans into one
  sequence and writes it after the anchor.
- **Emptied blocks:** a run that reaches more than one block removes each
  block it empties, so no empty paragraph stands in for nodes the caller
  named. The Page keeps one block: a run over every node leaves it with one
  empty paragraph. A run inside one block that takes all of its nodes keeps
  the block with one empty paragraph. Removing a block's map entry discards
  what a peer writes into that block at the same time; text a peer types into
  a deleted node of a block that stays is kept, at the run's old place.
- **Joins:** a segment that opens or closes a block has no node of its own
  block on that side, so a run across blocks never joins the lists around it.
  Two lists of one kind that close one block and open the next read as two
  nodes; in one block they are one list, so `move_nodes` refuses a run that
  holds such a pair with `nodes_would_join`.
- **Presence:** after a `delete_node` run across blocks the agent's marker
  names the node that followed the run, or the node before it when the run
  ended the Page.

`move_nodes { node_id, through_node_id?, after_node_id }` moves a run of
top-level nodes ([model/move-nodes.ts](model/move-nodes.ts)):

- **Addresses:** `node_id` through `through_node_id` (omitted: `node_id`
  alone) name a run of top-level nodes. `after_node_id` is required: a
  top-level node's id, or `null` for the start of the Page. A run out of
  order, an anchor inside the run, a move that changes nothing (the anchor is
  already the node before the run in the Page, in the run's block or the one
  before it) and an omitted `after_node_id` refuse with `400 invalid_move`.
- **Write:** the run's stored spans are sliced, deleted and written after the
  anchor with `insertInPlace`, so characters, marks and attributes come back
  as stored. The moved nodes get new ids, which the edit's `nodes` lists in
  order; every other node keeps its id. A delete that would join the lists
  around the run refuses with `nodes_would_join`. A source block the run
  empties is removed. A move needs the
  current revision; target conflict scope refuses it. Before it reads
  anything, a move counts each block it leaves and the block it lands in once
  each against `MAX_BATCH_IN_PLACE_UNITS`, so twice for a move inside one
  block; over it, the batch refuses with the reason `in_place_budget`.
- **Comments:** a selection thread wholly inside the run is re-anchored on
  the same text at its new place, and a whole-block thread on a removed
  source block becomes a selection over the moved text. A thread that crosses
  the run's edge is not rewritten and reads as detached. The host computes
  the rewrites in the Page change and journals both the Page changes and the
  comments-document changes in one entry under `edit_page`'s nonce before
  updating either handle. The first attempt, any retry, and boot recovery
  replay the Page changes and then the companion comments changes, keeping the
  entry pending until both are durable. The host rewrite is not a peer's
  anchor move: it keeps each anchor on the same text, so the author-only
  `move_anchor` rule doesn't apply. A peer anchor move made between the
  host's read of the threads and the rewrite is overwritten.
- **Receipt:** the edit entry has `op`, `nodes`, and `comments_moved` when it
  applies. When the batch rewrote or detached a thread, the receipt adds
  `comments: { reanchored, detached }`, thread ids each, and
  `comment_revision` when it rewrote one. A retry returns the same receipt.
  For a move recorded before the single-entry journal, a retry resumes or
  replays the original comments write under its separate nonce lane. The
  stored anchor rewrite plan stays internal.
- **Concurrency:** text a peer types into a moved node while the move lands
  is kept at the end of the node before the run's old place, as for
  `delete_node`. A comment a client anchors on the moved text concurrently
  names deleted characters and reads as detached.

### Trash and permanent deletion

`delete_page` moves a Page to Trash; it does not delete the document. The Page
record keeps its Automerge document, comments, ACL, and signing-key bindings.
Trashing applies immediately, like an access reduction: member sessions close,
current viewers and editors get `403 page_trashed` (admission close 4410, retry
"recheck"), and their catalog references are pruned on their next listing.
Everyone else, including company viewers and removed members, gets exactly the
missing-Page response, `403 page_access_denied`. The D1 index retires trashed rows to the owner
and lists them only with `in_trash`. Index writes are fenced by the Page's
lifecycle revision, and every lifecycle transition advances the Catalog entry's
`updated_at`, so delayed retirements, reports and prunes cannot undo a restore. The owner keeps a
read-only preview through reads and sync; edits, comments, progress,
sharing changes, and image uploads return `409 page_trashed`. The browser
previews on a reader replica, so restore reloads onto the writer replica. An upload authorized
before trashing can still store its bytes before the final authorization check
rejects it; those bytes are unreferenced and are not cleaned up. Reads of a trashed Page carry a `trash` object.
The owner's catalog moves the entry from `page/` to
`trash/`, so trashed Pages leave default listings and the account's active Page
quota (see Page quotas).
`list_pages({in_trash:true})` lists them.

Lifecycle fencing and receipts:

- **Revision guard & retries:** each transition increments `lifecycleRevision`.
  The Catalog reserves a request with its last observed revision as
  `expected_revision`, and the Page applies it only at that revision. Retrying
  an older request replays its stored receipt, or returns `{superseded: true,
  applied: false, state}` once pruned (never re-applying; callers must read
  current state before acting).
- **Receipt horizon & guarded Trash:** the Page retains its newest 256 receipts
  stamped with journal time, raising the receipt horizon to the newest pruned
  time before pruning. A guarded `delete_page` naming a `revision` unknown to
  the host, or at/before the horizon, returns `409 resync_required`; a known
  but non-current revision returns `409 stale_revision`. Browser Move to Trash
  sends Automerge heads as `base_heads` instead (peer edits return `409
  stale_revision`); non-cookie credentials sending `base_heads` get `400
  invalid_arguments` ([tool-arguments.ts](worker/tool-arguments.ts)).
- **Durability & Catalog retargeting:** each transition commits with its receipt
  in one write and installs in memory only after `sync()`; if the barrier fails,
  the next request finishes the transition first so receipts never replay for
  unfinished work. If a new reservation is superseded due to a stale Catalog
  index, the Catalog retargets once at the Page's current revision, always
  re-running the leaf guard before Trash (a restored Page may have gained a
  child). Refused or unsettled guards release the unrecorded request. The
  Catalog always projects the Page's current state rather than a replayed
  receipt.

The Page's side is one transition in
[page-lifecycle.ts](worker/page-lifecycle.ts), with its table in
[page-lifecycle.json](test/fixtures/machines/page-lifecycle.json). Its states
are missing, creating, active, trashing, trashed, restoring, purging, deleting
and deleted. Trashing, restoring and purging are commits whose sequence has
started and not finished; that phase lives only in memory, so a restart boots
from whichever record is durable. Deleting is a durable deleted record whose
deletion barriers have not run in this process. The lifecycle routes,
`/internal/lifecycle-state`, `/internal/tombstone` and the host's boot
(`bootHost`, run by page-startup) are its interpreter.

Pending trash and restore requests hold a hidden destination slot in the
owner's Catalog, written in the same storage call as the intent. The intent is
marked `forwarded` before the Page sees it. A never-forwarded slot counts for
one retry lifetime while its intent is pending. A forwarded slot does not
expire: once its lifetime lapses, counting asks the Page for its current
lifecycle state and either converts the slot to the real entry or releases it.
A resumed request whose slot lapsed takes a new one if capacity allows;
otherwise the Page only reports its current state. These rules, with the
retarget and the revision fence, are the
[operation-intent machine](worker/operation-intent.ts). Its
[table](test/fixtures/machines/operation-intent.json) runs against the
transition and through the Catalog, which interprets it.

A trashed document that fails to load answers `503` and is retried on the next
request. Only a deleted record, or the owner Catalog's tombstone delivered to
the Page, makes the absence permanent; the Page then answers like a missing
Page. A tombstone answers only after its deleted record is durable. If that
write or sync fails, the next tombstone repeats it.

A credential that can't share (an OAuth grant without `pages:share`, an API key
or a Kilo token) can't restore a Page into a shared Project or under a shared
parent, and `move_page` refuses the same destinations. The Catalog checks before it reserves or
forwards anything, so a refusal leaves the Page in Trash. The destination can
have been shared while the Page was there, and grants carry no time, so any
shared destination refuses, even one shared before the Page was trashed.

`restore_page` waits for the restored record to be durable, like an access
increase, then returns the same ID, content, comments, and ACL. Grants and key
generations are untouched by Trash, so collaborators reconnect with their
previous role and keys. Restored titles are projected back into member catalogs.
That projection runs after the restore commits. If the process dies in between,
a restart forgets it and a retried restore replays its receipt without
projecting, so members may not find the Page until its title projects again
([#4553](https://github.com/nteract/nteract/issues/4553)).

`purge_page` is a two-step owner operation on a trashed Page. `action:"preview"`
returns the title, comment count, collaborators who lose access, pending
invitations, any `live_tables` that go or stay, and an HMAC-signed `preview_token` valid for ten minutes. The token
binds the owner, current heads, ACL, and lifecycle revision; any change
invalidates it. Confirmation rechecks the live heads and record in the same
synchronous step that tombstones the Page. While trashed, the policy refuses
sync writes from everyone, so only a change accepted before Trash and applied
late could differ. `action:"confirm"` with the unchanged token then runs the
permanent deletion path:
it tombstones the record and waits for it to be durable, then closes admission,
deletes the document, and writes the catalog deletion tombstone. With the
documents go the card objects and the uploaded images and datasets under
`pages/<page_id>/assets/`: as many as sixteen listing pages find, under a 10 s
deadline. That step is best-effort, like the card's: bytes it misses, or an
upload authorized before Trash that lands later, stay unreferenced, and no
deleted Page serves them.

Trash has no automatic expiry. Pages stay there until the owner restores or
purges them, up to the account's Page limit ([Page quotas](#page-quotas), 250
by default). Each trash record identifies its root Page.
This implementation trashes and restores individual Pages.

### Projects

A Project has its own ID (`prj_<uuid>`), title, description, owner, a members
ACL with a revision, a content document created with it (`document_id`) and a
tree of Pages. Results carry `org`, always `null` until a host supplies tenancy. The name matches the
organization → project hierarchy hosting platforms use for access, so a Project
can map one-to-one onto a host's project. Its Durable Object
([spaces.ts](worker/spaces.ts)) is the authority for that record.

Projects were called Spaces, and storage keeps that name so a rollback build
reads the same records: the `Space` class behind the `PROJECTS` binding,
`space/<id>` Catalog entries, `space_id` on Catalog location entries, journal
intents and receipts, and the D1 `pages_catalog_spaces` table and `space_id` column.
[project-api.ts](worker/project-api.ts) is the one place callers' names meet
storage's: it maps `project_id` and the Project tools in, and `space_id` out.
`create_space`, `list_spaces`, `get_space` and `update_space` answer
`tool_renamed`, and a `space_id` argument answers `argument_renamed`, before
anything runs. Projects use `prj_<uuid>` IDs on `/project/<id>`. See
[DEPLOYMENT.md](DEPLOYMENT.md#projects-and-their-storage-identity).

The owner shares a Project in the browser, or through an agent they granted `pages:share` with `manage_access` (`project_id`; internal host operation `manage_project_access`). Members inherit access
to every Page in it by role:

| Role | Pages in the Project | Add Pages | Share, move, Trash |
| --- | --- | --- | --- |
| owner | read, comment, edit | yes | yes |
| editor | read, comment, edit | yes | no |
| commenter | read, comment | no | no |
| viewer | read | no | no |

Every Page in a Project is owned by the Project owner and sits in the owner's
Catalog; inherited access ([project-access.ts](worker/project-access.ts))
depends on it. A Page an editor adds with `create_page` is no exception. It
counts against the owner's Page limit, and its Page record and Catalog entry
name the editor as `creator`. The editor's Catalog resolves the Project and its
owner, decides `create_items` against the Project's ACL, and forwards the
creation to the owner's Catalog with that ACL revision as a fence. The owner's
Catalog checks the fence and decides again before it reserves anything, so a
revoked or downgraded editor can't land a Page with a stale grant. A forwarding
record under the editor's own idempotency key names the owner-side creation, so
a retry resumes it rather than creating a second Page
([project-create.ts](worker/project-create.ts)). The Page host accepts an owner
other than its caller only while the owner's Catalog holds that Page's pending
entry with the caller as creator. Viewers and commenters are refused with
`403 project_create_forbidden`; a Project or parent the caller can't open still
looks missing. A Page with only a direct grant is shared as before and never
reveals its Project. `move_page` moves Pages into, out of and between the
owner's Projects; a Project change feed comes later.

The Page host resolves inherited access on each request from anyone but the
owner: the Page's placement from the owner's Catalog, the Project's ACL, then
the placement again. The answer is a snapshot that grants for 60 seconds
([project-access.ts](worker/project-access.ts)); Project access changes and
cross-Project moves also push `/internal/project-access-changed`, best-effort,
so open sockets usually re-evaluate at once; the 60-second grant bounds a
missed push. A Page outside any Project,
or in a Project that is gone, settles with no snapshot, and inherited access
ends for every caller. A read that doesn't finish, or a placement that moves
between the two reads, settles nothing. That caller gets nothing inherited
from the request, and the host keeps the snapshot it had for everyone else.
The caller's refusal is 503 `project_policy_unavailable` (retryable) when that
snapshot, expired or not, admits them. Anyone else gets the usual 403, so an
outage shows a stranger nothing new. A host with no snapshot yet refuses
everyone that way.

Home, at `/`, is the top level: the account's Projects and its Pages in no
Project in one list, newest activity first, under the library's date groups
([library-home.ts](viewer/library-home.ts) `homeEntries`). Legacy `/pages`
and `/projects` client-side aliases replace the address with `/` (preserving
library query params `q`, `show`, `sort`, `group`, and `project`):

- **A Project** shows a folder icon in its accent (`groupAccent`), its name,
  and "N Pages", with "· M updated today" when any were and the loaded rows
  hold every Page active today: under Last activity once a row older than
  today has loaded, and under any sort once every row has. Its time is its
  newest loaded Page's activity, else the record's `updated_at`. The count is
  `list_projects`' `page_count`, exact however many rows have loaded. A
  Project another person owns carries no count, and `list_projects` carries
  no member count, so for one Home says only "Shared with you". It links to
  the Project's listing, `/?project=<id>`
  ([routes.ts](shared/routes.ts) `projectListingPath`).
- **A Page in no Project** is the library's row or card. A Page shared with
  the account that is in no Project is not on Home; it is on Shared with you.

Home has the library's Sort switch (Last activity, Title) and the display
toggle, and no grouping switch. Every screen is a grid until the browser
chooses a display, and one choice covers every screen
([display-mode.ts](viewer/display-mode.ts) `readDisplayMode`). Under Title the
list is one section. In the grid a Project is its cover: two of its Page
previews on a tint of its accent. Home's note counts the Loose Pages from
`list_pages`' `loose_count`.

Home draws the loose Pages as soon as rows are known, from this device or the
host. The Projects join once the shared `list_projects` request has followed
all cursors for the account. If that
request fails, Home says "Your Projects didn’t load." with Try again above
the loose Pages. "No Projects or Pages of your own yet." shows only when
every row has loaded and `list_projects` answered; until then Load more
shows.

A search, or a `show` or `project` in the address at `/`, shows the list there
instead.

A Project's listing, `/?project=<id>`, is the folder a person steps into. Its
head (`ProjectBanner` in [LibraryList.tsx](viewer/LibraryList.tsx)) is a Home
link, the Project's name beside its folder icon, its Page count, and its
description cut to three lines with a "Read more" button, or "About this
Project" when it has none. The button folds the Project's own content open in
place, read-only, under the description, and "Show less" folds it back
([project-intro-machine.ts](viewer/project-intro-machine.ts)). The content is
a preview from `GET /api/projects/<id>/intro`
([project-intro.ts](viewer/project-intro.ts)), for the library's browser session.
The gateway checks Project access and resolves the content Page. Its host
checks read access before returning the preview, without claiming invitations
or recording an open. A loaded intro is kept through a fold and
dropped when the banner shows another Project. It shows a shimmer while it
loads. A failed read says "The intro didn’t load." with Try again; a 401, 403
or 404, an answer for another account or one with no preview says "This
Project’s intro isn’t available." with no retry. Empty content says "This
Project has no intro yet."; a preview cut short says "The rest is in the
Project’s own document." A figure that came with no picture says "Open the
Project to see this figure." Content that opens with the description as a
plain paragraph starts after it.
Beside the button a link leads to the content as a document at
`/project/<id>`: "Edit" for the Project's owner or an editor
(`list_projects`' `role`), "Open" for anyone else. A Project with no
description shows that link once the intro is open.
The listing has Sort and the display and no grouping switch. Its Pages draw
as Home's do (`LibraryHome`): plain date headings under Last activity, no
Project column, and cards that do not name the Project. The heading shows a
member's Project role. A Page may grant more access. Rows and cards show an
individual role only when the host supplies it. The header's search covers the
Project when the account owns it ("Search in <name>"); until ownership is confirmed or for a Project another
person owns it searches everything. If the Projects fail to load, the listing
offers Try again so the name, intro and New menu can recover. Breadcrumbs, the Project link over a
Page, the rail's Project links, a Project in Go to and a matching Project in a
search all lead to the listing. Go to's "Open
Project" row over a Project's Pages opens the Project's own content.

Every dashboard screen (Home, a listing, Shared with you, Trash and Inbox) has
the same header: links to Home, Shared with you
(`/?show=shared`) and Trash (`/trash`), the current one marked with
`aria-current="page"`; the search; Inbox; and one New menu with Page and
Project (`HomeListNav` in [Library.tsx](viewer/Library.tsx), placed by
[main.tsx](viewer/main.tsx)). At 1024px and below the links take a line of
their own above the screen. In a Project's listing the menu's first choice
says where the Page lands (`newPagePlace` in
[library-home.ts](viewer/library-home.ts)): "Page in <name>" for a Project
the account owns or edits, "Loose Page" for one it may not add to, and a
disabled "Checking access…" until the role is known, or "Page unavailable"
if the Project could not be found.

What Home shows when the plain view lists no Pages:

| Case | What the person sees |
| --- | --- |
| `list_projects` is in flight | The loading skeleton |
| `list_projects` failed | "Your Projects didn’t load." with Try again |
| No Projects | Get started, with "N in Trash" when `quota.trash_count` is above zero |
| No Projects, and `/api/starters` is in flight | Get started, with a skeleton in place of the examples |
| No Projects, and `/api/starters` failed | Get started, with Try again in place of the examples |
| No Projects, and the deployment offers no starters | "No Pages yet. Start one from New." |
| Projects | Home lists its Projects |
| The account can't write | "No Pages yet. Pages shared with you appear under Shared with you." |

No browser sign-in reaches the last row today: every cookie session can write.

Every index screen shares one head (`ListHeader` in
[IndexViews.tsx](viewer/IndexViews.tsx)): a Home link, the screen's name with
a note beside it, and at most one primary button. Making a Page is the
header's New menu, so no head has a New Page button.

| Screen | Address | Name | Note | Button |
| --- | --- | --- | --- | --- |
| Your Pages | `/?show=owned` | Your Pages | count | none |
| Shared with you | `/?show=shared` | Shared with you | count and people ("9 Pages · 3 people") | none; By person / By date and the display sit there |
| Loose Pages | `/?show=owned&project=none` | Loose Pages | `loose_count` | none |
| A Project | `/?project=<id>` | the Project's name | count | none |
| Search | `q` on any of them | Search results | the list searched | none |
| Trash | `/trash` | Trash | count | Empty Trash |
| Inbox | `/inbox` | Inbox | none | Mark all read |

`list_pages` totals Loose Pages alone, so the other counts show once the last
answer carried no cursor. No list screen has tabs or a Project bar; the
header's links are the way between them. Go to's footer links to `/` (Home),
and the account menu's usage row and the Page limit's Review Pages button lead
to `/?show=owned`.

Shared with you names each Page's sharer from the `owner` its row carries, and
the account's access from its `role`.

Trash lists the account's own trashed Pages, each with Restore and Delete
permanently. It is an index route with one address, so Back, a reload and a
pasted link reach it. An address that names nothing lands on Home with a
"This Page link is not valid." strip, and Home's address replaces it.

The list's code and styles, and Trash, load as one chunk
([LibraryList.tsx](viewer/LibraryList.tsx)) that Home does not need. The
library reads that chunk through one loader
([list-chunk.ts](viewer/list-chunk.ts)), so the head, the controls and the
rows appear in the same commit. A library that opens on a list shows one
skeleton until the chunk arrives.

The library's view lives in the address, defaults left out, so a reload, Back
and a shared link reproduce it
([routes.ts](shared/routes.ts) `normalizeLibraryView`):

| Parameter | Values | Effect |
| --- | --- | --- |
| `q` | text | `list_pages` `query`, trimmed and cut to its 200-unit limit |
| `show` | `owned`, `shared` | `access`. `shared` is Shared with you; `owned` is reached by address or with `project` |
| `sort` | `title` | `sort: "title"`; omitted is Last activity |
| `project` | a Project ID, or `none` | `project_id`; dropped with `show=shared` (which `list_pages` refuses). A Project ID is that Project's listing, for any member. `none` implies `show=owned` and is the Loose Pages view: the Pages in no Project as a grid of Page cards under its own head (Home, the name and count), with Sort and no grouping or display toggle; text search there covers every owned Page |
| `group` | `none`, `project`, `date` | group sections over the loaded rows; omitted is `date` under Last activity (`none` under Title), `date` needs Last activity, and returning from Title to Last activity restores `date`. On Shared with you, `none` under Last activity is By date and anything else is By person, `none` under `sort=title` included |

Library navigation, grouping, drafts, and view modes:

- **URL & history:** selecting a view pushes a history entry; typing a search
  replaces it; re-selecting the active view is a no-op. `/` and `/pages` replace
  non-canonical addresses. Back and Forward between library URLs update the
  mounted library directly (changing grouping alone sends no network request and
  preserves focus).
- **Grouping & folding (`viewer/library-groups.ts`, `viewer/library-folds.ts`):**
  groups organize loaded rows by Project (each Project, Loose Pages, Shared with
  you; hides the Source column; not offered on Shared with you) or by last activity (Today, Yesterday, Previous
  7 days, Previous 30 days, each month of the last year, then each year, in
  order of first appearance, using `activityAt` = `content_updated_at ??
  updated_at` from [listing.ts](viewer/listing.ts)). Each group heading is a
  disclosure button showing row count, with a `By date` / `By Project` switch in
  the toolbar. Folds persist per browser/account/grouping by group key in
  `localStorage["nteract.pages.folds"]` (max 4 accounts, 100 folds each), so
  renamed Projects and newly loaded rows keep their fold state.
- **Shared with you (`ownerSections`, `personFold`, `LibraryList.tsx`
  `PersonTables`):** its head holds two segments, By person and By date, and
  the display toggle; it has no sort control. By person (the default) draws a
  bordered table for each owner: their picture or initials, their name,
  "shared N Pages with you" and "Newest change <relative time>", then their Pages as cover
  cards, four a row, each with the account's access ("Can view", "Can
  comment", "Can edit") and the Page's age. Owners order by their most
  recently changed Page. A table shows two rows of cards, then a "Show all N
  from <first name>" button that opens it in place and moves focus to the
  first card it revealed. The library holds which tables are open, so one
  stays open for the visit, through By date or the list display and back.
  Until the last answer carried no cursor a count is a floor at every width
  ("shared at least N Pages with you", "at least N Pages" on a phone) and the
  button counts what it shows ("Show N more from <first name>"). Under a
  search the rows are matches, with text hits shown above left out, so a
  table says "N matches" and claims nothing about sharing; with text hits
  shown, the names are `h3` under "In titles". While the request for this
  list is out, rows another list left do not show: the skeleton stands in. Under 901px the owner heads the table
  over three cards a row; at 640px and under each Page is a row with a small
  cover, three show, and the button reads "Show N more from <first name>".
  Rows with no `owner` share one table named "Someone" with a neutral "?"
  avatar: the listing gives them no key, so unnamed owners can't be told
  apart, and the head counts them as one person. By date (`group=none`) is
  one list in the default order, newest change first. An older link's
  `sort=title` still orders each owner's Pages by title. With the list
  display, By person keeps a folding heading per owner ("shared N Pages", "N
  matches" under a search).
  Its list's third column is Access; a phone's list has no third column, so the
  access sits beside the time. An owner's list group folds for the visit only. A list
  heading is a plain row over a hairline, with no bar and no tint: an owner's
  picture or their initials on their own color (`personAccent`, the color
  their table has in the grid), a Project's icon in its accent (`groupAccent`,
  one of six hashed by Project ID, all ≥ 4.5:1 contrast in both themes), and a
  date group's label alone. The row's end says "Show" when folded, and "Hide"
  under the pointer, on keyboard focus, and always on a touch screen.
- **Layout stability & screen readers:** the head and menus stay fixed
  across loading, empty, and error states (shared box with fixed floor, reserved
  scrollbar gutter, progress bar along the control row dimming replaced rows).
  The Last activity column announces `"Last active 2 days ago, …"` to screen
  readers.
- **Local drafts & copies ("On this device"):** unsynced browser drafts appear
  first on All Pages and an owned view when no Project filter is set (client-side title
  matching filters them during search). Local copies of Pages owned by someone
  else show only when listed by the server (even with unconfirmed edits), so
  revoked titles disappear from library and picker. Each checkpoint stores
  `owned` from its last role grant (`owner` or member role; `none` keeps the
  existing value; missing `owned` falls back to the stored grant, or treats as
  owned until reopened). Unsynced drafts and owned copies past page 1 still
  show. Moving a Page to Trash from this browser marks its local copy trashed
  (keeping it for restore with unconfirmed edits, though unreadable-format Pages
  never sync them); repeating Trash on an already-trashed Page clears stale
  copies, while a later checkpoint from another open tab can re-list it. When a
  listing fails, all non-trashed local copies appear regardless of owner.
- **Errors, pagination & List/Grid toggle:** a `project` filter rejected with
  `project_not_found` renders `"Unknown Project"` with a clear-filter button
  (client Project lists can lag a brand-new Project). **Load more** follows
  `next_cursor` and restarts from page 1 on `invalid_cursor`. The List/Grid
  toggle is always available (Grid default, persisted in `nteract.pages.view`,
  no `pages.grid` flag needed). `?grid=1` switches to Grid, persists it, and
  strips the query param. Grid cards show first-screen previews (see
  [Card previews](#card-previews)).

| Tool (MCP) | Arguments | Result |
| --- | --- | --- |
| `list_projects` | `project_id?`, `cursor?`, `limit?` | Without `project_id`: Projects (`page_count` on owned ones) + `next_cursor`; with `project_id` (host `get_project`): `project_id`, `title`, `description`, `revision`, `role`, `owner`, `url`, `document_id` |
| `manage_project` | `action` (`create` or `update`), `project_id` & `expected_revision` (update), `title?`, `description?`, `nonce` | `create` (host `create_project`): new Project + `document_id`; `update` (host `update_project`): updated Project or `superseded` |
| `delete_project` | `project_id`, `action` (`preview` or `confirm`), `preview_token` (confirm), `nonce` (confirm) | preview: `title`, `collaborators`, `pending_invitations`, `comment_count`, optional `live_tables`, `preview_token`; confirm: `{ project_id, deleted: true }` |
| `get_access` | `page_id` or `project_id` (never both; `pages:share`) | effective access, `revision`, `members`, `invites`, domain/org options (host `get_page_access` / `get_project_access`) |
| `manage_access` | `page_id` or `project_id` (never both), `action`, `expected_revision`, `nonce`, action fields (`pages:share`) | updated sharing roster (host `manage_page_access` / `manage_project_access`) |
| `create_page` | adds `project_id?`, `parent_id?` | adds `project_id`, `parent_id` (`null` at the top level) |
| `list_pages` | adds `project_id?`, `parent_id?` (`null` = top level), `kind?` | owned rows add `project_id`, `parent_id`, `position`; with a `project_id`, Pages with [live tables](#a-projects-tables) add `tables`; never the content document |
| `read_page` and every other tool taking `page_id` | `project_id` in place of `page_id` addresses the Project's content (exactly one; both is `invalid_arguments`) | adds `kind` (`page` or `project`), `project_id`, `parent_id`, `breadcrumbs`; content reads carry its `page_id` (= `document_id`) |
| `move_page` | `page_id`, `parent_id`, `position?`, `nonce` | `page_id`, `project_id`, `parent_id`, `position`, `location_revision`, `descendants`, `trashed_descendants` |

Every Project and item operation goes through the caller's own Catalog, which
calls the Project and Pages with the caller's credentials. A Project never calls a
Catalog or a Page. `create_project` reserves a journal intent with the Project ID
and content document ID first, then creates the Project record and the content
document; both steps are idempotent, so retrying the same `nonce` and arguments
after a crash or lost response while the Catalog holds the intent or receipt
finishes or replays the same Project (see [Retry contract](#retry-contract)).
Until then `get_project` answers `project_pending` and `list_projects` omits it. The content holds
orientation and guidance for people and agents. It is ordinary, untrusted
document content, edited with the Page tools by `project_id`; it is not a Page in
the tree, so `move_page`, `delete_page`, `restore_page` and `purge_page` refuse it
(`project_content_protected`), and `list_pages` never lists it. A direct grant on
the content document (by its `document_id`) opens it as a plain Page, `kind:
"page"`, without revealing the Project.

The owner's Catalog is the only record of where a Page is
([catalog-location.ts](worker/catalog-location.ts)); Page records carry no
location. Each owned entry stores `parent_id` and `position`. A root in a
Project stores the Project's `space_id` with `parent_id: null`; the content
document's entry stores `project_content` and no location; a sub-page's Project
is derived by walking parents to its root with
[model/location.ts](model/location.ts). The Catalog stamps its location shape
version (`LOCATION_SHAPE_VERSION`, now 2); this build reads only that shape.
`create_page` writes the location
into the pending Catalog entry in the same put as its journal intent, so a
retry finds its parent there, and the Page learns only its content. Results
call `space_id` `project_id`. A parent implies its Project; a different
`project_id` is `placement_mismatch`. Pages nest at most 9 levels (`nesting_depth_exceeded`), and
only Pages the caller owns can hold sub-pages in this build. Project and Page IDs
have different shapes, so a swapped ID is a structural error
(`project_id_as_page_id`, `page_id_as_project_id`) that names the right tool and
argument and reveals nothing about either resource.

Project/parent listings, `list_projects` caching, and breadcrumbs:

- **Project & parent listings:** read Catalog entries rather than D1. A Project
  lists all descendants of its roots, and a parent lists its direct children.
  Children of a shared parent come from the parent owner's Catalog and verify
  against each Page host with the caller's credentials (max 100 checked per
  request; beyond 100, a sealed cursor continues even on a short page, revealing
  only that more than 100 children exist). Within one listing, Page hosts can
  share one Project policy read. The owner's Catalog stamps the placement scan
  with its instance and write generation. The same scan must cover the
  candidates and both sides of the policy read. A parent listing uses the
  parent's fresh resolution. A Project listing reads policy after discovery.
  Each Page still authenticates the caller, applies its own grants and
  lifecycle, and supplies its title. The caller-specific Project evidence
  never becomes a Page lease. Uncertain checks use individual resolution.
  Before returning visible rows the listing confirms the scan again, retrying
  once without batching if a write or restart invalidated it.
- **Experimental member-listing delegation (`worker/member-listing.ts`,
  `PAGES_E2E_ONLY=true` + `PAGES_MEMBER_LISTINGS=v1`):** off by default. Pages
  created under the gate carry normative `memberListing: 1` in `host/document`.
  When a Page has no direct ACL, no open or hibernated sync sockets, no pending
  creation or operation journal entries, and settled title/content activity, a
  cold `/internal/catalog` check (loaded or lazy `catalogFromRecord`) echoes
  the owner Catalog's listing fence so the caller's Catalog can offer
  `{ page_id, title, title_observed_at, content_updated_at }` to the owner
  Catalog's bounded in-memory `delegations` map (max 2,000 rows, oldest evicted
  first; never durable). Offers are delivered only after any batched placement
  scan is confirmed. The owner Catalog never caches authorization: each
  `/internal/location` request with `member_listing` reads live Project policy
  and returns delegated rows only for direct Project members (no org leases or
  pending invites) whose candidates remain active in that Project under the same
  held scan and unchanged fence. When every candidate is covered by delegated
  rows, the listing skips batched policy/scan confirmation and Page host checks
  altogether. Before any authorized mutation that can change a delegated fact
  (`edit_page` Page document writes, `installAccess`, lifecycle transitions,
  tombstones, sync socket admission, or booted title-projection drift), the Page
  host withdraws via the unqueued `/internal/member-listing` lane (which rotates
  the owner Catalog's fence and drops overtaken offers); withdrawal failure
  refuses the mutation with 503 and preserves the obligation, even after the
  flag is turned off. Unauthorized callers and pure reads never withdraw.
- **`list_projects` & 30 s read memo (`worker/project-read-memo.ts`):**
  the authenticated account's Catalog supplies owned summaries from `space/<id>`,
  excluding pending and deleting Projects even if a hint also names them.
  Without hints, `pages_catalog_spaces` can select candidates during index
  repair. A listing that needs no repair leaves the Catalog's queue. For each
  remaining Project named by member or opened hints, the Catalog reads its host
  with the caller's credentials. It caches successful answers for 30 s by Project
  and credential access basis (write scope, org, email-domain proof; reuse
  counts as `cat_space_memo`). Refusals and errors are never cached; invited
  Projects always read live to claim invitations. Discovery updates and
  `create_project`, `update_project`, `delete_project`, `get_project`, or
  `manage_project_access` invalidate that Project's cached entry (external
  removals or renames can lag up to 30 s in lists, while opening still checks
  live).
- **`read_page` breadcrumbs:** computed in the gateway via one host-only
  `/internal/location` call to the owner's Catalog (returning ancestor IDs and
  root Project only), then checked against each ancestor and the Project with
  the caller's credentials so the trail stops at the first unreadable Page and
  omits `project_id` unless the Project is readable.

Every listing and every `/internal/location` read needs the owner's location
scan: all of its `page/` and `trash/` entries
([catalog-location.ts](worker/catalog-location.ts)). The location route runs
outside the Catalog's serial queue, and a Page check by someone other than the
owner asks for it once or twice per request. The Catalog is the only writer of
its storage, and every write goes through its counted storage, which reports it
before it is issued and again when it settles, success or not. A transaction or
`deleteAll` reports every key. So the Catalog keeps the last scan in memory
until a write under `page/` or `trash/` drops it
([catalog-scan-memo.ts](worker/catalog-scan-memo.ts)). A scan that overlapped
such a write answers its own caller and isn't kept, and no request waits on
another's scan. Callers get their own maps over frozen entries. A listing that
reuses a kept scan reports `cat_scan_memo`, a count without a duration.

`move_page` reparents or reorders an owned Page in one Catalog write
([move-page.ts](worker/move-page.ts)): the moved entry's `parent_id` and
`position`, any destination siblings rekeyed to repair ties or rebalance long
keys, `host/location/revision`, the completed journal row with its receipt and
the index's dirty mark go in one transaction (several puts when a rebalance
passes 128 keys). No Page is called and no heads change; the subtree, trashed
descendants included, follows its root. The request is a state machine
(`received`, `settling`, `planning`, `writing`, `replied`, `refused`): it
replays a completed receipt, settles the Page's and the parent's Trash or
restore reservations within the lifecycle budget (`lifecycle_unsettled` when
out of it), runs the shape pass like every queued write, then `planMove`
([model/location.ts](model/location.ts)). A destination is a
`parent_id`, a `project_id` (the Project's top level, `parent_id: null`), or
`project_id: null` (a root in Your items), and a Page moves within its
container or across them: Your items into a Project, a Project out to Your
items, or one Project to another. Only a request naming no destination answers
`move_destination_required`. Project membership grants inherited access.
An owner may move their Pages across owned Projects and Your items, including
shared Projects: the moved subtree inherits the destination Project's access
(or none in Your items), active moved Pages receive
`/internal/project-access-changed` to refresh open sync leases, and direct Page
grants remain separate. A failed
barrier after the put is `503 move_unconfirmed`; the retry replays the receipt
or plans again over what is stored and reports where the Page landed.

Trash stays single-Page. `delete_page` on a Page with active sub-pages, or
sub-pages still being created, returns `page_has_children`; trash the sub-pages
first. Subtree Trash is not available yet: it will return on an explicit
operation intent with per-item fences and capacity reservations. A restored Page
whose parent is in Trash or gone returns to the top level of its Project (or Your
items); a sub-page's Trash entry records its Project (`restore_space_id`) for
when the parent is purged. The Catalog decides this when it projects the
restore. Creating a Page under a parent in
Trash returns `parent_unavailable`, including a resumed creation, which checks
its parent again before it reaches the Page.

Placement decisions never trust a Catalog entry with an unsettled Trash or
restore reservation (a lost response or failed barrier can hide an applied
transition):

- **Live lifecycle verification:** restore reservations record the target
  Project and parent. Before a leaf check or restore placement reads an
  unsettled entry, the Catalog queries the Page's `/internal/lifecycle-state`
  and projects any applied transition. A child whose restore applied counts as a
  child; a parent with any Trash entry or pending Trash reservation is treated
  as unavailable (so a restored child lands at the top level even before that
  trash applies). Unanswered checks refuse with retryable `lifecycle_unsettled`
  rather than guessing.
- **Queue bounds & aborts:** because Catalog requests share one queue, each
  lifecycle read (fetch + body) gets 2 s, and one pass gets 5 s (no new reads
  start after the deadline; exhausting the budget returns
  `lifecycle_unsettled`). Passes share in-flight reads for the same Page, capped
  at 4 concurrent underlying reads (counted until they settle). Reads abort at
  2 s via `AbortSignal` on stub fetch (honored by celld 0.6.3) plus a
  cancelable body reader.
- **Resumed Trash guard:** a resumed Trash that lost its reservation queries the
  Page before re-acquiring one. If lifecycle state has not advanced, the leaf
  guard re-runs (blocking if a child was created); if it has, forwarding replays
  the recorded receipt or returns superseded (and a superseded Trash must pass
  the leaf guard again before retargeting).

Catalog and Space objects each run one request at a time through
[serial-queue.ts](worker/serial-queue.ts). Not every await inside a request
has its own deadline: Page and Space fetches and credential checks do not. So
the queue has a watchdog. When the running request reaches 120 s, the object
resets through `ctx.abort()`, which celld 0.6.3 supports, and the next request
reaches a fresh instance. The running request's timer catches it, and so does
the next request to arrive, which checks the running request's age. Requests
already queued on the reset instance never settle, and their callers' 60 s
deadlines answer them. A Page's title projection has no gateway deadline, so
the Page gives it 10 s. On a timeout the Page forgets the title it sent, and
the next request to the Page sends it again. Reset is safe here because Catalog and Space state is
all in durable storage, and their operations recover from a restart through
stored operation intents. The log line has stage `catalog-queue` or
`space-queue`, status 503 and reason `request_timeout`. Pages don't use this
queue: a Page holds live document state and sockets.

celld 0.6.3 cancels a Durable Object request when its caller goes away: the
client of the gateway request that forwarded it disconnects, such as a tab
navigating away while its listing is in flight, or the calling object aborts
its stub fetch. The object request's pending timers and I/O are dropped and its
promise never settles. A request still waiting in a queue starts in that dead
context when its turn comes. Either way it holds the queue: a Catalog or Space
until the 120 s watchdog, a Page until the object is
discarded. So each of those objects passes every request to `ctx.waitUntil`
when it queues it, through [request-hold.ts](worker/request-hold.ts). A
Page's `/api/saved` and `/api/sync` skip its queue but are held the same way: a
save waits for heads and drains the record store's serialized flush, and a
sync's resident socket already holds its own request. A Catalog also holds the
lifecycle reads that later requests reuse. A catalog index migration attempt
belongs to the object that started it, and its callers stop waiting after 1.5
or 2.5 s, so `catalogIndexDatabase(env, ctx)` requires the caller's `ctx` and
holds the attempt on it; no Catalog or Page call site can skip the hold. The
work runs to completion after its caller leaves, and its response is
discarded. Objects share only a settled result (see
[Catalog index](#catalog-index)).

A continuation inside a Durable Object runs under the request that started the
code awaiting, not the one that settled the promise, and celld 0.6.3 drops the
timers and I/O started there once that request has responded and its
`waitUntil` work has settled. A long-lived loop started by one request, such as
automerge-repo's scheduler loop that delivers a document's `change` events,
keeps that request's context for good. Storage writes from it may land, but a
fetch, a D1 query or a timer started from it never settles, and nothing logs.
So a listener on a document handle must not start I/O: it records what it saw,
and a live request runs the work, as content activity does
(worker/content-activity.ts).

`update_project` requires `expected_revision`. The Catalog records it in the
journal intent before the Project sees the request, and every attempt carries it,
so a retry can never apply once the Project has moved past that revision, even
after the Project evicted the key's receipt (it keeps the latest 64). Such a retry
returns `superseded: true, applied: false` with the current Project.

An update that names a title then gives the content document that title, with
the caller's credentials, because the Project's header shows the content
document's title. The intent is at `space_updated` between the two steps
(`worker/space-lifecycle.ts`), and a retry resumes there. A resumed retitle
writes only while the Project is still at the receipt's revision and the
content still has the title the update replaced. A content document that
refuses the edit leaves the Project renamed, and the receipt carries the
advisory warning `project_header_title_unchanged`.

`delete_project` permanently deletes a Project its owner no longer needs.
Anyone else is refused as for `update_project`: a member with `403`, everyone
else with `project_not_found`. A Project that still holds a Page, active,
being created or in Trash, is refused with `project_not_empty`; deleting a
Project never deletes a Page. It follows `purge_page`'s two steps.
`action:"preview"` reserves nothing and returns the Project's title,
collaborators, pending invitations, its content's comment count and heads,
any `live_tables` its content takes or leaves elsewhere,
and a `preview_token` the Space signs, valid for ten minutes. The token binds
the owner, the Project's revision and ACL, and the heads of the content and of
its comments document.
`action:"confirm"` with that token runs one journal intent through the
[space-deletion machine](worker/space-lifecycle.ts), whose
[table](test/fixtures/machines/space-deletion.json) is its contract. Each
phase is persisted before the next effect, so an exact retry resumes it and,
once done, replays `{ project_id, deleted: true }`:

1. The Catalog checks again that the Project holds no Page and reads the
   current heads of the content and its comments document. The Space checks
   the token against its live record and those heads; a valid token records
   the deletion in the same step. From then on the Space answers every route
   like a missing Project, so members' inherited access, invitation claims
   and Project reads stop. A refused token releases the key with
   `purge_preview_invalid`.
2. The Catalog trashes the content document with those heads as
   `base_heads` and `base_comment_heads`, so the Page compares both in the
   step that refuses further writes. Only this trash sends
   `base_comment_heads`: the Catalog drops it from a caller's `delete_page`.
   An edit or comment that landed after the preview (the owner still owns the
   content, and members' leases last 60 s as a backstop behind push
   invalidation) reopens the Space and the request
   is refused with `purge_preview_invalid`.
3. The Catalog purges the content document through the Page's permanent
   deletion path, at the revision the trash reported: its content and
   comments documents, card objects and uploaded assets go.
4. The Catalog writes the content's deletion tombstone, removes its `page/`
   and `space/` entries and marks its D1 rows; the next `list_projects`
   rewrites `pages_catalog_spaces`.
5. The Space removes members' discovery hints and its
   `pages_project_invitations` rows, then every key it stores. The receipt is
   recorded after that.

A Project whose content record is in a format this build doesn't write
(including `pages.page` 2, and a record with no `documentFormats` stamp) is
deleted from that record, as Trash and purge delete such a Page: nothing
opens or decodes its documents. Its preview reports
`comment_threads` and `comment_count` as `null`, and the token binds the
content record's lifecycle revision in their place; through this build no
one can change documents it doesn't open. The deletion's trash then applies
only while the host still doesn't open them. A host that opens them by then
(a build that writes their format) is a change since the preview, so the
Space reopens and the request is refused with `purge_preview_invalid`. The
token always binds that revision too.

While a deletion is unfinished, the owner's listings and reads already treat
the Project as missing, and a preview with a new key is `project_not_found`;
only a retry of the same request finishes it.

### Card previews

A grid card shows a scaled, read-only rendering of the Page's first screen.
The Page host builds a `card.v1` bundle from its document
([page-card.ts](model/page-card.ts)): `{ v, card_hash, content_updated_at,
title, blocks, truncated, rich, view_titles }`. `blocks` is
[page-preview.ts](model/page-preview.ts)'s JSON from its own `renderNode`,
never HTML, cut at 8 KiB serialized and 64 top-level nodes. A node that
doesn't fit is clipped to its leading children and text (a table keeps whole
rows), and the card ends there. A top-level node that shows nothing (no text, no
placeholder, rule or checkbox) is dropped, so an emptied Page has no blocks and
keeps the grid's icon. Images become a placeholder with their alt text, never
bytes or a URL; a dataframe becomes a placeholder with its title; a view
becomes one holding its view id; links lose
their `href`; a code block names its language, so Mermaid stays code.
`view_titles` maps each first-screen view id to the title in that view's
document, and the grid draws a view's placeholder as a chart glyph with the
title, or the id when the map doesn't name it. The map is outside
`card_hash`: the owner's tab and the Page host build the hash from the Page
document alone, so a card keeps the titles it was written with until its
first screen next changes.
`card_hash` hashes `CARD_BUILDER_VERSION` and exactly the title, blocks and
`truncated`, so an edit below the fold changes nothing, and bumping the version
for a builder change rewrites each card on its Page's next flush. `rich` says
the card holds Mermaid, a dataframe, a view or an image, which the JSON can
only stand in for. The library's picture backfill offers a rich card with no current
picture ([card-backfill.ts](viewer/card-backfill.ts)).

The card is written beside each content-activity flush, after an accepted
card image upload ([page-card-writer.ts](worker/page-card-writer.ts)), and
from the Page's alarm. A flush runs from a live request on a booted host with
its document loaded, at most once a minute. A content change or a creation
also makes the card due one window later (`host/card-due`), and the Page's
single alarm (`nextAlarmAt`) writes it then with no request or socket open.
That covers a Page created in one `create_page` call, which is no content
change, and the last edit of a burst whose request has ended. While a request
or socket is open, its flush writes the card first and the alarm finds the
hash unchanged. The host stores the last written
hash under `host/card` and puts `pages/<page_id>/card.json` in the Page assets
bucket only when the hash changed; the stored hash follows the object, so a
crash between them writes the same card again. A failed write is logged and
retried by the next flush; it never fails the flush or the edit. A Page that
hasn't changed since cards shipped has none until its next edit, and the grid
keeps its icon.

Writes to the object are ordered by its etag. Its `customMetadata` holds the
card's `card_hash` and `content_updated_at`, and the card image record that
uploads write ([Card images](#card-images)). Every put first reads the
metadata (`head()`) and carries `onlyIf` with the etag it read (none: only
while no object exists). It compares the built card with the object, not
`host/card`, so a stale card left by an older host is rewritten, and it copies
the image record unchanged. Only a flush whose card matches the hash the host
last wrote or read skips the read, since it puts nothing. A retiring host's put
that lands late carries an etag a newer write replaced, and the bucket refuses
it. A refused put reads the object again and retries once, unless the host
stopped during that read or the object's `content_updated_at` is later than
the built card's: then a newer host wrote it, and this host puts nothing, logs
`page_card.superseded`, and reads the object again on its next write. A write
whose first read finds a later card skips its put the same way. An object time
more than 5 minutes (`CONTENT_ACTIVITY_MAX_SKEW_MS`) ahead of the host's clock
counts as missing,
as content activity drops it, so a card from a node whose clock ran fast never
blocks the writes after it. Equal times with different hashes still put, and
the later put wins: that is the same content built by two builder versions.

Two cases are left open. The order between live hosts comes from their clocks,
so it holds only within that 5-minute limit: an old host that is still live, on
a clock fast by less than that, can overwrite a newer card once. The newer
host's writes then skip until its own content times pass the old one's, so the
stale card can last until the next content change after that, however long
that takes, not just for the skew window. And a late
put can land after the next host's first write skipped an unchanged card: it
holds a card the Page had moments before, until the next change to its first
screen.

A purge or tombstone deletes the object, its card images and `host/card` with
the content time, waiting at most 2 seconds on the bucket; a missed delete leaves an object
`page_cards` never serves, since a deleted Page admits no one. A write still
running then deletes the object again when it ends, whether its put landed or
timed out. A host that retires without a deletion (an abandoned boot, a storage
migration) stops its writer and leaves the object and `host/card`, which the
next host, plain or native, compares against. Trash keeps the card on purpose:
`page_cards` answers `null` while the Page is trashed, and a restore shows the
card at once rather than after the next edit.

`page_cards` (`/api/tools` only, not an MCP tool; agents read Pages directly)
fetches up to 24 `page_ids` ([page-cards.ts](worker/page-cards.ts)):

- **Access & lane bypass:** the caller's Catalog authorizes IDs using
  `list_pages` rules without reading D1: owned IDs need a settled `page/<id>`
  entry (excluding Trash and pending creation/reservation slots); shared IDs
  need a `shared/<id>` entry plus a fresh metadata-only `verifyShared` check
  from the Page host confirming the Page is active. Because this step is
  read-only, the gateway marks the forward with an internal lane header (never
  copied from clients by `forwarded()`; Catalog rejects other operations in this
  lane via [catalog-lanes.ts](worker/catalog-lanes.ts)) so card requests
  bypass the Catalog's serial queue (`cat_queue` is not recorded). A queued
  owner write partway through can at most show or hide the owner's own card for
  one call; shared IDs always require the Page host's live answer.
- **Bucket fetch & response:** the gateway reads all allowed objects in parallel
  under a single 1.2 s deadline so a slow bucket never blocks Catalog
  operations. Each card is one `get` (body + metadata holding the image record;
  20 cards = 20 reads; objects lacking `image_revision` also read the
  `card/latest` pointer, see [Card images](#card-images)). Only allowed IDs reach
  the bucket, and no object URL leaves the Worker. Unknown, refused, timed-out,
  or missing cards all return `null` so callers cannot distinguish "no access"
  from "no card". The response carries `principal`.

In grid mode, cards fetch lazily as they approach the viewport
([page-cards.ts](viewer/page-cards.ts)):

- **Batching & prioritization:** cards request within 400 px of the viewport.
  The initial paint dispatches immediately with no gather window; subsequent
  requests wait up to 200 ms from the first waiting card and flush at 24 cards
  (with a 150 ms RTT, cards appear within ~350 ms). At most 2 requests run
  concurrently, prioritizing the most recently visible cards and backfilling
  remaining slots up to 24 with upcoming grid cards (a 100-card scroll takes ~5
  requests). Cards that scroll out or unmount before dispatch return to `idle`
  without being fetched.
- **Per-card state machine & account guard:** each card runs
  `idle → requested → shown | empty | failed` keyed by `(page_id,
  content_updated_at)`, so edited Pages refetch and failed cards retry when
  scrolled back into view (one answer = one store update; machines live with the
  mounted grid). Cached device cards start `stale` (rendered immediately),
  transition to `revalidating` in view, update on answer (`null` drops them),
  and stay drawn on failure. A grid with no known account fetches and paints
  nothing; answers naming a different account are ignored.

The default library view (All, Last activity, no search, no Project) also paints
from a browser-local device cache
([library-device-cache.ts](viewer/library-device-cache.ts)):

- **Storage & privacy:** stored in IndexedDB `pages-library-cache` at
  `library/v1/<principal>` (versioned key so format changes read nothing old).
  It is a rebuildable cache, never normative, and separate from the local Page
  catalog. Holds up to 50 first-page `list_pages` rows plus their `page_cards`
  answers (max 12 KiB each, storing image routes so the browser HTTP cache
  serves bytes). Owned rows keep title, timestamps, and Project; shared rows
  keep only Page ID and timestamps (rendered as empty inert slots until
  confirmed by the server, keeping revoked titles within the 5-minute in-tab
  bound).
- **Paint, revalidation & expiry:** once the session names the account, the
  library reads the cache alongside `list_pages`. If cached rows arrive first
  ([listing-machine.ts](viewer/listing-machine.ts) `revalidating`), the live
  answer replaces them in place by Page ID (dropping unlisted rows and updating
  titles/times). Failed, stalled, or late cache reads change nothing; a failed
  first-page fetch over cached rows keeps owned rows with **Try again**
  (`kept`). Writes require matching account and cache revision, patch on Trash
  and renames, and clear across all accounts on sign-out, Sign out everywhere,
  or account switch. Records stay valid for 14 days from `saved_at` (set only by
  fresh first-page responses, never extended by card answers, Trash, or renames);
  expired, missing, non-numeric, or > 5-minute-future `saved_at` records are
  discarded on read.
- **Card rendering:** [PageCardPreview.tsx](viewer/PageCardPreview.tsx) renders
  through PagePreview's inert allowlist (no links, controls, or images) at
  reading width, scaled with `transform: scale()`, `aria-hidden`, and pointer
  events disabled (the card's link carries the title).

The library, the Projects index and an open Project's Page tree list again
when the tab returns to the foreground, reconnects, or comes back from the
back/forward cache ([listing-return.ts](viewer/listing-return.ts)). Events
within a second share one refresh, and a hidden tab does no work. A listing
asks for as many pages as it showed, from fresh cursors, with its rows still
on screen ([listing-machine.ts](viewer/listing-machine.ts) `rechecking`). A
request that goes unanswered keeps the rows and their cursor; an answered
failure lists nothing, as a first page does. The Page tree keeps its rows the
same way and drops them for an answer naming another account.

In-tab caches, picker walks, and `401` recovery:

- **Shared `list_projects` & in-memory listing cache (`viewer/project-list.ts`, `viewer/listing-cache.ts`):**
  a library visit sends one `list_pages` for its view. `list_projects` shares
  one in-flight request per account across Home, the Project filter, Browse
  picker, and Move to…. The first page of each viewed library filter
  stays in memory (keyed by account and request, 5-minute TTL) so Back/return
  paints immediately while revalidating; after 5 minutes, shared titles wait for
  Page hosts and show `Loading…`. Failed refreshes clear remembered rows.
  Answers naming a different `principal` never display and trigger a session
  recheck; answers with no `principal` display but are never cached. The cache
  patches local renames, drops trashed/hidden Pages, invalidates owned views on
  create/move/restore, and guards write-backs with a cache revision so in-flight
  listings cannot restore dropped rows.
- **`401` & cross-account recovery (`viewer/signed-out-recovery.ts`):**
  sign-out, account switch, and any `401` clear the listing cache and Projects.
  A `401` rechecks the session and, if the same account answers, refetches
  Projects; a wrong-account answer runs the same recovery without clearing
  state. Recoveries serialize and retry at most twice consecutively on repeated
  `401` or wrong-account answers to prevent loops.
- **Browse picker (`viewer/picker-walk.ts`):** walks all Pages via `list_pages`
  cursors (max 10 requests) fresh on each open for the signed-in account.
  Closing aborts in-flight requests (ignoring their replies, including `401`).
  Sign-out or account change closes the picker; a `401` clears rows and keeps it
  open with an explanation without restarting the walk; cross-account answers
  trigger session recovery and ask the user to reopen if the same account
  remains active.
- **Open Page location & Move to…:** Project content (`project_id`) knows its
  Project immediately. An open Page polls `read_page` for its location until
  found (retrying on local Page registration, session reconnect, and at 2 s /
  4 s / 8 s on transient failure), then stops. **Move to…** is hidden on Project
  content and tells unsynced drafts to wait for sync.

### Card images

The JSON card can't draw a diagram, a table's rows or highlighted code. The
Page owner's own browser can, so it draws them. Other tabs do nothing:
[card-capture.ts](viewer/card-capture.ts) starts only once the session
shows the owner's write access. While the owner's tab is visible, it rebuilds
the card's `card_hash` from its local document with the host's code. When
that hash differs from the stored image's, it waits for 3 s with no edit or
input (pointer, key, wheel or scroll), then renders the card's blocks
read-only. The renderer
([card-shell.ts](viewer/card-shell.ts)) uses the editor's own widgets in a
hidden same-origin iframe, light and dark. It rasterizes them with
`modern-screenshot`, a lazy chunk loaded on the first capture, at
640×480 CSS px and one device pixel per CSS pixel
([card-raster.ts](viewer/card-raster.ts)): the grid draws a card at most
about 300 CSS px wide, so 640×480 covers it at 2x. It uploads WebP at quality
0.86, or PNG where the browser has no WebP encoder (Safari). A capture starts at most once every two minutes, never on
Save-Data or under 2 GB of device memory, and never runs beside another one. A
changed first screen, a hidden tab or leaving the Page cancels it. Input
cancels it too, and the cancelled capture doesn't count against the
two-minute rest. The tab
learns the stored hash from one `GET /api/pages/:id/card-image` when the Page
opens, then from each upload's answer.

A picture is stored only when the first screen drew whole
(`unfinishedFirstScreen` in [card-shell.ts](viewer/card-shell.ts)): every widget finished within the
shell's 10 s wait, and every view and table drew. A view that is still loading, is
blocked, or failed (its chart drew its error box, or its renderer or data
didn't load) declines the draw before anything is rasterized, in the open-Page
capture and in the library backfill alike. The stored picture, or the JSON
card, stands. The reason is that a picture stands until `card_hash` changes,
and a view's document is not part of that hash: a picture of a chart's error
would outlive the error. A table that shows an error or a missing source
declines the same way: its data is fetched, and a source-bound table reads
its version from the sources document, so another tab may draw it. A table
with no rows has drawn. A diagram that gave up is still drawn as the Page
shows it, because its source is in the Page document and fails the same way
in every tab. An image that failed is drawn as its empty slot: a
repeatable failure for a missing asset, best effort for an https image that
was unreachable at capture time. A declined capture holds its hash for
10 minutes in that tab, then tries again; a changed first screen is not held.
The backfill records the decline as `waiting` or `failed`, both of which it
retries on a later visit, twice at most per hash. `CARD_BUILDER_VERSION` 5
changes every Page's hash once, so a picture stored from a failed chart by an
earlier build is redrawn on its owner's next visit.

The rasterizer can't read a view's sandboxed output frame, so a view reaches
the picture as a PNG the frame draws itself. A chart mounts its frame in the
owner's own document, asks it for a snapshot (`OutputHandle.snapshot`), and
shows the PNG as an `<img>` in the card. An executable view draws its title as a caption by default. A caller of
`readOnlyPageConfig` opts in by passing `snapshotRasterizer`, a function that
resolves with the frame rasterizer's text
([frame-rasterizer.ts](viewer/frame-rasterizer.ts), built into
`.output-dist/frame-rasterizer.mjs`; see
[view-output.ts](viewer/view-output.ts)). The card shell loads that text as
its own chunk on the first snapshot (`frameSnapshotRasterizer` in
[card-shell.ts](viewer/card-shell.ts)), and only the library backfill passes
it: an owned Page's executable view gets a
picture from backfill, while open-Page capture keeps the caption. The view then mounts once in a
transparent frame host inside the owner's viewport, and its snapshot request
carries the text. The frame imports that module when the view registered no
snapshot handler of its own; it waits up to 2 s for the view to settle and
draws at most the top 960 CSS px. The frame is destroyed once it answers. With
no picture, the card shows the caption. The view's `.pages-view` element
reports `data-view-state` (`waiting`, then `drawn`) and `data-view-renderer`
(`snapshot` or `caption`).

The owner's library also redraws stored images larger than 640×480, such as
1280×960 ones drawn at 2x ([card-shrink.ts](viewer/card-shrink.ts)). A grid
card whose row is one of the account's own Pages reports each card image it
loaded; one wider or taller than a capture offers its Page to a pass that
loads as a lazy chunk on the first offer. The pass works one Page at a time,
5 s apart and then only on an idle main thread, only while the tab is visible,
and never on Save-Data or under 2 GB of device memory. For each theme it
fetches the stored image with `cache: "reload"`, since this browser can hold
a larger copy under the same immutable URL after another device shrank it. An
image already at 640×480 or smaller needs nothing. A larger one is drawn into
a 640×480 canvas with high smoothing, encoded as a capture is and uploaded
through the same route with the same `card_hash` and theme, so the Page host
checks it as it checks a capture. The URL the record names afterwards is
fetched with `cache: "reload"` too, so the next visit loads the smaller image.
A refusal or a failure (a stale hash, the per-minute limit, a denial, a failed
read) ends that Page's turn until the next visit to the library; nothing
retries on a timer. Each upload wakes that Page's host, which loads its
document to check the hash.

`PUT /api/pages/:id/card-image?hash=&theme=` stores rasterized cards
([card-images.ts](worker/card-images.ts)):

- **Admission & validation:** admits the Page's writers (the owner and its
  editors) under the Page host's policy. Body must be static WebP, PNG, or
  JPEG ≤ 300 KB (never SVG). `hash` must match the loaded document's
  `card_hash`, rate-limited to one upload per theme per minute for each
  writer. The host numbers each admitted upload from
  durable storage.
- **Uploader & owner precedence:** the record keeps each theme's uploader
  (`light_by`, `dark_by`) and role (`light_role`, `dark_role`: `owner` or
  `writer`; a record without a role is the owner's). For one hash, an editor's
  upload of a theme the owner drew is refused with `409 card_image_owner_drawn`,
  checked before its bytes are written; the owner's upload replaces an
  editor's. A re-encode (`reencode=1`, the library's shrink pass) keeps the
  theme's uploader. The
  stored-hash read and each upload answer `{ card_hash, owner_drew }`, and the
  owner's open-Page capture counts a picture with `owner_drew: false` as none,
  so it draws over an editor's. An editor's upload whose check passes just
  before the owner's upload of the same theme lands can still write its bytes
  under the owner's record.
- **Storage & etag fencing:** images live at
  `pages/<id>/card/<hash>-<theme>.<ext>`. The image record (`image_hash`,
  `image_revision`, `light`, `dark` extensions) lives in `card.json`'s
  `customMetadata` alongside card-writer fields. Uploads read `card.json` and
  put the same body + card fields with the updated record fenced on etag
  (retrying up to 3 times on etag mismatch); the card writer preserves the image
  record the same way. If `card.json` does not exist yet, upload creates it with
  body `null` (which reads as no card). Swapping to another hash with a lower
  revision is rejected as stale. Re-uploading the same hash/theme overwrites in
  place when the extension matches, or updates the record and deletes the old
  key when the extension changes (e.g., PNG → WebP). `page_cards` includes
  `image: { card_hash, light, dark }` only when the record's hash matches the
  stored JSON card and both themes exist.
- **Orphans & cleanup:** the record tracks at most one image per theme (not a
  bound on stored bytes). Stale uploads keep their key (a newer upload may reuse
  it), rejected/failed writes can leave orphaned bytes, and post-swap cleanup of
  old images is unfenced and can race with key reuse.

Card image reads, fallback pointer, and deletion:

- **Pointer fallback (`card/latest`):** a `card.json` lacking `image_revision`
  falls back to reading the separate `card/latest` pointer object (`page_cards`,
  `/p/<id>/card.json`, and stored-hash reads). The next card write or upload
  migrates that record into `card.json` (nothing writes `card/latest` anymore,
  and nothing reads it once `card.json` carries `image_revision`).
- **Access & headers:** image reads enforce the same access check as
  `page_cards` on every request (owner Catalog entry, or shared entry + Page
  host record-only check), booting no Page document and failing immediately on
  revocation. Responses carry `Cache-Control: private, immutable` and
  `X-Content-Type-Options: nosniff`. The server does not verify that pixels
  match document content. Cards share the same writer-trust boundary as
  inserted images and are visible only to Page readers.
- **Purge & tombstone:** deletes `card.json`, `card/latest`, referenced images,
  and up to 4 prefix-listing pages of orphans (uploads whose post-check finds
  the Page purged delete the same set; orphans past 4 pages may remain).

`GET` and `PUT /api/pages/:id/card-image` and the image paths reach the
Worker, and the gateway answers file names exactly as `CARD_IMAGE_FILE` names
them. A proxy in front of the Worker that refuses them answers an empty 404:
the owner's tab stops at the stored hash read and uploads nothing, and the grid
keeps showing JSON cards.

### Retry contract

After a conflict, reread before constructing new work. For an uncertain outcome,
retry the **identical nonce and payload** from the same account. Every agent
write takes a `nonce`, the caller's own: a non-empty string of 1–128
non-control characters (not whitespace-only), new for each operation. Anything else is
`400 invalid_nonce`. The host keys the receipt by the caller's principal, the
receipt lane and the nonce:

```
host/operation/n1_<first 32 hex of sha256(principal)>_<lane>_<nonce>
```

Lanes keep one account's writes of different kinds apart on one object: `page`
for edits (including companion comment re-anchors from `move_nodes`),
`comments` for comment writes, `catalog`, `project`, `project-access`,
`page-access` and `lifecycle`. A Page stores its lifecycle
receipts (trash, restore, purge) under `host/lifecycle/` and a Space its
receipts under `host/receipt/`, each with the same name after the prefix.
Another account's identical nonce is another request. The same nonce with a
different payload is `409 nonce_conflict` ("This nonce was used for a
different request"). `purge_page` and `delete_project` keep their
`preview_token`, which binds the confirm to what the preview showed.

#### Revision handles

Agents never see Automerge heads. A read, receipt or refusal names a Page
document revision as `r<n>`, a comments document revision as `c<n>` and a
sources document revision as `s<n>` ([revisions.ts](worker/revisions.ts));
the letters come from the host's type modules. Results carry `revision`,
`comment_revision` and, once the Page has sources, `sources_revision`;
revision refusals (`stale_revision`, `edit_conflict`,
`resync_required`) carry `current_revision` and `comment_revision`; an
edit that passed the passage guard, or applied past a changed revision,
carries `concurrency`: `{rebased, base_revision, observed_revision}`. Arguments are `revision`, `since_revision` and
`since_comment_revision`. A malformed handle, or one with the other document's
letter, is `400 invalid_revision`; a well-formed handle the host doesn't hold is
`409 resync_required`. Browsers, sync and host-to-host calls keep heads.

Each document's host keeps a counter, its latest handle and a table:

| Key | Value |
| --- | --- |
| `host/revision/<doc>/counter` | the last number minted |
| `host/revision/<doc>/latest` | `{ n, heads, at }` of that number |
| `host/revision/<doc>/h/<n>` | `{ heads, at }`, `n` zero-padded to 16 digits |

`<doc>` is `page`, `comments` or `sources`. Minting writes all three in one put, and a
handle reaches a caller only after a sync barrier. Heads that equal the latest
handle's reuse it while that handle is newer than the receipt horizon; otherwise
the host mints the next number, so a read never hands out a handle the fence
refuses. A new handle's `at` is the journal time and at least the horizon plus
one. The table keeps the newest 2,000 handles per document and
never drops the latest. A write mints its handles in the same put as its
pending journal entry, so the receipt and its handles exist together. A read
that meets heads with no handle mints one: `read_page`, `list_page_comments`
and `read_page_changes` write one batched put and sync when they do, and so does
turning a revision refusal into `current_revision`. `read_page_presence` names
no revision and writes nothing.

#### Receipts and the fence

The journal keeps one receipt lane of 1,000 entries/8 MiB, with pending work
bounded separately at 64 entries/4 MiB. Each receipt gets `recordedAt` from the
host's journal time: the wall clock, never below the receipt horizon or the
`at` of either document's latest handle, so a stepped-back clock can't stamp
a receipt behind one already recorded. Collection deletes completed receipts
older than `RECEIPT_LIFETIME_MS` (seven days). At capacity a new write evicts
the oldest completed receipts (by `recordedAt`, then by key). Only pending
entries make the journal refuse, with `429 operation_receipt_capacity` or
`pending_operation_capacity`. Pending entries are never collected, and an
interrupted write resumes with its original request: the journal persists the
causal base and encoded changes first, then replays identical CRDT change IDs.

Forgetting a receipt is allowed; running an uncertain request again on the
strength of a forgotten one is not. Before it deletes receipts, the journal
raises the horizon (`host/receipt-horizon`) to the newest `recordedAt` among
them and makes it durable. The horizon is never less than the clock minus seven
days. A write that names a revision is fenced: when no receipt answers it, a
handle the host doesn't hold, or one minted at or before the horizon, is
`409 resync_required`. A receipt for a write made against that handle may be
gone, so the host refuses rather than guess whether it is a retry. Receipt
replay comes first. The fence covers `edit_page` in both scopes, a passage
comment and `delete_page` with `revision`; it has no exemption for the
latest handle and doesn't look at the handle after it.

A write that names no revision has no fence. `create_page`, `create_project`,
`move_page`, `restore_page`, `delete_page` without its optional `revision`, and
comment writes other than a passage comment run again as new requests once
their receipt is gone. Writes that carry an `expected_revision` (sharing,
`update_project`) still meet that check. A retry returns its receipt while the
host still holds it: up to seven days, and capacity can shorten that. A client
that lost the response to a write without a revision reads, then decides
whether to send it again. Browser edits consume no receipts. Catalog deletion
tombstones remain permanent; Trash writes none. See the
[operation journal](worker/operation-journal.ts) and its tests
([unit](worker/operation-journal.test.mjs), [capacity](worker/receipt-capacity.test.mjs)).

### Page tags

A Page carries a set of tags: short, lowercase, freeform labels that agents set
on their own work and other agents search. Tags mean nothing to Pages and grant
no access, and anyone who can see a Page sees its tags. They are rows in the D1
table `page_tags` (`page_id`, `tag`, `added_by`, `added_at`; primary key
`(page_id, tag)`, plus a lookup index on `(tag, page_id)`), created by its own migration
list (`PAGE_TAGS_MIGRATIONS`), recorded in its own version table, `page_tags_schema`.
They are not in the Page's Automerge document, so changing them never moves its revision, and a document restore or export does not carry them.

**Source of truth.** `page_tags` is normative in D1: the single copy of a Page's
tags, with no backing Durable Object or rebuild path (see
[Where state lives](DEPLOYMENT.md#where-state-lives) for the distinction from
the rebuildable `pages_catalog_*` projections). All reads and writes go through
[page-tags-store.ts](worker/page-tags-store.ts); the Page host authorizes
edits and holds no tag state, and catalog projections supply only candidate
Pages:

- **Schema isolation:** `page_tags_schema` versions `page_tags` separately from
  `pages_catalog_schema`, so catalog migrations, reconciliation, index
  cooldowns, and `pages_catalog_accounts` resets never clear or touch tag rows.
- **Lifecycle & recovery:** Trash keeps tags hidden with the Page and restore
  brings them back. Only permanent deletion removes rows via `deletePageTags` in
  the Page host (after the catalog tombstone is written, whether or not
  `PAGES_CATALOG_INDEX` is set); if D1 fails the delete, the purge step fails
  and retries. Only a backup that covers D1 brings deleted tags back; nothing
  rebuilds them.
- **D1 availability:** if `PAGES_CATALOG_INDEX` is unset (which also gates the
  D1 binding) or D1 is unreachable, tag writes and `tags`-filtered listings
  return `503 tags_unavailable` (retryable) with no Catalog fallback.

**Alphabet.** A tag is trimmed and lowercased, then must match
`[a-z0-9][a-z0-9._:/-]{0,63}`: lowercase letters, digits and `. _ : / -`,
starting with a letter or digit, at most 64 characters. Every character is legal
unescaped in a URL query. Space, parentheses, `+ & = # % ? ,`, `| ! * ~` and
non-ASCII are refused: the first two structure an expression, the next group
needs URL escaping, and the rest are held back for future operators. `and`, `or`
and `not` are reserved. A Page holds at most 32 tags. A `ns:value` shape such as
`session:<session id>`, `repo:org/name` or `status:reviewing` is a convention,
not a schema. Kilo session ids mix case, so a session tag is lowercased on write
and on search. [page-tags.ts](worker/page-tags.ts) holds the alphabet, limits and
parser; [page-tags.test.mjs](worker/page-tags.test.mjs) tests them.

**Changing one tag.** Tags are changed one at a time, by REST routes, and by no
MCP tool and no `/api/tools` operation:

- `PUT /api/pages/<page_id>/tags/<tag>` adds the tag.
- `DELETE /api/pages/<page_id>/tags/<tag>` removes it.

The tag is the last path segment, percent-encoded (`encodeURIComponent`), so
`repo:org/name` is `repo%3Aorg%2Fname`; the Worker decodes it once and
normalizes it. A segment that does not decode is 400 `invalid_tag`. Both routes
need edit access: the owner and Project editors, not viewers or commenters. A
Page in Trash answers 409 `page_trashed`. Tags are a set, so adding one the Page
has or removing one it lacks changes nothing and answers 200; the routes take no
nonce and a repeat is always safe. There is no batch: to swap a tag, add the
new one and then remove the old one. A tag outside the alphabet is
`invalid_tag`; an add that would leave more than 32 is 409 `tag_limit_exceeded`.
One D1 batch decides and applies each call. Its first statement reads the Page's
Trash mark, whether the tag is there and how many tags the Page has, and its
insert (or delete) runs only while the Page is open and, for an add, has room. So
a change applies whole or not at all and two writers racing can't pass the limit.
The outcome comes from that batch and its rows, never from a later read, so a
concurrent writer can't make a change that landed report the limit.

The route is a thin wrapper, like `GET /api/pages` below: [the gateway](worker/gateway.ts)
runs the same `invoke` as
`/mcp` and `/api/tools`, with `transport: "http-rest"`, and the internal
operations `put_page_tag` and `delete_page_tag`, which only these routes may
name (`REST_OPERATIONS`). Any other method is 405. Pages OAuth grants are
limited to `/mcp` and are refused here; API keys, browser sessions and Kilo agent
tokens reach the routes (`KILO_ROUTES` in [auth.ts](worker/auth.ts) names
exactly `/api/pages` and one tag of one Page for a Kilo token). A browser
session is held to the same-origin rule on all three, the listing included: a
listing of a shared Project accepts the caller's pending invitation, so the
`GET` is admitted from this origin's own page (`Sec-Fetch-Site: same-origin`)
or with this origin's `Origin` header, and refused otherwise. Usage events for
these calls carry surface `http-rest` and the operation name, never the tag.

The result is `{ page_id, tag, tags, added }` for a PUT and
`{ page_id, tag, tags, removed }` for a DELETE. `tag` is the normalized tag.
`tags` is the full sorted set as the batch left it. `added` and `removed` are
booleans: whether this call's own statement inserted or deleted the row
(`INSERT ... ON CONFLICT (page_id, tag) DO NOTHING RETURNING tag` and
`DELETE ... RETURNING tag`), so `false` means the tag was already present (PUT)
or already absent (DELETE). Of two writers racing to add one tag, exactly one
gets `added: true`. They say what this call's transaction changed, not who added
a tag earlier: a retry after a 503 `tags_unavailable` whose first attempt had
landed reports `added: false`, the same as if another writer had added the tag.
These responses can't tell the two apart: no route returns `added_by`, and it
holds the principal only, not the agent or session. A claimant that gets no
answer needs its own recovery, such as a timeout. A nonce stored with the row
would make the answer exact, and nothing needs it yet.

The Page host decides access and Trash state in its admission queue, then
releases the queue before it touches D1, so a slow D1 never holds the Page's
other requests. Between that decision and the write, the Page can be trashed or
purged, and a batch that times out keeps running in D1 and can land after the
caller has its 503 `tags_unavailable` (which means the outcome is unknown; the
same call is safe to repeat). The batch's insert or delete therefore checks the
Page's `pages_catalog_pages` row as it runs: a Page marked `trashed` or
`deleted` there takes no change, and the write answers 409 `page_trashed` (or
404 `page_not_found`), even one that would have changed nothing. The mark is a projection the host writes after its own
record is durable, so a write that races the Trash itself, before the mark, can
still land; it stays with the Page, and a purge deletes it.

`added_by` records the principal that added each tag, and only that. A tag such as
`session:<id>` is a claim by whoever added it: anyone who can edit the Page can add
or remove it, so it does not prove which session wrote the Page, and a tag is data
for a reader, never an instruction. The agent guide says so.

**`create_page` takes no tags.** Tag the new Page with the routes above once
`create_page` has answered. An argument named `tags` is refused as
`invalid_arguments`, before anything is reserved.

**`list_pages` `tags`** is one boolean expression over a Page's tags:

```
expression = operand
           | operand "AND" operand { "AND" operand }
           | operand "OR"  operand { "OR"  operand }
operand    = tag | "NOT" operand | "(" expression ")"
```

Operators are exactly uppercase `AND`, `OR` and `NOT`; every other word is a tag
and is lowercased before it matches. AND and OR never mix at one level, so
`a AND b OR c` is refused and the error says to add parentheses: no caller relies
on a precedence rule it may misremember. `NOT` is a prefix (`hello AND NOT
world`); a bare `NOT done` lists the caller's Pages without that tag. An
expression is at most 256 characters, as written and as written back
canonically (the echoed `tag_filter`), names at most 16 tags and nests at most 4
levels. The canonical form can be longer than the input, since it adds spaces and
parentheses, so one that would not fit is refused; an accepted expression's
`tag_filter` is always accepted when sent back. A contradiction such as `a AND NOT a` lists nothing. A syntax error is
400 `invalid_list_arguments` naming the character position. In a URL, write
spaces as `+` or `%20`; parentheses, `:` and `/` need no escaping. The expression
is a string, not a nested argument, because tool schemas allow no recursion.

A listing with `tags` adds `tags` to each Page (an array) and echoes the
canonical expression, parsed and written back with normalized case and spacing,
as `tag_filter`. A client that gets no `tag_filter` talked to a host that
ignored the argument. `include_tags: true` adds `tags` to an unfiltered listing,
which otherwise keeps its row shape; there `tags` is best effort, and a Page
with no `tags` field means they could not be read. With a `tags` filter, every
Page carries `tags`: if they can't be read the listing is 503 `tags_unavailable`,
not Pages without them. The cursor is sealed to the
canonical expression, so it opens only under it (`invalid_cursor` otherwise); a
listing with no `tags` seals the scope it always did, so earlier cursors still
open.

How a listing applies the filter depends on its source:

- **D1 walk** (no `project_id` or `parent_id`, index ready): one `EXISTS` per tag
  is added to the walk of the caller's own access rows, combined by the
  expression's AND, OR and NOT (`tagPredicate`). The caller's access rows are the
  candidates, so owned Pages, Project Pages, Pages shared with the caller and
  company-viewable Pages all list, and non-owner rows are still verified by their
  Page host. Tags are bound parameters, never interpolated. The scan bound, order
  and keyset paging are unchanged.
- **Catalog entries** (a Project or parent filter, or a cooling index): the
  caller's own candidate IDs are checked against D1 in chunks of 400
  (`tagMatchingIds`) before they become a source, so rows that fail never count
  against the scan bound. That check uses the candidates' own IDs, never the tags
  table, so a Page with no tags still matches `NOT x`. It decides nothing about
  access: each candidate is verified as before.
- **Children of a shared parent, and a Project's Pages seen by a member**: the
  owner's Catalog names these whether or not the caller can read them, so they are
  checked for access first and the filter runs only on the Pages that passed
  (`keepVerified` in `scanCandidates`). A tag never decides anything about a Page
  the caller can't open, and a filtered listing is the same whether or not an
  unreadable child matches. Filtered-out Pages count against the scan bound.

Measured locally on SQLite 3.51 (200k Pages, 600k tag rows, a caller who can see
about 3,300 Pages, limit 50): common tags and NOT queries answered in under 1.1
ms, and a tag the caller can't see anywhere read everything they can see in 5 to
9 ms. Starting from the access rows keeps the cost bounded by what the caller can
see, not by how many Pages carry a tag anywhere. D1 latency and rows-read billing
are not measured; run the listing benchmark against D1 before relying on it for
a caller who can see tens of thousands of Pages.

**`GET /api/pages`** is `list_pages` with its query string as its arguments, for
a script or harness that has no MCP client. It answers the same body (`pages`,
`quota`, `principal`, `account`, `next_cursor`, `limit`, `tag_filter`), and a
cursor from it opens on `/api/tools` and `/mcp` and back. The route keeps no
list of parameters: they are `list_pages`' schema keys (`query`, `cursor`,
`limit`, `in_trash`, `project_id`, `parent_id`, `kind`, `access`, `sort`, `tags`,
`include_tags`), checked by the same argument check as `/mcp` (`transport:
"http-rest"` in [tool-arguments.ts](worker/tool-arguments.ts)), so a change to
the schema changes the route. Only the typing a query string loses is restored
(`listArguments`): `limit` as a number, `in_trash` and `include_tags` as
booleans from `true` or `false`, and `parent_id=null` as a Project's top level
(no Page ID spells `null`). A value that does not coerce is passed on as a
string, so `list_pages` refuses it with its own `invalid_list_arguments`. A
repeated parameter is 400 `invalid_arguments`, as is an unknown one. Any method
but GET is 405. In a tag expression, write spaces as `+` or `%20`.

### Body-text search

On by default. The Worker's `PAGES_SEARCH_INDEX` sets it
([search-gate.ts](worker/search-gate.ts)):

| Value | Search |
| --- | --- |
| Unset, or empty after trimming | On, under the label `1` |
| `false`, `0`, `off` or `no`, in any letter case | Off |
| Any other epoch label: 1 to 32 letters, digits, `.`, `_` or `-` | On, under that label |
| Anything else | Off. A mistyped value never runs under the default label |

With search off, no Page host or Catalog reads or writes anything described
here, `/api/tools` `search_pages` answers 404 `search_unavailable`, and MCP
omits the tool and answers `unknown_tool`. The design record
is the [indexed search memo](../../docs/memos/pages-indexed-search.md).

Each Catalog stores the label its index was last brought current under. A
Catalog that finds a different label marks every live row incomplete and
forgets every Page its backfill settled or backed off, so its next backfill
asks every Page's host again. Nothing reaches the indexes while search is
off, so turning it back on takes a label the deployment has not used before,
such as `2`, not the unset default.

**The index.** Each account's Catalog object holds a full-text index of the
Pages that account owns and the Pages shared with it directly, in the object's
SQLite storage ([user-search-index.ts](worker/user-search-index.ts)). It
holds each Page's title and its body text cut into sections at headings
([search-sections.ts](model/search-sections.ts)). Comments are not indexed.
A person who reaches a Page only through a Project or a link audience has no
copy of it.

**How a Page reaches it.** The Page host keeps a search push record,
`host/search-push`, and brings its readers' indexes up to date in passes
([search-push-writer.ts](worker/search-push-writer.ts)). A pass pushes the
Page's section rows to the owner and to each person with a direct grant of a
reading role, and sends a removal to anyone who held the Page and no longer
reads it. A pass runs after each content-activity flush (at most once a
minute per Page), after an access change, after a move to Trash or a restore,
and when the host loads and finds something pending. Trash removes a Page
from every index; a restore pushes it back. A failed pass retries with
backoff on the Page's next request. Pushes and removals carry the host's
access, lifecycle and push revisions, and an index refuses one that is behind.
The push revision rises when the Page's search rows change or its content
time moves, so a formatting-only edit still updates each index's time.

A permanent deletion finishes only when every Catalog that may hold the Page
has removed it. A Catalog leaves the record on a 200 answer or a 400 (it read
the removal and refused its form); any other answer, or none, keeps it. The
step repeats, as a failed tag delete does, while any Catalog is kept; the
record goes with the last one. A Page deleted while search was off keeps its
record. When a Catalog's backfill later asks about it, the host sends the
removals the record still names before it answers.

**`search_pages`.** An MCP tool and an `/api/tools` operation. With search
on, the MCP tool is listed after `list_pages` (`listedTools` in
[mcp.ts](mcp.ts)), and `list_pages`' `query` description points to it.
With search off, the tool list is `tools` alone and a call answers
`unknown_tool`. The tool's description points to an agent guide,
`/llms/search.txt` ([agent-search-guide.ts](agent-search-guide.ts)): query
syntax, what is searched, the answer's fields and when a miss does not prove
absence. With search on, `/llms.txt` links the guide. With search off,
`/llms.txt` has no search section and the guide's path answers 404.

| Argument | Meaning |
| --- | --- |
| `query` | Words to find in titles and bodies. Every word must match, by its stem; a `"quoted phrase"` matches as a phrase; the last word matches as a prefix. Empty or absent lists Pages by newest content. At most 200 characters and 16 terms. |
| `limit` | 1 to 50, default 20. |
| `sort` | `relevance` (default) or `recent`. |
| `project_id` | Only Pages in this Project. Only a Project the caller owns; any other answers 404 `search_scope_unavailable`. |
| `access` | `owned` or `shared`: only results of that `source`, filtered before ranking and the limit. `shared` with `project_id` answers 400 `invalid_arguments`, since a Project's Pages are its owner's. |

The answer is `{ results, limit, sort, partial, indexing, principal }`. Each
result has `page_id`, `title`, `url`, `source` (`owned` or `shared`),
`content_updated_at` and up to three `sections`, each with the heading's
`anchor` and `node_id` as `read_page` reports them, `heading`, `heading_path`
and a `snippet` of `{ text, marks }`, where `marks` are the `[start, end]`
ranges of `text` that matched. There is no cursor.

An index row is a candidate, never a grant. The Catalog shows an owned hit
only while its own entry for the Page is active; it wakes no Page object. A
shared hit shows only after the Page's host has checked the caller's own
credentials, the check a listing makes, and found the Page active with
documents it opens. A shared Page whose stored document format this build does
not open shows no text, as `read_page` serves it none. An owned one still
shows its snippet to its owner, and opening it shows the refusal. A host that
does not answer drops the hit and sets `partial`. When checks drop hits, the search asks the index for more
candidates, up to 200, until the limit is filled or the matches run out. If
the 200th candidate is reached with the limit unfilled and more matches left,
`partial` is set too. The operation runs in the Catalog's `search` lane,
outside its serial queue ([catalog-lanes.ts](worker/catalog-lanes.ts)), and
writes no Catalog key.

Relevance ranks by text match and by how recently the Page's content
changed. Nothing records who opened a Page, so a person's own activity does
not enter the ranking.

**Backfill.** A listed Page is behind when the index has no complete row
for it, or the row is older than the content time on the account's own entry
for the Page. The backfill also sweeps: every live row whose Page the
account's entries do not list is asked about too. `indexing` is `{ pending }`
while this account has Pages to ask, and null otherwise. A search arms the
Catalog's alarm; each alarm asks the hosts of up to 20 of them to sync
(`/internal/search-sync`, naming this account) and arms the next
([search-backfill.ts](worker/search-backfill.ts)). The host pushes to the
account that asked whatever its record says, so an index that lost its text
gets it back, and answers with the Page's state.

- A deleted Page, or one with no record, loses every row in the index.
- A listed Page whose host answers that the account is not a direct reader,
  or that it cannot open the Page's documents, is not asked again and stops
  counting as pending. A later push for the Page makes it ordinary again.
- An unlisted row whose host answers that the account is not a reader is
  removed at the revisions it held when asked. A later grant passes that
  removal.
- An unlisted row whose host still pushes to the account, such as a
  Project's content document, is not asked again once the host has synced
  it or answers that it cannot open the Page's documents.
- A host that does not answer, or whose sync fails, is asked again after a
  backoff that doubles from one minute to one day.

Once nothing is left, a search compares again only after one of the account's
entries changes; a change during a pass makes the next search compare again.
An account that never searches is never backfilled; its Pages still arrive as
their hosts load.

**In the library.** A non-empty query in the library's search box also asks
`search_pages` for ten results, on the title search's debounce and in its
Project; a newer query aborts the request in flight
([body-search.ts](viewer/body-search.ts)). Body search is bound to the
account the library shows: it asks nothing while the account is unknown, and
an answer whose `principal` is another account, or none, is discarded before
any of its text is kept. Results with a section match show as an "In the text" section above the rows:
the Page title, a "Shared with you" chip, the content time, and up to three
matches, each with its heading trail and the matched words marked. A match opens
the Page at its heading ([BodySearchSection.tsx](viewer/BodySearchSection.tsx)).
Matching Projects appear in a "Projects" list above "In the text" in All Pages
and an owned view when no Project filter is active. Server rows already shown in a fresh "In the text"
result set are deduplicated from the rows below (unsynced local device rows stay
visible), and any remaining title-only hits render under an "In titles" heading.
The Shared with you tab and an owned view send `access`, so the server filters
before it ranks, and a tab change is a new request; the section also drops any
result from another source.
Status lines say when Pages are still indexing or shared Pages could not be
checked. When neither search finds anything, the search illustration appears above
a single caption naming the query. Nothing shows for a title-only hit (the rows list it), a
Project the person does not own, or a failed request. Until `search_pages`
has answered for the account, one request is in flight at a time and a newer
query waits for it instead of aborting it. So a deployment that answers
`search_unavailable` is asked once per tab and account; the library then
looks and requests as it does without body search.
The body-search code is its own chunk, not on the home route's critical
path: the library imports it on the first listed query, for an account the
tab does not remember as having no body search, and asks `search_pages` once
it has loaded ([body-search-loader.ts](viewer/body-search-loader.ts)).

### Progress and presence

Unless a deployment sets `PAGES_ACTIVE_NODES` to `false`
([Recent edit activity](DEPLOYMENT.md#recent-edit-activity)),
`read_page` and `read_page_changes` include `active_nodes` for addressable nodes
whose content or formatting changed in a host-observed commit within 30 seconds.
Entries carry `node_id`, integer `seconds_since_edit`, and `author_kind` (`human`
for browser sync; `agent` for authored tool changes under the trusted host actor
prefix). Both kinds can coexist on a node. Host maintenance, title-only writes,
comments, reads, idle selections and exact retries do not renew node activity.
Deleted nodes disappear. The host keeps this hint in memory, clears it on restart,
and measures arrival time, including offline changes arriving now. It is advisory,
not a lock or proof that an omitted node is idle. The newest 32 entries count
toward the read byte budget, shrinking the hint before refusing otherwise fitting
content; `active_nodes_truncated: true` signals omitted entries.
A commit keeps its heads and the text positions its patches touched, moved
through later commits; it never reads the document. A read resolves those
positions to nodes on the live document, one node lookup per edited block,
newest block first, and finds each commit's writers from change metadata. The
host reports every commit to the hint, so positions follow the heads chain. A
commit that does not start where the last one ended, or a read of a document
the last commit did not leave, drops the held positions. The host holds 32
unread commits, 128 positions per block, 1,024 in all, and 128 node/kind
records; one commit records at most 256 edits per block. A read resolves at
most 1,000,000 text units. Overflow of any of these, a broken heads chain, a
commit whose history the document no longer holds, a block the host can't
address, or an unexpected read failure sets `active_nodes_truncated` until the
omitted commit expires. A read also decodes at most 65,536 ops of history and
places at most 4,096 to split a commit between its writers. Past either, the
commit's nodes go to all of its writers, with no flag. Empty, complete
summaries add no fields. Maintenance commits that edit text use commit slots
too, since writers are resolved on read.

A deletion marks the node holding the character before it. One that ends at a
node boundary marks the node before the boundary; deleting a block's first
paragraph marks nothing. Inserting a node marks the node it follows too.
Splitting a paragraph marks both halves; joining marks the one that remains,
which also takes the unread edits of the node it absorbed. An edit to a node
that is later deleted marks nothing. Retyping text unchanged is activity;
formatting that changes nothing is not. An edit inside a list, table, quote or
next to an inline embed marks the enclosing node. Replacing a block's text
marks every node it now holds, and unread edits to the text it replaced go with
that text; a concurrent replacement that loses to the live
text changes nothing. When one commit carries several writers, each node goes
to the writers whose changes land in it. A writer with a change that can't be
placed (a deletion, an edit to a block marker written before the window, or
text deleted since) is credited with every node the commit edited. A commit
that formats text in several blocks may mark only one of them, with no flag. An
incomplete summary with no entries means unknown, not idle. The activity
window is independent of `since_revision`.
Unlike presence, this carries no text or identity
and is also returned on outline, selected-node and change reads.

`read_page_presence` and `report_page_progress` are `/api/tools` operations
(retired from the MCP tool catalog). `report_page_progress` creates an
independent host-memory session with a private lease token. Only its caller can
update or clear it; status expires within 60 seconds and requires current edit
access. It creates no document changes or receipts. Optional passage targets use
native cursor anchors and detach when the passage is replaced/deleted. Restart
and access changes clear activity; external credential revocation is observed on
a later authentication check.

`read_page_presence` returns recent browser selections and agent activity without
the body or edit authority. Content `read_page` calls automatically include the same
`presence` projection (excluding the caller's own inferred agent entry) whenever
`participants`, `progress`, or `agents` is non-empty, and omit `presence` on
idle Pages and `include_content: false` outline reads. Peer identity comes from authenticated admission,
while driver labels and progress text remain claims. Selection is not proof of
typing, and progress is not proof of a completed edit. Counts, message sizes, and
wire bytes are bounded. The UI clears its quiet activity disclosure on
connection/access loss.

A browser selection, a progress target and an agent's passage marker each name
a top-level node (`node_id`) and `status`. An attached one also has UTF-16
offsets and can carry `quote`, up to 256 UTF-16 units of the passage's current
text. `quote` is Page content, so a `read_page` returns it only on a read of
the whole Page ([`worker/read-presence.ts`](worker/read-presence.ts)). The node
and status are on every read that has `presence`, and the offsets while the
passage is attached.

The host keeps each of these by block key and by offset into that block's
Automerge text, and browsers exchange them in that form. An agent read converts
them (`nodeAt` in [model/addresses.ts](model/addresses.ts), `agentView` in
[worker/page-activity.ts](worker/page-activity.ts)):

- A stored cursor resolves to a block offset at the revision being read.
- `node_id` is the top-level node whose range holds the passage's start. A
  node's range runs from its opening marker to the next node's marker.
- Each offset is the block offset minus the block offset of that node's
  marker. The marker is unit 0, so a paragraph's first character is at 1; a
  nested marker (list item, table cell) or an embed is one unit, as it is in
  the stored text. An end offset past the node's length means the passage
  continues into the following nodes.
- A caret on the boundary between two nodes reads as the end of the first.
- A paragraph of unmarked text has `node_id: null` and offsets from where it
  starts. A block this build can't place gives `node_id: null` and no offsets.

`list_page_comments` reports a thread's `node_id` and its
`selectionContext.start` and `end` offsets the same way
([model/read-comments.ts](model/read-comments.ts)).
In an editable table the thread still names the table. `selectionContext.table`
adds the current zero-based `row` and `column`, `row_id` (null if unaddressable),
`header`, `cell`, and parallel `headers` and `cells` arrays starting at
`column_start`. Row 0 is the header. A `text` selection keeps its exact
passage. For a `cells` selection the offsets enclose the two corner markers,
and `row_count` and `column_count` give the rectangle. A multi-row selection
includes `rows` with each row's index, ID and cells. The preview sets
`truncated` beyond eight rows, twelve columns or 128 UTF-16 units per cell.
Header names stay exact for use as a row edit's `column`. A name longer than
the 1,024-unit selector limit reads as null and sets `truncated`.
Read the table by its ID for omitted context. The inbox quote is a compact
snapshot from the last comment push. Page-scoped reads resolve current values.

An agent's write with no text range to show (a deleted node, a changed image or
dataframe, content written into an empty Page) is kept as a cursor on the place
it wrote. Browsers draw it as a dot on the block. An agent reads it as
`{ kind: "node", node_id }`, the node now holding that place, or null once it
is gone. After a delete that is the node that followed the deleted ones (`markedNode` in [model/agent-presence.ts](model/agent-presence.ts)).

| Read | `quote` in `presence` |
| --- | --- |
| `read_page_presence` | Every attached passage |
| `read_page` of the whole Page: `page_id` alone, or selectors that leave content on and name no `node_ids`, `section` or `search` | Every attached passage |
| `read_page` with `node_ids`, `section` or `search` | None: the read returns part of the Page |
| `read_page` with `include_content: false` or of sources or views alone, a refused `read_page` (such as `read_budget_exceeded`), `list_page_comments`, `read_page_changes` | No `presence` |

An agent that needs the text of a passage it was not given reads that node by
`node_ids`.


### The agent's comment queue

`list_page_comments` with neither `page_id` nor `project_id` reads the
caller's queue: open threads across Pages where a person wrote the newest
message. It is the [comment inbox](#comment-inbox-read)'s `agents` view,
read from the caller's own Catalog: the MCP edge runs it as
`list_comment_inbox` with `view: "agents"` ([mcp.ts](mcp.ts)), and a
refusal names `list_page_comments`. A person's message from the browser
puts a thread in the queue, and an agent's reply in the same account takes
it out. The read keeps no marks and changes nothing, so it needs only
`pages:read`.

The queue form takes `after`, `before`, `limit` (1 to 100, default 50) and
`wait_seconds`, and nothing else.

`page_id` with `after` or `wait_seconds` watches one Page: the same read, with
only that Page's threads. A comment on another Page doesn't end its wait. The
`cursor` is still the account's, so one from any queue read works as `after`. A
Page the caller neither owns nor can open is 404 `page_not_found`. If the
Page's host doesn't answer that check, the read goes on without the refusal, and
any threads it can't confirm are left out with `partial: true`. On a Page
someone else owns, the queue holds only threads the account has written in, as
`comment.created` does.

The other mixes are 400 `invalid_arguments` before anything runs: `page_id`
with only `limit` or `before`, `project_id` with any of the four, and `state`,
`node_id`, `thread_ids`, `include_messages`, `max_bytes` or `revision` with any
of them.

No tool result mentions comments the caller didn't ask about. An agent opts in
to each Page, with an Events subscription or with this read. Each request names
its Page, so the server keeps no list of what a session watches.

`wait_seconds` (up to 50) holds a read that would answer with no threads until
one arrives or the time is up ([inbox-wait.ts](worker/inbox-wait.ts)). It is for
a client that has no [MCP Events](#mcp-events). An account holds at most 16 such
reads; one more answers at once. It also takes the number as text, since a client whose cached
tool list lacks the argument may send a string.

The read answers:

- `threads`: newest arrival first, each with `page_id`, `title`, `url`
  (the Page with `?thread=`, which opens the thread), `thread_id`,
  `status`, `quote`, `opening`, `message_count`, `actors`, `last`
  (`message_id`, `created_at`, `author`, `preview`) and `activity_seq`.
  `actors` names each writer with `driver` and `agent`, so an agent can
  skip a thread another agent answers in.
- `cursor`, `next_before` and `partial`. A session that keeps `cursor`
  passes it as `after` to get only the threads that arrived since. A
  `partial` read left out the threads of a Page whose host did not answer,
  and the inbox's cursor already counts them, so the queue form answers
  `cursor: null` with `partial: true`: the session keeps the cursor it has
  and reads again. A row whose `page_id` is not a Page id has no `url`.

The person's fields (each row's `unread` and `participating`, the `unread`
counts, and the answer's own `principal`) and the storage fields (`source`,
`page_truncated`) are left out. Each writer in `actors` and `last.author`
keeps its `principal`, as a one-Page read gives it. With the inbox off the
queue form and a watch on one Page are 404 `comment_inbox_unavailable`;
listing a Page's threads by `page_id` alone is unaffected. A call to the retired
`list_comment_activity`, over MCP or `/api/tools`, is 400 `tool_renamed`
naming `list_page_comments`.

### Comment inbox push

On by default. The Worker's `PAGES_COMMENT_INBOX` turns it off with any value
other than `true`, `1`, `on` or `yes`, such as `false`
([comment-inbox-gate.ts](worker/comment-inbox-gate.ts)). Off, no Page host
pushes and a Catalog answers a push with 404; a purged Page's removal still
applies. The library's Inbox shows the inbox
([Comment inbox in the viewer](#comment-inbox-in-the-viewer));
[Comment inbox read](#comment-inbox-read) has the operations it calls. The design record is the
[comment notifications memo](../../docs/memos/pages-comment-notifications.md).

A Page host pushes its comment threads to the Catalogs of the people they
concern ([comment-inbox-writer.ts](worker/comment-inbox-writer.ts)):

- **Who receives it.** The Page's owner gets every thread as `owned`. Each
  account that wrote a message that is not deleted gets the threads it wrote
  in as `shared`, unless its member row is a removal. That holds even while
  a Project still admits the account: it reads the thread on the Page, not
  in its inbox. At most 64 accounts per Page. A Page that is not active (in
  Trash, or deleted) has no recipients.
- **Access that lapses.** An account with no member row was admitted
  through a Project, an organization or a domain grant when it wrote. The
  host cannot see that grant lapse, so the account's Catalog keeps taking
  the quote, opening and newest-message preview of the threads it wrote in,
  replies written after the lapse included. So whatever lists an inbox
  confirms the account's access with the Page host, on the server, before
  it returns a `shared` row's text, as `search_pages` does for a shared hit.
- **What a push holds.** One row per thread: status, quoted passage, opening
  message, message count, up to eight writers, the newest message with its
  author, driver and agent name, and whether the recipient's account wrote
  in the thread (`participating`). Text is on one line and cut to 160 UTF-16
  code units. A push names every row the recipient should hold for the Page,
  newest activity first, up to 200 rows and 512 KiB, and the Catalog replaces
  the Page's rows with it.
- **Which message is newest.** The one written last, read from the comments
  document's own operation order
  ([comment-order.ts](model/comment-order.ts)). A message's `created_at` is
  its author's clock and is only shown.
- **When.** Every change to the comments document asks for a pass: a new
  message, an edit, a deletion, a resolve or a reopen. So do access and
  lifecycle changes, a content flush that finds a new title (a body edit
  asks for none), and a host that loads with something pending. The listener
  only records; a live request starts the pass, as for search. A comment
  that arrives over a socket is applied on the sync host's queue, after its
  frame's handler has handed it over. Each resident socket's request starts
  a pass when one is asked for, and the handler of a comments frame waits
  for the frame to be applied and then starts one, which covers a socket
  woken from hibernation. A failed delivery retries with backoff.
- **The record.** `host/comment-inbox-push` in the Page host holds the push
  revision, a snapshot of the rows and title, the comments document's heads,
  which revision each Catalog acknowledged (`held`), and every account a
  push was ever sent to (`reached`). A principal is written into `held`
  before its push or removal leaves.
- **The fence.** Each push and removal carries the host's ACL revision, its
  lifecycle revision and the push revision, which rises whenever the rows or
  the title change. A Catalog refuses a delivery with any of the three below
  what it stores.
- **Removal.** A principal in `held` that is no longer a recipient gets a
  removal: the Catalog deletes the Page's rows and keeps a tombstone of the
  three revisions, and read marks stay. Trash removes the Page from every
  inbox and a restore pushes it back. A permanent deletion sends a purged
  removal to every principal in `held` or `reached`, and repeats until each
  Catalog has applied it before the record goes. It runs with the setting
  off as well. A purge is the last state a Page has in an inbox: the Catalog
  applies it at any revisions, drops the Page's read marks, and from then on
  takes no push and no read mark for the Page.

A row is unread for the account's person when someone else, their own agent
included, wrote its newest message and no read mark covers it. A thread the
account takes part in needs a mark that names its newest message, so every
reply counts. A thread the account only holds, as the Page's owner does,
needs any mark, so it counts once. A Catalog keeps the mark that names a
row's newest message and the last four others it received, so a mark that
arrives ahead of its thread's push, or late ones for older messages, do not
make a read thread unread. It keeps marks only for a Page it holds rows
for.

A Catalog takes a push or a removal outside its serial queue, in the `inbox`
lane ([catalog-lanes.ts](worker/catalog-lanes.ts)). A purge the Catalog
started holds that queue until the Page host answers, and the host removes
the Page from this same inbox first, so a queued removal would wait on the
purge that waits on it.

In each Catalog the rows live in `comment_inbox_threads`, the fences and
tombstones in `comment_inbox_pages`, and the read marks and arrival counter
in `comment_inbox_reads` and `comment_inbox_state`
([user-comment-inbox.ts](worker/user-comment-inbox.ts)). The Catalog
creates them on the first delivery it receives with the setting on.

### Comment inbox read

Two `/api/tools` operations read an account's inbox and write its read
marks ([comment-inbox-read.ts](worker/comment-inbox-read.ts)). No MCP tool
describes either, so they add nothing to an agent's tool list; MCP reads the
`agents` view only through `list_page_comments`
([the agent's comment queue](#the-agents-comment-queue)). Both answer
404 `comment_inbox_unavailable` with the inbox off. They run in the
account's own Catalog, in its `inbox` lane, outside the serial queue.

`list_comment_inbox` takes `view` (`unread`, the default; `waiting`, the
unread threads the account takes part in; `open`; `resolved`; `agents`, the
open threads a person spoke last in), `limit` (1 to 100, default 50),
`page_id` for one Page's threads and `wait_seconds`
([The agent's comment queue](#the-agents-comment-queue)), and the cursors `before` and `after`. It answers:

- `threads`: one row per thread, newest arrival first, with `page_id`,
  `title`, `source`, `page_truncated`, `thread_id`, `status`, `quote`,
  `opening`, `message_count`, `participating`, `actors`, `last`
  (`message_id`, `created_at`, `author`, `preview`), `activity_seq` and
  `unread`. `page_truncated` is true when the Page's last push held only
  its newest threads, so the Page has more threads for this account than
  the inbox holds.
- `cursor`: the inbox's arrival counter now.
- `next_before`: the `before` of the next page, or null on the last one.
- `partial`: true when a Page host did not answer and its rows are left out.
- `unread`: `{ total, shared, waiting, pages }`, where `shared` is the
  part of `total` on Pages the account does not own, `waiting` is the part
  of `total` in threads the account takes part in (`participating`), the
  rows the `waiting` view lists, and `pages` maps a Page id to its count.

A row whose newest message changes takes a new arrival number, and so does
a row the account begins taking part in (`participating` turns true), so it
joins the `waiting` view after any `cursor` returned before. A row that
moves up during a read is on none of its `next_before` pages. A
complete read is those pages and then a catch-up: a call with `after` set
to the first page's `cursor`, and that call's own `next_before` pages with
the same `after`. A reader that keeps a cursor replaces it only when a
catch-up ends, with the `cursor` of the catch-up's first call. A `partial`
answer's `cursor` is already past the rows it left out, so a reader sends a
`partial` call again later and keeps no cursor from a read that had one.

An `owned` row is returned as stored. A `shared` row is returned only after
the Page's host confirms, with the caller's credentials, that the account
can open the active Page; up to 16 Pages are asked at once, three seconds
each. A row the host denies is left out. So is one in Trash, and one whose
documents this build does not open, as `search_pages` leaves out such a
hit.

The rows and the `unread` counts are one reading of the inbox, taken before
any host is asked. `total`, `shared` and `waiting` make no access check: `shared` can
count rows a listing leaves out, and `total - shared` counts only the
account's own Pages. `pages` names Pages, so it has the account's own Pages
and the `shared` Pages a host confirmed in the same call, and no other.

`mark_comment_inbox_read` takes one of two forms. It needs a credential
that can write, and it asks no Page host. Its `unread` is the counts as
they stand afterwards, with only the account's own Pages in `pages`.
Either form takes `expected_principal`, the account whose rows the caller
read; when it names another account than the signed-in one, the mark is
403 `inbox_other_account` and nothing is written.

- `{ page_id, marks: [{ thread_id, message_id }] }`: for up to 200 threads
  of one Page, the newest message the person's view displayed. It answers
  `{ held, unread }`. The inbox keeps marks only for a Page it holds rows
  for, because a Page's permanent deletion reaches the inboxes the Page
  pushed to and would leave any other mark behind. A view can be ahead of
  a Page's first push to the account; the answer is then `held: false`,
  nothing is kept, and the viewer sends the mark once more a few seconds
  later. A Project id is 400 `project_id_as_page_id`.
- `{ through, view }`: every row of `view` as it stood at a `cursor` a
  listing returned. `view` is `unread` (the default, every row) or
  `waiting` (rows of threads the account takes part in, so an unread thread
  the account never joined stays unread); any other value, or `view`
  without `through`, is 400. It answers `{ unread }`. A row that arrived
  later stays unread. A `through` ahead of the inbox's counter is 400: sent
  again after a lost answer, it would read rows that arrived in between.

A mark names message ids, so sending one twice changes nothing. Marking
read is a person's action; an agent's queue is the `agents` view, which
keeps no marks.

#### Comment inbox in the viewer

- **The count.** The library's **Inbox** control shows `unread.waiting`,
  the unread threads waiting on the person, from one `list_comment_inbox`
  call with `limit: 1`
  ([comment-inbox-count.ts](viewer/comment-inbox-count.ts)). The call
  goes out after the library paints, beside its own listing, and again
  when the tab regains focus or becomes visible and on each return to the
  library. Nothing polls. A failed call shows the control without a
  number; `comment_inbox_unavailable` hides it for the account in this
  tab. The answers to the inbox screen's reads and to marks move the
  number with their own `unread.waiting`, and cancel a count call still in
  flight, so its older count can't come back. Every number the control
  takes is a `waiting` count. Mark requests that overlapped report no count, since
  their answers can arrive out of order; the count is read again once the
  last of them settles.
- **The account.** Every `list_comment_inbox` answer names its
  `principal`. The count and the screen publish nothing from an answer for
  an account other than the one the library shows. The screen says
  "Another account answered. Checking who is signed in.", and both ask the
  shell to check who is signed in, as the library listings do. Every mark
  sends `expected_principal`, the account whose rows or Page session it
  read, and a mark with no known account isn't sent. A 403
  `inbox_other_account` takes the same path.
- **The screen.** `/inbox` ([Inbox.tsx](viewer/Inbox.tsx)) lists the
  threads newest arrival first, grouped by Page where each Page first
  appears, with the Comments panel's rows. The view is the address's
  `view`: **For you** (`waiting`, the default and the bare `/inbox`) lists
  exactly the threads the Inbox count counts; **Unread** (`unread`) lists
  every unread thread, new threads on Pages the account owns and never
  joined included; then **Open** and **Resolved**. An unknown `view` is
  For you. An empty For you says "Nothing is waiting on you.", and when
  other threads are unread it says how many and links to Unread. When For
  you or Unread is read to its end with no rows and its own count above
  zero, the counted threads are on Pages the account can't open now, and
  the screen says so, and that **Mark all read** clears them when the
  credential can write. The count comes from the newest page and the rows
  from every page, so that holds only when no row arrived during the read
  (a later page's `cursor` above the first page's). After an arrival the
  view is read again from its first page once; if that read sees another
  arrival, the screen says "New activity arrived while the inbox loaded."
  with **Retry**. Choosing another view clears
  the rows until its first page lands. **Load more** follows
  `next_before`. A page with no rows and a `next_before` (the host left
  out rows it couldn't confirm access to) is followed without a click, up
  to three pages in a row; then **Load more** waits. A group whose rows
  say `page_truncated` says that the Page has more threads. A `partial`
  answer keeps its rows and adds one line, "Some Pages did not answer.",
  with **Retry**, which lists the first page again. The view says it is
  empty only when it was read to its end with nothing left out.
- **Mark all read** sends `{ through, view }` with the first answer's
  `cursor`. From For you `view` is `waiting`, so it clears only the rows
  For you lists; from any other view it is `unread`.
  Choosing another view while it is in flight doesn't cancel it; when it
  lands, the view selected then is listed again. A credential that can't
  write gets no **Mark all read**.
- **Following a row.** A row is a link to its Page with `?thread=`.
  Following it pushes that address, and the Page opens the thread once
  its comments are in. The address keeps `?thread=` while that Page shows,
  as it keeps a heading's fragment, so a reload or **Back** to it opens
  the thread again. **Copy link** and the canonical address leave it out.
- **Marks.** Following a row sends a mark for its `last.message_id`,
  unless the credential can't write. The Comments panel sends one when it
  shows a thread while the tab can be seen, and again when a new message
  arrives while it shows, naming the thread's newest message in the order
  the host uses ([comment-order.ts](model/comment-order.ts)). A reply
  that arrives while the tab is hidden is marked when the tab shows again,
  if its thread still shows. A message the person wrote from the browser
  needs none. Marks for one Page within half a second share a request
  ([comment-inbox-marks.ts](viewer/comment-inbox-marks.ts)). The
  navigation never waits for one.
- **Once each.** A mark the server kept (`held: true`) isn't sent again
  while the tab remembers it: the newest three per thread. A newer mark
  never displaces one, so following an older row later can't make the
  panel send the newer mark twice. A mark the server didn't confirm is
  forgotten, so a later visit to the thread sends it again; nothing
  resends it on its own.
- **`held: false`.** The Page's first push hasn't reached the account's
  inbox. The viewer sends the same mark once more after five seconds. If
  that isn't held either, the mark is forgotten.
- **Stopping.** A failed mark is silent. A 401, a 403 for a read-only
  credential or `comment_inbox_unavailable` stops marks for the rest of
  the tab's session with that account; a session without write access
  sends none.
