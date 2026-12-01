# Upstream integration lane

[Pages](README.md) builds the `automerge-repo` package at Repo revision
`afec0444191a5a662e065f24193bef58ab07122a`, against the Automerge build
`package.json` pins (nteract's 3.5.0 build; see the [README](README.md)). It
requires Node >=22.13, Git, and pnpm.

```sh
pnpm install            # from the repository root
pnpm run setup          # from apps/pages
pnpm test
```

Run `pnpm run setup` from this directory after installing workspace dependencies
from the repository root. Setup fetches the exact public upstream commit into
`.source-cache`, copies the package into ignored `upstream/`, applies the
source-hash-checked patches in `patch-upstream.mjs`, compiles the TypeScript
package, and links it at `node_modules/@automerge/automerge-repo`.
`upstream-provenance.json` records the revision and before / after hashes of
every patched file. Setup also materializes a writable local copy of Wordgard
0.7.0 at `node_modules/wordgard` and applies the source-hash-checked fixes in
`patch-wordgard.mjs` without mutating pnpm's store. `test/patch-wordgard.test.mjs`
verifies the patched Wordgard install and `test/setup.test.mjs` covers `setup.mjs`.

Pages syncs with plain Automerge sync messages through its own
`SedimentreeBackend`, `AutomergeSyncBackend` (`sync/backend.mjs`).
`pnpm run test:contract` runs Repo 3's backend contract against it.

## DocumentDelegate

`patch-document-delegate.mjs` changes `DocumentDelegate` in two places:

- **Materialized-frontier readiness:** When `local-load-complete` arrives, every
  local record has already been applied. If a local checkpoint head has not
  materialized, it depends on a change this replica does not store, and upstream
  waited for it forever. Checkpoint construction drops stored records that other
  stored commits reference, so in a diamond with one branch lost the only tip is
  the unapplied merge.
- **Patched readiness rule:** The delegate becomes ready on the document's
  materialized frontier (`A.getHeads`), not on filtered checkpoint tips. If
  nothing applied, the lookup becomes unavailable once no source can supply
  more. Unapplied changes stay queued in the Automerge document and apply if a
  peer or journaled intent supplies their dependencies; nothing stored is
  discarded. Network checkpoints keep upstream semantics.
- **Skip redundant metadata rescans:** An incoming `records` event rescans the
  document's record metadata only when it moves the heads. The covering
  representation is a function of the applied history named by the heads, so
  records the replica already holds or that wait on a missing dependency leave
  it unchanged and skip the whole-document `getRecordMetadata` rescan.

## Document records

`patch-document-record.mjs` adds a third record kind a backend may deliver to
Repo: `{ kind: "document", heads, blob }`, where `blob` is one complete
Automerge document chunk (`A.save()`). Pages carries this patch rather than
proposing it upstream.

- **Why the record kind exists:** Pages' plain Automerge sync backend (`sync/`)
  holds whole documents as `A.save()` chunks, and the sync reply to a cold
  client already carries one. Without this kind, the chunk reached Repo as a
  fragment bundle, forcing Repo to validate by decoding every change and then
  replaying it. In a real page benchmark, decoding and replaying took 65 ms plus
  77 ms (versus 21 ms to load the save chunk), pushing cold open to 259 ms
  against a 100 ms target; delivering a `document` record cut cold open to
  60 ms.
- **Validation and loading:** Validation checks the chunk type and checksum.
  `applyRecords` loads the chunk with the rest of the batch, then refuses the
  batch unless the record's claimed heads appear in the result.
- **Storage compatibility:** Repo never stores document records. `extractRecords`
  still produces only commits and fragments, and `SedimentreeRecord` and
  `RecordBatch` are unchanged, so `MemoryBackend` behaves as before.
  `DeliveredRecord`, `copyDeliveredRecord`, and `validateDeliveredRecord` name
  the wider delivery set.
- **Test coverage:** `test/document-record.test.mjs` covers loading, mixing with
  loose commits, refused heads, a bad checksum or chunk type, and a real Repo
  opening a document delivered as one record.
