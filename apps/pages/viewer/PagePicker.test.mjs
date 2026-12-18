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

test("Go to's footer offers New Page in the Project and in Your items", async (t) => {
  const { dialog } = await picker(t, {
    goTo: true,
    createProject: { project_id: "prj_a", title: "Search beta" },
    onCreateInProject: () => {},
  });
  assert.deepEqual(
    names(dialog.querySelector('.picker-footer [role="group"][aria-label="New Page"]')),
    ["New Page In Search beta", "New Page In Your items"],
  );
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
    ["Close Go to", "picker-search"],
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
  await act(() => titles.querySelector(".go-to-show-all").click());
  assert.deepEqual(names(titles), [
    "Rollout a",
    "Rollout b",
    "Rollout c",
    "Rollout d",
    "RolloutProject",
  ]);
  // Other text collapses the group again.
  await type(dialog, "rollout");
  assert.equal(names(titles).at(-1), "Show all 5 titles");
  // New Page takes the text as its title, and is the last row.
  const create = dialog.querySelector(".go-to-create button");
  assert.equal(create.textContent, "New Page “rollout”");
  assert.equal(dialog.querySelector(".picker-content").lastElementChild, create.parentElement);
  await act(() => create.click());
  assert.deepEqual(calls, ["create rollout"]);
  // Clearing the field brings the resting lists and the footer back.
  await type(dialog, "");
  assert.ok(dialog.querySelector(".picker-footer"));
  assert.ok(dialog.querySelector('nav[aria-label="Pages"]'));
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
});

test("the Pages switcher filters its list as before", async (t) => {
  const { dialog } = await picker(t, { pages: TITLED, onCreateNamed: () => {} });
  await type(dialog, "rollout");
  assert.deepEqual(sections(dialog), []);
  assert.equal(dialog.querySelectorAll('nav[aria-label="Pages"] a').length, 4);
  assert.equal(dialog.querySelector(".go-to-create"), null);
});
