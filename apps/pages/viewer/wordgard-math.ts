// Inline and display LaTeX math nodes in Wordgard: lazy-loaded cached KaTeX
// MathML rendering, an explicit editing state machine backed by a Wordgard
// state field, an in-place editing card for display equations, an anchored
// live-preview hook for inline equations, and markdown `$…$` / `$$…$$` input
// rules.
import { Elt, ChangeSet } from "wordgard/doc";
import { Decoration, InputRule, KeyBinding, Widget, Wordgard } from "wordgard/editor";
import { history } from "wordgard/history";
import { GardSelection, GardState, Transaction } from "wordgard/state";
import { Code, Paragraph } from "wordgard/types";
import { InlineMath, DisplayMath } from "../model/math-nodes.ts";
import { inlineEquation } from "../model/markdown-math.ts";
import { diagramButton, diagramIcon } from "./diagram-icons.ts";
import {
  decideMathCommit,
  initialMathEditor,
  isActiveMathEditor,
  transitionMathEditor,
  type ActiveMathEditorState,
  type MathEditorEvent,
  type MathEditorState,
  type MathEntrySide,
} from "./math-editor-machine.ts";

type KatexModule = typeof import("katex").default;

let katexLoaded: KatexModule | null = null;
let katexPending: Promise<KatexModule> | null = null;
let nextMathSession = 1;

function loadKatex(): Promise<KatexModule> {
  if (katexLoaded) return Promise.resolve(katexLoaded);
  if (!katexPending) {
    katexPending = import("katex")
      .then(({ default: katex }) => {
        katexLoaded = katex;
        return katex;
      })
      .catch((error) => {
        katexPending = null;
        throw error;
      });
  }
  return katexPending;
}

function cleanKatexError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "Invalid LaTeX");
  return raw.replace(/^KaTeX parse error:\s*/i, "").trim() || "Invalid LaTeX";
}

/** Preload the lazy KaTeX module so subsequent syntax checks run synchronously. */
export function preloadKatex(): Promise<void> {
  return loadKatex().then(
    () => undefined,
    () => undefined,
  );
}

/**
 * Validate LaTeX syntax synchronously once KaTeX has loaded. Returns the
 * cleaned parse error message when invalid, or null when valid or before KaTeX
 * is loaded.
 */
export function validateMathSyntax(tex: string, display: boolean): string | null {
  if (!katexLoaded || !tex.trim()) return null;
  try {
    katexLoaded.renderToString(tex, {
      displayMode: display,
      output: "mathml",
      trust: false,
      throwOnError: true,
      maxSize: 20,
    });
    return null;
  } catch (error) {
    return cleanKatexError(error);
  }
}

function renderWithKatex(
  katex: KatexModule,
  target: HTMLElement,
  tex: string,
  display: boolean,
  keepLastValid: boolean,
): string | null {
  if (!tex.trim()) {
    if (!keepLastValid) target.textContent = "";
    return null;
  }
  if (keepLastValid) {
    const doc = target.ownerDocument ?? document;
    const probe = doc.createElement("span");
    try {
      katex.render(tex, probe, {
        displayMode: display,
        output: "mathml",
        trust: false,
        throwOnError: true,
        maxSize: 20,
      });
      target.replaceChildren(...probe.childNodes);
      return null;
    } catch (error) {
      return cleanKatexError(error);
    }
  }
  try {
    katex.render(tex, target, {
      displayMode: display,
      output: "mathml",
      trust: false,
      throwOnError: false,
      maxSize: 20,
    });
  } catch {
    target.textContent = tex;
  }
  return null;
}

/**
 * Render LaTeX into `target` as MathML. Once KaTeX is loaded, rendering is
 * synchronous so typing and re-renders never flash raw source text.
 *
 * With `keepLastValid: true`, a mid-keystroke syntax error preserves the last
 * valid rendered MathML and returns the error message instead of flashing red
 * parse output.
 */
export function renderMathPreview(
  target: HTMLElement,
  tex: string,
  display: boolean,
  options: { keepLastValid?: boolean; onAsyncError?: (error: string | null) => void } = {},
): string | null {
  const { keepLastValid = false, onAsyncError } = options;
  target.dataset.tex = tex;
  if (katexLoaded) {
    return renderWithKatex(katexLoaded, target, tex, display, keepLastValid);
  }
  if (!keepLastValid || !target.childNodes.length) {
    target.textContent = tex;
  }
  void loadKatex().then(
    (katex) => {
      if (!target.isConnected || target.dataset.tex !== tex) return;
      const err = renderWithKatex(katex, target, tex, display, keepLastValid);
      onAsyncError?.(err);
    },
    () => {
      // Keep plain TeX fallback if the dynamic chunk fails to load.
    },
  );
  return null;
}

