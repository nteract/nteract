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

/** Move `mark`, in place, through `length` characters inserted at `at`.
 * A range takes in text inserted strictly inside it and moves with text
 * inserted at or before its start. A gap stays with the character before
 * it, so text inserted into the gap goes after it. */
export function afterInsert(mark: Mark, at: number, length: number): void {
  if (isGap(mark) ? at >= mark.start : at >= mark.end) return;
  if (at <= mark.start) mark.start += length;
  mark.end += length;
}

/** Move `mark`, in place, through the deletion of the `length` characters
 * from `at`. A range shrinks. One whose characters are all deleted, or a
 * gap whose character before it is deleted, collapses to the gap at `at`:
 * what it edited is gone, and it still counts only inside a node that
 * survived. */
export function afterDelete(mark: Mark, at: number, length: number): void {
  if (mark.end <= at) return;
  const move = (x: number) => (x <= at ? x : x >= at + length ? x - length : at);
  const lost = isGap(mark) ? mark.start <= at + length : move(mark.start) === move(mark.end);
  mark.start = move(mark.start);
  mark.end = move(mark.end);
  if (lost) mark.collapsed = true;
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

/** Add `mark`, a patch's own and never collapsed, to `marks` in place. It
 * absorbs the same observation's marks it touches, so typing one character
 * at a time holds one mark. */
function addMark(marks: Mark[], mark: Mark) {
  for (let i = marks.length - 1; i >= 0; i--) {
    const other = marks[i];
    if (other.observation !== mark.observation || !touching(other, mark)) continue;
    mark.start = Math.min(mark.start, other.start);
    mark.end = Math.max(mark.end, other.end);
    marks.splice(i, 1);
    // The grown mark may now touch one passed over.
    i = marks.length;
  }
  marks.push(mark);
}

/** Remove the oldest mark of `marks` and answer its observation. Marks
 * are appended in commit order, so the first of the lowest observation is
 * the oldest. */
function dropOldest(marks: Mark[]): number {
  let oldest = 0;
  for (let i = 1; i < marks.length; i++)
    if (marks[i].observation < marks[oldest].observation) oldest = i;
  return marks.splice(oldest, 1)[0].observation;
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
        if (edit.type === "replace") {
          // Positions in the old text name nothing in the new one. Marking
          // the whole block instead would credit this observation with
          // nodes later commits add to it.
          this.#size -= this.#blocks.get(edit.block)?.length ?? 0;
          this.#blocks.delete(edit.block);
          continue;
        }
        edited = true;
        const marks = this.#blocks.get(edit.block) ?? [];
        this.#blocks.set(edit.block, marks);
        const before = marks.length;
        if (edit.type === "insert") {
          for (const held of marks) afterInsert(held, edit.at, edit.length);
          addMark(marks, mark(edit.at, edit.at + edit.length, observation));
          // A marker inside a node splits it: the text before the marker
          // keeps the old node and loses its tail. From patches alone that
          // can't be told from a marker at a node's end, so either way the
          // gap before the marker counts too.
          if (edit.opens) addMark(marks, mark(edit.at, edit.at, observation));
        } else if (edit.type === "delete") {
          for (const held of marks) afterDelete(held, edit.at, edit.length);
          addMark(marks, mark(edit.at, edit.at, observation));
        } else addMark(marks, mark(edit.start, edit.end, observation));
        this.#size += marks.length - before;
        while (marks.length > this.#limits.block) {
          dropped = newest(dropped, dropOldest(marks));
          this.#size--;
        }
      }
    if (this.#size > this.#limits.total)
      dropped = newest(dropped, this.#dropOldest(this.#size - this.#limits.total));
    return { edited, dropped };
  }

  /** Drop every mark of an observation `keep` refuses. */
  forget(keep: (observation: number) => boolean) {
    for (const [block, marks] of this.#blocks) {
      if (marks.every((held) => keep(held.observation))) continue;
      const kept = marks.filter((held) => keep(held.observation));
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

  /** Drop the `count` oldest marks across blocks, sorting once; answer the
   * newest observation dropped. */
  #dropOldest(count: number): number | undefined {
    const oldest = [...this.#blocks.values()]
      .flat()
      .sort((a, b) => a.observation - b.observation)
      .slice(0, count);
    const gone = new Set(oldest);
    for (const [block, marks] of this.#blocks) {
      const kept = marks.filter((held) => !gone.has(held));
      if (kept.length) this.#blocks.set(block, kept);
      else this.#blocks.delete(block);
    }
    this.#size -= gone.size;
    return oldest.at(-1)?.observation;
  }
}

const mark = (start: number, end: number, observation: number): Mark => ({
  start,
  end,
  observation,
});

const newest = (a: number | undefined, b: number | undefined) =>
  a === undefined ? b : b === undefined ? a : Math.max(a, b);
