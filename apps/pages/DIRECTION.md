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
| Host | One host per document family: a Page's host holds the Page, its comments, its sources and its views documents | Identity, access, admission, persistence, receipts |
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
writes spans back ([model/wordgard-doc.ts](model/wordgard-doc.ts)). Comments
live in their own document (`pages.comments` format 2) and anchor to the Page
with cursors.

To people and agents, a Page is one flow of nodes: paragraphs, headings,
lists, images, views and dataframes in order. Blocks are an internal storage
detail that keeps per-block work bounded: resolving 1,000 paragraphs costs 3 ms
in blocks of 100 versus 33 ms in one block (3 ms versus 350 ms at 10,000), and
structural block rewrites scale with block size. Blocks are hidden from the
agent contract (no block IDs are addressed or returned). Unanchored agent
appends and prepends already start a new block once the edge block passes
`MAX_FLOW_BLOCK_LENGTH` (16,384 UTF-16 units,
[model/flow-placement.ts](model/flow-placement.ts)); existing text is never
split automatically, and multi-block Pages need no migration.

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

1. **Agent writes merge at older heads.** Today the host applies every edit at
   current heads. A batch of `replace_match`, `format_match`, `set_node` and
   inserts applies past a changed revision: each passage is proved unchanged
   since the heads the agent read, and each insert's anchor is proved to still
   stand. Every other batch needs the current revision. Needs its own design
   so moves, deletes, `replace_nodes` and image changes apply at the heads the
   agent read, merge with newer work, and report the merged result for touched
   nodes. Because requests already name the revision handle, this changes no
   request shape.
2. **Editor tree-carry and bounded block storage.** The host reads each block
   once per batch ([model/block-reads.ts](model/block-reads.ts)). In the editor
   ([viewer/wordgard-binding.ts](viewer/wordgard-binding.ts)), plain typing,
   inline formatting (`plain` branch), and hard line breaks (`singleLineBreak`)
   already carry the in-memory tree with zero `A.spans` reads, and hierarchical
   projection diffs ([viewer/wordgard-projection.ts](viewer/wordgard-projection.ts))
   reuse untouched subtrees. General structural writes (Enter/splits, headings,
   lists, tables, cross-node deletes) still read `A.spans` once via
   `updateSpansExactly` (twice on pure whole-node deletes) because
   `A.updateSpans` can misstore markers when writing an in-memory decoded tree.
   Carry the editor's tree through structural writes once marker storage no
   longer needs that re-read, and keep blocks as the bounded storage unit:
   unanchored agent appends/prepends already start a new block past 16,384
   UTF-16 units ([model/flow-placement.ts](model/flow-placement.ts)); never
   split existing text automatically (splitting detaches comments on the moved
   tail and drops in-flight edits).
   - **Per-Page passage limits:** Passage operations cap block size at 262,144
     UTF-16 units ([model/replace-match.ts](model/replace-match.ts)).
     `guardPassageEdits` ([model/passage-edits.ts](model/passage-edits.ts))
     skips `revisionSnapshot` and `A.diff` at the same revision and dry-runs
     standard passage batches in memory, falling back to `A.clone(current)`
     only for marker repair, short-row padding, or same-block `set_node`/column
     interaction; stale-revision checks still snapshot via
     `A.clone(A.view(...))`. In-place inserts, `replace_nodes` and `move_nodes`
     share a 3,000,000-unit per-batch read budget
     ([model/insert-in-place.ts](model/insert-in-place.ts)).
3. **Cross-block seams.** Blocks are hidden from the agent contract, so multi-block
   Pages need no migration and the host never joins blocks on its own. Because
   agent appends now split at 16,384 UTF-16 units, long agent-authored Pages
   hit multiple `<WordgardEditor>` instances in the browser. Fix the seams that
   still stop at an internal block edge:
   - Allow browser selections, comment selections (`model/comments.ts`
     `selectionContext` currently detaches when `a.blockId !== b.blockId`),
     arrow navigation, Backspace/Delete, and `Mod-A` to cross an internal block
     edge.
   - Start a new block on browser append (`writingContinuation`) when the last
     block grows past `MAX_FLOW_BLOCK_LENGTH`, keeping existing nodes and
     comment anchors untouched.
