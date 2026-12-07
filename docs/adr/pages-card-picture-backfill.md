# Pages Card Picture Backfill

**Status:** Draft, 2026-12-06.

## Context

A Page in the library grid has two cards.

- The **JSON card** (`pages/<id>/card.json`) is built by the Page host on
  each flush (`worker/page-card-writer.ts`, `model/page-card.ts`). Every
  Page gets one, whoever wrote it, agents included.
- The **picture card** is a light and a dark raster of the first screen. Only
  the owner's browser draws it, while that browser has the Page open
  (`viewer/card-capture.ts` calls `renderCardImages` in `viewer/card-shell.ts`)
  and uploads it through `PUT /api/pages/:id/card-image`. The host accepts it
  only from the owner, only for the `card_hash` of its loaded document, and at
  most once per theme per `CARD_IMAGE_UPLOAD_GAP_MS` (60 s)
  (`authorizeCardImageUpload`, `worker/card-images.ts`).

The JSON card stands in for Mermaid, views, dataframes and images with
placeholders, and sets `rich: true` when its first screen holds one
(`holdsRich`). `page_cards` passes the stored card through, `rich` included,
and attaches `image` only when the stored picture is complete and matches the
card's `card_hash` (`worker/page-cards.ts`). So the library can tell, per row,
that a Page has rich content and no current picture.

Agents create Pages over MCP. Their owner may never open them, so they never
get a picture. With Grid as the library default, this is the gap people see
first.

A picture beats the JSON card only for content the card shell can draw:
Vega-Lite chart views, dataframes, Mermaid diagrams and images. The shell
never runs an executable view (module or anywidget). In card mode it draws
the view's title as a caption (`viewer/view-output.ts`), because the
rasterizer cannot read an opaque widget frame. A view placeholder in the JSON
card names only its `view_id`, so the library cannot tell a chart from a
module view before it draws.

## Decision 1: The Owner's Library Draws Missing Pictures

The owner's library tab draws and uploads pictures for Pages that lack one.
Nothing new runs on the server, and no deployment needs a new binding.

A Page is offered when all of these hold:

- the library shows the grid, the tab is visible, and the row says the
  account owns the Page;
- `page_cards` returned its JSON card with `rich: true` and no `image`;
- this tab has no record of an earlier turn for that Page's `card_hash`
  (Decision 5).

Non-rich cards are left alone. Their JSON card already draws the same text a
picture would, so a picture is not worth opening the Page.

## Decision 2: One Page at a Time, on Idle, With a Budget

Backfill follows `viewer/card-shrink.ts`: one Page at a time, at least
`CARD_BACKFILL_GAP_MS` (5 s) apart, only when the main thread is idle and the
tab is visible, and at most `CARD_BACKFILL_PER_VISIT` (6) Pages per library
visit. Leaving the library, hiding the tab or changing account aborts the
Page in progress. Nothing retries on a timer.

The lifecycle is one pure state machine (`shared/machine.ts`) with effects at
the edge: `idle → waiting → opening → drawing → uploading`, then back to
`waiting` or `idle`. Each async step is its own state, so an abort lands on a
named state and never reports a success it did not see.

## Decision 3: A Card Reader, Not a Page Session

`renderCardImages` needs the Page's Automerge document, its view replicas and
its source store. Without the last two, a chart draws as "Chart unavailable"
and a dataframe loads no data (`viewer/wordgard-page-config.ts`). They exist
only over an admitted sync connection.

`PageSession` is not reused. It has no background mode, and opening one takes
the Page's per-tab identity seed in `sessionStorage`, opens the Page's
IndexedDB database, and writes local catalog checkpoints. A later open of the
same Page in that tab would reuse what backfill left behind.

Backfill uses a small **Page reader** (`viewer/page-reader.ts`) instead. It
knows nothing about cards, so other read-only drawing can use it. It connects
to the Page, loads
the document into a `DocStore` over a `MemoryByteStore`, builds a
`HostDocReplica`, `ViewReplicas` and `PageSourceStore` from the same pieces
`PageSession` passes them, waits until the document satisfies its caller's
`until` test, and closes when the step ends. Backfill's test is that the
document's card hash equals the listed one. It writes nothing to browser storage and
never sends a selection, so it never shows in the Page's activity list
(`viewer/activity.ts` lists peers only after a `selection` message). The host
still sees an ordinary socket: it counts toward the Page's 24-wire and 4-per-
account limits and appears in `sync.open` usage logs. A `connection_capacity`
refusal skips the Page.

Before drawing, backfill has the reader check (`owner: true`) that its own
connect answer names the account as the Page's owner. A stale row then costs one connect, not a full
draw that the upload route refuses with 403.

