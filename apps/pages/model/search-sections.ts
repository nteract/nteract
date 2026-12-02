// A Page's search sections: its body text cut at headings, as rows a search
// index stores. This is a pure projection of a loaded Page document; it does
// no I/O, and nothing it returns is normative. The Page host pushes the rows
// to its readers' indexes (worker/search-push.ts).
//
// A section runs from one top-level heading to the next one of any level.
// Content before the first heading is the lead section, with a null anchor
// and heading. Each row names its heading the way read_page does: `anchor`
// is model/heading-anchors.ts's anchor and `node_id` the heading's
// node id, taken from the same reader read_page's outline uses
// (readNodeEntries in model/read-content.ts). The lead names its first
// node's id. An agent can pass either one straight to read_page.
//
// `text` is what a reader sees, one node per line: paragraph, heading, list
// item, table cell and code block text, image alt text, a dataframe's title
// and link text. A heading's own text is in `heading`, not `text`. Link
// hrefs are left out: a reader doesn't see them, a URL splits into tokens
// such as `https` and `com` that match nearly every Page, and a snippet
// would show text that isn't on the Page. An autolink's stored text is its
// URL, so that URL is indexed as the visible text it is. A view's title lives
// in the view's own document, so a view adds nothing.
//
// The work is bounded like the card's (model/page-card.ts): a row holds at
// most SEARCH_ROW_MAX_BYTES of text, and a longer section continues in rows
// with the same anchor, heading and node id and a rising `part`. A Page
// gives at most SEARCH_MAX_ROWS rows and SEARCH_PAGE_MAX_BYTES of text,
// counting each row's heading, its serialized `heading_path` and its text,
// as worker/user-search-index.ts counts a stored Page.
// When a budget stops the projection, `truncated` is true and the blocks
// after it are not read.
//
// Each row's `hash` covers SEARCH_BUILDER_VERSION and the row's content but
// not its ordinal, so an index can keep a section that only moved.
import { readNodeEntries } from "./read-content.ts";
import { readChildren, readKind } from "./native-read.ts";
import { DATAFRAME_TITLE_MAX } from "../shared/dataset-assets.ts";

export type ReadableNode = {
  isText?: boolean;
  param?: unknown;
  content?: readonly unknown[];
  type?: { spec?: { inlineContent?: boolean } };
};
export type ReadNodeEntry = {
  nodeId: string | null;
  node: ReadableNode;
  heading?: string;
  anchor?: string;
  headingPath: string[];
};
export type SearchRowFields = {
  anchor: string | null;
  heading: string | null;
  heading_path: string[];
  node_id: string | null;
};
export type OpenSearchRow = SearchRowFields & { part: number; text: string; bytes: number };
export type UnhashedSearchSection = SearchRowFields & {
  ordinal: number;
  part: number;
  text: string;
};
export type SearchSection = UnhashedSearchSection & { hash: string };

/**
 * The builder's own version, hashed into every row's `hash`. Bump it when
 * this module projects the same document differently (what counts as text,
 * the budgets, where a row splits), so each Page's next write replaces every
 * row.
 */
export const SEARCH_BUILDER_VERSION = 1;
/** The most UTF-8 bytes of `text` one row holds. */
export const SEARCH_ROW_MAX_BYTES = 8 * 1024;
/** The most rows one Page gives, continuation rows included. */
export const SEARCH_MAX_ROWS = 128;
/** The most UTF-8 bytes of text, headings included, one Page gives. */
export const SEARCH_PAGE_MAX_BYTES = 256 * 1024;
/** The longest heading a row keeps, in UTF-8 bytes. */
export const SEARCH_HEADING_MAX_BYTES = 1024;
/** The longest entry a row's `heading_path` keeps, in UTF-8 bytes. Every row
 * under a heading repeats it, so it is bounded tighter than the heading. */
export const SEARCH_PATH_HEADING_MAX_BYTES = 256;

const encoder = new TextEncoder();

const utf8 = (text: string) => encoder.encode(text).length;

/**
 * The longest prefix of `text` within `max` UTF-8 bytes, cut on a code
 * point, and the rest. The cut moves back to the last whitespace, which
 * starts the rest, when that keeps at least half the room.
 */
export function splitBytes(text: string, max: number): [string, string] {
  if (text.length <= max / 3 || utf8(text) <= max) return [text, ""];
  const room = new Uint8Array(Math.max(0, max));
  const { read } = encoder.encodeInto(text, room);
  let cut = read;
  const space = text.slice(0, read).search(/\s\S*$/u);
  if (space > read / 2) cut = space;
  return [text.slice(0, cut), text.slice(cut)];
}

/**
 * A node's visible text, children on their own lines (see the header).
 */
