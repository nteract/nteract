# Pages Render Links and Server Renders

**Status:** Proposed, 2026-12-06.

**Authoring update, 2026-12-07.** The implemented link flow refines
Decision 5 below. With render links enabled, an eligible agent gets a link two
ways. A successful `edit_page` `set_view` on a Page carries
`preview: { url, expires_at, hint }`; the URL draws that saved view. `read_page`
with `render: "link"` answers a link to the whole Page, or to one view with
`view_id`, so an agent can check prose, math, tables and placed views together.
That argument is opt-in: an ordinary read mints nothing. An ineligible
credential saves a view with no `preview`, but `read_page` refuses it a link
with `access_denied`. Both leave out Project content addressed by
`project_id`: `set_view` answers with no `preview`, and `read_page` refuses
`render`. Neither mints a link for a Page in Trash. The server-rendered image flow remains a proposal, and
`render: "image"` is refused with `render_unavailable`. See
[the Pages reference](../../apps/pages/REFERENCE.md) for the current contract.

## Context

An agent that writes a Page cannot see it. `set_view` checks a module's imports
and never runs it. A view that throws while it mounts shows its message only to
a person looking at the Page, and no tool returns that message
(`apps/pages/agent-media-guides.ts`). The dry-runner at `/llms/check-view.mjs`
runs a view in Node against a DOM shim and stubs any library that is not
installed locally (`apps/pages/agent-check-view.ts`). It proves the import
rules and the mount contract. It cannot show whether the chart drew.

A real browser can. Some agents have one (Playwright, a built-in browser) and
some do not. Neither kind can open a Page today:

- Every Page read needs a credential. There is no signed-out or public Page
  (`apps/pages/REFERENCE.md`, `apps/pages/authz`).
- A browser's credential is the server session cookie from an OIDC or Kilo
  sign-in (`packages/session/src/oidc-session-store.ts`). An agent's
  credential is an OAuth token, an API key or a Kilo agent token. OAuth and
  Kilo agent tokens are accepted on the agent routes only (`onAgentRoute`,
  `apps/pages/worker/auth.ts`). An API key is accepted on the viewer's routes
  too, but a browser cannot attach a bearer header to a navigation, an image
  or a socket. A headless browser cannot sign in, so no agent credential
  opens the viewer.
- The viewer has no chrome-less mode. The closest thing is the card shell's
  read-only page config (`apps/pages/viewer/card-shell.ts`).

The same gap leaves agent-made Pages without a card picture. The owner's
browser draws pictures, on the open Page and, per the card picture backfill
proposal (`docs/adr/pages-card-picture-backfill.md`, in review), from the
library. A Page whose owner never visits gets none.

Pages already has the credential shape this needs. `read_asset` returns a
download URL that carries a capability: the Page host signs it with its own
key, binds it to one Page and one asset, limits it to five minutes and to
`GET` and `HEAD`, and rechecks access when it is used
(`apps/pages/worker/asset-downloads.ts`, `signCapability` in
`apps/pages/worker/operation-journal.ts`). The host screens the capability
before the request may queue or boot the Page's document (`screenDownload`,
`apps/pages/worker/index.ts`).

Cloudflare's Browser Run takes a screenshot of a URL from one HTTPS call. The
call accepts cookies, a viewport and a selector to wait for. A Worker reaches
it through a `browser` binding with no token, and any other host reaches it
with an account API token. Workers Paid includes 10 browser hours a month, then
$0.09 an hour, and allows 30 such requests a second with a 60 second browser
timeout.

## Decision 1: A Render Link Is a Page-Host Capability

A render link lets a browser with no session read one Page, read-only, for at
most ten minutes. It follows the download capability.

- The Page host signs it (`signCapability`, purpose `pages-render-link-v1`,
  prefix `pr1`). Its claims name the Page, the minting principal and its
  namespace, the credential kind, the OAuth grant when there is one, the
  domain grant and its expiry when there is one, `iat`, `exp` and a random id.
- `exp` is ten minutes after minting. A credential that is itself a lease, an
  OAuth token or a Kilo agent token, ends the link at its own expiry when that
  comes first. An API key's identity carries only the sixty-second life of its
  verification (`apps/pages/worker/auth.ts`), which does not bound the link.
- When the minter's read access rests on a domain grant or an organization
  lease, the claims carry that expiry, and the access check ends the render
  there. A minter with a grant of its own on the Page is not cut short. For
  an API key, the domain grant's expiry is the end of its verified email
  (`verifiedEmailUntil`).
- Only an agent credential that can read the Page mints one: an API key, an
  OAuth token with `pages:read`, or a Kilo agent token. A browser session
  does not need one.
