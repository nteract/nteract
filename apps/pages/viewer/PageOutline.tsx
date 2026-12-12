// Floating Google Docs-style Table of Contents projection with collapsible
// Tick Rail, scaled-down visual thumbnails (images, Mermaid diagrams, charts,
// dataframes), live scroll-spy (RxJS), and participant presence pips.
import { useEffect, useMemo, useRef, useState } from "react";
import { Image as ImageIcon, Pin, PinOff } from "lucide-react";
import { animationFrameScheduler, auditTime, fromEvent, merge } from "rxjs";
import "./page-outline.css";
import { orderedBlockIds } from "../model/order.ts";
import {
  outlineItemForBlock,
  pageOutline,
  type PageOutlineDoc,
  type PageOutlineItem,
  type PageOutlineVisualItem,
} from "../model/page-outline.ts";
import { AgentMark, agentMarkFor } from "./AgentMark.tsx";
import { headingElement } from "./heading-links.ts";
import {
  usePageActivity,
  type ActivitySession,
  type PresenceParticipant,
} from "./PageActivity.tsx";

const PINNED_STORAGE_KEY = "pages.outline.pinned";
const VISUALS_STORAGE_KEY = "pages.outline.visuals";

export type PageOutlineSession = ActivitySession & {
  pageId?: string | null;
  doc?: (PageOutlineDoc & import("./activity.ts").PresencePageDoc) | null;
};

export type PageOutlineProps = {
  article: import("react").RefObject<Element | null>;
  session: PageOutlineSession;
  followingKey?: string | null;
  onToggleFollow?: (participant: PresenceParticipant) => void;
  onNavigateHeading?: (anchor: string) => void;
  onUserNavigate?: () => void;
};

function readBoolPref(key: string, fallback: boolean): boolean {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {
    // Storage unavailable (private mode or sandboxed frame).
  }
  return fallback;
}

function writeBoolPref(key: string, value: boolean): void {
  try {
    window.localStorage.setItem(key, value ? "true" : "false");
  } catch {
    // Ignore storage quota or security errors.
  }
}

/**
 * Find the rendered DOM element for an outline item inside the article.
 * Uses `.pages-image` (excluding heading images) for images so lazy-loaded
 * `<img>` elements and inline heading images never shift ordinal indices.
 */
export function outlineItemElement(
  root: ParentNode | null | undefined,
  item: PageOutlineItem,
): HTMLElement | null {
  if (!root) return null;
  if (item.kind === "heading") {
    return headingElement(root, {
      blockId: item.blockId,
      index: item.ordinal,
    }) as HTMLElement | null;
  }
  const block = root.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(item.blockId)}"]`);
  if (!block) return null;
  const selector =
    item.visualKind === "mermaid"
      ? ".wordgard-diagram"
      : item.visualKind === "image"
        ? ".pages-image:not(:is(h1, h2, h3, h4, h5, h6) *)"
        : item.visualKind === "view"
          ? ".wordgard-view-embed"
          : ".wordgard-dataframe-table";
  return block.querySelectorAll<HTMLElement>(selector)[item.ordinal] ?? block;
}

function FallbackChartThumb() {
  return (
    <svg viewBox="0 0 120 38" width="100%" height="100%" aria-hidden="true">
      <line x1="16" y1="6" x2="16" y2="32" stroke="var(--border)" strokeWidth="1.2" />
      <rect
        x="20"
        y="9"
        width="76"
        height="8"
        rx="2"
        fill="var(--muted-foreground)"
        opacity="0.45"
      />
      <rect
        x="20"
        y="21"
        width="46"
        height="8"
        rx="2"
        fill="var(--muted-foreground)"
        opacity="0.28"
      />
    </svg>
  );
}

function FallbackDataframeThumb() {
  return (
    <svg viewBox="0 0 120 38" width="100%" height="100%" aria-hidden="true">
      <rect x="8" y="6" width="104" height="6" rx="1.5" fill="var(--muted)" />
      <line x1="8" y1="16" x2="112" y2="16" stroke="var(--border)" />
      <line x1="8" y1="24" x2="112" y2="24" stroke="var(--border)" />
      <line x1="8" y1="32" x2="112" y2="32" stroke="var(--border)" />
      <line x1="44" y1="6" x2="44" y2="34" stroke="var(--border)" />
      <line x1="78" y1="6" x2="78" y2="34" stroke="var(--border)" />
    </svg>
  );
}

