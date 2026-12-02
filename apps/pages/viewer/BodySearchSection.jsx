// @ts-check
// The library's "In the text" section: search_pages results for the query
// the library lists, above its rows (Library.jsx). Presentational: the
// section's content comes from bodySearchView (body-search.mjs).
//
// Each result names its Page, says when its content last changed (when the
// index knows), and lists up to three sections where the words matched: the
// headings down to the section's own, then the snippet with each match in a
// <mark>. A section opens the Page at its heading; one before the first
// heading opens the Page.
import { useId } from "react";
import { FileText } from "lucide-react";
import { anchorFragment, pageLinkPath, pageTitleSlug } from "../shared/routes.mjs";
import { ActivityTime, follow } from "./IndexViews.jsx";
import { snippetSegments } from "./search-snippet.mjs";

/**
 * @typedef {{
 *   anchor?: string | null;
 *   trail: string[];
 *   snippet: import("./search-snippet.mjs").SearchSnippetInput;
 * }} BodySearchMatch
 * @typedef {{
 *   page_id: string;
 *   title?: string;
 *   source?: string;
 *   content_updated_at?: string | number | null;
 *   sections: BodySearchMatch[];
 * }} BodySearchHit
 * @typedef {{
 *   results: BodySearchHit[];
 *   pending: number;
 *   partial: boolean;
 *   stale: boolean;
 * }} BodySearchView
 * @typedef {(pageId: string, options: { slug: string | null; anchor: string | null | undefined }) => void} BodySearchOpenHandler
 */

export const BODY_SEARCH_HEADING = "In the text";
export const SHARED_CHIP = "Shared with you";
export const PARTIAL_NOTE = "Some shared Pages could not be checked.";
/** What search covers, under an empty search's message while body search
 * is available. */
export const SEARCH_COVERAGE =
  "Search covers titles, and text in Pages you own or that are shared with you directly.";

/** The status line for Pages the index is still filling.
 * @param {number} pending
 * @returns {string} */
export const indexingNote = (pending) =>
  `Indexing ${pending} more ${pending === 1 ? "Page" : "Pages"}. Some matches may be missing.`;

/** A match's headings, outermost first, as one line; "" for text before
 * the first heading.
 * @param {string[]} trail
 * @returns {string} */
export const headingTrail = (trail) => trail.join(" › ");

/**
 * `section` is bodySearchView's: `{ results, pending, partial, stale }`.
 * `onOpen(pageId, { slug, anchor })` opens a Page in place, as a library row
 * does; `onWarm` starts the editor's chunk on pointer down.
 * @param {{
 *   section: BodySearchView;
 *   now: number;
 *   onOpen: BodySearchOpenHandler;
 *   onWarm?: () => void;
 * }} props
 */
export function BodySearchSection({ section, now, onOpen, onWarm }) {
  const headingId = useId();
  const { results, pending, partial, stale } = section;
  return (
    <section
      className="library-text"
      aria-labelledby={headingId}
      aria-busy={stale}
      data-stale={stale}
    >
      <h2 className="library-text-heading" id={headingId}>
        {BODY_SEARCH_HEADING}
      </h2>
      {pending > 0 && (
        <p className="library-text-status" role="status">
          {indexingNote(pending)}
        </p>
      )}
      {partial && (
        <p className="library-text-status" role="status">
          {PARTIAL_NOTE}
        </p>
      )}
      {results.length > 0 && (
        <ul className="library-text-list" aria-labelledby={headingId}>
          {results.map((result) => (
            <BodySearchResult
              key={result.page_id}
              result={result}
              now={now}
              onOpen={onOpen}
              onWarm={onWarm}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * @param {{
 *   result: BodySearchHit;
 *   now: number;
 *   onOpen: BodySearchOpenHandler;
 *   onWarm?: () => void;
 * }} props
 */
function BodySearchResult({ result, now, onOpen, onWarm }) {
  const title = result.title || "Untitled";
  const href = pageLinkPath(result);
  const slug = pageTitleSlug(result.title);
  /** @param {string | null | undefined} anchor */
  const open = (anchor) => follow(() => onOpen(result.page_id, { slug, anchor }));
  const shared = result.source === "shared";
  const updated = result.content_updated_at;
  return (
    <li className="library-text-result">
      <div className="library-text-page">
        <FileText className="index-row-icon" size={19} aria-hidden="true" />
        <a className="library-text-title" href={href} onPointerDown={onWarm} onClick={open(null)}>
          {title}
        </a>
        {(shared || updated) && (
          <span className="library-text-meta">
            {shared && <span className="library-text-shared">{SHARED_CHIP}</span>}
            {updated && <ActivityTime value={updated} now={now} />}
          </span>
        )}
      </div>
      <ul className="library-text-sections" aria-label={`Matches in ${title}`}>
        {result.sections.map((match, index) => {
          const trail = headingTrail(match.trail);
          return (
            <li key={`${match.anchor ?? ""}:${index}`}>
              <a
                className="library-text-match"
                href={`${href}${anchorFragment(match.anchor)}`}
                onPointerDown={onWarm}
                onClick={open(match.anchor)}
              >
                {trail && <span className="library-text-trail">{trail}</span>}
                <span className="library-text-snippet">
                  {snippetSegments(match.snippet).map((segment, at) =>
                    segment.marked ? (
                      <mark key={at} data-highlight="yellow">
                        {segment.text}
                      </mark>
                    ) : (
                      segment.text
                    ),
                  )}
                </span>
              </a>
            </li>
          );
        })}
      </ul>
    </li>
  );
}
