// The head every list screen shares. It loads with the list's chunk
// (LibraryList.tsx), which Trash rides in, so it is off the home route.
import { ArrowLeft } from "lucide-react";
import { follow } from "./IndexViews.tsx";

/**
 * The head of a list screen (All Pages, Shared with you, Loose Pages, a
 * search, Trash): the way back to Home, the list's name with `note` beside it
 * (how many it holds, or what a search covered), and `children`, the screen's
 * one button when it has one.
 */
export function ListHeader({
  title,
  note = null,
  onHome,
  headingRef,
  children,
}: {
  title: string;
  note?: string | null;
  /** Opens Home in place. Without it the link is a plain navigation to `/`. */
  onHome?: () => void;
  /** The heading, for a screen that moves focus to it. */
  headingRef?: import("react").Ref<HTMLHeadingElement>;
  children?: import("react").ReactNode;
}) {
  return (
    <>
      <a href="/" className="index-back-link" onClick={onHome && follow(onHome)}>
        <ArrowLeft size={15} aria-hidden="true" /> Home
      </a>
      <div className="library-heading library-list-heading">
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
