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
const { goToFacts } = await import("./go-to-facts.ts");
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
          onHome: () => calls.push("home"),
          facts: goToFacts(changes.projects ?? props.projects),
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
  assert.deepEqual(names(footer), ["New Page", "Home", "Trash"]);
  assert.equal(dialog.querySelector(".picker-content").lastElementChild, footer);
  const home = footer.querySelector(".picker-index a");
  assert.equal(home.getAttribute("href"), "/");
  await act(() => footer.querySelector(".picker-trash").click());
  assert.deepEqual(calls, ["close", "trash"]);
  await act(() =>
    home.dispatchEvent(
      new home.ownerDocument.defaultView.MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        button: 0,
      }),
    ),
  );
  assert.deepEqual(calls, ["close", "trash", "close", "home"]);
});

test("New Page is one button; in a Project it asks where the Page lands", async (t) => {
  const { dialog, calls, rerender } = await picker(t, {
    goTo: true,
    createProject: { project_id: "prj_a", title: "Search beta" },
    onCreateInProject: (id) => calls.push(`create in ${id}`),
  });
  const footer = dialog.querySelector(".picker-footer");
  assert.deepEqual(names(footer), ["New Page", "Home", "Trash"]);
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

test("the Pages switcher has no Recent group while its Pages load", async (t) => {
  const { dialog } = await picker(t, { pages: [], loading: true, waiting: true });
  assert.equal(dialog.querySelector('[data-go-to-group="recent"]'), null);
  assert.equal(dialog.querySelector(".go-to-resting"), null);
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
  assert.deepEqual(names(footer), ["New Page", "Home", "Trash"]);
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
  assert.ok(dialog.querySelector(".go-to-rows").lastElementChild === create.parentElement);
  await act(() => create.click());
  assert.deepEqual(calls, ["create rollout"]);
  // Clearing the field brings the resting lists and the footer back.
  await type(dialog, "");
  assert.ok(dialog.querySelector(".picker-footer"));
  assert.ok(dialog.querySelector('nav[aria-label="Recent"]'));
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

/** A key in the field. Answers whether the field kept the key for itself. */
const key = async (dialog, name, init = {}) => {
  const event = new window.KeyboardEvent("keydown", {
    key: name,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  await act(() => dialog.querySelector("input").dispatchEvent(event));
  return !event.defaultPrevented;
};
const activeRow = (dialog) => {
  const input = dialog.querySelector("input");
  const id = input.getAttribute("aria-activedescendant");
  const selected = [...dialog.querySelectorAll('[role="option"][aria-selected="true"]')];
  assert.ok(selected.length <= 1, "one row at most is the active one");
  assert.equal(selected[0]?.id ?? null, id, "the field names the row that is marked");
  return selected[0] ? rowName(selected[0]) : null;
};
/** A row's name, without the short fact at its end. */
const rowName = (row) => {
  const name = row.cloneNode(true);
  name.querySelector(".menu-detail")?.remove();
  return name.textContent;
};
/** Go to's Project group over `pages`, all of them in the Project. */
const PROJECT = "prj_f4f2c02f-31bc-46f3-876c-1f67991e9f51";
const inProject = (pages, extra = {}) => ({
  project_id: PROJECT,
  title: "Search beta",
  pages: pages && pages.map((page) => ({ ...page, project_id: PROJECT })),
  ...extra,
});

test("Go to's field is a combobox over one list of rows", async (t) => {
  const { dialog } = await picker(t, {
    goTo: true,
    pages: TITLED,
    projectGroup: inProject(TITLED.slice(0, 2)),
    onOpenProject: () => {},
  });
  const input = dialog.querySelector("input");
  assert.equal(input.getAttribute("role"), "combobox");
  assert.equal(input.getAttribute("aria-expanded"), "true");
  assert.equal(input.getAttribute("aria-autocomplete"), "list");
  const list = dialog.querySelector('[role="listbox"]');
  assert.equal(input.getAttribute("aria-controls"), list.id);
  // Every row is in a labelled group, Open Project included; the footer's
  // controls are not rows.
  assert.deepEqual(
    [...list.querySelectorAll('[role="group"]')].map((group) => group.getAttribute("aria-label")),
    ["In Search beta", "Recent"],
  );
  assert.equal(list.querySelectorAll('[role="option"]').length, 6);
  assert.equal(dialog.querySelector('.picker-footer [role="option"]'), null);
  const ids = [...list.querySelectorAll('[role="option"]')].map((row) => row.id);
  assert.equal(new Set(ids).size, ids.length, "each row has its own id");
  assert.equal(activeRow(dialog), null);
});

test("the Pages switcher has no rows for the keys", async (t) => {
  const { dialog } = await picker(t, { pages: TITLED });
  assert.equal(dialog.querySelector("input").getAttribute("role"), null);
  assert.equal(dialog.querySelector('[role="listbox"], [role="option"]'), null);
  await key(dialog, "ArrowDown");
  assert.equal(dialog.querySelector('[aria-selected="true"]'), null);
});

test("the arrow keys move through every group, and Enter opens the active row", async (t) => {
  const { dialog, calls } = await picker(t, {
    goTo: true,
    pages: TITLED,
    projectGroup: inProject(TITLED.slice(0, 2)),
    onOpen: (id) => calls.push(`open ${id}`),
    onOpenProject: (id) => calls.push(`project ${id}`),
  });
  const input = dialog.querySelector("input");
  input.focus();
  // Resting: Enter with no active row opens nothing.
  await key(dialog, "Enter");
  assert.deepEqual(calls, []);
  await key(dialog, "ArrowDown");
  assert.equal(activeRow(dialog), "Open Project");
  await key(dialog, "ArrowDown");
  assert.equal(activeRow(dialog), "Design Doc");
  await key(dialog, "ArrowUp");
  assert.equal(activeRow(dialog), "Open Project");
  await key(dialog, "ArrowUp");
  assert.equal(activeRow(dialog), "Open Project", "the first row holds");
  await key(dialog, "Enter");
  assert.deepEqual(calls, ["close", `project ${PROJECT}`]);
  calls.length = 0;
  // Across the groups, to the last Recent Page.
  await key(dialog, "PageDown");
  assert.equal(activeRow(dialog), "Rollout d");
  await key(dialog, "ArrowDown");
  assert.equal(activeRow(dialog), "Rollout d", "the last row holds");
  assert.ok(document.activeElement === input, "focus stays in the field");
  await key(dialog, "Enter");
  assert.deepEqual(calls, ["close", `open ${TITLED[4].page_id}`]);
  // Typing starts over: no row is active.
  await type(dialog, "d");
  assert.equal(activeRow(dialog), null);
});

test("with text in the field, Enter opens the first result, and Show all keeps the keys going", async (t) => {
  const { dialog, calls } = await picker(t, {
    goTo: true,
    pages: TITLED,
    onOpen: (id) => calls.push(`open ${id}`),
    onCreateNamed: (title) => calls.push(`create ${title}`),
  });
  const input = dialog.querySelector("input");
  input.focus();
  await type(dialog, "rollout");
  assert.equal(activeRow(dialog), null);
  await key(dialog, "Enter");
  assert.deepEqual(calls, ["close", `open ${TITLED[1].page_id}`]);
  // Down to Show all, the fourth row; Enter expands the group.
  for (let step = 0; step < 4; step++) await key(dialog, "ArrowDown");
  assert.equal(activeRow(dialog), "Show all 4 titles");
  await key(dialog, "Enter");
  // The row it revealed is the active one, and focus is still in the field.
  assert.equal(activeRow(dialog), "Rollout d");
  assert.ok(document.activeElement === input);
  // New Page is the last row.
  await key(dialog, "ArrowDown");
  assert.equal(activeRow(dialog), "New Page “rollout”");
  await key(dialog, "Enter");
  assert.deepEqual(calls.at(-1), "create rollout");
});

test("text results that answer older text are not rows for the keys", async (t) => {
  const scheduler = new VirtualTimeScheduler();
  const hit = (page_id, title) => ({
    page_id,
    title,
    source: "owned",
    sections: [
      { anchor: "plan", heading: "Plan", snippet: { text: "the kelp plan", marks: [[4, 8]] } },
    ],
  });
  const { dialog, calls } = await picker(t, {
    goTo: true,
    pages: [],
    onOpen: (id) => calls.push(`open ${id}`),
    search: {
      call: async () => ({ principal: "p", results: [hit(OTHER, "Kelp canopy map")] }),
      principal: "p",
      memory: new Map(),
      load: () => chunk,
      scheduler,
    },
  });
  dialog.querySelector("input").focus();
  await type(dialog, "kelp");
  await act(async () => {
    scheduler.flush();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await key(dialog, "ArrowDown");
  assert.match(activeRow(dialog), /^Kelp canopy map/);
  // The field moves on; the old row is still drawn, and Enter does not open it.
  await type(dialog, "gull");
  assert.ok(dialog.querySelector('nav[aria-label="Text in other Pages"] a'));
  await key(dialog, "ArrowDown");
  assert.equal(activeRow(dialog), null);
  await key(dialog, "Enter");
  assert.deepEqual(calls, []);
});

test("an IME's keys are its own, Safari's committing Enter included", async (t) => {
  const { dialog, calls } = await picker(t, {
    goTo: true,
    pages: TITLED,
    onOpen: (id) => calls.push(`open ${id}`),
  });
  dialog.querySelector("input").focus();
  await type(dialog, "rollout");
  // Composing: the arrows pick a candidate and Enter commits it.
  assert.ok(await key(dialog, "ArrowDown", { isComposing: true }));
  assert.equal(activeRow(dialog), null);
  assert.ok(await key(dialog, "Enter", { isComposing: true }));
  // Safari: the committing Enter says it is not composing, with keyCode 229.
  assert.ok(await key(dialog, "Enter", { keyCode: 229 }));
  assert.ok(await key(dialog, "ArrowDown", { keyCode: 229 }));
  assert.equal(activeRow(dialog), null);
  assert.deepEqual(calls, []);
  await key(dialog, "Enter");
  assert.deepEqual(calls, ["close", `open ${TITLED[1].page_id}`]);
});

test("arrows with a key held are the field's; Enter with ⌘ opens a link in a new tab", async (t) => {
  const { dialog, calls } = await picker(t, {
    goTo: true,
    pages: TITLED,
    onOpen: (id) => calls.push(`open ${id}`),
    onCreateNamed: (title) => calls.push(`create ${title}`),
  });
  const opened = [];
  window.open = (...args) => opened.push(args);
  dialog.querySelector("input").focus();
  await type(dialog, "rollout");
  for (const held of ["shiftKey", "metaKey", "ctrlKey", "altKey"])
    assert.ok(await key(dialog, "ArrowDown", { [held]: true }), held);
  assert.equal(activeRow(dialog), null);
  // The first result is a link.
  assert.ok(await key(dialog, "Enter", { shiftKey: true }));
  assert.ok(await key(dialog, "Enter", { altKey: true }));
  assert.deepEqual([calls, opened], [[], []]);
  assert.equal(await key(dialog, "Enter", { metaKey: true }), false);
  assert.equal(opened.length, 1);
  assert.match(opened[0][0], new RegExp(`/p/${TITLED[1].page_id}`));
  assert.deepEqual(opened[0].slice(1), ["_blank", "noopener"]);
  assert.deepEqual(calls, [], "Go to stays open and nothing opens in place");
  // New Page is a button: ⌘ Enter does nothing with it.
  await key(dialog, "PageDown");
  assert.match(activeRow(dialog), /^New Page/);
  assert.ok(await key(dialog, "Enter", { metaKey: true }));
  assert.deepEqual(calls, []);
});

test("with no results, Enter does not create a Page until New Page is the active row", async (t) => {
  const { dialog, calls } = await picker(t, {
    goTo: true,
    pages: TITLED,
    onOpen: (id) => calls.push(`open ${id}`),
    onCreateNamed: (title) => calls.push(`create ${title}`),
  });
  dialog.querySelector("input").focus();
  await type(dialog, "rolout");
  assert.equal(dialog.querySelectorAll('[role="option"]').length, 1);
  assert.ok(await key(dialog, "Enter"));
  assert.deepEqual(calls, []);
  await key(dialog, "ArrowDown");
  await key(dialog, "Enter");
  assert.deepEqual(calls, ["create rolout"]);
});

test("the active row follows the pointer and focus, so one row at most is marked", async (t) => {
  const { dialog } = await picker(t, { goTo: true, pages: TITLED });
  const input = dialog.querySelector("input");
  input.focus();
  const rows = [...dialog.querySelectorAll('[role="option"]')];
  await key(dialog, "ArrowDown");
  assert.equal(activeRow(dialog), "Rollout a");
  // The pointer moves onto another row.
  await act(() => rows[2].dispatchEvent(new window.MouseEvent("pointermove", { bubbles: true })));
  assert.equal(activeRow(dialog), rowName(rows[2]));
  // The keys go on from there.
  await key(dialog, "ArrowDown");
  assert.equal(activeRow(dialog), rowName(rows[3]));
  // Tab moves focus onto a row.
  await act(() => rows[1].focus());
  assert.equal(activeRow(dialog), rowName(rows[1]));
  assert.equal(dialog.querySelectorAll('[aria-selected="true"]').length, 1);
});

test("the active row is scrolled into view", async (t) => {
  const { dialog } = await picker(t, { goTo: true, pages: TITLED });
  const seen = [];
  window.HTMLElement.prototype.scrollIntoView = function (options) {
    seen.push([this.textContent, options]);
  };
  t.after(() => delete window.HTMLElement.prototype.scrollIntoView);
  dialog.querySelector("input").focus();
  await key(dialog, "ArrowDown");
  await key(dialog, "ArrowDown");
  await key(dialog, "ArrowDown");
  assert.deepEqual(seen, [
    ["Rollout aYour items", { block: "nearest" }],
    ["Rollout bYour items", { block: "nearest" }],
    ["Rollout cYour items", { block: "nearest" }],
  ]);
  // The last row holds: nothing new to scroll to.
  await key(dialog, "PageDown");
  await key(dialog, "ArrowDown");
  assert.equal(seen.length, 4);
});

test("Go to's list holds rows and groups of rows only", async (t) => {
  const { dialog } = await picker(t, {
    goTo: true,
    pages: [],
    projects: [],
    loading: true,
    waiting: true,
    projectGroup: inProject(null),
    onOpenProject: () => {},
    onCreateProject: () => {},
  });
  const list = dialog.querySelector('[role="listbox"]');
  // What a listbox may hold: options, and groups whose rows are options.
  const stray = (root) =>
    [...root.querySelectorAll("p, button, a, h1, h2, h3, [role='status'], [role='alert']")].filter(
      (element) => !["option", "presentation"].includes(element.getAttribute("role")),
    );
  assert.deepEqual(stray(list), []);
  // While both groups wait, each holds the place of its rows, with no line
  // that says so and no list of every Page or Project.
  assert.deepEqual(
    [...list.querySelectorAll('[role="group"]')].map((group) => [
      group.getAttribute("aria-label"),
      group.getAttribute("aria-busy"),
      group.querySelectorAll(".go-to-skeleton-row[aria-hidden='true']").length,
    ]),
    [
      ["In Search beta", "true", 3],
      ["Recent", "true", 3],
    ],
  );
  assert.equal(dialog.querySelector('[role="status"]'), null);
  assert.equal(dialog.textContent.includes("Loading every Page"), false);
  assert.equal(list.querySelector('[aria-label="Projects"]'), null);
  // Open Project is a row the keys reach.
  dialog.querySelector("input").focus();
  await key(dialog, "ArrowDown");
  assert.equal(activeRow(dialog), "Open Project");
});

test("the Project group shows five rows with ages, then Show all opens it in place", async (t) => {
  const now = Date.now();
  const inSearch = Array.from({ length: 12 }, (_, at) => ({
    page_id: `6f1c6c2e-4d59-4f0b-9a55-0c1d4c7c2b${String(at).padStart(2, "0")}`,
    title: `Note ${at}`,
    updated_at: new Date(now - (at + 1) * 60_000).toISOString(),
  }));
  const { dialog, calls } = await picker(t, {
    goTo: true,
    currentId: inSearch[0].page_id,
    pages: [
      ...TITLED.map((page, at) => ({
        ...page,
        updated_at: new Date(now - (at + 1) * 3_600_000).toISOString(),
      })),
      // A Page of the Project from the walk does not show in Recent.
      { ...inSearch[7], project_id: PROJECT },
    ],
    projects: [{ project_id: PROJECT, title: "Search beta" }],
    projectGroup: inProject(inSearch),
    onOpenProject: (id) => calls.push(`project ${id}`),
  });
  const group = dialog.querySelector('[data-go-to-group="project"]');
  const rows = () => [...group.querySelectorAll("a.picker-page")];
  assert.deepEqual(
    rows().map((row) => [rowName(row), row.querySelector(".menu-detail")?.textContent ?? null]),
    [
      ["Note 0", null],
      ["Note 1", "2m"],
      ["Note 2", "3m"],
      ["Note 3", "4m"],
      ["Note 4", "5m"],
    ],
  );
  assert.equal(rows()[0].getAttribute("aria-current"), "page", "the open Page is marked");
  const recent = dialog.querySelector('[data-go-to-group="recent"]');
  assert.deepEqual(
    [...recent.querySelectorAll("a")].map((row) => row.textContent),
    [
      "Design DocYour items · 1h",
      "Rollout aYour items · 2h",
      "Rollout bYour items · 3h",
      "Rollout cYour items · 4h",
      "Rollout dYour items · 5h",
    ],
  );
  // Show all, from the keys: the row it revealed is active next.
  const input = dialog.querySelector("input");
  input.focus();
  for (let step = 0; step < 7; step++) await key(dialog, "ArrowDown");
  assert.equal(activeRow(dialog), "Show all 12 Pages");
  await key(dialog, "Enter");
  assert.equal(rows().length, 12);
  assert.equal(group.querySelector(".go-to-show-all"), null);
  assert.equal(activeRow(dialog), "Note 5");
  assert.ok(document.activeElement === input);
  // Twelve Project rows, five Recent, Open Project: the list stays small.
  assert.equal(dialog.querySelectorAll('[role="option"]').length, 18);
});

test("a Project's own content lists its Pages under its name, with no Open Project", async (t) => {
  const { dialog } = await picker(t, {
    goTo: true,
    currentId: "prj-content",
    pages: TITLED,
    projectGroup: inProject(TITLED.slice(1, 3), { own: true }),
    onOpenProject: () => {},
  });
  const group = dialog.querySelector('[data-go-to-group="project"]');
  assert.equal(group.querySelector("h3").textContent, "Pages in Search beta2");
  assert.equal(group.querySelector(".go-to-open-project"), null);
  // Without the Project group's Pages, Recent is the rest.
  assert.deepEqual([...dialog.querySelectorAll('[data-go-to-group="recent"] a')].map(rowName), [
    "Design Doc",
    "Rollout c",
    "Rollout d",
  ]);
});

test("Recent shows up to eight Pages when the open Page is in no Project", async (t) => {
  const many = Array.from({ length: 900 }, (_, at) => ({
    page_id: `6f1c6c2e-4d59-4f0b-9a55-${String(at).padStart(12, "0")}`,
    title: `Page ${at}`,
  }));
  const { dialog } = await picker(t, { goTo: true, pages: many, currentId: many[0].page_id });
  assert.equal(dialog.querySelectorAll('[role="option"]').length, 8);
  assert.equal(dialog.querySelector('[data-go-to-group="project"]'), null);
});

test("a Project listing that failed says so after the list", async (t) => {
  const { dialog } = await picker(t, {
    goTo: true,
    pages: TITLED,
    projectGroup: inProject(null, { failed: true }),
  });
  const group = dialog.querySelector('[data-go-to-group="project"]');
  assert.equal(group.querySelector(".go-to-skeleton-row"), null);
  assert.equal(group.getAttribute("aria-busy"), "false");
  const status = dialog.querySelector('p[role="status"]');
  assert.equal(status.textContent, "Couldn’t list the Pages in Search beta.");
  assert.equal(dialog.querySelector('[role="listbox"]').contains(status), false);
});

test("while titles are still arriving, typing says so quietly", async (t) => {
  const { dialog, rerender } = await picker(t, { goTo: true, pages: TITLED, loading: true });
  await type(dialog, "rollout");
  assert.equal(dialog.querySelector(".picker-loading").textContent, "Loading titles…");
  await rerender({ loading: false });
  assert.equal(dialog.querySelector(".picker-loading"), null);
});

test("a row that leaves the list while it is active is active no longer", async (t) => {
  const scheduler = new VirtualTimeScheduler();
  const hit = (page_id, title) => ({
    page_id,
    title,
    source: "owned",
    sections: [
      { anchor: "plan", heading: "Plan", snippet: { text: "the kelp plan", marks: [[4, 8]] } },
    ],
  });
  const { dialog, rerender } = await picker(t, {
    goTo: true,
    pages: TITLED,
    search: {
      call: async () => ({ principal: "p", results: [hit(OTHER, "Kelp canopy map")] }),
      principal: "p",
      memory: new Map(),
      load: () => chunk,
      scheduler,
    },
  });
  const input = dialog.querySelector("input");
  input.focus();
  // A Page's row is active, and the list arrives again without that Page.
  await key(dialog, "ArrowDown");
  assert.equal(activeRow(dialog), "Rollout a");
  await rerender({ pages: TITLED.filter((page) => page.title !== "Rollout a") });
  assert.equal(activeRow(dialog), null);
  assert.equal(input.hasAttribute("aria-activedescendant"), false);
  // Text results arrive after the keys chose New Page: it stays active.
  await type(dialog, "kelp");
  await key(dialog, "PageDown");
  await act(async () => {
    scheduler.flush();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const textRow = dialog.querySelector('[data-go-to-group="text"] [role="option"]');
  assert.ok(textRow, "the text result is on screen");
  await key(dialog, "ArrowUp");
  assert.match(activeRow(dialog), /^Kelp canopy map/);
  // The result is replaced: that Page is the open one now, so its row goes.
  await rerender({ pages: TITLED, currentId: OTHER });
  assert.equal(dialog.querySelector('[data-go-to-group="text"] [role="option"]'), null);
  assert.equal(activeRow(dialog), null);
  assert.equal(input.hasAttribute("aria-activedescendant"), false);
});
