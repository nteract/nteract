// HTML from other apps before Wordgard parses a paste or drop. Wordgard reads
// bold from <strong> and font-weight styles, and italic from <em> and
// font-style styles, but not from <b> or <i>, which Word, Outlook and many
// web pages write. Each <b> and <i> becomes <strong> or <em> unless its own
// style turns the weight or slant back off: Google Docs wraps a whole copy in
// <b style="font-weight:normal">, and that wrapper must not bold the paste.
// Word also writes lists as MsoListParagraph/mso-list paragraphs carrying a
// literal bullet or number marker; consecutive list paragraphs become <ul> or
// <ol> lists with the generated marker stripped.

const RENAMES: readonly [string, string, string, (value: string) => boolean][] = [
  ["b", "strong", "font-weight", (value) => /^(normal|lighter|[1-4]\d{2})$/.test(value)],
  ["i", "em", "font-style", (value) => value === "normal"],
];

const MAX_WORD_LIST_LEVEL = 8;

type WordListInfo = { tag: "ul" | "ol"; level: number };

function wordListParagraph(element: Element): { level: number; numberedClass: boolean } | null {
  if (element.tagName !== "P") return null;
  const style = element.getAttribute("style") ?? "";
  const msoList = /\bmso-list\s*:\s*([^;]+)/i.exec(style);
  const className = element.getAttribute("class") ?? "";
  const isMsoListClass = /\bMsoList(?:Paragraph|Bullet|Number)/i.test(className);
  if (msoList) {
    if (/^\s*ignore\b/i.test(msoList[1])) return null;
    const levelMatch = /\blevel(\d+)\b/i.exec(msoList[1]);
    const level = levelMatch
      ? Math.min(Math.max(1, Number(levelMatch[1])), MAX_WORD_LIST_LEVEL)
      : 1;
    return { level, numberedClass: /\bMsoListNumber/i.test(className) };
  }
  if (!isMsoListClass) return null;
  return { level: 1, numberedClass: /\bMsoListNumber/i.test(className) };
}

function stripWordListMarker(paragraph: Element): string {
  const state = { ignoring: false, markerText: "" };
  const walk = (parent: Node) => {
    for (const child of Array.from(parent.childNodes)) {
      if (child.nodeType === 8) {
        const text = (child.nodeValue ?? "").trim();
        if (/^\[if\s+!supportLists\]$/i.test(text)) {
          state.ignoring = true;
          child.remove();
          continue;
        }
        if (state.ignoring && /^\[endif\]$/i.test(text)) {
          state.ignoring = false;
          child.remove();
          continue;
        }
      }
      if (state.ignoring) {
        state.markerText += child.textContent ?? "";
        child.remove();
        continue;
      }
      if (child.nodeType === 1) {
        const element = child as Element;
        if (/\bmso-list\s*:\s*ignore\b/i.test(element.getAttribute("style") ?? "")) {
          state.markerText += element.textContent ?? "";
          element.remove();
          continue;
        }
        const hadChildren = element.childNodes.length > 0;
        walk(element);
        if (hadChildren && !element.childNodes.length && element.tagName === "SPAN") {
          element.remove();
        }
      }
    }
  };
  walk(paragraph);
  return state.markerText.replace(/[\s\u00a0]+/g, " ").trim();
}

function wordListKind(markerText: string, numberedClass: boolean): "ul" | "ol" {
  if (/^\(?(\d+|[a-z]|[ivxlcdm]+)[.)]$/i.test(markerText)) return "ol";
  if (!markerText && numberedClass) return "ol";
  return "ul";
}

