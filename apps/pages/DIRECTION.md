# Pages direction

Where another document disagrees, this one wins.
[REFERENCE.md](REFERENCE.md) describes what the code does today.

## Destination

Pages becomes one document type in a service for shared work between people
and agents. A Page is a rich document. The notebook documents are the next
types: `NotebookDoc`, `RuntimeStateDoc`, `CommsDoc` and `CommentsDoc` keep the
shapes they have in nteract. The service has no settled name. Its source
stays in this directory of the nteract monorepo.

| Layer | Owner | Rule |
| --- | --- | --- |
| Topology | Hub and spoke | The host holds the auditable record. No peer-to-peer sync |
| Offline work | Each client's local replica | Edits made offline merge when the client reconnects |
| Stored content | Automerge documents | The only source of truth for document content. No stored Markdown. Page tags are not content: they live only in D1 ([Where state lives](DEPLOYMENT.md#where-state-lives)) |
| Sync | Plain Automerge sync messages over a WebSocket | No Repo layer, no Subduction |
| Host | One host per document family: a Page's host holds the Page, its comments and its sources documents | Identity, access, admission, persistence, receipts |
| Document type | A type module: `type` plus integer `format` | Genesis, admission checks, projections for readers |
| Rich text | Wordgard tree, memory only | Decoded from Automerge spans. No ProseMirror |
| Change flow | Automerge bytes, then patches, then a projection stream, then views | The same shape as nteract notebooks. Derived state lives in RxJS streams outside React |
| Agent edge | HTTP and MCP tools | Markdown and outline are projections. Writes are node operations |

The host does not need to understand a document's content to sync it. It asks
the type module whether a change is admissible. That boundary is what lets a
second document type arrive without a second host.

## The Page model

A Page document (`pages.page` format 3) holds a map of blocks keyed by stable
ID. A block stores a fractional `position` and one Automerge text object,
`richText`. Structure lives in that text as flat markers; formatting lives in
marks. Every written node opens with its marker, so its `node_id` is the cursor
on that marker. `decode(spans)` builds the Wordgard tree and `encode(tree)`
writes spans back ([model/wordgard-doc.mjs](model/wordgard-doc.mjs)). Comments
live in their own document (`pages.comments` format 2) and anchor to the Page
with cursors.

To people and agents, a Page is one flow of nodes: paragraphs, headings,
lists, images, views and dataframes in order. Blocks are a storage detail. A
Page made in the browser or built by agent appends already stays in one block.

Merge invariants every reader follows:

- **Unmarked text from concurrent merges:** Deleting a paragraph while another
  peer types or inserts an image can leave unmarked content. Unmarked content
  continues the preceding node in scope when that node can hold it (code blocks
  hold text and line breaks; other textblocks hold all inline nodes; leaves
  such as rules and dataframes hold nothing). Otherwise it opens an unmarked
  paragraph (or table row and cell) with `node_id: null`. The next host write
  or user edit inside that paragraph marks it.
- **Deleted container markers:** If a merge deletes a container's marker while
  a child survives, readers reconstruct the container from the child's
  `parents`, name it by that child's marker, and never restore the deleted
  marker.

## Open work

1. **Sync without `automerge-repo`.** Pages still uses the Repo package for
   CBOR, document ID helpers, record sizing, the Sedimentree backend interface
   in [sync/backend.mjs](sync/backend.mjs), and one `Repo` in the browser
   session. Replace those with direct Automerge calls and drop the pinned
   upstream checkout and its patches. Presence stays as it is: selections and
   agent progress travel as `eph` frames that the host relays and stamps with
   the sender ([sync/wire.mjs](sync/wire.mjs)).
2. **Agent writes merge at older heads.** Today the host applies every edit at
   current heads; `conflict_scope: "target"` only proves a passage unchanged
   since the heads the agent read, and only for `replace_match`, `format_match`
   and `set_node`. Needs its own design so moves, inserts, deletes,
   `replace_nodes` and image changes apply at the heads the agent read, merge
   with newer work, and report the merged result for touched nodes. Because
   requests already name the revision handle, this changes no request shape.
3. **Editor tree-carry on large single-block Pages.** The host reads each block
   once per batch ([model/block-reads.mjs](model/block-reads.mjs)), but the
   editor still re-reads the whole block for every structural or formatting
   write ([viewer/wordgard-binding.mjs](viewer/wordgard-binding.mjs)): one
   block of ~115 KB costs ~199 ms per line break (17 ms at 16 KB), with
   `A.spans` alone costing ~80 ms on 100,000 units and called twice per
   structural write. Carry the editor's tree through structural and formatting
   writes as it already does for typing, then re-measure. If a measured Page
   still needs it, start a new block on append only; never split existing text
   automatically (splitting detaches comments on the moved tail and drops
   in-flight edits).
   - **Per-Page passage limits:** Passage operations cap block size at 262,144
     UTF-16 units ([model/replace-match.mjs](model/replace-match.mjs)). Raising
     that waits on a target-scope guard
     ([model/passage-edits.mjs](model/passage-edits.mjs)) that does not clone
     the whole document. In-place inserts, `replace_nodes` and `move_nodes`
     share a 3,000,000-unit per-batch read budget
     ([model/insert-in-place.mjs](model/insert-in-place.mjs)).
4. **Explicit multi-block join.** Writing later blocks into the first deletes
   their text objects, so in-flight edits to them are lost, offline comments
   detach, and their nodes get new ids. The host never joins on its own. Add an
   explicit join action (a content edit inside format 3, not a format change)
   that refuses at a stale revision, rewrites visible comment anchors as a host
   write, and returns the new ids. Multi-block Pages nobody joins stay readable
   and editable node by node.
5. **Retire the three legacy block operations.** With in-place inserts,
   `replace_nodes`, range `delete_node`, and `move_nodes` in place, the node
   contract covers every edit. Move `scripts/project-transfer.mjs` off
   `replace_block_markdown` and `delete_block`, then remove
   `replace_block_markdown`, `delete_block`, `move_block` and block-ID
   addressing from the agent contract. The block key stays internal to storage,
   sync, presence and the comments document.
   - **Open details on `move_nodes`:** (a) Journal Page and comment-anchor
     rewrites in one entry to close the restart window between the two writes;
     (b) run a concurrent-writer eval alongside typing into moved nodes;
     (c) decide whether a move crossing a comment thread's edge should refuse
     instead of detaching and reporting it.
6. **Older-format read-only serving and in-place upgrade.** Host records stamp
   `documentFormats`, and the viewer keeps cached copies readable and copyable
   when a format is refused ([viewer/format-gate.mjs](viewer/format-gate.mjs)).
   Remaining: host read-only serving for older formats after format 3, and the
   owner's one-action in-place upgrade that writes a new document from the old
   one under the same Page.
7. **Second document type.** Plain sync already runs on the document-type
   boundary ([worker/document-modules.mjs](worker/document-modules.mjs)), with
   `pages.page`, `pages.comments`, and `pages.sources`
   ([model/sources-doc.mjs](model/sources-doc.mjs)) as its first modules.
   Notebook documents (`NotebookDoc`, `RuntimeStateDoc`, `CommsDoc`,
   `CommentsDoc`) are the next types to host on this boundary.

### Delete

| When | What | Why it can go |
| --- | --- | --- |
| Any time | A snapshot file with no regenerate command, or a test that compares against a fixed commit | It pins code that no longer exists and cannot follow an intended change |
| Once no deployed target binds it | The `PageRecords` declaration and binding, `recordStorage` stamps and guards, `stored-form.mjs` | Legacy format-1 guards. `PageRecords` already has an empty body and nothing calls it; removing it takes a `deleted_classes` migration |
| With step 5 above | `replace_block_markdown`, `delete_block`, `move_block` and block-ID agent addressing | Replaced by `replace_nodes`, range `delete_node`, `move_nodes`, and in-place inserts |

Keep tests that state behavior: concurrent edits, comment anchors, access
decisions, receipts, persistence and recovery, and the property tests.
`model/node-addresses.golden.json` stays: it has a regenerate command and
records the node addresses agents use.

## Rules for the work

- **Format 3 is the format production starts on.** Before production, a demo
  target changes format by deleting its old Pages and Projects (Trash and
  purge, then `delete_project`; sign-ins, grants and secrets stay). Once
  people's documents are in format 3, no target that holds them is emptied: a
  later stored change is additive under a schema feature, or a new format
  number with a new document written from the old one.
- **After format 3, older Pages stay readable and owners upgrade them in
  place.** An older-format Page opens read-only (readable and copyable, not
  editable), and its owner upgrades it with one action under the same Page.
- **Additive changes stay in the document. Structural changes get a new
  document.** New keys and node types layer onto existing documents, and
  readers keep what they do not understand. Structural reshapes take a new
  format number and a new document, following
  [schema evolution and genesis](../../docs/adr/schema-evolution-and-genesis.md).
- **A Project moves by copy, through the agent edge.**
  `scripts/project-transfer.mjs` reads a Project from one target's `/mcp` and
  writes it to another's, copying content, titles, images, dataframes and the
  Page tree (not comments, sharing, Trash or history). Copying is optional and
  not a gate.
- **The targets in this list are demos.** Keep this list current.

  | Target | Host | State |
  | --- | --- | --- |
  | `page10` | lab1 | Preview. Deployed from `main` automatically. Reset freely |
  | `pages2` (`page2.runtimed.run`) | lab2 | Demo. Reset freely |
  | `page11` | lab2 | Profile in source only; nothing is deployed |
  | `page12` (`page12.runtimed.run`) | lab2 | Demo. Format 3 / 2 (`pages.page` 3, `pages.comments` 2). Reset freely |
- **A deployment from the release package belongs to its operator.** It is not
  in the list above, takes builds of `main`, and can hold documents people use.
  Do not reset it or delete from it. Any change on `main` that stops a stored
  document from opening says so in its PR.
- **Re-anchoring is a host write.** A peer may move a thread's anchor only if
  it wrote the thread ([model/comment-authority.mjs](model/comment-authority.mjs)).
  A move or join puts the anchor on the same text at its new place as a host
  write for the same request.
- **A request carries nothing the host already knows.** Count a tool call's
  envelope as part of its cost; never send signed copies of account, document
  or scope back to the host.
- **A retry of a write that landed returns its receipt.** An agent never learns
  from a refusal that its own write landed.
- **A revision handle belongs to a document, not to a Page.** Each document's
  host issues its own handles (`r<n>`, `c<n>`, `s<n>`). Handles are for the
  agent edge; browsers sync with Automerge heads.
- **Tool schemas stay in a portable JSON Schema subset.** No `oneOf`, `anyOf`,
  `allOf`, `const` or `$ref`; enforced by test.
- **No parity work.** No byte-for-byte comparison with an earlier encoder, no
  compatibility matrix, no readiness program. Fix bugs with behavioral tests.
- **Bring a choice to the maintainer** when it changes what people can do, who
  can reach the service, where it runs, or what happens to existing documents.
  Decide the rest in the pull request.

## Not decided

- The runtime and account system of the production service, its name, and
  whether its source moves to another repository.
- What a client keeps when the host refuses its offline edits (e.g. revoked
  access or format change).
- Whether Pages supports an aside, and its Markdown form (until settled, paste
  unwraps an aside and stored asides read as a notice followed by content).
- How a Page shows notebook work: static output in a report, or a live cell
  that runs (`runtimed` keeps kernels, execution and outputs either way).
- Whether a document type's genesis is fixed the way the notebook's is.
- Whether the span codec and agent projections move to Rust compiled to WASM
  (admission checks and Markdown/outline projections are the first candidates).
- How marker nesting merges. Marker `parents` stays a list: concurrent parent
  changes can still merge into parents neither writer wrote, though every
  reader draws any stored spans without throwing and the next write stores what
  they drew ([model/merge-readers.test.mjs](model/merge-readers.test.mjs)).
