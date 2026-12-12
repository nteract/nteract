import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { ESM_MEDIA_TYPE, ANYWIDGET_MEDIA_TYPE, WAV_MEDIA_TYPE } from "../shared/anywidget-view.ts";
import { compileAnywidgetSpec } from "../shared/anywidget-spec.ts";
import { outputTransition, OUTPUT_STATES } from "@nteract/output-frame/lifecycle";
import { inspectOutputAsset } from "../shared/output-assets.ts";
import { checkViewSpec } from "../shared/view-spec.ts";
import { fetchOutputAsset } from "../viewer/output-assets.ts";
import { validateViewOperation } from "../model/view-doc.ts";

test("JSON uploads accept any JSON root and reject malformed JSON and UTF-8", () => {
  const encode = (text) => new TextEncoder().encode(text);
  for (const source of ["null", "false", "13", '"word"', "[]", "{}"]) {
    assert.equal(
      inspectOutputAsset(encode(source), "application/json").mime_type,
      "application/json",
    );
  }
  for (const bytes of [encode("{"), encode("{} extra"), Uint8Array.of(34, 255, 34)]) {
    assert.throws(() => inspectOutputAsset(bytes, "application/json"), /valid UTF-8 JSON/);
  }
});

test("CSV uploads accept UTF-8 text and reject binary, empty and non-UTF-8 bytes", () => {
  const encode = (text) => new TextEncoder().encode(text);
  for (const source of ["a,b\n1,2\n", "a\n", "﻿city\nTromsø\n", 'q\n"a, b"\n'])
    assert.equal(inspectOutputAsset(encode(source), "text/csv").mime_type, "text/csv");
  for (const bytes of [encode("   \n"), encode("a\0b\n"), Uint8Array.of(0x61, 0x0a, 0xff)])
    assert.throws(() => inspectOutputAsset(bytes, "text/csv"), /Use a UTF-8 CSV file/);
});

test("an anywidget view references its module and paired binary inputs directly", () => {
  const spec = {
    module: { source_id: "code" },
    buffers: [
      { source: { source_id: "recording" }, path: ["recording"] },
      { source: { source_id: "dmel", revision: "1" }, path: ["dmel"] },
    ],
    state: { frame: 0 },
  };
  assert.equal(checkViewSpec(spec, undefined, ANYWIDGET_MEDIA_TYPE).ok, true);
  assert.equal(
    validateViewOperation({
      op: "set_view",
      view_id: "audio",
      title: "Listen",
      media_type: ANYWIDGET_MEDIA_TYPE,
      spec,
      view_revision: null,
    }).spec,
    spec,
  );
  for (const bad of [
    { ...spec, buffers: ["recording"] },
    { ...spec, module: "code" },
    { ...spec, module: { source_id: "code", url: "https://example.com/code.js" } },
    { ...spec, buffers: [{ source: { source_id: "recording" }, path: ["__proto__"] }] },
    { ...spec, credentials: true },
  ])
    assert.equal(compileAnywidgetSpec(bad).ok, false);
  assert.equal(checkViewSpec(spec, {}, ANYWIDGET_MEDIA_TYPE).ok, false, "no duplicate binding map");
});

test("every lifecycle state/event is defined and stopped mounts never revive", () => {
  const events = [
    "boot",
    "connected",
    "mount",
    "loaded",
    "initialized",
    "rendered",
    "fail",
    "dispose",
    "unknown",
  ];
  for (const state of OUTPUT_STATES)
    for (const event of events) assert.ok(OUTPUT_STATES.includes(outputTransition(state, event)));
  let state = "connecting";
  for (const [event, next] of [
    ["boot", "booting"],
    ["connected", "loading"],
    ["mount", "importing"],
    ["loaded", "initializing"],
    ["initialized", "rendering"],
    ["rendered", "ready"],
    ["dispose", "disposed"],
  ])
    assert.equal((state = outputTransition(state, event)), next);
  for (const event of events) assert.equal(outputTransition("disposed", event), "disposed");
  for (const event of ["boot", "connected", "mount", "loaded", "initialized", "rendered"])
    assert.equal(outputTransition("failed", event), "failed");
});

