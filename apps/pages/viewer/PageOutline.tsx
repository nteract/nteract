// Floating Table of Contents projection for a Page: live headings in document
// order as native #anchor links, caret-aware + scroll-spy active tracking
// (RxJS), and clickable participant presence pips.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { animationFrameScheduler, auditTime, fromEvent, merge } from "rxjs";
import "./page-outline.css";
import { orderedBlockIds } from "../model/order.ts";
import {
  outlineItemForBlock,
  pageOutline,
  type PageOutlineDoc,
  type PageOutlineItem,
} from "../model/page-outline.ts";
import { anchorFragment, writeRoute } from "../shared/routes.ts";
import { normalizeAgentAvatarPath } from "../shared/agent-avatars.ts";
import { AgentIcon, AgentMark, agentIconFor, agentMarkFor, markHasTile } from "./AgentMark.tsx";
import { ProfilePicture } from "./ProfilePicture.tsx";
import { anchorFromHash, headingElement } from "./heading-links.ts";
import {
  usePageActivity,
  type ActivitySession,
  type PresenceParticipant,
} from "./PageActivity.tsx";

export type PageOutlineSession = ActivitySession & {
  pageId?: string | null;
  doc?: (PageOutlineDoc & import("./activity.ts").PresencePageDoc) | null;
};

export type PageOutlineProps = {
  article: import("react").RefObject<Element | null>;
  session: PageOutlineSession;
  followingKey?: string | null;
  onToggleFollow?: (participant: PresenceParticipant) => void;
  onUserNavigate?: () => void;
  /** Where the outline is drawn: floating beside the Page, or as the rail's
   * outline level (PageRail.tsx), which gives it its place and its size. */
  variant?: "floating" | "rail";
};

/**
 * Find the rendered DOM heading element for an outline item inside the article.
 */
export function outlineItemElement(
  root: ParentNode | null | undefined,
  item: PageOutlineItem,
): HTMLElement | null {
  if (!root) return null;
  return headingElement(root, { blockId: item.blockId, index: item.ordinal }) as HTMLElement | null;
}

/**
 * Who is under a heading. Each pip is a follow button, or with `still` a
 * picture only: inside a row that is itself the control (Go to's outline),
 * where the row's name says who is there.
 */
export function OutlinePresencePips({
  peers,
  followingKey,
  onToggleFollow,
  still = false,
}: {
  peers: readonly PresenceParticipant[];
  followingKey?: string | null;
  onToggleFollow?: (participant: PresenceParticipant) => void;
  still?: boolean;
}) {
  const [failedAvatars, setFailedAvatars] = useState<ReadonlySet<string>>(() => new Set());
  if (peers.length === 0) return null;
  return (
    <span className="page-outline-pips">
      {peers.map((p) => {
        const isFollowing = followingKey === p.key;
        const rawAvatar = p.kind === "agent" ? normalizeAgentAvatarPath(p.avatar) : null;
        const avatar = rawAvatar && !failedAvatars.has(rawAvatar) ? rawAvatar : null;
        const fallbackIcon = p.kind === "agent" ? agentIconFor(p.icon) : null;
        const fallbackMark =
          p.kind === "agent" || p.driver
            ? (agentMarkFor(p.driver) ?? agentMarkFor(p.agentName))
            : null;
        const icon = avatar ? null : fallbackIcon;
        const mark = avatar || icon ? null : fallbackMark;
        const isAgent = p.kind === "agent" || fallbackMark !== null;
        const pipFallback = fallbackIcon ? (
          <AgentIcon icon={fallbackIcon} size={10} strokeWidth={2.2} />
        ) : fallbackMark ? (
          <AgentMark mark={fallbackMark} size={markHasTile(fallbackMark) ? 14 : 10} />
        ) : (
          p.initials.slice(0, 2)
        );
        const pip = {
          className: [
            "page-outline-pip",
            isAgent ? "is-agent" : "",
            avatar ? "is-agent-avatar" : "",
            mark ? "has-mark" : "",
            mark && markHasTile(mark) ? "has-own-tile" : "",
            isFollowing ? "is-following" : "",
          ]
            .filter(Boolean)
            .join(" "),
          style: {
            "--peer-color": p.color.background,
            "--peer-fg": p.color.foreground,
          } as import("react").CSSProperties,
        };
        const picture = (
          <>
            {avatar ? (
              <ProfilePicture
                imageUrl={avatar}
                className="page-outline-pip-img"
                fallback={pipFallback}
                onError={() =>
                  setFailedAvatars((current) => {
                    if (current.has(avatar)) return current;
                    const next = new Set(current);
                    next.add(avatar);
                    return next;
                  })
                }
              />
            ) : icon ? (
              <AgentIcon icon={icon} size={10} strokeWidth={2.2} />
            ) : mark ? (
              <AgentMark mark={mark} size={markHasTile(mark) ? 14 : 10} />
            ) : (
              p.initials.slice(0, 2)
            )}
          </>
        );
        return still ? (
          <span key={p.key} {...pip} title={`${p.name} (${p.status})`} aria-hidden="true">
            {picture}
          </span>
        ) : (
          <button
            key={p.key}
            type="button"
            {...pip}
            title={`${p.name} (${p.status}) — ${isFollowing ? "click to stop following" : "click to follow"}`}
            aria-label={`${isFollowing ? "Stop following" : "Follow"} ${p.name}`}
            aria-pressed={isFollowing}
            onClick={() => onToggleFollow?.(p)}
          >
            {picture}
          </button>
        );
      })}
    </span>
  );
}

