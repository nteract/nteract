import { tokenizer } from "./markdown-tokenizer.ts";
import { normalizeSource } from "./markdown-scan.ts";

export type MarkdownToken = {
  type: string;
  level: number;
  content: string;
  attrGet(name: string): string | null;
};
export type RenumberedList = { start: number; first_item: string };
export type ListStartWarning = {
  code: "list_numbers_reset";
  lists: RenumberedList[];
  lists_truncated?: true;
  suggested_action: string;
};

/** At most this many renumbered lists are named in one warning. */
const MAX_LISTS = 32;
/** A list is named by the start of its first item's text, cut to this length. */
const MAX_PREVIEW = 80;
// A marker that could open an ordered list starting at a number other than 1:
// up to nine digits that aren't a lone 1, then `.` or `)`, then whitespace or
// a line end. It may follow anything but a digit, since a marker can sit after
// a bullet or a blockquote's `>` on the same line. Only Markdown with one is
// tokenized again; prose such as "In 2026. The year." passes this and the
// tokenizer then finds no list.
const maybeRenumbered = /(?:^|\D)(?:\d{2,9}|[02-9])[.)](?:[ \t]|$)/m;

/**
 * The text of the first inline run inside the list opened at `open`'s first
 * item, or "" when that item holds none (a code block, an empty item). The
 * scan ends at the item's own close, so it never reads past the item.
 */
function firstItemText(tokens: readonly MarkdownToken[], open: number): string {
  const itemLevel = tokens[open].level + 1;
  for (let at = open + 1; at < tokens.length; at++) {
    const token = tokens[at];
    if (token.type === "inline") return token.content;
    if (token.type === "list_item_close" && token.level === itemLevel) return "";
  }
  return "";
}

/**
 * Pages stores ordered lists without a start number, so an imported list that
 * started at 3 reads back starting at 1. The content is kept; only the
 * numbers change. This advisory names each such list so the writer can
 * relabel text that depends on the numbers. Returns null when every ordered
 * list starts at 1. It never refuses or changes the write.
 */
export function listStartWarning(markdown: unknown): ListStartWarning | null {
  if (typeof markdown !== "string" || !maybeRenumbered.test(markdown)) return null;

  let tokens: MarkdownToken[];
  try {
    tokens = tokenizer.parse(normalizeSource(markdown), {});
  } catch {
    // An advisory never rejects a write the import itself accepted.
    return null;
  }

  const lists: RenumberedList[] = [];
  let truncated = false;
  for (const [index, token] of tokens.entries()) {
    if (token.type !== "ordered_list_open") continue;
    const start = Number(token.attrGet("start") ?? 1);
    if (start === 1) continue;
    if (lists.length === MAX_LISTS) {
      truncated = true;
      break;
    }
    const text = firstItemText(tokens, index).split("\n")[0];
    lists.push({
      start,
      first_item: text.length > MAX_PREVIEW ? `${text.slice(0, MAX_PREVIEW)}…` : text,
    });
  }
  if (!lists.length) return null;
  return {
    code: "list_numbers_reset",
    lists,
    ...(truncated && { lists_truncated: true as const }),
    suggested_action:
      "Pages numbers every ordered list from 1, so these lists now read 1, 2, 3. The items are unchanged. If your text refers to the old numbers, relabel the items or the references.",
  };
}
