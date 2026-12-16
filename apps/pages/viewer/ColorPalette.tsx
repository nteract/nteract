import type { CSSProperties } from "react";
import { Eraser } from "lucide-react";
import { HIGHLIGHT_COLORS, TEXT_COLORS } from "../model/marks.ts";

export type ColorState = {
  textColor?: string | null;
  textColorPresent?: boolean;
  highlight?: string | null;
  highlightPresent?: boolean;
};
export type PickColor = (kind: "color" | "highlight", value: string | null) => void;

export function ColorPalette({
  format,
  onPick,
}: {
  format?: ColorState | null;
  onPick: PickColor;
}) {
  // Keep both rows aligned for vertical arrow navigation. Each has a reset button.
  const columns = Math.max(TEXT_COLORS.length, HIGHLIGHT_COLORS.length) + 1;
  return (
    <div className="pages-color-palette" style={{ "--swatch-columns": columns } as CSSProperties}>
      {(["color", "highlight"] as const).map((kind) => {
        const text = kind === "color";
        const title = text ? "Text" : "Highlight";
        const current = text ? format?.textColor : format?.highlight;
        const present = text ? format?.textColorPresent : format?.highlightPresent;
        return (
          <div key={kind} role="group" aria-label={title}>
            <div className="color-label">{title}</div>
            <div className="color-options">
              {[null, ...(text ? TEXT_COLORS : HIGHLIGHT_COLORS)].map((color) => {
                const label = color
                  ? color[0].toUpperCase() +
                    color.slice(1).replaceAll("-", " ") +
                    " " +
                    title.toLowerCase()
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
                    data-highlight={text ? undefined : (color ?? undefined)}
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={() => onPick(kind, color)}
                  >
                    {text ? (
                      <span aria-hidden="true" data-text-color={color ?? undefined}>
                        A
                      </span>
                    ) : (
                      !color && <Eraser size={16} aria-hidden="true" />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}
