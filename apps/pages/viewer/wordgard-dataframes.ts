// Draws each dataframe node (model/wordgard-doc.ts PagesDataframe) by its media
// type. The node is an atomic leaf with no text, so the table is its whole
// shape; selecting the node and pressing Backspace removes it.
//
// Sorting, filtering and column changes stay in each reader's view. A shared
// view belongs beside the node, not in its attrs; see the README's Dataframes
// section.
import { Decoration, KeyBinding, Widget } from "wordgard/editor";
import { GardSelection } from "wordgard/state";
import { PagesDataframe } from "./wordgard-model.ts";
import { reportRendererUnavailable } from "./wordgard-widgets.ts";
import { CSV_MEDIA_TYPE, PARQUET_MEDIA_TYPE, readDataframe } from "../shared/dataset-assets.ts";
import { asyncScheduler, timer as rxTimer } from "rxjs";
import { dataframeTableMachine } from "./dataframe-table-machine.ts";
import { bindingKey, storedBinding } from "./dataframe-binding.ts";
import { createWideToggle } from "./wide-blocks.ts";

export type SchedulerLike = import("rxjs").SchedulerLike;
export type Subscription = import("rxjs").Subscription;
export type GardState = import("wordgard/state").GardState;
export type Wordgard = import("wordgard/editor").Wordgard;
export type PageSourceStore = import("./page-source-store.ts").PageSourceStore;
export type DataframeBinding = import("./dataframe-binding.ts").DataframeBinding;
export type DataframeTableState = import("./dataframe-table-machine.ts").DataframeTableState;
export type DataframeTableStateName =
  import("./dataframe-table-machine.ts").DataframeTableStateName;
export type DataframeTableEvent = import("./dataframe-table-machine.ts").DataframeTableEvent;
export type DataframeTableEffect =
  | { type: "showStatus"; status: "waiting" | "loading" }
  | { type: "observe" }
  | { type: "unobserve" }
  | { type: "startTimer"; timer: "delay" | "park"; generation: number }
  | { type: "clearTimer" }
  | { type: "load"; generation: number }
  | { type: "mount"; generation: number }
  | { type: "markMoved" }
  | { type: "fail" }
  | { type: "destroy" };
export type ViewportObserve = (element: Element, onChange: (near: boolean) => void) => () => void;
export type MountedRenderer = { destroy(): void };
export type RendererModule<Attrs = import("./sift-table.tsx").MountOptions> = {
  mount(container: HTMLElement, options: Attrs): MountedRenderer;
  /** Draws a table that follows a keyed source, for a renderer that has one. */
  mountKeyed?(container: HTMLElement, options: Attrs): MountedRenderer;
};
/** Where a keyed grid sends row edits: the Page session. */
export type RowWriter = {
  canWrite?: boolean;
  saveSourceRows?: (
    op: import("../model/source-rows.ts").RowOperation,
    nonce: string,
  ) => Promise<number>;
};
export type DataframeWidgetValue = {
  src?: string;
  media_type: string;
  title: string | null;
  pageId: string;
  eager: boolean;
  binding: DataframeBinding | null;
  sources: PageSourceStore | null;
  request: typeof fetch | null;
  rows: RowWriter | null;
};
export type DataframeLifecycleHandle = {
  connect(): void;
  disconnect(): void;
  readonly state: DataframeTableStateName;
};

const closestElement = (target: EventTarget | null, selector: string): Element | null => {
  const el = target as { closest?: (s: string) => Element | null } | null;
  return el?.closest?.(selector) ?? null;
};

/**
 * Media type -> lazily loaded renderer module with
 * `mount(container, { src, pageId, binding?, sources? })` returning
 * `{ destroy }`. Each is its own chunk, loaded only when a Page shows that
 * kind of dataframe.
 */
export const DATAFRAME_RENDERERS: Readonly<
  Record<string, (() => Promise<RendererModule>) | undefined>
> = Object.freeze({
  [PARQUET_MEDIA_TYPE]: () => import("./sift-table.tsx"),
  [CSV_MEDIA_TYPE]: () => import("./sift-table.tsx"),
});

/**
 * The renderer for a table that follows a source: `load`'s editable grid
 * (keyed-grid.tsx) while the source has a key, and its ordinary table
 * otherwise. A source that gains or loses its key swaps the mounted one. Any
 * other table, a pinned revision included, draws as `load` draws it.
 */
