import assert from "node:assert/strict";
import { after, test } from "node:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", {
  url: "https://pages.test/p/callout-page",
  pretendToBeVisual: true,
});
for (const name of [
  "window",
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "SVGElement",
  "Text",
  "Range",
  "Selection",
  "DocumentFragment",
  "ShadowRoot",
  "DOMParser",
  "MutationObserver",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "customElements",
  "Event",
  "CustomEvent",
  "KeyboardEvent",
  "InputEvent",
  "FocusEvent",
  "MouseEvent",
])
  globalThis[name] ??= dom.window[name];
const emptyRect = () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0 });
globalThis.DOMRect ??= class DOMRect {
  constructor(x = 0, y = 0, width = 0, height = 0) {
    this.x = x;
    this.y = y;
    this.width = width;
    this.height = height;
    this.left = x;
    this.top = y;
    this.right = x + width;
    this.bottom = y + height;
  }
};
dom.window.Element.prototype.getBoundingClientRect ??= emptyRect;
dom.window.Range.prototype.getBoundingClientRect ??= emptyRect;
dom.window.Range.prototype.getClientRects ??= () => [];
dom.window.HTMLElement.prototype.scrollIntoView ??= () => {};
after(() => dom.window.close());

const { Wordgard } = await import("wordgard/editor");
const { Slice, parse, serialize } = await import("wordgard/doc");
const { GardState, GardSelection } = await import("wordgard/state");
const { Command, insertText } = await import("wordgard/command");
const { history, undo } = await import("wordgard/history");
const { elements } = await import("../model/wordgard-doc.ts");
const { parseMarkdown } = await import("../model/markdown-import.ts");
const { exportMarkdown: treeMarkdown } = await import("../model/markdown-serializer.ts");
const { calloutAttrsOf } = await import("../model/callout-nodes.ts");
const { pageNodes } = await import("./wordgard-page-config.ts");
const { pastedCommentHTML, pastedPageHTML } = await import("./wordgard-model.ts");
const { markdownShortcuts } = await import("./wordgard-shortcuts.ts");
const { toggleCallout, updateCalloutTone, updateCalloutIcon, unwrapCallout } =
  await import("./wordgard-callouts.ts");

function mountEditor(markdown, { readOnly = false } = {}) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const editor = new Wordgard({
    parent: host,
    doc: parseMarkdown(markdown),
    config: [
      ...pageNodes(),
      ...elements.map((el) => GardState.schemaElement.of(el)),
      history(),
      GardState.readOnly.of(readOnly),
    ],
  });
  return {
    host,
    editor,
    cleanup() {
      host.remove();
    },
  };
}

test("Callout renders editable badge button and read-only badge span, honoring icon=none", () => {
  const editable = mountEditor('<Callout tone="warning">\nWatch burn.\n</Callout>');
  try {
    const el = editable.host.querySelector('[data-pages-callout="true"]');
    assert.ok(el);
    assert.equal(el.getAttribute("data-callout-tone"), "warning");
    const button = el.querySelector("button.pages-callout-badge-button");
    assert.ok(button, "editable callout renders interactive badge button");
    assert.ok(button.querySelector("svg"));
    assert.equal(el.querySelector('[data-callout-content="true"]').textContent, "Watch burn.");
  } finally {
    editable.cleanup();
  }

  const editableNoIcon = mountEditor('<Callout tone="info" icon="none">\nQuiet note.\n</Callout>');
  try {
    const el = editableNoIcon.host.querySelector('[data-pages-callout="true"]');
    assert.ok(el);
    assert.equal(el.querySelector(".pages-callout-badge"), null, "no gutter icon when icon=none");
    const trigger = el.querySelector("button.pages-callout-style-trigger");
    assert.ok(trigger, "editable icon=none callout renders quiet corner style trigger");
    trigger.click();
    assert.ok(document.body.querySelector(".pages-callout-menu"));
    document.body.querySelector('.pages-callout-menu [data-callout-tone="success"]').click();
    assert.equal(
      treeMarkdown(editableNoIcon.editor.state.doc),
      '<Callout tone="success" icon="none">\nQuiet note.\n</Callout>',
    );
  } finally {
    editableNoIcon.cleanup();
  }

  const readOnlyNoIcon = mountEditor('<Callout tone="info" icon="none">\nQuiet note.\n</Callout>', {
    readOnly: true,
  });
  try {
    const el = readOnlyNoIcon.host.querySelector('[data-pages-callout="true"]');
    assert.ok(el);
    assert.equal(el.getAttribute("data-callout-tone"), "info");
    assert.equal(el.getAttribute("data-callout-icon"), "none");
    assert.equal(el.querySelector(".pages-callout-badge"), null);
    assert.equal(el.querySelector(".pages-callout-style-trigger"), null);
    assert.equal(el.querySelector('[data-callout-content="true"]').textContent, "Quiet note.");
  } finally {
    readOnlyNoIcon.cleanup();
  }

  const readOnlyWithIcon = mountEditor('<Callout tone="success">\nShipped.\n</Callout>', {
    readOnly: true,
  });
  try {
    const badge = readOnlyWithIcon.host.querySelector("span.pages-callout-badge");
    assert.ok(badge);
    assert.equal(readOnlyWithIcon.host.querySelector("button.pages-callout-badge-button"), null);
    assert.ok(badge.querySelector("svg"));
  } finally {
    readOnlyWithIcon.cleanup();
  }
});

