// @ts-check
import { firstValueFrom, from, fromEvent, identity, takeUntil, timeout } from "rxjs";
import { widgetDefinitions, widgetState, ROOT_MODEL_ID } from "./schema.mjs";
import { bufferNames, dataDecision } from "./data.mjs";

/**
 * @typedef {(...args: never[]) => void} Listener
 * @typedef {import("./index.js").WidgetDefinition} WidgetDefinition
 * @typedef {import("./index.js").Anywidget} PublicWidget
 * @typedef {{getContext?: RuntimeHost["getContext"]; onContextChange:RuntimeHost["onContextChange"];onSnapshot:RuntimeHost["onSnapshot"];getModel:(ref:string)=>Promise<ReturnType<typeof scopedModel>>;getWidget:(ref:string)=>Promise<import("./index.js").WidgetHandle<object|undefined>>}} SessionHost
 * @typedef {{initialize?:PublicWidget["initialize"]; render?:(props: Omit<Parameters<NonNullable<PublicWidget["render"]>>[0],"host"> & {host:SessionHost})=>ReturnType<NonNullable<PublicWidget["render"]>>}} Anywidget
 * @typedef {import("./index.js").OutputRuntimeHost} RuntimeHost
 * @typedef {(error: unknown) => void} Diagnostic
 * @typedef {"idle"|"importing"|"initializing"|"ready"|"failed"|"disposed"} WidgetState
 * @typedef {"initializing"|"rendering"|"ready"|"failed"|"disposed"} ViewState
 * @typedef {"fail"|"dispose"|"initialized"|"load"|"loaded"|"rendered"} Event
 * @typedef {{id:string;state:WidgetState;lifetime:AbortController;definition:Partial<WidgetDefinition>;model:ReturnType<typeof localModel>;task?:Promise<WidgetRecord>;widget?:Anywidget;exports?:object}} WidgetRecord
 * @param {Record<string, unknown>} initial
 */
export function localModel(initial) {
  const values = new Map(Object.entries(initial));
  /** @type {Map<string, Set<Listener>>} */
  const listeners = new Map();
  return {
    /** @param {string} key */
    get: (key) => values.get(key),
    /** @param {string} key
     * @param {unknown} value */
    set(key, value) {
      if (Object.is(values.get(key), value) && values.has(key)) return;
      values.set(key, value);
      for (const fn of [...(listeners.get(`change:${key}`) ?? [])]) fn();
    },
    /** @param {string} event
     * @param {Listener} fn */
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)?.add(fn);
    },
    /** @param {string|null} [event]
     * @param {Listener|null} [fn] */
    off(event, fn) {
      for (const key of event == null ? [...listeners.keys()] : [event]) {
        if (fn == null) listeners.delete(key);
        else listeners.get(key)?.delete(fn);
      }
    },
    // Whether a change:<key> listener is registered now. Listeners are only
    // ever registered per key; there is no bare "change" event.
    /** @param {string|number} key */
    listening: (key) => (listeners.get(`change:${key}`)?.size ?? 0) > 0,
    save_changes() {}, // Viewer-local state; no persistent or remote destination.
    send() {
      throw Error("This anywidget host has no backend for custom messages.");
    },
  };
}

// Shared values, lifetime-scoped subscriptions. off() and disposal must never
// remove a sibling view's subscriptions, even when they use the same callback.
/** @param {ReturnType<typeof localModel>} model
 * @param {AbortSignal} signal */
