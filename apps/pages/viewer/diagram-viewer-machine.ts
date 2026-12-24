// The expanded diagram viewer's state (diagram-viewer.ts).
//
// State: `{ name, ... }`. `name` is one of NAMES:
//   closed    no viewer
//   idle      open, no pointer down
//   panning   open, one pointer dragging the diagram
//   pinching  open, two pointers zooming around their midpoint
// An open state also holds:
//   content   the SVG's natural size, `{ width, height }`
//   viewport  the stage's size, `{ width, height }`
//   padding   the space kept around a fitted diagram, in px
//   maxFit    the largest scale a fit may reach (MAX_FIT unless opened with
//             another; a photo fits at no more than its natural size)
//   fit       the scale that fits the diagram in the viewport
//   view      `{ scale, x, y }`: the diagram's scale and its top-left corner
//             in stage coordinates
//   fitted    true until the reader zooms or pans; a resize refits
//   backdropTap  a single press on the backdrop, eligible until drag, pinch or cancel
//   pointers  the pointers down, `[{ id, x, y }]`, at most two
//
// Events (coordinates are stage-relative px):
//   { type: "open", content, viewport, padding, maxFit? }
//   { type: "close" }
//   { type: "resize", viewport }
//   { type: "pointerDown", id, x, y }
//   { type: "pointerMove", id, x, y }
//   { type: "pointerUp", id, release? }     no release point on cancel or lost capture
//   { type: "stageClick" }                  after pointerUp, including taps
//   { type: "wheel", deltaY, deltaMode, ctrlKey, x, y }
//   { type: "zoom", factor, x?, y? }        buttons, keys and double-click;
//                                           without x/y it zooms at the center
//   { type: "pan", dx, dy }                 arrow keys
//   { type: "fit" }
//
// The transition is pure and returns `state` itself when nothing changes.
// viewerEffects says what the DOM interpreter does after a transition.

export type Size2D = { width: number; height: number };
export type DiagramView = { scale: number; x: number; y: number };
export type DiagramPointer = { id: number; x: number; y: number };
export type DiagramFrame = {
  content: Size2D;
  viewport: Size2D;
  padding: number;
  maxFit: number;
  fit: number;
};
export type ClosedViewerState = Readonly<{ name: "closed" }>;
type PointerPair = readonly [DiagramPointer, DiagramPointer];
export type OpenViewerState = DiagramFrame & {
  view: DiagramView;
  fitted: boolean;
  backdropTap: boolean;
} & (
    | { name: "idle"; pointers: readonly [] }
    | { name: "panning"; pointers: readonly [DiagramPointer] }
    | { name: "pinching"; pointers: PointerPair }
  );
export type DiagramViewerState = ClosedViewerState | OpenViewerState;
export type DiagramViewerEvent =
  | {
      type: "open";
      content?: Partial<Size2D>;
      viewport?: Partial<Size2D>;
      padding?: number;
      maxFit?: number;
    }
  | { type: "close" }
  | { type: "resize"; viewport?: Partial<Size2D> }
  | { type: "pointerDown"; id: number; x: number; y: number }
  | { type: "pointerMove"; id: number; x: number; y: number }
  | { type: "pointerUp"; id: number; release?: { x: number; y: number } }
  | { type: "stageClick" }
  | { type: "wheel"; deltaY: number; deltaMode?: number; ctrlKey?: boolean; x: number; y: number }
  | { type: "zoom"; factor: number; x?: number; y?: number }
  | { type: "pan"; dx: number; dy: number }
  | { type: "fit" };
export type DiagramViewerEffect = "show" | "focusStage" | "render" | "hide" | "returnFocus";

export const NAMES = Object.freeze(["closed", "idle", "panning", "pinching"]);

/** The largest scale a fitted diagram gets; small diagrams don't balloon. */
export const MAX_FIT = 2;
/** The largest scale the reader can zoom to, relative to the natural size. */
export const MAX_SCALE = 4;
/** One zoom button press or key press. */
export const ZOOM_STEP = 1.5;

export const initialViewer: ClosedViewerState = Object.freeze({ name: "closed" });

const positive = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

/**
 * The scale that fits `content` inside `viewport` less `padding` on each side,
 * capped at `maxFit`. A diagram or viewport without a size fits at 1.
 */
export function fitScale(
  content: Partial<Size2D> | null | undefined,
  viewport: Partial<Size2D> | null | undefined,
  padding: number = 0,
  maxFit: number = MAX_FIT,
): number {
  const width = positive(content?.width);
  const height = positive(content?.height);
  const room = {
    width: positive(viewport?.width) - 2 * padding,
    height: positive(viewport?.height) - 2 * padding,
  };
  if (!width || !height || room.width <= 0 || room.height <= 0) return 1;
  return Math.min(room.width / width, room.height / height, maxFit);
}

/**
 * The zoom range for a diagram that fits at `fit`.
 */
export function scaleLimits(fit: number) {
  return { min: Math.min(fit, 1), max: Math.max(MAX_SCALE, fit) };
}

