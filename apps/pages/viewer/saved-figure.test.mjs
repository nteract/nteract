import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { showSavedFigure } from "./saved-figure.ts";
import { themeStore } from "./theme.ts";

const asset = "a".repeat(64);
const picture = {
  asset_id: asset,
  width: 704,
  height: 408,
  view_revision: "1",
  theme: "light",
  fingerprint: "old",
};
function setup(t) {
  const { window } = new JSDOM("<section></section>", { url: "https://example.test" });
  t.after(() => window.close());
  const session = {
    pageId: "one",
    identity: { principal: "reader" },
    localPage: {
      principal: "reader",
      page_id: "one",
      document_id: "doc",
      replicaKey: "2:reader",
      grant_revision: 3,
    },
    connection: { view_snapshots: { plot: { light: picture } } },
  };
  const dom = window.document.querySelector("section");
  const show = (revision = "1") => {
    showSavedFigure(session, dom, "plot", revision);
    return dom.querySelector("img:not([hidden])");
  };
  const loaded = (img) => img.dispatchEvent(new window.Event("load"));
  return { window, dom, session, show, loaded };
}

test("a decoded default image survives offline and stale inputs without changing current snapshots", (t) => {
  const { dom, session, show, loaded, window } = setup(t);
  const img = show();
  assert.equal(img.style.height, "204px");
  assert.equal(window.localStorage.length, 0);
  loaded(img);
  assert.ok(dom.querySelector("[data-saved]"));
  dom.replaceChildren();
  delete session.connection;
  assert.equal(show().getAttribute("src"), "/api/pages/one/assets/" + asset);
  assert.equal(dom.querySelector(".preview-view").dataset.renderer, "chart");
  session.connection = { view_snapshots: {} };
  const current = show();
  assert.equal(current.src, img.src);
  assert.deepEqual(session.connection.view_snapshots, {});
  current.dispatchEvent(new window.Event("error"));
  assert.equal(dom.childElementCount, 0);
  assert.equal(show("2"), null);
});

test("a hint belongs to its authorized local replica, grant, view, revision and theme", (t) => {
  const { dom, session, show, loaded } = setup(t);
  loaded(show());
  dom.replaceChildren();
  delete session.connection;
  const page = session.localPage;
  for (const diff of [
    { principal: "another" },
    { page_id: "two" },
    { document_id: "doc2" },
    { replicaKey: "3:reader" },
    { grant_revision: 4 },
    { recovery_sequence: 1 },
    { resetReplica: true },
    { deleted: true },
    { revoked: true },
    { retired: "access" },
    { access: { trashed: true } },
    { access: { canRead: false } },
  ]) {
    session.localPage = { ...page, ...diff };
    assert.equal(show(), null, JSON.stringify(diff));
  }
  session.localPage = null;
  assert.equal(show(), null);
  session.localPage = page;
  session.identity = { principal: "another" };
  assert.equal(show(), null);
  session.identity = { principal: "reader" };
  showSavedFigure(session, dom, "other");
  assert.equal(dom.childElementCount, 0);
  const mode = themeStore.getSnapshot().mode;
  try {
    themeStore.setMode("dark");
    assert.equal(show(), null);
  } finally {
    themeStore.setMode(mode);
  }
  assert.ok(show());
  session.accessDenied = true;
  assert.equal(show(), null);
});

test("a replacement commits on load, never on a failed or superseded download", (t) => {
  const { dom, session, show, loaded, window } = setup(t);
  const old = show();
  loaded(old);
  const replace = (letter) => {
    session.connection.view_snapshots.plot.light = { ...picture, asset_id: letter.repeat(64) };
    assert.equal(show(), old);
    return dom.querySelector("img[hidden]");
  };
  replace("b").dispatchEvent(new window.Event("error"));
  const superseded = replace("c");
  const fresh = replace("d");
  loaded(superseded);
  assert.equal(dom.querySelector("img:not([hidden])"), old);
  loaded(fresh);
  assert.equal(show(), fresh);
  dom.replaceChildren();
  delete session.connection;
  assert.equal(show().src, fresh.src);
});

test("late loads cannot save pictures for a new account and corrupt storage is a miss", (t) => {
  const { session, show, loaded, window } = setup(t);
  const img = show();
  session.identity = null;
  loaded(img);
  assert.equal(window.localStorage.length, 0);
  session.identity = { principal: "reader" };
  loaded(show());
  delete session.connection;
  window.localStorage.setItem(window.localStorage.key(0), "{");
  assert.equal(show(), null);
});

test("only the most recent 100 hints survive, without image bytes or source descriptions", (t) => {
  const { dom, session, loaded, window } = setup(t);
  for (let n = 0; n <= 100; n++) {
    const id = "plot" + n;
    session.connection.view_snapshots[id] = { light: picture, executable: true };
    showSavedFigure(session, dom, id);
    loaded(dom.querySelector("img"));
    dom.replaceChildren();
  }
  const raw = window.localStorage.getItem(window.localStorage.key(0));
  assert.equal(JSON.parse(raw).length, 100);
  assert.doesNotMatch(raw, /fingerprint|data:image/);
  delete session.connection;
  showSavedFigure(session, dom, "plot0");
  assert.equal(dom.childElementCount, 0);
  showSavedFigure(session, dom, "plot1");
  assert.equal(dom.querySelector(".preview-view").dataset.renderer, "module");
});

for (const stage of ["decoded", "loading", "replacement"]) {
  test("discovery confirms the same asset under an updated grant while " + stage, (t) => {
    const { session, dom, show, loaded } = setup(t);
    loaded(show());
    dom.replaceChildren();
    const connection = session.connection;
    delete session.connection;
    const first = show();
    if (stage !== "loading") loaded(first);
    session.connection = connection;
    if (stage === "replacement") {
      connection.view_snapshots.plot.light = { ...picture, asset_id: "d".repeat(64) };
      show();
    }
    session.localPage.grant_revision++;
    show();
    const target = dom.querySelector("img[hidden]") ?? dom.querySelector("img");
    if (stage !== "decoded") loaded(target);
    assert.ok(dom.querySelector("[data-saved]"));
    dom.replaceChildren();
    delete session.connection;
    assert.equal(show()?.src, target.src);
  });
}

test("a confirmed module keeps its action row on same-image reuse", (t) => {
  const { session, dom, show, loaded } = setup(t);
  loaded(show());
  showSavedFigure(session, dom, "plot", "1", true);
  assert.equal(dom.querySelector(".preview-view").dataset.renderer, "module");
});