export function followedRenderer(
  load: (() => Promise<RendererModule>) | undefined,
  binding: DataframeBinding | null,
  sources: PageSourceStore | null,
): (() => Promise<RendererModule>) | undefined {
  if (!load || !sources || !binding || !("source_id" in binding) || binding.revision) return load;
  const id = binding.source_id;
  return async () => {
    const module = await load();
    return {
      mount(container, options) {
        const draw = (keyed: boolean) =>
          (keyed && module.mountKeyed ? module.mountKeyed : module.mount)(container, options);
        let keyed = !!sources.snapshot()[id]?.table;
        let current = draw(keyed);
        const subscription = sources.versions([id]).subscribe((versions) => {
          // A source this tab doesn't hold keeps the renderer it has.
          const next = versions[id] ? !!versions[id].table : keyed;
          if (next === keyed) return;
          keyed = next;
          current.destroy();
          current = draw(keyed);
        });
        return {
          destroy() {
            subscription.unsubscribe();
            current.destroy();
          },
        };
      },
    };
  };
}

const boundSourceId = (binding: DataframeBinding | null | undefined): string | null =>
  binding && "source_id" in binding && typeof binding.source_id === "string" && binding.source_id
    ? binding.source_id
    : null;

const boundSourceName = (
  binding: DataframeBinding | null | undefined,
  sources: PageSourceStore | null | undefined,
): string | null => {
  const sourceId = boundSourceId(binding);
  if (!sourceId || !sources) return null;
  const snapshot = sources.snapshot();
  if (!Object.hasOwn(snapshot, sourceId)) return null;
  return snapshot[sourceId]?.name?.trim() || null;
};

/**
 * The table's frame: a title row above the canvas. The title row and the
 * frame's edges belong to the node: a click there selects the table the way
 * a click selects an image (Wordgard's native atom selection). The canvas
 * belongs to Sift.
 */
export function dataframeFrame({
  title,
  media_type,
  pageId,
  wideKey,
  binding,
  sources,
}: {
  title?: string | null;
  media_type: string;
  pageId?: string;
  wideKey?: string;
  binding?: DataframeBinding | null;
  sources?: PageSourceStore | null;
}) {
  const dom = document.createElement("section");
  dom.className = "wordgard-widget wordgard-dataframe-table";
  dom.dataset.mediaType = media_type;
  dom.setAttribute("aria-roledescription", "table");
  const header = dom.appendChild(document.createElement("div"));
  header.className = "wordgard-dataframe-header";
  const caption = header.appendChild(document.createElement("div"));
  caption.className = "wordgard-dataframe-title";
  const setTitle = (label: string | null | undefined) => {
    const resolved = label?.trim() || null;
    dom.setAttribute("aria-label", resolved ?? "Table");
    caption.textContent = resolved ?? "Table";
    caption.classList.toggle("is-untitled", !resolved);
  };
  const explicitTitle = title?.trim() || null;
  setTitle(explicitTitle ?? boundSourceName(binding, sources));
  if (wideKey) {
    const actions = header.appendChild(document.createElement("div"));
    actions.className = "wordgard-diagram-actions";
    const toggle = createWideToggle({
      target: () => dom,
      pageId: pageId ?? null,
      blockKey: `dataframe:${wideKey}`,
      defaultWide: false,
      noun: "table",
    });
    actions.append(toggle.button);
  }
  // The status sits over the canvas, not above it, so hiding it when the
  // table draws doesn't move anything.
  const body = dom.appendChild(document.createElement("div"));
  body.className = "wordgard-dataframe-body";
  const canvas = body.appendChild(document.createElement("div"));
  canvas.className = "wordgard-dataframe-canvas";
  // The visible status is plain text: waiting and loading happen for every
  // table near the viewport, and Sift draws its own loading state, so they
  // aren't announced. `announce` is a separate live region, empty until a
  // table fails, so failure is the only thing a screen reader hears.
  const status = body.appendChild(document.createElement("p"));
  const announce = dom.appendChild(document.createElement("p"));
  announce.className = "sr-only";
  announce.setAttribute("role", "status");
  const load = DATAFRAME_RENDERERS[media_type];
  status.textContent = load ? DATAFRAME_STATUS.waiting : `This build can't show ${media_type}.`;
  canvas.hidden = !load;
  return { dom, header, caption, setTitle, status, announce, canvas, load };
}

