import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { PageNotices } from "./PageNotices.tsx";

const noop = () => {};
const baseSession = () => ({
  authRequired: false,
  authProblem: "",
  retryConnection: noop,
  accessProblem: "",
  accessReloadRequired: false,
  refusalEvidence: null,
  recoveryCapture: null,
  trash: null,
  canRestore: false,
  schemaGate: { editable: true },
});

const renderNotices = (overrides = {}, recoveryState = null) =>
  JSDOM.fragment(
    renderToStaticMarkup(
      createElement(PageNotices, {
        session: { ...baseSession(), ...overrides },
        recoveryState,
        onDownloadDraft: noop,
        onReloadAccess: noop,
        onSaveRecoveryCopy: noop,
        onRestoreCurrent: noop,
        onShowTrash: noop,
        onSchemaReload: async () => null,
      }),
    ),
  );

test("PageNotices renders nothing when no page-level notice state is active", () => {
  const frag = renderNotices();
  assert.equal(frag.querySelectorAll('[data-slot="notice"]').length, 0);
});

test("PageNotices renders all five page-level banners as full-bleed chrome strips with actions", () => {
  const frag = renderNotices(
    {
      authRequired: true,
      authProblem: "Session expired.",
      accessProblem: "This Page is in its owner's Trash.",
      accessReloadRequired: true,
      refusalEvidence: { code: "schema_refused" },
      recoveryCapture: { state: { name: "archived" } },
      trash: { trashed_at: "2026-12-03T00:00:00Z" },
      canRestore: true,
      schemaGate: { editable: false },
    },
    { name: "archived", record: { principal: "p", page_id: "id" } },
  );

  const notices = [...frag.querySelectorAll('[data-slot="notice"]')];
  assert.equal(notices.length, 5, "all five notice branches render");
  for (const notice of notices) {
    assert.equal(notice.getAttribute("data-variant"), "strip");
    assert.ok(
      notice.querySelector('[data-slot="notice-actions"] button'),
      "each has action buttons",
    );
  }
  assert.equal(notices[0].getAttribute("data-tone"), "error");
  assert.equal(notices[0].getAttribute("role"), "alert");
  assert.match(notices[0].textContent, /Session expired\./);
  assert.equal(notices[1].getAttribute("data-tone"), "warning");
  assert.match(notices[1].textContent, /Download local draft/);
  assert.match(notices[1].textContent, /Reload current Page/);
  assert.equal(notices[2].getAttribute("data-tone"), "warning");
  assert.match(notices[2].textContent, /Sync returned schema_refused/);
  assert.match(notices[2].textContent, /Download recovery copy/);
  assert.equal(notices[3].getAttribute("data-tone"), "neutral");
  assert.match(notices[3].textContent, /Open Trash/);
  assert.match(notices[3].textContent, /Restore/);
  assert.equal(notices[4].getAttribute("data-tone"), "warning");
  assert.equal(notices[4].getAttribute("role"), "alert");
  assert.match(notices[4].textContent, /Reload/);
});

// Which notice states offer Save recovery copy. The page menu has no such
// entry, so these are the only places it shows.
const recoveryButtons = (frag) =>
  [...frag.querySelectorAll("button")]
    .filter((button) => /recovery copy/i.test(button.textContent))
    .map((button) => `${button.textContent}${button.disabled ? " (disabled)" : ""}`);

test("Save recovery copy shows after a sync refusal, and while a capture is under way", () => {
  const capture = (name) => ({ state: { name } });
  for (const [label, overrides, expected] of [
    ["nothing wrong", {}, []],
    ["a capture that never started", { recoveryCapture: capture("idle") }, []],
    [
      "an access problem alone",
      { accessProblem: "You no longer have access.", recoveryCapture: capture("idle") },
      [],
    ],
    ["a refusal with no capture to run", { refusalEvidence: { code: "schema_refused" } }, []],
    [
      "a sync refusal",
      { refusalEvidence: { code: "schema_refused" }, recoveryCapture: capture("idle") },
      ["Save recovery copy"],
    ],
    ["capturing", { recoveryCapture: capture("capturing") }, ["Save recovery copy (disabled)"]],
    ["persisting", { recoveryCapture: capture("persisting") }, ["Save recovery copy (disabled)"]],
    ["a failed capture", { recoveryCapture: capture("failed") }, ["Retry saving recovery copy"]],
  ])
    assert.deepEqual(recoveryButtons(renderNotices(overrides)), expected, label);
});
