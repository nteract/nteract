import test from "node:test";
import assert from "node:assert/strict";
import * as A from "@automerge/automerge";
import { SyncClient } from "./client.ts";
import { DocStore, MemoryByteStore } from "./doc-store.ts";
import { Refusal } from "./host.ts";
import { browser, host, newId, reconnect, until, urlOf } from "./test-helpers.mjs";
import { stateGenesis } from "../model/view-state-doc.ts";
import { stateDocUuid } from "../shared/document-ids.ts";
import { channelStateKey } from "../shared/view-state.ts";

test(
  "SyncClient tracks ackedHeads across reloads and rollbackToAcked purges refused chunks with a fresh actor",
  { timeout: 3000 },
  async (t) => {
    const pageId = "22222222-2222-4222-8222-222222222222";
    const id = newId();
    const kA = channelStateKey("confetti.a", 1);
    const kB = channelStateKey("confetti.b", 1);

    let refuseKeyA = false;
    const h = await host({
      policy: {
        admit: (_conn, _doc, _live, fresh, preview) => {
          if (refuseKeyA) {
            for (const bytes of fresh) {
              for (const op of A.decodeChange(bytes).ops) {
                if (op.key === kA) throw new Refusal("state_stale_view", "stale", { fatal: false });
              }
            }
          }
          return preview;
        },
      },
    });
    const base = A.change(stateGenesis(await stateDocUuid(pageId)), (draft) => {
      draft.values[kA] = new A.ImmutableString("1");
    });
    await h.seed(id, "state", base);

    const clientBytes = new MemoryByteStore();
    const refusals = [];
    const client = await browser(
      h,
      { trusted: false, principal: "editor-1" },
      {
        bytes: clientBytes,
        scheduleLocalSync: (_docId, start) => start(),
        onRefusal: (r) => refusals.push(r),
      },
    );
    t.after(() => client.repo.shutdown());

    const handle = await client.repo.find(urlOf(id));
    assert.equal((await client.backend.synchronizeTree(id)).outcome, "complete");
    await client.backend.flush();
    assert.equal(String(handle.doc().values[kA]), "1");
    assert.equal(handle.hasUnackedLocalChanges(), false);
    assert.ok(handle.ackedHeads()?.length, "ackedHeads recorded after host sync");
    const actorBefore = A.getActorId(handle.doc());

    // Disconnect to simulate an offline batch containing one stale edit (kA) and one valid edit (kB).
    client.link.client.close();
    await until(() => client.conn.closed);
    refuseKeyA = true;
    await handle.change((d) => {
      d.values[kA] = new A.ImmutableString("999");
      d.values[kB] = new A.ImmutableString("42");
    });
    assert.equal(handle.hasUnackedLocalChanges(), true);
    assert.equal(
      String(handle.ackedDoc().values[kA]),
      "1",
      "ackedDoc excludes unacked local edits",
    );
    assert.equal(handle.ackedDoc().values[kB], undefined);

    // Reconnect: host refuses the frame with state_stale_view (non-fatal).
    reconnect(client, h);
    await client.backend.synchronizeTree(id);
    assert.equal(refusals.at(-1)?.code, "state_stale_view");

    // Explicit rollbackToAcked with reapply preserving kB while dropping stale kA.
    const sources = [];
    handle.on("change", ({ patchInfo }) => sources.push(patchInfo.source));
    assert.equal(
      client.backend.rollbackToAcked(id, {
        reapply: (beforeDoc, ackedDoc) =>
          A.change(ackedDoc, (d) => {
            if (beforeDoc.values[kB] !== undefined) {
              d.values[kB] = new A.ImmutableString(String(beforeDoc.values[kB]));
            }
          }),
      }),
      true,
    );
    assert.equal(sources.at(-1), "rollback");
    assert.notEqual(A.getActorId(handle.doc()), actorBefore, "rollback switches to a fresh actor");
    assert.equal((await client.backend.synchronizeTree(id)).outcome, "complete");
    await client.backend.flush();

    // Host now holds kA=1 (unchanged) and kB=42 (reapplied valid edit).
    const hostDoc = await h.doc(id);
    assert.equal(String(hostDoc.values[kA]), "1");
    assert.equal(String(hostDoc.values[kB]), "42");
    assert.equal(handle.hasUnackedLocalChanges(), false);

    // Reloading from DocStore never resurrects the refused 999 change.
    client.link.client.close();
    await client.backend.shutdown();
    const reloaded = await SyncClient.load({
      store: new DocStore(clientBytes),
      peerId: "peer-reload",
    });
    t.after(() => reloaded.shutdown());
    const reloadedHandle = await reloaded.find(urlOf(id));
    assert.equal(String(reloadedHandle.doc().values[kA]), "1");
    assert.equal(String(reloadedHandle.doc().values[kB]), "42");
    assert.ok(reloadedHandle.ackedHeads()?.length, "ackedHeads survives reload");
  },
);
