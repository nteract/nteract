import { useEffect, useId, useRef, useState } from "react";
import { ChevronRight, FileText, Files, Plus, Search } from "lucide-react";
import { ListingFooter, useConnected } from "./IndexViews.tsx";
import { Listing, listingView, PAGES_PER_REQUEST } from "./listing.ts";
import { useStore } from "./store.ts";
import { isPlainNavigation, pageLinkPath, pageTitleSlug } from "../shared/routes.ts";
import type { PageOpenHandler, ProjectPageRow, ProjectToolCaller } from "./ProjectView.tsx";

const accountChanged = "Your account changed. Checking your sign-in…";

/**
 * The line under an open Page's title that names the Pages it holds, such as
 * "2 Pages in Design Doc", beside the Page's sources (PageWorkspace.tsx). It
 * opens their list where it stands. Renders nothing on a Page that holds none.
 */
export function SubPages({
  pageId,
  title,
  principal,
  call,
  onOpen,
  onOtherAccount,
  onCreateSubPage,
  creating = false,
}: {
  pageId: string;
  /** The open Page's title, which the line names. */
  title?: string | null;
  principal: string;
  call: ProjectToolCaller;
  onOpen: PageOpenHandler;
  onOtherAccount: () => void;
  onCreateSubPage?: () => void;
  creating?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const popoverId = useId();
  const containerRef = useRef<HTMLElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const filterRef = useRef<HTMLInputElement | null>(null);

  const listing = useConnected(
    () =>
      new Listing({
        fetch: async ({ cursor }: { cursor?: string | null }) => {
          const result = await call("list_pages", {
            parent_id: pageId,
            limit: PAGES_PER_REQUEST,
            ...(cursor ? { cursor } : {}),
          });
          if (result.principal !== principal) throw new Error(accountChanged);
          return { items: result.pages, cursor: result.next_cursor ?? null };
        },
        report: (message: string = "") => {
          if (message === accountChanged) onOtherAccount();
        },
        idOf: (page: ProjectPageRow) => page.page_id,
      }),
  );

  useEffect(() => {
    listing.load();
  }, [listing]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    filterRef.current?.focus({ preventScroll: true });
    const onPointerDown = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const snapshot = useStore(listing.store);
  const view = listingView(snapshot);
  const message = "message" in snapshot.state ? snapshot.state.message : undefined;
  const items = snapshot.items as readonly unknown[] as readonly ProjectPageRow[];

  // Leaf pages and initial loading render nothing so document spacing stays untouched.
  if (items.length === 0 && !view.canLoadMore && !(open && (view.failed || view.stalled))) {
    return null;
  }

  const count = `${items.length}${view.canLoadMore ? "+" : ""}`;
  const noun = items.length === 1 && !view.canLoadMore ? "Page" : "Pages";
  // "2 Pages in", then the Page's title, which is cut when it is long.
  const countLabel = `${items.length === 0 ? "" : `${count} `}${noun} in`;
  const trimmed = query.trim().toLowerCase();
  const filtered = trimmed
    ? items.filter((page) => (page.title || "Untitled").toLowerCase().includes(trimmed))
    : items;

  return (
    <nav className="sub-pages-line page-pages" aria-label="Sub-pages" ref={containerRef}>
      <button
        ref={triggerRef}
        type="button"
        className="sub-pages-trigger"
        aria-expanded={open}
        aria-controls={popoverId}
        onClick={() => setOpen((was) => !was)}
      >
        <Files size={13} aria-hidden="true" />
        <span>
          {countLabel} <span className="sub-pages-title">{title || "Untitled"}</span>
        </span>
        <ChevronRight size={13} className="sub-pages-chevron" aria-hidden="true" />
      </button>
      {open && (
        <div id={popoverId} className="sub-pages-popover" role="region" aria-label="Sub-pages list">
          {items.length > 5 && (
            <label className="sub-pages-filter">
              <Search size={13} aria-hidden="true" />
              <input
                ref={filterRef}
                type="search"
                aria-label="Filter sub-pages"
                placeholder="Filter sub-pages…"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
          )}
          {(view.failed || view.stalled) && (
            <p className="sub-pages-alert" role="alert">
              {message}
            </p>
          )}
          {!view.failed && (!view.stalled || message !== accountChanged) && filtered.length > 0 && (
            <ul className="sub-pages-list">
              {filtered.map((page) => (
                <li key={page.page_id}>
                  <a
                    className="sub-pages-item"
                    href={pageLinkPath(page)}
                    onClick={(event) => {
                      if (!isPlainNavigation(event)) return;
                      event.preventDefault();
                      setOpen(false);
                      void onOpen(page.page_id, { slug: pageTitleSlug(page.title) });
                    }}
                  >
                    <FileText size={14} aria-hidden="true" />
                    <span>{page.title || "Untitled"}</span>
                  </a>
                </li>
              ))}
            </ul>
          )}
          {trimmed && filtered.length === 0 && (
            <p className="sub-pages-empty">No matching sub-pages.</p>
          )}
          <ListingFooter
            view={view}
            listing={listing}
            label="sub-pages"
            onRetry={(retry) => retry()}
          />
          {onCreateSubPage && (
            <div className="sub-pages-footer">
              <button
                type="button"
                className="sub-pages-create"
                disabled={creating}
                onClick={() => {
                  setOpen(false);
                  onCreateSubPage();
                }}
              >
                <Plus size={14} aria-hidden="true" />
                <span>New sub-page</span>
              </button>
            </div>
          )}
        </div>
      )}
    </nav>
  );
}