// One axis: a diagram smaller than the room is centered; a larger one may move
// until its edge reaches the padding, never further.

function clampAxis(offset: number, length: number, room: number, padding: number) {
  if (length <= room - 2 * padding) return (room - length) / 2;
  return Math.min(padding, Math.max(room - length - padding, offset));
}

/**
 * `view` with its scale in range and the diagram kept on screen.
 */
export function clampView(
  view: DiagramView,
  {
    content,
    viewport,
    padding,
    fit,
  }: Pick<DiagramFrame, "content" | "viewport" | "padding" | "fit">,
): DiagramView {
  const { min, max } = scaleLimits(fit);
  const scale = Math.min(max, Math.max(min, view.scale));
  return {
    scale,
    x: clampAxis(view.x, content.width * scale, viewport.width, padding),
    y: clampAxis(view.y, content.height * scale, viewport.height, padding),
  };
}

/**
 * The view that shows the whole diagram, centered.
 */
export function fittedView(
  frame: Pick<DiagramFrame, "content" | "viewport" | "padding" | "fit">,
): DiagramView {
  return clampView({ scale: frame.fit, x: 0, y: 0 }, frame);
}

/**
 * Zoom by `factor` keeping the diagram point under (`x`, `y`) in place, then
 * move that point to (`toX`, `toY`) (a pinch's midpoint moves as it zooms).
 */
export function zoomView(
  view: DiagramView,
  factor: number,
  x: number,
  y: number,
  frame: Pick<DiagramFrame, "content" | "viewport" | "padding" | "fit">,
  toX: number = x,
  toY: number = y,
): DiagramView {
  const { min, max } = scaleLimits(frame.fit);
  const scale = Math.min(max, Math.max(min, view.scale * factor));
  const ratio = scale / view.scale;
  return clampView({ scale, x: toX - (x - view.x) * ratio, y: toY - (y - view.y) * ratio }, frame);
}

/**
 * The zoom factor for one wheel event. A trackpad pinch arrives as a wheel
 * with ctrlKey and small deltas, so it zooms faster per pixel than a mouse
 * wheel. Line and page deltas are converted to pixels; one event is capped so
 * a fast flick can't jump the whole range.
 */
export function wheelFactor(
  deltaY: number,
  deltaMode: number = 0,
  ctrlKey: boolean = false,
): number {
  const pixels = (Number(deltaY) || 0) * (deltaMode === 1 ? 16 : deltaMode === 2 ? 400 : 1);
  const capped = Math.max(-120, Math.min(120, pixels));
  return Math.exp(-capped * (ctrlKey ? 0.01 : 0.002));
}

const sameView = (a: DiagramView, b: DiagramView) =>
  a.scale === b.scale && a.x === b.x && a.y === b.y;

const isOpen = (state: DiagramViewerState): state is OpenViewerState => state.name !== "closed";

// A zoom or pan that moves nothing (at a limit, or on a centered axis) keeps
// the state, including whether it is still fitted.

function withView(
  state: OpenViewerState,
  view: DiagramView,
  fitted: boolean = false,
): OpenViewerState {
  if (sameView(state.view, view) && (state.fitted || !fitted)) return state;
  return { ...state, view, fitted };
}

function center([a, b]: PointerPair) {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.hypot(a.x - b.x, a.y - b.y) };
}

type PointerEvent = Extract<
  DiagramViewerEvent,
  { type: "pointerDown" | "pointerMove" | "pointerUp" }
>;

// The stage captures every pointer, so the release target alone cannot tell
// whether a tap was on the image or in the space around it.
const TAP_SLOP = 6;
function onBackdrop(
  { view, content, viewport }: OpenViewerState,
  { x, y }: { x: number; y: number },
) {
  return (
    x >= 0 &&
    x < viewport.width &&
    y >= 0 &&
    y < viewport.height &&
    (x < view.x ||
      x >= view.x + content.width * view.scale ||
      y < view.y ||
      y >= view.y + content.height * view.scale)
  );
}

