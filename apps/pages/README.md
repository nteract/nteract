# Pages

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/pages-logo-dark.svg">
  <img src="brand/pages-logo.svg" alt="The nteract notebook with a sparkle on its corner" width="96" height="96">
</picture>

The Pages mark lives in [`brand/`](brand/): `pages-logo.svg` for light
surfaces and `pages-logo-dark.svg` for dark ones. `shared/brand-mark.ts`
inlines copies for the tab icon and the header brand; edit the files, then
paste them there.

Pages is a rich collaborative document product for people and agents: prose,
images, diagrams, tables, task lists, interactive dataframes, and comments
anchored to passages. People write in the Wordgard editor. Agents read and edit
the same content over HTTP and MCP. Projects organize Pages. Code blocks display
source; notebooks execute it.

Pages is feature-complete; current work is polish and performance. Read
[AGENTS.md](AGENTS.md) before changing the document model, sync, or agent
tools.

## Documents

| Doc | Read it for |
| --- | --- |
| [AGENTS.md](AGENTS.md) | Contributor rules and workflow |
| [REFERENCE.md](REFERENCE.md) | Current host, viewer and tool behavior on `main` |
| [DEPLOYMENT.md](DEPLOYMENT.md) | Targets, release, rollback, operations |
| [UPSTREAM.md](UPSTREAM.md) | Direct Automerge sync and the Wordgard release Pages uses |

## Architecture

| Layer | Owner | What it holds |
| --- | --- | --- |
| Page document | Automerge | Title, a map of blocks keyed by ID, each with a fractional `position` and one rich-text object |
| Comments document | Automerge | Threads and messages anchored by cursors into the Page document |
| Wordgard tree | Memory only | `decode(spans)` of one block; the editor renders it, readers and export walk it |
| Page host | Durable Object | Admission, authorization, persistence, durable receipts, plain Automerge sync |
| Catalog | Durable Object (source of truth) + D1 projection | Per-account Page and Project entries, Trash, quotas. The D1 `pages_catalog_*` tables are a rebuildable index of them for listing and search |
| Page tags | D1 table `page_tags` (source of truth, no Durable Object) | Each Page's tags. Not a projection and not in the document; searched with `list_pages tags` |
| Agent edge | `/api/tools`, `/mcp` | Markdown and outline reads, node operations, idempotent receipts |

