// @ts-check
import * as A from "@automerge/automerge/slim";
import { stickyCaret, stickyCaretPosition } from "../model/sticky-caret.mjs";

/**
 * @typedef {A.Doc<{ title?: string; [key: string]: unknown }>} TitleDoc
 * @typedef {{ cursor: A.Cursor; before: boolean }} TitleCursor
 * @typedef {{ start: TitleCursor; end: TitleCursor | null }} CapturedTitleSelection
 * @typedef {{ value: string; heads: A.Heads; cursors: CapturedTitleSelection | null }} TitleSnapshot
 * @typedef {{ index: number; remove: number; insert: string }} TitleSplice
 * @typedef {{ offset: number; width: number }} TitleDeletion
 * @typedef {{ gap: number; text: string }} TitleInsertRun
 * @typedef {{ run: TitleInsertRun; into: number } | { gap: number }} TitleCaretAt
 * @typedef {Readonly<{ phase: "idle" }>} TitleInputIdleState
 * @typedef {{
 *   phase: "composing";
 *   session: unknown;
 *   base: TitleSnapshot | null;
 *   value: string;
 * }} TitleInputComposingState
 * @typedef {TitleInputIdleState | TitleInputComposingState} TitleInputState
 * @typedef {(
 *   | { type: "compositionstart"; session: unknown; base: TitleSnapshot | null; value: string }
 *   | { type: "input"; session: unknown; base: TitleSnapshot | null; value: string; composing: boolean }
 *   | { type: "compositionend" }
 *   | { type: "blur"; value: string }
 *   | { type: "reset" }
 * )} TitleInputEvent
 * @typedef {{ type: "commit"; base: TitleSnapshot | null }} TitleInputEffect
 * @typedef {{ state: TitleInputState; effect: TitleInputEffect | null }} TitleInputResult
 */

const path = ["title"];
/** @param {number} unit */
const isHigh = (unit) => unit >= 0xd800 && unit <= 0xdbff;

// The title input's selection as native cursors. A caret sticks to the code
// point before it, so a peer typing at the same spot lands after the caret and
// each person keeps an unbroken run. A selection end, and a caret at the start
// of the title, stick to the character after them.
/**
 * @param {A.Doc<{ title: string }>} doc
 * @param {number} offset
 * @param {boolean} caret
 * @returns {TitleCursor}
 */
function capture(doc, offset, caret) {
  const text = doc.title;
  if (caret && offset > 0) {
    const cursor = stickyCaret(doc, path, text, offset);
    if (cursor !== null) return { cursor, before: true };
  }
  return { cursor: A.getCursor(doc, path, offset >= text.length ? "end" : offset), before: false };
}

/**
 * @param {A.Doc<{ title: string }>} doc
 * @param {TitleCursor} cursorInfo
 * @returns {number}
 */
function resolve(doc, { cursor, before }) {
  return before
    ? stickyCaretPosition(doc, path, doc.title, cursor)
    : A.getCursorPosition(doc, path, cursor);
}

/** Capture a selection against `doc`, the revision whose title the input
 * shows. Offsets are UTF-16, as the input reports them.
 * @param {TitleDoc | null | undefined} doc
 * @param {number} start
 * @param {number} [end]
 * @returns {CapturedTitleSelection | null} */
export function captureTitleSelection(doc, start, end = start) {
  if (!doc || typeof doc.title !== "string" || end > doc.title.length) return null;
  const titled = /** @type {A.Doc<{ title: string }>} */ (doc);
  const caret = start === end;
  try {
    return {
      start: capture(titled, start, caret),
      end: caret ? null : capture(titled, end, false),
    };
  } catch {
    return null;
  }
}

/** Where a captured title selection lands in a later document.
 * @param {TitleDoc | null | undefined} doc
 * @param {CapturedTitleSelection | null | undefined} captured
 * @returns {{ start: number; end: number } | null} */
export function resolveTitleSelection(doc, captured) {
  if (!captured || !doc || typeof doc.title !== "string") return null;
  const titled = /** @type {A.Doc<{ title: string }>} */ (doc);
  try {
    const start = resolve(titled, captured.start);
    const end = captured.end ? Math.max(start, resolve(titled, captured.end)) : start;
    return { start, end };
  } catch {
    return null;
  }
}

/** What the title input shows, as a revision: its value, the heads of a
 * revision with that title, and its selection captured against that
 * revision. The input can lag the document by a peer's change React hasn't
 * rendered yet, so the current document is used only when its title is what
 * the input shows; otherwise the last remembered revision is reused if it
 * still matches. With neither, the previous snapshot stands.
 * @param {TitleDoc | null | undefined} doc
 * @param {TitleSnapshot | null | undefined} previous
 * @param {string} value
 * @param {number} start
 * @param {number} [end]
 * @returns {TitleSnapshot | null} */
