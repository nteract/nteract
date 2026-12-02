// @ts-check
import { ChangeSet, Leaf, Node, Plot } from "wordgard/doc";
import { GardSelection, GardState, Transaction } from "wordgard/state";
import { InputRule, KeyBinding, Wordgard } from "wordgard/editor";
import {
  Command,
  deleteUnit,
  enter,
  setTextblockType,
  toggleBlock,
  toggleList,
  toggleMark,
} from "wordgard/command";
import { blockquote, bulletList, heading, horizontalRule, orderedList } from "wordgard/schema";
import { history } from "wordgard/history";
import {
  BulletList,
  Code,
  CodeBlock,
  CodeBlockLanguage,
  Emphasis,
  Heading,
  ListItem,
  OrderedList,
  Paragraph,
  Strikethrough,
  Strong,
} from "./wordgard-model.mjs";
import { taskListInputRule } from "./wordgard-task-lists.mjs";

/**
 * @typedef {import("wordgard/doc").Mark} Mark
 * @typedef {import("wordgard/doc").Plot.Tag} PlotTag
 * @typedef {import("wordgard/doc").Pos.Plot} PosPlot
 * @typedef {import("wordgard/doc").Token} Token
 * @typedef {import("wordgard/state").TextblockMap} TextblockMap
 * @typedef {import("wordgard/state").Transaction.Spec} TransactionSpec
 * @typedef {{ from: number; to: number }} BreakRun
 * @typedef {{ from: number; to: number; insert?: Token[] }} SplitSpec
 * @typedef {InputRule & {
 *   readonly expr: RegExp;
 *   readonly lookahead?: RegExp;
 *   readonly apply: (state: GardState, match: InputRule.MatchArray) => TransactionSpec | null;
 * }} RuntimeInputRule
 */

/**
 * Wordgard's `InputRule` instances carry `expr`, `lookahead`, and `apply` at
 * runtime, though the published `.d.ts` only exposes `extension`.
 * @param {InputRule} rule
 * @returns {RuntimeInputRule}
 */
const asRuntimeRule = (rule) => /** @type {RuntimeInputRule} */ (rule);

// Shift+Enter and pasted <br> write LineBreak leaves, so one paragraph can show
// several visual lines. Wordgard's block shortcuts and block commands work on whole
// textblocks. The helpers here split a paragraph at the hard breaks around a
// line first, then hand the new paragraph to the stock Wordgard behavior.
//
// A split replaces LineBreak leaves with a paragraph boundary. The text on
// either side keeps its tokens, so the binding keeps its Automerge characters
// and the comments and cursors anchored to them.

// The TextblockMap stands in U+FFFC for every leaf, LineBreak or not.
const LEAF = "\ufffc";

/** @param {Node} node */
const isBreak = (node) => node.type.hasRole(Node.Role.LineBreak);

// Prose textblocks whose LineBreaks are visual lines. Code blocks use LineBreak
// for source newlines. List items and table cells keep whole-block behavior.
/**
 * @param {PosPlot | null | undefined} block
 * @returns {block is PosPlot}
 */
function splittable(block) {
  if (!block?.parent) return false;
  const type = block.node.type;
  if (type !== Paragraph.type && type !== Heading) return false;
  return block.parent.node.type !== ListItem.type;
}

/**
 * @param {PosPlot} block
 * @returns {BreakRun[]}
 */
function breakRuns(block) {
  /** @type {BreakRun[]} */
  const runs = [];
  let pos = block.start;
  for (const child of block.node.content) {
    if (isBreak(child)) {
      const last = runs.at(-1);
      if (last && last.to === pos) last.to += child.length;
      else runs.push({ from: pos, to: pos + child.length });
    }
    pos += child.length;
  }
  return runs;
}

