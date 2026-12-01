// @ts-check
/**
 * The text rules of Pages search: the query parser, the result and snippet
 * limits, the bm25 weights and the text cleaning a write applies.
 * worker/user-search-index.mjs, the index in a Catalog object's SQLite,
 * imports it. Pure; imports nothing.
 */

/** The longest query, in UTF-16 code units, as list_pages allows. */
export const SEARCH_QUERY_MAX_LENGTH = 200;
/** The most terms and phrases a query keeps. */
export const SEARCH_QUERY_MAX_TERMS = 16;
/** The most Pages one search returns, and the default. */
export const SEARCH_MAX_LIMIT = 50;
export const SEARCH_DEFAULT_LIMIT = 20;
/** How a search orders its results: by rank, or by newest content. */
export const SEARCH_SORTS = Object.freeze(["relevance", "recent"]);
/** The most matching sections each Page carries. */
export const SEARCH_SECTIONS_PER_PAGE = 3;
/** bm25 column weights, heading then body. A title row's score is then
 * multiplied by SEARCH_TITLE_BOOST. */
export const SEARCH_WEIGHTS = Object.freeze({ heading: 8, body: 1 });
export const SEARCH_TITLE_BOOST = 2;
/** The marks around each match in a snippet. They are control characters,
 * never HTML, and a write strips them from stored text, so a caller can
 * escape the snippet and then turn these into its own marks. */
export const SNIPPET_OPEN = "\u0002";
export const SNIPPET_CLOSE = "\u0003";
export const SNIPPET_ELLIPSIS = "…";
/** The most tokens a snippet spans. */
export const SNIPPET_TOKENS = 16;

export class SearchError extends Error {
  /**
   * @param {string} message
   * @param {string} [code]
   */
  constructor(message, code = "invalid_search") {
    super(message);
    this.code = code;
  }
}

/** `text` as stored for search: control characters, the snippet marks
 * among them, read as spaces; tabs and newlines stay.
 * @param {unknown} text
 * @returns {string}
 */
export const cleanText = (text) =>
  String(text ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, " ");

/**
 * A snippet as `{ text, marks }`: `text` is `snippet` without its
 * SNIPPET_OPEN and SNIPPET_CLOSE marks, and `marks` lists, in order, the
 * `[start, end]` UTF-16 ranges of `text` each pair enclosed. An open mark
 * inside an open pair, a close mark with no open one, an empty pair and a
 * pair left open at the end add no range. A null snippet is empty text.
 * @param {unknown} snippet
 * @returns {{ text: string; marks: Array<[number, number]> }}
 */
export function snippetMarks(snippet) {
  let text = "";
  /** @type {Array<[number, number]>} */
  const marks = [];
  /** @type {number | null} */
  let open = null;
  for (const char of String(snippet ?? "")) {
    if (char === SNIPPET_OPEN) open ??= text.length;
    else if (char === SNIPPET_CLOSE) {
      if (open !== null && text.length > open) marks.push([open, text.length]);
      open = null;
    } else text += char;
  }
  return { text, marks };
}

/** @param {string} text */
const quote = (text) => `"${text.replaceAll('"', '""')}"`;
/** @param {string} text */
const searchable = (text) => /[\p{L}\p{N}]/u.test(text);

/**
 * A user's query as a safe FTS5 expression, or null when it holds nothing
 * to search for. Every term is an FTS5 string, so operators (`AND`, `OR`,
 * `NOT`, `NEAR`), `*`, `:`, `^`, `+`, `-` and parentheses in the text are
 * plain characters the tokenizer drops or reads as words.
 *
 * - A `"quoted phrase"` stays a phrase. An unmatched quote reads as a space.
 * - Every other run of non-space characters is one term.
 * - The last term, when it ends the query and has at least two letters or
 *   digits, matches as a prefix.
 * - Terms with no letter or digit are dropped; at most
 *   SEARCH_QUERY_MAX_TERMS are kept. All terms must match.
 * @param {unknown} query
 * @returns {string | null}
 */
export function ftsQuery(query) {
  if (typeof query !== "string") throw new SearchError("query must be a string");
  if (query.length > SEARCH_QUERY_MAX_LENGTH)
    throw new SearchError(`query must be at most ${SEARCH_QUERY_MAX_LENGTH} characters`);
  /** @type {Array<{ value: string; word: boolean; end: number }>} */
  const terms = [];
  const text = cleanText(query).normalize("NFC");
  const pattern = /"([^"]*)"|([^\s"]+)/gu;
  let match;
  let lastEnd = 0;
  while ((match = pattern.exec(text))) {
    const [whole, phrase, word] = match;
    lastEnd = match.index + whole.length;
    const value = phrase ?? word;
    if (!searchable(value)) continue;
    terms.push({
      value: value.trim().replace(/\s+/gu, " "),
      word: word !== undefined,
      end: lastEnd,
    });
  }
  const kept = terms.slice(0, SEARCH_QUERY_MAX_TERMS);
  if (!kept.length) return null;
  const last = kept[kept.length - 1];
  const tail = text.slice(last.end);
  const prefix =
    last.word &&
    kept.length === terms.length &&
    tail.trim() === "" &&
    !/\s$/u.test(text) &&
    (last.value.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 2;
  return kept
    .map((term, index) =>
      index === kept.length - 1 && prefix ? `${quote(term.value)}*` : quote(term.value),
    )
    .join(" ");
}
