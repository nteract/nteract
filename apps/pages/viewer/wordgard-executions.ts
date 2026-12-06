// Draws each pinned execution node (`figure[data-pages-execution]`, one
// `execution_id`) as a read-only output card fetched from
// `/api/pages/<pageId>/executions/<executionId>`. Selecting the node and
// pressing Backspace removes the embed; the immutable execution record stays.

import { Decoration, Widget } from "wordgard/editor";
import { Elt } from "wordgard/doc";
import { PagesExecution } from "../model/wordgard-doc.ts";
import { readExecutionNode } from "../shared/executions.ts";
import { imageAssetUrl } from "../shared/image-assets.ts";
import { matchesCurrentFocus, watchFocusHistory } from "./expanded-history.ts";
import type {
  ExecutionContentRef,
  ExecutionOutput,
  ExecutionRecord,
} from "../shared/executions.ts";

export type ExecutionEmbedValue = {
  pageId: string;
  executionId: string;
};

type MountedExecution = {
  abort: AbortController;
  stopHistory: () => void;
};

const mounted: WeakMap<HTMLElement, MountedExecution> = new WeakMap();

const closestElement = (target: EventTarget | null, selector: string): Element | null => {
  const el = target as { closest?: (s: string) => Element | null } | null;
  return el?.closest?.(selector) ?? null;
};

const executionEventReachesEditor = (event: Event): boolean =>
  !closestElement(event.target, "details, summary, pre, code, a");

function renderRefText(ref: ExecutionContentRef): string {
  if ("inline" in ref) {
    return typeof ref.inline === "string" ? ref.inline : JSON.stringify(ref.inline, null, 2);
  }
  return `[Asset ${ref.asset_id}${ref.media_type ? ` (${ref.media_type})` : ""}]`;
}

function renderOutput(pageId: string, output: ExecutionOutput): HTMLElement {
  const item = document.createElement("div");
  item.className = "wordgard-execution-output";
  item.style.marginTop = "6px";

  if (output.output_type === "stream") {
    const pre = document.createElement("pre");
    pre.style.margin = "0";
    pre.style.whiteSpace = "pre-wrap";
    pre.style.fontFamily = "var(--font-mono)";
    pre.style.fontSize = "12px";
    if (output.name === "stderr") pre.style.color = "var(--destructive)";
    pre.textContent = renderRefText(output.text);
    item.appendChild(pre);
    return item;
  }

  if (output.output_type === "error") {
    const pre = document.createElement("pre");
    pre.style.margin = "0";
    pre.style.whiteSpace = "pre-wrap";
    pre.style.fontFamily = "var(--font-mono)";
    pre.style.fontSize = "12px";
    pre.style.color = "var(--destructive)";
    const traceLines = Array.isArray(output.traceback)
      ? output.traceback
      : [renderRefText(output.traceback)];
    const lines = [`${output.ename}: ${output.evalue}`, ...traceLines];
    pre.textContent = lines.join("\n");
    item.appendChild(pre);
    return item;
  }

  const data = output.data;
  const imageMime = Object.keys(data).find(
    (mime) => mime.startsWith("image/") && mime !== "image/svg+xml",
  );
  if (imageMime && "asset_id" in data[imageMime]) {
    const ref = data[imageMime] as { asset_id: string };
    const img = document.createElement("img");
    img.src = imageAssetUrl(pageId, ref.asset_id);
    img.alt = `Execution output (${imageMime})`;
    img.style.maxWidth = "100%";
    img.style.borderRadius = "var(--radius-sm)";
    item.appendChild(img);
    return item;
  }

  const preferredMime =
    data["text/plain"] !== undefined
      ? "text/plain"
      : data["application/json"] !== undefined
        ? "application/json"
        : Object.keys(data)[0];
  if (preferredMime) {
    const pre = document.createElement("pre");
    pre.style.margin = "0";
    pre.style.whiteSpace = "pre-wrap";
    pre.style.fontFamily = "var(--font-mono)";
    pre.style.fontSize = "12px";
    pre.textContent = renderRefText(data[preferredMime]);
    item.appendChild(pre);
  }
  return item;
}

