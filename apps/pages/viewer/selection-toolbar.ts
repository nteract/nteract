export type RectBox = { left: number; top: number; right: number; bottom: number };
export type VerticalBounds = { top: number; bottom: number };
export type SelectionToolbarInput = {
  start: { left: number; top: number; bottom: number };
  end: { right: number; top: number; bottom: number };
  width: number;
  height: number;
  viewport: RectBox;
  block?: VerticalBounds | null;
};
export type ToolbarPosition = { left: number; top: number };

/**
 * Where the formatting toolbar is for the current selection.
 *
 * - `idle`: nothing selected that it applies to. Hidden.
 * - `beside`: at a measured place next to the part of the selection in view.
 * - `away`: the selection is scrolled out of view. Hidden until it returns.
 * - `corner`: the geometry is unusable, so it keeps the stylesheet's fixed
 *   corner, where its controls stay reachable.
 */
export type ToolbarPlacement =
  | { state: "idle" }
  | { state: "beside"; left: number; top: number }
  | { state: "away" }
  | { state: "corner" };

/** Space between the toolbar and the viewport's edges. */
const margin = 12;

/** Every measurement is a number and the toolbar fits across the viewport. */
function measurable({ start, end, width, height, viewport }: SelectionToolbarInput): boolean {
  return (
    [...Object.values(viewport), width, height].every(Number.isFinite) &&
    [start.left, start.top, start.bottom, end.right, end.top, end.bottom].every(Number.isFinite) &&
    width > 0 &&
    height > 0 &&
    width <= viewport.right - viewport.left - margin * 2
  );
}

/** Centered on the selection, and kept inside the viewport's sides. */
function centeredLeft({ start, end, width, viewport }: SelectionToolbarInput): number {
  const left = (start.left + end.right) / 2 - width / 2;
  return Math.round(
    Math.max(viewport.left + margin, Math.min(left, viewport.right - margin - width)),
  );
}

/**
 * Place the existing toolbar beside a selection that is wholly in view, or
 * return null when neither side has room.
 *
 * `block` is the box of the code block that holds the selection. The toolbar
 * then sits outside that box, at the edge nearer the selection, so it never
 * covers the block's own controls or code the pointer may reach for next.
 * When neither edge has room it goes beside the selection as usual.
 */
export function selectionToolbarPosition({
  start,
  end,
  width,
  height,
  viewport,
  block,
}: SelectionToolbarInput): ToolbarPosition | null {
  const gap = 10;
  const { top, bottom } = viewport;
  const selectionTop = Math.min(start.top, end.top);
  const selectionBottom = Math.max(start.bottom, end.bottom);
  const input = { start, end, width, height, viewport };
  if (!measurable(input) || selectionTop < top || selectionBottom > bottom) return null;

  const fits = (y: number) =>
    Number.isFinite(y) && y >= top + margin && y + height <= bottom - margin;
  const outside = block ? [block.top - gap - height, block.bottom + gap] : [];
  if (block && selectionTop - block.top > block.bottom - selectionBottom) outside.reverse();
  const above = selectionTop - gap - height;
  const below = selectionBottom + gap;
  const y =
    outside.find(fits) ??
    (above >= top + margin ? above : below + height <= bottom - margin ? below : null);
  if (y === null) return null;
  return { left: centeredLeft(input), top: Math.round(y) };
}

/**
 * The toolbar's state for a selection it applies to. Only the part of the
 * selection in view places it, so a selection that runs past an edge keeps its
 * toolbar beside what is left.
 */
export function selectionToolbarPlacement(input: SelectionToolbarInput): ToolbarPlacement {
  const { start, end, height, viewport } = input;
  const top = Math.min(start.top, end.top);
  const bottom = Math.max(start.bottom, end.bottom);
  if (bottom <= viewport.top || top >= viewport.bottom) return { state: "away" };

  const visible = {
    top: Math.max(top, viewport.top),
    bottom: Math.min(bottom, viewport.bottom),
  };
  // Name each field: a DOMRect's are prototype getters, which a spread drops.
  const clipped = {
    ...input,
    start: { left: start.left, ...visible },
    end: { right: end.right, ...visible },
  };
  const beside = selectionToolbarPosition(clipped);
  if (beside) return { state: "beside", ...beside };

  // No room on either side: the selection fills the view. Go over its first
  // visible lines.
  if (!measurable(clipped) || height > viewport.bottom - viewport.top - margin * 2)
    return { state: "corner" };
  return {
    state: "beside",
    left: centeredLeft(clipped),
    top: Math.round(viewport.top + margin),
  };
}

export function sameToolbarPlacement(a: ToolbarPlacement, b: ToolbarPlacement): boolean {
  if (a.state === "beside" && b.state === "beside") return a.left === b.left && a.top === b.top;
  return a.state === b.state;
}

export function visibleViewport(): RectBox {
  const viewport = window.visualViewport;
  const left = viewport?.offsetLeft ?? 0,
    top = viewport?.offsetTop ?? 0;
  return {
    left,
    top: Math.max(document.querySelector(".app-header")?.getBoundingClientRect().bottom ?? 0, top),
    right: left + (viewport?.width ?? innerWidth),
    bottom: top + (viewport?.height ?? innerHeight),
  };
}
