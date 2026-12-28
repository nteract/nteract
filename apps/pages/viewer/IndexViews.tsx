// Listing controls, navigation, and shared ListHeader used across the index
// screens (Home, All Pages, Shared with you, Loose Pages, a Project's
// listing, Search, Trash, Projects, and Inbox), with the Page row and card
// Home and the library's list both draw. In the shell chunk: Home shows
// without the list's chunk (LibraryList.tsx).
import { useEffect, useId, useState } from "react";
import { ArrowLeft, FileText, Folder, LayoutGrid, List } from "lucide-react";
import { Button } from "@/components/ui/button";
import { isPlainNavigation } from "../shared/routes.ts";
import { groupAccent } from "./library-groups.ts";
import { PageCardPreview } from "./PageCardPreview.tsx";
import { timeCell } from "./relative-time.ts";
import { ROLE_LABELS } from "./sharing-roles.ts";
import { usePageCard } from "./use-page-card.ts";

type DisplayMode = import("./display-mode.ts").DisplayMode;
type LibraryRow = import("./Library.tsx").LibraryRow;
type LibraryOpenOptions = import("./Library.tsx").LibraryOpenOptions;
type LibrarySortEntry = import("../shared/routes.ts").LibrarySortEntry;
type PageCards = import("./page-cards.ts").PageCards;
type CardShrinkOffers = import("./card-shrink-offers.ts").CardShrinkOffers;
type CardBackfillOffers = import("./card-backfill-offers.ts").CardBackfillOffers;

export type IndexKind = "pages" | "projects";
export type LibraryRequest = import("../shared/routes.ts").LibraryRequest;
export type ListingViewModel = {
  loading?: boolean;
  loadingMore?: boolean;
  stalled?: boolean;
  failed?: boolean;
  empty?: boolean;
  canLoadMore?: boolean;
  params?: LibraryRequest;
};
export type ListingControl = { load: (params?: LibraryRequest) => unknown; more: () => unknown };
/**
 * Plain clicks on an in-app link run `action`; modified clicks keep the
 * browser's own behavior (new tab, copy link).
 */
export const follow =
  (action: () => void): ((event: import("react").MouseEvent<HTMLAnchorElement>) => void) =>
  (event) => {
    if (!isPlainNavigation(event)) return;
    event.preventDefault();
    action();
  };

/**
 * A Last activity time, for a library row or a body-search result: the
 * compact label on screen, and the relative and full local time for screen
 * readers ("Last active 2 days ago, …").
 */
export function ActivityTime({
  value,
  now,
}: {
  value: string | number | null | undefined;
  now: number;
}) {
  const cell = timeCell(value, now);
  const content = (
    <>
      <span aria-hidden="true">{cell.label}</span>
      <span className="sr-only">{cell.spoken}</span>
    </>
  );
  return cell.dateTime ? (
    <time className="index-time" dateTime={cell.dateTime}>
      {content}
    </time>
  ) : (
    <span className="index-time">{content}</span>
  );
}

/**
 * The head index screens share (All Pages, Shared with you, Loose Pages,
 * Search, Trash, Projects, Inbox): the way back to Home, the screen's name
 * with `note` beside it, and `children`, the screen's actions when it has them.
 */
export function ListHeader({
  title,
  note = null,
  onHome,
  showHome = true,
  headingClassName,
  headingRef,
  children,
}: {
  title: import("react").ReactNode;
  note?: string | null;
  /** Opens Home in place. Without it the link is a plain navigation to `/`. */
  onHome?: () => void;
  /** Set false when an embedded caller has no Home destination. */
  showHome?: boolean;
  /** Optional extra class on the heading row (e.g. `inbox-heading`). */
  headingClassName?: string;
  /** The heading, for a screen that moves focus to it. */
  headingRef?: import("react").Ref<HTMLHeadingElement>;
  children?: import("react").ReactNode;
}) {
  return (
    <>
      {showHome && (
        <a href="/" className="index-back-link" onClick={onHome && follow(onHome)}>
          <ArrowLeft size={15} aria-hidden="true" /> Home
        </a>
      )}
      <div
        className={`library-heading library-list-heading${headingClassName ? ` ${headingClassName}` : ""}`}
      >
        <h1 ref={headingRef} tabIndex={headingRef ? -1 : undefined}>
          {title}
          {note && (
            <>
              {" "}
              <span className="library-list-note">{note}</span>
            </>
          )}
        </h1>
        {children}
      </div>
    </>
  );
}

/**
 * A Listing or Clock made once per mount, connected while mounted.
 */
export function useConnected<T extends { connect: () => (() => void) | void }>(create: () => T): T {
  const [connectable] = useState(create);
  useEffect(() => connectable.connect(), [connectable]);
  return connectable;
}

/**
 * What shows under the rows: Load more, its progress, or its retry.
 */
export function ListingFooter({
  view,
  listing,
  label,
  onRetry,
}: {
  view: ListingViewModel;
  listing: ListingControl;
  label: string;
  onRetry: (retry: () => void) => void;
}) {
  if (view.loadingMore)
    return (
      <Button type="button" variant="outline" size="sm" className="index-more" disabled>
        Loading…
      </Button>
    );
  if (view.stalled)
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="index-more"
        onClick={() => onRetry(() => listing.more())}
      >
        Try again
      </Button>
    );
  if (view.canLoadMore)
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="index-more"
        onClick={() => listing.more()}
      >
        Load more {label}
      </Button>
    );
  return null;
}

/**
 * A list's order as two equal segments, with a thumb under the chosen one
 * that slides when the choice changes. The thumb has two places, so `sorts`
 * holds exactly two orders; a list with any other number uses a menu
 * (LibraryList.tsx SortSwitch).
 */