function pointerGesture(state: OpenViewerState, event: PointerEvent): OpenViewerState {
  const { id } = event;
  if (state.name === "idle") {
    if (event.type !== "pointerDown") return state;
    return {
      ...state,
      name: "panning",
      pointers: [{ id, x: event.x, y: event.y }],
      backdropTap: onBackdrop(state, event),
    };
  }
  if (state.name === "panning") {
    const [previous] = state.pointers;
    if (event.type === "pointerDown") {
      const point = { id, x: event.x, y: event.y };
      return previous.id === id
        ? { ...state, pointers: [point], backdropTap: false }
        : { ...state, name: "pinching", pointers: [previous, point], backdropTap: false };
    }
    if (previous.id !== id) return state;
    const point = event.type === "pointerUp" ? event.release : event;
    const stillTapping =
      state.backdropTap &&
      point !== undefined &&
      Math.hypot(point.x - previous.x, point.y - previous.y) <= TAP_SLOP;
    if (event.type === "pointerUp") {
      return {
        ...state,
        name: "idle",
        pointers: [],
        backdropTap: stillTapping && onBackdrop(state, point),
      };
    }
    // Keep the starting point until the finger has moved far enough to pan.
    if (stillTapping) return state;
    const { x, y } = event;
    if (previous.x === x && previous.y === y) return state;
    const view = clampView(
      { ...state.view, x: state.view.x + x - previous.x, y: state.view.y + y - previous.y },
      state,
    );
    return { ...state, pointers: [{ id, x, y }], view, fitted: false, backdropTap: false };
  }

  const [first, second] = state.pointers;
  const index = first.id === id ? 0 : second.id === id ? 1 : undefined;
  if (index === undefined) return state; // A third finger joins nothing.
  if (event.type === "pointerUp")
    return { ...state, name: "panning", pointers: [index === 0 ? second : first] };

  const { x, y } = event;
  const previous = state.pointers[index];
  if (event.type === "pointerMove" && previous.x === x && previous.y === y) return state;
  const point = { id, x, y };
  const pointers: PointerPair = index === 0 ? [point, second] : [first, point];
  if (event.type === "pointerDown") return { ...state, pointers };
  const before = center(state.pointers);
  const after = center(pointers);
  const factor = before.distance > 0 && after.distance > 0 ? after.distance / before.distance : 1;
  const view = zoomView(state.view, factor, before.x, before.y, state, after.x, after.y);
  return { ...state, pointers, view, fitted: false };
}

/**
 * The next state. Pure: returns `state` itself when the event changes nothing.
 */
export function transition(
  state: DiagramViewerState,
  event: DiagramViewerEvent | null | undefined,
): DiagramViewerState {
  if (event?.type === "open") {
    if (isOpen(state)) return state;
    const content = {
      width: positive(event.content?.width),
      height: positive(event.content?.height),
    };
    const viewport = {
      width: positive(event.viewport?.width),
      height: positive(event.viewport?.height),
    };
    const padding = positive(event.padding);
    const maxFit = positive(event.maxFit) || MAX_FIT;
    const fit = fitScale(content, viewport, padding, maxFit);
    const frame = { content, viewport, padding, maxFit, fit };
    return {
      name: "idle",
      ...frame,
      view: fittedView(frame),
      fitted: true,
      pointers: [],
      backdropTap: false,
    };
  }
  if (!isOpen(state)) return state;
  switch (event?.type) {
    case "close":
      return initialViewer;
    case "resize": {
      const viewport = {
        width: positive(event.viewport?.width),
        height: positive(event.viewport?.height),
      };
      if (viewport.width === state.viewport.width && viewport.height === state.viewport.height)
        return state;
      const fit = fitScale(state.content, viewport, state.padding, state.maxFit);
      const next = { ...state, viewport, fit };
      return { ...next, view: state.fitted ? fittedView(next) : clampView(state.view, next) };
    }
    case "pointerDown":
    case "pointerMove":
    case "pointerUp":
      return pointerGesture(state, event);
    case "stageClick":
      // Removing the dialog on pointerup can send the later click to the Page underneath.
      return state.name === "idle" && state.backdropTap ? initialViewer : state;
    case "wheel": {
      const factor = wheelFactor(event.deltaY, event.deltaMode, event.ctrlKey);
      return withView(state, zoomView(state.view, factor, event.x, event.y, state));
    }
    case "zoom": {
      const x =
        typeof event.x === "number" && Number.isFinite(event.x)
          ? event.x
          : state.viewport.width / 2;
      const y =
        typeof event.y === "number" && Number.isFinite(event.y)
          ? event.y
          : state.viewport.height / 2;
      return withView(state, zoomView(state.view, event.factor, x, y, state));
    }
    case "pan": {
      const view = { ...state.view, x: state.view.x + event.dx, y: state.view.y + event.dy };
      return withView(state, clampView(view, state));
    }
    case "fit":
      return withView(state, fittedView(state), true);
    default:
      return state;
  }
}

/**
 * Whether the zoom-in and zoom-out controls can act on `state`.
 */
export function zoomAvailability(state: DiagramViewerState) {
  if (!isOpen(state)) return { zoomIn: false, zoomOut: false };
  const { min, max } = scaleLimits(state.fit);
  return { zoomIn: state.view.scale < max * 0.999, zoomOut: state.view.scale > min * 1.001 };
}

/**
 * What runs after a transition, in order:
 *   show         the dialog opens as a modal
 *   focusStage   focus moves to the diagram stage, where keys zoom and pan
 *   render       the diagram's size, position and the controls update
 *   hide         the dialog closes and leaves the document
 *   returnFocus  focus goes back to the control that opened the viewer
 */
export function viewerEffects(
  previous: DiagramViewerState,
  next: DiagramViewerState,
): DiagramViewerEffect[] {
  if (previous === next) return [];
  if (!isOpen(previous)) return isOpen(next) ? ["show", "focusStage", "render"] : [];
  if (!isOpen(next)) return ["hide", "returnFocus"];
  return previous.view !== next.view || previous.name !== next.name ? ["render"] : [];
}
