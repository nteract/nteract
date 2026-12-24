export type MobileCommentScope = "selection" | "paragraph" | "none";

/**
 * What a bar's Comment button comments on: the phone bar's, and the desktop
 * pinned bar's. It's an action, never a toggle: the open-comments list stays
 * in the header.
 *
 * - `selection`: the selected passage.
 * - `paragraph`: nothing is selected, so the paragraph holding the caret.
 * - `none`: the caret's paragraph has no text. The phone bar asks for a
 *   selection; the desktop bar's Comment is off.
 */
export function mobileCommentScope({
  selected,
  paragraphText,
}: {
  selected: boolean;
  paragraphText?: string | null;
}): MobileCommentScope {
  if (selected) return "selection";
  // U+FFFC stands in for inline objects such as images; they carry no text.
  return paragraphText?.replaceAll("\ufffc", "").trim() ? "paragraph" : "none";
}

export const MOBILE_COMMENT_LABELS: Record<MobileCommentScope, string> = {
  selection: "Comment on selection",
  paragraph: "Comment on paragraph",
  none: "Comment",
};

export const MOBILE_COMMENT_HINT = "Select some text to comment on.";