export function SortSegments<Sort extends string>({
  value,
  onChoose,
  sorts,
}: {
  value: Sort;
  onChoose: (sort: Sort) => void;
  sorts: readonly (Omit<LibrarySortEntry, "value"> & { value: Sort })[];
}) {
  return (
    <div
      className="library-group-switch library-sort-switch"
      role="group"
      aria-label="Sort"
      data-chosen={sorts.findIndex((entry) => entry.value === value)}
    >
      {sorts.map((entry) => (
        <button
          key={entry.value}
          type="button"
          className="library-group-switch-button"
          aria-pressed={entry.value === value}
          onClick={() => entry.value !== value && onChoose(entry.value)}
        >
          {entry.label}
        </button>
      ))}
    </div>
  );
}

/**
 * Grid or list, remembered for this browser.
 */
export function DisplayToggle({
  mode,
  onChange,
}: {
  mode: DisplayMode;
  onChange: (mode: DisplayMode) => void;
}) {
  return (
    <div className="index-display" role="group" aria-label="Display">
      {DISPLAY_CHOICES.map(({ value, label, Icon }) => (
        <button
          key={value}
          type="button"
          className="icon-button index-display-button"
          aria-label={label}
          aria-pressed={mode === value}
          onClick={() => onChange(value)}
        >
          <Icon aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}

const DISPLAY_CHOICES: readonly {
  value: DisplayMode;
  label: string;
  Icon: import("lucide-react").LucideIcon;
}[] = Object.freeze([
  { value: "grid", label: "Grid view", Icon: LayoutGrid },
  { value: "list", label: "List view", Icon: List },
]);

/**
 * One Page in list mode: its name, which links the whole row, then
 * `source`, the Source column's cell when the list has that column, and its
 * last activity with `access` before it.
 */
export function PageRow({
  row,
  now,
  onOpen,
  onWarm,
  source,
  access,
}: {
  row: LibraryRow;
  now: number;
  onOpen: (pageId: string, options?: LibraryOpenOptions) => void;
  onWarm?: () => void;
  source?: import("react").ReactNode;
  access?: import("react").ReactNode;
}) {
  return (
    <li className="index-row index-page-row">
      <div className="index-cell-name">
        <FileText className="index-row-icon" size={19} aria-hidden="true" />
        <a
          className="index-row-link"
          href={row.href}
          data-warm-page={row.shared || row.local ? undefined : row.id}
          onPointerDown={onWarm}
          onClick={follow(() => onOpen(row.id, { slug: row.slug }))}
        >
          {row.title}
        </a>
      </div>
      {source !== undefined && <div className="index-cell-source">{source}</div>}
      <div className="index-cell-updated">
        {access}
        <ActivityTime value={row.activityAt} now={now} />
      </div>
    </li>
  );
}

/**
 * One grid card, with its Page's card preview (use-page-card.ts).
 */
export function GridCard({
  row,
  cards,
  shrink,
  backfill,
  onOpen,
  onWarm,
  priority,
  defer,
  now,
  access,
  place = true,
}: {
  /** The card names where the Page is: its Project, or Loose Pages. False
   * on a screen whose every card would name the same place (Home, a
   * Project's listing); a copy on this device still says so. */
  place?: boolean;
  /** The time to read the Page's age against; null shows no age. */
  now: number | null;
  /** The card says what the account may do with a shared Page. */
  access: boolean;
  row: LibraryRow;
  cards: PageCards;
  shrink?: CardShrinkOffers | null;
  backfill?: CardBackfillOffers | null;
  onOpen: (pageId: string, options?: LibraryOpenOptions) => void;
  onWarm?: () => void;
  priority: boolean;
  defer: boolean;
}) {
  const titleId = useId();
  const metaId = useId();
  const { element, card, onImageLoaded } = usePageCard<HTMLLIElement>({
    row,
    cards,
    shrink,
    backfill,
    defer,
  });
  // A held shared slot: the card's shape, no title, link or preview.
  if (row.held)
    return (
      <li className="index-card index-card-held" ref={element} aria-hidden="true">
        <div className="index-card-link">
          <PageCardPreview card={null} />
          <span className="index-card-body">
            <span className="index-card-title">{"\u00a0"}</span>
            <span className="index-card-meta">{"\u00a0"}</span>
          </span>
        </div>
      </li>
    );
  const role = access ? row.role : null;
  const placeAccent = row.project ? groupAccent({ key: `project:${row.project.id}` }).accent : null;
  return (
    <li className="index-card" ref={element}>
      <a
        className="index-card-link"
        href={row.href}
        aria-labelledby={titleId}
        aria-describedby={metaId}
        data-warm-page={row.shared || row.local ? undefined : row.id}
        onPointerDown={onWarm}
        onClick={follow(() => onOpen(row.id, { slug: row.slug }))}
      >
        <PageCardPreview card={card} priority={priority} onImageLoaded={onImageLoaded} />
        <span className="index-card-body">
          <span id={titleId} className="index-card-title" title={row.title}>
            {row.title}
          </span>
          <span id={metaId} className="index-card-meta">
            {role ? (
              <span className="index-card-access">{ROLE_LABELS[role]}</span>
            ) : !place ? (
              row.local && <span className="index-card-place-name">On this device</span>
            ) : row.project ? (
              <span className="index-card-place" data-accent={placeAccent ?? undefined}>
                <Folder className="index-card-place-icon" size={13} aria-hidden="true" />
                <span className="index-card-place-name">{row.project.title}</span>
              </span>
            ) : (
              <span className="index-card-place-name">
                {row.shared ? "Shared" : row.local ? "On this device" : "Loose Pages"}
              </span>
            )}
            {now !== null && <ActivityTime value={row.activityAt} now={now} />}
          </span>
        </span>
      </a>
    </li>
  );
}
