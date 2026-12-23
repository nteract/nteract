// Data changes reach a mounted output without a remount: the host's queue,
// the frame's inputs and the model each view sees.
import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { mountModuleOutput } from "@nteract/output-frame";
import { VirtualTimeScheduler } from "rxjs";
import { OUTPUT_STATES, answerTransition, dataTransition } from "@nteract/output-frame/lifecycle";
import { exposeFile, receiveFile } from "@nteract/output-frame/byte-source";
import { READ_CONCURRENCY } from "@nteract/output-frame/read-budget";
import { createFrameData, dataTarget, receiveDataChange } from "@nteract/output-frame/data";
import { preparePayload } from "@nteract/output-frame/payload";
// The installed package's session, as test/anywidget.test.mjs loads it.
const { createWidgetSession } = await import(
  new URL("./anywidget.ts", import.meta.resolve("@nteract/output-frame/runtime"))
);

const text = (value) => new TextEncoder().encode(value);
// A file input over the text `value`.
const fileOf = (value) => {
  const bytes = text(value);
  return {
    mimeType: "text/plain",
    byteLength: bytes.byteLength,
    read: async (offset, length) => bytes.slice(offset, offset + length),
    bytes: async () => bytes.slice(),
  };
};
// The whole text of a file descriptor the frame received.
const wholeText = async (descriptor, lifetime = new AbortController().signal) =>
  new TextDecoder().decode(await receiveFile(descriptor, lifetime).request({ kind: "bytes" }));
// The frame's range reads on a file descriptor.
const rangeReader = (descriptor, lifetime) => {
  const file = receiveFile(descriptor, lifetime);
  return {
    read: (offset, length, signal) => file.request({ kind: "range", offset, length }, signal),
  };
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 2));
async function until(predicate, message) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await tick();
  }
  assert.fail(message);
}

test("data waits for ready, flushes latest per name, and drops after failure or disposal", () => {
  const a1 = ["a", 1];
  const a2 = ["a", 2];
  const b1 = ["b", 1];
  for (const state of OUTPUT_STATES) {
    for (const pending of [[], [b1, a1]]) {
      for (const change of [undefined, a2]) {
        const result = dataTransition(state, Object.freeze(pending), change);
        assert.ok(Object.isFrozen(result.pending), state);
        assert.ok(Object.isFrozen(result.send), state);
        const merged = change ? [...pending.filter(([name]) => name !== "a"), change] : pending;
        if (state === "failed" || state === "disposed") {
          assert.deepEqual(result, { pending: [], send: [] }, state);
        } else if (state === "ready") {
          assert.deepEqual(result.pending, [], state);
          assert.deepEqual(result.send, merged, state);
        } else {
          assert.deepEqual(result.pending, merged, state);
          assert.deepEqual(result.send, [], state);
        }
      }
    }
  }
  // The latest value per name wins, in the order of its latest arrival.
  let pending = [];
  for (const change of [a1, b1, a2]) pending = dataTransition("rendering", pending, change).pending;
  assert.deepEqual(pending, [b1, a2]);
  assert.deepEqual(dataTransition("ready", pending).send, [b1, a2]);
});

// A parent page with a fake frame: the port the host hands to the iframe is
// answered here, phase by phase, as the runtime would.
function mountWithFakeFrame(t, payload, options = {}) {
  const dom = new JSDOM("<main></main>", { url: "https://host.example/" });
  const states = [];
  const output = mountModuleOutput(dom.window.document.querySelector("main"), payload, {
    frameUrl: "https://outputs.example/frame/v2/",
    runtime: "runtime text",
    hostContext: { theme: "light" },
    onState: (state) => states.push(state),
    ...options,
  });
  const frame = { port: null, messages: [], lifetime: new AbortController() };
  t.after(() => {
    output.destroy();
    frame.lifetime.abort();
    frame.port?.close();
    dom.window.close();
  });
  Object.defineProperty(output.frame, "contentWindow", {
    value: {
      postMessage(message, _origin, [port]) {
        frame.port = port;
        port.onmessage = ({ data }) => frame.messages.push(data);
        port.postMessage({ type: "connected" });
      },
    },
  });
  output.frame.dispatchEvent(new dom.window.Event("load"));
  frame.phase = (event) => frame.port.postMessage({ type: "phase", event });
  frame.render = async () => {
    await until(() => frame.messages.some((m) => m.type === "mount"), "no mount message");
    for (const event of ["loaded", "initialized", "rendered"]) frame.phase(event);
    await until(() => output.state === "ready", "the output never became ready");
  };
  frame.data = () => frame.messages.filter((m) => m.type === "data");
  return { output, frame, states };
}

