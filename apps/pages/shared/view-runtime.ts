// @nteract/view: React bridge for Pages views.
// Matches @anywidget/react's createRender / useModel / useModelState API and
// adds useData for Pages FileObject and value bindings.
import {
  Component as ReactComponent,
  Suspense,
  createContext,
  createElement,
  use,
  useCallback,
  useContext,
  useDeferredValue,
  useEffect,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import type { AnyModel, ColumnTable, FileObject, OutputRuntimeHost } from "@nteract/output-frame";

export type DataFormat =
  | "auto"
  | "rows"
  | "table"
  | "parquet"
  | "csv"
  | "json"
  | "text"
  | "bytes"
  | "file";

export interface ViewContextValue {
  model: AnyModel;
  host?: OutputRuntimeHost;
  signal: AbortSignal;
}

export interface RenderOptions {
  fallback?: ReactNode;
}

const ViewContext = createContext<ViewContextValue | null>(null);

function useViewContext(): ViewContextValue {
  const ctx = useContext(ViewContext);
  if (!ctx) throw Error("Use @nteract/view hooks inside a component wrapped with createRender().");
  return ctx;
}

/** The view's AnyModel instance. */
export function useModel<
  T extends Record<string, unknown> = Record<string, unknown>,
>(): AnyModel<T> {
  return useViewContext().model as AnyModel<T>;
}

/** The frame's host handle (theme context, tooltips, child widgets). */
export function useHost(): OutputRuntimeHost | undefined {
  return useViewContext().host;
}

/**
 * Subscribe to one model key and return `[value, setValue]`.
 * Setting a value updates the model and calls `save_changes()`.
 */
export function useModelState<T = unknown>(
  key: string,
): [T, (value: T | ((previous: T) => T)) => void] {
  const model = useModel();
  const subscribe = useCallback(
    (onChange: () => void) => {
      model.on(`change:${key}`, onChange);
      return () => model.off(`change:${key}`, onChange);
    },
    [model, key],
  );
  const value = useSyncExternalStore(subscribe, () => model.get(key) as T);
  const setValue = useCallback(
    (next: T | ((previous: T) => T)) => {
      const resolved =
        typeof next === "function" ? (next as (previous: T) => T)(model.get(key) as T) : next;
      model.set(key, resolved);
      model.save_changes();
    },
    [model, key],
  );
  return [value, setValue];
}

/**
 * Subscribe to a view-local model key (e.g. hover, tooltip, temporary UI) and
 * return `[value, setValue]`. Never calls `save_changes()` and never marks the
 * key changed, so a later save of another key doesn't carry it either.
 */
export function useLocalState<T = unknown>(
  key: string,
): [T, (value: T | ((previous: T) => T)) => void] {
  const model = useModel();
  const subscribe = useCallback(
    (onChange: () => void) => {
      model.on(`change:${key}`, onChange);
      return () => model.off(`change:${key}`, onChange);
    },
    [model, key],
  );
  const value = useSyncExternalStore(subscribe, () => model.get(key) as T);
  const setValue = useCallback(
    (next: T | ((previous: T) => T)) => {
      const resolved =
        typeof next === "function" ? (next as (previous: T) => T)(model.get(key) as T) : next;
      if (model.setLocal) model.setLocal(key, resolved);
      else model.set(key, resolved);
    },
    [model, key],
  );
  return [value, setValue];
}

/**
 * Subscribe to a cross-view linked channel alias declared in `persistence`
 * (`{ scope: "channel", name: "..." }`). Uses the view's declared alias so
 * components stay decoupled from channel wiring and permissions.
 */
export function useChannel<T = unknown>(
  alias: string,
): [T, (value: T | ((previous: T) => T)) => void] {
  return useModelState<T>(alias);
}

function isFile(value: unknown): value is FileObject {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as FileObject).mimeType === "string" &&
    typeof (value as FileObject).arrayBuffer === "function" &&
    typeof (value as FileObject).text === "function" &&
    typeof (value as FileObject).json === "function" &&
    typeof (value as FileObject).csv === "function" &&
    typeof (value as FileObject).parquet === "function"
  );
}

const tableRows = (table: ColumnTable) =>
  Object.assign(table.toArray(), {
    columns: table.schema.fields.map((field) => field.name),
  });

const fileCache = new WeakMap<FileObject, Map<DataFormat, Promise<unknown>>>();

