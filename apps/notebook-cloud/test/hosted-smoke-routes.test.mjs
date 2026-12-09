import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  catalogApiUrlForViewer,
  defaultPresenceTitleForViewerUrl,
  isRenderCacheApiUrl,
  notebookViewerUrl,
  pinnedNotebookViewerUrl,
  viewerUrlWithMode,
} from "../scripts/hosted-render-smoke-routes.mjs";

describe("hosted render smoke routes", () => {
  it("derives the catalog API URL from a hosted notebook viewer URL", () => {
    assert.equal(
      catalogApiUrlForViewer(
        "https://nteract-notebook-cloud.rgbkrk.workers.dev/n/nteract-cloud-live-mathnet/topic-viz",
      ),
      "https://nteract-notebook-cloud.rgbkrk.workers.dev/api/n/nteract-cloud-live-mathnet",
    );
    assert.equal(catalogApiUrlForViewer("https://example.com/n/foo/"), null);
    assert.equal(
      catalogApiUrlForViewer(
        "https://notebooks.example.com/n/01KSQKEPFJVHV4T4ZDYS9V7T80/lets-edit",
      ),
      "https://notebooks.example.com/api/n/01KSQKEPFJVHV4T4ZDYS9V7T80",
    );
    assert.equal(
      catalogApiUrlForViewer("https://notebooks.example.com/n/topic-viz/r/heads-pinned"),
      "https://notebooks.example.com/api/n/topic-viz",
    );
  });

  it("summarizes plain and vanity viewer URLs", () => {
    assert.equal(notebookViewerUrl("https://example.com/n/foo"), null);
    assert.deepEqual(notebookViewerUrl("https://example.com/n/foo/lets-edit"), {
      origin: "https://example.com",
      notebookId: "foo",
      vanityName: "lets-edit",
    });
  });

  it("summarizes pinned viewer URLs separately from live viewer URLs", () => {
    assert.equal(notebookViewerUrl("https://example.com/n/foo/r/heads"), null);
    assert.deepEqual(pinnedNotebookViewerUrl("https://example.com/n/foo/r/heads"), {
      origin: "https://example.com",
      notebookId: "foo",
      headsHash: "heads",
    });
  });

  it("expects live-room presence only for live viewer URLs by default", () => {
    assert.equal(
      defaultPresenceTitleForViewerUrl("https://example.com/n/foo/notebook"),
      "participant",
    );
    assert.equal(defaultPresenceTitleForViewerUrl("https://example.com/n/foo/r/heads"), "");
  });

  it("returns null for non-viewer URLs", () => {
    assert.equal(catalogApiUrlForViewer("https://example.com/"), null);
    assert.equal(catalogApiUrlForViewer("https://example.com/n/foo"), null);
    assert.equal(catalogApiUrlForViewer("https://example.com/n/foo/sync"), null);
  });

  it("identifies stale render-cache API URLs", () => {
    assert.equal(isRenderCacheApiUrl("https://example.com/api/n/foo/render"), true);
    assert.equal(isRenderCacheApiUrl("https://example.com/api/n/foo/render?cache=1"), true);
    assert.equal(isRenderCacheApiUrl("https://example.com/api/n/foo/renders/heads"), true);
    assert.equal(isRenderCacheApiUrl("https://example.com/api/n/foo/renders/heads/"), true);
    assert.equal(isRenderCacheApiUrl("https://example.com/api/n/foo/snapshots/heads"), false);
    assert.equal(
      isRenderCacheApiUrl("https://example.com/api/n/foo/runtime-snapshots/heads"),
      false,
    );
    assert.equal(isRenderCacheApiUrl("https://example.com/api/n/foo/blobs/sha256"), false);
    assert.equal(isRenderCacheApiUrl("https://example.com/n/foo/r/heads"), false);
    assert.equal(isRenderCacheApiUrl("not a url"), false);
  });

  it("adds an explicit mode to canonical viewer URLs", () => {
    assert.equal(
      viewerUrlWithMode("http://127.0.0.1:8787/n/room%2Fid/collab", "edit"),
      "http://127.0.0.1:8787/n/room%2Fid/collab?mode=edit",
    );
    assert.equal(
      viewerUrlWithMode("https://example.com/n/foo/notebook?mode=view&profile=1#cell", "edit"),
      "https://example.com/n/foo/notebook?mode=edit&profile=1#cell",
    );
    assert.equal(
      viewerUrlWithMode("https://example.com/n/foo/notebook?mode=edit", "view"),
      "https://example.com/n/foo/notebook?mode=view",
    );
    assert.throws(() => viewerUrlWithMode("https://example.com/n/foo/notebook", "owner"), /mode/);
  });
});
