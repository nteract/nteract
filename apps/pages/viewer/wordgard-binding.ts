// Adapted from rgbkrk/wordgard-automerge c9c6ea8 (BSD-3-Clause).
import * as A from "@automerge/automerge/slim";
import { stickyCaret, stickyCaretPosition } from "../model/sticky-caret.ts";
import { ChangeSet, Leaf, Mark, Node, Token } from "wordgard/doc";
import { Correction, GardSelection, GardState, Transaction } from "wordgard/state";
import { insertLineBreak } from "wordgard/command";
import { history } from "wordgard/history";
import { DisplayMath } from "../model/math-nodes.ts";
import { Callout } from "../model/callout-nodes.ts";
import {
  decode,
  encode,
  expand,
  fromMarks,
  toMarks,
  markNames,
  markTypeName,
  Aside,
  Blockquote,
  BulletList,
  Cell,
  CodeBlock,
  HeaderCell,
  Heading,
  LineBreak,
  ListItem,
  OrderedList,
  PagesForeignMarks,
  Paragraph,
  Table,
  TableRow,
  TaskList,
} from "./wordgard-model.ts";
import { projectChanges } from "./wordgard-projection.ts";
import {
  projectionAt,
  projectionStep,
  publishedProjection,
  synced,
} from "./wordgard-projection-state.ts";
import { markExpand } from "../model/marks.ts";
import { updateSpansExactly } from "../model/richtext-format.ts";
import { stampMarks, stampSpans } from "../model/schema-features.ts";

export type Change = import("wordgard/doc").ChangeSet.Change;
export type WGDoc = import("wordgard/doc").Plot.Doc;
export type Pos = import("wordgard/doc").Pos;
export type PosPlot = import("wordgard/doc").Pos.Plot;
export type TransactionSpec = import("wordgard/state").Transaction.Spec;
export type Wordgard = import("wordgard/editor").Wordgard;
type ClientDoc = import("../sync/client.ts").ClientDoc;
export type PageDoc = import("../types/pages.d.ts").PageDoc;
export type BindingProjectionEvent = import("./wordgard-projection-state.ts").ProjectionEvent<
  BlockProjection,
  InsertedCheck[]
>;
export type ProjectionMap = { wgToAm: number[]; amToWg: number[] };
export type BlockProjection = {
  doc: WGDoc;
  map: ProjectionMap;
  lossy: boolean;
  newer?: boolean;
  adjusted?: boolean;
};
export type InsertedCheck = { at: number; text: string };
export type ChangeOpRange = { hash: string; actor: string; startOp: number; maxOp: number };
export type BindingChangeEvent = {
  before: BlockProjection;
  after: BlockProjection;
  nativeBefore: ClientDoc | undefined;
  nativeAfter: ClientDoc;
  readonly changes: ChangeSet;
  remote: boolean;
  actors: string[];
  hashes: string[];
  changeOps: ChangeOpRange[];
};
export type ReplicaChangeEvent = {
  patchInfo?: { before?: ClientDoc; after?: ClientDoc };
  before?: ClientDoc;
  after?: ClientDoc;
  patches?: A.Patch[];
  remote?: boolean;
  catchUp?: boolean;
};
export type BindingReplica = {
  readonly doc: A.Doc<PageDoc> | PageDoc;
  observeChange(listener: (event: ReplicaChangeEvent) => void): () => void;
  change(fn: A.ChangeFn<PageDoc>): void | Promise<void>;
};

// Enter inserts LineBreak leaves, while Wordgard's code clipboard parser can
// insert text containing newlines. Keep one editor representation before local
// transactions reach the native binding. Correction skips remote transactions;
// decode already normalizes those and the native source remains ordinary text.
// Code text also carries no marks: Markdown fences and the shared codec can't
// express formatting inside code.
// Mark changes only: replacing the text would create new Automerge characters
// and detach comments and cursors anchored there. A newline becomes a
// LineBreak leaf through its own one-character replacement, and mark removals
// skip those characters so the two kinds of change never overlap.

const unmark = (from: number, text: string, marks: readonly Mark[]): Change[] =>
  marks.length
    ? text
        .split("\n")
        .flatMap((part, i, parts) => {
          const start = from + parts.slice(0, i).reduce((n, p) => n + p.length + 1, 0);
          return part ? [{ from: start, to: start + part.length }] : [];
        })
        .flatMap((range) => marks.map((mark) => ({ ...range, remove: mark })))
    : [];

const normalizeCode = (position: PosPlot): Change[] | null => {
  const changes: Change[] = [];
  let from = position.start;
  for (const child of position.node.content) {
    if (child.isText) {
      const text = String(child.param);
      for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1))
        changes.push({ from: from + i, to: from + i + 1, insert: [LineBreak] });
      changes.push(...unmark(from, text, child.marks));
    }
    from += child.length;
  }
  return changes.length ? changes : null;
};

export const wordgardCodeNewlines = [
  Correction.onContent(CodeBlock, normalizeCode),
  Correction.onContent(DisplayMath, normalizeCode),
  // onContent sees inserted text; onMarks sees marks added to existing text.
  Correction.onMarks(Leaf.Text, (position) =>
    position.node.isText &&
    position.node.marks.length &&
    (position.parent?.node.type === CodeBlock.type ||
      position.parent?.node.type === DisplayMath.type)
      ? unmark(position.before, String(position.node.param), position.node.marks)
      : null,
  ),
];

