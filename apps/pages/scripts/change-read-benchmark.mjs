// From apps/pages: TSX_TSCONFIG_PATH=tsconfig.runtime.json node --import tsx scripts/change-read-benchmark.mjs
// Local synthetic Pages only. Time the tool including in-memory revision and
// writer reads, excluding setup. These are comparisons, not Worker CPU limits.
import * as A from "@automerge/automerge";
import { performance } from "node:perf_hooks";
import { createPageData } from "../model/page.ts";
import { setRichMarkdown } from "../model/richtext-page.ts";
import { readChangesTool } from "../worker/tool-changes.ts";
import { revisionTable } from "../worker/revisions-fixture.mjs";
import { resolveWriters, WRITER_PREFIX } from "../worker/host-writers.ts";
import { cbor } from "../shared/cbor.ts";

const prefix = "aabbccdd";
const author = "1122334455667788";
const path = ["blocks", "one", "richText"];
const writer = cbor.encode({
  principal: "fixture",
  displayName: "Writer",
  driver: "API",
  agent: { name: "Agent" },
});
const storage = { get: async (key) => (key === WRITER_PREFIX + author ? writer : undefined) };
const claim = (actor) => ({ principal: actor, displayName: "Editor", driver: "Browser" });

function page(large) {
  return A.change(A.from(createPageData({ pageId: "bench", title: "Example" })), (draft) => {
    draft.blocks.one = { position: new A.RawString("a0"), richText: "" };
    setRichMarkdown(draft, "one", large ? Array(100).fill("x".repeat(1400)).join("\n\n") : "Hello");
  });
}

// Repeated inserts and removals leave a tiny net delta even when many
// operations separate the revisions. Each insert/delete pair cancels.
function churn(base, width) {
  let doc = A.clone(base, { actor: "1100" });
  for (let i = 0; i < 188; i++)
    doc = A.change(doc, (draft) =>
      A.splice(draft, path, 1, i % 2 ? width : 0, i % 2 ? "" : "x".repeat(width)),
    );
  return doc;
}

async function measure(name, doc, since) {
  const revisions = revisionTable();
  const since_revision = await revisions.handle("page", since);
  const meta = A.getChangesMetaSince(doc, since);
  const ops = meta.reduce((sum, c) => sum + c.maxOp - c.startOp + 1, 0);
  let resolved;
  const writers = (changes) => {
    resolved += changes.length;
    return resolveWriters({ storage, prefix, claim }, changes);
  };
  const times = [];
  let result;
  for (let i = 0; i < 8; i++) {
    resolved = 0;
    const start = performance.now();
    result = await readChangesTool(
      doc,
      { since_revision, comments: "none" },
      { revisions, writers },
    );
    if (i) times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      name,
      ops,
      resolved,
      status: result.status,
      writers: result.body.writers?.length,
      changes: result.body.changes?.length,
      written_by: result.body.changes?.[0]?.written_by,
      title_written_by: result.body.title_written_by,
      code: result.body.code,
      medianMs: +times[3].toFixed(3),
    }),
  );
  A.free(doc);
}

const base = page(false);
const heads = A.getHeads(base);
const empty = churn(base, 1024);
await measure("same heads", A.clone(empty), A.getHeads(empty));
await measure("net zero", empty, heads);
const large = page(true);
await measure("cursor refusal", churn(large, 1024), A.getHeads(large));
A.free(large);
const busy = A.change(churn(base, 2048), (draft) => {
  draft.title = "Changed";
});
await measure("large history", busy, heads);
let mixed = churn(base, 256);
for (const actor of ["1101", "1102", prefix + "01"]) {
  const tool = actor.startsWith(prefix);
  const source = tool ? A.clone(mixed, { author }) : mixed;
  const peer = A.change(A.clone(source, { actor }), (draft) => {
    A.splice(draft, path, 1, 0, "a");
    if (tool) draft.title = "Renamed";
  });
  if (tool) A.free(source);
  mixed = A.merge(mixed, peer);
  A.free(peer);
}
await measure("four writers", mixed, heads);
A.free(base);