test("ESM is validated as text, while WAV requires a real container", () => {
  assert.equal(
    inspectOutputAsset(new TextEncoder().encode("export default {}"), ESM_MEDIA_TYPE).mime_type,
    ESM_MEDIA_TYPE,
  );
  for (const bad of [new Uint8Array([255]), new Uint8Array([0]), new Uint8Array()])
    assert.throws(() => inspectOutputAsset(bad, ESM_MEDIA_TYPE));
  assert.throws(() => inspectOutputAsset(new TextEncoder().encode("RIFFinvalid"), WAV_MEDIA_TYPE));
});

test("binary reads are scoped, bounded, media-checked and content-checked", async () => {
  const bytes = new TextEncoder().encode("export default {}"),
    pageId = "33333333-3333-4333-8333-333333333333";
  const version = {
    asset_id: createHash("sha256").update(bytes).digest("hex"),
    media_type: ESM_MEDIA_TYPE,
  };
  const request = async (url, options) => {
    assert.equal(url, `/api/pages/${pageId}/assets/${version.asset_id}`);
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.redirect, "error");
    return new Response(bytes, { headers: { "content-type": ESM_MEDIA_TYPE } });
  };
  const result = await fetchOutputAsset(pageId, version, { request });
  assert.deepEqual(result.bytes, bytes);
  assert.notEqual(result.bytes.buffer, bytes.buffer);
  await assert.rejects(
    fetchOutputAsset(pageId, version, {
      request: async () => new Response("wrong", { headers: { "content-type": ESM_MEDIA_TYPE } }),
    }),
    /hash/,
  );
  await assert.rejects(
    fetchOutputAsset(pageId, version, {
      request: async () => new Response(bytes, { headers: { "content-type": "text/html" } }),
    }),
    /media type/,
  );
  await assert.rejects(
    fetchOutputAsset(pageId, { ...version, asset_id: "../secret" }, { request }),
    /Invalid/,
  );
  await assert.rejects(
    fetchOutputAsset(pageId, version, {
      request: async () =>
        new Response(new Uint8Array(5 * 1024 * 1024 + 1), {
          headers: { "content-type": ESM_MEDIA_TYPE },
        }),
    }),
    /5 MiB/,
  );
});

test("frame startup timeout and teardown use an injected clock", async (t) => {
  const { JSDOM } = await import("jsdom");
  const { VirtualTimeScheduler } = await import("rxjs");
  const { mountAnywidgetOutput } = await import("@nteract/output-frame");
  const dom = new JSDOM("<main></main>", { url: "https://host.example/" });
  t.after(() => dom.window.close());
  const clock = new VirtualTimeScheduler();
  const states = [];
  const output = mountAnywidgetOutput(
    dom.window.document.querySelector("main"),
    {
      spec: { _esm: "code" },
      assets: {
        code: {
          bytes: new TextEncoder().encode("export default {}"),
          mediaType: "text/javascript",
        },
      },
    },
    {
      frameUrl: "https://outputs.example/frame/v2/",
      runtime: "runtime text",
      hostContext: { theme: "light" },
      timeoutMs: 100,
      scheduler: clock,
      onState: (state) => states.push(state),
    },
  );
  assert.equal(output.frame.getAttribute("sandbox"), "allow-scripts");
  clock.flush();
  assert.equal(output.state, "failed");
  assert.equal(output.frame.isConnected, false);
  output.destroy();
  output.destroy();
  assert.deepEqual(states, ["connecting", "failed", "disposed"]);
});

test("a library map must name the library origin the embedder passes", async (t) => {
  const { JSDOM } = await import("jsdom");
  const { mountModuleOutput } = await import("@nteract/output-frame");
  const dom = new JSDOM("<main></main>", { url: "https://pages.tailnet.example/" });
  t.after(() => dom.window.close());
  const revision = "a".repeat(64);
  const mountWith = (libraryOrigin, origin) =>
    mountModuleOutput(
      dom.window.document.querySelector("main"),
      {
        kind: "module",
        assets: { entry: { bytes: new Uint8Array(), mediaType: ESM_MEDIA_TYPE } },
        libraries: { d3: `${origin}/catalog/${revision}/d3.js` },
      },
      {
        frameUrl: "https://outputs.example/frame/v2/",
        runtime: "runtime text",
        hostContext: { theme: "light" },
        ...(libraryOrigin && { libraryOrigin }),
      },
    );
  mountWith(undefined, "https://pages.tailnet.example").destroy();
  mountWith("https://libraries.example", "https://libraries.example").destroy();
  assert.throws(
    () => mountWith(undefined, "https://libraries.example"),
    /library catalog: https:\/\/pages.tailnet.example\/catalog/,
  );
  assert.throws(
    () => mountWith("https://libraries.example", "https://pages.tailnet.example"),
    /library catalog: https:\/\/libraries.example\/catalog/,
  );
});

