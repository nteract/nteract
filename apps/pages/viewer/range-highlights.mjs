// @ts-check
import { Decoration } from "wordgard/editor";
import { PagesImage, PagesView } from "./wordgard-model.mjs";

// Text needs a wrapper. Images and views carry decorations on their own
// element, keeping the media in place and letting it style its comment anchor.
/**
 * @param {import("wordgard/doc").Plot.Doc} doc
 * @param {number} from
 * @param {number} to
 * @param {Record<string, string>} attributes
 * @returns {[Decoration.Range, number, number][]}
 */
export function rangeHighlights(doc, from, to, attributes) {
  if (from >= to) return [];
  /** @type {[Decoration.Range, number, number][]} */
  const entries = [];
  let start = from;
  /** @param {number} end */
  const text = (end) => {
    if (start < end) entries.push([Decoration.Range.wrapper("span", { attributes }), start, end]);
  };
  doc.iterate(from, to, (node, pos) => {
    if (pos + node.length <= from || pos >= to) return false;
    if (node.type !== PagesView && node.type !== PagesImage) return;
    text(pos);
    const end = Math.min(to, pos + node.length);
    for (const [name, value] of Object.entries(attributes))
      entries.push([
        Decoration.Range.attribute(name, value, { query: node.type }),
        Math.max(from, pos),
        end,
      ]);
    start = end;
    return false;
  });
  text(to);
  return entries;
}
