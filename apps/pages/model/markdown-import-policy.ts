// Shared token scanning and preservation checks, independent of tree representation.
import { markerType } from "./node-registry.ts";
import { imageAlt, tokenizer } from "./markdown-tokenizer.ts";
import {
  normalizeSource,
  firstUnsupported,
  unsupportedMarkdownError,
  locate,
} from "./markdown-scan.ts";

export type MarkdownToken = {
  type: string;
  content: string;
  children: MarkdownToken[] | null;
  attrGet(name: string): string | null;
};
export type LostContent =
  | { kind: "text"; value?: undefined }
  | { kind: "link" | "image"; value: string | null };

export function agentTokens(
  source: string,
  options: Pick<
    import("./markdown-tokenizer.ts").PagesTokenizerEnv,
    "commentBody" | "defineFootnote"
  > = {},
): { text: string; tokens: MarkdownToken[] } {
  const text = normalizeSource(source),
    env = { ...options };
  const tokens = tokenizer.parse(text, env);
  const found = firstUnsupported(text, tokens, env);
  if (found) throw unsupportedMarkdownError(found);
  return { text, tokens };
}

export function refuseLoss(text: string, lost: { value?: string | null }): never {
  const at = lost.value ? Math.max(0, text.indexOf(lost.value)) : 0;
  throw unsupportedMarkdownError(
    locate(text, { construct: "unrepresentable", start: at, end: at + 40 }),
  );
}
/**
 * Compare native text, link destinations and each image occurrence with the
 * tokens. A link with no visible text cannot carry its destination.
 */
export function lostSpansContent(
  tokens: readonly MarkdownToken[],
  spans: readonly import("@automerge/automerge/slim").Span[],
): LostContent | null {
  const carried: {
    text: string[];
    links: Set<string | null>;
    images: string[];
    bareLink: string | null;
  } = { text: [], links: new Set(), images: [], bareLink: null };

  const walk = (list: readonly MarkdownToken[]) => {
    let open: { href: string | null; text: boolean } | null = null;
    for (const token of list) {
      if (token.type === "inline") walk(token.children ?? []);
      else if (
        ["text", "code_inline", "fence", "code_block", "pages_display_math"].includes(token.type)
      ) {
        carried.text.push(token.content);
        if (open && /[^\n]/.test(token.content)) open.text = true;
      } else if (token.type === "link_open") {
        open = { href: token.attrGet("href"), text: false };
        carried.links.add(open.href);
      } else if (token.type === "link_close" && open) {
        if (!open.text) carried.bareLink ??= open.href;
        open = null;
      } else if (token.type === "image")
        carried.images.push(JSON.stringify([token.attrGet("src"), imageAlt(token.children) ?? ""]));
    }
  };
  walk(tokens);
  if (carried.bareLink !== null) return { kind: "link", value: carried.bareLink };

  const produced: { text: string[]; links: Set<string | null>; images: string[] } = {
    text: [],
    links: new Set(),
    images: [],
  };
  for (const span of spans) {
    if (span.type === "text") {
      produced.text.push(span.value);
      if (span.marks?.link) produced.links.add(JSON.parse(String(span.marks.link)).href);
    } else if (markerType(span.value) === "image") {
      const attrs = (span.value.attrs ?? {}) as Record<string, unknown>;
      produced.images.push(JSON.stringify([String(attrs.src), String(attrs.alt ?? "")]));
    }
  }

  const squash = (parts: readonly string[]) => parts.join("").replace(/\s+/g, "");
  if (squash(carried.text) !== squash(produced.text)) return { kind: "text" };
  for (const href of carried.links)
    if (!produced.links.has(href)) return { kind: "link", value: href };

  const remaining: Map<string, number> = new Map();
  for (const image of produced.images) remaining.set(image, (remaining.get(image) ?? 0) + 1);
  for (const image of carried.images) {
    const left = remaining.get(image) ?? 0;
    if (!left) return { kind: "image", value: JSON.parse(image)[0] };
    remaining.set(image, left - 1);
  }
  return null;
}