const mathEditorEffect = Transaction.Effect.define<MathEditorEvent>();

function exactMathNodeAt(
  doc: GardState["doc"],
  pos: number,
  display?: boolean,
): { pos: number; tex: string; display: boolean } | null {
  if (pos < 0 || pos >= doc.length) return null;
  const node = doc.resolve(pos).nodeAfter;
  if (!node?.isLeaf) return null;
  if (node.type === DisplayMath && (display === undefined || display === true)) {
    return { pos, tex: String(node.param), display: true };
  }
  if (node.type === InlineMath && (display === undefined || display === false)) {
    return { pos, tex: String(node.param), display: false };
  }
  return null;
}

function mathNodeAt(
  doc: GardState["doc"],
  pos: number,
  display?: boolean,
): { pos: number; tex: string; display: boolean } | null {
  return exactMathNodeAt(doc, pos, display) ?? exactMathNodeAt(doc, pos - 1, display);
}

function findInPlaceMathReplacement(
  changes: ChangeSet,
  oldPos: number,
  doc: GardState["doc"],
  display: boolean,
): { pos: number; tex: string; display: boolean } | null {
  let replacement: { pos: number; tex: string; display: boolean } | null = null;
  changes.iterChanges((fromA, toA, fromB, toB) => {
    if (fromA === oldPos && toA === oldPos + 1 && toB - fromB === 1) {
      replacement = exactMathNodeAt(doc, fromB, display);
    }
  });
  return replacement;
}

export const mathEditorField = GardState.Field.define<MathEditorState>({
  create: () => initialMathEditor,
  update(value, tr) {
    let next = value;

    if (tr.docChanged && isActiveMathEditor(next)) {
      if (next.pos !== null) {
        const preservedPos = tr.changes.mapPos(next.pos, 1, "after");
        if (preservedPos !== null) {
          const found = exactMathNodeAt(tr.state.doc, preservedPos, next.display);
          next = transitionMathEditor(next, {
            type: "docChanged",
            nextPos: found ? found.pos : null,
            currentTex: found ? found.tex : null,
          });
        } else {
          // Only treat an exact 1-for-1 leaf replacement at `[pos, pos + 1]`
          // as a peer edit to this equation; deletions leave `nextPos: null`
          // so a surviving neighbor sliding into the gap is never targeted.
          const found = findInPlaceMathReplacement(
            tr.changes,
            next.pos,
            tr.state.doc,
            next.display,
          );
          next = transitionMathEditor(next, {
            type: "docChanged",
            nextPos: found ? found.pos : null,
            currentTex: found ? found.tex : null,
          });
        }
      }
    }

    for (const effect of tr.effects) {
      if (effect.is(mathEditorEffect)) {
        next = transitionMathEditor(next, effect.value);
      }
    }

    if (tr.state.readOnly && isActiveMathEditor(next)) {
      next = transitionMathEditor(next, { type: "readOnly", readOnly: true });
    }

    return next;
  },
});

type MountedInlineTarget = {
  session: number;
  anchorEl: HTMLElement;
  previewEl: HTMLElement;
};

type MountedDisplayCard = {
  session: number;
  sync: (state: MathEditorState) => void;
};

const activeInlineTargets = new WeakMap<Wordgard, MountedInlineTarget>();
const activeDisplayCards = new WeakMap<Wordgard, MountedDisplayCard>();
const inlineWidgetEditors = new WeakMap<HTMLElement, Wordgard>();

/** Return the mounted anchor and live-preview DOM nodes for the active inline equation. */
export function activeInlineMathTarget(wg: Wordgard): MountedInlineTarget | null {
  const state = wg.state.field(mathEditorField, false);
  if (!state || !isActiveMathEditor(state) || state.display) return null;
  const target = activeInlineTargets.get(wg);
  if (!target || target.session !== state.session || !target.anchorEl.isConnected) return null;
  return target;
}

