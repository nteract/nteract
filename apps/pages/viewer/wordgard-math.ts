import { Elt, ChangeSet } from "wordgard/doc";
import { Decoration, InputRule, Widget } from "wordgard/editor";
import { history } from "wordgard/history";
import { Code, Paragraph } from "wordgard/types";
import { InlineMath, DisplayMath, validEquation } from "../model/math-nodes.ts";
import { inlineEquation } from "../model/markdown-math.ts";

const equation = Widget.define<{ tex: string; display: boolean; readOnly: boolean }>({
  eq: (a, b) => a.tex === b.tex && a.display === b.display && a.readOnly === b.readOnly,
  render({ tex, display, readOnly }, editor) {
    const doc = editor.dom.ownerDocument;
    const dom = doc.createElement("span");
    dom.textContent = tex;
    dom.title = tex;
    void import("katex")
      .then(({ default: katex }) => {
        katex.render(tex, dom, {
          displayMode: display,
          output: "mathml",
          trust: false,
          throwOnError: false,
          maxSize: 20,
        });
      })
      .catch(() => {
        dom.textContent = tex;
      });
    if (!readOnly) {
      dom.setAttribute("role", "button");
      dom.tabIndex = 0;
      dom.setAttribute("aria-label", "Edit equation: " + tex);
      const edit = () => {
        if (editor.state.readOnly) return;
        const dialog = doc.createElement("dialog");
        const form = dialog.appendChild(doc.createElement("form"));
        const label = form.appendChild(doc.createElement("label"));
        label.textContent = "LaTeX equation";
        const input = label.appendChild(doc.createElement("textarea"));
        input.value = tex;
        input.required = true;
        input.addEventListener("input", () => input.setCustomValidity(""));
        const status = form.appendChild(doc.createElement("p"));
        status.setAttribute("role", "status");
        const save = form.appendChild(doc.createElement("button"));
        save.textContent = "Save";
        const cancel = form.appendChild(doc.createElement("button"));
        cancel.type = "button";
        cancel.textContent = "Cancel";
        cancel.onclick = () => dialog.close();
        form.onsubmit = (event) => {
          event.preventDefault();
          if (!validEquation(input.value, !display)) {
            input.setCustomValidity(
              display ? "Enter a LaTeX equation." : "Enter an inline equation on one line.",
            );
            input.reportValidity();
            return;
          }
          if (dom.isConnected && !editor.state.readOnly) {
            const pos = editor.posAtDOM(dom);
            const node = editor.state.doc.resolve(pos).nodeAfter;
            const type = display ? DisplayMath : InlineMath;
            if (node?.isLeaf && node.type === type && node.param === tex) {
              editor.dispatch({
                changes: { from: pos, to: pos + 1, insert: [type.of(input.value)] },
                userEvent: "input.math",
              });
              dialog.close();
              return;
            }
          }
          status.textContent =
            "This equation changed while you were editing. Copy your LaTeX before closing.";
          save.disabled = true;
        };
        dialog.addEventListener("close", () => dialog.remove(), { once: true });
        doc.body.append(dialog);
        dialog.showModal();
        input.focus();
      };
      dom.onclick = edit;
      dom.onkeydown = (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          edit();
        }
      };
    }
    return dom;
  },
});

export const mathShapes = [InlineMath, DisplayMath].map((type) =>
  Decoration.Tag.shape.derived(
    type,
    (state) => {
      const readOnly = state.readOnly;
      return (tag) =>
        Elt.mk(type === InlineMath ? "span" : "div", { class: "pages-equation" }, [
          equation.of({ tex: String(tag.param), display: type === DisplayMath, readOnly }),
        ]);
    },
    { atom: true },
  ),
);

export const mathInputRule = InputRule.define({
  expr: /\$$/,
  lookahead: /^(?![0-9])/,
  apply(state, [typed]) {
    const block = typed.to.textblockParent;
    if (!block || state.readOnly) return null;
    const map = state.textblockMap(block);
    const text = map.text.slice(0, map.toIndex(typed.to.pos));
    const display = text.startsWith("$$") && text.endsWith("$$") && text.length > 4;
    let open = 0;
    if (!display) {
      for (open = text.length - 2; open >= 0; open--) {
        if (text[open] !== "$") continue;
        let start = open;
        while (start > 0 && text[start - 1] === "\\") start--;
        if ((open - start) % 2 === 0) break;
      }
      if (
        open < 0 ||
        text[open - 1] === "$" ||
        inlineEquation(text, open, text.length)?.end !== text.length - 1
      )
        return null;
    }
    if (
      display &&
      (block.node.type !== Paragraph.type ||
        typed.to.pos !== block.end ||
        !block.parent ||
        !state.schema.canContain(block.parent.node.type, DisplayMath))
    )
      return null;
    const tex = text.slice(open + (display ? 2 : 1), display ? -2 : -1);
    if (!tex.trim() || tex.includes("\ufffc")) return null;
    let marked = false;
    state.doc.iterate(map.fromIndex(open), typed.to.pos, (node) => {
      if (node.isText && node.marks.length) marked = true;
    });
    if (marked || Code.isInSet(state.sel.activeMarks ?? [])) return null;
    const from = display ? block.before : map.fromIndex(open);
    const to = display ? block.after : typed.to.pos;
    const changes = ChangeSet.create(state.doc, [
      { from, to, insert: [(display ? DisplayMath : InlineMath).of(tex)] },
    ]);
    return { changes, annotations: history.isolate.of(true), userEvent: "input.math" };
  },
});
