// @ts-check
// The hover card for a link to another Page or to a Project
// (page-link-card.mjs runs it; page-refs.mjs holds what it shows). It draws
// the card's four faces:
//
// - loading: a quiet skeleton while the target's meta is asked for.
// - readable:
//   - for a Page, its title, when it was edited, and its first screen as the
//     library grid draws it (PageCardPreview);
//   - for a Project, a small "Project" label with the Project icon, its
//     title, its description (at most three lines, omitted when empty), and
//     its content document's first screen the same way;
//   then Open (in place, through the same route opener in-app links use) and
//   Open in new tab. A link in a comment offers only Open in new tab, as
//   comment links always open, so a comment draft is never navigated away
//   from.
// - unavailable: a lock and "Page unavailable" or "Project unavailable",
//   nothing else. The same face shows whatever the reason, and for a host
//   that didn't answer, so it claims none.
// - failed: "Couldn't load a preview".
//
// The card never takes focus when the pointer opens it. From a link that
// has keyboard focus (read-only blocks, comments), Tab reaches its actions;
// Escape closes it and returns focus to the link, or to the editor a link in
// an editable block lives in. Using an action closes it. It sits under the
// link, or above it when there's no room below, inside the visual viewport,
// as the link menu does (LinkPopover.jsx).
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Boxes, ExternalLink, Lock } from "lucide-react";
import { isPlainNavigation } from "../shared/routes.mjs";
import { takesFocus } from "./editor-focus.mjs";
import { openInNewTab } from "./link-destination.mjs";
import { PAGE_LINK_CARD_CLASS, PageLinkCards } from "./page-link-card.mjs";
import { PageCardPreview } from "./PageCardPreview.jsx";
import { refKey, settledOf } from "./page-refs.mjs";
import { useStore } from "./store.mjs";
import { toDate } from "./relative-time.mjs";
import "./page-link-card.css";

/**
 * @template T
 * @typedef {{ name: "readable"; value: T } | { name: "unavailable" }} SettledRef
 */

/**
 * @template T
 * @typedef {
 *   | { name: "idle" }
 *   | { name: "requested"; last?: SettledRef<T> | null; attempts?: number }
 *   | { name: "readable"; value: T; stale?: boolean }
 *   | { name: "unavailable"; stale?: boolean }
 *   | { name: "failed"; last?: SettledRef<T> | null; attempts?: number; ready?: boolean }
 * } PageRefState
 */

/**
 * @typedef {import("./PageCardPreview.jsx").PageCardData} PageCardData
 * @typedef {import("./relative-time.mjs").TimeInput} TimeInput
 * @typedef {{
 *   title: string;
 *   state?: string;
 *   role?: string | null;
 *   content_updated_at?: string | null;
 *   description?: string;
 * }} PageLinkMetaValue
 * @typedef {{ card: PageCardData | null }} PageLinkCardValue
 * @typedef {
 *   | { face: "unavailable" }
 *   | { face: "readable"; meta: PageLinkMetaValue; card: PageCardData | null; cardLoading: boolean }
 *   | { face: "failed" }
 *   | { face: "loading" }
 * } CardFaceView
 * @typedef {{
 *   key: string;
 *   kind: "page" | "project";
 *   id: string;
 *   anchor: string | null;
 *   href: string;
 *   comment: boolean;
 * }} PageLinkTarget
 * @typedef {
 *   | { kind: "project"; projectId: string }
 *   | { kind: "page"; pageId: string }
 * } PageLinkRoute
 * @typedef {
 *   | { name: "closed" }
 *   | { name: "pending"; target: PageLinkTarget }
 *   | { name: "open"; target: PageLinkTarget; via: "pointer" | "focus"; held: boolean }
 *   | { name: "closing"; target: PageLinkTarget; via: "pointer"; held: false }
 * } PageLinkCardState
 * @typedef {import("./page-refs.mjs").PageRefs} PageRefs
 * @typedef {{
 *   refs: PageRefs;
 *   currentPageId?: string | null;
 *   currentProjectId?: string | null;
 *   onOpenRoute: (route: PageLinkRoute, anchor: string | null) => void;
 * }} PageLinkCardProps
 */

/** "Edited 2 hours ago", or null for a missing time.
 * @param {TimeInput} value
 * @param {number} [now]
 * @param {Intl.LocalesArgument} [locale]
 * @returns {string | null}
 */
export function editedLabel(value, now = Date.now(), locale) {
  const date = toDate(value);
  if (!date) return null;
  const elapsed = now - date.getTime();
  /** @type {readonly [Intl.RelativeTimeFormatUnit, number][]} */
  const units = [
    ["year", 365.25 * 24 * 3600_000],
    ["month", 30.44 * 24 * 3600_000],
    ["week", 7 * 24 * 3600_000],
    ["day", 24 * 3600_000],
    ["hour", 3600_000],
    ["minute", 60_000],
  ];
  if (elapsed < 60_000) return "Edited just now";
  const [unit, size] = units.find(([, size]) => elapsed >= size) ?? units[units.length - 1];
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "always" });
  return `Edited ${format.format(-Math.floor(elapsed / size), unit)}`;
}

