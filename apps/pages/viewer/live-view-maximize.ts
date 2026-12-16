// Keep the iframe mounted at its inline layout width. Moving it would reload
// the module, and reflowing a chart can reset a selection or a 3D camera.
import { diagramButton, diagramIcon } from "./diagram-icons.ts";
import { fitScale, scaleLimits, ZOOM_STEP } from "./diagram-viewer-machine.ts";
import { offerExpandedVisual } from "./expanded-preview.ts";
import { matchesCurrentFocus, openExpandedHistory, watchFocusHistory } from "./expanded-history.ts";
import { validViewId } from "../shared/views.ts";
import type { ExpandedHistoryHandle } from "./expanded-history.ts";

export type LiveViewMaximizeState =
  | Readonly<{ name: "inline" }>
  | Readonly<{ name: "open" }>
  | Readonly<{ name: "closing" }>
  | Readonly<{ name: "destroyed" }>;

export type LiveViewMaximizeEvent =
  | { type: "open"; fromUrl: boolean; hasFrame: boolean }
  | { type: "requestClose" }
  | { type: "beforeClose" }
  | { type: "finalizeCheck"; popoverOpen: boolean }
  | { type: "toggleClosed"; popoverOpen: boolean }
  | { type: "destroy" };

export type LiveViewMaximizeEffect =
  | { type: "enterExpanded"; fromUrl: boolean }
  | { type: "hidePopover" }
  | { type: "leaveExpanded"; unmounting: boolean }
  | { type: "scheduleFinalizeCheck" }
  | { type: "stripPopover" }
  | { type: "restoreFocus" };

const INLINE: LiveViewMaximizeState = Object.freeze({ name: "inline" });
const OPEN: LiveViewMaximizeState = Object.freeze({ name: "open" });
const CLOSING: LiveViewMaximizeState = Object.freeze({ name: "closing" });
const DESTROYED: LiveViewMaximizeState = Object.freeze({ name: "destroyed" });

export const initialLiveViewMaximizeState: LiveViewMaximizeState = INLINE;

export function transitionLiveViewMaximize(
  state: LiveViewMaximizeState,
  event: LiveViewMaximizeEvent,
): { state: LiveViewMaximizeState; effects: LiveViewMaximizeEffect[] } {
  switch (state.name) {
    case "destroyed":
      return { state, effects: [] };

    case "inline":
      switch (event.type) {
        case "open":
          if (!event.hasFrame) return { state, effects: [] };
          return {
            state: OPEN,
            effects: [{ type: "stripPopover" }, { type: "enterExpanded", fromUrl: event.fromUrl }],
          };
        case "destroy":
          return { state: DESTROYED, effects: [{ type: "stripPopover" }] };
        default:
          return { state, effects: [] };
      }

    case "open":
      switch (event.type) {
        case "open":
          if (event.fromUrl) return { state, effects: [] };
          return { state, effects: [{ type: "hidePopover" }] };
        case "requestClose":
          return { state, effects: [{ type: "hidePopover" }] };
        case "beforeClose":
          return {
            state: CLOSING,
            effects: [
              { type: "leaveExpanded", unmounting: false },
              { type: "scheduleFinalizeCheck" },
            ],
          };
        case "toggleClosed":
          if (event.popoverOpen) return { state, effects: [] };
          return {
            state: INLINE,
            effects: [
              { type: "leaveExpanded", unmounting: false },
              { type: "stripPopover" },
              { type: "restoreFocus" },
            ],
          };
        case "destroy":
          return {
            state: DESTROYED,
            effects: [
              { type: "leaveExpanded", unmounting: true },
              { type: "hidePopover" },
              { type: "stripPopover" },
            ],
          };
        case "finalizeCheck":
          return { state, effects: [] };
      }

    case "closing":
      switch (event.type) {
        case "open":
          if (!event.hasFrame) return { state: INLINE, effects: [{ type: "stripPopover" }] };
          return {
            state: OPEN,
            effects: [{ type: "stripPopover" }, { type: "enterExpanded", fromUrl: event.fromUrl }],
          };
        case "finalizeCheck":
        case "toggleClosed":
          if (event.popoverOpen) return { state, effects: [] };
          return {
            state: INLINE,
            effects: [{ type: "stripPopover" }, { type: "restoreFocus" }],
          };
        case "destroy":
          return {
            state: DESTROYED,
            effects: [{ type: "hidePopover" }, { type: "stripPopover" }],
          };
        case "requestClose":
        case "beforeClose":
          return { state, effects: [] };
      }
  }
}

