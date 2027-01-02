// Native Callout block container: a Wordgard Plot holding editable Automerge
// blocks (paragraphs, headings, lists, code, tables, inline components, icons,
// comments) with semantic tone and optional Lucide icon marks.
import { Mark, Node, Plot, parse } from "wordgard/doc";
import {
  normalizeCalloutIcon,
  normalizeCalloutTone,
  type CalloutAttrs,
  type CalloutTone,
} from "./callout-catalog.ts";

export * from "./callout-catalog.ts";

/** Native editable Callout block container in Wordgard. */
export const Callout = Plot.define("PagesCallout", {
  group: Node.Group.Content,
  blockContent: Node.Group.Content,
  defining: true,
  shape: {
    element: "div",
    selector: 'div[data-pages-callout="true"]',
    attributes: { "data-pages-callout": "true" },
  },
});

/** Semantic tone mark on a `Callout` container (`info`, `success`, `warning`, `destructive`, `accent`). */
export const CalloutToneMark = Mark.Type.define<CalloutTone>("PagesCalloutTone", {
  target: Callout,
  keepOnSplit: true,
  validate(value) {
    if (!normalizeCalloutTone(value) || value === "neutral")
      throw Error("Invalid Pages callout tone");
  },
  shape: { attribute: "data-callout-tone", value: (value) => value },
  parseRules: [
    {
      attribute: "data-callout-tone",
      readAttribute(value) {
        const tone = normalizeCalloutTone(value);
        return tone && tone !== "neutral" ? tone : parse.Reject;
      },
    },
  ],
});

/** Optional icon override mark on a `Callout` container (curated Lucide name or `"none"`). */
export const CalloutIconMark = Mark.Type.define<string>("PagesCalloutIcon", {
  target: Callout,
  keepOnSplit: true,
  validate(value) {
    if (!normalizeCalloutIcon(value)) throw Error("Invalid Pages callout icon");
  },
  shape: { attribute: "data-callout-icon", value: (value) => value },
  parseRules: [
    {
      attribute: "data-callout-icon",
      readAttribute(value) {
        return normalizeCalloutIcon(value) ?? parse.Reject;
      },
    },
  ],
});

/** Build a `Callout` Plot tag carrying canonical tone and icon marks. */
export function calloutTag(attrs: CalloutAttrs = {}) {
  const marks: Mark[] = [];
  if (attrs.tone && attrs.tone !== "neutral") marks.push(CalloutToneMark.of(attrs.tone));
  if (attrs.icon) marks.push(CalloutIconMark.of(attrs.icon));
  return marks.length ? Callout.withMarks(marks) : Callout;
}

/** Read canonical `CalloutAttrs` from a Wordgard `Callout` Plot node. */
export function calloutAttrsOf(node: Node): CalloutAttrs {
  if (!node.isPlot || node.type !== Callout.type) return {};
  const tone = CalloutToneMark.isInSet(node.tag.marks)?.value;
  const icon = CalloutIconMark.isInSet(node.tag.marks)?.value;
  return {
    ...(tone && tone !== "neutral" ? { tone } : {}),
    ...(icon ? { icon } : {}),
  };
}
