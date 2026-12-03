import React, { useEffect, useMemo, useRef, useState } from "react";
import * as A from "@automerge/automerge/slim";
import { GardSelection } from "wordgard/state";
import { FootnoteRef } from "../model/footnote-ref.ts";
import { noteBody, referencedFootnotes } from "../model/footnotes.ts";
import { decodeMarkValue } from "../model/marks.ts";
import { commentPopoverPosition } from "./comment-popover.ts";
import { editorFor, returnFocus } from "./editor-focus.ts";
import type { PageDoc } from "../types/pages.d.ts";

function Body({ doc, id }: { doc: PageDoc; id: string }) {
  const body = noteBody(doc, id);
  if (!body) return <>Footnote unavailable.</>;
  return (
    <>
      {A.spans(body, ["richText"]).map((span, index) => {
        if (span.type !== "text") return null;
        const marks = span.marks ?? {};
        let content: React.ReactNode = span.value;
        if (marks.code) content = <code>{content}</code>;
        if (marks.strong) content = <strong>{content}</strong>;
        if (marks.em) content = <em>{content}</em>;
        if (marks.strike) content = <s>{content}</s>;
        if (marks.highlight) content = <mark>{content}</mark>;
        if (marks.link) {
          try {
            const link = decodeMarkValue("link", marks.link);
            if (typeof link === "object" && link.href)
              content = (
                <a href={link.href} title={link.title ?? undefined}>
                  {content}
                </a>
              );
          } catch {
            /* An unreadable remote link still has readable text. */
          }
        }
        return <React.Fragment key={index}>{content}</React.Fragment>;
      })}
    </>
  );
}

export function PageFootnotes({
  article,
  doc,
  editable,
}: {
  article: React.RefObject<HTMLElement | null>;
  doc: PageDoc;
  editable: boolean;
}) {
  const ids = useMemo(() => referencedFootnotes(doc), [doc]);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const popup = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = article.current;
    if (!root) return;
    function activate(event: Event) {
      const marker = (event.target as Element)?.closest<HTMLElement>(
        "wg-content sup[data-footnote-id]",
      );
      if (!marker || (event instanceof KeyboardEvent && !["Enter", " "].includes(event.key)))
        return;
      event.preventDefault();
      const editor = editorFor(marker.closest("wg-content"));
      if (editor?.editable) {
        const found = editor.nodeFromDOM(marker);
        if (found?.node.type === FootnoteRef)
          editor.dispatch({ selection: GardSelection.node(found.pos, found.node) });
      }
      setAnchor(marker);
    }
    root.addEventListener("click", activate);
    root.addEventListener("keydown", activate);
    return () => {
      root.removeEventListener("click", activate);
      root.removeEventListener("keydown", activate);
    };
  }, [article]);
  useEffect(() => {
    const el = popup.current;
    if (!anchor || !el) return;
    el.showPopover();
    const place = () => {
      if (!anchor.isConnected) {
        setAnchor(null);
        return;
      }
      const viewport = window.visualViewport;
      const left = viewport?.offsetLeft ?? 0,
        top = viewport?.offsetTop ?? 0;
      const point = commentPopoverPosition({
        anchor: anchor.getBoundingClientRect(),
        width: el.offsetWidth,
        height: el.offsetHeight,
        viewport: {
          left,
          top,
          right: left + (viewport?.width ?? innerWidth),
          bottom: top + (viewport?.height ?? innerHeight),
        },
        margin: 8,
        gap: 4,
      });
      if (point) {
        el.style.left = point.left + "px";
        el.style.top = point.top + "px";
      }
    };
    const resize = new ResizeObserver(place);
    resize.observe(el);
    window.addEventListener("scroll", place, true);
    window.visualViewport?.addEventListener("resize", place);
    window.visualViewport?.addEventListener("scroll", place);
    place();
    el.querySelector("button")?.focus({ preventScroll: true });
    function toggle(event: Event) {
      if ((event as ToggleEvent).newState === "closed") setAnchor(null);
    }
    el.addEventListener("toggle", toggle);
    return () => {
      el.removeEventListener("toggle", toggle);
      resize.disconnect();
      window.removeEventListener("scroll", place, true);
      window.visualViewport?.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("scroll", place);
      el.hidePopover();
    };
  }, [anchor]);
  if (!ids.length) return null;
  const id = anchor?.dataset.footnoteId;
  function removeReference() {
    if (!editable || !anchor) return;
    const editor = editorFor(anchor.closest("wg-content"));
    if (!editor?.editable || !anchor.isConnected) return;
    const found = editor.nodeFromDOM(anchor);
    if (found?.node.type !== FootnoteRef || found.node.tag.param !== id) return;
    const from = found.pos;
    editor.dispatch({ changes: { from, to: from + 1, insert: [] }, userEvent: "delete.selection" });
    setAnchor(null);
    editor.focus();
  }
  return (
    <section className="page-footnotes" aria-label="Footnotes">
      <style>
        {ids
          .map(
            (id, i) =>
              'wg-content sup[data-footnote-id="' + id + '"]::after { content: "' + (i + 1) + '" }',
          )
          .join("\n")}
      </style>
      <h2>Notes</h2>
      <ol>
        {ids.map((id, index) => (
          <li key={id}>
            <span className="sr-only" id={"footnote-label-" + id}>
              Footnote {index + 1}.{" "}
            </span>
            <Body doc={doc} id={id} />
          </li>
        ))}
      </ol>
      {anchor?.isConnected && id && ids.includes(id) && (
        <div
          onKeyDown={(event) => {
            if (editable && (event.key === "Backspace" || event.key === "Delete")) {
              event.preventDefault();
              removeReference();
            }
          }}
          ref={popup}
          popover="auto"
          role="dialog"
          aria-label={"Footnote " + (ids.indexOf(id) + 1)}
          className="page-footnote-popup"
        >
          <Body doc={doc} id={id} />
          <footer>
            <button
              type="button"
              onClick={() => {
                setAnchor(null);
                returnFocus(anchor);
              }}
            >
              Close
            </button>
            {editable && (
              <button type="button" onClick={removeReference}>
                Delete reference
              </button>
            )}
          </footer>
        </div>
      )}
    </section>
  );
}
