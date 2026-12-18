import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import * as A from "@automerge/automerge";

const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost" });
const saved = new Map();
for (const [key, value] of Object.entries({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  MutationObserver: dom.window.MutationObserver,
  CSS: { escape: (value) => value },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  requestAnimationFrame: (callback) => setTimeout(callback, 0),
  cancelAnimationFrame: clearTimeout,
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
dom.window.HTMLElement.prototype.scrollIntoView = () => {};
dom.window.HTMLDialogElement.prototype.show = function () {
  this.open = true;
};
dom.window.HTMLDialogElement.prototype.showModal = function () {
  this.open = true;
};
dom.window.HTMLDialogElement.prototype.close = function () {
  this.open = false;
};
after(() => {
  dom.window.close();
  for (const [key, descriptor] of saved)
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
});
const require = createRequire(import.meta.url);
/** `file` in this directory, bundled for these tests and imported. */
const load = async (file) => {
  const bundled = await bundle(file);
  return import(
    `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].contents).toString("base64")}`
  );
};
const bundle = (file) =>
  build({
    entryPoints: [fileURLToPath(new URL(file, import.meta.url))],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    jsx: "automatic",
    plugins: [
      {
        name: "test-component",
        setup(build) {
          // These tests exercise thread/draft lifetime, not editor layout. The
          // native Wordgard surface is exercised by rich-comments-smoke.mjs.
          build.onResolve({ filter: /CommentRichText\.tsx$/ }, () => ({
            path: "comment-editor",
            namespace: "test-comment-editor",
          }));
          build.onLoad({ filter: /.*/, namespace: "test-comment-editor" }, () => ({
            contents: `import React from "react";
            export function CommentRichText({value, onChange, disabled, label}) {
              // A draft body as the rich editor makes it: its text and spans.
              return React.createElement("textarea", {role: "textbox", "aria-label": label, value: value?.text ?? value ?? "", disabled, onChange: e => onChange({ text: e.target.value, spans: [{ type: "text", value: e.target.value, marks: {} }] })});
            }
            export function CommentContent({message}) { return React.createElement("p", null, message.body); }`,
            loader: "js",
          }));
          // Share the app's reload gate with this test instead of bundling a copy.
          build.onResolve({ filter: /build-freshness\.ts$/ }, () => ({
            path: new URL("./build-freshness.ts", import.meta.url).href,
            external: true,
          }));
          build.onResolve({ filter: /^[^./]/ }, ({ path }) => ({
            path: pathToFileURL(require.resolve(path)).href,
            external: true,
          }));
          build.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "empty" }));
        },
      },
    ],
  });
const { CommentsPanel } = await load("./CommentsPanel.tsx");
const { default: NextWaiting } = await load("./NextWaiting.tsx");
const { reloadGate } = await import("./build-freshness.ts");
const { Store } = await import("./store.ts");
const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const tick = () => act(() => new Promise((resolve) => setTimeout(resolve, 5)));
const thread = (id, state = "open", replies = 0) => ({
  id,
  state,
  target: { kind: "block", blockId: "block" },
  selectionContext: { text: `Passage ${id}`, status: "attached" },
  messages: Array.from({ length: replies + 1 }, (_, index) => ({
    id: `${id}-${index}`,
    body: index ? `Reply ${index}` : `Full first comment ${id}`,
    author: { displayName: "Kyle Kelley", driver: index ? "ChatGPT" : "Browser" },
  })),
});

async function fixture(t, options = {}) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const calls = [],
    revealed = [];
  const props = {
    open: true,
    session: {
      doc: A.from({ blocks: { block: { position: "a0", richText: "" } } }),
      canComment: true,
      commentMessage: () => undefined,
      comment: async (action) => {
        calls.push(action);
        if (action.action === "resolve" || action.action === "reopen") {
          props.threads = props.threads.map((item) =>
            item.id === action.thread_id
              ? { ...item, state: action.action === "resolve" ? "resolved" : "open" }
              : item,
          );
          render();
        }
      },
    },
    threads: [thread("first", "open", 2), thread("next"), thread("done", "resolved")],
    composer: null,
    target: null,
    onClose() {},
    onReveal: (thread) => revealed.push(thread.id),
    onSelect(id) {
      props.target = { id };
      render();
    },
    onClearComposer() {},
    ...options,
  };
  function render() {
    root.render(createElement(CommentsPanel, props));
  }
  await act(render);
  t.after(async () => {
    await act(() => root.unmount());
    container.remove();
  });
  return {
    props,
    calls,
    revealed,
    renderSync: render,
    container,
    element: (id) => container.querySelector(`[data-thread-id="${id}"]`),
    async render() {
      await act(render);
      await tick();
    },
    row: (id) => container.querySelector(`.thread-row[data-thread-id="${id}"]`),
    view: () => container.querySelector(".thread-view"),
    async open(id) {
      await this.click(this.row(id));
    },
    async key(key, target = container.querySelector("dialog"), extra = {}) {
      const event = new dom.window.KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...extra,
      });
      await act(async () => {
        target.dispatchEvent(event);
        await Promise.resolve();
      });
      await tick();
      return event;
    },
    async click(button) {
      await act(async () => {
        button.focus();
        button.click();
        await Promise.resolve();
      });
      await tick();
    },
    async type(textarea, value) {
      await act(() => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set.call(
          textarea,
          value,
        );
        textarea.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
    },
  };
}

const dialogOf = (f) => f.container.querySelector("dialog");
const rows = (f) =>
  [...f.container.querySelectorAll(".thread-row")].map((row) => row.dataset.threadId);

test("threads before the first heading get no group label; later headings do", async (t) => {
  const f = await fixture(t);
  assert.equal(f.container.querySelector(".comments-group"), null);
  assert.equal(f.container.textContent.includes("Top of page"), false);
});

test("the list shows compact rows for open threads with filters for mine and resolved", async (t) => {
  const f = await fixture(t, { principal: "me" });
  f.props.threads[1].messages[0].author.principal = "me";
  await f.render();
  assert.deepEqual(rows(f), ["first", "next"]);
  const first = f.row("first");
  assert.equal(first.querySelector(".thread-row-title").textContent, "Full first comment first");
  assert.equal(first.querySelector(".thread-row-chip").textContent, "Passage first");
  assert.equal(first.querySelector(".thread-row-count").textContent, "2 replies");
  assert.equal(f.container.querySelector("textarea"), null, "no editor until a thread is open");
  const tabs = [...f.container.querySelectorAll(".comments-filter")];
  assert.deepEqual(
    tabs.map((tab) => tab.textContent),
    ["Open2", "Mine", "Resolved1"],
  );
  await f.click(tabs[1]);
  assert.deepEqual(rows(f), ["next"]);
  await f.click(tabs[2]);
  assert.deepEqual(rows(f), ["done"]);
  await f.click(tabs[0]);
  await f.click(f.container.querySelector(".comments-list-end"));
  assert.deepEqual(rows(f), ["done"], "the resolved footer switches the filter");
});