test("updateCalloutTone, updateCalloutIcon, unwrapCallout, and undo work cleanly", () => {
  const { editor, cleanup } = mountEditor("<Callout>\nEditable body.\n</Callout>");
  try {
    assert.equal(updateCalloutTone(editor, 0, "destructive"), true);
    assert.deepEqual(calloutAttrsOf(editor.state.doc.content[0]), { tone: "destructive" });

    assert.equal(updateCalloutIcon(editor, 0, "flame"), true);
    assert.deepEqual(calloutAttrsOf(editor.state.doc.content[0]), {
      tone: "destructive",
      icon: "flame",
    });

    assert.equal(updateCalloutIcon(editor, 0, "none"), true);
    assert.equal(
      treeMarkdown(editor.state.doc),
      '<Callout tone="destructive" icon="none">\nEditable body.\n</Callout>',
    );

    assert.equal(updateCalloutIcon(editor, 0, null), true);
    assert.equal(updateCalloutTone(editor, 0, "neutral"), true);
    assert.equal(treeMarkdown(editor.state.doc), "<Callout>\nEditable body.\n</Callout>");

    assert.equal(unwrapCallout(editor, 0), true);
    assert.equal(treeMarkdown(editor.state.doc), "Editable body.");

    // Undo restores the Callout container cleanly.
    Command.dispatch(editor, undo);
    assert.equal(treeMarkdown(editor.state.doc), "<Callout>\nEditable body.\n</Callout>");
  } finally {
    cleanup();
  }
});

test("badge picker menu switches tone, icon, and unwraps the callout", () => {
  const { host, editor, cleanup } = mountEditor('<Callout tone="info">\nPick me.\n</Callout>');
  try {
    const badge = host.querySelector("button.pages-callout-badge-button");
    assert.ok(badge);
    badge.click();

    const menu = document.body.querySelector(".pages-callout-menu");
    assert.ok(menu, "clicking badge opens floating menu on document.body");
    const warnOption = menu.querySelector(
      'button.pages-callout-tone-option[data-callout-tone="warning"]',
    );
    assert.ok(warnOption);
    warnOption.click();
    assert.equal(document.body.querySelector(".pages-callout-menu"), null);
    assert.equal(treeMarkdown(editor.state.doc), '<Callout tone="warning">\nPick me.\n</Callout>');

    // Re-open menu and choose Remove callout.
    const nextBadge = host.querySelector("button.pages-callout-badge-button");
    nextBadge.click();
    const unwrapBtn = document.body.querySelector("button.pages-callout-unwrap");
    assert.ok(unwrapBtn);
    unwrapBtn.click();
    assert.equal(treeMarkdown(editor.state.doc), "Pick me.");
  } finally {
    cleanup();
  }
});

