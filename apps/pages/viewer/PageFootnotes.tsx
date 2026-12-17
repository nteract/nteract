import React, { useEffect, useMemo, useRef, useState } from "react";
import * as A from "@automerge/automerge/slim";
import { GardSelection } from "wordgard/state";
import { FootnoteRef } from "../model/footnote-ref.ts";
import { noteBody, referencedFootnotes } from "../model/footnotes.ts";
import { decodeMarkValue, isTextColor, textColorAttributes } from "../model/marks.ts";
import { commentPopoverPosition } from "./comment-popover.ts";
import { editorFor, returnFocus } from "./editor-focus.ts";
import { keepAboveSheet, usePhoneSheet } from "./phone-sheet.ts";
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
        if (isTextColor(marks.color))
          content = <span {...textColorAttributes(marks.color)}>{content}</span>;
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

function removeReference(marker: HTMLElement) {
  const editor = editorFor(marker.closest("wg-content"));
  if (!editor?.editable || !marker.isConnected) return;
  const found = editor.nodeFromDOM(marker);
  if (found?.node.type !== FootnoteRef || found.node.tag.param !== marker.dataset.footnoteId)
    return;
  const from = found.pos;
  editor.dispatch({ changes: { from, to: from + 1, insert: [] }, userEvent: "delete.selection" });
  editor.focus();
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
  const [open, setOpen] = useState<{ marker: HTMLElement; pinned: boolean } | null>(null);
  const anchor = open?.marker;
  const id = anchor?.dataset.footnoteId;
  const visible = !!(anchor?.isConnected && id && ids.includes(id));
  const popup = useRef<HTMLDivElement>(null);
  const phone = usePhoneSheet();
  useEffect(() => {
    const root = article.current;
    if (!root) return;
    let timer: number;
    const markerAt = (target: EventTarget | null) =>
      target instanceof Element
        ? target.closest<HTMLElement>("wg-content sup[data-footnote-id]")
        : null;
    function hover(event: PointerEvent) {
      if (event.pointerType !== "mouse" || event.buttons) return;
      const marker = markerAt(event.target);
      const inside = event.target instanceof Node && popup.current?.contains(event.target);
      if (!marker && !inside) return;
      window.clearTimeout(timer);
      if (event.type === "pointerover" && marker)
        timer = window.setTimeout(() => {
          if (marker.isConnected)
            setOpen((current) => (current?.pinned ? current : { marker, pinned: false }));
        }, 180);
      if (event.type === "pointerout")
        timer = window.setTimeout(
          () => setOpen((current) => (current?.pinned ? current : null)),
          240,
        );
    }
    function activate(event: Event) {
      const marker = (event.target as Element)?.closest<HTMLElement>(
        "wg-content sup[data-footnote-id]",
      );
      if (
        marker &&
        editable &&
        event instanceof KeyboardEvent &&
        ["Delete", "Backspace"].includes(event.key)
      ) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(null);
        removeReference(marker);
        return;
      }
      if (!marker || (event instanceof KeyboardEvent && !["Enter", " "].includes(event.key)))
        return;
      event.preventDefault();
      if (event instanceof KeyboardEvent) event.stopPropagation();
      const editor = editorFor(marker.closest("wg-content"));
      if (editor?.editable) {
        const found = editor.nodeFromDOM(marker);
        if (found?.node.type === FootnoteRef)
          editor.dispatch({ selection: GardSelection.node(found.pos, found.node) });
      }
      window.clearTimeout(timer);
      setOpen({ marker, pinned: true });
    }
    root.addEventListener("pointerover", hover);
    root.addEventListener("pointerout", hover);
    root.addEventListener("click", activate);
    root.addEventListener("keydown", activate, true);
    return () => {
      window.clearTimeout(timer);
      root.removeEventListener("pointerover", hover);
      root.removeEventListener("pointerout", hover);
      root.removeEventListener("click", activate);
      root.removeEventListener("keydown", activate, true);
    };
  }, [article, editable]);
  useEffect(() => {
    const el = popup.current;
    if (!visible || !anchor || !el) {
      if (anchor) setOpen(null);
      return;
    }
    el.showPopover();
    const place = () => {
      if (!anchor.isConnected) {
        setOpen(null);
        return;
      }
      const viewport = window.visualViewport;
      const left = viewport?.offsetLeft ?? 0,
        top = viewport?.offsetTop ?? 0;
      if (phone) return;
      const column = anchor.closest(".page-block")?.getBoundingClientRect();
      const narrow = window.matchMedia("(max-width: 600px)").matches && column;
      el.style.width = narrow ? column.width + "px" : "";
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
        gap: 10,
      });
      if (point) {
        el.style.left = (narrow ? column.left : point.left) + "px";
        el.style.top = point.top + "px";
      }
    };
    if (phone) for (const name of ["width", "left", "top"]) el.style.removeProperty(name);
    const stopKeeping = phone
      ? keepAboveSheet(el, () => (anchor.isConnected ? anchor.getBoundingClientRect() : null))
      : null;
    const resize = new ResizeObserver(place);
    resize.observe(el);
    window.addEventListener("scroll", place, true);
    window.visualViewport?.addEventListener("resize", place);
    window.visualViewport?.addEventListener("scroll", place);
    place();
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || !el?.matches(":popover-open")) return;
      event.preventDefault();
      setOpen(null);
      if (open?.pinned && anchor?.isConnected) {
        el.hidePopover();
        anchor.focus({ preventScroll: true });
      }
    }
    document.addEventListener("keydown", escape, true);
    if (open?.pinned) el.querySelector("button")?.focus({ preventScroll: true });
    function toggle(event: Event) {
      if ((event as ToggleEvent).newState === "closed") setOpen(null);
    }
    el.addEventListener("beforetoggle", toggle);
    return () => {
      el.removeEventListener("beforetoggle", toggle);
      document.removeEventListener("keydown", escape, true);
      resize.disconnect();
      stopKeeping?.();
      window.removeEventListener("scroll", place, true);
      window.visualViewport?.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("scroll", place);
      el.hidePopover();
    };
  }, [anchor, visible, open?.pinned, phone]);
  if (!ids.length) return null;
  return (
    <>
      <style>
        {ids
          .map(
            (id, i) =>
              'wg-content sup[data-footnote-id="' + id + '"]::after { content: "' + (i + 1) + '" }',
          )
          .join("\n")}
      </style>
      {ids.map((id, index) => (
        <span hidden key={id} id={"footnote-label-" + id}>
          Footnote {index + 1}.
        </span>
      ))}
      {visible && id && (
        <div
          onKeyDown={(event) => {
            if (editable && open?.pinned && (event.key === "Backspace" || event.key === "Delete")) {
              event.preventDefault();
              setOpen(null);
              if (anchor) removeReference(anchor);
            }
          }}
          ref={popup}
          popover="auto"
          role="dialog"
          aria-label={"Footnote " + (ids.indexOf(id) + 1)}
          className={phone ? "page-footnote-popup phone-sheet" : "page-footnote-popup"}
        >
          {phone && (
            <div className="footnote-sheet-kind" aria-hidden="true">
              Footnote {ids.indexOf(id) + 1}
            </div>
          )}
          <Body doc={doc} id={id} />

          <button
            type="button"
            className="footnote-close"
            aria-label="Close"
            onClick={() => {
              setOpen(null);
              returnFocus(anchor);
            }}
          >
            ×
          </button>
          {editable && open?.pinned && (
            <button
              className="footnote-delete"
              type="button"
              onClick={() => {
                setOpen(null);
                if (anchor) removeReference(anchor);
              }}
            >
              Delete reference
            </button>
          )}
        </div>
      )}
    </>
  );
}