test("opening a row shows the thread; Back restores the list scroll and focus", async (t) => {
  const f = await fixture(t);
  const list = f.container.querySelector(".comments-list");
  list.scrollTop = 140;
  await f.open("first");
  const view = f.view();
  assert.equal(f.row("first"), null, "the list is replaced by the thread");
  assert.equal(view.querySelector(".thread-title").textContent, "Full first comment first");
  assert.equal(view.querySelector(".thread-view-meta"), null, "Resolve says the state");
  assert.match(view.querySelector(".thread-state-action").textContent, /Resolve/);
  assert.equal(view.querySelector(".thread-passage mark").textContent, "Passage first");
  assert.equal(view.querySelector(".thread-divider").textContent, "2 replies");
  assert.equal(view.querySelectorAll(".thread-replies .message").length, 2);
  assert.match(f.container.querySelector(".comments-position").textContent, /1 of 2/);
  assert.deepEqual(f.props.target, { id: "first" }, "opening lights the passage");
  await f.click(f.container.querySelector('[aria-label="Next thread"]'));
  assert.equal(f.view().dataset.threadId, "next");
  await f.click(f.container.querySelector(".comments-back"));
  assert.equal(f.view(), null);
  assert.equal(f.container.querySelector(".comments-list").scrollTop, 140);
  assert.equal(document.activeElement, f.row("next"));
});

test("only the author can edit a posted message from the sidebar", async (t) => {
  const f = await fixture(t, { principal: "me" });
  const source = A.from({ richText: "Original message" });
  f.props.threads[0].messages[0].author.principal = "me";
  f.props.threads[0].messages[1].author.principal = "peer";
  f.props.session.access = { role: "commenter" };
  f.props.session.commentMessage = () => source;
  await f.render();
  await f.open("first");
  const buttons = f.view().querySelectorAll(".message-edit");
  assert.equal(buttons.length, 1);
  await f.click(buttons[0]);
  const editor = f.container.querySelector('[role="textbox"][aria-label="Edit comment"]');
  assert.equal(editor.value, "Original message");
  await f.type(editor, "Revised");
  await f.click(f.container.querySelector(".message-edit-dialog .comment-send"));
  assert.deepEqual(f.calls, [{ action: "edit", thread_id: "first", message_id: "first-0" }]);
  assert.equal(f.container.querySelector('[role="textbox"][aria-label="Edit comment"]'), null);
});

test("an edit can still be copied if the thread disappears while the dialog is open", async (t) => {
  const f = await fixture(t, { principal: "me" });
  const source = A.from({ richText: "Before" });
  f.props.threads[0].messages[0].author.principal = "me";
  f.props.session.access = { role: "editor" };
  f.props.session.commentMessage = () => source;
  await f.render();
  await f.open("first");
  await f.click(f.view().querySelector(".message-edit"));
  const editor = f.container.querySelector(".message-edit-dialog textarea");
  await f.type(editor, "Keep my unsent edit");
  f.props.threads = f.props.threads.slice(1);
  f.props.session.commentMessage = () => undefined;
  await f.render();
  assert.equal(editor.isConnected, true);
  assert.equal(editor.value, "Keep my unsent edit");
  const dialog = f.container.querySelector(".message-edit-dialog");
  assert.equal(dialog.querySelector(".comment-send").disabled, true);
  assert.match(dialog.querySelector("[role=status]").textContent, /removed/);
  assert.ok([...dialog.querySelectorAll("button")].some((b) => b.textContent === "Copy"));
  assert.deepEqual(f.calls, []);
});

test("native dialog close clears editing and lets a second Edit click open cleanly", async (t) => {
  const f = await fixture(t, { principal: "me" });
  const source = A.from({ richText: "Original message" });
  f.props.threads[0].messages[0].author.principal = "me";
  f.props.session.access = { role: "editor" };
  f.props.session.commentMessage = () => source;
  await f.render();
  await f.open("first");
  const editButton = f.view().querySelector(".message-edit");
  await f.click(editButton);
  const dialog = f.container.querySelector(".message-edit-dialog");
  assert.ok(dialog?.open);
  const editor = dialog.querySelector("textarea");
  await f.type(editor, "Unsaved edit");
  assert.equal(reloadGate.hasDrafts(), true);

  await act(() => {
    dialog.open = false;
    dialog.dispatchEvent(new dom.window.Event("close"));
  });
  await tick();
  assert.equal(f.container.querySelector(".message-edit-dialog"), null);
  assert.equal(reloadGate.hasDrafts(), false);

  await f.click(editButton);
  const reopened = f.container.querySelector(".message-edit-dialog");
  assert.ok(reopened?.open);
  assert.equal(reopened.querySelector("textarea").value, "Original message");

  // Closing the comments panel also clears editing and releases the reload gate.
  await f.type(reopened.querySelector("textarea"), "Another edit");
  assert.equal(reloadGate.hasDrafts(), true);
  f.props.open = false;
  await f.render();
  assert.equal(f.container.querySelector(".message-edit-dialog"), null);
  assert.equal(reloadGate.hasDrafts(), false);
});