/**
 * Follows a bound source's display name for an untitled dataframe so the
 * header updates when source metadata arrives or the source is renamed.
 * Explicit node titles always win and never subscribe.
 */
export function dataframeTitleFollower({
  title,
  binding,
  sources,
  setTitle,
}: {
  title?: string | null;
  binding?: DataframeBinding | null;
  sources?: PageSourceStore | null;
  setTitle: (label: string | null) => void;
}): { connect(): void; disconnect(): void } {
  const explicitTitle = title?.trim() || null;
  const sourceId = explicitTitle ? null : boundSourceId(binding);
  let subscription: Subscription | null = null;
  return {
    connect() {
      if (!sourceId || !sources || subscription) return;
      subscription = sources.versions([sourceId]).subscribe((versions) => {
        const source = Object.hasOwn(versions, sourceId) ? versions[sourceId] : null;
        setTitle(source?.name?.trim() || null);
      });
    },
    disconnect() {
      subscription?.unsubscribe();
      subscription = null;
    },
  };
}

/**
 * Events inside Sift's canvas are the grid's; Wordgard never sees them.
 * Everything on the frame reaches Wordgard, which selects the node.
 */
export const dataframeEventReachesEditor = (event: Event): boolean =>
  !closestElement(event.target, ".wordgard-dataframe-canvas, .wordgard-diagram-actions");

/** Status text while a table waits for the viewport, and while it loads. */
export const DATAFRAME_STATUS = Object.freeze({
  waiting: "This table loads when you scroll to it.",
  loading: "Loading table…",
});
/** What a table says when its renderer chunk can't load. */
export const DATAFRAME_UNAVAILABLE = "Table unavailable.";

/** How far outside the viewport a table starts loading, so it's usually
 * drawn by the time a reader scrolls to it. */
export const PRELOAD_MARGIN = "600px 0px";

/**
 * A viewport watcher over one shared observer: `observe(element, onChange)`
 * calls `onChange(near)` when the element comes within PRELOAD_MARGIN of the
 * viewport or leaves it, and returns the function that stops watching.
 * Printing counts every watched table as near, so a printed Page starts
 * loading its tables. Without an Observer every table counts as near.
 */
export function viewportWatcher({
  Observer,
  target,
}: { Observer?: typeof IntersectionObserver; target?: EventTarget | null } = {}): ViewportObserve {
  if (typeof Observer !== "function")
    return (_element, onChange) => {
      onChange(true);
      return () => {};
    };

  const watched: Map<Element, (near: boolean) => void> = new Map();

  let observer: IntersectionObserver | null = null;
  target?.addEventListener?.("beforeprint", () => {
    for (const onChange of watched.values()) onChange(true);
  });
  return (element, onChange) => {
    observer ??= new Observer(
      (entries) => {
        for (const entry of entries) watched.get(entry.target)?.(entry.isIntersecting);
      },
      { rootMargin: PRELOAD_MARGIN },
    );
    watched.set(element, onChange);
    observer.observe(element);
    return () => {
      // A later observe of the same element replaces its callback. A stop
      // from an older one leaves that registration watched.
      if (watched.get(element) !== onChange) return;
      watched.delete(element);
      observer?.unobserve(element);
    };
  };
}

let defaultWatcher: ViewportObserve | null = null;
/**
 * The page's shared viewport watcher.
 */
export const observeNearViewport: ViewportObserve = (element, onChange) =>
  (defaultWatcher ??= viewportWatcher({
    Observer: globalThis.IntersectionObserver,
    target: globalThis.window,
  }))(element, onChange);

/**
 * Runs dataframeTableMachine (dataframe-table-machine.ts) for one table,
 * with its effects at the edge: the viewport watcher, the one armed timer,
 * the renderer chunk and the mounted instance. A media type with no renderer
 * (`load` undefined) never connects. `texts` (waiting, loading) and
 * `unavailable` are what it shows; a chart embed (wordgard-views.ts) passes
 * its own.
 */
