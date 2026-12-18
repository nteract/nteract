import { useRef, useState } from "react";
import { Boxes, MessageSquare, MoreHorizontal, Share2 } from "lucide-react";
import { pageOutline, type PageOutlineDoc } from "../model/page-outline.ts";
import { anchorFragment } from "../shared/routes.ts";
import "./go-to.css";

export type GoToPageProps = {
  session: { doc?: PageOutlineDoc | null };
  project?: { title?: string; open: () => void } | null;
  openComments: number;
  onClose: () => void;
  onNavigate: () => void;
  onComments: () => void;
  onShare: () => void;
  /** Opens the ⋯ menu. A phone passes it; a wide window has ⋯ in its header. */
  onMore?: () => void;
};

/**
 * The open Page's part of Go to: its Project, its headings, and the header's
 * Comments and Share, plus ⋯ on a phone, within a thumb's reach there. The
 * headings are read once, as Go to opens over the Page.
 */
export function GoToPage({
  session,
  project,
  openComments,
  onClose,
  onNavigate,
  onComments,
  onShare,
  onMore,
}: GoToPageProps) {
  const [headings] = useState(() => pageOutline(session.doc).filter((item) => item.text.trim()));
  // A closing dialog returns focus to whatever opened it. Let that happen
  // first, so it doesn't take focus from the panel this opens.
  const left = useRef(false);
  const leaveFor = (run: () => void) => () => {
    if (left.current) return;
    left.current = true;
    onClose();
    requestAnimationFrame(run);
  };
  return (
    <div className="go-to-page">
      <div className="go-to-actions" role="group" aria-label="This Page">
        <button type="button" onClick={leaveFor(onComments)}>
          <MessageSquare size={18} aria-hidden="true" />
          <span>Comments{openComments > 0 && <span className="muted"> {openComments}</span>}</span>
        </button>
        <button type="button" onClick={leaveFor(onShare)}>
          <Share2 size={18} aria-hidden="true" />
          <span>Share</span>
        </button>
        {onMore && (
          <button type="button" aria-label="More page actions" onClick={leaveFor(onMore)}>
            <MoreHorizontal size={18} aria-hidden="true" />
            <span>More</span>
          </button>
        )}
      </div>
      {project && (
        <button type="button" className="picker-page" onClick={leaveFor(project.open)}>
          <Boxes size={18} aria-hidden="true" />
          <span>{project.title || "Project"}</span>
        </button>
      )}
      {headings.length > 0 && (
        <nav aria-labelledby="go-to-headings">
          <h3 className="picker-section" id="go-to-headings">
            On this Page
          </h3>
          <ul className="go-to-headings">
            {headings.map((item) => (
              <li key={item.id}>
                <a
                  className="picker-page"
                  data-level={item.level}
                  href={anchorFragment(item.anchor)}
                  // HeadingAnchors follows the click: it scrolls to the
                  // heading, also one the address already names.
                  onClick={() => {
                    onNavigate();
                    onClose();
                  }}
                >
                  <span>{item.text}</span>
                </a>
              </li>
            ))}
          </ul>
        </nav>
      )}
    </div>
  );
}
