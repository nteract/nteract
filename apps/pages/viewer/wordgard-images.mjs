// @ts-check
import { Elt } from "wordgard/doc";
import { Decoration, Widget } from "wordgard/editor";
import { GardSelection } from "wordgard/state";
import { validAlignment } from "../model/node-registry.mjs";
import { COMMENT_ACCESS_EVENT, embedDiscussion } from "./embed-discussion.mjs";
import { PagesImage } from "./wordgard-model.mjs";
import { imageLifecycle } from "./image-lifecycle.mjs";
import { maximizeButton } from "./diagram-icons.mjs";
import { openImageViewer } from "./diagram-viewer.mjs";

/**
 * @typedef {import("./embed-discussion.mjs").EmbedComments} EmbedComments
 * @typedef {import("./image-lifecycle.mjs").ImageAttrs} ImageAttrs
 * @typedef {ImageAttrs & { align?: unknown }} ImageNodeAttrs
 * @typedef {{
 *   attrs: ImageNodeAttrs;
 *   comments: EmbedComments | null;
 *   expand: boolean;
 * }} ImageWidgetValue
 * @typedef {{
 *   lifecycle: ReturnType<typeof imageLifecycle>;
 *   viewer: { close(): void } | null;
 *   comment: HTMLButtonElement | null;
 * }} ImageMountState
 */

/**
 * @param {EventTarget | null} target
 * @param {string} selector
 * @returns {Element | null}
 */
const closestElement = (target, selector) => {
  const el = /** @type {{ closest?: (s: string) => Element | null } | null} */ (target);
  return el?.closest?.(selector) ?? null;
};

/** Events on the image's own controls (Comment and Expand) are the image's;
 * everything else reaches Wordgard, which selects the node.
 * @param {Event} event
 * @returns {boolean} */
export const imageEventReachesEditor = (event) =>
  !closestElement(event.target, ".wordgard-diagram-actions");

/** @param {MouseEvent} event */
const plainClick = (event) =>
  !event.defaultPrevented &&
  event.button === 0 &&
  !event.shiftKey &&
  !event.metaKey &&
  !event.ctrlKey &&
  !event.altKey;

/** @type {WeakMap<Node, ImageMountState>} */
const mounted = new WeakMap();

/** @type {readonly ("src" | "dark_src" | "alt" | "title")[]} */
const IMAGE_COMPARE_KEYS = ["src", "dark_src", "alt", "title"];

/**
 * One image node: the img the lifecycle draws, and its corner controls.
 *
 * - Editing, a click selects the node and a double-click expands it.
 * - Reading (the editor isn't editable), a click expands it.
 * - Expand opens the loaded image in the expanded viewer.
 * - Comment, with `comments`, selects the node and opens the composer. It
 *   shows only while `comments.allowed()`.
 * @type {Widget.Type<ImageWidgetValue>}
 */
const image = Widget.define({
  eq: (a, b) =>
    IMAGE_COMPARE_KEYS.every((key) => a.attrs[key] === b.attrs[key]) &&
    a.comments === b.comments &&
    a.expand === b.expand,
  render({ attrs, comments, expand }, editor) {
    const doc = editor.dom.ownerDocument;
    const dom = doc.createElement("span");
    dom.className = "pages-image";
    const box = dom.appendChild(doc.createElement("span"));
    box.className = "pages-image-box";
    const slot = box.appendChild(doc.createElement("span"));
    slot.className = "pages-image-slot";
    const actions = expand || comments ? doc.createElement("span") : null;
    const expandButton = expand ? maximizeButton("Expand image", doc) : null;
    const lifecycle = imageLifecycle(slot, attrs, {
      onChange: (phase) => {
        dom.dataset.imageState = phase;
        if (expandButton) expandButton.hidden = phase !== "ready";
      },
    });
    /** @type {ImageMountState} */
    const state = { lifecycle, viewer: null, comment: null };
    mounted.set(dom, state);

    /** @param {HTMLElement | null} opener */
    const open = (opener) => {
      const img = lifecycle.image;
      if (!expand || !img) return false;
      state.viewer = openImageViewer({
        image: img,
        label: attrs.alt || attrs.title || "Image",
        opener,
      });
      return true;
    };
    const select = () => {
      const found = editor.nodeFromDOM(dom);
      if (!found || found.node.type !== PagesImage) return;
      editor.focus();
      editor.dispatch({
        selection: GardSelection.node(found.pos, found.node),
        userEvent: "select.pointer",
      });
    };
    dom.addEventListener("click", (event) => {
      if (!plainClick(event) || !imageEventReachesEditor(event)) return;
      // A reader's content isn't focusable; focus returns to Expand instead.
      if (!editor.editable && open(expandButton ?? editor.contentDOM)) {
        // The viewer has focus now. Wordgard's own click handling would take
        // it back to the Page behind the modal, where Escape can't reach it.
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      select();
    });
    dom.addEventListener("dblclick", (event) => {
      if (!plainClick(event) || !imageEventReachesEditor(event) || !editor.editable) return;
      if (!open(editor.contentDOM)) return;
      event.preventDefault();
      event.stopPropagation();
    });

    if (!actions) return dom;
    actions.className = "wordgard-diagram-actions pages-image-actions";
    actions.setAttribute("role", "group");
    actions.setAttribute("aria-label", "Image actions");
    if (comments) state.comment = embedDiscussion(actions, "image", comments, dom);
    if (expandButton) {
      actions.append(expandButton);
      expandButton.addEventListener("pointerdown", (event) => event.preventDefault());
      expandButton.addEventListener("click", () => open(expandButton));
    }
    box.append(actions);
    return dom;
  },
  connect(_value, dom) {
    const state = mounted.get(dom);
    state?.lifecycle.connect();
    // Defer the post-connect refresh until after Wordgard finishes updating its
    // DOM/change-set mapping; calling posAtDOM synchronously inside connect()
    // flushes mid-patch DOM state and triggers Mismatched change set lengths.
    const EventCtor = dom.ownerDocument.defaultView?.Event ?? Event;
    queueMicrotask(() => {
      if (dom.isConnected) state?.comment?.dispatchEvent(new EventCtor(COMMENT_ACCESS_EVENT));
    });
  },
  disconnect(_value, dom) {
    const state = mounted.get(dom);
    if (!state) return;
    state.lifecycle.disconnect();
    // Wordgard reconnects a widget it rewraps in the same update, before the
    // reader could have done anything; a viewer still open after that belongs
    // to an image that left the Page.
    queueMicrotask(() => {
      if (!dom.isConnected) {
        state.viewer?.close();
        state.viewer = null;
      }
    });
  },
  propagateEvent: imageEventReachesEditor,
});

/**
 * Draw Page images. `expand` adds the Expand control and the click and
 * double-click that open the expanded viewer. `comments`
 * (`{ allowed, open(dom) }`) adds Comment on image.
 * @param {{ comments?: EmbedComments | null; expand?: boolean }} [options]
 */
export const wordgardImages = ({ comments = null, expand = false } = {}) =>
  Decoration.Tag.shape(
    PagesImage,
    (tag) => {
      const attrs = /** @type {ImageNodeAttrs} */ (tag.param);
      const { align } = attrs;
      return Elt.mk(
        "span",
        {
          class: "pages-image-node",
          ...(validAlignment(align) && { "data-image-align": align }),
        },
        [image.of({ attrs, comments, expand })],
      );
    },
    { atom: true },
  );
