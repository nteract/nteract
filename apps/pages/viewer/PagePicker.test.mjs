import assert from "node:assert/strict";
import { after, test } from "node:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", {
  url: "http://localhost/p/page-a",
  pretendToBeVisual: true,
});
const proto = dom.window.HTMLDialogElement.prototype;
proto.showModal ??= function () {
  this.setAttribute("open", "");
};
proto.close ??= function () {
  this.removeAttribute("open");
};
const saved = new Map();
for (const [key, value] of Object.entries({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  location: dom.window.location,
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
after(() => {
  dom.window.close();
  for (const [key, descriptor] of saved)
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
});
const { PagePicker } = await import("./PagePicker.tsx");
const chunk = await import("./body-search-chunk.ts");
const { VirtualTimeScheduler } = await import("rxjs");
const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");

const PAGE = "32a5706d-9a23-40b3-846e-c63798eac825";

async function picker(t, props) {
  const header = document.body.appendChild(document.createElement("header"));
  header.className = "app-header";
  const field = header.appendChild(document.createElement("button"));
  field.className = "document-switcher";
  field.getBoundingClientRect = () => ({ left: 440, top: 14, width: 400, height: 36 });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const calls = [];
  const rerender = (changes = {}) =>
    act(() =>
      root.render(
        createElement(PagePicker, {
          open: true,
          pages: [{ page_id: PAGE, title: "Design Doc" }],
          currentId: PAGE,
          onClose: () => calls.push("close"),
          onOpen: () => {},
          onCreate: () => calls.push("create"),
          onTrash: () => calls.push("trash"),
          onOpenIndex: (kind) => calls.push(kind),
          ...props,
          ...changes,
        }),
      ),
    );
  await rerender();
  t.after(async () => {
    await act(() => root.unmount());
    container.remove();
    header.remove();
  });
  return { dialog: container.querySelector("dialog"), calls, rerender };
}
const names = (root) =>
  [...root.querySelectorAll("a, button")].map(
    (element) => element.getAttribute("aria-label") ?? element.textContent.trim(),
  );

test("Go to on a wide window covers the header's field and ends in a footer", async (t) => {
  const { dialog, calls } = await picker(t, { goTo: true });
  assert.equal(dialog.className, "page-picker page-picker-go-to");
  assert.deepEqual(
    ["left", "top", "width", "height"].map((side) =>
      dialog.style.getPropertyValue(`--go-to-field-${side}`),
    ),
    ["440px", "14px", "400px", "36px"],
  );
  assert.equal(dialog.querySelector("input").placeholder, "Go to or search");
  const footer = dialog.querySelector(".picker-footer");
  assert.deepEqual(names(footer), ["New Page", "All Pages", "All Projects", "Trash"]);
  assert.equal(dialog.querySelector(".picker-content").lastElementChild, footer);
  await act(() => footer.querySelector(".picker-trash").click());
  assert.deepEqual(calls, ["close", "trash"]);
});

test("New Page is one button; in a Project it asks where the Page lands", async (t) => {
  const { dialog, calls, rerender } = await picker(t, {
    goTo: true,
    createProject: { project_id: "prj_a", title: "Search beta" },
    onCreateInProject: (id) => calls.push(`create in ${id}`),
  });
  const footer = dialog.querySelector(".picker-footer");
  assert.deepEqual(names(footer), ["New Page", "All Pages", "All Projects", "Trash"]);
  const button = footer.querySelector(".picker-create");
  assert.equal(button.getAttribute("aria-expanded"), "false");
  await act(() => button.click());
  assert.deepEqual(calls, [], "nothing is created until a place is chosen");
  const places = footer.querySelector('[role="group"][aria-label="New Page in"]');
  assert.deepEqual(names(places), ["New Page in Search beta", "New Page without a project"]);
  // The places say where, once: "New Page in", then each place.
  assert.equal(places.textContent, "New Page inSearch betaWithout a project");
  assert.ok(document.activeElement === places.querySelector("button"), "focus follows");
  await act(() => places.querySelectorAll("button")[0].click());
  await act(() => places.querySelectorAll("button")[1].click());
  assert.deepEqual(calls, ["create in prj_a", "create"]);
  // Opened again, it is one button again.
  await rerender({ open: false });
  await rerender({ open: true });
  assert.deepEqual(names(dialog.querySelector(".picker-footer")).slice(0, 1), ["New Page"]);
});

test("without a Project, New Page creates at once", async (t) => {
  const { dialog, calls } = await picker(t, { goTo: true });
  const button = dialog.querySelector(".picker-footer .picker-create");
  assert.equal(button.hasAttribute("aria-expanded"), false);
  await act(() => button.click());
  assert.deepEqual(calls, ["create"]);
});

test("the Pages switcher keeps New Page over the list, with no footer", async (t) => {
  const { dialog } = await picker(t, {});
  assert.equal(dialog.querySelector(".picker-footer"), null);
  assert.equal(dialog.style.getPropertyValue("--go-to-field-left"), "");
  assert.equal(dialog.querySelector(".picker-heading h2").textContent, "Pages");
  const create = dialog.querySelector(".picker-create");
  const list = dialog.querySelector(".picker-list");
  assert.ok(create.compareDocumentPosition(list) & 4, "New Page precedes the list");
});

test("the phone's sheet starts with its field and ends in the footer", async (t) => {
  const { dialog, calls } = await picker(t, { goTo: true, phone: true });
  assert.equal(dialog.className, "page-picker page-picker-sheet");
  assert.equal(dialog.style.getPropertyValue("--go-to-field-left"), "");
  // The title names the dialog and takes no row.
  const title = dialog.querySelector("#page-picker-title");
  assert.equal(title.textContent, "Go to");
  assert.equal(title.className, "sr-only");
  assert.equal(dialog.querySelector(".picker-heading"), null);
  const row = dialog.querySelector(".picker-field-row");
  assert.equal(title.nextElementSibling, row);
  assert.deepEqual(
    [...row.children].map((element) => element.getAttribute("aria-label") ?? element.className),
    // In the order they show, so Tab goes from the field to the button.
    ["picker-search", "Close Go to"],
  );
  const footer = dialog.querySelector(".picker-footer");
  assert.deepEqual(names(footer), ["New Page", "All Pages", "All Projects", "Trash"]);
  assert.equal(dialog.querySelector(".picker-content").lastElementChild, footer);
  await act(() => row.querySelector("button").click());
  assert.deepEqual(calls, ["close"]);
});

test("More swaps the sheet for the page actions, and Back returns", async (t) => {
  const more = {
    title: "Design Doc",
    render: () => createElement("div", { className: "go-to-more" }, "actions"),
  };
  const children = (_query, showMore) =>
    createElement("button", { className: "go-to-more-button", onClick: showMore }, "More");
  const { dialog, rerender } = await picker(t, { goTo: true, phone: true, more, children });
  assert.equal(dialog.querySelector(".go-to-more"), null);
  await act(() => dialog.querySelector(".go-to-more-button").click());
  // The page actions replace the field, the lists and the footer.
  assert.equal(dialog.querySelector(".go-to-more").textContent, "actions");
  for (const gone of [".picker-field-row", ".picker-list", ".picker-footer"])
    assert.equal(dialog.querySelector(gone), null, gone);
  const heading = dialog.querySelector(".picker-more-heading");
  assert.deepEqual(names(heading), ["Back to Go to", "Close Go to"]);
  assert.equal(heading.querySelector("h3").textContent, "Design Doc");
  const back = heading.querySelector(".picker-more-back");
  assert.equal(document.activeElement, back, "focus moves to Back");
  await act(() => back.click());
  assert.equal(dialog.querySelector(".go-to-more"), null);
  assert.equal(
    document.activeElement,
    dialog.querySelector(".go-to-more-button"),
    "focus returns to More",
  );
  // Closed on the page actions, the sheet opens on its list again.
  await act(() => dialog.querySelector(".go-to-more-button").click());
  await rerender({ open: false });
  await rerender({ open: true });
  assert.equal(dialog.querySelector(".go-to-more"), null);
  assert.ok(dialog.querySelector(".picker-field-row"));
});

test("Escape on the page actions leaves the sheet on its list for the next open", async (t) => {
  const more = {
    title: "Design Doc",
    render: () => createElement("div", { className: "go-to-more" }, "actions"),
  };
  const children = (_query, showMore) =>
    createElement("button", { className: "go-to-more-button", onClick: showMore }, "More");
  const { dialog, rerender, calls } = await picker(t, { goTo: true, phone: true, more, children });
  await act(() => dialog.querySelector(".go-to-more-button").click());
  assert.ok(dialog.querySelector(".go-to-more"));
  // The browser closes the dialog itself, then tells the page.
  await act(() => {
    dialog.removeAttribute("open");
    dialog.dispatchEvent(new window.Event("close"));
  });
  assert.deepEqual(calls, ["close"]);
  // The list is back before the sheet opens again, so the open sheet never
  // draws the page actions and focus has a control to land on.
  assert.equal(dialog.querySelector(".go-to-more"), null);
  await rerender({ open: false });
  await rerender({ open: true });
  assert.equal(dialog.querySelector(".go-to-more"), null);
  assert.ok(dialog.querySelector(".picker-field-row"));
  // The close button is the control the opening dialog focuses.
  assert.equal(dialog.querySelector(".picker-close").hasAttribute("autofocus"), true);
});

test("a wide window has no More view", async (t) => {
  const more = { title: "Design Doc", render: () => createElement("div", { className: "x" }) };
  const children = (_query, showMore) =>
    createElement("button", { className: "go-to-more-button", onClick: showMore }, "More");
  const { dialog } = await picker(t, { goTo: true, more, children });
  await act(() => dialog.querySelector(".go-to-more-button").click());
  assert.equal(dialog.querySelector(".x"), null);
  assert.ok(dialog.querySelector(".picker-search"));
});

async function type(dialog, text) {
  const input = dialog.querySelector("input");
  const { set } = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value");
  await act(() => {
    set.call(input, text);
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
}
const OTHER = "6f1c6c2e-4d59-4f0b-9a55-0c1d4c7c2a11";
const TITLED = [
  { page_id: PAGE, title: "Design Doc" },
  ...["a", "b", "c", "d"].map((letter, index) => ({
    page_id: `6f1c6c2e-4d59-4f0b-9a55-0c1d4c7c2a2${index}`,
    title: `Rollout ${letter}`,
  })),
];
const sections = (root) =>
  [...root.querySelectorAll(".picker-content h3")].map((heading) => heading.textContent);

test("typing in Go to lists titles in a group of three with Show all, then New Page", async (t) => {
  const { dialog, calls } = await picker(t, {
    goTo: true,
    pages: TITLED,
    projects: [{ project_id: "prj_f4f2c02f-31bc-46f3-876c-1f67991e9f51", title: "Rollout" }],
    onOpenProject: (id) => calls.push(id),
    onCreateNamed: (title) => calls.push(`create ${title}`),
    children: (query, _more, matches) =>
      createElement("p", { className: "this-page" }, `${query} ${matches.limit}`),
  });
  assert.ok(dialog.querySelector(".picker-footer"), "the footer shows while the field is empty");
  await type(dialog, " rollout ");
  // The resting lists and the footer give way to the groups.
  assert.equal(dialog.querySelector(".picker-footer"), null);
  assert.equal(dialog.querySelector('nav[aria-label="Pages"]'), null);
  assert.equal(dialog.querySelector('nav[aria-label="Projects"]'), null);
  assert.deepEqual(sections(dialog), ["Titles 5"]);
  const titles = dialog.querySelector('nav[aria-label="Titles"]');
  assert.deepEqual(names(titles), ["Rollout a", "Rollout b", "Rollout c", "Show all 5 titles"]);
  assert.equal(dialog.querySelector(".this-page").textContent, " rollout  3");
  const showAllTitles = titles.querySelector(".go-to-show-all");
  showAllTitles.focus();
  await act(() => showAllTitles.click());
  assert.deepEqual(names(titles), [
    "Rollout a",
    "Rollout b",
    "Rollout c",
    "Rollout d",
    "RolloutProject",
  ]);
  // Show all is gone; focus is on the first row it revealed.
  assert.equal(document.activeElement.textContent, "Rollout d");
  // Other text collapses the group again.
  await type(dialog, "rollout");
  assert.equal(names(titles).at(-1), "Show all 5 titles");
  // New Page takes the text as its title, and is the last row.
  const create = dialog.querySelector(".go-to-create button");
  // It says where the Page lands.
  assert.equal(create.textContent, "New Page “rollout”Without a project");
  assert.equal(dialog.querySelector(".picker-content").lastElementChild, create.parentElement);
  await act(() => create.click());
  assert.deepEqual(calls, ["create rollout"]);
  // Clearing the field brings the resting lists and the footer back.
  await type(dialog, "");
  assert.ok(dialog.querySelector(".picker-footer"));
  assert.ok(dialog.querySelector('nav[aria-label="Pages"]'));
});

test("groups expanded before Go to closed start collapsed when it opens again", async (t) => {
  const { dialog, rerender } = await picker(t, { goTo: true, pages: TITLED });
  await type(dialog, "rollout");
  const titles = () => dialog.querySelector('nav[aria-label="Titles"]');
  await act(() => titles().querySelector(".go-to-show-all").click());
  assert.equal(titles().querySelector(".go-to-show-all"), null);
  await rerender({ open: false });
  await rerender({ open: true });
  assert.equal(dialog.querySelector("input").value, "");
  // The same text again: the open cleared the field without a typed event.
  await type(dialog, "rollout");
  assert.equal(names(titles()).at(-1), "Show all 4 titles");
});

test("the open Page's matches expand through Show all", async (t) => {
  const { dialog } = await picker(t, {
    goTo: true,
    children: (_query, _more, matches) =>
      createElement("button", { className: "this-page", onClick: matches.expand }, matches.limit),
  });
  await type(dialog, "plan");
  const page = () => dialog.querySelector(".this-page");
  assert.equal(page().textContent, "3");
  await act(() => page().click());
  assert.equal(page().textContent, "", "no limit once expanded");
});

test("text in other Pages lists what search_pages finds, without the open Page", async (t) => {
  const scheduler = new VirtualTimeScheduler();
  const asked = [];
  const hit = (page_id, title) => ({
    page_id,
    title,
    source: "owned",
    sections: [
      { anchor: "plan", heading: "Plan", snippet: { text: "the rollout plan", marks: [[4, 11]] } },
    ],
  });
  const { dialog, calls } = await picker(t, {
    goTo: true,
    onOpen: (id, options) => calls.push([id, options]),
    search: {
      call: async (operation, args) => {
        asked.push([operation, args.query]);
        return { principal: "p", results: [hit(PAGE, "Design Doc"), hit(OTHER, "Launch notes")] };
      },
      principal: "p",
      memory: new Map(),
      load: () => chunk,
      scheduler,
    },
  });
  await type(dialog, "rollout");
  assert.deepEqual(asked, [], "nothing is asked until the field rests");
  assert.equal(dialog.querySelector(".picker-list.go-to-group[aria-busy]"), null);
  await act(async () => {
    scheduler.flush();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.deepEqual(asked, [["search_pages", "rollout"]]);
  const text = dialog.querySelector('nav[aria-label="Text in other Pages"]');
  assert.equal(text.querySelector("h3").textContent, "Text in other Pages 1");
  const [row] = text.querySelectorAll("a");
  assert.equal(row.querySelector(".go-to-match-heading").textContent, "Launch notes");
  assert.equal(row.querySelector("mark").textContent, "rollout");
  assert.equal(row.getAttribute("href"), `/p/${OTHER}/Launch-notes#plan`);
  await act(() => row.click());
  assert.deepEqual(calls, ["close", [OTHER, { slug: "Launch-notes", anchor: "plan" }]]);
  // Other text marks these results as old at once, before the search asks.
  assert.equal(text.getAttribute("aria-busy"), "false");
  await type(dialog, "rollouts");
  assert.equal(text.getAttribute("aria-busy"), "true");
  assert.equal(asked.length, 1);
  // The old rows take no click: the field no longer says what they answer.
  assert.equal(text.hasAttribute("inert"), true);
  const before = calls.length;
  const stale = new window.MouseEvent("click", { bubbles: true, cancelable: true });
  await act(() => text.querySelector("a").dispatchEvent(stale));
  assert.equal(calls.length, before);
  assert.equal(stale.defaultPrevented, true, "the link is not followed either");
  // The same text with a space after it is the same search.
  await type(dialog, "rollout ");
  assert.equal(text.getAttribute("aria-busy"), "false");
  assert.equal(text.hasAttribute("inert"), false);
});

test("the Pages switcher filters its list as before", async (t) => {
  const { dialog } = await picker(t, { pages: TITLED, onCreateNamed: () => {} });
  await type(dialog, "rollout");
  assert.deepEqual(sections(dialog), []);
  assert.equal(dialog.querySelectorAll('nav[aria-label="Pages"] a').length, 4);
  assert.equal(dialog.querySelector(".go-to-create"), null);
});

test("a press outside the panel closes Go to; a drag out of the field does not", async (t) => {
  const { dialog, calls } = await picker(t, { goTo: true });
  const press = (target) =>
    act(() => target.dispatchEvent(new window.Event("pointerdown", { bubbles: true })));
  const click = (target) =>
    act(() => target.dispatchEvent(new window.MouseEvent("click", { bubbles: true })));
  // The press began in the field and ended outside: the click lands on the
  // dialog, their nearest common ancestor.
  await press(dialog.querySelector(".picker-search input"));
  await click(dialog);
  assert.deepEqual(calls, []);
  await press(dialog);
  await click(dialog);
  assert.deepEqual(calls, ["close"]);
  // A click with no press, as a screen reader sends, still closes.
  await click(dialog);
  assert.deepEqual(calls, ["close", "close"]);
  // A click inside the panel never does.
  await press(dialog.querySelector(".picker-content"));
  await click(dialog.querySelector(".picker-content"));
  assert.deepEqual(calls, ["close", "close"]);
});

test("Go to's field follows the header's field when the header changes size", async (t) => {
  const observers = [];
  globalThis.ResizeObserver = class {
    constructor(callback) {
      this.callback = callback;
      this.targets = [];
      observers.push(this);
    }
    observe(target) {
      this.targets.push(target);
    }
    disconnect() {
      this.targets = [];
    }
  };
  t.after(() => delete globalThis.ResizeObserver);
  const { dialog } = await picker(t, { goTo: true });
  const field = document.querySelector(".app-header .document-switcher");
  assert.equal(dialog.style.getPropertyValue("--go-to-field-left"), "440px");
  assert.ok(observers[0].targets.includes(field));
  field.getBoundingClientRect = () => ({ left: 300, top: 14, width: 360, height: 36 });
  await act(() => observers[0].callback());
  assert.equal(dialog.style.getPropertyValue("--go-to-field-left"), "300px");
  assert.equal(dialog.style.getPropertyValue("--go-to-field-width"), "360px");
});
