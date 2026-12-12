import {
  animationFrameScheduler,
  distinctUntilChanged,
  interval,
  map,
  scan,
  throttleTime,
} from "rxjs";
import { footerText } from "./filter-labels";
import { createOdometer } from "./odometer";
import type { TableEngineState } from "./table-types";

interface WebkitDocument extends Document {
  webkitFullscreenEnabled?: boolean;
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => Promise<void> | void;
}

interface WebkitHTMLElement extends HTMLElement {
  webkitRequestFullscreen?: () => Promise<void> | void;
}

export function updateStat(el: HTMLSpanElement, value: string, prev: string): string {
  if (value !== prev) {
    el.textContent = value;
    el.classList.remove("sift-stat-flash");
    void el.offsetWidth;
    el.classList.add("sift-stat-flash");
  }
  return value;
}

export type FooterRowCounts = {
  filteredCount: number;
  rowCount: number;
  hasActiveFilters: boolean;
  committedQuery: TableEngineState["committedQuery"];
  resultCount: TableEngineState["resultCount"];
};

export type TableFooterDeps = {
  container: HTMLElement;
  initialFooterControl?: HTMLElement;
  getRowCounts: () => FooterRowCounts;
  onFullscreenChange: () => void;
  onStreamingDone: () => void;
};

export type TableFooter = {
  readonly statsEl: HTMLDivElement;
  readonly ariaLive: HTMLDivElement;
  readonly filterPillsEl: HTMLDivElement;
  isStreaming(): boolean;
  setStreamingState(next: boolean): void;
  resumeStreaming(): void;
  setStreamingDone(): void;
  setFooterControl(control: HTMLElement | null): void;
  getFooterControl(): HTMLElement | undefined;
  updateRowCountDisplay(): void;
  updateDomStat(domStr: string): void;
  destroy(): void;
};

function makeStatSpan(className: string): HTMLSpanElement {
  const el = document.createElement("span");
  el.className = `sift-stat-value ${className}`;
  return el;
}

function sep(): HTMLSpanElement {
  const s = document.createElement("span");
  s.className = "sift-stat-sep";
  s.textContent = " · ";
  return s;
}

