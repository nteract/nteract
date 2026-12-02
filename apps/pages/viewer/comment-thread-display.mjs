// @ts-check
// Display-only readings of a comment thread for the comments UI: a title, who
// wrote each message, when, and where the thread points in the Page. Nothing
// here writes to a document; stored Markdown stays exactly as written.
import * as A from "@automerge/automerge/slim";
import { isAgentAuthor } from "../model/comment-actor.mjs";
import { orderedBlockIds } from "../model/order.mjs";
import { markerParents } from "../model/richtext-format.mjs";
import { presenceColor } from "./presence-color.mjs";

/**
 * @typedef {{
 *   principal?: string;
 *   displayName?: string;
 *   driver?: string;
 *   agent?: { name?: unknown; model?: unknown } | null;
 * } | null | undefined} CommentAuthor
 * @typedef {{
 *   agent: boolean;
 *   name: string;
 *   person: string;
 *   onBehalfOf: string | null;
 *   via: string | null;
 *   model: string | null;
 *   label: string;
 *   initials: string;
 *   personInitials: string;
 *   color: string;
 *   foreground: string;
 *   key: string;
 * }} CommentAttribution
 * @typedef {{ level: number; offset: number; text?: string }} HeadingOutline
 * @typedef {{ kind: string; headings: HeadingOutline[] }} BlockOutline
 * @typedef {{
 *   index: number;
 *   before: HeadingOutline[];
 *   changes: { offset: number; path: HeadingOutline[] }[];
 *   kind: string;
 * }} BlockOutlineEntry
 * @typedef {{ blocks: Map<string, BlockOutlineEntry>; length: number }} DocOutline
 * @typedef {{
 *   blockId: string;
 *   offsetUtf16: number;
 * }} SelectionPoint
 * @typedef {{
 *   status: string;
 *   text?: string;
 *   start?: SelectionPoint;
 *   end?: SelectionPoint;
 * }} ThreadSelectionContext
 * @typedef {{
 *   kind?: string;
 *   blockId?: string;
 *   anchor?: { blockId?: string };
 * }} ThreadTargetLike
 * @typedef {{
 *   target?: ThreadTargetLike | null;
 *   selectionContext?: ThreadSelectionContext | null;
 * } | null | undefined} ThreadLike
 * @typedef {{
 *   readonly blocks?: Readonly<Record<string, { position?: unknown; richText?: unknown }>>;
 * } | null | undefined} CommentDisplayDoc
 * @typedef {(
 *   | { kind: "selection"; text: string }
 *   | { kind: "block"; label: string }
 *   | { kind: "detached"; blockSurvives: boolean }
 * )} ThreadAnchorDisplay
 * @typedef {{
 *   blockId: string | undefined;
 *   blockSurvives: boolean;
 *   order: [number, number];
 *   headings: string[];
 *   anchor: ThreadAnchorDisplay;
 * }} ThreadLocation
 */

export const TITLE_MAX = 100;

/**
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
const ellipsis = (text, max) => (text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text);

/** Markdown reduced to readable text for a title or preview.
 * @param {unknown} markdown
 * @returns {string} */
