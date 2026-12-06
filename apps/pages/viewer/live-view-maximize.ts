// Keep the iframe mounted at its inline layout width. Moving it would reload
// the module, and reflowing a chart can reset a selection or a 3D camera.
import { diagramButton, diagramIcon } from "./diagram-icons.ts";
import { fitScale, scaleLimits, ZOOM_STEP } from "./diagram-viewer-machine.ts";
import { matchesCurrentFocus, openExpandedHistory, watchFocusHistory } from "./expanded-history.ts";
import { validViewId } from "../shared/views.ts";
import type { ExpandedHistoryHandle } from "./expanded-history.ts";

export function liveViewMaximize(root: HTMLElement, stage: HTMLElement, label: string) {
  const doc = root.ownerDocument;
  const button = diagramButton(label, "maximize", "wordgard-diagram-maximize", doc);
  button.hidden = true;
  button.setAttribute("aria-expanded", "false");
  stage.classList.add("live-view-stage");

  let endSession: ((unmounting?: boolean) => void) | undefined;
  let autoOpened = false;

  const currentViewId = (): string | null => {
    const id = root.closest<HTMLElement>("[data-view-id]")?.getAttribute("data-view-id");
    return validViewId(id) ? id : null;
  };

  const open = (fromUrl: boolean) => {
    if (root.matches(":popover-open")) {
      root.hidePopover();
      return;
    }
    // A native close queues its toggle notification. Restore inline layout
    // before measuring even if another click arrives in the same task.
    root.removeAttribute("popover");
    const frame = stage.querySelector("iframe");
    if (!frame) return;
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
    root.showPopover();

    const viewId = currentViewId();
    const historyHandle: ExpandedHistoryHandle = openExpandedHistory({
      focus: viewId ? { kind: "view", id: viewId } : null,
      fromUrl,
      onClose: () => {
        if (root.matches(":popover-open")) root.hidePopover();
      },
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
    const observer = new ResizeObserver(resize);
    observer.observe(stage);

    const keepFocus = (event: FocusEvent) => {
      if (!event.composedPath().includes(root)) button.focus({ preventScroll: true });
    };
    doc.addEventListener("focusin", keepFocus);
    const end = (unmounting = false) => {
      endSession = undefined;
      root.removeEventListener("beforetoggle", onBeforeToggle);
      doc.removeEventListener("focusin", keepFocus);
      observer.disconnect();
      historyHandle.close({ unmounting });
      zoom.remove();
      root.removeAttribute("role");
      root.removeAttribute("aria-modal");
      if (inlineLabel === null) root.removeAttribute("aria-label");
      stage.style.removeProperty("--live-view-width");
      stage.style.removeProperty("--live-view-scale");
      stage.scrollTo(0, 0);
      button.title = label;
      button.setAttribute("aria-label", label);
      button.setAttribute("aria-expanded", "false");
      button.replaceChildren(diagramIcon("maximize", doc));
      queueMicrotask(() => {
        if (root.matches(":popover-open")) return;
        root.removeAttribute("popover");
        if (root.isConnected && doc.activeElement === doc.body)
          button.focus({ preventScroll: true });
      });
    };
    const onBeforeToggle = () => end(false);
    endSession = end;
    root.addEventListener("beforetoggle", onBeforeToggle);
  };

  button.onclick = () => open(false);

  const maybeAutoOpen = () => {
    if (!root.isConnected || autoOpened || button.hidden || root.matches(":popover-open")) return;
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
      endSession?.(true);
    },
  };
}
