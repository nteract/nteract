// Listing controls and navigation shared by the Library and Projects views.
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { isPlainNavigation } from "../shared/routes.ts";
import { timeCell } from "./relative-time.ts";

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
