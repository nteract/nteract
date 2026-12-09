# nteract hosted notebook cloud

This app is a Cloudflare Worker for hosted nteract notebook rooms. The Worker
authenticates dev credentials, first-party browser app-session cookies minted
from OIDC, Anaconda API-key publishing/runtime requests, or anonymous viewer
connections; authorizes the principal through the D1 room ACL; stamps a trusted
`<principal>/<operator>` actor label; and routes `/n/:notebookId/sync` to a
Durable Object keyed by notebook id. Shipped surfaces include app sessions,
OIDC login, notebook list/dashboard, workstations, invites, access requests,
author profiles, runtime repair, OG images, pinned revisions, snapshot metadata,
snapshots, blobs, list-scale presence, daemon-mediated rooms, and live sync.
Experimental APIs and preview deployment resources retain explicit "prototype"
or "preview" labels.

For deployment, start with [DEPLOY.md](DEPLOY.md#choose-the-deployment-path).
Wrangler and the local celld exporter include this app's bindings. Managed
`*.runtimed.run` previews reconstruct configuration in `preview-infra`, so new
hosted capabilities can require a companion controller change. Local development
does not require that private repository.

The current Durable Object does not host kernels. It owns a `runtimed-wasm`
room host for each notebook's document set:

- **Sync and persistence:** Hosts `NotebookDoc`, `RuntimeStateDoc`, `CommsDoc`,
  and `CommentsDoc` (sidecar), syncs peers with typed-frame v4, rejects
  unauthorized Automerge changes before mutating the room, checkpoints the
  materialized document set in Durable Object storage, rewrites canonical CBOR
  presence through the shared helper, and tracks in-memory frame-budget
  telemetry for live sync traffic.
- **Viewers:** Use the normal sync exchange to materialize live room updates.
  The room host treats read-only peer state as a protocol hint and still rejects
  viewer-authored changes explicitly. No-op read-only sync control frames are
  acknowledged and delivered as protocol traffic, not persisted as room-event
  history.
- **Editors:** Write to the allowed `NotebookDoc` cell surface while notebook
  identity and metadata remain owner-only. Widget state writes live in
  `CommsDoc`; `RuntimeStateDoc` remains runtime-peer and room-host owned.
- **Runtime peers:** Sync kernel lifecycle, widget comm topology, output
  routing, and progress/output state for room-accepted executions into
  `RuntimeStateDoc`. They cannot create execution intent, edit `NotebookDoc`,
  rewrite trust/environment/path/project metadata, or acquire the frontend
  notebook editing API.

Hosted notebook URLs, snapshots, and publishing follow these contracts:

- **Latest views (`/n/:notebookId/:vanityName`):** Backed by `/n/:id/sync`
  rather than a separate materialized render document. Viewers join the live
  Automerge room as read-only peers, and editor+ connections use the same synced
  document for permitted edits.
- **Pinned revisions (`/n/:id/r/:headsHash`):** Immutable viewer that loads the
  persisted `NotebookDoc` + `RuntimeStateDoc` + `CommsDoc` Automerge snapshot
  set directly through `/api/n/:id/snapshots/:headsHash`,
  `/api/n/:id/runtime-snapshots/:runtimeHeadsHash`,
  `/api/n/:id/comms-snapshots/:commsHeadsHash`, and catalog revision metadata.
- **Snapshot publishes:** Validate that the documents load and that referenced
  output and widget blobs exist before recording the catalog revision. Missing
  runtime or comm snapshots, corrupt snapshot bytes, or missing blobs fail the
  publish request instead of advertising a broken revision.
- **Blobs and rendering:** Output blob refs stay host-neutral and map to
  `/api/n/:id/blobs/:hash` through the shared `BlobResolver` surface. The
  browser viewer bundle uses the shared notebook display components
  (`CellContainer`, `OutputArea`, `ReadOnlyCodeMirror`, `MediaProvider`), so
  published source, markdown, stdout/stderr, rich display data, widgets, and
  blob-backed renderer manifests go through the same isolated output renderer
  path as the desktop notebook.

## Live notebook listing

Notebook Home (`/n`) subscribes to `/api/notebook-home/events`. The Worker
authenticates the browser and routes it to a `NotebookHome` Durable Object
for that principal. The hibernatable WebSocket carries only `ready` and
`changed` invalidations; the browser fetches the authorized `/api/n` listing
on each invalidation. Every reconnect refreshes the snapshot, including changes
between the server-rendered bootstrap and subscription. Healthy connections
do not poll the listing. Connection leases require reauthentication every five
minutes, and heartbeats detect interrupted connections.

Creation, title changes, ACL changes, and account linking update a coalesced
`notebook_home_outbox` row in the catalog transaction via SQLite triggers.
Mutation requests attempt delivery immediately. The configured minute cron
retries pending deliveries, so a committed change survives a failed wakeup.
Deployments need the `NOTEBOOK_HOME` binding and scheduled handler enabled;
the celld configuration exports both. Migration `0010_notebook_home.sql` and
lazy schema initialization install the same triggers. Delivery failures emit
`notebook_home.delivery_failed` or `notebook_home.outbox_failed` logs.

D1 remains the catalog and access authority. The stream does not carry
notebook content, presence, or compute changes; those summaries are refreshed
when the listing is fetched. Continuous presence and compute updates are
outside this subscription's scope.

## Local dev

```bash
pnpm --dir apps/notebook-cloud typecheck
pnpm --dir apps/notebook-cloud test
pnpm --dir apps/notebook-cloud wasm
pnpm --dir apps/notebook-cloud build:viewer
pnpm --dir apps/notebook-cloud dev
```

`typecheck` runs `cargo xtask wasm-ensure-runtime` first so a clean checkout regenerates
the gitignored `runtimed-wasm` bindings before TypeScript reads them. Use
`pnpm --dir apps/notebook-cloud wasm` when you explicitly want a full
`runtimed-wasm` rebuild.

With Wrangler running:

```bash
pnpm --dir apps/notebook-cloud smoke
pnpm --dir apps/notebook-cloud smoke:hosted
pnpm --dir apps/notebook-cloud smoke:hosted:live
pnpm --dir apps/notebook-cloud smoke:hosted:collab
pnpm --dir apps/notebook-cloud publish:demo
pnpm --dir apps/notebook-cloud publish:fixture
pnpm --dir apps/notebook-cloud publish:live
```

`pnpm --dir apps/notebook-cloud dev` derives stable Wrangler HTTP and inspector
ports from the git worktree root, so parallel worktrees do not all bind to
`8787` and `9229`. The command prints the local base URL. Local smoke and
publish scripts derive the same URL by default; set `NTERACT_CLOUD_URL` to
target a deployed Worker instead. `NOTEBOOK_CLOUD_URL` remains accepted for
existing smoke commands. Use
`NOTEBOOK_CLOUD_WRANGLER_PORT` or
`NOTEBOOK_CLOUD_WRANGLER_INSPECTOR_PORT` only when you need an explicit local
override.

Local routes:

- `/` serves the sign-in shell; open notebooks through `/n/{id}/{vanityName}`.
- Notebook viewer: `http://127.0.0.1:<worktree-port>/n/{generated-ulid}/demo`

When a local test needs Worker secrets, copy
`apps/notebook-cloud/.dev.vars.example` to `apps/notebook-cloud/.dev.vars`.
That file is gitignored; keep real tokens and API keys there or in your shell
environment, not in scripts or docs.

### Running on celld instead of Wrangler

[celld](https://github.com/denoland/celld) hosts this Worker's Durable Objects,
D1, and R2 bindings outside Cloudflare. `scripts/celld-local.mjs` packages the
three Workers (app, output-document shell, renderer assets) as separate celld
projects under the gitignored `.celld-local/` and runs them with `celld dev`
on `127.0.0.1:9876`, `:9877`, and `:9878` with the local OIDC issuer enabled:

```bash
pnpm --dir apps/notebook-cloud build
node apps/notebook-cloud/scripts/celld-local.mjs start     # also: status | stop | restart | logs
node apps/notebook-cloud/scripts/celld-local.mjs workstation-start   # pairing-flow kernel host
```

Behind a TLS-terminating proxy that speaks plain HTTP to the Worker (celld
behind cloudflared, an ALB), set `NOTEBOOK_CLOUD_PUBLIC_ORIGIN` to the browser-
facing origin. Viewer links, the runtime peer's `cloud_url`, OG image URLs, and
the root redirect are built from it instead of `request.url`; the origin
allow-list includes it. `celld-local.mjs export` sets it from
`NOTEBOOK_CLOUD_CELLD_PUBLIC_ORIGINS`. Unset on Cloudflare.

The script header documents the celld constraints it works around (JSON config,
project-relative `main`/assets, one deployment per store, static WASM import).
Smoke and publish scripts target it with `NOTEBOOK_CLOUD_URL=http://127.0.0.1:9876`.

### Browser UI dev (`dev:browser`)

For Browser-driven UI polish, use the wrapper that prints a local auth bootstrap
URL:

```bash
pnpm --dir apps/notebook-cloud dev:browser
```

Open the printed `Browser auth:` URL in Browser. It points at
`/local-auth`, which is served only on loopback hosts and seeds the same
prototype auth localStorage keys the toolbar uses. The default identity is
`browser-editor` with owner scope so `/n` can list and create notebooks without
an external OIDC hop. Use `--user`, `--scope`, or `--next` to shape the session:

```bash
pnpm --dir apps/notebook-cloud dev:browser --user alice --scope editor --next /n
```

If viewer assets are already present, the wrapper reuses them. If they are
missing it runs `build`, which first ensures the generated runtime, Sift, and
renderer artifacts used by the Worker asset bundle. To force a fresh asset
build, pass `--rebuild`; to reuse the current assets, pass `--skip-build`:

```bash
pnpm --dir apps/notebook-cloud dev:browser --rebuild
pnpm --dir apps/notebook-cloud dev:browser --skip-build
```

The local bootstrap token is synthetic and useful only because the Worker
accepts dev credentials from `localhost`, `127.0.0.1`, and `::1` without an
extra shared secret. Do not use `/local-auth` for deployed prototype
credentials. For deployed preview smokes, keep using environment variables such
as `NTERACT_API_KEY` and `NOTEBOOK_CLOUD_DEV_TOKEN`; those values stay out of
URLs and browser-visible HTML.

### Startup profiling (`profile:startup`)

To measure creation through the first editable code cell, run this against a
built, running local Worker:

```bash
NOTEBOOK_CLOUD_STARTUP_ASSERT=1 pnpm --dir apps/notebook-cloud profile:startup
```

The harness creates disposable notebooks on loopback only, types a comment
without executing code, and checks it survives reopening. It reports five
samples each of cold creation (fresh browser context), warm reopening, and
warm creation. JSON on stdout includes catalog creation, navigation/resource
timing, viewer/WASM/room/sync milestones, first and stable editor readiness,
and toolbar transitions. The assertion flag checks for startup notice churn,
controls becoming disabled again, and browser errors. Set
`NOTEBOOK_CLOUD_STARTUP_RUNS` to change the sample count and `NTERACT_CLOUD_URL`
to select another loopback Worker.

To reproduce a room that accepts the connection before its document is ready,
set `NOTEBOOK_CLOUD_STARTUP_SYNC_DELAY_MS=2500` alongside the assertion flag.
The harness holds incoming NotebookDoc frames in order, starting with the first
such frame; session control and other document types flow immediately. It
asserts that frames were actually held for the requested interval, including
when a cached editor appears early. Each result records the requested delay,
buffered-frame count, and measured hold duration. Keep these synthetic-delay
samples separate from normal startup timings.

These timings exclude hosted network latency and OIDC, and do not restart the
Worker or browser process between samples. Create-to-editable adds API duration
to navigation timing; it excludes dashboard input and scheduling overhead.
The local catalog retains the timestamped probe notebooks.

### Protocol and WASM roundtrip smokes (`smoke`, `wasm:roundtrip`)

The `smoke` script proves:

- WebSocket upgrade on `/n/:notebookId/sync`.
- Durable Object room routing by notebook id.
- Dev identity stamping from `X-User` / `X-Operator` headers or `user` / `operator` query params.
- Presence CBOR rewrite to the server peer id and authenticated principal.
- Explicit rejection for malformed/non-CBOR presence payloads.
- Same-room typed-frame relay.
- Viewer-scope rejection for notebook writes.
- Viewer-scope rejection for blob, request, and pool-state writes.
- Explicit anonymous viewer identity (`anonymous:<session>/browser:<session>`).
- Local-only anonymous presence: accepted to the sender, not broadcast or persisted.
- Materialized room sync for real `NotebookDoc`, `RuntimeStateDoc`, and `CommsDoc` frames.
- Editor-scope allowed-cell edits are accepted, while notebook identity/metadata changes remain owner-only.

If the volatile frontend WASM package exists at `apps/notebook/src/wasm/runtimed-wasm`,
the deeper roundtrip smoke sends real `runtimed-wasm` Automerge sync payloads through
the Durable Object and verifies that a second `NotebookHandle` converges:

```bash
pnpm --dir apps/notebook-cloud wasm:roundtrip
```

Rebuild the volatile package with:

```bash
cargo xtask wasm runtimed --skip-renderer-plugins
```

`wasm:roundtrip` refuses to target a deployed Worker without
`NOTEBOOK_CLOUD_DEV_TOKEN` because deployed dev credentials must never travel in
URLs. Its JSON result includes `timings_ms` for owner seeding, ACL grants, peer
connection, and both Alice/Bob/anonymous convergence directions.

### Publishing fixtures, live rooms, and notebooks (`publish:fixture`, `publish:live`, `runt publish`)

`publish:fixture` defaults to `packages/runtimed/tests/fixtures/output_streaming`
and publishes a notebook revision with real `RuntimeStateDoc` output manifests:

```text
http://127.0.0.1:<worktree-port>/n/{generated-ulid}/output_streaming
```

Set `NOTEBOOK_CLOUD_FIXTURE=<fixture-dir>` and
`NOTEBOOK_CLOUD_NOTEBOOK_ID=<id>` to publish another fixture pair. If no
notebook id is provided, `publish:demo`, `publish:fixture`, and `publish:live`
generate a fresh ULID-shaped `NotebookDoc` id. The readable path segment is a
vanity name derived from the notebook title or filename stem when available,
and can be overridden with `NOTEBOOK_CLOUD_VANITY_NAME`.

`publish:live` exports a real synced notebook session through `@runtimed/node`,
uploads its `NotebookDoc` + `RuntimeStateDoc` + `CommsDoc` snapshot set, walks
the exported output and widget manifests for blob refs, uploads the matching
local daemon blobs, and verifies the catalog revision. By default it creates and
executes a small `ShadenA/MathNet` Polars notebook. Set
`NOTEBOOK_CLOUD_SOURCE_NOTEBOOK_ID=<id>` to publish an already-open live
notebook room instead.

The hidden `runt publish` CLI follows the same source-room idea but lets the
cloud allocate the hosted notebook id. It first posts the requested vanity name
and local source identity to `/api/n`, then uploads blobs and snapshot bytes to
the returned target:

```bash
runt publish --source-notebook-id <local-room-uuid> --vanity-name markdown-harness
```

For local `.ipynb` files, pass the path as `SOURCE`; the CLI opens it through
the daemon, derives the default vanity segment from the filename, and still lets
the cloud allocate the hosted id:

```bash
runt publish ./examples/markdown-harness.ipynb
```

Hosted publishing uses `NTERACT_CLOUD_URL` for the cloud origin and
`NTERACT_API_KEY` for bearer auth. `NTERACT_PUBLISH_URL`,
`NOTEBOOK_CLOUD_URL`, and `NOTEBOOK_CLOUD_PUBLISH_BEARER_TOKEN` remain accepted
aliases while the alpha publishing surface is settling. `NOTEBOOK_CLOUD_NOTEBOOK_ID`
only applies to the local npm publish scripts above; `runt publish` always asks
the cloud to allocate the hosted notebook id.

### Hosted render smokes (`smoke:hosted`, `smoke:hosted:live`, `smoke:hosted:source-room`)

`smoke:hosted` runs a headless Chromium check against the deployed
`notebooks.example.com` topic-viz notebook by default:

```text
https://notebooks.example.com/n/topic-viz/topic-viz
```

Install the Chromium browser once before running the hosted smoke from a fresh
checkout:

```bash
pnpm --dir apps/notebook-cloud smoke:hosted:install
```

It verifies that the hosted viewer renders the live-published code cell with a
runtime-derived execution count, that sandboxed output iframes expose expected
markdown and Sift notebook content, and that Sift's WASM sidecar loads from the
configured renderer asset origin with CORS. Latest notebook URLs are validated
through the live viewer path and catalog metadata; pinned
`/n/:id/r/:headsHash` URLs load persisted Automerge snapshot bytes rather than a
materialized render API. Override the target with
`NOTEBOOK_CLOUD_HOSTED_URL` or a positional URL argument. Set
`NOTEBOOK_CLOUD_SMOKE_SCREENSHOT=/tmp/notebook-cloud.png` to save a visual
artifact. Set `NOTEBOOK_CLOUD_SMOKE_REPORT=.context/smokes/topic-viz.json` to
persist the stdout JSON, or `NOTEBOOK_CLOUD_WRITE_SMOKE_REPORT=1` to write an
automatic report under `.context/smokes/reports/`. The JSON report includes
coarse `timings_ms` milestones plus
`performanceDiagnostics.resources_by_kind` for viewer document, viewer JS/CSS,
`runtimed-wasm`, output document frames, Sift WASM, notebook output blob fetches,
and pinned snapshot fetches when a pinned URL is tested. Use these diagnostics
to choose performance work before adding timing budgets.

For non-MathNet published notebooks, customize the hosted smoke expectations
with `NOTEBOOK_CLOUD_EXPECTED_SOURCE_TEXT`,
`NOTEBOOK_CLOUD_EXPECTED_EXECUTION_COUNT`, and
`NOTEBOOK_CLOUD_EXPECTED_FRAME_TEXTS`. Markdown cells and isolated output
renderers are checked as frame text because they render inside sandboxed output
documents. Frame texts can be a JSON string array or a `|`-delimited list. Set
`NOTEBOOK_CLOUD_EXPECTED_PAGE_TEXTS` only for text that should appear in the
parent viewer document. Set
`NOTEBOOK_CLOUD_EXPECTED_CATALOG_OWNER_PRINCIPAL=` and
`NOTEBOOK_CLOUD_EXPECTED_LATEST_REVISION_ACTOR_LABEL=` to skip the live-publish
catalog provenance checks, or set them to the expected owner/actor for another
published notebook. `NOTEBOOK_CLOUD_EXPECTED_LATEST_REVISION_NOTEBOOK_HEADS_HASH`
and `NOTEBOOK_CLOUD_EXPECTED_LATEST_REVISION_RUNTIME_HEADS_HASH` can pin the
catalog check to a specific exported snapshot set. Set
`NOTEBOOK_CLOUD_REQUIRE_SIFT_WASM=0` when the target notebook does not include a
Sift output.

`smoke:hosted:live` composes `publish:live` and `smoke:hosted`: it runs
`publish:live`, reads the returned viewer URL and exported notebook/runtime
heads, then runs `smoke:hosted` against that exact notebook while asserting the
catalog latest revision still points at those heads. Use
`NTERACT_CLOUD_URL=https://notebooks.example.com` and `NOTEBOOK_CLOUD_DEV_TOKEN=...`
only for the deployed smoke run, or leave the defaults to target local Wrangler.

`smoke:hosted:source-room` covers the already-open room path. It creates and
executes the same live MathNet notebook first, then calls `smoke:hosted:live`
with `NOTEBOOK_CLOUD_SOURCE_NOTEBOOK_ID=<created-room-id>` so `publish:live`
must reopen and export that existing room instead of creating its own preset
session.

### Preview credential health (`auth:preview:health`)

Before running credentialed preview smokes from lab2, check local credential
health:

```bash
pnpm --dir apps/notebook-cloud auth:preview:health
```

The command checks the `preview-oidc-refresh.timer`/service state, token cache
freshness, `${PREVIEW_RUNT_ENV:-$HOME/notebooks.example.com/.env}`, and a harmless
API-key request to `/api/n?limit=1`. It writes a non-secret status summary to
`${NTERACT_PREVIEW_AUTH_HEALTH_PATH:-$HOME/.cache/nteract/preview-auth-health.json}`.
The summary records only statuses, expiry timing, and response codes/counts; it
must not include token strings, API keys, emails, or OIDC subject values. Use
`pnpm --silent --dir apps/notebook-cloud auth:preview:health --json` for
machine-readable stdout and `--no-network` when only checking the token/timer
state.

### Live-room smokes (`smoke:hosted:live-room`, `smoke:hosted:live-rooms`)

To verify the live-room path for an already-published notebook, seed Chromium
with the OIDC token cache so the first-party viewer shell can refresh/mint its
app-session cookie, then require that the authenticated sync socket stays open
after cells and output payloads materialize:

```bash
NOTEBOOK_CLOUD_LIVE_ROOM_MIN_CELLS=20 \
NOTEBOOK_CLOUD_LIVE_ROOM_REQUIRE_BLOB_FETCH=1 \
pnpm --dir apps/notebook-cloud smoke:hosted:live-room \
  https://notebooks.example.com/n/topic-viz/topic-viz
```

This smoke reads the token JSON from
`${NTERACT_PREVIEW_OIDC_TOKEN_PATH:-$HOME/token.preview.json}` and writes no
token material to stdout. It is meant for old/live-room regressions rather than
renderer bundle checks: it fails on `cloud sync socket` churn, output resolution
errors, failed notebook blob responses, missing cells, or a closed final room
socket. Sandboxed output frames must not read localStorage; the smoke tracks
that denial as a benign iframe error because only the first-party viewer shell
uses the transitional OIDC cache to acquire its cookie. Browser live sync uses
the first-party app-session cookie directly (`routeRoomSync` and
`appSessionIdentityFromWebSocketRequest` in `src/index.ts`, serving
`/n/:notebookId/sync`), with trusted `Origin` checks and `nteract.v4` as the
non-sensitive subprotocol. No intermediate sync ticket is generated for browser
sessions.

For public/read-only notebooks, run the same live-room smoke without browser
credentials:

```bash
NOTEBOOK_CLOUD_LIVE_ROOM_AUTH=anonymous \
NOTEBOOK_CLOUD_LIVE_ROOM_SCOPE=viewer \
NOTEBOOK_CLOUD_LIVE_ROOM_MIN_CELLS=20 \
pnpm --dir apps/notebook-cloud smoke:hosted:live-room \
  https://notebooks.example.com/n/topic-viz/topic-viz
```

Anonymous mode does not read the OIDC token cache or seed `localStorage`. Keep
the history/completion shortcut checks on OIDC-backed editor or owner smokes
because anonymous public viewers do not have editable CodeMirror surfaces.

For long-tail notebook rendering sweeps, use `smoke:hosted:live-rooms`. By
default it reads the same token cache, lists the most recent notebooks visible
to that principal through `/api/n?limit=5`, and runs the live-room smoke against
each URL with permissive expectations so empty or sparse notebooks still count:

```bash
pnpm --dir apps/notebook-cloud smoke:hosted:live-rooms
```

Increase the catalog sweep size or save per-notebook screenshots when chasing
old-notebook regressions:

```bash
NOTEBOOK_CLOUD_LIVE_ROOM_MATRIX_LIMIT=20 \
NOTEBOOK_CLOUD_LIVE_ROOM_MATRIX_SCREENSHOT_DIR=.context/live-room-matrix \
pnpm --dir apps/notebook-cloud smoke:hosted:live-rooms
```

Pass an explicit matrix when a notebook needs stricter output assertions. URL
strings are accepted with `|` or newline separators; JSON object entries can set
per-notebook page/frame text, visible iframe, image, and blob requirements:

```bash
NOTEBOOK_CLOUD_LIVE_ROOM_MATRIX_URLS='[
  {
    "label": "topic-viz",
    "url": "https://notebooks.example.com/n/topic-viz/topic-viz",
    "auth": "anonymous",
    "scope": "viewer",
    "expectedText": "import plotly.graph_objects as go",
    "expectedFrameTexts": ["PROBLEM_MARKDOWN"],
    "minCells": 20,
    "minVisibleIframes": 2,
    "minImages": 3,
    "requireBlobFetch": true,
    "requireImagesLoaded": true
  }
]' pnpm --dir apps/notebook-cloud smoke:hosted:live-rooms
```

### Hosted collaboration smoke (`smoke:hosted:collab`)

`smoke:hosted:collab` covers the deployed browser collaboration path, building
on `wasm:roundtrip`. By default it seeds a throwaway markdown room through
`wasm:roundtrip`, then opens four isolated Chromium contexts: Alice (`owner`),
Bob (`editor`), anonymous viewer, and ungranted Charlie (`editor`). Alice and
Bob get the dev token only through the same browser localStorage keys as the
viewer's prototype collaborator menu, matching the production viewer path where
the WebSocket sends the token as a subprotocol instead of a URL parameter. The
smoke verifies that Alice edits reach Bob and anonymous without reload, Bob
edits reach Alice and anonymous without reload, Charlie is denied editor access,
and no request URL contains the dev token.

Its JSON result includes the throwaway `viewerUrl`, the room id, and per-step
timings for browser open, connection, Alice/Bob edit propagation, anonymous live
updates, and Charlie's denied editor session. Pass
`NOTEBOOK_CLOUD_COLLAB_VIEWER_URL=https://.../n/<id>/<vanity-name>` to reuse an
existing room instead of seeding a new one. Set
`NOTEBOOK_CLOUD_COLLAB_ROUNDS=<n>` to increase the default Alice/Bob ping-pong
markdown edit convergence loop when chasing intermittent editor divergence.

## Dev auth

The edge Worker maps dev credentials into the same identity shape as `crates/nteract-identity`:

```text
X-User: alice@example.com
X-Operator: desktop:local
X-Scope: editor
```

becomes:

```text
user:dev:alice%40example.com/desktop:local
```

For local browser-only testing, the same values can be supplied as query params:

```text
/n/demo/sync?user=alice&operator=desktop:browser&scope=viewer
```

`X-Principal` or `principal` may be used to provide a full principal directly. The Worker stamps internal `x-nteract-*` headers before forwarding to the Durable Object, modeling the ADR boundary where the room host trusts an upstream-authenticated identity.

Dev credentials are accepted without an extra token only from loopback Wrangler local development (`localhost`, `127.0.0.1`, or `::1`). Deployed prototype environments require the `NOTEBOOK_CLOUD_DEV_TOKEN` Worker secret to match either the `X-Notebook-Cloud-Dev-Token` header or a WebSocket subprotocol named `nteract-dev-token.<base64url-token>`. `DEPLOYMENT_ENV=development` does not bypass this host check, and URL-carried `dev_token` credentials are rejected on deployed hosts so prototype owner credentials do not appear in URLs. If no scope is supplied, dev auth defaults to `viewer`. Write and publish paths must ask for `editor`, `runtime_peer`, or `owner` explicitly. Blob upload is allowed for runtime peers and owners only, and verifies that the uploaded bytes match the SHA-256 digest in the blob route before writing to R2. Runtime peers may write typed-frame `0x05` (`RuntimeStateDoc`) kernel lifecycle, widget comm topology, output routing, and progress/output changes for accepted executions through the materialized room host; typed-frame `0x00` (`NotebookDoc`) changes, direct execution creation, and trust/environment/path/project metadata rewrites are rejected for runtime_peer scope. Editor and owner `0x05` frames are rejected; mutable widget state uses typed-frame `0x09` (`CommsDoc`) and remains gated by `RuntimeStateDoc` topology. Viewer and peer-authored `system` changes are rejected.

For the browser-hosted editor prototype, the viewer keeps the dev token out of
URLs. Open the key menu in the sticky toolbar, paste the Worker dev token, pick
`alice`/`bob` and `editor`, and apply the identity. The token is stored only in
origin-local browser storage and is sent to `/n/:id/sync` as a WebSocket
subprotocol, never as a query parameter. The same menu shows sanitized
diagnostics for the requested principal/scope, connected room actor/scope,
placeholder-token fallback, and the latest connection error. Use **Copy
diagnostics** when sharing an `Offline` report; it intentionally omits the dev
token. The browser also offers the non-sensitive `nteract.v4` WebSocket
subprotocol; the Worker strips the credential-bearing protocol element before
the room responds.

For scripted browser setup, use the same storage keys the toolbar manages:

```js
localStorage.setItem("nteract:notebook-cloud:dev-token", "...real token...");
localStorage.setItem("nteract:notebook-cloud:user", "live-publish");
localStorage.setItem("nteract:notebook-cloud:scope", "editor");
location.reload();
```

That upgrades the same viewer bundle from anonymous read-only mode to
editor-scope markdown editing for existing markdown cells. The CodeMirror
editor uses the shared presence sender, shared remote cursor renderer, and
shared presence reducer, so cursor/selection presence carries the room-stamped
actor label (`<principal>/<operator>`) that also backs CRDT attribution. Clear
these local storage keys, or use the toolbar's Anonymous action, to return the
browser to anonymous viewer mode. If the stored token is still a placeholder
such as `<NOTEBOOK_CLOUD_DEV_TOKEN>`, the viewer refuses to use it, connects as
an anonymous viewer instead, and shows a visible diagnostic with a reset button.

## Browser app-session cookies

Deployments can opt into server-managed OAuth with
`NOTEBOOK_CLOUD_OIDC_FLOW=server`. This uses Authorization Code + PKCE through
`/api/auth/oidc/login` and `/oidc`; discovery, token exchange, UserInfo and refresh
run in the Worker, so the provider does not need browser CORS permission for
each deployment. The provider must still register each callback, or an allowed
wildcard such as `https://*.example.com/oidc`.

Keep the existing issuer, client ID, audience and principal namespace settings.
Server mode additionally requires `DB` and a strong
`NOTEBOOK_CLOUD_APP_SESSION_SECRET` of at least 32 characters, or a keyring in
`NOTEBOOK_CLOUD_APP_SESSION_KEYS` (`{"active":"k2","keys":{"k1":"…","k2":"…"}}`)
for rotating it; see `packages/session/src/session-keyring.ts`. When the keyring is set, the
single secret is ignored. A malformed keyring fails closed. Supply
`NOTEBOOK_CLOUD_OIDC_CLIENT_SECRET` as a runtime secret for confidential clients;
the default token authentication method is `client_secret_basic` when present,
otherwise `none`. `NOTEBOOK_CLOUD_OIDC_TOKEN_AUTH_METHOD` can explicitly select
`none`, `client_secret_basic`, or `client_secret_post`. PKCE is used in all three
cases. The public origin must be correct behind a proxy. Discovery endpoints
must stay on the configured issuer's origin.

Migration `0009_server_oidc.sql` adds login transactions and durable sessions;
the server also initializes these tables lazily for celld. The browser receives
an opaque HttpOnly host cookie. PKCE verifiers and refresh tokens are encrypted
in D1 using a purpose-separated key derived from the session secret. Rotating
that secret requires signing in again. Do not bake it or the client secret into
the viewer or public build artifacts.

Login transactions are browser-bound and single-use for ten minutes. Sessions
have a six-hour idle limit and a seven-day absolute limit. Authenticated session
status requests extend idle time without extending the age of identity proof. Provider access-token
expiry bounds request authorization; `/api/auth/session` refreshes near expiry
with a database lease across Worker instances. Logout deletes the durable
record, preventing new HTTP requests and WebSocket handshakes with that cookie.
Already-open WebSockets retain the existing room connection lifecycle; this
change does not claim immediate revocation of established connections.
Temporary provider failures return a retryable status without erasing session
state; an expired refresh lease or rejected refresh grant requires sign-in.
Failure logs include only the phase, failure category and optional provider HTTP
status; they exclude token bodies, exception text, credentials and user claims.

Server mode ignores old browser tokens and signed stateless cookies. Enable it
first on a separate deployment, especially when changing issuer or principal
namespace, since those settings determine notebook ownership. Unset the flow
setting to retain the existing browser PKCE integration described below.

`notebooks.example.com` uses direct OIDC against Anaconda stage only to bootstrap a
first-party app session. The Worker injects the issuer, client id, and redirect
URI into the viewer shell, the browser completes an Authorization Code + PKCE
flow through `/oidc`, and `/api/auth/session` exchanges the validated OIDC bearer
for an HttpOnly, Secure, SameSite=Lax app-session cookie. First-party browser
HTTP APIs then use that cookie with same-origin credentials.

Live-room WebSockets also use the first-party app-session cookie for browser
connections. The Worker requires a trusted `Origin` for cookie-backed
WebSocket upgrades, rejects mixed app-session plus explicit bearer/dev
credentials, derives the requested live scope from the URL, and forwards only
trusted identity headers plus the non-sensitive `nteract.v4` application
subprotocol to the Durable Object. Sandboxed outputs stay on the isolated
output origin and do not receive app-session cookies or localStorage state.
Runtime peers and automation use API keys instead of app-session cookies.

The Worker validates OIDC JWT issuer, audience/client id, signature, time
claims, and principal namespace before minting an app session or consulting the
D1 room ACL.

Signed-in users can still read public notebooks when they do not have explicit
collaborator rows. Viewer-scope HTTP reads authorize through the public
`notebook_acl` row, and same-origin browser live-room connections may fall back
from a stale `editor` request to stamped `viewer` scope for public notebooks.
Mutation routes do not use that downgrade.

Non-browser publishing, workstation registration, and runtime-peer attach use
an API key:

```text
Authorization: Bearer <NTERACT_API_KEY>
X-Notebook-Cloud-Auth-Provider: anaconda-api-key  # optional selector
```

`runt publish` treats this as publish bearer auth. It defaults to the current
hosted staging URL, `https://notebooks.example.com`, accepts `NTERACT_CLOUD_URL` for
a different deployment, loads publish-related values from `.env`, and maps
`NTERACT_API_KEY` to the current provider header automatically. The hosted
Worker also recognizes Anaconda API keys by their JWT `ver: "api:1"` shape and
routes them to API-key validation when that provider is configured; the selector
header remains useful for explicit clients and logs.
The Worker validates the token through Anaconda `whoami`; the validated
`cloud:write` scope, not unverified JWT payload claims, is what authorizes owner
publishes. Existing token values can be reused if they pass that validation.
Put those values in `NTERACT_API_KEY`; `ANACONDA_API_KEY` is intentionally not a
public publish env name. `NOTEBOOK_CLOUD_PUBLISH_BEARER_TOKEN` remains accepted
as a compatibility alias:

```bash
NTERACT_CLOUD_URL=https://notebooks.example.com \
NTERACT_API_KEY=... \
runt publish --vanity-name topic-viz ./topic-viz.ipynb
```

Each hosted publish reserves a cloud notebook id before uploading snapshots. The
cloud generates that id as a ULID; the vanity name only controls the readable
path segment. To publish an already-open daemon room, pass its notebook UUID
instead of a file path, or use `--source-notebook-id`. This exports the active
session's `NotebookDoc`, `RuntimeStateDoc`, and `CommsDoc` snapshot set, so
executed outputs and widget/runtime state are included:

```bash
NTERACT_CLOUD_URL=https://notebooks.example.com \
NTERACT_API_KEY=... \
runt publish --source-notebook-id <open-notebook-uuid> --vanity-name markdown-harness
```

See `docs/runbooks/hosted-direct-oidc-demo-runbook.md`.

Requests with no dev credential become anonymous public viewers. The Worker derives:

```text
anonymous:<session>/browser:<session>
```

from the `viewer_session` query parameter, `X-Viewer-Session` header, or a generated UUID. This is intentionally not `system`: `system` is reserved for seed/import authorship, while anonymous viewers are real room connections with read-only `viewer` scope. Anonymous viewers cannot write `NotebookDoc`, `RuntimeStateDoc`, blob, pool, or request frames. Anonymous presence is local-only so public page views do not appear as collaborators to editors.

Snapshot and blob reads require `viewer` authorization. Anonymous
users only receive that scope when the notebook has an explicit public
`notebook_acl` row. Production hosts should move output blobs to signed URLs or
a dedicated output origin before accepting private notebook data at scale.

## ACL and sharing

The flat ACL API remains the low-level authorization primitive:

```text
GET    /api/n/{notebookId}/acl
POST   /api/n/{notebookId}/acl
DELETE /api/n/{notebookId}/acl
```

`GET` returns the current flat D1 ACL rows. `POST` grants one row and `DELETE`
revokes one row using this JSON body:

```json
{
  "subject_kind": "principal",
  "subject": "user:anaconda:alice",
  "scope": "editor"
}
```

Public read is explicit:

```json
{
  "subject_kind": "public",
  "subject": "anonymous",
  "scope": "viewer"
}
```

Public rows may only grant `viewer`, and principal rows cannot target `system`
or anonymous principals. Deleting the final owner row is rejected.

The sharing and invite layer is built on top:

```text
GET    /api/n/{notebookId}/invites
POST   /api/n/{notebookId}/invites
DELETE /api/n/{notebookId}/invites/{inviteId}

GET    /api/n/{notebookId}/access-requests
POST   /api/n/{notebookId}/access-requests
DELETE /api/n/{notebookId}/access-requests/{requestId}
```

Owner-scoped invite routes create pending invites by normalized email, optional
provider hint, and `viewer` or `editor` scope (`index.ts:387-427`). Invites
resolve to principal ACL rows on the recipient's first login
(`sharing-storage.ts` resolution logic). Access requests allow viewers to
request editor/owner promotion. Principal account links join profiles across
providers. The schema includes `notebook_invites`, `notebook_access_requests`,
`principal_profiles`, `principal_account_links` (`storage.ts:247-290`).

Group/org expansion, owner transfer workflow, audit events, and
Zanzibar/Authzed-style relationship evaluation remain future work.

## Storage shape

Bindings in `wrangler.toml`:

- `NOTEBOOK_ROOMS`: Durable Object namespace, one object per notebook id.
- `DB`: D1 catalog for notebooks, revisions, blobs, principal profiles,
  notebook invites, access requests, workstations, pairing codes, and
  credentials (`storage.ts:222-365`).
- `NOTEBOOK_SNAPSHOTS`: R2 bucket for `NotebookDoc`, `RuntimeStateDoc`,
  `CommsDoc`, `CommentsDoc`, blob snapshots, and room summaries
  (`roomSummaryKey()` at `storage.ts:451`). Room summaries enable list-scale
  presence hydration in bounded batches (`index.ts:1321`).
- `ASSETS`: Worker static assets for `/assets/notebook-cloud-viewer.js`, content-hashed runtime WASM sidecars, renderer chunks, and `/plugins/sift_wasm.wasm`.
- `RENDERER_ASSETS_BASE_URL` (optional): base URL for renderer plugin assets such as `sift_wasm.wasm`. The prototype deployment points this at the dedicated `nteract-notebook-cloud-assets` Worker. If unset, the viewer uses the main Worker-owned `/renderer-assets/` route so sandboxed `srcdoc` iframes can fetch plugin WASM through explicit CORS headers.
- `RUNTIMED_WASM_BASE_URL` (optional): base URL for `runtimed_wasm.js` and `runtimed_wasm_bg.wasm`. If unset, the viewer reads `runtime-wasm-assets.json` from the main Worker asset bundle and loads the content-hashed runtime WASM files from `/assets/`, so the viewer JS and matching WASM are deployed atomically.
- `OUTPUT_DOCUMENT_BASE_URL` (optional): URL for the isolated output document shell. The prototype deployment points this at the dedicated `nteract-notebook-cloud-outputs` Worker. If unset, the shared renderer keeps using browser `srcdoc` for local/prototype fallback.
- `NOTEBOOK_CLOUD_ALLOWED_ORIGINS` (optional): comma- or whitespace-separated notebook application origins added to the same-origin WebSocket allowlist. Browser-visible credential subprotocols always require an allowed `Origin`; header-authenticated native/CLI clients may omit `Origin`, but any supplied `Origin` must be allowed.

The dedicated renderer asset Worker serves only public, build-time sidecar files from the plugin asset bundle. It intentionally sends `Access-Control-Allow-Origin: *` so sandboxed `srcdoc` iframes with opaque origins can fetch renderer WASM. Do not serve authenticated, notebook-specific, or user-generated blobs from this origin; those belong behind the notebook host's blob resolver or a future signed output origin. `pnpm run deploy` builds the runtime WASM manifest, copies hashed compatibility assets into both asset bundles, deploys the renderer asset Worker, then deploys the main Worker.

Schema lives in `migrations/`. The Worker also creates the current catalog tables lazily in local dev so the WebSocket path can run before applying migrations.

Accepted WebSocket frame payload caps mirror `notebook-wire` per-frame limits:
Automerge sync, runtime-state sync, and response frames may be up to 64 MiB;
`PUT_BLOB` up to 32 MiB; request and broadcast frames up to 16 MiB; presence
frames up to 4 KiB; and pool-state/session-control frames up to 1 MiB. The
Durable Object does not persist a frame replay log. Reconnecting peers recover
from the materialized `NotebookDoc`, `RuntimeStateDoc`, `CommsDoc`, and
`CommentsDoc` checkpoints (`CHECKPOINT_COMMENTS_DOC_KEY` at
`room-materializer.ts:13`), with published snapshots as the fallback durable
boundary.

Published revision artifacts follow `docs/adr/hosted-notebook-artifacts.md`:

```text
n/{id}/snapshots/{notebookHeadsHash}.am
docs/{runtimeStateDocId}/snapshots/{runtimeHeadsHash}.am
docs/{comms:runtimeStateDocId}/snapshots/{commsHeadsHash}.am
docs/{comments:notebookId}/snapshots/{commentsHeadsHash}.am
n/{id}/blobs/{sha256}
```

`CommentsDoc` is checkpointed by the room host and recorded in revision rows
(`comments_heads_hash`, `comments_snapshot_key` at `storage.ts:31`, `:35`), but
public snapshot routes for comments are not yet shipped.

Notebook snapshots currently retain the `n/{id}` compatibility namespace.
Runtime-state snapshots are keyed by first-class `runtime_state_doc_id`; publish
and runtime-snapshot routes require `X-Runtime-State-Doc-Id`, and the catalog row
stores both `runtime_state_doc_id` and the concrete `runtime_snapshot_key`.
CommsDoc snapshots use the same runtime-state document id namespace with a
`comms:` prefix and are referenced by `comms_snapshot_key`.
Legacy revisions can still be read through their recorded snapshot keys.

Snapshot publishes validate that the documents can be loaded through
`runtimed-wasm` and that all referenced blobs are present before recording a
revision. The hosted viewer reads the snapshot set directly for pinned
revisions and uses `/n/:id/sync` for live latest views.

## Prototype deployment

Disposable Cloudflare resources currently wired in `wrangler.toml`:

- Worker: `nteract-notebook-cloud`
- Renderer asset Worker: `nteract-notebook-cloud-assets`
- Output document Worker: `nteract-notebook-cloud-outputs`
- URL: `https://notebooks.example.com`
- Renderer assets URL: `https://nteract-notebook-cloud-assets.rgbkrk.workers.dev/renderer-assets/`
- Output document URL: `https://outputs.example.com/frame/`
- D1: `nteract-notebook-cloud-prototype-db`
- R2: `nteract-notebook-cloud-prototype`

The renderer asset Worker binds only `dist/plugins`, not the full viewer bundle, so the separate origin is limited to renderer sidecars such as Sift's WASM binary. The output document Worker binds only `dist-output-document` and serves the shared isolated output shell; it does not expose notebook APIs, app bundle assets, renderer sidecars, blobs, or room WebSockets.

The remote migration was applied with:

```bash
pnpm --workspace-root exec wrangler d1 migrations apply nteract-notebook-cloud-prototype-db \
  --config apps/notebook-cloud/wrangler.toml \
  --remote
```

Deploy changed notebook-cloud Worker assets with:

```bash
printf "%s" "$NOTEBOOK_CLOUD_DEV_TOKEN" \
  | pnpm --workspace-root exec wrangler secret put NOTEBOOK_CLOUD_DEV_TOKEN \
      --config apps/notebook-cloud/wrangler.toml
pnpm --dir apps/notebook-cloud run deploy
```

`pnpm run deploy` builds the viewer and runtime WASM assets, deploys
`wrangler.renderer-assets.toml`, then deploys `wrangler.toml`. Keep that order:
the viewer reads the content-hashed runtime WASM manifest from the main Worker,
and the renderer-assets Worker carries compatibility copies for sidecar loading.
Deploy the output document Worker separately only when `dist-output-document` or
`wrangler.output-document.toml` changes:

```bash
pnpm --workspace-root exec wrangler deploy --config apps/notebook-cloud/wrangler.output-document.toml
```

The preview config intentionally validates Anaconda API keys against
`https://auth.stage.anaconda.com/api/auth/sessions/whoami`, matching the staging
OIDC issuer. Pointing that value at production `anaconda.com` makes
staging-minted keys fail with `Anaconda API key validation failed` while OIDC
continues to work.

## Operational observability

The Worker emits Cloudflare-safe structured console records with the prefix
`[notebook-cloud]`. Records include `service`, `event`, `timestamp`, and
event-specific dimensions such as `notebook_id`, `peer_id`, `scope`,
`frame_type`, `duration_ms`, and log-derived counters (`counter` +
`counter_delta`). Do not add request bodies, auth tokens, raw WebSocket payloads,
or notebook source text to these logs.

For `room.materializer.loaded` with `source=empty_room`, `checkpoint_lookup_ms`
and `published_lookup_ms` bracket storage lookups; `wasm_host_ms` brackets WASM
initialization, host creation, and initial-cell seeding. These fields and
`duration_ms` use the runtime's `Date.now()` clock, not a CPU profiler.
[Cloudflare Workers clocks advance only after I/O](https://developers.cloudflare.com/workers/runtime-apis/performance/),
so synchronous WASM work can report zero. Do not infer CPU cost from these
fields or compare runtimes without accounting for their clock behavior; use
platform CPU profiling or external end-to-end observations for that purpose.

Tail the deployed prototype with:

```bash
pnpm --workspace-root exec wrangler tail nteract-notebook-cloud \
  --config apps/notebook-cloud/wrangler.toml \
  --format pretty
```

Check deployed Worker and Durable Object usage with:

```bash
CLOUDFLARE_ACCOUNT_ID=... \
pnpm --dir apps/notebook-cloud run ops:cloudflare:usage -- \
  --hours 24 \
  --request-warn 50000 \
  --do-duration-warn-seconds 3600
```

The main Worker serves static assets from `dist/` with asset-first routing. Do
not enable `assets.run_worker_first=true` unless a path truly needs Worker
logic before asset delivery; otherwise every bundle/chunk fetch becomes Worker
execution instead of free static asset traffic.
The usage command queries Cloudflare's live GraphQL analytics schema and should
fail loudly if Cloudflare renames or removes a metric.

Useful events while debugging collaboration:

- `room.connection.accepted` / `room.connection.closed` - peer lifecycle and
  `room_peer_count`.
- `room.peer_sync.completed` / `room.peer_sync.failed` - bootstrap sync latency
  and reconnect churn.
- `room.frame.rejected` - scope validation, malformed frames, and room-host
  write rejection. Count by `counter=rejected_frames`.
- `room.materialized_frame.applied` - `NotebookDoc` / `RuntimeStateDoc` / `CommsDoc` frame
  application duration, changed flags, whether the inbound frame was persisted,
  and outbound fanout.
- `room.materializer.loaded`, `room.materializer.checkpoint.saved`, and
  `room.materializer.snapshot_pair_missing` - Durable Object materialization and
  persisted snapshot health.
- `snapshot_pair.validation.completed`, `snapshot_pair.validation.failed`, and
  `snapshot_pair.validation.missing_blobs` - publish-time snapshot-set health
  and missing output/widget blob diagnosis.
- `asset.fetch.completed` - viewer, `runtimed-wasm`, and renderer-plugin sidecar
  asset delivery. Filter by `asset_kind=renderer_plugin` for Sift WASM loading.
- `blob.read.missing`, `blob.upload.completed`, and `blob.upload.rejected` -
  output blob resolution and runtime/upload behavior.
- `authz.denied`, `acl.grant.completed`, and `acl.revoke.completed` - ACL
  decisions and owner mutations.

## Deployed smoke runbooks

Run the prototype diagnostic smokes against `notebooks.example.com` with
`NOTEBOOK_CLOUD_DEV_TOKEN` (see [Local dev](#local-dev) for full script
documentation and options):

```bash
NTERACT_CLOUD_URL=https://notebooks.example.com \
NOTEBOOK_CLOUD_DEV_TOKEN=... \
pnpm --dir apps/notebook-cloud smoke

NTERACT_CLOUD_URL=https://notebooks.example.com \
NOTEBOOK_CLOUD_DEV_TOKEN=... \
pnpm --dir apps/notebook-cloud wasm:roundtrip

NTERACT_CLOUD_URL=https://notebooks.example.com \
NOTEBOOK_CLOUD_DEV_TOKEN=... \
pnpm --dir apps/notebook-cloud smoke:hosted:live

NTERACT_CLOUD_URL=https://notebooks.example.com \
NOTEBOOK_CLOUD_DEV_TOKEN=... \
pnpm --dir apps/notebook-cloud smoke:hosted:collab

NOTEBOOK_CLOUD_HOSTED_URL=https://notebooks.example.com/n/<id>/<vanity-name> \
NOTEBOOK_CLOUD_REQUIRE_SIFT_WASM=0 \
pnpm --dir apps/notebook-cloud smoke:hosted
```

Correlate `wasm:roundtrip`'s `timings_ms` output with
`room.peer_sync.completed` and `room.materialized_frame.applied` logs to
separate WebSocket latency from room materialization cost.

Use `GET /api/n/{id}/acl` with an owner credential to confirm editor and viewer
grants. In a healthy throwaway collaboration run:

- Alice/Bob edits emit `room.materialized_frame.applied` with `changed=true`
  and no unexpected `room.frame.rejected` records.
- Viewers emit `room.peer_sync.completed`; anonymous viewer presence logs only
  as `room.presence.local_only`.
- Read-only viewer sync acks/needs may emit `room.materialized_frame.applied`
  with `changed=false`, but they do not checkpoint document bytes or create
  stored room-event history.
- If the browser shows `Offline`, open the key menu first: placeholder or stale
  dev tokens surface there, and the Worker logs auth failures as `auth.failed`
  without recording raw token material. The copied browser diagnostic includes
  requested principal/scope, connected actor/scope when available, and the last
  WebSocket connection error, never the stored token value.

### Runtime-peer and workstation smokes

#### Live runtime-peer smoke (`smoke:hosted:runtime-peer`)

```bash
cargo xtask artifacts ensure sift,renderer
cargo build --release -p runtimed
NTERACT_CLOUD_URL=https://notebooks.example.com \
pnpm --dir apps/notebook-cloud smoke:hosted:runtime-peer
```

The smoke script reads `NTERACT_API_KEY` from the environment. On lab2 it also
loads `${PREVIEW_RUNT_ENV:-$HOME/notebooks.example.com/.env}` when present. It
creates a private room, grants `runtime_peer` to the owner principal, starts the
real `runtimed cloud-runtime-agent`, then runs `runtimed cloud-peer` as an owner
that adds a cell and sends hosted `execute_cell`. The JSON result includes the
viewer URL, timings, and log paths under `.context/smokes/`. A healthy run
observes `queued` and `done`, and the runtime log shows a kernel launch plus an
`execute_request`. The artifact ensure step rebuilds the gitignored sift
WASM/renderer outputs that `runtimed` embeds and catches unhydrated stable
renderer LFS bundles before `cargo build` fails. Set
`NOTEBOOK_CLOUD_RUNTIME_PEER_PYTHON` when you need a specific interpreter;
otherwise the script prefers lab2's `~/k/bin/python` before falling back to a
system Python that can import `ipykernel`.

Set `NOTEBOOK_CLOUD_KEEP_RUNTIME_PEER=1` to leave the runtime peer alive after
the smoke for manual browser/OIDC inspection. For truly long-lived manual peers,
run the command inside tmux; short-lived shells or agent command runners may
clean up background children after the command exits, which makes later
execution requests look like room/runtime failures. `runtimed cloud-peer` uses
`--seconds` to control how long the owner peer remains attached. Do not use the
old `--timeout` flag in smoke scripts. Rooms created with the API-key path are
private; anonymous hosted render smokes may return a catalog 404 unless the
browser context has a credential for the owning principal.

#### Loopback dev-auth runtime smokes

The runtime-peer, runtime-browser-execute, browser-execute, workstation-agent,
and workstation-toolbar smokes all accept
`NOTEBOOK_CLOUD_WORKSTATION_AUTH_KIND=dev`. That kind uses the Worker's
loopback dev credentials instead of a bearer: REST calls send
`X-Notebook-Cloud-Dev-Token` + `X-User` + `X-Scope`, the browser seeds the
`nteract:notebook-cloud:dev-token` / `:user` / `:scope` localStorage keys, and
the spawned `runtimed cloud-runtime-agent` / `cloud-peer` run with
`--auth-kind dev`, `RUNT_CLOUD_TOKEN`, and `RUNT_CLOUD_DEV_USER`. The Worker
maps the identity to `user:dev:<user>`. Any non-empty token works on loopback.

```bash
pnpm --dir apps/notebook-cloud dev            # note the printed loopback URL
cargo build -p runtimed
NOTEBOOK_CLOUD_URL=http://127.0.0.1:<port> \
NOTEBOOK_CLOUD_WORKSTATION_AUTH_KIND=dev \
NOTEBOOK_CLOUD_DEV_TOKEN=local-loopback-dev-token \
NOTEBOOK_CLOUD_DEV_USER=smoke \
NOTEBOOK_CLOUD_RUNTIMED_BIN=target/debug/runtimed \
NOTEBOOK_CLOUD_RUNTIME_PEER_PYTHON=/path/to/python-with-ipykernel \
pnpm --dir apps/notebook-cloud smoke:hosted:runtime-peer
```

The same environment drives `smoke:hosted:runtime-browser-execute` (the
orchestrator forwards the room owner's dev user to the browser step) and
`smoke:hosted:workstation-agent`. `NOTEBOOK_CLOUD_DEV_USER` is required for the
agent and browser smokes; the runtime-peer smoke defaults it to
`runtime-peer-smoke`. The dev kind is refused unless the target URL is loopback
(`127.0.0.1`, `localhost`, or `[::1]`), so a stray `dev` setting can never send
placeholder credentials to preview. Per-script overrides:
`NOTEBOOK_CLOUD_RUNTIME_PEER_SMOKE_AUTH_KIND`,
`NOTEBOOK_CLOUD_BROWSER_EXECUTE_AUTH_KIND` (`oidc` or `dev`; the browser smoke
also falls back to `dev` on its own when the OIDC token cache file is missing and
`NOTEBOOK_CLOUD_DEV_TOKEN` is set), and
`NOTEBOOK_CLOUD_WORKSTATION_TOOLBAR_SMOKE_AUTH_KIND`. Defaults are unchanged:
`anaconda-key` for the peer/agent smokes and the OIDC token cache for the
browser smokes.

#### Hosted workstation agent smoke (`smoke:hosted:workstation-agent`)

```bash
cargo build --release -p runtimed
NTERACT_CLOUD_URL=https://notebooks.example.com \
NOTEBOOK_CLOUD_WORKSTATION_ID=lab2 \
NOTEBOOK_CLOUD_WORKSTATION_DISPLAY_NAME="lab2 workstation" \
NOTEBOOK_CLOUD_WORKSTATION_CWD="$PWD" \
pnpm --dir apps/notebook-cloud smoke:hosted:workstation-agent
```

- **Credentials and auth modes:** Reads `NTERACT_API_KEY` from the environment
  and loads `${PREVIEW_RUNT_ENV:-$HOME/notebooks.example.com/.env}` when present.
  API-key auth is the default (`NOTEBOOK_CLOUD_WORKSTATION_AUTH_KIND=anaconda-key`);
  prefer it for long-lived tmux/systemd workstations because browser OIDC token
  refresh depends on an active browser session. Set
  `NOTEBOOK_CLOUD_WORKSTATION_AUTH_KIND=oidc` when `NTERACT_API_KEY` carries a
  short-lived OIDC bearer token, or `NOTEBOOK_CLOUD_WORKSTATION_AUTH_KIND=dev`
  with `NOTEBOOK_CLOUD_DEV_TOKEN` and `NOTEBOOK_CLOUD_DEV_USER` against a
  loopback Worker (see the loopback dev-auth section above). The credential is
  passed to the runtime peer through `RUNT_CLOUD_TOKEN`, never through argv,
  and `runtimed` removes cloud environment variables before launching the
  Python kernel.
- **Registration, wakeups, and recovery:** Registers and heartbeats the current
  machine through `POST /api/workstations`, keeps a hibernatable WebSocket open
  at `GET /api/workstations/:workstationId/events` for attach-job wakeups, and
  spawns `runtimed cloud-runtime-agent` for pending attach jobs. The event
  socket carries idle online presence without burning a Worker/D1 request per
  workstation per heartbeat interval, and uses Cloudflare's hibernatable
  WebSocket path so idle sockets do not keep the `WorkstationEvents` Durable
  Object active. Because the socket does not replay transient wakeup events and
  attach jobs are durable D1 rows, low-frequency
  `GET /api/workstations/:workstationId/attach-jobs` polling handles reconnect
  recovery, missed events, older servers, and jobs that predate agent startup.
- **Backoff, lifecycle, and default selection:** On rate-limit or maintenance
  responses (`429`/`503`), honors `Retry-After` when present and otherwise
  backs off with a capped exponential cooldown before heartbeating,
  reconnecting the event socket, or polling again. Run inside tmux for
  preview/manual testing so the agent stays alive while the browser attaches
  workstations. The first registered workstation becomes the account default
  automatically; use the Workstations rail or `PATCH /api/workstations/default`
  only when switching to another machine. In a private owner room, the toolbar
  can then request attachment directly.

#### Workstation toolbar and browser execution smokes

With the workstation agent already running, use the toolbar smoke to exercise
the hosted browser path end to end. It verifies the registered workstation is
online, selects it as the default, creates a private owner notebook, seeds the
first-party browser OIDC cache, clicks `Start compute` in the shared toolbar,
runs the first cell, reloads the page, and runs it again to catch reconnection
regressions:

```bash
pnpm --dir apps/notebook-cloud smoke:hosted:workstation-toolbar
```

The smoke reads the API key from the environment or
`${PREVIEW_RUNT_ENV:-$HOME/notebooks.example.com/.env}` and reads the browser OIDC
token cache from `${NTERACT_PREVIEW_OIDC_TOKEN_PATH:-$HOME/token.preview.json}`.
Set `NOTEBOOK_CLOUD_WORKSTATION_TOOLBAR_SMOKE_AUTH_KIND=oidc` (or the shared
`NOTEBOOK_CLOUD_WORKSTATION_AUTH_KIND=oidc`) to use that OIDC token for setup
calls when an API key is not available. It does not print token material. Set
`NOTEBOOK_CLOUD_WORKSTATION_TOOLBAR_SMOKE_WORKSTATION_ID` to target a
workstation other than `lab2`.

Use the combined runtime/browser smoke when you want the full preview remote
compute path in one command. It creates one API-key room per requested browser
scope, keeps that room's runtime peer alive, clicks execution through Chromium
for `owner` scope by default, then stops each peer it started:

```bash
NTERACT_CLOUD_URL=https://notebooks.example.com \
pnpm --dir apps/notebook-cloud smoke:hosted:runtime-browser-execute
```

Set `NOTEBOOK_CLOUD_RUNTIME_BROWSER_EXECUTE_SCOPES=owner,editor` when
intentionally exercising a deployment with explicit editor execution capability,
or set `NOTEBOOK_CLOUD_RUNTIME_BROWSER_EXECUTE_CODE` when you need a fixed
source/output marker for a trace.

To exercise the actual hosted browser execution path against a private room,
seed Chromium with the same OIDC token cache the viewer stores in
`localStorage` and click a rendered cell run button:

```bash
NOTEBOOK_CLOUD_BROWSER_EXECUTE_BUTTON_INDEX=1 \
NOTEBOOK_CLOUD_BROWSER_EXECUTE_EXPECTED_TEXT=blob-line-1499 \
NOTEBOOK_CLOUD_BROWSER_EXECUTE_REQUIRE_BLOB_IMAGE=1 \
pnpm --dir apps/notebook-cloud smoke:hosted:browser-execute \
  https://notebooks.example.com/n/<id>/<vanity-name>
```

The smoke reads the token JSON from
`${NTERACT_PREVIEW_OIDC_TOKEN_PATH:-$HOME/token.preview.json}` and writes no
token material to stdout. It injects the cache only into the first-party
notebook origin, requests `owner` scope by default, clicks the selected
`data-testid="execute-button"`, waits for that button's execution ordinal to
advance, waits for the optional expected text, and
asserts that notebook blob fetches return 2xx. When
`NOTEBOOK_CLOUD_BROWSER_EXECUTE_REQUIRE_BLOB_IMAGE=1`, at least one notebook
blob must also render as a normal `<img src="/api/n/.../blobs/:hash">` image.
Use `NOTEBOOK_CLOUD_BROWSER_EXECUTE_SCOPE=editor` when verifying editor execute
permissions.

### Manual snapshot and blob requests

Snapshot and blob stubs:

```bash
NOTEBOOK_CLOUD_LOCAL_URL="${NTERACT_CLOUD_URL:-${NOTEBOOK_CLOUD_URL:-http://127.0.0.1:<worktree-port>}}"

curl -X PUT "$NOTEBOOK_CLOUD_LOCAL_URL/api/n/demo/runtime-snapshots/runtime123" \
  -H "X-User: alice" \
  -H "X-Operator: desktop:curl" \
  -H "X-Scope: owner" \
  -H "X-Runtime-State-Doc-Id: runtime:demo" \
  --data-binary @runtime-state.am

curl -X PUT "$NOTEBOOK_CLOUD_LOCAL_URL/api/n/demo/snapshots/heads123" \
  -H "X-User: alice" \
  -H "X-Operator: desktop:curl" \
  -H "X-Scope: owner" \
  -H "X-Runtime-State-Doc-Id: runtime:demo" \
  -H "X-Runtime-Heads-Hash: runtime123" \
  --data-binary @notebook.am

curl -X PUT "$NOTEBOOK_CLOUD_LOCAL_URL/api/n/demo/blobs/sha256abc" \
  -H "X-User: alice" \
  -H "X-Operator: desktop:curl" \
  -H "X-Scope: owner" \
  --data-binary @output.bin
```

Catalog and pinned snapshot readback:

```bash
NOTEBOOK_CLOUD_LOCAL_URL="${NTERACT_CLOUD_URL:-${NOTEBOOK_CLOUD_URL:-http://127.0.0.1:<worktree-port>}}"

curl "$NOTEBOOK_CLOUD_LOCAL_URL/api/n/demo"
curl "$NOTEBOOK_CLOUD_LOCAL_URL/api/n/demo/snapshots/{notebookHeadsHash}"
curl "$NOTEBOOK_CLOUD_LOCAL_URL/api/n/demo/runtime-snapshots/{runtimeHeadsHash}" \
  -H "X-Runtime-State-Doc-Id: {runtimeStateDocId}"
```

## Next integration steps

1. Verify `notebooks.example.com` topic-viz, lets-edit, and hosted smoke paths after
   each live-sync or auth change.
2. Keep the notebook page viewer-first: sign-in should not request edit by
   default, and public-read fallback should keep signed-in users out of
   anonymous-reset loops.
3. Move the cloud viewer/editor toward shared desktop notebook controller and
   cell/editor components instead of expanding cloud-only forks.
4. Replace flat ACL rows with the relationship model chosen for hosted
   notebooks.
5. Decide the runtime-peer upload flow for presigned blob writes and remote
   runtime agents.
6. Move notebook-specific output blobs to signed URLs or a dedicated private
   output origin before hosting private notebooks at scale.