test("toggleCallout wraps a paragraph and unwraps any toned Callout", () => {
  const { editor, cleanup } = mountEditor("Regular paragraph.");
  try {
    editor.dispatch({ selection: GardSelection.cursor(3) });
    assert.equal(Command.dispatch(editor, toggleCallout), true);
    assert.equal(treeMarkdown(editor.state.doc), "<Callout>\nRegular paragraph.\n</Callout>");
    assert.equal(updateCalloutTone(editor, 0, "warning"), true);
    assert.equal(Command.dispatch(editor, toggleCallout), true);
    assert.equal(treeMarkdown(editor.state.doc), "Regular paragraph.");
  } finally {
    cleanup();
  }
});

test("clipboard HTML preserves Callout on Page paste and flattens cleanly on Comment paste", () => {
  const { host, editor, cleanup } = mountEditor(
    '<Callout tone="warning" icon="flame">\nBurn rate is high.\n\n- Trim Q3 spend\n</Callout>',
  );
  try {
    const parser = new DOMParser();
    const rawHtml = host.querySelector('[data-pages-callout="true"]').outerHTML;

    // Page paste keeps Callout markup and parses back into a live Callout Plot with marks.
    const forPage = pastedPageHTML(rawHtml, "callout-page", parser);
    const parsedSlice = parse.slice(
      editor.state.schema,
      parser.parseFromString(forPage, "text/html").body,
      {},
    );
    const target = mountEditor("");
    try {
      target.editor.dispatch({
        changes: { from: 0, to: target.editor.state.doc.length, fit: parsedSlice },
      });
      assert.equal(
        treeMarkdown(target.editor.state.doc),
        '<Callout tone="warning" icon="flame">\nBurn rate is high.\n\n- Trim Q3 spend\n</Callout>',
      );
    } finally {
      target.cleanup();
    }

    // Plain web <div> never parses as a Callout.
    const plainSlice = parse.slice(
      editor.state.schema,
      parser.parseFromString("<div><p>Plain web div</p></div>", "text/html").body,
      {},
    );
    const plainTarget = mountEditor("");
    try {
      plainTarget.editor.dispatch({
        changes: { from: 0, to: plainTarget.editor.state.doc.length, fit: plainSlice },
      });
      assert.equal(treeMarkdown(plainTarget.editor.state.doc), "Plain web div");
    } finally {
      plainTarget.cleanup();
    }

    // Comment paste strips the badge button and unwraps the Callout into clean blocks.
    const forComment = pastedCommentHTML(rawHtml, parser);
    assert.equal(forComment.includes("data-pages-callout"), false);
    assert.equal(forComment.includes("pages-callout-badge"), false);
    assert.match(forComment, /Burn rate is high\./);
    assert.match(forComment, /Trim Q3 spend/);

    // Comment paste on an icon="none" Callout also strips the Style trigger button text.
    const noIcon = mountEditor('<Callout tone="info" icon="none">\nFlush text.\n</Callout>');
    try {
      const noIconHtml = noIcon.host.querySelector('[data-pages-callout="true"]').outerHTML;
      const stripped = pastedCommentHTML(noIconHtml, parser);
      assert.equal(stripped.includes("pages-callout-style-trigger"), false);
      assert.equal(stripped.includes("Style"), false);
      assert.match(stripped, /Flush text\./);
    } finally {
      noIcon.cleanup();
    }
  } finally {
    cleanup();
  }
});

test("calloutInputRule wraps !> and !>warn prefixes into native Callouts", () => {
  for (const [typed, expected] of [
    ["!> ", "<Callout>\n</Callout>"],
    ["!>info ", '<Callout tone="info">\n</Callout>'],
    ["!>warn ", '<Callout tone="warning">\n</Callout>'],
    ["!>error ", '<Callout tone="destructive">\n</Callout>'],
    ["!>success ", '<Callout tone="success">\n</Callout>'],
    ["!>accent ", '<Callout tone="accent">\n</Callout>'],
  ]) {
    const { editor, cleanup } = mountEditor("");
    try {
      editor.dispatch({ selection: GardSelection.cursor(1) });
      for (const ch of typed) {
        Command.dispatch(editor, insertText, {
          from: editor.state.selection.from,
          to: editor.state.selection.to,
          insert: ch,
          userEvent: "input.type",
        });
      }
      assert.equal(treeMarkdown(editor.state.doc), expected);
    } finally {
      cleanup();
    }
  }
});