export type OutlineTarget = { id: string; anchor: string; el: HTMLElement };

/** The headings as they are drawn in the article, in order. */
export function outlineTargets(
  root: ParentNode | null | undefined,
  items: readonly PageOutlineItem[],
): OutlineTarget[] {
  const targets: OutlineTarget[] = [];
  if (!root) return targets;
  for (const item of items) {
    const el = outlineItemElement(root, item);
    if (el) targets.push({ id: item.id, anchor: item.anchor, el });
  }
  return targets;
}

/** The heading the editor's caret is under, or null with no caret in the article. */
export function outlineCaretItem(
  root: Node | null | undefined,
  targets: readonly OutlineTarget[],
): string | null {
  const anchor = window.getSelection()?.anchorNode;
  if (!root || !anchor || !root.contains(anchor)) return null;
  let current: string | null = null;
  for (const entry of targets) {
    if (entry.el === anchor || entry.el.contains(anchor)) return entry.id;
    if (entry.el.compareDocumentPosition(anchor) & Node.DOCUMENT_POSITION_FOLLOWING)
      current = entry.id;
    else break;
  }
  return current;
}

/** The heading the reader has scrolled to: the last one at or above the fold line. */
export function outlineScrollItem(targets: readonly OutlineTarget[]): string | null {
  let current: string | null = targets[0]?.id ?? null;
  for (const entry of targets) if (entry.el.getBoundingClientRect().top <= 136) current = entry.id;
  return current;
}

