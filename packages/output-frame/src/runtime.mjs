// @ts-check
import { createFrameData, dataAlias, receiveDataChange } from "./data.mjs";
import { PROTOCOL_VERSION, RUNTIME_ENTRY, connectVersion, outputTransition } from "./lifecycle.mjs";
import { applyHostContext } from "./context.mjs";
import { frameImportMap } from "./import-map.mjs";

import { createWidgetSession } from "./anywidget.mjs";

// The frame runtime. The embedding page sends it as text in the boot message
// and the frame's bootstrap (bootstrap.mjs) runs it as a classic script. Its
// build (an IIFE, for example) calls installRuntime once with the text of
// styles.css.

/** @type {import("./index.js").OutputState} */
let state = "connecting";
const lifetime = new AbortController();
/** @type {ReturnType<typeof applyHostContext>} */
let context;
// The rendered session, and a module view's data inputs by declared name.
/** @type {ReturnType<typeof createWidgetSession> | undefined} */
let session;
/** @type {ReturnType<typeof createFrameData> | undefined} */
let frameData;
/** @type {Set<Parameters<import("./index.js").OutputRuntimeHost["onContextChange"]>[0]>} */
const contextListeners = new Set();
/** @type {Parameters<NonNullable<import("./index.js").OutputRuntimeHost["onSnapshot"]>>[0] | null} */
let snapshotHandler = null;
lifetime.signal.addEventListener(
  "abort",
  () => {
    contextListeners.clear();
    snapshotHandler = null;
  },
  { once: true },
);
const stop = () => {
  state = outputTransition(state, "dispose");
  lifetime.abort();
};
window.addEventListener("pagehide", stop, { once: true });