// Boundary of the visual line(s) holding `from`..`to`: the run of LineBreaks
// before the first line and the run after the last. Consecutive breaks are one
// boundary, so a blank line made with two breaks does not linger as an empty
// visual line on either side of the split.
/**
 * @param {GardState} state
 * @param {number} from
 * @param {number} to
 * @returns {{
 *   before: (BreakRun & { block: PosPlot }) | null;
 *   after: (BreakRun & { block: PosPlot }) | null;
 * } | null}
 */
function lineBoundaries(state, from, to) {
  const start = state.doc.resolve(from).textblockParent,
    end = state.doc.resolve(to).textblockParent;
  const range = from < to;
  const before = splittable(start)
    ? (breakRuns(start)
        .filter((run) => run.to <= from || (range && run.from <= from && from < run.to))
        .at(-1) ?? null)
    : null;
  const after = splittable(end)
    ? (breakRuns(end).find((run) => run.from >= to || (range && run.from < to && to <= run.to)) ??
      null)
    : null;
  if (before && after && before === after) return null;
  return {
    before: before && start ? { ...before, block: start } : null,
    after: after && end ? { ...after, block: end } : null,
  };
}

// Change specs that turn the visual lines covering `from`..`to` into their own
// textblock(s). Returns null when the range already starts and ends at
// textblock edges.
/**
 * @param {GardState} state
 * @param {number} from
 * @param {number} to
 * @returns {SplitSpec[] | null}
 */
function lineSplits(state, from, to) {
  const bounds = lineBoundaries(state, from, to);
  if (!bounds) return null;
  /** @type {SplitSpec[]} */
  const changes = [];
  for (const run of [bounds.before, bounds.after]) {
    if (!run) continue;
    const { block } = run;
    // A run at the textblock edge would leave an empty piece. Drop the breaks.
    if (run.from === block.start || run.to === block.end)
      changes.push({ from: run.from, to: run.to });
    else
      changes.push({ from: run.from, to: run.to, insert: [Plot.End, block.node.tag.split(false)] });
  }
  return changes.length ? changes : null;
}

/**
 * @param {GardState} state
 * @param {number} from
 * @param {number} to
 * @returns {{ changes: ChangeSet; state: GardState } | null}
 */
function splitLines(state, from, to) {
  const specs = lineSplits(state, from, to);
  if (!specs) return null;
  const changes = ChangeSet.create(state.doc, specs);
  // A range edge on a replaced break stays on its own line: the start moves
  // past the boundary and the end stays before it. A caret goes with the line
  // its break belonged to.
  /**
   * @param {number} pos
   * @param {-1 | 1} side
   * @returns {number}
   */
  const map = (pos, side) => {
    if (from === to) side = specs.some((spec) => spec.to === pos) ? 1 : -1;
    const edge = specs.find((spec) => (side < 0 ? spec.to === pos : spec.from === pos));
    return changes.mapPos(edge ? (side < 0 ? edge.from : edge.to) : pos, side);
  };
  const { anchor, head } = state.selection;
  const forward = anchor <= head;
  const split = state.update({
    changes,
    selection: GardSelection.Text.create({
      anchor: map(anchor, forward ? 1 : -1),
      head: map(head, forward ? -1 : 1),
      marks: state.sel.activeMarks,
    }),
  });
  return { changes: split.changes, state: split.state };
}

// Run `command` on the state after the split and compose both change sets into
// one transaction, so undo restores the hard breaks along with the block type.
/**
 * @param {{ changes: ChangeSet; state: GardState }} split
 * @param {boolean | TransactionSpec | null | undefined} spec
 * @param {{ userEvent?: string; annotations?: TransactionSpec["annotations"] }} [fallback]
 * @returns {TransactionSpec | null}
 */
function afterSplit(split, spec, fallback = {}) {
  if (!spec || spec === true) return null;
  const tr = split.state.update(spec);
  if (!tr.docChanged) return null;
  return {
    changes: split.changes.compose(tr.changes),
    selection: tr.state.selection,
    scrollIntoView: true,
    userEvent: spec.userEvent ?? fallback.userEvent,
    annotations: fallback.annotations,
  };
}

