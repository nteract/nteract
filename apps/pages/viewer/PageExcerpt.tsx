import { useEffect, useLayoutEffect, useRef, useState } from "react";

export type ExcerptThread = {
  id: string;
  selectionContext?: {
    status?: string;
    start?: { blockId: string; offsetUtf16?: number };
    end?: { blockId: string; offsetUtf16?: number };
    text?: string;
    table?: Pick<
      import("../model/comment-table.ts").TableContext,
      "row" | "column" | "row_count" | "column_count"
    >;
  } | null;
  target?: {
    kind?: string;
    blockId?: string;
    anchor?: { blockId?: string } | null;
    cells?: true;
  } | null;
};

/**
 * The block a thread points at, shown as the Page renders it: tables stay
 * tables, task lists keep their boxes. It's a read-only copy of the live
 * editor's DOM, refreshed when that block changes, with this thread's
 * passage lit and scrolled into view. Nothing here can edit the Page.
 */
export function PageExcerpt({ thread }: { thread: ExcerptThread }) {
  const host: import("react").RefObject<HTMLDivElement | null> = useRef(null);
  const blockId = blockOf(thread);
  useEffect(() => {
    const target = host.current;
    if (!target) return;
    let frame = 0;
    const source = () =>
      blockId ? document.querySelector(`.document [data-block-id="${CSS.escape(blockId)}"]`) : null;
    const render = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const block = source();
        target.replaceChildren();
        if (!block) {
          const empty = document.createElement("p");
          empty.className = "muted page-excerpt-missing";
          empty.textContent = "This passage is no longer in the Page.";
          target.append(empty);
          return;
        }
        target.append(readOnlyCopy(block, thread.id));
        const lit = target.querySelector(".copy-passage-active");
        if (lit) {
          const box = target.getBoundingClientRect();
          const at = lit.getBoundingClientRect();
          target.scrollTop += at.top - box.top - box.height / 3;
          const scroller = lit.closest<HTMLElement>(".pages-table-scroll");
          if (scroller && scroller.scrollWidth > scroller.clientWidth + 1) {
            const scrollBox = scroller.getBoundingClientRect();
            scroller.scrollLeft += at.left - scrollBox.left - scrollBox.width / 3;
          }
        } else target.scrollTop = 0;
      });
    };
    render();
    const block = source();
    const observer = new MutationObserver(render);
    if (block)
      observer.observe(block, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["class"],
      });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [blockId, thread.id]);
  return <div ref={host} className="page-excerpt document-copy" inert />;
}

function blockOf(thread: ExcerptThread | null | undefined): string | null {
  const context = thread?.selectionContext;
  if (context?.status === "attached" && context.start) return context.start.blockId;
  const target = thread?.target ?? {};
  return target.kind === "block" ? (target.blockId ?? null) : (target.anchor?.blockId ?? null);
}

/**
 * A copy of `block` that can't take focus or edits, lighting `threadId`.
 */
export function readOnlyCopy(block: Element, threadId: string): Element {
  return prepareCopy(block.cloneNode(true) as Element, threadId);
}

function prepareCopy(copy: Element, threadId: string): Element {
  for (const element of [copy, ...copy.querySelectorAll("*")]) {
    element.removeAttribute("id");
    element.removeAttribute("contenteditable");
    element.removeAttribute("tabindex");
    element.removeAttribute("aria-describedby");
    // A collaborator's selection can cross the comment. Keep their text
    // without carrying the transient highlight into the read-only copy.
    element.classList.remove(
      "peer-selection",
      "agent-selection",
      "agent-progress-passage",
      "remote-edit",
    );
    if (element.matches?.("input, textarea, select, button")) element.setAttribute("disabled", "");
  }
  // Copies get their own passage classes and attribute, so nothing that
  // looks for the Page's passages (scrolling, hover, tests) finds a copy.
  for (const passage of copy.querySelectorAll(".comment-passage")) {
    const id = passage.getAttribute("data-comment-thread");
    passage.removeAttribute("data-comment-thread");
    passage.classList.remove(
      "comment-passage",
      "comment-passage-active",
      "comment-passage-created",
    );
    passage.classList.add("copy-passage");
    if (id === threadId) passage.classList.add("copy-passage-active");
  }
  for (const draft of copy.querySelectorAll(".comment-draft-passage"))
    draft.classList.remove("comment-draft-passage");
  for (const selected of copy.querySelectorAll(".wg-selected-cell"))
    selected.classList.remove("wg-selected-cell");
  // Editing chrome (carets, selection, block handles) isn't part of the Page.
  for (const chrome of copy.querySelectorAll(
    ".peer-caret, .remote-caret, .block-handle, .block-actions, [data-editor-chrome], .wordgard-diagram-actions",
  ))
    chrome.remove();
  return copy;
}

