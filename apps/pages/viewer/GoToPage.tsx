import { useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Boxes, MessageSquare, MoreHorizontal, Share2 } from "lucide-react";
import { orderedBlockIds } from "../model/order.ts";
import { pageOutline, type PageOutlineItem } from "../model/page-outline.ts";
import { PAGE_TEXT_QUERY_MIN, pageTextMatches } from "../model/page-text-search.ts";
import { anchorFragment } from "../shared/routes.ts";
import { usePageActivity } from "./PageActivity.tsx";
import {
  OutlinePresencePips,
  outlineCaretItem,
  outlinePresence,
  outlineScrollItem,
  outlineTargets,
  pageOutlineShown,
  type PageOutlineSession,
} from "./PageOutline.tsx";
import { scrollPageTo } from "./page-scroller.ts";
import "./go-to.css";

export type GoToPageProps = {
  /** What Go to's search field holds. */
  query?: string;
  /** How many matches in this Page show before "Show all"; none for all. */
  matchLimit?: number | null;
  onShowAllMatches?: () => void;
  /** Where "nothing matches" is drawn. Go to's rows are a listbox, which
   * holds rows only, so the picker gives a place after them. */
  status?: HTMLElement | null;
  session: PageOutlineSession;
  project?: { title?: string; open: () => void } | null;
  openComments: number;
  onClose: () => void;
  onNavigate: () => void;
  /** Comments and Share, where the header does not show them: on a phone. */
  onComments?: () => void;
  onShare?: () => void;
  /** Shows the page actions in the sheet. A phone passes it; a wide window
   * has ⋯ in its header. */
  onMore?: () => void;
};

/** A snippet with each match in a <mark>. pageTextMatches gives the marks in
 * order and apart, so this needs none of search-snippet.ts's repairs, and
 * that module stays in the library's search chunk. */
function snippetRuns({ text, marks }: { text: string; marks: readonly [number, number][] }) {
  const runs: import("react").ReactNode[] = [];
  let at = 0;
  for (const [start, end] of marks) {
    if (start > at) runs.push(text.slice(at, start));
    runs.push(<mark key={start}>{text.slice(start, end)}</mark>);
    at = end;
  }
  if (at < text.length) runs.push(text.slice(at));
  return runs;
}

/** A row of Go to's list, which its field's arrow keys move through
 * (PagePicker.tsx reads the rows from the dialog). */
const row = (key: string) => ({ role: "option", id: `go-to-row-this-${key}` }) as const;

/**
 * The Page's outline inside Go to, where the Page does not show its own
 * (PageOutline.tsx): the same headings by level, the section the reader is
 * in, and who is under each heading. The headings and the reader's section
 * are read once, as Go to opens over the Page; presence stays live. A row is
 * the control, so its pips are pictures and its name says who is there.
 */