export function plainText(markdown) {
  return String(markdown ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<\/?mark[^>]*>/g, "")
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/gm, "")
    .replace(/(\*\*|__|~~|`)/g, "")
    .replace(/(^|[^\w*])[*_]([^*_\n]+)[*_](?=[^\w*]|$)/g, "$1$2")
    .replace(/\\([\\`*_{}[\]()#+\-.!$<>|~])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A thread's title from its first message. Agent updates usually open with a
 * bold lead-in ("**CI handoff:** …"); that lead-in is the title. Otherwise the
 * title is the first sentence, up to TITLE_MAX characters. `lead` says the
 * title came from a lead-in.
 * @param {unknown} markdown
 * @returns {{ title: string; lead: boolean }}
 */
export function threadTitle(markdown) {
  const source = String(markdown ?? "").trimStart();
  const lead = /^(\*\*|__)(?!\s)([^\n]+?)(?<!\s)\1/.exec(source);
  if (lead) {
    const title = plainText(lead[2]).replace(/[\s:.,;—–-]+$/u, "");
    if (title) return { title: ellipsis(title, TITLE_MAX), lead: true };
  }
  const text = plainText(source);
  if (!text) return { title: "", lead: false };
  const sentence = /^(.+?[.!?])(?=\s|$)/u.exec(text)?.[1] ?? text;
  return { title: ellipsis(sentence.replace(/\.$/, ""), TITLE_MAX), lead: false };
}

/** @param {string} name */
const firstName = (name) => name.split(/\s+/)[0] || name;

/**
 * @param {unknown} name
 * @returns {string}
 */
export function initials(name) {
  const words = String(name ?? "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return "?";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[words.length - 1][0]).toUpperCase();
}

/** A label the client asserted, as text for display, or null. Stored labels
 * are untrusted: only a non-empty string survives, and callers render it as
 * text, never as HTML or a link.
 * @param {unknown} value
 * @returns {string | null} */
const label = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);

/**
 * Who wrote a message. A person writes from the Browser; any other driver is
 * an agent acting for the principal it signed in as. The color matches that
 * participant's live caret.
 *
 * When the agent said its own name (`author.agent.name`), that name leads and
 * the driver follows as `via`, unless the two are the same name: "Kilo via
 * Kilo" says nothing twice. The model is shown as reported by the client.
 * @param {CommentAuthor} author
 * @returns {CommentAttribution}
 */
export function attribution(author) {
  const person = author?.displayName?.trim() || "Collaborator";
  const driver = author?.driver?.trim() || "";
  const agent = isAgentAuthor(author);
  const agentName = agent ? label(author?.agent?.name) : null;
  const model = agent ? label(author?.agent?.model) : null;
  const name = agentName ?? (agent ? driver : person);
  const via = agentName && agentName.toLowerCase() !== driver.toLowerCase() ? driver : null;
  const { background, foreground } = presenceColor(author?.principal, driver);
  return {
    agent,
    name,
    person,
    onBehalfOf: agent ? firstName(person) : null,
    via,
    model,
    label: agent ? `${via ? `${name} via ${via}` : name} on behalf of ${person}` : person,
    initials: initials(name),
    personInitials: initials(person),
    color: background,
    foreground,
    key: `${author?.principal ?? ""}/${driver.toLowerCase()}/${agent ? "" : person}${agentName ? `/${agentName}` : ""}`,
  };
}

/** The byline's words for an attribution: the name, "via Kilo" when a
 * named agent came through a driver of another name, and "for Kyle" when an
 * agent wrote it. Every byline (the panel's, the inbox row's, the text one)
 * takes its words from here.
 * @param {Pick<CommentAttribution, "name" | "via" | "agent" | "onBehalfOf">} who
 * @returns {{ name: string; via: string | null; onBehalf: string | null }} */
export function bylineParts(who) {
  return {
    name: who.name,
    via: who.via ? `via ${who.via}` : null,
    onBehalf: who.agent ? `for ${who.onBehalfOf}` : null,
  };
}

/** The byline as text: "Ada", "Kilo for Kyle", or "Reviewer via Kilo for
 * Kyle" when the agent gave a name.
 * @param {CommentAuthor} author
 * @returns {string} */
export function bylineText(author) {
  const { name, via, onBehalf } = bylineParts(attribution(author));
  return [name, via, onBehalf].filter(Boolean).join(" ");
}

/** The model as the byline's muted label, or null. Drawn as text; CSS
 * truncates a long one.
 * @param {Pick<CommentAttribution, "model">} who
 * @returns {string | null} */
export const modelLabel = (who) => who.model ?? null;

/** The model line for a tooltip, worded as the client's own report.
 * @param {Pick<CommentAttribution, "model">} who
 * @returns {string | null} */
export const modelNote = (who) => (who.model ? `Model reported by the client: ${who.model}` : null);

/** "now", "12m", "3h", "4d", then a short date.
 * @param {string | null | undefined} iso
 * @param {number} [now]
 * @returns {string} */
export function relativeTime(iso, now = Date.now()) {
  const time = Date.parse(iso ?? "");
  if (!Number.isFinite(time)) return "";
  const seconds = Math.max(0, (now - time) / 1000);
  if (seconds < 60) return "now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  if (seconds < 7 * 86400) return `${Math.floor(seconds / 86400)}d`;
  return new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/**
 * @param {string | null | undefined} iso
 * @returns {string}
 */
export function fullTime(iso) {
  const time = Date.parse(iso ?? "");
  if (!Number.isFinite(time)) return "";
  return new Date(time).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Messages grouped into runs by one author within `windowMs`, so a run shows
 * one avatar. Each run keeps its messages in order.
 * @template {{ author?: CommentAuthor; createdAt?: string | null }} T
 * @param {readonly T[]} messages
 * @param {number} [windowMs]
 * @returns {Array<{ key: string; author: T["author"]; messages: T[] }>}
 */
export function messageRuns(messages, windowMs = 5 * 60 * 1000) {
  /** @type {Array<{ key: string; author: T["author"]; messages: T[] }>} */
  const runs = [];
  for (const message of messages) {
    const who = attribution(message.author).key;
    const last = runs.at(-1);
    const previous = last?.messages.at(-1);
    const close =
      previous &&
      Date.parse(message.createdAt ?? "") - Date.parse(previous.createdAt ?? "") <= windowMs;
    if (last && last.key === who && close) last.messages.push(message);
    else runs.push({ key: who, author: message.author, messages: [message] });
  }
  return runs;
}

/** @type {Record<string, string>} */
const BLOCK_KINDS = {
  heading: "Section",
  paragraph: "Paragraph",
  "code-block": "Code",
  blockquote: "Quote",
  image: "Image",
  dataframe: "Dataframe",
};

/**
 * @param {string} type
 * @param {readonly string[]} parents
 * @returns {string}
 */
function kindOf(type, parents) {
  const all = [...parents, type];
  if (all.some((t) => t === "table" || t.startsWith("table"))) return "Table";
  if (all.includes("task-list") || all.includes("task-item") || all.includes("task_list"))
    return "Checklist";
  if (all.some((t) => /list|list-item|list_item/.test(t))) return "List";
  return BLOCK_KINDS[parents[0] ?? type] ?? BLOCK_KINDS[type] ?? "Block";
}

// One block's first node kind and its headings with text, as
// `{ level, offset, text }` by text offset. Kept per block object: a change
// gives new objects only along the paths it touched, so the blocks it left
// aren't read again.
/** @type {WeakMap<object, BlockOutline>} */
const blockOutlines = new WeakMap();
/**
 * @param {object} block
 * @returns {BlockOutline}
 */
function blockOutline(block) {
  let cached = blockOutlines.get(block);
  if (cached) return cached;
  let kind = "Block",
    offset = 0,
    first = true;
  /** @type {HeadingOutline | null} */
  let heading = null;
  /** @type {HeadingOutline[]} */
  const headings = [];
  const automergeBlock = /** @type {A.Doc<unknown>} */ (block);
  for (const span of A.spans(automergeBlock, ["richText"])) {
    if (span.type === "block") {
      const type = String(span.value?.type ?? "");
      const parents = markerParents(span.value);
      if (first) kind = kindOf(type, parents);
      first = false;
      const attrs = /** @type {{ level?: unknown } | undefined} */ (span.value?.attrs);
      heading = type === "heading" ? { level: Number(attrs?.level) || 1, offset } : null;
      offset += 1;
      continue;
    }
    if (span.type === "text") {
      if (first) kind = "Paragraph";
      first = false;
      const text = String(span.value ?? "");
      if (heading) {
        heading.text = (heading.text ?? "") + text;
        if (headings.at(-1) !== heading) headings.push(heading);
      }
      offset += text.length;
    }
  }
  cached = { kind, headings };
  try {
    blockOutlines.set(block, cached);
  } catch {
    // A block that can't be a WeakMap key is read uncached.
  }
  return cached;
}

// The Page in document order: each block's heading path by text offset and
// its first node's kind. Cached per document version; each block's part is
// cached per block object.
/** @type {WeakMap<object, DocOutline>} */
const outlines = new WeakMap();
/**
 * @param {NonNullable<CommentDisplayDoc> & { readonly blocks: Readonly<Record<string, object>> }} doc
 * @returns {DocOutline}
 */
function outline(doc) {
  let cached = outlines.get(doc);
  if (cached) return cached;
  /** @type {Map<string, BlockOutlineEntry>} */
  const blocks = new Map();
  /** @type {HeadingOutline[]} */
  const path = [];
  const order = orderedBlockIds(doc);
  order.forEach((blockId, index) => {
    const { kind, headings } = blockOutline(doc.blocks[blockId]);
    /** @type {BlockOutlineEntry} */
    const entry = { index, before: [...path], changes: [], kind };
    for (const heading of headings) {
      while (path.length && path[path.length - 1].level >= heading.level) path.pop();
      path.push(heading);
      entry.changes.push({ offset: heading.offset, path: [...path] });
    }
    blocks.set(blockId, entry);
  });
  cached = { blocks, length: order.length };
  outlines.set(doc, cached);
  return cached;
}

/**
 * @param {readonly HeadingOutline[]} path
 * @returns {string[]}
 */
const texts = (path) =>
  path
    .map((heading) => heading.text?.trim())
    .filter(/** @returns {value is string} */ (value) => Boolean(value));

/**
 * Where a thread points: `order` sorts threads in document order (missing
 * blocks last), `headings` is the heading path at the anchor, and `anchor`
 * is how to show it:
 * - `{ kind: "selection", text }` for an attached passage,
 * - `{ kind: "block", label }` for a whole-block comment ("Table · Parallel
 *   preparation"),
 * - `{ kind: "detached", blockSurvives }` when the passage is gone.
 * @param {CommentDisplayDoc} doc
 * @param {ThreadLike} thread
 * @returns {ThreadLocation}
 */
export function threadLocation(doc, thread) {
  /** @type {ThreadTargetLike} */
  const target = thread?.target ?? {};
  const blockId = target.kind === "selection" ? target.anchor?.blockId : target.blockId;
  const blocks = doc?.blocks ?? {};
  const blockSurvives = Boolean(blockId && Object.hasOwn(blocks, blockId));
  const map = doc?.blocks
    ? outline(/** @type {{ readonly blocks: Readonly<Record<string, object>> }} */ (doc))
    : { blocks: /** @type {Map<string, BlockOutlineEntry>} */ (new Map()), length: 0 };
  const entry = blockSurvives && blockId ? map.blocks.get(blockId) : undefined;
  const context = thread?.selectionContext;
  const offset = context?.status === "attached" ? (context.start?.offsetUtf16 ?? 0) : 0;
  let path = entry?.before ?? [];
  for (const change of entry?.changes ?? []) if (change.offset <= offset) path = change.path;
  const headings = texts(path);
  /** @type {ThreadAnchorDisplay} */
  let anchor;
  if (context?.status === "attached" && context.text)
    anchor = { kind: "selection", text: context.text };
  else if (target.kind === "block" && blockSurvives && entry) {
    const within = texts(entry.changes[0]?.path ?? entry.before ?? []);
    const near = (entry.kind === "Section" ? within : headings).at(-1);
    anchor = { kind: "block", label: near ? `${entry.kind} · ${near}` : entry.kind };
  } else anchor = { kind: "detached", blockSurvives };
  return {
    blockId,
    blockSurvives,
    order: [entry ? entry.index : map.length + 1, offset],
    headings,
    anchor,
  };
}

/** Compare two locations in document order.
 * @param {{ order: readonly [number, number] }} a
 * @param {{ order: readonly [number, number] }} b
 * @returns {number} */
export const byDocumentOrder = (a, b) => a.order[0] - b.order[0] || a.order[1] - b.order[1];

/** The text after a thread's title, for a one-line preview under it.
 * @param {unknown} markdown
 * @returns {string} */
export function threadPreview(markdown) {
  const source = String(markdown ?? "").trimStart();
  const lead = /^(\*\*|__)(?!\s)([^\n]+?)(?<!\s)\1[\s:.,;—–-]*/.exec(source);
  if (lead) return plainText(source.slice(lead[0].length));
  const text = plainText(source);
  const sentence = /^(.+?[.!?])(?=\s|$)/u.exec(text)?.[1];
  return sentence ? text.slice(sentence.length).trim() : "";
}

const BOUNDARY = /[\ufffc\n]/;

/**
 * The passage a thread points at with a little of its paragraph on either
 * side: `{ before, passage, after }`. Context stops at paragraph boundaries
 * and is cut at word breaks with an ellipsis. Block comments read the start
 * of the block as `passage`. Null when there's nothing to show.
 * @param {CommentDisplayDoc} doc
 * @param {ThreadLike} thread
 * @param {{ before?: number; after?: number }} [options]
 * @returns {{ before: string; passage: string; after: string } | null}
 */
export function passageExcerpt(doc, thread, { before = 60, after = 110 } = {}) {
  const context = thread?.selectionContext;
  /** @type {ThreadTargetLike} */
  const target = thread?.target ?? {};
  if (context?.status === "attached" && !context.start)
    return { before: "", passage: context.text ?? "", after: "" };
  if (context?.status === "attached" && context.start) {
    const block = doc?.blocks?.[context.start.blockId];
    const source = String(block?.richText ?? "");
    const from = context.start.offsetUtf16;
    const to = context.end ? context.end.offsetUtf16 : from;
    const passageText = context.text ?? "";
    if (!source || to > source.length) return { before: "", passage: passageText, after: "" };
    let head = source.slice(0, from);
    head = head.slice(Math.max(...[...head].map((c, i) => (BOUNDARY.test(c) ? i + 1 : 0)), 0));
    let tail = source.slice(to);
    const stop = tail.search(BOUNDARY);
    if (stop >= 0) tail = tail.slice(0, stop);
    /** @param {string} text */
    const clipStart = (text) => {
      if (text.length <= before) return text;
      const cut = text.slice(-before);
      const space = cut.indexOf(" ");
      return "…" + (space >= 0 ? cut.slice(space + 1) : cut);
    };
    /** @param {string} text */
    const clipEnd = (text) => {
      if (text.length <= after) return text;
      const cut = text.slice(0, after);
      const space = cut.lastIndexOf(" ");
      return (space > 0 ? cut.slice(0, space) : cut) + "…";
    };
    return {
      before: plainInline(clipStart(head)),
      passage: passageText.replaceAll("\ufffc", " "),
      after: plainInline(clipEnd(tail)),
    };
  }
  if (target.kind === "block" && target.blockId) {
    const block = doc?.blocks?.[target.blockId];
    if (!block) return null;
    const source = String(block.richText ?? "");
    const text = source.replace(/[\ufffc\n]+/g, " ").trim();
    if (!text) return null;
    return { before: "", passage: ellipsis(text, before + after), after: "" };
  }
  return null;
}

// Context around a passage is raw block text; keep it readable without
// collapsing the spacing at the passage edges.
/** @param {string} text */
const plainInline = (text) => text.replace(/[\ufffc\n]+/g, " ");

/** Distinct authors after the first message, most recent first.
 * @template {{ author?: CommentAuthor }} T
 * @param {readonly T[]} messages
 * @param {number} [limit]
 * @returns {Array<T["author"]>} */
export function replyAuthors(messages, limit = 3) {
  /** @type {Map<string, T["author"]>} */
  const seen = new Map();
  for (const message of messages.slice(1).reverse()) {
    const who = attribution(message.author);
    if (!seen.has(who.key)) seen.set(who.key, message.author);
    if (seen.size === limit) break;
  }
  return [...seen.values()];
}
