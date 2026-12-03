import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import * as machine from "./delete-project-machine.ts";
import { DeleteProjectDialog } from "./DeleteProjectDialog.tsx";

const PROJECT_ID = "prj_11111111-1111-4111-8111-111111111111";

const SAMPLE_PREVIEW = {
  project_id: PROJECT_ID,
  title: "UISDK Design System",
  preview_token: "pp1.fixture",
  collaborators: [{ principal: "user:a", display_name: "Ivan", role: "editor" }],
  pending_invitations: 1,
  comment_count: 2,
};

test("delete-project-machine transitions across loading, ready, deleting, blocked, failed, stale requestId, and close", () => {
  const start = machine.initialDeleteProject(PROJECT_ID);
  assert.deepEqual(start, { name: "loading", projectId: PROJECT_ID, requestId: 1 });
  assert.deepEqual(machine.openingEffects(start), [
    { type: "loadPreview", projectId: PROJECT_ID, requestId: 1 },
  ]);

  // Stale preview response with mismatched requestId is ignored.
  const stale = machine.transition(start, {
    type: "previewLoaded",
    requestId: 99,
    preview: SAMPLE_PREVIEW,
  });
  assert.equal(stale.state, start);

  // Blocked (project_not_empty) -> retry -> loading(requestId: 2) -> ignores stale requestId 1.
  const blocked = machine.transition(start, {
    type: "previewBlocked",
    requestId: 1,
    message: "Move them out first",
  });
  assert.equal(blocked.state.name, "blocked");
  const retryBlocked = machine.transition(blocked.state, { type: "retry" });
  assert.deepEqual(retryBlocked.state, { name: "loading", projectId: PROJECT_ID, requestId: 2 });
  assert.deepEqual(retryBlocked.effects, [
    { type: "loadPreview", projectId: PROJECT_ID, requestId: 2 },
  ]);
  const lateStale = machine.transition(retryBlocked.state, {
    type: "previewBlocked",
    requestId: 1,
    message: "Stale",
  });
  assert.equal(lateStale.state, retryBlocked.state);

  // Failed -> retry -> loading -> ready.
  const failed = machine.transition(start, {
    type: "previewFailed",
    requestId: 1,
    message: "Network down",
  });
  assert.equal(failed.state.name, "failed");
  const retryFailed = machine.transition(failed.state, { type: "retry" });
  assert.equal(retryFailed.state.name, "loading");

  // Ready -> confirm -> deleting (ignores close) -> uncertain failure keeps nonce -> retry reuses nonce -> succeeded.
  const ready = machine.transition(start, {
    type: "previewLoaded",
    requestId: 1,
    preview: SAMPLE_PREVIEW,
  });
  assert.equal(ready.state.name, "ready");
  const deleting = machine.transition(ready.state, { type: "confirm", nonce: "nonce-1" });
  assert.equal(deleting.state.name, "deleting");
  assert.deepEqual(deleting.effects, [
    {
      type: "confirmDelete",
      projectId: PROJECT_ID,
      previewToken: "pp1.fixture",
      nonce: "nonce-1",
    },
  ]);
  const ignoreClose = machine.transition(deleting.state, { type: "close" });
  assert.equal(ignoreClose.state, deleting.state);
  assert.deepEqual(ignoreClose.effects, []);

  const uncertain = machine.transition(deleting.state, {
    type: "confirmFailed",
    message: "Network failed",
    keepNonce: true,
  });
  assert.equal(uncertain.state.name, "ready");
  assert.equal(uncertain.state.nonce, "nonce-1");
  const retryConfirm = machine.transition(uncertain.state, { type: "confirm", nonce: "nonce-2" });
  assert.equal(retryConfirm.effects[0].nonce, "nonce-1", "uncertain retry reuses nonce");

  // purge_preview_invalid transitions to failed so Retry loads a fresh preview token.
  const invalidPreview = machine.transition(deleting.state, {
    type: "confirmPreviewInvalid",
    message: "Preview expired",
  });
  assert.equal(invalidPreview.state.name, "failed");
  const refreshed = machine.transition(invalidPreview.state, { type: "retry" });
  assert.equal(refreshed.state.name, "loading");
  assert.equal(refreshed.state.requestId, 2);

  const done = machine.transition(retryConfirm.state, { type: "succeeded" });
  assert.equal(done.state.name, "deleted");
  assert.deepEqual(done.effects, [{ type: "finish", projectId: PROJECT_ID }]);

  // Confirm encountering project_not_empty transitions cleanly to blocked.
  const arrivedPage = machine.transition(deleting.state, {
    type: "confirmBlocked",
    message: "A Page arrived",
  });
  assert.equal(arrivedPage.state.name, "blocked");

  // Dismiss from ready emits dismiss.
  const dismissed = machine.transition(ready.state, { type: "close" });
  assert.equal(dismissed.state.name, "dismissed");
  assert.deepEqual(dismissed.effects, [{ type: "dismiss" }]);
});

