// @ts-check
// Adapted from rgbkrk/wordgard-automerge c9c6ea8 (BSD-3-Clause).
import { diffArrays } from "diff";
import { Leaf, Plot, ChangeSet } from "wordgard/doc";

/**
 * @typedef {import("wordgard/doc").Mark} Mark
 * @typedef {import("wordgard/doc").Node} WGNode
 * @typedef {import("wordgard/doc").Token} Token
 * @typedef {{
 *   key: string;
 *   token: Token;
 *   length: number;
 *   marks: readonly Mark[];
 *   text: true;
 * }} TextUnit
 * @typedef {{
 *   token: Leaf | Plot.Tag | typeof Plot.End;
 *   length: number;
 *   text?: false;
 *   key?: undefined;
 * }} NodeUnit
 * @typedef {TextUnit | NodeUnit} ProjectionUnit
 */

/**
 * @param {Plot.Doc} doc
 * @returns {ProjectionUnit[]}
 */
function units(doc) {
  /** @type {ProjectionUnit[]} */
  const result = [];
  /** @param {WGNode} node */
  const visit = (node) => {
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
      node.content.forEach(visit);
      result.push({ token: Plot.End, length: 1 });
    } else result.push({ token: node, length: node.length });
  };
  doc.content.forEach(visit);
  return result;
}

/**
 * @param {Plot.Doc} before
 * @param {Plot.Doc} after
 * @returns {ChangeSet}
 */
export function projectChanges(before, after) {
  if (before.eq(after)) return ChangeSet.empty(before.length);
  const old = units(before);
  const next = units(after);
  /** @type {ChangeSet.Spec[]} */
  const specs = [];
  let a = 0,
    b = 0,
    pos = 0;
  /** @type {{ from: number; to: number; insert: Token[] } | null} */
  let replacement = null;
  const flush = () => {
    if (replacement) specs.push(replacement);
    replacement = null;
  };
  // Native attrs may arrive in a different key order. Match non-text tokens
  // with Wordgard's equality, not JSON serialization that would replace them.
  for (const part of diffArrays(old, next, {
    comparator: (x, y) => {
      if (x.text || y.text) return x.key === y.key;
      if (x.token === Plot.End || y.token === Plot.End) return x.token === y.token;
      return "eq" in x.token && "eq" in y.token ? x.token.eq(y.token) : x.token === y.token;
    },
  })) {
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
        if (previous.text && current.text) {
          for (const mark of previous.marks)
            if (!current.marks.some((m) => m.eq(mark)))
              specs.push({ from: pos, to: pos + previous.length, remove: mark });
          for (const mark of current.marks)
            if (!previous.marks.some((m) => m.eq(mark)))
              specs.push({ from: pos, to: pos + previous.length, add: mark });
        }
        pos += previous.length;
      }
    }
  }
  flush();
  const result = ChangeSet.create(before, specs);
  if (!result.apply(before).eq(after))
    throw Error("Wordgard projection did not reproduce the Pages document");
  return result;
}