function normalizeWordLists(doc: Document): boolean {
  const paragraphs = [...doc.body.querySelectorAll("p")].filter((p) => wordListParagraph(p));
  if (!paragraphs.length) return false;
  const visited = new Set<Element>();
  let changed = false;

  for (const start of paragraphs) {
    if (visited.has(start) || !start.parentNode) continue;
    const parent = start.parentNode;
    const run: { element: Element; info: WordListInfo; skipped: Node[] }[] = [];

    let cursor: Node | null = start;
    let pendingSkipped: Node[] = [];
    while (cursor) {
      if (cursor.nodeType === 1) {
        const parsed = wordListParagraph(cursor as Element);
        if (!parsed) break;
        const element = cursor as Element;
        visited.add(element);
        const markerText = stripWordListMarker(element);
        run.push({
          element,
          info: { tag: wordListKind(markerText, parsed.numberedClass), level: parsed.level },
          skipped: pendingSkipped,
        });
        pendingSkipped = [];
      } else if (
        (cursor.nodeType === 3 && !(cursor.nodeValue ?? "").trim()) ||
        cursor.nodeType === 8
      ) {
        pendingSkipped.push(cursor);
      } else {
        break;
      }
      cursor = cursor.nextSibling;
    }

    if (!run.length) continue;
    changed = true;
    type Frame = {
      level: number;
      tag: "ul" | "ol";
      list: HTMLElement;
      lastItem: HTMLLIElement | null;
    };
    const rootList = doc.createElement(run[0].info.tag);
    parent.insertBefore(rootList, run[0].element);
    const stack: Frame[] = [
      { level: run[0].info.level, tag: run[0].info.tag, list: rootList, lastItem: null },
    ];

    for (const item of run) {
      for (const node of item.skipped) node.parentNode?.removeChild(node);
      const { tag, level } = item.info;
      while (stack.length > 1 && stack[stack.length - 1].level > level) stack.pop();
      let top = stack[stack.length - 1];
      if (level > top.level && top.lastItem) {
        const nested = doc.createElement(tag);
        top.lastItem.append(nested);
        top = { level, tag, list: nested, lastItem: null };
        stack.push(top);
      } else if (top.tag !== tag) {
        const nextList = doc.createElement(tag);
        if (stack.length === 1) {
          top.list.parentNode?.insertBefore(nextList, top.list.nextSibling);
          stack[0] = { level, tag, list: nextList, lastItem: null };
          top = stack[0];
        } else {
          const parentItem = stack[stack.length - 2].lastItem;
          parentItem?.append(nextList);
          top = { level, tag, list: nextList, lastItem: null };
          stack[stack.length - 1] = top;
        }
      }
      const li = doc.createElement("li");
      li.append(...item.element.childNodes);
      top.list.append(li);
      top.lastItem = li;
      item.element.remove();
    }
  }

  return changed;
}

export function normalizePastedHTML(html: string, parser: DOMParser = new DOMParser()): string {
  const hasBi = /<[bi][\s>]/i.test(html);
  const hasWordList = /mso-list|MsoList/i.test(html);
  if (!hasBi && !hasWordList) return html;
  const doc = parser.parseFromString(html, "text/html");
  let changed = false;
  if (hasBi) {
    for (const [from, to, property, off] of RENAMES) {
      const elements = doc.body.querySelectorAll(from) as NodeListOf<HTMLElement>;
      for (const element of elements) {
        if (off(element.style?.getPropertyValue(property).trim().toLowerCase() ?? "")) continue;
        const replacement = doc.createElement(to);
        for (const { name, value } of element.attributes) replacement.setAttribute(name, value);
        replacement.append(...element.childNodes);
        element.replaceWith(replacement);
        changed = true;
      }
    }
  }
  if (hasWordList && normalizeWordLists(doc)) changed = true;
  return changed ? doc.body.innerHTML : html;
}

/** The attribute an aside Pages copies carries. A pasted aside without it
 * came from outside Pages. */
export const PAGES_ASIDE_ATTR = "data-pages-aside";
// Elements that already stand as blocks once their aside is gone. Any
// other child (text, a span, an em) is inline.
const BLOCK_ELEMENTS = new Set(
  "ADDRESS ARTICLE ASIDE BLOCKQUOTE DETAILS DIV DL FIELDSET FIGURE FOOTER FORM H1 H2 H3 H4 H5 H6 HEADER HR LI MAIN NAV OL P PRE SECTION TABLE UL".split(
    " ",
  ),
);
/**
 * HTML from outside Pages pastes no aside: each one is replaced by its
 * content, so its paragraphs and lists land as ordinary blocks in place.
 * Each run of its text and inline children becomes a paragraph, so the
 * text keeps a block boundary from what's around it. Inner asides unwrap
 * first, so a nested one's text stays apart from its parent's.
 * Pages has no Markdown form for an aside, and whether it should hold one
 * is open (DIRECTION.md). An aside copied inside Pages keeps its attribute
 * and pastes back as an aside.
 */
export function unwrapPastedAsides(html: string, parser: DOMParser = new DOMParser()): string {
  if (!/<aside[\s>]/i.test(html)) return html;
  const doc = parser.parseFromString(html, "text/html");
  const outside = doc.body.querySelectorAll(`aside:not([${PAGES_ASIDE_ATTR}])`);
  if (!outside.length) return html;
  for (const aside of [...outside].reverse()) {
    const blocks: Node[] = [];

    let run: HTMLParagraphElement | null = null;
    for (const child of Array.from(aside.childNodes)) {
      if (child.nodeType === 1) {
        const element = child as Element;
        if (BLOCK_ELEMENTS.has(element.tagName)) {
          run = null;
          blocks.push(child);
          continue;
        }
      }
      if (!run) {
        if (child.nodeType === 3 && !(child.textContent ?? "").trim()) continue;
        run = doc.createElement("p");
        blocks.push(run);
      }
      run.append(child);
    }
    aside.replaceWith(...blocks);
  }
  return doc.body.innerHTML;
}

