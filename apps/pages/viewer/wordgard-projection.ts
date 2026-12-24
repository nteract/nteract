// Adapted from rgbkrk/wordgard-automerge c9c6ea8 (BSD-3-Clause).
import { diffArrays } from "diff";
import { Leaf, Plot, ChangeSet } from "wordgard/doc";

export type Mark = import("wordgard/doc").Mark;
export type WGNode = import("wordgard/doc").Node;
export type Token = import("wordgard/doc").Token;
export type TextUnit = {
  key: string;
  token: Token;
  length: number;
  marks: readonly Mark[];
  text: true;
};
export type NodeUnit = {
  token: Leaf | Plot.Tag | typeof Plot.End;
  length: number;
  text?: false;
  key?: undefined;
};
export type ProjectionUnit = TextUnit | NodeUnit;

function visitNode(node: WGNode, result: ProjectionUnit[]) {
  if (node.isText)
    for (const char of String(node.param))
      result.push({
        key: `text:${char}`,
        token: Leaf.text(char, node.marks),
        length: char.length,
        marks: node.marks,
        text: true,
      });
  else if (node.isPlot) {
    result.push({ token: node.tag, length: 1 });
    node.content.forEach((child) => visitNode(child, result));
    result.push({ token: Plot.End, length: 1 });
  } else result.push({ token: node, length: node.length });
}

function unitsOf(nodes: readonly WGNode[]): ProjectionUnit[] {
  const result: ProjectionUnit[] = [];
  for (const node of nodes) visitNode(node, result);
  return result;
}

// Native attrs may arrive in a different key order. Match non-text tokens
// with Wordgard's equality, not JSON serialization that would replace them.
function unitEq(x: ProjectionUnit, y: ProjectionUnit): boolean {
  if (x.text || y.text) return x.key === y.key;
  if (x.token === Plot.End || y.token === Plot.End) return x.token === y.token;
  return "eq" in x.token && "eq" in y.token ? x.token.eq(y.token) : x.token === y.token;
}

function emitMarkDiff(
  previous: ProjectionUnit,
  current: ProjectionUnit,
  pos: number,
  specs: ChangeSet.Change[],
) {
  if (!previous.text || !current.text) return;
  if (previous.marks === current.marks) return;
  for (const mark of previous.marks)
    if (!current.marks.some((m) => m.eq(mark)))
      specs.push({ from: pos, to: pos + previous.length, remove: mark });
  for (const mark of current.marks)
    if (!previous.marks.some((m) => m.eq(mark)))
      specs.push({ from: pos, to: pos + previous.length, add: mark });
}

type UnitChunk = { text: true; key: string; units: TextUnit[] } | { text: false; unit: NodeUnit };

function chunkUnits(units: readonly ProjectionUnit[]): UnitChunk[] {
  const chunks: UnitChunk[] = [];
  let textRun: TextUnit[] = [];
  let runSpace: boolean | null = null;
  let runKey = "";
  const flushText = () => {
    if (!textRun.length) return;
    chunks.push({ text: true, key: runKey, units: textRun });
    textRun = [];
    runSpace = null;
    runKey = "";
  };
  for (const unit of units) {
    if (!unit.text) {
      flushText();
      chunks.push({ text: false, unit });
      continue;
    }
    const ch = unit.key.slice(5);
    const space = ch === " " || ch === "\t" || ch === "\n";
    if (runSpace !== null && space !== runSpace) flushText();
    runSpace = space;
    textRun.push(unit);
    runKey += ch;
  }
  flushText();
  return chunks;
}

function chunkEq(x: UnitChunk, y: UnitChunk): boolean {
  if (x.text || y.text) return x.text && y.text && x.key === y.key;
  return unitEq(x.unit, y.unit);
}

const CHAR_DIFF_LIMIT = 512;
const CHUNK_DIFF_LIMIT = 1024;