export function scopedModel(model, signal) {
  /** @type {Map<string, Map<Listener, Listener>>} */
  const listeners = new Map();
  const scoped = {
    get: model.get,
    set: model.set,
    save_changes: model.save_changes,
    send: model.send,
    /** @param {string} event
     * @param {Listener} callback */
    on(event, callback) {
      if (signal.aborted) return;
      const eventListeners = listeners.get(event) ?? new Map();
      listeners.set(event, eventListeners);
      if (eventListeners.has(callback)) return;
      /** @type {Listener} */
      const listener = (...args) => {
        if (!signal.aborted) callback(...args);
      };
      eventListeners.set(callback, listener);
      model.on(event, listener);
    },
    /** @param {string|null} [event]
     * @param {Listener|null} [callback] */
    off(event, callback) {
      for (const key of event == null ? [...listeners.keys()] : [event]) {
        const eventListeners = listeners.get(key);
        if (!eventListeners) continue;
        for (const [original, listener] of eventListeners) {
          if (callback != null && original !== callback) continue;
          model.off(key, listener);
          eventListeners.delete(original);
        }
        if (!eventListeners.size) listeners.delete(key);
      }
    },
  };
  signal.addEventListener("abort", () => scoped.off(), { once: true });
  return scoped;
}

export const WIDGET_STATES = ["idle", "importing", "initializing", "ready", "failed", "disposed"];
/** @type {Partial<Record<WidgetState, Partial<Record<Event, WidgetState>>>>} */
const widgetTransitions = {
  idle: { load: "importing" },
  importing: { loaded: "initializing" },
  initializing: { initialized: "ready" },
};
/** @param {WidgetState} state
 * @param {Event} event
 * @returns {WidgetState} */
export function widgetTransition(state, event) {
  if (state === "disposed") return state;
  if (event === "dispose") return "disposed";
  if (state === "failed") return state;
  if (event === "fail") return "failed";
  return widgetTransitions[state]?.[event] ?? state;
}
export const VIEW_STATES = ["initializing", "rendering", "ready", "failed", "disposed"];
/** @type {Partial<Record<ViewState, Partial<Record<Event, ViewState>>>>} */
const viewTransitions = {
  initializing: { initialized: "rendering" },
  rendering: { rendered: "ready" },
};
/** @param {ViewState} state
 * @param {Event} event
 * @returns {ViewState} */
export function viewTransition(state, event) {
  if (state === "disposed") return state;
  if (event === "dispose") return "disposed";
  if (state === "failed") return state;
  if (event === "fail") return "failed";
  return viewTransitions[state]?.[event] ?? state;
}

/** @param {AbortSignal} signal
 * @param {unknown} fn
 * @param {Diagnostic} diagnostic */
function cleanup(signal, fn, diagnostic) {
  if (typeof fn !== "function") return;
  const run = () => {
    void Promise.resolve()
      .then(() => fn())
      .catch(diagnostic);
  };
  if (signal.aborted) run();
  else signal.addEventListener("abort", run, { once: true });
}
/** @param {(AbortSignal | undefined)[]} signals */
function childLifetime(signals) {
  const controller = new AbortController();
  for (const signal of signals) {
    if (!signal) continue;
    if (controller.signal.aborted) break;
    const abort = () => controller.abort(signal.reason);
    if (signal.aborted) abort();
    else {
      signal.addEventListener("abort", abort, { once: true });
      controller.signal.addEventListener(
        "abort",
        () => signal.removeEventListener("abort", abort),
        { once: true },
      );
    }
  }
  return controller;
}
/** @typedef {{default?: Anywidget | (()=>PromiseLike<Anywidget> | Anywidget); render?: Anywidget["render"]}} WidgetModule */
/** @param {string | Uint8Array<ArrayBuffer>} code
 * @returns {Promise<WidgetModule>} */