function mountDialog(t, props) {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "https://pages.example/project/" + PROJECT_ID,
  });
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    Node: globalThis.Node,
    NodeFilter: globalThis.NodeFilter,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLDialogElement: globalThis.HTMLDialogElement,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    MutationObserver: globalThis.MutationObserver,
    getComputedStyle: globalThis.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.Node = dom.window.Node;
  globalThis.NodeFilter = dom.window.NodeFilter;
  globalThis.Element = dom.window.Element;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.HTMLInputElement = dom.window.HTMLInputElement;
  globalThis.HTMLDialogElement = dom.window.HTMLDialogElement;
  globalThis.Event = dom.window.Event;
  globalThis.CustomEvent = dom.window.CustomEvent;
  globalThis.MutationObserver = dom.window.MutationObserver;
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  if (!dom.window.HTMLDialogElement.prototype.showModal) {
    dom.window.HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    dom.window.HTMLDialogElement.prototype.close = function () {
      this.open = false;
    };
  }
  const container = dom.window.document.getElementById("root");
  const root = createRoot(container);
  t.after(async () => {
    act(() => root.unmount());
    await new Promise((resolve) => setTimeout(resolve, 0));
    dom.window.close();
    Object.assign(globalThis, saved);
  });
  act(() => {
    root.render(createElement(DeleteProjectDialog, props));
  });
  return { dom, container };
}

test("DeleteProjectDialog shows non-empty blocker, recovers from purge_preview_invalid, preserves nonce on NETWORK_ERROR, and ignores cancel while busy", async (t) => {
  const calls = [];
  let previewCount = 0;
  let confirmCount = 0;
  let finishConfirm;
  const deleted = [];
  const closed = [];
  const tool = async (name, args) => {
    calls.push([name, args]);
    if (name === "delete_project" && args.action === "preview") {
      previewCount++;
      if (previewCount === 1) {
        throw Object.assign(
          Error(
            "This Project still has 5 Pages. Move them out of the Project or purge them from Trash first.",
          ),
          { status: 409, code: "project_not_empty" },
        );
      }
      return { ...SAMPLE_PREVIEW, preview_token: `pp1.tok-${previewCount}` };
    }
    if (name === "delete_project" && args.action === "confirm") {
      confirmCount++;
      if (confirmCount === 1) {
        throw Object.assign(Error("Preview expired"), {
          status: 409,
          code: "purge_preview_invalid",
        });
      }
      if (confirmCount === 2) {
        throw Object.assign(Error("Network error"), { code: "NETWORK_ERROR" });
      }
      return new Promise((resolve) => {
        finishConfirm = () => resolve({ project_id: PROJECT_ID, deleted: true });
      });
    }
    throw Error(`unexpected ${name}`);
  };

  const { dom } = mountDialog(t, {
    tool,
    projectId: PROJECT_ID,
    title: "UISDK Design System",
    onClose: () => closed.push(true),
    onDeleted: (id) => deleted.push(id),
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  const scope = () => dom.window.document.body;

  // 1. Blocked with project_not_empty -> Check again loads preview #2.
  assert.match(scope().textContent, /still has 5 Pages/);
  await act(async () => {
    [...scope().querySelectorAll("button")]
      .find((b) => b.textContent.includes("Check again"))
      .click();
    await new Promise((r) => setTimeout(r, 0));
  });
  assert.match(scope().textContent, /2 comments will be deleted/);
  assert.match(scope().textContent, /1 collaborator will lose access: Ivan/);

  // 2. First confirm hits purge_preview_invalid -> shows Retry -> loads fresh preview #3.
  await act(async () => {
    [...scope().querySelectorAll("button")]
      .find((b) => b.textContent.includes("Delete permanently"))
      .click();
    await new Promise((r) => setTimeout(r, 0));
  });
  assert.match(scope().textContent, /Preview expired/);
  await act(async () => {
    [...scope().querySelectorAll("button")].find((b) => b.textContent === "Retry").click();
    await new Promise((r) => setTimeout(r, 0));
  });

  // 3. Second confirm hits NETWORK_ERROR -> preserves nonce on third confirm, ignores Escape while in flight.
  await act(async () => {
    [...scope().querySelectorAll("button")]
      .find((b) => b.textContent.includes("Delete permanently"))
      .click();
    await new Promise((r) => setTimeout(r, 0));
  });
  assert.match(scope().textContent, /Network error/);
  await act(async () => {
    [...scope().querySelectorAll("button")]
      .find((b) => b.textContent.includes("Delete permanently"))
      .click();
    await new Promise((r) => setTimeout(r, 0));
  });
  const dialog = dom.window.document.querySelector('[role="alertdialog"]');
  act(() => {
    dialog.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
  assert.equal(closed.length, 0, "cancel is ignored while deletion is in flight");
  assert.equal(deleted.length, 0);

  await act(async () => {
    finishConfirm();
    await new Promise((r) => setTimeout(r, 0));
  });
  assert.deepEqual(deleted, [PROJECT_ID]);
  const confirms = calls.filter(([, args]) => args.action === "confirm");
  assert.equal(confirms.length, 3);
  assert.equal(confirms[1][1].preview_token, "pp1.tok-3");
  assert.equal(
    confirms[2][1].nonce,
    confirms[1][1].nonce,
    "retry after NETWORK_ERROR reuses the exact nonce",
  );
});