export function titleSnapshot(doc, previous, value, start, end = start) {
  /** @type {TitleDoc | null} */
  let shown = null;
  /** @type {A.Heads | null} */
  let heads = null;
  if (doc && doc.title === value) {
    shown = doc;
    heads = A.getHeads(doc);
  } else if (doc && previous?.value === value && Array.isArray(previous.heads)) {
    try {
      const view = A.view(doc, previous.heads);
      if (view.title === value) {
        shown = view;
        heads = previous.heads;
      }
    } catch {
      /* Unknown heads. */
    }
  }
  if (!shown || !heads) return previous ?? null;
  return { value, heads, cursors: captureTitleSelection(shown, start, end) };
}

/** The splice that turns `previous` into `next`, given where the input's
 * caret sits after the edit. A text diff alone can't place an edit inside a
 * run of repeated characters: typing a space after "Notes: " reads the same
 * as typing it before. The caret ends the inserted text, so the edit keeps
 * the position the person typed at. The splice never starts inside a
 * surrogate pair. Returns null when the caret doesn't fit a single splice.
 * @param {string} previous
 * @param {string} next
 * @param {number} caret
 * @returns {TitleSplice | null} */
export function titleSplice(previous, next, caret) {
  if (!Number.isInteger(caret) || caret < 0 || caret > next.length) return null;
  const after = next.slice(caret);
  if (after.length > previous.length || !previous.endsWith(after)) return null;
  const end = previous.length - after.length;
  let index = 0;
  while (index < end && index < caret && previous[index] === next[index]) index++;
  // A shared high surrogate before a differing low one: start at the pair.
  if (index > 0 && isHigh(previous.charCodeAt(index - 1))) index--;
  return { index, remove: end - index, insert: next.slice(index, caret) };
}

/** The longest Page title the host accepts (worker/index.mjs and
 * worker/registration.mjs refuse longer ones). The title input stops there. */
export const TITLE_MAX_LENGTH = 500;

// The most cells the LCS diff below fills: two unrelated titles at the
// length limit. A longer middle becomes one replacement instead.
const LCS_BUDGET = TITLE_MAX_LENGTH * TITLE_MAX_LENGTH;

/** `from` turned into `next` as deletions of `from`'s code points and
 * insertion runs at gaps between them (UTF-16 offsets into `from`). The
 * caret's single splice is preferred: it places an edit inside repeated
 * characters where a diff can't. Otherwise the common prefix and suffix are
 * kept, and a longest-common-subsequence diff over the middle's code points
 * keeps every character the two share, as updateText does. A middle larger
 * than LCS_BUDGET is replaced whole. `at` describes the caret: inside an
 * insertion run (`run`, `into`), or at a gap between kept characters
 * (`gap`). `work` counts the diff cells filled.
 * @param {string} from
 * @param {string} next
 * @param {number} caret
 * @returns {{ deleted: TitleDeletion[]; runs: TitleInsertRun[]; at: TitleCaretAt; work: number }} */