/** Each heading's participants: who has a caret or passage under it. */
export function outlinePresence(
  items: readonly PageOutlineItem[],
  blockOrder: readonly string[],
  participants: readonly PresenceParticipant[],
): Map<string, PresenceParticipant[]> {
  const map = new Map<string, PresenceParticipant[]>();
  for (const participant of participants) {
    const targetId = outlineItemForBlock(items, blockOrder, participant.blockId, {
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
}

/**
 * Whether the Page's own outline is on screen. It is mounted at every size
 * and drawn only where there is room beside the Page (page-outline.css).
 */
export const pageOutlineShown = () =>
  !!document.querySelector(".page-outline-panel")?.getClientRects().length;

// ResizeObserver fires on attachment and when the list changes size,
// including when a hidden outline reopens. Manual scrolling doesn't trigger it.
function trackActiveRow(row: HTMLLIElement | null) {
  const list = row?.parentElement;
  if (!row || !list || typeof ResizeObserver === "undefined") return;
  const observer = new ResizeObserver(() => {
    const box = list.getBoundingClientRect();
    if (!box.height) return;
    const item = row.getBoundingClientRect();
    // Leave a couple of headings in the direction of travel. Scroll only
    // the list so the Page and the editor's selection stay put.
    const context = Math.min(2 * item.height, Math.max(0, (box.height - item.height) / 2));
    if (item.top < box.top) list.scrollTop += item.top - box.top - context;
    else if (item.bottom > box.bottom) list.scrollTop += item.bottom - box.bottom + context;
  });
  observer.observe(list);
  return () => observer.disconnect();
}

export function PageOutline({
  article,
  session,
  followingKey,
  onToggleFollow,
  onUserNavigate,
  variant = "floating",
}: PageOutlineProps) {
  const [docTick, setDocTick] = useState(0);
  const [activeId, setActiveId] = useState<string | null>(null);

  useEffect(() => {
    return session.observeChange(() => setDocTick((n) => n + 1));
  }, [session]);

  const { participants } = usePageActivity(session, true);

  const items = useMemo(() => {
    void docTick;
    return pageOutline(session.doc);
  }, [session.doc, docTick]);

  // An edit in an earlier block can move the active heading without changing
  // its ID or the list height. Ordinary text edits should leave the list alone.
  const activeRow = useRef<HTMLLIElement>(null);
  const activeIndex = items.findIndex((item) => item.id === activeId);
  useLayoutEffect(() => trackActiveRow(activeRow.current), [activeId, activeIndex]);

  const blockOrder = useMemo(() => {
    void docTick;
    return session.doc ? orderedBlockIds(session.doc) : [];
  }, [session.doc, docTick]);

  // Project live participants onto headings using blockId + caretOffset.
  const presenceByItem = useMemo(
    () => outlinePresence(items, blockOrder, participants),
    [participants, items, blockOrder],
  );

  // Scroll spy + local caret tracking (RxJS): resolve heading elements at most
  // once per doc tick, track the active heading from the local editor caret
  // when editing inside the article, and fall back to scroll position while
  // reading.
  useEffect(() => {
    if (items.length === 0) return;
    let targets: OutlineTarget[] = [];
    const resolveTargets = () => {
      targets = outlineTargets(article.current, items);
    };
    const ensureTargets = () => {
      if (targets.length === 0 || targets.some((entry) => !entry.el.isConnected)) {
        resolveTargets();
      }
      return targets.length > 0;
    };
    const headingForCaret = (): string | null => {
      const root = article.current;
      const anchor = window.getSelection()?.anchorNode;
      if (!root || !anchor || !root.contains(anchor)) return null;
      if (!ensureTargets()) return null;
      return outlineCaretItem(root, targets);
    };
    const measureScroll = () => {
      if (!ensureTargets()) return;
      const current = outlineScrollItem(targets);
      const atBottom =
        window.scrollY > 0 &&
        window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 4;
      setActiveId((prev) => {
        if (atBottom) {
          const hashAnchor = anchorFromHash(window.location.hash);
          if (hashAnchor) {
            const hashEntry = targets.find((entry) => entry.anchor === hashAnchor);
            if (hashEntry) {
              const rect = hashEntry.el.getBoundingClientRect();
              if (rect.top >= 0 && rect.top <= window.innerHeight) return hashEntry.id;
            }
          }
          if (prev) {
            const prevEl = targets.find((entry) => entry.id === prev)?.el;
            if (prevEl) {
              const rect = prevEl.getBoundingClientRect();
              if (rect.top >= 0 && rect.top <= window.innerHeight) return prev;
            }
          }
        }
        return prev === current ? prev : current;
      });
    };
    const measureCaret = () => {
      const caretId = headingForCaret();
      if (caretId) {
        setActiveId((prev) => (prev === caretId ? prev : caretId));
      }
    };
    // `items` is new after every keystroke's commit, so this effect sets no
    // state itself. An update left pending by each commit's effects counts as
    // a nested update until a scheduler task renders it, and fast typing
    // reaches React's limit of 50 before that task runs (error #185).
    const contentSub = animationFrameScheduler.schedule(() => {
      const caretId = headingForCaret();
      if (caretId) setActiveId(caretId);
      else measureScroll();
    });
    const scrollSub = merge(
      fromEvent(window, "scroll", { passive: true }),
      fromEvent(window, "resize", { passive: true }),
    )
      .pipe(auditTime(0, animationFrameScheduler))
      .subscribe(measureScroll);
    const caretSub = fromEvent(document, "selectionchange")
      .pipe(auditTime(0, animationFrameScheduler))
      .subscribe(measureCaret);
    return () => {
      contentSub.unsubscribe();
      scrollSub.unsubscribe();
      caretSub.unsubscribe();
    };
  }, [article, items]);

  const rail = variant === "rail";
  // Floating, a Page with no headings shows no outline. The rail keeps its
  // level's label and says so.
  if (items.length === 0 && !rail) return null;

  const scrollToTop = () => {
    onUserNavigate?.();
    if (window.location.hash) {
      writeRoute(`${window.location.pathname}${window.location.search}`, {
        state: history.state,
      });
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
    setActiveId(items[0]?.id ?? null);
  };

  const panel = (
    <nav
      className={rail ? "page-outline-panel page-rail-outline" : "page-outline-panel"}
      aria-label="Table of contents"
      data-testid="page-outline"
    >
      <div className="page-outline-header">
        <button
          type="button"
          className="page-outline-title"
          title="Scroll to top"
          onClick={scrollToTop}
        >
          Outline
        </button>
      </div>

      {items.length === 0 ? (
        <p className="page-rail-empty">No headings yet.</p>
      ) : (
        <ul className="page-outline-list">
          {items.map((item, index) => {
            const here = presenceByItem.get(item.id) ?? [];
            const isActive = index === activeIndex;
            return (
              <li key={item.id} className="page-outline-row" ref={isActive ? activeRow : undefined}>
                <a
                  href={anchorFragment(item.anchor)}
                  className={`page-outline-link level-${Math.min(6, Math.max(1, item.level))}${isActive ? " active" : ""}`}
                  data-outline-item={item.id}
                  data-heading-anchor={item.anchor}
                  aria-current={isActive ? "location" : undefined}
                  onClick={() => {
                    onUserNavigate?.();
                    setActiveId(item.id);
                  }}
                >
                  <span className="page-outline-label">{item.text}</span>
                </a>
                <OutlinePresencePips
                  peers={here}
                  followingKey={followingKey}
                  onToggleFollow={onToggleFollow}
                />
              </li>
            );
          })}
        </ul>
      )}
    </nav>
  );
  return rail ? panel : <div className="page-outline">{panel}</div>;
}