function renderRecord(dom: HTMLElement, pageId: string, record: ExecutionRecord): void {
  dom.replaceChildren();
  const header = document.createElement("div");
  header.style.display = "flex";
  header.style.alignItems = "center";
  header.style.justifyContent = "space-between";
  header.style.gap = "8px";
  header.style.fontSize = "12px";
  header.style.color = "var(--muted-foreground)";

  const meta = document.createElement("span");
  meta.textContent = `${record.runtime} · ${record.status}`;
  header.appendChild(meta);

  const idSpan = document.createElement("code");
  idSpan.style.fontFamily = "var(--font-mono)";
  idSpan.style.fontSize = "11px";
  idSpan.textContent = record.execution_id;
  header.appendChild(idSpan);
  dom.appendChild(header);

  if (record.code) {
    const details = document.createElement("details");
    details.style.marginTop = "6px";
    const summary = document.createElement("summary");
    summary.style.cursor = "pointer";
    summary.style.fontSize = "12px";
    summary.style.color = "var(--muted-foreground)";
    summary.textContent = "Code";
    const pre = document.createElement("pre");
    pre.style.margin = "4px 0 0";
    pre.style.whiteSpace = "pre-wrap";
    pre.style.fontFamily = "var(--font-mono)";
    pre.style.fontSize = "12px";
    pre.textContent = record.code;
    details.append(summary, pre);
    dom.appendChild(details);
  }

  for (const output of record.outputs) {
    dom.appendChild(renderOutput(pageId, output));
  }

  if (record.artifacts?.length) {
    const list = document.createElement("div");
    list.style.marginTop = "8px";
    list.style.fontSize = "12px";
    list.style.color = "var(--muted-foreground)";
    list.textContent = `Artifacts: ${record.artifacts.map((a) => `${a.name} (${a.media_type})`).join(", ")}`;
    dom.appendChild(list);
  }
}

function createFrame(executionId: string): HTMLElement {
  const dom = document.createElement("section");
  dom.className = "wordgard-widget wordgard-execution-embed";
  dom.setAttribute("data-execution-id", executionId);
  dom.style.border = "1px solid var(--border)";
  dom.style.borderRadius = "var(--radius-md)";
  dom.style.background = "var(--card)";
  dom.style.padding = "10px 12px";
  dom.style.margin = "8px 0";
  const status = document.createElement("p");
  status.style.margin = "0";
  status.style.fontSize = "12px";
  status.style.color = "var(--muted-foreground)";
  status.textContent = `Loading execution ${executionId}…`;
  dom.appendChild(status);
  return dom;
}

const executionEmbed: Widget.Type<ExecutionEmbedValue> = Widget.define({
  eq: (a, b) => a.pageId === b.pageId && a.executionId === b.executionId,
  render: ({ executionId }) => createFrame(executionId),
  connect({ pageId, executionId }, rawDom) {
    const dom = rawDom as HTMLElement;
    const abort = new AbortController();
    const focusExecution = () => {
      const focused =
        dom.isConnected &&
        matchesCurrentFocus({ kind: "execution", id: executionId }, dom.ownerDocument.defaultView);
      dom.style.outline = focused ? "2px solid var(--ring)" : "";
      if (focused) {
        const code = dom.querySelector("details");
        if (code) code.open = true;
        dom.scrollIntoView?.({ block: "center" });
      }
    };
    mounted.set(dom, { abort, stopHistory: watchFocusHistory(dom, focusExecution) });
    if (!pageId || !executionId || typeof fetch !== "function") {
      dom.textContent = `Execution ${executionId}`;
      return;
    }
    const url = `/api/pages/${encodeURIComponent(pageId)}/executions/${encodeURIComponent(executionId)}`;
    void fetch(url, { credentials: "same-origin", signal: abort.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return (await response.json()) as ExecutionRecord;
      })
      .then((record) => {
        if (!abort.signal.aborted) {
          renderRecord(dom, pageId, record);
          focusExecution();
        }
      })
      .catch(() => {
        if (abort.signal.aborted) return;
        dom.replaceChildren();
        const fallback = document.createElement("p");
        fallback.style.margin = "0";
        fallback.style.fontSize = "12px";
        fallback.style.color = "var(--muted-foreground)";
        fallback.textContent = `Execution unavailable (${executionId}).`;
        dom.appendChild(fallback);
      });
  },
  disconnect(_value, rawDom) {
    const dom = rawDom as HTMLElement;
    const state = mounted.get(dom);
    state?.stopHistory();
    state?.abort.abort();
    mounted.delete(dom);
  },
  propagateEvent: executionEventReachesEditor,
});

export function wordgardExecutions({ pageId }: { pageId: string }) {
  return [
    Decoration.Tag.shape(
      PagesExecution,
      (tag) =>
        Elt.mk("div", { class: "wordgard-execution-node" }, [
          executionEmbed.of({
            pageId,
            executionId: readExecutionNode(tag.param)?.execution_id ?? "",
          }),
        ]),
      { atom: true },
    ),
  ];
}
