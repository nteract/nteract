// Edited positions in a Page's rich-text blocks, kept from commit patches
// alone. The Page host's change listener hands every commit that writes
// `blocks` to ActiveNodes.changed with its patches and no document
// (worker/active-nodes.ts says why), so nothing here reads one. A position is
// an index into a block's `richText` as it stands after the last patch
// recorded, which is the live document's text: the listener sees every such
// commit, in order.
import type * as A from "@automerge/automerge/slim";

/** What one observation edited in one block: the characters `[start, end)`,
 * or, when `start === end`, the gap a deletion left at `start`. A gap
 * belongs to the character before it. A `collapsed` gap is a range whose
 * characters a later patch deleted, not a deletion of its own. */
export type Mark = { start: number; end: number; observation: number; collapsed?: true };

/** One patch, reduced to what it did to a block's text. `touch` changed
 * characters in place: formatting, or a block marker's own fields. An
 * insert `opens` when it holds a block marker, which may split the node it
 * lands in. */
export type TextEdit =
  | { block: string; type: "insert"; at: number; length: number; opens: boolean }
  | { block: string; type: "delete"; at: number; length: number }
  | { block: string; type: "touch"; start: number; end: number }
  | { block: string; type: "replace" };

/**
 * The text edits one patch makes. Only a block's `richText` counts: the
 * node fingerprints the hint stands for (`readFingerprint` in
 * model/native-read.ts) read nothing else of a block, so a block's
 * `position` (a move) is no edit. A patch on `["blocks", id]` or on
 * `["blocks", id, "richText"]` itself puts, deletes or conflicts the
 * block's map or text object: the block's text starts over, and the
 * patches after it insert the new text in full.
 */
export function textEdits(patch: A.Patch): TextEdit[] {
  const { path } = patch;
  if (path[0] !== "blocks" || typeof path[1] !== "string") return [];
  const block = path[1];
  if (path.length === 2) return [{ block, type: "replace" }];
  if (path[2] !== "richText") return [];
  if (path.length === 3) {
    if (patch.action === "mark")
      return patch.marks
        .filter(({ start, end }) => end > start)
        .map(({ start, end }) => ({ block, type: "touch", start, end }));
    if (patch.action === "unmark")
      return patch.end > patch.start
        ? [{ block, type: "touch", start: patch.start, end: patch.end }]
        : [];
    return [{ block, type: "replace" }];
  }
  const index = path[3];
  if (typeof index !== "number") return [];
  // Deeper paths are a block marker's own fields (its type, a heading's
  // level): the marker character is edited in place.
  if (path.length > 4) return [{ block, type: "touch", start: index, end: index + 1 }];
  if (patch.action === "splice")
    return [{ block, type: "insert", at: index, length: patch.value.length, opens: false }];
  if (patch.action === "insert")
    return [
      {
        block,
        type: "insert",
        at: index,
        length: patch.values.length,
        opens: patch.values.some((value) => value !== null && typeof value === "object"),
      },
    ];
  if (patch.action === "del")
    return [{ block, type: "delete", at: index, length: patch.length ?? 1 }];
  return [{ block, type: "touch", start: index, end: index + 1 }];
}

const isGap = (mark: Mark) => mark.start === mark.end;

/** `mark` after `length` characters are inserted at `at`. A range takes in
 * text inserted strictly inside it and moves with text inserted at or before
 * its start. A gap stays with the character before it, so text inserted
 * into the gap goes after it. */
export function afterInsert(mark: Mark, at: number, length: number): Mark {
  if (isGap(mark) ? at >= mark.start : at >= mark.end) return mark;
  if (at <= mark.start) return { ...mark, start: mark.start + length, end: mark.end + length };
  return { ...mark, end: mark.end + length };
}

/** `mark` after the `length` characters from `at` are deleted. A range
 * shrinks. One whose characters are all deleted, or a gap whose character
 * before it is deleted, collapses to the gap at `at`: what it edited is
 * gone, and it still counts only inside a node that survived. */
export function afterDelete(mark: Mark, at: number, length: number): Mark {
  const move = (x: number) => (x <= at ? x : x >= at + length ? x - length : at);
  const start = move(mark.start);
  const end = move(mark.end);
  if (start === mark.start && end === mark.end) return mark;
  const lost = isGap(mark) ? mark.start <= at + length : start === end;
  return lost ? { ...mark, start, end, collapsed: true } : { ...mark, start, end };
}

/** Whether `gap` lies inside or at the end of `range`: the character
 * before it is one of the range's. */
const holds = (range: Mark, gap: Mark) => range.start < gap.start && gap.start <= range.end;

/** Whether two marks of one observation cover one span between them. */
function touching(a: Mark, b: Mark): boolean {
  if (isGap(a) && isGap(b)) return a.start === b.start;
  if (isGap(a)) return holds(b, a);
  if (isGap(b)) return holds(a, b);
  return a.start <= b.end && b.start <= a.end;
}

/** The span two touching marks cover. Two gaps at one place are a
 * deletion's own gap when either is. */