function FallbackMermaidThumb() {
  return (
    <svg viewBox="0 0 120 38" width="100%" height="100%" aria-hidden="true">
      <rect x="8" y="11" width="26" height="16" rx="3" fill="var(--muted)" stroke="var(--border)" />
      <line x1="34" y1="19" x2="46" y2="19" stroke="var(--muted-foreground)" strokeWidth="1.2" />
      <rect
        x="46"
        y="11"
        width="28"
        height="16"
        rx="3"
        fill="var(--muted)"
        stroke="var(--border)"
      />
      <line x1="74" y1="19" x2="86" y2="19" stroke="var(--muted-foreground)" strokeWidth="1.2" />
      <rect
        x="86"
        y="11"
        width="26"
        height="16"
        rx="3"
        fill="var(--muted)"
        stroke="var(--border)"
      />
    </svg>
  );
}

function MermaidThumbnail({
  article,
  item,
  domTick,
}: {
  article: import("react").RefObject<Element | null>;
  item: PageOutlineVisualItem;
  domTick: number;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const lastSvgRef = useRef<SVGSVGElement | null>(null);
  const [hasSvg, setHasSvg] = useState(false);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const diagram = outlineItemElement(article.current, item);
    const liveSvg = diagram?.querySelector<SVGSVGElement>(
      ".wordgard-diagram-canvas > svg, .wordgard-diagram svg.pele",
    );
    if (!liveSvg) {
      if (lastSvgRef.current !== null) {
        lastSvgRef.current = null;
        host.replaceChildren();
        setHasSvg(false);
      }
      return;
    }
    if (liveSvg === lastSvgRef.current) return;
    lastSvgRef.current = liveSvg;

    const clone = liveSvg.cloneNode(true) as SVGSVGElement;
    const prefix = `toc-${item.blockId}-${item.ordinal}-`;
    const idMap = new Map<string, string>();
    const rootId = clone.getAttribute("id");
    if (rootId) {
      const nextId = `${prefix}${rootId}`;
      idMap.set(rootId, nextId);
      clone.setAttribute("id", nextId);
    }
    clone.querySelectorAll("[id]").forEach((node) => {
      const oldId = node.getAttribute("id");
      if (!oldId) return;
      const nextId = `${prefix}${oldId}`;
      idMap.set(oldId, nextId);
      node.setAttribute("id", nextId);
    });
    if (idMap.size > 0) {
      clone.querySelectorAll("style").forEach((styleEl) => {
        let css = styleEl.textContent ?? "";
        for (const [oldId, nextId] of idMap) {
          css = css.replaceAll(`#${oldId}`, `#${nextId}`);
        }
        styleEl.textContent = css;
      });
      for (const attr of [
        "marker-end",
        "marker-start",
        "marker-mid",
        "clip-path",
        "filter",
        "fill",
      ]) {
        clone.querySelectorAll(`[${attr}]`).forEach((node) => {
          const val = node.getAttribute(attr);
          if (!val || !val.includes("url(#")) return;
          let updated = val;
          for (const [oldId, nextId] of idMap) {
            updated = updated.replaceAll(`url(#${oldId})`, `url(#${nextId})`);
          }
          if (updated !== val) node.setAttribute(attr, updated);
        });
      }
    }
    clone.style.removeProperty("width");
    clone.style.removeProperty("height");
    clone.style.removeProperty("max-width");
    clone.style.removeProperty("max-height");
    clone.setAttribute("width", "100%");
    clone.setAttribute("height", "100%");
    clone.setAttribute("preserveAspectRatio", "xMidYMid meet");
    clone.setAttribute("aria-hidden", "true");
    host.replaceChildren(clone);
    setHasSvg(true);
  }, [article, item, domTick]);

  return (
    <div className="page-outline-thumb-svg">
      <div ref={hostRef} className="page-outline-thumb-svg" hidden={!hasSvg} />
      {!hasSvg && <FallbackMermaidThumb />}
    </div>
  );
}