export function dataframeLifecycle<Attrs>({
  load,
  dom,
  canvas,
  status,
  announce,
  attrs,
  delay = 50,
  park = 1000,
  observe = observeNearViewport,
  scheduler = asyncScheduler,
  onUnavailable,
  texts = DATAFRAME_STATUS,
  unavailable = DATAFRAME_UNAVAILABLE,
}: {
  load?: () => Promise<RendererModule<Attrs>>;
  dom?: HTMLElement;
  canvas: HTMLElement;
  status: HTMLElement;
  announce?: HTMLElement | null;
  attrs: Attrs;
  delay?: number;
  park?: number;
  observe?: ViewportObserve;
  scheduler?: SchedulerLike;
  onUnavailable?: (() => void) | null;
  texts?: Readonly<{ waiting: string; loading: string }>;
  unavailable?: string;
}): DataframeLifecycleHandle {
  let model: DataframeTableState = dataframeTableMachine.initial;

  let timer: Subscription | null = null;

  let instance: MountedRenderer | null = null;

  let stopWatching: (() => void) | null = null;

  let module: { generation: number; loaded: RendererModule<Attrs> } | null = null;

  const dispatch = (event: DataframeTableEvent) => {
    const result = dataframeTableMachine.step(model, event);
    model = result.state;
    for (const effect of result.effects) run(effect);
  };

  const run = (effect: DataframeTableEffect) => {
    switch (effect.type) {
      case "showStatus":
        status.hidden = false;
        status.textContent = texts[effect.status];
        return;
      case "observe":
        stopWatching?.();
        // The watcher can answer at once; dispatch reads the updated model.
        stopWatching = observe(dom ?? canvas, (near) =>
          dispatch({ type: near ? "visible" : "hidden" }),
        );
        return;
      case "unobserve":
        stopWatching?.();
        stopWatching = null;
        return;
      case "startTimer":
        timer?.unsubscribe();
        timer = rxTimer(effect.timer === "park" ? park : delay, scheduler).subscribe(() => {
          timer = null;
          dispatch({
            type: effect.timer === "park" ? "parkExpired" : "timer",
            generation: effect.generation,
          });
        });
        return;
      case "clearTimer":
        timer?.unsubscribe();
        timer = null;
        return;
      case "load":
        load?.().then(
          (loaded) => {
            module = { generation: effect.generation, loaded };
            dispatch({ type: "loaded", generation: effect.generation });
          },
          () => dispatch({ type: "failed", generation: effect.generation }),
        );
        return;
      case "mount":
        // The renderer draws its own loading and error states, including
        // fetchDataset's access and missing-asset messages.
        if (!module) return;
        status.hidden = true;
        instance = module.loaded.mount(canvas, attrs);
        module = null;
        return;
      case "markMoved":
        // A move re-inserts the DOM, which restarts CSS animations. Sift's
        // load-in animations would replay on every select; turn them off.
        if (canvas.dataset) canvas.dataset.moved = "";
        return;
      case "fail":
        onUnavailable?.();
        status.hidden = false;
        status.textContent = unavailable;
        if (announce) announce.textContent = unavailable;
        return;
      case "destroy":
        instance?.destroy();
        instance = null;
        return;
    }
  };
  return {
    connect() {
      if (load) dispatch({ type: "connect" });
    },
    disconnect() {
      if (load) dispatch({ type: "disconnect" });
    },
    get state() {
      return model.name;
    },
  };
}

type DataframeMountState = {
  lifecycle: DataframeLifecycleHandle;
  titleFollower: { connect(): void; disconnect(): void };
};

const mounted: WeakMap<Node, DataframeMountState> = new WeakMap();

/**
 * A watcher that reports every table near the viewport at once, for a
 * shell no one scrolls (card-shell.ts).
 */
const alwaysNear: ViewportObserve = (_element, onChange) => {
  onChange(true);
  return () => {};
};