- The link grants nothing its minter lacks. Each use rebuilds the minter's
  identity from the claims with `canWrite: false` and credential kind
  `render-capability`, and the Page host runs its usual access check on it.
  Removing the minter from the Page, or revoking the OAuth grant, ends the
  render at the next check. A revoked API key or Kilo agent token mints
  nothing more; a link it already minted lives out its remaining minutes, as
  a download URL does.

The link is `/render/<page_id>#t=<token>`. The token is in the fragment, so no
request carries it in a URL. It stays out of request logs and `Referer`, and a
link previewer or a prefetch that fetches the address without running its
script cannot use the link up.

## Decision 2: The Link Is Exchanged Once for a Render Session

`/render/<page_id>` serves a shell that holds no Page data, as `/p/<page_id>`
does. Its script takes the token from the fragment, removes the fragment from
the address, and posts the token to `POST /render/<page_id>/session`.

- The Page host consumes the token: it records the token's id until its
  expiry and refuses a second exchange with `render_link_used`. A link copied
  into a transcript or a log is dead once it has been opened.
- The answer sets a cookie that holds a second capability, with purpose
  `pages-render-session-v1`, prefix `prs1` and the link's own expiry. The two
  purposes never stand in for each other, so a leaked link cannot be replayed
  as a cookie.
- The cookie is `__Secure-pages_render`: `Path=/render/<page_id>/`,
  `HttpOnly`, `Secure`, `SameSite=Strict`, with `Max-Age` set to the time
  left. The path does the scoping. The browser sends the cookie to that
  Page's render routes and to nothing else, two Pages rendered in one browser
  hold two cookies, and the cookie never rides on a request the viewer or
  `/mcp` makes.
- A fresh token is always consumed, whatever the browser already holds, and a
  used token is always refused.
- With no token in the address, the shell skips the exchange and goes to the
  render routes with the cookie it holds. That is a reload, and it is the
  renderer's own visit (Decision 6). When the exchange refuses a used token,
  the shell tries the session it holds in the same way. A browser with no
  live session gets a page that says to ask for a new link.
- The exchange refuses a request whose `Origin` is not the Pages origin. It
  answers with `Cache-Control: no-store` and `X-Robots-Tag: noindex`.

`__Secure-` does not stop a sibling subdomain from setting a cookie of the same
name for the parent domain. Such a cookie cannot open as a capability, so it
grants nothing. To keep it from hiding a real session, a render route tries
every value of the name and accepts one that opens for its Page.

The consumed ids are the one thing the capability stores. They are normative
in the Page host's storage. The host deletes expired ids on each exchange and
keeps at most 64 live ids per minting principal and 512 for the Page; an
exchange past either is refused until an id expires. A Page holds at most ten
views, so an agent that opens each view several times stays inside the bound.
Principals other than the Page's owner share 448 of the 512, and the owner's
64 are reserved, so a crowd of readers cannot lock the owner's agent out.
The list needs no timer, and neither one agent nor a crowd can grow it.

## Decision 3: Render Routes Stand Apart From the Viewer's

The render page reads the Page through routes of its own, under the cookie's
path:

- `GET /render/<page_id>/connect` and the sync socket at
  `/render/<page_id>/sync`;
- `GET` and `HEAD /render/<page_id>/assets/<asset_id>`, range reads included.

There is no write route and no saved-state route. These routes read the render
cookie and no other credential, and the browser sends the render cookie to no
other route. So the page draws the same whether or not the browser is signed
in, and a signed-in browser's own session is never used or replaced.

- The gateway forwards a render request to the Page host named in its path.
  The host screens the capability (signature, purpose, Page and expiry) before
  the request may queue or boot the document, as it screens a download.
- Every render route refuses a request that another origin started, read from
  `Origin` and `Sec-Fetch-Site`. That includes the socket upgrade and a
  sibling subdomain: `SameSite` does not stop an origin on the same site.
- A render connection gets the Page's document, its view documents and its
  sources document, read-only. The host drops every change the connection
  sends, to any document, before admission: none is admitted, refused by
  name or relayed. The
  connection gets no comments document, peer profiles or activity, records no
  member name, and joins no presence.
- The host rechecks an open render socket on its usual interval against the
  capability: its expiry, the minter's access and the OAuth grant. It does not
  call `authenticate()` for that socket, which would read whatever other
  credential the request carried.
- A render connection appears in `sync.open` usage with its own credential
  kind. `render-capability` joins the kinds that domain access and admission
  reasons name (`apps/pages/worker/domain-access.ts`,
  `apps/pages/worker/admission-reasons.ts`).

