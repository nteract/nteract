import { createFrameData, dataTarget, receiveDataChange, type FrameData } from "./data.ts";
import { ROOT_MODEL_ID } from "./schema.ts";
import { PROTOCOL_VERSION, RUNTIME_ENTRY, connectVersion, outputTransition } from "./lifecycle.ts";
import { applyHostContext, type NormalizedHostContext } from "./context.ts";
import { frameImportMap } from "./import-map.ts";
import { createWidgetSession, type WidgetSession } from "./anywidget.ts";
import type { PreparedPayload } from "./payload.ts";
import { snapshotAnswer } from "./snapshot.ts";
import { isFileObject } from "./file-object.ts";
import { transpileJsxBytes } from "./jsx.ts";
import type { FileObject, OutputHostContext, OutputRuntimeHost, OutputState } from "./types.ts";

// The frame runtime. The embedding page sends it as text in the boot message
// and the frame's bootstrap (bootstrap.ts) runs it as a classic script. Its
// build (an IIFE, for example) calls installRuntime once with the text of
// styles.css.

let state: OutputState = "connecting";
const lifetime = new AbortController();
let context: NormalizedHostContext;
// The rendered session, and its data inputs by declared name.
let session: WidgetSession | undefined;
let frameData: FrameData | undefined;
const contextListeners = new Set<Parameters<OutputRuntimeHost["onContextChange"]>[0]>();
let snapshotHandler: Parameters<NonNullable<OutputRuntimeHost["onSnapshot"]>>[0] | null = null;
lifetime.signal.addEventListener(
  "abort",
  () => {
    contextListeners.clear();
    snapshotHandler = null;
  },
  { once: true },
);
// A view's own snapshot handler answers a snapshot request; without one, the
// rasterizer text the request carries does. Its module is imported from a
// blob: URL, which the frame CSP's script-src allows. A snapshot is answered
// only in "ready", after mount appended the import map, so this import never
// precedes the map.
const answerSnapshot = snapshotAnswer(async (text) => {
  const url = URL.createObjectURL(new Blob([text], { type: "text/javascript" }));
  try {
    return await import(url);
  } finally {
    URL.revokeObjectURL(url);
  }
});
const stop = () => {
  state = outputTransition(state, "dispose");
  lifetime.abort();
};
window.addEventListener("pagehide", stop, { once: true });

type HostMessage =
  | { type: "context"; context: OutputHostContext }
  | { type: "data"; name?: unknown; input?: unknown }
  | { type: "state"; patch?: Record<string, unknown> }
  | { type: "snapshot"; id: number; scale: number; rasterizer?: unknown }
  | {
      type: "mount";
      context?: OutputHostContext;
      payload: PreparedPayload;
      files?: Record<string, unknown>;
      hostTooltips?: boolean;
      persistedKeys?: readonly string[];
    };