/** What the card shows for a Page: its face and the answers behind it.
 * @param {PageRefState<PageLinkMetaValue>} meta
 * @param {PageRefState<PageLinkCardValue>} card
 * @returns {CardFaceView}
 */
export function cardFace(meta, card) {
  /** @type {SettledRef<PageLinkMetaValue> | null} */
  const settledMeta = settledOf(meta);
  if (settledMeta?.name === "unavailable") return { face: "unavailable" };
  if (settledMeta?.name === "readable") {
    /** @type {SettledRef<PageLinkCardValue> | null} */
    const settledCard = settledOf(card);
    return {
      face: "readable",
      meta: settledMeta.value,
      card: settledCard?.name === "readable" ? settledCard.value.card : null,
      cardLoading: !settledCard && card.name !== "failed",
    };
  }
  if (meta.name === "failed") return { face: "failed" };
  return { face: "loading" };
}

/** The route a target opens: a Page's or a Project's.
 * @param {{ kind: "page" | "project"; id: string }} target
 * @returns {PageLinkRoute}
 */
export const targetRoute = (target) =>
  target.kind === "project"
    ? { kind: "project", projectId: target.id }
    : { kind: "page", pageId: target.id };

/**
 * The tab's link card. Mount it once.
 *
 * - `refs`: the tab's PageRefs.
 * - `currentPageId`: the Page open now, whose links are section links.
 * - `currentProjectId`: the Project whose content is open now, whose own
 *   links get no card.
 * - `onOpenRoute(route, anchor)`: open a Page or a Project in place, as an
 *   in-app link does (main.jsx openRoute).
 * @param {PageLinkCardProps} props
 */
export function PageLinkCard({ refs, currentPageId = null, currentProjectId = null, onOpenRoute }) {
  const latest = useRef({ currentPageId, currentProjectId, onOpenRoute });
  latest.current = { currentPageId, currentProjectId, onOpenRoute };
  const [cards] = useState(
    () =>
      new PageLinkCards({
        refs,
        currentPageId: () => latest.current.currentPageId,
        currentProjectId: () => latest.current.currentProjectId,
      }),
  );
  useEffect(() => cards.attach(document), [cards]);
  /** @type {PageLinkCardState} */
  const state = useStore(cards.store);
  if (state.name !== "open" && state.name !== "closing") return null;
  const target = state.target;
  return (
    <CardBody
      cards={cards}
      refs={refs}
      target={target}
      onOpen={() => {
        cards.acted();
        latest.current.onOpenRoute(targetRoute(target), target.anchor);
      }}
    />
  );
}

/**
 * @param {{
 *   cards: PageLinkCards;
 *   refs: PageRefs;
 *   target: PageLinkTarget;
 *   onOpen: () => void;
 * }} props
 */