function startRead(file: FileObject, format: DataFormat): Promise<unknown> | null {
  switch (format) {
    case "file":
      return null;
    case "table":
    case "parquet":
      return file.parquet();
    case "csv":
      return file.csv();
    case "json":
      return file.json();
    case "text":
      return file.text();
    case "bytes":
      return file.arrayBuffer().then((buffer) => new Uint8Array(buffer));
    case "rows":
      return file.mimeType === "application/vnd.apache.parquet"
        ? file.parquet().then(tableRows)
        : file.csv();
    case "auto":
      if (file.mimeType === "application/vnd.apache.parquet") return file.parquet().then(tableRows);
      if (file.mimeType === "text/csv") return file.csv();
      if (file.mimeType === "application/json") return file.json();
      if (file.mimeType.startsWith("text/")) return file.text();
      return null;
  }
}

function readFile(file: FileObject, format: DataFormat): unknown {
  let byFormat = fileCache.get(file);
  if (!byFormat) {
    byFormat = new Map();
    fileCache.set(file, byFormat);
  }
  let promise = byFormat.get(format);
  if (!promise) {
    const started = startRead(file, format);
    if (started === null) return file;
    promise = started;
    byFormat.set(format, promise);
  }
  return use(promise);
}

/**
 * Subscribe to a data binding on the model and return its decoded value.
 * File bindings suspend on first load and update in place when the source
 * refreshes; value bindings (`as: "json"`, `as: "bytes"`) return immediately.
 */
export function useData<T = unknown>(key: string, format: DataFormat = "auto"): T {
  if (typeof key !== "string" || !key.trim()) {
    throw new Error(
      'useData(alias) requires a binding name string from set_view data, e.g. useData("sales").',
    );
  }
  const model = useModel();
  const subscribe = useCallback(
    (onChange: () => void) => {
      model.on(`change:${key}`, onChange);
      return () => model.off(`change:${key}`, onChange);
    },
    [model, key],
  );
  const raw = useSyncExternalStore(subscribe, () => model.get(key));
  const deferred = useDeferredValue(raw);
  if (!isFile(deferred)) return deferred as T;
  return readFile(deferred, format) as T;
}

function Ready({ onReady }: { onReady: () => void }) {
  useEffect(() => {
    onReady();
  }, [onReady]);
  return null;
}

class RenderErrorBoundary extends ReactComponent<
  { onError: (error: unknown) => void; children?: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(error: unknown) {
    this.props.onError(error);
  }
  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

/**
 * Turn a React component into an anywidget `render` hook.
 * Wraps the component in model/host context and a Suspense boundary for
 * `useData()`, waits for initial Suspense resolution/commit before marking
 * the output frame ready, and unmounts cleanly on abort.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createRender(Component: ComponentType<any>, options?: RenderOptions) {
  function render(ctx?: {
    model: AnyModel;
    el: HTMLElement;
    signal: AbortSignal;
    host?: OutputRuntimeHost;
  }): { render: typeof render } | Promise<() => void> {
    if (!ctx) return { render };
    const { model, el, signal, host } = ctx;
    if (signal.aborted) return Promise.resolve(() => {});
    const root = createRoot(el);
    let mounted = true;
    const unmount = () => {
      if (!mounted) return;
      mounted = false;
      root.unmount();
    };
    const fallback =
      options?.fallback !== undefined
        ? options.fallback
        : createElement("div", { className: "output-muted" }, "Loading…");
    return new Promise<() => void>((resolve, reject) => {
      let settled = false;
      const finish = (cb: () => void) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        cb();
      };
      const onAbort = () =>
        finish(() => {
          unmount();
          resolve(unmount);
        });
      const onReady = () => finish(() => resolve(unmount));
      const onError = (error: unknown) =>
        finish(() => {
          queueMicrotask(unmount);
          reject(error);
        });
      signal.addEventListener("abort", onAbort, { once: true });
      root.render(
        createElement(
          RenderErrorBoundary,
          { onError },
          createElement(
            ViewContext.Provider,
            { value: { model, host, signal } },
            createElement(
              Suspense,
              { fallback },
              createElement(Component, { model, host, signal }),
              createElement(Ready, { onReady }),
            ),
          ),
        ),
      );
    });
  }
  (render as typeof render & Record<symbol, unknown>)[Symbol.for("nteract.view.createRender")] =
    true;
  return render;
}
