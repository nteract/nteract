import type { OutputTooltip, OutputTooltipRow } from "./types.ts";

export const MAX_TOOLTIP_ROWS = 32;
export const MAX_TOOLTIP_TEXT = 240;
const MIN_TOOLTIP_COORD = -10_000;
const MAX_TOOLTIP_COORD = 100_000;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function clampString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed =
    value.length > MAX_TOOLTIP_TEXT ? `${value.slice(0, MAX_TOOLTIP_TEXT - 1)}…` : value;
  return trimmed.length > 0 ? trimmed : undefined;
}

function validCoord(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= MIN_TOOLTIP_COORD &&
    value <= MAX_TOOLTIP_COORD
  );
}

/**
 * Validate and bound an untrusted tooltip payload crossing from a sandboxed
 * output frame to its host. Returns `null` when empty or malformed.
 */
export function validTooltip(value: unknown): OutputTooltip | null {
  if (!record(value)) return null;
  if (!validCoord(value.x) || !validCoord(value.y)) return null;

  const title = clampString(value.title);
  const text = clampString(value.text);
  let rows: OutputTooltipRow[] | undefined;

  if (Array.isArray(value.rows)) {
    const out: OutputTooltipRow[] = [];
    const limit = Math.min(value.rows.length, MAX_TOOLTIP_ROWS);
    for (let i = 0; i < limit; i++) {
      const entry = value.rows[i];
      if (!record(entry)) continue;
      if (typeof entry.key !== "string" || typeof entry.value !== "string") continue;
      const key =
        entry.key.length > MAX_TOOLTIP_TEXT
          ? `${entry.key.slice(0, MAX_TOOLTIP_TEXT - 1)}…`
          : entry.key;
      const cell =
        entry.value.length > MAX_TOOLTIP_TEXT
          ? `${entry.value.slice(0, MAX_TOOLTIP_TEXT - 1)}…`
          : entry.value;
      out.push({ key, value: cell });
    }
    if (out.length > 0) rows = out;
  }

  if (!title && !text && !rows) return null;
  return {
    x: value.x,
    y: value.y,
    ...(title !== undefined && { title }),
    ...(text !== undefined && { text }),
    ...(rows !== undefined && { rows }),
  };
}

export interface TooltipPositionInput {
  readonly cursorX: number;
  readonly cursorY: number;
  readonly tipWidth: number;
  readonly tipHeight: number;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly offset?: number;
  readonly padding?: number;
}

/**
 * Place a host-rendered tooltip beside the cursor in viewport coordinates,
 * flipping when it would cross the right or bottom edge and clamping inside
 * the viewport so it never clips off-screen.
 */
export function computeTooltipPosition({
  cursorX,
  cursorY,
  tipWidth,
  tipHeight,
  viewportWidth,
  viewportHeight,
  offset = 10,
  padding = 8,
}: TooltipPositionInput): { left: number; top: number } {
  let left = cursorX + offset;
  if (left + tipWidth > viewportWidth - padding) {
    left = cursorX - tipWidth - offset;
  }
  let top = cursorY + offset;
  if (top + tipHeight > viewportHeight - padding) {
    top = cursorY - tipHeight - offset;
  }
  const maxLeft = Math.max(padding, viewportWidth - tipWidth - padding);
  const maxTop = Math.max(padding, viewportHeight - tipHeight - padding);
  return {
    left: Math.round(Math.min(maxLeft, Math.max(padding, left))),
    top: Math.round(Math.min(maxTop, Math.max(padding, top))),
  };
}
