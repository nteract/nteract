import {
  firstValueFrom,
  from,
  fromEvent,
  identity,
  takeUntil,
  timeout,
  type SchedulerLike,
} from "rxjs";
import { modelDefinitions, ROOT_MODEL_ID } from "./schema.ts";
import { dataTarget, type DataDecision } from "./data.ts";
import { transpileJsxBytes } from "./jsx.ts";
import type { PreparedPayload } from "./payload.ts";
import type {
  Awaitable,
  Cleanup,
  OutputRuntimeHost,
  OutputTooltip,
  ModelDefinition,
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
  setLocal?(key: string, value: unknown): void;
  on(event: string, fn: Listener): void;
  off(event?: string | null, fn?: Listener | null): void;
  listening(key: string): boolean;
  save_changes(): void;
  send(...message: unknown[]): void;
}

export interface ScopedModel {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  setLocal?(key: string, value: unknown): void;
  on(event: string, callback: Listener): void;
  off(event?: string | null, callback?: Listener | null): void;
  save_changes(): void;
  send(...message: unknown[]): void;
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
  definition: ModelDefinition;
  model: LocalModel & { applyRemote(patch: Record<string, unknown>): void };
  task?: Promise<WidgetRecord>;
  widget?: SessionAnywidget;
  exports?: object;
}

