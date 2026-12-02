import { Elt, Leaf, Node, parse } from "wordgard/doc";

export function validEquation(tex: unknown, inline: boolean): tex is string {
  return (
    typeof tex === "string" &&
    !!tex.trim() &&
    !/[\u0000\r]/.test(tex) &&
    (!inline || !tex.includes("\n"))
  );
}

function mathType(inline: boolean) {
  const element = inline ? "span" : "div";
  return Leaf.Type.define<string>(inline ? "PagesInlineMath" : "PagesDisplayMath", {
    ...(inline ? { inline: true } : { group: Node.Group.Content }),
    selectable: true,
    validate(tex) {
      if (!validEquation(tex, inline)) throw Error("Expected LaTeX source");
    },
    parseRules: [
      {
        selector: element + "[data-pages-tex]",
        readElement(dom) {
          const tex = dom.getAttribute("data-pages-tex");
          return validEquation(tex, inline) ? tex : parse.Reject;
        },
      },
    ],
    shape: { structure: (tex) => Elt.mk(element, { "data-pages-tex": tex }, [tex]) },
  });
}

export const InlineMath = mathType(true);
export const DisplayMath = mathType(false);