// Toolbar and keyboard block commands go through Command.dispatch, which asks
// handlers first. When the selection covers part of a paragraph's lines, split
// those lines out and convert only them. Otherwise fall through to Wordgard.
/**
 * @template P
 * @param {Command.Pure<P>} command
 * @param {(state: GardState) => boolean} [applies]
 * @returns {GardState.Extension}
 */
const lineCommand = (command, applies = () => true) =>
  Command.handler(command, (editor, param) => {
    const { state } = editor;
    if (state.readOnly || !applies(state)) return false;
    const { from, to } = state.selection;
    const split = splitLines(state, from, to);
    if (!split) return false;
    return afterSplit(split, command({ state: split.state }, param)) ?? false;
  });

// List toggles inside a list item keep Wordgard's unwrap/retype behavior.
/** @param {GardState} state */
const outsideLists = (state) =>
  !state.sel.head.matchingParent((node) => node.type === ListItem.type);

export const lineBlockCommands = [
  lineCommand(setTextblockType),
  lineCommand(toggleList, outsideLists),
  lineCommand(toggleBlock, outsideLists),
];

// Markdown starts a bullet list with `*` or `+` as well as `-`. Wordgard's
// bulletList() extension installs only the `-` rule, so Pages adds the other
// two. Same shape as createOnDash: the prefix must be the whole textblock.
// The emphasis rule never sees this keystroke: it fires on a typed `*`, and
// this rule fires on the space after it.
export const bulletListOnStarOrPlus = InputRule.wrapping(/^ ?[*+] $/, BulletList, true);

// Pages stores every ordered list with a start of one. Wrap with that tag
// immediately so Wordgard can join adjacent lists, including after "2. ".
const orderedListTag = /** @type {PlotTag} */ (OrderedList.default);
const numberedParagraph = asRuntimeRule(
  InputRule.wrapping(asRuntimeRule(orderedList.createOnNumber).expr, orderedListTag),
);
const orderedParagraphPrefix = InputRule.define({
  expr: numberedParagraph.expr,
  apply(state, match) {
    const paragraph = match[0].from.textblockParent;
    if (paragraph?.node.type !== Paragraph.type) return null;
    // An existing item's label already has a marker. Keep a prefix typed in
    // front of its text literal. Empty items retain Wordgard's list shortcut.
    if (paragraph.parent?.node.type === ListItem.type && match[0].to.pos < paragraph.end)
      return null;
    return numberedParagraph.apply(state, match);
  },
});

// A typed prefix after a LineBreak isolates that line and replays its rule.
export const blockInputRules = [
  heading.createOnHash,
  blockquote.createOnGT,
  taskListInputRule,
  bulletList.createOnDash,
  bulletListOnStarOrPlus,
  orderedParagraphPrefix,
];

/**
 * @param {GardState} state
 * @param {TextblockMap} map
 * @param {RegExpExecArray} match
 * @returns {[InputRule.Match, ...(InputRule.Match | null)[]]}
 */
function docMatch(state, map, match) {
  /** @type {(InputRule.Match | null)[]} */
  const result = [];
  for (let i = 0; i < match.length; i++) {
    const span = match.indices?.[i];
    if (match[i] == null || !span) {
      result.push(null);
      continue;
    }
    const [from, to] = span;
    result.push({
      from: state.doc.resolve(map.fromIndex(from)),
      to: state.doc.resolve(map.fromIndex(to)),
      text: match[i],
    });
  }
  return /** @type {[InputRule.Match, ...(InputRule.Match | null)[]]} */ (result);
}

// Mirrors Wordgard's applyInputRules for one textblock: same regexp, lookahead
// and match positions, so each rule sees what it would see at a paragraph start.
/**
 * @param {GardState} state
 * @param {readonly InputRule[]} rules
 * @returns {TransactionSpec | null}
 */