function restoreSelectionAfterEquation(
  wg: Wordgard,
  pos: number | null,
  display: boolean,
  selectNode: boolean,
) {
  if (pos === null) {
    wg.focus();
    return;
  }
  const doc = wg.state.doc;
  const found = mathNodeAt(doc, pos, display);
  if (selectNode && found) {
    const node = doc.resolve(found.pos).nodeAfter;
    if (node) {
      wg.dispatch({
        selection: GardSelection.node(found.pos, node),
        annotations: Transaction.addToHistory.of(false),
      });
      wg.focus();
      return;
    }
  }
  const targetPos = Math.min((found ? found.pos : pos) + 1, doc.length);
  const resolved = doc.resolve(targetPos);
  const selection =
    !display && resolved.textblockParent
      ? GardSelection.cursor(targetPos)
      : GardSelection.near(wg.state, targetPos, 1);
  wg.dispatch({
    selection,
    annotations: Transaction.addToHistory.of(false),
  });
  wg.focus();
}

export function openMathEditor(
  wg: Wordgard,
  pos: number,
  options: { display?: boolean; entrySide?: MathEntrySide } = {},
): boolean {
  if (wg.state.readOnly) return false;
  const current = wg.state.field(mathEditorField, false);
  if (!current) return false;

  // If another equation is already open in editing state, commit it cleanly
  // before opening the newly clicked equation so switching is seamless.
  let targetPos = pos;
  if (isActiveMathEditor(current) && current.pos !== pos) {
    if (current.name === "conflict") return false;
    const syntaxError = validateMathSyntax(current.draft, current.display);
    const prevDecision = decideMathCommit(current, {
      allowEmptyRevert: true,
      syntaxError,
      rejectSyntaxError: true,
    });
    if (prevDecision.action === "commit") {
      const nodeType = prevDecision.display ? DisplayMath : InlineMath;
      const tr = wg.state.update({
        changes: {
          from: prevDecision.pos,
          to: prevDecision.pos + 1,
          insert: [nodeType.of(prevDecision.tex)],
        },
        effects: mathEditorEffect.of({ type: "close" }),
        userEvent: "input.math",
      });
      targetPos = tr.changes.mapPos(pos, 1);
      wg.dispatch(tr);
    } else if (prevDecision.action === "close") {
      wg.dispatch({
        effects: mathEditorEffect.of({ type: "close" }),
        annotations: Transaction.addToHistory.of(false),
      });
    } else if (prevDecision.action === "invalid") {
      wg.dispatch({
        effects: mathEditorEffect.of({ type: "setError", error: prevDecision.message }),
        annotations: Transaction.addToHistory.of(false),
      });
      return false;
    } else {
      return false;
    }
  }

  const found = mathNodeAt(wg.state.doc, targetPos, options.display);
  if (!found) return false;

  wg.dispatch({
    effects: mathEditorEffect.of({
      type: "open",
      session: nextMathSession++,
      pos: found.pos,
      tex: found.tex,
      display: found.display,
      entrySide: options.entrySide ?? "end",
    }),
    annotations: Transaction.addToHistory.of(false),
  });
  return true;
}

export function updateMathDraft(
  wg: Wordgard,
  draft: string,
  onAsyncError?: (error: string | null) => void,
): string | null {
  const current = wg.state.field(mathEditorField, false);
  if (!current || !isActiveMathEditor(current)) return null;
  wg.dispatch({
    effects: mathEditorEffect.of({ type: "input", draft }),
    annotations: Transaction.addToHistory.of(false),
  });
  if (!current.display) {
    const target = activeInlineMathTarget(wg);
    if (target) {
      return renderMathPreview(target.previewEl, draft, false, {
        keepLastValid: true,
        onAsyncError,
      });
    }
  }
  return null;
}

export function closeMathEditor(wg: Wordgard, options: { returnFocus?: boolean } = {}): void {
  const current = wg.state.field(mathEditorField, false);
  if (!current || !isActiveMathEditor(current)) return;
  const { pos, display } = current;
  wg.dispatch({
    effects: mathEditorEffect.of({ type: "close" }),
    annotations: Transaction.addToHistory.of(false),
  });
  if (options.returnFocus) {
    restoreSelectionAfterEquation(wg, pos, display, true);
  }
}

