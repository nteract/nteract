import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import * as machine from "./delete-project-machine.mjs";
import { DeleteProjectDialog } from "./DeleteProjectDialog.jsx";

const PROJECT_ID = "prj_11111111-1111-4111-8111-111111111111";

const SAMPLE_PREVIEW = {
  project_id: PROJECT_ID,
  title: "UISDK Design System",
  preview_token: "pp1.fixture",
  collaborators: [{ principal: "user:a", display_name: "Ivan", role: "editor" }],
  pending_invitations: 1,
  comment_count: 2,
};

test("delete-project-machine transitions across loading, ready, deleting, blocked, failed, and close", () => {
  const start = machine.initialDeleteProject(PROJECT_ID);
  assert.deepEqual(start, { name: "loading", projectId: PROJECT_ID });
  assert.deepEqual(machine.openingEffects(start), [{ type: "loadPreview", projectId: PROJECT_ID }]);

  // Blocked (project_not_empty) -> retry -> loading -> ready.
  const blocked = machine.transition(start, {
    type: "previewBlocked",
    message: "Move them out first",
  });
  assert.equal(blocked.state.name, "blocked");
  const retryBlocked = machine.transition(blocked.state, { type: "retry" });
  assert.equal(retryBlocked.state.name, "loading");
  assert.deepEqual(retryBlocked.effects, [{ type: "loadPreview", projectId: PROJECT_ID }]);

  // Failed -> retry -> loading -> ready.
  const failed = machine.transition(start, { type: "previewFailed", message: "Network down" });
  assert.equal(failed.state.name, "failed");
  const retryFailed = machine.transition(failed.state, { type: "retry" });
  assert.equal(retryFailed.state.name, "loading");

  // Ready -> confirm -> deleting (ignores close) -> outcome_unknown keeps nonce -> retry reuses nonce -> succeeded.
  const ready = machine.transition(start, { type: "previewLoaded", preview: SAMPLE_PREVIEW });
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
    message: "Uncertain outcome",
    keepNonce: true,
  });
  assert.equal(uncertain.state.name, "ready");
  assert.equal(uncertain.state.nonce, "nonce-1");
  const retryConfirm = machine.transition(uncertain.state, { type: "confirm", nonce: "nonce-2" });
  assert.equal(retryConfirm.effects[0].nonce, "nonce-1", "outcome_unknown retry reuses nonce");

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
    HTMLElement: globalThis.HTMLElement,
    HTMLDialogElement: globalThis.HTMLDialogElement,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.Node = dom.window.Node;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.HTMLDialogElement = dom.window.HTMLDialogElement;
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
  t.after(() => {
    act(() => root.unmount());
    Object.assign(globalThis, saved);
    dom.window.close();
  });
  act(() => {
    root.render(createElement(DeleteProjectDialog, props));
  });
  return { dom, container };
}

test("DeleteProjectDialog shows non-empty blocker, retries preview, and confirms permanent delete", async (t) => {
  const calls = [];
  let blockedOnce = true;
  const deleted = [];
  const closed = [];
  const tool = async (name, args) => {
    calls.push([name, args]);
    if (name === "delete_project" && args.action === "preview") {
      if (blockedOnce) {
        blockedOnce = false;
        throw Object.assign(
          Error(
            "This Project still has 5 Pages. Move them out of the Project or purge them from Trash first.",
          ),
          { status: 409, code: "project_not_empty" },
        );
      }
      return SAMPLE_PREVIEW;
    }
    if (name === "delete_project" && args.action === "confirm") {
      return { project_id: PROJECT_ID, deleted: true };
    }
    throw Error(`unexpected ${name}`);
  };

  const { container } = mountDialog(t, {
    tool,
    projectId: PROJECT_ID,
    title: "UISDK Design System",
    onClose: () => closed.push(true),
    onDeleted: (id) => deleted.push(id),
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

  // First preview was blocked with project_not_empty: shows actionable message + Check again.
  assert.match(container.textContent, /still has 5 Pages/);
  const retryBtn = [...container.querySelectorAll("button")].find((b) =>
    b.textContent.includes("Check again"),
  );
  assert.ok(retryBtn);
  await act(async () => {
    retryBtn.click();
    await new Promise((r) => setTimeout(r, 0));
  });

  // Second preview succeeds: shows consequences from purgeSummary + Delete permanently.
  assert.match(container.textContent, /2 comments will be deleted/);
  assert.match(container.textContent, /1 collaborator will lose access: Ivan/);
  assert.match(container.textContent, /1 pending invitation will be cancelled/);
  const confirmBtn = [...container.querySelectorAll("button")].find((b) =>
    b.textContent.includes("Delete permanently"),
  );
  assert.ok(confirmBtn);
  await act(async () => {
    confirmBtn.click();
    await new Promise((r) => setTimeout(r, 0));
  });

  assert.deepEqual(deleted, [PROJECT_ID]);
  assert.equal(closed.length, 0);
  const confirmCall = calls.find(([, args]) => args.action === "confirm");
  assert.equal(confirmCall[1].preview_token, "pp1.fixture");
  assert.ok(confirmCall[1].nonce);
});