function diffUnits(
  oldNodes: readonly WGNode[],
  newNodes: readonly WGNode[],
  basePos: number,
  specs: ChangeSet.Change[],
) {
  const old = unitsOf(oldNodes);
  const next = unitsOf(newNodes);

  let prefix = 0;
  let pos = basePos;
  while (prefix < old.length && prefix < next.length && unitEq(old[prefix], next[prefix])) {
    emitMarkDiff(old[prefix], next[prefix], pos, specs);
    pos += old[prefix].length;
    prefix++;
  }

  let oldEnd = old.length;
  let nextEnd = next.length;
  while (oldEnd > prefix && nextEnd > prefix && unitEq(old[oldEnd - 1], next[nextEnd - 1])) {
    oldEnd--;
    nextEnd--;
  }

  let a = prefix;
  let b = prefix;
  let replacement: { from: number; to: number; insert: Token[] } | null = null;
  const flush = () => {
    if (replacement) specs.push(replacement);
    replacement = null;
  };

  if (oldEnd > prefix || nextEnd > prefix) {
    const oldMid = old.slice(prefix, oldEnd);
    const nextMid = next.slice(prefix, nextEnd);
    if (oldMid.length + nextMid.length <= CHAR_DIFF_LIMIT) {
      for (const part of diffArrays(oldMid, nextMid, { comparator: unitEq })) {
        if (part.added || part.removed) {
          replacement ??= { from: pos, to: pos, insert: [] };
          if (part.removed) {
            for (const unit of part.value) {
              pos += unit.length;
              a++;
            }
            replacement.to = pos;
          } else {
            replacement.insert.push(...part.value.map((unit) => unit.token));
            b += part.count;
          }
        } else {
          flush();
          for (let i = 0; i < part.count; i++) {
            const previous = old[a++];
            const current = next[b++];
            emitMarkDiff(previous, current, pos, specs);
            pos += previous.length;
          }
        }
      }
      flush();
    } else {
      const oldChunks = chunkUnits(oldMid);
      const nextChunks = chunkUnits(nextMid);
      if (oldChunks.length + nextChunks.length <= CHUNK_DIFF_LIMIT) {
        let ca = 0;
        let cb = 0;
        for (const part of diffArrays(oldChunks, nextChunks, { comparator: chunkEq })) {
          if (part.added || part.removed) {
            replacement ??= { from: pos, to: pos, insert: [] };
            if (part.removed) {
              for (const chunk of part.value) {
                if (chunk.text) for (const unit of chunk.units) pos += unit.length;
                else pos += chunk.unit.length;
                ca++;
              }
              replacement.to = pos;
            } else {
              for (const chunk of part.value) {
                if (chunk.text) for (const unit of chunk.units) replacement.insert.push(unit.token);
                else replacement.insert.push(chunk.unit.token);
                cb++;
              }
            }
          } else {
            flush();
            for (let i = 0; i < part.count; i++) {
              const previous = oldChunks[ca++];
              const current = nextChunks[cb++];
              if (previous.text && current.text) {
                for (let k = 0; k < previous.units.length; k++) {
                  emitMarkDiff(previous.units[k], current.units[k], pos, specs);
                  pos += previous.units[k].length;
                }
              } else if (!previous.text) {
                pos += previous.unit.length;
              }
            }
          }
        }
        flush();
      } else {
        let removed = 0;
        for (const unit of oldMid) removed += unit.length;
        specs.push({
          from: pos,
          to: pos + removed,
          insert: nextMid.map((unit) => unit.token),
        });
        pos += removed;
      }
    }
  }

  for (let i = oldEnd, j = nextEnd; i < old.length; i++, j++) {
    emitMarkDiff(old[i], next[j], pos, specs);
    pos += old[i].length;
  }
}

function tokensOf(nodes: readonly WGNode[]): Token[] {
  const tokens: Token[] = [];
  const visit = (node: WGNode) => {
    if (node.isPlot) {
      tokens.push(node.tag);
      node.content.forEach(visit);
      tokens.push(Plot.End);
    } else tokens.push(node);
  };
  for (const node of nodes) visit(node);
  return tokens;
}

const samePlot = (a: WGNode, b: WGNode): boolean => a.isPlot && b.isPlot && a.tag.eq(b.tag);