function CardBody({ cards, refs, target, onOpen }) {
  /** @type {import("react").RefObject<HTMLDivElement | null>} */
  const element = useRef(null);
  /** @type {import("react").CSSProperties} */
  const initialPosition = { left: 12, top: 12, visibility: "hidden" };
  const [position, setPosition] = useState(initialPosition);
  const ref = { kind: target.kind, id: target.id };
  const meta = /** @type {PageRefState<PageLinkMetaValue> | undefined} */ (
    useStore(refs.store, (state) => state.refs.get(refKey(ref, "meta")))
  );
  const card = /** @type {PageRefState<PageLinkCardValue> | undefined} */ (
    useStore(refs.store, (state) => state.refs.get(refKey(ref, "card")))
  );
  const project = target.kind === "project";
  const view = cardFace(meta ?? { name: "idle" }, card ?? { name: "idle" });
  const labelId = `page-link-card-${target.key}`;
  useLayoutEffect(() => {
    cards.card = element.current;
    return () => {
      if (cards.card === element.current) cards.card = null;
    };
  }, [cards]);
  // A link that takes focus itself (read-only blocks, comments) is described
  // by the card while it shows. Never a link inside editable content: that
  // markup belongs to the editor, which would read the change as an edit.
  useLayoutEffect(() => {
    /** @type {HTMLElement | null} */
    const link = cards.link;
    if (!link || !takesFocus(link) || link.closest("[contenteditable='true']")) return;
    // Other tokens (an unavailable link's description, page-chits.mjs) may
    // change while the card shows, so closing removes only the card's own.
    const before = link.getAttribute("aria-describedby");
    link.setAttribute("aria-describedby", [before, labelId].filter(Boolean).join(" "));
    return () => {
      const rest = (link.getAttribute("aria-describedby") ?? "")
        .split(/\s+/)
        .filter((token) => token && token !== labelId);
      if (rest.length) link.setAttribute("aria-describedby", rest.join(" "));
      else link.removeAttribute("aria-describedby");
    };
  }, [cards, labelId]);
  useLayoutEffect(() => {
    const node = element.current;
    if (!node) return;
    const place = () => {
      /** @type {HTMLElement[]} */
      const linkElements = cards.linkElements;
      const links = linkElements.filter((link) => link.isConnected);
      if (!element.current || !links.length) return;
      const viewport = window.visualViewport;
      const left = (viewport?.offsetLeft ?? 0) + 12;
      const top = (viewport?.offsetTop ?? 0) + 12;
      const right = left + (viewport?.width ?? innerWidth) - 24;
      const bottom = top + (viewport?.height ?? innerHeight) - 24;
      // The link's last line box: a link that wraps, or one drawn as several
      // fragments, has several.
      const rects = links.flatMap((link) => [...link.getClientRects()]);
      const anchor = rects[rects.length - 1] ?? links[0].getBoundingClientRect();
      const first = rects[0] ?? anchor;
      const bounds = element.current.getBoundingClientRect();
      const below = anchor.bottom + 8;
      const above = first.top - 8 - bounds.height;
      const placeTop = below + bounds.height <= bottom || above < top ? below : above;
      setPosition({
        left: Math.max(left, Math.min(anchor.left, right - bounds.width)),
        top: Math.max(top, Math.min(placeTop, bottom - bounds.height)),
      });
    };
    const observer = new ResizeObserver(place);
    observer.observe(node);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    window.visualViewport?.addEventListener("resize", place);
    window.visualViewport?.addEventListener("scroll", place);
    place();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      window.visualViewport?.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("scroll", place);
    };
  }, [cards, target.key]);
  return createPortal(
    <div
      ref={element}
      className={PAGE_LINK_CARD_CLASS}
      data-face={view.face}
      data-kind={target.kind}
      style={position}
      role="group"
      aria-labelledby={labelId}
      aria-busy={view.face === "loading" || undefined}
    >
      {view.face === "readable" && (
        <Readable
          view={view}
          labelId={labelId}
          target={target}
          onOpen={onOpen}
          onActed={() => cards.acted()}
        />
      )}
      {view.face === "unavailable" && (
        <div className="page-link-card-lock">
          <Lock size={18} aria-hidden="true" />
          <div className="page-link-card-title" id={labelId}>
            {project ? "Project unavailable" : "Page unavailable"}
          </div>
        </div>
      )}
      {view.face === "failed" && (
        <div className="page-link-card-meta" id={labelId} role="status">
          Couldn't load a preview
        </div>
      )}
      {view.face === "loading" && (
        <div className="page-link-card-skeleton">
          <span className="sr-only" id={labelId}>
            Loading preview
          </span>
          <i />
          <i />
          <i />
        </div>
      )}
    </div>,
    document.body,
  );
}

/**
 * @param {{
 *   view: Extract<CardFaceView, { face: "readable" }>;
 *   labelId: string;
 *   target: PageLinkTarget;
 *   onOpen: () => void;
 *   onActed: () => void;
 * }} props
 */
function Readable({ view, labelId, target, onOpen, onActed }) {
  const project = target.kind === "project";
  const edited = project ? null : editedLabel(view.meta.content_updated_at);
  const title = view.meta.title || "Untitled";
  const description = project ? view.meta.description?.trim() : "";
  return (
    <>
      {project && (
        <div className="page-link-card-kind">
          <Boxes size={13} aria-hidden="true" /> Project
        </div>
      )}
      <bdi className="page-link-card-title" id={labelId} dir="auto" title={title}>
        {title}
      </bdi>
      {description && (
        <bdi className="page-link-card-description" dir="auto" title={description}>
          {description}
        </bdi>
      )}
      {(edited || view.meta.state === "trashed") && (
        <div className="page-link-card-meta">
          {view.meta.state === "trashed" ? "In Trash" : edited}
        </div>
      )}
      <div className="page-link-card-preview">
        {view.cardLoading ? (
          <div className="index-card-preview page-link-card-preview-wait" aria-hidden="true" />
        ) : (
          <PageCardPreview card={view.card} />
        )}
      </div>
      <div className="page-link-card-actions">
        {!target.comment && (
          <a
            className="primary"
            href={target.href}
            onClick={(event) => {
              if (event.defaultPrevented) return;
              if (!isPlainNavigation(event)) return void onActed();
              event.preventDefault();
              onOpen();
            }}
            // A middle click opens a tab and fires no click.
            onAuxClick={(event) => {
              if (event.button === 1) onActed();
            }}
          >
            Open
          </a>
        )}
        <button
          type="button"
          className={target.comment ? "primary" : "subtle-button"}
          onClick={() => {
            openInNewTab(target.href);
            onActed();
          }}
        >
          <ExternalLink size={15} aria-hidden="true" /> Open in new tab
        </button>
      </div>
    </>
  );
}
