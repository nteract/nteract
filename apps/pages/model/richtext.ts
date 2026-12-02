// The rich-text codec's public names in one place. Each job lives in its own
// module; import from that module when only one job is needed:
//
// - richtext-format.ts: the block format and span helpers that need no codec.
// - markdown-tokenizer.ts: markdown-it with the Pages rules.
// - markdown-scan.ts: math and HTML detection, refusal and literal escaping.
// - markdown-import.ts: Markdown to a native tree.
// - markdown-native.ts: block tokens to Wordgard nodes.
// - markdown-serializer.ts: Markdown from a Wordgard tree.
// - richtext-spans.ts: projection reads, canonical Page spans, validation.
// - richtext-page.ts: Page block writers and Markdown projection.
// - richtext-notices.ts: notices and labels for nodes Markdown can't hold.
export { safeUrl, textPath, codeTextUnmarked } from "./richtext-format.ts";
export { richSize, isBlankBlock } from "./richtext-format.ts";
export { schema } from "./wordgard-doc.ts";
export { unknownNodeNotice, quotableNodeType, dataframeLabel } from "./richtext-notices.ts";
export { MATH_SYNTAX, unsupportedMarkdown, unsupportedMarkdownError } from "./markdown-scan.ts";
export {
  parseMarkdown,
  nativeImportLoss,
  lostContent,
  parseAgentMarkdown,
  parseInlineMarkdown,
} from "./markdown-import.ts";
export { exportMarkdown } from "./markdown-serializer.ts";
export {
  richDoc,
  pageSpans,
  markdownlessNode,
  validateRich,
  validateRichSpans,
} from "./richtext-spans.ts";
export {
  blockMarkdown,
  setRichMarkdown,
  setRichImage,
  setRichNode,
  projectedBlock,
} from "./richtext-page.ts";
