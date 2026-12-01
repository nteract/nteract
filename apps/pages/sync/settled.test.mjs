import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { browser, host, idle, newId, until, urlOf } from "./test-helpers.mjs";

test("settled resolves after a frame held in admission is applied and its listeners ran", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let admitting = false;
  const h = await host({
    policy: {
      admit: async (_conn, _doc, _live, _fresh, preview) => {
        admitting = true;
        await gate;
        return preview;
      },
    },
  });
  const id = newId();
  await h.seed(id, "page", A.from({ title: "Before" }));
  const events = [];
  h.on("change", (event) => events.push(event.id === id ? "change" : "other"));
  const alice = await browser(h, { principal: "account:alice", role: "editor" });
  const handle = await alice.repo.find(urlOf(id));
  handle.change((draft) => {
    draft.title = "After";
  });
  await until(() => admitting, { label: "the frame to reach admission" });

  const settled = h.settled(id).then(() => events.push("settled"));
  await idle();
  assert.deepEqual(events, [], "admission is still open");
  release();
  await settled;
  assert.deepEqual(events, ["change", "settled"]);
  assert.equal((await h.document(id)).title, "After");
});

test("settled resolves at once for a document the host does not serve", async () => {
  const h = await host();
  await h.settled(newId());
});
