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
        onBack: () => {},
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
        onBack: () => {},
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
        onBack: () => {},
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
        onBack: () => {},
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