function applyBlockRule(state, rules) {
  const cursor = state.sel.head,
    block = cursor.textblockParent;
  if (!block) return null;
  const map = state.textblockMap(block),
    index = map.toIndex(cursor.pos);
  const before = map.text.slice(0, index),
    after = map.text.slice(index);
  for (const rawRule of rules) {
    const rule = asRuntimeRule(rawRule);
    const match = rule.expr.exec(before);
    if (!match || (rule.lookahead && !rule.lookahead.test(after))) continue;
    const spec = rule.apply(state, docMatch(state, map, match));
    if (spec) return spec;
  }
  return null;
}

// Every block prefix ends in the space just typed, so the rule's regexp only
// checks that. The line is the text after the last leaf before the caret; a
// backward scan keeps the per-keystroke cost linear in the line length.
/**
 * @param {readonly InputRule[]} [rules]
 * @returns {InputRule}
 */
export const lineStartInputRule = (rules = blockInputRules) =>
  InputRule.define({
    expr: / $/,
    apply(state, [typed]) {
      if (state.readOnly) return null;
      const block = typed.to.textblockParent;
      if (!block) return null;
      const map = state.textblockMap(block),
        text = map.text.slice(0, map.toIndex(typed.to.pos));
      const leaf = text.lastIndexOf(LEAF);
      if (leaf < 0) return null;
      const node = state.doc.resolve(map.fromIndex(leaf)).nodeAfter;
      if (!node || !isBreak(node)) return null;
      const line = text.slice(leaf + 1);
      if (!rules.some((rule) => asRuntimeRule(rule).expr.test(line))) return null;
      const cursor = state.sel.head.pos;
      const split = splitLines(state, cursor, cursor);
      if (!split) return null;
      return afterSplit(split, applyBlockRule(split.state, rules), {
        userEvent: "input.markdown",
        annotations: history.isolate.of(true),
      });
    },
  });

// ```, optional spaces, and an optional language word. Returns the language
// ("" for none) or null when the line is not a fence.
/**
 * @param {string} line
 * @returns {string | null}
 */
function fenceLanguage(line) {
  if (!line.startsWith("```")) return null;
  const language = line.slice(3).trim();
  if (!language) return "";
  for (const character of language) if (character === "`" || /\s/.test(character)) return null;
  return language;
}

// Wordgard turns a paragraph holding only ``` into a code block on Enter. Do the
// same for a ``` line after a hard break.
export const lineCodeFence = Command.handler(enter, (editor) => {
  const { state } = editor;
  const { sel } = state;
  if (state.readOnly || !sel.selection.isCursor) return false;
  const block = sel.head.textblockParent;
  if (!splittable(block)) return false;
  const runs = breakRuns(block),
    head = sel.head.pos;
  const previous = runs.filter((run) => run.to <= head).at(-1);
  const next = runs.find((run) => run.from >= head);
  if (!previous || (next ? next.from !== head : head !== block.end)) return false;
  const map = state.textblockMap(block);
  const language = fenceLanguage(map.text.slice(map.toIndex(previous.to), map.toIndex(head)));
  if (language === null) return false;
  const split = splitLines(state, head, head);
  if (!split) return false;
  const fence = split.state.sel.head.textblockParent;
  if (!fence?.parent || !split.state.doc.schema.canContain(fence.parent.node.type, CodeBlock.type))
    return false;
  /** @type {PlotTag} */
  let tag = CodeBlock;
  if (language && split.state.schema.has(CodeBlockLanguage))
    tag = tag.withMarks([CodeBlockLanguage.of(language)]);
  return (
    afterSplit(split, {
      changes: { from: fence.before, to: fence.end, insert: [tag] },
      selection: { anchor: fence.start },
      userEvent: "input.markdown",
    }) ?? false
  );
});

