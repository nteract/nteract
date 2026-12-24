import { Elt } from "wordgard/doc";
import { Decoration, Widget } from "wordgard/editor";
import { GardSelection } from "wordgard/state";
import { validAlignment } from "../model/node-registry.ts";
import { COMMENT_ACCESS_EVENT, embedDiscussion } from "./embed-discussion.ts";
import { PagesImage } from "./wordgard-model.ts";
import { imageLifecycle } from "./image-lifecycle.ts";
import { validAssetId } from "../shared/image-assets.ts";
import { maximizeButton } from "./diagram-icons.ts";
import { openImageViewer } from "./diagram-viewer.ts";
import { matchesCurrentFocus, watchFocusHistory } from "./expanded-history.ts";

export type EmbedComments = import("./embed-discussion.ts").EmbedComments;
export type ImageAttrs = import("./image-lifecycle.ts").ImageAttrs;
export type ImageNodeAttrs = ImageAttrs & { align?: unknown };
/** How a read-only page loads its images (wordgard-page-config.ts): at
 * once, from the addresses `address` maps stored ones to, in the theme
 * `theme` holds. */
export type ImageLoading = {
  eager: boolean;
  address: ((url: unknown) => unknown) | null;
  theme: Pick<import("./theme.ts").ThemeStore, "getSnapshot" | "subscribe"> | null;
};
export type ImageWidgetValue = {
  attrs: ImageNodeAttrs;
  comments: EmbedComments | null;
  expand: boolean;
  loading: ImageLoading | null;
};
export type ImageMountState = {
  stopHistory: () => void;
  revisit: () => void;
  lifecycle: ReturnType<typeof imageLifecycle>;
  viewer: import("./diagram-viewer.ts").DiagramViewerHandle | null;
  comment: HTMLButtonElement | null;
};

const closestElement = (target: EventTarget | null, selector: string): Element | null => {
  const el = target as { closest?: (s: string) => Element | null } | null;
  return el?.closest?.(selector) ?? null;
};

/**
 * Events on the image's own controls (Comment and Expand) are the image's;
 * everything else reaches Wordgard, which selects the node.
 */
export const imageEventReachesEditor = (event: Event): boolean =>
  !closestElement(event.target, ".wordgard-diagram-actions");

const plainClick = (event: MouseEvent) =>
  !event.defaultPrevented &&
  event.button === 0 &&
  !event.shiftKey &&
  !event.metaKey &&
  !event.ctrlKey &&
  !event.altKey;

const mounted: WeakMap<Node, ImageMountState> = new WeakMap();

const IMAGE_COMPARE_KEYS: readonly ("src" | "dark_src" | "alt" | "title")[] = [
  "src",
  "dark_src",
  "alt",
  "title",
];

/**
 * One image node: the img the lifecycle draws, and its corner controls.
 *
 * - Editing, a click selects the node and a double-click expands it.
 * - Reading (the editor isn't editable), a click expands it.
 * - Expand opens the loaded image in the expanded viewer.
 * - Comment, with `comments`, selects the node and opens the composer. It
 *   shows only while `comments.allowed()`.
 */
