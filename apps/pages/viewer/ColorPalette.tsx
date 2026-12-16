import type { CSSProperties } from "react";
import { Eraser } from "lucide-react";
import {
  HIGHLIGHT_COLORS,
  TEXT_COLORS,
  normalizeTextColor,
  textColorAttributes,
} from "../model/marks.ts";

export type ColorState = {
  textColor?: string | null;
  textColorPresent?: boolean;
  highlight?: string | null;
  highlightPresent?: boolean;
};
export type PickColor = (kind: "color" | "highlight", value: string | null) => void;

const lightColors = TEXT_COLORS.map((color) => normalizeTextColor(color, "light"));

function keys(event: import("react").KeyboardEvent<HTMLDivElement>) {
  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key))
    return;
  event.preventDefault();
  // The portal is a React child of the toolbar, which also handles arrows.
  event.stopPropagation();
  const items = [...event.currentTarget.querySelectorAll("button")];
  const index = items.findIndex((item) => item === document.activeElement);
  if (index < 0) return;
  if (event.key === "ArrowUp" || event.key === "ArrowDown") {
    const rows = [...event.currentTarget.querySelectorAll(".color-options")];
    const row = rows.findIndex((r) => r.contains(items[index]));
    const column = items[index].dataset.column;
    const step = event.key === "ArrowDown" ? 1 : -1;
    for (let distance = 1; distance < rows.length; distance++) {
      const target = rows[
        (row + step * distance + rows.length) % rows.length
      ].querySelector<HTMLButtonElement>(`button[data-column="${column}"]`);
      if (target) return target.focus();
    }
    return;
  }
  const forward = event.key === "ArrowRight";
  const next = items[
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? items.length - 1
        : (index + (forward ? 1 : -1) + items.length) % items.length
  ] as HTMLElement | undefined;
  next?.focus();
}

export function ColorPalette({
  format,
  onPick,
}: {
  format?: ColorState | null;
  onPick: PickColor;
}) {
  // The first column clears the whole mark. The two text rows share that reset.
  const columns = Math.max(TEXT_COLORS.length, HIGHLIGHT_COLORS.length) + 1;
  function row(kind: "color" | "highlight", colors: readonly string[], light = false) {
    const text = kind === "color";
    const current = text ? format?.textColor : format?.highlight;
    const present = text ? format?.textColorPresent : format?.highlightPresent;
    return (
      <div className="color-options">
        {light && (
          <span className="light-label" aria-hidden="true">
            Light
          </span>
        )}
        {(light ? colors : [null, ...colors]).map((color, index) => {
          const column = light ? index + 1 : index;
          const label = light
            ? "Light " + TEXT_COLORS[index] + " text"
            : color
              ? color[0].toUpperCase() + color.slice(1) + (text ? " text" : " highlight")
              : text
                ? "Default text color"
                : "No highlight";
          return (
            <button
              key={color ?? "default"}
              type="button"
              role="menuitemradio"
              aria-label={label}
              title={label}
              aria-checked={color ? current === color : !present}
              className={text ? "text-swatch" : color ? "highlight-swatch" : undefined}
              data-column={column}
              data-highlight={text ? undefined : (color ?? undefined)}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => onPick(kind, color)}
            >
              {text ? (
                <span aria-hidden="true" {...(color ? textColorAttributes(color) : {})}>
                  A
                </span>
              ) : (
                !color && <Eraser size={16} aria-hidden="true" />
              )}
            </button>
          );
        })}
      </div>
    );
  }
  return (
    <div
      className="pages-color-palette"
      style={{ "--swatch-columns": columns } as CSSProperties}
      onKeyDown={keys}
    >
      <div role="group" aria-label="Text">
        <div className="color-label">Text</div>
        {row("color", TEXT_COLORS)}
        {row("color", lightColors, true)}
      </div>
      <div role="group" aria-label="Highlight">
        <div className="color-label">Highlight</div>
        {row("highlight", HIGHLIGHT_COLORS)}
      </div>
    </div>
  );
}