/**
 * Value equality for Automerge mark values (primitives, Dates, Uint8Arrays).
 */
function sameMarkValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (a instanceof Uint8Array && b instanceof Uint8Array)
    return a.byteLength === b.byteLength && a.every((byte, i) => byte === b[i]);
  return false;
}

/**
 * Whether `marks` already cover every offset of `[start, end)` with `name` set
 * to `value`, with no gaps and no conflicting overlapping values. When true
 * right after `A.splice`, Automerge already inherited the mark on the newly
 * inserted text, so calling `A.mark` again would append two redundant mark ops
 * per keystroke and make subsequent `A.marks()` scans quadratically slower.
 * Note: `A.Mark` exposes only `{ name, value, start, end }`, not the covering
 * op's `expand` mode, so skipping assumes stored marks use the registry's
 * expand rule.
 */
function rangeCoveredByMark(
  marks: readonly A.Mark[],
  name: string,
  value: A.MarkValue,
  start: number,
  end: number,
): boolean {
  if (end <= start) return true;
  let full = false;
  let spans: A.Mark[] | undefined;
  for (const mark of marks) {
    if (mark.name !== name || mark.end <= start || mark.start >= end) continue;
    if (!sameMarkValue(mark.value, value)) return false;
    if (mark.start <= start && mark.end >= end) {
      full = true;
    } else if (!full) {
      (spans ??= []).push(mark);
    }
  }
  if (full) return true;
  if (!spans || spans.length <= 1) return false;
  spans.sort((left, right) => left.start - right.start);
  let covered = start;
  for (const mark of spans) {
    if (mark.start > covered) return false;
    if (mark.end > covered) covered = mark.end;
    if (covered >= end) return true;
  }
  return false;
}

// A readable mark replaces a stored value of the same name this build can't
// read (PagesForeignMarks): applying bold over a stored `strong: "yes"`
// stores `strong: true`. The foreign mark loses that name's entry and keeps
// its others; with none left it goes. Removing the readable mark later
// brings nothing back. encode (toMarks) then never sees both for one name.
// The stored names a mark writes, or none for a mark encode doesn't write
// (a code block's language).

const namesOf = (mark: Mark): string[] => {
  try {
    return markNames(mark);
  } catch {
    return [];
  }
};

export const wordgardForeignMarks = Correction.onMarks(Leaf.Text, (position) => {
  const { marks } = position.node;
  const foreign = PagesForeignMarks.isInSet(marks);
  if (!foreign) return null;
  const foreignValue = foreign.value;
  const named = new Set(marks.filter((mark) => mark !== foreign).flatMap(namesOf));
  const kept = Object.entries(foreignValue).filter(([name]) => !named.has(name));
  if (kept.length === Object.keys(foreignValue).length) return null;
  const range = { from: position.before, to: position.before + position.node.length };
  return kept.length
    ? { ...range, add: PagesForeignMarks.of(Object.fromEntries(kept)) }
    : { ...range, remove: foreign };
});

// Shift+Enter. A hard break is a native block marker, which can't carry
// marks, so insert an unmarked break and keep the active marks on the cursor
// for the text typed after it. Wordgard's command copies them onto the break.

export const insertPlainLineBreak = (target: { state: GardState }): false | TransactionSpec => {
  const { state } = target;
  if (state.readOnly) return false;
  const brk = state.doc.schema.lineBreak;
  if (!brk || !state.doc.schema.canContain(state.sel.from.parent.node.type, brk.type))
    return insertLineBreak(target, null);
  const { from, to } = state.selection;
  const changes = ChangeSet.create(state.doc, { from, to, fit: [brk] });
  const pos = changes.findInserted((node) => node.type === brk.type);
  return {
    changes,
    selection: GardSelection.Text.create({
      anchor: pos == null ? from : pos + 1,
      marks: state.sel.activeMarks,
    }),
    scrollIntoView: true,
    userEvent: "insert.linebreak",
  };
};

// Pages stores ordered items without a start-number attribute. Normalize the
// editable list tag before encoding, including upstream input rules and paste.
export const wordgardListStarts = Correction.onContent(OrderedList, (position) =>
  position.node.tag.param === 1
    ? null
    : {
        from: position.before,
        to: position.before + 1,
        insert: [OrderedList.of(1).withMarks(position.node.tag.marks)],
      },
);

// Pages stores a list as the parents of its items' textblocks, with nothing
// between one list and the next. Two lists of one type side by side are
// stored, and decode, as one list. Join them in the editor's tree before
// encoding: a paste of sibling <ul> elements, or a deletion between two
// lists, would otherwise leave a tree the Page can't reproduce.
// OrderedList takes a start number, so the export is its type; the others
// are singleton tags.
const JOINED_LISTS: readonly unknown[] = [BulletList.type, OrderedList, TaskList.type];

export const wordgardListJoins = Correction.onChildList(Node.Group.Plot, (position) => {
  const changes: Change[] = [];
  let at = position.start,
    previous: import("wordgard/doc").Node | null = null;
  for (const child of position.node.content) {
    // The first list's end token and the second's tag sit either side of `at`.
    if (previous && child.type === previous.type && JOINED_LISTS.includes(child.type))
      changes.push({ from: at - 1, to: at + 1 });
    previous = child;
    at += child.length;
  }
  return changes.length ? changes : null;
});