const image: Widget.Type<ImageWidgetValue> = Widget.define({
  eq: (a, b) =>
    IMAGE_COMPARE_KEYS.every((key) => a.attrs[key] === b.attrs[key]) &&
    a.comments === b.comments &&
    a.expand === b.expand &&
    a.loading === b.loading,
  render({ attrs, comments, expand, loading }, editor) {
    const doc = editor.dom.ownerDocument;
    const dom = doc.createElement("span");
    dom.className = "pages-image";
    const box = dom.appendChild(doc.createElement("span"));
    box.className = "pages-image-box";
    const slot = box.appendChild(doc.createElement("span"));
    slot.className = "pages-image-slot";
    const actions = expand || comments ? doc.createElement("span") : null;
    const expandButton = expand ? maximizeButton("Expand image", doc) : null;
    const assetIdFromUrl = (src: unknown): string | null => {
      if (typeof src !== "string") return null;
      const match = src.match(/\/assets\/([a-f0-9]{64})(?:$|[?#])/);
      return match && validAssetId(match[1]) ? match[1] : null;
    };
    const imageAssetId = assetIdFromUrl(attrs.src) ?? assetIdFromUrl(attrs.dark_src);
    const target = imageAssetId ? { kind: "image" as const, id: imageAssetId } : null;
    if (imageAssetId) dom.dataset.imageAssetId = imageAssetId;
    const wantsImage = () =>
      expand &&
      dom.isConnected &&
      matchesCurrentFocus(target, doc.defaultView) &&
      doc.querySelector(`.pages-image[data-image-asset-id="${imageAssetId}"]`) === dom;
    let autoOpened = false;

    const lifecycle = imageLifecycle(slot, attrs, {
      ...(loading?.eager && { eager: true }),
      ...(loading?.address && { address: loading.address }),
      ...(loading?.theme && { store: loading.theme }),
      onChange: (phase) => {
        dom.dataset.imageState = phase;
        if (expandButton) expandButton.hidden = phase !== "ready";
        if ((phase === "preferred" || phase === "fallback") && wantsImage()) {
          const img = slot.querySelector("img");
          if (img) img.loading = "eager";
        }
        if (phase === "ready" && !autoOpened && wantsImage()) {
          autoOpened = true;
          open(expandButton, true);
        }
      },
    });

    const state: ImageMountState = {
      lifecycle,
      viewer: null,
      comment: null,
      stopHistory: () => {},
      revisit: () => {
        if (wantsImage() && (!state.viewer || state.viewer.state.name === "closed")) {
          if (lifecycle.image) open(expandButton, true);
          else {
            const img = slot.querySelector("img");
            if (img) img.loading = "eager";
          }
        }
      },
    };
    mounted.set(dom, state);

    const open = (opener: HTMLElement | null, fromUrl = false) => {
      const img = lifecycle.image;
      if (!expand || !img) return false;
      state.viewer = openImageViewer({
        image: img,
        label: attrs.alt || attrs.title || "Image",
        opener,
        focus: imageAssetId ? { kind: "image", id: imageAssetId } : null,
        fromUrl,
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
    if (state) {
      state.stopHistory();
      state.stopHistory = watchFocusHistory(dom, state.revisit);
      state.lifecycle.connect();
    }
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
    state.stopHistory();
    state.lifecycle.disconnect();
    // Wordgard reconnects a widget it rewraps in the same update, before the
    // reader could have done anything; a viewer still open after that belongs
    // to an image that left the Page.
    queueMicrotask(() => {
      if (!dom.isConnected) {
        state.viewer?.close({ unmounting: true });
        state.viewer = null;
      }
    });
  },
  propagateEvent: imageEventReachesEditor,
});

/**
 * Draw Page images. `expand` adds the Expand control and the click and
 * double-click that open the expanded viewer. `comments`
 * (`{ allowed, open(dom) }`) adds Comment on image. `loading` (ImageLoading)
 * loads each image at once, from a mapped address or in a fixed theme;
 * without it an image loads lazily from its stored address in the tab's
 * theme.
 */
export const wordgardImages = ({
  comments = null,
  expand = false,
  loading = null,
}: { comments?: EmbedComments | null; expand?: boolean; loading?: ImageLoading | null } = {}) =>
  Decoration.Tag.shape(
    PagesImage,
    (tag) => {
      const attrs = tag.param as ImageNodeAttrs;
      const { align } = attrs;
      return Elt.mk(
        "span",
        {
          class: "pages-image-node",
          ...(validAlignment(align) && { "data-image-align": align }),
        },
        [image.of({ attrs, comments, expand, loading })],
      );
    },
    { atom: true },
  );
