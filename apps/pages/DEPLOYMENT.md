# Pages deployment

The deployment helpers know four isolated celld targets: **Page10**
(`page10.runtimed.run`), **Pages2** (`page2.runtimed.run`, on its
own host, lab2), **Page11** (`page11.runtimed.run`, also on lab2), and
**Page12** (`page12.runtimed.run`, also on lab2).
[profiles.mjs](scripts/deployment/profiles.mjs) lists the profiles, and the
deployment helpers reject any other target name.

A build of `main` reads `pages.page` format 3 and `pages.comments` format 2,
and only Page10 and Page12 take it ([Document formats](#document-formats)). Pages2 and Page11 hold format 1
documents. They take a build of the maintenance branch cut from the
`pages-format-1` tag.

A release that would break existing clients goes to a fresh target instead of
carrying compatibility code. Deployment never copies data between targets.

| Target | Rule ([DIRECTION.md](DIRECTION.md#rules-for-the-work)) |
| --- | --- |
| page10, pages2, page11, page12 | Demos. Reset freely; confirm the target a command addresses first |

These are the targets the helpers deploy. A deployment an operator makes from
the [release package](#deployment-neutral-release-package) is not one of them
and is not a demo: it can hold documents people use, so nothing here is
permission to reset it.

Before any install, confirm application state, auth/catalog storage,
deployment pointers, and routes are isolated. Project transfer alone is not a
complete archive of loose Pages, comments, sharing, or history.

## Where state lives

A target stores state in two systems, and they do not play the same role.
Durable Objects and D1 are both durable. Being in D1 does not make a table an
index, and being a Durable Object does not make it the only copy of a fact.
Every table or key has one **normative** home: the place whose content is the
truth. Anything else that holds the same fact is a **projection** and can be
rebuilt from the normative home. Before you clear, repair, migrate or hand-edit
state, find out which kind it is.

| Kind | Where | What | If lost or wrong |
| --- | --- | --- | --- |
| Normative, in a Durable Object | Page host, per-account Catalog, Project (`Space`) objects | The Page's host record, access list, lifecycle, receipts and its documents; each account's `page/<id>`, `shared/<id>`, `trash/<id>` and `space/<id>` entries | Restore point only ([Restore points](#restore-points)) |
| Projection, in D1 | `pages_catalog_pages`, `pages_catalog_access`, `pages_catalog_spaces`, `pages_catalog_accounts` | A copy of the Durable Object state above, written from it for listing and search | Rebuild: reconciliation regenerates the rows from the Durable Objects. Never edit by hand |
| Normative, in D1 only | `page_tags` | Every Page's tags | Restore point only. Nothing can rebuild it |
| Projection, in a Catalog object's SQLite | `search_sections`, `search_fts`, `search_backfill`, `search_epoch` | Each account's full-text index of the Pages it reads, the backfill's backoff, and the search label the index was last brought current under. Written while search is on, the default; nothing writes them with `PAGES_SEARCH_INDEX=false` | Rebuild: clear the text and the Page hosts push it again. Clearing `search_epoch` asks every host again |
| Normative, in a Durable Object | `search_pages` rows in a Catalog object's SQLite; `host/search-push` in a Page host | The revisions and tombstones each index fences on, and each Page host's push revision and record of who holds its text. Written while search is on, the default | Restore point only. A Page host re-sends a removal only while its record names the reader, and an index refuses a lower revision |
| Projection, in a Catalog object's SQLite | `comment_inbox_threads` | Each account's comment inbox rows, one per thread, built from each Page's comments document. Written while the inbox is on, the default | Rebuild: a Page host pushes its rows again on its next comment change. Arrival order follows the rebuild |
| Normative, in a Durable Object | `comment_inbox_pages`, `comment_inbox_reads` and `comment_inbox_state` in a Catalog object's SQLite; `host/comment-inbox-push` in a Page host | The revisions and tombstones each inbox fences on, the read marks, the arrival counter, and each Page host's push revision and record of whose inbox holds its threads. Written while the inbox is on, the default | Restore point only. Read marks have no other copy, and an inbox refuses a lower revision |
| Normative, in D1 only | `pages_quota_rules`, `pages_organization_memberships`, `pages_project_invitations`, and the session and `pages_oauth_*` tables | Quota overrides, organization evidence, invitations, sign-in sessions and OAuth grants | Restore point. Sessions, grants and memberships also renew when the person signs in again; deleting session or grant rows signs people out or revokes agents |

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
default ([Body-text search](REFERENCE.md#body-text-search)). No profile sets
`PAGES_SEARCH_INDEX`, so every profile runs it under the label `1`.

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

The comment inbox push is on by default
([Comment inbox push](REFERENCE.md#comment-inbox-push)). No profile sets
`PAGES_COMMENT_INBOX`.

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

## Optional Slack Work Objects

The source includes a single-workspace app endpoint at `/api/slack/events`.
It is disabled (404) unless the host supplies all of
`PAGES_SLACK_SIGNING_SECRET`, `PAGES_SLACK_BOT_TOKEN`, and
`PAGES_SLACK_TEAM_ID`. Keep the signing secret and bot token in the host's
secret configuration, not source or generated artifacts. The public origin
must be set to the deployment's HTTPS URL.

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
host lookup and Slack API call. Failed delivery is not acknowledged as success,
allowing Slack to retry; operations replace unfurls instead of posting new
messages. Cold-host latency and real Slack rendering still require the live
qualification above. The flexpane currently shows the public snapshot, not
private document content. No Slack installation or credentials are provisioned
by building Pages.

The tunnel routes include the preview JSON/image, owner-management and Slack
event endpoints on profiles with link previews enabled. Deploy the route update
with the Worker; local tests alone do not exercise the public ingress.

References: [Work Objects](https://docs.slack.dev/messaging/work-objects-implementation/)
and [request verification](https://docs.slack.dev/authentication/verifying-requests-from-slack/).

## Promote a target from the CI artifact

**When this applies:** The gate's `pages-release` artifact is built from `main`,
which reads `pages.page` format 3, so `install` refuses it on a target that
holds format 1 (see [Document formats](#document-formats)). Use this artifact
path only for targets that accept `main`'s document format, or as a reference
for how `deploy.mjs prepare --from-artifact` works.

Every green push to `main` uploads a `pages-release` artifact. Page10 deploys
from it, and its `build_id` matches a local build of the same commit. Pick the
gate run that Page10 qualified, confirm browser E2E passed for its SHA, and run
from `apps/pages` with `gh` signed in:

```sh
git fetch origin main
node scripts/deploy.mjs --target page10 plan
node scripts/deploy.mjs --target page10 prepare --from-artifact GATE_RUN_ID --worktree
node scripts/deploy.mjs --target page10 upload LOCAL_STAGE
node scripts/deploy.mjs --target page10 install REMOTE_STAGE --apply
node scripts/deploy.mjs --target page10 publish REMOTE_STAGE --apply
```

Pass `--attempt N` to select a rerun attempt (defaults to the run's latest).

**Provenance and archive checks.** GitHub provenance is the trust root for the
bytes. Before writing anything, `prepare --from-artifact` queries
`gh api --hostname github.com` and enforces:

- The run is `.github/workflows/authenticated-automerge-spike.yml` in
  `nteract/nteract` (repository and owner checked by id), triggered by a `push`
  to `main`, and green at that attempt. Its head SHA is the release's source.
- The run holds exactly one `pages-release` artifact: unexpired, at most
  64 MiB, and created while that attempt's `Pages release bundle` job succeeded.
- Artifact metadata is re-read right before download and must keep the same id,
  digest, and size. The ZIP downloads to a temp file whose sha256 must match
  that digest before parsing.
- Extraction refuses symlinks, absolute paths, `..` or `.git` segments, more
  than 64 entries, or more than 128 MiB. The file set must be exactly the
  receipt's `files` plus `build-receipt.json`, every file must match its
  sha256, and the receipt must name the run's SHA and a clean tree.

These checks mirror the lab1 controller's provenance and archive checks. Change
both together. The controller also enforces allowlisted GitHub actors; here,
the operator picking the run replaces that check.

**Checkout and worktree handling.** `prepare` always runs against a checkout at
the run's SHA so its source-fingerprint check binds the receipt to that exact
commit:

- **Without `--worktree`:** runs in the current checkout, which must be clean,
  at the run's SHA, and have no `dist`. A failure after extraction deletes the
  `dist` it wrote.
- **With `--worktree`:** creates a detached worktree at
  `.context/pages-promote/<sha>` and runs that worktree's own
  `scripts/deploy.mjs prepare --from-artifact GATE_RUN_ID --attempt N`, which
  re-verifies the run and artifact and performs the download, extraction, and
  staging. Because the worktree has no `node_modules`, `NODE_PATH` lends it
  this checkout's TypeScript (used only to follow imports for fingerprinting).
  On failure, the worktree is removed.
- **Commit requirements:** the gate SHA must already support `--from-artifact`
  (an older `deploy.mjs` refuses the flags) and must keep Pages at the same
  directory path as this checkout. To promote a SHA from before a directory
  move, run from a checkout that predates the move.

**Stage manifest and retention.** The stage manifest records `release_artifact`
(repository, run, attempt, artifact id, digest, size, creation and expiry
times, `build_id`, receipt sha256, and `code_sha`, the commit whose scripts
staged it). `prepare` refuses a `release_artifact` whose `head_sha` or
`code_sha` does not match its `HEAD`.

The stage lands at the printed `prepared` path (`.context/pages-deploy/<sha>`
inside the checkout that ran `prepare`, which is inside the worktree when using
`--worktree`). Remove the worktree with `git worktree remove` after publishing.

Promoting from the CI artifact removes two constraints: production needs no
local laptop build, and promotion is no longer racing the next Page10 deploy
before it prunes lab1's build directory. Artifacts expire after 30 days, so
promote within that window or rebuild locally.

## pages2 on lab2

The `pages2` profile is a fresh, empty target on its own host:

| Field | Value |
| --- | --- |
| Host | `lab2` (m7i.large, 8 GB) |
| Hostname | `page2.runtimed.run` |
| Service and user | `nteract-pages2` |
| Prefix | `standalone/pages2` in the lab fleet bucket |
| Listeners | `127.0.0.1:9482`, internal `127.0.0.1:19482` |
| Firewall | table `nteract_pages2`, mark `0x00080000` |
| Tunnel connectors | `cloudflared-pages2-a.service` (metrics `127.0.0.1:29482`) and `cloudflared-pages2-b.service` (`127.0.0.1:29492`), tunnel `nteract-pages2` |
| Frozen neighbors | none |

It carries every Pages flag, memory limit, Page quota default and D1 binding.
Every Page it creates uses plain Automerge sync, and `RECORD_STORAGE_HISTORY`
lists `automerge` for it. Its ports, table, mark and tunnel names differ from
every lab1 profile; `deployment.test.mjs` checks that across all profiles.

The D1 binding is Pages' `AUTH_D1` (`pages-next-auth`). Nothing needs creating
by hand: celld keeps the database under `standalone/pages2` and creates it
empty on first use, so pages2 has its own sessions, OAuth grants and quota
rules. `quota-rules.mjs` and `d1.mjs` refuse to run until that first use has
created the cell; one sign-in is enough.

lab2 runs no shared cloudflared connector. The profile says so with
`sharedTunnel: false`, and publication then checks that
`/etc/cloudflared/config.yml` stays absent. If one appears, publication treats
it like lab1's: a different tunnel ID, unchanged during the run.

### Before the first install

1. Provision the host with the sandbox's `provision-remote lab2`, and add lab2
   to the `celld-lab` `node_hosts` so its instance role can read and write the
   fleet bucket. Operator SSH must reach `lab2` with sudo.
2. Install `/usr/local/bin/celld-v0.6.3` (the pinned sha256 in
   [profiles.mjs](scripts/deployment/profiles.mjs)), `node`,
   `/usr/local/bin/aws`, `nft`, `curl` and `/usr/bin/cloudflared` on lab2.
3. Have a Cloudflare account token for `1cfb529b94b3d6cde3aaf49d1d6ed5e6` with
   Tunnel edit and DNS edit on `runtimed.run`, the same token as the lab1
   targets.
4. Nothing on the identity provider: OIDC client
   `1a90d36b-5b97-4ebb-a1bc-f3de7ddb70e0` accepts redirect URIs under
   `*.runtimed.run`, which covers `https://page2.runtimed.run/oidc`.

### Deploy

From `apps/pages`, after review, commit, and a fresh build:

```sh
node scripts/deploy.mjs --target pages2 plan
node scripts/deploy.mjs --target pages2 prepare
node scripts/deploy.mjs --target pages2 upload LOCAL_STAGE
node scripts/deploy.mjs --target pages2 install REMOTE_STAGE --apply
CLOUDFLARE_API_TOKEN=... node scripts/deploy.mjs --target pages2 provision            # inspect
CLOUDFLARE_API_TOKEN=... node scripts/deploy.mjs --target pages2 provision --apply    # first publication only
node scripts/deploy.mjs --target pages2 publish REMOTE_STAGE --apply
```

`install` refuses a non-empty `standalone/pages2` prefix, an occupied
listener, table or mark, and any existing `nteract-pages2` path or user.

### Smoke checks

```sh
curl -fsS https://page2.runtimed.run/health                        # {"ok":true,"prototype":"pages-celld-native",...}
curl -s -o /dev/null -w '%{http_code}\n' https://page2.runtimed.run/whoami   # 401 without a session
```

Then sign in at `https://page2.runtimed.run/` in a browser, create a Page, and
check `/whoami` from that session returns the account.

## Page10 release

The allowlisted profile owns `page10.runtimed.run`, service `nteract-page10`,
listeners `127.0.0.1:9480` / `127.0.0.1:19480`, and the `standalone/page10`
prefix in the lab1 fleet bucket. It enables
lossless cleanup with `CELLD_DURABILITY=bucket`, sharing,
OAuth, the catalog index, and the hashed-asset, Project-link and index routes.
It uses production Anaconda verification.

From `apps/pages`, after review, commit, and a fresh build:

```sh
node scripts/deploy.mjs --target page10 plan
node scripts/deploy.mjs --target page10 prepare
node scripts/deploy.mjs --target page10 upload LOCAL_STAGE
node scripts/deploy.mjs --target page10 install REMOTE_STAGE --apply
node scripts/deploy.mjs --target page10 provision            # inspect
node scripts/deploy.mjs --target page10 provision --apply    # first publication only
node scripts/deploy.mjs --target page10 publish REMOTE_STAGE --apply
```

`provision` creates the target's tunnel and DNS record; see
[Tunnel and DNS provisioning](#tunnel-and-dns-provisioning). A later release
skips it, or runs it without `--apply` to confirm both are still in place.

`plan` is read-only. Use the stage paths returned by the helpers. Preparation
requires clean committed source and a matching build fingerprint. Only explicitly
allowlisted artifacts are staged; credentials, local databases, and development
state are excluded. Target-bound manifests and a deployment lock prevent stages
or simultaneous operator commands from crossing service boundaries.

Each target owns its `/opt`, `/etc`, and `/var/lib` directories, session secret,
service account, firewall table/mark, and release stage. Page10's firewall mark
is `0x00200000` and Pages' is `0x00100000`. The installer checks
ownership and resource conflicts, preserves Durable Object bindings/migrations
and persistent data, and touches only the selected service. Installation and
publication require SSH and sudo on the target's host (lab1, or lab2 for pages2).

Each installation copies `firewall.mjs` and `profiles.mjs` into its own
`/opt/<service>`, and its unit's `ExecStartPre` runs that copy. A service keeps
the copy of the release that installed it, so it restarts the same way until its
next install.

### App-only and full deploys

`install` always runs `celld deploy`, which uploads the release and moves the
fleet's deployment pointer. A running node adopts the new pointer at its next
poll (`CELLD_DEPLOY_POLL_S`, 30 s) without restarting. Resident Durable Objects
move to the new code within `CELLD_DEPLOY_MAX_AGE_S` (60 s). Open WebSockets
stay up.

A restart is different: celld drains, answers 503 while it hands cells off,
and on a one-node fleet the handoff cannot succeed, so a restart is downtime.
The installer therefore restarts only when something the process reads at
startup changed ([activation.mjs](scripts/deployment/activation.mjs)). The
unit counts as systemd loads it: the rendered fragment plus every drop-in in
`DropInPaths`, by path and content.

| Changed since the process started | Install does | `restart_reasons` |
| --- | --- | --- |
| Nothing but the release (app-only) | Adopt: no restart | |
| `firewall.mjs` or `profiles.mjs` only | Adopt, and apply the firewall in place | |
| Rendered unit fragment | Stage, verify, rename, `daemon-reload`, restart | `unit` |
| A drop-in under `<unit>.d/` added, edited or removed | `daemon-reload` if pending, restart | `unit` |
| `NeedDaemonReload=yes` before install (anything on disk not loaded) | `daemon-reload`, restart | `reload` |
| celld executable (SHA-256) | Copy, restart | `celld` |
| Configured `wrangler.json` (bindings, migrations, vars) | Restart | `config` |
| No record and the process cannot be observed | Restart | `unknown` |
| `install ... --apply --restart` | Restart | `requested` |
| Service not active | Start | `inactive` |

The installer renders the unit into a temporary directory under `/etc/systemd`
with the same basename, runs `systemd-analyze verify` on it there, and only
then renames it over `/etc/systemd/system/<service>.service`. A failed verify
leaves the old file, the loaded definition and the fleet pointer untouched.
It runs `daemon-reload` when the text changed or systemd reports
`NeedDaemonReload=yes`, which also covers a unit an interrupted run renamed
into place but never loaded. If systemd still reports `NeedDaemonReload=yes`
after the reload, install stops before `celld deploy` and before any restart.
All of this happens before `celld deploy`, so a unit problem never leaves the
pointer moved.

The firewall rules name the service cgroup, which lives as long as the process,
so `ExecStartPre` does not need to run per deploy. A changed helper runs
directly with `node /opt/<service>/firewall.mjs --target <target>`.

`--restart` (`node scripts/deploy.mjs --target <target> install <stage> --apply
--restart`) restarts even when nothing changed: to roll a node by hand, or
after changing something outside the unit that the process reads only at
start.

### Serving: local node, then the fleet

After the restart or adoption, install waits twice:

1. **Local node.** It polls `http://<listen>/health` every 2 s until `build`
   equals the manifest's `build_receipt.build_id`, for up to 120 s after an
   adoption or 240 s after a restart. This proves only the gateway of the node
   on this host. The output reports it as `local_serving_after_ms`.
2. **Every live node.** It lists the fleet's node leases
   (`<prefix>/nodes/*.json`), skips expired ones, keeps the newest lease per
   listener address (a restarted node's old lease lingers up to 10 s), and polls
   `GET http://<addr>/state` on each lease's internal listener every 3 s until
   every node's `deployment.version` equals the version `celld deploy`
   reported, for up to 120 s. Nodes poll the pointer on their own schedules:
   with two Page10 nodes, one adopted 9 s after the pointer moved and the other
   26 s. The output reports `deployment_version`, `fleet_nodes` and
   `fleet_serving_after_ms`. Peers must accept the probe on their internal
   port from this host; see the second-node runbook in the sandbox
   `celld-lab` README.

After the local wait succeeds, install writes `/etc/<service>/running.json`:
the SHA-256 of the unit (fragment plus loaded drop-ins), executable,
configured `wrangler.json` and firewall helpers the process now runs with,
keyed by its `MainPID` and start second. The next install compares against
that record. A restart that fails, or never serves, leaves the old record; a
retry restarts again as long as the same process is still running. If the
process changed in between (a crash restart, a manual restart), the record no
longer matches and the installer observes the new process instead.

Without a record for the current process, the installer observes the
process. Installers write their files before they restart, so it trusts a file
only if it is older than the process start (`ExecMainStartTimestamp`): the
fragment, each loaded drop-in, the configured `wrangler.json` from the newest
earlier rollout, and the firewall helpers. `/proc/<pid>/exe` must hash to the
executable. Anything else counts as `unknown` and restarts.

`systemctl show --timestamp=unix` needs systemd 248 or later. lab1 and
pages-node2 run systemd 255. On an older systemd the call fails and install
stops before it changes anything.

### When a wait times out

Either timeout fails the install after `celld deploy` has moved the pointer.
The error names both deployments and the way back:

```text
... did not serve within 120000 ms; last: <detail>. The fleet pointer names
<new version>; the previous deployment <old version> is recorded in
/etc/<service>/rollout-<sha>/previous-deployment.json. Roll back with:
sudo runuser -u <service> -- /opt/<service>/celld deploy
/opt/<service>/releases/<previous sha> --bucket s3://<bucket>/<prefix>
--region us-east-1 --json
```

The installer finds `<previous sha>` as the earlier rollout whose
`deployment.json` names the previous version. The rollback moves the pointer
back; nodes adopt it the same way, without a restart. A first deployment has no
previous one, and the error says so.

celld 0.6.3 bounds the drain with `CELLD_SHUTDOWN_TOTAL_MS` (40 s); the
handoff gives up after 5/8 of it without progress (25 s). The profiles leave
it at the default. Lowering it shortens a one-node restart by at most that
interval, but it changes the unit (one restart to roll it in) and cuts the
handoff budget once a fleet has a second node, where the handoff succeeds and
the survivor would otherwise have to recover the stopped node's log. With
app-only deploys, a restart is rare: a celld upgrade, a unit change, or a
binding change.

## Restore points

The fleet bucket is versioned and keeps noncurrent versions for 14 days, so
every object as of a moment stays recoverable without copying it. A restore
point records the current version id of every key under the prefix without
stopping the service:

```sh
aws s3api list-object-versions --bucket nteract-celld-lab-621741996708 \
  --prefix standalone/<prefix>/ \
  --query 'Versions[?IsLatest].{Key:Key,VersionId:VersionId,Size:Size}' \
  --output json > versions.json
aws s3 cp versions.json \
  s3://nteract-celld-lab-621741996708/standalone/<prefix>-snapshots/<date>-<label>/versions.json
```

One restore point covers both Durable Object storage and the celld D1 database
(`pages-next-auth`), returning both to the same moment:

- Normative D1 tables such as `page_tags` revert with it; tags set after the
  restore point are lost and cannot be rebuilt.
- Projection tables revert to that moment too, and reconciliation repairs any
  drift from the Durable Objects.
- Take a restore point before any release that changes storage. App-only
  releases do not need one: roll back by moving the fleet pointer to the
  previous release ([When a wait times out](#when-a-wait-times-out)).
- Restore points expire after 14 days when their noncurrent object versions
  expire.

To restore from a manifest:

1. Stop the service on every node of the fleet.
2. Copy each listed version back over its key (`aws s3api copy-object --copy-source '<bucket>/<key>?versionId=<id>'`).
3. Delete current keys under the prefix that the manifest does not list.
4. Move each node's `/var/lib/<service>` contents aside so no node resumes from
   newer local state.
5. Start the nodes.

## Celld binary verification and QA

The runtime must match the official celld 0.6.3 Linux x86_64 executable at
`/usr/local/bin/celld-v0.6.3`, including the SHA-256 in `CELLD_RELEASE`.
Services run private copies; deployment does not replace the shared executable.
The installer refuses a downgrade from a newer runtime or replacement of a
custom build carrying the same version. Session secrets are generated on the
host.

After publication, verify:

- Exact release/build hashes (`/health` reports `build` equal to the manifest's
  `build_receipt.build_id`) and frozen-service fingerprints.
- Anonymous denial, real OIDC sign-in, MCP/API-key operations, live peers, and
  durable receipts.
- Reconnect and restart recovery using disposable QA Pages. A process restart
  does not prove power-loss or object-store failover recovery.
- Preservation of existing documents, sessions, ACLs, and assets.

Copying a document or its assets between targets is separate from deployment;
publishing does not migrate another environment's data.

## Reload banners and compatibility

Open tabs from an earlier build show a reload banner after publication and keep
working until the person reloads. A release that raises `MIN_VIEWER_PROTOCOL`
pauses editing in tabs that read the floor until they reload; it does not stop
older viewers or API clients ([Build updates](REFERENCE.md#build-updates)). A
rollback publishes a different build id too, so open tabs see the banner again.

Any rollback build must open plain Automerge Pages; see [Rollback and Page
record storage](#rollback-and-page-record-storage).

## D1 projection and rollback rules

- **`PAGES_CATALOG_INDEX` gate.** Every profile sets `PAGES_CATALOG_INDEX=1`.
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
  (`LOCATION_SHAPE_VERSION` in `worker/location-shape.mjs`, stamped in
  `host/location/shape`).

**Rollback floor.**

- Never roll back to a build before #4853 (location shape 1: builds that stored
  Project content as a `home: true` root Page with `space/<id>.home_page_id`, or
  predate D1 schema 8). Nothing in this build reads or checks for that shape.
  The one-shot migration moved every Catalog to location shape 2 (production
  converted 2026-11-05; page10 already converted). An older location pass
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
nothing. Builds before a2c9d5dde don't know `automerge`, so a target that holds
plain Automerge Pages can't run them.

Each build receipt lists the modes its Worker opens as `record_storage`
(`shared/record-storage.mjs`); the release manifest carries the receipt. A
receipt without the list counts as opening only the Subduction modes, which
covers every build before the list existed, including a2c9d5dde and #4770.

Plain targets also require `plain_storage_formats` to include
`doc-store-v2-host-actor-prefix`, from the same shared module. This capability
covers DocStore v2 and host actor namespace admission. A missing list, even
with `automerge` in `record_storage`, is refused by every entrypoint below.
Older builds can discard incremental history or admit forged host actors.

DocStore writes manifests only at `sync/<doc>/m2`. New readers prefer `m2`
over legacy `m`; the legacy key is removed only after `m2` is durable. Old
viewer bundles sharing IndexedDB see no manifest for upgraded documents and
must resync, rather than interpreting a v2 manifest as a v1 document.

A target may hold a mode when `RECORD_STORAGE_HISTORY` in
`scripts/deployment/profiles.mjs` lists it, or a release installed on the host
was configured with that `PAGES_RECORD_STORAGE`. Page10 and Pages list
`automerge`.

A release that lacks one of those modes is refused, naming the target, the
release and the reason, by:

- `deploy.mjs prepare` and `upload`, from the local manifest;
- `deploy.mjs install`, which reads the staged manifest over SSH before
  running the stage's installer. A stage brings its own `install.mjs`, and
  one from before this check never runs it, so install an older release
  from a current checkout;
- `install.mjs` itself, before any write, which also reads the configured
  `wrangler.json` of every release under `/opt/<service>/releases`;
- the timeout message, which doesn't name a `celld deploy` rollback to such a
  release.

There is no override. A direct `celld deploy` of a release directory bypasses
every check. Page10 holds `automerge` Pages, so it can't roll back past
a2c9d5dde, and can't install a2c9d5dde or #4770 through deploy.mjs either,
because their receipts predate the list. Builds listing `automerge` but lacking
`doc-store-v2-host-actor-prefix` are also unsafe and refused. Pages is held to
the same floor.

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

`worker/project-api.mjs` is the only place the names meet. The gateway maps each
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
- A new `Project` class beside `Space` (`new_sqlite_classes` in `v4`) starts
  empty. celld keys Durable Object storage by `Class:ID`.
- Renaming only the binding (`SPACES` to `PROJECTS`, `class_name: "Space"`)
  reads the existing value back.

New Projects get `prj_` IDs; `sp_` IDs stay valid. IDs aren't key names, so a
`prj_` Project is stored under `space/prj_<uuid>` like any other.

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
intent and logs again on each cold start. After a deploy, search the target's logs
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

A **document format** is the per-document-type schema number (`pages.page` 3 /
`pages.comments` 2 on `page10` and `page12`, versus 1 / 1 on `pages2`
and `page11`), whereas a **stored form** ([below](#stored-forms-and-rollback-rules))
is the storage layout around those documents (`v1`: rich-text blocks, separate
comments document, and plain Automerge sync, versus the earlier stored forms
the format 1 targets never used).

`TARGET_DOCUMENT_FORMATS` in [profiles.mjs](scripts/deployment/profiles.mjs)
names the format of each document type that a target holds. Install and
rollback refuse a release whose build receipt does not list that format under
`document_formats`.

| Target | `pages.page` | `pages.comments` |
| --- | --- | --- |
| page10, page12 | 3 | 2 |
| pages, pages2, page11 | 1 | 1 |

A build of `main` reads `pages.page` format 3 and `pages.comments` format 2
only, so only `page10` and `page12` accept it. The controller checks out the commit it
deploys and reads this table from it, so a commit that changes page10's
formats installs on page10 with no change on the host. The same check stops a
revert to a build that reads earlier formats.

The table is the operator's statement of what a target holds, and it gates
the release only. The Page host checks each Page's own record: a record
stores its documents' formats as `documentFormats`, from creation or
registration on. Discovery reports those formats, the socket requires them,
and a record in any format the running build doesn't write is refused with
`409 document_format_unsupported` on every document route while its owner can
still list, trash, restore and permanently delete it
([REFERENCE.md](REFERENCE.md#document-formats-in-the-host-record)).

A record without the stamp, or stamped with `pages.page` 2 and
`pages.comments` 1, is refused the same way. page10 is emptied for format 3,
since format 3 moves node ids ([DIRECTION.md](DIRECTION.md#rules-for-the-work)):
its owners delete its earlier Pages through the product, and a Page that
remains is refused one by one rather than opened. No command empties a
target.

## Stored forms and rollback rules

Unlike the per-type document format numbers above, **stored form** describes
the host storage layout: every serving target holds only the `v1` stored form
(rich-text blocks, comments in their own document, `comments_doc` on every live
or trashed host record, and plain Automerge sync), replacing earlier stored
forms.

| Rule | Why |
| --- | --- |
| Don't restore a backup taken before 2026-11-05 onto a target running this build | It holds forms this build refuses with `409 stored_form_unsupported`; a live Page record without `comments_doc` fails at boot |
| Roll back only to a build that has #4884 | Earlier admission requires `body` on every comment message; this build writes none |
| Never revert #4884 on `main`; fix forward | page10 deploys `main` automatically |
| `MIN_VIEWER_PROTOCOL` is 3 | Earlier viewers write refused comment forms (`outdated_form`) and must reload |
| Subduction Pages are refused ("Unsupported Page record storage mode") | This build has no Subduction code |

Leftover records from the migrations (`host/comments-migration/*`, converted
Subduction records under `repo/`, `host/actor/`, `host/binding/`,
`host/signer`) stay until a purge deletes them. Nothing reads them. Purging a
Page whose record carries `recordStorageMigratedFrom` deletes its converted
Subduction records from the Page's own storage (`purgeConvertedRecords`). The
root-only `/etc/<service>/operator-secret` file is unused.

For a separately created v2 namespace, document its own format and rollback
floor. A reset permission alone does not establish that old data or receivers
are absent.

## Old PageRecords objects

The `PageRecords` class and `PAGE_RECORDS` binding are declared with an empty
class body (`worker/page-records.mjs`). No code calls the binding: purge
does not call a Page's `PageRecords` object, and no path reads, writes or
clears an object's storage. The operator sweep left every target empty, and
no release-package build writes a `buffered` Page.

Removing the class needs a `deleted_classes` migration. celld 0.6.3 knows
`new_sqlite_classes`, `old_tag`, `new_tag` and `steps`, not `deleted_classes`,
and refuses `renamed_classes`. Until celld accepts it, the class stays and so
does the `v2 new_sqlite_classes: ["PageRecords"]` migration tag.

## Page quotas

Each account may hold a limited number of active Pages and, separately, the
same number in Trash. The profile's `pageQuota` sets the target's default, which
the installer writes as `PAGES_DEFAULT_PAGE_QUOTA`; every profile sets 250. Without the
variable the Worker uses 250. Changing the default needs a new install.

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
| 2 | `email` equal to the account's server-verified email | `('email', 'rgbkrk@gmail.com', 1000)` |
| 3 | `domain` equal to that email's domain, lowercased | `('domain', 'anaconda.com', 500)` |
| 4 | the target default | `PAGES_DEFAULT_PAGE_QUOTA` |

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
  every 5 minutes, so changes take up to 5 minutes to apply. If D1 fails,
  accounts get the default and the Worker logs a `page-quota` failure; failed
  reads retry after 30 seconds, and a hanging schema setup is abandoned after
  30 seconds so a recovered D1 resumes applying rules without a restart.

### Changing quota rules

`scripts/quota-rules.mjs` lists, sets and deletes rules from an operator
machine. It builds the SQL locally and sends it over SSH stdin to one fixed
command on the target's host. That command runs `celld d1 execute`, which goes
through the live owner of `pages-next-auth`, under its fence and in one
transaction. The host, service, binary, bucket and database come from the
target's deployment profile.

Every command names its target. There is no default, so a command rerun from
shell history after a new target ships still writes where it said it would.
A command without `--target` exits 2 before it sends anything.

```bash
node scripts/quota-rules.mjs --target page10 check      # tables, schema version, rule count
node scripts/quota-rules.mjs --target page10 list
node scripts/quota-rules.mjs --target page10 set principal user:example:Member42 1000
node scripts/quota-rules.mjs --target page10 get    email rgbkrk@gmail.com
node scripts/quota-rules.mjs --target page10 set    email rgbkrk@gmail.com 1000 --note "design partner"
node scripts/quota-rules.mjs --target page10 set    domain anaconda.com 500
node scripts/quota-rules.mjs --target page10 set    email someone@example.com 0
node scripts/quota-rules.mjs --target pages2 delete domain anaconda.com
```

| Option | Meaning |
| --- | --- |
| `--target NAME` | Required for every command: one of the deployment profiles. Only a profile with `pageQuota` and `d1` is accepted. |
| `--ssh-host HOST` | SSH destination, the profile's host (`lab1`) by default, for example `root@lab1`. |
| `--dry-run` | Print the remote script and every SQL step, and write nothing. `delete` runs its read-only preflight to show the stored rows it would remove; every other command sends nothing. |
| `--create-only` | `set` only: refuse when the rule already exists. |
| `--note TEXT` | `set` only: a note of at most 200 characters. |

Run it with Node 22.18 or later, which loads `sharing.ts` without a build step.
The SSH user must be root or able to `sudo -n -u` the target's service user
(`nteract-page10`, `nteract-pages2`, and so on): the service's
loopback firewall resets connections from any other uid.

- **Values.** The script never accepts SQL. The kind is `principal`, `email`, or `domain`.
  Values are normalized as the Worker normalizes them
  (`worker/quota-rule-match.mjs`, shared by both), and a value no account could
  match is refused. The limit is a whole number from 0 to 10,000. Values and
  notes reach the SQL only as `CAST(X'<hex>' AS TEXT)`.
- **Limit 0** pauses Page creation for the match: the account can't create or
  restore Pages, or add sub-pages or Projects. It keeps its Pages, can read
  them, and can still move them to Trash.
- **`set` writes the whole rule.** Leaving out `--note` clears the note. The
  script reads the row back in the same transaction and prints it. It refuses a
  new rule when the table already holds 1,000, because past that the Worker
  ignores every rule.
- **Stored spellings.** The Worker normalizes stored values again, so a row
  written by hand as `Example.COM` still matches `example.com`. `get` and `list`
  print stored values quoted, and flag a row that isn't canonical or that a
  newer row for the same match shadows. `delete` removes every stored row the
  Worker reads as the named rule, however it is spelled. `set` writes the
  canonical form; an older spelling stays stored but no longer applies.
- **Guards.** Before it reads any SQL, the remote command checks that the binary
  is celld 0.6.3 and that the cell `__D1Database:c131e246…` is already in the
  target's bucket. celld creates an empty database for a `database_id` it
  hasn't seen, so a wrong id would otherwise write somewhere no Worker reads.
  Before every write, `set` and `delete` run the `check` query: both
  `pages_quota_rules` and `pages_quota_schema` must exist. Schema version 1 supports email and domain rules. Principal
  rules require version 2.
  The script never creates a table. The Worker's migration owns both, so after
  deploying a quota build, call `list_pages` once before the first rule.
- **Receipts name the target.** Every `set` and `delete` result, every
  failure and read-back message, and the dry-run header name the target and
  its prefix, for example `on page10
  (s3://nteract-celld-lab-621741996708/standalone/page10)`. Commands the
  script suggests, such as the `get` to reconcile with, carry the same
  `--target` and `--ssh-host`.
- **Five-minute cache.** Each Worker isolate reads the rule table at most once
  every five minutes. A change can take that long to apply, and different
  isolates can disagree until then. Poll `list_pages` for `quota.limit` rather
  than expecting it at once.

For anything other than quota rules, use `scripts/d1.mjs` ([Querying
D1](#querying-d1)).

#### After a failed write

An error doesn't prove that nothing was written. In qualification, a write
that returned an error during an owner restart had committed. After any failed
`set` or `delete`, the script reads the rule back once and never re-sends on
its own.

- **Requested state observed.** The read-back shows exactly the change asked
  for: for `set`, the row carrying this run's `updated_at`; for `delete`, no
  stored row for the rule. The script says the write landed and exits 0.
- **Requested state not observed.** The script prints the current state and
  exits 1. That state doesn't show the write failed. The write may have
  committed, lost its response, and been replaced by a newer change before the
  read-back; running it again would overwrite that change. Reconcile first:
  find out who else changed the rule, and decide from the current state. The
  message names the target and prints the exact `get` to run, with its
  `--target`.
- **Read-back failed.** The state is unknown. Run the printed
  `node scripts/quota-rules.mjs --target <target> get …` and reconcile before
  running anything again.

A `delete` also reports "requested state not observed" without any error when
a row changed between its preflight read and its write. Each row is deleted
only if its `updated_at` still matches the preflight, so the changed row
survives and is shown.

A listing that finds a Catalog's stored Page counts wrong rewrites them and logs
one line without the account:

```json
{"service":"nteract-pages-native","event":"catalog.count_repaired","active":3,"trash":0,"timestamp":"…"}
```

Expect it after a rollback build has written Catalog entries. Without a rollback,
it points at a write path that skips the counts.

## Querying D1

The lab targets are test deployments for the team, so operators can read and
write their D1 database by hand. `scripts/d1.mjs` sends SQL to the same fixed
remote command `quota-rules.mjs` uses: it checks the celld version, refuses to
run unless the database's cell already exists (celld creates an empty database
for an id it hasn't seen), and runs `celld d1 execute` as the service user,
through the database's live owner, in one transaction.

```bash
node scripts/d1.mjs --target page10 "SELECT name FROM sqlite_master WHERE type = 'table'"
node scripts/d1.mjs --target page10 "SELECT owner, state, COUNT(*) AS n FROM pages_catalog_pages GROUP BY owner, state"
node scripts/d1.mjs --target page10 --file query.sql
echo "SELECT 1" | node scripts/d1.mjs --target page10 -
```

`--target` is required, as for quota rules. Rows print one JSON object per line
on stdout; the database, target and storage prefix print on stderr.

- **The `pages_catalog_*` tables are projections.** The Page host and each
  account's Catalog Durable Object are the source of truth; the Worker writes
  those rows from them, so an edit to a row can be overwritten. Change Pages
  through the Worker. See [Where state lives](#where-state-lives).
- **`page_tags` is not a projection.** It is the only copy of every Page's tags.
  A row you edit, or delete, stays that way, and nothing regenerates it. Change
  tags with `PUT` and `DELETE /api/pages/<page_id>/tags/<tag>`. Take a [restore point](#restore-points) before
  any hand edit.
- **Auth lives here too.** `pages-next-auth` holds the OIDC sessions and OAuth
  grants, codes and tokens beside the catalog projection, tags, quota and
  invitation tables. Those are normative like tags. Deleting rows there signs
  people out or revokes agents.
- **A failed write may have committed.** celld can report an error for a write
  that landed, as in [After a failed write](#after-a-failed-write). Read the
  row back before running it again.

The production Cloudflare deployment will not allow this; these steps are for
the celld lab targets.

## Tunnel and DNS provisioning

This is first-publication setup for a new target, not a step to repeat for each
release. `deploy.mjs provision` runs between `install` and `publish`. It calls
the tunnel helper, then the DNS helper with the tunnel UUID the first step
reports. It inspects by default; `--apply` creates only what is absent and never
adopts, updates or deletes. Both steps are idempotent, so a rerun after a
partial failure picks up where the last one stopped.

```sh
CLOUDFLARE_API_TOKEN=... node scripts/deploy.mjs --target page10 provision
CLOUDFLARE_API_TOKEN=... node scripts/deploy.mjs --target page10 provision --apply
```

Inspection prints the tunnel and DNS state. Before the tunnel exists there is no
UUID to check DNS against, so `dns` is `null`. With `--apply` it prints the new
tunnel UUID and CNAME, never the tunnel secret or the token. The two helpers it
calls still run on their own:

```sh
node scripts/deployment/tunnel.mjs --target page10 [--apply]
node scripts/deployment/dns.mjs --target page10 TUNNEL_UUID [--apply]
```

`provision` reads `CLOUDFLARE_API_TOKEN` from the environment only and never
writes it. It is an account token for `1cfb529b94b3d6cde3aaf49d1d6ed5e6` with
Cloudflare Tunnel edit and DNS edit on `runtimed.run`. Set it for the one command;
never write it to a file. An operator can read it from a password manager. A
1Password service account lets provisioning run without a person at the
keyboard: with `OP_SERVICE_ACCOUNT_TOKEN` set in the runner's environment,
`op read` fetches the token for the one command. The runner still needs lab1
SSH and sudo, because the tunnel step writes its files on the host.

```sh
CLOUDFLARE_API_TOKEN="$(op read 'op://<vault>/<item>/<field>')" \
  node scripts/deploy.mjs --target page10 provision --apply
```

The tunnel step creates a locally managed tunnel named after the service
(`nteract-page10`). Cloudflare returns a tunnel secret only when it is set, so the
same run writes it over SSH to root-owned mode 0600 `/etc/nteract-page10/tunnel.json`
and writes the nonsecret receipt `/etc/nteract-page10/tunnel-provisioning.json`.
Both writes require the directory that installation created and refuse to
replace an existing file. The command prints the tunnel UUID, never the secret.
A tunnel that exists without credentials on the host must be deleted in
Cloudflare before retrying. The receipt has this form:

```json
{
  "schema": 1,
  "account_id": "1cfb529b94b3d6cde3aaf49d1d6ed5e6",
  "tunnel_id": "TUNNEL_UUID",
  "name": "nteract-page10",
  "config_src": "local"
}
```

Publication rejects reused tunnel IDs, absent credentials, and conflicting
configuration. It installs only the target's connector and verifies frozen
service/connector configuration and PIDs. Do not use `cloudflared service
install`, which targets the shared connector.

The DNS step creates only an absent owned CNAME; conflicts are rejected.
On a target's hostname, public ingress admits every path except a short refused
list, `refusedPaths` in [routes.mjs](scripts/deployment/routes.mjs), then ends
in a catch-all 404:

| Refused | Why |
| --- | --- |
| `/internal/` and everything under it | Durable Object host routes. The Worker and its Durable Objects call one another on these paths only; no request from outside may name one. |
| `/dev/oidc` and everything under it | The loopback test issuer, which signs in whoever asks. The gateway mounts it only on a localhost hostname with `NOTEBOOK_CLOUD_LOCAL_OIDC` set. |
| `/.well-known/celld/` and everything under it | celld's public listener answers `/.well-known/celld/health` itself, before the Worker. |
| Any path with a `.` or `..` segment | The Worker's URL parser resolves dot segments, so `/x/../internal/create` would reach it as `/internal/create`. `/.well-known/...` has no such segment and is admitted. |

The Worker's gateway is the guard for these paths as well; the tunnel rule is
a second one. A refused path gets the edge's own 404: empty, with no content type, which the
Worker never sees. Every other path reaches the Worker, and its gateway
(`worker/index.mjs`) is the guard: it answers the routes it serves, serves the
app shell and its files, and answers its own JSON 404 for any other `/api/`
path and for every `/internal/` path. A new gateway route or a new hashed
asset needs no tunnel change. celld's public listener (`--listen`) hands every
path but `/.well-known/celld/health` to the Worker; its operator routes,
`/state` among them, are only on `--internal-listen`, which no tunnel reaches.

`cloudflared tunnel ingress rule` (cloudflared 2026.9.3) against a generated
config refuses the paths above in plain, percent-encoded (`%2e%2e`, `%2F`,
`%69`) and dot-segment forms, and admits `/internal`, `/dev/oidcX` and
`/.well-known/oauth-authorization-server`. Before it starts a connector, the
publisher asks the host's own cloudflared the same about each refused path,
four dot-segment forms and an admitted path of each kind, and stops if one is
wrong.

A target with an output hostname keeps an allowlist there: `/health`,
`/frame/v2/`, `catalog.json` and the catalog's hashed files, then a 404.

Each target serves this route set on its own hostname and listener. Each
publisher migrates only from an installation whose config it generates for its
own target, and refuses another target's installation receipts.

The ingress is built from `ROUTE_REGISTRY` in
[routes.mjs](scripts/deployment/routes.mjs): named route groups enabled by the
target's profile.

- **Strippable vs. settled groups.** Every group is strippable unless marked
  `settled`. Mark a group `settled` once every live installation has it; the
  publisher refuses more than 2^16 combinations.
- **Recognizing existing receipts.** When the installed receipt differs from
  this release's sealed receipt, the publisher generates configs for every
  combination of the target's strippable groups (present or absent). It accepts
  `tunnel-installation.json` only if every config hash matches one of those,
  every unit hash matches the legacy unit or slot units, and the receipt
  re-serializes byte for byte. A hand-edited config or receipt is refused.
- **Safe migration and rollback.** Publication migrates directly from the
  recognized config on disk to the new config, and rolls back to those exact
  bytes if startup fails. When changing a group's path string, add the old
  string to the group's `earlier` list so previously sealed configs still match.
- **`admitAll` transition.** The `admitAll` group switches a target's hostname
  from the older allowlist groups (including strippable `libraryCatalogPaths`,
  `/catalog/<revision>/<file>`) to admitting every non-refused path.
  Publication recognizes older allowlist installations, hands off via connector
  slots with byte-identical units, and restores the exact allowlist on failure.
  Once every live installation seals `admitAll`, mark it `settled` and delete
  the allowlist groups.

`build-receipt.json` maps each content-hashed viewer chunk
(`/chunks/<hash>.js`) to the sha256 of its bytes in `viewer_chunks`. `prepare`
stages exactly those chunks, checks each one's bytes against its digest first,
and refuses a changed chunk or a `public/chunks` directory that holds any other
file.

The shell's own files are hashed the same way: `app-<hash>.js`,
`app-<hash>.css`, `theme-<hash>.js`, `mermaid-<hash>.js`,
`automerge-<hash>.wasm`, `subduction-<hash>.wasm` and `sift-<hash>.wasm`.
`viewer_assets` in the receipt maps each to its sha256, and the name's hash
must be the first 40 bits of that digest. `prepare` stages exactly those seven
files, checks their bytes first, and refuses any other file of that shape in
`public`.

Every build carries the view library catalog under `public/catalog/<revision>/`:
one ES module per library and its split chunks, Sift's WASM, and
`manifest.json`, where `<revision>` is the sha256 of `manifest.json`.

- **Staging verification.** `library_catalog` in `build-receipt.json` names the
  revision and maps each file to its sha256. `prepare` stages only those files
  and refuses a manifest whose sha256 disagrees with the revision, mismatched
  file digests, or extra files/revisions under `public/catalog`.
- **Runtime serving.** The Pages Worker serves these files directly with CORS
  and immutable caching (so `_headers` omits them), and the tunnel admits them
  like any other path on the Pages hostname. The build embeds the revision in
  both the Worker and viewer bundle regardless of `PAGES_OUTPUT_FRAME_URL`. A
  view saved against an unserved catalog revision falls back to the current
  revision without needing re-save.

The Worker also archives each used revision in the asset bucket (`PAGES_ASSETS`)
under `catalog/<revision>/<file>` so views pinned to an older revision keep
their exact libraries ([worker/library-archive.mjs](worker/library-archive.mjs)):

- **Lazy, atomic copy.** No deploy step is needed. The first request for a
  build's own `manifest.json` copies the revision from build assets into
  `PAGES_ASSETS` after sending the response, verifying each file's sha256
  against the manifest and the manifest's against the revision, and writing
  `manifest.json` last. An interrupted copy leaves no manifest, so readers see
  the revision as absent and the next attempt re-uploads the same bytes.
- **Retry and deadline.** Each isolate checks the bucket once per revision.
  After a failed check or copy it backs off from 1 minute (doubling up to 1
  hour) and logs `library_catalog.archive_failed` with the revision and reason.
  Work still running after 2 minutes fails with reason `deadline` so dropped
  runtime tasks never wedge the revision.
- **Subrequests and fallback.** Archiving makes one bucket `head`, reads each
  catalog file from assets once, and puts it once (34 subrequests for the
  16-file catalog). A host without the bucket binding serves its build's
  catalog alone.

A revision costs about 11 MB of bucket storage, most of it Sift's WASM.
Nothing deletes archived revisions; the retention rule is undecided. Page
deletion removes only `pages/<pageId>/` keys and never touches `catalog/`.

The receipt's `files` maps every file the release carries, except
`build-receipt.json` itself, to its sha256: `index.js`, both WASM modules,
`wrangler.json`, `public/index.html`, `public/connect.js`, `public/_headers`,
the hashed chunks and shell assets above, and the library catalog's files. Staging refuses a receipt whose
`files` lists anything else or leaves one out, and a file whose bytes changed
since the build. The gate workflow's `release` job builds from a clean
checkout, stages the bundle this way, and uploads it as the `pages-release`
artifact.

The REST routes take a tag as one percent-encoded segment (`:` and `/` are
sent as `%3A` and `%2F`). The tunnel admits the path encoded or decoded, like
any other path, and the Worker takes one raw segment and refuses a second.

The OIDC client must allow `https://<hostname>/oidc` as a redirect URI before
sign-in works on a new target. For example, add
`https://page10.runtimed.run/oidc` to client
`1a90d36b-5b97-4ebb-a1bc-f3de7ddb70e0`. That change is made in the identity
provider; no helper here does it.

### Gateway routes and the allowlist

[tunnel-routes.test.mjs](scripts/tunnel-routes.test.mjs) checks that every
live target admits, on its Pages hostname, a request for every route the
gateway in `worker/index.mjs` answers, every viewer route and shell file it
serves from `ASSETS`, and every file in the last build's `dist/public` (or,
without a build, the names the build gives its files), and that it refuses
`refusedPaths`. It reads `worker/*.mjs` for the paths the Worker and its
Durable Objects call one another on and dispatch on, and fails if a host-only
route is outside `/internal/`. It sends every `/internal/` path through the
gateway as both deployment shapes deliver it, standalone celld behind
cloudflared and Cloudflare Workers, and checks that the gateway answers its
JSON 404 without calling a Durable Object. It also checks that the output
hostname keeps its allowlist byte for byte.

After a publish, check through the edge that the Worker answers its routes. Without a session, each answers JSON:

```sh
id=08c583e5-d29e-4f1e-b06b-333965254e94
for path in /p/$id/meta.json /api/pages/$id/card-image /api/projects/prj_$id/assets; do
  curl -s -o /dev/null -w "$path %{http_code} %{content_type}\n" "https://page10.runtimed.run$path"
done   # 401 application/json each; an empty 404 is the edge refusing the path
```

### HTTPS and HSTS

Every public target is HTTPS-only. The hop from cloudflared to the celld
listener is plain HTTP, so the Worker sees `http:` in every request URL. It
reads the visitor's scheme from `CF-Visitor`, which the Cloudflare edge adds to
each proxied request and cloudflared passes through to celld and the Worker
([transport-security.mjs](worker/transport-security.mjs)):

| `CF-Visitor` scheme | Answer |
| --- | --- |
| `http` | `308` to `https:` on the `NOTEBOOK_CLOUD_PUBLIC_ORIGIN` host (the request's host when unset), path and query kept, before any routing. This covers every method and path, `/health`, `/api/*` and `/mcp` included. A WebSocket upgrade gets the same `308` and no socket. |
| `https` | Served, with `Strict-Transport-Security: max-age=31536000` |
| absent or malformed | Served as-is, without HSTS |

No route is exempt. The deploy helpers poll `/health` and `/state` on the
local listener, which carries no Cloudflare headers, and outside probes use
`https://`. The same goes for operator calls on the host such as
`curl -H 'Host: page10.runtimed.run' http://127.0.0.1:9480/...`, and for
`pnpm run dev` on localhost. `X-Forwarded-Proto` is not read: the gateway treats
it as untrusted client input.

HSTS has no `includeSubDomains` or `preload`. Other `runtimed.run` hosts are not
Pages', so this host does not pin them. The header is set per request, not in
`public/_headers`, because it depends on the visitor's scheme.

After an install or publish, check both answers through the edge:

```sh
curl -sI https://<host>/health | grep -i strict-transport-security   # must print the header
curl -sI http://<host>/health | grep -iE '^HTTP|^location'           # 308, location: https://<host>/health
```

If the HTTPS response has no `strict-transport-security`, the Worker did not
see `CF-Visitor` (for example, celld dropped it), so plain HTTP is not being
redirected either. With Always Use HTTPS on, the second check shows
Cloudflare's own redirect instead.

Cloudflare's **Always Use HTTPS** zone setting redirects at the edge before a
request reaches the tunnel. It complements the Worker redirect. It is a zone
setting an operator changes in the Cloudflare dashboard; no helper here sets it.

### Connector handoff

Page10 and Pages2 run their tunnel on two connector units, slots `a` and `b`
(`cloudflared-page10-a.service`, `cloudflared-page10-b.service`, and the same
with `pages2` for Pages2). One is live. Cloudflare balances a tunnel's
traffic across every connector it holds, so two connectors can serve at once.

cloudflared reads its ingress only at startup. Restarting a lone connector to
load new routes leaves the edge with no origin: on SIGTERM cloudflared
unregisters every edge connection at once, then waits out its grace period
(30 s by default) before it exits, and systemd starts the new process only
after that. The edge answers 530 the whole time (#4791). So publication never
stops the last connector. When the routes on disk differ from the ones the
live slot started with, it:

1. Renames the validated config into place. The live slot keeps its old routes
   in memory.
2. Starts the idle slot. Each slot is `Type=notify`, and cloudflared reports
   ready once its first edge connection registers.
3. Polls the slot's metrics listener, `http://<metrics>/ready`, until it
   answers 200 with all four of cloudflared's default edge connections
   (30 tries, 1 s apart). If the tries run out with two or three, the slot
   counts as ready: one lost connection still leaves an origin, and one
   degraded edge location shouldn't block a deploy. Fewer than two fails the
   handoff.
4. Enables the slot, then keeps both connectors up for 5 s.
5. Checks once more that the new slot runs and holds at least two
   connections, then stops and disables the old unit. Slots run with
   `--grace-period 10s`, so a stop finishes requests in flight within 10 s.

`/etc/<service>/tunnel-connector.json` records which unit is live and which
step is in flight (`starting`, `stopping`, `reverting`). The record is written
before each step, so a retry resumes that step and never repeats a reported one.
A resumed step checks the units first. If the new slot died before the old
unit stopped, it starts again while the old one serves. If the old unit died,
a running new slot is used as it is rather than restarted, since it is then
the only connector.
[connector-slots.mjs](scripts/deployment/connector-slots.mjs) holds the
transitions, and its tests cover every state and event.

If the new slot never becomes ready, publication stops it, restores the old
config and installation receipt, and exits with the error. The old connector
never stopped, so nothing restarts; if it died meanwhile, publication starts it
again after the old config is back. While both connectors run, a request can
reach either one: for those few seconds a new route can still answer 404 from
the old connector's catch-all.

Releases before slots ran one unit per target, `cloudflared-page10.service` and
`cloudflared-pages2.service`. The first publication from this release takes
that unit as live and hands off to slot `a` the same way, with or without a
route change. The old unit's file stays in `/etc/systemd/system`, stopped and
disabled. A record that is missing while a slot runs, a record that doesn't
parse, or a slot unit file with other bytes stops publication before it writes
anything; inspect both slots with `systemctl status` before fixing it by hand. Publishing a release from before
slots onto a migrated target is refused, because it doesn't know the slot
receipt; app rollback with `install` never publishes.

To check a route-changing publish, probe health once a second from outside the
host while `publish` runs, and confirm every sample is 200:

```sh
while :; do
  printf '%s %s\n' "$(date -u +%T)" \
    "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 https://page10.runtimed.run/health)"
  sleep 1
done
```

The publish result names the live unit (`service`, `connectorSlot`) and says
whether a handoff ran (`connectorHandoff`). On the host,
`journalctl -u cloudflared-page10-a.service -u cloudflared-page10-b.service`
shows the new slot registering its connections before the old one logs
`Initiating graceful shutdown`.

## Identity provider

The standard Pages deployment uses Anaconda. Other deployments can use one of these sign-in methods:

- A pre-registered OIDC client can use [server OIDC sign-in](#server-oidc-sign-in).
- `PAGES_AUTHSU_URL` enables [authsu passkey sign-in](#authsu-passkey-sign-in).
- `PAGES_KILO_APP_URL` enables [Kilo redirect sign-in](worker/kilo-handoff.mjs).
- `PAGES_TAILSCALE_LOGINS` enables [Tailscale sign-in](#tailscale-sign-in) on a tailnet.

The [provider registry](worker/custom-providers.mjs) connects these sign-ins
to the gateway. The [identity profile](identity-provider.mjs) describes the
credentials and sharing capabilities available to people and agents.

With any provider, each isolate remembers a browser session it read from
D1 for at most 10 seconds, and never past the session's expiry
([session-memo.mjs](worker/session-memo.mjs)). Signing out forgets it in the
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
   as its redirect URI and `none` for token endpoint authentication. Operators
   with an older tunnel allowlist must publish the current tunnel routes or
   admit `/oauth/client.json` before enabling authsu.
4. Visit `https://pages.example.org/api/auth/login`. Sign in with a passkey
   on the issuer's UI and confirm the browser returns to Pages and opens the
   library. To connect an agent, open `/connect` on the Pages site, approve
   the client's OAuth request in the browser and call `list_pages`. For clients
   with a public metadata document, configure [outbound HTTPS](#outbound-requests).

The optional Pages variable `PAGES_SIGNED_OUT_HOME=sign-in` sends a browser
navigation to the bare home URL straight to sign-in, then to `/pages`.
An existing session goes directly to `/pages`. Leave it unset for the default
home screen. A direct Page or Project link keeps its own sign-in destination.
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

### Kilo sign-in

A Kilo deployment needs two more settings, and refuses to sign anyone in
without them:

- `PAGES_KILO_AUDIENCE`, a plain variable: the name Kilo holds this deployment
  under, such as `pages-dev`. Pages sends it in place of its own address, and
  Kilo sends the browser back to the address it holds for that name.
- `PAGES_KILO_EXCHANGE_SECRET`, a Worker secret of 32 characters or more: what
  Kilo checks when Pages trades a sign-in code or an agent token.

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
  Pages refuses any exchange answer over 16 KiB before reading a field, so an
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
is at most 4,096 characters, and its claims are `version`, `kiloUserId`, `env`,
`aud` (the deployment's audience), `iat`, `exp`,
`tokenPurpose: "delegated-workload"` and `credentialExchange: false`.

A deployment needs nothing new: the same three `PAGES_KILO_*` settings. Pages
treats a bearer as a Kilo token when it is a three-part JWT whose unverified
`aud` is `PAGES_KILO_AUDIENCE` and whose `tokenPurpose` is
`delegated-workload` ([worker/kilo-token.mjs](worker/kilo-token.mjs)). Those
claims only choose the check; they never become identity. Pages trades the
token at Kilo's exchange, the same call the browser sign-in makes:

```http
POST <PAGES_KILO_APP_URL>/api/pages-auth/exchange
Authorization: Bearer <PAGES_KILO_EXCHANGE_SECRET>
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
([worker/kilo-token-lease.mjs](worker/kilo-token-lease.mjs)):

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
sign-in ([worker/kilo-exchange.mjs](worker/kilo-exchange.mjs)).

Every successful exchange writes the principal's membership record to D1
(`pages_organization_memberships`, migrated through
`pages_organization_schema`,
[worker/organization-memberships.mjs](worker/organization-memberships.mjs)):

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
([worker/organization-directory.mjs](worker/organization-directory.mjs),
[worker/kilo-directory.mjs](worker/kilo-directory.mjs)):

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
  [worker/project-opened.mjs](worker/project-opened.mjs)), separate from member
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
they name ([worker/tailscale-signin.mjs](worker/tailscale-signin.mjs)). There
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
   [identity-provider.mjs](identity-provider.mjs). Adding one is a code change
   with its own review. Anaconda's list holds `anaconda.com`; Kilo's is empty,
   so a Kilo deployment has no company sharing whatever it sets.
2. `PAGES_COMPANY_VIEW_DOMAINS`, a plain variable: the comma-separated domains
   this deployment turns on, such as `anaconda.com`. A profile sets it with
   `companyViewDomains`. Spaces around an entry are ignored.

Every value, in the setting and in the reviewed lists, must be a lower-case
ASCII hostname of two or more labels and at most 253 characters, each label 1
to 63 letters, digits or inner hyphens (punycode `xn--` labels qualify). The
check refuses upper case, a wildcard (`*.example.com`), a trailing dot,
whitespace inside a value, a single label, a port or path, and an IP address
(a final label that is all digits or `0x` hex). A value that fails the check,
or that the reviewed list doesn't name, turns company sharing off for the
whole deployment: Pages offers no domain and grants nothing through a stored
one until the setting is fixed. A bad reviewed entry fails when
`identity-provider.mjs` loads, so it fails the tests, not a deployment
([worker/domain-access.mjs](worker/domain-access.mjs) `companyViewDomains`).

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

`cloudflare-stage.mjs` generates these together, including for existing
profiles that have neither setting. A profile cannot override them. The
release archive carries the same pair in `wrangler.json` and its manifest.
When updating the release pin for **pages-dev**, mirror both in
`Kilo-Org/cloud/services/pages/wrangler.jsonc` in that same PR. Its predeploy
build compares structural fields and variables before deploying, so an old
config refuses the new package at build time while the previous Worker keeps
serving. Copy the complete `compatibility_flags` array from the package;
do not keep `global_fetch_private_origin` alongside it. No host marker,
firewall rollout, new secret or client-by-client opt-in is needed.

The variable records the package's runtime contract; it does not itself make
fetch safe. Keep the flag and variable together when deploying by another
path. The flag affects all global fetches, including identity-provider calls;
private services need explicit bindings instead of implicit origin routing.
D1, R2 and Durable Object bindings keep their existing paths. Package
configuration alone does not qualify a live deployment: after updating the
pages-dev pin, check a fresh metadata-client authorization through sign-in and
consent.

### Native celld and other runtimes

The native installer does not implement Cloudflare's routing flag and does
not configure metadata egress. New metadata-based authorizations return 503
unless the operator has established equivalent public-only HTTPS fetching
and set `PAGES_OAUTH_METADATA_EGRESS=public-https`. The boundary must cover the
actual connection after DNS resolution, including changed answers, private
IPv4/IPv6 destinations, proxies and destination translation. Setting the
variable without that boundary is unsafe. There is no unrestricted fallback
or exception for a familiar product name.

On unqualified native deployments (including disposable page10), new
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

Service units enable `CELLD_OTEL=1` and `CELLD_OTEL_RETENTION=30d` with celld's
five-minute/5 MiB batching defaults. Every profile also sets
`OTEL_TRACES_SAMPLER=always_on`. Requests reach it with a `traceparent` whose
sampled flag is clear. For a request with an unsampled parent, celld's default
`parentbased_always_on` sampler records nothing, including the Worker's
`console` lines.

Spans record outbound fetch URLs in full. `create_page_asset_upload` with
`file` fetches the caller's download URL, which can carry a short-lived signature in its query.
Telemetry lives under the fleet bucket's `telemetry/` prefix, so it has the same
readers as the Page documents and storage beside it. Restrict bucket read access
accordingly; retention is 30 days. Verify actual Parquet delivery under
`<fleet-prefix>/telemetry/{traces,logs}`; configuration alone is not evidence of
delivery. Retention collects dated partitions, not an exact rolling-hour cutoff.
Usage events are `pages.usage.v1` JSON log lines from
[worker/usage.mjs](worker/usage.mjs), with principal, surface, driver, agent,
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
[worker/auth-events.mjs](worker/auth-events.mjs), on the same channel and with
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
| `oauth.consent_granted`, `oauth.consent_denied` | A person chose Allow access or Cancel. | `client_id`, `scope` |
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
[worker/plain-sync-log.mjs](worker/plain-sync-log.mjs), with the Page id but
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
(`GET /api/pages/<page_id>/card-image[/<file>]`) carry a `Server-Timing`
header with each phase's duration in milliseconds, for a caller that
authenticated. The browser shows it in the Network panel and in
`PerformanceResourceTiming.serverTiming`. Metrics named `cat_*` were measured
inside the account's Catalog and returned to the gateway in an internal header
the gateway removes. A phase that ran more than once has `desc="n=<runs>"`, its
busy wall time as `dur`, and its slowest run as `<name>_max`. The header carries
fixed metric names, durations and counts only: no ID, principal, title, path,
hash or error text. It is never sent on `/mcp`, public routes or a refusal
before authentication, and no `Timing-Allow-Origin` is sent.
[worker/server-timing.mjs](worker/server-timing.mjs) defines the recorder and
explains why a phase of pure CPU work reads as zero on Workers.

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
install on lab1, the `wrangler secret put` on Cloudflare. It does not count
from the rotation. It is the longest a value signed with an older key stays in
use:

- **30 days** on targets with OAuth (every current Pages target).
  OAuth grants keep a snapshot of the session's email proof for the grant's
  lifetime (`OAUTH_REFRESH_SECONDS`, `shared/oauth-grant.mjs`). Page quota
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

### On lab1

`/etc/<service>/session-keys.json` (root, `0600`) holds the keyring. Without
it, the installer reads `session-secret` and writes it as the single secret, as
before. With it, the installer writes only the keyring variable and never reads
`session-secret`. A malformed keyring, or neither file, stops the installation
before it writes anything.

From `apps/pages`, with a prepared stage of the running release on the host. The
stage must come from a build with the keyring (its manifest lists
`session-keys.mjs`).

```sh
node scripts/deploy.mjs --target page10 rotate-key                      # plan
node scripts/deploy.mjs --target page10 rotate-key --apply --from k1
node scripts/deploy.mjs --target page10 install REMOTE_STAGE --apply
# 30 days after that install (7 without OAuth)
node scripts/deploy.mjs --target page10 retire-key                      # plan
node scripts/deploy.mjs --target page10 retire-key --apply --from k2
node scripts/deploy.mjs --target page10 install REMOTE_STAGE --apply
```

`rotate-key` and `retire-key` stream
[session-keys.mjs](scripts/deployment/session-keys.mjs) from this checkout to the
host and run it as root under the deployment lock. Plans and receipts list kids
and times, never secrets. `--from` names the active kid the plan showed: a
retried `--apply` after an uncertain result finds a different active kid and
refuses, rather than adding a second key. Neither command touches the Worker.
The keyring reaches it on the next install.

**Rotate.** The first rotation seeds `k1` from `session-secret`, then moves
that file to `session-secret.k1` before it writes the keyring. Rotation
generates the new secret on the host. A secret with surrounding whitespace is
refused rather than seeded, because the Worker would read different bytes. An
interrupted rotation resumes from `session-secret.k1`. Moving the file aside
makes an installer from before the keyring fail early. It reads
`session-secret` before it writes any release file, so it can't deploy `k1`
alone and sign out everyone who signed in under the new key.

**Install.** The installer records in `/etc/<service>/session-keys-active.json`
when every node began serving the keyring's active key, and which deployment
that was. The record carries forward only while each install replaces the
deployment it names with the same active key. A new active key, a rollback, a
failed install or an install without the keyring in between restarts the
clock. Each keyring install also rewrites the session variables in every older
`/opt/<service>/releases/*/wrangler.json` to the current keyring and leaves
their other variables as installed. A `celld deploy` rollback to one of them
then signs with the current keys. A retired key can't come back with it, and
retired secrets leave the host's disk at the next install. Earlier deployments
in the bucket keep the variables they were deployed with.

**Retire.** `retire-key` refuses until the installer's record names the
keyring's active key, and the local node's `/state` reports the deployment that
record names. It then waits the overlap from the record's time. `--kid`
retires one key. `--force` skips the wait and the record check, and signs out
whatever the retired keys still protect. Retiring `k1` deletes
`session-secret.k1`. A retried retire reports `nothing_to_do`.

**Rollback.** A timeout's rollback advice refuses a release from before the
keyring, because it reads only `session-secret`, which rotation moved aside.
`deploy.mjs install` of such a stage fails for the same reason. A direct
`celld deploy` of such a release directory bypasses both. After a keyring
install that directory carries only the keyring, which that build doesn't
read, so it runs with no session key: it refuses every sign-in and reads no
session rather than signing with a stale key. Even with `session-secret` restored, a build from before the
keyring can't open `kid.iv.ct` seals: its refresh path fails with `503` for
those sessions until they sign in again.

### On Cloudflare

Store the keyring as a Worker secret. Workers secrets are write-only, so keep
the current keyring in the team secret store and edit a local copy with the
same helper:

```sh
node scripts/deployment/session-keys.mjs rotate --file KEYRING.json --secret-file SECRET   # plan
node scripts/deployment/session-keys.mjs rotate --file KEYRING.json --apply --from k1
wrangler secret put NOTEBOOK_CLOUD_APP_SESSION_KEYS --config WRANGLER_JSON < KEYRING.json
```

- **First rotation:** pass `--secret-file` to seed `k1` from the current single
  secret. Once the keyring secret is active, remove the single secret with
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
  pre-keyring version reads only the single secret). `prepare` refuses either
  variable in a build's committed vars.

## Cloudflare Workers package

[cloudflare-stage.mjs](scripts/cloudflare-stage.mjs) packages a build for one
Cloudflare Workers deployment. It is a tested packaging path, **not a qualified
deployment**: no Workers deployment has run this release with people on it.

The Worker's classes, migrations, cron triggers and asset handling come from
[worker-shape.mjs](scripts/worker-shape.mjs), which the celld build also uses.
Everything a deployment decides comes from a profile, a JSON file kept outside
the repository:

```json
{
  "name": "pages-example",
  "account_id": "0123456789abcdef0123456789abcdef",
  "workers_dev": true,
  "d1": {
    "auth": { "database_name": "pages-example-auth", "database_id": "D1_UUID" },
    "usage": { "database_name": "pages-example-usage", "database_id": "D1_UUID" }
  },
  "r2_bucket": "pages-example-assets",
  "vars": {
    "NOTEBOOK_CLOUD_PUBLIC_ORIGIN": "https://pages-example.example.workers.dev"
  }
}
```

`account_id` is optional; without it Wrangler uses `CLOUDFLARE_ACCOUNT_ID` or
asks. `vars` holds the deployment's plain variables: the public origin
(required, an `https` origin), the identity provider's settings and any
`PAGES_*` setting such as `PAGES_CATALOG_INDEX`. The helper refuses a profile
with an unknown field, a D1 id that is not a UUID, or a variable that is a
secret or a test switch.

A deployment served from its own hostname names it, with the zone that holds
it, and turns `workers_dev` off:

```json
{
  "workers_dev": false,
  "custom_domain": { "hostname": "pages.example.com", "zone_name": "example.com" },
  "vars": { "NOTEBOOK_CLOUD_PUBLIC_ORIGIN": "https://pages.example.com" }
}
```

The package then carries one route, `{ pattern, zone_name, custom_domain:
true }`, and `wrangler deploy` attaches the domain and creates its DNS record.
The zone must be in the same Cloudflare account as the Worker. The helper
refuses a custom domain that is not the public origin, and one beside
`workers_dev: true`: the Worker checks requests against one origin, so a
second address would serve pages a browser cannot use. Name the zone here and
do not use `wrangler deploy --domain`, which cannot name it: the API then
answers "Can't infer zone from route" for a zone it would find by name.
Without `custom_domain` the package sets no route.

Create the two D1 databases and the R2 bucket first, then put their names and
ids in the profile. From `apps/pages`, with clean committed source and a
matching Pages build:

```sh
node scripts/cloudflare-stage.mjs /tmp/pages-cloudflare-release PROFILE.json
node_modules/.bin/wrangler deploy --config /tmp/pages-cloudflare-release/wrangler.json --dry-run
```

Use a new destination directory each time. The session keyring goes in with
`wrangler secret put` ([On Cloudflare](#on-cloudflare)), never in the profile. A
Worker with people on it also needs the memory, recovery and overload behaviour
qualified on Workers; the limits in this release are sized for the celld hosts.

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
profile-bound and absent from the package: `name`, `account_id`, `workers_dev`,
`routes`, `d1_databases`, `r2_buckets`, and every other variable. A change to
`worker-shape.mjs` or `structuralConfig()` changes what an operator must
mirror in their own file.

The archive also carries the [output Worker](#interactive-output-host), so
one pin and one digest cover the Pages Worker and the frame shell it embeds.
`output/` holds exactly two files:

| File | Contents |
| --- | --- |
| `output/worker.js` | One ES module with no imports, the frame bootstrap document inlined. `pnpm run build` bundles it from `output/worker.mjs` |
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
deployment's profile names:

```sh
node_modules/.bin/wrangler r2 object put <bucket>/brand/social-card-<v>.png \
  --file card.png --content-type image/png --remote
```

Add `"PAGES_SOCIAL_CARD": "brand/social-card-<v>.png"` to the profile's
`vars` (or the deployment's own Wrangler file), and deploy. The variable
belongs to the deployment: it is not one of the package's `structural_vars`,
so a release package needs no change to carry it.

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
  --source https://page10.runtimed.run \
  --project prj_797f9475-6855-4ce5-8203-9f66cfc417c1 \
  --out guide.bundle.json
```

The bundle is JSON for review before import:

```json
{
  "format": "nteract-pages-project-bundle",
  "version": 5,
  "bundle_id": "<uuid>",
  "source": { "origin": "https://page10.runtimed.run", "project_id": "prj_…", "document_id": "…" },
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
  separately. Because a Page10 target refuses math and HTML with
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
  --target https://page10.runtimed.run \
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

## Interactive output host

Set `PAGES_OUTPUT_FRAME_URL` in the deployment's Worker environment to use your
own output host, for example `https://widgets.example.net/frame/v2/`. Without
it, Pages uses `OUTPUT_FRAME_URL` in `shared/anywidget-view.mjs`. The URL must use
HTTPS on a separate origin from `NOTEBOOK_CLOUD_PUBLIC_ORIGIN`, without
credentials, query parameters or fragments. Use a separate registrable domain
for untrusted widget code, and never put application cookies on that domain.

The gateway puts the configured URL in the delivered app shell and sets its
`frame-src` CSP to the same origin. Root, Page links and published-preview
shells all use this configuration. These configured HTML responses are
`no-store`; hashed application assets keep their normal caching. The build
artifact does not need rebuilding for a different output host. Cloudflare
profiles can set the variable in `vars`; other hosts pass it to the Worker
environment. Changing this setting does not grant widgets credentials, Page
write access, or microphone access.

The output shell is its own Worker, `output/worker.mjs`, on its own domain.
`pnpm run build` bundles it into `dist/output/worker.js`, and the
[release package](#deployment-neutral-release-package) ships that module as
`output/worker.js`. `wrangler.output.toml` deploys the same module by hand
to `pages.kilousercontent.com`; its build command is `pnpm run build`. Deploy
it from `apps/pages`, so that the build command runs in this package. Its
`/health` answers `pages-output-v2 <build_id>`. Run unbundled, as in
`scripts/output-smoke.mjs`, it answers `pages-output-v2` with no id.

The shell serves the frame paths in `OUTPUT_FRAME_PATHS`
(`shared/output-frame-paths.mjs`), and the viewer mounts `OUTPUT_FRAME_PATH`,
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

On a target with an isolated output service (`output` in its profile), the
installer (`scripts/deployment/install.mjs`) fetches the receipt's
`output_frame_path` from that service before it installs anything. It refuses
the release, with a message that names the path, unless the service answers
200 with one attribute-free script, the bootstrap, whose sha256 is the
receipt's `output_frame_bootstrap_sha256`. Update the output service first.
The output service serves no view libraries: the Pages Worker serves its own
build's catalog at `/catalog/<revision>/`, and views load it from there unless
the deployment names a [library origin](#library-origin).
A Cloudflare deployment of `output/worker.js` has no such check in this
repository; its operator runs step 4 of the release package's shell steps.

### Library origin

A module view imports the libraries in the build's catalog (`d3`,
`@observablehq/plot`, React, Sift) from `/catalog/<revision>/`. The view's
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

Kilo's library origin is `https://libraries.kilousercontent.com`: the R2 bucket
`nteract-pages-libraries` on the Kilo Code account, published by hand like the
output shell. Publish a build's revision there before deploying that build to
a deployment that names it. A public Pages deployment is also a library
origin for builds that carry the same catalog revision: it serves `/catalog/`
this way, 404s included.

The setting must name a public host. Pages checks that it is an HTTPS origin
but can't tell a public address from a private one; a library origin on the
tailnet fails with the same `local` address space error. Set it with the
deployment's other vars, as for `PAGES_TAILSCALE_LOGINS`; the installer's
profiles don't carry it.

Whoever can write to the library host can add catalog revisions, and a view's
pin names a revision, so keep only catalogs from builds you trust there.

A deployment with no public host at all, frame or libraries, isn't supported
yet. Its frame would need a private address on a host that isn't the Pages
host, so its imports stay inside one address space. Chrome doesn't gate
requests between two private addresses today, but every tailnet host shares
the `ts.net` site, so that host needs a domain of its own.