/**
 * A Page table cell holds one run of inline content. A cell from another
 * app can hold paragraphs and lists, and Wordgard reads those end to end
 * with nothing between them. Each block in such a cell becomes a line:
 * its inline content stays, with a <br> between one block's and the next's.
 * A block with no text and no image adds no line.
 * A cell holding a table is left alone, since its lines belong to the inner
 * table's cells. If cells ever hold block content, this goes.
 */
export function breakPastedCellBlocks(html: string, parser: DOMParser = new DOMParser()): string {
  if (!/<t[dh][\s>]/i.test(html)) return html;
  const doc = parser.parseFromString(html, "text/html");
  let changed = false;
  for (const cell of doc.body.querySelectorAll("td, th")) {
    if (cell.querySelector("table")) continue;
    if (![...cell.querySelectorAll("*")].some((element) => BLOCK_ELEMENTS.has(element.tagName)))
      continue;
    const lines: Node[][] = [];
    let line: Node[] | null = null;
    const visit = (parent: Node) => {
      for (const child of Array.from(parent.childNodes)) {
        if (child.nodeType === 1 && BLOCK_ELEMENTS.has((child as Element).tagName)) {
          line = null;
          visit(child);
          line = null;
          continue;
        }
        if (!line) {
          if (child.nodeType === 3 && !(child.textContent ?? "").trim()) continue;
          lines.push((line = []));
        }
        line.push(child);
      }
    };
    visit(cell);
    while (cell.firstChild) cell.firstChild.remove();
    // A block holding nothing to read (Docs writes spacing as an empty
    // paragraph around an empty span) is no line.
    const shown = lines.filter((nodes) =>
      nodes.some(
        (node) =>
          (node.textContent ?? "").trim() ||
          (node.nodeType === 1 &&
            ((node as Element).tagName === "IMG" || (node as Element).querySelector("img"))),
      ),
    );
    shown.forEach((nodes, index) => {
      if (index) cell.append(doc.createElement("br"));
      cell.append(...nodes);
    });
    changed = true;
  }
  // Wordgard now parses external tables as closed nodes. When Docs wraps
  // just one copied cell, unwrap it before parsing so its leading space and
  // marks survive insertion in the middle of a paragraph.
  // Keep distinct copies separate and leave empty cells in their grid.
  const copies = doc.body.querySelectorAll('[id^="docs-internal-guid-"]');
  const copy = copies.length === 1 ? copies[0] : null;
  const table = copy?.querySelector<HTMLTableElement>(
    ":scope > table:only-child, :scope > div:only-child > table:only-child",
  );
  if (
    table &&
    table.rows.length === 1 &&
    table.rows[0].cells.length === 1 &&
    table.rows[0].cells[0].hasChildNodes() &&
    copy?.textContent?.trim() === table.textContent.trim() &&
    !table.querySelector("caption, table") &&
    !doc.querySelector("[wg-content=true]")
  ) {
    const paragraph = doc.createElement("p");
    paragraph.append(...table.rows[0].cells[0].childNodes);
    table.replaceWith(paragraph);
    changed = true;
  }
  return changed ? doc.body.innerHTML : html;
}