test("Wordgard serialize.slice round-trips full Callout and partial inner selections", () => {
  const { editor, cleanup } = mountEditor(
    '<Callout tone="warning" icon="flame">\nBurn rate is high.\n\nKeep watching.\n</Callout>',
  );
  try {
    const parser = new DOMParser();
    const wrap = (frag) => {
      const div = document.createElement("div");
      div.appendChild(frag);
      return div.innerHTML;
    };

    // Full Callout slice copied via serialize.slice restores Callout + marks on paste.
    const fullSlice = new Slice(
      editor.state.doc.slice(0, editor.state.doc.length),
      editor.state.doc.contextAt(0),
    );
    const fullHtml = wrap(serialize.slice(fullSlice, { openAttr: true }).toDOM(document));
    const parsedFull = parse.slice(
      editor.state.schema,
      parser.parseFromString(pastedPageHTML(fullHtml, "callout-page", parser), "text/html").body,
      {},
    );
    const fullTarget = mountEditor("");
    try {
      fullTarget.editor.dispatch({
        changes: { from: 0, to: fullTarget.editor.state.doc.length, fit: parsedFull },
      });
      assert.equal(
        treeMarkdown(fullTarget.editor.state.doc),
        '<Callout tone="warning" icon="flame">\nBurn rate is high.\n\nKeep watching.\n</Callout>',
      );
    } finally {
      fullTarget.cleanup();
    }

    // Partial inner selection ("Burn rate") copies cleanly as plain inline text.
    const partialSlice = new Slice(editor.state.doc.slice(2, 11), editor.state.doc.contextAt(2));
    const partialHtml = wrap(serialize.slice(partialSlice, { openAttr: true }).toDOM(document));
    assert.match(partialHtml, /Burn rate/);
    assert.equal(partialHtml.includes("data-pages-callout"), false);
  } finally {
    cleanup();
  }
});

test("style menu supports Arrow/Home/End/Tab keyboard navigation and closes on editor unmount", async () => {
  const { host, cleanup } = mountEditor('<Callout tone="info">\nKeyboard test.\n</Callout>');
  try {
    const badge = host.querySelector("button.pages-callout-badge-button");
    badge.click();
    const menu = document.body.querySelector(".pages-callout-menu");
    assert.ok(menu);
    const items = [...menu.querySelectorAll("button")];
    assert.equal(document.activeElement, items[0]);

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    assert.equal(document.activeElement, items[1]);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    assert.equal(document.activeElement, items[items.length - 1]);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    assert.equal(document.activeElement, items[0]);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    assert.equal(document.body.querySelector(".pages-callout-menu"), null);

    // Reopen and remove host from DOM -> MutationObserver tears down the floating menu.
    badge.click();
    assert.ok(document.body.querySelector(".pages-callout-menu"));
    host.remove();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(document.body.querySelector(".pages-callout-menu"), null);
  } finally {
    cleanup();
  }
});

test("comment markdownShortcuts({ callouts: false }) ignores !> after a line break", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const editor = new Wordgard({
    parent: host,
    doc: parseMarkdown("First line  \n"),
    config: [
      ...markdownShortcuts({ callouts: false }),
      ...elements.map((el) => GardState.schemaElement.of(el)),
    ],
  });
  try {
    const end = editor.state.doc.length - 1;
    editor.dispatch({ selection: GardSelection.cursor(end) });
    for (const ch of "!> ") {
      Command.dispatch(editor, insertText, {
        from: editor.state.selection.from,
        to: editor.state.selection.to,
        insert: ch,
        userEvent: "input.type",
      });
    }
    assert.equal(treeMarkdown(editor.state.doc).includes("<Callout"), false);
  } finally {
    host.remove();
  }
});