function isPopoverOpen(root: HTMLElement): boolean {
  try {
    return root.matches(":popover-open");
  } catch {
    return false;
  }
}

function toggleNewState(event: Event): string | undefined {
  return "newState" in event && typeof (event as ToggleEvent).newState === "string"
    ? (event as ToggleEvent).newState
    : undefined;
}

export function liveViewMaximize(root: HTMLElement, stage: HTMLElement, label: string) {
  const doc = root.ownerDocument;
  const button = diagramButton(label, "maximize", "wordgard-diagram-maximize", doc);
  button.hidden = true;
  button.setAttribute("aria-expanded", "false");
  stage.classList.add("live-view-stage");

  let state: LiveViewMaximizeState = initialLiveViewMaximizeState;
  let session: { teardown: (unmounting: boolean) => void } | null = null;
  let autoOpened = false;

  const currentViewId = (): string | null => {
    const id = root.closest<HTMLElement>("[data-view-id]")?.getAttribute("data-view-id");
    return validViewId(id) ? id : null;
  };

  const enterExpanded = (fromUrl: boolean) => {
    const frame = stage.querySelector("iframe");
    if (!frame) {
      state = INLINE;
      return;
    }
    const size = frame.getBoundingClientRect();
    const zoom = doc.createElement("span");
    zoom.className = "live-view-zoom";
    const less = diagramButton("Zoom out", "zoomOut", "", doc);
    const more = diagramButton("Zoom in", "zoomIn", "", doc);
    const percent = doc.createElement("span");
    const fit = doc.createElement("button");
    fit.type = "button";
    fit.textContent = "Fit";
    fit.className = "wordgard-diagram-action";
    zoom.append(less, percent, more, fit);
    button.before(zoom);
    root.popover = "auto";
    stage.style.setProperty("--live-view-width", `${size.width}px`);
    const inlineLabel = root.getAttribute("aria-label");
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "true");
    root.setAttribute("aria-label", inlineLabel || frame.title || "Interactive view");
    try {
      root.showPopover();
    } catch {
      zoom.remove();
      root.removeAttribute("role");
      root.removeAttribute("aria-modal");
      if (inlineLabel === null) root.removeAttribute("aria-label");
      stage.style.removeProperty("--live-view-width");
      root.removeAttribute("popover");
      state = INLINE;
      return;
    }

    const viewId = currentViewId();
    const historyHandle: ExpandedHistoryHandle = openExpandedHistory({
      focus: viewId ? { kind: "view", id: viewId } : null,
      fromUrl,
      onClose: () => dispatch({ type: "requestClose" }),
      win: doc.defaultView,
    });

    button.title = "Close expanded view";
    button.setAttribute("aria-label", button.title);
    button.setAttribute("aria-expanded", "true");
    button.replaceChildren(diagramIcon("close", doc));
    button.focus({ preventScroll: true });

    let chosen: number | null = null;
    let scale = 1;
    function resize() {
      const fitted = fitScale(size, { width: stage.clientWidth, height: stage.clientHeight });
      const { min, max } = scaleLimits(fitted);
      scale = Math.max(min, Math.min(max, chosen ?? fitted));
      stage.style.setProperty("--live-view-scale", String(scale));
      percent.textContent = `${Math.round(scale * 100)}%`;
      less.disabled = scale <= min;
      more.disabled = scale >= max;
    }
    less.onclick = () => {
      chosen = scale / ZOOM_STEP;
      resize();
    };
    more.onclick = () => {
      chosen = scale * ZOOM_STEP;
      resize();
    };
    fit.onclick = () => {
      chosen = null;
      resize();
    };
    resize();
    const ResizeObserverCtor = doc.defaultView?.ResizeObserver ?? globalThis.ResizeObserver;
    const observer = ResizeObserverCtor ? new ResizeObserverCtor(resize) : null;
    observer?.observe(stage);

    const keepFocus = (event: FocusEvent) => {
      if (!event.composedPath().includes(root)) button.focus({ preventScroll: true });
    };
    doc.addEventListener("focusin", keepFocus);

    const releasePreview = offerExpandedVisual({
      source: stage,
      container: root,
      close: () => dispatch({ type: "requestClose" }),
    });
    session = {
      teardown(unmounting: boolean) {
        releasePreview();
        doc.removeEventListener("focusin", keepFocus);
        observer?.disconnect();
        historyHandle.close({ unmounting });
        zoom.remove();
        root.removeAttribute("role");
        root.removeAttribute("aria-modal");
        if (inlineLabel === null) root.removeAttribute("aria-label");
        stage.style.removeProperty("--live-view-width");
        stage.style.removeProperty("--live-view-scale");
        stage.scrollTo?.(0, 0);
        button.title = label;
        button.setAttribute("aria-label", label);
        button.setAttribute("aria-expanded", "false");
        button.replaceChildren(diagramIcon("maximize", doc));
      },
    };
  };

  const runEffect = (effect: LiveViewMaximizeEffect) => {
    switch (effect.type) {
      case "enterExpanded":
        enterExpanded(effect.fromUrl);
        break;
      case "hidePopover":
        if (isPopoverOpen(root)) {
          root.hidePopover();
        } else if (state.name === "open") {
          dispatch({ type: "toggleClosed", popoverOpen: false });
        }
        break;
      case "leaveExpanded": {
        const active = session;
        session = null;
        active?.teardown(effect.unmounting);
        break;
      }
      case "scheduleFinalizeCheck":
        // Native light dismiss (Escape / outside click) can run a microtask
        // checkpoint before :popover-open flips to false; when that happens,
        // the closing state stays active until toggle(newState: "closed").
        queueMicrotask(() => {
          dispatch({ type: "finalizeCheck", popoverOpen: isPopoverOpen(root) });
        });
        break;
      case "stripPopover":
        root.removeAttribute("popover");
        break;
      case "restoreFocus":
        if (root.isConnected && doc.activeElement === doc.body) {
          button.focus({ preventScroll: true });
        }
        break;
    }
  };

  const dispatch = (event: LiveViewMaximizeEvent) => {
    const next = transitionLiveViewMaximize(state, event);
    state = next.state;
    for (const effect of next.effects) runEffect(effect);
  };

  const onBeforeToggle = (event: Event) => {
    if (toggleNewState(event) !== "closed") return;
    dispatch({ type: "beforeClose" });
  };

  const onToggle = (event: Event) => {
    if (toggleNewState(event) !== "closed") return;
    dispatch({ type: "toggleClosed", popoverOpen: isPopoverOpen(root) });
  };

  root.addEventListener("beforetoggle", onBeforeToggle);
  root.addEventListener("toggle", onToggle);

  const open = (fromUrl: boolean) => {
    dispatch({ type: "open", fromUrl, hasFrame: Boolean(stage.querySelector("iframe")) });
  };

  button.onclick = () => open(false);

  const maybeAutoOpen = () => {
    if (
      !root.isConnected ||
      autoOpened ||
      button.hidden ||
      state.name !== "inline" ||
      isPopoverOpen(root)
    ) {
      return;
    }
    const viewId = currentViewId();
    if (!viewId || !matchesCurrentFocus({ kind: "view", id: viewId }, doc.defaultView)) return;
    if (
      doc.querySelector(`.wordgard-view-embed[data-view-id="${viewId}"]`) !==
      root.closest(".wordgard-view-embed")
    )
      return;
    autoOpened = true;
    open(true);
  };

  const stop = watchFocusHistory(root, () => {
    autoOpened = false;
    maybeAutoOpen();
  });
  return {
    button,
    maybeAutoOpen,
    destroy: () => {
      stop();
      root.removeEventListener("beforetoggle", onBeforeToggle);
      root.removeEventListener("toggle", onToggle);
      dispatch({ type: "destroy" });
    },
  };
}
