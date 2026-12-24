import {
  STYLE_LABELS,
  commandEnabled,
  styleEnabled,
  styleName,
  toggles,
  type FormatCommand,
  type FormatState,
} from "./format-commands.ts";

export type FormatGridRow = { label: string; commands: FormatCommand[] };
export type FormatGridProps = {
  format?: FormatState | null;
  editable: boolean;
  styles: ReadonlyArray<[string, string]>;
  rows: FormatGridRow[];
  onStyle: (style: string) => void;
  onPick: (name: string) => void;
};

/**
 * The Format menu's body, on the phone bar and the desktop bar alike: one row
 * of text styles, then rows of commands as icon buttons. Every button keeps
 * the editor's focus and selection, so a pick applies to what was selected.
 * The surrounding menu owns placement, dismissal and what a pick closes.
 */
export function FormatGrid({ format, editable, styles, rows, onStyle, onPick }: FormatGridProps) {
  const keep = (event: import("react").PointerEvent) => event.preventDefault();
  const current = format?.style ?? "p";
  return (
    <>
      <div className="format-row" role="group" aria-label="Text style">
        {styles.map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="menuitemradio"
            className={current === value ? "is-active" : undefined}
            aria-label={styleName(value, label)}
            aria-checked={current === value}
            disabled={!styleEnabled(format, editable)}
            onPointerDown={keep}
            onClick={() => onStyle(value)}
          >
            {STYLE_LABELS[value] ?? label}
          </button>
        ))}
      </div>
      {rows.map((row) => (
        <div key={row.label} className="format-row" role="group" aria-label={row.label}>
          {row.commands.map(([name, label, Icon]) => {
            const toggle = toggles(name);
            return (
              <button
                key={name}
                type="button"
                role={toggle ? "menuitemcheckbox" : "menuitem"}
                data-name={name}
                className={toggle && format?.[name] ? "is-active" : undefined}
                aria-label={label}
                title={label}
                aria-checked={toggle ? !!format?.[name] : undefined}
                aria-haspopup={name === "colors" ? "menu" : undefined}
                disabled={!commandEnabled(name, format, editable)}
                onPointerDown={keep}
                onClick={() => onPick(name)}
              >
                <Icon size={20} aria-hidden="true" />
              </button>
            );
          })}
        </div>
      ))}
    </>
  );
}