export function commitMathEditor(
  wg: Wordgard,
  options: {
    allowEmptyRevert?: boolean;
    forceOverwrite?: boolean;
    rejectSyntaxError?: boolean;
    returnFocus?: boolean;
  } = {},
): boolean {
  const {
    allowEmptyRevert = false,
    forceOverwrite = false,
    rejectSyntaxError = false,
    returnFocus = false,
  } = options;
  const current = wg.state.field(mathEditorField, false);
  if (!current || !isActiveMathEditor(current)) return false;

  const syntaxError = rejectSyntaxError ? validateMathSyntax(current.draft, current.display) : null;
  const decision = decideMathCommit(current, {
    allowEmptyRevert,
    forceOverwrite,
    syntaxError,
    rejectSyntaxError,
  });
  if (decision.action === "invalid") {
    wg.dispatch({
      effects: mathEditorEffect.of({ type: "setError", error: decision.message }),
      annotations: Transaction.addToHistory.of(false),
    });
    return false;
  }
  if (decision.action === "conflict") {
    return false;
  }
  if (decision.action === "close") {
    closeMathEditor(wg, { returnFocus });
    return true;
  }

  const found = exactMathNodeAt(wg.state.doc, decision.pos, decision.display);
  if (!found) {
    wg.dispatch({
      effects: mathEditorEffect.of({ type: "docChanged", nextPos: null, currentTex: null }),
      annotations: Transaction.addToHistory.of(false),
    });
    return false;
  }

  const nodeType = decision.display ? DisplayMath : InlineMath;
  wg.dispatch({
    changes: { from: found.pos, to: found.pos + 1, insert: [nodeType.of(decision.tex)] },
    effects: mathEditorEffect.of({ type: "close" }),
    userEvent: "input.math",
  });
  if (returnFocus) {
    restoreSelectionAfterEquation(wg, found.pos, decision.display, false);
  }
  return true;
}

export function deleteMathEditorNode(wg: Wordgard): boolean {
  const current = wg.state.field(mathEditorField, false);
  if (!current || !isActiveMathEditor(current) || current.pos === null) return false;
  if (current.name === "conflict") return false;
  const found = exactMathNodeAt(wg.state.doc, current.pos, current.display);
  if (!found) {
    closeMathEditor(wg, { returnFocus: true });
    return false;
  }
  const targetPos = Math.max(0, found.pos);
  wg.dispatch({
    changes: { from: found.pos, to: found.pos + 1, insert: [] },
    effects: mathEditorEffect.of({ type: "close" }),
    selection: (cx) => GardSelection.near(cx, Math.min(targetPos, cx.doc.length), -1),
    userEvent: "delete.math",
  });
  wg.focus();
  return true;
}

function attachCopyAction(button: HTMLButtonElement, tex: string) {
  let resetTimer: number | null = null;
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : null;
    if (!clipboard?.writeText) return;
    void clipboard.writeText(tex).then(
      () => {
        if (!button.isConnected) return;
        button.replaceChildren(diagramIcon("check", button.ownerDocument));
        button.setAttribute("aria-label", "Copied LaTeX");
        button.title = "Copied LaTeX";
        if (resetTimer !== null) clearTimeout(resetTimer);
        resetTimer = setTimeout(() => {
          resetTimer = null;
          if (!button.isConnected) return;
          button.replaceChildren(diagramIcon("copy", button.ownerDocument));
          button.setAttribute("aria-label", "Copy LaTeX");
          button.title = "Copy LaTeX";
        }, 1500) as unknown as number;
      },
      () => {},
    );
  });
}

function openFromDom(wg: Wordgard, dom: Element, display: boolean) {
  if (wg.state.readOnly) return;
  const pos = wg.posAtDOM(dom);
  if (pos === null || pos === undefined) return;
  openMathEditor(wg, pos, { display, entrySide: "end" });
}

