// @ts-check
// A small subset of the notebook embed's HostContext shape. Preference
// resolution stays with the embedding product: "system" is never a wire value.
export const OUTPUT_STYLE_VARIABLES = Object.freeze([
  "--background",
  "--foreground",
  "--card",
  "--card-foreground",
  "--popover",
  "--popover-foreground",
  "--primary",
  "--primary-foreground",
  "--secondary",
  "--secondary-foreground",
  "--muted",
  "--muted-foreground",
  "--accent",
  "--accent-foreground",
  "--destructive",
  "--destructive-foreground",
  "--border",
  "--input",
  "--ring",
  "--radius",
  "--output-ui-font",
  "--output-mono-font",
  "--output-document-font",
]);

/** @param {import("./index.js").OutputHostContext | undefined} context */
export function normalizeHostContext(context) {
  if (context?.theme !== "light" && context?.theme !== "dark")
    throw Error("The host must resolve its theme to light or dark.");
  const variables = Object.fromEntries(
    OUTPUT_STYLE_VARIABLES.flatMap((name) => {
      const value = context.styles?.variables?.[name];
      if (value === undefined || value === "") return [];
      if (typeof value !== "string" || value.length > 512)
        throw Error(`Invalid style token ${name}.`);
      return [[name, value]];
    }),
  );
  return Object.freeze({
    theme: context.theme,
    styles: Object.freeze({ variables: Object.freeze(variables) }),
  });
}

/** Read only public design tokens, never copy the host's whole stylesheet.
 * @param {HTMLElement} element
 * @param {"light" | "dark"} theme */
export function readHostContext(element, theme) {
  const window = element.ownerDocument.defaultView;
  if (!window) throw Error("The element must belong to a browser document.");
  const style = window.getComputedStyle(element);
  return normalizeHostContext({
    theme,
    styles: {
      variables: Object.fromEntries(
        OUTPUT_STYLE_VARIABLES.map((name) => [name, style.getPropertyValue(name).trim()]),
      ),
    },
  });
}

/** @param {Document} document
 * @param {import("./index.js").OutputHostContext} input */
export function applyHostContext(document, input) {
  const context = normalizeHostContext(input);
  const root = document.documentElement;
  root.dataset.theme = context.theme;
  root.classList.toggle("dark", context.theme === "dark");
  root.classList.toggle("light", context.theme === "light");
  root.style.colorScheme = context.theme;
  for (const name of OUTPUT_STYLE_VARIABLES) {
    const value = context.styles.variables[name];
    if (value) root.style.setProperty(name, value);
    else root.style.removeProperty(name);
  }
  return context;
}