test("binary transport does not expose bytes outside an authorized subarray", async () => {
  const { preparePayload } = await import("@nteract/output-frame/payload");
  const backing = new Uint8Array([99, 1, 2, 99]);
  const payload = preparePayload({
    spec: { _esm: "code" },
    assets: { code: { bytes: backing.subarray(1, 3), mediaType: ESM_MEDIA_TYPE } },
  });
  assert.deepEqual([...new Uint8Array(payload.assets.code.bytes.buffer)], [1, 2]);
  assert.notEqual(payload.assets.code.bytes.buffer, backing.buffer);
});

test("host context requires resolved themes and replaces a bounded token set", async () => {
  const { JSDOM } = await import("jsdom");
  const { normalizeHostContext, applyHostContext } = await import("@nteract/output-frame/context");
  assert.throws(() => normalizeHostContext({ theme: "system" }), /resolve/);
  const dom = new JSDOM("<main></main>");
  try {
    const dark = applyHostContext(dom.window.document, {
      theme: "dark",
      styles: {
        variables: {
          "--background": "#111111",
          "--primary": "#abcdef",
          "--private-value": "secret",
        },
      },
    });
    const root = dom.window.document.documentElement;
    assert.equal(root.dataset.theme, "dark");
    assert.equal(root.style.colorScheme, "dark");
    assert.ok(root.classList.contains("dark"));
    assert.equal(root.style.getPropertyValue("--primary"), "#abcdef");
    assert.equal(root.style.getPropertyValue("--private-value"), "");
    assert.ok(Object.isFrozen(dark.styles.variables));
    applyHostContext(dom.window.document, { theme: "light" });
    assert.equal(root.style.getPropertyValue("--primary"), "");
    assert.equal(root.style.colorScheme, "light");
    assert.equal(root.classList.contains("dark"), false);
  } finally {
    dom.window.close();
  }
});

