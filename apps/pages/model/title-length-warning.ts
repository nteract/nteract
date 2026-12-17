import { SUGGESTED_PAGE_TITLE } from "../shared/page-title.ts";

export type TitleLengthWarning = {
  code: "title_too_long";
  length: number;
  suggested_length: number;
  suggested_title?: string;
  suggested_action: string;
};

// Where a title gives way to its subtitle: a spaced dash, or a colon and a
// space. A hyphenated word, a time and a range are not breaks.
const BREAK = /\s+[\u2013\u2014-]\s+|:\s+/gu;
// A label before a break ("Design", "Dec 1 Checkup") doesn't name the Page.
const MIN_NAME_WORDS = 3;
const MIN_NAME_LENGTH = 16;

const lengthOf = (value: string) => [...value].length;

/** The longest part of `title` before a break that fits and still names the
 * Page, or undefined when there is none. */
function nameBeforeSubtitle(title: string): string | undefined {
  let name: string | undefined;
  for (const { index } of title.matchAll(BREAK)) {
    const head = title.slice(0, index).trim();
    const length = lengthOf(head);
    if (length > SUGGESTED_PAGE_TITLE) break;
    if (length >= MIN_NAME_LENGTH && head.split(/\s+/u).length >= MIN_NAME_WORDS) name = head;
  }
  return name;
}

/**
 * Advice for a title an agent just wrote that the Page header can't show
 * whole. The title is stored as sent. Callers pass a title only when the
 * operation wrote it, so later edits to the Page don't repeat the advice.
 */
export function titleLengthWarning(title: unknown): TitleLengthWarning | null {
  if (typeof title !== "string") return null;
  const trimmed = title.trim();
  const length = lengthOf(trimmed);
  if (length <= SUGGESTED_PAGE_TITLE) return null;
  const name = nameBeforeSubtitle(trimmed);
  return {
    code: "title_too_long",
    length,
    suggested_length: SUGGESTED_PAGE_TITLE,
    ...(name && { suggested_title: name }),
    suggested_action:
      "The title was saved. The Page header cuts long titles off. Unless the user chose this wording, consider set_title with a shorter name and put the rest in the opening paragraph.",
  };
}
