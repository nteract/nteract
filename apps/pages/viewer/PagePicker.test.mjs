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
  await act(() =>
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
      }),
    ),
  );
  t.after(async () => {
    await act(() => root.unmount());
    container.remove();
    header.remove();
  });
  return { dialog: container.querySelector("dialog"), calls };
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
  const { dialog, calls } = await picker(t, {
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
});

test("without a Project, New Page creates at once", async (t) => {
  const { dialog, calls } = await picker(t, { goTo: true });
  const button = dialog.querySelector(".picker-footer .picker-create");
  assert.equal(button.hasAttribute("aria-expanded"), false);
  await act(() => button.click());
  assert.deepEqual(calls, ["create"]);
});

test("the Pages switcher and the phone's sheet keep New Page over the list, with no footer", async (t) => {
  for (const props of [{}, { goTo: true, phone: true }]) {
    const { dialog } = await picker(t, props);
    assert.equal(dialog.querySelector(".picker-footer"), null);
    assert.equal(dialog.style.getPropertyValue("--go-to-field-left"), "");
    const create = dialog.querySelector(".picker-create");
    const list = dialog.querySelector(".picker-list");
    assert.ok(create.compareDocumentPosition(list) & 4, "New Page precedes the list");
  }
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