4. **Harden `move_nodes`.** Block-ID agent addressing is retired from the agent
   contract so the block key stays internal to storage, sync, presence wire,
   and the comments document. Page edits and companion comment-anchor rewrites
   now commit in a single journal entry ([worker/mutations.ts](worker/mutations.ts)).
   - **Open details on `move_nodes`:** (a) Run a concurrent-writer eval
     alongside browser typing, comments, and agent passage edits into moved
     nodes; (b) decide whether a move crossing a comment thread's edge should
     refuse instead of detaching and reporting it.
5. **Older-format read-only serving and in-place upgrade.** Host records stamp
   `documentFormats`, and the viewer keeps cached copies readable and copyable
   when a format is refused ([viewer/format-gate.ts](viewer/format-gate.ts)).
   Remaining: host read-only serving for older formats after format 3, and the
   owner's one-action in-place upgrade that writes a new document from the old
   one under the same Page.
6. **Second document type.** Plain sync already runs on the document-type
   boundary ([worker/document-modules.ts](worker/document-modules.ts)), with
   `pages.page`, `pages.comments`, `pages.sources`
   ([model/sources-doc.ts](model/sources-doc.ts)), and `pages.view`
   ([model/view-doc.ts](model/view-doc.ts)) as its first modules.
   Notebook documents (`NotebookDoc`, `RuntimeStateDoc`, `CommsDoc`,
   `CommentsDoc`) are the next cross-product types to host on this boundary.

### Delete

| When | What | Why it can go |
| --- | --- | --- |
| Any time | A snapshot file with no regenerate command, or a test that compares against a fixed commit | It pins code that no longer exists and cannot follow an intended change |
| Once no deployed target binds it | The `PageRecords` declaration and binding, `recordStorage` stamps and guards, `model/stored-form.ts` | Legacy format-1 guards. `PageRecords` already has an empty body and nothing calls it; removing it takes a `deleted_classes` migration |

Keep tests that state behavior: concurrent edits, comment anchors, access
decisions, receipts, persistence and recovery, and the property tests.
`model/node-addresses.golden.json` stays: it has a regenerate command and
records the node addresses agents use.

## Rules for the work

- **Format 3 is the format production starts on.** Before production, a
  deployment changes format by deleting its old Pages and Projects (Trash and
  purge, then `delete_project`; sign-ins, grants and secrets stay). Once
  people's documents are in format 3, never empty a target that holds them.
- **Additive changes stay in the document.** A Page created by an earlier
  build stays editable when the current build supports its format and
  features. For the other direction, check what an older editor does with
  new content. If it can safely preserve optional formatting such as text
  color, no feature stamp is needed. If editing requires understanding the
  addition, stamp the feature on first use. Builds missing that feature open
  the affected Page read-only.
- **Structural changes get a new format number.** Write a new document from
  the old one, following
  [schema evolution and genesis](../../docs/adr/schema-evolution-and-genesis.md).
  When a new format supersedes format 3, the plan is to serve older-format
  Pages read-only, with copying available and a one-action upgrade for the
  owner under the same Page.
- **A Project moves by copy, through the agent edge.**
  `scripts/project-transfer.mjs` reads a Project from one target's `/mcp` and
  writes it to another's, copying content, titles, images, dataframes and the
  Page tree (not comments, sources, views, sharing, Trash or history). Copying
  is optional and not a gate.
- **A deployment from the release package belongs to its operator.** It takes
  builds of `main` and can hold documents people use.
  Do not reset it or delete from it. Any change on `main` that stops a stored
  document from opening says so in its PR.
- **Re-anchoring is a host write.** A peer may move a thread's anchor only if
  it wrote the thread ([model/comment-authority.ts](model/comment-authority.ts)).
  A move puts the anchor on the same text at its new place as a host
  write for the same request.
- **A request carries nothing the host already knows.** Count a tool call's
  envelope as part of its cost; never send signed copies of account, document
  or scope back to the host.
- **A retry of a write that landed returns its receipt.** An agent never learns
  from a refusal that its own write landed.
- **A revision handle belongs to a document, not to a Page.** Each document's
  host issues its own handles (`r<n>`, `c<n>`, `s<n>`, and `view_revision` on
  view receipts). Handles are for the agent edge; browsers sync with Automerge
  heads.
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
