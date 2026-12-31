// Trash mounted in jsdom, with list_pages and purge_page answered by a fake
// tool, and the local catalog in fake IndexedDB.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import "fake-indexeddb/auto";
import * as A from "@automerge/automerge";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { createPageData, initializePage } from "../model/page.ts";
import {
  decodeSnapshot,
  encodeSnapshot,
  listLocalPages,
  listLocalRecoveries,
  readLocalPage,
  writeLocalPage,
} from "./local-pages.ts";

const dom = new JSDOM("<!doctype html><body></body>", {
  url: "http://localhost/trash",
  pretendToBeVisual: true,
});
const saved = new Map();
for (const [key, value] of Object.entries({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  Node: dom.window.Node,
  NodeFilter: dom.window.NodeFilter,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  HTMLDialogElement: dom.window.HTMLDialogElement,
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  MutationObserver: dom.window.MutationObserver,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  location: dom.window.location,
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
if (!dom.window.HTMLDialogElement.prototype.showModal) {
  dom.window.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  dom.window.HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
}
after(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  dom.window.close();
  for (const [key, descriptor] of saved)
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
});
const require = createRequire(import.meta.url);
const bundle = await build({
  entryPoints: [fileURLToPath(new URL("./TrashView.tsx", import.meta.url))],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  jsx: "automatic",
  loader: { ".css": "empty" },
  plugins: [
    {
      name: "test-component",
      setup(build) {
        // The card picture pass (card-backfill.ts) loads behind a rich card
        // and reaches the Page sync stack; these tests never run it.
        build.onResolve({ filter: /\/card-backfill\.ts$/ }, () => ({
          path: "card-backfill",
          namespace: "card-backfill-stub",
        }));
        build.onLoad({ filter: /.*/, namespace: "card-backfill-stub" }, () => ({
          contents: "export function startCardBackfill() { return { offer() {}, stop() {} }; }",
        }));
        // The Get started screen's preview loads the editor chunk
        // (page-editor.ts) behind an empty library; these tests never draw it.
        build.onResolve({ filter: /\/page-editor\.ts$/ }, () => ({
          path: "page-editor",
          namespace: "page-editor-stub",
        }));
        build.onLoad({ filter: /.*/, namespace: "page-editor-stub" }, () => ({
          contents:
            "export function drawStarterPreview() { throw new Error('not drawn in tests'); }",
        }));
        build.onResolve({ filter: /^[^./]/ }, ({ path }) => ({
          path: pathToFileURL(require.resolve(path)).href,
          external: true,
        }));
      },
    },
  ],
});
const { TrashView } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`
);
const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
const click = (element) =>
  act(() => {
    element.dispatchEvent(
      new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
    );
  });
const button = (host, name, within = host) =>
  [...within.querySelectorAll("button")].find((node) => node.textContent.trim() === name);

test("a permanent deletion from Trash moves this browser's copy to the recovery archive", async () => {
  const identity = { principal: crypto.randomUUID() };
  const pageId = crypto.randomUUID();
  const doc = A.change(A.from(createPageData({ pageId, title: "Trashed plans" })), (d) =>
    initializePage(d, "Only this browser still holds this sentence."),
  );
  await writeLocalPage(identity, {
    principal: identity.principal,
    page_id: pageId,
    title: doc.title,
    snapshot: encodeSnapshot(A.save(doc)),
    registered: true,
    pending: false,
  });
  let trashed = [{ page_id: pageId, title: "Trashed plans", trashed_at: new Date().toISOString() }];
  const calls = [];
  const tool = async (name, args = {}) => {
    calls.push([name, args.action]);
    if (name === "list_pages")
      return args.in_trash
        ? { pages: trashed, next_cursor: null }
        : { pages: [], next_cursor: null };
    if (name === "purge_page" && args.action === "preview")
      return {
        page_id: pageId,
        title: "Trashed plans",
        preview_token: "preview",
        comment_count: 0,
        collaborators: [],
        invitations: [],
      };
    if (name === "purge_page" && args.action === "confirm") {
      trashed = [];
      return { applied: true };
    }
    throw Error(`unexpected ${name}`);
  };
  const purged = [];
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  const root = createRoot(host);
  await act(() =>
    root.render(
      createElement(TrashView, {
        tool,
        principal: identity.principal,
        identity,
        onOpen: () => {},
        onRestored: () => {},
        onPurged: async (id) => {
          // The archive is written before the app hears about the purge.
          purged.push([id, (await listLocalRecoveries(identity, id)).length]);
        },
        onHome: () => {},
      }),
    ),
  );
  await settle();
  await click(button(host, "Delete permanently"));
  await settle();
  const dialog = document.querySelector('[role="alertdialog"]');
  assert.ok(dialog, "the confirmation shows");
  await click(button(document, "Delete permanently", dialog));
  // The purge awaits IndexedDB writes (archive, then marker) before onPurged,
  // so wait for that outcome rather than a fixed number of ticks.
  for (let i = 0; i < 200 && !purged.length; i++) await settle();
  // Then let the listing refresh, which is where an archive failure surfaces.
  for (let i = 0; i < 5; i++) await settle();
  assert.deepEqual(
    calls.filter(([name]) => name === "purge_page"),
    [
      ["purge_page", "preview"],
      ["purge_page", "confirm"],
    ],
  );
  assert.deepEqual(purged, [[pageId, 1]]);
  assert.equal(host.querySelector('[role="alert"]'), null, "no error");
  // The checkpoint is a recovery record now; a deletion marker holds its key.
  const marker = await readLocalPage(identity, pageId, { markers: true });
  assert.equal(marker.deleted, true);
  assert.equal(marker.snapshot, undefined);
  assert.equal(await readLocalPage(identity, pageId), null);
  assert.deepEqual(await listLocalPages(identity), []);
  const [record] = await listLocalRecoveries(identity, pageId);
  assert.equal(record.retired, "deleted");
  const archived = A.load(decodeSnapshot(record.snapshot));
  assert.equal(archived.title, "Trashed plans");
  assert.match(JSON.stringify(archived), /Only this browser still holds this sentence\./);
  assert.equal(
    document.activeElement,
    host.querySelector("h1"),
    "focus lands on the Trash heading after the purged row is removed",
  );
  await act(() => root.unmount());
});

test("permanent deletion confirmation opens as a modal dialog, returns focus on Cancel, and stays locked while deleting", async () => {
  const identity = { principal: crypto.randomUUID() };
  const pageId = crypto.randomUUID();
  const trashed = [{ page_id: pageId, title: "Keep me", trashed_at: new Date().toISOString() }];
  const calls = [];
  let releaseConfirm;
  const tool = async (name, args = {}) => {
    calls.push([name, args.action, args.preview_token]);
    if (name === "list_pages") return { pages: trashed, next_cursor: null };
    if (name === "purge_page" && args.action === "preview")
      return {
        page_id: pageId,
        title: "Keep me",
        preview_token: "preview-1",
        comment_count: 2,
        collaborators: [],
        invitations: [],
      };
    if (name === "purge_page" && args.action === "confirm") {
      await new Promise((resolve) => {
        releaseConfirm = resolve;
      });
      throw Error("host busy");
    }
    throw Error(`unexpected ${name}:${args.action}`);
  };
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  const root = createRoot(host);
  await act(() =>
    root.render(
      createElement(TrashView, {
        tool,
        principal: identity.principal,
        identity,
        onOpen: () => {},
        onRestored: () => {},
        onPurged: () => {},
        onHome: () => {},
      }),
    ),
  );
  await settle();
  const trigger = button(host, "Delete permanently");
  await click(trigger);
  await settle();
  const dialog = document.querySelector('.purge-confirmation[role="alertdialog"]');
  assert.ok(dialog, "renders as a modal alertdialog");
  assert.equal(dialog.getAttribute("data-state"), "open");
  assert.equal(dialog.getAttribute("aria-modal"), "true");
  const descId = dialog.getAttribute("aria-describedby");
  assert.ok(
    descId && document.getElementById(descId),
    "aria-describedby points to DialogDescription",
  );
  assert.match(dialog.textContent, /2 comments will be deleted\./);
  await click(button(document, "Cancel", dialog));
  await settle();
  assert.equal(document.querySelector(".purge-confirmation"), null, "Cancel closes the modal");
  assert.equal(document.activeElement, trigger, "Cancel returns focus to the triggering button");

  // Re-open, start confirm, and verify Escape/X cannot dismiss mid-flight.
  await click(trigger);
  await settle();
  const busyDialog = document.querySelector('.purge-confirmation[role="alertdialog"]');
  await click(button(document, "Delete permanently", busyDialog));
  await settle();
  const closeButton = busyDialog.querySelector('button[aria-label^="Close "]');
  assert.equal(closeButton.disabled, true, "close button is disabled while deleting");
  await act(async () => {
    busyDialog.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
  await settle();
  assert.ok(
    document.querySelector(".purge-confirmation"),
    "dialog stays open while purge confirm is in flight",
  );
  releaseConfirm();
  await settle();
  const alert = busyDialog.querySelector('[role="alert"]');
  assert.match(alert?.textContent ?? "", /host busy/);
  assert.equal(
    button(document, "Delete permanently", busyDialog).disabled,
    false,
    "confirm button re-enables after a failure",
  );
  await act(() => root.unmount());
});

test("purge_preview_invalid refreshes the preview token in place so a second confirm succeeds", async () => {
  const identity = { principal: crypto.randomUUID() };
  const pageId = crypto.randomUUID();
  let trashed = [{ page_id: pageId, title: "Changed page", trashed_at: new Date().toISOString() }];
  let previews = 0;
  const confirmTokens = [];
  const tool = async (name, args = {}) => {
    if (name === "list_pages") return { pages: trashed, next_cursor: null };
    if (name === "purge_page" && args.action === "preview") {
      previews++;
      return {
        page_id: pageId,
        title: "Changed page",
        preview_token: `token-${previews}`,
        comment_count: previews,
        collaborators: [],
        invitations: [],
      };
    }
    if (name === "purge_page" && args.action === "confirm") {
      confirmTokens.push(args.preview_token);
      if (args.preview_token === "token-1") {
        throw Object.assign(Error("Preview expired"), { code: "purge_preview_invalid" });
      }
      trashed = [];
      return { purged: true };
    }
    throw Error(`unexpected ${name}:${args.action}`);
  };
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  const root = createRoot(host);
  await act(() =>
    root.render(
      createElement(TrashView, {
        tool,
        principal: identity.principal,
        identity,
        onOpen: () => {},
        onRestored: () => {},
        onPurged: () => {},
        onHome: () => {},
      }),
    ),
  );
  await settle();
  await click(button(host, "Delete permanently"));
  await settle();
  const dialog = document.querySelector('.purge-confirmation[role="alertdialog"]');
  await click(button(document, "Delete permanently", dialog));
  await settle();
  assert.match(
    dialog.querySelector('[role="alert"]')?.textContent ?? "",
    /changed since you opened this dialog/i,
  );
  assert.match(dialog.textContent, /2 comments will be deleted\./);
  await click(button(document, "Delete permanently", dialog));
  for (let i = 0; i < 40 && !/Trash is empty/.test(host.textContent ?? ""); i++) await settle();
  assert.equal(document.querySelector(".purge-confirmation"), null);
  assert.match(host.textContent, /Trash is empty/);
  assert.deepEqual(confirmTokens, ["token-1", "token-2"]);
  await act(() => root.unmount());
});

test("failed preview refresh after purge_preview_invalid hides stale counts and disables confirm", async () => {
  const identity = { principal: crypto.randomUUID() };
  const pageId = crypto.randomUUID();
  const trashed = [{ page_id: pageId, title: "Stale page", trashed_at: new Date().toISOString() }];
  let previews = 0;
  const tool = async (name, args = {}) => {
    if (name === "list_pages") return { pages: trashed, next_cursor: null };
    if (name === "purge_page" && args.action === "preview") {
      previews++;
      if (previews === 2) throw Error("preview endpoint unreachable");
      return {
        page_id: pageId,
        title: "Stale page",
        preview_token: "token-stale",
        comment_count: 3,
        collaborators: [],
        invitations: [],
      };
    }
    if (name === "purge_page" && args.action === "confirm") {
      throw Object.assign(Error("Preview expired"), { code: "purge_preview_invalid" });
    }
    throw Error(`unexpected ${name}:${args.action}`);
  };
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  const root = createRoot(host);
  await act(() =>
    root.render(
      createElement(TrashView, {
        tool,
        principal: identity.principal,
        identity,
        onOpen: () => {},
        onRestored: () => {},
        onPurged: () => {},
        onHome: () => {},
      }),
    ),
  );
  await settle();
  await click(button(host, "Delete permanently"));
  await settle();
  const dialog = document.querySelector('.purge-confirmation[role="alertdialog"]');
  assert.match(dialog.textContent, /3 comments will be deleted\./);
  await click(button(document, "Delete permanently", dialog));
  await settle();
  assert.match(
    dialog.querySelector('[role="alert"]')?.textContent ?? "",
    /preview endpoint unreachable/,
  );
  assert.equal(dialog.querySelector(".dialog-impact-list"), null, "stale impact list is hidden");
  assert.equal(
    button(document, "Delete permanently", dialog).disabled,
    true,
    "confirm button is disabled while preview is stale",
  );
  await act(() => root.unmount());
});

test("Trash omits the verbose intro copy and hides Empty Trash when Trash is empty", async () => {
  const identity = { principal: crypto.randomUUID() };
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  const root = createRoot(host);
  await act(() =>
    root.render(
      createElement(TrashView, {
        tool: async () => ({ pages: [], next_cursor: null }),
        principal: identity.principal,
        identity,
        onOpen: () => {},
        onRestored: () => {},
        onPurged: () => {},
        onHome: () => {},
      }),
    ),
  );
  await settle();
  assert.doesNotMatch(host.textContent ?? "", /Pages in Trash are hidden from collaborators/);
  assert.match(host.textContent ?? "", /Trash is empty\./);
  assert.equal(button(host, "Empty Trash"), undefined);
  await act(() => root.unmount());
});

test("Trash has the list head: a Home link, its name with a count, and Empty Trash as its one button", async () => {
  const identity = { principal: crypto.randomUUID() };
  const pages = [
    { page_id: crypto.randomUUID(), title: "Alpha", trashed_at: "2026-12-01T00:00:00.000Z" },
    { page_id: crypto.randomUUID(), title: "", trashed_at: "2026-12-02T00:00:00.000Z" },
  ];
  const went = [];
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  const root = createRoot(host);
  const render = (listed) =>
    act(() =>
      root.render(
        createElement(TrashView, {
          key: listed.length,
          tool: async () => ({ pages: listed, next_cursor: null }),
          principal: identity.principal,
          identity,
          onOpen: () => {},
          onRestored: () => {},
          onPurged: () => {},
          onHome: () => went.push("home"),
        }),
      ),
    );
  await render(pages);
  await settle();
  const back = host.querySelector("main > a.index-back-link");
  assert.equal(back.textContent.trim(), "Home");
  assert.equal(back.getAttribute("href"), "/");
  assert.equal(host.querySelector("h1").firstChild.textContent, "Trash");
  assert.equal(host.querySelector("h1 .library-list-note").textContent, "2 Pages");
  assert.deepEqual(
    [...host.querySelectorAll(".library-list-heading button")].map((b) => b.textContent.trim()),
    ["Empty Trash"],
    "one button in the head",
  );
  for (const gone of [
    ".library-tabs",
    ".library-tab",
    ".project-filter-bar",
    ".library-workspace-bar",
  ])
    assert.equal(host.querySelector(gone), null, `no ${gone}`);
  assert.deepEqual(
    [...host.querySelectorAll(".trash-row")].map((row) =>
      [...row.querySelectorAll("button")].map((b) => b.textContent.trim()),
    ),
    [
      ["Restore", "Delete permanently"],
      ["Restore", "Delete permanently"],
    ],
  );
  assert.ok(host.querySelector("ul.index-list.trash-list"), "Trash uses the shared flat list");
  assert.equal(
    host.querySelector(".page-list, .page-row, .page-card, .page-card-title"),
    null,
    "no legacy card rows or classes",
  );
  assert.equal(host.querySelectorAll(".index-row.trash-row .trash-row-meta").length, 2);
  for (const row of host.querySelectorAll(".trash-row")) {
    const titleId = row.querySelector(".trash-row-title")?.id;
    assert.ok(titleId, "trashed title has an id for row action context");
    for (const action of row.querySelectorAll(".trash-row-actions button"))
      assert.equal(action.getAttribute("aria-describedby"), titleId);
  }
  await click(back);
  assert.deepEqual(went, ["home"], "a plain click goes Home in place");

  await render(pages.slice(0, 1));
  await settle();
  assert.equal(host.querySelector("h1 .library-list-note").textContent, "1 Page");
  await render([]);
  await settle();
  assert.equal(host.querySelector("h1 .library-list-note"), null, "an empty Trash shows no count");
  assert.equal(host.querySelector(".library-list-heading button"), null);
  await act(() => root.unmount());
});

const noTables = async (ids) => ids.map((page_id) => ({ page_id }));

test("Empty Trash confirms, locks while emptying, archives local copies, and returns focus on Cancel or finish", async () => {
  const identity = { principal: crypto.randomUUID() };
  const pageA = crypto.randomUUID();
  const pageB = crypto.randomUUID();
  for (const [id, title] of [
    [pageA, "First trashed"],
    [pageB, "Second trashed"],
  ]) {
    const doc = A.change(A.from(createPageData({ pageId: id, title })), (d) =>
      initializePage(d, `Body of ${title}`),
    );
    await writeLocalPage(identity, {
      principal: identity.principal,
      page_id: id,
      title,
      snapshot: encodeSnapshot(A.save(doc)),
      registered: true,
      pending: false,
    });
  }
  let trashed = [
    { page_id: pageA, title: "First trashed", trashed_at: new Date().toISOString() },
    { page_id: pageB, title: "Second trashed", trashed_at: new Date().toISOString() },
  ];
  let releaseFirstConfirm;
  const emptiedCalls = [];
  const tool = async (name, args = {}) => {
    if (name === "list_pages") return { pages: trashed, next_cursor: null };
    if (name === "purge_page" && args.action === "preview") {
      return {
        page_id: args.page_id,
        preview_token: `tok-${args.page_id}`,
        comment_count: 0,
        collaborators: [],
        pending_invitations: 0,
      };
    }
    if (name === "purge_page" && args.action === "confirm") {
      if (args.page_id === pageA && !releaseFirstConfirm) {
        await new Promise((resolve) => {
          releaseFirstConfirm = resolve;
        });
      }
      trashed = trashed.filter((page) => page.page_id !== args.page_id);
      return { deleted: true, purged: true };
    }
    throw Error(`unexpected ${name}:${args.action}`);
  };

  const host = document.createElement("div");
  document.body.replaceChildren(host);
  const root = createRoot(host);
  await act(() =>
    root.render(
      createElement(TrashView, {
        tool,
        askTables: noTables,
        principal: identity.principal,
        identity,
        onOpen: () => {},
        onRestored: () => {},
        onPurged: () => {},
        onEmptied: async (result) => {
          emptiedCalls.push(result);
        },
        onHome: () => {},
      }),
    ),
  );
  await settle();
  assert.doesNotMatch(host.textContent ?? "", /Pages in Trash are hidden from collaborators/);

  const trigger = button(host, "Empty Trash");
  assert.ok(trigger, "Empty Trash button renders when Trash is populated");
  await click(trigger);
  await settle();
  const dialog = document.querySelector('.empty-trash-confirmation[role="alertdialog"]');
  assert.ok(dialog, "Empty Trash confirmation dialog opens");
  assert.match(dialog.textContent ?? "", /Permanently delete all 2 Pages in Trash\?/);

  await click(button(document, "Cancel", dialog));
  await settle();
  assert.equal(document.querySelector(".empty-trash-confirmation"), null);
  assert.equal(document.activeElement, trigger, "Cancel returns focus to Empty Trash button");

  await click(trigger);
  await settle();
  const activeDialog = document.querySelector('.empty-trash-confirmation[role="alertdialog"]');
  await click(button(document, "Empty Trash", activeDialog));
  await settle();

  const closeBtn = activeDialog.querySelector('button[aria-label^="Close "]');
  assert.equal(closeBtn.disabled, true, "close button is disabled while emptying");
  await act(async () => {
    activeDialog.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
  await settle();
  assert.ok(
    document.querySelector(".empty-trash-confirmation"),
    "Escape cannot dismiss mid-flight",
  );

  releaseFirstConfirm();
  for (let i = 0; i < 60 && !emptiedCalls.length; i++) await settle();
  for (let i = 0; i < 10; i++) await settle();

  assert.equal(document.querySelector(".empty-trash-confirmation"), null);
  assert.equal(emptiedCalls.length, 1);
  assert.equal(new Set(emptiedCalls[0].deletedIds).size, 2);
  assert.match(host.textContent ?? "", /Trash is empty\./);
  assert.equal(button(host, "Empty Trash"), undefined, "Empty Trash hides when Trash is empty");
  assert.equal((await listLocalRecoveries(identity, pageA)).length, 1);
  assert.equal((await listLocalRecoveries(identity, pageB)).length, 1);
  assert.equal(
    document.activeElement,
    host.querySelector("h1"),
    "focus lands on the Trash heading once Trash empties",
  );
  await act(() => root.unmount());
});

test("Empty Trash shows partial failures and retries failed items cleanly", async () => {
  const identity = { principal: crypto.randomUUID() };
  const pageA = crypto.randomUUID();
  const pageB = crypto.randomUUID();
  let trashed = [
    { page_id: pageA, title: "Alpha", trashed_at: new Date().toISOString() },
    { page_id: pageB, title: "Beta", trashed_at: new Date().toISOString() },
  ];
  let failBeta = true;
  const emptiedCalls = [];
  const tool = async (name, args = {}) => {
    if (name === "list_pages") return { pages: trashed, next_cursor: null };
    if (name === "purge_page" && args.action === "preview") {
      return { page_id: args.page_id, preview_token: `tok-${args.page_id}` };
    }
    if (name === "purge_page" && args.action === "confirm") {
      if (args.page_id === pageB && failBeta) {
        throw Object.assign(Error("Temporary failure"), { status: 503 });
      }
      trashed = trashed.filter((page) => page.page_id !== args.page_id);
      return { deleted: true, purged: true };
    }
    throw Error(`unexpected ${name}:${args.action}`);
  };

  const host = document.createElement("div");
  document.body.replaceChildren(host);
  const root = createRoot(host);
  await act(() =>
    root.render(
      createElement(TrashView, {
        tool,
        askTables: noTables,
        principal: identity.principal,
        identity,
        onOpen: () => {},
        onRestored: () => {},
        onPurged: () => {},
        onEmptied: async (result) => {
          emptiedCalls.push(result);
        },
        onHome: () => {},
      }),
    ),
  );
  await settle();
  await click(button(host, "Empty Trash"));
  await settle();
  const dialog = document.querySelector('.empty-trash-confirmation[role="alertdialog"]');
  await click(button(document, "Empty Trash", dialog));
  for (let i = 0; i < 60 && !emptiedCalls.length; i++) await settle();
  await settle();

  assert.deepEqual(emptiedCalls, [{ deletedIds: [pageA], partial: true }]);
  assert.match(dialog.textContent ?? "", /Deleted 1 of 2 Pages\. 1 couldn't be deleted\./);
  assert.match(dialog.textContent ?? "", /Beta: Temporary failure/);

  failBeta = false;
  await click(button(document, "Retry failed", dialog));
  for (let i = 0; i < 60 && emptiedCalls.length < 2; i++) await settle();
  for (let i = 0; i < 10; i++) await settle();

  assert.equal(document.querySelector(".empty-trash-confirmation"), null);
  assert.deepEqual(emptiedCalls[1], { deletedIds: [pageA, pageB] });
  assert.match(host.textContent ?? "", /Trash is empty\./);
  await act(() => root.unmount());
});

test("Empty Trash skips pages restored elsewhere without archiving and reports archive failures", async () => {
  const identity = { principal: crypto.randomUUID() };
  const pageRestored = crypto.randomUUID();
  const pagePurged = crypto.randomUUID();
  for (const [id, title] of [
    [pageRestored, "Restored elsewhere"],
    [pagePurged, "Still trashed"],
  ]) {
    const doc = A.change(A.from(createPageData({ pageId: id, title })), (d) =>
      initializePage(d, `Body of ${title}`),
    );
    await writeLocalPage(identity, {
      principal: identity.principal,
      page_id: id,
      title,
      snapshot: encodeSnapshot(A.save(doc)),
      registered: true,
      pending: false,
    });
  }
  let trashed = [
    { page_id: pageRestored, title: "Restored elsewhere", trashed_at: new Date().toISOString() },
    { page_id: pagePurged, title: "Still trashed", trashed_at: new Date().toISOString() },
  ];
  const tool = async (name, args = {}) => {
    if (name === "list_pages") return { pages: trashed, next_cursor: null };
    if (name === "purge_page" && args.action === "preview") {
      if (args.page_id === pageRestored) {
        trashed = trashed.filter((p) => p.page_id !== pageRestored);
        throw Object.assign(Error("Not in Trash"), { code: "page_not_in_trash", status: 409 });
      }
      return { page_id: args.page_id, preview_token: `tok-${args.page_id}` };
    }
    if (name === "purge_page" && args.action === "confirm") {
      trashed = trashed.filter((p) => p.page_id !== args.page_id);
      return { deleted: true, purged: true };
    }
    throw Error(`unexpected ${name}:${args.action}`);
  };

  const originalTransaction = globalThis.IDBDatabase.prototype.transaction;
  globalThis.IDBDatabase.prototype.transaction = function (storeNames, mode, ...rest) {
    if (mode === "readwrite") throw Error("IndexedDB write failed");
    return originalTransaction.call(this, storeNames, mode, ...rest);
  };

  const host = document.createElement("div");
  document.body.replaceChildren(host);
  const root = createRoot(host);
  try {
    await act(() =>
      root.render(
        createElement(TrashView, {
          tool,
          askTables: noTables,
          principal: identity.principal,
          identity,
          onOpen: () => {},
          onRestored: () => {},
          onPurged: () => {},
          onHome: () => {},
        }),
      ),
    );
    await settle();
    await click(button(host, "Empty Trash"));
    await settle();
    const dialog = document.querySelector('.empty-trash-confirmation[role="alertdialog"]');
    await click(button(document, "Empty Trash", dialog));
    for (let i = 0; i < 60 && !host.querySelector('[role="alert"]'); i++) await settle();
    for (let i = 0; i < 10; i++) await settle();

    assert.equal(host.querySelectorAll(".trash-row").length, 0, "all trashed rows are cleared");
    assert.match(
      host.querySelector('[role="alert"]')?.textContent ?? "",
      /couldn't move 1 copy to the recovery archive/,
    );
    assert.equal(
      (await listLocalRecoveries(identity, pageRestored)).length,
      0,
      "restored/skipped page is not moved to recovery archive",
    );
    assert.ok(
      await readLocalPage(identity, pageRestored),
      "restored/skipped page keeps its active local copy",
    );
  } finally {
    globalThis.IDBDatabase.prototype.transaction = originalTransaction;
    await act(() => root.unmount());
  }
});

test("Empty Trash names the live tables that go before it can be confirmed", async () => {
  const identity = { principal: crypto.randomUUID() };
  const id = crypto.randomUUID();
  const runs = { table_id: "tbl_1", title: "Runs" };
  let answer;
  const confirmed = [];
  const host = document.createElement("div");
  document.body.replaceChildren(host);
  const root = createRoot(host);
  await act(() =>
    root.render(
      createElement(TrashView, {
        tool: async (name, args = {}) => {
          if (name === "list_pages")
            return { pages: [{ page_id: id, title: "Only" }], next_cursor: null };
          if (args.action === "confirm") confirmed.push(args);
          return { page_id: id, preview_token: "t", deleted: true, purged: true };
        },
        askTables: () => new Promise((resolve) => (answer = resolve)),
        principal: identity.principal,
        identity,
        onOpen: () => {},
        onRestored: () => {},
        onPurged: () => {},
      }),
    ),
  );
  await settle();
  await click(button(host, "Empty Trash"));
  await settle();
  const dialog = document.querySelector('.empty-trash-confirmation[role="alertdialog"]');
  assert.match(dialog.textContent, /Checking for live tables/);
  assert.equal(button(document, "Empty Trash", dialog).disabled, true);
  const live_tables = {
    deleted: [runs],
    deleted_total: 1,
    staying: [],
    staying_total: 0,
    unchecked_total: 0,
  };
  answer([
    { page_id: id, live_tables },
    { page_id: crypto.randomUUID(), unavailable: true },
  ]);
  await settle();
  await settle();
  assert.match(dialog.textContent, /1 live table will be deleted: “Runs”\./);
  assert.match(dialog.textContent, /1 Page couldn't be checked for live tables/);
  assert.deepEqual(confirmed, []);
  assert.equal(button(document, "Empty Trash", dialog).disabled, false);
  await act(() => root.unmount());
});
