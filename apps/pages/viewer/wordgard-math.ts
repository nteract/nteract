// Inline and display LaTeX math in Wordgard:
//
// - Inline math (`$…$`): atomic `InlineMath` leaf that reveals raw `$<input>$`
//   inline in prose flow with a floating KaTeX MathML preview pill (`MathPopover`)
//   and `ArrowLeft` / `ArrowRight` caret handoff backed by `mathEditorField`.
// - Display math (`$$…$$` / `$$$` / `$$` + Enter): realtime `DisplayMath`
//   textblock with character-level Automerge CRDT edits, native local and
//   remote cursors, a live KaTeX MathML preview header + footer bar while
//   focused, and a quiet collapsed rendered equation when unfocused (mirroring
//   Mermaid in `wordgard-widgets.ts`).
import { Elt, ChangeSet, Plot } from "wordgard/doc";
import type { Node as WGNode } from "wordgard/doc";
import { Decoration, InputRule, KeyBinding, Widget, Wordgard } from "wordgard/editor";
import { Command, deleteUnit } from "wordgard/command";
import { history } from "wordgard/history";
import { GardSelection, GardState, Transaction } from "wordgard/state";
import { Code, Paragraph } from "wordgard/types";
import {
  DisplayMath,
  InlineMath,
  displayMathSource,
  mathTextChildren,
} from "../model/math-nodes.ts";
import { KATEX_STRICT, prepareDisplayTex } from "../model/math-display.ts";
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
    katexPending = import("./diagram-math.ts")
      .then(({ katex }) => {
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
  const prepared = display ? prepareDisplayTex(tex) : tex;
  try {
    katexLoaded.renderToString(prepared, {
      displayMode: display,
      output: "mathml",
      strict: KATEX_STRICT,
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
  const prepared = display ? prepareDisplayTex(tex) : tex;
  if (keepLastValid) {
    const doc = target.ownerDocument ?? document;
    const probe = doc.createElement("span");
    try {
      katex.render(prepared, probe, {
        displayMode: display,
        output: "mathml",
        strict: KATEX_STRICT,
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
    katex.render(prepared, target, {
      displayMode: display,
      output: "mathml",
      strict: KATEX_STRICT,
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

// ---------------------------------------------------------------------------
// Inline math editing state machine (anchored popover)
// ---------------------------------------------------------------------------

const mathEditorEffect = Transaction.Effect.define<MathEditorEvent>();

function exactInlineMathAt(
  doc: GardState["doc"],
  pos: number,
): { pos: number; tex: string } | null {
  if (pos < 0 || pos >= doc.length) return null;
  const node = doc.resolve(pos).nodeAfter;
  if (!node?.isLeaf || node.type !== InlineMath) return null;
  return { pos, tex: String(node.param) };
}

function inlineMathNear(doc: GardState["doc"], pos: number): { pos: number; tex: string } | null {
  return exactInlineMathAt(doc, pos) ?? exactInlineMathAt(doc, pos - 1);
}

function findInPlaceInlineReplacement(
  changes: ChangeSet,
  oldPos: number,
  doc: GardState["doc"],
): { pos: number; tex: string } | null {
  let replacement: { pos: number; tex: string } | null = null;
  changes.iterChanges((fromA, toA, fromB, toB) => {
    if (fromA === oldPos && toA === oldPos + 1 && toB - fromB === 1) {
      replacement = exactInlineMathAt(doc, fromB);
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
          const found = exactInlineMathAt(tr.state.doc, preservedPos);
          next = transitionMathEditor(next, {
            type: "docChanged",
            nextPos: found ? found.pos : null,
            currentTex: found ? found.tex : null,
          });
        } else {
          const found = findInPlaceInlineReplacement(tr.changes, next.pos, tr.state.doc);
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
  inputEl: HTMLInputElement;
  sync: (state: MathEditorState) => void;
};

export type MathExitSide = "before" | "after";

const activeInlineTargets = new WeakMap<Wordgard, MountedInlineTarget>();
const inlineWidgetEditors = new WeakMap<HTMLElement, Wordgard>();

/** Return the mounted anchor and input DOM nodes for the active inline equation. */
export function activeInlineMathTarget(wg: Wordgard): MountedInlineTarget | null {
  const state = wg.state.field(mathEditorField, false);
  if (!state || !isActiveMathEditor(state)) return null;
  const target = activeInlineTargets.get(wg);
  if (!target || target.session !== state.session || !target.anchorEl.isConnected) return null;
  return target;
}

/** Refocus the inline reveal `<input>` (e.g. when click-away rejects a syntax error). */
export function focusInlineMathInput(wg: Wordgard): void {
  activeInlineMathTarget(wg)?.inputEl.focus({ preventScroll: true });
}

function restoreSelectionAfterInline(
  wg: Wordgard,
  pos: number | null,
  exitSide: MathExitSide = "after",
) {
  if (pos === null) {
    wg.focus();
    return;
  }
  const doc = wg.state.doc;
  const found = exactInlineMathAt(doc, pos);
  const basePos = found ? found.pos : pos;
  const targetPos = Math.max(
    0,
    Math.min(exitSide === "before" ? basePos : basePos + 1, doc.length),
  );
  const resolved = doc.resolve(targetPos);
  const selection = resolved.textblockParent
    ? GardSelection.cursor(targetPos)
    : GardSelection.near(wg.state, targetPos, exitSide === "before" ? -1 : 1);
  wg.dispatch({
    selection,
    annotations: Transaction.addToHistory.of(false),
  });
  wg.focus();
}

export function openMathEditor(
  wg: Wordgard,
  pos: number,
  options: { entrySide?: MathEntrySide } = {},
): boolean {
  if (wg.state.readOnly) return false;
  const current = wg.state.field(mathEditorField, false);
  if (!current) return false;

  let targetPos = pos;
  if (isActiveMathEditor(current) && current.pos !== pos) {
    if (current.name === "conflict") return false;
    const syntaxError = validateMathSyntax(current.draft, false);
    const prevDecision = decideMathCommit(current, {
      allowEmptyRevert: true,
      syntaxError,
      rejectSyntaxError: true,
    });
    if (prevDecision.action === "commit") {
      const tr = wg.state.update({
        changes: {
          from: prevDecision.pos,
          to: prevDecision.pos + 1,
          insert: [InlineMath.of(prevDecision.tex)],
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

  const found = inlineMathNear(wg.state.doc, targetPos);
  if (!found) return false;

  wg.dispatch({
    effects: mathEditorEffect.of({
      type: "open",
      session: nextMathSession++,
      pos: found.pos,
      tex: found.tex,
      entrySide: options.entrySide ?? "end",
    }),
    annotations: Transaction.addToHistory.of(false),
  });
  return true;
}

export function updateMathDraft(wg: Wordgard, draft: string): string | null {
  const current = wg.state.field(mathEditorField, false);
  if (!current || !isActiveMathEditor(current)) return null;
  wg.dispatch({
    effects: mathEditorEffect.of({ type: "input", draft }),
    annotations: Transaction.addToHistory.of(false),
  });
  return validateMathSyntax(draft, false);
}

export function closeMathEditor(
  wg: Wordgard,
  options: { returnFocus?: boolean; exitSide?: MathExitSide } = {},
): void {
  const current = wg.state.field(mathEditorField, false);
  if (!current || !isActiveMathEditor(current)) return;
  const { pos } = current;
  wg.dispatch({
    effects: mathEditorEffect.of({ type: "close" }),
    annotations: Transaction.addToHistory.of(false),
  });
  if (options.returnFocus) {
    restoreSelectionAfterInline(wg, pos, options.exitSide ?? "after");
  }
}

export function commitMathEditor(
  wg: Wordgard,
  options: {
    allowEmptyRevert?: boolean;
    forceOverwrite?: boolean;
    rejectSyntaxError?: boolean;
    returnFocus?: boolean;
    exitSide?: MathExitSide;
  } = {},
): boolean {
  const {
    allowEmptyRevert = false,
    forceOverwrite = false,
    rejectSyntaxError = false,
    returnFocus = false,
    exitSide = "after",
  } = options;
  const current = wg.state.field(mathEditorField, false);
  if (!current || !isActiveMathEditor(current)) return false;

  const syntaxError = rejectSyntaxError ? validateMathSyntax(current.draft, false) : null;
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
  if (decision.action === "conflict") return false;
  if (decision.action === "close") {
    closeMathEditor(wg, { returnFocus, exitSide });
    return true;
  }

  const found = exactInlineMathAt(wg.state.doc, decision.pos);
  if (!found) {
    wg.dispatch({
      effects: mathEditorEffect.of({ type: "docChanged", nextPos: null, currentTex: null }),
      annotations: Transaction.addToHistory.of(false),
    });
    return false;
  }

  wg.dispatch({
    changes: { from: found.pos, to: found.pos + 1, insert: [InlineMath.of(decision.tex)] },
    effects: mathEditorEffect.of({ type: "close" }),
    userEvent: "input.math",
  });
  if (returnFocus) {
    restoreSelectionAfterInline(wg, found.pos, exitSide);
  }
  return true;
}

export function deleteMathEditorNode(wg: Wordgard): boolean {
  const current = wg.state.field(mathEditorField, false);
  if (!current || !isActiveMathEditor(current) || current.pos === null) return false;
  if (current.name === "conflict") return false;
  const found = exactInlineMathAt(wg.state.doc, current.pos);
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

// ---------------------------------------------------------------------------
// Display math textblock state (realtime CRDT source + live KaTeX preview)
// ---------------------------------------------------------------------------

type DisplayMathModeValue = { pos: number; editing: boolean };

const displayMathMode: Transaction.Effect.Type<DisplayMathModeValue> = Transaction.Effect.define({
  map(value: DisplayMathModeValue, mapping) {
    const pos = mapping.mapPos(value.pos, 1, "after");
    return pos == null ? undefined : { ...value, pos };
  },
});

const isDisplayMathBlock = (node: WGNode | null | undefined): node is Plot =>
  !!node && node.isPlot && node.type === DisplayMath.type;

/**
 * Open display-math textblocks in this editor view, mapped by document offset
 * to a stable session id so live preview and footer bar widgets never remount
 * while typing or receiving remote edits.
 */
export const editingDisplayMath: GardState.Field<Map<number, number>> = GardState.Field.define({
  create: () => new Map(),
  update(previous, transaction) {
    if (transaction.state.readOnly) return previous.size ? new Map() : previous;

    const next = new Map<number, number>();
    for (const [position, session] of previous) {
      const mapped = transaction.changes.mapPos(position, 1, "after");
      if (mapped != null && isDisplayMathBlock(transaction.newDoc.nodeAt(mapped))) {
        next.set(mapped, session);
      } else {
        const inside = transaction.changes.mapPos(position + 1, 1, "after");
        const block = inside == null ? null : transaction.newDoc.resolve(inside).textblockParent;
        if (block && isDisplayMathBlock(block.node)) next.set(block.before, session);
      }
    }

    const explicitlyOpened = new Set<number>();
    const explicitlyClosed = new Set<number>();
    for (const effect of transaction.effects) {
      if (!effect.is(displayMathMode)) continue;
      if (effect.value.editing && isDisplayMathBlock(transaction.newDoc.nodeAt(effect.value.pos))) {
        if (!next.has(effect.value.pos)) next.set(effect.value.pos, nextMathSession++);
        explicitlyOpened.add(effect.value.pos);
        explicitlyClosed.delete(effect.value.pos);
      } else {
        next.delete(effect.value.pos);
        explicitlyClosed.add(effect.value.pos);
      }
    }

    if (
      !transaction.annotation(Transaction.remote) &&
      (transaction.selection || transaction.docChanged)
    ) {
      const activeBlocks = new Set<number>();
      for (const endpoint of [transaction.newSelection.anchor, transaction.newSelection.head]) {
        const block = transaction.newDoc.resolve(endpoint).textblockParent;
        if (block && isDisplayMathBlock(block.node) && !explicitlyClosed.has(block.before)) {
          activeBlocks.add(block.before);
          if (!next.has(block.before)) next.set(block.before, nextMathSession++);
        }
      }
      // Collapse any non-empty display-math block when local selection moves
      // out of it (unless explicitly opened in this transaction).
      for (const pos of next.keys()) {
        if (activeBlocks.has(pos) || explicitlyOpened.has(pos)) continue;
        const node = transaction.newDoc.nodeAt(pos);
        if (isDisplayMathBlock(node) && displayMathSource(node).trim()) {
          next.delete(pos);
        }
      }
    }

    return next;
  },
});

export function showDisplayMathSource(state: GardState, node: Plot, pos: number): boolean {
  if (state.readOnly) return false;
  if (!displayMathSource(node).trim()) return true;
  return state.field(editingDisplayMath, false)?.has(pos) === true;
}

// Keep remote selections and read-only selections out of collapsed display-math
// source (mirrors `visibleDiagramSelection` in `wordgard-widgets.ts`).
const visibleDisplayMathSelection = Transaction.extender.of((transaction) => {
  if (
    !transaction.annotation(Transaction.remote) &&
    (transaction.selection || transaction.docChanged) &&
    !transaction.startState.readOnly
  )
    return null;
  const state = transaction.state;
  const selection = state.selection;
  const visibleEndpoint = (position: number, side: number) => {
    const block = state.doc.resolve(position).textblockParent;
    if (
      block &&
      isDisplayMathBlock(block.node) &&
      !showDisplayMathSource(state, block.node, block.before)
    ) {
      return side < 0 ? block.before : block.after;
    }
    return position;
  };
  const anchor = visibleEndpoint(selection.anchor, selection.anchor <= selection.head ? -1 : 1);
  const head = visibleEndpoint(
    selection.head,
    selection.empty || selection.head < selection.anchor ? -1 : 1,
  );
  if (anchor === selection.anchor && head === selection.head) return null;
  return {
    selection: GardSelection.range(anchor, head, selection.headSide),
    sequential: true,
  };
});

function findDisplayMathPos(
  doc: GardState["doc"],
  pos: number,
): { pos: number; node: Plot } | null {
  const direct = doc.nodeAt(pos);
  if (isDisplayMathBlock(direct)) return { pos, node: direct };
  const resolved = doc.resolve(Math.min(Math.max(0, pos), doc.length));
  if (resolved.textblockParent && isDisplayMathBlock(resolved.textblockParent.node)) {
    return { pos: resolved.textblockParent.before, node: resolved.textblockParent.node };
  }
  if (pos > 0) {
    const prev = doc.nodeAt(pos - 1);
    if (isDisplayMathBlock(prev)) return { pos: pos - 1, node: prev };
  }
  return null;
}

/** Open a `DisplayMath` textblock for live in-place editing and place caret at its end. */
export function openDisplayMath(wg: Wordgard, pos: number): boolean {
  if (wg.state.readOnly) return false;
  const found = findDisplayMathPos(wg.state.doc, pos);
  if (!found) return false;
  const caret = found.pos + 1 + found.node.contentLength;
  wg.dispatch({
    effects: displayMathMode.of({ pos: found.pos, editing: true }),
    selection: GardSelection.cursor(caret),
    annotations: Transaction.addToHistory.of(false),
    scrollIntoView: true,
  });
  wg.focus();
  return true;
}

/** Collapse an open `DisplayMath` textblock back to its quiet rendered view. */
export function collapseDisplayMath(wg: Wordgard, pos: number): boolean {
  const found = findDisplayMathPos(wg.state.doc, pos);
  if (!found) return false;
  const block = wg.state.doc.resolve(found.pos + 1).textblockParent;
  if (!block || !block.parent) return false;
  const after = block.after;
  const next = block.nextSibling;
  if (next?.type === Paragraph.type && next.isPlot) {
    wg.dispatch({
      effects: displayMathMode.of({ pos: found.pos, editing: false }),
      selection: GardSelection.cursor(after + 1),
      annotations: Transaction.addToHistory.of(false),
      scrollIntoView: true,
    });
  } else if (after === wg.state.doc.length) {
    wg.dispatch({
      changes: { from: after, to: after, insert: [Paragraph.create([])] },
      effects: displayMathMode.of({ pos: found.pos, editing: false }),
      selection: GardSelection.cursor(after + 1),
      userEvent: "split.textblock",
      scrollIntoView: true,
    });
  } else {
    wg.dispatch({
      effects: displayMathMode.of({ pos: found.pos, editing: false }),
      selection: GardSelection.near(wg.state, after, 1),
      annotations: Transaction.addToHistory.of(false),
      scrollIntoView: true,
    });
  }
  wg.focus();
  return true;
}

// ---------------------------------------------------------------------------
// Mounted live preview + footer bar controllers for open DisplayMath blocks
// ---------------------------------------------------------------------------

type LiveDisplayMount = {
  preview?: (tex: string, onAsyncError?: (err: string | null) => void) => string | null;
  bar?: (pos: number, tex: string, syntaxError: string | null) => void;
};

const liveDisplayMounts = new WeakMap<Wordgard, Map<number, LiveDisplayMount>>();
const liveWidgetMeta = new WeakMap<HTMLElement, { wg: Wordgard; session: number }>();

function getMountEntry(wg: Wordgard, session: number): LiveDisplayMount {
  let map = liveDisplayMounts.get(wg);
  if (!map) {
    map = new Map();
    liveDisplayMounts.set(wg, map);
  }
  let entry = map.get(session);
  if (!entry) {
    entry = {};
    map.set(session, entry);
  }
  return entry;
}

const displayMathPreviewWidget = Widget.define<{ session: number; initialTex: string }>({
  eq: (a, b) => a.session === b.session,
  propagateEvent: false,
  render({ session, initialTex }, wg) {
    const doc = wg.dom.ownerDocument ?? document;
    const host = doc.createElement("div");
    host.className = "pages-equation-live-preview";
    host.setAttribute("contenteditable", "false");
    host.dataset.mathSession = String(session);

    const preview = doc.createElement("div");
    preview.className = "pages-equation-card-preview";
    host.append(preview);

    const render = (tex: string, onAsyncError?: (err: string | null) => void): string | null => {
      if (!tex.trim()) {
        preview.classList.add("is-empty");
        preview.textContent = "Type LaTeX below…";
        return null;
      }
      preview.classList.remove("is-empty");
      return renderMathPreview(preview, tex, true, {
        keepLastValid: true,
        onAsyncError,
      });
    };

    const err = render(initialTex, (asyncErr) => {
      const entry = liveDisplayMounts.get(wg)?.get(session);
      const pos = findSessionPos(wg.state, session);
      if (pos !== null) entry?.bar?.(pos, initialTex, asyncErr);
    });
    if (err) {
      queueMicrotask(() => {
        const entry = liveDisplayMounts.get(wg)?.get(session);
        const pos = findSessionPos(wg.state, session);
        if (pos !== null) entry?.bar?.(pos, initialTex, err);
      });
    }

    getMountEntry(wg, session).preview = render;
    liveWidgetMeta.set(host, { wg, session });
    return host;
  },
  disconnect({ session }, dom) {
    if (!(dom instanceof HTMLElement)) return;
    const meta = liveWidgetMeta.get(dom);
    if (!meta) return;
    const map = liveDisplayMounts.get(meta.wg);
    const entry = map?.get(session);
    if (entry) {
      delete entry.preview;
      if (!entry.bar) map?.delete(session);
    }
  },
});

const displayMathBarWidget = Widget.define<{
  session: number;
  initialPos: number;
  initialTex: string;
}>({
  eq: (a, b) => a.session === b.session,
  propagateEvent: false,
  render({ session, initialPos, initialTex }, wg) {
    const doc = wg.dom.ownerDocument ?? document;
    const bar = doc.createElement("div");
    bar.className = "pages-equation-live-bar";
    bar.setAttribute("contenteditable", "false");
    bar.dataset.mathSession = String(session);

    const status = doc.createElement("span");
    status.className = "pages-equation-status";
    status.setAttribute("aria-live", "polite");

    const actions = doc.createElement("div");
    actions.className = "pages-equation-card-actions";

    const doneBtn = doc.createElement("button");
    doneBtn.type = "button";
    doneBtn.className = "pages-equation-btn pages-equation-btn-primary";
    doneBtn.textContent = "Done";

    let currentPos = initialPos;

    doneBtn.addEventListener("mousedown", (event) => {
      event.preventDefault();
    });
    doneBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const resolvedPos = findSessionPos(wg.state, session) ?? currentPos;
      collapseDisplayMath(wg, resolvedPos);
    });

    actions.append(doneBtn);
    bar.append(status, actions);

    const sync = (pos: number, tex: string, syntaxError: string | null) => {
      currentPos = pos;
      doneBtn.hidden = !tex.trim();
      if (syntaxError) {
        status.className = "pages-equation-status is-hint";
        status.textContent = syntaxError;
      } else {
        status.className = "pages-equation-status";
        status.textContent = "LaTeX · ⌘↵ Done · Esc Preview";
      }
    };

    sync(initialPos, initialTex, validateMathSyntax(initialTex, true));
    getMountEntry(wg, session).bar = sync;
    liveWidgetMeta.set(bar, { wg, session });
    return bar;
  },
  disconnect({ session }, dom) {
    if (!(dom instanceof HTMLElement)) return;
    const meta = liveWidgetMeta.get(dom);
    if (!meta) return;
    const map = liveDisplayMounts.get(meta.wg);
    const entry = map?.get(session);
    if (entry) {
      delete entry.bar;
      if (!entry.preview) map?.delete(session);
    }
  },
});

function findSessionPos(state: GardState, session: number): number | null {
  const editing = state.field(editingDisplayMath, false);
  if (editing) {
    for (const [pos, id] of editing) {
      if (id === session) return pos;
    }
  }
  if (session < 0) {
    const pos = -session - 1;
    if (isDisplayMathBlock(state.doc.nodeAt(pos))) return pos;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Widgets for rendered inline & collapsed display equations
// ---------------------------------------------------------------------------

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

function openInlineFromDom(wg: Wordgard, dom: Element) {
  if (wg.state.readOnly) return;
  const pos = wg.posAtDOM(dom);
  if (pos === null || pos === undefined) return;
  openMathEditor(wg, pos, { entrySide: "end" });
}

function openDisplayFromDom(wg: Wordgard, dom: Element) {
  if (wg.state.readOnly) return;
  const pos = wg.posAtDOM(dom);
  if (pos === null || pos === undefined) return;
  openDisplayMath(wg, pos);
}

const inlineEquationWidget = Widget.define<{ tex: string; readOnly: boolean }>({
  eq: (a, b) => a.tex === b.tex && a.readOnly === b.readOnly,
  render({ tex, readOnly }, wg) {
    const doc = wg.dom.ownerDocument ?? document;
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
        openInlineFromDom(wg, span);
      });
      span.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          openInlineFromDom(wg, span);
        }
      });
    }
    return span;
  },
});

const displayEquationWidget = Widget.define<{ tex: string; readOnly: boolean }>({
  eq: (a, b) => a.tex === b.tex && a.readOnly === b.readOnly,
  propagateEvent: false,
  render({ tex, readOnly }, wg) {
    const doc = wg.dom.ownerDocument ?? document;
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
        openDisplayFromDom(wg, wrap);
      });
      rendered.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          openDisplayFromDom(wg, wrap);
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
        openDisplayFromDom(wg, wrap);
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

const inlineRevealControllers = new WeakMap<
  HTMLElement,
  {
    wg: Wordgard;
    inputEl: HTMLInputElement;
    entrySide: MathEntrySide;
    sync: (s: MathEditorState) => void;
  }
>();

const inlineMathRevealWidget = Widget.define<{
  session: number;
  initialTex: string;
  entrySide: MathEntrySide;
}>({
  eq: (a, b) => a.session === b.session,
  propagateEvent: false,
  editable: true,
  render({ session, initialTex, entrySide }, wg) {
    const doc = wg.dom.ownerDocument ?? document;
    const wrap = doc.createElement("span");
    wrap.className = "pages-equation-reveal";
    wrap.dataset.mathSession = String(session);

    const openDelim = doc.createElement("span");
    openDelim.className = "pages-equation-delim";
    openDelim.setAttribute("aria-hidden", "true");
    openDelim.textContent = "$";

    const sizer = doc.createElement("span");
    sizer.className = "pages-equation-reveal-sizer";

    const input = doc.createElement("input");
    input.type = "text";
    input.className = "pages-equation-reveal-input";
    input.setAttribute("aria-label", "LaTeX equation");
    input.spellcheck = false;
    input.autocomplete = "off";
    input.autocapitalize = "off";

    const current = wg.state.field(mathEditorField, false);
    const startTex =
      current && isActiveMathEditor(current) && current.session === session
        ? current.draft
        : initialTex;
    input.value = startTex;
    sizer.dataset.value = startTex;

    const closeDelim = doc.createElement("span");
    closeDelim.className = "pages-equation-delim";
    closeDelim.setAttribute("aria-hidden", "true");
    closeDelim.textContent = "$";

    sizer.append(input);
    wrap.append(openDelim, sizer, closeDelim);

    input.addEventListener("input", () => {
      sizer.dataset.value = input.value;
      updateMathDraft(wg, input.value);
    });

    input.addEventListener("keydown", (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeMathEditor(wg, { returnFocus: true, exitSide: "after" });
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        commitMathEditor(wg, {
          allowEmptyRevert: false,
          forceOverwrite: false,
          returnFocus: true,
          exitSide: "after",
        });
        return;
      }
      if (event.key === "Tab") {
        // In conflict mode, leave Tab free to reach Discard / Overwrite in the pill.
        const st = wg.state.field(mathEditorField, false);
        if (st?.name === "conflict") return;
        event.preventDefault();
        event.stopPropagation();
        commitMathEditor(wg, {
          allowEmptyRevert: true,
          rejectSyntaxError: true,
          returnFocus: true,
          exitSide: event.shiftKey ? "before" : "after",
        });
        return;
      }
      if (event.key === "Backspace" && input.value === "") {
        const st = wg.state.field(mathEditorField, false);
        if (st && st.name !== "conflict") {
          event.preventDefault();
          event.stopPropagation();
          deleteMathEditorNode(wg);
        }
        return;
      }
      if (
        event.key === "ArrowLeft" &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        input.selectionStart === 0 &&
        input.selectionEnd === 0
      ) {
        const st = wg.state.field(mathEditorField, false);
        if (st?.name === "conflict") return;
        event.preventDefault();
        event.stopPropagation();
        commitMathEditor(wg, {
          allowEmptyRevert: true,
          rejectSyntaxError: true,
          returnFocus: true,
          exitSide: "before",
        });
        return;
      }
      if (
        event.key === "ArrowRight" &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        input.selectionStart === input.value.length &&
        input.selectionEnd === input.value.length
      ) {
        const st = wg.state.field(mathEditorField, false);
        if (st?.name === "conflict") return;
        event.preventDefault();
        event.stopPropagation();
        commitMathEditor(wg, {
          allowEmptyRevert: true,
          rejectSyntaxError: true,
          returnFocus: true,
          exitSide: "after",
        });
      }
    });

    const sync = (state: MathEditorState) => {
      if (!isActiveMathEditor(state) || state.session !== session) return;
      wrap.classList.toggle("is-conflict", state.name === "conflict");
      if (
        state.name === "editing" &&
        state.draft === state.originalTex &&
        input.value !== state.draft
      ) {
        input.value = state.draft;
        sizer.dataset.value = state.draft;
      }
    };

    sync(current ?? initialMathEditor);
    inlineWidgetEditors.set(wrap, wg);
    inlineRevealControllers.set(wrap, { wg, inputEl: input, entrySide, sync });
    return wrap;
  },
  connect({ session }, dom) {
    if (!(dom instanceof HTMLElement)) return;
    const ctrl = inlineRevealControllers.get(dom);
    if (!ctrl) return;
    const anchorEl = (dom.closest(".pages-equation") as HTMLElement | null) ?? dom;
    activeInlineTargets.set(ctrl.wg, {
      session,
      anchorEl,
      inputEl: ctrl.inputEl,
      sync: ctrl.sync,
    });
    ctrl.inputEl.focus({ preventScroll: true });
    const offset = ctrl.entrySide === "start" ? 0 : ctrl.inputEl.value.length;
    ctrl.inputEl.setSelectionRange(offset, offset);
  },
  disconnect({ session }, dom) {
    if (!(dom instanceof HTMLElement)) return;
    const wg = inlineWidgetEditors.get(dom);
    if (!wg) return;
    const current = activeInlineTargets.get(wg);
    if (current?.session === session) activeInlineTargets.delete(wg);
  },
});

export const mathShapes = [
  Decoration.Tag.shape.derived(
    InlineMath,
    (state) => {
      const readOnly = state.readOnly;
      return (tag) =>
        Elt.mk("span", { class: "pages-equation pages-equation-inline" }, [
          inlineEquationWidget.of({ tex: String(tag.param), readOnly }),
        ]);
    },
    { atom: true },
  ),
];

// Backspace on an empty DisplayMath textblock turns it back into an empty
// Paragraph cleanly (matching CodeBlock / Mermaid ergonomics).
const backspaceEmptyDisplayMath = Command.handler(deleteUnit, (editor, direction) => {
  const { state } = editor;
  if (direction !== "backward" || state.readOnly || !state.selection.empty) return false;
  const block = state.sel.head.textblockParent;
  if (!block || !isDisplayMathBlock(block.node) || block.node.content.length) return false;
  return {
    changes: { from: block.before, to: block.after, insert: [Paragraph.create([])] },
    selection: GardSelection.cursor(block.before + 1),
    userEvent: "delete.backward",
  };
});

/**
 * Interactive and read-only equation editing & rendering extension.
 *
 * Included in both `WordgardEditor` and `readOnlyPageConfig`: in read-only
 * views `showDisplayMathSource` is always false, so `DisplayMath` textblocks
 * render as quiet centered MathML equations without editing chrome.
 */
export function wordgardMathEditing(): GardState.Extension[] {
  return [
    mathEditorField,
    editingDisplayMath,
    visibleDisplayMathSelection,
    backspaceEmptyDisplayMath,
    Decoration.Point.source.of((state) => {
      // Active inline equation revealed in prose flow as `$<input>$`.
      const inlineEditing = state.field(mathEditorField);
      if (!isActiveMathEditor(inlineEditing) || inlineEditing.pos === null) {
        return Decoration.Point.none;
      }
      return Decoration.Point.set([
        [
          Decoration.Point.shape(
            Elt.mk("span", { class: "pages-equation pages-equation-inline is-editing" }, [
              inlineMathRevealWidget.of({
                session: inlineEditing.session,
                initialTex: inlineEditing.originalTex,
                entrySide: inlineEditing.entrySide,
              }),
            ]),
          ),
          inlineEditing.pos,
        ],
      ]);
    }),
    Decoration.Point.source.of((state) => {
      // DisplayMath textblocks: live preview + editable source when active,
      // quiet rendered MathML with hidden content hole when collapsed/readOnly.
      const entries: [Decoration.Point, number][] = [];
      const openMap = state.field(editingDisplayMath);
      state.doc.iterate((node, pos) => {
        if (!isDisplayMathBlock(node)) return;
        const source = displayMathSource(node);
        if (showDisplayMathSource(state, node, pos)) {
          const session = openMap.get(pos) ?? -pos - 1;
          entries.push([
            Decoration.Point.widget(displayMathPreviewWidget.of({ session, initialTex: source }), {
              side: 1,
            }),
            pos,
          ]);
          entries.push([
            Decoration.Point.widget(
              displayMathBarWidget.of({ session, initialPos: pos, initialTex: source }),
              { side: -1 },
            ),
            pos + node.length,
          ]);
        } else {
          entries.push([
            Decoration.Point.shape(
              Elt.mk("div", { class: "pages-equation pages-equation-display" }, [
                displayEquationWidget.of({ tex: source, readOnly: state.readOnly }),
                Elt.mk("pre", { hidden: "", "aria-hidden": "true" }, [0]),
              ]),
            ),
            pos,
          ]);
        }
      });

      return entries.length ? Decoration.Point.set(entries) : Decoration.Point.none;
    }),
    Wordgard.updateListener.of((update) => {
      const inlineTarget = activeInlineTargets.get(update.editor);
      if (inlineTarget) inlineTarget.sync(update.state.field(mathEditorField));
      const mounts = liveDisplayMounts.get(update.editor);
      if (!mounts?.size) return;
      const openMap = update.state.field(editingDisplayMath);
      update.state.doc.iterate((node, pos) => {
        if (!isDisplayMathBlock(node)) return;
        if (!showDisplayMathSource(update.state, node, pos)) return;
        const session = openMap.get(pos) ?? -pos - 1;
        const entry = mounts.get(session);
        if (!entry) return;
        const source = displayMathSource(node);
        const err = entry.preview
          ? entry.preview(source, (asyncErr) => entry.bar?.(pos, source, asyncErr))
          : validateMathSyntax(source, true);
        entry.bar?.(pos, source, err);
      });
    }),
    KeyBinding.of({
      key: "ArrowRight",
      allowDefault: true,
      run: (wg) => {
        if (wg.state.readOnly || !wg.state.sel.selection.isCursor) return false;
        const pos = wg.state.sel.head.pos;
        const after = wg.state.doc.resolve(pos).nodeAfter;
        if (after?.isLeaf && after.type === InlineMath) {
          return openMathEditor(wg, pos, { entrySide: "start" });
        }
        return false;
      },
    }),
    KeyBinding.of({
      key: "ArrowLeft",
      allowDefault: true,
      run: (wg) => {
        if (wg.state.readOnly || !wg.state.sel.selection.isCursor) return false;
        const pos = wg.state.sel.head.pos;
        const before = wg.state.doc.resolve(pos).nodeBefore;
        if (before?.isLeaf && before.type === InlineMath) {
          return openMathEditor(wg, pos - 1, { entrySide: "end" });
        }
        return false;
      },
    }),
    KeyBinding.of({
      key: "Enter",
      allowDefault: true,
      run: (wg) => {
        if (wg.state.readOnly) return false;
        const sel = wg.state.selection;
        if (!(sel instanceof GardSelection.Node)) return false;
        if (sel.node.type === InlineMath) {
          return openMathEditor(wg, sel.from, { entrySide: "end" });
        }
        if (isDisplayMathBlock(sel.node)) {
          return openDisplayMath(wg, sel.from);
        }
        return false;
      },
    }),
    KeyBinding.of({
      key: "Space",
      allowDefault: true,
      run: (wg) => {
        if (wg.state.readOnly) return false;
        const sel = wg.state.selection;
        if (!(sel instanceof GardSelection.Node)) return false;
        if (sel.node.type === InlineMath) {
          return openMathEditor(wg, sel.from, { entrySide: "end" });
        }
        if (isDisplayMathBlock(sel.node)) {
          return openDisplayMath(wg, sel.from);
        }
        return false;
      },
    }),
    KeyBinding.of({
      key: "Escape",
      allowDefault: true,
      run: (wg) => {
        if (wg.state.readOnly) return false;
        const block = wg.state.sel.head.textblockParent;
        if (!block || !isDisplayMathBlock(block.node)) return false;
        if (!displayMathSource(block.node).trim()) {
          wg.dispatch({
            changes: { from: block.before, to: block.after, insert: [Paragraph.create([])] },
            selection: GardSelection.cursor(block.before + 1),
            userEvent: "delete.backward",
          });
          return true;
        }
        return collapseDisplayMath(wg, block.before);
      },
    }),
  ];
}

export type { ActiveMathEditorState, MathEditorState };

/**
 * Typing `$$$` on an empty paragraph (or after a hard break) immediately opens
 * an empty realtime `DisplayMath` textblock and places the caret inside it.
 */
export const tripleDollarInputRule = InputRule.define({
  expr: /\$\$\$$/,
  apply(state, [typed]) {
    const block = typed.to.textblockParent;
    if (!block || state.readOnly || block.node.type !== Paragraph.type) return null;
    if (!block.parent || !state.schema.canContain(block.parent.node.type, DisplayMath.type))
      return null;
    const map = state.textblockMap(block);
    const text = map.text.slice(0, map.toIndex(typed.to.pos));
    if (text !== "$$$" || typed.to.pos !== block.end) return null;
    let marked = false;
    state.doc.iterate(block.start, typed.to.pos, (node) => {
      if (node.isText && node.marks.length) marked = true;
    });
    if (marked || Code.isInSet(state.sel.activeMarks ?? [])) return null;
    const changes = ChangeSet.create(state.doc, [
      { from: block.before, to: block.after, insert: [DisplayMath.create([])] },
    ]);
    return {
      changes,
      selection: { anchor: block.before + 1 },
      annotations: history.isolate.of(true),
      userEvent: "input.math",
    };
  },
});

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
        !state.schema.canContain(block.parent.node.type, DisplayMath.type))
    )
      return null;
    const tex = text.slice(open + (display ? 2 : 1), display ? -2 : -1);
    if (!tex.trim() || tex.includes("\ufffc")) return null;
    let marked = false;
    state.doc.iterate(map.fromIndex(open), typed.to.pos, (node) => {
      if (node.isText && node.marks.length) marked = true;
    });
    if (marked || Code.isInSet(state.sel.activeMarks ?? [])) return null;

    if (!display) {
      const from = map.fromIndex(open);
      const to = typed.to.pos;
      const changes = ChangeSet.create(state.doc, [{ from, to, insert: [InlineMath.of(tex)] }]);
      return { changes, annotations: history.isolate.of(true), userEvent: "input.math" };
    }

    const mathBlock = DisplayMath.create(mathTextChildren(tex));
    const hasFollowingParagraph = block.nextSibling?.type === Paragraph.type;
    const inserted = hasFollowingParagraph ? [mathBlock] : [mathBlock, Paragraph.create([])];
    const changes = ChangeSet.create(state.doc, [
      { from: block.before, to: block.after, insert: inserted },
    ]);
    return {
      changes,
      // Land outside the new DisplayMath block so it renders collapsed right away.
      selection: { anchor: block.before + mathBlock.length + 1 },
      annotations: history.isolate.of(true),
      userEvent: "input.math",
    };
  },
});
