import { Decoration } from "wordgard/editor";
import { PagesImage, PagesView } from "./wordgard-model.ts";

// Text needs a wrapper. Images and views carry decorations on their own
// element, keeping the media in place and letting it style its comment anchor.

export function rangeHighlights(
  doc: import("wordgard/doc").Plot.Doc,
  from: number,
  to: number,
  attributes: Record<string, string>,
): [Decoration.Range, number, number][] {
  if (from >= to) return [];

  const entries: [Decoration.Range, number, number][] = [];
  let start = from;

  const text = (end: number) => {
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