// The boot message: {type, runtime, connect, nonce} with the mount's port
// transferred. `connect` names the port protocol, and `nonce` must match this
// document's fragment, which the host set for this mount.
/** @param {MessageEvent<{connect?:unknown;nonce?:unknown}>} event */
function connect(event) {
  const version = connectVersion(event.data?.connect);
  if (
    state !== "connecting" ||
    event.source !== window.parent ||
    version === null ||
    event.data.nonce !== location.hash.slice(1) ||
    event.ports.length !== 1
  )
    // The bootstrap reports a throw as a boot failure, so the host fails the
    // mount at once and does not wait out the boot bound.
    throw Error("The boot message does not belong to this mount.");
  const port = event.ports[0];
  // Host and runtime come from one build; a mismatch is a build error.
  if (version !== PROTOCOL_VERSION) {
    stop();
    port.postMessage({
      type: "error",
      message: `This output runtime speaks protocol v${PROTOCOL_VERSION} and the page sent v${version}. Reload the page.`,
    });
    port.close();
    return;
  }
  state = outputTransition(outputTransition(state, "boot"), "connected");
  /** @param {unknown} message */
  const send = (message) => port.postMessage(message);
  /** @param {"loaded"|"initialized"|"rendered"} event */
  const phase = (event) => {
    state = outputTransition(state, event);
    send({ type: "phase", event });
  };
  /** @param {()=>unknown} fn */
  const cleanup = (fn) => {
    if (typeof fn !== "function") return;
    if (lifetime.signal.aborted)
      void Promise.resolve()
        .then(fn)
        .catch(() => {});
    else
      lifetime.signal.addEventListener(
        "abort",
        () => {
          void Promise.resolve()
            .then(fn)
            .catch(() => {});
        },
        { once: true },
      );
  };
  /** @typedef {ReturnType<typeof import("./payload.mjs").preparePayload>} Payload */
  /** @typedef {import("./index.js").OutputHostContext} Context */
  /** @typedef {{type:"context"; context:Context} | {type:"data"; name?:unknown; input?:unknown} | {type:"snapshot"; id:number; scale:number} | {type:"mount"; context?:Context; payload:Payload; files?:Record<string,unknown>}} HostMessage */
  port.onmessage = async (/** @type {MessageEvent<HostMessage>} */ { data }) => {
    if (data?.type === "context" && !lifetime.signal.aborted) {
      context = applyHostContext(document, data.context);
      for (const listener of contextListeners) {
        try {
          listener(context);
        } catch (error) {
          console.error("Output theme listener failed", error);
        }
      }
      return;
    }
    if (data?.type === "data") {
      // The parent sends data only after "rendered", and only for names the
      // mount declared. Anything else is ignored. A change no listener would
      // show is not applied: the parent mounts the view again instead.
      if (state !== "ready" || !session) return;
      try {
        receiveDataChange(data, { session, frameData, send });
      } catch (error) {
        console.error("Output data update failed", error);
      }
      return;
    }
    if (data?.type === "snapshot") {
      if (state !== "ready" || typeof data.id !== "number") return;
      if (!snapshotHandler) {
        send({ type: "snapshot", id: data.id, snapshot: null });
        return;
      }
      try {
        const scale = Number.isFinite(data.scale) && data.scale > 0 ? Math.min(data.scale, 4) : 2;
        const result = await snapshotHandler({ scale });
        if (lifetime.signal.aborted) return;
        if (
          result?.bytes instanceof Uint8Array &&
          result.bytes.byteLength >= 8 &&
          result.bytes.byteLength <= 5 * 1024 * 1024 &&
          Number.isFinite(result.width) &&
          result.width > 0 &&
          Number.isFinite(result.height) &&
          result.height > 0
        ) {
          const bytes = new Uint8Array(result.bytes);
          port.postMessage(
            {
              type: "snapshot",
              id: data.id,
              snapshot: { bytes, width: result.width, height: result.height },
            },
            [bytes.buffer],
          );
          return;
        }
      } catch (error) {
        console.error("Output snapshot failed", error);
      }
      if (!lifetime.signal.aborted) send({ type: "snapshot", id: data.id, snapshot: null });
      return;
    }
    if (state !== "loading" || data?.type !== "mount") return;
    // Transition before the first interruptible step: duplicate mount
    // messages cannot import another module or replay initialize.
    state = outputTransition(state, "mount");
    try {
      context = applyHostContext(document, data.context ?? { theme: "light" });
      const module = "kind" in data.payload;
      frameData = module ? createFrameData(data.files ?? {}, lifetime.signal) : undefined;
      const files = Object.entries(frameData?.initial ?? {});
      const libraries = data.payload.libraries;
      if (libraries || data.payload.imports || files.length) {
        // The libraries are absolute URLs the host checked (payload.mjs);
        // the bound names come after them and may not replace one.
        /** @type {[string,string][]} */
        const bound = [];
        for (const [name, asset] of Object.entries(data.payload.imports ?? {})) {
          const url = URL.createObjectURL(new Blob([asset.bytes], { type: "text/javascript" }));
          cleanup(() => URL.revokeObjectURL(url));
          bound.push([name, url]);
        }
        // Each data/ import is bound once, to the file object the view
        // mounted with, which the model also starts with. A later change
        // gives the model a new file object; this one's calls then abort.
        /** @type {[string,import("./index.js").FileObject][]} */
        const bindings = [];
        for (const [name, input] of files) {
          const url = URL.createObjectURL(
            new Blob(
              [
                "let file; export {file as default}; export const bind = value => { file ??= value }",
              ],
              { type: "text/javascript" },
            ),
          );
          cleanup(() => URL.revokeObjectURL(url));
          bound.push([name, url]);
          bindings.push([url, input]);
        }
        // The runtime is a classic script: an import map appended at mount
        // applies only while no module has loaded in this document. Nothing
        // may import() a module before this append, and this module must not
        // be shipped as type="module" or imported by another module script.
        const script = document.createElement("script");
        script.type = "importmap";
        script.textContent = JSON.stringify(
          frameImportMap(libraries, bound, data.payload.libraryIntegrity),
        );
        document.head.append(script);
        for (const [url, source] of bindings) (await import(url)).bind(source);
      }
      // A module view's model holds one key per data alias. Its entry is
      // imported here, after the import map above.
      const created = createWidgetSession(
        module
          ? {
              ...data.payload,
              state: Object.fromEntries(files.map(([name, file]) => [dataAlias(name), file])),
            }
          : data.payload,
        {
          document,
          signal: lifetime.signal,
          contextHost: {
            getContext: () => context,
            onContextChange(listener) {
              contextListeners.add(listener);
              return () => contextListeners.delete(listener);
            },
            onSnapshot(handler) {
              if (typeof handler !== "function")
                throw Error("Snapshot handler must be a function.");
              snapshotHandler = handler;
              return () => {
                if (snapshotHandler === handler) snapshotHandler = null;
              };
            },
          },
        },
      );
      phase("loaded");
      await created.initialize();
      lifetime.signal.throwIfAborted();
      phase("initialized");
      await created.render(root);
      lifetime.signal.throwIfAborted();
      session = created;
      // Report the rendered natural height before "rendered" reveals the frame
      // so the host never flashes the placeholder height before shrinking.
      const reportHeight = () =>
        send({ type: "height", height: document.body.getBoundingClientRect().height });
      reportHeight();
      phase("rendered");
      // The shell owns normal-flow layout. Measuring its flow-root body includes
      // child margins, floats and padding without a viewport-height feedback loop.
      const observer = new ResizeObserver(reportHeight);
      observer.observe(document.body);
      cleanup(() => observer.disconnect());
    } catch (error) {
      if (!lifetime.signal.aborted) {
        state = outputTransition(state, "fail");
        send({
          type: "error",
          message: String(error instanceof Error ? error.message : error).slice(0, 500),
        });
        lifetime.abort();
      }
    }
  };
  lifetime.signal.addEventListener("abort", () => port.close(), { once: true });
  send({ type: "connected" });
}

// The element the view renders into. installRuntime creates it: the frame
// document's body holds only the bootstrap's script.
/** @type {HTMLElement} */
let root;

// Installs the runtime in the frame document: `styles` first in <head>, ahead
// of any stylesheet the output host placed there, the <main> root the view
// renders into, at the end of <body>, and window[RUNTIME_ENTRY], which the
// bootstrap reads once and calls with the boot event.
/** @param {string} styles */
export function installRuntime(styles) {
  const style = document.createElement("style");
  style.textContent = styles;
  document.head.prepend(style);
  root = document.body.appendChild(document.createElement("main"));
  Object.assign(window, { [RUNTIME_ENTRY]: connect });
}