const dataframeTable: Widget.Type<DataframeWidgetValue> = Widget.define({
  eq: (a, b) =>
    a.src === b.src &&
    a.media_type === b.media_type &&
    a.title === b.title &&
    a.pageId === b.pageId &&
    a.eager === b.eager &&
    bindingKey(a.binding) === bindingKey(b.binding) &&
    a.sources === b.sources &&
    a.request === b.request &&
    a.rows === b.rows,
  render(attrs, editor) {
    const wideKey = bindingKey(attrs.binding) || attrs.src || attrs.title || "table";
    const frame = dataframeFrame({ ...attrs, wideKey });
    leaveGridOnEscape(editor, frame.dom);
    keepArrowsInGrid(frame.dom);
    selectOnTap(editor, frame.dom);
    mounted.set(frame.dom, {
      lifecycle: dataframeLifecycle({
        ...frame,
        load: followedRenderer(frame.load, attrs.binding, attrs.sources),
        attrs: {
          src: attrs.src,
          media_type: attrs.media_type,
          pageId: attrs.pageId,
          binding: attrs.binding,
          sources: attrs.sources,
          rows: attrs.rows,
          ...(attrs.request && { request: attrs.request }),
        },
        onUnavailable: reportRendererUnavailable,
        ...(attrs.eager && { observe: alwaysNear }),
      }),
      titleFollower: dataframeTitleFollower({
        title: attrs.title,
        binding: attrs.binding,
        sources: attrs.sources,
        setTitle: frame.setTitle,
      }),
    });
    return frame.dom;
  },
  connect(_value, dom) {
    const state = mounted.get(dom);
    state?.titleFollower.connect();
    state?.lifecycle.connect();
  },
  disconnect(_value, dom) {
    const state = mounted.get(dom);
    state?.titleFollower.disconnect();
    state?.lifecycle.disconnect();
  },
  propagateEvent: dataframeEventReachesEditor,
});

/**
 * Editor config that draws every dataframe node as its table, reading only
 * datasets of `pageId`. This is a tag shape, the node type's own drawing.
 * `eager` loads each table at once rather than near the viewport.
 *
 * `binding` maps a node's read attrs to what its table draws from:
 * `{ asset_id }`, `{ source_id }` or null (dataframe-binding.ts). Every node
 * draws its stored binding (or its original asset URL). A source binding
 * draws through `sources`, the Page's source store (page-source-store.ts);
 * without one, the node draws its pinned asset. `request` is the `fetch` a
 * pinned asset's bytes are read with (sift-dataset.ts `fetchDataset`);
 * without it, the global `fetch`. `rows` takes the edits of a keyed source's
 * grid; without it, the grid is read-only.
 */
export function wordgardDataframes({
  pageId,
  eager = false,
  sources = null,
  binding = storedBinding,
  request = null,
  rows = null,
}: {
  pageId?: string;
  eager?: boolean;
  sources?: PageSourceStore | null;
  binding?: (dataframe: ReturnType<typeof readDataframe>) => DataframeBinding | null;
  request?: typeof fetch | null;
  rows?: RowWriter | null;
} = {}) {
  if (typeof pageId !== "string" || !pageId)
    throw Error("wordgardDataframes needs the Page id it shows");
  return [
    Decoration.Tag.shape(
      PagesDataframe,
      (tag) => {
        const dataframe = readDataframe(tag.param);
        const src = dataframe && "src" in dataframe ? dataframe.src : undefined;
        const media_type = dataframe?.media_type ?? "";
        const title = dataframe?.title ?? null;
        return dataframeTable.of({
          src,
          media_type,
          title,
          pageId,
          eager,
          binding: binding(dataframe),
          sources,
          request,
          rows,
        });
      },
      { atom: true },
    ),
    KeyBinding.of({ key: "Escape", run: deselectDataframe }),
    KeyBinding.of({ key: "Enter", run: enterDataframeGrid }),
  ];
}

const selectedDataframe = (state: GardState): GardSelection.Node | null =>
  state.selection instanceof GardSelection.Node && state.selection.node.type === PagesDataframe
    ? state.selection
    : null;

/**
 * The focus target inside a rendered table: Sift's grid container.
 */
const gridTarget = (frame: Element | null | undefined): HTMLElement | null => {
  const target = frame?.querySelector(".wordgard-dataframe-canvas [tabindex='0']") as
    | HTMLElement
    | null
    | undefined;
  return target ?? null;
};

/**
 * Enter on a selected dataframe moves focus into Sift's grid, where arrows,
 * Page Up/Down and Home/End scroll rows. Before the grid has loaded, Enter
 * on the selected table does nothing, rather than its usual work of
 * replacing the selected node. Returns false only when no table is
 * selected.
 */