const equationWidget = Widget.define<{ tex: string; display: boolean; readOnly: boolean }>({
  eq: (a, b) => a.tex === b.tex && a.display === b.display && a.readOnly === b.readOnly,
  render({ tex, display, readOnly }, wg) {
    const doc = wg.dom.ownerDocument ?? document;
    if (!display) {
      const span = doc.createElement("span");
      span.className = "pages-equation-rendered";
      renderMathPreview(span, tex, false);
      if (!readOnly) {
        span.setAttribute("role", "button");
        span.tabIndex = 0;
        span.setAttribute("aria-label", `Edit equation: ${tex}`);
        span.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          openFromDom(wg, span, false);
        });
        span.addEventListener("keydown", (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openFromDom(wg, span, false);
          }
        });
      }
      return span;
    }

    const wrap = doc.createElement("div");
    wrap.className = "pages-equation-display-inner";

    const rendered = doc.createElement("div");
    rendered.className = "pages-equation-rendered";
    renderMathPreview(rendered, tex, true);

    if (!readOnly) {
      rendered.setAttribute("role", "button");
      rendered.tabIndex = 0;
      rendered.setAttribute("aria-label", `Edit equation: ${tex}`);
      rendered.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        openFromDom(wg, wrap, true);
      });
      rendered.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          openFromDom(wg, wrap, true);
        }
      });
    }

    const actions = doc.createElement("div");
    actions.className = "wordgard-diagram-actions pages-equation-actions";
    if (!readOnly) {
      const editBtn = diagramButton("Edit equation", "code", "pages-equation-edit", doc);
      editBtn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        openFromDom(wg, wrap, true);
      });
      actions.append(editBtn);
    }
    const copyBtn = diagramButton("Copy LaTeX", "copy", "pages-equation-copy", doc);
    attachCopyAction(copyBtn, tex);
    actions.append(copyBtn);

    wrap.append(rendered, actions);
    return wrap;
  },
});

const inlineMathActiveWidget = Widget.define<{ session: number; initialTex: string }>({
  eq: (a, b) => a.session === b.session,
  render({ session, initialTex }, wg) {
    const doc = wg.dom.ownerDocument ?? document;
    const span = doc.createElement("span");
    span.className = "pages-equation-rendered pages-equation-active";
    span.dataset.mathSession = String(session);
    const current = wg.state.field(mathEditorField, false);
    const tex =
      current && isActiveMathEditor(current) && current.session === session
        ? current.draft
        : initialTex;
    renderMathPreview(span, tex, false, { keepLastValid: true });
    inlineWidgetEditors.set(span, wg);
    return span;
  },
  connect({ session }, dom) {
    if (!(dom instanceof HTMLElement)) return;
    const wg = inlineWidgetEditors.get(dom);
    if (!wg) return;
    const anchorEl = (dom.closest(".pages-equation") as HTMLElement | null) ?? dom;
    activeInlineTargets.set(wg, { session, anchorEl, previewEl: dom });
  },
  disconnect({ session }, dom) {
    if (!(dom instanceof HTMLElement)) return;
    const wg = inlineWidgetEditors.get(dom);
    if (!wg) return;
    const current = activeInlineTargets.get(wg);
    if (current?.session === session) activeInlineTargets.delete(wg);
  },
});

function resizeTextarea(textarea: HTMLTextAreaElement) {
  textarea.style.height = "auto";
  const lineCount = Math.max(2, textarea.value.split("\n").length);
  textarea.rows = Math.min(lineCount, 12);
  if (textarea.scrollHeight > 0) {
    textarea.style.height = `${textarea.scrollHeight}px`;
  }
}

const displayCardCleanup = new WeakMap<HTMLElement, () => void>();

