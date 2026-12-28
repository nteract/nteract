import { Decoration, Widget, KeyBinding } from "wordgard/editor";
import { GardState, GardSelection, Transaction } from "wordgard/state";
import { Elt } from "wordgard/doc";
import { CodeBlock, CodeBlockLanguage } from "./wordgard-model.ts";
import { mermaidTitle } from "./mermaid-title.ts";
import { diagramButton, diagramIcon, maximizeButton } from "./diagram-icons.ts";
import { isDiagramLanguage } from "../shared/code-languages.ts";
import { openDiagramViewer, svgSize } from "./diagram-viewer.ts";
import { createWideToggle } from "./wide-blocks.ts";

export type WGNode = import("wordgard/doc").Node;
export type Plot = import("wordgard/doc").Plot;
export type Wordgard = import("wordgard/editor").Wordgard;
export type DiagramModeValue = { pos: number; editing: boolean };
export type DiagramZoom = {
  readonly scale: number;
  readonly fit: number;
  zoomBy(factor: number): void;
  reset(): void;
};
export type DiagramZoomControls = {
  element: HTMLDivElement;
  zoomOut: HTMLButtonElement;
  zoomIn: HTMLButtonElement;
  reset: HTMLButtonElement;
  attach(svg: SVGSVGElement | null, zoom: DiagramZoom | undefined): void;
  sync(): void;
  dispose(): void;
};
export type DiagramMountState = {
  alive: boolean;
  source: string;
  canvas: HTMLDivElement;
  status: HTMLParagraphElement;
  maximize: HTMLButtonElement;
  zoomControls: DiagramZoomControls;
  syncWide: () => void;
  instance: { destroy(): void; readonly zoom?: DiagramZoom } | null;
  timer: ReturnType<typeof setTimeout> | null;
  viewer: { close(options?: { unmounting?: boolean }): void } | null;
};

// The renderer is a separate content-hashed file (scripts/browser-mermaid.mjs).
// A deploy retires this tab's copy, so a failed import usually means the
// server moved on; main.tsx points onRendererUnavailable at the build check,
// which raises the reload banner when that's the cause.
const loadMermaid = () => import("@nteract/mermaid-renderer");

let rendererUnavailable: () => void = () => {};
/**
 * `listener` runs each time a lazily loaded renderer (Mermaid, or a
 * dataframe's table) fails to load.
 */
export function onRendererUnavailable(listener: () => void) {
  rendererUnavailable = listener;
}
/** Report a renderer chunk that failed to load. */
export function reportRendererUnavailable() {
  try {
    rendererUnavailable();
  } catch {}
}

const mounted: WeakMap<Node, DiagramMountState> = new WeakMap();
let diagramId = 0;

const isMermaid = (node: WGNode | null | undefined): node is Plot =>
  !!node &&
  node.isPlot &&
  node.type === CodeBlock.type &&
  isDiagramLanguage(node.mark(CodeBlockLanguage));

const codeSource = (node: Plot) =>
  node.content.map((child) => (child.isText ? String(child.param) : "\n")).join("");

// Preview is an editor decoration, never a replacement of the shared source.
// Position mapping keeps local edit mode attached to the same native block.

const diagramMode: Transaction.Effect.Type<DiagramModeValue> = Transaction.Effect.define({
  map(value: DiagramModeValue, mapping) {
    const pos = mapping.mapPos(value.pos, 1, "after");
    return pos == null ? undefined : { ...value, pos };
  },
});

