// Sizing of a Vega-Lite chart in its output frame (viewer/vega-frame.ts):
// a single or layered chart fills the frame's width exactly, axes included.
import test from "node:test";
import assert from "node:assert/strict";
import * as vega from "vega";
import { expressionInterpreter } from "vega-interpreter";
import {
  compileChart,
  frameSize,
  redrawsAt,
  sizedSpec,
  textLimits,
  themeConfig,
  FRAME_PADDING,
} from "./vega-frame.ts";

const theme = { dark: false, text: "#111", muted: "#666", line: "#ddd", font: "sans-serif" };
const start = Date.parse("2026-11-29T09:00:00Z");
const rows = Array.from({ length: 600 }, (_, i) => ({
  at: new Date(start + i * 300_000).toISOString(),
  n: (i * 7) % 13,
}));
const layered = (size = {}) => ({
  data: { name: "disconnects" },
  ...size,
  layer: [
    {
      mark: "bar",
      encoding: {
        x: {
          field: "at",
          type: "temporal",
          timeUnit: "utcyearmonthdatehoursminutes",
          axis: { format: "%b %d %H:%M", title: null },
        },
        y: { field: "n", type: "quantitative", title: "Disconnects" },
      },
    },
    {
      mark: "rule",
      transform: [{ filter: "datum.n >= 12" }],
      encoding: { x: { field: "at", type: "temporal" } },
    },
  ],
});

/** Draw `spec` at `width` headlessly; the SVG's size and its text's extent. */
async function draw(spec, width, data = rows) {
  const config = themeConfig(theme, textLimits(spec, width));
  const view = new vega.View(vega.parse(compileChart(spec, width, config), null, { ast: true }), {
    expr: expressionInterpreter,
    renderer: "none",
  });
  view.data("disconnects", data);
  await view.runAsync();
  const svg = await view.toSVG();
  view.finalize();
  const [, w, h] = svg.match(/<svg[^>]* width="([\d.]+)" height="([\d.]+)"/);
  return { width: Number(w), height: Number(h) };
}

for (const axis of ["x", "y"]) {
  test(`pre-binned ${axis} bars span their supplied bounds in a layered chart`, async () => {
    const bins = [
      { start: 0, end: 10, requests: 3 },
      { start: 10, end: 30, requests: 7 },
    ];
    const encoding = {
      [axis]: {
        field: "start",
        type: "quantitative",
        bin: axis === "x" ? "binned" : { binned: true },
      },
      [axis + "2"]: { field: "end" },
      [axis === "x" ? "y" : "x"]: { field: "requests", type: "quantitative" },
    };
    const spec =
      axis === "x"
        ? { layer: [{ data: { name: "bins" }, mark: "bar", encoding }] }
        : {
            data: { name: "bins" },
            encoding,
            layer: [{ mark: { type: "bar", cornerRadiusEnd: 5, cornerRadius: 2 } }],
          };
    const compiled = compileChart(spec, 390, themeConfig(theme));
    const view = new vega.View(vega.parse(compiled, null, { ast: true }), {
      expr: expressionInterpreter,
      renderer: "none",
    });
    try {
      view.data("bins", bins);
      await view.runAsync();
      const bars = [];
      function visit(item) {
        if (item.mark?.marktype === "rect" && item.mark.role === "mark") bars.push(item);
        item.items?.forEach(visit);
      }
      visit(view.scenegraph().root);
      assert.equal(bars.length, bins.length);
      const scale = view.scale(axis);
      for (const bar of bars) {
        const { start, end } = bar.datum;
        const size = axis === "x" ? bar.bounds.width() : bar.bounds.height();
        const span = Math.abs(scale(end) - scale(start));
        assert.ok(Math.abs(span - size) <= 2, `expected ${span}px less bar spacing, got ${size}px`);
      }
    } finally {
      view.finalize();
    }
  });
}

test("frameSize reads a container width or height as unset", () => {
  assert.deepEqual(frameSize({ mark: "bar", width: "container" }), { mark: "bar" });
  assert.deepEqual(frameSize({ mark: "bar", width: "container", height: 180 }), {
    mark: "bar",
    height: 180,
  });
  assert.deepEqual(frameSize({ mark: "bar", height: "container" }), { mark: "bar" });
  const own = { mark: "bar", width: 400 };
  assert.equal(frameSize(own), own);
});

test("a container width sizes like no width", () => {
  for (const size of [{}, { width: "container" }]) {
    const sized = sizedSpec(layered(size), 890);
    assert.equal(sized.width, 890);
    assert.equal(sized.height, 260);
    assert.ok(textLimits(layered(size), 890).title.limit > 0);
    const compiled = compileChart(layered(size), 890, themeConfig(theme));
    assert.deepEqual(compiled.autosize, { type: "fit-x", contains: "padding" });
    assert.deepEqual(compiled.padding, FRAME_PADDING);
  }
  const withHeight = compileChart(
    layered({ width: "container", height: 180 }),
    890,
    themeConfig(theme),
  );
  assert.equal(withHeight.autosize.type, "fit-x");
  assert.equal(sizedSpec(layered({ height: "container" }), 890).height, 260);
});

