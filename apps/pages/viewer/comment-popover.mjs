// @ts-check
// Geometry for the inline comment composer. Pure functions over client
// rectangles so the placement rules can be tested without a browser.

/**
 * @typedef {{ left: number; top: number; right: number; bottom: number }} ClientRectBox
 * @typedef {{ left: number; top: number; placement: "below" | "above" }} CommentPopoverPlacement
 * @typedef {{ offsetTop: number; height: number }} VisualViewportSlice
 */

/** @param {...unknown} values */
const finite = (...values) => values.every(Number.isFinite);

/**
 * The box a passage occupies, from the client rects of its highlighted
 * segments. Horizontal placement starts at the passage's first character;
 * vertical placement spans every line. Returns null when nothing is visible.
 * @param {Iterable<ClientRectBox>} rects
 * @returns {ClientRectBox | null}
 */
export function passageRect(rects) {
  const visible = [...rects].filter(
    (rect) => finite(rect.left, rect.top, rect.right, rect.bottom) && rect.bottom > rect.top,
  );
  if (!visible.length) return null;
  return {
    left: visible[0].left,
    top: Math.min(...visible.map((rect) => rect.top)),
    right: Math.max(...visible.map((rect) => rect.right)),
    bottom: Math.max(...visible.map((rect) => rect.bottom)),
  };
}

/**
 * Place a `width` × `height` popover next to `anchor` inside `viewport`.
 *
 * The popover goes below the passage. When that would cross the viewport's
 * bottom it flips above; when neither side fits, it takes the side with more
 * room. Either way it is clamped inside the viewport, so a passage scrolled
 * out of view leaves the popover pinned to the nearest edge.
 * @param {{
 *   anchor: ClientRectBox | null | undefined;
 *   width: number;
 *   height: number;
 *   viewport: ClientRectBox | null | undefined;
 *   margin?: number;
 *   gap?: number;
 *   align?: "start" | "end";
 * }} options
 * @returns {CommentPopoverPlacement | null}
 */
export function commentPopoverPosition({
  anchor,
  width,
  height,
  viewport,
  margin = 12,
  gap = 8,
  align = "start",
}) {
  if (!anchor || !viewport) return null;
  const { left, top, right, bottom } = viewport;
  if (
    !finite(anchor.left, anchor.top, anchor.bottom, width, height, left, top, right, bottom) ||
    width <= 0 ||
    height <= 0
  )
    return null;
  const below = anchor.bottom + gap;
  const above = anchor.top - gap - height;
  const fitsBelow = below + height <= bottom - margin;
  const fitsAbove = above >= top + margin;
  const placement =
    fitsBelow || (!fitsAbove && bottom - anchor.bottom >= anchor.top - top) ? "below" : "above";
  /**
   * @param {number} value
   * @param {number} low
   * @param {number} high
   */
  const clamp = (value, low, high) => Math.max(low, Math.min(value, high));
  return {
    left: Math.round(
      clamp(
        align === "end" ? anchor.right - width : anchor.left,
        left + margin,
        Math.max(left + margin, right - margin - width),
      ),
    ),
    top: Math.round(
      clamp(
        placement === "below" ? below : above,
        top + margin,
        Math.max(top + margin, bottom - margin - height),
      ),
    ),
    placement,
  };
}

/**
 * Bottom-sheet placement inside the visual viewport. An on-screen keyboard
 * can shrink only the visual viewport, leaving a `bottom: 0` sheet behind it.
 * `layoutHeight` is the layout viewport's height (the fixed-position
 * containing block). Returns the sheet's `bottom` offset and `maxHeight` in
 * CSS pixels, or null to keep the stylesheet's placement.
 * @param {{
 *   visualViewport: VisualViewportSlice | null | undefined;
 *   layoutHeight: number;
 *   maxHeight?: number;
 * }} options
 * @returns {{ bottom: number; maxHeight: number } | null}
 */
export function commentSheetPosition({ visualViewport, layoutHeight, maxHeight = 560 }) {
  if (!visualViewport) return null;
  const { offsetTop, height } = visualViewport;
  if (!finite(offsetTop, height, layoutHeight) || height <= 0 || layoutHeight <= 0) return null;
  return {
    bottom: Math.max(0, Math.round(layoutHeight - (offsetTop + height))),
    maxHeight: Math.round(Math.min(height * 0.7, maxHeight)),
  };
}