Each fact has one normative home: a Durable Object, or, for Page tags, quotas
and sign-in state, a D1 table. D1 also holds projections of the Durable Objects,
which can be rebuilt; see [Where state
lives](DEPLOYMENT.md#where-state-lives).

Browser replicas and UI state never confer access or prove durability. The host
decides both. Pages has its own documents; notebook `NotebookDoc`,
`CommentsDoc` and daemon rules don't apply.

Source layout under this directory:

| Path | Contents |
| --- | --- |
| `model/` | Document model, codec, Markdown edge, comments, node and mark registries |
| `viewer/` | Browser app and Wordgard binding |
| `worker/` | Page host, Catalog, auth, HTTP and MCP routes |
| `sync/` | Direct Automerge sync client, host, wire format, and storage |
| `shared/` | Code shared by viewer and worker, state machines |
| `scripts/` | Build, E2E harness, deploy, operator tools |

`@automerge/automerge` is nteract's build, not the npm release:
[`js/automerge-3.5.0-nteract.1`](https://github.com/nteract/automerge/releases/tag/js%2Fautomerge-3.5.0-nteract.1)
from branch `nteract/js-3.5.0` of nteract/automerge. It is 3.5.0 plus two
`updateSpans` fixes. Without them, every write to a block re-marked any mark
that spans several text runs, so writes to a block that was edited often got
slower each time. `package.json` names the tarball's URL and the root `pnpm-lock.yaml` locks
its sha512, so Pages runs directly against this Automerge build without
`automerge-repo`. Return to an npm release once one carries both
fixes ([automerge/automerge#1664](https://github.com/automerge/automerge/pull/1664)
and the run-merge commit on the branch); `model/span-write-cost.test.mjs`
fails on a release without them.

### Charts

`viewer/vega-chart.ts` renders Vega-Lite specs over caller-supplied datasets
(decoded `ColumnSet` tables or plain row arrays) inside `@nteract/output-frame`.
Each `view` node references a `pages.view` entry containing the spec and source
bindings ([viewer/wordgard-views.ts](viewer/wordgard-views.ts)). The chart
chunk (`viewer/view-chart.ts`) lazy-loads near the viewport, and Vega /
Vega-Lite (`viewer/vega-frame.ts`) load lazily from the library catalog
(`/catalog/<revision>/`) inside the cross-origin frame so no Vega code ships in
the main viewer or Worker bundles.

- **Cross-origin iframe isolation:** Charts run inside the same
  `sandbox="allow-scripts"` cross-origin `@nteract/output-frame` iframe as
  JavaScript views, using `vega-interpreter` under the frame's
  no-`eval` CSP and denying external URL loads.
- **Interactive charts:** Full Vega-Lite v6 interactivity is supported,
  including `params` (point and interval selections, `bind: "scales"` pan/zoom,
  bound sliders, dropdowns, radios, and checkboxes), hover tooltips, transforms,
  and multi-view compositions.
- **Comments, Maximize, cards, and previews:** Readers with comment access can
  use **Comment on chart** (beside Maximize) to open existing threads from the
  count or start a new thread. Maximize, grid card captures, and Published Link
  Previews request a bounded PNG raster snapshot over the output frame's
  MessagePort rather than injecting SVG into the authenticated main DOM.
- **Admission and budgets:** `shared/chart-spec.ts` enforces structural
  admission (plain JSON, depth <= 32, <= 64 KiB, Vega-Lite `$schema`, and named
  Page-source datasets with no `url`, inline `values`, or inline `datasets`).
  Datasets cap at 100,000 rows and 2,000,000 cells.

### Trusted components

`<Sparkline source="runs" column="pass" />` and
`<Stat source="runs" column="pass" agg="mean" />` draw inline, in prose and
table cells, with no iframe. `model/component-catalog.ts` declares each
component's attributes, `viewer/component-data.ts` computes what it shows, and
`viewer/wordgard-components.ts` draws it and follows its source.

- **Data:** `source` is a Parquet or CSV source on the same Page, read with the
  reader's own session. The tag grants no access.
- **Text:** `<Text source="runs" column="model" by="day" />` shows the last
  nonblank string. Use `agg="first"` for the first or `where="team=North"` to
  filter. `<Text channel="demo.team" />` follows a shared string. Values are
  plain text, with whitespace collapsed. Missing or mismatched values draw a dash.
- **Typography:** Text and Stat inherit the surrounding prose, heading or table
  style. Both accept `weight="bold"`, `weight="normal"` and semantic `color`.
  Use a heading for a prominent number, e.g. `## <Stat channel="demo.count" /> launches`.
- **Shared numbers:** `<Stat channel="demo.count" format="compact" />` follows
  the numeric value of a channel in this Page’s `pages.state` document. Set it
  from a linked view or with `set_view_state`. A missing, reset or nonnumeric
  value draws a dash. A view’s local default does not initialize the channel.
  A channel Stat accepts `format`, `weight` and `color`.
- **Storage:** every component is one `component` embed holding a name and flat
  string attributes, under the single `components` schema feature. Markdown
  writes accept only cataloged names and attributes. A stored name or
  attribute this build doesn't know is kept, and draws a placeholder rather
  than a value that ignores it.
- **Long series:** past 96 steps a line keeps each group's lowest and highest
  value, and a bar keeps the value farthest from zero. Neither averages.

### Sources inspector

The **Sources** item in the **…** menu and source names under a Page's title
open a read-only source inspector (sharing the comments dock on desktop, or a
sheet on phones). Selecting a source shows a preview (schema from footer
metadata in a narrow pane, or a Sift table when wider), live metadata, retained
revisions, and placed tables or views (including view inputs) with jumps
to each placement. The preview stays visible when switching between Connections
and Revisions, and search appears when a Page has multiple sources. Run
`pnpm run e2e -- sources-panel` to verify it against a local host.

## Run locally

Use Node 22.18 or newer, Git, pnpm, and the Rust toolchain with `wasm-pack`
([Contributing](../../CONTRIBUTING.md)). Pages is a
package in the root pnpm workspace, so install from the repository root, then
work from `apps/pages`:

```sh
pnpm install --filter @nteract/pages...   # from the repository root
cd apps/pages
pnpm run build
pnpm run dev
```

`pnpm install` installs the locked dependencies, including the pinned `workerd`
that dev and the browser E2E run Pages on; without the filter it installs
the whole workspace. Pages uses `packages/sift` from this checkout, and its WASM
is built, not committed. The build, typecheck and unit tests run
`cargo xtask artifacts ensure sift` first, which compiles it when its Rust
source changed and otherwise takes under a second. Rebuild and restart dev after
source changes. Dev
serves `http://localhost:9894`; `PAGES_PORT` picks another port.

Several servers, such as one per worktree, can run at once. Give each its own
`PAGES_PORT`, and one browser stays signed in to all of them. Cookies ignore
the port, so a local server puts its port in the name of its session cookie
(`serverSessionCookieName` in `@nteract/session`). On the default host,
`localhost`, each server also starts its own output frame on `127.0.0.1`, so
iframe views load on all of them. `PAGES_HOST=127.0.0.1` starts no local frame.

Some browsers, such as the one built into the Claude desktop app, keep a
sandboxed frame from reaching this machine. Views there fail with "Failed to
fetch dynamically imported module". Load the view libraries from an HTTPS
origin instead:

```sh
PAGES_LIBRARY_ORIGIN=https://draft.quill.pub pnpm run dev
```

That origin must already serve the same catalog, whose path is a hash of its
content (`dist/public/catalog/<hash>/`). A branch that changes the view
libraries has a new hash, so its views don't load this way until that catalog
is published.

`PAGES_HOST=127.0.0.1` serves the same server as `http://127.0.0.1:9894`. Use
it to connect a native MCP client that listens on `localhost` for its OAuth
callback, such as Claude Code. Pages refuses a callback on its own hostname,
because the browser would send the Pages session cookie there. A client that
listens on `127.0.0.1` needs the default, `localhost`. Sign-in and the `/mcp`
address follow the name: `http://127.0.0.1:9894/mcp`.

Metadata-based OAuth also needs public-only HTTPS egress. Local development
leaves metadata fetching disabled until that network boundary is configured;
see [Outbound requests](DEPLOYMENT.md#outbound-requests). Fixed-client OAuth
and local sign-in do not need metadata fetching.

Local sign-in uses a loopback-only OIDC issuer that a public deployment can't
enable. State persists under `dist/.cloudflare/state` and starts empty: Pages
saved by an earlier celld-based dev server stay in `dist/.celld`, which nothing
reads. To start over, stop dev and delete `dist/.cloudflare/state`. A Page records its storage
mode at creation; changing a persistence flag doesn't migrate local documents.
The notebook `cargo xtask dev` workflow doesn't start Pages.

The local issuer signs a browser in as `dev@localhost` (Local Developer). It
has more people to try sharing with: Alice, Bob, Dana, Priya, Sam and Ines,
and `quietfox7`, whose name is a handle that Pages leaves unnamed. To sign in
as one of them, open `http://localhost:9894/dev/oidc/accounts?next=/api/auth/login`
and choose. The browser keeps the choice for later sign-ins. `pnpm run dev`
prints the link.

`pnpm run seed` fills the running server with demo data, with no browser. It
signs in as those people and has them share Pages with `dev@localhost`:

```sh
pnpm run seed                          # every scenario
pnpm run seed -- shared                # one scenario
pnpm run seed -- --for alice@localhost # for another account
pnpm run seed -- --origin http://localhost:9912
```

It reads `PAGES_PORT` like `pnpm run dev`, works on a loopback origin only,
and makes nothing twice when run again. Scenarios are in
`scripts/seed-demo-data.ts`; `shared` fills Shared with you.

For a deployment with a passkey issuer, see [authsu passkey sign-in](DEPLOYMENT.md#authsu-passkey-sign-in).
It covers the Pages and issuer settings, the optional sign-in redirect on the
home URL, and connecting an MCP client with the same Pages account.

## Verify changes

From `apps/pages`:

```sh
pnpm test
pnpm run build
pnpm exec playwright install chromium firefox
pnpm run e2e
```

`pnpm run e2e` builds once, then runs each curated browser suite in turn against
its own loopback workerd with temporary state and a per-suite timeout. Name
suites to run a subset (`pnpm run e2e -- wordgard sharing`);
`pnpm run e2e -- --list` shows them, including opt-in suites that run only
when named. Each suite's log, workerd log, report, and screenshots (failure
screenshots and HTML included) land in `test-results/e2e-<timestamp>/<suite>/`.
Any failure exits non-zero. `PAGES_E2E_RETRIES=1` reruns a failed suite once in
a fresh fixture and reports a pass on retry as flaky; more flaky suites than
`PAGES_E2E_MAX_FLAKY` (default 1) also fail the run. Each suite's result is
appended to `results.jsonl` and `summary.json` as it finishes.

The Pages workflows get Sift's WASM from `.github/actions/sift-wasm`, which
caches it under a hash of its source. The release workflow compiles it instead.

The Pages experiment workflow runs pnpm install, typecheck, the unit
suite in shards, and the Pages build. One of its jobs builds and checks the
release package without publishing it. The separate Pages browser E2E workflow
runs on relevant pushes to `main`. Add the `ci:pages-e2e` label to run it on
a PR and on subsequent pushes while labeled. It installs the locked
dependencies, which include workerd, installs Playwright's Chromium and Firefox with system
dependencies (Firefox runs only the `output-frame-firefox` suite), runs
`pnpm run e2e` with one retry and a flaky budget of one, and always uploads
`test-results/`. Before promoting a build, confirm both workflows are green for
the exact source SHA. On a fresh Linux runner, install browser system
dependencies with `pnpm exec playwright install --with-deps chromium firefox`.

The sharing suite (also `pnpm run test:e2e:sharing`) builds Pages and starts an
isolated workerd process on an available loopback port. Three browser profiles use the real local OIDC
code/PKCE flow to test invitations, viewer/editor roles, edits, promotion,
downgrade, revocation, reload, and reconnect. Generated API keys exercise the
normal validator, MCP, ACL, and sync paths through a test-only provider response.
That fixture rejects external fetches and is absent from the production entry;
it does not qualify Anaconda's live provider or key issuance.

E2E state and credentials are temporary; existing `dist/.dev.vars` and
`dist/.cloudflare` are not reused. Reports, screenshots, and logs remain under
`test-results/sharing-<timestamp>`.
`PAGES_E2E_OUTPUT` selects the output directory, and `--skip-build` reuses a build.

Run targeted browser checks from `apps/pages`. `pnpm run e2e` runs all of these except
the latency check, which records timings without gating, and the opt-in
build-update check.

| Check | Command | Server lifecycle |
| --- | --- | --- |
| Company-domain access | `node scripts/local-sharing-e2e.mjs --domain-view` | Starts an isolated fixture |
| Browser uploads and image permissions | `node scripts/local-sharing-e2e.mjs --images` | Starts an isolated fixture |
| MCP file import, insertion, and retries | `node scripts/local-sharing-e2e.mjs --mcp-images` | Starts an isolated fixture |
| Collaborative checkboxes | `node scripts/local-sharing-e2e.mjs --task-lists` | Starts an isolated fixture |
| Live tables: an agent's edits reaching two open tabs, a second Page, a chart and cards over the same rows, the table's own page with history and undo, 1,686 rows, deletion, and a phone | `node scripts/local-sharing-e2e.mjs --live-tables` | Starts an isolated fixture |
| Admission codes, host restart, and reconnect to Saved | `node scripts/local-sharing-e2e.mjs --admission` | Starts and restarts an isolated fixture |
| Reload prompt after a deploy under an open tab | `node scripts/local-sharing-e2e.mjs --build-update` | Starts an isolated fixture and swaps its build |
| Trash, restore, and permanent deletion | `node scripts/local-sharing-e2e.mjs --trash` | Starts an isolated fixture |
| Removed access hides the local copy across a reload, with its download | `node scripts/local-sharing-e2e.mjs --revocation` | Starts an isolated fixture |
| A commenter comments but can't edit; a forged sync edit of another author's message is refused | `node scripts/local-sharing-e2e.mjs --commenter` | Starts an isolated fixture |
| Projects over MCP and browser, Home and library mobile layouts, library tabs/filters/sort/groups, breadcrumbs, Project Trash/restore | `node scripts/local-sharing-e2e.mjs --projects` | Starts an isolated fixture |
| Dashboard shell, >5 Project overflow popover + slot promotion, Project banner sizing & `Add Page`, header search dedup, Trash zero-shift, active pill hover, and dark-mode Inbox (1280/860/390px) | `node scripts/local-sharing-e2e.mjs --dashboard` | Starts an isolated fixture |
| `list_pages` `content_updated_at` after MCP and browser edits | `node scripts/local-sharing-e2e.mjs --content-activity` | Starts an isolated fixture |
| Library grid cards in light/dark/phone layouts, shared visibility, and null removal | `node scripts/local-sharing-e2e.mjs --cards` | Starts an isolated fixture |
| Render links: `edit_page` `set_view` returns `preview: { url, expires_at, hint }` over MCP and `read_page` with `render: "link"` returns a whole-Page link (a browser session gets neither), exchange for the scoped cookie in a fresh browser, connect, open the sync socket, refuse a second exchange, no peer profile; save an unplaced view and open its `preview.url` directly, update it and open the new `preview.url` to verify the changed output; the render page settles a Page with every widget kind drawn, source-backed ones included, stays in its allowed requests on every load, writes no storage, keeps its widgets after the socket closes, matches the open Page's text layout, reloads dark and as each of three placed views alone, fails `view_not_found` for an id no view has, and fails a spent link in a second browser (screenshots at the report's document height in the output) | `node scripts/local-sharing-e2e.mjs --render-link` | Starts an isolated fixture with `PAGES_RENDER_LINKS=true` |
| Boot preload timing for `/` and direct Page loads (WASM and editor chunks) | `node scripts/local-sharing-e2e.mjs --home-boot` | Starts an isolated fixture |
| Library grid LCP on Fast 4G (24 Pages, card images, first-click editor open; non-gating; env: `PAGES_LCP_RUNS`, `PAGES_LCP_PAGES`, `PAGES_LCP_HTTP=1.1`, `PAGES_LCP_OPEN=page`) | `node scripts/local-sharing-e2e.mjs --library-lcp` | Starts an isolated fixture behind an HTTP/2 brotli proxy (needs `openssl`); writes `report.json` |
| Click from the dashboard into 300 paragraphs with two independent module views (non-gating) | `PAGES_COLD_SCENARIOS=dashboard PAGES_COLD_THROTTLE=latency PAGES_COLD_IMAGES=0 PAGES_COLD_VIEWS=1 node scripts/local-sharing-e2e.mjs --cold-open` | 100 ms simulated latency, fresh context per run. Set `PAGES_COLD_VIEWS=plot` for two Plot charts. Compare `project-inline` with `project-shared` to use inline Plot code or a component copied from a Project. |
| Cold first open of a 300-paragraph Page on Fast 3G and 4x CPU (non-gating) | `node scripts/local-sharing-e2e.mjs --cold-open` | Starts an isolated fixture behind a brotli proxy; writes `report.json` |
| Standalone Vega-Lite chart renderer: CSP, tooltips, light/dark/phone, Maximize, `url()` blocking, hung-chart timeout, max-size timing (`PAGES_CHART_ENGINES=chromium,firefox,webkit`) | `node scripts/chart-smoke.mjs` | Builds and serves its own fixture page; no Pages server |
| Trusted `<Sparkline />` and `<Stat />` in prose and tables: drawing, live source updates, missing sources, themes and phone width | `PAGES_ORIGIN=http://localhost:9894 PAGES_SCREENSHOTS=/tmp/components node scripts/components-smoke.mjs` | Uses a running local server |
| Rich comment tables and drafts | `PAGES_ORIGIN=http://localhost:9894 node scripts/rich-comments-smoke.mjs` | Uses the running Wordgard fixture |
| Comments panel placement at 1920/1440/1100/800px | `PAGES_ORIGIN=http://localhost:9894 node scripts/comments-layout-smoke.mjs` | Uses the running Wordgard fixture |
| Comment review mode at 1440/800px: `J` navigation, Resolve and next, scroll lock and restore | `PAGES_ORIGIN=http://localhost:9894 node scripts/comments-review-smoke.mjs` | Uses the running Wordgard fixture |
| Schema-feature gate: unknown feature opens read-only and refuses tool writes | `PAGES_ORIGIN=http://localhost:9894 node scripts/schema-features-smoke.mjs` | Uses the running Wordgard fixture |
| Native table editing | `PAGES_ORIGIN=http://localhost:9894 pnpm run smoke:tables` | Uses the running Wordgard fixture |
| Passage edits and revision deltas | `PAGES_ORIGIN=http://localhost:9894 node scripts/passages-changes-smoke.mjs` | Uses the running Wordgard fixture |
| Reload banner placement, browser presence labels, leaving a final code block, checkbox indent | `PAGES_ORIGIN=http://localhost:9894 node scripts/editor-chrome-smoke.mjs` | Uses the running Wordgard fixture |
| Heading links: cold/warm scroll stability, late images, duplicate `#notes-1`, table links, copy `#`, cross-Page anchors, Back/Forward, and user-scroll cancel | `PAGES_ORIGIN=http://localhost:9894 node scripts/heading-anchors-smoke.mjs` | Uses the running Wordgard fixture |
| Page and Project links: glyphs, locked inaccessible links, hover cards, bare-link chits, keyboard/paste/copy/undo flows, and light/dark screenshots at 1280 and 390 px | `PAGES_ORIGIN=http://localhost:9894 node scripts/page-links-smoke.mjs` | Uses the running Wordgard fixture |
| Local creation and navigation | `PAGES_ORIGIN=http://localhost:9894 node scripts/navigation-smoke.mjs` | Uses the running Wordgard fixture |
| Editing, comments, links, diagrams, and recovery | `PAGES_ORIGIN=http://localhost:9894 pnpm run smoke:editor` | Uses the running Wordgard fixture |
| History growth and typing latency | `PAGES_ORIGIN=http://localhost:9894 node scripts/latency-smoke.mjs` | Uses the running Wordgard fixture |
| One keystroke, a hard line break, and one remote character through the Wordgard binding on 115 KB marked, 16 KB marked and 118 KB plain blocks, base revision against this checkout (records timings, gates on nothing) | `node scripts/binding-benchmark.mjs` | Node only, no server or DOM; `PAGES_BINDING_BASE` picks the base (default `origin/main`); writes `test-results/binding-benchmark.json` |
| The render report's readers on 100 KiB, 1 MiB and 5 MiB serialized documents (report last, forged start tags, near-miss start tags), the largest report, and `classifySnapshot` on a 12 MiB answer with a 5 MiB PNG; median and p95, and time per MiB to show the scaling (records timings, gates on nothing) | `TSX_TSCONFIG_PATH=tsconfig.runtime.json node --import tsx scripts/render-report-benchmark.mjs` | Node only, no server or DOM; `PAGES_RENDER_REPORT_SAMPLES` sets the samples (default 31); writes `test-results/render-report-benchmark.json` |
| The `active_nodes` hint: `ActiveNodes.changed` per commit, `ActiveNodes.read` with a full window pending, one 10,000-patch commit, one block's live node lookup, the envelope fit, and held heap, at 100, 1,000 and 10,000 nodes, median/p95 (records timings, gates on nothing) | `TSX_TSCONFIG_PATH=tsconfig.runtime.json node --expose-gc --import tsx scripts/active-nodes-benchmark.mjs` | Node only, no server; takes several minutes; writes `test-results/active-nodes-benchmark.json` |
| `list_pages` for 50 shared Pages with cold and warm Page hosts, p50/p95 (records timings, gates on nothing) | `node scripts/local-sharing-e2e.mjs --listing-bench` | Starts an isolated fixture and restarts it between cold samples; writes `listing-benchmark.json` |

Cold opens use HTTP/2 over TLS by default (requires `openssl`). Set
`PAGES_COLD_HTTP=1.1` for the previous plaintext proxy. Compare runs on the
same protocol. The cold-open `report.json` includes the negotiated protocol
on navigation and resources. `connectBeforeRequest` measures time from
starting discovery until the browser sends the request, including scheduling
and connection setup.

The report keeps raw runs and medians. `readable` marks the
opening text in the DOM. `currentContent` also requires the fixture’s typed
passage. Use `PAGES_COLD_SCENARIOS=reopen` for a dashboard click with a saved
copy that predates that passage. Set `PAGES_COLD_EDIT=1` for one extra trial
of the last scenario. It types into the disposable Page, records when the
character appears, and checks that the host received it. This includes driver
and focus time. Read-only samples run first.

For the two visible figures, `perView` times frame navigation, load, boot
message, mount and readiness from the same start as the text. `firstInteractive`
and `allInteractive` require both host readiness and a successful synthetic
click on intersecting fixture content. They do not measure physical input or
paint. Catalog requests use the driver’s clock. Compare the spread within each
frame, since cached requests count too. Frame 0 is the Page. Fast 3G runs
also time the same CPU loop in each frame before and after resetting CDP’s
slowdown. The loopback frame document can escape network throttling.

The editor checks exercise the same Wordgard path used by deployed Pages.

Choose one `local-sharing-e2e.mjs` feature flag per run. Its image importer fixture
supplies a synthetic ChatGPT download response; actual client file handoff needs
live verification. Synthetic browser tests also do not establish real OS IME,
mobile-keyboard, object-store failover, or deployment reliability.