// Where an editor position lands after a binding change event. Positions are
// carried through native Automerge cursors, so they follow characters rather
// than a projection diff. A caret sticks to the code point before it (see
// model/sticky-caret.ts). Selection ends, and a caret with no character
// before it, stick to the character after them.

export function remoteEditorPosition(
  event: Pick<BindingChangeEvent, "before" | "after" | "nativeBefore" | "nativeAfter">,
  path: readonly string[],
  pos: number,
  { caret = false }: { caret?: boolean } = {},
): number {
  const { before, after, nativeBefore, nativeAfter } = event;
  const index = before.map.wgToAm[pos];

  const textOf = (doc: unknown): string => {
    let current: unknown = doc;
    for (const key of path) {
      if (current && typeof current === "object") {
        current = (current as Record<string, unknown>)[key];
      } else {
        current = undefined;
        break;
      }
    }
    return typeof current === "string" ? current : "";
  };
  const nativePath = [...path] as A.Prop[];
  let offset;
  const sticky =
    caret && index > 0 && nativeBefore
      ? stickyCaret(nativeBefore, nativePath, textOf(nativeBefore), index)
      : null;
  if (sticky) {
    offset = stickyCaretPosition(nativeAfter, nativePath, textOf(nativeAfter), sticky);
  } else {
    const cursor = A.getCursor(nativeBefore as A.Doc<PageDoc>, nativePath, index, "after");
    offset = A.getCursorPosition(nativeAfter, nativePath, cursor);
  }
  return after.map.amToWg[offset] ?? after.doc.length - 1;
}

// Undo history for one editor, in a compartment so a rejected local
// transaction can drop it. A rejected change stays in the history even though
// the Page never accepted it, and undoing it would apply its inverse to the
// restored document.
export function wordgardHistory() {
  const slot = GardState.Compartment.define();
  return {
    extension: slot.of(history()),
    // Separate transactions: reinstalling history in the same transaction
    // keeps the existing field value.
    reset: () => [slot.reconfigure([]), slot.reconfigure(history())],
  };
}

// Commit local editor transactions through the binding. A rejected
// transaction rolls back inside replica.change, so the Page keeps its last
// accepted state. Put the editor back on that projection, reset its undo
// history, and rethrow so the caller can show the error.

export function commitEditorTransactions(
  editor: Pick<Wordgard, "state" | "dispatch">,
  binding: { readonly current: BlockProjection; applyEditorTransaction(tr: Transaction): void },
  transactions: readonly Transaction[],
  {
    annotations = [],
    undoHistory = null,
  }: {
    annotations?: readonly Transaction.Annotation<unknown>[];
    undoHistory?: ReturnType<typeof wordgardHistory> | null;
  } = {},
) {
  try {
    for (const tr of transactions)
      if (!tr.annotation(Transaction.remote)) binding.applyEditorTransaction(tr);
  } catch (error) {
    editor.dispatch({
      changes: projectChanges(editor.state.doc, binding.current.doc),
      annotations: [...annotations, history.isolate.of(true)],
    });
    for (const effects of undoHistory?.reset() ?? []) editor.dispatch({ effects, annotations });
    throw error;
  }
}

const isTextToken = (token: Token): token is Leaf =>
  token.tokenType === Token.Type.Node && token.isText;

const isLineBreakToken = (token: Token): token is Leaf =>
  token.tokenType === Token.Type.Node && token.type === LineBreak.type;

const textOnly = (tokens: Iterable<Token>): boolean => [...tokens].every(isTextToken);

/**
 * Native block-marker ancestry for an inline position in `doc`, matching
 * `encode` in `model/wordgard-doc.ts`, or null for an unsupported ancestor.
 */
function nativeAncestry(doc: WGDoc, pos: number): string[] | null {
  const parents: string[] = [];
  for (let level: PosPlot | null = doc.resolve(pos).parent; level?.parent; level = level.parent) {
    const { type } = level.node;
    if (type === BulletList.type || type === OrderedList || type === TaskList.type) continue;
    if (type === ListItem.type) {
      const listType = level.parent.node.type;
      if (listType === TaskList.type) parents.push("task-list-item");
      else if (listType === BulletList.type) parents.push("unordered-list-item");
      else if (listType === OrderedList) parents.push("ordered-list-item");
      else return null;
    } else if (type === Paragraph.type) parents.push("paragraph");
    else if (type === Heading) parents.push("heading");
    else if (type === CodeBlock.type) parents.push("code-block");
    else if (type === DisplayMath.type) parents.push("display-math");
    else if (type === Blockquote.type) parents.push("blockquote");
    else if (type === Callout.type) parents.push("callout");
    else if (type === Aside.type) parents.push("aside");
    else if (type === Table.type) parents.push("table");
    else if (type === TableRow.type) parents.push("table-row");
    else if (type === Cell.type) parents.push("table-cell");
    else if (type === HeaderCell.type) parents.push("table-header");
    else return null;
  }
  return parents.length ? parents.reverse() : null;
}

// Characters decode draws as something other than text: a newline becomes a
// LineBreak leaf, and U+FFFC stands for a node.
const SPECIAL_TEXT = /[\n\uFFFC]/;

