# Indexed search for Pages

**Status:** Research, 2026-11-29, and a first wiring, 2026-11-30. Scope is
decided (see [Decisions](#decisions)). The per-user index is wired into the
Page host and the Catalog, and it is on by default. `PAGES_SEARCH_INDEX`
turns it off with `false` and names its epoch label otherwise. With search
on, `search_pages`, an MCP tool and an `/api/tools` operation, searches the
bodies of the Pages a person owns and the Pages shared with them directly.
The library's search box asks it beside the title search and shows body
matches as an "In the text" section above the rows. With search off, search
in Pages is title-only, the tool is not listed, and the library asks once
per tab and then looks as it does without body search. Nothing here has run
on Cloudflare.

## The need

The need that started this: "what was the one document I was working on?" A
person remembers a phrase, a name or a topic, and not the title. That is
re-finding inside your own recent work, more than discovery across a company.

Two things follow from it. They are a reading of the need, not a decision:

- Body text has to be searchable, and a hit should land on the passage.
- Recency and "I touched this" should weigh in the ranking beside the text
  match.

## Search today

`list_pages` takes `query`, a case-insensitive title substring. It runs as
`title_search LIKE` over the caller's `pages_catalog_access` rows in D1
([catalog-index.mjs](../../apps/pages/worker/catalog-index.mjs)). D1 proposes
candidates; each Page's host confirms access before a title is returned. D1
refuses a `LIKE` pattern over 50 bytes.

`read_page` has a literal search inside one Page. Nothing searches body text
across Pages.

## Three terms the search box merges

A person sees one box. Underneath are three different things.

| Term | What it is |
| --- | --- |
| Full-text search | Matches the words: names, identifiers, exact quotes. SQLite FTS5 does this. The prototype is this. |
| Embeddings | A technique that turns text, an image or a chart into a vector. Not a feature on its own. |
| Semantic search | Uses embeddings to match meaning when the words differ. |

A search box that serves both precise and vague queries runs full-text and
semantic search and merges the two rankings. "Related content" is the semantic
lookup with a stored vector as the query, so it arrives with semantic search
at no extra cost.

Full-text comes first. It needs no model, and it builds everything embeddings
later reuse: section rows, the write path, the partition and the access check.
An embedding is one more column on a section row.

## Options considered

| Option | celld | Cloudflare | Assessment |
| --- | --- | --- | --- |
| FTS5 in D1, one index for everyone | Yes | Expected, not run | Simple. Query cost follows global matches, and Project Pages are missing (see findings). |
| FTS5 inside a Durable Object, one index per user or per audience | Yes | Expected, not run | Each index holds one tenant's text. The leading shape. |
| Index shipped to the browser | Yes | Yes | Fast in the viewer. Does nothing for agents over MCP. |
| Vector index: Vectorize with a hosted model | No | Yes | For semantic search later. celld has no model endpoint. |
| External search service | Yes | Yes | Content leaves the service boundary and access lists must be copied there. Not justified at this size. |

## The D1 prototype

The first prototype put one FTS5 index for everyone in D1, as a
`pages_catalog_search_*` projection joined to the caller's
`pages_catalog_access` rows. It produced the D1 numbers and the findings
below. It was a prototype and not a fallback, so its module and timing script
are deleted. What it shared with the per-user index stays:

| File | What it does |
| --- | --- |
| [celld-fts5-probe.mjs](../../apps/pages/scripts/celld-fts5-probe.mjs) | Runs FTS5 through a D1 binding and through Durable Object SQL on celld. |
| [search-sections.mjs](../../apps/pages/model/search-sections.mjs) | Projects a loaded Page into search rows, one per heading-to-heading section, with the anchors and node ids `read_page` reports. |
| [search-text.mjs](../../apps/pages/worker/search-text.mjs) | The query parser, the text cleaner, the limits, weights and snippet marks. |

User text never reaches `MATCH` raw: the parser turns it into quoted FTS5
terms.

## The per-user index

One index per account, in the SQLite storage of that account's Catalog
object. It is the first Durable Object SQL in Pages.

| File | What it does |
| --- | --- |
| [search-gate.mjs](../../apps/pages/worker/search-gate.mjs) | `PAGES_SEARCH_INDEX`: unset is on under the label `1`; `false`, `0`, `off` and `no` are off; any other valid label is on under that label; anything else is off. |
| [user-search-index.mjs](../../apps/pages/worker/user-search-index.mjs) | The index: tables, a fenced push, a fenced removal, activity, `searchIndex` and `mergeHits`. |
| [search-push.mjs](../../apps/pages/worker/search-push.mjs) | The Page host's side, with no I/O: who receives a Page's rows, what one push carries, and the plan for one sync pass. |
| [search-push-writer.mjs](../../apps/pages/worker/search-push-writer.mjs) | The Page host's sync passes as a state machine: when one runs, what it stores before it sends, how it retries. |
| [search-catalog.mjs](../../apps/pages/worker/search-catalog.mjs) | The Catalog's search routes: applying a push or removal, and `search_pages` with its access checks. |
| [search-backfill.mjs](../../apps/pages/worker/search-backfill.mjs) | The Catalog's alarm-driven backfill as a state machine. |
| [object-sql-schema.mjs](../../apps/pages/worker/object-sql-schema.mjs) | Versioned migrations for Durable Object SQL, the twin of `d1-schema.mjs`. |
| [sqlite-object.mjs](../../apps/pages/test/sqlite-object.mjs) | A test double for `ctx.storage.sql` and `transactionSync` on `node:sqlite`. |
| [user-search-prototype.mjs](../../apps/pages/scripts/user-search-prototype.mjs) | Runs the index alone in a Durable Object under celld with two accounts and a Project, and times it. |

```bash
node scripts/user-search-prototype.mjs
node scripts/user-search-prototype.mjs --scale 2000
```

[REFERENCE.md](../../apps/pages/REFERENCE.md#body-text-search) states the
behavior with search on.

### What it holds

- `search_sections` and `search_fts` hold the text. They are a projection:
  Page hosts can rebuild them.
- `search_pages` holds one row for each Page with its revisions. Those rows
  and the tombstones are not rebuildable, because no Page host re-sends a
  removal. A rebuild clears the text and keeps them.
- `search_backfill` holds the backfill's per-Page backoff, and
  `search_epoch` the search label the index was last brought current under.
  Both are bookkeeping; clearing either causes more asks.
- `page_activity` is normative: when this account's person last edited and
  last opened each Page. It has its own migration chain, so clearing the
  projection never touches it. A row can name a Page whose text is in another
  account's index.

### How a Page's rows arrive

The recipients are the owner and each person the Page is shared with
directly, the same list the title projection delivers to. A direct share
holds at most 100 people.

The Page host keeps a record, `host/search-push`: its push revision, the
snapshot that names the pushed content, the content time it pushed, the
document heads it was built from, and for each principal the revision that
principal's index acknowledged. One pass builds the sections, pushes to each
recipient that is behind, and sends a removal to each principal in the
record that is no longer a recipient. The record is stored before the first
call leaves, with a zero for each new recipient and each removal target. A
push that lands without an acknowledgement still gets its removal later, and
a removal that lands without one does not hide a later grant.

A pass runs after each content-activity flush, after an access change, after
a move to Trash or a restore, and when a host loads and its record shows
something pending: no record, changed heads or content time, a recipient
that is behind, or a principal to remove. A Page created or opened with
search on therefore indexes itself, and the first deploy of a build with
search starts from nothing: each Page reaches its readers' indexes when its
host next loads, and an account's first search starts its backfill. A failed pass waits with backoff and
retries on the Page's next request; no timer is armed.

A permanent deletion sends the removals again as its own step and repeats
that step until every Catalog in the record has removed the Page. A Catalog
leaves the record on a 200 answer, or on a 400, which no retry can change.
Any other refusal, a 5xx, a throw or a timeout keeps it. Only an empty record
goes. With search on, a purge cannot leave a Page's text in a reader's
index. A Catalog that cannot run the search SQL holds every purge of a Page
it may hold open until search is set to `false`.

With search off, nothing reaches the indexes: an edit, a revocation or a
purge leaves each reader's rows as they were, and a purged Page keeps its
record. The setting's value is an epoch label for that reason, and turning
search back on takes a label the deployment has not used before, such as
`2`, not the unset default. Each Catalog
stores the label it last brought its index current under. Under a new label
it marks every live row incomplete and deletes every `search_backfill` row,
so its backfill asks every Page's host again, settled ones included (see the
backfill below). A deleted Page's host, asked by any Catalog,
sends the removals its record still names before it answers.

A push names every section of the Page in order by its hash and carries text
only for the rows the host believes the recipient lacks. The recipient answers
with the keys it is missing, and the host sends those. A host that was just
loaded sends the order alone. The same exchange serves a flush, a new share
and the backfill.

A push carries three revisions from the Page host: its access revision, its
lifecycle revision, and a push revision the host raises each time the Page's
search rows change or its content time moves. The index refuses a push that is behind on any of them. A
removal carries the access and lifecycle revisions and no content. It leaves a
tombstone with those revisions and nothing else, so a push that was already on
its way cannot bring the Page back; a later grant or a restore, at a higher
revision, can. Trash removes a Page from every index.

The content time feeds recency and orders nothing. A Page that was never
edited has none and is indexed without one. A time ahead of the clock is
refused, as the Catalog's title projection refuses it.

### How a Project's Pages are searched

Wired for the Project's owner only: `search_pages` with `project_id` filters
the owner's own index to the Page ids of that Project. The rest of this
section is the design for members, which is not wired.

They are not copied to members. A Project's owner owns every Page in it, so
the owner's index holds them. A member's Catalog asks each Project owner's
Catalog and merges the lists. `list_pages` with `project_id` already reaches
Project Pages this way. Nothing is written when a member joins or leaves, and
a large Project costs nothing extra on a write.

The index stores no Project. A Page object stores no location: the owner's
Catalog derives a Page's Project by walking parents to the root. The Catalog
passes the Project's Page ids with the search. A stored column would be a
second copy that every move of a subtree has to update, and it measured no
faster.

The member's Catalog sends its 200 most recently touched Pages with that
request, so the owner's index ranks with the member's activity and not the
owner's. Those times are used inside the request and are not stored.

### Ranking

`score = (1 + mine + content) / (20 + position)`. `position` is the Page's
place in text order inside one index, from 1. `mine` is 1 for a Page this
person edited or opened just now and halves after 14 days. `content` is 0.5
for a Page whose content changed just now and halves the same way. A Page
touched just now climbs about 20 text positions over untouched ones.

The score uses the position and not bm25's number. bm25 depends on each
index's own statistics: in a small index a common word scores close to zero,
so a multiplier does nothing to it, and scores from two Catalogs do not
compare. Positions do.

The text order comes from SQL. The recency arithmetic is in JavaScript, so it
depends on no SQL date or math function. A search uses at most the 200 Pages
the person touched most recently. A query with nothing to match lists Pages by
the newest of the three times, which answers "what was I working on" with no
words at all.

### Measurements

celld 0.6.3 on a development Mac. Times are measured from the client over
HTTP, so they include celld's routing.

| | 113 Pages | 2,000 Pages |
| --- | --- | --- |
| Owner's index size | 5.4 MB for 1.7 MB of text | 92 MB for 31 MB of text |
| Search of one's own index, p50 / p95 | 1.7 / 3.1 ms | 10 / 27 ms |
| Member's search with one Project owner merged, p50 / p95 | 2.2 / 3.8 ms | 12 / 33 ms |
| First push of a Page to one recipient, p50 | 24 ms | 23 ms |
| Push of unchanged content, p50 | 11 ms | 10 ms |
| Section rows written when one section changes | 1 | 1 |
| Finding which of the ids need indexing | 0.3 ms | 1.2 ms |

- Across five runs at 2,000 Pages, as the ranking changed, the owner's search
  p95 was 28, 55, 33, 27 and 27 ms. The spread between runs is not
  characterized.
- The member belongs to two Projects with one owner. Its search reads the
  owner's index once, with both Projects' Page ids.
- The 2,000-Page corpus repeats the same docs, so common-word counts are
  inflated, as in the D1 run.
- The member's searches at 2,000 Pages carried a full list of 200 activity
  entries.
- With the member's activity sent, a Project Page the member opened just now
  is first for the empty query and third or fourth for a matching query at
  2,000 Pages. Without it, the Page is outside the top 10 for both.
- A push replayed after a removal is refused, and the Page stays out. A push
  at an older revision replayed after an edit is refused, and the edit stays.
- `transactionSync` commits, rolls back and nests on celld.

### How a search is answered

`search_pages` runs in the caller's own Catalog, in a `search` lane outside
the Catalog's serial queue. The lane writes only the search tables, each
write one synchronous transaction, and reads Catalog keys without writing
them, so a search never waits behind a listing and a Page host's push never
waits behind either.

An index row is a candidate. An owned hit is shown only while the Catalog's
own entry for the Page is active, and wakes no Page object. A shared hit is
shown only after the Page's host checks the caller's credentials and finds
the Page active, with documents it opens, which wakes at most one Page object
per shared hit. `access` (`owned` or
`shared`) filters on each row's push source inside the index query, before
ranking and the limit. The search asks the index for twice its limit, then
for wider windows up to 200 candidates, until the limit is filled or the
matches run out. An unanswered check, or a full window at 200 with the limit
unfilled, marks the answer `partial`.

### The backfill

A Page is behind when the index has no complete row for it, or its row is
older than the content time on the account's own entry. `pagesToIndex` names
those among the account's active owned Pages and its `shared/` entries. The
backfill also sweeps: `unlistedPages` names every live row whose Page those
entries do not list. A search arms the Catalog's alarm. Each alarm asks the
hosts of up to 20 Pages to run a pass, four at a time, then reads the index
again and arms the next alarm. A change to the section builder's version, or
to the search label, puts every Page behind and reuses the same pass.

The ask names the account. The host pushes to it whatever its record says,
which is how an index that lost its text gets it back. It answers whether the
account is a direct reader and the Page's state: `active`, `trashed`,
`deleted`, or `missing` for no record. A deleted or missing Page has every
row dropped; Page ids are never reused, so no fence is kept for it. A listed
Page whose host says the account is not a reader, or cannot open its
documents, is marked and not asked again; a link-audience reader's entries
end there. An unlisted row whose host says the account is not a reader is
tombstoned at the revisions it held when the pass asked, so a grant whose
push lands during the ask stays. An unlisted row whose host still pushes to
the account, a Project's content document in its owner's index, is marked
and not asked again. A host that does not answer gets a backoff that doubles
from one minute to one day. Unlisted rows count as pending until answered.

Only a search starts it, so an account that never searches loads no Page
hosts. Once nothing is left, a search compares again only after one of the
account's entries changes; a change while a pass runs makes the next search
compare. The Catalog had no alarm before this one.

### The wiring on celld

`node scripts/local-sharing-e2e.mjs --search` from `apps/pages` runs the real
Worker under celld 0.6.3 with `PAGES_SEARCH_INDEX` unset, so search is on
as by default ([search-smoke.mjs](../../apps/pages/scripts/search-smoke.mjs)),
then restarts it with `false` and again under the label `2`. Durable
Object SQL in the Catalog, `transactionSync` and the Catalog's alarm all ran
there, and celld refused nothing. Two runs on a development Mac, each step
polled until the search showed it:

| Step | Run 1 | Run 2 |
| --- | --- | --- |
| Create to searchable | 15 ms | 13 ms |
| Edit to searchable | 97 ms | 328 ms |
| Share to searchable by the new reader | 260 ms | 241 ms |
| Restore to searchable | 236 ms | 18 ms |
| Backfill of two Pages after a restart with search on | 265 ms | 263 ms |
| `search_pages`, 14 calls, p50 / p95 | 22 / 59 ms | 20 / 56 ms |

The edit time is the first change after a quiet minute, which flushes at
once. A later change in the same minute waits for the window to end. The
runs above restarted with the same label. The suite now restarts under a new
label, which asks every Page the owner's index held again; its backfill time
is not measured here. The suite does not cover a purge or a host that stays
loaded while the setting changes.

### Limits

- Recency lifts a Page about 20 text positions. A Page touched today with a
  much weaker match stays below.
- Each index's first hit scores alike. A member's own small index places its
  Pages near the top of a merge with a large Project.
- A tombstone stays for every Page removed from an index, and a marker for
  every purged Page a person had touched.
- A person who reaches a Page only through a Project they do not own, or
  through a link audience (a company domain or an organization grant), has
  no copy and finds nothing.
- Nothing calls `recordPageActivity`, and `page_activity` is not created.
  Ranking uses the text match and the content time only.
- A permanent deletion waits for every Catalog that may hold the Page. One
  that stays unreachable holds the deletion open. Search is on by default,
  so this holds on every deployment that does not set `false`.
- A Page whose documents its host cannot open is never indexed. A shared
  row pushed before that shows no text. An owned one still shows its snippet
  to its owner, since an owned hit wakes no Page object; opening it shows the
  refusal.
- A Project's content document is in its owner's index and is never shown:
  the Catalog does not list it as a Page. Each push for it makes the sweep
  ask its host once more at the next comparison.
- Turning search back on under the same label marks nothing: a listed row
  keeps whatever the off period left behind until its host next pushes.
  Only the sweep of unlisted rows runs. Unsetting `false` returns to the
  label `1`, so it is the same label for a deployment that never set
  another.
- Nothing here has run on Cloudflare. Search is on by default, so the first
  Cloudflare deploy of this build is also the first run of Durable Object
  SQL, FTS5 and the Catalog's alarm there, under real load, for every
  account that searches.
- A new label asks every Page's host again for each account that searches.
- A host evicted before its trailing content flush loses up to a minute of
  edits from the index until the Page is next loaded, when the changed heads
  queue a pass.
- The library shows at most ten body hits and has no Load more for them.
  The Browse picker searches titles only.

## Findings

### FTS5 works on celld 0.6.3

Every FTS5 case passes through D1 and through Durable Object SQL: both
tokenizers, external-content tables kept in step by triggers, multi-row writes
through `json_each`, `bm25`, `snippet`, batch rollback, and the `optimize`,
`rebuild` and `integrity-check` commands. celld's authorizer refuses
`sqlite_version()`, so the probe exits 2 on that case alone.

### Size and time

Corpus: 110 repository Markdown files, 1,406 sections, 1.7 MB of text, about 13
sections per Page. Measured on a development Mac.

| Run | Index size | Write per Page (p50) | Query p50 / p95 |
| --- | --- | --- | --- |
| 110 Pages, SQLite | 7.6 MB | 1.3 ms | 1.4 / 2.2 ms |
| 110 Pages, celld D1 over HTTP | 7.6 MB | 11 ms | 1.9 / 2.8 ms |
| 5,000 Pages, SQLite | 232 MB for 77 MB of text | 1.4 ms | 19 / 68 ms |

The 5,000-Page corpus repeats the same docs 45 times, so common-word counts
are inflated.

### Query cost follows global matches

FTS5 scores every row that matches a term, then the join drops the rows the
caller can't read. A common word costs the same for a reader of 18 Pages as
for a reader of all of them. A partitioned index removes this.

### Pages reached through a Project are missing

No code writes a `pages_catalog_access` row for a principal who reaches a Page
only through Project membership. `accessRows` in `catalog-index.mjs` reads the
owner, the direct access list and observed link-audience readers. It never
reads Project access. `list_pages` with `project_id` covers members by a
different path, through the Project object and the owner's Catalog. A search
joined on `pages_catalog_access` never returns those Pages.

### `porter unicode61` over `trigram`

Trigram finds substrings such as `ted_at`. It returns nothing for a
two-character query such as `D1`, and it is larger. At 5,000 Pages its index
alone is 283 MB, against 232 MB for the `porter` rows and index together.

### Smaller findings

- On celld, the storage log grew about 0.5 MB for each Page written. The cause
  is not known.
- Two repository docs fail Pages' Markdown import, one for raw HTML and one for
  a ragged table. They are outside the corpus.
- Link targets are not indexed. Readers don't see them, and URL tokens match
  almost every Page.

## Where the index lives

The Page host sees every change. Its content-activity flush runs at most once
a minute per Page with the document loaded, and it already calls the owner's
Catalog object on each flush. The Catalog (one per account) and the Project
object are SQLite-backed classes
([worker-shape.mjs](../../apps/pages/scripts/worker-shape.mjs)), so either can
hold an FTS5 index without a new class.

A search should read an index. It should not wake Page objects to find
candidates.

| Shape | Read | Write |
| --- | --- | --- |
| One index per user | One object | Each flush writes to every reader's index |
| One index per audience (a user's own Pages, a Project) | One object per audience the caller belongs to | Each flush writes once |

The current leaning is one index per user, in the Catalog. It fits the need
above, and the Catalog already holds each account's `page/` and `shared/`
entries.

Its cost is a large audience. A Project with 200 members means 200 writes per
flush, and a backfill when a member joins. The usual answer is to write into
each reader's index for small audiences and merge at read time for large ones.
Where that line sits is open.

## Vectors, images and charts

- A chart in Pages is a Vega-Lite spec over a Parquet source. Its title,
  fields, mark and column names are already text.
- An image has alt text. A caption or an embedding can be computed once per
  upload.
- Models exist that embed text and images into one space. Which of them
  Cloudflare hosts was not checked. celld has no model endpoint.

Sizing, with the assumptions stated: 13 sections per Page, 250 Pages a month
from one heavy user, and a 384-dimension vector at one byte per dimension.
That is about 39,000 vectors and 15 MB a year for that user. Comparing a query
against every vector in one user's index works at that size, and the index
object must hold the vectors in memory while it is warm. It stops working
somewhere in the hundreds of thousands of vectors. Plan for a swap to an
approximate index. The 250-Page quota is provisional and is not a ceiling to
design against.

## Cloudflare

celld follows Cloudflare's Workers surface, so a feature celld accepts is
taken as supported on Cloudflare. Nothing here was run on Cloudflare itself.

- Cloudflare's
  [SQLite storage API page](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
  lists FTS5, with `fts5vocab`, among the extensions a Durable Object
  supports. It says a write to a virtual table counts toward rows written.
- Its [limits page](https://developers.cloudflare.com/durable-objects/platform/limits/)
  gives 10 GB of storage for one object on the paid plan, a 100 KB statement
  and 100 bound parameters. At three times the text size, 10 GB holds about
  3 GB of Page text for one account.
- celld's [D1 page](https://celld.dev/docs/services/d1) names the `fts5` and
  `fts5vocab` virtual tables as allowed. Its Durable Objects page does not
  mention FTS5; the probe and the per-user harness are the evidence there.

celld's compatibility page lists a `sqlite_vec` flag. It was not tried. It
bears on where vectors are stored later.

## Decisions

Made 2026-11-29.

1. **One index per user comes first.** A per-audience index is not built now.
   Searching inside one Project is a case the design has to serve.
2. **Recency and "I touched this" enter the ranking.** A person can also sort
   the matches instead of taking the ranked order.
3. **Every Page is indexed, whether or not it is edited again.** Pages that
   exist before search ships get a backfill.
4. **Comments are not searched.** The index holds Page titles and bodies.
5. **The D1 prototype is a prototype.** It is not kept as a fallback or a
   second path beside the per-user index. It was deleted with the first
   wiring.

Made 2026-11-30.

6. **Wire the smallest usable slice.** Page host pushes, a search route with
   the access check, and a backfill, behind one setting,
   `PAGES_SEARCH_INDEX`. Opens, Project members and link-audience readers come later.
7. **Search is its own MCP tool, `search_pages`.** Not a mode on
   `list_pages`. It takes five arguments, each with one meaning, and returns
   ranked Pages with passages and no cursor. A mode would have left seven of
   `list_pages`' eleven arguments without meaning and put two result shapes
   under one name, and the portable schema subset cannot say "only in this
   mode". The cost is one more tool and about 1.2 KB on 24 KB of tool
   definitions. The tool is listed only where search is on. Its
   description is short, like the other tools'; the detail an agent needs is
   in a guide at `/llms/search.txt`
   ([agent-search-guide.mjs](../../apps/pages/agent-search-guide.mjs)),
   which `/llms.txt` links only where search is on.
8. **Body-text search is on by default.** A deployment that does not set
   `PAGES_SEARCH_INDEX` runs search under the label `1`. An explicit
   `false` turns it off, as do `0`, `off` and `no`. An invalid value is off
   too, so a typo never runs under the default label.

## Open questions

1. **The viewer.** The library's search box lists by title through
   `list_pages` and, for a non-empty query, asks `search_pages` for ten
   results in step with it. Pages with a section match show above the rows
   with their heading trail and marked snippet, and open at the heading.
   Title-only hits stay with the title listing. Still open: a search inside a
   Page, body hits in the Browse picker, and ranking body and title hits as
   one list.
2. **A Project's Pages for members.** The design searches the Project owner's
   index at read time, with the Page ids from the owner's location scan. The
   member's Catalog has to learn which Projects to ask and who owns them, and
   the Project object has to confirm membership, as it does for a listing.
3. **Recording activity.** Who tells a person's Catalog that they opened or
   edited a Page, and how often? An open already passes through the Page host
   with the person's identity. `page_activity` is a new stored fact about a
   person.
4. **Link-audience readers.** They get rows from no path.