const union = (a: Mark, b: Mark): Mark => ({
  start: Math.min(a.start, b.start),
  end: Math.max(a.end, b.end),
  observation: a.observation,
  ...(a.collapsed && b.collapsed && { collapsed: true }),
});

/** `marks` with `mark` added. The new mark absorbs the same observation's
 * marks it touches, so typing one character at a time holds one mark. */
export function addMark(marks: Mark[], mark: Mark): Mark[] {
  const own = (other: Mark) => other.observation === mark.observation;
  let merged = mark;
  let rest = marks;
  for (let grew = true; grew; ) {
    grew = false;
    const next: Mark[] = [];
    for (const other of rest) {
      if (own(other) && touching(other, merged)) {
        merged = union(other, merged);
        grew = true;
      } else next.push(other);
    }
    rest = next;
  }
  return [...rest, merged];
}

export type MarkLimits = { block: number; total: number };
export const MARK_LIMITS: MarkLimits = { block: 128, total: 1024 };

/**
 * Every block's marks, moved through each commit's patches. Observations
 * are numbered in commit order, so a lower number is an older one.
 */
export class EditMarks {
  readonly #blocks = new Map<string, Mark[]>();
  #size = 0;
  readonly #limits: MarkLimits;

  constructor(limits: MarkLimits = MARK_LIMITS) {
    this.#limits = limits;
  }

  get size() {
    return this.#size;
  }

  /**
   * Record one commit's patches as `observation`. Patches are sequential:
   * each index is in the text the patches before it left. So every mark
   * already held moves through a patch before the patch adds its own, and
   * the earlier marks and the new one then share that text. Answers whether
   * the commit left a mark, and the newest observation whose marks the caps
   * dropped.
   */
  record(patches: readonly A.Patch[], observation: number) {
    let edited = false;
    let dropped: number | undefined;
    for (const patch of patches)
      for (const edit of textEdits(patch)) {
        edited ||= edit.type !== "replace";
        const marks = this.#blocks.get(edit.block) ?? [];
        let next = marks;
        if (edit.type === "insert") {
          next = marks.map((mark) => afterInsert(mark, edit.at, edit.length));
          next = addMark(next, mark(edit.at, edit.at + edit.length, observation));
          // A marker inside a node splits it: the text before the marker
          // keeps the old node and loses its tail. From patches alone that
          // can't be told from a marker at a node's end, so either way the
          // gap before the marker counts too.
          if (edit.opens) next = addMark(next, mark(edit.at, edit.at, observation));
        } else if (edit.type === "delete") {
          next = marks.map((mark) => afterDelete(mark, edit.at, edit.length));
          next = addMark(next, mark(edit.at, edit.at, observation));
        } else if (edit.type === "touch") {
          next = addMark(marks, mark(edit.start, edit.end, observation));
        } else {
          // Positions in the old text name nothing in the new one. Marking
          // the whole block instead would credit this observation with nodes
          // later commits add to it.
          next = [];
        }
        this.#size += next.length - marks.length;
        this.#blocks.set(edit.block, next);
        if (next.length > this.#limits.block)
          dropped = newest(dropped, this.#drop([edit.block], next.length - this.#limits.block));
      }
    if (this.#size > this.#limits.total)
      dropped = newest(dropped, this.#drop(this.#blocks.keys(), this.#size - this.#limits.total));
    return { edited, dropped };
  }

  /** Drop every mark of an observation `keep` refuses. */
  forget(keep: (observation: number) => boolean) {
    for (const [block, marks] of this.#blocks) {
      const kept = marks.filter((mark) => keep(mark.observation));
      this.#size -= marks.length - kept.length;
      if (kept.length) this.#blocks.set(block, kept);
      else this.#blocks.delete(block);
    }
  }

  /** Hand over every block's marks and hold none. */
  take(): Map<string, Mark[]> {
    const blocks = new Map(this.#blocks);
    this.#blocks.clear();
    this.#size = 0;
    return blocks;
  }

  /** Drop the `count` oldest marks of `blocks`; answer the newest
   * observation dropped. */
  #drop(blocks: Iterable<string>, count: number): number | undefined {
    const held = [...blocks].flatMap((block) =>
      (this.#blocks.get(block) ?? []).map((mark) => ({ block, mark })),
    );
    const oldest = held.sort((a, b) => a.mark.observation - b.mark.observation).slice(0, count);
    const gone = new Set(oldest.map(({ mark }) => mark));
    for (const block of new Set(oldest.map(({ block }) => block))) {
      const kept = this.#blocks.get(block)!.filter((mark) => !gone.has(mark));
      if (kept.length) this.#blocks.set(block, kept);
      else this.#blocks.delete(block);
    }
    this.#size -= gone.size;
    return oldest.at(-1)?.mark.observation;
  }
}

const mark = (start: number, end: number, observation: number): Mark => ({
  start,
  end,
  observation,
});

const newest = (a: number | undefined, b: number | undefined) =>
  a === undefined ? b : b === undefined ? a : Math.max(a, b);
