import assert from "node:assert/strict";
import test from "node:test";
import { readView } from "../model/view-record.ts";
import { setSources } from "../model/sources-doc.ts";
import { MODULE_MEDIA_TYPE } from "../shared/anywidget-view.ts";
import { viewFingerprint } from "../shared/view-snapshot.ts";
import { currentSnapshots, VIEW_SNAPSHOT_PREFIX } from "./view-snapshots.ts";

test("discovery derives the renderer hint only for a matching saved module image", async () => {
  const by = { principal: "one", displayName: "One", driver: "Browser" };
  const sources = {};
  const current = { asset_id: "b".repeat(64), media_type: "text/javascript", revision: "1" };
  setSources(
    sources,
    [
      {
        op: "set_source",
        source_id: "code",
        name: "Code",
        asset_id: current.asset_id,
        source_revision: null,
      },
    ],
    { mediaTypes: new Map([[current.asset_id, current.media_type]]), by },
  );
  const view = {
    revision: "1",
    media_type: MODULE_MEDIA_TYPE,
    spec: JSON.stringify({ module: { source_id: "code" } }),
    data: {},
    title: "Plot",
    producer: { kind: "agent", by, at: "2026-12-13T00:00:00Z" },
  };
  const fingerprint = await viewFingerprint(readView(view, "plot"), () => current);
  const picture = {
    fingerprint,
    theme: "light",
    asset_id: "a".repeat(64),
    width: 720,
    height: 408,
    view_revision: "1",
  };
  const saved = Object.freeze({ light: picture });
  const host = {
    ctx: {
      storage: { get: async (key) => (key === VIEW_SNAPSHOT_PREFIX + "plot" ? saved : null) },
    },
    viewDoc: () => view,
    sourcesView: () => sources,
  };
  const read = async () => (await currentSnapshots(host, ["plot"])).plot;
  assert.deepEqual(await read(), { executable: true, light: picture });
  view.revision = "2";
  assert.equal(await read(), undefined);
});