const modulePayload = {
  kind: "module",
  assets: { entry: { bytes: text("export function render() {}"), mediaType: "text/javascript" } },
};

test("a data change is sent only after the frame has rendered, latest per name", async (t) => {
  const { output, frame } = mountWithFakeFrame(t, modulePayload, {
    files: { "data/label": fileOf("one"), "data/other": fileOf("x") },
  });
  output.setData("data/label", fileOf("two"));
  output.setData("data/other", fileOf("y"));
  output.setData("data/label", fileOf("three"));
  await until(() => frame.messages.some((m) => m.type === "mount"), "no mount");
  const mount = frame.messages.find((m) => m.type === "mount");
  assert.deepEqual(Object.keys(mount.files), ["data/label", "data/other"]);
  assert.equal(await wholeText(mount.files["data/label"], frame.lifetime.signal), "one");
  frame.phase("loaded");
  frame.phase("initialized");
  await tick();
  assert.deepEqual(frame.data(), [], "nothing before rendered");
  frame.phase("rendered");
  await until(() => frame.data().length === 2, "held data was not flushed");
  assert.deepEqual(
    await Promise.all(
      frame
        .data()
        .map(async ({ name, input }) => [name, await wholeText(input, frame.lifetime.signal)]),
    ),
    [
      ["data/other", "y"],
      ["data/label", "three"],
    ],
  );
  output.setData("data/label", fileOf("four"));
  await until(() => frame.data().length === 3, "a change after ready was not sent");
  assert.equal(await wholeText(frame.data()[2].input, frame.lifetime.signal), "four");
});

