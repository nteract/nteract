import {
  firstValueFrom,
  from,
  fromEvent,
  identity,
  takeUntil,
  timeout,
  type SchedulerLike,
} from "rxjs";
import { widgetDefinitions, widgetState, ROOT_MODEL_ID } from "./schema.ts";
import { bufferNames, dataDecision, type DataDecision } from "./data.ts";
import type { ModulePayload, WidgetPayload } from "./payload.ts";
import type {
  Awaitable,
  Cleanup,
  OutputRuntimeHost,
  OutputTooltip,
  WidgetDefinition,
  WidgetHandle,
} from "./types.ts";

type Listener = (...args: never[]) => void;
type Diagnostic = (error: unknown) => void;
export type WidgetState = "idle" | "importing" | "initializing" | "ready" | "failed" | "disposed";
export type ViewState = "initializing" | "rendering" | "ready" | "failed" | "disposed";
export type LifecycleEvent = "fail" | "dispose" | "initialized" | "load" | "loaded" | "rendered";

export interface LocalModel {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  on(event: string, fn: Listener): void;
  off(event?: string | null, fn?: Listener | null): void;
  listening(key: string | number): boolean;
  save_changes(): void;
  send(): never;
}

export interface ScopedModel {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  on(event: string, callback: Listener): void;
  off(event?: string | null, callback?: Listener | null): void;
  save_changes(): void;
  send(): never;
}

export interface SessionHost {
  getContext?: OutputRuntimeHost["getContext"];
  onContextChange: OutputRuntimeHost["onContextChange"];
  onSnapshot: NonNullable<OutputRuntimeHost["onSnapshot"]>;
  setTooltip?: NonNullable<OutputRuntimeHost["setTooltip"]>;
  getModel(ref: string): Promise<ScopedModel>;
  getWidget(ref: string): Promise<WidgetHandle<object | undefined>>;
}

interface SessionAnywidget {
  initialize?: (props: {
    model: ScopedModel;
    signal: AbortSignal;
  }) => Awaitable<void | Cleanup | object>;
  render?: (props: {
    model: ScopedModel;
    el: HTMLElement;
    signal: AbortSignal;
    host: SessionHost;
  }) => Awaitable<void | Cleanup>;
}

export interface WidgetRecord {
  id: string;
  state: WidgetState;
  lifetime: AbortController;
  definition: Partial<WidgetDefinition>;
  model: LocalModel;
  task?: Promise<WidgetRecord>;
  widget?: SessionAnywidget;
  exports?: object;
}

export function localModel(initial: Record<string, unknown>): LocalModel {
  const values = new Map<string, unknown>(Object.entries(initial));
  const listeners = new Map<string, Set<Listener>>();
  return {
    get: (key: string) => values.get(key),
    set(key: string, value: unknown) {
      if (Object.is(values.get(key), value) && values.has(key)) return;
      values.set(key, value);
      for (const fn of Array.from(listeners.get(`change:${key}`) ?? [])) fn();
    },
    on(event: string, fn: Listener) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)?.add(fn);
    },
    off(event?: string | null, fn?: Listener | null) {
      for (const key of event == null ? [...listeners.keys()] : [event]) {
        if (fn == null) listeners.delete(key);
        else listeners.get(key)?.delete(fn);
      }
    },
    // Whether a change:<key> listener is registered now. Listeners are only
    // ever registered per key; there is no bare "change" event.
    listening: (key: string | number) => (listeners.get(`change:${key}`)?.size ?? 0) > 0,
    save_changes() {}, // Viewer-local state; no persistent or remote destination.
    send() {
      throw Error("This anywidget host has no backend for custom messages.");
    },
  };
}

