import { Elt, Leaf, Node, Plot, parse } from "wordgard/doc";
import { LineBreak } from "wordgard/types";

export function validEquation(tex: unknown, inline: boolean): tex is string {
  return (
    typeof tex === "string" &&
    !!tex.trim() &&
    !tex.includes("\0") &&
    !tex.includes("\r") &&
    (!inline || !tex.includes("\n"))
  );
}

/** Inline math leaf (`$...$`), holding single-line LaTeX in its parameter. */
export const InlineMath = Leaf.Type.define<string>("PagesInlineMath", {
  inline: true,
  selectable: true,
  validate(tex) {
    if (!validEquation(tex, true)) throw Error("Expected LaTeX source");
  },
  parseRules: [
    {
      selector: "span[data-pages-tex]",
      readElement(dom) {
        const tex = dom.getAttribute("data-pages-tex");
        return validEquation(tex, true) ? tex : parse.Reject;
      },
    },
  ],
  shape: { structure: (tex) => Elt.mk("span", { "data-pages-tex": tex }, [tex]) },
});

/**
 * Display math textblock (`$$...$$`): plain text + `LineBreak` children (like
 * `CodeBlock`) so Automerge stores character-level CRDT edits and Wordgard
 * renders native local and remote cursors inside the LaTeX source.
 */
export const DisplayMath = Plot.define("PagesDisplayMath", {
  inlineContent: [Leaf.Text, LineBreak],
  group: Node.Group.Content,
  role: Node.Role.Code,
  shape: { structure: Elt.mk("pre", { class: "pages-equation-source" }, [0]) },
  parseRules: [{ selector: "pre.pages-equation-source" }],
});

/** Split plain LaTeX text into Wordgard `DisplayMath` textblock children. */
export function mathTextChildren(tex: string): Node[] {
  if (!tex) return [];
  return tex
    .split("\n")
    .flatMap((line, index) => [...(index ? [LineBreak] : []), ...(line ? [Leaf.text(line)] : [])]);
}

/** Extract the raw LaTeX string from a `DisplayMath` textblock. */
export function displayMathSource(node: Plot): string {
  let out = "";
  for (const child of node.content) {
    if (child.isText) out += String(child.param);
    else if (child.type === LineBreak.type) out += "\n";
  }
  return out;
}
