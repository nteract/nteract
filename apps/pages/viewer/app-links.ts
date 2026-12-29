// The shell's one handler for links to its own screens. A plain click on any
// link that names a viewer route moves in place; everything else stays the
// browser's. A component needs its own click handler only to do something
// beyond following its href, and one that calls preventDefault wins here.
import { inAppLink } from "./heading-links.ts";
import {
  isLibraryRoute,
  isPlainNavigation,
  readFocusParam,
  readPageRoute,
} from "../shared/routes.ts";
import type { FocusTarget, LibraryRoute, PageRoute, ProjectRoute } from "../shared/routes.ts";

/** A Page, or a Project's own content at its document address. */
export type DocumentRoute =
  | Extract<PageRoute, { kind: "page" }>
  | Extract<ProjectRoute, { document: true }>;
export type AppLink =
  /** A place in the document the address shows; no anchor is its own link. */
  | { kind: "section"; anchor: string | null }
  | {
      kind: "document";
      route: DocumentRoute;
      anchor: string | null;
      thread: string | null;
      item: FocusTarget | null;
    }
  /** A screen that is no document: the library (Home, a Project's listing),
   * the inbox or Trash. */
  | { kind: "index"; route: LibraryRoute | Extract<PageRoute, { kind: "inbox" | "trash" }> };

/** The thread, view or image a document link asks to open. */
export function linkQuery(url: URL): { thread: string | null; item: FocusTarget | null } {
  return { thread: url.searchParams.get("thread") || null, item: readFocusParam(url.href) };
}

/** Links in Page content, and the editor's link menu, are drawn to open a new
 * tab. The ones to this app's Pages and Projects open in place. */
const CONTENT = "[data-block-id], .link-popover";
/** Editable text follows no links: a click there opens the link menu. */
const EDITABLE = "[contenteditable]:not([contenteditable='false'])";
/** Charts, tables and views in a Page own what is drawn in them. */
const EMBEDDED = ".wordgard-widget";

/**
 * Where a click goes in this app, read against `base`, the address showing
 * now, or null for one the browser should handle.
 */
export function appLink(event: MouseEvent, base: string): AppLink | null {
  if (!isPlainNavigation(event)) return null;
  const link = (event.target as Element | null)?.closest?.("a[href]");
  if (!link || link.hasAttribute("download")) return null;
  if (link.closest(EMBEDDED) || link.closest(EDITABLE)) return null;
  const href = link.getAttribute("href");
  const target = link.getAttribute("target");
  const newTab = !!target && target.toLowerCase() !== "_self";
  if (newTab && !link.closest(CONTENT)) return null;

  const document = inAppLink(href, base);
  if (document) {
    const { route, anchor, samePage } = document;
    // A Project's bare address is its listing, wherever the link is drawn.
    if (isLibraryRoute(route)) return { kind: "index", route };
    const { thread, item } = linkQuery(new URL(href!, base));
    // A bare fragment resolves with the address's own search, so what that
    // search names isn't what the link asks for.
    if (samePage && (anchor || (!thread && !item))) return { kind: "section", anchor };
    return { kind: "document", route, anchor, thread, item };
  }

  if (!href || newTab) return null;
  let url: URL;
  const here = new URL(base);
  try {
    url = new URL(href, here);
  } catch {
    return null;
  }
  if (url.origin !== here.origin || url.username || url.password) return null;
  // A fragment of the screen showing now is the browser's own scroll.
  if (href.includes("#") && url.pathname === here.pathname && url.search === here.search)
    return null;
  // The Worker's own documents (/connect, /llms.txt, /api/…, /render/…, files)
  // read as missing.
  const route = readPageRoute(url);
  return route.kind === "missing" || route.kind === "page" || route.kind === "project"
    ? null
    : { kind: "index", route };
}

/**
 * Follow links to this app's screens in place. `follow` says whether it took
 * the link; one it leaves loads as usual. Returns the stop function.
 */
export function followAppLinks(
  follow: (link: AppLink) => boolean,
  doc: Document = document,
): () => void {
  const click = (event: MouseEvent) => {
    const link = appLink(event, doc.location.href);
    if (link && follow(link)) event.preventDefault();
  };
  // Bubbling, on the document: every handler under it has already run.
  doc.addEventListener("click", click);
  return () => doc.removeEventListener("click", click);
}