const displayMathEditorWidget = Widget.define<{
  session: number;
  initialTex: string;
  entrySide: MathEntrySide;
}>({
  eq: (a, b) => a.session === b.session,
  propagateEvent: false,
  editable: true,
  render({ session, initialTex, entrySide }, wg) {
    const doc = wg.dom.ownerDocument ?? document;
    const card = doc.createElement("div");
    card.className = "pages-equation-card";
    card.dataset.mathSession = String(session);
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", "Edit display equation");

    const preview = doc.createElement("div");
    preview.className = "pages-equation-card-preview";

    const source = doc.createElement("div");
    source.className = "pages-equation-card-source";

    const textarea = doc.createElement("textarea");
    textarea.className = "pages-equation-input";
    textarea.setAttribute("aria-label", "LaTeX equation");
    textarea.placeholder = "\\frac{1}{2} + \\frac{1}{3} = \\frac{5}{6}";
    textarea.spellcheck = false;
    textarea.autocomplete = "off";
    textarea.autocapitalize = "off";
    const initialState = wg.state.field(mathEditorField, false);
    const startTex =
      initialState && isActiveMathEditor(initialState) && initialState.session === session
        ? initialState.draft
        : initialTex;
    textarea.value = startTex;
    resizeTextarea(textarea);

    const bar = doc.createElement("div");
    bar.className = "pages-equation-card-bar";

    const status = doc.createElement("span");
    status.className = "pages-equation-status";
    status.setAttribute("aria-live", "polite");

    const actions = doc.createElement("div");
    actions.className = "pages-equation-card-actions";

    const cancelBtn = doc.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "pages-equation-btn";
    cancelBtn.textContent = "Cancel";

    const doneBtn = doc.createElement("button");
    doneBtn.type = "button";
    doneBtn.className = "pages-equation-btn pages-equation-btn-primary";
    doneBtn.textContent = "Done";

    actions.append(cancelBtn, doneBtn);
    bar.append(status, actions);
    source.append(textarea, bar);
    card.append(preview, source);

    let syntaxHint: string | null = null;

    const updateStatus = (state: MathEditorState | null | undefined) => {
      if (state && isActiveMathEditor(state) && state.name === "conflict") {
        card.classList.add("is-conflict");
        status.className = "pages-equation-status is-error";
        status.textContent =
          state.pos === null
            ? "This equation was removed by another edit. Copy your LaTeX before closing."
            : "This equation changed while you were editing. Overwrite it or discard your draft.";
        cancelBtn.textContent = "Discard";
        doneBtn.textContent = "Overwrite";
        doneBtn.hidden = state.pos === null;
        return;
      }
      card.classList.remove("is-conflict");
      cancelBtn.textContent = "Cancel";
      doneBtn.textContent = "Done";
      doneBtn.hidden = false;

      if (state && isActiveMathEditor(state) && state.error) {
        status.className = "pages-equation-status is-error";
        status.textContent = state.error;
      } else if (syntaxHint) {
        status.className = "pages-equation-status is-hint";
        status.textContent = syntaxHint;
      } else {
        status.className = "pages-equation-status";
        status.textContent = "LaTeX · ⌘↵ Done · Esc Cancel";
      }
    };

    const refreshPreview = (tex: string) => {
      if (!tex.trim()) {
        preview.classList.add("is-empty");
        preview.textContent = "Empty equation";
        syntaxHint = null;
        return;
      }
      preview.classList.remove("is-empty");
      syntaxHint = renderMathPreview(preview, tex, true, {
        keepLastValid: true,
        onAsyncError: (err) => {
          syntaxHint = err;
          updateStatus(wg.state.field(mathEditorField, false));
        },
      });
    };

    refreshPreview(textarea.value);
    updateStatus(initialState);

    textarea.addEventListener("input", () => {
      resizeTextarea(textarea);
      refreshPreview(textarea.value);
      updateMathDraft(wg, textarea.value);
      updateStatus(wg.state.field(mathEditorField, false));
    });

    textarea.addEventListener("keydown", (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        event.stopPropagation();
        commitMathEditor(wg, {
          allowEmptyRevert: false,
          forceOverwrite: false,
          returnFocus: true,
        });
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeMathEditor(wg, { returnFocus: true });
        return;
      }
      if (event.key === "Backspace" && textarea.value === "") {
        event.preventDefault();
        event.stopPropagation();
        deleteMathEditorNode(wg);
      }
    });

    card.addEventListener("keydown", (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeMathEditor(wg, { returnFocus: true });
      }
    });

    cancelBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      closeMathEditor(wg, { returnFocus: true });
    });

    doneBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const st = wg.state.field(mathEditorField, false);
      commitMathEditor(wg, {
        allowEmptyRevert: false,
        forceOverwrite: st?.name === "conflict",
        returnFocus: true,
      });
    });

    const controller: MountedDisplayCard = {
      session,
      sync(state) {
        if (!isActiveMathEditor(state) || !state.display || state.session !== session) return;
        if (state.name === "editing" && state.draft === state.originalTex) {
          if (textarea.value !== state.draft) {
            textarea.value = state.draft;
            resizeTextarea(textarea);
            refreshPreview(state.draft);
          }
        }
        updateStatus(state);
      },
    };
    activeDisplayCards.set(wg, controller);

    const onOutsidePointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target || card.contains(target)) return;
      // Clicking directly on another equation lets its click handler commit
      // this card and open the next without shifting layout before mouseup.
      if (target.closest?.(".pages-equation")) return;
      const st = wg.state.field(mathEditorField, false);
      if (!st || !isActiveMathEditor(st) || st.session !== session) return;
      if (st.name === "conflict") return;
      const committed = commitMathEditor(wg, {
        allowEmptyRevert: true,
        rejectSyntaxError: true,
        returnFocus: false,
      });
      if (!committed) {
        event.preventDefault();
        textarea.focus({ preventScroll: true });
      }
    };

    displayCardCleanup.set(card, () => {
      doc.removeEventListener("pointerdown", onOutsidePointerDown, true);
      const current = activeDisplayCards.get(wg);
      if (current?.session === session) activeDisplayCards.delete(wg);
    });

    // Attach outside listener and focus in connect() once mounted into the DOM.
    (
      card as HTMLElement & {
        __mountDisplayCard?: () => void;
      }
    ).__mountDisplayCard = () => {
      doc.addEventListener("pointerdown", onOutsidePointerDown, true);
      textarea.focus({ preventScroll: true });
      const offset = entrySide === "start" ? 0 : textarea.value.length;
      textarea.setSelectionRange(offset, offset);
      resizeTextarea(textarea);
    };

    return card;
  },
  connect(_value, dom) {
    if (!(dom instanceof HTMLElement)) return;
    (dom as HTMLElement & { __mountDisplayCard?: () => void }).__mountDisplayCard?.();
  },
  disconnect(_value, dom) {
    if (!(dom instanceof HTMLElement)) return;
    displayCardCleanup.get(dom)?.();
    displayCardCleanup.delete(dom);
  },
});