function ImageThumbnail({
  article,
  item,
  domTick,
}: {
  article: import("react").RefObject<Element | null>;
  item: PageOutlineVisualItem;
  domTick: number;
}) {
  const [broken, setBroken] = useState(false);
  const resolvedSrc = useMemo(() => {
    void domTick;
    const wrapper = outlineItemElement(article.current, item);
    const liveImg =
      wrapper?.tagName === "IMG"
        ? (wrapper as HTMLImageElement)
        : (wrapper?.querySelector<HTMLImageElement>("img") ?? null);
    const liveSrc = liveImg?.currentSrc || liveImg?.getAttribute("src");
    return liveSrc || item.src || null;
  }, [article, item, domTick]);

  useEffect(() => {
    setBroken(false);
  }, [resolvedSrc]);

  if (!resolvedSrc || broken) {
    return <ImageIcon size={16} aria-hidden="true" style={{ color: "var(--muted-foreground)" }} />;
  }
  return (
    <img
      src={resolvedSrc}
      alt=""
      loading="lazy"
      className="page-outline-thumb-img"
      onError={() => setBroken(true)}
    />
  );
}

function VisualThumbnail({
  article,
  item,
  domTick,
}: {
  article: import("react").RefObject<Element | null>;
  item: PageOutlineVisualItem;
  domTick: number;
}) {
  switch (item.visualKind) {
    case "image":
      return <ImageThumbnail article={article} item={item} domTick={domTick} />;
    case "mermaid":
      return <MermaidThumbnail article={article} item={item} domTick={domTick} />;
    case "view":
      return <FallbackChartThumb />;
    case "dataframe":
      return <FallbackDataframeThumb />;
  }
}

function nodeHasVisualChange(node: Node): boolean {
  if (!(node instanceof Element)) return false;
  if (node.closest(".wordgard-caret-layer")) return false;
  if (
    node.tagName === "SVG" ||
    node.tagName === "svg" ||
    node.tagName === "IMG" ||
    node.classList.contains("wordgard-diagram") ||
    node.classList.contains("pages-image")
  ) {
    return true;
  }
  return Boolean(node.querySelector("svg, img, .wordgard-diagram, .pages-image"));
}

function OutlinePresencePips({
  peers,
  followingKey,
  onToggleFollow,
}: {
  peers: readonly PresenceParticipant[];
  followingKey?: string | null;
  onToggleFollow?: (participant: PresenceParticipant) => void;
}) {
  if (peers.length === 0) return null;
  return (
    <span className="page-outline-pips">
      {peers.map((p) => {
        const isFollowing = followingKey === p.key;
        const mark =
          p.kind === "agent" || p.driver
            ? (agentMarkFor(p.driver) ?? agentMarkFor(p.agentName))
            : null;
        const isAgent = p.kind === "agent" || mark !== null;
        return (
          <button
            key={p.key}
            type="button"
            className={[
              "page-outline-pip",
              isAgent ? "is-agent" : "",
              mark ? "has-mark" : "",
              isFollowing ? "is-following" : "",
            ]
              .filter(Boolean)
              .join(" ")}
            style={
              {
                "--peer-color": p.color.background,
                "--peer-fg": p.color.foreground,
              } as import("react").CSSProperties
            }
            title={`${p.name} (${p.status}) — ${isFollowing ? "click to stop following" : "click to follow"}`}
            aria-label={`${isFollowing ? "Stop following" : "Follow"} ${p.name}`}
            aria-pressed={isFollowing}
            onClick={() => onToggleFollow?.(p)}
          >
            {mark ? <AgentMark mark={mark} size={11} /> : p.initials.slice(0, 2)}
          </button>
        );
      })}
    </span>
  );
}