// The boot message: {type, runtime, connect, nonce} with the mount's port
// transferred. `connect` names the port protocol, and `nonce` must match this
// document's fragment, which the host set for this mount.
function connect(event: MessageEvent<{ connect?: unknown; nonce?: unknown }>): void {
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
  const send = (message: unknown) => port.postMessage(message);
  const fail = (error: unknown) => {
    if (lifetime.signal.aborted) return;
    state = outputTransition(state, "fail");
    send({
      type: "error",
      message: String(error instanceof Error ? error.message : error).slice(0, 500),
    });
    lifetime.abort();
  };
  if (typeof window !== "undefined") {
    window.addEventListener(
      "error",
      (event: ErrorEvent) => {
        if (
          event.error == null &&
          typeof event.message === "string" &&
          event.message.startsWith("ResizeObserver loop")
        )
          return;
        fail(event.error ?? (event.message || "Uncaught output error."));
      },
      { signal: lifetime.signal },
    );
    window.addEventListener(
      "unhandledrejection",
      (event: PromiseRejectionEvent) => {
        fail(event.reason ?? "Unhandled promise rejection.");
      },
      { signal: lifetime.signal },
    );
  }
  const phase = (event: "loaded" | "initialized" | "rendered") => {
    state = outputTransition(state, event);
    send({ type: "phase", event });
  };
  const cleanup = (fn: () => unknown) => {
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
  port.onmessage = async ({ data }: MessageEvent<HostMessage>) => {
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
    if (data?.type === "state") {
      if (state !== "ready" || !session || !data.patch || typeof data.patch !== "object") return;
      try {
        session.applyRemoteState(data.patch);
      } catch (error) {
        console.error("Output state update failed", error);
      }
      return;
    }
    if (data?.type === "data") {
      // The parent sends data only after "rendered", and only for names the
      // mount declared. Anything else is ignored. A change no listener would
      // show is not applied: the parent mounts the view again instead.
      if (state !== "ready" || !session || !frameData) return;
      try {
        receiveDataChange(data, { session, frameData, send });
      } catch (error) {
        console.error("Output data update failed", error);
      }
      return;
    }
    if (data?.type === "snapshot") {
      if (state !== "ready" || typeof data.id !== "number") return;
      try {
        const snapshot = await answerSnapshot({
          handler: snapshotHandler,
          rasterizer: data.rasterizer,
          scale: data.scale,
          root: document.body,
        });
        if (lifetime.signal.aborted) return;
        if (snapshot) {
          port.postMessage({ type: "snapshot", id: data.id, snapshot }, [snapshot.bytes.buffer]);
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
      frameData = createFrameData(data.files ?? {}, lifetime.signal);
      // The root model's files are importable. A value has no import: it is
      // only on the model.
      const files = Object.entries(frameData.initial).filter(
        (entry): entry is [string, FileObject] =>
          dataTarget(entry[0])?.model === ROOT_MODEL_ID && isFileObject(entry[1]),
      );
      const libraries = data.payload.libraries;
      if (libraries || data.payload.imports || files.length) {
        // The libraries are absolute URLs the host checked (payload.ts);
        // the bound names come after them and may not replace one.
        const bound: [string, string][] = [];
        for (const [name, asset] of Object.entries(data.payload.imports ?? {})) {
          const url = URL.createObjectURL(
            new Blob([transpileJsxBytes(asset.bytes)], { type: "text/javascript" }),
          );
          cleanup(() => URL.revokeObjectURL(url));
          bound.push([name, url]);
        }
        // Each data/ import is bound once, to the file object the view
        // mounted with, which the model also starts with. A later change
        // gives the model a new file object; this one's calls then abort.
        const bindings: [string, FileObject][] = [];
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
        // Preload inside this frame's module map. Integrity applies to the
        // hint itself as well as to the later import of the same module.
        if (data.payload.libraryIntegrity) {
          for (const url of data.payload.libraryPreloads ?? []) {
            const link = document.createElement("link");
            link.rel = "modulepreload";
            link.crossOrigin = "anonymous";
            link.integrity = data.payload.libraryIntegrity[url];
            link.href = url;
            document.head.append(link);
          }
        }
        for (const [url, source] of bindings)
          ((await import(url)) as { bind: (value: FileObject) => void }).bind(source);
      }
      // The entry is imported here, after the import map above.
      const allowedStateKeys = Array.isArray(data.persistedKeys)
        ? new Set(data.persistedKeys.filter((k): k is string => typeof k === "string"))
        : null;
      const created = createWidgetSession(
        { ...data.payload, data: frameData.initial },
        {
          document,
          signal: lifetime.signal,
          onStateSave: allowedStateKeys?.size
            ? (patch) => {
                if (lifetime.signal.aborted || state !== "ready") return;
                const filtered: Record<string, unknown> = {};
                let count = 0;
                for (const [k, v] of Object.entries(patch)) {
                  if (allowedStateKeys.has(k)) {
                    filtered[k] = v;
                    count++;
                  }
                }
                if (count > 0) send({ type: "save-state", patch: filtered });
              }
            : undefined,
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
            ...(data.hostTooltips && {
              setTooltip(tooltip) {
                if (lifetime.signal.aborted || state !== "ready") return;
                send({ type: "tooltip", tooltip: tooltip ?? null });
              },
            }),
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
      fail(error);
    }
  };
  lifetime.signal.addEventListener("abort", () => port.close(), { once: true });
  send({ type: "connected" });
}

// The element the view renders into. installRuntime creates it: the frame
// document's body holds only the bootstrap's script.
let root: HTMLElement;

// Installs the runtime in the frame document: `styles` first in <head>, ahead
// of any stylesheet the output host placed there, the <main> root the view
// renders into, at the end of <body>, and window[RUNTIME_ENTRY], which the
// bootstrap reads once and calls with the boot event.
export function installRuntime(styles: string): void {
  const style = document.createElement("style");
  style.textContent = styles;
  document.head.prepend(style);
  root = document.body.appendChild(document.createElement("main"));
  Object.assign(window, { [RUNTIME_ENTRY]: connect });
}