test("unknown names and invalid values are refused; changes after disposal are dropped", async (t) => {
  const { output, frame } = mountWithFakeFrame(t, modulePayload, {
    files: { "data/label": fileOf("one") },
  });
  await frame.render();
  for (const name of ["data/missing", "label", "entry", "__proto__", 7])
    assert.throws(() => output.setData(name, fileOf("x")), /Unknown data name/);
  for (const bad of [{ byteLength: 1 }, text("x"), { ...fileOf("x"), bytes: undefined }])
    assert.throws(
      () => output.setData("data/label", bad),
      /A data input is \{value\} or \{mimeType/,
    );
  output.destroy();
  output.setData("data/label", fileOf("late"));
  await tick();
  assert.deepEqual(frame.data(), []);
});

test("a mounted file's table request names its format; each format reads once", async (t) => {
  const asked = [];
  const set = {
    numRows: 1,
    columns: [{ name: "n", type: "number", values: new Float64Array([1]) }],
  };
  const { frame } = mountWithFakeFrame(t, modulePayload, {
    files: {
      "data/table": {
        ...fileOf("n\n1\n"),
        columns: async (format, signal) => {
          assert.ok(signal instanceof AbortSignal);
          asked.push(format);
          return set;
        },
      },
    },
  });
  await frame.render();
  const mount = frame.messages.find((m) => m.type === "mount");
  const file = receiveFile(mount.files["data/table"], frame.lifetime.signal);
  assert.equal((await file.request({ kind: "columns", format: "csv" })).numRows, 1);
  assert.equal((await file.request({ kind: "columns", format: "parquet" })).numRows, 1);
  assert.deepEqual(asked, ["csv", "parquet"]);
  await assert.rejects(file.request({ kind: "columns", format: "csv" }), /already read/);
  for (const format of [undefined, "json", "CSV"])
    await assert.rejects(file.request({ kind: "columns", format }), {
      message: "Invalid file request.",
    });
  assert.deepEqual(asked, ["csv", "parquet"], "a refused request reaches no embedder");
});

test("a value input crosses as its own copy, on the model it names", async (t) => {
  const bytes = text("xoldx");
  const payload = {
    ...modulePayload,
    models: { child: { module: "entry" } },
  };
  const files = {
    "data/clip": { value: bytes.subarray(1, 4) },
    "models/child/data/config": { value: { theme: ["a"] } },
  };
  const { output, frame } = mountWithFakeFrame(t, payload, { files });
  await frame.render();
  const mount = frame.messages.find((m) => m.type === "mount");
  assert.equal(new TextDecoder().decode(mount.files["data/clip"].value), "old");
  assert.equal(mount.files["data/clip"].value.buffer.byteLength, 3, "no byte outside the view");
  assert.equal(bytes.byteLength, 5, "the caller keeps its bytes");
  assert.deepEqual(mount.files["models/child/data/config"], { value: { theme: ["a"] } });
  output.setData("data/clip", { value: text("new") });
  await until(() => frame.data().length === 1, "value change not sent");
  assert.equal(new TextDecoder().decode(frame.data()[0].input.value), "new");
  assert.throws(
    () => output.setData("data/clip", { value: new Uint8Array(5 * 1024 * 1024 + 1) }),
    /at most 5 MiB/,
  );
  for (const name of ["models/other/data/x", "models/child/x", "data/1x", "x"])
    assert.throws(
      () => mountWithFakeFrame(t, payload, { files: { [name]: { value: 1 } } }),
      /data names, each on one of its models/,
      name,
    );
});

test("a data name stands for one key on one model", () => {
  assert.deepEqual(dataTarget("data/dataFrame"), { model: "root", key: "dataFrame" });
  assert.deepEqual(dataTarget("models/child/data/x"), { model: "child", key: "x" });
  for (const name of [
    "x",
    "data/",
    "data/a/b",
    "data/__proto__",
    "data/constructor",
    "models/root/data/x",
    "models/__proto__/data/x",
    "models//data/x",
    "models/a/b/data/x",
    7,
    undefined,
  ])
    assert.equal(dataTarget(name), undefined, String(name));
});

// A ranged file whose reads wait until the test releases them.
function heldFile(byteLength) {
  const reads = [];
  return {
    reads,
    source: {
      mimeType: "application/octet-stream",
      byteLength,
      bytes: async () => new Uint8Array(byteLength),
      read(offset, length, signal) {
        return new Promise((resolve, reject) => {
          const read = { offset, length, signal, release: () => resolve(new Uint8Array(length)) };
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          reads.push(read);
        });
      },
    },
  };
}

test("a swapped file closes its old port and shares the view's read budget", async (t) => {
  const steady = heldFile(100);
  const before = heldFile(100);
  const after = heldFile(100);
  const { output, frame } = mountWithFakeFrame(t, modulePayload, {
    files: { "data/steady": steady.source, "data/table": before.source },
  });
  await frame.render();
  const mount = frame.messages.find((m) => m.type === "mount");
  const lifetime = frame.lifetime.signal;
  const steadyFile = rangeReader(mount.files["data/steady"], lifetime);
  const oldFile = rangeReader(mount.files["data/table"], lifetime);
  // Fill every slot but one on the steady file, and the last on the old table.
  for (let i = 0; i < READ_CONCURRENCY - 1; i++) void steadyFile.read(i, 1).catch(() => {});
  void oldFile.read(0, 4).catch(() => {});
  await until(
    () => steady.reads.length === READ_CONCURRENCY - 1 && before.reads.length === 1,
    "reads did not start",
  );
  output.setData("data/table", after.source);
  await until(() => frame.data().length === 1, "swap not sent");
  const { input } = frame.data()[0];
  assert.equal(input.size, 100);
  await until(
    () => before.reads[0].signal.aborted,
    "the old file's in-flight read was not aborted",
  );
  // The old port no longer serves reads.
  void oldFile.read(1, 1).catch(() => {});
  await tick();
  await tick();
  assert.equal(before.reads.length, 1);
  // The aborted read gives its slot back; a new read takes it, so the next
  // one waits on the shared budget until a steady read finishes.
  const newFile = rangeReader(input, lifetime);
  void newFile.read(0, 2).catch(() => {});
  await until(() => after.reads.length === 1, "the new file's first read did not start");
  void newFile.read(2, 2).catch(() => {});
  await tick();
  await tick();
  assert.equal(after.reads.length, 1, "the view's budget is shared across the swap");
  steady.reads[0].release();
  await until(() => after.reads.length === 2, "the waiting read never started");
});

function sessionFixture(t, payload, loadModule) {
  const dom = new JSDOM("<main></main>");
  const lifetime = new AbortController();
  t.after(() => {
    lifetime.abort();
    dom.window.close();
  });
  const session = createWidgetSession(payload, {
    document: dom.window.document,
    signal: lifetime.signal,
    loadModule,
    diagnostic: () => {},
  });
  return { session, el: dom.window.document.querySelector("main") };
}

const moduleView = (values) => ({
  ...preparePayload(modulePayload),
  data: Object.fromEntries(Object.entries(values).map(([key, value]) => [`data/${key}`, value])),
});

test("a module view's named render gets a model whose data changes fire change events", async (t) => {
  const handle = { byteLength: 3, read: async () => new Uint8Array(3) };
  const label = new DataView(text("first").buffer);
  const seen = [];
  const { session, el } = sessionFixture(t, moduleView({ label, table: handle }), async () => ({
    render({ model, el, signal }) {
      assert.ok(signal instanceof AbortSignal);
      seen.push(["render", model.get("label"), model.get("table")]);
      model.on("change:label", () => {
        el.textContent = new TextDecoder().decode(model.get("label"));
        seen.push(["change:label", model.get("label")]);
      });
    },
  }));
  await session.initialize();
  await session.render(el);
  assert.deepEqual(seen, [["render", label, handle]]);
  const next = new DataView(text("second").buffer);
  assert.equal(session.setData("data/label", next), true);
  assert.deepEqual(seen.at(-1), ["change:label", next]);
  assert.equal(el.textContent, "second");
  assert.equal(session.setData("data/unknown", next), false);
});

test("a module view whose default export is an AFM object or factory mounts with a model", async (t) => {
  for (const exported of [
    (calls) => ({
      default: {
        initialize: ({ model }) => calls.push(["initialize", model.get("label")]),
        render: ({ model }) => calls.push(["render", model.get("label")]),
      },
    }),
    (calls) => ({
      default: async () => ({ render: ({ model }) => calls.push(["render", model.get("label")]) }),
    }),
  ]) {
    const calls = [];
    const { session, el } = sessionFixture(t, moduleView({ label: "v" }), async () =>
      exported(calls),
    );
    await session.initialize();
    await session.render(el);
    assert.deepEqual(calls.at(-1), ["render", "v"]);
  }
  const { session } = sessionFixture(t, moduleView({}), async () => ({ helper() {} }));
  await assert.rejects(session.initialize(), /Export default \{ render\(/);
});

test("a module view applies a data change only for a key with a change listener", async (t) => {
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const describe = (value) => exposeFile(fileOf(value), lifetime.signal);
  const frameData = createFrameData(
    { "data/label": describe("first"), "data/once": describe("read once") },
    lifetime.signal,
  );
  let model;
  const fired = [];
  const { session, el } = sessionFixture(
    t,
    { ...preparePayload(modulePayload), data: frameData.initial },
    async () => ({
      render(props) {
        model = props.model;
        model.on("change:label", () => fired.push(model.get("label")));
      },
    }),
  );
  await session.initialize();
  await session.render(el);
  const sent = [];
  const send = (message) => sent.push(message);
  const receive = (name, value) =>
    receiveDataChange({ name, input: describe(value) }, { session, frameData, send });

  assert.equal(receive("data/label", "second"), "apply");
  assert.equal(fired.length, 1);
  assert.equal(await fired[0].text(), "second");
  assert.deepEqual(sent, []);

  const before = model.get("once");
  const oldHandle = frameData.initial["data/once"];
  assert.equal(receive("data/once", "changed"), "unhandled");
  assert.deepEqual(sent, [{ type: "unhandled-data", name: "data/once" }]);
  assert.equal(model.get("once"), before, "nothing is applied");
  assert.equal(
    new TextDecoder().decode(await oldHandle.read(0, 4)),
    "read",
    "the import still reads",
  );

  assert.equal(receive("data/missing", "x"), "unknown");
  assert.equal(receive("label", "x"), "unknown");
  assert.equal(sent.length, 1);
});

test("the frame holds bytes as a DataView and JSON as a value, and a swap keeps the form", async (t) => {
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const frameData = createFrameData(
    { "data/clip": { value: text("old") }, "data/config": { value: { size: 7, port: 1 } } },
    lifetime.signal,
  );
  let model;
  const { session, el } = sessionFixture(
    t,
    { ...preparePayload(modulePayload), data: frameData.initial },
    async () => ({
      render(props) {
        model = props.model;
        model.on("change", () => {});
      },
    }),
  );
  await session.render(el);
  const read = (view) => new TextDecoder().decode(view);
  assert.ok(model.get("clip") instanceof DataView);
  assert.equal(read(model.get("clip")), "old");
  assert.deepEqual(model.get("config"), { size: 7, port: 1 });
  const receive = (name, value) =>
    receiveDataChange(
      { name, input: { value } },
      { session, frameData, send: () => assert.fail("a bare change listener hears every key") },
    );
  assert.equal(receive("data/clip", text("new")), "apply");
  assert.equal(receive("data/config", [1]), "apply");
  assert.equal(read(model.get("clip")), "new");
  assert.deepEqual(model.get("config"), [1]);
});

test("the host reports unhandled data only once ready and only for declared names", async (t) => {
  const unhandled = [];
  const { output, frame } = mountWithFakeFrame(t, modulePayload, {
    files: { "data/label": fileOf("one") },
    onUnhandledData: (name) => unhandled.push(name),
  });
  await until(() => frame.messages.some((m) => m.type === "mount"), "no mount");
  frame.port.postMessage({ type: "unhandled-data", name: "data/label" });
  await tick();
  assert.deepEqual(unhandled, [], "not before ready");
  await frame.render();
  // Unsolicited: no data message is awaiting an answer.
  frame.port.postMessage({ type: "unhandled-data", name: "data/label" });
  await tick();
  await tick();
  assert.deepEqual(unhandled, [], "an unsolicited answer is ignored");
  output.setData("data/label", fileOf("two"));
  await until(() => frame.data().length === 1, "the change was not sent");
  for (const name of ["data/missing", "label", 7, "__proto__"])
    frame.port.postMessage({ type: "unhandled-data", name });
  frame.port.postMessage({ type: "unhandled-data", name: "data/label" });
  frame.port.postMessage({ type: "unhandled-data", name: "data/label" });
  await until(() => unhandled.length > 0, "a declared name was not reported");
  await tick();
  await tick();
  assert.deepEqual(unhandled, ["data/label"], "one answer per sent message");
  // Two sends before an answer still await one answer.
  output.setData("data/label", fileOf("three"));
  output.setData("data/label", fileOf("four"));
  await until(() => frame.data().length === 3, "the changes were not sent");
  for (let i = 0; i < 3; i++)
    frame.port.postMessage({ type: "unhandled-data", name: "data/label" });
  await until(() => unhandled.length === 2, "the later send was not answerable");
  await tick();
  await tick();
  assert.deepEqual(unhandled, ["data/label", "data/label"]);
  output.destroy();
  assert.deepEqual(unhandled, ["data/label", "data/label"]);
});

test("an answer is accepted only for a name awaiting one, once per send", () => {
  let awaiting = [];
  const step = (event) => {
    const result = answerTransition(awaiting, event);
    assert.ok(Object.isFrozen(result.awaiting) || result.awaiting === awaiting);
    awaiting = result.awaiting;
    return result.accept;
  };
  assert.equal(step({ type: "unhandled", name: "a" }), false);
  assert.equal(step({ type: "sent", names: [] }), false);
  assert.deepEqual(awaiting, []);
  assert.equal(step({ type: "sent", names: ["a", "b"] }), false);
  assert.equal(step({ type: "sent", names: ["a"] }), false);
  assert.deepEqual(awaiting, ["a", "b"], "a newer send replaces the older one");
  assert.equal(step({ type: "unhandled", name: "a" }), true);
  assert.equal(step({ type: "unhandled", name: "a" }), false);
  assert.equal(step({ type: "unhandled", name: "c" }), false);
  assert.equal(step({ type: "end" }), false);
  assert.deepEqual(awaiting, []);
  assert.equal(step({ type: "unhandled", name: "b" }), false, "nothing awaits after the end");
  assert.equal(step({ type: "unknown" }), false);
});

test("a module view's entry has no frame-side initialization timeout", async (t) => {
  const clock = new VirtualTimeScheduler();
  const dom = new JSDOM("<main></main>");
  const lifetime = new AbortController();
  t.after(() => {
    lifetime.abort();
    dom.window.close();
  });
  const start = (payload) => {
    let release;
    const session = createWidgetSession(payload, {
      document: dom.window.document,
      signal: lifetime.signal,
      scheduler: clock,
      diagnostic: () => {},
      loadModule: () =>
        new Promise((resolve) => {
          release = () => resolve({ render() {}, default: { render() {} } });
        }),
    });
    let outcome = "pending";
    session.initialize().then(
      () => (outcome = "initialized"),
      (error) => (outcome = error.message),
    );
    return { outcome: () => outcome, release: () => release() };
  };
  const slowModule = start(moduleView({}));
  await tick();
  clock.flush();
  await tick();
  assert.equal(slowModule.outcome(), "pending", "the host's startup limit is the module's bound");
  slowModule.release();
  await tick();
  assert.equal(slowModule.outcome(), "initialized");
});
