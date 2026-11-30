# Indexed search for Pages

**Status:** Research and a prototype, 2026-11-29. Scope is decided (see
[Decisions](#decisions)); the architecture is not. The prototype is in the tree
and nothing calls it. Search in Pages is still title-only.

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

## The prototype

| File | What it does |
| --- | --- |
| [celld-fts5-probe.mjs](../../apps/pages/scripts/celld-fts5-probe.mjs) | Runs FTS5 through a D1 binding and through Durable Object SQL on celld. |
| [search-sections.mjs](../../apps/pages/model/search-sections.mjs) | Projects a loaded Page into search rows, one per heading-to-heading section, with the anchors and node ids `read_page` reports. |
| [search-index.mjs](../../apps/pages/worker/search-index.mjs) | The `pages_catalog_search_*` projection in D1: a fenced per-Page write that rewrites only changed sections, a removal, and `searchPages`. |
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
taken as supported on Cloudflare. celld's
[D1 page](https://celld.dev/docs/services/d1) names the `fts5` and `fts5vocab`
virtual tables as allowed. Its Durable Objects page does not mention FTS5; the
probe is the evidence there. Nothing here was run on Cloudflare itself.

Still not known:

- Whether a D1 export accepts a database that holds virtual tables.
- What D1 bills for an FTS5 write.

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

1. How do a Project's Pages reach a member's search? The Page host holds no
   member list, and the Project object calls neither Pages nor Catalogs. A
   Project's owner owns every Page in it, so the owner's index already holds
   them. Two shapes: copy rows into each member's index, or have a member's
   search also ask each Project owner's Catalog, the way `list_pages` with
   `project_id` reaches Project Pages today.
2. What happens when a person gains or loses access to a Page shared with them
   directly?
3. Which per-person facts feed the ranking, and where do they live? The
   Catalog has `content_updated_at`. The Page host knows who wrote each
   change. Nothing records who opened a Page.
4. What drives the backfill, and what re-indexes every Page when the section
   builder's version changes?
5. Is search a new MCP tool, or `list_pages` with a body-text mode? Pages has
   22 tools. `list_pages` has 11 arguments, a cursor and three sorts, and
   returns Pages; a search returns ranked passages.
