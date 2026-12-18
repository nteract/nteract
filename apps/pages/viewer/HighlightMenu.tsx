import { textColorAttributes } from "../model/marks.ts";
import { Baseline } from "lucide-react";
import { ColorPalette, type ColorState, type PickColor } from "./ColorPalette.tsx";
import { ToolbarMenu } from "./ToolbarMenu.tsx";
import { COLORS } from "./format-commands.ts";
export type CustomStyle = import("react").CSSProperties & Record<string, string | undefined>;
export type HighlightMenuProps = {
  format?: ColorState | null;
  editable: boolean;
  onPick: PickColor;
};

/** The toolbar's color button and its palette (ToolbarMenu.tsx). */
export function HighlightMenu({ format, editable, onPick }: HighlightMenuProps) {
  const current = format?.highlight;
  const swatch = current && !current.startsWith("#") ? current : null;

  const customStyle: CustomStyle | undefined = current?.startsWith("#")
    ? { "--pages-highlight-custom": current }
    : undefined;
  return (
    <ToolbarMenu
      label={COLORS[1]}
      title="Text color and highlight (⌘⇧H to toggle highlight)"
      className={`toolbar-button highlight-button${current || format?.textColor ? " is-active" : ""}`}
      menuClassName="pages-highlight-menu"
      disabled={!editable}
      buttonProps={{
        "data-highlight": swatch ?? (current ? "custom" : undefined),
        style: customStyle,
      }}
      trigger={
        <Baseline
          {...(format?.textColor ? textColorAttributes(format.textColor) : {})}
          size={18}
          aria-hidden="true"
        />
      }
    >
      {(close) => (
        <ColorPalette
          format={format}
          onPick={(kind, value) => {
            close();
            onPick(kind, value);
          }}
        />
      )}
    </ToolbarMenu>
  );
}
