// The editor-load table through the pure machine, and EditorLoader's
// interpretation of it.
import test from "node:test";
import assert from "node:assert/strict";
import { defineMachine } from "../shared/machine.ts";
import { loadTable, runTable } from "../shared/machine-test.ts";
import { editorLoadMachine } from "./editor-load-machine.ts";
import { EDITOR_UNAVAILABLE, EditorLoader } from "./editor-loader.ts";
import { SessionHost } from "./session-host.ts";

const TABLE = new URL("../test/fixtures/machines/editor-load.json", import.meta.url);

test("the editor-load table runs through the pure machine", async () => {
  const machine = defineMachine({
    name: "editor-load",
    states: ["idle", "loading", "ready", "failed"],
    events: ["start", "loaded", "failed", "stylesFailed"],
    unreachable: [
      ["idle", "loaded", "The import runs only after start"],
      ["idle", "failed", "The import runs only after start"],
      ["idle", "stylesFailed", "A Page open starts the editor before its styles"],
    ],
    transition: editorLoadMachine.step,
  });
  assert.deepEqual(await runTable(machine, loadTable(TABLE)), {
    rows: 13,
    pairs: 13,
    unreachable: 3,
    cases: 0,
  });
});

test("the editor import can only settle after start", () => {
  for (const event of [{ type: "loaded" }, { type: "failed", message: "offline" }]) {
    assert.throws(
      () => editorLoadMachine.step(editorLoadMachine.initial, event),
      /has not started/,
    );
  }
});

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => ((resolve = yes), (reject = no)));
  return { promise, resolve, reject };
}

test("the loader imports on start and hands the module to every waiter", async () => {
  const module = { PageSession: class {} };
  const pending = deferred();
  let loads = 0,
    checks = 0;
  const loader = new EditorLoader({
    load: () => (loads++, pending.promise),
    checkBuild: () => checks++,
  });
  assert.equal(loads, 0, "an index route lists without the editor");
  assert.deepEqual(loader.store.snapshot(), { name: "idle" });
  loader.start();
  loader.start();
  assert.equal(loads, 1, "the import starts once");
  assert.equal(loader.store.snapshot().name, "loading");
  assert.equal(loader.module, null);
  const early = loader.ready();
  pending.resolve(module);
  assert.equal(await early, module);
  assert.equal(await loader.ready(), module, "a later waiter gets the same module");
  assert.equal(loader.module, module);
  assert.deepEqual(loader.store.snapshot(), { name: "ready" });
  assert.equal(checks, 0);
  assert.equal(loads, 1);
});

test("waiting for the editor starts an import nothing started yet", async () => {
  const module = { PageSession: class {} };
  let loads = 0;
  const loader = new EditorLoader({ load: async () => (loads++, module) });
  assert.equal(await loader.ready(), module);
  assert.equal(loads, 1);
  loader.start();
  assert.equal(await loader.readyWhile(() => true), module);
  assert.equal(loads, 1);
});

test("Home can warm the editor without styles, and a canceled open never installs it", async () => {
  const styles = deferred();
  let loads = 0;
  let current = true;
  const loader = new EditorLoader({
    load: async () => ({}),
    loadStyles: () => (loads++, styles.promise),
  });
  loader.start();
  await loader.ready();
  assert.equal(loads, 0);
  const opening = loader.readyWhile(() => current);
  assert.equal(loads, 1);
  current = false;
  styles.resolve();
  assert.equal(await opening, null);
});

test("a stylesheet failure survives a late editor import and offers one build check", async () => {
  const pending = deferred();
  let styles = 0;
  let checks = 0;
  const loader = new EditorLoader({
    load: () => pending.promise,
    loadStyles: async () => {
      styles++;
      throw new Error("offline");
    },
    checkBuild: () => checks++,
  });
  await assert.rejects(
    loader.readyWhile(() => true),
    { code: "EDITOR_UNAVAILABLE" },
  );
  pending.resolve({});
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(
    loader.readyWhile(() => true),
    { code: "EDITOR_UNAVAILABLE" },
  );
  assert.equal(styles, 1);
  assert.equal(checks, 1);
  assert.equal(loader.store.snapshot().name, "failed");
  assert.equal(loader.module, null);
});

for (const [label, load] of [
  ["rejects", () => Promise.reject(new TypeError("Failed to fetch dynamically imported module"))],
  [
    "throws",
    () => {
      throw new TypeError("Failed to fetch dynamically imported module");
    },
  ],
])
  test(`an import that ${label} fails once, checks the build, and asks for a reload`, async () => {
    let checks = 0;
    const loader = new EditorLoader({ load, checkBuild: () => checks++ });
    await assert.rejects(loader.ready(), {
      message: EDITOR_UNAVAILABLE,
      code: "EDITOR_UNAVAILABLE",
    });
    await assert.rejects(loader.ready(), { code: "EDITOR_UNAVAILABLE" });
    assert.deepEqual(loader.store.snapshot(), {
      name: "failed",
      message: "Failed to fetch dynamically imported module",
    });
    assert.equal(loader.module, null);
    assert.equal(checks, 1);
  });

test("a failing build check does not escape the loader", async () => {
  const loader = new EditorLoader({
    load: () => Promise.reject(new Error("404")),
    checkBuild: () => Promise.reject(new Error("offline")),
  });
  await assert.rejects(loader.ready(), { code: "EDITOR_UNAVAILABLE" });
  const throwing = new EditorLoader({
    load: () => Promise.reject(new Error("404")),
    checkBuild: () => {
      throw new Error("offline");
    },
  });
  await assert.rejects(throwing.ready(), { code: "EDITOR_UNAVAILABLE" });
});

// main.tsx's create(): navigate, wait for the editor while the navigation and
// account still hold, then create. Anything that moves either during the
// download must stop creation before a draft is written.
async function createAfterEditor(host, loader, account) {
  const revision = host.navigate();
  const principal = account.principal;
  const loaded = await loader.readyWhile(
    () => host.isCurrent(revision) && account.principal === principal,
  );
  if (!loaded) return null;
  return loaded.PageSession.create({ title: "Untitled" });
}

for (const [label, interrupt] of [
  ["a navigation", ({ host }) => host.navigate()],
  [
    "an account change",
    ({ account }) => {
      account.principal = "someone-else";
    },
  ],
  [
    "a sign-in that also navigates",
    ({ host, account }) => {
      account.principal = "someone-else";
      host.navigate();
    },
  ],
])
  test(`${label} during the editor download cancels New Page before it writes`, async () => {
    const pending = deferred();
    let creates = 0;
    const module = { PageSession: { create: async () => (creates++, { pageId: "draft" }) } };
    const loader = new EditorLoader({ load: () => pending.promise });
    const host = new SessionHost();
    const account = { principal: "owner" };
    const creating = createAfterEditor(host, loader, account);
    interrupt({ host, account });
    pending.resolve(module);
    assert.equal(await creating, null);
    assert.equal(creates, 0);
    // With nothing in between, the same flow creates once.
    assert.deepEqual(await createAfterEditor(host, loader, account), { pageId: "draft" });
    assert.equal(creates, 1);
  });

test("readyWhile still reports an editor that failed to load", async () => {
  const loader = new EditorLoader({ load: () => Promise.reject(new Error("404")) });
  await assert.rejects(
    loader.readyWhile(() => false),
    { code: "EDITOR_UNAVAILABLE" },
  );
});
