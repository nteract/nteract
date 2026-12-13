import assert from "node:assert/strict";
import test from "node:test";
import * as A from "@automerge/automerge";
import { VirtualTimeScheduler } from "rxjs";
import { BootPreview } from "./boot-preview.ts";
import { PageSession } from "./session.ts";

function fixture() {
  const scheduler = new VirtualTimeScheduler();
  const controller = new AbortController();
  const session = new PageSession("page", { scheduler });
  let doc = A.from({ day: "Saturday" });
  const sunday = A.change(A.clone(doc), (draft) => {
    draft.day = "Sunday";
  });
  session.handle = { documentId: "doc", doc: () => doc };
  session.identity = { principal: "reader" };
  session.dispatch({ type: "opened", denied: false });
  const boot = new BootPreview();
  const preview = { title: "Sunday", blocks: [], documentId: "doc", heads: A.getHeads(sunday) };
  boot.dispatch({ type: "start", pageId: "page" });
  boot.dispatch({ type: "session", principal: "reader" });
  boot.dispatch({ type: "resolved", pageId: "page", principal: "reader", preview });
  const wait = () => session.waitForPreview({ boot, signal: controller.signal });
  const receive = (next) => {
    doc = next;
    session.emit();
  };
  return { session, scheduler, boot, preview, wait, controller, receive, sunday };
}

test("hold the preview through partial sync, release on its heads or descendants", async () => {
  for (const advance of [false, true]) {
    const { session, scheduler, wait, receive, sunday } = fixture();
    const waiting = wait();
    assert.ok(waiting);
    session.syncStatus({ type: "admitted" });
    session.emit();
    assert.equal(session.listeners.size, 1);
    const newer = A.change(A.clone(sunday), (draft) => {
      draft.day = "Monday";
    });
    receive(advance ? newer : sunday);
    await waiting;
    assert.equal(session.listeners.size, 0);
    scheduler.flush();
    assert.equal(scheduler.now(), 0, "the deadline was canceled");
    assert.equal(wait(), undefined, "a current copy opens immediately");
  }
});

test("never hold a draft, another route or account, or an unversioned preview", () => {
  for (const setup of [
    ({ session }) => session.syncStatus({ type: "opened", pending: true }),
    ({ session }) => (session.identity = { principal: "elsewhere" }),
    ({ session }) => (session.projectId = "other"),
    ({ preview }) => (preview.documentId = "other"),
    ({ preview }) => delete preview.heads,
    ({ preview }) => (preview.heads = ["malformed"]),
    ({ boot }) => boot.dispatch({ type: "invalidated" }),
    ({ controller }) => controller.abort(),
  ]) {
    const f = fixture();
    setup(f);
    assert.equal(f.wait(), undefined, String(setup));
  }
});

test("navigation, invalidation, access and connection changes end a hold immediately", async () => {
  for (const interrupt of [
    ({ controller }) => controller.abort(),
    ({ boot }) => boot.dispatch({ type: "invalidated" }),
    ({ boot }) => boot.dispatch({ type: "session", principal: null }),
    ({ session }) => session.phase$.update(() => ({ name: "retiring", reason: "access" })),
    ({ session }) => session.syncStatus({ type: "unreachable" }),
    ({ session }) => session.syncStatus({ type: "retrying" }),
  ]) {
    const f = fixture();
    const waiting = f.wait();
    assert.ok(waiting);
    interrupt(f);
    assert.equal(f.session.listeners.size, 0, String(interrupt));
    await waiting;
    f.scheduler.flush();
    assert.equal(f.scheduler.now(), 0);
  }
});

test("a stalled socket releases the local editor without claiming it caught up", async () => {
  const { session, scheduler, wait } = fixture();
  const before = session.sync$.snapshot();
  const waiting = wait();
  scheduler.maxFrames = 1499;
  scheduler.flush();
  assert.equal(session.listeners.size, 1);
  scheduler.maxFrames = 1500;
  scheduler.flush();
  await waiting;
  assert.equal(session.listeners.size, 0);
  assert.equal(session.doc.day, "Saturday");
  assert.equal(session.sync$.snapshot(), before);
});
