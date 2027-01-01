import type { OutputHostContext } from "./types.ts";

// A small subset of the notebook embed's HostContext shape. Preference
// resolution stays with the embedding product: "system" is never a wire value.
export const OUTPUT_STYLE_VARIABLES: readonly string[] = Object.freeze([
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

export interface NormalizedHostContext {
  readonly theme: "light" | "dark";
  readonly styles: { readonly variables: Readonly<Record<string, string>> };
  readonly canSave?: boolean;
}

export function normalizeHostContext(
  context: OutputHostContext | undefined,
): NormalizedHostContext {
  if (context?.theme !== "light" && context?.theme !== "dark")
    throw Error("The host must resolve its theme to light or dark.");
  if (context.canSave !== undefined && typeof context.canSave !== "boolean")
    throw Error("Invalid canSave host context flag.");
  const variables = Object.fromEntries(
    OUTPUT_STYLE_VARIABLES.flatMap((name) => {
      const value = context.styles?.variables?.[name];
      if (value === undefined || value === "") return [];
      if (typeof value !== "string" || value.length > 512)
        throw Error(`Invalid style token ${name}.`);
      return [[name, value] as const];
    }),
  );
  return Object.freeze({
    theme: context.theme,
    styles: Object.freeze({ variables: Object.freeze(variables) }),
    ...(context.canSave !== undefined && { canSave: context.canSave }),
  });
}

/** Read only public design tokens, never copy the host's whole stylesheet. */
export function readHostContext(
  element: HTMLElement,
  theme: "light" | "dark",
): NormalizedHostContext {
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

export function applyHostContext(
  document: Document,
  input: OutputHostContext,
): NormalizedHostContext {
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