export function enterDataframeGrid(editor: Wordgard): boolean {
  const selection = selectedDataframe(editor.state);
  if (!selection) return false;
  const dom = editor.nodeDOM(selection.from);
  const frame =
    dom &&
    "matches" in dom &&
    typeof dom.matches === "function" &&
    dom.matches(".wordgard-dataframe-table")
      ? dom
      : dom && "querySelector" in dom && typeof dom.querySelector === "function"
        ? dom.querySelector(".wordgard-dataframe-table")
        : null;
  gridTarget(frame)?.focus({ preventScroll: true });
  return true;
}

/**
 * Escape inside the grid returns to the table selected in the editor. Sift
 * uses its first Escape to clear active filters (and prevents the default);
 * only an Escape it didn't take leaves the grid.
 */
function leaveGridOnEscape(editor: Wordgard, frame: HTMLElement) {
  frame.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    if (!closestElement(event.target, ".wordgard-dataframe-canvas")) return;
    const block = editor.nodeFromDOM(frame);
    if (!block || block.node.type !== PagesDataframe) return;
    event.preventDefault();
    editor.focus();
    editor.dispatch({ selection: GardSelection.node(block.pos, block.node) });
  });
}

/**
 * A tap on the frame outside Sift's grid (the title row) selects the table.
 * A mouse press already does: Wordgard's mousedown handler selects the node.
 * On touch, Wordgard skips mousedown and selects from the browser's DOM
 * selection after the tap, and a tap on this non-editable frame doesn't move
 * it, so nothing was selected. A tap still ends in a click; selecting here
 * covers it. After a mouse press the table is already selected, and this
 * does nothing.
 */
function selectOnTap(editor: Wordgard, frame: HTMLElement) {
  frame.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.button !== 0) return;
    // A modified click extends or edits a selection; leave it to the editor,
    // as WordgardEditor's own click handler does.
    if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
    if (closestElement(event.target, ".wordgard-dataframe-canvas, .wordgard-diagram-actions"))
      return;
    const block = editor.nodeFromDOM(frame);
    if (!block || block.node.type !== PagesDataframe) return;
    const selection = editor.state.selection;
    if (selection instanceof GardSelection.Node && selection.from === block.pos) return;
    editor.focus();
    editor.dispatch({
      selection: GardSelection.node(block.pos, block.node),
      userEvent: "select.pointer",
    });
  });
}

/** How far ArrowLeft and ArrowRight scroll the grid sideways, in pixels. */
export const GRID_ARROW_STEP = 40;

/**
 * ArrowLeft and ArrowRight inside the grid scroll it sideways. Sift's grid
 * body handles the vertical keys itself (and prevents their default) but not
 * these two. Left to the browser, an unhandled arrow inside the editor's
 * contenteditable moves the DOM caret out of the table, and Wordgard follows
 * it through selectionchange. Keys Sift took (a column header moving between
 * headers, say) are left alone.
 */
function keepArrowsInGrid(frame: HTMLElement) {
  frame.addEventListener("keydown", (event) => {
    if (event.defaultPrevented) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const canvas = closestElement(event.target, ".wordgard-dataframe-canvas");
    if (!canvas) return;
    event.preventDefault();
    // Sift's viewport is the only element that scrolls the grid sideways, and
    // only when the table is wider than the frame; Sift stretches a narrow
    // table to fill it. Nothing else is scrolled: a header that clips its
    // label also overflows, and moving it would shift the label for good.
    const viewport = canvas.querySelector(".sift-viewport");
    if (viewport && viewport.scrollWidth > viewport.clientWidth)
      viewport.scrollLeft += event.key === "ArrowRight" ? GRID_ARROW_STEP : -GRID_ARROW_STEP;
  });
}

/**
 * Escape on a selected dataframe puts the caret just after it, so the table
 * is no longer selected. Returns false (letting Escape through) otherwise.
 */
export function deselectDataframe(editor: Wordgard): boolean {
  const selection = selectedDataframe(editor.state);
  if (!selection) return false;
  editor.dispatch({
    selection: (cx) =>
      selection.nextNormalCursor(cx, true) ?? GardSelection.near(cx, selection.from, -1),
  });
  return true;
}