export function searchText(node: ReadableNode): string {
  const param = node.param as Record<string, unknown> | undefined;
  switch (readKind(node)) {
    case "inline-math":
      return String(node.param);
    case "display-math":
      if (typeof node.param === "string") return node.param;
      break;
    case "image":
      return String(param?.alt ?? "");
    case "hard-break":
      return "\n";
    case "dataframe":
      return String(param?.title ?? "").slice(0, DATAFRAME_TITLE_MAX);
    case "view":
      return "";
  }
  if (node.isText) return node.param as string;
  return readChildren(node)
    .map(searchText)
    .join(node.type?.spec?.inlineContent ? "" : "\n");
}

async function rowHash(row: UnhashedSearchSection): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(
      JSON.stringify([
        SEARCH_BUILDER_VERSION,
        row.anchor,
        row.heading,
        row.heading_path,
        row.node_id,
        row.part,
        row.text,
      ]),
    ),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * A Page document's search rows, `{ sections, truncated }`. Each section is
 * `{ ordinal, part, anchor, heading, heading_path, node_id, text, hash }`,
 * ordinals from 0 in document order. A document this build can't read gives
 * no rows and `truncated: true`.
 */
export async function pageSearchSections(
  doc: import("../types/pages.d.ts").PageDoc,
  {
    rowMaxBytes = SEARCH_ROW_MAX_BYTES,
    maxRows = SEARCH_MAX_ROWS,
    pageMaxBytes = SEARCH_PAGE_MAX_BYTES,
  }: { rowMaxBytes?: number; maxRows?: number; pageMaxBytes?: number } = {},
): Promise<{ sections: SearchSection[]; truncated: boolean }> {
  const rows: OpenSearchRow[] = [];
  let truncated = false;
  let budget = pageMaxBytes;

  let current: OpenSearchRow | null = null;

  let firstNodeId: string | null | undefined;

  const rowHeadingBytes = (fields: SearchRowFields) =>
    (fields.heading === null ? 0 : utf8(fields.heading)) +
    utf8(JSON.stringify(fields.heading_path));
  // Starts a row; false when a budget refuses it.

  const open = (fields: SearchRowFields, part: number) => {
    if (rows.length >= maxRows) return false;
    const headingBytes = rowHeadingBytes(fields);
    if (headingBytes > budget) return false;
    budget -= headingBytes;
    current = { ...fields, part, text: "", bytes: 0 };
    rows.push(current);
    return true;
  };
  // Adds one node's text to the current row, continuing in new rows.

  const append = (text: string) => {
    if (!current) return false;
    let rest = current.text ? `\n${text}` : text;
    while (rest) {
      if (!current) return false;
      const room = Math.min(rowMaxBytes - current.bytes, budget);
      const [head, tail] = splitBytes(rest, room);
      current.text += head;
      const bytes = utf8(head);
      current.bytes += bytes;
      budget -= bytes;
      if (!tail) return true;
      if (!head && room === budget) return false;
      const next = tail.replace(/^\s+/u, "");
      if (!next) return true;
      const { anchor, heading, heading_path, node_id, part } = current;
      const nextFields = { anchor, heading, heading_path, node_id };
      const nextRoom = Math.min(rowMaxBytes, budget - rowHeadingBytes(nextFields));
      if (nextRoom <= 0 || !splitBytes(next, nextRoom)[0]) return false;
      if (!open(nextFields, part + 1)) return false;
      rest = next;
    }
    return true;
  };
  try {
    for (const rawEntry of readNodeEntries(doc)) {
      const entry = rawEntry as unknown as ReadNodeEntry;
      if (firstNodeId === undefined) firstNodeId = entry.nodeId;
      if (entry.heading !== undefined) {
        const [heading] = splitBytes(entry.heading, SEARCH_HEADING_MAX_BYTES);
        const opened = open(
          {
            anchor: entry.anchor ?? null,
            heading,
            heading_path: entry.headingPath
              .slice(0, -1)
              .map((path: string) => splitBytes(path, SEARCH_PATH_HEADING_MAX_BYTES)[0]),
            node_id: entry.nodeId,
          },
          0,
        );
        if (!opened) {
          truncated = true;
          break;
        }
        continue;
      }
      const text = searchText(entry.node).trim();
      if (!text) continue;
      if (
        !current &&
        !open({ anchor: null, heading: null, heading_path: [], node_id: firstNodeId ?? null }, 0)
      ) {
        truncated = true;
        break;
      }
      if (!append(text)) {
        truncated = true;
        break;
      }
    }
  } catch {
    return { sections: [], truncated: true };
  }
  const sections = await Promise.all(
    rows.map(async ({ anchor, heading, heading_path, node_id, part, text }, ordinal) => {
      const row = { ordinal, part, anchor, heading, heading_path, node_id, text };
      return { ...row, hash: await rowHash(row) };
    }),
  );
  return { sections, truncated };
}