const inlineParent = (pos: Pos) => !!pos.parent.node.type.spec.inlineContent;
// Automerge won't split a surrogate pair, so a native splice there lands
// elsewhere than the editor's.

const splitsPair = (doc: WGDoc, pos: number): boolean => {
  const before = doc.resolve(pos).nodeBefore;
  return !!before?.isText && /[\uD800-\uDBFF]$/.test(String(before.param));
};
/**
 * Whether the textblock holding editor position `pos` opens with a native
 * marker of its own: false for unmarked text, which only a merge leaves.
 */
function ownMarker({ doc, map }: Pick<BlockProjection, "doc" | "map">, pos: number): boolean {
  const level = doc.resolve(pos).parent;
  if (!level?.parent || !level.node.type.spec.inlineContent) return true;
  return map.wgToAm[level.before + 1] > map.wgToAm[level.before];
}
/**
 * Whether every textblock the editor range `[from, to]` touches opens with
 * a native marker of its own (ownMarker).
 */
function rangeMarked(
  projection: Pick<BlockProjection, "doc" | "map">,
  from: number,
  to: number,
): boolean {
  if (!ownMarker(projection, from) || !ownMarker(projection, to)) return false;
  let marked = true;
  projection.doc.iterate(from, to, (node, pos) => {
    if (node.isPlot && node.inlineContent && !ownMarker(projection, pos + 1)) marked = false;
  });
  return marked;
}
/**
 * `spans` with the native ranges `[from, to)` (ascending, disjoint) cut out.
 */
function withoutRanges(spans: readonly A.Span[], ranges: readonly [number, number][]): A.Span[] {
  const out: A.Span[] = [];
  let at = 0;
  for (const span of spans) {
    if (span.type === "text") {
      let kept = "";
      for (let i = 0; i < span.value.length; i++)
        if (!ranges.some(([from, to]) => at + i >= from && at + i < to)) kept += span.value[i];
      if (kept) out.push({ ...span, value: kept });
      at += span.value.length;
    } else {
      if (!ranges.some(([from, to]) => at >= from && at < to)) out.push(span);
      at++;
    }
  }
  return out;
}

const plainValue = (value: unknown) =>
  JSON.stringify(value, (_key, item) => {
    if (A.isImmutableString(item)) return String(item);
    if (item && typeof item === "object" && !Array.isArray(item))
      return Object.fromEntries(
        Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      );
    return item;
  });
/**
 * Whether two span lists store the same content: adjacent text runs with
 * the same marks are one run.
 */
