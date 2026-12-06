import { Button } from "@/components/ui/button";
import { ListingEmptyState } from "./EmptyStateArt.tsx";
import { ListSkeleton } from "./ListSkeleton.tsx";
// The comment inbox, at /inbox: the account's comment threads across Pages,
// grouped by Page, drawn with the Comments panel's rows (comments.css). It is
// its own chunk, loaded from the shell when /inbox shows, and nothing it
// imports reaches the editor or Wordgard (scripts/build.test.mjs checks).
//
// One InboxListing (comment-inbox.ts) owns the requests and the rows; React
// keeps no copy of them. The view (For you, Unread, Open, Resolved) lives in
// the address, which the owner writes through onViewChange; Back to another
// view mounts the screen again. For you, the default, lists the unread
// threads the account takes part in: exactly what the library's Inbox count
// counts. Unread lists every unread thread, including new threads on Pages
// the account owns and never joined.
//
// A row is a link to its Page with the thread open. Following it sends a read
// mark for the row's newest message (InboxMarks) and navigates at once: the
// mark sender outlives this screen, so the request still goes. Mark all read
// covers the rows the chosen view lists (markScope). A credential that can't
// write (`canWrite` false) sends no marks and offers no Mark all read; its
// rows still open.
//
// Rows show only while the reading lists them: a new filter's first page, or
// its failure, shows none of the last filter's. The empty message shows only
// for a complete reading (comment-inbox-machine.ts).
import { useEffect, useId, useMemo, useRef } from "react";
import { ArrowLeft, Check, CheckCheck, FileText, MessageSquare } from "lucide-react";
import { inboxPath, normalizeInboxView } from "../shared/routes.ts";
import { INBOX_SCREEN_VIEWS, inboxView } from "./comment-inbox-machine.ts";
import { InboxListing, inboxGroups, inboxRow } from "./comment-inbox.ts";
import { attribution, bylineParts, relativeTime } from "./comment-thread-display.ts";
import { Avatar, useNow } from "./CommentAvatar.tsx";
import { follow, useConnected } from "./IndexViews.tsx";
import { useStore } from "./store.ts";
import "./comments.css";

export type InboxView = import("./comment-inbox-machine.ts").InboxView;
export type InboxRow = import("./comment-inbox.ts").InboxRow;
export type ToolCall = import("./comment-inbox.ts").ToolCall;
export type InboxCount = import("./comment-inbox-count.ts").InboxCount;
export type InboxMarks = import("./comment-inbox-marks.ts").InboxMarks;
export type IndexKind = import("./IndexViews.tsx").IndexKind;
export type InboxGroup = ReturnType<typeof inboxGroups>[number];
export type ShownInboxRow = ReturnType<typeof inboxRow>;
export type InboxViewModel = ReturnType<typeof inboxView>;
export type InboxRowStyle = import("react").CSSProperties &
  Record<string, string | number | undefined>;
export type InboxProps = {
  tool: ToolCall;
  principal?: string | null;
  canWrite?: boolean;
  view?: unknown;
  count?: InboxCount | null;
  marks?: InboxMarks | null;
  onNavigate: (kind: IndexKind) => void;
  onViewChange: (view: InboxView) => void;
  onOpen: (pageId: string, options: { slug: string | null; thread?: string }) => void;
  onError: (message: string) => void;
  onRetry?: (retry: () => void) => void;
  onOtherAccount?: () => void;
};

const NO_GROUPS: readonly InboxGroup[] = Object.freeze([]);
/**
 * The filters, list_comment_inbox's `view`.
 */
const FILTER_LABELS: Readonly<Record<InboxView, string>> = Object.freeze({
  waiting: "For you",
  unread: "Unread",
  open: "Open",
  resolved: "Resolved",
});

/**
 * What an empty inbox says, for the view it listed.
 */
export const INBOX_EMPTY: Readonly<Record<InboxView, string>> = Object.freeze({
  waiting: "Nothing is waiting on you.",
  unread: "You're all caught up.",
  open: "No open threads.",
  resolved: "No resolved threads.",
});
export const INBOX_UNAVAILABLE_MESSAGE = "The comment inbox is not available here.";
export const INBOX_PARTIAL_MESSAGE = "Some Pages did not answer.";
/**
 * What an empty view says when its own count is above zero and nothing
 * arrived while it was read: the server counts every row but lists only the
 * rows on Pages the account can open. Mark all read is named only for a
 * credential that has it.
 */
export const unlistedMessage = (count: number, canWrite: boolean = true): string =>
  (count === 1
    ? "1 unread thread is on a Page you can't open now."
    : `${count} unread threads are on Pages you can't open now.`) +
  (canWrite ? (count === 1 ? " Mark all read clears it." : " Mark all read clears them.") : "");
/** What an empty view says when its count is above zero but threads arrived
 * while it was read, so the count and the list may not describe the same
 * threads. */
export const INBOX_CHANGED_MESSAGE = "New activity arrived while the inbox loaded.";
/**
 * What an empty For you says of the unread threads it leaves out.
 */