test("cancelling a dirty comment edit shows an inline discard confirmation instead of window.confirm", async (t) => {
  const f = await fixture(t, { principal: "me" });
  const source = A.from({ richText: "Original message" });
  f.props.threads[0].messages[0].author.principal = "me";
  f.props.session.access = { role: "editor" };
  f.props.session.commentMessage = () => source;
  let confirmCalls = 0;
  const origConfirm = dom.window.confirm;
  dom.window.confirm = () => {
    confirmCalls++;
    return true;
  };
  t.after(() => {
    dom.window.confirm = origConfirm;
  });

  await f.render();
  await f.open("first");
  await f.click(f.view().querySelector(".message-edit"));
  const dialog = f.container.querySelector(".message-edit-dialog");
  const editor = dialog.querySelector("textarea");
  await f.type(editor, "Edited text");

  const cancelBtn = [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Cancel");
  await f.click(cancelBtn);
  assert.equal(confirmCalls, 0, "never invokes browser window.confirm");
  const notice = dialog.querySelector('[data-slot="notice"][role="alert"]');
  assert.ok(notice, "renders inline discard notice");
  assert.match(notice.textContent, /Discard your edits to this comment\?/);

  const keepBtn = [...notice.querySelectorAll("button")].find(
    (b) => b.textContent === "Keep editing",
  );
  await f.click(keepBtn);
  assert.equal(dialog.querySelector('[data-slot="notice"][role="alert"]'), null);
  assert.equal(editor.value, "Edited text");

  await f.click(cancelBtn);
  const discardBtn = [...dialog.querySelectorAll("button")].find(
    (b) => b.textContent === "Discard edits",
  );
  await f.click(discardBtn);
  assert.equal(f.container.querySelector(".message-edit-dialog"), null);
  assert.equal(reloadGate.hasDrafts(), false);
});

test("Jump to passage reveals the passage; a detached thread says so", async (t) => {
  const f = await fixture(t);
  f.props.threads[1] = {
    ...f.props.threads[1],
    target: { kind: "selection", quote: "Earlier draft" },
    selectionContext: { status: "detached" },
  };
  await f.render();
  await f.open("first");
  await f.click(f.view().querySelector(".thread-passage-jump"));
  assert.deepEqual(f.revealed, ["first"]);
  await f.click(f.container.querySelector(".comments-back"));
  await f.open("next");
  assert.match(f.view().querySelector(".thread-passage-removed").textContent, /removed/);
  assert.equal(f.view().querySelector(".thread-passage blockquote").textContent, "Earlier draft");
  assert.equal(f.view().querySelector(".thread-passage-jump"), null);
});

test("a passage clicked in the Page opens its thread, switching to Resolved when needed", async (t) => {
  const f = await fixture(t);
  await act(() => f.row("next").focus());
  assert.equal(f.view(), null, "focus in the list only lights the passage");
  f.props.target = { id: "done", source: "passage", request: 1 };
  await f.render();
  assert.equal(f.view().dataset.threadId, "done");
  assert.ok(f.view().querySelector(".thread-state-action").textContent.includes("Reopen"));
  await f.click(f.container.querySelector(".comments-back"));
  assert.deepEqual(rows(f), ["done"]);
  f.props.target = { id: "next", source: "passage", request: 2 };
  await f.render();
  f.props.threads = f.props.threads.filter((thread) => thread.id !== "next");
  await f.render();
  assert.equal(f.view(), null, "a deleted thread falls back to the list");
});

test("reply drafts survive leaving a thread, send with Mod+Enter, and finish after leaving", async (t) => {
  let finish;
  const f = await fixture(t);
  const spans = [];
  f.props.session.comment = (action, draft) => {
    f.calls.push(action);
    spans.push(draft);
    return new Promise((resolve) => {
      finish = resolve;
    });
  };
  await f.open("next");
  await f.click(f.view().querySelector(".thread-reply-button"));
  await f.type(f.view().querySelector("textarea"), "Draft for next");
  await f.click(f.container.querySelector('[aria-label="Previous thread"]'));
  assert.equal(f.view().dataset.threadId, "first");
  await f.click(f.container.querySelector(".comments-back"));
  assert.ok(f.row("next").querySelector(".thread-row-draft"), "the row marks the draft");
  await f.open("next");
  const textarea = f.view().querySelector("textarea");
  assert.equal(textarea.value, "Draft for next", "the composer reopens with the draft");
  const sent = await f.key("Enter", textarea, { metaKey: true });
  assert.ok(sent.defaultPrevented);
  assert.deepEqual(f.calls.at(-1), { action: "reply", thread_id: "next" });
  assert.deepEqual(spans.at(-1), [{ type: "text", value: "Draft for next", marks: {} }]);
  assert.ok(f.view().querySelector(".thread-state-action").disabled, "no resolve while sending");
  await f.click(f.container.querySelector(".comments-back"));
  await act(async () => finish());
  await tick();
  assert.equal(f.row("next").querySelector(".thread-row-draft"), null, "the draft cleared");
});

test("R in a thread or on a focused row starts a reply", async (t) => {
  const f = await fixture(t);
  await act(() => f.row("first").focus());
  await f.key("ArrowDown", f.row("first"));
  assert.equal(document.activeElement, f.row("next"));
  await f.key("r", f.row("next"));
  assert.equal(f.view().dataset.threadId, "next");
  await tick();
  assert.ok(f.view().querySelector("textarea"));
  await f.click(f.container.querySelector('[aria-label="Previous thread"]'));
  assert.equal(f.view().querySelector("textarea"), null);
  await f.key("r", f.view());
  assert.ok(f.view().querySelector("textarea"));
});

test("a reply draft blocks Reload until it's sent or discarded, even on a resolved thread", async (t) => {
  const f = await fixture(t);
  assert.equal(reloadGate.hasDrafts(), false);
  await f.open("next");
  await f.click(f.view().querySelector(".thread-reply-button"));
  await f.type(f.view().querySelector("textarea"), "Unsent");
  assert.equal(reloadGate.hasDrafts(), true);
  f.props.threads = f.props.threads.map((thread) =>
    thread.id === "next" ? { ...thread, state: "resolved" } : thread,
  );
  await f.render();
  assert.equal(reloadGate.hasDrafts(), true, "resolved threads still count");
  assert.match(f.view().querySelector(".thread-kept-draft").textContent, /Unsent reply/);
  assert.ok(f.view().querySelector("textarea").disabled);
  await f.click(f.container.querySelector(".comments-back"));
  assert.match(f.container.querySelector(".comments-filter-draft").title, /Unsent reply/);
  await f.open("next");
  const discard = [...f.view().querySelectorAll("button")].find((b) => b.textContent === "Discard");
  await f.click(discard);
  assert.equal(reloadGate.hasDrafts(), false);
});

test("reply drafts are readable by the session, so a retirement can archive them", async (t) => {
  const readers = new Set();
  const f = await fixture(t);
  f.props.session = {
    ...f.props.session,
    watchCommentDrafts(read) {
      readers.add(read);
      return () => readers.delete(read);
    },
  };
  await f.render();
  const [read] = readers;
  assert.deepEqual(read(), []);
  await f.open("next");
  await f.click(f.view().querySelector(".thread-reply-button"));
  await f.type(f.view().querySelector("textarea"), "Reply typed before the refusal");
  assert.deepEqual(read(), [
    {
      kind: "reply",
      thread_id: "next",
      body: "Reply typed before the refusal",
      // The draft's spans travel with it, so a recovery keeps its formatting.
      spans: [{ type: "text", value: "Reply typed before the refusal", marks: {} }],
      quote: "Passage next",
    },
  ]);
});

test("resolving in the sidebar keeps the thread available to reopen at the same position", async (t) => {
  const f = await fixture(t);
  await f.open("next");
  const position = () => f.container.querySelector(".comments-position").textContent;
  assert.match(position(), /2 of 2/);
  await f.click(f.view().querySelector(".thread-state-action"));
  assert.equal(f.view().dataset.threadId, "next");
  assert.match(position(), /2 of 2/);
  assert.match(f.view().querySelector(".thread-state-action").textContent, /Reopen/);
  await f.click(f.view().querySelector(".thread-state-action"));
  assert.deepEqual(
    f.calls.map((call) => call.action),
    ["resolve", "reopen"],
  );
});

test("a delayed review resolution respects navigation that happened while saving", async (t) => {
  const f = await fixture(t, { threads: ["first", "next", "other"].map((id) => thread(id)) });
  const save = f.props.session.comment;
  let finish;
  f.props.session.comment = async (action) => {
    await new Promise((resolve) => {
      finish = resolve;
    });
    await save(action);
  };
  await f.click(f.container.querySelector(".comments-review-start"));
  await f.click(f.container.querySelector(".review-resolve-next"));
  const next = () => f.container.querySelector('[aria-label="Next thread"]');
  await f.click(next());
  await f.click(next());
  assert.equal(f.view().dataset.threadId, "other");
  await act(async () => finish());
  assert.equal(f.view().dataset.threadId, "other");
  assert.equal(f.props.target.id, "other");
});

test("a peer resolving the conversation being read keeps J and K in the open queue", async (t) => {
  const f = await fixture(t, {
    threads: [thread("first"), thread("done", "resolved"), thread("middle"), thread("last")],
  });
  await f.click(f.container.querySelector(".comments-review-start"));
  await f.open("middle");
  f.props.threads = f.props.threads.map((item) =>
    item.id === "middle" ? { ...item, state: "resolved" } : item,
  );
  await f.render();
  const position = () => f.container.querySelector(".comments-position").textContent;
  assert.equal(f.view().dataset.threadId, "middle", "keep the conversation being read");
  assert.match(position(), /2 of 3/);
  assert.equal(
    f.container.querySelector(".review-navigator .comments-list-end").getAttribute("aria-expanded"),
    "false",
  );
  await f.key("j", f.view());
  assert.equal(f.view().dataset.threadId, "last");
  assert.match(position(), /2 of 2/);
  await f.key("k", f.view());
  assert.equal(f.view().dataset.threadId, "first", "skip the resolved threads in between");

  await f.click(f.container.querySelector(".review-navigator .comments-list-end"));
  await f.open("done");
  f.props.threads = f.props.threads.map((item) =>
    item.id === "done" ? { ...item, state: "open" } : item,
  );
  await f.render();
  assert.match(position(), /1 of 2/);
  await f.key("j", f.view());
  assert.equal(f.view().dataset.threadId, "middle", "explicit history browsing stays in history");
});

test("review can explicitly browse resolved history and reopen the selected thread", async (t) => {
  const f = await fixture(t);
  await f.click(f.container.querySelector(".comments-review-start"));
  await f.click(f.container.querySelector(".review-navigator .comments-list-end"));
  await f.open("done");
  assert.equal(f.view().dataset.threadId, "done");
  assert.match(f.container.querySelector(".comments-position").textContent, /1 of 1/);
  assert.equal(f.container.querySelector('[aria-label="Next thread"]').disabled, true);
  await f.click(f.view().querySelector(".thread-state-action"));
  assert.deepEqual(f.calls, [{ action: "reopen", thread_id: "done" }]);
  assert.equal(f.view().dataset.threadId, "done");
  assert.match(f.container.querySelector(".comments-position").textContent, /of 3/);
});

test("viewers read threads without Reply or Resolve; resolved threads say so", async (t) => {
  const f = await fixture(t, {
    session: {
      doc: A.from({ blocks: { block: { position: "a0", richText: "" } } }),
      canComment: false,
      commentMessage: () => undefined,
    },
  });
  f.props.target = { id: "done", source: "passage", request: 9 };
  await f.render();
  assert.match(f.view().querySelector(".thread-view-meta").textContent, /Resolved/);
  await f.click(f.container.querySelector(".comments-back"));
  await f.click(f.container.querySelector(".comments-filter"));
  await f.open("first");
  assert.equal(f.view().querySelector(".thread-view-meta"), null);
  assert.equal(f.view().querySelector(".thread-state-action"), null);
  assert.equal(f.view().querySelector(".thread-reply-button"), null);
  assert.equal(f.view().querySelector(".thread-composer"), null);
  await f.key("r", f.view());
  assert.equal(f.view().querySelector("textarea"), null);
  assert.equal(
    f.container.querySelector(".comments-keys")?.textContent.includes("Reply"),
    undefined,
  );
});

test("Escape in a thread returns to the list, then closes the panel", async (t) => {
  let closed = 0;
  const f = await fixture(t, { onClose: () => closed++ });
  await f.open("next");
  await f.key("Escape");
  assert.equal(f.view(), null);
  assert.equal(closed, 0);
  await f.key("Escape");
  assert.equal(closed, 1);
});

test("expanded shows the list and the open thread side by side", async (t) => {
  const f = await fixture(t);
  await f.click(f.container.querySelector(".comments-expand"));
  assert.match(f.container.querySelector(".comments-thread-empty").textContent, /Choose a thread/);
  await f.open("first");
  assert.ok(f.row("first"), "the list stays");
  assert.equal(f.view().dataset.threadId, "first");
  assert.equal(f.row("first").getAttribute("aria-current"), "true");
  await f.key("Escape");
  assert.ok(f.view(), "Escape closes the panel instead of leaving the thread");
});

test("review is a workspace: navigator, passage, conversation; J/K move, E resolves and advances, R replies", async (t) => {
  const f = await fixture(t);
  await f.click(f.container.querySelector(".comments-review-start"));
  assert.ok(dialogOf(f).classList.contains("comments-review"));
  assert.match(f.container.querySelector(".review-progress-label").textContent, /1 of 3 resolved/);
  assert.ok(f.container.querySelector(".review-navigator .thread-row[aria-current='true']"));
  assert.ok(f.container.querySelector(".review-context .page-excerpt"));
  assert.equal(f.view().dataset.threadId, "first");
  assert.match(
    f.container.querySelector(".review-up-next").textContent,
    /Up next.*Full first comment next/,
  );
  f.view().focus();
  await f.key("j", f.view());
  assert.equal(f.view().dataset.threadId, "next");
  assert.equal(document.activeElement, f.view(), "J hands focus to the next thread");
  await f.key("k", f.view());
  assert.equal(f.view().dataset.threadId, "first");
  assert.equal(document.activeElement, f.view(), "K hands focus to the previous thread");
  await f.key("e", f.view());
  assert.deepEqual(f.calls, [{ action: "resolve", thread_id: "first" }]);
  assert.equal(f.view().dataset.threadId, "next", "resolve-and-next");
  assert.match(f.container.querySelector(".comments-position").textContent, /1 of 1/);
  assert.equal(f.container.querySelector('[aria-label="Next thread"]').disabled, true);
  await f.key("j", f.view());
  assert.equal(f.view().dataset.threadId, "next", "J stays in the open queue");
  assert.match(f.container.querySelector(".review-progress-label").textContent, /2 of 3 resolved/);
  assert.match(f.container.querySelector(".review-up-next").textContent, /Last open thread/);
  await f.key("r", f.view());
  await tick();
  const textarea = f.view().querySelector("textarea");
  assert.ok(textarea, "R opens the reply");
  assert.equal((await f.key("j", textarea)).defaultPrevented, false, "keys go to the editor");
  await f.key("Escape", textarea);
  assert.ok(dialogOf(f).classList.contains("comments-review"), "Escape while typing stays");
  await f.click(
    f.container.querySelector(".review-navigator .thread-row[data-thread-id='first']") ??
      [...f.container.querySelectorAll(".review-navigator .comments-list-end")][0],
  );
  await f.key("Escape", f.view());
  assert.equal(dialogOf(f).classList.contains("comments-review"), false);
  assert.ok(f.view(), "exit lands on the thread in the panel");
});

test("long messages scroll in both the panel and review", async (t) => {
  const long = (id) => {
    const value = thread(id, "open", 1);
    value.messages = value.messages.map((message) => ({
      ...message,
      body: `${message.body}\n${"A long line of review notes.\n".repeat(8)}`,
    }));
    return value;
  };
  const f = await fixture(t, { threads: [long("first"), long("next")] });
  await f.open("first");
  assert.equal(f.view().querySelectorAll(".message-body-clamped").length, 0);
  assert.equal(f.view().querySelectorAll(".message-more").length, 0);
  await f.key("Escape", f.view());
  await f.click(f.container.querySelector(".comments-review-start"));
  const whole = () => [
    f.view().querySelectorAll(".message-body-clamped").length,
    f.view().querySelectorAll(".message-more").length,
  ];
  assert.deepEqual(whole(), [0, 0], "entering review");
  await f.key("j", f.view());
  assert.equal(f.view().dataset.threadId, "next");
  assert.deepEqual(whole(), [0, 0], "after J");
  await f.key("e", f.view());
  assert.deepEqual(whole(), [0, 0], "after resolve and next");
  await f.key("Escape", f.view());
  assert.equal(dialogOf(f).classList.contains("comments-review"), false);
  assert.equal(
    f.view().querySelectorAll(".message-body-clamped").length,
    0,
    "exit keeps messages readable",
  );
});

test("Resolve and next button and Open in Page", async (t) => {
  let closed = 0;
  const f = await fixture(t, { onClose: () => closed++ });
  await f.click(f.container.querySelector(".comments-review-start"));
  await f.click(f.container.querySelector(".review-resolve-next"));
  assert.deepEqual(f.calls, [{ action: "resolve", thread_id: "first" }]);
  await f.click(f.container.querySelector(".review-open-page"));
  assert.equal(closed, 1);
  await tick();
  assert.deepEqual(f.revealed, ["next"], "Open in Page shows the thread review moved to");
});

test("a kept inline-composer draft shows as Unsent comment with Continue and Discard", async (t) => {
  const { Store } = await import("./store.ts");
  let reopened = 0,
    cancelled = 0;
  const store = new Store({
    state: { name: "dismissed" },
    composer: { quote: "Picked words", draft: {} },
    body: "Half a thought",
  });
  const f = await fixture(t, {
    composer: { store, reopen: () => reopened++, cancel: () => cancelled++, focus() {} },
    session: {
      doc: A.from({ blocks: { block: { position: "a0", richText: "" } } }),
      canComment: true,
      commentMessage: () => undefined,
    },
  });
  const kept = f.container.querySelector(".comment-kept-draft");
  assert.match(kept.textContent, /Unsent comment/);
  assert.match(kept.textContent, /Half a thought/);
  // This draft no longer resolves against the Page, so it can only be discarded.
  assert.match(kept.querySelector('[role="alert"]').textContent, /Select another passage/);
  const buttons = [...kept.querySelectorAll("button")].map((b) => b.textContent);
  assert.deepEqual(buttons, ["Discard"]);
  await f.click(kept.querySelector("button"));
  assert.deepEqual([reopened, cancelled], [0, 1]);
});

test("a passage hovered in the Page marks its row", async (t) => {
  const f = await fixture(t, { hovered: "next" });
  assert.ok(f.row("next").classList.contains("thread-row-hovered"));
  assert.equal(f.row("first").classList.contains("thread-row-hovered"), false);
});

test("the passage card shows the copy from the first paint, without a text fallback", async (t) => {
  const page = document.body.appendChild(document.createElement("div"));
  page.className = "document";
  page.innerHTML = `<section class="page-block" data-block-id="block"><table><tbody><tr><td><strong><span class="comment-passage" data-comment-thread="first">Passage first</span></strong></td></tr></tbody></table></section>`;
  t.after(() => page.remove());
  const f = await fixture(t);
  // A synchronous act runs the commit and its effects but no task or frame:
  // what the browser paints first.
  act(() => f.row("first").click());
  const card = f.view().querySelector(".thread-passage");
  assert.equal(card.querySelector(".passage-snippet").hidden, false);
  assert.equal(card.querySelector("strong .copy-passage-active").textContent, "Passage first");
  assert.equal(card.querySelector(".thread-passage-text"), null, "no fallback flash");
});

test("the table excerpt keeps row labels, highlighted empty cells and live headers without editor controls", async (t) => {
  const page = document.body.appendChild(document.createElement("div"));
  page.className = "document";
  page.innerHTML = `<section class="page-block" data-block-id="block"><table>
    <tr><th>Task</th><th>Owner</th><th>Status</th></tr>
    <tr><td>Omitted</td><td>Mo</td><td>Ready</td></tr>
    <tr><td>Search</td><td id="live" class="comment-passage wg-selected-cell" data-comment-thread="first" contenteditable="true"><b class="peer-selection">Jo</b></td><td class="comment-passage" data-comment-thread="first"></td></tr>
  </table></section>`;
  t.after(() => page.remove());
  const item = thread("first");
  item.target = { kind: "selection", cells: true, anchor: { blockId: "block" } };
  item.selectionContext.table = { row: 2, column: 1, row_count: 1, column_count: 2 };
  const f = await fixture(t, { threads: [item] });
  await f.open("first");
  const snippet = f.view().querySelector(".passage-snippet");
  const values = (selector) =>
    [...snippet.querySelectorAll(selector)].map((node) => node.textContent);
  assert.deepEqual(values("th, td"), ["Task", "Owner", "Status", "Search", "Jo", ""]);
  assert.deepEqual(values(".copy-passage-active"), ["Jo", ""]);
  assert.deepEqual(values(".copy-passage-active b"), ["Jo"]);
  assert.equal(
    snippet.querySelector(
      "[id], [contenteditable], [data-comment-thread], .wg-selected-cell, .peer-selection",
    ),
    null,
  );
  assert.ok(snippet.hasAttribute("inert"));
  page.querySelector("th").textContent = "Project";
  page.querySelector("#live b").textContent = "Lee";
  await tick();
  assert.deepEqual(values("th, td"), ["Project", "Owner", "Status", "Search", "Lee", ""]);
});

for (const [column, width, height, caption, visible] of [
  [16, 4, 1, "2 of 4 selected columns", 2],
  [16, 4, 6, "4 of 6 selected rows · 2 of 4 selected columns", 8],
  [0, 4, 1, "3 of 4 selected columns", 3],
  [0, 3, 1, "3 of 20 columns", 3],
  [19, 1, 1, "3 of 20 columns", 1],
]) {
  test(`table excerpt counts visible selected columns for a ${height}×${width} selection at column ${column + 1}`, async (t) => {
    const page = document.body.appendChild(document.createElement("div"));
    t.after(() => page.remove());
    page.className = "document";
    page.innerHTML = '<section class="page-block"><table></table></section>';
    const source = page.querySelector("table");
    for (let r = 0; r <= height; r++) {
      const row = source.insertRow();
      for (let c = 0; c < 20; c++) {
        const cell = row.insertCell();
        cell.textContent = String(c + 1);
        if (r > 0 && c >= column && c < column + width) {
          cell.className = "comment-passage";
          cell.dataset.commentThread = "first";
        }
      }
    }
    const item = thread("first");
    item.target = { kind: "selection", cells: true, anchor: { blockId: "block" } };
    item.selectionContext.table = { row: 1, column, row_count: height, column_count: width };
    const f = await fixture(t, { threads: [item] });
    await f.open("first");
    const table = f.view().querySelector(".passage-table");
    assert.equal(table.querySelectorAll(".copy-passage-active").length, visible);
    assert.equal(table.caption.textContent, caption);
  });
}

test("a wide table excerpt keeps the selected word and its header in view", async (t) => {
  const page = document.body.appendChild(document.createElement("div"));
  page.className = "document";
  page.innerHTML = `<section class="page-block"><table>
    <tr><th>Task</th><th>From</th><th>To</th><th>Owner</th><th>Status</th></tr>
    <tr><td>Search</td><td>NY</td><td>SF</td><td>Jo</td><td>Needs <span class="comment-passage" data-comment-thread="first">review</span></td></tr>
  </table></section>`;
  t.after(() => page.remove());
  const f = await fixture(t);
  await f.open("first");
  const table = f.view().querySelector(".passage-table");
  assert.deepEqual(
    [...table.querySelectorAll("th")].map((node) => node.textContent),
    ["Task", "Owner", "Status"],
  );
  assert.equal(table.querySelector(".copy-passage-active").textContent, "review");
  assert.equal(table.caption.textContent, "3 of 5 columns");
});

test("the passage card copies the rendered paragraph, formatting and all, read-only", async (t) => {
  const page = document.body.appendChild(document.createElement("div"));
  page.className = "document";
  page.innerHTML = `<section class="page-block" data-block-id="block"><p>Before <strong>bold</strong> <span class="comment-passage" data-comment-thread="first" contenteditable="true">Passage first</span> <mark data-color="yellow">after</mark></p></section>`;
  t.after(() => page.remove());
  const f = await fixture(t);
  await f.open("first");
  await tick();
  const snippet = f.view().querySelector(".passage-snippet");
  assert.equal(snippet.hidden, false);
  assert.equal(snippet.querySelector("strong").textContent, "bold");
  assert.equal(snippet.querySelector("mark[data-color='yellow']").textContent, "after");
  const lit = snippet.querySelector(".copy-passage-active");
  assert.equal(lit.textContent, "Passage first");
  assert.equal(lit.hasAttribute("contenteditable"), false);
  assert.equal(
    snippet.querySelector("[data-comment-thread], .comment-passage"),
    null,
    "copies don't look like Page passages",
  );
  assert.equal(f.view().querySelector(".thread-passage-text"), null, "no plain-text fallback");
  await f.click(f.container.querySelector('[aria-label="Next thread"]'));
  await tick();
  assert.ok(
    f.view().querySelector(".thread-passage-text"),
    "unrendered passages fall back to text",
  );
});

test("a thread on screen is read through its newest message, once per message", async (t) => {
  // The stored messages, written in this order; the projection sorts by
  // createdAt, which puts the newest reply first.
  let stored = A.from({ first: { messages: {} }, next: { messages: {} } });
  const write = (thread, id) =>
    (stored = A.change(stored, (draft) => {
      draft[thread].messages[id] = { body: id };
    }));
  for (const id of ["first-0", "first-1", "first-2"]) write("first", id);
  write("next", "next-0");
  const read = [];
  const f = await fixture(t, { onRead: (mark) => read.push(mark) });
  f.props.session.commentMessage = (thread, id) => stored[thread]?.messages[id];
  f.props.threads[0].messages.reverse();
  await f.render();
  assert.deepEqual(read, [], "the list alone reads nothing");
  await f.open("first");
  assert.deepEqual(read, [{ thread_id: "first", message_id: "first-2" }]);
  await f.render();
  assert.equal(read.length, 1, "the same message is news once");
  write("first", "first-3");
  f.props.threads = f.props.threads.map((thread) =>
    thread.id === "first"
      ? {
          ...thread,
          messages: [
            ...thread.messages,
            { id: "first-3", body: "Later", author: { displayName: "Ada", driver: "Browser" } },
          ],
        }
      : thread,
  );
  await f.render();
  assert.deepEqual(read.at(-1), { thread_id: "first", message_id: "first-3" });
  await f.click(f.container.querySelector('[aria-label="Next thread"]'));
  assert.deepEqual(read.at(-1), { thread_id: "next", message_id: "next-0" });
  const count = read.length;
  f.props.open = false;
  await f.render();
  f.props.open = true;
  await f.render();
  assert.equal(read.length, count + 1, "reopening the panel on a thread reads it again");
});

test("a hidden tab reads nothing; a message that arrived meanwhile is read when it shows", async (t) => {
  let stored = A.from({ first: { messages: {} }, next: { messages: {} } });
  const write = (thread, id) =>
    (stored = A.change(stored, (draft) => {
      draft[thread].messages[id] = { body: id };
    }));
  for (const id of ["first-0", "first-1", "first-2"]) write("first", id);
  write("next", "next-0");
  let visibility = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  t.after(() => delete document.visibilityState);
  const show = async (state) => {
    visibility = state;
    await act(() => document.dispatchEvent(new window.Event("visibilitychange")));
  };
  const read = [];
  const f = await fixture(t, { onRead: (mark) => read.push(mark) });
  f.props.session.commentMessage = (thread, id) => stored[thread]?.messages[id];
  f.props.threads[0].messages.reverse();
  await f.render();
  await f.open("first");
  assert.deepEqual(read, [{ thread_id: "first", message_id: "first-2" }]);
  await show("hidden");
  write("first", "first-3");
  f.props.threads = f.props.threads.map((thread) =>
    thread.id === "first"
      ? {
          ...thread,
          messages: [
            ...thread.messages,
            { id: "first-3", body: "Later", author: { displayName: "Ada", driver: "Browser" } },
          ],
        }
      : thread,
  );
  await f.render();
  assert.equal(read.length, 1, "a reply that arrives while the tab is hidden isn't read");
  await show("visible");
  assert.deepEqual(read.at(-1), { thread_id: "first", message_id: "first-3" });
  assert.equal(read.length, 2);
});

test("the thread view's header draws the next-thread slot beside the thread on screen", async (t) => {
  const shown = [];
  const f = await fixture(t, {
    next: (thread) => {
      shown.push(thread.id);
      return createElement("span", { id: "next-slot" }, thread.id);
    },
  });
  assert.equal(f.container.querySelector("#next-slot"), null, "the list has no slot");
  await f.open("first");
  const slot = f.container.querySelector(".comments-thread-nav #next-slot");
  assert.equal(slot?.textContent, "first");
  await f.click(f.container.querySelector('[aria-label="Next thread"]'));
  assert.equal(f.container.querySelector("#next-slot")?.textContent, "next");
  assert.deepEqual([...new Set(shown)], ["first", "next"]);
  // Closing the panel keeps the thread view mounted, but not the control.
  f.props.open = false;
  await f.render();
  assert.equal(f.container.querySelector("#next-slot"), null, "a closed panel has no slot");
  f.props.open = true;
  await f.render();
  assert.equal(f.container.querySelector("#next-slot")?.textContent, "next");
});

/**
 * NextWaiting on its own, with list_comment_inbox answered by the test.
 * The control's InboxNext lives as long as its module and keeps the first
 * call and onOtherAccount it was given, so those reach this test's through
 * `nextHooks`, and each test binds its own account, which starts it over.
 */
const nextCalls = [];
const nextHooks = { call: null, otherAccount: null };
async function nextFixture(t, principal, props = {}) {
  nextCalls.length = 0;
  nextHooks.call = (operation, args) =>
    new Promise((resolve, reject) => nextCalls.push({ operation, args, resolve, reject }));
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const opened = [];
  let otherAccount = 0;
  nextHooks.otherAccount = () => otherAccount++;
  // The shell's InboxCount, as far as the control reads it.
  const count = {
    store: new Store({ name: "counted", principal, waiting: 2, read: 0 }),
    refreshed: 0,
    refresh() {
      this.refreshed++;
    },
  };
  const { waiting = 2, ...rest } = props;
  if (waiting === null) count.store.update(() => ({ name: "unknown", principal, read: 0 }));
  else count.store.update((value) => ({ ...value, waiting }));
  const current = {
    call: (...args) => nextHooks.call(...args),
    onOtherAccount: () => nextHooks.otherAccount(),
    open: (id, link) => opened.push({ id, ...link }),
    count,
    pageId: "page-a",
    threadId: "t1",
    ...rest,
  };
  const render = async ({ waiting, ...changes } = {}) => {
    Object.assign(current, changes);
    if (waiting !== undefined)
      count.store.update(() => ({ name: "counted", principal, waiting, read: 0 }));
    await act(() => root.render(createElement(NextWaiting, current)));
    await tick();
  };
  await render();
  t.after(async () => {
    await act(() => root.unmount());
    container.remove();
  });
  const row = (page, thread) => ({ page_id: page, thread_id: thread, title: `Plan ${page}` });
  return {
    opened,
    render,
    row,
    count,
    otherAccount: () => otherAccount,
    button: () => container.querySelector("button.comments-next"),
    /** Answer the latest read with `rows`, for `who`. */
    async answer(rows, who = principal) {
      await act(async () => {
        nextCalls.at(-1).resolve({ principal: who, threads: rows });
        await Promise.resolve();
      });
      await tick();
    },
  };
}

test("Next waiting thread shows only while a thread other than this one waits", async (t) => {
  const f = await nextFixture(t, "user:next-shows");
  assert.equal(nextCalls.length, 1, "showing the thread reads");
  assert.deepEqual(nextCalls[0].args, { view: "waiting", limit: 10 });
  assert.equal(f.button(), null, "nothing shows before the answer");
  // The thread on screen, whose mark hasn't landed, is not offered.
  await f.answer([f.row("page-a", "t1")]);
  assert.equal(f.button(), null, "no disabled button: nothing at all");
  // More threads come to wait: the control reads again.
  await f.render({ waiting: 3 });
  assert.equal(nextCalls.length, 2);
  await f.answer([f.row("page-a", "t1"), f.row("page-b", "t9")]);
  assert.equal(f.button()?.getAttribute("aria-label"), "Next waiting thread, 3 waiting");
  assert.match(f.button().textContent, /3/);
  // Fewer waiting (the mark landed) reads nothing more.
  await f.render({ waiting: 2 });
  assert.equal(nextCalls.length, 2);
  assert.equal(f.button()?.getAttribute("aria-label"), "Next waiting thread, 2 waiting");
});

test("following Next waiting thread opens that row's Page with its thread", async (t) => {
  const f = await nextFixture(t, "user:next-follows");
  await f.answer([f.row("page-b", "t9"), f.row("page-a", "t2")]);
  await act(async () => f.button().click());
  assert.equal(nextCalls.length, 2, "pressing reads again");
  await f.answer([f.row("page-b", "t9"), f.row("page-a", "t2")]);
  assert.deepEqual(f.opened, [{ id: "page-b", thread: "t9", slug: "Plan-page-b" }]);
  // A next thread on this same Page opens through the same call.
  await f.render({ pageId: "page-b", threadId: "t9" });
  await f.answer([f.row("page-b", "t9"), f.row("page-a", "t2")]);
  await act(async () => f.button().click());
  await f.answer([f.row("page-a", "t2")]);
  assert.deepEqual(f.opened.at(-1), { id: "page-a", thread: "t2", slug: "Plan-page-a" });
});

test("Next waiting thread drops an answer for another account", async (t) => {
  const f = await nextFixture(t, "user:next-mine");
  await f.answer([f.row("page-b", "t9")], "user:someone-else");
  assert.equal(f.button(), null);
  assert.equal(f.otherAccount(), 1);
  assert.deepEqual(f.opened, []);
});

test("Next waiting thread starts over when another account signs in", async (t) => {
  const f = await nextFixture(t, "user:next-first");
  await f.answer([f.row("page-b", "t9")]);
  assert.ok(f.button(), "the first account's next thread is offered");
  // The second account has fewer threads waiting: its count did not rise.
  await act(async () => {
    f.count.store.update(() => ({
      name: "counted",
      principal: "user:next-second",
      waiting: 1,
      read: 0,
    }));
  });
  await tick();
  assert.equal(f.button(), null, "the first account's row is not offered to the second");
  assert.equal(nextCalls.length, 2, "the list is read again for the second account");
  await f.answer([f.row("page-c", "t3")], "user:next-second");
  assert.equal(f.button()?.getAttribute("aria-label"), "Next waiting thread, 1 waiting");
  assert.equal(f.otherAccount(), 0);
});

test("Next waiting thread doesn't loop for a read-only credential whose threads stay unread", async (t) => {
  const f = await nextFixture(t, "user:next-read-only");
  // No marks are sent: every read lists both threads.
  const both = [f.row("page-a", "t1"), f.row("page-b", "t9")];
  await f.answer(both);
  await act(async () => f.button().click());
  await f.answer(both);
  await f.render({ pageId: "page-b", threadId: "t9" });
  await f.answer(both);
  await act(async () => f.button().click());
  await f.answer(both);
  assert.deepEqual(
    f.opened.map((open) => open.thread),
    ["t9", "t1"],
  );
  // Back on the first thread, both were visited through the control.
  await f.render({ pageId: "page-a", threadId: "t1" });
  await f.answer(both);
  assert.equal(f.button(), null);
  assert.equal(f.opened.length, 2);
});

test("Next waiting thread reads an unknown count once, and the list only once threads wait", async (t) => {
  const f = await nextFixture(t, "user:next-unknown", { waiting: null });
  assert.equal(f.count.refreshed, 1, "an unknown count is read");
  assert.equal(nextCalls.length, 0, "the list waits for the count");
  await f.render();
  assert.equal(f.count.refreshed, 1, "a render asks for nothing more");
  await f.render({ waiting: 2 });
  assert.equal(nextCalls.length, 1);
  await f.answer([f.row("page-b", "t9")]);
  assert.equal(f.button()?.getAttribute("aria-label"), "Next waiting thread, 2 waiting");
  // Nothing waits: the control goes, with no read.
  await f.render({ waiting: 0 });
  assert.equal(f.button(), null);
  assert.equal(nextCalls.length, 1);
});

test("Next waiting thread asks before leaving an unsent comment for another Page", async (t) => {
  const answers = [];
  const confirm = globalThis.confirm;
  globalThis.confirm = (message) => (answers.push(message), answers.length > 1);
  const draft = reloadGate.watchDrafts();
  t.after(() => {
    globalThis.confirm = confirm;
    draft.stop();
  });
  draft.set(true);
  const f = await nextFixture(t, "user:next-draft");
  const elsewhere = [f.row("page-b", "t9")];
  await f.answer(elsewhere);
  // The press reads for a thread on this Page before it asks.
  await act(async () => f.button().click());
  assert.equal(nextCalls.length, 2, "the press reads the list");
  assert.equal(answers.length, 0, "nothing is asked before the read answers");
  await f.answer(elsewhere);
  assert.equal(answers.length, 1, "it asks");
  assert.deepEqual(f.opened, [], "a no leaves the draft where it is");
  assert.ok(f.button(), "the row stays offered");
  // A yes presses again without the draft, and that press follows the row.
  await act(async () => f.button().click());
  await f.answer(elsewhere);
  assert.equal(answers.length, 2);
  await f.answer(elsewhere);
  assert.deepEqual(f.opened, [{ id: "page-b", thread: "t9", slug: "Plan-page-b" }]);
});

test("Next waiting thread opens a thread on this Page over an unsent comment without asking", async (t) => {
  const answers = [];
  const confirm = globalThis.confirm;
  globalThis.confirm = (message) => (answers.push(message), true);
  const draft = reloadGate.watchDrafts();
  t.after(() => {
    globalThis.confirm = confirm;
    draft.stop();
  });
  draft.set(true);
  const f = await nextFixture(t, "user:next-draft-here");
  // The newest waiting thread is on another Page; this Page's own is below it.
  const rows = [f.row("page-b", "t9"), f.row("page-a", "t2")];
  await f.answer(rows);
  await act(async () => f.button().click());
  await f.answer(rows);
  assert.deepEqual(f.opened, [{ id: "page-a", thread: "t2", slug: "Plan-page-a" }]);
  assert.deepEqual(answers, [], "the draft stays, so nothing is asked");
});

test("thread view renders typing/thinking/stale activity and emits browser typing heartbeats", async (t) => {
  const f = await fixture(t);
  const typingCalls = [];
  const listeners = new Set();
  const now = 10_000;
  f.props.session.now = () => now;
  f.props.session.watchPresence = (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  };
  f.props.session.publishCommentTyping = (threadId) => typingCalls.push(threadId);
  f.props.session.threadActivity = new Map([
    [
      "ta1",
      {
        activity_id: "ta1",
        thread_id: "next",
        principal: "user:kyle",
        displayName: "Kyle",
        driver: "Chalkie",
        actor: "agent:chalkie",
        agent: null,
        session: null,
        state: "computing",
        message: "querying RPTTF schedule",
        updated: now,
        staleAt: now + 45_000,
        until: now + 300_000,
      },
    ],
  ]);
  f.props.session.commentTypingPeers = new Map([
    [
      "peer1",
      {
        thread_id: "next",
        at: now,
        until: now + 12_000,
        displayName: "Alice",
        profile: { principal: "user:alice", displayName: "Alice", driver: "Browser" },
      },
    ],
  ]);

  await f.open("next");
  const lines = [...f.view().querySelectorAll(".thread-activity-line")].map((el) => el.textContent);
  assert.deepEqual(lines, ["Agent agent: — querying RPTTF schedule", "Alice is typing…"]);

  // Typing in the reply composer emits thread_id; cancelling clears with null.
  await f.click(f.view().querySelector(".thread-reply-button"));
  await f.type(f.view().querySelector("textarea"), "Working on it");
  assert.equal(typingCalls.at(-1), "next");
  await f.click(
    f
      .view()
      .querySelector(
        'button[aria-label="Hide reply"], .comment-reply-form button[type="button"]:last-of-type',
      ),
  );
  assert.equal(typingCalls.at(-1), null);
});

test("opening the non-modal panel from a clicked passage keeps focus in an editable document", async (t) => {
  const originalShow = dom.window.HTMLDialogElement.prototype.show;
  dom.window.HTMLDialogElement.prototype.show = function () {
    this.open = true;
    // Mirror Chromium's HTML dialog focusing steps: show() focuses the first
    // focusable descendant inside the dialog.
    this.querySelector("button")?.focus();
  };
  t.after(() => {
    dom.window.HTMLDialogElement.prototype.show = originalShow;
  });

  const editor = document.body.appendChild(document.createElement("div"));
  editor.setAttribute("contenteditable", "true");
  editor.tabIndex = 0;
  editor.textContent = "Only collaborators should read this sentence.";
  t.after(() => editor.remove());

  const f = await fixture(t, { open: false });
  editor.focus();
  const range = document.createRange();
  range.setStart(editor.firstChild, 5);
  range.collapse(true);
  const selection = document.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);

  f.props.open = true;
  f.props.target = { id: "first", source: "passage", request: 1 };
  await f.render();

  assert.equal(
    document.activeElement,
    editor,
    "dialog.show() does not steal focus from the editor",
  );
  assert.equal(document.getSelection().anchorNode, editor.firstChild);
  assert.equal(document.getSelection().anchorOffset, 5);
  assert.ok(f.view(), "the clicked passage's thread still opens in the side panel");

  // Opening from a non-editable trigger button still moves focus into the dialog.
  const trigger = document.body.appendChild(document.createElement("button"));
  t.after(() => trigger.remove());
  f.props.open = false;
  f.props.target = null;
  await f.render();
  trigger.focus();
  f.props.open = true;
  await f.render();
  assert.ok(
    f.container.querySelector("dialog").contains(document.activeElement),
    "opening from a header button still focuses the dialog",
  );
});

test("the empty Comments illustration loads only when the panel opens", async (t) => {
  const f = await fixture(t, { open: false, threads: [] });
  const art = () => f.container.querySelector(".comments-empty img");
  assert.equal(!!art(), false);
  f.props.open = true;
  await f.render();
  assert.equal(art().getAttribute("src"), "/empty-comments.webp");
  f.props.threads = [thread("first")];
  await f.render();
  assert.equal(!!art(), false);
});
