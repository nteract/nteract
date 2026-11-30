# Indexed search for Pages

**Status:** Research and two prototypes, 2026-11-29. Scope is decided (see
[Decisions](#decisions)). The per-user index is built and measured in a
Durable Object on celld; how it is wired into the Page host and the Catalog is
not decided. Nothing calls either prototype. Search in Pages is still
title-only.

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

| File | What it does |
| --- | --- |
| [celld-fts5-probe.mjs](../../apps/pages/scripts/celld-fts5-probe.mjs) | Runs FTS5 through a D1 binding and through Durable Object SQL on celld. |
| [search-sections.mjs](../../apps/pages/model/search-sections.mjs) | Projects a loaded Page into search rows, one per heading-to-heading section, with the anchors and node ids `read_page` reports. |
| [search-index.mjs](../../apps/pages/worker/search-index.mjs) | The `pages_catalog_search_*` projection in D1: a fenced per-Page write that rewrites only changed sections, a removal, and `searchPages`. |
| [search-text.mjs](../../apps/pages/worker/search-text.mjs) | What both prototypes share: the query parser, the text cleaner, the limits, weights and snippet marks. |
| [search-prototype.mjs](../../apps/pages/scripts/search-prototype.mjs) | Imports the repository's Markdown docs as real Pages, then times writes and queries. `--celld` uses celld's D1; `--scale N` replicates the corpus. |

Run from `apps/pages`:

```bash
node scripts/celld-fts5-probe.mjs
node scripts/search-prototype.mjs
node scripts/search-prototype.mjs --celld
node scripts/search-prototype.mjs --scale 5000
```

`searchPages` returns candidates. A caller must have each Page's host confirm
access before it returns a title, heading or snippet. User text never reaches
`MATCH` raw: a small parser turns it into quoted FTS5 terms.

## The per-user index prototype

One index per account, in the SQLite storage of that account's Catalog
object. It is the first Durable Object SQL in Pages.

| File | What it does |
| --- | --- |
| [user-search-index.mjs](../../apps/pages/worker/user-search-index.mjs) | The index: tables, a fenced push, a fenced removal, activity, `searchIndex` and `mergeHits`. |
| [search-push.mjs](../../apps/pages/worker/search-push.mjs) | The Page host's side, with no I/O: who receives a Page's rows, who gets a removal, and what one push carries. |
| [object-sql-schema.mjs](../../apps/pages/worker/object-sql-schema.mjs) | Versioned migrations for Durable Object SQL, the twin of `d1-schema.mjs`. |
| [sqlite-object.mjs](../../apps/pages/test/sqlite-object.mjs) | A test double for `ctx.storage.sql` and `transactionSync` on `node:sqlite`. |
| [user-search-prototype.mjs](../../apps/pages/scripts/user-search-prototype.mjs) | Runs the index in a real Durable Object under celld with two accounts and a Project, and times it. |

```bash
node scripts/user-search-prototype.mjs
node scripts/user-search-prototype.mjs --scale 2000
```

### What it holds

- `search_sections` and `search_fts` hold the text. They are a projection:
  Page hosts can rebuild them.
- `search_pages` holds one row for each Page with its revisions. Those rows
  and the tombstones are not rebuildable, because no Page host re-sends a
  removal. A rebuild clears the text and keeps them.
- `page_activity` is normative: when this account's person last edited and
  last opened each Page. It has its own migration chain, so clearing the
  projection never touches it. A row can name a Page whose text is in another
  account's index.

### How a Page's rows arrive

The recipients are the owner and each person the Page is shared with
directly, the same list the title projection delivers to. A direct share
holds at most 100 people.

A push names every section of the Page in order by its hash and carries text
only for the rows the host believes the recipient lacks. The recipient answers
with the keys it is missing, and the host sends those. A host that was just
loaded sends the order alone. The same exchange serves a flush, a new share
and the backfill.

A push carries three revisions from the Page host: its access revision, its
lifecycle revision, and a push revision the host raises each time the Page's
search rows change. The index refuses a push that is behind on any of them. A
removal carries the access and lifecycle revisions and no content. It leaves a
tombstone with those revisions and nothing else, so a push that was already on
its way cannot bring the Page back; a later grant or a restore, at a higher
revision, can. Trash removes a Page from every index.

The content time feeds recency and orders nothing. A Page that was never
edited has none and is indexed without one. A time ahead of the clock is
refused, as the Catalog's title projection refuses it.

### How a Project's Pages are searched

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

### Limits of the prototype

- Recency lifts a Page about 20 text positions. A Page touched today with a
  much weaker match stays below.
- Each index's first hit scores alike. A member's own small index places its
  Pages near the top of a merge with a large Project.
- A tombstone stays for every Page removed from an index, and a marker for
  every purged Page a person had touched.
- The Page host does not yet keep a push revision. It has to store one beside
  its content time.
- A person who reaches a Page only through a link audience (a company domain
  or an organization grant) is not a recipient.
- Nothing calls `recordPageActivity`. The Page host knows who wrote each
  change. It does not yet tell anyone's Catalog that a person opened a Page.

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
   second path beside the per-user index.

## Open questions

The prototype takes a position on the first four. None of it is wired, so
each is still a choice.

1. **A Project's Pages.** The prototype searches the Project owner's index at
   read time, with the Page ids from the owner's location scan. The member's
   Catalog has to learn which Projects to ask and who owns them, and the
   Project object has to confirm membership, as it does for a listing.
2. **Access changes on a direct share.** A grant sends the order and the new
   reader's index answers with every key. A revoke sends a removal. The Page
   host has to send both when its access list changes. A row that outlives its
   access is still only a candidate: a shared hit is confirmed with its Page
   host before anything is shown, which wakes at most one Page object per
   shared hit returned.
3. **Recording activity.** Who tells a person's Catalog that they opened or
   edited a Page, and how often? An open already passes through the Page host
   with the person's identity. `page_activity` is a new stored fact about a
   person.
4. **The backfill.** `pagesToIndex` answers which Pages lack current rows.
   What walks an account's Pages, how fast, and what wakes each Page host to
   push is not built. A change to the section builder's version reuses the
   same pass.
5. **Link-audience readers.** They get rows from neither path above.
6. **The tool.** A new MCP tool, or `list_pages` with a body-text mode? Pages
   has 22 tools. `list_pages` has 11 arguments, a cursor and three sorts, and
   returns Pages; a search returns ranked passages with no stable cursor.
7. **Where a search runs in the Catalog.** Most Catalog requests wait in its
   serial queue. A search is a synchronous read and could skip it, as the
   location and card requests do.
