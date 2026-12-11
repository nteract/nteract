import { Elt, Leaf, Mark, parse } from "wordgard/doc";
import { ListItem } from "wordgard/types";
import { normalizeIconColor, normalizeIconName, type IconColor } from "./icon-catalog.ts";

export type IconAttrs = {
  name: string;
  color?: IconColor;
};

/**
 * Validate and normalize an icon's attributes (`{ name, color? }`) from stored
 * Automerge markers or agent inputs. Rejects unknown keys, unknown icon names,
 * and unknown semantic colors.
 */
export function validIconAttrs(raw: unknown): IconAttrs | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const keys = Object.keys(record);
  if (!keys.length || keys.some((key) => key !== "name" && key !== "color")) return null;
  const name = normalizeIconName(record.name);
  if (!name) return null;
  if (record.color === undefined || record.color === null) return { name };
  const color = normalizeIconColor(record.color);
  if (!color) return null;
  return { name, color };
}

/** Encode normalized icon attributes into a compact canonical string (`name` or `name:color`). */
export function formatIconParam(attrs: IconAttrs): string {
  return attrs.color ? `${attrs.name}:${attrs.color}` : attrs.name;
}

/** Decode a canonical Wordgard icon param string (`name` or `name:color`), or null if invalid. */
export function parseIconParam(param: unknown): IconAttrs | null {
  if (typeof param !== "string") return null;
  const colon = param.indexOf(":");
  if (colon === -1) {
    const name = normalizeIconName(param);
    return name ? { name } : null;
  }
  const name = normalizeIconName(param.slice(0, colon));
  const color = normalizeIconColor(param.slice(colon + 1));
  if (!name || !color) return null;
  return { name, color };
}

/** Markdown projection for an inline or list-marker icon: `<Icon name="…" />` or `<Icon name="…" color="…" />`. */
export function iconMarkdown(attrs: IconAttrs): string {
  return attrs.color
    ? `<Icon name="${attrs.name}" color="${attrs.color}" />`
    : `<Icon name="${attrs.name}" />`;
}

/** Matches any self-closing `<Icon ... />` JSX tag at the start of a string. */
export const ICON_TAG = /^<Icon(?=[ \t\r\n/])[^>\r\n]*\/>/;

const ICON_ATTR = /^[ \t\r\n]+([a-zA-Z_][a-zA-Z0-9_-]*)=("([^"\r\n]*)"|'([^'\r\n]*)')/;

/**
 * Parse a self-closing `<Icon name="..." color="..." />` tag into validated
 * `IconAttrs`, or `null` if any attribute is unknown, duplicated, missing, or
 * carries an unknown icon name or semantic color.
 */
export function parseIconTag(tag: string): IconAttrs | null {
  if (!tag.startsWith("<Icon") || !tag.endsWith("/>")) return null;
  let rest = tag.slice(5, -2);
  let name: string | undefined;
  let color: string | undefined;
  while (rest.length > 0) {
    if (/^[ \t\r\n]+$/.test(rest)) break;
    const match = ICON_ATTR.exec(rest);
    if (!match) return null;
    const attr = match[1];
    const value = match[3] ?? match[4] ?? "";
    if (attr === "name") {
      if (name !== undefined) return null;
      name = value;
    } else if (attr === "color") {
      if (color !== undefined) return null;
      color = value;
    } else {
      return null;
    }
    rest = rest.slice(match[0].length);
  }
  return validIconAttrs(color !== undefined ? { name, color } : { name });
}

/** Inline Lucide icon leaf (`<Icon name="…" />` / `<Icon name="…" color="…" />`). */
export const InlineIcon = Leaf.Type.define<string>("PagesInlineIcon", {
  inline: true,
  selectable: true,
  validate(param) {
    if (!parseIconParam(param)) throw Error("Expected a valid Lucide icon");
  },
  parseRules: [
    {
      selector: "span[data-pages-icon]",
      readElement(dom) {
        const name = dom.getAttribute("data-pages-icon");
        const color = dom.getAttribute("data-pages-icon-color");
        const parsed = validIconAttrs(color ? { name, color } : { name });
        return parsed ? formatIconParam(parsed) : parse.Reject;
      },
    },
  ],
  shape: {
    structure: (param) => {
      const parsed = parseIconParam(param);
      return Elt.mk("span", {
        class: "pages-icon",
        "data-pages-icon": parsed?.name ?? "",
        ...(parsed?.color ? { "data-pages-icon-color": parsed.color } : {}),
        role: "img",
        "aria-label": parsed?.name ?? "icon",
      });
    },
  },
});

/**
 * Optional Lucide icon marker on an unordered `ListItem`, replacing the default
 * bullet in the gutter. Param is canonical `name` or `name:color`.
 */
export const ListItemIcon = Mark.Type.define<string>("PagesListItemIcon", {
  target: ListItem,
  keepOnSplit: false,
  validate(param) {
    if (!parseIconParam(param)) throw Error("Invalid list item icon");
  },
  shape: { attribute: "data-list-icon", value: (param) => param },
  parseRules: [
    {
      attribute: "data-list-icon",
      readAttribute: (value) => {
        const parsed = parseIconParam(value);
        return parsed ? formatIconParam(parsed) : parse.Reject;
      },
    },
  ],
});
