import { themeStore } from "./theme.ts";
import { safeUrl } from "../shared/safe-url.ts";

export type ImagePhase = "idle" | "preferred" | "fallback" | "ready" | "failed";
export type ImageRequestToken = Record<string, never>;
export type ImageState =
  | { phase: "idle"; request: null }
  | {
      phase: "preferred";
      src: string | null;
      preferred: string;
      url: string;
      request: ImageRequestToken;
    }
  | { phase: "fallback"; src: string; preferred: string; url: string; request: ImageRequestToken }
  | {
      phase: "ready";
      src: string | null;
      preferred: string;
      url: string;
      request: ImageRequestToken;
    }
  | {
      phase: "failed";
      src: string | null;
      preferred: string | null;
      url?: string;
      request: ImageRequestToken | null;
    };
export type ImageEvent =
  | { type: "source"; src?: unknown; dark_src?: unknown; theme: string }
  | { type: "load"; request: ImageRequestToken }
  | { type: "error"; request: ImageRequestToken };
export type ImageAttrs = {
  src?: unknown;
  dark_src?: unknown;
  alt?: string | null;
  title?: string | null;
};

export const IMAGE_INITIAL: Readonly<ImageState> = Object.freeze({ phase: "idle", request: null });

// Each attempt owns a fresh request object and a fresh img. No callback from
// an earlier theme or source can settle the current attempt. A source that
// resolves to the attempt already drawn (Wordgard reconnecting the widget, a
// theme change with no dark variant) is no change: the drawn img stays.

export function imageTransition(state: ImageState, event: ImageEvent): ImageState {
  if (event.type === "source") {
    const src = safeUrl(event.src) ? event.src : null;
    const dark = safeUrl(event.dark_src) ? event.dark_src : null;
    const preferred = event.theme === "dark" && dark ? dark : src;
    if (state.phase !== "idle" && state.src === src && state.preferred === preferred) return state;
    return preferred
      ? { phase: "preferred", src, preferred, url: preferred, request: {} }
      : { phase: "failed", src, preferred, request: null };
  }
  if (
    (state.phase !== "preferred" && state.phase !== "fallback") ||
    event.request !== state.request
  )
    return state;
  if (event.type === "load") return { ...state, phase: "ready" };
  if (event.type === "error")
    return state.phase === "preferred" && state.src && state.url !== state.src
      ? { ...state, phase: "fallback", src: state.src, url: state.src, request: {} }
      : { ...state, phase: "failed" };
  return state;
}

// Browser-native lazy loading owns the wait. There is deliberately no timer:
// an offscreen image must not fail merely because no request has started.
//
// Wordgard disconnects and reconnects a widget whose DOM it keeps whenever it
// wraps or unwraps it, as it does to draw a node selection. The drawn img must
// survive that: a fresh img has no height until it decodes, so replacing it
// collapses the line and the Page below it jumps. Disconnecting only stops
// following the theme.
//
// `onChange` hears each new phase; by default it marks `dom` with
// `data-image-state`. `eager` loads the image at once, for a page nobody
// scrolls. `address` maps a stored `src` or `dark_src` to the address the
// img loads; an address it maps to null draws as unavailable and is never
// requested. By default both load as stored.

export function imageLifecycle(
  dom: HTMLElement,
  attrs: ImageAttrs,
  {
    store = themeStore,
    onChange = (phase) => (dom.dataset.imageState = phase),
    eager = false,
    address = (url) => url,
  }: {
    store?: Pick<import("./theme.ts").ThemeStore, "getSnapshot" | "subscribe">;
    onChange?: (phase: ImagePhase) => void;
    eager?: boolean;
    address?: (url: unknown) => unknown;
  } = {},
): {
  connect(): void;
  disconnect(): void;
  readonly image: HTMLImageElement | null;
} {
  let state: ImageState = IMAGE_INITIAL;

  let unsubscribe: (() => void) | null = null;

  const dispatch = (event: ImageEvent) => {
    const next = imageTransition(state, event);
    if (next === state) return;
    const previous = state;
    state = next;
    if (
      state.request !== previous.request &&
      state.request &&
      (state.phase === "preferred" || state.phase === "fallback")
    ) {
      const request = state.request;
      const image = dom.ownerDocument.createElement("img");
      image.alt = attrs.alt ?? "";
      if (attrs.title != null) image.title = attrs.title;
      image.loading = eager ? "eager" : "lazy";
      image.onload = () => dispatch({ type: "load", request });
      image.onerror = () => dispatch({ type: "error", request });
      dom.replaceChildren(image);
      image.src = state.url;
    } else if (state.phase === "failed") {
      const notice = dom.ownerDocument.createElement("span");
      notice.textContent = attrs.alt ? `Image unavailable: ${attrs.alt}` : "";
      if (attrs.alt) {
        notice.setAttribute("role", "img");
        notice.setAttribute("aria-label", attrs.alt);
      } else notice.setAttribute("aria-hidden", "true");
      dom.replaceChildren(notice);
    }
    if (state.phase !== previous.phase) onChange(state.phase);
  };
  const update = () =>
    dispatch({
      type: "source",
      ...attrs,
      src: address(attrs.src),
      dark_src: address(attrs.dark_src),
      theme: store.getSnapshot().resolved,
    });
  return {
    connect() {
      if (unsubscribe) return;
      unsubscribe = store.subscribe(update);
      update();
    },
    disconnect() {
      unsubscribe?.();
      unsubscribe = null;
    },
    /** The img drawn for this node, once it has loaded. */
    get image() {
      if (state.phase !== "ready") return null;
      const img = dom.querySelector(":scope > img") as HTMLImageElement | null;
      return img;
    },
  };
}
