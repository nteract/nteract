// Host-rendered tooltip for sandboxed @nteract/output-frame iframes.
// Renders plain text in the embedding document (or inside the active
// :popover-open maximized view) so tooltips on short charts freely overhang
// the iframe boundary without clipping.
import { computeTooltipPosition, type OutputTooltip } from "@nteract/output-frame";

export interface OutputTooltipController {
  update(tooltip: OutputTooltip | null): void;
  destroy(): void;
}

function activePopover(frame: HTMLIFrameElement): Element | null {
  if (typeof frame.closest !== "function") return null;
  try {
    return frame.closest(":popover-open");
  } catch {
    return null;
  }
}

export function createOutputTooltip(
  doc: Document,
  getFrame: () => HTMLIFrameElement | null,
): OutputTooltipController {
  const win = doc.defaultView;
  const el = doc.createElement("div");
  el.className = "pages-output-tooltip";
  el.setAttribute("role", "tooltip");
  el.dataset.outputTooltip = "";
  el.hidden = true;

  let listening = false;
  let destroyed = false;

  const hide = () => {
    el.hidden = true;
    if (listening) {
      listening = false;
      doc.removeEventListener("scroll", hide, true);
      win?.removeEventListener("resize", hide);
    }
  };

  const watchDismiss = () => {
    if (listening) return;
    listening = true;
    doc.addEventListener("scroll", hide, { capture: true, passive: true });
    win?.addEventListener("resize", hide, { passive: true });
  };

  const update = (tooltip: OutputTooltip | null) => {
    if (destroyed || !tooltip) {
      hide();
      return;
    }
    const frame = getFrame();
    if (!frame || !frame.isConnected) {
      hide();
      return;
    }
    const host = activePopover(frame) ?? doc.body;
    if (!host) {
      hide();
      return;
    }
    if (el.parentNode !== host) host.append(el);

    const nodes: Node[] = [];
    if (tooltip.title !== undefined) {
      const h2 = doc.createElement("h2");
      h2.textContent = tooltip.title;
      nodes.push(h2);
    }
    if (tooltip.text !== undefined) {
      const p = doc.createElement("p");
      p.textContent = tooltip.text;
      nodes.push(p);
    }
    if (tooltip.rows?.length) {
      const table = doc.createElement("table");
      for (const row of tooltip.rows) {
        const tr = doc.createElement("tr");
        const keyTd = doc.createElement("td");
        keyTd.className = "key";
        keyTd.textContent = `${row.key}:`;
        const valTd = doc.createElement("td");
        valTd.className = "value";
        valTd.textContent = row.value;
        tr.append(keyTd, valTd);
        table.append(tr);
      }
      nodes.push(table);
    }
    if (!nodes.length) {
      hide();
      return;
    }
    el.replaceChildren(...nodes);
    el.hidden = false;

    const frameRect = frame.getBoundingClientRect();
    const scaleX = frame.offsetWidth > 0 ? frameRect.width / frame.offsetWidth : 1;
    const scaleY = frame.offsetHeight > 0 ? frameRect.height / frame.offsetHeight : 1;
    const cursorX = frameRect.left + tooltip.x * scaleX;
    const cursorY = frameRect.top + tooltip.y * scaleY;
    const tipRect = el.getBoundingClientRect();
    const { left, top } = computeTooltipPosition({
      cursorX,
      cursorY,
      tipWidth: tipRect.width,
      tipHeight: tipRect.height,
      viewportWidth: win?.innerWidth ?? doc.documentElement?.clientWidth ?? 1024,
      viewportHeight: win?.innerHeight ?? doc.documentElement?.clientHeight ?? 768,
    });
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    watchDismiss();
  };

  return {
    update,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      hide();
      el.remove();
    },
  };
}
