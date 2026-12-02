// @ts-check
import { Decoration, Widget, KeyBinding } from "wordgard/editor";
import { GardState, GardSelection, Transaction } from "wordgard/state";
import { Elt } from "wordgard/doc";
import { CodeBlock, CodeBlockLanguage } from "./wordgard-model.mjs";
import { mermaidTitle } from "./mermaid-title.mjs";
import { diagramButton, diagramIcon, maximizeButton } from "./diagram-icons.mjs";
import { isDiagramLanguage } from "../shared/code-languages.mjs";
import { openDiagramViewer } from "./diagram-viewer.mjs";

/**
 * @typedef {import("wordgard/doc").Node} WGNode
 * @typedef {import("wordgard/doc").Plot} Plot
 * @typedef {import("wordgard/editor").Wordgard} Wordgard
 * @typedef {{ pos: number; editing: boolean }} DiagramModeValue
 * @typedef {{
 *   alive: boolean;
 *   source: string;
 *   canvas: HTMLDivElement;
 *   status: HTMLParagraphElement;
 *   maximize: HTMLButtonElement;
 *   instance: { destroy(): void } | null;
 *   timer: ReturnType<typeof setTimeout> | null;
 *   viewer: { close(): void } | null;
 * }} DiagramMountState
 */

// The renderer is a separate content-hashed file (scripts/browser-mermaid.mjs).
// A deploy retires this tab's copy, so a failed import usually means the
// server moved on; main.jsx points onRendererUnavailable at the build check,
// which raises the reload banner when that's the cause.
const loadMermaid = () => import("@nteract/mermaid-renderer");
/** @type {() => void} */
let rendererUnavailable = () => {};
/** `listener` runs each time a lazily loaded renderer (Mermaid, or a
 * dataframe's table) fails to load.
 * @param {() => void} listener */
export function onRendererUnavailable(listener) {
  rendererUnavailable = listener;
}
/** Report a renderer chunk that failed to load. */
export function reportRendererUnavailable() {
  try {
    rendererUnavailable();
  } catch {}
}
/** @type {WeakMap<Node, DiagramMountState>} */
const mounted = new WeakMap();
let diagramId = 0;
/**
 * @param {WGNode | null | undefined} node
 * @returns {node is Plot}
 */
const isMermaid = (node) =>
  !!node &&
  node.isPlot &&
  node.type === CodeBlock.type &&
  isDiagramLanguage(node.mark(CodeBlockLanguage));
/** @param {Plot} node */
const codeSource = (node) =>
  node.content.map((child) => (child.isText ? String(child.param) : "\n")).join("");

// Preview is an editor decoration, never a replacement of the shared source.
// Position mapping keeps local edit mode attached to the same native block.
/** @type {Transaction.Effect.Type<DiagramModeValue>} */
const diagramMode = Transaction.Effect.define({
  map(/** @type {DiagramModeValue} */ value, mapping) {
    const pos = mapping.mapPos(value.pos, 1, "after");
    return pos == null ? undefined : { ...value, pos };
  },
});
/** @type {GardState.Field<Set<number>>} */
const editingDiagrams = GardState.Field.define({
  /** @returns {Set<number>} */
  create() {
    return new Set();
  },
  update(previous, transaction) {
    /** @type {Set<number>} */
    const next = new Set();
    for (const position of previous) {
      const pos = transaction.changes.mapPos(position, 1, "after");
      if (pos != null && transaction.newDoc.nodeAt(pos)?.type === CodeBlock.type) {
        next.add(pos);
      } else {
        // Remote projection replaces the opening tag when the language changes.
        // Follow retained content rather than losing local edit mode with that tag.
        const inside = transaction.changes.mapPos(position + 1, 1, "after");
        const block = inside == null ? null : transaction.newDoc.resolve(inside).textblockParent;
        if (block?.node.type === CodeBlock.type) next.add(block.before);
      }
    }
    for (const effect of transaction.effects) {
      if (!effect.is(diagramMode)) continue;
      if (effect.value.editing && isMermaid(transaction.newDoc.nodeAt(effect.value.pos)))
        next.add(effect.value.pos);
      else next.delete(effect.value.pos);
    }
    // Keyboard movement, restored selections, and programmatic selection must
    // never leave an editable cursor inside an invisible code block.
    // Remember ordinary code too: a peer can change its language to Mermaid
    // while this editor is typing, and that must not hide its active source.
    // A remote update must not expose source merely because this never-focused
    // editor inherited a default selection inside its first code block.
    if (
      !transaction.annotation(Transaction.remote) &&
      (transaction.selection || transaction.docChanged)
    ) {
      for (const endpoint of [transaction.newSelection.anchor, transaction.newSelection.head]) {
        const block = transaction.newDoc.resolve(endpoint).textblockParent;
        if (block?.node.type === CodeBlock.type) next.add(block.before);
      }
    }
    return next.size === previous.size && [...next].every((pos) => previous.has(pos))
      ? previous
      : next;
  },
});
/**
 * @param {GardState} state
 * @param {Plot} node
 * @param {number} pos
 */