test("snapshot validates PNG magic bytes, dimensions, timeouts and disposal", async (t) => {
  const { JSDOM } = await import("jsdom");
  const { VirtualTimeScheduler } = await import("rxjs");
  const { mountModuleOutput } = await import("@nteract/output-frame");
  const dom = new JSDOM("<main></main>", { url: "https://host.example/" });
  t.after(() => dom.window.close());
  const clock = new VirtualTimeScheduler();
  let framePort;
  const output = mountModuleOutput(
    dom.window.document.querySelector("main"),
    {
      kind: "module",
      assets: {
        entry: {
          bytes: new TextEncoder().encode("export function render(){}"),
          mediaType: ESM_MEDIA_TYPE,
        },
      },
    },
    {
      frameUrl: "https://outputs.example/frame/v2/",
      runtime: "runtime text",
      hostContext: { theme: "light" },
      scheduler: clock,
    },
  );
  // Not ready yet: resolves null immediately.
  assert.equal(await output.snapshot(), null);
  Object.defineProperty(output.frame, "contentWindow", {
    value: {
      postMessage(_data, _origin, ports) {
        framePort = ports[0];
        framePort.start();
        framePort.postMessage({ type: "connected" });
      },
    },
  });
  output.frame.dispatchEvent(new dom.window.Event("load"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  framePort.postMessage({ type: "phase", event: "loaded" });
  framePort.postMessage({ type: "phase", event: "initialized" });
  framePort.postMessage({ type: "phase", event: "rendered" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(output.state, "ready");

  const pngWithIhdr = (w, h) => {
    const buf = new Uint8Array(24);
    buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    buf.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
    const dv = new DataView(buf.buffer);
    dv.setUint32(16, w, false);
    dv.setUint32(20, h, false);
    return buf;
  };
  const validPng = pngWithIhdr(640, 360);
  const bombPng = pngWithIhdr(100_000, 100_000);
  const bigBacking = new ArrayBuffer(1024);
  const subarrayPng = new Uint8Array(bigBacking, 64, 24);
  subarrayPng.set(validPng);
  const received = [];
  framePort.onmessage = ({ data }) => {
    if (data.type !== "snapshot") return;
    received.push(data);
    if (received.length === 1)
      framePort.postMessage({
        type: "snapshot",
        id: data.id,
        snapshot: { bytes: validPng, width: 320, height: 180 },
      });
    else if (received.length === 2)
      framePort.postMessage({
        type: "snapshot",
        id: data.id,
        snapshot: { bytes: new TextEncoder().encode("<svg></svg>"), width: 320, height: 180 },
      });
    else if (received.length === 3)
      framePort.postMessage({
        type: "snapshot",
        id: data.id,
        snapshot: { bytes: validPng, width: 0, height: 180 },
      });
    else if (received.length === 4)
      framePort.postMessage({
        type: "snapshot",
        id: data.id,
        snapshot: { bytes: bombPng, width: 320, height: 180 },
      });
    else if (received.length === 5)
      framePort.postMessage({
        type: "snapshot",
        id: data.id,
        snapshot: { bytes: subarrayPng, width: 320, height: 180 },
      });
  };
  const ok = await output.snapshot({ scale: 2 });
  assert.deepEqual(ok, { bytes: validPng, width: 320, height: 180 });
  assert.equal(await output.snapshot(), null, "non-PNG bytes are refused");
  assert.equal(await output.snapshot(), null, "invalid dimensions are refused");
  assert.equal(await output.snapshot(), null, "IHDR decompression bomb is refused");
  const trimmed = await output.snapshot();
  assert.ok(trimmed, "subarray PNG is accepted and trimmed");
  assert.equal(trimmed.bytes.buffer.byteLength, 24, "oversized backing buffer is not retained");
  // Sixth call receives no reply: virtual clock times it out cleanly.
  const timedOut = output.snapshot({ timeoutMs: 250 });
  clock.flush();
  assert.equal(await timedOut, null);
  output.destroy();
  assert.equal(await output.snapshot(), null);
});

test("a snapshot request carries the rasterizer text, and invalid text answers null unsent", async (t) => {
  const { JSDOM } = await import("jsdom");
  const { mountModuleOutput } = await import("@nteract/output-frame");
  const dom = new JSDOM("<main></main>", { url: "https://host.example/" });
  t.after(() => dom.window.close());
  let framePort;
  const output = mountModuleOutput(
    dom.window.document.querySelector("main"),
    {
      kind: "module",
      assets: {
        entry: {
          bytes: new TextEncoder().encode("export function render(){}"),
          mediaType: ESM_MEDIA_TYPE,
        },
      },
    },
    {
      frameUrl: "https://outputs.example/frame/v2/",
      runtime: "runtime text",
      hostContext: { theme: "light" },
    },
  );
  Object.defineProperty(output.frame, "contentWindow", {
    value: {
      postMessage(_data, _origin, ports) {
        framePort = ports[0];
        framePort.start();
        framePort.postMessage({ type: "connected" });
      },
    },
  });
  output.frame.dispatchEvent(new dom.window.Event("load"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  for (const event of ["loaded", "initialized", "rendered"])
    framePort.postMessage({ type: "phase", event });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(output.state, "ready");

  const requests = [];
  framePort.onmessage = ({ data }) => {
    if (data.type !== "snapshot") return;
    requests.push(data);
    framePort.postMessage({ type: "snapshot", id: data.id, snapshot: null });
  };
  const rasterizer = "export default () => null;";
  assert.equal(await output.snapshot({ scale: 2, rasterizer }), null);
  assert.equal(await output.snapshot({ scale: 1 }), null);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].rasterizer, rasterizer);
  assert.equal("rasterizer" in requests[1], false, "no rasterizer, no field");

  assert.equal(await output.snapshot({ rasterizer: 42 }), null, "not text");
  // 1 MiB of UTF-8 bytes is the bound: 2-byte characters reach it at half
  // the string length.
  assert.equal(await output.snapshot({ rasterizer: "é".repeat(512 * 1024 + 1) }), null);
  assert.equal(requests.length, 2, "the frame is never asked");
  output.destroy();
});

test("the frame answers a snapshot with the view's handler, else the rasterizer it was sent", async () => {
  const { snapshotAnswer, snapshotScale } = await import("@nteract/output-frame/snapshot");
  const root = { tagName: "BODY" };
  const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0);
  const imported = [];
  const drawn = [];
  const modules = {
    draw: {
      default: (element, options) => {
        drawn.push([element, options]);
        return { bytes: png, width: 320, height: 180 };
      },
    },
    zero: { default: () => ({ bytes: png, width: 0, height: 180 }) },
    huge: { default: () => ({ bytes: new Uint8Array(5 * 1024 * 1024 + 1), width: 1, height: 1 }) },
    none: { default: "not a function" },
  };
  let failNext = false;
  const answer = snapshotAnswer(async (text) => {
    imported.push(text);
    if (failNext) {
      failNext = false;
      throw Error("import failed");
    }
    return modules[text];
  });

  // No handler and no rasterizer: nothing draws.
  assert.equal(await answer({ handler: null, rasterizer: undefined, scale: 2, root }), null);
  for (const rasterizer of [42, "", null, {}])
    assert.equal(await answer({ handler: null, rasterizer, scale: 2, root }), null);
  assert.deepEqual(imported, []);

  // The fallback draws the root at the bounded scale, and its module is
  // imported once for two snapshots.
  const first = await answer({ handler: null, rasterizer: "draw", scale: 9, root });
  assert.deepEqual(first, { bytes: png, width: 320, height: 180 });
  assert.notEqual(first.bytes.buffer, png.buffer, "the frame sends a copy");
  assert.ok(await answer({ handler: null, rasterizer: "draw", scale: 1, root }));
  assert.deepEqual(imported, ["draw"]);
  assert.deepEqual(drawn, [
    [root, { scale: 4 }],
    [root, { scale: 1 }],
  ]);
  assert.equal(snapshotScale(-1), 2);
  assert.equal(snapshotScale(Number.NaN), 2);

  // A handler the view registered wins over the fallback.
  const handled = [];
  const handler = (options) => {
    handled.push(options);
    return { bytes: png, width: 10, height: 20 };
  };
  assert.deepEqual(await answer({ handler, rasterizer: "draw", scale: 2, root }), {
    bytes: png,
    width: 10,
    height: 20,
  });
  assert.deepEqual(handled, [{ scale: 2 }]);
  assert.equal(drawn.length, 2);

  // The same checks apply to the fallback's result as to a handler's.
  assert.equal(await answer({ handler: null, rasterizer: "zero", scale: 2, root }), null);
  assert.equal(await answer({ handler: null, rasterizer: "huge", scale: 2, root }), null);
  await assert.rejects(answer({ handler: null, rasterizer: "none", scale: 2, root }), /default/);

  // A failed import is not kept: the next request imports again.
  failNext = true;
  imported.length = 0;
  await assert.rejects(answer({ handler: null, rasterizer: "draw", scale: 2, root }), /import/);
  assert.ok(await answer({ handler: null, rasterizer: "draw", scale: 2, root }));
  assert.deepEqual(imported, ["draw", "draw"]);
});

test("validTooltip and computeTooltipPosition bound untrusted payloads and keep tips inside viewport", async () => {
  const { validTooltip, computeTooltipPosition, MAX_TOOLTIP_ROWS, MAX_TOOLTIP_TEXT } =
    await import("@nteract/output-frame/tooltip");

  // Rejects empty, malformed, and out-of-range coordinates.
  assert.equal(validTooltip(null), null);
  assert.equal(validTooltip({ x: Number.NaN, y: 10, text: "hi" }), null);
  assert.equal(validTooltip({ x: 10, y: 200_000, text: "hi" }), null);
  assert.equal(validTooltip({ x: 10, y: 10 }), null);
  assert.equal(validTooltip({ x: 10, y: 10, text: "" }), null);

  // Preserves valid title + rows and clamps row count and string length.
  const manyRows = Array.from({ length: MAX_TOOLTIP_ROWS + 10 }, (_, i) => ({
    key: `k${i}`,
    value: "v".repeat(MAX_TOOLTIP_TEXT + 50),
  }));
  const checked = validTooltip({
    x: 42,
    y: 18,
    title: "T".repeat(MAX_TOOLTIP_TEXT + 20),
    rows: [...manyRows, { key: 123, value: "bad" }],
  });
  assert.ok(checked);
  assert.equal(checked.x, 42);
  assert.equal(checked.y, 18);
  assert.equal(checked.title.length, MAX_TOOLTIP_TEXT);
  assert.ok(checked.title.endsWith("…"));
  assert.equal(checked.rows.length, MAX_TOOLTIP_ROWS);
  assert.equal(checked.rows[0].value.length, MAX_TOOLTIP_TEXT);

  // Default placement is bottom-right of cursor.
  assert.deepEqual(
    computeTooltipPosition({
      cursorX: 100,
      cursorY: 100,
      tipWidth: 160,
      tipHeight: 120,
      viewportWidth: 1000,
      viewportHeight: 800,
    }),
    { left: 110, top: 110 },
  );

  // Flips left and up near the bottom-right corner.
  assert.deepEqual(
    computeTooltipPosition({
      cursorX: 950,
      cursorY: 750,
      tipWidth: 160,
      tipHeight: 120,
      viewportWidth: 1000,
      viewportHeight: 800,
    }),
    { left: 780, top: 620 },
  );

  // Clamps inside the viewport when flipping above would otherwise go negative.
  assert.deepEqual(
    computeTooltipPosition({
      cursorX: 50,
      cursorY: 80,
      tipWidth: 160,
      tipHeight: 150,
      viewportWidth: 400,
      viewportHeight: 200,
    }),
    { left: 60, top: 8 },
  );
});

test("mountModuleOutput forwards validated host tooltips in ready and clears on destroy", async (t) => {
  const { JSDOM } = await import("jsdom");
  const { mountModuleOutput } = await import("@nteract/output-frame");
  const dom = new JSDOM("<main></main>", { url: "https://host.example/" });
  t.after(() => dom.window.close());
  const received = [];
  let framePort;
  let mountMsg;
  const output = mountModuleOutput(
    dom.window.document.querySelector("main"),
    {
      kind: "module",
      assets: {
        entry: {
          bytes: new TextEncoder().encode("export function render(){}"),
          mediaType: ESM_MEDIA_TYPE,
        },
      },
    },
    {
      frameUrl: "https://outputs.example/frame/v2/",
      runtime: "/* runtime */",
      hostContext: { theme: "light" },
      onTooltip: (tip) => received.push(tip),
    },
  );

  Object.defineProperty(output.frame, "contentWindow", {
    value: {
      postMessage(_data, _origin, ports) {
        framePort = ports[0];
        framePort.onmessage = ({ data }) => {
          if (data?.type === "mount") mountMsg = data;
        };
        framePort.start();
        framePort.postMessage({ type: "connected" });
      },
    },
  });
  output.frame.dispatchEvent(new dom.window.Event("load"));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(mountMsg?.hostTooltips, true);

  // Ignored before ready.
  framePort.postMessage({ type: "tooltip", tooltip: { x: 10, y: 10, text: "early" } });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(received, []);

  for (const event of ["loaded", "initialized", "rendered"])
    framePort.postMessage({ type: "phase", event });
  framePort.postMessage({
    type: "tooltip",
    tooltip: { x: 25, y: 30, title: "Cell", rows: [{ key: "Errors", value: "1" }] },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(received, [
    { x: 25, y: 30, title: "Cell", rows: [{ key: "Errors", value: "1" }] },
  ]);

  // Destroying clears the active tooltip automatically.
  output.destroy();
  assert.deepEqual(received.at(-1), null);
});

test("host height handler marks 0px frames empty and clears on positive height", async (t) => {
  const { JSDOM } = await import("jsdom");
  const { mountModuleOutput } = await import("@nteract/output-frame");
  const dom = new JSDOM("<main></main>", { url: "https://host.example/" });
  t.after(() => dom.window.close());
  let framePort;
  const output = mountModuleOutput(
    dom.window.document.querySelector("main"),
    {
      kind: "module",
      assets: {
        entry: {
          bytes: new TextEncoder().encode("export function render(){}"),
          mediaType: ESM_MEDIA_TYPE,
        },
      },
    },
    {
      frameUrl: "https://outputs.example/frame/v2/",
      runtime: "/* runtime */",
      hostContext: { theme: "light" },
    },
  );
  t.after(() => output.destroy());
  Object.defineProperty(output.frame, "contentWindow", {
    value: {
      postMessage(_data, _origin, ports) {
        framePort = ports[0];
        framePort.start();
        framePort.postMessage({ type: "connected" });
      },
    },
  });
  output.frame.dispatchEvent(new dom.window.Event("load"));
  await new Promise((r) => setTimeout(r, 10));

  framePort.postMessage({ type: "phase", event: "loaded" });
  framePort.postMessage({ type: "phase", event: "initialized" });
  // In "rendering", a 0px height flags outputEmpty while clamping height to 1px.
  framePort.postMessage({ type: "height", height: 0 });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(output.frame.dataset.outputEmpty, "true");
  assert.equal(output.frame.style.height, "1px");

  // Transition to "ready" and report positive height: clears outputEmpty.
  framePort.postMessage({ type: "phase", event: "rendered" });
  framePort.postMessage({ type: "height", height: 240.2 });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(output.frame.dataset.outputEmpty, undefined);
  assert.equal(output.frame.style.height, "241px");

  // Negative height also marks empty and clamps to 1px.
  framePort.postMessage({ type: "height", height: -4 });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(output.frame.dataset.outputEmpty, "true");
  assert.equal(output.frame.style.height, "1px");
});

test("runtime reports uncaught window errors and unhandled rejections, ignoring benign ResizeObserver loops", async (t) => {
  const { JSDOM, VirtualConsole } = await import("jsdom");
  const { BOOTSTRAP_HTML, BOOT_MESSAGE } = await import("@nteract/output-frame/bootstrap");
  const { connectMessageType } = await import("@nteract/output-frame/lifecycle");
  const { frameRuntimeText } = await import("../scripts/build-output.mjs");
  const runtime = await frameRuntimeText();

  const bootRuntime = async () => {
    const virtualConsole = new VirtualConsole();
    const dom = new JSDOM(BOOTSTRAP_HTML, {
      runScripts: "dangerously",
      url: "https://outputs.example/frame/v2/#nonce-1",
      virtualConsole,
    });
    const { port1, port2 } = new MessageChannel();
    const messages = [];
    port1.onmessage = ({ data }) => messages.push(data);
    port1.start();
    t.after(() => {
      port1.close();
      port2.close();
      dom.window.close();
    });
    dom.window.dispatchEvent(
      new dom.window.MessageEvent("message", {
        data: {
          type: BOOT_MESSAGE,
          runtime,
          connect: connectMessageType(),
          nonce: "nonce-1",
        },
        source: dom.window,
        ports: [port2],
      }),
    );
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(messages, [{ type: "connected" }]);
    return { window: dom.window, messages };
  };

  // Benign ResizeObserver loop notification is ignored; real error fails once.
  const case1 = await bootRuntime();
  case1.window.dispatchEvent(
    new case1.window.ErrorEvent("error", {
      error: null,
      message: "ResizeObserver loop completed with undelivered notifications.",
    }),
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(case1.messages.length, 1, "benign ResizeObserver loop must not fail the mount");

  case1.window.dispatchEvent(
    new case1.window.ErrorEvent("error", {
      error: new case1.window.Error("useEffect boom"),
      message: "useEffect boom",
    }),
  );
  // Second error after abort is ignored.
  case1.window.dispatchEvent(
    new case1.window.ErrorEvent("error", {
      error: new case1.window.Error("second boom"),
      message: "second boom",
    }),
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(case1.messages.slice(1), [{ type: "error", message: "useEffect boom" }]);

  // Unhandled promise rejection reports { type: "error", message } and aborts.
  const case2 = await bootRuntime();
  const rej = new case2.window.Event("unhandledrejection");
  Object.defineProperty(rej, "reason", {
    value: new case2.window.Error("async rejection boom"),
  });
  case2.window.dispatchEvent(rej);
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(case2.messages.slice(1), [{ type: "error", message: "async rejection boom" }]);
});
