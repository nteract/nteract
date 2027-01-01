// The inline leaf for a trusted component (component-catalog.ts), and its tag
// in Markdown. The leaf's param is one canonical JSON string, so two equal
// components compare equal and a redraw is skipped.
import { Elt, Leaf, parse } from "wordgard/doc";
import {
  COMPONENTS,
  MENTION_COMPONENTS,
  componentProblem,
  validComponent,
  type PageComponent,
} from "./component-catalog.ts";

/** A component as its leaf's param. */
export const formatComponentParam = ({ name, attrs }: PageComponent): string =>
  JSON.stringify([name, attrs]);

/** A leaf's param as its component, or null when it isn't one. */
export function parseComponentParam(param: unknown): PageComponent | null {
  if (typeof param !== "string") return null;
  try {
    const [name, attrs] = JSON.parse(param) as [unknown, Record<string, unknown>];
    return validComponent({ ...attrs, name });
  } catch {
    return null;
  }
}

/** A component as its stored marker's attrs. */
export const componentAttrs = ({ name, attrs }: PageComponent): Record<string, string> => ({
  ...attrs,
  name,
});

/** Markdown for a component: one self-closing tag. */
export const componentMarkdown = ({ name, attrs }: PageComponent): string =>
  `<${[name, ...Object.entries(attrs).map(([key, value]) => `${key}="${value}"`)].join(" ")} />`;

const NAMES = Object.keys(COMPONENTS).join("|");
const MENTION_NAMES = MENTION_COMPONENTS.join("|");
/** Matches a self-closing tag of a known component at the start of a string. */
export const COMPONENT_TAG = new RegExp(`^<(?:${NAMES})(?=[ \\t\\r\\n/])[^>\\r\\n]*/>`);
/** Matches a self-closing mention component tag (`<User />` or `<Agent />`), admitted in comments. */
export const MENTION_COMPONENT_TAG = new RegExp(
  `^<(?:${MENTION_NAMES})(?=[ \\t\\r\\n/])[^>\\r\\n]*/>`,
);
/** The `<` of literal text that would otherwise read as a component's tag. */
export const COMPONENT_OPEN = new RegExp(`<(?=(?:${NAMES})(?=[ \\t\\r\\n/]))`, "g");

const TAG_NAME = /^<([A-Za-z0-9]+)/;
const TAG_ATTR = /^[ \t]+([a-z][a-z0-9_-]*)=(?:"([^"]*)"|'([^']*)')/;

/**
 * The component a COMPONENT_TAG match writes, or null for an attribute that is
 * malformed, repeated, undeclared or outside its declared values.
 */
export function parseComponentTag(tag: string): PageComponent | null {
  const name = TAG_NAME.exec(tag)?.[1];
  if (!name || !tag.endsWith("/>")) return null;
  let rest = tag.slice(name.length + 1, -2);
  const attrs: Record<string, string> = {};
  while (rest.trim()) {
    const match = TAG_ATTR.exec(rest);
    if (!match || Object.hasOwn(attrs, match[1]) || match[1] === "name") return null;
    attrs[match[1]] = match[2] ?? match[3] ?? "";
    rest = rest.slice(match[0].length);
  }
  const component = validComponent({ ...attrs, name });
  return component && !componentProblem(component) ? component : null;
}

/** The inline leaf that holds one component. */
export const InlineComponent = Leaf.Type.define<string>("PagesInlineComponent", {
  inline: true,
  selectable: true,
  validate(param) {
    if (!parseComponentParam(param)) throw Error("Expected a valid Pages component");
  },
  parseRules: [
    {
      selector: "span[data-pages-component]",
      readElement(dom) {
        const parsed = parseComponentParam(dom.getAttribute("data-pages-component"));
        return parsed ? formatComponentParam(parsed) : parse.Reject;
      },
    },
  ],
  shape: {
    structure: (param) =>
      Elt.mk("span", { class: "pages-component", "data-pages-component": String(param) }),
  },
});