const showCode = (state, node, pos) =>
  !codeSource(node).trim() || (!state.readOnly && state.field(editingDiagrams, false)?.has(pos));

// Remote insertion can leave an unfocused editor's default selection inside
// the newly rendered diagram. Wordgard's native cursor cannot measure hidden
// text; keep such selections at the diagram boundary instead. Local navigation
// has already revealed source through editingDiagrams and keeps its position.
const visibleDiagramSelection = Transaction.extender.of((transaction) => {
  if (
    !transaction.annotation(Transaction.remote) &&
    (transaction.selection || transaction.docChanged) &&
    !transaction.startState.readOnly
  )
    return null;
  const state = transaction.state;
  const selection = state.selection;
  /**
   * @param {number} position
   * @param {-1 | 1} side
   */
  const visibleEndpoint = (position, side) => {
    const block = state.doc.resolve(position).textblockParent;
    return block && isMermaid(block.node) && !showCode(state, block.node, block.before)
      ? side < 0
        ? block.before
        : block.after
      : position;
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

/**
 * @param {Wordgard} editor
 * @param {HTMLElement} dom
 */
function openDiagram(editor, dom) {
  if (!editor.editable) return;
  const block = editor.nodeFromDOM(dom);
  if (!block || !isMermaid(block.node)) return;
  editor.dispatch({
    effects: diagramMode.of({ pos: block.pos, editing: true }),
    selection: GardSelection.cursor(block.pos + 1),
    annotations: Transaction.addToHistory.of(false),
  });
  editor.focus();
}

/**
 * @param {Wordgard} editor
 * @param {HTMLElement} dom
 * @param {HTMLElement} [toggle]
 * @param {HTMLElement} [extra]
 * @returns {HTMLDivElement}
 */
function diagramActions(editor, dom, toggle, extra) {
  const actions = document.createElement("div");
  actions.className = "wordgard-diagram-actions";
  actions.setAttribute("role", "group");
  actions.setAttribute("aria-label", "Diagram actions");
  // `extra` (Maximize) leads, so Edit/Preview and Copy keep the same corner
  // positions in the rendered and source views.
  if (extra) actions.append(extra);
  if (toggle) actions.append(toggle);
  const copy = actions.appendChild(diagramButton("Copy diagram code", "copy"));
  const feedback = actions.appendChild(document.createElement("span"));
  feedback.className = "sr-only";
  feedback.setAttribute("role", "status");
  let copying = false;
  let feedbackVersion = 0;
  copy.onclick = async () => {
    if (copying) return;
    const block = editor.nodeFromDOM(dom.closest("pre") ?? dom);
    if (!block || !isMermaid(block.node)) return;
    copying = true;
    const version = ++feedbackVersion;
    copy.setAttribute("aria-busy", "true");
    feedback.className = "sr-only";
    feedback.textContent = "";
    try {
      await navigator.clipboard.writeText(codeSource(block.node));
      if (!copy.isConnected || version !== feedbackVersion) return;
      copy.replaceChildren(diagramIcon("check"));
      copy.title = "Copied";
      feedback.className = "sr-only";
      feedback.textContent = "Diagram code copied";
    } catch {
      if (!copy.isConnected || version !== feedbackVersion) return;
      feedback.className = "wordgard-diagram-copy-error";
      feedback.textContent = "Couldn’t copy. Try again.";
    } finally {
      copying = false;
      if (copy.isConnected) copy.removeAttribute("aria-busy");
    }
  };
  const reset = () => {
    feedbackVersion++;
    copy.replaceChildren(diagramIcon("copy"));
    copy.title = "Copy diagram code";
    feedback.className = "sr-only";
    feedback.textContent = "";
  };
  copy.onblur = reset;
  copy.onmouseleave = reset;
  return actions;
}

export { maximizeButton };

/** The SVG Pele rendered into `canvas`, if it has rendered one.
 * @param {Element} canvas
 * @returns {SVGSVGElement | null} */
export const renderedSvg = (canvas) => {
  const svg = /** @type {SVGSVGElement | null} */ (canvas.querySelector(":scope > svg"));
  return svg;
};

/**
 * The rendered diagram's container and header. The header holds only the
 * diagram actions: the renderer draws the diagram's own title inside the SVG,
 * and the source view's language menu is where a reader sees that the block is
 * Mermaid. The title, when the source has one, names the region for assistive
 * technology.
 * @param {string} source
 * @returns {{ dom: HTMLElement; header: HTMLDivElement }}
 */
export function diagramFrame(source) {
  const dom = document.createElement("section");
  dom.className = "wordgard-widget wordgard-diagram";
  dom.tabIndex = -1;
  dom.setAttribute("aria-label", mermaidTitle(source) ?? "Diagram");
  const header = dom.appendChild(document.createElement("div"));
  header.className = "wordgard-diagram-header";
  return { dom, header };
}

/** @type {Widget.Type<{ source: string; editable: boolean }>} */
const diagram = Widget.define({
  eq: (a, b) => a.source === b.source && a.editable === b.editable,
  render({ source, editable }, editor) {
    const { dom, header } = diagramFrame(source);
    let edit;
    if (editable) {
      edit = diagramButton("Edit diagram", "code", "wordgard-diagram-edit");
      edit.onclick = () => openDiagram(editor, dom);
    }
    const maximize = maximizeButton();
    header.append(diagramActions(editor, dom, edit, maximize));
    const status = dom.appendChild(document.createElement("p"));
    status.textContent = "Rendering diagram…";
    status.setAttribute("role", "status");
    const canvas = dom.appendChild(document.createElement("div"));
    canvas.className = "wordgard-diagram-canvas";
    /** @type {DiagramMountState} */
    const state = {
      alive: false,
      source,
      canvas,
      status,
      maximize,
      instance: null,
      timer: null,
      viewer: null,
    };
    maximize.onclick = () => {
      const svg = renderedSvg(canvas);
      if (!svg) return;
      state.viewer = openDiagramViewer({
        svg,
        label: mermaidTitle(source) ?? "Diagram",
        opener: maximize,
      });
    };
    mounted.set(dom, state);
    return dom;
  },
  connect(_source, dom) {
    const state = mounted.get(dom);
    if (!state) return;
    state.alive = true;
    state.timer = setTimeout(
      () =>
        loadMermaid()
          .catch((error) => {
            try {
              rendererUnavailable();
            } catch {}
            throw error;
          })
          .then(({ mountMermaid }) => {
            if (!state.alive) return;
            state.instance = mountMermaid(
              state.canvas,
              state.source,
              `pages-wordgard-${++diagramId}`,
              {
                onRender: () => {
                  state.status.hidden = true;
                  state.maximize.hidden = !renderedSvg(state.canvas);
                },
                onError: (error) => {
                  state.status.hidden = false;
                  state.maximize.hidden = true;
                  state.status.textContent =
                    error instanceof Error
                      ? `Diagram unavailable: ${error.message}`
                      : "Diagram unavailable.";
                },
              },
            );
          })
          .catch(() => {
            if (state.alive) state.status.textContent = "Diagram unavailable.";
          }),
      100,
    );
  },
  disconnect(_source, dom) {
    const state = mounted.get(dom);
    if (!state) return;
    state.alive = false;
    if (state.timer !== null) clearTimeout(state.timer);
    state.instance?.destroy();
    state.instance = null;
    // The Page moved on (navigation, or a peer replaced this diagram): an
    // expanded copy of it must not outlive the editor that showed it.
    state.viewer?.close();
    state.viewer = null;
  },
  propagateEvent: false,
});

// A code block's controls (the language menu, a diagram's Preview button) are
// point widgets at the start of its content, before the caret. CSS positions
// them, so their place in the DOM is free. It must not be the end of the
// content: on an empty last line the caret would sit directly before the
// control, Chromium would address paste and beforeinput to it, and Wordgard
// drops events aimed at a widget, so the paste would insert nothing.
const CODE_CONTROL = Object.freeze({ side: -1 });

const previewDiagram = Widget.create({
  render(_value, editor) {
    const button = diagramButton("Preview diagram", "preview", "wordgard-diagram-preview");
    const host = document.createElement("span");
    host.className = "wordgard-code-actions";
    // Resolve the code block when used, after the point widget has mounted.
    const actions = diagramActions(editor, host, button);
    host.append(actions);
    button.onclick = () => {
      if (!editor.editable) return;
      const pre = button.closest("pre");
      const block = pre ? editor.nodeFromDOM(pre) : null;
      if (!block || !isMermaid(block.node) || !codeSource(block.node).trim()) return;
      editor.dispatch({
        effects: diagramMode.of({ pos: block.pos, editing: false }),
        selection: GardSelection.cursor(block.pos),
        annotations: Transaction.addToHistory.of(false),
      });
      // The code widget (including this button) disappears. Give keyboard
      // focus to its replacement instead of leaving a hidden source caret.
      const editButton = /** @type {HTMLElement | null | undefined} */ (
        editor.nodeDOM(block.pos)?.querySelector(".wordgard-diagram-edit")
      );
      editButton?.focus();
    };
    return host;
  },
  propagateEvent: false,
  inFlow: false,
});

/**
 * @param {Wordgard} editor
 * @param {{ pos: number; node: WGNode } | null | undefined} block
 * @param {string} language
 * @returns {boolean}
 */
export function selectCodeLanguage(editor, block, language) {
  if (!editor.editable || !block || !block.node.isPlot || block.node.type !== CodeBlock.type)
    return false;
  const existing = CodeBlockLanguage.isInSet(block.node.tag.marks);
  const preview = language === "mermaid" && !!codeSource(block.node).trim();
  editor.dispatch({
    changes: language
      ? { from: block.pos, add: CodeBlockLanguage.of(language) }
      : existing
        ? { from: block.pos, remove: existing }
        : undefined,
    ...(preview && {
      effects: diagramMode.of({ pos: block.pos, editing: false }),
      // Choosing Mermaid is an explicit request to render. Move outside the
      // source in the same transaction so local caret tracking cannot reopen it.
      selection: GardSelection.cursor(block.pos),
    }),
  });
  if (preview) {
    const editButton = /** @type {HTMLElement | null | undefined} */ (
      editor.nodeDOM(block.pos)?.querySelector(".wordgard-diagram-edit")
    );
    editButton?.focus();
  } else editor.focus();
  return true;
}

export function wordgardWidgets() {
  return [
    editingDiagrams,
    visibleDiagramSelection,
    Decoration.Point.source.of((state) => {
      /** @type {[Decoration.Point, number][]} */
      const entries = [];
      state.doc.iterate((node, pos) => {
        if (!isMermaid(node)) return;
        if (showCode(state, node, pos)) {
          if (!state.readOnly && codeSource(node).trim())
            entries.push([Decoration.Point.widget(previewDiagram, CODE_CONTROL), pos + 1]);
        } else {
          entries.push([
            Decoration.Point.shape(
              // Keep Wordgard's native content hole: atomic replacement shapes
              // cannot apply partial remote edits to a non-atomic CodeBlock.
              // Selection entering source reveals it in the same transaction.
              Elt.mk("div", { class: "wordgard-diagram-block" }, [
                diagram.of({ source: codeSource(node), editable: !state.readOnly }),
                Elt.mk("pre", { hidden: "", "aria-hidden": "true" }, [0]),
              ]),
            ),
            pos,
          ]);
        }
      });
      return Decoration.Point.set(entries);
    }),
  ];
}

// The language menu is a point widget at the start of the content, before the
// caret, so it never sits where Chromium sends a native paste. It appears
// only once source exists; a ```language fence still chooses the language
// before any text.
/** @type {Widget.Type<{ value: string; languages: readonly string[] }>} */
const languageMenu = Widget.define({
  eq: (a, b) => a.value === b.value && a.languages === b.languages,
  render({ value, languages }, editor) {
    const select = document.createElement("select");
    select.className = "wg-code-language";
    select.setAttribute("aria-label", "Code language");
    select.tabIndex = -1;
    const choices = [["", "Plain text"], ...languages.map((name) => [name.toLowerCase(), name])];
    if (value && !choices.some(([key]) => key === value)) choices.push([value, value]);
    for (const [key, label] of choices) {
      const option = document.createElement("option");
      option.value = key;
      option.textContent = label;
      option.selected = key === value;
      select.append(option);
    }
    select.onchange = () => {
      const pre = select.closest("pre");
      const block = pre ? editor.nodeFromDOM(pre) : null;
      selectCodeLanguage(editor, block, select.value);
    };
    return select;
  },
  propagateEvent: false,
  inFlow: false,
});

/** @param {readonly string[]} languages */
export function wordgardCodeLanguages(languages) {
  return [
    Decoration.Point.source.of((state) => {
      /** @type {[Decoration.Point, number][]} */
      const entries = [];
      state.doc.iterate((node, pos) => {
        if (
          node.isPlot &&
          node.type === CodeBlock.type &&
          node.content.length &&
          (!isMermaid(node) || showCode(state, node, pos))
        )
          entries.push([
            Decoration.Point.widget(
              languageMenu.of({
                languages,
                value: String(node.mark(CodeBlockLanguage) ?? ""),
              }),
              CODE_CONTROL,
            ),
            pos + 1,
          ]);
      });
      return Decoration.Point.set(entries);
    }),
    KeyBinding.of({
      key: "Shift-Mod-l",
      run: (editor) => {
        const block = editor.state.sel.head.textblockParent;
        if (!block || block.node.type !== CodeBlock.type) return false;
        const select = /** @type {HTMLSelectElement | null | undefined} */ (
          editor.nodeDOM(block.before)?.querySelector("select.wg-code-language")
        );
        if (select) {
          select.focus();
          // Some browsers do not expose showPicker; native keyboard selection
          // still works after focus. Empty blocks deliberately have no menu.
          if (typeof select.showPicker === "function") select.showPicker();
        }
        return true;
      },
    }),
  ];
}