const editingDiagrams: GardState.Field<Set<number>> = GardState.Field.define({
  create(): Set<number> {
    return new Set();
  },
  update(previous, transaction) {
    const next: Set<number> = new Set();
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

const showCode = (state: GardState, node: Plot, pos: number) =>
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

  const visibleEndpoint = (position: number, side: -1 | 1) => {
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

function openDiagram(editor: Wordgard, dom: HTMLElement) {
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

function diagramActions(
  editor: Wordgard,
  dom: HTMLElement,
  toggle?: HTMLElement,
  extra?: HTMLElement,
  wide?: HTMLElement,
  zoom?: HTMLElement,
): HTMLDivElement {
  const actions = document.createElement("div");
  actions.className = "wordgard-diagram-actions";
  actions.setAttribute("role", "group");
  actions.setAttribute("aria-label", "Diagram actions");
  // `zoom`, `wide` and `extra` (Maximize) lead, so Edit/Preview and Copy keep
  // the same corner positions in the rendered and source views.
  if (zoom) actions.append(zoom);
  if (wide) actions.append(wide);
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

// Match Pele's built-in zoom button step (1.25^2) and default maxScale (3).
const DIAGRAM_ZOOM_STEP = 1.25 * 1.25;
const DIAGRAM_MAX_SCALE = 3;

/**
 * External zoom controls for an inline Pele diagram, placed in
 * `.wordgard-diagram-actions` outside the ResizeObserver-measured canvas so
 * showing or hiding them never changes the diagram's available width.
 */
export function createDiagramZoomControls(
  canvas: HTMLElement,
  doc: Document = canvas.ownerDocument,
): DiagramZoomControls {
  const element = doc.createElement("div");
  element.className = "wordgard-diagram-zoom";
  element.setAttribute("role", "group");
  element.setAttribute("aria-label", "Zoom");
  element.hidden = true;

  // The action row is right-anchored, so Reset leads: showing it widens the row
  // to the left and Zoom in stays under a pointer that clicks it repeatedly.
  const reset = element.appendChild(
    diagramButton("Reset zoom", "resetZoom", "wordgard-diagram-zoom-reset", doc),
  );
  reset.hidden = true;
  const zoomOut = element.appendChild(
    diagramButton("Zoom out", "zoomOut", "wordgard-diagram-zoom-out", doc),
  );
  const zoomIn = element.appendChild(
    diagramButton("Zoom in", "zoomIn", "wordgard-diagram-zoom-in", doc),
  );

  let currentSvg: SVGSVGElement | null = null;
  let currentZoom: DiagramZoom | null = null;
  let viewBoxObserver: MutationObserver | null = null;
  let resizeObserver: ResizeObserver | null = null;

  const setAriaDisabled = (button: HTMLButtonElement, disabled: boolean) => {
    if (disabled) button.setAttribute("aria-disabled", "true");
    else button.removeAttribute("aria-disabled");
  };

  const restoreFocusFromHidden = () => {
    const active = doc.activeElement as HTMLElement | null;
    if (!active || !element.contains(active)) return;
    const actions = element.closest(".wordgard-diagram-actions");
    const buttons = actions
      ? (Array.from(
          actions.querySelectorAll("button:not([hidden]):not([aria-disabled='true'])"),
        ) as HTMLButtonElement[])
      : [];
    const sibling = buttons.find((button) => !element.contains(button));
    if (sibling) sibling.focus({ preventScroll: true });
    else active.blur?.();
  };

  const sync = (disposing = false) => {
    const naturalWidth = currentSvg ? svgSize(currentSvg).width : 0;
    const canZoom = !!currentZoom && !!currentSvg && naturalWidth > 0 && currentZoom.fit < 0.999;
    if (!canZoom || !currentZoom) {
      if (!disposing) restoreFocusFromHidden();
      element.hidden = true;
      reset.hidden = true;
      setAriaDisabled(zoomIn, true);
      setAriaDisabled(zoomOut, true);
      return;
    }
    const { scale, fit } = currentZoom;
    const maxScale = Math.max(fit, DIAGRAM_MAX_SCALE);
    const zoomed = scale > fit * 1.001;
    element.hidden = false;
    setAriaDisabled(zoomIn, scale >= maxScale * 0.999);
    setAriaDisabled(zoomOut, !zoomed);
    if (!zoomed && doc.activeElement === reset) zoomIn.focus({ preventScroll: true });
    reset.hidden = !zoomed;
  };

  zoomOut.onclick = () => {
    if (!currentZoom || zoomOut.getAttribute("aria-disabled") === "true") return;
    currentZoom.zoomBy(1 / DIAGRAM_ZOOM_STEP);
    sync();
  };
  zoomIn.onclick = () => {
    if (!currentZoom || zoomIn.getAttribute("aria-disabled") === "true") return;
    currentZoom.zoomBy(DIAGRAM_ZOOM_STEP);
    sync();
  };
  reset.onclick = () => {
    if (!currentZoom) return;
    currentZoom.reset();
    sync();
  };

  const attach = (svg: SVGSVGElement | null, zoom: DiagramZoom | undefined) => {
    viewBoxObserver?.disconnect();
    viewBoxObserver = null;
    currentSvg = svg;
    currentZoom = zoom ?? null;
    const win = doc.defaultView;
    if (svg && currentZoom) {
      if (win?.MutationObserver) {
        viewBoxObserver = new win.MutationObserver(() => sync());
        viewBoxObserver.observe(svg, { attributes: true, attributeFilter: ["viewBox"] });
      }
      if (!resizeObserver && win?.ResizeObserver) {
        resizeObserver = new win.ResizeObserver(() => sync());
        resizeObserver.observe(canvas);
      }
    } else {
      resizeObserver?.disconnect();
      resizeObserver = null;
    }
    sync();
  };

  const dispose = () => {
    viewBoxObserver?.disconnect();
    viewBoxObserver = null;
    resizeObserver?.disconnect();
    resizeObserver = null;
    currentSvg = null;
    currentZoom = null;
    sync(true);
  };

  return { element, zoomOut, zoomIn, reset, attach, sync, dispose };
}

/**
 * The SVG Pele rendered into `canvas`, if it has rendered one.
 */
export const renderedSvg = (canvas: Element): SVGSVGElement | null => {
  const svg = canvas.querySelector(":scope > svg") as SVGSVGElement | null;
  return svg;
};

/**
 * The rendered diagram's container and header. The header holds only the
 * diagram actions: the renderer draws the diagram's own title inside the SVG,
 * and the source view's language menu is where a reader sees that the block is
 * Mermaid. The title, when the source has one, names the region for assistive
 * technology.
 */
export function diagramFrame(source: string): { dom: HTMLElement; header: HTMLDivElement } {
  const dom = document.createElement("section");
  dom.className = "wordgard-widget wordgard-diagram";
  dom.tabIndex = -1;
  dom.setAttribute("aria-label", mermaidTitle(source) ?? "Diagram");
  const header = dom.appendChild(document.createElement("div"));
  header.className = "wordgard-diagram-header";
  return { dom, header };
}

const diagram: Widget.Type<{ source: string; editable: boolean }> = Widget.define({
  eq: (a, b) => a.source === b.source && a.editable === b.editable,
  render({ source, editable }, editor) {
    const { dom, header } = diagramFrame(source);
    let edit;
    if (editable) {
      edit = diagramButton("Edit diagram", "code", "wordgard-diagram-edit");
      edit.onclick = () => openDiagram(editor, dom);
    }
    const maximize = maximizeButton();
    const wideToggle = createWideToggle({
      target: () => dom.closest(".wordgard-diagram-block"),
      blockKey: `diagram:${source.trim().slice(0, 48)}`,
      defaultWide: false,
      noun: "diagram",
    });
    const status = dom.appendChild(document.createElement("p"));
    status.textContent = "Rendering diagram…";
    status.setAttribute("role", "status");
    const canvas = dom.appendChild(document.createElement("div"));
    canvas.className = "wordgard-diagram-canvas";
    const zoomControls = createDiagramZoomControls(canvas);
    header.append(
      diagramActions(editor, dom, edit, maximize, wideToggle.button, zoomControls.element),
    );

    const state: DiagramMountState = {
      alive: false,
      source,
      canvas,
      status,
      maximize,
      zoomControls,
      syncWide: wideToggle.sync,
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
    state.syncWide();
    state.alive = true;
    state.timer = setTimeout(
      () =>
        Promise.all([
          loadMermaid(),
          state.source.includes("$$") ? import("./diagram-math.ts") : null,
        ])
          .catch((error) => {
            try {
              rendererUnavailable();
            } catch {}
            throw error;
          })
          .then(([{ mountMermaid }, equations]) => {
            if (!state.alive) return;
            state.instance = mountMermaid(
              state.canvas,
              state.source,
              `pages-wordgard-${++diagramId}`,
              {
                zoomControls: false,
                typeset: equations?.diagramMath,
                onRender: () => {
                  if (!state.alive) return;
                  state.status.hidden = true;
                  const svg = renderedSvg(state.canvas);
                  state.maximize.hidden = !svg;
                  state.zoomControls.attach(svg, state.instance?.zoom);
                },
                onError: (error) => {
                  if (!state.alive) return;
                  state.status.hidden = false;
                  state.maximize.hidden = true;
                  state.zoomControls.attach(null, undefined);
                  state.status.textContent =
                    error instanceof Error
                      ? `Diagram unavailable: ${error.message}`
                      : "Diagram unavailable.";
                },
              },
            );
            // Pele runs the initial onRender synchronously before returning
            // the handle and initializing `.zoom`, so attach once it exists.
            state.zoomControls.attach(renderedSvg(state.canvas), state.instance.zoom);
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
    const instance = state.instance;
    state.instance = null;
    state.zoomControls.dispose();
    instance?.destroy();
    // The Page moved on (navigation, or a peer replaced this diagram): an
    // expanded copy of it must not outlive the editor that showed it.
    state.viewer?.close({ unmounting: true });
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
      const editButton = editor.nodeDOM(block.pos)?.querySelector(".wordgard-diagram-edit") as
        | HTMLElement
        | null
        | undefined;
      editButton?.focus();
    };
    return host;
  },
  propagateEvent: false,
  inFlow: false,
});

export function selectCodeLanguage(
  editor: Wordgard,
  block: { pos: number; node: WGNode } | null | undefined,
  language: string,
): boolean {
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
    const editButton = editor.nodeDOM(block.pos)?.querySelector(".wordgard-diagram-edit") as
      | HTMLElement
      | null
      | undefined;
    editButton?.focus();
  } else editor.focus();
  return true;
}

export function wordgardWidgets() {
  return [
    editingDiagrams,
    visibleDiagramSelection,
    Decoration.Point.source.of((state) => {
      const entries: [Decoration.Point, number][] = [];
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

const languageMenu: Widget.Type<{ value: string; languages: readonly string[] }> = Widget.define({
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

export function wordgardCodeLanguages(languages: readonly string[]) {
  return [
    Decoration.Point.source.of((state) => {
      const entries: [Decoration.Point, number][] = [];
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
        const select = editor.nodeDOM(block.before)?.querySelector("select.wg-code-language") as
          | HTMLSelectElement
          | null
          | undefined;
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
