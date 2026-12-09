// The open Page or Project's title in the address bar: `/p/<id>/<slug>` or
// `/project/<id>/<slug>`, with the slug pageTitleSlug derives from the title
// (shared/routes.ts).
//
// The address follows the title, a rename typed here or one arriving from
// another tab or person, once ADDRESS_SLUG_DEBOUNCE_MS pass with no further
// title change. Titles arrive per keystroke and Safari throws after 100
// history.replaceState calls in 30 seconds, so nothing writes per keystroke.
// The write is a replace in place: the fragment and the entry's history
// state stay, and no history entry is added. A title with no slug leaves the
// address as it is. A hidden Page, a session with no document, or a newer
// title cancels a pending write. The timer runs through an RxJS scheduler, so
// tests drive it on virtual time.
//
// This module reaches neither Automerge nor the editor, so the shell
// (main.tsx) imports it directly.
import { EMPTY, Subject, distinctUntilChanged, map, switchMap, timer } from "rxjs";
import {
  isProjectId,
  pagePath,
  pageTitleSlug,
  projectPath,
  readPageRoute,
} from "../shared/routes.ts";

export type TitleSessionLike = {
  pageId: string;
  hidden?: boolean;
  doc?: { title?: unknown } | null;
  subscribe: (listener: () => void) => () => void;
};
export type FollowTitleOptions = {
  projectId?: string | null;
  history?: import("../shared/routes.ts").HistoryLike;
  location?: { readonly href: string };
  scheduler?: import("rxjs").SchedulerLike;
};

/** Quiet time after the last title change before the address follows it. */
export const ADDRESS_SLUG_DEBOUNCE_MS = 1_000;

/**
 * The address to show for Page or Project `id` titled `title`, with `href` the
 * address showing now, or null to leave it alone. Only a `/p/<id>` address for
 * that Page, or a `/project/<id>` or `/s/<id>` address for that Project,
 * changes, and only its path: the title's slug replaces whatever slug it shows
 * (and `/s/<id>` canonicalizes to `/project/<id>/<slug>`), and its search and
 * fragment stay. Null when the title gives no slug, or the path already
 * carries it.
 */
export function addressSlugPath(
  href: unknown,
  id: string | null | undefined,
  title: unknown,
): string | null {
  if (typeof href !== "string" || !id) return null;
  const url = new URL(href, "https://pages.invalid");
  const route = readPageRoute(url.href);
  const project = isProjectId(id);
  if (project) {
    if (route.kind !== "project" || route.projectId !== id) return null;
  } else if (route.kind !== "page" || route.pageId !== id || !url.pathname.startsWith("/p/")) {
    return null;
  }
  const slug = pageTitleSlug(title);
  if (slug === null) return null;
  const path = project ? projectPath(id, slug) : pagePath(id, slug);
  return url.pathname === path ? null : `${path}${url.search}${url.hash}`;
}

/**
 * The title `session` shows now, or null while it has no document or hides
 * its Page.
 */
export const sessionTitle = (session: TitleSessionLike | null | undefined): string | null =>
  session && !session.hidden && typeof session.doc?.title === "string" ? session.doc.title : null;

/**
 * Keep the address on `session`'s title while the session is open. `session`
 * is a PageSession: its `pageId`, `doc`, `hidden` and `subscribe`. When
 * `projectId` is given, the address follows the open Project route instead of
 * its content document's Page route. Returns the stop function; nothing is
 * written after it runs.
 */
export function followTitleInAddress(
  session: TitleSessionLike,
  {
    projectId = null,
    history = globalThis.history,
    location = globalThis.location,
    scheduler,
  }: FollowTitleOptions = {},
): () => void {
  if (!history || !location) return () => {};

  const titles: Subject<string | null> = new Subject();
  const subscription = titles
    .pipe(
      distinctUntilChanged(),
      switchMap((title) =>
        title === null ? EMPTY : timer(ADDRESS_SLUG_DEBOUNCE_MS, scheduler).pipe(map(() => title)),
      ),
    )
    .subscribe((title) => {
      const path = addressSlugPath(location.href, projectId ?? session.pageId, title);
      if (path !== null) history.replaceState(history.state, "", path);
    });
  const report = () => titles.next(sessionTitle(session));
  const unsubscribe = session.subscribe(report);
  report();
  return () => {
    unsubscribe();
    subscription.unsubscribe();
  };
}