// The span a typed closing backtick ends, as textblock-map indices, or null.
// The opening backtick is the nearest one before the closing one, found by a
// backward scan rather than a regexp, so a long run without a closing backtick
// costs one linear pass. The content must hold non-whitespace and no leaf
// (hard break or image). An opening backtick that follows another backtick, or
// an odd number of backslashes, is literal.
/**
 * @param {string} text
 * @returns {{ open: number; close: number } | null}
 */
function codeSpan(text) {
  const close = text.length - 1;
  if (text[close] !== "`") return null;
  const open = text.lastIndexOf("`", close - 1);
  if (open < 0 || text[open - 1] === "`") return null;
  const content = text.slice(open + 1, close);
  if (!/\S/.test(content) || content.includes(LEAF)) return null;
  let slashes = 0;
  while (text[open - 1 - slashes] === "\\") slashes++;
  if (slashes % 2) return null;
  return { open, close };
}

// `text` followed by a typed closing backtick becomes code-marked `text`. The
// text keeps its tokens: the rule deletes the two backticks and adds the mark,
// so undo puts the literal backticks back. Dollar signs get no rule: people
// type prices.
export const inlineCodeInputRule = InputRule.define({
  expr: /`$/,
  apply(state, [typed]) {
    if (state.readOnly) return null;
    const block = typed.to.textblockParent;
    if (!block) return null;
    const map = state.textblockMap(block);
    const span = codeSpan(map.text.slice(0, map.toIndex(typed.to.pos)));
    if (!span) return null;
    const open = map.fromIndex(span.open),
      start = map.fromIndex(span.open + 1),
      end = map.fromIndex(span.close),
      close = map.fromIndex(span.close + 1);
    let coded = false;
    state.doc.iterate(open, close, (node) => {
      if (node.isText && Code.isInSet(node.marks)) coded = true;
    });
    if (coded) return null;
    const changes = ChangeSet.create(state.doc, [
      { from: open, to: start },
      { from: start, to: end, add: Code },
      { from: end, to: close },
    ]);
    return {
      changes,
      // Text typed after the conversion is prose again.
      selection: GardSelection.Text.create({
        anchor: changes.mapPos(end, -1),
        marks: Code.removeFromSet(state.doc.resolve(end).marks()),
      }),
      annotations: history.isolate.of(true),
      userEvent: "input.markdown",
    };
  },
});

// A letter or digit. Emphasis delimiters next to one are part of a word, as
// in snake_case_name or 2*3*4, and never become a mark.
const WORD = /[\p{L}\p{N}]/u;

/**
 * The span a typed closing `delimiter` ends, as textblock-map indices of the
 * opening and closing delimiters, or null. Stricter than CommonMark, so typing
 * never formats text by surprise:
 * - The delimiters are exact runs: `**` never closes `*`, and `~~~` is not
 *   `~~`.
 * - The opening delimiter starts the line or follows a space or punctuation;
 *   the closing one is followed by the same (the rule's lookahead). Neither
 *   touches a letter or digit.
 * - The content is non-empty, starts and ends with a non-space, and holds no
 *   leaf (a hard break or image).
 * - A delimiter after an odd number of backslashes is literal.
 * - Nothing converts inside a URL-like token (a run of non-spaces holding
 *   `://`, starting `www.`, or an email address), so typing
 *   `https://example.org/_draft_` keeps the underscores.
 * The opening delimiter is the nearest one before the closing one, found by a
 * backward scan, so a long line without one costs one linear pass.
 * @param {string} text
 * @param {string} delimiter
 * @returns {{ open: number; close: number } | null}
 */
export function delimitedSpan(text, delimiter) {
  const width = delimiter.length,
    char = delimiter[0];
  const close = text.length - width;
  if (close < 1 || !text.endsWith(delimiter) || text[close - 1] === char) return null;
  /** @param {number} at */
  const escaped = (at) => {
    let slashes = 0;
    while (text[at - 1 - slashes] === "\\") slashes++;
    return slashes % 2 === 1;
  };
  if (escaped(close)) return null;
  for (let open = text.lastIndexOf(delimiter, close - width - 1); open >= 0; ) {
    // A longer run ending here: its last delimiter is not an opener.
    if (text[open + width] === char) return null;
    if (text[open - 1] === char) {
      open = text.lastIndexOf(delimiter, open - 1);
      continue;
    }
    const content = text.slice(open + width, close);
    if (
      !content ||
      urlToken(text, open, close + width) ||
      /^\s|\s$/.test(content) ||
      content.includes(LEAF) ||
      escaped(open) ||
      (open > 0 && WORD.test(text[open - 1]))
    )
      return null;
    return { open, close };
  }
  return null;
}

// Whether text[from, to) lies in a URL-like token: the run of non-spaces
// around it holds `://`, starts with `www.`, or reads as an email address.
// Reads only that run.
/**
 * @param {string} text
 * @param {number} from
 * @param {number} to
 * @returns {boolean}
 */
function urlToken(text, from, to) {
  let start = from,
    end = to;
  while (start > 0 && !/\s/.test(text[start - 1])) start--;
  while (end < text.length && !/\s/.test(text[end])) end++;
  const token = text.slice(start, end);
  return (
    token.includes("://") || /^[(<]?www\./i.test(token) || /^[^@\s]+@[^@\s]+\.[^@\s]/.test(token)
  );
}

// Pasted HTML from other editors writes strikethrough as `<del>` or
// `<strike>`. Wordgard reads `<s>` and a line-through style, so the tags are
// renamed before parsing. A tag name ends at a space, `/` or `>`.
export const pasteStrikethroughTags = Wordgard.clipboardInputHTMLFilter.of((html) =>
  html.replace(/<(\/?)(?:del|strike)(?=[\s/>])/gi, "<$1s"),
);

// `delimiter`text`delimiter` becomes `mark`ed text when the closing
// delimiter is typed. Like the inline code rule, the text keeps its tokens:
// the rule deletes the delimiters and adds the mark, so undo restores them.
// Nothing happens inside code.
/**
 * @param {string} delimiter
 * @param {Mark} mark
 * @returns {InputRule}
 */
const delimitedMarkRule = (delimiter, mark) =>
  InputRule.define({
    expr: new RegExp(`${delimiter.replace(/[*~]/g, "\\$&")}$`),
    lookahead: /^(?![\p{L}\p{N}])/u,
    apply(state, [typed]) {
      if (state.readOnly) return null;
      const block = typed.to.textblockParent;
      if (!block) return null;
      const map = state.textblockMap(block);
      const span = delimitedSpan(map.text.slice(0, map.toIndex(typed.to.pos)), delimiter);
      if (!span) return null;
      const width = delimiter.length;
      const open = map.fromIndex(span.open),
        start = map.fromIndex(span.open + width),
        end = map.fromIndex(span.close),
        close = map.fromIndex(span.close + width);
      let coded = false;
      state.doc.iterate(open, close, (node) => {
        if (node.isText && Code.isInSet(node.marks)) coded = true;
      });
      if (coded) return null;
      const changes = ChangeSet.create(state.doc, [
        { from: open, to: start },
        { from: start, to: end, add: mark },
        { from: end, to: close },
      ]);
      return {
        changes,
        // Text typed after the conversion is not marked.
        selection: GardSelection.Text.create({
          anchor: changes.mapPos(end, -1),
          marks: mark.removeFromSet(state.doc.resolve(end).marks()),
        }),
        annotations: history.isolate.of(true),
        userEvent: "input.markdown",
      };
    },
  });

// Order matters: a typed `**` is tried as bold first. The single-delimiter
// rules then refuse it, because their closing delimiter must be an exact run.
export const markInputRules = [
  delimitedMarkRule("**", Strong),
  delimitedMarkRule("~~", Strikethrough),
  delimitedMarkRule("*", Emphasis),
  delimitedMarkRule("_", Emphasis),
];

// Whether any text in from..to carries the inline code mark.
/**
 * @param {GardState} state
 * @param {number} from
 * @param {number} to
 * @returns {boolean}
 */
function hasCode(state, from, to) {
  let coded = false;
  state.doc.iterate(from, to, (node) => {
    if (node.isText && Code.isInSet(node.marks)) coded = true;
  });
  return coded;
}

// Marks an em dash substitution, so the field below can remember where it
// went and Backspace right after it can put the typed `--` back.
/** @type {Transaction.Annotation.Type<number>} */
const emDashTyped = Transaction.Annotation.define();

// Position of the em dash the last transaction typed, or -1. Any later
// transaction (typing, deleting, moving the caret, a remote edit) clears it,
// so Backspace restores `--` only straight after the substitution.
/** @type {GardState.Field<number>} */
const lastEmDash = GardState.Field.define({
  create: () => -1,
  update(_value, tr) {
    const at = tr.annotation(emDashTyped);
    return at ?? -1;
  },
});

// A typed second `-` turns `--` into `—`. Only typing substitutes: Wordgard
// runs input rules for `input.type` transactions only, so agent and remote
// edits keep their `--`. Wordgard skips code blocks itself; the rule checks
// the inline code mark. `--` alone at the start of an empty paragraph is left
// for the horizontal rule shortcut, which fires on the third `-`.
export const emDashInputRule = InputRule.define({
  expr: /--$/,
  apply(state, [typed]) {
    if (state.readOnly) return null;
    const from = typed.from.pos,
      to = typed.to.pos;
    const block = typed.to.textblockParent;
    if (block && from === block.start && to === block.end) return null;
    if (hasCode(state, from, to)) return null;
    let marks = state.sel.activeMarks;
    if (Code.isInSet(marks ?? [])) return null;
    state.doc.iterate(from, to, (node) => {
      if (node.isText) marks = node.marks;
    });
    return {
      changes: { from, to, insert: [Leaf.text("\u2014", marks)] },
      selection: { anchor: from + 1 },
      annotations: [history.isolate.of(true), emDashTyped.of(from)],
      userEvent: "input.markdown",
    };
  },
});

// Backspace right after an em dash substitution brings back the typed `--`,
// in place of deleting the dash.
export const emDashBackspace = Command.handler(deleteUnit, (editor, direction) => {
  const { state } = editor;
  if (direction !== "backward" || state.readOnly) return false;
  const at = state.field(lastEmDash, false) ?? -1;
  const { selection } = state;
  if (at < 0 || !selection.isCursor || selection.head !== at + 1) return false;
  /** @type {readonly Mark[] | null} */
  let marks = null;
  state.doc.iterate(at, at + 1, (node) => {
    if (node.isText) marks = node.marks;
  });
  return {
    changes: { from: at, to: at + 1, insert: [Leaf.text("--", marks ?? undefined)] },
    selection: { anchor: at + 2 },
    annotations: history.isolate.of(true),
    userEvent: "delete.backward",
  };
});

export const strikethroughKey = KeyBinding.of({
  key: "Mod-Shift-x",
  run: (editor) => !editor.state.readOnly && Command.dispatch(editor, toggleMark, Strikethrough),
});

export const markdownShortcuts = () => [
  lineStartInputRule(),
  orderedParagraphPrefix,
  lineCodeFence,
  lineBlockCommands,
  inlineCodeInputRule,
  markInputRules,
  bulletListOnStarOrPlus,
  // `---` alone in a paragraph becomes a horizontal rule.
  horizontalRule.createOnDashes,
  // `--` becomes an em dash. Listed after the horizontal rule so `---` alone
  // in a paragraph still makes a rule.
  emDashInputRule,
  lastEmDash,
  emDashBackspace,
  strikethroughKey,
  pasteStrikethroughTags,
];