async function importModule(code) {
  const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
  try {
    return await import(/* @vite-ignore */ url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Replace the value at `path` inside `container`, copying each container on
// the way so the top-level value is new and change listeners fire.
/** @param {unknown} container
 * @param {readonly (string|number)[]} path
 * @param {DataView} leaf
 * @returns {unknown} */
function replaceAt(container, path, leaf) {
  if (!path.length) return leaf;
  const [key, ...rest] = path;
  const object = typeof container === "object" && container !== null ? container : {};
  const copy = Array.isArray(object) ? [...object] : { ...object };
  Reflect.set(copy, key, replaceAt(Reflect.get(object, key), rest, leaf));
  return copy;
}

// A registry belongs to one iframe mount and its code. Every model has one
// factory and initialize lifetime, but may render multiple independently
// disposed views. A module view (`payload.kind === "module"`) has one root
// model whose initial values are `payload.state`; its entry's named `render`
// is used when it has one, and its default AFM export otherwise.
/**
 * @typedef {(import("./payload.mjs").WidgetPayload | (import("./payload.mjs").ModulePayload & {state?:Record<string,unknown>}))} SessionPayload
 * @param {SessionPayload} payload
 * @param {{document: Document;signal:AbortSignal;contextHost?:Partial<Pick<RuntimeHost, "getContext"|"onContextChange"|"onSnapshot">>;loadModule?:typeof importModule;timeoutMs?:number;scheduler?:import("rxjs").SchedulerLike;diagnostic?:Diagnostic}} options
 */
export function createWidgetSession(
  payload,
  {
    document,
    signal,
    contextHost = {},
    loadModule = importModule,
    timeoutMs = 10000,
    scheduler,
    diagnostic = (error) => console.error("Anywidget lifecycle failed", error),
  },
) {
  const module = payload.kind === "module";
  /** @type {[string, WidgetDefinition | undefined][]} */
  const definitions = module ? [[ROOT_MODEL_ID, undefined]] : widgetDefinitions(payload.spec);
  const registry = new Map(
    definitions.map(([id, definition]) => {
      const lifetime = childLifetime([signal]);
      /** @type {WidgetRecord} */
      const record = {
        id,
        state: "idle",
        lifetime,
        definition: definition ?? {},
        model: localModel(
          definition ? widgetState(definition, payload.assets) : module ? { ...payload.state } : {},
        ),
        task: undefined,
        widget: undefined,
        exports: undefined,
      };
      lifetime.signal.addEventListener(
        "abort",
        () => {
          record.state = widgetTransition(record.state, "dispose");
          record.model.off();
        },
        { once: true },
      );
      if (lifetime.signal.aborted) record.state = "disposed";
      return [id, record];
    }),
  );
  /** @param {unknown} ref */
  const resolve = (ref) => {
    if (typeof ref !== "string" || !ref.startsWith("anywidget:") || ref.length === 10)
      throw Error(`Invalid anywidget reference: ${String(ref).slice(0, 100)}`);
    const id = ref.slice(10),
      record = registry.get(id);
    if (!record) throw Error(`Unknown anywidget model: ${id.slice(0, 100)}`);
    return record;
  };
  /** @param {WidgetRecord} record
   * @returns {Promise<WidgetRecord>} */
  const initialize = (record) => {
    if (record.task) return record.task;
    record.lifetime.signal.throwIfAborted();
    record.state = widgetTransition(record.state, "load");
    record.task = firstValueFrom(
      from(
        (async () => {
          const code = module ? payload.assets.entry.bytes : record.model.get("_esm");
          if (typeof code !== "string" && !(code instanceof Uint8Array))
            throw Error("Missing widget module.");
          const exported = await loadModule(typeof code === "string" ? code : new Uint8Array(code));
          record.lifetime.signal.throwIfAborted();
          const widget =
            module && typeof exported.render === "function"
              ? { render: exported.render }
              : typeof exported.default === "function"
                ? await exported.default()
                : exported.default;
          record.lifetime.signal.throwIfAborted();
          if (
            !widget ||
            (typeof widget.initialize !== "function" && typeof widget.render !== "function")
          )
            throw Error(
              module
                ? "Export render({model, el, signal}) or a default AFM object."
                : "The AFM default export needs initialize or render.",
            );
          record.widget = widget;
          record.state = widgetTransition(record.state, "loaded");
          const css = record.model.get("_css");
          if (css !== undefined) {
            const style = document.createElement("style");
            style.dataset.widgetId = record.id;
            style.textContent = String(css);
            document.head.append(style);
            cleanup(record.lifetime.signal, () => style.remove(), diagnostic);
          }
          const result = await widget.initialize?.({
            model: scopedModel(record.model, record.lifetime.signal),
            signal: record.lifetime.signal,
          });
          cleanup(record.lifetime.signal, result, diagnostic);
          record.lifetime.signal.throwIfAborted();
          record.exports = result && typeof result === "object" ? result : undefined;
          record.state = widgetTransition(record.state, "initialized");
          return record;
        })(),
      ).pipe(
        // A module view's entry may await a slow top-level import; only the
        // host's startup limit bounds it. Anywidget models have their own.
        module
          ? identity
          : timeout({
              first: timeoutMs,
              scheduler,
              with: () => {
                throw Error(`Anywidget ${record.id} initialization timed out.`);
              },
            }),
        takeUntil(fromEvent(record.lifetime.signal, "abort")),
      ),
    ).catch((error) => {
      if (!record.lifetime.signal.aborted) {
        record.state = widgetTransition(record.state, "fail");
        diagnostic(error);
        record.lifetime.abort(error);
      }
      throw error;
    });
    return record.task;
  };
  /** @param {WidgetRecord} record
   * @param {{el:HTMLElement;signal?:AbortSignal}} options
   * @param {AbortSignal} [parentSignal]
   * @returns {Promise<void>} */
  const render = async (record, { el, signal: viewSignal }, parentSignal) => {
    const lifetime = childLifetime([record.lifetime.signal, parentSignal, viewSignal]);
    /** @type {ViewState} */
    let state = "initializing";
    lifetime.signal.addEventListener(
      "abort",
      () => {
        state = viewTransition(state, "dispose");
      },
      { once: true },
    );
    try {
      lifetime.signal.throwIfAborted();
      const Observer = document.defaultView?.MutationObserver;
      if (Observer) {
        let connected = el.isConnected;
        const observer = new Observer(() => {
          if (connected && !el.isConnected) lifetime.abort();
          connected ||= el.isConnected;
        });
        observer.observe(document, { subtree: true, childList: true });
        cleanup(lifetime.signal, () => observer.disconnect(), diagnostic);
      }
      // Establish the view lifetime before even a resolved initialize promise:
      // the caller can remove el in that microtask gap. Cancel this wait without
      // cancelling a shared model that another view may still need.
      await firstValueFrom(
        from(initialize(record)).pipe(takeUntil(fromEvent(lifetime.signal, "abort"))),
      );
      lifetime.signal.throwIfAborted();
      state = viewTransition(state, "initialized");
      if (typeof record.widget?.render !== "function")
        throw Error(`Anywidget ${record.id} has no render hook.`);
      /** @type {Map<string,ReturnType<typeof scopedModel>>} */
      const models = new Map();
      /** @param {WidgetRecord} target */
      const modelFor = (target) => {
        const current = models.get(target.id) ?? scopedModel(target.model, lifetime.signal);
        models.set(target.id, current);
        return current;
      };
      const host = Object.freeze({
        ...contextHost,
        /** @param {Parameters<RuntimeHost["onContextChange"]>[0]} listener */
        onContextChange(listener) {
          lifetime.signal.throwIfAborted();
          let active = true;
          if (!contextHost.onContextChange) throw Error("Host context unavailable");
          const remove = contextHost.onContextChange((context) => {
            if (active && !lifetime.signal.aborted) listener(context);
          });
          const unsubscribe = () => {
            if (!active) return;
            active = false;
            remove();
          };
          cleanup(lifetime.signal, unsubscribe, diagnostic);
          return unsubscribe;
        },
        /** @param {Parameters<NonNullable<RuntimeHost["onSnapshot"]>>[0]} handler */
        onSnapshot(handler) {
          lifetime.signal.throwIfAborted();
          if (typeof contextHost.onSnapshot !== "function") return () => {};
          const remove = contextHost.onSnapshot(handler);
          cleanup(lifetime.signal, remove, diagnostic);
          return remove;
        },
        /** @param {string} ref */
        async getModel(ref) {
          lifetime.signal.throwIfAborted();
          return modelFor(resolve(ref));
        },
        /** @param {string} ref */
        async getWidget(ref) {
          lifetime.signal.throwIfAborted();
          const child = await initialize(resolve(ref));
          lifetime.signal.throwIfAborted();
          return Object.freeze({
            exports: child.exports,
            /** @param {{el:HTMLElement;signal?:AbortSignal}} opts */
            render: (opts) => render(child, opts, lifetime.signal),
          });
        },
      });
      const result = await record.widget.render({
        model: modelFor(record),
        el,
        signal: lifetime.signal,
        host,
      });
      cleanup(lifetime.signal, result, diagnostic);
      lifetime.signal.throwIfAborted();
      state = viewTransition(state, "rendered");
    } catch (error) {
      if (!lifetime.signal.aborted) {
        state = viewTransition(state, "fail");
        diagnostic(error);
      }
      const reason = lifetime.signal.aborted ? lifetime.signal.reason : error;
      lifetime.abort(reason);
      throw reason;
    }
  };
  const root = resolve("anywidget:" + ROOT_MODEL_ID);
  const dataKeys = new Set(module ? Object.keys(payload.state ?? {}) : []);
  const buffers = new Set(module ? [] : bufferNames(payload.spec));
  // [record, key, rest of path] for each model path a buffer is bound to.
  /** @param {string} name
   * @returns {[WidgetRecord,string,(string|number)[]][]} */
  const bufferPaths = (name) =>
    [...registry.values()].flatMap((record) => {
      const { buffers: bindings = [], buffer_paths: paths = [] } = record.definition;
      return bindings.flatMap((binding, index) =>
        binding === name
          ? [
              /** @type {[WidgetRecord,string,(string|number)[]]} */ ([
                record,
                String(paths[index][0]),
                paths[index].slice(1),
              ]),
            ]
          : [],
      );
    });
  return {
    initialize: () => initialize(root),
    /** @param {HTMLElement} el */
    render: (el) => render(root, { el, signal }),
    // Whether a change to data `name` can update this session in place (see
    // dataDecision): a module view's data key, or an anywidget buffer name.
    /** @param {string} name */
    dataDecision(name) {
      if (module) return dataDecision(dataKeys.has(name) ? [root.model.listening(name)] : []);
      if (!buffers.has(name)) return dataDecision([]);
      return dataDecision(bufferPaths(name).map(([record, key]) => record.model.listening(key)));
    },
    // A module view's data key takes a new value and `change:<key>` fires.
    // Returns false for a key the mount did not declare.
    /** @param {string} key
     * @param {unknown} value */
    setValue(key, value) {
      if (!dataKeys.has(key)) return false;
      root.model.set(key, value);
      return true;
    },
    // Each model path bound to buffer `name` takes a DataView of `bytes`.
    // The top-level key holding a path gets a new value, so `change:<key>`
    // fires once per key. Returns false for a name that is not a buffer.
    /** @param {string} name
     * @param {Uint8Array} bytes */
    setBuffer(name, bytes) {
      if (!buffers.has(name)) return false;
      /** @type {Map<WidgetRecord, Map<string,unknown>>} */
      const values = new Map();
      for (const [record, key, rest] of bufferPaths(name)) {
        const keys = values.get(record) ?? new Map();
        values.set(record, keys);
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        keys.set(key, replaceAt(keys.get(key) ?? record.model.get(key), rest, view));
      }
      for (const [record, keys] of values)
        for (const [key, value] of keys) record.model.set(key, value);
      return true;
    },
  };
}