test("a layered chart draws exactly as wide as its frame, axes included", async () => {
  for (const width of [890, 700, 342]) {
    for (const size of [{}, { width: "container" }, { width: "container", height: 180 }]) {
      const drawn = await draw(layered(size), width);
      assert.equal(drawn.width, width, `${JSON.stringify(size)} at ${width}`);
    }
  }
  const tall = await draw(layered({ width: "container", height: 180 }), 890);
  assert.ok(tall.height > 180, "an explicit height is the plot's, axes added");
});

test("a spec's own numeric width, padding or autosize stays the spec's", async () => {
  const wide = await draw(layered({ width: 1400 }), 890);
  assert.equal(wide.width, 1400);
  assert.deepEqual(compileChart(layered({ padding: 12 }), 890, themeConfig(theme)).padding, 12);
  const own = compileChart(layered({ autosize: "pad" }), 890, themeConfig(theme));
  assert.notDeepEqual(own.autosize, { type: "fit-x", contains: "padding" });
  assert.notDeepEqual(own.padding, FRAME_PADDING);
});

test("a composite spec keeps its natural size", () => {
  const concat = {
    data: { name: "disconnects" },
    hconcat: [layered(), layered()].map(({ data: _data, ...view }) => view),
  };
  assert.equal(sizedSpec(concat, 890), concat);
  assert.deepEqual(textLimits(concat, 890), {});
  const compiled = compileChart(concat, 890, themeConfig(theme));
  assert.notDeepEqual(compiled.autosize, { type: "fit-x", contains: "padding" });
  assert.notDeepEqual(compiled.padding, FRAME_PADDING);
});

test("autosize options without a type keep the frame's fit", async () => {
  const spec = layered({ width: "container", autosize: { resize: true } });
  const compiled = compileChart(spec, 800, themeConfig(theme));
  assert.deepEqual(compiled.autosize, { resize: true, type: "fit-x", contains: "padding" });
  assert.equal((await draw(spec, 800)).width, 800);
  const typed = layered({ width: "container", autosize: { type: "pad", resize: true } });
  assert.equal(compileChart(typed, 800, themeConfig(theme)).autosize.type, "pad");
});

test("a padding from the spec or its config is the spec's", () => {
  assert.equal(compileChart(layered({ padding: 32 }), 800, themeConfig(theme)).padding, 32);
  assert.equal(
    compileChart(layered({ config: { padding: 32 } }), 800, themeConfig(theme)).padding,
    32,
  );
  assert.deepEqual(compileChart(layered(), 800, themeConfig(theme)).padding, FRAME_PADDING);
});

test("a container height on a discrete y axis steps a row per category", async () => {
  const categories = Array.from({ length: 100 }, (_, i) => ({ at: `c${i}`, n: i }));
  const spec = {
    data: { name: "disconnects" },
    height: "container",
    mark: "bar",
    encoding: {
      x: { field: "n", type: "quantitative" },
      y: { field: "at", type: "nominal" },
    },
  };
  assert.equal(sizedSpec(spec, 800).height, undefined);
  const drawn = await draw(spec, 800, categories);
  assert.equal(drawn.width, 800);
  assert.ok(drawn.height > 100 * 20, `a 20px step per category (${drawn.height})`);
  const continuous = {
    ...spec,
    encoding: { ...spec.encoding, y: { field: "n", type: "quantitative" } },
  };
  assert.equal(sizedSpec(continuous, 800).height, 260);
});

test("a narrower frame always redraws, and a wider one from two pixels", () => {
  // One pixel narrower: the drawing would be wider than its frame and scroll.
  assert.equal(redrawsAt(699, 700), true);
  assert.equal(redrawsAt(400, 700), true);
  // The same width, or a pixel wider, keeps the drawing.
  assert.equal(redrawsAt(700, 700), false);
  assert.equal(redrawsAt(701, 700), false);
  assert.equal(redrawsAt(702, 700), true);
  // Below the least width a chart draws at, nothing redraws.
  assert.equal(redrawsAt(100, 700), false);
});

test("a pre-binned panel leaves its sibling's rounded bars and the saved spec alone", () => {
  const data = { values: [{ start: 0, end: 10, requests: 3 }] };
  const y = { field: "requests", type: "quantitative" };
  const histogram = {
    mark: "bar",
    encoding: {
      x: { field: "start", type: "quantitative", bin: "binned" },
      x2: { field: "end" },
      y,
    },
  };
  const ordinary = { mark: "bar", encoding: { x: { field: "start", type: "ordinal" }, y } };
  const spec = { data, hconcat: [histogram, ordinary] };
  const original = structuredClone(spec);
  const { marks } = compileChart(spec, 640, themeConfig(theme));
  assert.deepEqual(spec, original);
  const corners = marks[1].marks[0].encode.update.cornerRadiusTopLeft;
  assert.ok(corners.some((rule) => rule.value === 4));
});