function diffReplacedNodes(
  rem: readonly WGNode[],
  add: readonly WGNode[],
  basePos: number,
  specs: ChangeSet.Change[],
) {
  let pos = basePos;
  let start = 0;
  while (start < rem.length && start < add.length) {
    const r = rem[start];
    const a = add[start];
    if (!r.isPlot || !a.isPlot || !r.tag.eq(a.tag)) break;
    diffChildren(r.content, a.content, pos + 1, specs);
    pos += r.length;
    start++;
  }
  let rEnd = rem.length;
  let aEnd = add.length;
  while (rEnd > start && aEnd > start && samePlot(rem[rEnd - 1], add[aEnd - 1])) {
    rEnd--;
    aEnd--;
  }
  const midRem = rem.slice(start, rEnd);
  const midAdd = add.slice(start, aEnd);
  if (midRem.length || midAdd.length) {
    diffUnits(midRem, midAdd, pos, specs);
    for (const node of midRem) pos += node.length;
  }
  for (let i = rEnd, j = aEnd; i < rem.length; i++, j++) {
    const r = rem[i];
    const a = add[j];
    if (r.isPlot && a.isPlot) diffChildren(r.content, a.content, pos + 1, specs);
    pos += r.length;
  }
}

function diffChildren(
  oldNodes: readonly WGNode[],
  newNodes: readonly WGNode[],
  basePos: number,
  specs: ChangeSet.Change[],
) {
  let prefix = 0;
  let pos = basePos;
  while (
    prefix < oldNodes.length &&
    prefix < newNodes.length &&
    oldNodes[prefix].eq(newNodes[prefix])
  ) {
    pos += oldNodes[prefix].length;
    prefix++;
  }

  let oldEnd = oldNodes.length;
  let newEnd = newNodes.length;
  while (oldEnd > prefix && newEnd > prefix && oldNodes[oldEnd - 1].eq(newNodes[newEnd - 1])) {
    oldEnd--;
    newEnd--;
  }

  if (oldEnd === prefix && newEnd === prefix) return;
  const oldMid = oldNodes.slice(prefix, oldEnd);
  const newMid = newNodes.slice(prefix, newEnd);

  if (!oldMid.length) {
    specs.push({ from: pos, to: pos, insert: tokensOf(newMid) });
    return;
  }
  if (!newMid.length) {
    let removed = 0;
    for (const node of oldMid) removed += node.length;
    specs.push({ from: pos, to: pos + removed, insert: [] });
    return;
  }
  if (oldMid.length === 1 && newMid.length === 1) {
    const o = oldMid[0];
    const n = newMid[0];
    if (o.isPlot && n.isPlot && o.tag.eq(n.tag)) {
      diffChildren(o.content, n.content, pos + 1, specs);
      return;
    }
  }
  if (!oldMid.some((n) => n.isPlot) && !newMid.some((n) => n.isPlot)) {
    diffUnits(oldMid, newMid, pos, specs);
    return;
  }

  const parts = diffArrays(oldMid, newMid, { comparator: (x, y) => x.eq(y) });
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part.added && !part.removed) {
      for (const node of part.value) pos += node.length;
      continue;
    }
    const nextPart = parts[i + 1];
    if (part.removed && nextPart?.added) {
      diffReplacedNodes(part.value, nextPart.value, pos, specs);
      for (const node of part.value) pos += node.length;
      i++;
    } else if (part.added && nextPart?.removed) {
      diffReplacedNodes(nextPart.value, part.value, pos, specs);
      for (const node of nextPart.value) pos += node.length;
      i++;
    } else if (part.removed) {
      let removed = 0;
      for (const node of part.value) removed += node.length;
      specs.push({ from: pos, to: pos + removed, insert: [] });
      pos += removed;
    } else {
      specs.push({ from: pos, to: pos, insert: tokensOf(part.value) });
    }
  }
}

export function projectChanges(before: Plot.Doc, after: Plot.Doc): ChangeSet {
  if (before.eq(after)) return ChangeSet.empty(before.length);
  const specs: ChangeSet.Change[] = [];
  diffChildren(before.content, after.content, 0, specs);
  const result = ChangeSet.create(before, specs);
  if (!result.apply(before).eq(after))
    throw Error("Wordgard projection did not reproduce the Pages document");
  return result;
}