The reader needs the same Automerge runtime as the editor, so it is exported
from `viewer/page-editor.ts` and loads with it. The backfill pass and the
card shrink pass load together as one lazy chunk (`viewer/card-passes.ts`).
Each lazy entry whose code overlaps another splits off shared chunks, and
every hashed file costs one of the 100 rules `_headers` allows
(`HEADER_RULE_LIMIT`).

## Decision 4: Mounting the First Screen Is Separate From Rasterizing It

`card-shell.ts` splits into two exported steps.

- **mount** renders the first screen read-only into the offscreen frame for
  one theme, waits for its widgets up to the deadline, and returns a report:
  one entry per first-screen widget,
  `{ kind: "view" | "dataframe" | "diagram" | "image", id, state: "drawn" | "failed" | "blocked" | "waiting", message, renderer }`.
  The states reuse the names the code has (`data-view-state` and
  `viewSettled`). `renderer: "caption"` marks an executable view that was
  not run.
- **rasterize** draws a mounted shell into a card-sized image.

`renderCardImages` composes the two, so open-Page capture and backfill share
one path. The report stays internal to the card shell. It covers only what
card mode draws, so it cannot say whether an executable view mounts.

## Decision 5: Upload Only a Finished Picture That Adds Something

The open-Page capture keeps today's rule: whatever is drawn at the deadline
is captured, and a later edit redraws it. A backfill picture has no later
edit to correct it: once its hash matches, `image` is present and the Page is
never offered again. So backfill uploads only when, for both themes:

- no first-screen widget reports `waiting` at the deadline, and
- at least one widget reports `drawn` with a renderer other than `caption`.

Otherwise the turn ends without an upload. When it uploads, it tries both
themes even if the host refuses one, since the host's gap is per theme and
the listing needs both.

The tab keeps a record per account in `localStorage`, keyed by Page and
`card_hash`, so a later visit does not reopen a Page for nothing. Outcomes
split by whether a retry can change them for the same hash:

- **Final**: uploaded; drew only captions; nothing drew because every widget
  `failed` or was `blocked`. The Page is skipped for that hash.
- **Transient**: a widget still `waiting` at the deadline (a cold library is
  cached on the next visit), a `connection_capacity` refusal, or a 429 from
  the upload route. The record counts these; the Page is skipped after two.
- **Not recorded**: an abort because the tab hid, the library closed or the
  account changed.

A new `card_hash` (an edit to the first screen) starts the Page's record
over. The record is bounded; the oldest entries drop first.

## Decision 6: The Host Stays the Authority

Backfill uses the existing upload route unchanged. The host checks the owner,
compares the hash with its loaded document, and applies the per-theme gap. If
an agent edits the first screen while the backfill draws, the host refuses
the stale hash with 409, and the next visit offers the Page for its new hash.

## Rejected Alternatives

- **Server-side headless rendering** (Cloudflare Browser Rendering). It
  would draw pictures with no tab open, and its price is small. But the Pages
  release package also runs on `celld` with no browser binding, so it cannot
  be the base path. It may return later as an optional deployment feature
  (its own ADR). It would need a host-side write path, since the upload
  route is owner-only. A headless screenshot sees sandboxed frames, so it
  would not use the card shell's mount step.
- **A background flag on `PageSession`.** It would thread a second mode
  through identity seeding, IndexedDB and every local catalog write in one
  large class.
- **Draw from the JSON card in the library.** No document, views or sources,
  so every chart draws as unavailable: no better than the JSON card.
- **Draw from the IndexedDB copy of the Page.** It exists only for Pages this
  browser has opened, which excludes most agent Pages, and it lacks views and
  sources.
- **Agents upload their own pictures.** Most agents have no browser, and the
  route is owner-only by design.

## Open Follow-ups

- Executable views still get no picture. Their path is the output frame's
  own raster: a `snapshotRasterizer` mount option on read-only views, which
  the card shell would pass. Running view code from the library tab is
  approved (2026-12-06) within this budget, per deployment: on draft.quill.pub
  for every Page the library lists, on Kilo's deployment only for Pages the
  account owns. That needs a deployment setting. Backfill passes the option
  once it lands.
- Backfill for Pages the account doesn't own. The upload route accepts the
  owner only, so a picture drawn by anyone else needs the host to accept it
  first: its own decision, since that picture is shown to the owner and every
  member.
- Tune `CARD_BACKFILL_PER_VISIT` and `CARD_BACKFILL_GAP_MS` from a
  measurement of connect plus draw time on a rich Page.
