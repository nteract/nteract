import { Elt, Leaf, Node, Plot, parse } from "wordgard/doc";
import { LineBreak } from "wordgard/types";

export function validEquation(tex: unknown, inline: boolean): tex is string {
  return (
    typeof tex === "string" &&
    !!tex.trim() &&
    !/[\u0000\r]/.test(tex) &&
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

/**
 * Legacy atomic display-math leaf (`attrs.tex` marker), kept strictly for
 * lossless read/round-trip decoding of existing pages written before
 * `DisplayMath` became a textblock. Editing a legacy leaf promotes it to a
 * `DisplayMath` textblock.
 */
export const DisplayMathLegacy = Leaf.Type.define<string>("PagesDisplayMathLegacy", {
  group: Node.Group.Content,
  selectable: true,
  validate(tex) {
    if (!validEquation(tex, false)) throw Error("Expected LaTeX source");
  },
  parseRules: [
    {
      selector: "div[data-pages-tex]",
      readElement(dom) {
        const tex = dom.getAttribute("data-pages-tex");
        return validEquation(tex, false) ? tex : parse.Reject;
      },
    },
  ],
  shape: { structure: (tex) => Elt.mk("div", { "data-pages-tex": tex }, [tex]) },
});

/** Split plain LaTeX text into Wordgard `DisplayMath` textblock children. */
export function mathTextChildren(tex: string): Node[] {
  if (!tex) return [];
  return tex
    .split("\n")
    .flatMap((line, index) => [...(index ? [LineBreak] : []), ...(line ? [Leaf.text(line)] : [])]);
}

/** Extract the raw LaTeX string from either a `DisplayMath` textblock or a legacy leaf. */
export function displayMathSource(node: Node): string {
  if (node.isLeaf) return String(node.param ?? "");
  let out = "";
  for (const child of node.content) {
    if (child.isText) out += String(child.param);
    else if (child.type === LineBreak.type) out += "\n";
  }
  return out;
}