// A CSS color as #rrggbb, or null for one that isn't an opaque hex or
// rgb() color.
function hexColor(value: string): string | null {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(value);
  if (hex) return hex[1].length === 6 ? `#${hex[1]}` : `#${[...hex[1]].map((c) => c + c).join("")}`;
  const rgb = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/.exec(value);
  if (!rgb) return null;
  const channels = rgb.slice(1).map(Number);
  if (channels.some((channel) => channel > 255)) return null;
  return `#${channels.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Google Docs writes a text highlight as a background-color on the span
 * around the text. Each such span's content becomes a custom-color
 * highlight, which Wordgard reads from <mark>. Only a Docs copy is read
 * this way: on a web page a span's background is page styling as often as
 * a highlight. White is the page, and reads as no highlight.
 */
export function highlightDocsBackgrounds(
  html: string,
  parser: DOMParser = new DOMParser(),
): string {
  if (!html.includes("docs-internal-guid") || !/background-color/i.test(html)) return html;
  const doc = parser.parseFromString(html, "text/html");
  let changed = false;
  for (const span of doc.body.querySelectorAll("span[style]") as NodeListOf<HTMLElement>) {
    const color = hexColor(span.style.getPropertyValue("background-color").trim().toLowerCase());
    if (!color || color === "#ffffff" || !span.firstChild) continue;
    const mark = doc.createElement("mark");
    mark.setAttribute("data-highlight", "custom");
    mark.setAttribute("style", `--pages-highlight-custom: ${color}`);
    mark.append(...span.childNodes);
    span.append(mark);
    changed = true;
  }
  return changed ? doc.body.innerHTML : html;
}

// The most positions one pasted cell may span, and the most empty cells one
// table may gain: spans are numbers a stranger wrote.
const MAX_SPAN = 100,
  MAX_ADDED_CELLS = 10_000;

/**
 * A Page table is a grid of single cells. A cell from another app can span
 * columns or rows, and read as written it shifts every cell after it into
 * the wrong column. Each spanning cell keeps its content in its first
 * position, and an empty cell fills each other position it covered, so the
 * rows stay aligned. If cells ever span, this goes.
 */
export function squarePastedTables(html: string, parser: DOMParser = new DOMParser()): string {
  if (!/(?:col|row)span\s*=/i.test(html)) return html;
  const doc = parser.parseFromString(html, "text/html");
  let changed = false;
  const span = (cell: Element, name: string) => {
    if (!cell.hasAttribute(name)) return 1;
    const value = Number.parseInt(cell.getAttribute(name) ?? "", 10);
    cell.removeAttribute(name);
    // A table wider or taller than this is not one a person pastes whole.
    if (!(value > 1)) return 1;
    changed = true;
    return Math.min(value, MAX_SPAN);
  };
  for (const table of doc.body.querySelectorAll("table")) {
    // A cell spans rows within its own row group only (thead, tbody, tfoot,
    // or the rows written straight in the table).
    const groups = new Map<Element | null, Element[]>();
    for (const row of table.querySelectorAll("tr")) {
      if (row.closest("table") !== table) continue;
      const rows = groups.get(row.parentElement);
      if (rows) rows.push(row);
      else groups.set(row.parentElement, [row]);
    }
    let added = 0;
    for (const rows of groups.values()) {
      // Columns a cell from an earlier row still covers, by row index.
      const covered: Map<number, string>[] = rows.map(() => new Map());
      rows.forEach((row, index) => {
        const cells = [...row.children].filter(
          (cell) => cell.tagName === "TD" || cell.tagName === "TH",
        );
        const empty = (tag: string, before: Node | null) => {
          if (added++ < MAX_ADDED_CELLS) row.insertBefore(doc.createElement(tag), before);
          changed = true;
        };
        let column = 0;
        for (const cell of cells) {
          for (let tag = covered[index].get(column); tag; tag = covered[index].get(++column))
            empty(tag, cell);
          const columns = span(cell, "colspan"),
            depth = span(cell, "rowspan"),
            tag = cell.tagName.toLowerCase();
          for (let extra = 1; extra < columns; extra++) empty(tag, cell.nextSibling);
          for (let below = 1; below < depth && index + below < rows.length; below++)
            for (let offset = 0; offset < columns; offset++)
              covered[index + below].set(column + offset, tag);
          column += columns;
        }
        // Past the row's own cells, every column still covered gets a cell,
        // and so does any gap before it.
        const last = Math.max(-1, ...covered[index].keys());
        for (; column <= last; column++) empty(covered[index].get(column) ?? "td", null);
      });
    }
  }
  return changed ? doc.body.innerHTML : html;
}

/**
 * Google Docs leaves a heading with nothing to read after a rule, or where
 * a styled line was emptied. Pasted, it is an empty entry in the Page's
 * outline, so it is dropped; one holding an image stays. This reads a Docs
 * copy only: an empty heading copied from a Page is a block its writer made.
 */
export function dropEmptyPastedHeadings(html: string, parser: DOMParser = new DOMParser()): string {
  if (!html.includes("docs-internal-guid") || !/<h[1-6][\s>]/i.test(html)) return html;
  const doc = parser.parseFromString(html, "text/html");
  let changed = false;
  for (const heading of doc.body.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
    if ((heading.textContent ?? "").trim() || heading.querySelector("img")) continue;
    heading.remove();
    changed = true;
  }
  return changed ? doc.body.innerHTML : html;
}