export function PageOutline({
  article,
  session,
  followingKey,
  onToggleFollow,
  onNavigateHeading,
  onUserNavigate,
}: PageOutlineProps) {
  const [docTick, setDocTick] = useState(0);
  const [domTick, setDomTick] = useState(0);
  const [pinned, setPinned] = useState(() => readBoolPref(PINNED_STORAGE_KEY, true));
  const [showVisuals, setShowVisuals] = useState(() => readBoolPref(VISUALS_STORAGE_KEY, true));
  const [activeId, setActiveId] = useState<string | null>(null);
  const flashTimer = useRef<number | null>(null);

  useEffect(() => {
    return session.observeChange(() => setDocTick((n) => n + 1));
  }, [session]);

  const { participants } = usePageActivity(session, true);

  const allItems = useMemo(() => {
    void docTick;
    return pageOutline(session.doc);
  }, [session.doc, docTick]);

  const blockOrder = useMemo(() => {
    void docTick;
    return session.doc ? orderedBlockIds(session.doc) : [];
  }, [session.doc, docTick]);

  const visibleItems = useMemo(
    () => (showVisuals ? allItems : allItems.filter((item) => item.kind === "heading")),
    [allItems, showVisuals],
  );

  const hasVisualItems = useMemo(() => allItems.some((item) => item.kind === "visual"), [allItems]);

  // Watch article DOM mutations for visual renders (Mermaid SVGs, lazy images)
  // while ignoring caret-layer and plain text edits.
  useEffect(() => {
    const root = article.current;
    if (!root || !showVisuals || !hasVisualItems) return;
    let frame = 0;
    const bump = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        setDomTick((n) => n + 1);
      });
    };
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === "attributes") {
          if (record.target instanceof HTMLImageElement) {
            bump();
            return;
          }
          continue;
        }
        if (record.target instanceof Element && record.target.closest(".wordgard-caret-layer")) {
          continue;
        }
        for (const node of record.addedNodes) {
          if (nodeHasVisualChange(node)) {
            bump();
            return;
          }
        }
        for (const node of record.removedNodes) {
          if (nodeHasVisualChange(node)) {
            bump();
            return;
          }
        }
      }
    });
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src"],
    });
    return () => {
      observer.disconnect();
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [article, showVisuals, hasVisualItems]);

  // Project live participants onto visible outline items using blockId + caretOffset.
  const presenceByItem = useMemo(() => {
    const map = new Map<string, PresenceParticipant[]>();
    for (const participant of participants) {
      const targetId = outlineItemForBlock(allItems, blockOrder, participant.blockId, {
        includeVisuals: showVisuals,
        caretOffset: participant.caretOffset,
      });
      if (!targetId) continue;
      let list = map.get(targetId);
      if (!list) {
        list = [];
        map.set(targetId, list);
      }
      list.push(participant);
    }
    return map;
  }, [participants, allItems, blockOrder, showVisuals]);

  // Scroll spy (RxJS): resolve DOM targets once per layout/DOM tick and reuse
  // them across scroll frames to avoid quadratic DOM queries.
  useEffect(() => {
    if (visibleItems.length === 0) return;
    let targets: Array<{ id: string; el: HTMLElement }> = [];
    const resolveTargets = () => {
      const root = article.current;
      if (!root) {
        targets = [];
        return;
      }
      targets = [];
      for (const item of visibleItems) {
        const el = outlineItemElement(root, item);
        if (el) targets.push({ id: item.id, el });
      }
    };
    const measure = () => {
      if (targets.length === 0) resolveTargets();
      if (targets.length === 0) return;
      const threshold = 128;
      let current: string | null = targets[0]?.id ?? null;
      for (const entry of targets) {
        if (!entry.el.isConnected) {
          resolveTargets();
          break;
        }
        if (entry.el.getBoundingClientRect().top <= threshold) {
          current = entry.id;
        } else {
          break;
        }
      }
      setActiveId((prev) => (prev === current ? prev : current));
    };
    resolveTargets();
    measure();
    const sub = merge(
      fromEvent(window, "scroll", { passive: true }),
      fromEvent(window, "resize", { passive: true }),
    )
      .pipe(auditTime(0, animationFrameScheduler))
      .subscribe(measure);
    return () => sub.unsubscribe();
  }, [article, visibleItems, domTick]);

  useEffect(() => {
    return () => {
      if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
    };
  }, []);

  if (allItems.length === 0) return null;

  const togglePinned = () => {
    setPinned((prev) => {
      const next = !prev;
      writeBoolPref(PINNED_STORAGE_KEY, next);
      return next;
    });
  };

  const toggleVisuals = () => {
    setShowVisuals((prev) => {
      const next = !prev;
      writeBoolPref(VISUALS_STORAGE_KEY, next);
      return next;
    });
  };

  const jumpToItem = (item: PageOutlineItem) => {
    onUserNavigate?.();
    setActiveId(item.id);
    if (item.kind === "heading" && onNavigateHeading) {
      onNavigateHeading(item.anchor);
      return;
    }
    const el = outlineItemElement(article.current, item);
    if (!el) return;
    el.scrollIntoView({
      block: item.kind === "visual" ? "center" : "start",
      behavior: "smooth",
    });
    if (item.kind === "visual") {
      article.current
        ?.querySelectorAll(".outline-revealed")
        .forEach((node) => node.classList.remove("outline-revealed"));
      el.classList.add("outline-revealed");
      if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
      flashTimer.current = window.setTimeout(() => {
        el.classList.remove("outline-revealed");
        flashTimer.current = null;
      }, 1100);
    }
  };

  return (
    <aside
      className={pinned ? "page-outline" : "page-outline is-collapsed"}
      aria-label="Document outline"
      data-testid="page-outline"
    >
      <div className="page-outline-tick-rail" aria-hidden="true">
        {visibleItems.map((item) => {
          const here = presenceByItem.get(item.id) ?? [];
          const isActive = activeId === item.id;
          return (
            <div key={item.id} className="page-outline-tick-row">
              {item.kind === "visual" ? (
                <span
                  className={
                    isActive ? "page-outline-tick-visual active" : "page-outline-tick-visual"
                  }
                />
              ) : (
                <span
                  className={`page-outline-tick-bar level-${Math.min(6, Math.max(1, item.level))}${isActive ? " active" : ""}`}
                />
              )}
              {here.map((p) => (
                <span
                  key={p.key}
                  className="page-outline-tick-dot"
                  style={{ "--peer-color": p.color.background } as import("react").CSSProperties}
                />
              ))}
            </div>
          );
        })}
      </div>

      <nav className="page-outline-panel" aria-label="Table of contents">
        <div className="page-outline-header">
          <span className="page-outline-title">Outline</span>
          <div className="page-outline-actions">
            {hasVisualItems && (
              <button
                type="button"
                className="page-outline-icon-btn"
                aria-label={showVisuals ? "Hide visual thumbnails" : "Show visual thumbnails"}
                aria-pressed={showVisuals}
                title={showVisuals ? "Hide visual thumbnails" : "Show visual thumbnails"}
                onClick={toggleVisuals}
              >
                <ImageIcon size={13} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              className="page-outline-icon-btn"
              aria-label={pinned ? "Collapse to tick rail" : "Pin outline open"}
              aria-pressed={pinned}
              title={pinned ? "Collapse to tick rail" : "Pin outline open"}
              onClick={togglePinned}
            >
              {pinned ? (
                <PinOff size={13} aria-hidden="true" />
              ) : (
                <Pin size={13} aria-hidden="true" />
              )}
            </button>
          </div>
        </div>

        <ul className="page-outline-list">
          {visibleItems.map((item) => {
            const here = presenceByItem.get(item.id) ?? [];
            const isActive = activeId === item.id;

            if (item.kind === "visual") {
              return (
                <li key={item.id} className="page-outline-row page-outline-row-visual">
                  <button
                    type="button"
                    className={isActive ? "page-outline-visual active" : "page-outline-visual"}
                    data-outline-item={item.id}
                    data-visual-kind={item.visualKind}
                    onClick={() => jumpToItem(item)}
                  >
                    <div className="page-outline-thumb">
                      <VisualThumbnail article={article} item={item} domTick={domTick} />
                    </div>
                    <span className="page-outline-thumb-label">{item.label}</span>
                  </button>
                  <OutlinePresencePips
                    peers={here}
                    followingKey={followingKey}
                    onToggleFollow={onToggleFollow}
                  />
                </li>
              );
            }

            return (
              <li key={item.id} className="page-outline-row">
                <button
                  type="button"
                  className={`page-outline-link level-${Math.min(6, Math.max(1, item.level))}${isActive ? " active" : ""}`}
                  data-outline-item={item.id}
                  data-heading-anchor={item.anchor}
                  aria-current={isActive ? "location" : undefined}
                  onClick={() => jumpToItem(item)}
                >
                  <span className="page-outline-label">{item.text}</span>
                </button>
                <OutlinePresencePips
                  peers={here}
                  followingKey={followingKey}
                  onToggleFollow={onToggleFollow}
                />
              </li>
            );
          })}
        </ul>
      </nav>
    </aside>
  );
}
