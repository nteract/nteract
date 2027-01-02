import { COMPONENTS } from "./component-catalog.ts";
import {
  tokenizer,
  type NormalizedComponentFormatting,
  type PagesTokenizerEnv,
} from "./markdown-tokenizer.ts";
import { normalizeSource } from "./markdown-scan.ts";

export type ComponentFormattingWarning = {
  code: "component_formatting_normalized";
  components: NormalizedComponentFormatting[];
  components_truncated?: true;
  suggested_action: string;
};

/** At most this many normalized components are named in one warning. */
const MAX_COMPONENTS = 32;
/** Each component markup preview is cut to this length. */
const MAX_PREVIEW = 80;
const maybeComponent = new RegExp(`<(?:${Object.keys(COMPONENTS).join("|")})\\b`);

/**
 * Pages stores inline components as flat embeds rather than marked text runs.
 * Bold around `Stat`/`Text` maps losslessly to `weight="bold"`, and text-color
 * spans around `Stat`/`Text`/`Sparkline` map to semantic `color`. Any outer
 * formatting that cannot be represented on the component (italic, strikethrough,
 * highlight, light variants of chromatic text colors, or bold/color on
 * components without those attributes) is dropped while saving the component. This advisory names each
 * component whose outer formatting was dropped so the caller can adjust attrs
 * directly. It never refuses or changes the write.
 */
export function componentFormattingWarning(markdown: unknown): ComponentFormattingWarning | null {
  if (typeof markdown !== "string" || !maybeComponent.test(markdown)) return null;

  const env: PagesTokenizerEnv = {
    // Match `richtext-page.ts`, which consumes footnote definitions during import.
    defineFootnote: () => {},
    pagesNormalizedComponents: [],
  };
  try {
    tokenizer.parse(normalizeSource(markdown), env);
  } catch {
    // An advisory never rejects a write the import itself accepted.
    return null;
  }

  const found = env.pagesNormalizedComponents ?? [];
  if (!found.length) return null;

  const truncated = found.length > MAX_COMPONENTS;
  const components = found.slice(0, MAX_COMPONENTS).map((entry) => {
    let markup = entry.markup;
    if (markup.length > MAX_PREVIEW) {
      markup = markup.slice(0, MAX_PREVIEW);
      if (/[\ud800-\udbff]$/.test(markup)) markup = markup.slice(0, -1);
      markup = `${markup}…`;
    }
    return { ...entry, markup };
  });

  return {
    code: "component_formatting_normalized",
    components,
    ...(truncated && { components_truncated: true as const }),
    suggested_action:
      'Inline components were saved and unsupported outer formatting was dropped. Set weight="bold" on Stat/Text and color on Stat/Text/Sparkline directly instead of wrapping components in italic, strikethrough, highlight, or unsupported marks.',
  };
}