export const mathShapes = [InlineMath, DisplayMath].map((type) =>
  Decoration.Tag.shape.derived(
    type,
    (state) => {
      const readOnly = state.readOnly;
      return (tag) =>
        Elt.mk(
          type === InlineMath ? "span" : "div",
          {
            class:
              type === InlineMath
                ? "pages-equation pages-equation-inline"
                : "pages-equation pages-equation-display",
          },
          [equationWidget.of({ tex: String(tag.param), display: type === DisplayMath, readOnly })],
        );
    },
    { atom: true },
  ),
);

/**
 * Interactive equation editing extension for live Pages editors.
 *
 * Read-only card shells only include `mathShapes` and never mount this
 * extension.
 */
export function wordgardMathEditing(): GardState.Extension[] {
  return [
    mathEditorField,
    Decoration.Point.source.of((state) => {
      const editing = state.field(mathEditorField);
      if (!isActiveMathEditor(editing) || editing.pos === null) return Decoration.Point.none;
      if (editing.display) {
        return Decoration.Point.set([
          [
            Decoration.Point.shape(
              Elt.mk("div", { class: "pages-equation pages-equation-display is-editing" }, [
                displayMathEditorWidget.of({
                  session: editing.session,
                  initialTex: editing.originalTex,
                  entrySide: editing.entrySide,
                }),
              ]),
            ),
            editing.pos,
          ],
        ]);
      }
      return Decoration.Point.set([
        [
          Decoration.Point.shape(
            Elt.mk("span", { class: "pages-equation pages-equation-inline is-editing" }, [
              inlineMathActiveWidget.of({
                session: editing.session,
                initialTex: editing.originalTex,
              }),
            ]),
          ),
          editing.pos,
        ],
      ]);
    }),
    Wordgard.updateListener.of((update) => {
      const state = update.state.field(mathEditorField);
      const card = activeDisplayCards.get(update.editor);
      if (card) card.sync(state);
    }),
    KeyBinding.of({
      key: "Enter",
      allowDefault: true,
      run: (wg) => {
        if (wg.state.readOnly) return false;
        const sel = wg.state.selection;
        if (!(sel instanceof GardSelection.Node)) return false;
        if (sel.node.type !== InlineMath && sel.node.type !== DisplayMath) return false;
        return openMathEditor(wg, sel.from, {
          display: sel.node.type === DisplayMath,
          entrySide: "end",
        });
      },
    }),
    KeyBinding.of({
      key: "Space",
      allowDefault: true,
      run: (wg) => {
        if (wg.state.readOnly) return false;
        const sel = wg.state.selection;
        if (!(sel instanceof GardSelection.Node)) return false;
        if (sel.node.type !== InlineMath && sel.node.type !== DisplayMath) return false;
        return openMathEditor(wg, sel.from, {
          display: sel.node.type === DisplayMath,
          entrySide: "end",
        });
      },
    }),
  ];
}

export type { ActiveMathEditorState, MathEditorState };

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