## Decision 4: The Render Page Draws Read-Only and Reports What Mounted

The render page's code loads with the editor's existing chunk, outside the
home route's bundle, and adds no entry of its own. Cloudflare allows 100 rules
in a `_headers` file, and the build writes one rule per hashed viewer file
(`headersFile`, `apps/pages/scripts/viewer-chunks.mjs`), so a new entry is not
free.

- It reads the Page through the in-memory Page reader's socket half
  (`connectPageReader` in `apps/pages/viewer/page-reader.ts`): the document,
  view replicas and source store over a memory byte store. The render page
  reads and checks `/render/<page_id>/connect` itself and gives the reader
  the render socket's address; `openPageReader`, which the card picture
  backfill uses, reads the viewer's connect route instead. It opens no
  `PageSession`, writes nothing to browser storage and shows no editor,
  header, comments or toolbar. It draws once the Page and its sources
  document's answer are read, so a widget that reads a source draws from
  it. Once the page has settled it closes its sync socket and keeps its
  replicas, since a live view reads its replica for as long as it shows.
- It draws the whole Page with a read-only config that is not the card's.
  Views mount live in their sandboxed frames, as on an open Page; the card
  config draws a view's snapshot or its title. Views and images load at once,
  since a headless screenshot never scrolls.
- Every data address the page builds comes from one base, the render routes
  (`apps/pages/viewer/render-assets.ts`). A browser test asserts that the
  render page requests nothing outside `/render/<page_id>/`, the build's own
  static files, the library catalog under `/catalog/` (on the deployment's
  library origin when it names one) and the output frame's host, and
  nothing under `/api/`, `/p/`, `/mcp` or `/health`.
- `?theme=light|dark` picks the theme, else the system preference. The
  stored preference never decides it and is never written; the shell may
  read it before the render page runs. `?view=<view_id>` draws that one view
  alone, for a tight screenshot, whether or not a block on the Page names
  it. A saved view draws before it is placed: drawing one view needs only
  its linkage and the frame that draws it, and an agent's loop is save,
  look, fix, then place. A view no block names draws as a view block that
  carries only `view_id`. `view_not_found` means the Page holds no saved
  view with that id; the page reads that from the connect answer's
  `documents.views` before it opens the reader.
- It sets `data-render-state` on the root element to `loading`, then `settled`
  or `failed`. `failed` means the Page could not be read or drawn, including
  a load that outlasts its 20-second deadline (`render_timeout`). The
  deadline starts when the app shell takes the render route, before it loads
  the rest of the page's code, so it bounds that load too. Every failed page
  carries a report. `settled` means every widget has finished or given up
  and any math has drawn, or 20 seconds have passed since the draw.
- The report also gives the document's size. A frame wholly below the
  viewport may not paint, so a screenshot of the whole page wants the
  viewport at that height, or `?view=`.
- It writes a JSON report into the document: one entry per widget with its
  kind (`view`, `dataframe`, `diagram` or `image`), its id, its state
  (`drawn`, `failed`, `blocked` or `waiting`), the message it shows and its
  height. The states are the ones the card picture backfill proposal names
  for its mount report. A widget that is still `waiting` at the deadline is
  reported as `waiting`.

An agent with a browser waits for `settled`, reads the report and takes its own
screenshot. The report answers "did it load" in text. The pixels answer "does
it look right".

## Decision 5: Agents Ask Through `read_page`

No tool is added. `read_page` gains one optional argument.

- `render: "link"` returns `{ url, expires_at }`. With `view_id` it links to
  that view alone.
- `render: "image"` returns the screenshot as MCP image content, as
  `read_asset` returns images today, with the report as text. It needs a
  renderer (Decision 6). Without one it is refused with `render_unavailable`,
  and the refusal says to use `render: "link"`.
- A renderer that has not answered in 35 seconds (`RENDER_ABANDON_MS`,
  `apps/pages/worker/renderer.ts`) is abandoned: past the 30 seconds the
  request sets, and well inside the 60 second tool deadline
  (`apps/pages/worker/tool-deadline.ts`). The refusal
  is `render_timeout` and is not marked retryable: a retry spends again. For
  the same reason `read_page` with `render: "image"` is left out of the reads
  the gateway marks safe to repeat (`safeToRepeat`,
  `apps/pages/worker/gateway.ts`).
- `render` applies to a Page. With `project_id` it is refused in this version.
- The `set_view` receipt carries a hint naming both. With no renderer the
  hint names the link only, as soon as the view is saved: a saved view draws
  alone whether or not it is placed (Decision 4). It is the
  answer's `hint` field, added when the Page host answers the write and never
  journaled, only while render links are on, and not on Project content,
  where `render` is refused.