// A model's values and listeners. `change:<key>` fires as each key is set.
// `change` fires once for all the keys set before the next microtask, so a
// listener on it reads a settled model.
export function localModel(
  initial: Record<string, unknown>,
  onSave?: (patch: Record<string, unknown>) => void,
): LocalModel & { applyRemote(patch: Record<string, unknown>): void } {
  const values = new Map<string, unknown>(Object.entries(initial));
  const listeners = new Map<string, Set<Listener>>();
  const dirty = new Set<string>();
  let changing = false;
  let warned = false;
  const emit = (event: string) => {
    for (const fn of Array.from(listeners.get(event) ?? [])) fn();
  };
  const scheduleChange = () => {
    if (changing) return;
    changing = true;
    queueMicrotask(() => {
      changing = false;
      emit("change");
    });
  };
  return {
    get: (key: string) => values.get(key),
    set(key: string, value: unknown) {
      if (Object.is(values.get(key), value) && values.has(key)) return;
      values.set(key, value);
      dirty.add(key);
      scheduleChange();
      emit(`change:${key}`);
    },
    // A value that stays in this frame: the key's listeners fire, and no
    // later save_changes() carries it, even if set() had marked it.
    setLocal(key: string, value: unknown) {
      dirty.delete(key);
      if (Object.is(values.get(key), value) && values.has(key)) return;
      values.set(key, value);
      scheduleChange();
      emit(`change:${key}`);
    },
    applyRemote(patch: Record<string, unknown>) {
      for (const [key, next] of Object.entries(patch)) {
        const current = values.get(key);
        if (Object.is(current, next) && values.has(key)) continue;
        try {
          if (values.has(key) && JSON.stringify(current) === JSON.stringify(next)) continue;
        } catch {
          // Non-JSON local values always update.
        }
        values.set(key, next);
        dirty.delete(key);
        scheduleChange();
        emit(`change:${key}`);
      }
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
    // Whether a listener that a change to `key` fires is registered now.
    listening: (key: string) =>
      [`change:${key}`, "change"].some((event) => (listeners.get(event)?.size ?? 0) > 0),
    save_changes() {
      if (!onSave || dirty.size === 0) return;
      const patch: Record<string, unknown> = {};
      for (const key of dirty) patch[key] = values.get(key);
      dirty.clear();
      onSave(patch);
    },
    send() {
      if (warned) return;
      warned = true;
      console.warn("model.send() has no backend in this view, so its messages go nowhere.");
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
    ...(model.setLocal && { setLocal: model.setLocal }),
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
  initialize?: SessionAnywidget["initialize"];
  render?: SessionAnywidget["render"];
}

async function importModule(code: Uint8Array<ArrayBuffer>): Promise<WidgetModule> {
  const url = URL.createObjectURL(new Blob([transpileJsxBytes(code)], { type: "text/javascript" }));
  try {
    return (await import(/* @vite-ignore */ url)) as WidgetModule;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** A checked payload and its data values at mount, by data name (data.ts). */
export type SessionPayload = PreparedPayload & { data?: Record<string, unknown> };

export interface WidgetSession {
  initialize(): Promise<WidgetRecord>;
  render(el: HTMLElement): Promise<void>;
  dataDecision(name: string): DataDecision;
  setData(name: string, value: unknown): boolean;
  applyRemoteState(patch: Record<string, unknown>): void;
}

// A registry belongs to one iframe mount and its code. Every model has one
// factory and initialize lifetime, but may render multiple independently
// disposed views. A model starts with its definition's state and then its
// data, which wins a key both name.
export function createWidgetSession(
  payload: SessionPayload,
  {
    document,
    signal,
    contextHost = {},
    loadModule = importModule,
    timeoutMs = 10000,
    scheduler,
    diagnostic = (error) => console.error("View lifecycle failed", error),
    onStateSave,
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
    onStateSave?: (patch: Record<string, unknown>) => void;
  },
): WidgetSession {
  const data = new Map(
    Object.entries(payload.data ?? {}).flatMap(([name, value]) => {
      const target = dataTarget(name);
      return target ? [[name, { ...target, value }] as const] : [];
    }),
  );
  const registry = new Map<string, WidgetRecord>(
    modelDefinitions(payload).map(([id, definition]) => {
      const lifetime = childLifetime([signal]);
      const initial = new Map(Object.entries(structuredClone(definition.state ?? {})));
      for (const { model, key, value } of data.values()) if (model === id) initial.set(key, value);
      const record: WidgetRecord = {
        id,
        state: "idle",
        lifetime,
        definition,
        model: localModel(
          Object.fromEntries(initial),
          id === ROOT_MODEL_ID ? onStateSave : undefined,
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
  const BARE_REACT_COMPONENT_HINT =
    'React component exported directly. Export default { render: createRender(App) } from "@nteract/view" and read bindings with useData("alias"), not props.';

  const CREATE_RENDER_MARK = Symbol.for("nteract.view.createRender");

  const REACT_ELEMENT_TYPES = new Set<symbol>([
    Symbol.for("react.element"),
    Symbol.for("react.transitional.element"),
  ]);

  const REACT_HOOK_NAME =
    "(?:use|useState|useEffect|useLayoutEffect|useInsertionEffect|useMemo|useCallback|useRef|useContext|useReducer|useId|useTransition|useDeferredValue|useSyncExternalStore|useImperativeHandle|useDebugValue|useActionState|useOptimistic|useFormStatus)";
  const NULL_HOOK_ERROR = new RegExp(
    `(?:Cannot read properties of null \\(reading ['"]${REACT_HOOK_NAME}['"]\\)|null is not an object \\(evaluating '[^']*\\.${REACT_HOOK_NAME}'\\)|can't access property ["']${REACT_HOOK_NAME}["'],[^\\n]*is null)`,
  );

  function isReactElement(value: unknown): boolean {
    return (
      typeof value === "object" &&
      value !== null &&
      REACT_ELEMENT_TYPES.has((value as { $$typeof?: symbol }).$$typeof as symbol)
    );
  }

  function isCreateRender(fn: unknown): boolean {
    return (
      typeof fn === "function" &&
      Boolean((fn as unknown as Record<symbol, unknown>)[CREATE_RENDER_MARK])
    );
  }

  function rethrowWithReactHint(error: unknown): never {
    if (error instanceof TypeError && NULL_HOOK_ERROR.test(error.message)) {
      throw new Error(BARE_REACT_COMPONENT_HINT, { cause: error });
    }
    throw error;
  }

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
          const exported = await loadModule(payload.assets[record.definition.module].bytes);
          record.lifetime.signal.throwIfAborted();
          let widget: SessionAnywidget | undefined;
          if (exported.default !== undefined) {
            if (typeof exported.default === "function") {
              if (exported.default.length >= 1) {
                widget = { render: exported.default as unknown as SessionAnywidget["render"] };
              } else {
                try {
                  widget = await exported.default();
                } catch (error) {
                  rethrowWithReactHint(error);
                }
              }
            } else {
              widget = exported.default;
            }
          } else if (typeof exported.render === "function") {
            widget = { initialize: exported.initialize, render: exported.render };
          }
          record.lifetime.signal.throwIfAborted();
          if (isReactElement(widget)) throw Error(BARE_REACT_COMPONENT_HINT);
          if (
            !widget ||
            (typeof widget.initialize !== "function" && typeof widget.render !== "function")
          )
            throw Error("Export default { render({ model, el, signal, host }) {} }.");
          record.widget = widget;
          record.state = widgetTransition(record.state, "loaded");
          const { stylesheet } = record.definition;
          if (stylesheet !== undefined) {
            const style = document.createElement("style");
            style.dataset.widgetId = record.id;
            style.textContent = new TextDecoder().decode(payload.assets[stylesheet].bytes);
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
        // The entry may await a slow top-level import; the host's startup
        // limit bounds it. A child has its own limit, so a parent waiting in
        // host.getWidget() can handle a child that never starts.
        record.id === ROOT_MODEL_ID
          ? identity
          : timeout({
              first: timeoutMs,
              scheduler,
              with: () => {
                throw Error(`Model ${record.id} initialization timed out.`);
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
        throw Error(`Model ${record.id} has no render hook.`);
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
      let result: unknown;
      try {
        result = await record.widget.render({
          model: modelFor(record),
          el,
          signal: lifetime.signal,
          host,
        });
      } catch (error) {
        if (!isCreateRender(record.widget.render)) rethrowWithReactHint(error);
        throw error;
      }
      if (isReactElement(result)) throw Error(BARE_REACT_COMPONENT_HINT);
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
  const target = (name: string) => {
    const entry = data.get(name);
    const record = entry && registry.get(entry.model);
    return record && { record, key: entry.key };
  };
  return {
    initialize: () => initialize(root),
    render: (el: HTMLElement) => render(root, { el, signal }),
    // Whether a change to data `name` can update this session in place.
    dataDecision(name: string) {
      const found = target(name);
      if (!found) return "unknown";
      return found.record.model.listening(found.key) ? "apply" : "unhandled";
    },
    // The key `name` stands for takes a new value and its listeners fire.
    // Returns false for a name the mount did not declare.
    setData(name: string, value: unknown) {
      const found = target(name);
      if (!found) return false;
      found.record.model.set(found.key, value);
      return true;
    },
    applyRemoteState(patch: Record<string, unknown>) {
      root.model.applyRemote(patch);
    },
  };
}