// Shared values, lifetime-scoped subscriptions. off() and disposal must never
// remove a sibling view's subscriptions, even when they use the same callback.
export function scopedModel(model: LocalModel, signal: AbortSignal): ScopedModel {
  const listeners = new Map<string, Map<Listener, Listener>>();
  const scoped: ScopedModel = {
    get: model.get,
    set: model.set,
    save_changes: model.save_changes,
    send: model.send,
    on(event: string, callback: Listener) {
      if (signal.aborted) return;
      const eventListeners = listeners.get(event) ?? new Map<Listener, Listener>();
      listeners.set(event, eventListeners);
      if (eventListeners.has(callback)) return;
      const listener: Listener = (...args) => {
        if (!signal.aborted) callback(...args);
      };
      eventListeners.set(callback, listener);
      model.on(event, listener);
    },
    off(event?: string | null, callback?: Listener | null) {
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

export const WIDGET_STATES: readonly WidgetState[] = [
  "idle",
  "importing",
  "initializing",
  "ready",
  "failed",
  "disposed",
];

const widgetTransitions: Partial<
  Record<WidgetState, Partial<Record<LifecycleEvent, WidgetState>>>
> = {
  idle: { load: "importing" },
  importing: { loaded: "initializing" },
  initializing: { initialized: "ready" },
};

export function widgetTransition(state: WidgetState, event: LifecycleEvent): WidgetState {
  if (state === "disposed") return state;
  if (event === "dispose") return "disposed";
  if (state === "failed") return state;
  if (event === "fail") return "failed";
  return widgetTransitions[state]?.[event] ?? state;
}

export const VIEW_STATES: readonly ViewState[] = [
  "initializing",
  "rendering",
  "ready",
  "failed",
  "disposed",
];

const viewTransitions: Partial<Record<ViewState, Partial<Record<LifecycleEvent, ViewState>>>> = {
  initializing: { initialized: "rendering" },
  rendering: { rendered: "ready" },
};

export function viewTransition(state: ViewState, event: LifecycleEvent): ViewState {
  if (state === "disposed") return state;
  if (event === "dispose") return "disposed";
  if (state === "failed") return state;
  if (event === "fail") return "failed";
  return viewTransitions[state]?.[event] ?? state;
}

function cleanup(signal: AbortSignal, fn: unknown, diagnostic: Diagnostic): void {
  if (typeof fn !== "function") return;
  const run = () => {
    void Promise.resolve()
      .then(() => fn())
      .catch(diagnostic);
  };
  if (signal.aborted) run();
  else signal.addEventListener("abort", run, { once: true });
}

function childLifetime(signals: (AbortSignal | undefined)[]): AbortController {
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

export interface WidgetModule {
  default?: SessionAnywidget | (() => PromiseLike<SessionAnywidget> | SessionAnywidget);
  render?: SessionAnywidget["render"];
}

async function importModule(code: string | Uint8Array<ArrayBuffer>): Promise<WidgetModule> {
  const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
  try {
    return (await import(/* @vite-ignore */ url)) as WidgetModule;
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Replace the value at `path` inside `container`, copying each container on
// the way so the top-level value is new and change listeners fire.
function replaceAt(
  container: unknown,
  path: readonly (string | number)[],
  leaf: DataView,
): unknown {
  if (!path.length) return leaf;
  const [key, ...rest] = path;
  const object = typeof container === "object" && container !== null ? container : {};
  const copy = Array.isArray(object) ? [...object] : { ...object };
  Reflect.set(copy, key, replaceAt(Reflect.get(object, key), rest, leaf));
  return copy;
}

export type SessionPayload = WidgetPayload | (ModulePayload & { state?: Record<string, unknown> });

export interface WidgetSession {
  initialize(): Promise<WidgetRecord>;
  render(el: HTMLElement): Promise<void>;
  dataDecision(name: string): DataDecision;
  setValue(key: string, value: unknown): boolean;
  setBuffer(name: string, bytes: Uint8Array): boolean;
}

// A registry belongs to one iframe mount and its code. Every model has one
// factory and initialize lifetime, but may render multiple independently
// disposed views. A module view (`payload.kind === "module"`) has one root
// model whose initial values are `payload.state`; its entry's named `render`
// is used when it has one, and its default AFM export otherwise.
export function createWidgetSession(
  payload: SessionPayload,
  {
    document,
    signal,
    contextHost = {},
    loadModule = importModule,
    timeoutMs = 10000,
    scheduler,
    diagnostic = (error) => console.error("Anywidget lifecycle failed", error),
  }: {
    document: Document;
    signal: AbortSignal;
    contextHost?: Partial<
      Pick<OutputRuntimeHost, "getContext" | "onContextChange" | "onSnapshot" | "setTooltip">
    >;
    loadModule?: typeof importModule;
    timeoutMs?: number;
    scheduler?: SchedulerLike;
    diagnostic?: Diagnostic;
  },
): WidgetSession {
  const module = payload.kind === "module";
  const definitions: [string, WidgetDefinition | undefined][] = module
    ? [[ROOT_MODEL_ID, undefined]]
    : widgetDefinitions(payload.spec);
  const registry = new Map<string, WidgetRecord>(
    definitions.map(([id, definition]) => {
      const lifetime = childLifetime([signal]);
      const record: WidgetRecord = {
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
  const resolve = (ref: unknown): WidgetRecord => {
    if (typeof ref !== "string" || !ref.startsWith("anywidget:") || ref.length === 10)
      throw Error(`Invalid anywidget reference: ${String(ref).slice(0, 100)}`);
    const id = ref.slice(10),
      record = registry.get(id);
    if (!record) throw Error(`Unknown anywidget model: ${id.slice(0, 100)}`);
    return record;
  };
  const initialize = (record: WidgetRecord): Promise<WidgetRecord> => {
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
  const render = async (
    record: WidgetRecord,
    { el, signal: viewSignal }: { el: HTMLElement; signal?: AbortSignal },
    parentSignal?: AbortSignal,
  ): Promise<void> => {
    const lifetime = childLifetime([record.lifetime.signal, parentSignal, viewSignal]);
    let state: ViewState = "initializing";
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
      const models = new Map<string, ScopedModel>();
      const modelFor = (target: WidgetRecord): ScopedModel => {
        const current = models.get(target.id) ?? scopedModel(target.model, lifetime.signal);
        models.set(target.id, current);
        return current;
      };
      const host: SessionHost = Object.freeze({
        ...contextHost,
        onContextChange(listener: Parameters<OutputRuntimeHost["onContextChange"]>[0]) {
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
        onSnapshot(handler: Parameters<NonNullable<OutputRuntimeHost["onSnapshot"]>>[0]) {
          lifetime.signal.throwIfAborted();
          if (typeof contextHost.onSnapshot !== "function") return () => {};
          const remove = contextHost.onSnapshot(handler);
          cleanup(lifetime.signal, remove, diagnostic);
          return remove;
        },
        ...(typeof contextHost.setTooltip === "function" && {
          setTooltip(tooltip: OutputTooltip | null) {
            if (lifetime.signal.aborted) return;
            contextHost.setTooltip?.(tooltip);
          },
        }),
        async getModel(ref: string) {
          lifetime.signal.throwIfAborted();
          return modelFor(resolve(ref));
        },
        async getWidget(ref: string) {
          lifetime.signal.throwIfAborted();
          const child = await initialize(resolve(ref));
          lifetime.signal.throwIfAborted();
          return Object.freeze({
            exports: child.exports,
            render: (opts: { el: HTMLElement; signal?: AbortSignal }) =>
              render(child, opts, lifetime.signal),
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
  const bufferPaths = (name: string): [WidgetRecord, string, (string | number)[]][] =>
    [...registry.values()].flatMap((record) => {
      const { buffers: bindings = [], buffer_paths: paths = [] } = record.definition;
      return bindings.flatMap((binding, index) =>
        binding === name
          ? ([[record, String(paths[index][0]), paths[index].slice(1)]] as [
              WidgetRecord,
              string,
              (string | number)[],
            ][])
          : [],
      );
    });
  return {
    initialize: () => initialize(root),
    render: (el: HTMLElement) => render(root, { el, signal }),
    // Whether a change to data `name` can update this session in place (see
    // dataDecision): a module view's data key, or an anywidget buffer name.
    dataDecision(name: string) {
      if (module) return dataDecision(dataKeys.has(name) ? [root.model.listening(name)] : []);
      if (!buffers.has(name)) return dataDecision([]);
      return dataDecision(bufferPaths(name).map(([record, key]) => record.model.listening(key)));
    },
    // A module view's data key takes a new value and `change:<key>` fires.
    // Returns false for a key the mount did not declare.
    setValue(key: string, value: unknown) {
      if (!dataKeys.has(key)) return false;
      root.model.set(key, value);
      return true;
    },
    // Each model path bound to buffer `name` takes a DataView of `bytes`.
    // The top-level key holding a path gets a new value, so `change:<key>`
    // fires once per key. Returns false for a name that is not a buffer.
    setBuffer(name: string, bytes: Uint8Array) {
      if (!buffers.has(name)) return false;
      const values = new Map<WidgetRecord, Map<string, unknown>>();
      for (const [record, key, rest] of bufferPaths(name)) {
        const keys = values.get(record) ?? new Map<string, unknown>();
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