The views guide says which to use: an agent with a browser takes the link, and
one without takes the image. With no renderer it teaches the link alone, and
only while render links are on. `check-view.mjs` stays as the check before
upload.

## Decision 6: The Renderer Is Optional and Deployment-Neutral

`PAGES_RENDER_LINKS=true` turns the feature on: links, images and card
pictures. Without it, `render` is refused with `render_unavailable` and no
render route answers. An operator whose Pages are limited to an organization
decides whether a member's agent may open them in a browser that has not
signed in.

A deployment with the feature on may also name a renderer. Without one, links
still work.

- On Cloudflare the renderer is a `browser` binding named `BROWSER`, called as
  a Quick Action. It needs no token.
- Any other deployment whose origin Cloudflare can reach uses the same Quick
  Action over HTTPS, with `PAGES_RENDER_ACCOUNT_ID` and the secret
  `PAGES_RENDER_API_TOKEN`. A deployment reachable only on a private network
  has no renderer.
- The renderer is on only when the binding, or both variables, are present,
  as Slack previews need all of theirs (`apps/pages/worker/slack-previews.ts`).
  A deployment that takes its secrets from STS adds the token to the names its
  grant covers (`apps/pages/worker/sts-secrets.ts`).
- The host never puts a token in the address it hands the renderer. It mints
  a render-session capability with a two-minute life and passes it in the
  request's `cookies`, with the path `/render/<page_id>/` set on it.
- The request waits for the root's `data-render-state` to read `settled` or
  `failed`, so a page that fails answers at once. It sets the
  renderer's own navigation and wait limits so that they sum to 30 seconds:
  dropping the call does not stop a browser that is already running. A
  failure is reported as one; no partial image is returned.
- The call to the renderer runs outside the Page host's admission queue. The
  renderer's own requests come back to that host, and a host that waited on
  the renderer inside its queue would never answer them.

## Decision 7: A Render Happens Once per Content and Within a Budget

These limits apply to server renders alone, the one part that spends money. A
render link costs a page load and has no quota.

- A server render is stored in the assets bucket with its report. Its key is
  hashed from everything the picture shows: the Page, the target (the whole
  Page, one view, or the card), the document heads, the sources document
  heads, the id and revision of each view drawn, the library catalog revision,
  the viewer build, the theme and the viewport. A request for content already
  drawn returns the stored image and starts no browser.
- The store is read only after the caller has passed the Page host's read
  check, so it never shows a principal content it can no longer read. The
  store is a cache: any entry can be drawn again, and a purge of the Page
  deletes its entries.
- The deployment has a monthly budget of browser time. Its default is the ten
  hours the plan includes, so the default spends nothing beyond the plan.
- Each account has a daily count of the server renders its agents ask for, so
  one account cannot spend the deployment's budget. Card pictures (Decision 8)
  have a daily count of their own per Page owner, so editors who change a
  Project's Pages cannot use up the owner's own renders.
- A render is a reservation. Before the call, one D1 transaction reserves the
  renderer's full time limit for the call against the budget, adds one to the
  count, and records the render for its Page, target and theme. The limit is
  the 30 seconds the request sets; if the service cannot be held to that, it
  is the service's own 60 seconds. The transaction refuses the render with a
  named code if the budget or the count would pass its limit, or if the same
  Page, target and theme had a render in the last minute. After the call it
  settles the reservation down to the milliseconds the renderer reports. A
  call that times out, fails or never settles keeps its full reservation.
  Concurrent requests cannot overspend, and a restarted host keeps the
  one-minute gap.
- Both counters and the reservations are normative in D1, in a table family
  of their own. A refusal names the link as the fallback.
- Card pictures spend from the same budget and stop when a fifth of it is
  left. An agent's own request is the last thing refused.
- Usage records `render.link`, `render.open` and `render.image`, the last with
  its browser milliseconds.

Cost follows browser time, not the number of renders. The included ten hours
cover about 7,200 renders at five seconds each and about 18,000 at two. Past
the plan, an hour costs $0.09. The render page's settle signal ends each call
as soon as the widgets have drawn, so a faster page buys more renders.

## Decision 8: The Host Draws a Missing Card Picture Once

On a deployment with a renderer, the Page host draws the picture card itself
when no browser has.

- It acts only for a card with `rich: true` whose `card_hash` has no stored
  picture, after the first screen has been unchanged for five minutes. An
  agent's burst of edits draws one picture, not one per edit.