export function sameSpans(a: readonly A.Span[], b: readonly A.Span[]): boolean {
  const runs = (spans: readonly A.Span[]) => {
    const out: (
      | { type: "text"; value: string; marks: string }
      | { type: string; value: string }
    )[] = [];
    for (const span of spans) {
      if (span.type !== "text") out.push({ type: span.type, value: plainValue(span.value) });
      else if (span.value) {
        const marks = plainValue(span.marks ?? {});
        const last = out.at(-1);
        if (last && last.type === "text" && "marks" in last && last.marks === marks)
          last.value += span.value;
        else out.push({ type: "text", value: span.value, marks });
      }
    }
    return JSON.stringify(out);
  };
  return runs(a) === runs(b);
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function nativeBlock(doc: ClientDoc | null | undefined, id: string) {
  const block = doc && record(doc.blocks) ? doc.blocks[id] : undefined;
  return record(block) ? block : undefined;
}

const nativeLength = (doc: ClientDoc, id: string) =>
  String(nativeBlock(doc, id)?.richText ?? "").length;

/**
 * Position maps after replacing editor range `[from, to)` with `length`
 * characters of text, where the replaced range and the new text are plain
 * text: one editor position per native index.
 */
export function spliceProjectionMap(
  { wgToAm, amToWg }: ProjectionMap,
  from: number,
  to: number,
  length: number,
): ProjectionMap {
  const start = wgToAm[from],
    end = wgToAm[to],
    shift = length - (to - from),
    nextWgToAm = wgToAm.slice(0, from),
    nextAmToWg = amToWg.slice(0, start);
  for (let i = 0; i < length; i++) {
    nextWgToAm.push(start + i);
    nextAmToWg.push(from + i);
  }
  for (let i = to; i < wgToAm.length; i++) nextWgToAm.push(wgToAm[i] + shift);
  for (let i = end; i < amToWg.length; i++) nextAmToWg.push(amToWg[i] + shift);
  return { wgToAm: nextWgToAm, amToWg: nextAmToWg };
}

// The editor position where decode would draw text inserted at native
// `index`, or null when it would land outside a textblock (decode would
// draw it as unmarked text). Text inserted before a block marker, or at the
// end, joins the content before it: the first editor position sharing that
// native index.

function insertionPoint(doc: WGDoc, map: ProjectionMap, index: number): number | null {
  let pos = map.amToWg[index];
  if (pos === undefined || map.wgToAm[pos] !== index) return null;
  const at = doc.resolve(pos);
  if (!(inlineParent(at) && at.nodeAfter)) while (pos > 0 && map.wgToAm[pos - 1] === index) pos--;
  return inlineParent(doc.resolve(pos)) ? pos : null;
}

/**
 * Apply Automerge text patches to a decoded block without reading it again.
 * Handles plain-text insertions and deletions inside textblocks; returns null
 * for anything else (marks, block markers, newlines, unknown actions), and
 * the caller reads the block instead.
 */
export function applyTextPatches(
  projection: BlockProjection,
  patches: readonly A.Patch[],
  path: readonly string[],
): { projection: BlockProjection; changes: ChangeSet } | null {
  let { doc, map } = projection;

  let changes: ChangeSet | null = null;
  for (const patch of patches) {
    const at = patch.path;
    if (!Array.isArray(at)) return null;
    const shared = Math.min(at.length, path.length);
    if (!path.slice(0, shared).every((part, index) => part === at[index])) continue;
    const index = at[path.length];
    if (at.length !== path.length + 1 || typeof index !== "number") return null;

    let step: ChangeSet;
    try {
      if (patch.action === "del") {
        const length = patch.length ?? 1,
          from = map.amToWg[index],
          to = from + length;
        if (from === undefined || map.wgToAm[from] !== index || map.wgToAm[to] !== index + length)
          return null;
        if (!textOnly(doc.slice(from, to))) return null;
        step = ChangeSet.create(doc, { from, to });
        // An emptied paragraph of unmarked text has no marker to
        // keep it, and decode draws no paragraph for it.
        if (!step.apply(doc).resolve(from).parent.node.content.length) return null;
        map = spliceProjectionMap(map, from, to, 0);
      } else if (patch.action === "splice") {
        const text = patch.value;
        if (typeof text !== "string" || !text || SPECIAL_TEXT.test(text)) return null;
        const from = insertionPoint(doc, map, index);
        if (from === null) return null;
        // Code and display-math text carries no marks in the editor (see decode).
        const parentType = doc.resolve(from).parent.node.type;
        const marks =
          parentType === CodeBlock.type || parentType === DisplayMath.type
            ? Mark.none
            : fromMarks(
                Object.fromEntries(
                  Object.entries(patch.marks ?? {}).filter(([, value]) => value != null),
                ),
              );
        step = ChangeSet.create(doc, { from, insert: [Leaf.text(text, marks)] });
        map = spliceProjectionMap(map, from, from, text.length);
      } else return null;
    } catch {
      return null;
    }
    doc = step.apply(doc);
    changes = changes ? changes.compose(step) : step;
  }
  if (!changes) return null;
  // Applying the composed set to the starting tree gives the same object the
  // editor gets when it dispatches these changes (ChangeSet caches apply).
  return { projection: { doc: changes.apply(projection.doc), map, lossy: false }, changes };
}

// `encodeSpans` lets a test replace the encoder to force a failed write check.
// The editor always uses the current `encode`.
//
// The binding carries the decoded block forward through the projection
// lifecycle in wordgard-projection-state.ts. A whole-block read (A.spans +
// decode) happens when the projection can't be carried: on creation, when the
// heads moved without this binding seeing the change, for structural writes
// (once, as their check; twice on pure whole-node delete), and for remote
// patches applyTextPatches can't map. Plain local typing, inline formatting,
// single hard line breaks, and remote plain-text patches update the tree and
// position maps in place; a local write then checks the native length and the
// inserted text.
//
// `verify` makes every local write read the block: mark and format positions
// come from that read instead of offset arithmetic, and the result must equal
// the editor's tree. `trace` receives "local" and "remote" when a projection
// is carried without a read, and "read" for each whole-block read.

export function createWordgardBinding(
  replica: BindingReplica,
  id: string,
  {
    encodeSpans = encode,
    verify = false,
    trace = () => {},
  }: {
    encodeSpans?: typeof encode;
    verify?: boolean;
    trace?: (kind: "local" | "remote" | "read") => void;
  } = {},
) {
  const path = ["blocks", id, "richText"];

  const listeners: Set<(event: BindingChangeEvent) => void> = new Set();

  const read = (doc: ClientDoc): BlockProjection => {
    trace("read");
    return decode(A.spans(doc, path));
  };

  const touches = (at: unknown) =>
    Array.isArray(at) &&
    path.slice(0, Math.min(path.length, at.length)).every((part, index) => part === at[index]);

  let state: import("./wordgard-projection-state.ts").ProjectionState<
    BlockProjection,
    InsertedCheck[]
  > = synced(A.getHeads(replica.doc), read(replica.doc));

  const step = (event: BindingProjectionEvent) => (state = projectionStep(state, event));
  // A plain write's projection matches the Page when the native text has the
  // projected length and holds each inserted string where it was written.
  // (Reading the text after the change costs nothing: the document keeps it
  // materialized.)

  const holdsWrite = (
    doc: ClientDoc,
    projection: BlockProjection,
    inserted: readonly InsertedCheck[] | null,
  ): boolean => {
    if (!inserted) return true;
    const text = String(nativeBlock(doc, id)?.richText ?? "");
    return (
      text.length === projection.map.wgToAm.at(-1) &&
      inserted.every(({ at, text: value }) => text.startsWith(value, at))
    );
  };
  const stop = replica.observeChange((event) => {
    const nativeBefore = event.patchInfo?.before ?? event.before;
    const nativeAfter = event.patchInfo?.after ?? event.after;
    if (!nativeAfter) return;
    const patches = Array.isArray(event.patches) ? event.patches : null;
    const beforeHeads = nativeBefore ? A.getHeads(nativeBefore) : null,
      afterHeads = A.getHeads(nativeAfter);
    // A Pages session publishes the whole document stream. Only this canonical
    // text path (or an ancestor replacement) can change this editor projection;
    // the projection still describes the text after any other change.
    if (patches && !patches.some((patch) => touches(patch.path))) {
      step(
        beforeHeads
          ? { type: "advance", before: beforeHeads, after: afterHeads }
          : { type: "invalidate" },
      );
      return;
    }
    if (!nativeBlock(nativeAfter, id)) {
      step({ type: "invalidate" });
      return;
    }
    const before = publishedProjection(state);

    let changes: ChangeSet | null = null;
    if (!event.remote && state.type === "writing") {
      const checked = holdsWrite(nativeAfter, state.pending, state.check);
      if (checked && state.check) trace("local");
      step({ type: "commit", before: beforeHeads, after: afterHeads, checked });
    } else {
      const base = projectionAt(state, beforeHeads);
      const next = base && patches && !base.lossy ? applyTextPatches(base, patches, path) : null;
      if (next && next.projection.map.wgToAm.at(-1) === nativeLength(nativeAfter, id)) {
        trace("remote");
        changes = next.changes;
        step({
          type: "advance",
          before: beforeHeads,
          after: afterHeads,
          projection: next.projection,
        });
      } else step({ type: "invalidate" });
    }
    if (!projectionAt(state, afterHeads))
      step({ type: "read", heads: afterHeads, projection: read(nativeAfter) });
    const after = publishedProjection(state);
    // Project every remote patch, but only live edits need attribution.
    const remoteChanges =
      event.remote && !event.catchUp && nativeBefore
        ? A.getChangesMetaSince(nativeAfter, A.getHeads(nativeBefore))
        : [];
    const actors = [...new Set(remoteChanges.map((change) => change.actor))];
    // Change hashes name an edit even when one actor writes for several
    // people (the host writes every API agent's edit with its own actor).
    const hashes = remoteChanges.map((change) => change.hash);
    // Op ranges let a reader find which change wrote a given character.
    const changeOps = remoteChanges.map(({ hash, actor, startOp, maxOp }) => ({
      hash,
      actor,
      startOp,
      maxOp,
    }));
    // `changes` maps `before.doc` to `after.doc`. Remote text patches supply
    // it; otherwise the projection diff runs only when a listener reads it.

    const payload: BindingChangeEvent = {
      before,
      after,
      nativeBefore,
      nativeAfter,
      get changes() {
        return (changes ??= projectChanges(before.doc, after.doc));
      },
      remote: !!event.remote,
      actors,
      hashes,
      changeOps,
    };
    for (const listener of listeners) listener(payload);
  });
  return {
    get current() {
      return publishedProjection(state);
    },

    observe(listener: (event: BindingChangeEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    applyEditorTransaction(tr: Transaction) {
      if (!tr.docChanged || tr.annotation(Transaction.remote)) return;
      const heads = A.getHeads(replica.doc);
      let original = projectionAt(state, heads);
      if (!original) {
        original = read(replica.doc);
        // Publish the read, so a rejected transaction restores the editor to
        // the Page as it is.
        step({ type: "read", heads, projection: original });
      }
      const base = original;
      // The editor couldn't draw this block as stored because it holds
      // content from a newer build; any write would reshape what it left out.
      if (base.lossy && base.newer)
        throw Error("This block holds content from a newer version of Pages. Reload to edit it.");
      if (base.doc !== tr.startState.doc && !base.doc.eq(tr.startState.doc))
        throw Error("Wordgard editor is behind its Pages document");

      const replacements: {
        from: number;
        to: number;
        fromB: number;
        toB: number;
        inserted: readonly Token[];
      }[] = [];

      const formats: {
        from: number;
        to: number;
        add?: Record<string, A.MarkValue>;
        remove?: string[];
      }[] = [];
      // A block whose only problem is nesting a merge left (decode's
      // `adjusted`) is written through encode, which stores the tree the
      // editor drew.
      let structural = !!base.adjusted;
      // Whether the transaction changes any mark, including one that
      // `formats` can't hold (a node's mark, or foreign marks).
      let marksChanged = false;
      tr.changes.iterChanges(
        (from, to, fromB, toB, inserted) => {
          const removed = tr.startState.doc.slice(from, to);
          if (!textOnly([...inserted, ...removed])) structural = true;
          if (to - from !== base.map.wgToAm[to] - base.map.wgToAm[from]) structural = true;
          // An edit inside unmarked text (no marker opens its textblock; see
          // decode) is written through encode, which gives it its marker.
          if (!ownMarker(base, from)) structural = true;
          replacements.push({ from, to, fromB, toB, inserted });
        },
        (fromA, toA, from, to, modifications) => {
          if (modifications?.length) marksChanged = true;
          // Formatting inside unmarked text, or a selection that reaches
          // into it, is written through encode too, which marks it.
          if (modifications?.length && !rangeMarked(base, fromA, toA)) structural = true;
          for (const mod of modifications ?? []) {
            try {
              // Foreign marks pack multiple native keys. A typed removal or
              // replacement doesn't carry the old keys, which can differ
              // across this range. Encode the resulting spans in that case.
              if (mod.type === PagesForeignMarks) {
                structural = true;
                continue;
              }
              // What the modification leaves on unmarked text is the mark it
              // adds; a removal leaves nothing.
              const added = mod.apply(Mark.none);
              if (added.length) {
                formats.push({ from, to, add: toMarks(added) as Record<string, A.MarkValue> });
              } else {
                const name = markTypeName(mod.type);
                if (!name) structural = true;
                else formats.push({ from, to, remove: [name] });
              }
            } catch {
              structural = true;
            }
          }
        },
      );
      const tokenMarksRoundTrip = (token: Leaf, parentType: unknown): boolean => {
        if (!token.marks.length) return true;
        if (PagesForeignMarks.isInSet(token.marks)) return false;
        try {
          return (
            parentType !== CodeBlock.type &&
            parentType !== DisplayMath.type &&
            Mark.sameSet(fromMarks(toMarks(token.marks)), token.marks)
          );
        } catch {
          return false;
        }
      };
      // Plain typing and formatting: the native text decodes to exactly the
      // editor's tree, so the new projection is `tr.newDoc` with shifted
      // position maps. Inserted text and formatted runs must decode as the
      // same text with the same marks: well-formed UTF-16 (Automerge stores a
      // lone surrogate as U+FFFD), no newline or U+FFFC, marks that survive
      // the native codec, and none inside code.
      const plain =
        !verify &&
        !structural &&
        encodeSpans === encode &&
        replacements.every(
          (range) =>
            !splitsPair(tr.startState.doc, range.from) &&
            !splitsPair(tr.startState.doc, range.to) &&
            // An emptied textblock stays as long as its own marker does;
            // emptied unmarked text has none, and decode draws nothing for it.
            (tr.newDoc.resolve(range.fromB).parent.node.content.length > 0 ||
              ownMarker(base, range.from)) &&
            range.inserted.every((token) => {
              if (!isTextToken(token)) return false;
              const text = String(token.param);
              if (!text.isWellFormed() || SPECIAL_TEXT.test(text)) return false;
              return tokenMarksRoundTrip(token, tr.newDoc.resolve(range.fromB).parent.node.type);
            }),
        ) &&
        formats.every((format) => {
          if (format.to <= format.from) return true;
          if (splitsPair(tr.newDoc, format.from) || splitsPair(tr.newDoc, format.to)) return false;
          const parentType = tr.newDoc.resolve(format.from).parent.node.type;
          if (parentType === CodeBlock.type || parentType === DisplayMath.type) return false;
          if (tr.newDoc.resolve(format.to).parent.node.type !== parentType) return false;
          for (const token of tr.newDoc.slice(format.from, format.to)) {
            if (!isTextToken(token)) return false;
            if (!tokenMarksRoundTrip(token, parentType)) return false;
          }
          return true;
        });
      // Single hard line break inside a marked textblock: write one block
      // marker (or "\n" in code/display-math) directly and shift the map 1:1
      // without re-encoding the whole block. Verification must make the same
      // write, then decode it independently. Re-encoding can materialize an
      // unrelated implicit paragraph and change the Automerge history.
      // It writes nothing but the break, so a transaction that also changes a
      // mark goes through encode.
      const singleLineBreak = (() => {
        if (
          !structural ||
          base.adjusted ||
          encodeSpans !== encode ||
          marksChanged ||
          replacements.length !== 1
        )
          return null;
        const range = replacements[0];
        if (range.inserted.length !== 1 || !isLineBreakToken(range.inserted[0])) return null;
        if (range.inserted[0].marks.length > 0) return null;
        if (!ownMarker(base, range.from)) return null;
        if (range.to - range.from !== base.map.wgToAm[range.to] - base.map.wgToAm[range.from])
          return null;
        if (!textOnly(tr.startState.doc.slice(range.from, range.to))) return null;
        if (splitsPair(tr.startState.doc, range.from) || splitsPair(tr.startState.doc, range.to))
          return null;
        const parents = nativeAncestry(tr.newDoc, range.fromB);
        if (!parents) return null;
        const top = parents[parents.length - 1];
        return {
          range,
          parents,
          code: top === "code-block" || top === "display-math",
        };
      })();
      // Replacements are text for text, so native offsets move one for one
      // with editor positions: this maps a position in `tr.newDoc` to the
      // native index after the splices.

      const shiftedAt = (posB: number) => {
        let shift = 0;
        for (const range of replacements) {
          if (posB < range.fromB) break;
          if (posB <= range.toB) return base.map.wgToAm[range.from] + shift + posB - range.fromB;
          shift += range.toB - range.fromB - (range.to - range.from);
        }
        return base.map.wgToAm[posB - shift] + shift;
      };
      try {
        return replica.change((d) => {
          const stampable = d;
          let structuralProjection: BlockProjection | null = null;
          // Schema features this transaction's content needs join the Page's
          // stamp in the same change.
          if (singleLineBreak) {
            const { range, parents, code } = singleLineBreak;
            const from = base.map.wgToAm[range.from],
              to = base.map.wgToAm[range.to];
            if (code) {
              A.splice(d, path, from, to - from, "\n");
            } else {
              if (to > from) A.splice(d, path, from, to - from);
              A.splitBlock(d, path, from, {
                type: new A.ImmutableString("hard-break"),
                parents: parents.map((p) => new A.ImmutableString(p)),
                attrs: {},
                isEmbed: true,
              });
            }
          } else if (structural) {
            const spans = encodeSpans(tr.newDoc);
            // A deletion that removes whole nodes (Backspace in an empty
            // paragraph, a selection across nodes) deletes exactly the
            // native characters it covers when that leaves the encoded
            // spans. Rewriting through updateSpans instead could delete a
            // neighbour's marker with the same value and keep the removed
            // node's: the neighbour's node id and anything anchored to the
            // removed node would then move.

            const deleted: [number, number][] | null =
              !formats.length &&
              replacements.length > 0 &&
              replacements.every((range) => range.toB === range.fromB)
                ? replacements.map((range) => [
                    base.map.wgToAm[range.from],
                    base.map.wgToAm[range.to],
                  ])
                : null;
            if (verify) trace("read");
            if (deleted && sameSpans(withoutRanges(A.spans(d, path), deleted), spans)) {
              for (const [from, to] of [...deleted].reverse()) A.splice(d, path, from, to - from);
              structuralProjection = decode(A.spans(d, path));
            } else {
              structuralProjection = decode(updateSpansExactly(d, path, spans, expand));
              if (!structuralProjection.doc.eq(tr.newDoc)) {
                // A structural rewrite can leave text behind. Retry against
                // the new native layout, which retains the surviving markers.
                structuralProjection = decode(updateSpansExactly(d, path, spans, expand));
              }
            }
            stampSpans(stampable, spans);
          } else {
            const written: Set<string> = new Set();
            for (const range of [...replacements].reverse()) {
              const from = base.map.wgToAm[range.from],
                to = base.map.wgToAm[range.to];
              A.splice(
                d,
                path,
                from,
                to - from,
                range.inserted
                  .map((token) => (isTextToken(token) ? String(token.param) : ""))
                  .join(""),
              );
            }
            const spliced = verify ? read(d).map : null;

            const nativeAt: (posB: number) => number = spliced
              ? (posB) => spliced.wgToAm[posB]
              : shiftedAt;
            const hasInsertedText = replacements.some((range) =>
              range.inserted.some((token) => isTextToken(token) && String(token.param).length > 0),
            );
            const splicedMarks = hasInsertedText ? A.marks(d, path) : [];
            for (const range of replacements) {
              let pos = nativeAt(range.fromB);
              for (const token of range.inserted) {
                if (!isTextToken(token)) continue;
                const length = String(token.param).length;
                if (length <= 0) continue;
                const desired = toMarks(token.marks) as Record<string, A.MarkValue>;
                const present = splicedMarks
                  .filter((mark) => mark.start < pos + length && mark.end > pos)
                  .map((mark) => mark.name);
                const names = new Set([...Object.keys(desired), ...present]);
                for (const name of names) {
                  const markRange = { start: pos, end: pos + length, expand: markExpand(name) };
                  if (desired[name] !== undefined) {
                    // Skip redundant A.mark() when Automerge already inherited
                    // the exact mark value across [pos, pos + length]: re-marking
                    // every character in an expanding span adds two redundant mark
                    // ops per character, making repeated mark scans increasingly
                    // expensive. Note: under a concurrent unmark of the enclosing
                    // span, inherited typing follows that unmark rather than
                    // re-applying the mark on the newly typed character.
                    if (!rangeCoveredByMark(splicedMarks, name, desired[name], pos, pos + length)) {
                      A.mark(d, path, markRange, name, desired[name]);
                    }
                    written.add(name);
                  } else if (present.includes(name)) A.unmark(d, path, markRange, name);
                }
                pos += length;
              }
            }
            for (const format of formats) {
              const start = nativeAt(format.from),
                end = nativeAt(format.to);
              if (end <= start) continue;
              for (const name of format.remove ?? [])
                A.unmark(d, path, { start, end, expand: "both" }, name);
              for (const [name, value] of Object.entries(format.add ?? {})) {
                A.mark(d, path, { start, end, expand: markExpand(name) }, name, value);
                written.add(name);
              }
            }
            stampMarks(stampable, written);
          }

          let pending: BlockProjection;

          let inserted: InsertedCheck[] | undefined;
          if (singleLineBreak && !verify) {
            const { range, code } = singleLineBreak;
            const map = spliceProjectionMap(base.map, range.from, range.to, 1);
            pending = { doc: tr.newDoc, map, lossy: false };
            inserted = code ? [{ at: base.map.wgToAm[range.from], text: "\n" }] : [];
          } else if (plain) {
            const map = replacements.reduceRight(
              (result, range) =>
                spliceProjectionMap(result, range.from, range.to, range.toB - range.fromB),
              base.map,
            );
            pending = { doc: tr.newDoc, map, lossy: false };
            inserted = replacements.map((range) => ({
              at: shiftedAt(range.fromB),
              text: range.inserted
                .map((token) => (isTextToken(token) ? String(token.param) : ""))
                .join(""),
            }));
          } else {
            const checked = structuralProjection ?? read(d);
            if (!checked.doc.eq(tr.newDoc)) {
              step({ type: "invalidate" });
              throw Error("Wordgard operation did not reproduce its native Pages projection");
            }
            // The editor's own tree, so the next event's identity check holds.
            pending = { ...checked, doc: tr.newDoc };
            if (!verify && structuralProjection) inserted = [];
          }
          step({ type: "begin", heads, pending, check: inserted });
        });
      } finally {
        step({ type: "end" });
      }
    },
    destroy() {
      stop();
      listeners.clear();
    },
  };
}