function titleOps(from, next, caret) {
  const splice = titleSplice(from, next, caret);
  if (splice) {
    /** @type {TitleDeletion[]} */
    const deleted = [];
    for (let offset = splice.index; offset < splice.index + splice.remove; ) {
      const width = (from.codePointAt(offset) ?? 0) > 0xffff ? 2 : 1;
      deleted.push({ offset, width });
      offset += width;
    }
    /** @type {TitleInsertRun[]} */
    const runs = splice.insert ? [{ gap: splice.index, text: splice.insert }] : [];
    return {
      deleted,
      runs,
      at: runs.length ? { run: runs[0], into: splice.insert.length } : { gap: splice.index },
      work: 0,
    };
  }
  const a = Array.from(from),
    b = Array.from(next);
  let start = 0,
    tail = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (
    tail < a.length - start &&
    tail < b.length - start &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail++;
  const n = a.length - tail,
    m = b.length - tail;
  /** @type {TitleDeletion[]} */
  const deleted = [];
  /** @type {TitleInsertRun[]} */
  const runs = [];
  let offset = a.slice(0, start).reduce((sum, c) => sum + c.length, 0),
    valueAt = offset;
  // A caret inside the common prefix sits at that gap.
  /** @type {TitleCaretAt | null} */
  let at = caret < offset ? { gap: caret } : null;
  /** @param {string} c */
  const keep = (c) => {
    if (!at && caret === valueAt) at = { gap: offset };
    offset += c.length;
    valueAt += c.length;
  };
  /** @param {string} c */
  const remove = (c) => {
    deleted.push({ offset, width: c.length });
    offset += c.length;
  };
  /** @param {string} c */
  const insert = (c) => {
    let run = runs.at(-1);
    if (run?.gap === offset) run.text += c;
    else runs.push((run = { gap: offset, text: c }));
    if (!at && caret >= valueAt && caret <= valueAt + c.length)
      at = { run, into: run.text.length - c.length + caret - valueAt };
    valueAt += c.length;
  };
  const cells = (n - start) * (m - start);
  if (cells > LCS_BUDGET) {
    for (let i = start; i < n; i++) remove(a[i]);
    for (let j = start; j < m; j++) insert(b[j]);
  } else {
    // Suffix LCS lengths for a[i..n) and b[j..m) within the middle.
    const cols = m - start + 1,
      table = new Uint32Array((n - start + 1) * cols);
    for (let i = n - 1; i >= start; i--)
      for (let j = m - 1; j >= start; j--) {
        const cell = (i - start) * cols + (j - start);
        table[cell] =
          a[i] === b[j]
            ? table[cell + cols + 1] + 1
            : Math.max(table[cell + cols], table[cell + 1]);
      }
    /**
     * @param {number} i
     * @param {number} j
     */
    const lcs = (i, j) => table[(i - start) * cols + (j - start)];
    let i = start,
      j = start;
    while (i < n || j < m) {
      if (i < n && j < m && a[i] === b[j]) {
        keep(a[i++]);
        j++;
      } else if (j >= m || (i < n && lcs(i + 1, j) >= lcs(i, j + 1))) remove(a[i++]);
      else insert(b[j++]);
    }
  }
  if (!at) at = { gap: caret - valueAt + offset };
  return { deleted, runs, at, work: cells > LCS_BUDGET ? 0 : cells };
}

/**
 * @param {readonly string[]} a
 * @param {readonly string[]} b
 */
const sameHeads = (a, b) => a.length === b.length && a.every((head) => b.includes(head));

/** A title input's edit, as splices on the current document, and where the
 * input's caret lands. `base` is the snapshot of what the input showed
 * before the keystroke. A peer's change can reach the document before React
 * shows it, so the input can be behind. The edit is read against the input's
 * revision and carried to the current document by native cursors: it deletes
 * only characters the input showed that still exist, and each inserted run
 * goes after the code point that preceded it in the input (a run at the start
 * goes before the first one). A peer's unseen text is never deleted, and
 * every step is an ordinary change on the current document. `work` counts
 * the diff cells filled. Returns null when the document has no title.
 * @param {TitleDoc | null | undefined} doc
 * @param {TitleSnapshot | null | undefined} base
 * @param {string} next
 * @param {number} caret
 * @returns {{ edits: TitleSplice[]; caret: number; work: number } | null} */
export function titleChange(doc, base, next, caret) {
  const current = doc?.title;
  if (!doc || typeof current !== "string") return null;
  let shown = /** @type {A.Doc<{ title: string }>} */ (doc);
  if (base && typeof base.value === "string" && Array.isArray(base.heads)) {
    try {
      const view = A.view(doc, base.heads);
      // Equal text is not equal characters: a peer can delete an "A" and add
      // another. The live document stands in only for the same revision.
      // Otherwise the view is read through a clone: a cursor lookup on a view
      // walks the text at its heads each time, while a clone is a document at
      // them, with the same cursor ids, built once. It is only read.
      if (view.title === base.value)
        shown = /** @type {A.Doc<{ title: string }>} */ (
          sameHeads(base.heads, A.getHeads(doc)) ? doc : A.clone(view)
        );
    } catch {
      /* Unknown heads: read against the current title. */
    }
  }
  const from = shown.title;
  const { deleted, runs, at, work } = titleOps(from, next, caret);
  // Where a shown character is now, and whether it is still there.
  /** @param {number} offset */
  const locate = (offset) => {
    const cursor = A.getCursor(shown, path, offset);
    const position = A.getCursorPosition(doc, path, cursor);
    let alive = false;
    try {
      alive = position < current.length && A.getCursor(doc, path, position) === cursor;
    } catch {
      /* past the end */
    }
    return { position, alive };
  };
  // Where a gap between shown characters is now.
  /** @param {number} gap */
  const place = (gap) => {
    if (gap > 0) {
      const cursor = stickyCaret(shown, path, from, gap);
      if (cursor !== null) return stickyCaretPosition(doc, path, current, cursor);
    }
    return from.length ? locate(0).position : 0;
  };
  const inserts = runs.map((run) => ({ run, position: place(run.gap) }));
  const insertAt = new Set(inserts.map((r) => r.position));
  // Characters that are still there, merged into ranges where they are
  // adjacent now. A range never spans an insertion point.
  /** @type {{ position: number; width: number }[]} */
  const removals = [];
  for (const { offset, width } of deleted) {
    const { position, alive } = locate(offset);
    if (!alive) continue;
    const last = removals.at(-1);
    if (last && last.position + last.width === position && !insertAt.has(position))
      last.width += width;
    else removals.push({ position, width });
  }
  /** @param {number} position */
  const removedBefore = (position) =>
    removals.reduce(
      (sum, r) => (r.position < position ? sum + Math.min(r.width, position - r.position) : sum),
      0,
    );
  /**
   * @param {number} position
   * @param {number} gap
   */
  const insertedBefore = (position, gap) =>
    inserts.reduce(
      (sum, r) =>
        r.position < position || (r.position === position && r.run.gap < gap)
          ? sum + r.run.text.length
          : sum,
      0,
    );
  // From the end of the document backwards, so earlier indexes stay valid. At
  // one position a deletion comes before an insertion there, and a later
  // run before an earlier one, so runs keep their order.
  const edits = [
    ...removals.map((r) => ({
      position: r.position,
      rank: 2,
      gap: 0,
      edit: { index: r.position, remove: r.width, insert: "" },
    })),
    ...inserts.map((r) => ({
      position: r.position,
      rank: 1,
      gap: r.run.gap,
      edit: { index: r.position, remove: 0, insert: r.run.text },
    })),
  ]
    .toSorted((x, y) => y.position - x.position || y.rank - x.rank || y.gap - x.gap)
    .map(({ edit }) => edit);
  let landed;
  if ("run" in at) {
    const matched = inserts.find((r) => r.run === at.run);
    const position = matched ? matched.position : 0;
    landed = position - removedBefore(position) + insertedBefore(position, at.run.gap) + at.into;
  } else {
    const position = place(at.gap);
    landed = position - removedBefore(position) + insertedBefore(position, at.gap);
  }
  return { edits, caret: landed, work };
}

/** Apply titleChange's splices inside a change callback.
 * @param {TitleDoc} doc
 * @param {readonly TitleSplice[]} edits */
export function writeTitle(doc, edits) {
  for (const { index, remove, insert } of edits)
    if (remove || insert) A.splice(doc, path, index, remove, insert);
}

// The title input's event lifecycle, as one transition function. An IME owns
// the input's value and its replacement range while it composes, so nothing
// may write the document, the value or the selection then.
//
// States:
// - idle: an input event is one splice into the document.
// - composing: input events only update the value React shows. `base` is the
//   snapshot of the revision the input showed when composition began. Peer
//   edits reach the document but not the input.
//
// Events: compositionstart, input ({ composing }), compositionend, blur, and
// reset (the Page changed). A composition ends on compositionend, on an input
// event that is no longer composing (some browsers never send
// compositionend), or on blur. Ending commits the input's value against
// `base` as one splice; a blur with nothing composed only clears the state,
// and React then shows the document's title again.
//
// Effects for the caller: null, or { type: "commit", base }.
/** @type {TitleInputIdleState} */
export const TITLE_IDLE = Object.freeze({ phase: "idle" });

/**
 * @param {TitleInputState} state
 * @param {unknown} session
 * @returns {state is TitleInputComposingState}
 */
const composingIn = (state, session) => state.phase === "composing" && state.session === session;

/**
 * @param {TitleInputState} state
 * @param {TitleInputEvent} event
 * @returns {TitleInputResult}
 */
export function titleInput(state, event) {
  /**
   * @param {TitleSnapshot | null} base
   * @returns {TitleInputResult}
   */
  const commit = (base) => ({ state: TITLE_IDLE, effect: { type: "commit", base } });
  /** @type {TitleInputResult} */
  const stay = { state, effect: null };
  switch (event.type) {
    case "compositionstart":
      return composingIn(state, event.session)
        ? stay
        : {
            state: {
              phase: "composing",
              session: event.session,
              base: event.base,
              value: event.value,
            },
            effect: null,
          };
    case "input":
      if (composingIn(state, event.session))
        return event.composing
          ? { state: { ...state, value: event.value }, effect: null }
          : commit(state.base);
      if (event.composing)
        return {
          state: {
            phase: "composing",
            session: event.session,
            base: event.base,
            value: event.value,
          },
          effect: null,
        };
      return commit(event.base);
    case "compositionend":
      return state.phase === "composing" ? commit(state.base) : stay;
    case "blur":
      if (state.phase !== "composing") return stay;
      return event.value === state.base?.value
        ? { state: TITLE_IDLE, effect: null }
        : commit(state.base);
    case "reset":
      return { state: TITLE_IDLE, effect: null };
    default:
      return stay;
  }
}

/** Whether `state` is composing in this Page. */
export const composingTitle = composingIn;