- It renders `/render/<page_id>?card=1` at 640×480 in each theme: the card
  shell's first screen in a top-level document. A screenshot sees inside
  sandboxed frames, so executable views appear as they draw.
- The capability it mints for itself names the Page's owner as its principal,
  read-only, with a purpose of its own (`pages-card-render-v1`) that the
  render routes accept only for the card draw. The usual access check runs on
  the owner. No service principal is added, and nothing passes the check that
  the owner could not.
- It writes the images to the keys an upload writes, through a host path. The
  host is already the authority for `card_hash`.
- The quiet deadline is an alarm reason of its own. The host's alarm today is
  scheduled from its open sockets and its Project lease, and its pass returns
  early when no socket is open (`alarm` and `scheduleNextAlarm` in
  `apps/pages/worker/index.ts`, `nextAlarmAt` in
  `apps/pages/worker/hibernation.ts`). A Page nobody has open is the case this
  decision exists for, so the card deadline schedules the alarm with no socket.
- The steps are one state machine: `idle`, `quiet`, `rendering` per theme,
  `persisting`, then `stored` or `failed`. Each step is persisted before its
  effect runs.
- A hash is drawn at most once. A host that restarts in `rendering` cannot
  know whether the renderer was called, so it moves to `failed` for that hash
  and does not call again. A failure is not retried for the hash.
- A card needs both themes, so the host reserves both calls together or
  neither. A reservation refused before any call is not a failure: the host
  goes back to `quiet` and tries a day later, three times at most.
- Before `rendering` the host checks that the Page is active, that its
  `card_hash` is unchanged, and that no picture is stored for the hash; a
  picture from the owner's browser wins and costs nothing. An owner can still
  read a Page in the trash, so the render routes refuse the card purpose for
  a Page that is not active. Before `persisting` the host checks the Page and
  the hash again, and it writes under the card image revision
  (`CARD_IMAGE_REVISION_KEY`, `apps/pages/worker/card-images.ts`), so a late
  write cannot replace a newer picture.
- A purge stops the machine and deletes whatever `persisting` wrote, as it
  deletes an uploaded picture.

An editor can place an executable view on a Page's first screen, and the host
then runs it with nobody watching. That view runs in Cloudflare's browser,
inside the output frame's sandbox, with the owner's read access to that one
Page: what any reader's browser gives it today. Its time is bounded by the 30
second call and charged to the owner's count.

Owner-tab capture and library backfill stay. They are the only path on a
deployment with no renderer, and they cost nothing where there is one.

## Rejected Alternatives

- **A token on every request.** The viewer would thread it through each fetch
  and the socket address, and it would sit in request logs for its whole life.
- **The token in the query string.** It would reach request logs, and a link
  previewer or a prefetch would consume the link before its browser opened it.
- **A `__Host-` cookie.** It must use `Path=/`. One name then holds one Page's
  session, the cookie rides on every request to the origin, and each data
  request needs a marker to say which credential it means.
- **A server session for the agent.** A session row carries sealed provider
  tokens and reaches every Page the account can. A render needs one Page,
  read-only, for minutes.
- **A service principal for the host's own renders.** The access check has no
  such relation, and adding one creates a credential that passes every Page's
  check. The owner's read access is enough.
- **A public, anyone-with-the-link Page.** That changes who can reach a Page
  for good. A render link expires and cannot outlive its minter's access.
- **A link that can be opened many times.** It needs no stored id. It also
  stays live for ten minutes in every transcript that holds it.
- **Pixels from inside the frame.** The card snapshot path rasterizes a view's
  DOM from within its sandbox. It approximates, and it misses WebGL and
  cross-origin images. It stays the owner-tab path for cards. An agent checking
  its work gets a real browser.
- **Browser sessions through Puppeteer.** They bill concurrent browsers as
  well as hours and give control a single screenshot does not need.
- **A hosted Playwright service of our own.** It could stand behind the same
  renderer setting later. Nothing here needs it.

## Open Follow-ups

- Confirm that one Quick Action can return the report with the image. If not,
  the render page posts its report to the Page host on one more render route.
  That route would accept only a session the host minted for its own render,
  never one from a link, and would keep the report with the stored image, not
  in the Page.
- Measure real render time and image size on Pages with several views, then
  set the viewport, the image format, the per-account count and the default
  budget.
- Confirm that Browser Run can reach a deployment behind bot protection. Its
  requests always identify as a bot.
- Decide whether an open tab should also report view mount state to the host,
  so `read_page` can answer without any render.
- A link previewer that runs scripts can still use a link up. If agents hit
  this in practice, the shell can wait for a user gesture or a second request
  before it exchanges.