export const otherUnreadMessage = (count: number): string =>
  count === 1 ? "1 other thread is unread." : `${count} other threads are unread.`;

/**
 * - principal: the account the screen shows; an answer for another one
 *   shows nothing and calls onOtherAccount.
 * - canWrite: whether this tab's credential can write, which marks need.
 * - count: the library's InboxCount, which every answer's unread total
 *   updates. `marks`: the shell's InboxMarks.
 * - onOpen(pageId, { slug, thread }): open a Page, with a thread shown.
 * - onViewChange(view): a filter was chosen; the owner pushes its address.
 * - onError(message): a failure that leaves rows on screen, for the banner.
 *   onRetry(retry) runs each request a person starts (a filter, Load more,
 *   Retry, Mark all read), so the owner clears that banner first.
 */
export function Inbox({
  tool,
  principal = null,
  canWrite = true,
  view: shown,
  count = null,
  marks = null,
  onNavigate,
  onViewChange,
  onOpen,
  onError,
  onRetry = (retry) => retry(),
  onOtherAccount,
}: InboxProps) {
  const latest = useRef({ onError, onOtherAccount, principal });
  latest.current = { onError, onOtherAccount, principal };
  const listing = useConnected(
    () =>
      new InboxListing({
        call: tool,
        principal,
        onOtherAccount: () => latest.current.onOtherAccount?.(),
        report: (message) => latest.current.onError(message),
        onUnread: (total) => count?.observe(total, latest.current.principal),
        onUnavailable: () => count?.unavailable(latest.current.principal),
      }),
  );
  const start = useMemo(() => normalizeInboxView(shown), []);
  useEffect(() => void listing.load(start), [listing]);
  const snapshot = useStore(listing.store);
  const view = inboxView(snapshot.state);
  const chosen = view.view ?? start;
  const groups = useMemo(() => inboxGroups(snapshot.rows), [snapshot.rows]);
  const now = useNow();
  const prefix = useId();
  const failedMessage = snapshot.state.name === "failed" ? snapshot.state.message : "";

  const choose = (next: InboxView) => {
    if (next === chosen && !view.failed) return;
    onViewChange(next);
    onRetry(() => listing.load(next));
  };

  const followRow =
    (row: InboxRow, shownRow: ShownInboxRow): (() => void) =>
    () => {
      // A row without its newest message's id still opens; it marks nothing.
      const message_id = row.last?.message_id;
      if (canWrite && message_id)
        marks?.mark({
          page_id: row.page_id,
          principal,
          thread_id: row.thread_id,
          message_id,
        });
      onOpen(row.page_id, { slug: shownRow.slug, thread: row.thread_id });
    };

  return (
    <main className="page-library index-view inbox-view">
      {onNavigate && (
        <a href="/" className="index-back-link" onClick={follow(() => onNavigate("pages"))}>
          <ArrowLeft size={15} aria-hidden="true" /> Pages
        </a>
      )}
      <div className="library-heading inbox-heading">
        <h1>Inbox</h1>
        {!view.unavailable && canWrite && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="inbox-mark-all"
            disabled={!view.canMarkAll}
            aria-busy={view.marking || undefined}
            onClick={() => onRetry(() => listing.markAll())}
          >
            <CheckCheck size={16} aria-hidden="true" /> Mark all read
          </Button>
        )}
      </div>
      {!view.unavailable && (
        <div className="comments-filters inbox-filters">
          <div className="comments-segmented" role="tablist" aria-label="Show threads">
            {INBOX_SCREEN_VIEWS.map((name) => (
              <button
                key={name}
                type="button"
                role="tab"
                aria-selected={chosen === name}
                className="comments-filter"
                onClick={() => choose(name)}
              >
                {FILTER_LABELS[name]}
                {name === "waiting" && view.rows && view.waiting > 0 && (
                  <span className="comments-filter-count">{view.waiting}</span>
                )}
                {name === "unread" && view.rows && view.unread > 0 && (
                  <span className="comments-filter-count">{view.unread}</span>
                )}
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="inbox-body" aria-busy={view.loading || view.refreshing || undefined}>
        {view.rows && view.partial && (
          <p className="inbox-notice" role="status">
            <span>{INBOX_PARTIAL_MESSAGE}</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={view.refreshing}
              onClick={() => onRetry(() => listing.refresh())}
            >
              Retry
            </Button>
          </p>
        )}
        {view.slow && (
          <ListSkeleton variant="inbox" count={3} className="index-status inbox-state" />
        )}
        {view.unavailable ? (
          <p className="muted index-status inbox-state">{INBOX_UNAVAILABLE_MESSAGE}</p>
        ) : (
          view.failed && (
            <p className="index-status inbox-state inbox-failed" role="alert">
              <span>{failedMessage || "The inbox couldn't load."}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => onRetry(() => listing.refresh())}
              >
                Retry
              </Button>
            </p>
          )
        )}
        {view.unlisted > 0 && (
          <p className="muted index-status inbox-state">
            {unlistedMessage(view.unlisted, canWrite)}
          </p>
        )}
        {view.unsettled && (
          <p className="inbox-notice inbox-changed" role="status">
            <span>{INBOX_CHANGED_MESSAGE}</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={view.refreshing}
              onClick={() => onRetry(() => listing.refresh())}
            >
              Retry
            </Button>
          </p>
        )}
        {view.complete && groups.length === 0 && view.unlisted === 0 && !view.unsettled && (
          <ListingEmptyState
            state={view.partial || view.refreshing ? null : "unread"}
            className="inbox-state"
          >
            {INBOX_EMPTY[chosen]}
            {chosen === "waiting" && view.unread > view.waiting && (
              <>
                {" "}
                <a
                  className="inbox-other-unread"
                  href={inboxPath("unread")}
                  onClick={follow(() => choose("unread"))}
                >
                  {otherUnreadMessage(view.unread - view.waiting)}
                </a>
              </>
            )}
          </ListingEmptyState>
        )}
        {(view.rows ? groups : NO_GROUPS).map((group, index) => (
          <section
            key={group.pageId}
            className="inbox-group"
            aria-labelledby={`${prefix}-page-${index}`}
          >
            <h2 className="inbox-group-heading">
              <FileText size={15} className="inbox-group-icon" aria-hidden="true" />
              <a
                id={`${prefix}-page-${index}`}
                href={group.href}
                onClick={follow(() => onOpen(group.pageId, { slug: group.slug }))}
              >
                {group.title}
              </a>
              <span className="inbox-group-count" aria-hidden="true">
                {group.truncated ? `${group.rows.length}+` : group.rows.length}
              </span>
            </h2>
            <ul className="inbox-list" aria-label={group.title}>
              {group.rows.map((row) => {
                const shownRow = inboxRow(row);
                return (
                  <li key={shownRow.key}>
                    <InboxThreadRow row={shownRow} now={now} onFollow={followRow(row, shownRow)} />
                  </li>
                );
              })}
            </ul>
            {group.truncated && (
              <p className="inbox-more-threads">
                This Page has more threads.{" "}
                <a
                  href={group.href}
                  onClick={follow(() => onOpen(group.pageId, { slug: group.slug }))}
                >
                  Open the Page
                </a>
              </p>
            )}
          </section>
        ))}
        <InboxFooter view={view} listing={listing} onRetry={onRetry} />
      </div>
    </main>
  );
}

/**
 * Load more under the rows, its progress, or its retry.
 */
function InboxFooter({
  view,
  listing,
  onRetry,
}: {
  view: InboxViewModel;
  listing: InboxListing;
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
        onClick={() => onRetry(() => listing.more())}
      >
        Load more threads
      </Button>
    );
  return null;
}

/**
 * One thread, drawn as the Comments panel draws its rows: who wrote the
 * newest message, when, the opening as the title, the newest message's
 * preview, the quoted passage, the message count and the state. The whole
 * row is one link.
 */
function InboxThreadRow({
  row,
  now,
  onFollow,
}: {
  row: ShownInboxRow;
  now: number;
  onFollow: () => void;
}) {
  const who = attribution(row.author);
  const byline = bylineParts(who);
  const hasMeta = Boolean(row.quote || row.resolved);
  const rowStyle: InboxRowStyle = { "--rail": who.color };
  return (
    <a
      className={
        "thread-row inbox-row" +
        (row.resolved ? " resolved" : "") +
        (row.unread ? " inbox-row-unread" : "") +
        (row.title.length > 42 ? " thread-row-two" : "")
      }
      style={rowStyle}
      href={row.href}
      onClick={follow(onFollow)}
    >
      <span className="inbox-row-gutter">
        {row.unread && (
          <span className="inbox-unread-dot" title="Unread">
            <span className="sr-only">Unread</span>
          </span>
        )}
      </span>
      <span className="inbox-row-avatar">
        <Avatar author={row.author} size={28} />
      </span>
      <span className="thread-row-main">
        <span className="thread-row-title">{row.title}</span>
        <span className="thread-row-preview">
          <span className="inbox-row-author">{byline.name}</span>
          {byline.via && <span className="inbox-row-delegate"> {byline.via}</span>}
          {byline.onBehalf && <span className="inbox-row-delegate"> {byline.onBehalf}</span>}
          {row.preview && <span>: {row.preview}</span>}
        </span>
        {hasMeta && (
          <span className="thread-row-meta">
            {row.quote && (
              <span className="thread-row-chip thread-row-chip-selection">
                <span>{row.quote}</span>
              </span>
            )}
            {row.resolved && (
              <span className="thread-state thread-state-resolved">
                <Check size={11} aria-hidden="true" />
                Resolved
              </span>
            )}
          </span>
        )}
      </span>
      <span className="inbox-row-aside">
        {row.at && (
          <time className="thread-row-time" dateTime={row.at}>
            {relativeTime(row.at, now)}
          </time>
        )}
        <span className="thread-row-replies">
          <MessageSquare size={12} aria-hidden="true" />
          <span className="thread-row-count">
            {row.count}
            <span className="sr-only"> {row.count === 1 ? "message" : "messages"}</span>
          </span>
        </span>
      </span>
    </a>
  );
}
