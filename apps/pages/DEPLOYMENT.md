# Pages deployment

This guide covers a Pages deployment made from the
[release package](#deployment-neutral-release-package), and the local workerd
that development and the browser E2E harness run. A deployment made from the
release package belongs to its operator: it can hold documents people use, so
nothing here is permission to reset it.

A build of `main` reads `pages.page` format 3 and `pages.comments` format 2
([Document formats](#document-formats)). A release that would break existing
clients goes to a fresh deployment instead of carrying compatibility code.
Deployment never copies data between deployments.

Before a deployment's first install, confirm its application state, auth and
catalog storage, and routes are its own. Project transfer alone is not a
complete archive of loose Pages, comments, sharing, or history.

## Where state lives

A deployment stores state in two systems, and they do not play the same role.
Durable Objects and D1 are both durable. Being in D1 does not make a table an
index, and being a Durable Object does not make it the only copy of a fact.
Every table or key has one **normative** home: the place whose content is the
truth. Anything else that holds the same fact is a **projection** and can be
rebuilt from the normative home. Before you clear, repair, migrate or hand-edit
state, find out which kind it is.

| Kind | Where | What | If lost or wrong |
| --- | --- | --- | --- |
| Normative, in a Durable Object | Page host, per-account Catalog, Project (`Space`) objects | The Page's host record, access list, lifecycle, receipts and its documents; each account's `page/<id>`, `shared/<id>`, `trash/<id>` and `space/<id>` entries | Backup only |
| Normative, in a Durable Object | Live table (`LiveTable`) objects | Each [live table](REFERENCE.md#live-tables): its rows, its edit log, its receipts, its owner and the Pages it is on. A Page holds the id, and its host lists the tables it must tell when it is deleted (`host/table/<id>`). The owner's Catalog holds `table/<id>` for the count | Backup only |
| Projection, in D1 | `pages_catalog_pages`, `pages_catalog_access`, `pages_catalog_spaces`, `pages_catalog_accounts` | A copy of the Durable Object state above, written from it for listing and search | Rebuild: reconciliation regenerates the rows from the Durable Objects. Never edit by hand |
| Projection, in D1 | `pages_catalog_page_blocks` | How each Page document is split into storage blocks: counts only (blocks, top-level nodes per block, blank blocks), written by its Page host. Needs `PAGES_CATALOG_INDEX`; nothing writes it with `PAGES_BLOCK_STATS=false` | Rebuild: clear it and the hourly backfill asks each active Page host again, at most 24 per hour |
| Projection, in D1 | `pages_catalog_page_tables` | The id and title of each live table on a Page, written by the table's object from its title and places. Needs `PAGES_CATALOG_INDEX` | Rebuild: clear it and change the `PAGES_CATALOG_INDEX` label. Each table reports again when it is next used |
| Normative, in D1 only | `page_tags` | Every Page's tags | Backup only. Nothing can rebuild it |
| Projection, in a Catalog object's SQLite | `search_sections`, `search_fts`, `search_backfill`, `search_epoch` | Each account's full-text index of the Pages it reads, the backfill's backoff, and the search label the index was last brought current under. Written while search is on, the default; nothing writes them with `PAGES_SEARCH_INDEX=false` | Rebuild: clear the text and the Page hosts push it again. Clearing `search_epoch` asks every host again |
| Normative, in a Durable Object | `search_pages` rows in a Catalog object's SQLite; `host/search-push` in a Page host | The revisions and tombstones each index fences on, and each Page host's push revision and record of who holds its text. Written while search is on, the default | Backup only. A Page host re-sends a removal only while its record names the reader, and an index refuses a lower revision |
| Projection, in a Catalog object's SQLite | `comment_inbox_threads` | Each account's comment inbox rows, one per thread, built from each Page's comments document. Written while the inbox is on, the default | Rebuild: a Page host pushes its rows again on its next comment change. Arrival order follows the rebuild |
| Normative, in a Durable Object | `comment_inbox_pages`, `comment_inbox_reads` and `comment_inbox_state` in a Catalog object's SQLite; `host/comment-inbox-push` in a Page host | The revisions and tombstones each inbox fences on, the read marks, the arrival counter, and each Page host's push revision and record of whose inbox holds its threads. Written while the inbox is on, the default | Backup only. Read marks have no other copy, and an inbox refuses a lower revision |
| Normative, in a Durable Object | The `mcp_event_*` tables and `catalog_alarms` in a Catalog object's SQLite | [MCP Events](REFERENCE.md#mcp-events): webhook subscriptions with their signing secrets, messages on their way, checked callbacks, the order Pages changed in, and when each alarm job runs. Written once the account polls or subscribes; `catalog_alarms` also holds the search backfill's time | Subscriptions end, and a client subscribes again at its next refresh |
| Normative, in a Durable Object | `host/render-link/<jti>` in a Page host | The render links spent on the Page that have not expired, so each opens once. Written only while `PAGES_RENDER_LINKS` is `true` | Backup only. Losing a record lets its link open again until it expires, ten minutes at most |
| Normative, in D1 only | `pages_quota_rules`, `pages_organization_memberships`, `pages_project_invitations`, `pages_placed_catalogs`, `pages_project_holds`, and the session and `pages_oauth_*` tables | Quota overrides, organization evidence, invitations, which accounts have a Catalog, Projects held for those that don't, sign-in sessions and OAuth grants | Backup. Sessions, grants and memberships also renew when the person signs in again; deleting session or grant rows signs people out or revokes agents |

For the first two rows the Durable Object is the source of truth and D1 is kept
in sync with it as a projection; D1 chooses listing candidates and never grants
access ([Catalog index](REFERENCE.md#catalog-index)). The `pages_catalog_`
prefix means projection: those tables share one migration chain, and the
reconcile, repair and cooling code may clear them because the Durable Objects
can regenerate their rows.

`page_tags` is the opposite case, by design. Tags have no real-time component
and do not live in the document; they need only REST-style writes and cross-Page
searchable reads, so D1 is their source of truth.

- **No Durable Object copy.** No Catalog entry, Page host record, or Automerge
  document stores tags, no projection step exists, and none is planned. The
  Page host only checks whether a caller may edit; it keeps no tag state.
- **Separate name and migration chain.** The table omits the `pages_catalog_`
  prefix so it is not mistaken for an index. It shares the D1 database and the
  `PAGES_CATALOG_INDEX` gate with the projection tables, but tracks its own
  schema in `page_tags_schema` (`PAGE_TAGS_MIGRATIONS`), separate from
  `pages_catalog_schema`.
- **Gate behavior.** `PAGES_CATALOG_INDEX` controls whether the Worker gets the
  D1 binding. When unset, tag writes and tag filters answer `tags_unavailable`
  and existing rows remain intact.
- **Deletion and safety.** Only permanent Page deletion clears a Page's tag
  rows: the Page host deletes them directly after the catalog tombstone,
  whether or not `PAGES_CATALOG_INDEX` is set (the projection never touches
  `page_tags`). Trash preserves tags, and reconciliation, `pages_catalog_accounts`
  resets, cooled indexes, and dropped projection tables leave them alone.

Where `page_tags` is read together with the projection, the projection only
supplies candidates (Pages the caller can see) and `page_tags` decides whether
a candidate matches. See [Page tags](REFERENCE.md#page-tags).

The search index is the first SQL in a Durable Object. Search is on by
default ([Body-text search](REFERENCE.md#body-text-search)). Unset,
`PAGES_SEARCH_INDEX` runs it under the label `1`.

| `PAGES_SEARCH_INDEX` | Search |
| --- | --- |
| Unset, or empty after trimming | On, under the label `1` |
| `false`, `0`, `off` or `no`, in any letter case | Off |
| Any other epoch label: 1 to 32 letters, digits, `.`, `_` or `-` | On, under that label |
| Anything else | Off. A mistyped value never runs under the default label |

- **Search on.** Each Page host pushes its Page to its readers' Catalogs when
  it next loads, and each Catalog creates its search tables on the first push
  or search it receives.
- **What the first deploy starts writing.** A deploy of a build with search
  starts from nothing. Each Page host writes a `host/search-push` record as it
  loads and pushes to the Catalog of each direct reader. Each of those
  Catalogs creates its index tables in its SQLite storage. An account's first
  search starts its backfill and arms one Catalog alarm for it. Each pass
  loads up to 20 of that account's Page hosts, four at a time, a second
  apart, until every Page the account owns or has shared with it is indexed.
  Each load opens the Page's document, and each Page then calls the Catalog
  of every direct reader. On a deployment with existing Pages, expect one
  such wave per person who searches. Watch Durable Object request and
  duration counts for the Page class, `search-push` and `search-backfill`
  failures in the Worker log, and each Catalog object's storage size: an
  index measured about three times the size of the text it holds. After the
  wave, each content flush sends one small push to each direct reader, and a
  search that follows a change to the account's entries lists them once to
  compare them with the index.
- **Deleting a Page waits for its readers.** With search on, a permanent
  deletion repeats its last step until every Catalog that may hold the Page's
  text has removed it, or refused the removal's form with a 400. A Catalog
  that stays unreachable, or answers any other refusal, holds that Page's
  deletion open. A deployment whose Catalogs cannot run the search SQL (a
  Catalog class without SQLite storage) cannot finish a purge: purges stay
  open until `PAGES_SEARCH_INDEX` is set to `false`.
- **Turning search off.** Set `PAGES_SEARCH_INDEX=false` and deploy. No Page
  host reads or writes `host/search-push`, no Catalog runs SQL or arms an
  alarm, the search routes answer 404, and `search_pages` answers 404
  `search_unavailable`. The MCP tool list drops `search_pages`, and
  `/llms.txt` drops its search section. The tables and `host/search-push`
  records stay where they are and are not read. Edits, revocations and
  deletions in that time reach no index, and a Page deleted while search is
  off keeps its record, which names the people it was shared with.
- **Turning search back on: use a new label.** Set a label the deployment has
  not used before, such as `2`, not the unset default. Each Catalog stores
  the label its index was last brought current under. On its first search or
  push under a different label, a Catalog marks every row it holds
  incomplete and clears its backfill bookkeeping, and its backfill asks
  every Page's host again: the host pushes current text, or answers that the
  account no longer reads the Page. The backfill also sweeps every row whose
  Page the account's entries no longer list. A Page deleted while search was
  off loses its rows, and its host sends the removals its record still
  names, then deletes the record. Under the same label nothing is marked:
  the sweep still runs, but a row whose Page the entries still list keeps
  whatever the off period left behind until its host next pushes. The new
  label costs one more wave per person who searches.
- **An index is a set of candidates.** A search shows a row only after the
  access check a listing makes, so a row that outlives its access shows
  nothing. A shared Page shows no text unless its host opens its documents.

[MCP Events](REFERENCE.md#mcp-events) is on by default. `PAGES_MCP_EVENTS`
takes the values in the table below. On, a Catalog sends webhooks to callbacks
that clients name, but only where `PAGES_OAUTH_METADATA_EGRESS=public-https` is
set. Set `PAGES_MCP_EVENTS=false` to send none.

The comment inbox push is on by default
([Comment inbox push](REFERENCE.md#comment-inbox-push)).

| `PAGES_COMMENT_INBOX` | Comment inbox push |
| --- | --- |
| Unset, empty, `true`, `1`, `on` or `yes`, in any letter case | On |
| Anything else, such as `false` | Off |

- **The first deploy with the inbox.** A Page host writes a
  `host/comment-inbox-push` record and pushes its threads to the Catalogs of
  its owner and its thread participants when it next loads, or when its
  comments next change. Each Catalog creates its inbox tables on the first
  delivery. A Page whose host does not load stays out of every inbox until
  it does. No viewer shows the inbox yet; `/api/tools` carries its read
  and mark-read operations.
- **Deleting a Page waits for its inboxes.** A permanent deletion repeats
  its last step until every Catalog the record names has removed the Page,
  as for search. This runs with the inbox off too, and a Catalog that has
  inbox tables applies the removal.
- **Inbox off.** No Page host pushes or writes `host/comment-inbox-push`,
  except to reduce and delete it in a permanent deletion, and a Catalog
  answers a push with 404. Rows and records stay where they
  are; comments, revocations and moves to Trash in that time reach no inbox
  until the inbox is on again and the Page's host loads.

## Recent edit activity

The `active_nodes` hint on `read_page` and `read_page_changes` is on by
default ([Progress and presence](REFERENCE.md#progress-and-presence)). With it
on, a commit adds microseconds; one of 10,000 patches stays near a millisecond,
since a commit records at most 256 edits per block. A read that follows a
burst of commits looks up node ids once per edited block on the live document
and holds the Page's host while it does: about 4 ms per hundred paragraphs
edited, near 40 ms when edits span a thousand, and about half a second when
they span ten thousand. Memory is bounded at 32 unread commits and 1,024 edit
positions per Page.

| `PAGES_ACTIVE_NODES` | The `active_nodes` hint |
| --- | --- |
| Unset, empty, `true`, `1`, `on` or `yes`, in any letter case | On |
| Anything else, such as `false` | Off |

## Block census

Each Page host writes how its document is split into storage blocks into the
catalog D1 table `pages_catalog_page_blocks`: the block count, top-level nodes
per block and blank blocks. Counts only, never titles or text. A host writes
its row with each content-activity flush. The hourly cron asks up to 24 active
Pages without a current row to write theirs, four at a time, so a deployment of
N Pages fills in about N / 24 hours after the build lands. Catalog migration 10
adds the table; older builds ignore it. `PAGES_BLOCK_STATS=false` turns off
the writes and the backfill.

`scripts/block-census.ts` reads the table and prints a table and a summary,
and writes a JSON file. It never writes to the deployment.

```bash
# Local: reads a copy of the catalog D1 file under dist.
tsx --tsconfig tsconfig.runtime.json scripts/block-census.ts --local dist
# Cloudflare: wrangler d1 execute --remote, under the login its environment selects.
tsx --tsconfig tsconfig.runtime.json scripts/block-census.ts --wrangler <catalog database name> --config <wrangler file>
```

## Render links

Render links are off by default
([Render links](REFERENCE.md#render-links)).

| `PAGES_RENDER_LINKS` | Render links |
| --- | --- |
| `true`, after trimming | On |
| Unset, or anything else | Off |

- **What turning it on allows.** A member's agent can open a Page it can
  read in a browser that has not signed in, for up to ten minutes per link.
  That includes a Page limited to an organization, a company domain or
  signed-in accounts. An
  operator who needs every reader signed in leaves the flag off.
- **On.** `edit_page` `set_view` answers for eligible agent credentials on
  Pages include `preview: { url, expires_at, hint }` for that view.
  `read_page` lists `render` and, when a call passes `render: "link"`, mints
  a link to the whole Page or one view. The gateway serves
  `/render/<page_id>/session`, `/connect`, `/sync` and `/assets/<asset_id>`. Each
  exchange writes one `host/render-link/<jti>` record in the Page host, and
  the host deletes expired records as it writes new ones. The routes need
  `NOTEBOOK_CLOUD_PUBLIC_ORIGIN`: the link and the origin check both use it.
- **Off.** `set_view` answers carry no `preview`. `read_page` doesn't list
  `render`. An authenticated call with it and otherwise valid arguments
  answers 404 `render_unavailable` without asking a Page host, as does every
  render route. No Page host reads
  or writes `host/render-link/` records. Records left from an on period stay
  until they are replaced or the Page is purged.
- **Turning it off ends every render.** The flag is checked on each request,
  so open render sessions end at their next request. A link minted before
  and not yet spent still opens once if the flag returns within its ten
  minutes.

## Optional Slack Work Objects

The source includes a single-workspace app endpoint at `/api/slack/events`.
It is disabled (404) unless the host supplies all of
`PAGES_SLACK_SIGNING_SECRET`, `PAGES_SLACK_BOT_TOKEN`, and
`PAGES_SLACK_TEAM_ID`. A deployment that binds `STS` reads the signing secret
and bot token from the bundle ([Runtime secrets from
STS](#runtime-secrets-from-sts)); any other deployment keeps them in the
host's secret configuration, not source or generated artifacts. The public
origin must be set to the deployment's HTTPS URL.

The operator owns the Slack app. Create it from this manifest
(api.slack.com/apps, Create New App, From a manifest), with the deployment's
hostname in both places:

```yaml
display_information:
  name: Pages
  description: Rich previews for Page links
features:
  bot_user:
    display_name: Pages
    always_online: false
  unfurl_domains:
    - pages.example.com
oauth_config:
  scopes:
    bot:
      - links:read
      - links:write
settings:
  event_subscriptions:
    request_url: https://pages.example.com/api/slack/events
    bot_events:
      - link_shared
      - entity_details_requested
  org_deploy_enabled: false
  socket_mode_enabled: false
  token_rotation_enabled: false
```

The manifest sets the scopes, the unfurl domain and the two events. The rest
is by hand, in this order:

1. In the app's settings, open Work Object Previews, turn it on, select the
   Content Item entity type and save. The manifest does not set this.
2. Install the app in the workspace. A workspace that restricts apps asks an
   admin to approve it first.
3. Give the host its three values: the app's signing secret, the bot token
   from the install, and the workspace's team ID. Deploy.
4. Verify the request URL in the app's Event Subscriptions. Slack sends a
   challenge, and the endpoint answers it only once the host has all three
   values, so this step comes after the deploy.
5. Publish a test Page preview, then check composer unfurls, channel unfurls,
   image expansion, detail refresh, update, and removal in that workspace.

The endpoint verifies Slack's HMAC signature, rejects timestamps older than
five minutes and events from other workspaces, and sends only the published
envelope. Up to five matching links are resolved concurrently with a bounded
lookup and Slack API call. The lookup reads the stored preview record, and a
Project's pointer, from R2, and asks a host only when one is missing or past
its limit ([REFERENCE.md](REFERENCE.md)). A lookup that fails or takes longer
than 750 ms is an error, so a published link is never unfurled without its
image. The links that did answer are still unfurled, and the lookup's work
finishes behind the error, so the retry reads what it stored. Failed delivery is not acknowledged as success,
allowing Slack to retry; operations replace unfurls instead of posting new
messages. Cold-host latency and real Slack rendering still require the live
qualification above. The flexpane currently shows the public snapshot, not
private document content. No Slack installation or credentials are provisioned
by building Pages.

References: [Work Objects](https://docs.slack.dev/messaging/work-objects-implementation/)
and [request verification](https://docs.slack.dev/authentication/verifying-requests-from-slack/).

## Release files and the library catalog

`build-receipt.json` maps each content-hashed viewer chunk
(`/chunks/<hash>.js`) to the sha256 of its bytes in `viewer_chunks`. Staging
([stage-artifacts.mjs](scripts/stage-artifacts.mjs)) copies exactly those
chunks, checks each one's bytes against its digest first, and refuses a changed
chunk or a `public/chunks` directory that holds any other file.

The shell's own files are hashed the same way: `app-<hash>.js`,
`app-<hash>.css`, `theme-<hash>.js`, `mermaid-<hash>.js`,
`automerge-<hash>.wasm`, `sift-<hash>.wasm` and `sift-csv-<hash>.wasm`.
`viewer_assets` in the receipt maps each to its sha256, and the name's hash
must be the first 40 bits of that digest. Staging copies exactly those seven
files, checks their bytes first, and refuses any other file of that shape in
`public`.

Every build carries the view library catalog under `public/catalog/<revision>/`:
one ES module per library and its split chunks, Sift's WASM, and
`manifest.json`, where `<revision>` is the sha256 of `manifest.json`.

- **Staging verification.** `library_catalog` in `build-receipt.json` names the
  revision and maps each file to its sha256. Staging copies only those files
  and refuses a manifest whose sha256 disagrees with the revision, mismatched
  file digests, or extra files/revisions under `public/catalog`.
- **Runtime serving.** The Pages Worker serves these files directly with CORS
  and immutable caching (so `_headers` omits them). The build embeds the revision in
  both the Worker and viewer bundle regardless of `PAGES_OUTPUT_FRAME_URL`. A
  view saved against an unserved catalog revision falls back to the current
  revision without needing re-save.

The Worker also archives each used revision in the asset bucket (`PAGES_ASSETS`)
under `catalog/<revision>/<file>` so views pinned to an older revision keep
their exact libraries ([worker/library-archive.ts](worker/library-archive.ts)):

- **Lazy, atomic copy.** No deploy step is needed. The first request for a
  build's own `manifest.json` copies the revision from build assets into
  `PAGES_ASSETS` after sending the response, uploading non-manifest files with
  bounded concurrency (6), verifying each file's sha256 against the manifest
  and the manifest's against the revision, and writing `manifest.json` last. An
  interrupted copy leaves no manifest, so readers see the revision as absent;
  a retry lists keys already under `catalog/<revision>/` and copies only the
  missing files before writing `manifest.json`.
- **Retry and deadline.** Each isolate checks the bucket once per revision.
  After a failed check or copy it backs off from 1 minute (doubling up to 1
  hour) and logs `library_catalog.archive_failed` with the revision and reason.
  Work still running after 2 minutes fails with reason `deadline` so dropped
  runtime tasks never wedge the revision.
- **Subrequests and fallback.** Archiving makes one bucket `head`, one bucket
  `list` per 1,000 keys under the revision prefix, reads each unarchived
  catalog file from assets once, and puts it once. Size the Worker subrequest
  limit for the number of files in the revision. A host without the bucket
  binding serves its build's catalog alone.

The build reports the byte size and file count of each revision.
Nothing deletes archived revisions; the retention rule is undecided. Page
deletion removes only `pages/<pageId>/` keys and never touches `catalog/`.

The receipt's `files` maps every file the release carries, except
`build-receipt.json` itself, to its sha256: `index.js`, both WASM modules,
`wrangler.json`, `public/index.html`, `public/connect.js`, `public/connect.css`, `public/_headers`,
the hashed chunks and shell assets above, and the library catalog's files. Staging refuses a receipt whose
`files` lists anything else or leaves one out, and a file whose bytes changed
since the build. The gate workflow's `release` job builds the
[release package](#deployment-neutral-release-package) from a clean checkout,
which stages this way, and checks the archive as the release workflow does
before it publishes. The job uploads nothing.

## HTTPS and HSTS

Every public deployment is HTTPS-only. Behind a proxy that ends TLS, the
Worker can see `http:` in a request URL, so it reads the visitor's scheme from
`CF-Visitor`, which the Cloudflare edge adds to each proxied request
([transport-security.ts](worker/transport-security.ts)):

| `CF-Visitor` scheme | Answer |
| --- | --- |
| `http` | `308` to `https:` on the `NOTEBOOK_CLOUD_PUBLIC_ORIGIN` host (the request's host when unset), path and query kept, before any routing. This covers every method and path, `/health`, `/api/*` and `/mcp` included. A WebSocket upgrade gets the same `308` and no socket. |
| `https` | Served, with `Strict-Transport-Security: max-age=31536000` |
| absent or malformed | Served as-is, without HSTS |

No route is exempt. A request without Cloudflare headers, such as one to
`pnpm run dev` on localhost or to a local workerd listener, is served as-is, and
outside probes use `https://`. `X-Forwarded-Proto` is not read: the gateway
treats it as untrusted client input.

HSTS has no `includeSubDomains` or `preload`. Other `runtimed.run` hosts are not
Pages', so this host does not pin them. The header is set per request, not in
`public/_headers`, because it depends on the visitor's scheme.

After a deploy, check both answers through the edge:

```sh
curl -sI https://<host>/health | grep -i strict-transport-security   # must print the header
curl -sI http://<host>/health | grep -iE '^HTTP|^location'           # 308, location: https://<host>/health
```

If the HTTPS response has no `strict-transport-security`, the Worker did not
see `CF-Visitor` (for example, a proxy dropped it), so plain HTTP is not being
redirected either. With Always Use HTTPS on, the second check shows
Cloudflare's own redirect instead.

Cloudflare's **Always Use HTTPS** zone setting redirects at the edge before a
request reaches the Worker. It complements the Worker redirect. It is a zone
setting an operator changes in the Cloudflare dashboard; no helper here sets it.

## Local runtime

Local development, the browser E2E harness and CI run Pages on
[workerd](https://github.com/cloudflare/workerd), the runtime Cloudflare
Workers use. `package.json` pins the exact version and `pnpm-lock.yaml` its
hash. Cloudflare updates its own fleet, so the pin can trail production. To
move it, change the version, then run the unit tests and the browser E2E.

[local-workerd.mjs](scripts/local-workerd.mjs) compiles `dist/wrangler.json`
with the local variables, adds the `internet` service in
[local-internet.capnp](scripts/local-internet.capnp), and serves the result on
127.0.0.1. That service lets the Worker fetch private addresses, which the
loopback OIDC issuer needs and which a Wrangler config can't allow yet
([cloudflare/workerd#9021](https://github.com/cloudflare/workerd/issues/9021)).
It is for local development and tests only: never serve a deployment with it.
D1, R2, crons and the Cache API need workerd's `--experimental` flag.

workerd is not all of Cloudflare. Locally there is no edge, so nothing sets
`CF-Visitor` or compresses static assets, and D1 has no read replicas. Check
those on a deployment.

## Deployment QA

After a deploy, verify:

- Exact release/build hashes (`/health` reports `build` equal to the manifest's
  `build_receipt.build_id`).
- Anonymous denial, real OIDC sign-in, MCP/API-key operations, live peers, and
  durable receipts.
- Reconnect and restart recovery using disposable QA Pages. A process restart
  does not prove power-loss or object-store failover recovery.
- Preservation of existing documents, sessions, ACLs, and assets.

Copying a document or its assets between deployments is separate from
deployment; a deploy does not migrate another environment's data.

## Reload banners and compatibility

Open tabs from an earlier build show a reload banner after publication and keep
working until the person reloads. A release that raises `MIN_VIEWER_PROTOCOL`
pauses editing in tabs that read the floor until they reload; it does not stop
older viewers or API clients ([Build updates](REFERENCE.md#build-updates)). A
rollback publishes a different build id too, so open tabs see the banner again.

Any rollback build must open plain Automerge Pages; see [Rollback and Page
record storage](#rollback-and-page-record-storage).

## D1 projection and rollback rules

- **`PAGES_CATALOG_INDEX` gate.** Local development and the E2E harness set
  `PAGES_CATALOG_INDEX=1`; a Cloudflare deployment sets it in its own Wrangler file's `vars`.
  Changing this epoch label starts account reconciliation on the next listing
  (which may span several listings). Unsetting it disables the index so listings
  read Catalog entries directly, and also removes the D1 binding that tags use:
  tag writes and tag filters answer 503 `tags_unavailable` until set again. The
  `page_tags` rows stay untouched because Catalog entries hold no tags.
- **Additive projection and repair.** Catalog entries keep their keys and shape,
  and older builds ignore the `pages_catalog_*` projection tables. After a
  rollback, accounts repair their projection within six hours of their next
  listing, or immediately when `PAGES_CATALOG_INDEX` changes. Repair rebuilds
  projection rows only and never touches `page_tags`
  ([Where state lives](#where-state-lives)).
- **Lazy additive migrations.** Index migrations run lazily on first use and
  must stay additive so rollback builds keep working against newer schemas.
  Migration 2 adds per-principal title snapshots and clears reconcile markers
  so each account rebuilds on its next listings; migration 3 adds
  `lifecycle_revision` to Page rows, which older builds ignore.
- **Listing cursors.** Cursors are sealed with a key derived from the active
  session key, expire after 24 hours, and open under any key in the keyring
  ([Session key rotation](#session-key-rotation)).
- **Projects held for newcomers.** A build without `pages_project_holds` never
  reads it. A Project shared with someone who has not signed in yet stays off
  their list until a build that reads the table runs again. Sharing it again from
  the older build also lists it.
- **`page_tags` isolation across rollbacks.** `page_tags` is normative with its
  own `page_tags_schema` version table, and its migration only adds
  (`CREATE ... IF NOT EXISTS`). Databases where a pre-release build recorded it
  as catalog migration 9 keep their rows, and the catalog chain skips the
  unlisted version 9. Older builds ignore `page_tags`, so its rows persist
  across rollbacks. A pre-tags build that deletes a Page leaves orphan tag rows;
  they are invisible (listings start from caller access rows) and harmless.
- **Monotonic lifecycle revisions.** Lifecycle state changes, retirements, and
  access writes apply only from a revision at least as new as the row's, so a
  delayed trash retirement cannot undo a restore.

## Read replicas

D1 keeps one primary. With
[read replication](https://developers.cloudflare.com/d1/best-practices/read-replication/)
on, it also keeps read-only copies in other regions, and they can lag. Pages is
safe to run with it on or off: without it, the primary answers everything. Turn it
on for the `DB` database with Cloudflare's tools; Pages has no setting for it.
Turning it off can take up to 24 hours to reach every replica.

[worker/d1-sessions.ts](worker/d1-sessions.ts) decides which copy may answer:

| Read | Copy | Why |
| --- | --- | --- |
| Schema versions | Replica, if it says the schema is current | Versions only grow. Otherwise the primary decides |
| Project invitations | Any | Candidates only: the Project host checks and claims the invitation. A new one can appear late |
| Quota rules | Any | Already cached for five minutes. The replica's lag adds to that ([Page quotas](#page-quotas)) |
| Listing index, when one query returns the whole list | Any copy that has reached the account's saved bookmark | A new Page must list at once ([Catalog index](REFERENCE.md#catalog-index)) |
| Page listings with more pages to read | Primary | Rows change places as Pages are edited, so mixing copies can repeat or skip one |
| Tags, and listings with a `tags` filter | Primary | Tag writes don't save a bookmark |
| Sessions, organization memberships, OAuth grants | Primary | A stale answer could keep access that was taken away, and refill a cache with it |

Every write goes to the primary. A replica that fails is not an outage: the
primary answers, or the listing reads the Catalog.

Set a new `PAGES_CATALOG_INDEX` label, one this deployment hasn't used, in the
same deploy when:

- **You point `DB` at a different database.** Bookmarks belong to one database.
- **You roll forward after a rollback to a build without D1 sessions.** That
  build indexes new Pages without saving a bookmark. The saved one then predates
  them, and a lagging replica could leave them out of a listing. The first deploy
  of a build with sessions needs no new label: no bookmark is saved yet.

The new label discards the saved bookmarks. Each account's listings read its
Catalog until its index is rebuilt.

## Trash and Project rollback rules

**Trash behavior on older builds.** Trashed Pages keep `deleted: true` in the
Page record.

- A build without Trash returns `404` to every caller (including the owner),
  never loads or serves the document, ignores `trash/` catalog entries, and
  rejects Trash receipt replays as idempotency conflicts.
- An older owner delete with a fresh key deletes the Page permanently: it
  removes the document and writes the owner's `host/deleted` tombstone while
  leaving the Page record and `trash/` entry unchanged.
- After rolling forward, the Trash listing drops tombstoned entries, and the
  Catalog refuses every lifecycle request for that Page with `404` before
  forwarding (including resumed ones). It also notifies the Page on a host-only
  route so the Page records the deletion and answers like a missing Page. Until
  notified, a direct open finds no document, answers `503`, and retries on the
  next request. The Page never calls its owner's Catalog.

**Project (`Space`) storage.** Projects add a Durable Object class (`Space`,
binding `PROJECTS`, migration tag `v3`), `space/<id>` Catalog entries, location
fields on owned Catalog entries (Page records carry none), and catalog-index
migration 4 (placement columns on `pages_catalog_pages`, unused now, and
`pages_catalog_spaces`, rebuilt in migration 8).

- On Cloudflare, removing a Durable Object class takes a `deleted_classes`
  migration that erases its storage, so a Cloudflare rollback must keep
  exporting `Space` and its binding.
- On celld, a build without `Space` logs `celld runtime start failed for
  Space:<id>: no Worker exports Durable Object class Space` once per resumed
  Project cell, then serves normally (though rolling back past location shape 2
  is forbidden below).
- Pre-Spaces builds ignore the new fields, keys, and tables, do not refuse to
  trash a Page with sub-pages, and do not protect a Project's content document.
  After rolling forward, a Page whose parent is in Trash shows at the Project's
  top level, and a resumed creation under such a parent answers
  `parent_unavailable`.

**Live table storage.** Live tables add a Durable Object class (`LiveTable`,
binding `TABLES`, migration tag `v4`). A rollback must keep exporting the class
and its binding: on Cloudflare, removing it takes a `deleted_classes` migration
that erases every table. A rollback build that purges a Page doesn't tell its
tables, so their rows and slots stay. A build without live tables says the
dataframe's source is unavailable.

**Project content document (location shape 2).** A Project's content is its own
document, not a Page in the tree:

- `get_project` names it as `document_id`; Page tools address it by
  `project_id` in place of `page_id`; `list_pages` never lists it; `move_page`,
  `delete_page`, and `purge_page` refuse it with `project_content_protected`.
- `create_page {project_id}` makes a top-level Page with `parent_id: null`, and
  `list_pages {project_id, parent_id: null}` lists those.
- In the owner's Catalog, the content document keeps its `page/<document_id>`
  entry (preserving title, quota slot, D1 owner row, and direct grants) marked
  `project_content: <project_id>` with no location fields; `space/<id>` records
  name it as `document_id`. This layout is location shape 2
  (`LOCATION_SHAPE_VERSION` in `worker/location-shape.ts`, stamped in
  `host/location/shape`).

**Rollback floor.**

- Never roll back to a build before #4853 (location shape 1: builds that stored
  Project content as a `home: true` root Page with `space/<id>.home_page_id`, or
  predate D1 schema 8). Nothing in this build reads or checks for that shape.
  The one-shot migration moved every Catalog to location shape 2 (production
  converted 2026-11-05). An older location pass
  mistakes shape 2 for shape 1, moves root Pages back under the content
  document, and fails D1 Space upserts against schema 8.
- Any future rewrite of location entries must bump `LOCATION_SHAPE_VERSION`
  (to 3) and check for the retired shape before stamping a Catalog.
- Builds before #4712 (predating `parent_id: null` `move_page` receipt support)
  cannot replay those receipts. Because the move already landed, a client
  hitting that condition should read or list the Page instead of retrying.

## Rollback and Page record storage

A Page's host record names its record storage. This build opens only
`automerge` (plain Automerge sync) and refuses any other mode with
"Unsupported Page record storage mode", except on a deleted Page, which serves
nothing. Builds before a2c9d5dde don't know `automerge`, so a deployment that
holds plain Automerge Pages can't run them.

Each build receipt lists the modes its Worker opens as `record_storage`
(`shared/record-storage.ts`); the release manifest carries the receipt. A
receipt without the list counts as opening only the Subduction modes, which
covers every build before the list existed, including a2c9d5dde and #4770.

A deployment that holds plain Pages also needs `plain_storage_formats` to
include `doc-store-v2-host-actor-prefix`, from the same shared module. This
capability covers DocStore v2 and host actor namespace admission. A receipt
without it is unsafe even with `automerge` in `record_storage`: older builds
can discard incremental history or admit forged host actors.

DocStore stores manifests only at `sync/<doc>/m2`. Old viewer bundles sharing
IndexedDB see no manifest for v2 documents and must resync, rather than
interpreting a v2 manifest as a v1 document.

Check a release's `record_storage` and `plain_storage_formats` before
installing it or rolling back to it. A deployment that holds `automerge` Pages
can't roll back past a2c9d5dde, and can't run a2c9d5dde or #4770 either,
because their receipts predate the list.

## Projects and their storage identity

Storage names Projects as Spaces. Callers see
Projects: tool names, `project_id`, error codes, routes and viewer labels.
Storage keeps every Space name exactly as 3548b9750 writes it:

- the `Space` Durable Object class, now behind the `PROJECTS` binding;
- `space/record` with `space_id` inside each Project's object;
- `space/<id>` Catalog entries with `space_id`;
- `space_id` on owned Catalog entries (Page records carry no location);
- journal intents (`spaceId`, `space_recorded`), receipts and fingerprints
  (`create_space`, `update_space`);
- the D1 `pages_catalog_spaces` table, the `space_id` column and the
  `host/index/spaces-*` markers. There is no migration 5.

`worker/project-api.ts` is the only place the names meet. The gateway maps each
call's tool name and `project_id` to the stored names, and each result's
`space_id`, `space`, `spaces` and `kind: "space"` back. Messages and error
codes aren't stored, so they say Project at the source.

Two reasons. A rollback build must read the same records, and every key or
table move is a window where one build writes where the other doesn't look.
And celld already ties storage identity to the class name, so the class can't
be renamed anyway. A probe on celld 0.6.3 with one persistent data directory
and a Durable Object that stores one value showed:

- A Wrangler `renamed_classes` migration (`Space` to `Project`) does not deploy:
  ``celld deploy` does not support these migration keys: renamed_classes. Class
  rename, delete, transfer, and non-SQLite migration semantics need an explicit
  persisted-state contract before deployment.`` The old build then started again
  with its value intact.
- A new `Project` class beside `Space` (`new_sqlite_classes` in a new tag) starts
  empty. celld keys Durable Object storage by `Class:ID`.
- Renaming only the binding (`SPACES` to `PROJECTS`, `class_name: "Space"`)
  reads the existing value back.

Projects use `prj_` IDs. IDs aren't key names, so a `prj_` Project is stored
under `space/prj_<uuid>`.

Stored intents keep the Space names. A `create_space` interrupted before its
content document finishes when retried as `create_project` with the same key
and payload: the fingerprint still uses the stored operation name. A
`create_page` interrupted before its Page finishes when retried with
`project_id`, the same key and the arguments in the same order: its pending
Catalog entry holds the location. Fingerprints have always covered argument
order.

Clients with a cached tool list or bundle are refused before anything runs, so
no idempotency key is consumed. The old tool names answer
`` `create_space` was renamed `create_project` `` (code `tool_renamed`, and the
same for the other three). A `space_id` argument answers
`` `space_id` is now `project_id` `` (`argument_renamed`).

Rolling back to 3548b9750 is not supported: it predates #4853 and location shape
2 (see [Trash and Project rollback rules](#trash-and-project-rollback-rules)).

## Creation intent conflicts

A Page writes `host/creation` before it imports a new document and deletes it
once the new record is durable. Earlier builds installed that intent's metadata
again whenever it was still present, at boot or on a create or register replay.
If a creation's flush failed and the Page changed afterwards (an ACL grant,
Trash, a restore), that reinstall dropped the change and reset
`lifecycleRevision` to 0. This build always keeps the installed record.

At boot, a Page that holds both an intent and an installed record that disagree
logs one line:

```json
{"service":"nteract-pages-native","event":"page.creation_intent_conflict","page_id":"…","fields":["lifecycleRevision","acl"],"timestamp":"…"}
```

`fields` names which of `lifecycleRevision`, `acl`, `deleted`, `trash`,
`purged`, `deletion` and `placement` differ, never their values. Such a Page was
at risk, not damaged: this build keeps its installed record. An active Page then
finishes the creation and drops the intent; a trashed or deleted Page keeps the
intent and logs again on each cold start. After a deploy, search the deployment's logs
for `page.creation_intent_conflict` to see whether any Page is affected.

A Page that an earlier build already reinstalled has no intent left, because the
reinstall deleted it, so it never logs this line. Its record shows a
`lifecycleRevision` below the highest `revision` in its `host/lifecycle/*`
receipts, or below the owner Catalog entry's `lifecycle_revision`, or it is
active while the owner's Catalog lists it in Trash.

There is no repair tool. To repair a Page:

1. Copy the Page's Durable Object storage before changing anything.
2. Restore the record from the newest backup taken before the reinstall. If
   there is none, rebuild the lifecycle fields by hand. Set `lifecycleRevision`
   to the larger of the highest receipt revision and the Catalog's
   `lifecycle_revision`. Then set `deleted`, `trash` and `deletion` to match the
   newest receipt.
3. Never infer an ACL from the creation intent, the Catalog's shared entries or
   the receipts. Restore it from a backup, or ask the owner to grant access
   again.

## Document formats

A **document format** is the per-document-type schema number (`pages.page` 3
and `pages.comments` 2 in a build of `main`), whereas a **stored form**
([below](#stored-forms-and-rollback-rules)) is the storage layout around those
documents (`v1`: rich-text blocks, separate comments document, and plain
Automerge sync, versus earlier stored forms).

Each build receipt lists the formats its build reads under
`document_formats`. A release that does not read a deployment's formats cannot
open its documents, so check the receipt before installing it or rolling back
to it. The Page host checks each Page's own record: a record
stores its documents' formats as `documentFormats`, from creation or
registration on. Discovery reports those formats, the socket requires them,
and a record in any format the running build doesn't write is refused with
`409 document_format_unsupported` on every document route while its owner can
still list, trash, restore and permanently delete it
([REFERENCE.md](REFERENCE.md#document-formats-in-the-host-record)).

A record without the stamp, or stamped with `pages.page` 2 and
`pages.comments` 1, is refused the same way. Format 3 moves node ids, so a deployment moves to it
by starting empty: a Page that remains in an earlier format is refused one by
one rather than opened. No command empties a deployment.

## Stored forms and rollback rules

Unlike the per-type document format numbers above, **stored form** describes
the host storage layout: a deployment of this build holds only the `v1` stored form
(rich-text blocks, comments in their own document, `comments_doc` on every live
or trashed host record, and plain Automerge sync), replacing earlier stored
forms.

| Rule | Why |
| --- | --- |
| Don't restore a backup taken before 2026-11-05 onto a deployment running this build | It holds forms this build refuses with `409 stored_form_unsupported`; a live Page record without `comments_doc` fails at boot |
| Roll back only to a build that has #4884 | Earlier admission requires `body` on every comment message; this build writes none |
| Never revert #4884 on `main`; fix forward | Released builds come from `main` |
| `MIN_VIEWER_PROTOCOL` is 3 | Earlier viewers write refused comment forms (`outdated_form`) and must reload |
| Subduction Pages are refused ("Unsupported Page record storage mode") | This build has no Subduction code |

Leftover records from the migrations (`host/comments-migration/*`, converted
Subduction records under `repo/`, `host/actor/`, `host/binding/`,
`host/signer`) stay until a purge deletes them. Nothing reads them. Purging a
Page whose record carries `recordStorageMigratedFrom` deletes its converted
Subduction records from the Page's own storage (`purgeConvertedRecords`).

For a separately created v2 namespace, document its own format and rollback
floor. A reset permission alone does not establish that old data or receivers
are absent.

## Old PageRecords objects

The `PageRecords` class and `PAGE_RECORDS` binding are declared with an empty
class body (`worker/page-records.ts`). No code calls the binding: purge
does not call a Page's `PageRecords` object, and no path reads, writes or
clears an object's storage. No release-package build writes a `buffered`
Page.

Removing the class needs a `deleted_classes` migration. celld 0.6.3 knows
`new_sqlite_classes`, `old_tag`, `new_tag` and `steps`, not `deleted_classes`,
and refuses `renamed_classes`. Until celld accepts it, the class stays and so
does the `v2 new_sqlite_classes: ["PageRecords"]` migration tag.

## Page quotas

Each account may hold a limited number of active Pages and, separately, the
same number in Trash. `PAGES_DEFAULT_PAGE_QUOTA` sets the deployment's default.
Without the variable the Worker uses 250. Changing the default needs a deploy
with the new value.

Rules in D1 override the default for one account or one email domain:

```sql
CREATE TABLE pages_quota_rules (
  match_kind TEXT NOT NULL CHECK (match_kind IN ('principal', 'email', 'domain')),
  match_value TEXT NOT NULL,
  page_limit INTEGER NOT NULL CHECK (page_limit >= 0),
  note TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (match_kind, match_value)
);
```

| Precedence | Rule | Example |
| --- | --- | --- |
| 1 | `principal` equal to the authenticated account ID | `('principal', 'user:example:Member42', 1000)` |
| 2 | `email` equal to the account's server-verified email | `('email', 'someone@example.com', 1000)` |
| 3 | `domain` equal to that email's domain, lowercased | `('domain', 'anaconda.com', 500)` |
| 4 | the deployment default | `PAGES_DEFAULT_PAGE_QUOTA` |

A rule replaces the default and may be lower. Setting `0` pauses the account:
it cannot create, restore, or add sub-pages or Projects, while existing Pages
stay readable and movable to Trash. With no matching rule, every account gets
the default.

- **Normalization.** Store emails lowercased and trimmed, and domains
  lowercased without `@`; the resolver normalizes the same way and ignores
  values that cannot match. For a principal rule, copy the exact case-sensitive
  `principal` from the account’s `list_pages` result. It applies across credentials,
  including older OAuth grants without verified email. A Project editor adding
  a Page uses the owner's current principal rule, even while the owner is offline.
- **Caching and D1 failures.** The Worker creates the table on first use (via
  its own `pages_quota_schema` version table) and refreshes it once per isolate
  every 5 minutes, so changes take up to 5 minutes to apply. With
  [read replicas](#read-replicas) on, add the replica's lag, which D1 doesn't
  bound: a refresh from a replica without the change keeps the old rules for
  another 5 minutes. If D1 fails,
  accounts get the default and the Worker logs a `page-quota` failure; failed
  reads retry after 30 seconds, and a hanging schema setup is abandoned after
  30 seconds so a recovered D1 resumes applying rules without a restart.

A listing that finds a Catalog's stored Page counts wrong rewrites them and logs
one line without the account:

```json
{"service":"nteract-pages-native","event":"catalog.count_repaired","active":3,"trash":0,"timestamp":"…"}
```

Expect it after a rollback build has written Catalog entries. Without a rollback,
it points at a write path that skips the counts.

### Changing quota rules

[quota-rules.mjs](scripts/quota-rules.mjs) prints the SQL that reads or
changes rules. It runs nothing: execute the statements against the
deployment's auth D1 (the Worker's `DB` binding) with that deployment's own D1
tooling, such as `wrangler d1 execute` for a Cloudflare deployment.

```bash
node scripts/quota-rules.mjs check      # tables, schema version, rule count
node scripts/quota-rules.mjs list
node scripts/quota-rules.mjs get    email someone@example.com
node scripts/quota-rules.mjs set    principal user:example:Member42 1000
node scripts/quota-rules.mjs set    email someone@example.com 1000 --note "design partner"
node scripts/quota-rules.mjs set    domain example.com 500
node scripts/quota-rules.mjs set    email paused@example.com 0
node scripts/quota-rules.mjs delete domain example.com
node scripts/quota-rules.mjs delete domain example.com --rows preflight.json
```

| Option | Meaning |
| --- | --- |
| `--note TEXT` | `set` only: a note of at most 200 characters. |
| `--rows FILE` | `delete` only: the rows the preflight returned, as JSON. |

`check`, `list` and `get` print one read-only statement each. `set` and
`delete` print a `-- preflight` statement and a `-- write` statement apart.
Run the preflight first and run the write only if the preflight shows both
`pages_quota_rules` and `pages_quota_schema` and a schema version the script
knows (1 or 2; principal rules need 2). A `set` also needs fewer than 1,000
rules or a stored row for the rule. The script prints these conditions under
the write.

- **Values.** The script never accepts SQL. The kind is `principal`, `email`,
  or `domain`. Values are normalized as the Worker normalizes them
  (`worker/quota-rule-match.ts`, shared by both), and a value no account could
  match is refused. The limit is a whole number from 0 to 10,000. Values and
  notes reach the SQL only as `CAST(X'<hex>' AS TEXT)`. Run it with Node 22.18
  or later, which loads that module's TypeScript import without a build step.
- **Limit 0** pauses Page creation for the match: the account can't create or
  restore Pages, or add sub-pages or Projects. It keeps its Pages, can read
  them, and can still move them to Trash.
- **`set` writes the whole rule.** Leaving out `--note` clears the note. The
  write reads the row back in the same transaction. It adds no new rule when
  the table already holds 1,000, because past that the Worker ignores every
  rule.
- **Stored spellings.** The Worker normalizes stored values again, so a row
  written by hand as `Example.COM` still matches `example.com`. The preflight
  reads every stored row of the rule's kind. `set` writes the canonical form;
  an older spelling stays stored but no longer applies.
- **`delete` needs the preflight's rows.** Without `--rows`, `delete` prints
  only the preflight. Save its rows as JSON, either an array of rows or the
  result sets that hold them in `results`, and pass the file with `--rows`.
  The script then prints the write, which removes every stored row the Worker
  reads as the named rule, however it is spelled, and lists those rows. Each
  row is deleted only if its `updated_at` still matches the preflight, so a row
  changed since then survives and shows up in the write's read-back.
- **The Worker owns the tables.** The script never creates a table. After
  deploying a quota build, call `list_pages` once before the first rule.
- **Five-minute cache.** Each Worker isolate reads the rule table at most once
  every five minutes. A change can take that long to apply, plus the lag of any
  read replica, and different isolates can disagree until then. To pause an
  account, don't assume it's paused until `quota.limit` says so. Poll `list_pages` for `quota.limit` rather
  than expecting it at once.
- **A failed write may have committed.** A D1 error doesn't prove that nothing
  was written. Read the rule back with the `get` statement before running a
  write again.

## Identity provider

The standard Pages deployment uses Anaconda. Other deployments can use one of these sign-in methods:

- A pre-registered OIDC client can use [server OIDC sign-in](#server-oidc-sign-in).
- `PAGES_AUTHSU_URL` enables [authsu passkey sign-in](#authsu-passkey-sign-in).
- `PAGES_KILO_APP_URL` enables [Kilo redirect sign-in](worker/kilo-handoff.ts).
- `PAGES_TAILSCALE_LOGINS` enables [Tailscale sign-in](#tailscale-sign-in) on a tailnet.

The [provider registry](worker/custom-providers.ts) connects these sign-ins
to the gateway. The [identity profile](identity-provider.ts) describes the
credentials and sharing capabilities available to people and agents.

With any provider, each isolate remembers a browser session it read from
D1 for at most 10 seconds, and never past the session's expiry
([session-memo.ts](worker/session-memo.ts)). Signing out forgets it in the
isolate that handles the sign-out. After sign-out or sign out everywhere,
another isolate may accept the session for up to 10 seconds. The bound is a
constant, not a setting.

### Server OIDC sign-in

Register the Pages origin's `/oidc` callback with the issuer. Set
`NOTEBOOK_CLOUD_OIDC_FLOW=server`, `NOTEBOOK_CLOUD_PUBLIC_ORIGIN`,
`NOTEBOOK_CLOUD_OIDC_ISSUER` and `NOTEBOOK_CLOUD_OIDC_CLIENT_ID`. Set
`NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE` to a stable value unique to that
account directory before creating documents. Pages uses it with the subject
to identify the owner. Configure the deployment's D1 binding and session
signing key as for other browser sessions.

The server flow uses authorization code with PKCE. It validates the ID token
and a signed JWT access token whose audience includes the Pages client ID
or a configured `NOTEBOOK_CLOUD_OIDC_AUDIENCE`. A confidential client also
needs `NOTEBOOK_CLOUD_OIDC_CLIENT_SECRET` as a deployment secret.
For a Keycloak public client, enable the standard authorization-code flow
and PKCE S256, and register the exact callback URI. Make the realm's
`offline_access` role available to the user and the `offline_access` client
scope available to the client. Pages requests it to renew sessions. Add an
audience mapper that includes the Pages client ID in the **access token**.
The ID token already names the client.

The [authsu adapter](#authsu-passkey-sign-in) supports authsu's public client
metadata, opaque access token and organization claim.

With a registered issuer and no Anaconda key verifier, Pages offers agent
connections through OAuth. Email invitations require verified address
evidence. The issuer supplies no Pages organization directory. Company-domain
sharing is off by default. Existing OIDC deployments that explicitly enable
`anaconda.com`, the reviewed company domain, and set their principal
namespace retain their domain grants. The standard
Anaconda deployment configures its key verifier explicitly.

### authsu passkey sign-in

authsu is a standard OAuth 2.1 and OpenID Connect provider. For sign-in, Pages
is a public client of [authsu](https://github.com/susu-dot-dev/authsu): it
identifies itself by the URL of its client metadata document and holds no
secret. The organization directory uses a second, confidential identity, the
app client, through [token exchange](#authsu-passkey-sign-in) below.
People register a passkey and sign in on the issuer's frontend. Pages opens its
own browser session after the authorization code exchange. MCP clients connect
to the Pages OAuth server at the Pages origin and receive a Pages token for
the scopes the person approves.

For a Pages site at `https://pages.example.org`, configure these Pages variables:

```json
{
  "NOTEBOOK_CLOUD_PUBLIC_ORIGIN": "https://pages.example.org",
  "PAGES_AUTHSU_URL": "https://auth.example.org"
}
```

`PAGES_AUTHSU_URL` is the authsu API's bare HTTPS origin. Pages names its own
public origin (`NOTEBOOK_CLOUD_PUBLIC_ORIGIN`) as the RFC 8707 `resource` on
the authorize request and on the code and refresh exchanges, because authsu
issues Pages a grant only for that app resource. Leave `PAGES_AUTHSU_RESOURCE`
unset. Any value other than the Pages origin (including a trailing slash or a
path) makes every request answer 500 `server_misconfigured`, health checks
included, and logs `config.authsu_invalid` naming the setting, until it is
removed. A malformed `PAGES_AUTHSU_URL` fails the same way. A deployment that
leaves `NOTEBOOK_CLOUD_PUBLIC_ORIGIN` unset has no origin to compare at
startup, so a wrong resource there fails only sign-in and renewal. Keep the existing Pages
D1 binding, migrations and [session signing key](#session-key-rotation).
Pages issues principals under `user:authsu` by default. An installation can
set `PAGES_AUTHSU_PRINCIPAL_NAMESPACE` before onboarding. Keep that namespace
and issuer paired with the same accounts to preserve document ownership. A
different issuer needs a distinct principal namespace.

Authsu can supply an optional issuer-hosted `picture` URL in a profile-scoped
ID token and in organization directory entries. Pages uses the sign-in picture
on the account button and the directory picture in member search. Signing in
again reads a new picture claim. Pages records the last verified picture URL
for each issuer and principal in its D1 database. Readers of a Page can see
that picture on the author's browser comments, including comments written
before upload. An author with an existing session can sign in again to make
their picture available after upgrading. If the issuer removes a picture or
the image fails to load, the comment shows the author's initials.

When upgrading from the initial authsu adapter, switch traffic to the new
version in one cutover. Users sign in once after the cutover. During a
split rollout the two versions can clear each other's session cookies. Rolling
back to the old version also requires signing in again.
New authsu sessions are bound to the issuer, Pages origin, app resource
and namespace. Changing one requires signing in again. Pages OAuth agent
grants have their own lifetime. Before switching account directories, each
account can revoke its grants and sessions on the old deployment through
**Connected agents → Sign out everywhere**. See the
[account revocation procedure](REFERENCE.md#authentication-and-sharing). Signing in again preserves document ownership under the same
issuer and namespace.

Separate tabs have independent sign-in attempts, but authsu permits only one
live grant for the same account, client, and resource. If the newer grant is
exchanged first, the older tab can show **Sign-in didn't finish**. That
response does not sign the newer tab out.

Configure the issuer and its passkey UI as well:

1. In authsu, set `API_ORIGIN` to the issuer URL and `UI_ORIGIN` to the origin
   serving its registration, passkey sign-in and authorization screens. authsu uses the
   UI's full origin for WebAuthn and the UI hostname as its relying party ID.
   Changing that hostname requires people to register new passkeys. Follow the
   [authsu operator runbook](https://github.com/susu-dot-dev/authsu/blob/8829b3eb72423946c138a8aa9aa5de0550633af4/docs/runbook.md)
   to initialize the issuer and authorize registrations.
2. Register the Pages origin as the **app resource** and the exact URL
   `https://pages.example.org/oauth/client.json` as its trusted client. In
   authsu these are reviewed entries in its audience table
   (`internal/audience`), and the app resource is compared whole against the
   `resource` Pages sends. Update the table for your deployment and deploy
   that issuer. Pages requests `openid email profile offline_access`. The app
   resource defines `pages:*` and `mcp:*` scopes of its own, and authsu's own
   scopes (such as `directory:read`) are `invalid_scope` there. Pages reaches
   them only by the [token exchange](#authsu-directory-token-exchange) below.
3. Check the issuer's `/.well-known/openid-configuration` returns its exact
   issuer origin. The issuer must be able to fetch the public Pages client
   document. Check that the document lists `https://pages.example.org/oidc`
   as its redirect URI and `none` for token endpoint authentication.
4. Visit `https://pages.example.org/api/auth/login`. Sign in with a passkey
   on the issuer's UI and confirm the browser returns to Pages and opens the
   library. To connect an agent, open `/connect` on the Pages site, approve
   the client's OAuth request in the browser and call `list_pages`. For clients
   with a public metadata document, configure [outbound HTTPS](#outbound-requests).

The optional Pages variable `PAGES_SIGNED_OUT_HOME=sign-in` sends guests who
open `/` in a browser straight to sign-in, then back to `/`. With an existing
session the library opens at `/` without a redirect. Leave the variable unset
for the default home screen. A direct Page or Project link keeps its own sign-in destination.
Closing the device's passkey prompt leaves the sign-in attempt with the
issuer's frontend. If the issuer returns an OAuth error to the Pages callback,
Pages shows **Try again**. A cancelled sign-in creates no Pages session.

The issuer can supply an organization ID, which Pages can offer under **Link
access** on Pages and Projects. authsu supplies no verified email address for
claiming email invitations. Tokens authsu issues are bound to the audience
they were issued for (the Pages app, or authsu's own API) and are not accepted
by the Pages MCP endpoint. Agents connect with the OAuth credentials Pages
issues.

#### authsu directory token exchange

Searching an authsu organization for people to share with needs a credential
for authsu's own API, and the sign-in token is for the Pages app resource. Pages
trades that token for one by [RFC 8693](https://www.rfc-editor.org/rfc/rfc8693)
token exchange, as authsu's one confidential client. Set the Worker secret
`PAGES_AUTHSU_CLIENT_SECRET` to the value of authsu's `APP_CLIENT_SECRET`
(32 to 256 visible ASCII characters, no spaces; authsu's `make
config-set-app-client-secret` generates one and prints it once):

```bash
wrangler secret put PAGES_AUTHSU_CLIENT_SECRET
```

At each sign-in and each session renewal Pages posts to `<issuer>/oauth/token`
with `grant_type=urn:ietf:params:oauth:grant-type:token-exchange`, the access
token that code or refresh response just returned as the `subject_token`, the
issuer origin as the `audience`, and `scope=org:read directory:read`. It
authenticates with HTTP Basic only: the client id `app.susu.dev` (authsu's name
for the app, not the Pages client document URL) and the secret, each
form-urlencoded and then base64 encoded. It sends no `client_secret` or
`client_assertion` parameter. The token authsu issues lasts five minutes and has
no refresh token. Pages seals it for the account and organization and keeps
neither the user's access token nor the exchanged one in the clear.

Without the secret, or with one that is not 32 to 256 visible ASCII characters,
Pages sends no exchange and the directory is off. A wrong or rotated secret is
answered `invalid_client`, and an issuer without the secret configured answers
503. In every case people still sign in, sessions still renew and **Link
access** by organization stays available; only the member search in the **Share**
menu is unavailable, until the next renewal after the secret is right. After
rotating `APP_CLIENT_SECRET` in authsu, set the same value here; until then
the exchange is refused and member search is unavailable. Each time Pages
ends up with no credential it logs a `pages.authsu.directory_credential` line
naming the state and nothing else: `refused`, `unavailable`, or `disabled`
with `reason: "client_secret_unusable"` for a secret that is set but
malformed. An unset or empty secret logs nothing.

The exchanged token is the only directory credential, it lasts five minutes,
and Pages does not keep the user's access token to exchange it again. The
session's renewal is the only point where a fresh access token exists, so that
is where Pages exchanges again. To keep a credential from lapsing before that,
a session that holds one has a proof of at most five minutes, and the browser
renews it a couple of minutes before it ends, which replaces the credential.
A session without one keeps authsu's 15-minute proof. If the exchange fails
at a renewal, the session and the organization evidence still renew; only the
credential is missing, and member search is unavailable until the next
renewal obtains one.

#### authsu OAuth resource server

When `PAGES_AUTHSU_URL` is set, Pages acts as an OAuth resource server of
authsu rather than running its own `/oauth/*` authorization server:

- `/.well-known/oauth-protected-resource` advertises `resource: <origin>` and
  `/.well-known/oauth-protected-resource/mcp` advertises
  `resource: <origin>/mcp`, both pointing `authorization_servers` at authsu
  with scopes `pages:read` and `pages:write`. Pages also accepts `pages:share`
  from a token but doesn't advertise it, so a client that requests every
  advertised scope doesn't ask for sharing.
- `/oauth/authorize` and `/.well-known/oauth-authorization-server` return
  `404`. The token and revocation endpoints also return `404` by default.
- Set `PAGES_AUTHSU_OAUTH_MODE=pages` to retain Pages-issued agent OAuth
  while using authsu for browser sign-in. This lets a deployment upgrade
  before its issuer accepts the Pages MCP resource.
- When the issuer is ready, set `PAGES_AUTHSU_OAUTH_MODE=transition`. New
  clients discover and authorize with authsu. The old `/oauth/token` stays
  available for refresh and `/oauth/revoke` for revocation of existing
  Pages-issued grants. Their original expiration dates still apply, and
  Connected agents links people with an older grant to the reconnection
  guide. Remove the variable (or set `PAGES_AUTHSU_OAUTH_MODE=authsu`) once
  those grants are retired. Any other value fails closed with `500`
  `server_misconfigured`.
- `Authorization: Bearer susu_at_...` tokens on `/mcp`, `/api/tools`,
  `/api/pages`, page tag routes, and `GET /whoami` are introspected live
  against `<issuer>/oauth/introspect` using the same HTTP Basic credential
  (`app.susu.dev` + `PAGES_AUTHSU_CLIENT_SECRET`). Without a usable secret,
  bearer tokens are never accepted and return a retryable `503`.
- When authsu includes an RFC 8693 `act.sub` claim, Pages records it as a
  verified `actor: { id }` on edits, comments, sources, and presence instead of
  client-asserted headers.

### Kilo sign-in

A Kilo deployment needs two more settings, and refuses to sign anyone in
without them:

- `PAGES_KILO_AUDIENCE`, a plain variable: the name Kilo holds this deployment
  under, such as `pages-dev`. Pages sends it in place of its own address, and
  Kilo sends the browser back to the address it holds for that name.
- `PAGES_KILO_EXCHANGE_SECRET`, a Worker secret of 32 characters or more: what
  Kilo checks when Pages trades a sign-in code or an agent token, and when it
  searches an organization's members. On a deployment that binds `STS`, the
  bundle supplies it. The name is optional there: a bundle that omits it
  leaves the deployment with no shared secret, and Pages proves every Kilo
  call with an STS service token instead. Dropping the name from the grant is
  how the secret is retired; sign-in, agent tokens and member search keep
  working. A secret that is set but unusable is a misconfiguration, never a
  silent switch to scoped calls.

Two optional variables move Pages' server-to-server calls from that shared
secret to short-lived STS service tokens. A call is scoped when its flag is
enabled, or when the deployment has no shared secret at all; either way it
requires the `STS` binding, and if minting is unavailable the call fails rather
than falling back to the shared secret. Leave both flags unset to keep every
call on the shared secret.

- `PAGES_KILO_SCOPED_EXCHANGE=true`: the browser code exchange and the agent
  token exchange send a token for `web:pages-auth.exchange`. The browser
  callback also sends its `origin` and the `verifier` that matches the
  `challenge` Kilo recorded at sign-in, and its state is prefixed `s1_`.
- `PAGES_KILO_SCOPED_DIRECTORY=true`: member search and resolve send a token
  for `web:pages-auth.organization-members.read` instead of the secret. The
  searcher's proof is unchanged.

Each flag is independent, and Kilo's receiver must admit the matching scope
before a flag is turned on.

A Kilo deployment differs in three ways:

- It has no API keys. The agent guide (`/llms.txt`) and the connect page
  (`/connect`) describe OAuth, and agents connect their MCP client by OAuth.
  A Kilo agent without a browser sends a Kilo agent token instead (below).
- A bearer that does not have the form of a credential Pages issues (an OAuth
  access token or an upload capability) and is not a Kilo agent token for this
  deployment is refused with `api_keys_unsupported` (401) before the Worker
  makes any outbound request. A Kilo credential is never forwarded anywhere
  but Kilo's own exchange.
- A person can accept an email invitation only when Kilo vouches for their
  address. Kilo's exchange answers `{"user": {"id", "name", "verified_email"?}}`
  and sends `verified_email`, the account's primary address, only when it
  holds proof the account controls it. Pages keeps it only when an invitation
  could name it (the check inviting by email uses); any other value is
  treated as absent and the sign-in still succeeds. The exception is size:
  Pages refuses any exchange answer over 32 KiB before reading a field, so an
  answer made that large by `verified_email` fails the browser sign-in
  (`kilo_protocol_error`) and the token exchange (503
  `sign_in_unavailable`). Without a usable address, invitations by email
  can't be accepted and email quota rules don't apply.

Pages keeps signed email proof for invitations. It also encrypts the verified
address in the server session for the browser account menu. That menu shows
Kilo organization names when available. Otherwise, hovering the account name
reveals the address. The invitation proof is good for 6 hours from sign-in
(`NOTEBOOK_CLOUD_IDENTITY_PROOF_MAX_AGE_SECONDS`), so a Kilo session claims
invitations for the first 6 of its 8 hours; after that the person signs in
again.

Claiming an invitation keeps the invitation's address with the claimant. The
member entry stores the principal, the display name and that address, and
the owner sees the three together in Page sharing, Project sharing and the
list of collaborators who lose access when a Page or Project is deleted. That
entry stays after the proof expires and after the session ends, until the
owner removes the member; it is the address the owner invited, as Kilo
verified it at the claim.

An OAuth client connected from that session keeps the same proof, and
claims invitations until 6 hours after the sign-in that approved it, whatever
its own grant's lifetime. Quota rules read the proof at its own verification
time, so they apply for the session's whole life and the grant's. A Kilo
agent token (below) carries the address for its lease and claims
invitations with it; quota rules read only API-key addresses and browser or
OAuth proof. A Kilo token gets its principal quota or the deployment default. Company-domain view
stays off on a Kilo deployment whatever Kilo sends: the Kilo provider
reviews no company domains.

### Kilo agent tokens

Kilo's agent harness (a CLI or cloud agent with a Kilo session and no browser)
gets a token from Kilo (`POST /api/auth/resource-token` with this deployment's
audience) and sends it as `Authorization: Bearer <token>`. The token is an
HS256 JWT that Kilo signs with a key Pages never holds. It lives five minutes,
is at most 16,384 characters, and its claims are `version`, `kiloUserId`, `env`,
`aud` (the deployment's audience), `iat`, `exp`,
`tokenPurpose: "delegated-workload"` and `credentialExchange: false`. The
classifier also forwards UTS `at+jwt` tokens whose `aud` is
`PAGES_KILO_AUDIENCE`, whose `scope` is `<PAGES_KILO_AUDIENCE>:tools.use`, and
whose protected header `alg` is in `EdDSA`, `ML-DSA-65`, or `ML-DSA-87`.

A deployment needs nothing new: the same three `PAGES_KILO_*` settings. Pages
treats a bearer as a Kilo token when it is a three-part JWT whose unverified
`aud` is `PAGES_KILO_AUDIENCE` and either its `tokenPurpose` is
`delegated-workload` or it is a UTS `at+jwt` with `<PAGES_KILO_AUDIENCE>:tools.use`
([worker/kilo-token.ts](worker/kilo-token.ts)). Those
claims only choose the check; they never become identity. Pages trades the
token at Kilo's exchange, the same call the browser sign-in makes, with the
shared secret, or with a service token for `web:pages-auth.exchange` when the
deployment has no secret or `PAGES_KILO_SCOPED_EXCHANGE=true`:

```http
POST <PAGES_KILO_APP_URL>/api/pages-auth/exchange
Authorization: Bearer <PAGES_KILO_EXCHANGE_SECRET or the STS service token>
Content-Type: application/json

{"token": "<token>", "audience": "<PAGES_KILO_AUDIENCE>"}
```

Kilo answers `200 {"user": {"id", "name", "verified_email"?}, "organizations": [...]}`,
and the person is `<PAGES_KILO_PRINCIPAL_NAMESPACE or user:kilo>:<user.id>`, the
principal the browser sign-in gives them. The call times out after 10 seconds.
The token reaches `/mcp`, `/api/tools`, `GET /whoami` and the internal hops
they forward to, with the reach an API key has there. Every other route
refuses it with 403 before Kilo is asked.

| Kilo's answer | Caller gets |
| --- | --- |
| `400` with `{"error":"invalid_token"}` | 401 `invalid_kilo_token`: mint a new token for this deployment. Kept five minutes |
| `403` with `{"error":"account_unavailable"}` | 403 `account_unavailable`. Kept 30 seconds |
| `401 invalid_client` (wrong secret or audience) | 503 `sign_in_unavailable`, `retryable: true` |
| Anything else: `400 invalid_request`, a 403 with another body, 404, 408, 429, 5xx, a 3xx, a timeout, a body over 16 KB, or a 200 that isn't the documented shape | 503 `sign_in_unavailable`, `retryable: true` |

Pages reads Kilo's error body, within the 16 KB limit, only to pick among
these rows; the caller and the logs never see it. A 503 is never kept, so the
next request with the token asks Kilo again. The browser code exchange keeps
its own mapping by status alone.

Each refusal and each request turned away by a bound below logs one
`kilo_token.refused` auth line whose `reason` names the cause, never the
token or the secret. A 503 also produces the gateway's generic
`request.failed` line, which carries only the code `sign_in_unavailable`.

Each Worker isolate leases accepted tokens, keyed by SHA-256, so a token costs
one exchange per isolate rather than one per call
([worker/kilo-token-lease.ts](worker/kilo-token-lease.ts)):

- **Lease lifetime.** Because Pages cannot read Kilo's clock, a lease ends at
  the earliest of: `exp` (by Pages' clock) minus 30 seconds, the token's whole
  lifetime (`exp - iat`) after the exchange was sent, or 15 minutes.
- **Unleased tokens.** If Kilo accepts a token inside that 30-second allowance,
  or whose `iat` and `exp` are not whole seconds at most 15 minutes apart, it
  gets no lease. It still authorizes its own request with an identity valid for
  30 seconds from Kilo's answer, and the next request exchanges it again.
- **Serialization and 15-second bound.** Exchanges for a given token run one at
  a time: concurrent requests for a leasable token share one exchange, while an
  unleased token is exchanged by each request in turn. A transient failure
  returns 503 only to the request that ran the exchange; other requests use the
  next exchange's result. Every request answers within 15 seconds of arriving;
  if a waiting request times out, the in-flight exchange keeps running and
  populates the lease, kept refusal, or nothing for subsequent requests.

Isolates also cache explicit refusals and bound concurrency and memory:

- **Kept refusals.** `invalid_kilo_token` is cached for 5 minutes (an invalid
  token cannot become valid); `account_unavailable` is cached for 30 seconds.
- **Concurrency cap (8 slots).** An isolate starts no new exchange while 8 are
  in flight. An exchange occupies a slot from start until it answers, or for 15
  seconds if it never answers, whether or not the calling request is still
  waiting.
- **Capacity cap (1,000 tokens).** An isolate tracks at most 1,000 tokens. It
  evicts kept refusals first, then expired entries; a running exchange or live
  lease never leaves early.
- **Limit behavior.** Past either bound, a new token gets 503
  `sign_in_unavailable` without an exchange while already-leased tokens keep
  working. Eight forged, well-shaped tokens can therefore occupy every exchange
  slot in an isolate for up to the 10-second exchange timeout each, causing
  retryable 503s for new legitimate tokens on that isolate while leased tokens
  continue.

An upload capability issued under a Kilo token ends at the earlier of that
identity's validity (the lease end, or 30 seconds after Kilo's answer for an
unleased token) and the upload's own lifetime.

The lease is the limit of this design: an account Kilo blocks keeps working
here until its lease ends. A lease can outlast the token by the clock
difference between Pages and Kilo, and never by more than the token's whole
lifetime.

### Kilo organizations

Both exchanges, the browser code and the agent token, answer with the
account's `organizations`. Pages keeps each entry's `id` and `name` (Kilo's
`role` is not read), at most 50, and drops malformed entries and repeated ids;
an answer without a usable list counts as no organizations and never fails a
sign-in ([worker/kilo-exchange.ts](worker/kilo-exchange.ts)).

Every successful exchange writes the principal's membership record to D1
(`pages_organization_memberships`, migrated through
`pages_organization_schema`,
[worker/organization-memberships.ts](worker/organization-memberships.ts)):

- **Row shape and ordering.** Each row stores the organization directory's
  `provider` (`kilo`), the organizations, `verified_at_ms` (when Pages sent the
  exchange, in milliseconds by its own clock), the directory's opaque
  `directory_credential`, and the `capabilities` it advertised with that
  exchange. One statement orders writes against the stored row so
  the newest answer wins across isolates and `verified_at_ms` never moves
  backward. A record written by another provider does not count as evidence.
- **Same-millisecond ties.** An answer with identical stored text changes
  nothing; any differing answer in the same millisecond clears organizations
  and capabilities until the next exchange so an unorderable tie never grants
  access or turns a feature on.
- **Write volume.** One D1 write per browser sign-in, and at least one per
  agent-token exchange in each isolate (concurrent requests arriving at lease
  start write the same answer harmlessly).

Pages owns this organization lens; Kilo is its first directory adapter
([worker/organization-directory.ts](worker/organization-directory.ts),
[worker/kilo-directory.ts](worker/kilo-directory.ts)):

- **Transition from `kilo_memberships`.** Earlier builds stored this evidence
  in `kilo_memberships` (`kilo_membership_schema`). This build runs those
  migrations first so the table exists in its latest shape, then copies rows
  into `pages_organization_memberships` as provider `kilo` without overwriting
  newer rows. Each write also mirrors organizations and `verified_at_ms` (never
  `directory_credential`) to `kilo_memberships` so rollback builds read current
  evidence and revocations stick. An older isolate, or a build rolled back
  to, writes only `kilo_memberships`, so each read takes the newer of a
  principal's two rows (the new table's wins a tie): an exchange that build
  handled, such as a removal from an organization, still counts after rolling
  forward. That row carries no credential, so the person can't search until
  their next exchange through this build. Once this release has run on every
  deployment for more than 8 hours, the following release stops the dual
  write and the two-table read, and drops `kilo_memberships` and
  `kilo_membership_schema`; deployments jumping past this build still run the
  copy before the drop.
- **Directory search credential (`member_search_proof`).** Kilo's exchange may
  return a signed 8-hour `member_search_proof` scoped to the person and this
  deployment's audience. Pages stores it in `directory_credential` under the
  same timestamp ordering (a later answer replaces or clears it; a
  same-millisecond tie keeps whichever is set). Only organization member search
  reads it from D1 while the record is live, sending it to Kilo's
  `POST /api/pages-auth/organization-members` with the deployment secret; it
  never enters a response, identity, cache, or log line.
- **Directory capabilities.** Kilo's exchange may carry `directory: {
  capabilities: [...] }`, the features it offers this deployment now. The only
  name Pages knows is `member_search`, which Kilo advertises (and mints a
  proof for) only while its operator setting for organization member search is
  on. Pages drops unknown names and stores the rest in `capabilities` (schema
  version 2 adds the column with default `'[]'`) under the organizations'
  ordering, so a newer exchange without the name turns search off. With the
  setting off Kilo sends an empty list; an empty list, an answer without a
  `directory` field, and a list of only unknown names all advertise nothing. A row the previous build
  writes beside this one leaves `capabilities` as it was; that build stores a
  credential only when Kilo minted one.
- **Fallback and rate limits.** Member search needs both `member_search`
  advertised and a live proof; without both, the share dialog shows email
  invitations only. Without the capability, search and pick answer 404
  `member_search_unavailable`; with it but no proof, they answer 403
  `organization_proof_required`. Kilo returns 503 until its rate-limit rules exist and on
  outages; Pages replies with retryable 503 `member_search_unavailable` and
  keeps the picker open for the next query. Pages has no shared rate limiter of
  its own, so Kilo's per-deployment and per-searcher limits govern search (a
  heavy searcher can exhaust the deployment's share), and a 429 from Kilo
  passes its `Retry-After` through to the browser, which holds searches until
  it ends.

A sign-in whose write fails gets the retryable failure page (503,
`membership_unrecorded`) and no session. An agent request on a token answer
not yet recorded in its isolate writes it itself; no request waits on
another's write. A request whose write fails gets a retryable 503
`sign_in_unavailable`, and the next request writes again. Once one write of
an answer succeeds, later requests on it write nothing. No request goes on
over a record older than the answer it holds.

The record is evidence for 8 hours from `verified_at_ms`
(`KILO_MEMBERSHIP_SECONDS`), the length of a Kilo browser session. Every Kilo
identity reads it by principal, whichever credential it arrived with: the
browser cookie, a Pages OAuth access token, or a Kilo agent token. Each
organization becomes a lease that ends with the identity or the evidence,
whichever is first. Nothing is copied into a session or an OAuth grant, so an
agent connected by OAuth holds its person's organizations while that person's
evidence is fresh, and loses them at most 8 hours after the person's last Kilo
sign-in or agent-token exchange. Refreshing an OAuth token does not renew them.

An owner can share a Page with one organization they hold a lease for, as Can
view, Can comment or Can edit. Members who open the link get that role and are
not added to the Page's member list. Someone Kilo no longer lists keeps that
access until their evidence ends: up to 8 hours after their last exchange, or
sooner when a newer exchange no longer names the organization. Each isolate
caches a record for at most 30 seconds, so a request sees a new record at
most 30 seconds after the exchange that wrote it, and an open sync socket
(which re-checks every 60 seconds on a hibernated OIDC tab, or every 15 seconds
on a resident socket) sees it within at most 90 seconds (45 seconds on resident).

A Project's owner can share it with one organization the same way
(`acl.organizationAccess` on the Project record, set through MCP `manage_access`
/ host `manage_project_access`):

- **Inherited access.** Organization members hold that role on the Project and
  every Page in it while both their org lease and the Page host's 60-second
  Project lease (invalidated immediately on Project ACL changes via
  `/internal/project-access-changed`) are current. Nobody is added to the Project's member list, and
  nothing is written on its Pages.
- **Discovery via opened hints.** Because there is no member list to receive
  hints, the owner shares the Project's link directly. Opening the Project
  records an opened hint in the member's Catalog (`project-opened/<space_id>`,
  [worker/project-opened.ts](worker/project-opened.ts)), separate from member
  hints. Project listings merge owned Projects, member hints, and opened hints
  (deduped, shown only while readable).
- **Storage bounds and lifecycle.** Writing an opened hint uses storage ops
  only: a re-open within a day writes nothing, and each Catalog keeps the 200
  newest hints (evicting the oldest). Opened hints do not count toward the 500
  member-hint cap and never refuse a write. Removing a member from a Project
  with an org grant converts their member hint to an opened hint. Deleting the
  Project or clearing the grant sends nothing to org members (their opened
  hints stay hidden and age out). A Project with an organization grant counts
  as shared, so Pages cannot move across its boundary.

The auth log's `kilo_token.accepted` line carries how many organizations the
exchange reported (`organizations`). No organization id or name reaches a log.

### Tailscale sign-in

A deployment can run on one machine in a tailnet, reached only through
[Tailscale Serve](https://tailscale.com/kb/1312/serve). Serve proxies tailnet
requests to Pages and adds `Tailscale-User-Login` and `Tailscale-User-Name`,
after removing any copies the client sent. With `PAGES_TAILSCALE_LOGINS` set,
`GET /api/auth/login` reads those headers and starts a session for the login
they name ([worker/tailscale-signin.ts](worker/tailscale-signin.ts)). There
is no redirect and no callback; `/oidc` answers 404.

The headers are proof only behind Serve. Anything that reaches the Pages
listener directly can write them, so:

- Pages must listen on loopback only (`celld dev --host 127.0.0.1`, or
  celld's `--listen 127.0.0.1:PORT`), with Serve as its one way in. Any
  process on that machine can still sign in as any listed login.
- `NOTEBOOK_CLOUD_PUBLIC_ORIGIN` is the Serve address, such as
  `https://host.tailnet.ts.net:8443`. It must be `https:`.
- `PAGES_TAILSCALE_LOGINS` lists the logins that may sign in, comma-separated
  and compared without case. A login not on it is refused even when the
  tailnet's access rules let the request through, so sharing the machine with
  someone doesn't hand them an account. Taking a login off the list also
  refuses the OAuth grants its agents hold, on their next request. The grants
  aren't revoked: putting the login back restores them until they expire, and
  an upload capability already issued works for its 10 minutes.

Tagged devices get no user headers and can't sign in. Agents connect their MCP
client by OAuth from a browser signed in on the tailnet; the provider has no
API keys. A login shaped like an email address carries signed email proof,
because the deployment's owner listed that exact address, so it can accept
invitations sent to it. GitHub and passkey logins (`name@github`) carry none.
Principals are `user:tailscale:` followed by the percent-encoded login, such
as `user:tailscale:person%40example.com`. `PAGES_TAILSCALE_PRINCIPAL_NAMESPACE`
replaces the `user:tailscale` part. A login whose principal would be longer
than 512 characters makes the list invalid.

A session's proof lasts an hour. Near its expiry, a session check
(`/api/auth/session`, or OAuth consent) renews it from that request's headers.
The renewal ends the session when the request names another login or the
login has left the list; one that arrives without headers keeps the session
and is retried. Between renewals the session cookie alone authenticates.

The output frame host can't be another name on the same tailnet. `ts.net` is
a public suffix, so every host in a tailnet is one site, and the
[output host](#interactive-output-host) should be another registrable domain.

Module views need a public [library origin](#library-origin): set
`PAGES_LIBRARY_ORIGIN`, such as `https://libraries.kilousercontent.com`, or
Chrome refuses their library imports.

### Company domains

An owner can share a Page with everyone who signs in with a verified email at
a company domain, as Can view, Can comment or Can edit. Two things allow a
domain, and a deployment needs both:

1. A reviewed entry in the identity provider's `companyDomains` list in
   [identity-provider.ts](identity-provider.ts). Adding one is a code change
   with its own review. Anaconda's list holds `anaconda.com`; Kilo's is empty,
   so a Kilo deployment has no company sharing whatever it sets.
2. `PAGES_COMPANY_VIEW_DOMAINS`, a plain variable: the comma-separated domains
   this deployment turns on, such as `anaconda.com`. Spaces around an entry
   are ignored.

Every value, in the setting and in the reviewed lists, must be a lower-case
ASCII hostname of two or more labels and at most 253 characters, each label 1
to 63 letters, digits or inner hyphens (punycode `xn--` labels qualify). The
check refuses upper case, a wildcard (`*.example.com`), a trailing dot,
whitespace inside a value, a single label, a port or path, and an IP address
(a final label that is all digits or `0x` hex). A value that fails the check,
or that the reviewed list doesn't name, turns company sharing off for the
whole deployment: Pages offers no domain and grants nothing through a stored
one until the setting is fixed. A bad reviewed entry fails when
`identity-provider.ts` loads, so it fails the tests, not a deployment
([worker/domain-access.ts](worker/domain-access.ts) `companyViewDomains`).

A reader proves a domain with a verified email: a browser or OAuth sign-in
counts for six hours, and an API key's account email until the provider lookup
behind it stops being current, at most 60 seconds from that lookup. An upload URL issued to a domain editor carries that lease and ends
with it. A domain can't be registered at runtime; the allowlist is
configuration.

## Outbound requests

The OAuth server for `/mcp` accepts every valid HTTPS client ID metadata URL.
Known client names are display labels, not an access list. All clients still
need valid metadata, a listed callback, PKCE S256, sign-in and consent.
`PAGES_OAUTH_ANY_CLIENT_DOCUMENT` is obsolete and has no effect.

### Cloudflare Workers and pages-dev

The Cloudflare package supplies both of these as required structural settings:

```json
{
  "compatibility_flags": ["global_fetch_strictly_public"],
  "vars": { "PAGES_OAUTH_METADATA_EGRESS": "public-https" }
}
```

The flag makes global `fetch` use Cloudflare's public Internet routing,
including requests to the Worker's own zone. Without it, same-zone requests
can bypass the zone's security settings and go straight to its origin.
Cloudflare owns DNS resolution and the connection; Pages does not do a DNS
preflight followed by an unrestricted connection. See Cloudflare's
[flag contract](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#global-fetch-strictly-public)
and [fetch/SSRF boundary](https://blog.cloudflare.com/workers-environment-live-object-bindings/).
Metadata uses global `fetch`, never a service or VPC binding. Public sites
remain reachable; a site's authentication must still protect it from public
Internet callers.

The release package carries the pair in `wrangler.json`, and its manifest
lists them in `structural_fields` and `structural_vars`. When updating the
release pin for **pages-dev**, mirror both in
`Kilo-Org/cloud/services/pages/wrangler.jsonc` in that same PR. Its predeploy
build compares structural fields and variables before deploying, so an old
config refuses the new package at build time while the previous Worker keeps
serving. Copy the complete `compatibility_flags` array from the package;
do not keep `global_fetch_private_origin` alongside it. No new secret or
client-by-client opt-in is needed.

The variable records the package's runtime contract; it does not itself make
fetch safe. Keep the flag and variable together when deploying by another
path. The flag affects all global fetches, including identity-provider calls;
private services need explicit bindings instead of implicit origin routing.
D1, R2 and Durable Object bindings keep their existing paths. Package
configuration alone does not qualify a live deployment: after updating the
pages-dev pin, check a fresh metadata-client authorization through sign-in and
consent.

### Native celld and other runtimes

celld does not implement Cloudflare's routing flag, and nothing here
configures metadata egress for it. New metadata-based authorizations return 503
unless the operator has established equivalent public-only HTTPS fetching
and set `PAGES_OAUTH_METADATA_EGRESS=public-https`. The boundary must cover the
actual connection after DNS resolution, including changed answers, private
IPv4/IPv6 destinations, proxies and destination translation. Setting the
variable without that boundary is unsafe. There is no unrestricted fallback
or exception for a familiar product name.

On a native deployment without that boundary, new
metadata-based sign-ins return 503 while existing grants still refresh and
revoke, and fixed `pages-kilo` and `pages-chatgpt` clients do not fetch
metadata. Local sign-in and fixed-client paths do not require metadata egress.
Native host firewalls and private HTTPS storage or identity-provider traffic
are unaffected.

Across runtimes, the Worker fetches only after sign-in, sends no cookies or
authorization, requires port 443, never follows redirects, and bounds time,
bytes, cache entries and concurrent fetches. Product names bypass none of
these checks.

## Telemetry

A celld deployment turns telemetry on with `CELLD_OTEL=1` and sets its
retention with `CELLD_OTEL_RETENTION`, such as `30d`; batching uses celld's
five-minute/5 MiB defaults. Set `OTEL_TRACES_SAMPLER=always_on` as well.
Requests reach it with a `traceparent` whose sampled flag is clear. For a request with an unsampled parent, celld's default
`parentbased_always_on` sampler records nothing, including the Worker's
`console` lines.

Spans record outbound fetch URLs in full. `create_page_asset_upload` with
`file` fetches the caller's download URL, which can carry a short-lived signature in its query.
Telemetry lives under the fleet bucket's `telemetry/` prefix, so it has the same
readers as the Page documents and storage beside it. Restrict bucket read access
accordingly. Verify actual Parquet delivery under
`<fleet-prefix>/telemetry/{traces,logs}`; configuration alone is not evidence of
delivery. Retention collects dated partitions, not an exact rolling-hour cutoff.
Usage events are `pages.usage.v1` JSON log lines from
[worker/usage.ts](worker/usage.ts), with principal, surface, driver, agent,
client and model:

- `mcp.initialize` on `/mcp`.
- `tool.call` for each tool call on `/mcp` (surface `mcp`) and `/api/tools`
  (surface `http-tools`, which includes the browser UI's own calls with
  driver `Browser`), and for each call to the REST routes (surface `http-rest`:
  `GET /api/pages`, and `PUT` or `DELETE /api/pages/<page_id>/tags/<tag>`, with
  operations `list_pages`, `put_page_tag` and `delete_page_tag`; the tag itself
  is never logged). MCP resource lists and reads are `tool.call` with
  `kind: "resource"`.
- `page.create` once per created Page: from `create_page` on either tool
  surface, and from browser registration on `/api/pages/register` (surface
  `browser-sync`). A retry that replays a stored receipt records none.
- `sync.open` once per browser sync connection, after the admission decision:
  `admitted: true` after the connection joins the Page, or `admitted: false`
  with the refusal reason as `outcome`. `sync.close` follows only an admitted
  session, with its duration as `latency_ms`.

They inherit the 30-day log retention. celld 0.6.3 did not export lines still
buffered at shutdown in a local OTLP run, so expect a restart to drop up to
one flush interval of events. A line the Worker fails to build or write is
counted, and the next line carries the count as `dropped`.
[scripts/usage-report.sql](scripts/usage-report.sql) summarizes them with
duckdb straight from the log Parquet.

The `PAGES_USAGE` D1 database keeps its own copy, described in
[Usage history](REFERENCE.md#usage-history). It keeps raw events for 14 days,
daily totals for 90 days and weekly totals indefinitely. D1 caps a database at
10 GB, and the raw table is the part that grows with use. A deployment whose
store kept raw events for 90 days loses its raw events 15 to 90 days old on the
first daily run of a build with the 14-day window, on every deployment. That is
intended: the daily and weekly totals for those days are rebuilt from the raw
events in the same run, before the floor rises, and stay. The run raises the
floor in one transaction and then deletes the old rows in bounded statements
over one or more runs.

Auth events are `pages.auth.v1` JSON log lines from
[worker/auth-events.ts](worker/auth-events.ts), on the same channel and with
the same 30-day retention. They are the record of who signed in or connected
an agent: the auth tables hold only live state, and expired or revoked rows
are deleted. Each line has `action`, `timestamp`, and, where known,
`principal`, `credential` (`oidc`, `oauth` or `api-key`), `client_id`,
`grant`, `scope` and a coded `reason`. `client_id` is the full id of a client
Pages recognizes (`pages-kilo`, ChatGPT's and Claude's document URLs) and the
host alone for any other metadata-document client ([Outbound requests](#outbound-requests)):

| `action` | When | Extra fields |
|---|---|---|
| `sign_in.succeeded` | An OIDC callback created a browser session. | |
| `sign_in.failed` | An OIDC callback was refused. No principal. | `reason`, `phase`, `kind`, `outcome` (`failure_page` or `already_signed_in`) |
| `sign_out` | `POST /api/auth/logout` deleted a live session, or `POST /api/auth/logout-all` signed the account out everywhere. | `scope`: `all` for sign out everywhere |
| `session.expired` | A session in use ended at refresh. | `reason`: `refresh_rejected`, `identity_rejected`, `lease_abandoned`, `seal_unreadable` |
| `oauth.consent_granted`, `oauth.consent_denied` | A person chose Allow access or Cancel. | `client_id`, `scope` (what was granted, or what was requested when denied) |
| `oauth.code_issued` | An authorization code followed consent. | `client_id`, `scope` |
| `oauth.token_issued` | `/oauth/token` issued tokens. | `grant`, `grant_type` (`authorization_code` or `refresh_token`), `scope`, `refresh` |
| `oauth.token_refused` | `/oauth/token` refused a request, including a 503. | `grant_type`, `reason` (OAuth error code) |
| `oauth.grant_revoked` | A grant stopped working. | `grant`, `revoked_by` (`user` for a person in Pages, `rfc7009` for a client's revocation, `system` for replay or reuse), `reason` (`disconnected` or `sign_out_everywhere` for `user`) |
| `oauth.code_replayed` | An authorization code was presented twice. Its grant is revoked. | `grant` |
| `oauth.refresh_reused` | A spent refresh token was presented again. Within 30 seconds of its first use, new tokens are issued and the grant stays; this is what overlapping refreshes from one client's processes look like. After that, the grant is revoked. | `grant`, `reason` (`within_window` when tokens were issued; absent when the grant was revoked) |
| `api_key.accepted` | An Anaconda API key authenticated. One line per key per isolate per 60 s cache window, not per request. | `scope` (`editor` or `viewer`) |
| `kilo_token.accepted` | Kilo accepted a Kilo agent token. One line per token per isolate lease, not per request. | `organizations`: how many organizations the exchange reported |
| `kilo_token.refused` | A Kilo agent token was refused or couldn't be checked. No principal. | `reason`: `exchange_refused_token`, `exchange_refused_account`, `exchange_refused_client`, `kilo_unavailable`, `kilo_protocol_error`, `exchange_failed`, and for a 503 before any exchange `exchanges_in_flight`, `lease_capacity` or `wait_timeout` |
| `invitation.created`, `invitation.revoked` | A Project owner invited an email or revoked an invitation. `principal` is the owner. | `project_id`, `invite`, `role` |
| `invitation.accepted` | A verified recipient claimed a Project invitation. `principal` is the recipient. | `project_id`, `invite`, `role` |

`grant` and `invite` are the first 12 hex digits of SHA-256 over the stored
grant or invitation id. They join the lines of one grant or invitation and
name nothing else. Lines never carry tokens, authorization codes, consent or
CSRF values, OAuth state, cookies, session ids, sealed values, emails, IP
addresses or display names, and a principal containing `@` is dropped.
[worker/auth-events.test.mjs](worker/auth-events.test.mjs) runs the auth test
suites and fails if their console output contains `pages_at_`, `pages_rt_`,
`Bearer`, `code=`, `state=`, `@` or a sealed `iv.ct` value.

Who signed in or connected an agent, by day:

```sh
duckdb -c "
INSTALL httpfs; LOAD httpfs; INSTALL json; LOAD json;
CREATE OR REPLACE SECRET (TYPE s3, PROVIDER credential_chain);
SELECT CAST(CAST(body->>'timestamp' AS TIMESTAMP) AS DATE) AS day,
       body->>'principal' AS principal, body->>'action' AS action,
       coalesce(body->>'client_id', body->>'credential') AS via, count(*) AS n
FROM read_parquet('s3://<fleet-bucket>/<fleet-prefix>/telemetry/logs/**/*.parquet', union_by_name = true)
WHERE json_valid(body) AND body->>'event' = 'pages.auth.v1'
  AND body->>'action' IN ('sign_in.succeeded', 'oauth.token_issued', 'api_key.accepted')
GROUP BY ALL ORDER BY day DESC, principal;"
```

Pages on plain Automerge sync add two lines from
[worker/plain-sync-log.ts](worker/plain-sync-log.ts), with the Page id but
no principal: `page.sync_refused` for a browser frame the host refused
(`reason`, and for a fatal refusal the close `code`, `status` and `close`;
repeats on one connection, including frames refused after its close, are
counted into one line once it has nothing left running), and
`page.sync_rounds`, a per-connection summary of the time from a frame's
arrival to its ack for frames that stored changes (`latency_ms_sum`,
`latency_ms_max`, `wait_ms_sum` and `latency_ms_buckets` by inclusive upper
bound), every 256 rounds and at close.
See the [pinned runtime telemetry contract](https://github.com/denoland/celld/blob/8702f6d186c77698dbfb30cf29e3b1922a88f008/docs/telemetry.md).

### Server-Timing

Answers to `POST /api/tools` and to card image reads
(`GET /api/pages/<page_id>/card-image[/<file>]`), and signed-in answers to
`GET /api/auth/session`, carry a `Server-Timing` header with each phase's duration in milliseconds, for a caller that
authenticated. The browser shows it in the Network panel and in
`PerformanceResourceTiming.serverTiming`. Metrics named `cat_*` were measured
inside the account's Catalog and returned to the gateway in an internal header
the gateway removes. A phase that ran more than once has `desc="n=<runs>"`, its
busy wall time as `dur`, and its slowest run as `<name>_max`. The header carries
fixed metric names, durations and counts only: no ID, principal, title, path,
hash or error text. It is never sent on `/mcp`, public routes or a refusal
before authentication, and no `Timing-Allow-Origin` is sent.
[worker/server-timing.ts](worker/server-timing.ts) defines the recorder and
explains why a phase of pure CPU work reads as zero on Workers.

On a successful `GET /api/connect` for a Page or Project, the gateway adds
its phases only when the Page host returned timings for a reader. The same
applies to a `GET /api/sync` upgrade when the runtime allows header writes.
An immutable `101` keeps its socket and original headers.

- `gateway` runs from Worker entry through the Page host's response headers.
  It includes setup, `gateway_auth` (checking the caller), `gateway_project`
  (Project reader check and content lookup, for Project opens only), and
  `gateway_dispatch` (the final Page host round trip).
- `gateway_dispatch` includes `page`, the host's own elapsed time. The gap
  estimates time outside the host handler, not just network latency. `page`
  already includes the host's `auth` and any `queue` wait. Don't add nested
  durations. Browser time outside `gateway` can include connection setup and
  response transfer.

The D1 reads that may use a replica are also timed by the copy that answered:
`d1_primary_<region>` or `d1_replica_<region>`, such as `d1_replica_weur` or
`cat_d1_primary_enam`. Each is how long the caller waited, added up over `n`
queries. Reads that always use the primary aren't counted here. A runtime that
doesn't report the copy, such as celld, sends none of these.

Set the plain variable `PAGES_SERVER_TIMING=off` to stop sending it. It is a
deployment setting, not a structural field of the release package.

## Session key rotation

One session key signs server session ids, seals refresh tokens and login
transactions, signs email and domain proofs, and seals listing cursors. It
lives in one of two Worker variables:

- `NOTEBOOK_CLOUD_APP_SESSION_KEYS`: a keyring,
  `{"active":"k2","keys":{"k1":"…","k2":"…"},"activated_at":{"k2":"<ISO>"}}`.
  New values use `active`; values from any listed key still verify or open.
  It holds 1 to 4 keys, each at least 32 bytes with no surrounding whitespace,
  with kids of `A-Z a-z 0-9 _ -`.
- `NOTEBOOK_CLOUD_APP_SESSION_SECRET`: the single secret. Without a keyring the
  Worker reads it as `k1` and seals in the bare `iv.ct` form, as builds before
  the keyring did.

A bare `iv.ct` seal always opens as `k1`. A hand-written first keyring must
list the old single secret as `k1`, or every existing session, refresh token
and proof stops verifying. The rotation commands below do this for you.

A malformed keyring fails closed: every request, `/health` included, answers
`500` with `server_misconfigured`, and the log names the problem without the
secret. The Worker never falls back to the single secret. A sealed refresh
token that no configured key opens (its key was retired, or its kid is
unknown) ends that session like any other expiry: the row is deleted, session
status reports signed out and clears the cookie, authenticated routes answer
`401`, and `session.expired` is logged with `seal_unreadable`.

### The overlap

The overlap counts from when the Worker starts signing with the new key: the
`wrangler secret put` on Cloudflare. It does not count from the rotation. It is the longest a value signed with an older key stays in
use:

- **30 days** on deployments with OAuth.
  OAuth grants keep a snapshot of the session's email proof for the grant's
  lifetime (`OAUTH_REFRESH_SECONDS`, `shared/oauth-grant.ts`). Page quota
  and domain-view rules check those proofs against their own verification
  time, with no age limit. Retiring the key sooner silently drops quota and
  domain rules for older grants until the client signs in again.
- **7 days** without OAuth: the server session's absolute lifetime. A session
  row keeps the id its key derived until it expires, so the Worker looks a
  cookie up under every key and doesn't move rows to the new key. Refresh
  reseals a row's refresh token under the active key.

Cookies, proofs and cursors signed by the active key are all shorter-lived.
A rotation also changes notebook-cloud's `account_key` once, which only resets
its viewer's cached notebook list.

### On Cloudflare

Store the keyring as a Worker secret. Workers secrets are write-only, so keep
the current keyring in the team secret store and edit a local copy with the
same helper:

```sh
node scripts/session-keys.mjs rotate --file KEYRING.json --secret-file SECRET   # plan
node scripts/session-keys.mjs rotate --file KEYRING.json --secret-file SECRET --apply --from k1
wrangler secret put NOTEBOOK_CLOUD_APP_SESSION_KEYS --config WRANGLER_JSON < KEYRING.json
```

- **First rotation:** there is no keyring file yet, so `--secret-file` seeds
  `k1` from the current single secret, on the plan and on the apply. A later
  rotation reads the keyring file and needs no `--secret-file`; pass the
  active kid the plan shows as `--from`. Once the keyring secret is active,
  remove the single secret with
  `wrangler secret delete NOTEBOOK_CLOUD_APP_SESSION_SECRET`.
- **Overlap timing:** `retire` measures the overlap (30 days by default) from
  `activated_at`, which `rotate` sets at rotation time. Run
  `wrangler secret put` right after rotating; if you delay it, wait the overlap
  from the `put` (nothing on Cloudflare records when it ran).
- **Retire and cleanup:** finish with
  `retire --file KEYRING.json --apply --from k2` and another
  `wrangler secret put`, then save the updated keyring back to the secret store
  and delete the local copy.
- **Rollback guard:** before running `wrangler rollback` across a rotation,
  verify which `NOTEBOOK_CLOUD_APP_SESSION_KEYS` the target version runs with (a
  pre-keyring version reads only the single secret).
- **STS-served keyring:** a deployment that binds `STS` reads the keyring from
  its bundle instead ([Runtime secrets from
  STS](#runtime-secrets-from-sts)). Rotate the row the grant resolves to, with
  no `wrangler secret put`: isolates pick it up after STS's refresh interval
  plus the five-minute isolate cache (typically within ~9 minutes while STS is
  healthy). Because Pages accepts `stale: true` bundles for up to 24 hours
  during a secret-manager outage, confirm STS is serving `stale: false` when
  retiring a compromised key.

## Cloudflare Workers package

A Cloudflare deployment runs the
[release package](#deployment-neutral-release-package) with the operator's own
Wrangler file. The package fixes what the code decides. The operator's file
mirrors those fields and supplies everything the deployment decides; see
[The operator's Wrangler file](#the-operators-wrangler-file).

### Deployment-neutral release package

The [Pages package release](../../.github/workflows/pages-package-release.yml)
workflow publishes a package that names no deployment, so an operator can deploy
released bytes without building this source. A maintainer runs it by hand from
`main`. [release-package.mjs](scripts/release-package.mjs) writes three release
assets under the tag `pages-<build_id>`:

| Asset | Contents |
| --- | --- |
| `pages-package-<build_id>.tar.gz` | `worker/`, `public/`, `output/`, `build-receipt.json`, `wrangler.json`; regular files only |
| `pages-package-<build_id>.tar.gz.sha256` | `sha256sum -c` line for the archive |
| `pages-package-<build_id>.manifest.json` | build id, source commit, document formats, entry digests, archive digest, structural fields of both Workers, binding names |

The archive's `wrangler.json` is `structuralConfig()` in
[cloudflare-stage.mjs](scripts/cloudflare-stage.mjs), not a deployable file: it
has no `name`. The operator's own Wrangler file deploys it. These fields are
structural, fixed by the code: `main`, `no_bundle`, `compatibility_date`,
`compatibility_flags`,
`assets`, `durable_objects`, `migrations`, `triggers`, `preview_urls`,
`observability`, and the variables `NOTEBOOK_CLOUD_OIDC_FLOW` and
`PAGES_OAUTH_METADATA_EGRESS`. These are
absent from the package, and the operator's own Wrangler file supplies them:
`name`, `account_id`, `workers_dev`, `routes`, `d1_databases`, `r2_buckets`,
and every other variable. A change to `worker-shape.mjs` or
`structuralConfig()` changes what an operator must mirror in their own file.

The archive also carries the [output Worker](#interactive-output-host), so
one pin and one digest cover the Pages Worker and the frame shell it embeds.
`output/` holds exactly two files:

| File | Contents |
| --- | --- |
| `output/worker.js` | One ES module with no imports, the frame bootstrap document inlined. `pnpm run build` bundles it from `output/worker.ts` |
| `output/wrangler.json` | `outputStructuralConfig()` in [cloudflare-stage.mjs](scripts/cloudflare-stage.mjs): `main`, `no_bundle`, `compatibility_date`. No name, route, account, `workers_dev`, binding or variable |

The manifest lists both files in `entries` and their structural fields as
`output_structural_fields`. The build receipt certifies `output/worker.js` in
`output_files`, lists the frame paths that shell serves as
`output_frame_paths`, today `["/frame/v2/"]`, and names the path the viewer
mounts as `output_frame_path` and the sha256 of the bootstrap script it
expects there as `output_frame_bootstrap_sha256`.

To deploy the shell, the operator:

1. Deploys `output/worker.js` with its own Wrangler file, as a separate Worker
   on a separate origin (preferably a separate registrable domain) with no
   credentials, bindings, secrets or variables.
2. Compares that file with `output/wrangler.json` on every field in
   `output_structural_fields`.
3. Checks `GET /health` on that origin. It answers `pages-output-v2 <build_id>`,
   the build id of the package it came from.
4. Checks `GET <output_frame_path>` on that origin: a 200 whose one
   attribute-free `<script>` hashes to `output_frame_bootstrap_sha256`.
5. Sets `PAGES_OUTPUT_FRAME_URL` on the Pages Worker to that origin plus
   `output_frame_path`, for example `https://widgets.example.net/frame/v2/`.

The shell serves only a fixed bootstrap; the viewer sends the frame runtime
from its own build, and the library map of a view, whose modules the Pages
Worker serves from its own origin over https. A runtime or port protocol change therefore needs no shell
deploy, and several Pages deployments can share one shell. Only a change to the
bootstrap document adds a new versioned path. That release keeps serving the
previous path for at least one release, so `output_frame_paths` can grow, and
the shell deploys before the viewer that mounts the new path.

A consumer whose archive check refuses unknown top-level entries must accept
`output/` in the same change that pins the first release carrying it.

### Runtime secrets from STS

A deployment can have the Worker read its Pages runtime secrets from the
`STS` SecretsBroker instead of holding copies:

```json
{
  "services": [
    {
      "binding": "STS",
      "service": "sts",
      "entrypoint": "SecretsBroker",
      "props": { "caller": "pages-example" }
    }
  ]
}
```

`services` is a deployment's own field, like the D1 and R2 bindings, so it is
not in the package. Binding it is the whole switch: a Worker with `env.STS`
always requires `NOTEBOOK_CLOUD_APP_SESSION_KEYS` from the bundle, and takes
`PAGES_KILO_EXCHANGE_SECRET` when the grant holds it (see Kilo sign-in above:
without it every Kilo call mints an STS service token). Slack previews are
optional. Leave `PAGES_SLACK_TEAM_ID` unset
or empty to keep previews off (404); no Slack credentials are required or
passed to handlers. Before setting the team ID, provision `PAGES_SLACK_BOT_TOKEN`
and `PAGES_SLACK_SIGNING_SECRET` in the deployment's STS grant. Both then
become mandatory, even for requests unrelated to Slack.

Each required name must be a non-empty string. If it is absent or listed as
`missing`, the request fails with `500 server_misconfigured`. Logs name the
missing keys, never their values. The keyring is the only required name; the
Kilo exchange secret is optional, and a grant that omits the name leaves the
deployment minting STS service tokens for every Kilo call. An entry the grant
still holds with no value is a fault, not a retirement, so a broken grant
cannot retire the secret silently. STS is authoritative: local copies cannot
mask a broken grant, and a Worker that binds it never reads its own copy of a
bundled name. Deployments without STS continue to use their own values.

When STS requires caller proofs, set the Worker secret
`STS_BROKER_CALLER_HMAC_KEY` (32 to 512 non-whitespace characters) to the key
STS holds for the binding's caller. Each `getBundle` and `mintTokens` RPC
then carries an HMAC-SHA384 proof over the method, the `production`
environment, the caller (`STS_BROKER_CALLER`, else `PAGES_KILO_AUDIENCE`, else
`pages`; e.g. `pages-dev` on a dev deployment) and the current 30-second
window. A malformed key fails every STS call instead of sending none. Left unset
or empty, the RPCs carry no proof, as before.

The bundle is cached per isolate for five minutes. When the window ends, the
Worker revalidates with the cached etag and accepts a `not_modified` answer;
the first read past the window waits for that one RPC.
When STS serves a `stale: true` bundle during an upstream secret-manager
hiccup, the Worker accepts and caches it for the normal five-minute TTL as long
as its ISO-8601 `fetchedAt` timestamp is within five minutes of current time
and younger than 24 hours, then fails closed.
When STS answers `unavailable` or the RPC fails or times out (five seconds),
the Worker serves its last good bundle for up to 24 hours. Without a cached
bundle, a transport error or an `unavailable` answer with
`retryAfterSeconds <= 1` retries once after 200 ms (skipping the retry if
another request filled the cache; timeouts and longer `retryAfterSeconds` hints
fail without retrying). At the Worker gateway, transient failures return
`503 secrets_unavailable` (`retryable: true`, `retry_after_ms`, and
`Retry-After` honoring STS's hint or defaulting to `5`); Durable Object entry
points throw `PagesSecretsError`.
`denied` fails immediately with `500 server_misconfigured` and never serves the
last good copy, and a bundle the Worker cannot parse, a far-future `fetchedAt`,
or a malformed keyring fails closed without entering the cache. Keep existing
Worker copies while rollback to a pre-STS version is possible; delete them once
rollback is no longer needed.

Because traces would carry secret-holding requests, the package's structural
config enables Worker observability with `traces: { "enabled": false }`, and a
deployment mirrors that in its own file. STS refuses the grant otherwise.

### The operator's Wrangler file

The operator's file deploys the Pages Worker from the extracted archive. Copy
every field in the manifest's `structural_fields` from the package's
`wrangler.json`, and every variable in `structural_vars`. `main` and
`assets.directory` are paths inside the archive. Then add what the deployment
decides:

- **Bindings.** The manifest's `bindings` names them: the D1 bindings `DB`
  (auth, catalog and quota storage) and `PAGES_USAGE` (usage history), and the
  R2 binding `PAGES_ASSETS`. Create the two databases and the bucket first,
  then bind each name to its `database_name` and `database_id` or
  `bucket_name`. Nothing in the package creates a resource.
- **Variables.** `NOTEBOOK_CLOUD_PUBLIC_ORIGIN`, the identity provider's
  settings and any other `PAGES_*` setting, such as `PAGES_CATALOG_INDEX`.
  `NOTEBOOK_CLOUD_LOCAL_OIDC` and `PAGES_E2E_ONLY` are for local development
  and tests; leave them unset.
- **Secrets.** The session keyring or single session secret and the identity
  provider's client secret go in with `wrangler secret put`
  ([On Cloudflare](#on-cloudflare)), never as plain variables. A deployment
  that binds `STS` gets the session keyring and Kilo exchange secret from the bundle, plus both
  Slack keys when previews are enabled ([Runtime secrets from
  STS](#runtime-secrets-from-sts)).
- **Address.** A deployment has one address. Where the Worker authenticates a
  request, it refuses an `Origin` other than `NOTEBOOK_CLOUD_PUBLIC_ORIGIN`
  (`requireSameOrigin` in `worker/auth.ts`), so a second address would serve
  pages whose own requests it refuses. A deployment on its own hostname sets `workers_dev: false`, sets
  `NOTEBOOK_CLOUD_PUBLIC_ORIGIN` to that hostname's `https` origin, and
  attaches the hostname with one route that names its zone:

  ```json
  {
    "workers_dev": false,
    "routes": [{ "pattern": "pages.example.com", "zone_name": "example.com", "custom_domain": true }]
  }
  ```

  Name the zone in the route. `wrangler deploy --domain` sends only the
  hostname, and Cloudflare's API can then answer "Can't infer zone from
  route".

Check the file with a dry run before the first deploy:

```sh
wrangler deploy --config WRANGLER_FILE --dry-run
```

## Brand card

A link to `/`, `/connect` or a Page with no published preview unfurls with the
product's card. A deployment can show its own card instead, without a new
build. The card is an object in the deployment's `PAGES_ASSETS` bucket, and
`PAGES_SOCIAL_CARD` names it.

The image must be a 1200x630 PNG. The tags state that size for every card,
and services that crop to a square keep the centred 630x630 middle. Draw it
with the card script, from `apps/pages`, with your logo and name:

```sh
node scripts/social-card.mjs --logo logo.svg --name "Example Docs" --png card.png
```

The script writes `card.png` and prints the key to upload it under,
`brand/social-card-<v>.png`. `<v>` is the first 12 hex digits of the PNG's
sha256. An image drawn some other way gets the same key from
`shasum -a 256 card.png | cut -c1-12`.

Upload it, set the variable, then deploy. On Cloudflare, with the bucket the
deployment binds as `PAGES_ASSETS`:

```sh
node_modules/.bin/wrangler r2 object put <bucket>/brand/social-card-<v>.png \
  --file card.png --content-type image/png --remote
```

Add `"PAGES_SOCIAL_CARD": "brand/social-card-<v>.png"` to the `vars` of the
deployment's own Wrangler file, and deploy. The variable
belongs to the deployment: it is not one of the package's `structural_vars`,
so a release package needs no change to carry it.

Two optional Worker variables customize the text in HTML share previews.
They work with either the built-in card or a deployment image.

```json
{
  "PAGES_SHARE_DESCRIPTION": "Field guides and maps from the coastal survey team.",
  "PAGES_SOCIAL_CARD_ALT": "A contour map of the coast beside the survey team’s wordmark."
}
```

The description applies to generic site and unpublished Page links. The
`/connect` route has its own description and uses the default image alt text
you configure. Published Pages use their approved preview metadata. Missing
or blank values use the existing defaults for each route.

The tags then name `/social-card.png?v=<v>`, and that URL streams the object
with the same headers as the built-in card, immutable for a year. A new card
needs a new upload under its own key and a new value: never overwrite an
object under a key that is already set, because services keep the image by
its URL. Leave the old object in place until the new value is deployed. The
Worker trusts the key: it never hashes the object, so other bytes uploaded
under a matching key are served as that version.

A broken setting never leaves a link without an image. A value that doesn't
match `brand/social-card-<12 lowercase hex digits>.png` selects the built-in
card, and each Worker isolate logs `site.social_card_setting_refused` once.
When the object is missing or can't be read, the card's URL answers with the
built-in card for five minutes, and the isolate logs
`site.social_card_unavailable` with the key and `missing` or `read_failed`.
Unset the variable to go back to the built-in card.

## Empty-state illustrations

Pages bundles drawings for search, trash, project, shared, unread and comments.
Set an HTTPS asset URL for any state in the deployment’s Wrangler vars. For
example, a deployment serving its own search illustration can set:

```json
{
  "PAGES_EMPTY_STATE_SEARCH_URL": "https://cdn.example.org/pages/search.03c46a.webp"
}
```

Use the same naming pattern for the other states, such as
`PAGES_EMPTY_STATE_TRASH_URL` or `PAGES_EMPTY_STATE_UNREAD_URL`.
The Pages image route redirects the browser to the configured URL for that
state. Use versioned URLs so a CDN can cache each illustration independently.
Browsers can cache the redirect for five minutes. Unconfigured states use the
bundled drawing, as does the viewer when a custom image fails to load.
Each view fits the illustration inside 176 × 112 CSS pixels, smaller in
the comments panel. The viewer supplies the accessible text.

## First-visit starter Pages

An account with no Pages sees a “Get started” screen. It explains how to
connect an agent and shows five example Pages by default, one per tab: Weekly
review, Decision doc, Research log, Meeting notes and Explainer. Each
tab shows the request an agent could be given and a read-only preview of the
Page. “Open a copy of this Page” creates a private Page in the signed-in
account.

Weekly review includes a copy of a seven-week fictional sign-up dataset in the
new Page’s asset storage; its chart and table both follow the Page’s named
source. Trip plan (`trip`) is also bundled and stores two pictures the same
way. The preview reads those
files from `/api/starters/assets/<name>`, which serves only the bundled files.

Set the Wrangler variable `PAGES_STARTERS` to a comma-separated list to choose
and order the tabs, for example `weekly,meeting`. The bundled ids are `weekly`,
`decision`, `research`, `meeting`, `explainer` and `trip`; the default order is
`weekly`, `decision`, `research`, `meeting` and `explainer`. An empty string
removes the examples, and the screen shows the ordinary empty state. Weekly
review and the bundled Trip plan require the `PAGES_ASSETS` bucket binding;
without it they are left out.

To supply your own content for a starter, set
`PAGES_STARTER_<ID>_MARKDOWN`, for example `PAGES_STARTER_MEETING_MARKDOWN`.
Your Markdown replaces the starter’s text and pictures; its charts and tables
follow your Markdown. A copy is then titled with the starter’s name, such as
“Meeting notes”, instead of the bundled example’s title. The preview shows
your Markdown too, and hides the example request, which describes the bundled
content. Changes apply to future
copies. `/api/starters` lists the offered ids to anyone and adds your
Markdown only for a signed-in account.

The ids of the three starters this set replaced still work. Each one selects
the starter that took its place, in `PAGES_STARTERS`, in its Markdown variable
and in `create_page`:

| Earlier id | Starter | Earlier variable, still read |
| --- | --- | --- |
| `dashboard` | `weekly` | `PAGES_STARTER_DASHBOARD_MARKDOWN` |
| `design` | `decision` | `PAGES_STARTER_DESIGN_MARKDOWN` |
| `focus` | `meeting` | `PAGES_STARTER_FOCUS_MARKDOWN` |

When both variables for a starter are set, the one named for the current id
wins. A deployment that set `PAGES_STARTERS` keeps the starters it chose; to
offer the three new ones, add their ids.

## White-label theme tokens

One Pages build serves every deployment. To customize a deployment’s colors,
corner radius, elevation shadows (`--shadow-sm`, `--shadow-popover`,
`--shadow-modal`, `--shadow-sheet`), or font stacks (`--output-ui-font`,
`--output-mono-font`, `--output-document-font`) without forking components, set
the Wrangler variable `PAGES_THEME_TOKENS` to a JSON object of allowlisted
semantic custom properties from `src/styles/notebook-tokens.css` and
`apps/pages/viewer/style.css` (either flat for `:root`, or split into `light`
and `dark` maps):

```json
{
  "PAGES_THEME_TOKENS": "{\"light\":{\"--primary\":\"#1a56db\",\"--radius\":\"0.5rem\"},\"dark\":{\"--primary\":\"#60a5fa\"}}"
}
```

When configured, the Worker serves the compiled overrides at same-origin
`/deployment-theme.css` (`Cache-Control: public, max-age=300`) and appends a
content-hashed `<link rel="stylesheet" href="/deployment-theme.css?v=...">` to
HTML responses so CSP stays `style-src 'self'`. When `PAGES_THEME_TOKENS` is
unset or empty, no extra `<link>` is injected and no extra request is made.
Unknown property names and unsafe values (`url(...)`, `expression(...)`, `;`,
braces, control characters) are silently ignored.

## Account menu links

Set `PAGES_ACCOUNT_LINKS` in the Pages Worker's `vars` to link signed-in
people to the deployment's own account controls. A provider with one
destination can supply just one entry. Omit the variable to show no extra links.

```json
{
  "PAGES_ACCOUNT_LINKS": [
    { "label": "Account settings", "href": "https://app.example.org/account" },
    { "label": "Profile and API keys", "href": "https://app.example.org/profile" }
  ]
}
```

Use static HTTPS URLs without credentials or secrets. The first two distinct
valid destinations appear in order and open in new tabs without a referrer.
Labels are plain text up to 40 characters. Invalid entries are ignored. For
local development, pass the array as JSON text to `pnpm dev`.

Only the browser session's private `accountMenu` receives these links. The
destination handles its own login. No identity, token or return URL is appended.
The OpenID Connect `profile` claim can point to a public profile, so Pages
doesn't use it to choose a settings destination.

## White-label brand wordmark and mark

Deployments can override the product wordmark, tab title, favicon, and
light/dark brand marks via Wrangler vars without forking components:

```json
{
  "PAGES_BRAND_NAME": "Quill",
  "PAGES_BRAND_MARK_URL": "https://cdn.example.com/quill-mark.svg",
  "PAGES_BRAND_MARK_DARK_URL": "https://cdn.example.com/quill-mark-dark.svg"
}
```

- `PAGES_BRAND_NAME`: printable display name (up to 40 characters) replacing
  `Pages` in the header brand, `<title>`, and `og:site_name`.
- `PAGES_BRAND_MARK_URL` / `PAGES_BRAND_MARK_DARK_URL`: HTTPS asset URLs
  redirected via same-origin `/brand-mark.svg` and `/brand-mark-dark.svg`
  (`302`, `Referrer-Policy: no-referrer`, `?default` serves the built-in SVG).
  When only `PAGES_BRAND_MARK_URL` is set, dark mode uses the same mark.
- MCP clients receive the same light and dark marks in `serverInfo.icons`,
  defaulting to the Pages P. A single custom mark serves both themes.
  `PAGES_BRAND_NAME` sets the display title while the server name stays `Pages`.
  Clients choose whether to display icons and follow asset redirects.
- When none of these variables are set, responses pass through untouched with
  no extra requests. OAuth pages with `img-src data:` keep the built-in `data:`
  favicon while still adopting `PAGES_BRAND_NAME`. Their header shows the Pages
  mark unless `PAGES_BRAND_MARK_URL` is set, and then shows no mark.

## Copying a Project to a new target

Deployment never copies data. When a new target needs a Project from an older
one, [project-transfer.mjs](scripts/project-transfer.mjs) copies it through the
public `/mcp` endpoint and asset routes of each target, from outside the
Worker. It copies the Project's content, each Page's title and Markdown body,
their images and dataframes with their bytes, the Page tree and sibling order.
It does not copy comments, sharing, Trash or history.

### Credentials

Each step reads a bearer token from the environment and sends it only in the
`Authorization` header. Nothing prints it.

| Step | Variable | Needs |
| --- | --- | --- |
| export | `PAGES_SOURCE_TOKEN` or `PAGES_SOURCE_TOKEN_FILE` | read access to the source Project (`cloud:read`) |
| import | `PAGES_TARGET_TOKEN` or `PAGES_TARGET_TOKEN_FILE` | write access on the target (`cloud:read` + `cloud:write`) |

- **Anaconda API key (recommended).** Use a key from the provider environment
  the target verifies against, created at
  https://anaconda.com/app/profile/api-keys (linked from each target's
  `/connect` page): User Resources read-only for export, read and write for
  import, and Platform Channels no access. Save it via `/connect` instructions
  to `~/.config/pages/anaconda-api-key` and point `*_FILE` there to keep it out
  of shell history.
- **Pages OAuth token (`pages_…`) limitations.** OAuth tokens work on `/mcp`
  but expire after 10 minutes (not refreshed by the script) and cannot access
  asset routes. Exporting with OAuth skips dataframe bytes and imports those
  dataframes as links; importing with OAuth refuses any bundle carrying bytes
  before writing (use an API key, or remove the bundle's `assets` to import
  dataframes as links).
- **Ownership.** Only the source Project's owner can list it. The imported
  Project belongs to the importing account.

### Export

```sh
PAGES_SOURCE_TOKEN_FILE=~/.config/pages/anaconda-api-key \
  node scripts/project-transfer.mjs export \
  --source https://old-pages.example.com \
  --project prj_797f9475-6855-4ce5-8203-9f66cfc417c1 \
  --out guide.bundle.json
```

The bundle is JSON for review before import:

```json
{
  "format": "nteract-pages-project-bundle",
  "version": 5,
  "bundle_id": "<uuid>",
  "source": { "origin": "https://old-pages.example.com", "project_id": "prj_…", "document_id": "…" },
  "exported_at": "2026-11-01T00:00:00.000Z",
  "project": {
    "title": "…",
    "description": "…",
    "content": {
      "source_document_id": "…",
      "title": "…",
      "markdown": "…",
      "preserved_markdown": false,
      "private_images": [],
      "images": [],
      "comment_threads": 0
    }
  },
  "pages": [
    {
      "source_page_id": "…",
      "parent_source_id": null,
      "position": "a0",
      "title": "…",
      "markdown": "…",
      "blocks": ["…", "…"],
      "preserved_markdown": false,
      "private_images": [],
      "images": [],
      "dataframes": [{ "asset_id": "<sha256>", "src": "/api/pages/…/assets/<sha256>", "media_type": "application/vnd.apache.parquet", "title": "…" }],
      "comment_threads": 0
    }
  ],
  "assets": { "<sha256>": { "media_type": "application/vnd.apache.parquet", "size": 1234, "data": "<base64>" } }
}
```

Bundle structure and compatibility rules:

- **`project.content` vs. `pages`.** `project.content` holds the Project's
  content document, read with `read_page {project_id}` and matching
  `source.document_id` (same body fields as a Page, no placement). `pages`
  holds only the Page tree in depth-first tree order (top-level Pages with
  `parent_source_id: null`, siblings by source position, parents before
  children).
- **Version 5 only.** Earlier bundles (which stored Project content as a root
  Page) are refused with `bundle_version_unsupported` without reading; re-export
  from current Pages. A source whose `get_project` omits `document_id` fails
  with `source_unsupported`; a target whose `create_project` omits it fails
  with `target_unsupported`.
- **`markdown` and `blocks`.** `markdown` joins a Page's blocks with a blank
  line; `blocks` appears only on multi-block Pages so each block is written
  separately. Because Pages refuses math and HTML with
  `unsupported_markdown`, import writes such blocks as literal text. If you
  hand-edit `markdown`, update `blocks` to match or delete it (import refuses a
  mismatch).

Dataframes and binary assets:

- **Verification and placement.** `dataframes` lists each Page's dataframes
  from its outline, and `assets` stores each file's bytes once, checked against
  its SHA-256 `asset_id` on both export and import. Import uploads bytes to the
  target Page (preserving `asset_id`) and writes standalone dataframe lines as
  their own block via `insert_node` (splitting an enclosing block if inline;
  leaving dataframes inside quotes or lists as links). Import never rewrites a
  block already holding a dataframe, so reruns converge.
- **Guards and limits.** Before its first write, import checks the target's
  tool list for `insert_node` and refuses a target without it. Credentials are
  sent only to `/api/pages/<id>/assets/<sha256>` on the target's own origin;
  other `src` URLs are skipped. Missing source assets or dataframes inside
  quotes/lists import as links and appear in `dataframes_not_copied`. Bundles
  cap total asset bytes at 256 MiB; export stops past that limit.

The report lists Pages with `preserved_markdown` (the source stored preserved
blocks or non-Markdown blocks; check that they read as intended),
Pages with `private_images` (their
`/api/pages/<id>/assets/<sha256>` references point at the source Page's assets
and will not load on the target), `dataframes_not_copied` (dataframes the bundle
has no bytes for), comment threads that stay behind, and links to source Pages
outside the Project.

### Import

```sh
node scripts/project-transfer.mjs import --bundle guide.bundle.json --dry-run
PAGES_TARGET_TOKEN_FILE=~/.config/pages/anaconda-api-key \
  node scripts/project-transfer.mjs import \
  --target https://pages.example.com \
  --bundle guide.bundle.json
```

A move between targets is one export from the source and one import into the
target per Project, run by each Project's owner.

`--dry-run` checks the bundle and prints where each Page lands without a
network call. Import compares normalized origins and refuses the bundle's own
source, however it is spelled (case, trailing slash, explicit default port). It
runs in this order:

1. `create_project` with the bundle's title and description. Its content
   document (`document_id` in the result) is the source content's counterpart:
   import fills it in through `project_id` and never creates a Page for it.
2. `create_page` for every Page in bundle order: a top-level Page with
   `project_id` alone, so it lands with `parent_id: null`; any other by
   `parent_id`. `targetPlacement` is the only function that decides this. New
   Pages append after their siblings, so bundle order is sibling order.
3. After every Page exists, one guarded `edit_page` per document that needs it:
   - Updates the content document's title and body via `project_id` (uploading
     its assets to `/api/pages/<document_id>/assets`), remaining blocks of
     multi-block Pages, images, dataframes, and internal links.
   - Rewrites source links (`/p/<document_id>`, `/p/<id>`, `/?page=<id>`,
     `/project/<id>`, `/s/<id>`, and root-relative `](/p/<id>`) to the new
     IDs. Links are parsed as whole tokens: CommonMark link destinations
     `](...)` (balanced parentheses, backslash escapes, or `<...>`), autolinks
     `<...>`, or bare URLs to whitespace. They are rewritten only when the whole
     token is a source URL (leaving longer IDs and nested URLs untouched).
     Paths, queries, and fragments after the ID are preserved; trailing
     sentence punctuation stays outside bare URLs; root-relative `/p/<id>`
     rewrites only inside link destinations. Links to Pages outside the bundle
     stay as they are and are reported.
4. A listing of the target Project checks that every Page is under its expected
   parent (`null` for the top level), in source order, that the content
   document is not listed as a Page, and that `get_project` still names the
   `document_id` the content was written to. Import exits 1 if not.

**Retries, state file, and reconciliation.** Every write uses a deterministic
nonce: create nonces hash `(bundle_id, source_page_id)`; body-edit nonces hash
the bundle, Page, batch, and read revision (and the edit specifies that
revision).

- **State file and resume.** The state file (`<bundle>.state.json` by default,
  or `--state`, mode 0600) records the source-to-target ID map, completed
  steps, and exact arguments of the in-flight request before sending it.
  Rerunning the same command resends uncertain requests with the identical
  nonce and payload (replaying receipts instead of creating duplicates); a
  finished import sends no writes. Keep the state file until import succeeds.
- **State version and lost state.** The importer resumes only version 3 state
  files and refuses older files (carrying retry tokens or heads) before writing
  (start a fresh transfer or reconcile by hand). If the state file is lost, a
  fresh import refuses a target that already has a Project with the bundle's
  title; delete the partial Project or pass `--allow-existing-title`.

**Expired receipt window (`reconciliation_required`).** Targets retain receipts
for at most 7 days (a busy catalog can evict sooner). If an uncertain create is
older than 7 days minus 1 hour for clock skew (`RECEIPT_WINDOW_MS`), the
importer refuses to resend it, records `reconciliation_required` in the state
file (operation, step, nonce, arguments, and `requested_at`), and blocks
further writes until you resolve it (same-title Pages are never adopted
automatically):

- `--reconcile` writes nothing. It lists candidates: unmapped Pages with the
  create's title under its parent (or at the recorded Project's top level),
  or Projects with its title, each with its ID, `created_at` and URL, oldest
  first. Open them before choosing. The content document is never a candidate.
- `--adopt ID` records one candidate and continues. It refuses an ID that is
  not under the recorded parent or at the recorded top level, has another
  title, already maps to a bundle document, or was created before
  `requested_at`, allowing two minutes of clock skew (`ADOPT_CLOCK_SKEW_MS`).
  An adopted Project must return a `document_id`.
- `--accept-missing` sends the create again with the same nonce. Use it when
  the target has no such Page. If the target still holds the create's
  receipt, that answers with the Page it made.

A body edit refused with `resync_required` needs none of these: the run rereads
the Page and writes its whole body again, which gives the same result whether or not the edit
applied.

## Cloudflare Web Analytics

For a proxied deployment using Cloudflare's automatic beacon injection, set
`PAGES_CLOUDFLARE_WEB_ANALYTICS="1"` on the Pages host. This permits the
beacon script in the viewer CSP. Reports use the existing same-origin
`/cdn-cgi/rum` endpoint. Enable automatic injection separately in Cloudflare.
The default viewer policy and the output frame do not include this permission.

## Interactive output host

Set `PAGES_OUTPUT_FRAME_URL` in the deployment's Worker environment to use your
own output host, for example `https://widgets.example.net/frame/v2/`. Without
it, Pages uses `OUTPUT_FRAME_URL` in `shared/output-view.ts`. The URL must use
HTTPS on a separate origin from `NOTEBOOK_CLOUD_PUBLIC_ORIGIN`, without
credentials, query parameters or fragments. Use a separate registrable domain
for untrusted widget code, and never put application cookies on that domain.

The gateway puts the configured URL in the delivered app shell and sets its
`frame-src` CSP to the same origin. Root, Page links and published-preview
shells all use this configuration. These configured HTML responses are
`no-store`; hashed application assets keep their normal caching. The build
artifact does not need rebuilding for a different output host. A Cloudflare
deployment sets the variable in its own Wrangler file's `vars`; other hosts
pass it to the Worker environment. Changing this setting does not grant widgets credentials, Page
write access, or microphone access.

The output shell is its own Worker, `output/worker.ts`, on its own domain.
`pnpm run build` bundles it into `dist/output/worker.js`, and the
[release package](#deployment-neutral-release-package) ships that module as
`output/worker.js`. `wrangler.output.toml` deploys the same module by hand
to `pages.kilousercontent.com`; its build command is `pnpm run build`. Deploy
it from `apps/pages`, so that the build command runs in this package. Its
`/health` answers `pages-output-v2 <build_id>`. Run unbundled, as in
`scripts/output-smoke.mjs`, it answers `pages-output-v2` with no id.

The shell serves the frame paths in `OUTPUT_FRAME_PATHS`
(`shared/output-frame-paths.ts`), and the viewer mounts `OUTPUT_FRAME_PATH`,
one of them. Each path serves the frame's bootstrap document
(`@nteract/output-frame/bootstrap`) with `Cache-Control: public,
max-age=300, no-transform`; `/health` and every other answer stay
`no-store`. A browser keeps the bootstrap for up to five minutes, so after a
rollback to a release that serves another document at the same path, views can
fail to start for that long. The bootstrap runs the frame runtime the viewer sends from its own
build, so a runtime or port protocol change needs no shell deploy and no new
path. Only a change to the bootstrap document adds a new versioned path,
keeps serving the previous one for at least one release, and deploys the shell
before the viewer that mounts the new path.

Before a release goes live, its output host must serve the receipt's
`output_frame_path` with one attribute-free script, the bootstrap, whose
sha256 is the receipt's `output_frame_bootstrap_sha256`. Nothing in this
repository checks that for a deployment; its operator runs step 4 of the
release package's shell steps. Update the output host first.
The output host serves no view libraries: the Pages Worker serves its own
build's catalog at `/catalog/<revision>/`, and views load it from there unless
the deployment names a [library origin](#library-origin).

### Library origin

A module view imports the libraries in the build's catalog (`d3`,
`@observablehq/plot`, `plotly.js`, React, Sift) from `/catalog/<revision>/`. The view's
frame loads them itself, from the frame's opaque origin. A deployment reached
at a public address serves them from its own origin, and needs nothing set.

A deployment at a private address, such as a tailnet host behind Tailscale
Serve or a LAN address, can't. Its frame comes from the public output host,
and Chrome's [Local Network Access](https://developer.chrome.com/blog/local-network-access)
refuses a public document's requests to a private address: "Permission was
denied for this request to access the `local` address space". Every view that
imports a library then fails. A view's `data/` files and bound imports reach
the frame as bytes, so they keep working.

Set `PAGES_LIBRARY_ORIGIN` to a public origin that serves the catalog, such as
`https://libraries.example.net`. The gateway names it in the app shell and adds
it to the shell's `connect-src`. Each view reads the catalog's `manifest.json`
from that origin, accepts it only when its sha256 is the revision the view
asks for, and imports the libraries from there with the manifest's hashes as
import map integrity. Sift's `sift.wasm` loads outside the import map, so the
catalog's `@nteract/sift/parquet` entry carries the wasm's sha256 and fetches
it with that integrity. The library host stores bytes; it can't change them. A
view pinned to a revision the library origin doesn't serve uses this build's
revision, and a build whose revision isn't there mounts views without
libraries, so publish each new revision before deploying a build that carries
it. Unset, views use the deployment's own origin.

Any static host can be a library origin. It must answer
`GET /catalog/<revision>/<file>` with the file's bytes,
`Access-Control-Allow-Origin: *` and its content type (`text/javascript` for
`.js`, `application/wasm` for `.wasm`, `application/json` for `.json`). A file
it doesn't hold must be a 404 that also carries
`Access-Control-Allow-Origin: *`; any other answer, such as an object store's
403, reads as a failure, and the view offers Retry instead of falling back to
this build's revision. The
catalog is in a build at `dist/public/catalog/<revision>/`; copy that
directory. For an R2 bucket behind a custom domain, with a CORS rule that
allows `GET` and `HEAD` from any origin:

```sh
pnpm run build
node scripts/publish-library-catalog.mjs <bucket>
```

It uploads each file with its content type and
`Cache-Control: public, max-age=31536000, immutable`, using wrangler's current
login.

The R2 publisher also writes KaTeX fonts and then their stylesheet under
`assets/katex/<sha256-of-katex.css>/`. Any deployment can link to that
stylesheet on the shared origin. Its URL stays valid when unrelated libraries
change. The KaTeX module selects this path on the managed origin and the
stylesheet beside the module on self-hosted origins. Font URLs are relative. Serve CSS as `text/css` and fonts as `font/woff2`, `font/woff`
and `font/ttf` with the same CORS and cache headers as the modules.
Set `PAGES_LIBRARY_ORIGIN=https://libraries.kilousercontent.com` to use the
shared copy from any deployment carrying a published revision.

Kilo's library origin is `https://libraries.kilousercontent.com`: the R2 bucket
`nteract-pages-libraries` on the Kilo Code account, published by hand like the
output shell. Publish a build's revision there before deploying that build to
a deployment that names it. A public Pages deployment is also a library
origin for builds that carry the same catalog revision: it serves `/catalog/`
this way, 404s included.

The setting must name a public host. Pages checks that it is an HTTPS origin
but can't tell a public address from a private one; a library origin on the
tailnet fails with the same `local` address space error. Set it with the
deployment's other vars, as for `PAGES_TAILSCALE_LOGINS`.

Whoever can write to the library host can add catalog revisions, and a view's
pin names a revision, so keep only catalogs from builds you trust there.

A deployment with no public host at all, frame or libraries, isn't supported
yet. Its frame would need a private address on a host that isn't the Pages
host, so its imports stay inside one address space. Chrome doesn't gate
requests between two private addresses today, but every tailnet host shares
the `ts.net` site, so that host needs a domain of its own.