function GoToOutline({
  session,
  headings,
  onNavigate,
  onClose,
}: {
  session: PageOutlineSession;
  headings: readonly PageOutlineItem[];
  onNavigate: () => void;
  onClose: () => void;
}) {
  const { participants } = usePageActivity(session, true);
  const [items] = useState(() => pageOutline(session.doc));
  const [order] = useState(() => (session.doc ? orderedBlockIds(session.doc) : []));
  // Where the reader is: under the editor's caret, or else where the Page
  // is scrolled to. The caret is read before Go to takes focus.
  const [here] = useState(() => {
    const article = document.querySelector(".document article");
    const targets = outlineTargets(article, items);
    return outlineCaretItem(article, targets) ?? outlineScrollItem(targets);
  });
  const presence = outlinePresence(items, order, participants);
  return (
    <nav role="group" aria-labelledby="go-to-headings">
      <h3 className="picker-section" role="presentation" id="go-to-headings">
        Outline
      </h3>
      <ul className="go-to-headings" role="presentation">
        {headings.map((item) => {
          const peers = presence.get(item.id) ?? [];
          return (
            <li key={item.id} role="presentation">
              <a
                className="picker-page"
                {...row(`heading-${item.id}`)}
                data-level={item.level}
                href={anchorFragment(item.anchor)}
                aria-current={item.id === here ? "location" : undefined}
                aria-label={
                  peers.length
                    ? `${item.text}, with ${peers.map((peer) => peer.name).join(", ")}`
                    : undefined
                }
                // HeadingAnchors follows the click: it scrolls to the
                // heading, also one the address already names.
                onClick={() => {
                  onNavigate();
                  onClose();
                }}
              >
                <span>{item.text}</span>
                <OutlinePresencePips peers={peers} still />
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/**
 * The open Page's part of Go to: its Project and its headings. On a phone
 * it starts with the header's Comments and Share, plus More, within a
 * thumb's reach there; a wide window has those in its header and gets none
 * here. More stays in the sheet. The headings are read once, as Go to opens
 * over the Page.
 *
 * With something to search for, it lists where this Page's text holds it
 * instead (model/page-text-search.ts): the first `matchLimit`, then "Show
 * all". A match goes to the heading it sits under, or to the top of the Page
 * before the first heading.
 */
export function GoToPage({
  query = "",
  matchLimit = null,
  onShowAllMatches,
  status,
  session,
  project,
  openComments,
  onClose,
  onNavigate,
  onComments,
  onShare,
  onMore,
}: GoToPageProps) {
  const [doc] = useState(() => session.doc);
  const [headings] = useState(() => pageOutline(doc).filter((item) => item.text.trim()));
  // Beside a Page that shows its outline, Go to does not repeat it.
  const [outlineShown] = useState(pageOutlineShown);
  const searching = query.trim().length >= PAGE_TEXT_QUERY_MIN;
  const matches = useMemo(
    () => (searching ? pageTextMatches(doc, query) : []),
    [doc, query, searching],
  );
  // A closing dialog returns focus to whatever opened it. Let that happen
  // first, so it doesn't take focus from the panel this opens.
  const left = useRef(false);
  const leaveFor = (run: () => void) => () => {
    if (left.current) return;
    left.current = true;
    onClose();
    requestAnimationFrame(run);
  };
  if (query.trim()) {
    if (!searching) return null;
    if (!matches.length)
      return (
        status &&
        createPortal(
          <p className="go-to-page go-to-none muted" role="status">
            Nothing in this Page matches.
          </p>,
          status,
        )
      );
    const shown = matchLimit == null ? matches : matches.slice(0, matchLimit);
    return (
      <nav className="go-to-page" role="group" aria-label="On this Page" data-go-to-group="page">
        <h3 className="picker-section" role="presentation">
          On this Page <span className="go-to-count">{matches.length}</span>
        </h3>
        <ul className="go-to-headings" role="presentation">
          {shown.map((match) => (
            <li key={match.id} role="presentation">
              <a
                className="picker-page go-to-match"
                {...row(`match-${match.id}`)}
                href={match.heading ? anchorFragment(match.heading.anchor) : "#"}
                onClick={(event) => {
                  onNavigate();
                  onClose();
                  // HeadingAnchors follows a heading's link. Text before the
                  // first heading has no anchor: it is at the top.
                  if (match.heading) return;
                  event.preventDefault();
                  scrollPageTo(0);
                }}
              >
                {match.heading && <span className="go-to-match-heading">{match.heading.text}</span>}
                <span className="go-to-match-snippet">{snippetRuns(match.snippet)}</span>
              </a>
            </li>
          ))}
        </ul>
        {shown.length < matches.length && (
          <button
            type="button"
            className="go-to-show-all"
            {...row("show-page")}
            onClick={onShowAllMatches}
          >
            Show all {matches.length} matches
          </button>
        )}
      </nav>
    );
  }
  return (
    <div className="go-to-page">
      {(onComments || onShare || onMore) && (
        <div className="go-to-actions" role="group" aria-label="This Page">
          {onComments && (
            <button type="button" {...row("comments")} onClick={leaveFor(onComments)}>
              <MessageSquare size={18} aria-hidden="true" />
              <span>
                Comments{openComments > 0 && <span className="muted"> {openComments}</span>}
              </span>
            </button>
          )}
          {onShare && (
            <button type="button" {...row("share")} onClick={leaveFor(onShare)}>
              <Share2 size={18} aria-hidden="true" />
              <span>Share</span>
            </button>
          )}
          {onMore && (
            <button
              type="button"
              className="go-to-more-button"
              {...row("more")}
              aria-label="More page actions"
              onClick={onMore}
            >
              <MoreHorizontal size={18} aria-hidden="true" />
              <span>More</span>
            </button>
          )}
        </div>
      )}
      {project && (
        <button
          type="button"
          className="picker-page"
          {...row("project")}
          onClick={leaveFor(project.open)}
        >
          <Boxes size={18} aria-hidden="true" />
          <span>{project.title || "Project"}</span>
        </button>
      )}
      {headings.length > 0 && !outlineShown && (
        <GoToOutline
          session={session}
          headings={headings}
          onNavigate={onNavigate}
          onClose={onClose}
        />
      )}
    </div>
  );
}