export function createTableFooter(deps: TableFooterDeps): TableFooter {
  const { container } = deps;
  let footerControl: HTMLElement | undefined = deps.initialFooterControl;
  let streaming = true;

  // Streaming progress bar — appended after stats bar below
  const progressBar = document.createElement("div");
  progressBar.className = "sift-progress-bar";
  progressBar.innerHTML = '<div class="sift-progress-bar-fill"></div>';

  // Stats bar
  const statsEl = document.createElement("div");
  statsEl.className = "sift-stats";

  // ARIA live region for screen reader announcements (filter changes, streaming)
  const ariaLive = document.createElement("div");
  ariaLive.setAttribute("aria-live", "polite");
  ariaLive.setAttribute("role", "status");
  ariaLive.className = "sr-only";
  ariaLive.style.cssText =
    "position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)";
  container.appendChild(ariaLive);

  // Status indicator (streaming dot → checkmark)
  const statusIndicator = document.createElement("span");
  statusIndicator.className = "sift-status-indicator sift-status-streaming";
  statusIndicator.textContent = "●";
  statusIndicator.title = "Loading data…";

  const statRows = makeStatSpan("sift-stat-rows");
  // Local filter over a provider result: "J of K shown rows". Hidden otherwise.
  const statLocal = makeStatSpan("sift-stat-local");
  statLocal.style.display = "none";
  // Debug stats (DOM rows, FPS) — hidden by default
  const debugGroup = document.createElement("span");
  debugGroup.className = "sift-debug-group";
  debugGroup.style.display = "none";
  const statDom = makeStatSpan("sift-stat-dom");
  const statFrame = makeStatSpan("sift-stat-frame");

  const rowsOdometer = createOdometer(statRows);

  function updateRowCountDisplay() {
    const { filteredCount, rowCount, hasActiveFilters, committedQuery, resultCount } =
      deps.getRowCounts();
    if (committedQuery !== undefined) {
      rowsOdometer.update(footerText.committed(committedQuery, resultCount, rowCount));
      statLocal.style.display = hasActiveFilters ? "" : "none";
      statLocal.textContent = hasActiveFilters
        ? footerText.localOverCommitted(filteredCount, rowCount)
        : "";
    } else {
      statLocal.style.display = "none";
      statLocal.textContent = "";
      if (hasActiveFilters) {
        rowsOdometer.update(
          `${filteredCount.toLocaleString()} of ${rowCount.toLocaleString()} rows`,
        );
      } else {
        rowsOdometer.update(`${rowCount.toLocaleString()} rows`);
      }
    }
    // Keep ARIA row count in sync
    container.setAttribute("aria-rowcount", String(filteredCount + 1)); // +1 for header row
  }
  updateRowCountDisplay();

  // Fullscreen toggle — only shown if the Fullscreen API is available AND
  // permitted in the current context (not the case in some embeddings like
  // MCP App iframes without the right Permissions Policy).
  const webkitDoc = document as WebkitDocument;
  const webkitContainer = container as WebkitHTMLElement;
  const fullscreenSupported =
    (document.fullscreenEnabled ?? webkitDoc.webkitFullscreenEnabled ?? false) &&
    !!(container.requestFullscreen ?? webkitContainer.webkitRequestFullscreen);
  const fullscreenBtn = document.createElement("button");
  fullscreenBtn.className = "sift-fullscreen-btn";
  fullscreenBtn.title = "Toggle fullscreen";
  fullscreenBtn.textContent = "⛶";
  if (!fullscreenSupported) {
    fullscreenBtn.style.display = "none";
  }
  fullscreenBtn.addEventListener("click", () => {
    const fsElement = document.fullscreenElement ?? webkitDoc.webkitFullscreenElement ?? null;
    if (fsElement === container) {
      (document.exitFullscreen ?? webkitDoc.webkitExitFullscreen)?.call(document);
    } else {
      (container.requestFullscreen ?? webkitContainer.webkitRequestFullscreen)?.call(container);
    }
  });

  // Update button label on fullscreen change
  function onFullscreenChange() {
    const fsElement = document.fullscreenElement ?? webkitDoc.webkitFullscreenElement ?? null;
    const isFS = fsElement === container;
    fullscreenBtn.textContent = isFS ? "⛶" : "⛶";
    fullscreenBtn.title = isFS ? "Exit fullscreen" : "Toggle fullscreen";
    // Trigger re-render since dimensions changed
    deps.onFullscreenChange();
  }
  document.addEventListener("fullscreenchange", onFullscreenChange);
  document.addEventListener("webkitfullscreenchange", onFullscreenChange);

  const filterPillsEl = document.createElement("div");
  filterPillsEl.className = "sift-filter-pills";

  const statsSpacer = document.createElement("div");
  statsSpacer.style.flex = "1";

  // Debug toggle button
  const debugBtn = document.createElement("button");
  debugBtn.className = "sift-debug-btn";
  debugBtn.title = "Toggle debug stats";
  debugBtn.textContent = "⚙";
  debugBtn.addEventListener("click", () => {
    const visible = debugGroup.style.display !== "none";
    debugGroup.style.display = visible ? "none" : "";
    debugBtn.classList.toggle("sift-debug-active", !visible);
  });

  debugGroup.append(sep(), statDom, sep(), statFrame);
  statsEl.append(
    statusIndicator,
    statRows,
    statLocal,
    debugGroup,
    filterPillsEl,
    statsSpacer,
    ...(footerControl ? [footerControl] : []),
    debugBtn,
    fullscreenBtn,
  );
  container.appendChild(statsEl);

  // Streaming progress bar — at the bottom of the table, below the stats bar
  container.appendChild(progressBar);

  let prevDom = "";

  // RxJS FPS: frame counter on animationFrameScheduler
  const fpsOdometer = createOdometer(statFrame);

  const fps$ = interval(0, animationFrameScheduler).pipe(
    scan<number, { prevTime: number; deltas: number[] }>(
      (state, _) => {
        const now = performance.now();
        if (state.prevTime > 0) {
          const delta = now - state.prevTime;
          const deltas = [...state.deltas, delta].slice(-30);
          return { prevTime: now, deltas };
        }
        return { prevTime: now, deltas: [] };
      },
      { prevTime: 0, deltas: [] },
    ),
    map(({ deltas }) => {
      if (deltas.length === 0) return "–";
      const avg = deltas.reduce((a, b) => a + b, 0) / deltas.length;
      const raw = 1000 / avg;
      // Stabilize: round to nearest 5 above 60fps to avoid jitter
      const fps = raw >= 60 ? Math.round(raw / 5) * 5 : Math.round(raw);
      return String(fps);
    }),
  );
  const fpsSub = fps$
    .pipe(
      map((fpsStr) => `${fpsStr} fps`),
      distinctUntilChanged(),
      throttleTime(400, animationFrameScheduler, { trailing: true }),
    )
    .subscribe((text) => {
      fpsOdometer.update(text);
    });

  /// Move the streaming guard in either direction as data is swapped.
  ///
  /// Completion routes through `setStreamingDone` so its notify and progress-bar
  /// teardown still run exactly once.
  function setStreamingState(next: boolean) {
    if (streaming === next) return;
    if (!next) {
      setStreamingDone();
      return;
    }
    streaming = true;
    statusIndicator.classList.remove("sift-status-ready");
    statusIndicator.classList.add("sift-status-streaming");
    statusIndicator.textContent = "●";
    statusIndicator.title = "Loading data…";
    updateRowCountDisplay();
    // The progress bar is detached from the DOM when a stream completes, so a
    // re-armed stream shows the indicator without it.
  }

  function resumeStreaming() {
    setStreamingState(true);
  }

  function setFooterControl(control: HTMLElement | null) {
    const next = control ?? undefined;
    if (next === footerControl) return;
    footerControl?.remove();
    if (next) statsEl.insertBefore(next, debugBtn);
    footerControl = next;
  }

  function setStreamingDone() {
    if (!streaming) return;
    streaming = false;
    progressBar.classList.add("sift-progress-bar-done");
    updateRowCountDisplay();
    // Switch status indicator from streaming dot to checkmark
    statusIndicator.classList.remove("sift-status-streaming");
    statusIndicator.classList.add("sift-status-ready");
    statusIndicator.textContent = "✓";
    statusIndicator.title = "All data loaded";
    // Remove the progress bar from DOM after fade-out transition
    progressBar.addEventListener("transitionend", () => progressBar.remove(), {
      once: true,
    });
    deps.onStreamingDone();
  }

  function updateDomStat(domStr: string) {
    prevDom = updateStat(statDom, domStr, prevDom);
  }

  function destroy() {
    fpsSub.unsubscribe();
    rowsOdometer.destroy();
    fpsOdometer.destroy();
    document.removeEventListener("fullscreenchange", onFullscreenChange);
    document.removeEventListener("webkitfullscreenchange", onFullscreenChange);
  }

  return {
    statsEl,
    ariaLive,
    filterPillsEl,
    isStreaming: () => streaming,
    setStreamingState,
    resumeStreaming,
    setStreamingDone,
    setFooterControl,
    getFooterControl: () => footerControl,
    updateRowCountDisplay,
    updateDomStat,
    destroy,
  };
}