// Keep the first column for row labels and the selected columns in view.
// Build only the visible rows and cells. Cloning an entire large table on
// each keystroke would make a short excerpt as expensive as the full Page.
function tableSnippet(cell: HTMLTableCellElement, thread: ExcerptThread) {
  const source = cell.closest("table");
  const row = cell.closest("tr");
  if (!source || !row) return null;
  const rect = thread.selectionContext?.table;
  const first = rect?.row ?? row.rowIndex;
  const left = rect?.column ?? cell.cellIndex;
  const count = rect?.row_count ?? 1;
  const selectedColumns = rect?.column_count ?? 1;
  const end = left + selectedColumns;
  const width = Math.max(source.rows[0].cells.length, row.cells.length, end);
  const start = Math.max(1, Math.min(left, width - 2));
  const columns = [0, start, start + 1].filter((index) => index < width);
  const table = document.createElement("table");
  table.className = "passage-table";
  const indices = new Set([0]);
  for (let i = first; i < first + Math.min(4, count); i++) indices.add(i);
  for (const index of indices) {
    const original = source.rows[index];
    if (!original) return null;
    const tr = table.insertRow();
    for (const column of columns) {
      const sourceCell = original.cells[column];
      const td = sourceCell?.cloneNode(true) as HTMLTableCellElement | undefined;
      if (!td) {
        tr.insertCell();
        continue;
      }
      const content = document.createElement("div");
      content.className = "passage-cell";
      while (td.firstChild) content.append(td.firstChild);
      td.append(content);
      tr.append(td);
    }
  }
  const details = [];
  if (count > 4) details.push(`4 of ${count} selected rows`);
  // The first column only counts when the selection includes the row label.
  const visibleSelected = columns.filter((index) => left <= index && index < end).length;
  if (visibleSelected < selectedColumns)
    details.push(`${visibleSelected} of ${selectedColumns} selected columns`);
  else if (width > columns.length) details.push(`${columns.length} of ${width} columns`);
  if (details.length) table.createCaption().textContent = details.join(" · ");
  return prepareCopy(table, thread.id);
}

const PARAGRAPH = "p, li, td, th, h1, h2, h3, h4, h5, h6, blockquote, pre, figcaption";

/**
 * The paragraph or table rows around a thread's passage as the Page renders it, so marks,
 * links and code keep their formatting. Read-only, clipped to a few lines
 * around the passage. Falls back to `children` (a plain-text excerpt) when
 * the passage isn't rendered, such as a block comment or a detached thread.
 */
export function PassageSnippet({
  thread,
  children,
}: {
  thread: ExcerptThread;
  children?: import("react").ReactNode;
}) {
  const host: import("react").RefObject<HTMLDivElement | null> = useRef(null);
  const [rendered, setRendered] = useState(false);
  const rect = thread.selectionContext?.table;
  const blockId = blockOf(thread);
  // A layout effect, so a rendered passage shows as the copy from the first
  // paint; the plain-text fallback never flashes in front of it.
  useLayoutEffect(() => {
    const target = host.current;
    if (!target) return;
    let frame = 0;
    const find = () =>
      document.querySelector(`.document [data-comment-thread="${CSS.escape(thread.id)}"]`);
    const paint = () => {
      const passage = find();
      const cell = passage?.closest<HTMLTableCellElement>("td, th");
      if (cell) {
        const table = tableSnippet(cell, thread);
        if (table) {
          target.replaceChildren(table);
          setRendered(true);
          target.scrollTop = 0;
          // A word deep in a long cell should still be in the preview.
          const lit = table.querySelector<HTMLElement>(".passage-cell .copy-passage-active");
          const content = lit?.closest<HTMLElement>(".passage-cell");
          if (lit && content)
            content.scrollTop = Math.max(0, lit.offsetTop - content.clientHeight / 3);
          return;
        }
      }
      const paragraph = thread.target?.cells ? null : passage?.closest(PARAGRAPH);
      if (!paragraph || !paragraph.closest(".document")) {
        target.replaceChildren();
        setRendered(false);
        return;
      }
      const copy = readOnlyCopy(paragraph, thread.id);
      copy.classList.add("passage-snippet-paragraph");
      target.replaceChildren(copy);
      setRendered(true);
      // Bring the passage into the clipped window, a line from the top.
      const lit = target.querySelector(".copy-passage-active") as HTMLElement | null;
      if (lit) {
        const copyEl = copy as HTMLElement;
        const line = parseFloat(window.getComputedStyle(target).lineHeight) || 20;
        target.scrollTop = Math.max(0, lit.offsetTop - copyEl.offsetTop - line);
      }
    };
    // Edits to the Page repaint once per frame.
    const render = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(paint);
    };
    paint();
    const source =
      find()?.closest(".page-block") ??
      (blockId && document.querySelector(`.document [data-block-id="${CSS.escape(blockId)}"]`));
    const observer = new MutationObserver(render);
    if (source)
      observer.observe(source, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["data-comment-thread", "data-table-header", "data-auto-align", "style"],
      });
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [
    blockId,
    thread.id,
    thread.target?.cells,
    rect?.row,
    rect?.column,
    rect?.row_count,
    rect?.column_count,
  ]);
  return (
    <>
      <div
        ref={host}
        className="passage-snippet document-copy"
        inert
        aria-hidden={!rendered || undefined}
      />
      {rendered && thread.selectionContext?.text && (
        <span className="sr-only">{thread.selectionContext.text}</span>
      )}
      {!rendered && children}
    </>
  );
}
