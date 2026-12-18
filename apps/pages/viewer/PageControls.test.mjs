import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", {
  url: "http://localhost/p/page-a",
  pretendToBeVisual: true,
});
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
const originalFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = originalFetch;
  dom.window.close();
  for (const [key, descriptor] of saved)
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete globalThis[key];
});
const require = createRequire(import.meta.url);
const bundle = await build({
  entryPoints: [fileURLToPath(new URL("./PageControls.tsx", import.meta.url))],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  jsx: "automatic",
  plugins: [
    {
      name: "test-component",
      setup(build) {
        build.onResolve({ filter: /^[^./]/ }, ({ path }) => {
          if (path === "@nteract/sharing-panel") return;
          return { path: pathToFileURL(require.resolve(path)).href, external: true };
        });
        build.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "empty" }));
      },
    },
  ],
});
const { PageActionsList, PageControls, copyMarkdownAction } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`
);
const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");

const AGENT_MESSAGE = "Checking the shared passage";
function session({ agents = 1, icon = null, avatar = null } = {}) {
  const progress = new Map();
  for (let index = 0; index < agents; index++)
    progress.set(`progress-${index}`, {
      progress_id: `progress-${index}`,
      principal: "account-a",
      displayName: "Ada",
      driver: "Codex",
      agent: `agent ${index}`,
      icon,
      avatar,
      session: null,
      message: AGENT_MESSAGE,
      targets: [],
      until: 60_000,
      updated: 0,
    });
  return {
    pageId: "page-a",
    identity: { principal: "account-a" },
    canManageAccess: true,
    access: { canRead: true, role: "owner", revision: 1 },
    doc: {},
    now: () => 1000,
    watchPresence: () => () => {},
    observeChange: () => () => {},
    agentProgress: progress,
    agentPresence: new Map(),
    peers: new Map(),
  };
}

async function fixture(t, { phone, agents = 1, icon = null, avatar = null } = {}) {
  globalThis.fetch = async () =>
    Response.json({
      owner: { principal: "account-a", displayName: "account-a owner" },
      access: { canManageAccess: true, revision: 1 },
      members: [],
      invites: [],
    });
  const container = document.body.appendChild(document.createElement("div"));
  const outside = document.body.appendChild(document.createElement("button"));
  outside.textContent = "Outside";
  const root = createRoot(container);
  const ran = [];
  const actions = [
    { key: "copy-link", group: "copy", label: "Copy link", run: () => ran.push("copy-link") },
    {
      key: "copy-markdown",
      group: "copy",
      label: "Copy as Markdown",
      run: () => ran.push("copy-markdown"),
    },
    {
      key: "move",
      group: "page",
      label: "Move to…",
      detail: "Search beta",
      detailLabel: "in Search beta",
      run: () => ran.push("move"),
    },
    {
      key: "trash",
      group: "danger",
      label: "Move to Trash",
      danger: true,
      run: () => ran.push("trash"),
    },
  ];
  const current = session({ agents, icon, avatar });
  const render = (phone) =>
    root.render(
      createElement(
        PageControls,
        { phone, session: current, actions, onReveal: () => {} },
        createElement("button", { "aria-label": "Comments" }, "Comments"),
      ),
    );
  await act(() => render(phone));
  t.after(async () => {
    await act(() => root.unmount());
    container.remove();
    outside.remove();
  });
  const byName = (name, role = "button") =>
    [...container.querySelectorAll(role === "button" ? "button,summary" : `[role="${role}"]`)].find(
      (element) =>
        (element.getAttribute("aria-label") ?? element.textContent.trim()) === name &&
        (role !== "button" || !element.getAttribute("role")),
    ) ?? null;
  const more = () => byName("More page actions");
  const menu = () => container.querySelector('[role="menu"]');
  const item = (name) =>
    [...container.querySelectorAll('[role="menuitem"]')].find(
      (element) => (element.getAttribute("aria-label") ?? element.textContent.trim()) === name,
    );
  return {
    container,
    outside,
    ran,
    byName,
    more,
    menu,
    item,
    async open() {
      await act(() => more().click());
      assert.ok(menu(), "the ⋯ menu opens");
    },
    async click(element) {
      await act(() => element.click());
    },
    async key(name) {
      await act(() =>
        document.activeElement.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", { key: name, bubbles: true }),
        ),
      );
    },
    async tap(element) {
      await act(() =>
        element.dispatchEvent(
          new dom.window.MouseEvent("pointerdown", { bubbles: true, cancelable: true }),
        ),
      );
    },
    async focus(element) {
      await act(() => element.focus());
    },
    /** Cross the phone breakpoint, as rotating the phone does. */
    async setPhone(value) {
      await act(() => render(value));
    },
    /** Press a key on the focused element; returns whether its default ran. */
    async press(name, options = {}) {
      let event;
      await act(() => {
        event = new dom.window.KeyboardEvent("keydown", {
          key: name,
          bubbles: true,
          cancelable: true,
          ...options,
        });
        document.activeElement.dispatchEvent(event);
      });
      return !event.defaultPrevented;
    },
    async type(element, value) {
      await act(() => {
        const prototype =
          element.tagName === "SELECT"
            ? dom.window.HTMLSelectElement.prototype
            : dom.window.HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, "value").set.call(element, value);
        element.dispatchEvent(
          new dom.window.Event(element.tagName === "SELECT" ? "change" : "input", {
            bubbles: true,
          }),
        );
      });
    },
  };
}

test("phone header has ⋯ and Comments, without the standalone Share, activity or Document actions", async (t) => {
  const f = await fixture(t, { phone: true });
  const more = f.more();
  assert.ok(more, "⋯ renders");
  assert.equal(more.getAttribute("aria-haspopup"), "menu");
  assert.equal(more.getAttribute("aria-expanded"), "false");
  assert.ok(f.byName("Comments"), "Comments stays in the header");
  assert.equal(f.byName("Share"), null);
  assert.equal(f.container.querySelector(".page-activity"), null);
  assert.equal(f.byName("Document actions"), null);
  assert.equal(f.container.querySelector('[role="dialog"]'), null);
});

test("desktop header keeps activity, Share, Comments and Document actions, and has no ⋯", async (t) => {
  const f = await fixture(t, { phone: false });
  assert.equal(f.more(), null);
  assert.ok(f.byName("Share"));
  assert.ok(
    f.container.querySelector('[role="group"][aria-label="Page activity, 1 active session"]'),
  );
  assert.ok(f.container.querySelector(".page-activity .presence-avatar"));
  assert.ok(f.byName("Comments"));
  assert.ok(f.byName("Document actions"));
  const order = [...f.container.querySelectorAll(".page-activity, .page-sharing, button, details")]
    .filter((element) => element.parentElement === f.container)
    .map((element) => element.className || element.getAttribute("aria-label"));
  assert.deepEqual(order, ["page-activity", "page-sharing", "Comments", "document-actions"]);
});

test("⋯ lists Share, Activity and the page actions, and focus moves into the menu", async (t) => {
  const f = await fixture(t, { phone: true });
  await f.open();
  assert.equal(f.more().getAttribute("aria-expanded"), "true");
  assert.equal(f.more().getAttribute("aria-controls"), f.menu().id);
  assert.deepEqual(
    [...f.menu().querySelectorAll('[role="menuitem"]')].map(
      (element) => element.getAttribute("aria-label") ?? element.textContent.trim(),
    ),
    [
      "Share",
      "Activity, 1 active session",
      "Copy link",
      "Copy as Markdown",
      "Move to…, in Search beta",
      "Move to Trash",
    ],
  );
  for (const element of f.menu().querySelectorAll('[role="menuitem"]'))
    assert.equal(element.tagName, "BUTTON");
  assert.equal(document.activeElement, f.item("Share"));
  await f.key("ArrowDown");
  assert.equal(document.activeElement, f.item("Activity, 1 active session"));
  await f.key("End");
  assert.equal(document.activeElement, f.item("Move to Trash"));
});

// A menu's rows in order, with "—" for each rule between two sections.
const sections = (menu) =>
  [...menu.children].map((element) =>
    element.getAttribute("role") === "separator" ? "—" : element.textContent.trim(),
  );

test("a rule separates the page menu's sections in both layouts", async (t) => {
  const phone = await fixture(t, { phone: true });
  await phone.open();
  assert.deepEqual(sections(phone.menu()), [
    "Share",
    "Activity1",
    "—",
    "Copy link",
    "Copy as Markdown",
    "—",
    "Move to…Search beta",
    "—",
    "Move to Trash",
  ]);
  const desktop = await fixture(t, { phone: false });
  assert.deepEqual(sections(desktop.container.querySelector(".menu-popover")), [
    "Copy link",
    "Copy as Markdown",
    "—",
    "Move to…Search beta",
    "—",
    "Move to Trash",
  ]);
  assert.equal(
    desktop.container.querySelector(".menu-popover .menu-detail").textContent,
    "Search beta",
  );
  // The name keeps the label and the detail apart, in both layouts.
  for (const row of [
    desktop.container.querySelector(".menu-popover .menu-detail").parentElement,
    phone.menu().querySelector(".menu-detail").parentElement,
  ])
    assert.equal(row.getAttribute("aria-label"), "Move to…, in Search beta");
  // A row without a detail is named by its text.
  assert.equal(desktop.byName("Copy link").hasAttribute("aria-label"), false);
});

test("choosing Share opens the sharing panel; Escape closes it and returns to ⋯", async (t) => {
  const f = await fixture(t, { phone: true });
  await f.open();
  await f.click(f.item("Share"));
  assert.equal(f.menu(), null, "choosing an item closes the menu");
  const dialog = f.container.querySelector('[role="dialog"][aria-label="Share Page"]');
  assert.ok(dialog, "Share opens the sharing panel");
  assert.match(dialog.textContent, /Share Page/);
  assert.equal(document.activeElement, dialog);
  await f.key("Escape");
  assert.equal(f.container.querySelector('[role="dialog"]'), null);
  assert.equal(document.activeElement, f.more());
});

test("choosing Activity shows the agents and their progress; Escape returns to ⋯", async (t) => {
  const f = await fixture(t, { phone: true });
  await f.open();
  await f.click(f.item("Activity, 1 active session"));
  assert.equal(f.menu(), null);
  const panel = f.container.querySelector('[role="dialog"][aria-label="Page activity"]');
  assert.ok(panel, "Activity opens the activity panel");
  assert.match(panel.textContent, /Page activity/);
  assert.match(panel.textContent, new RegExp(AGENT_MESSAGE));
  assert.match(panel.textContent, /Codex · agent 0/);
  assert.equal(document.activeElement, panel);
  await f.key("Escape");
  assert.equal(f.container.querySelector('[role="dialog"]'), null);
  assert.equal(document.activeElement, f.more());
});

test("the ⋯ menu closes on Escape, a tap outside, focus leaving, and a chosen action", async (t) => {
  const f = await fixture(t, { phone: true });
  await f.open();
  await f.key("Escape");
  assert.equal(f.menu(), null);
  assert.equal(document.activeElement, f.more());
  assert.equal(f.more().getAttribute("aria-expanded"), "false");

  await f.open();
  await f.tap(f.outside);
  assert.equal(f.menu(), null, "a tap outside closes the menu");

  await f.open();
  await f.focus(f.outside);
  assert.equal(f.menu(), null, "focus leaving closes the menu");

  await f.open();
  await f.click(f.more());
  assert.equal(f.menu(), null, "⋯ toggles the menu closed");

  await f.open();
  await f.click(f.item("Copy link"));
  assert.equal(f.menu(), null);
  assert.deepEqual(f.ran, ["copy-link"]);
  assert.equal(document.activeElement, f.more());
});

test("the activity panel closes on a tap outside and when focus leaves", async (t) => {
  const f = await fixture(t, { phone: true });
  const panel = () => f.container.querySelector('[role="dialog"][aria-label="Page activity"]');
  await f.open();
  await f.click(f.item("Activity, 1 active session"));
  assert.ok(panel());
  await f.tap(f.outside);
  assert.equal(panel(), null);
  await f.open();
  await f.click(f.item("Activity, 1 active session"));
  await f.focus(f.outside);
  assert.equal(panel(), null);
});

test("⋯ carries a dot and the session count while anyone is active", async (t) => {
  const f = await fixture(t, { phone: true, agents: 2 });
  assert.ok(f.more().querySelector(".page-menu-indicator"));
  const description = document.getElementById(f.more().getAttribute("aria-describedby"));
  assert.equal(description.textContent, "2 active sessions");
});

test("without activity, ⋯ has no dot and the menu has no Activity entry", async (t) => {
  const f = await fixture(t, { phone: true, agents: 0 });
  assert.equal(f.more().querySelector(".page-menu-indicator"), null);
  assert.equal(f.more().getAttribute("aria-describedby"), null);
  await f.open();
  assert.deepEqual(
    [...f.menu().querySelectorAll('[role="menuitem"]')].map((element) => element.textContent),
    ["Share", "Copy link", "Copy as Markdown", "Move to…Search beta", "Move to Trash"],
  );
});

test("menu items are not Tab stops; arrows, Home and End move between them", async (t) => {
  const f = await fixture(t, { phone: true });
  await f.open();
  for (const element of f.menu().querySelectorAll('[role="menuitem"]'))
    assert.equal(element.tabIndex, -1, element.textContent);
  await f.press("End");
  assert.equal(document.activeElement, f.item("Move to Trash"));
  await f.press("ArrowDown");
  assert.equal(document.activeElement, f.item("Share"), "ArrowDown wraps to the first item");
  await f.press("ArrowUp");
  assert.equal(document.activeElement, f.item("Move to Trash"), "ArrowUp wraps to the last item");
  await f.press("Home");
  assert.equal(document.activeElement, f.item("Share"));
});

test("Tab closes the menu and moves on from ⋯; Shift+Tab closes it and stays on ⋯", async (t) => {
  const f = await fixture(t, { phone: true });
  await f.open();
  assert.equal(await f.press("Tab"), true, "Tab keeps its default, so focus moves on");
  assert.equal(f.menu(), null);
  assert.equal(document.activeElement, f.more(), "Tab moves on from ⋯");

  await f.open();
  await f.press("ArrowDown");
  assert.equal(await f.press("Tab", { shiftKey: true }), false, "Shift+Tab stops on ⋯");
  assert.equal(f.menu(), null);
  assert.equal(document.activeElement, f.more());
  assert.equal(f.more().getAttribute("aria-expanded"), "false");
});

test("rotating with Share open keeps the panel, the draft, the role and the focused field", async (t) => {
  const f = await fixture(t, { phone: true });
  const dialog = () => f.container.querySelector('[role="dialog"][aria-label="Share Page"]');
  await f.open();
  await f.click(f.item("Share"));
  const panel = dialog();
  const email = () => dialog().querySelector('input[type="email"]');
  const role = () => dialog().querySelector("select");
  await f.type(email(), "colleague@example.com");
  await f.type(role(), "editor");
  await f.focus(email());
  const input = email();

  await f.setPhone(false);
  assert.equal(f.more(), null, "the desktop header has no ⋯");
  assert.ok(f.byName("Share"), "the desktop Share button is back");
  assert.equal(f.byName("Share").getAttribute("aria-expanded"), "true");
  assert.equal(dialog(), panel, "the same Share panel stays open");
  assert.equal(email(), input);
  assert.equal(email().value, "colleague@example.com");
  assert.equal(role().value, "editor");
  assert.equal(document.activeElement, input, "focus stays in the email field");

  await f.setPhone(true);
  assert.equal(dialog(), panel);
  assert.equal(email().value, "colleague@example.com");
  assert.equal(role().value, "editor");
  assert.equal(document.activeElement, input);
  // Escape from the phone panel returns focus to ⋯.
  await f.press("Escape");
  assert.equal(dialog(), null);
  assert.equal(document.activeElement, f.more());
});

test("rotating to desktop closes the ⋯ menu", async (t) => {
  const f = await fixture(t, { phone: true });
  await f.open();
  await f.setPhone(false);
  assert.equal(f.menu(), null);
  await f.setPhone(true);
  assert.equal(f.menu(), null, "the menu stays closed back on the phone");
  assert.equal(f.more().getAttribute("aria-expanded"), "false");
});

test("desktop to phone with Share opened from its focused button moves focus into the panel", async (t) => {
  const f = await fixture(t, { phone: false });
  const dialog = () => f.container.querySelector('[role="dialog"][aria-label="Share Page"]');
  const trigger = f.byName("Share");
  await f.focus(trigger);
  await f.click(trigger);
  const panel = dialog();
  assert.ok(panel, "Share opens from its button");
  assert.equal(document.activeElement, trigger, "the Share button keeps focus on desktop");
  await f.type(panel.querySelector('input[type="email"]'), "colleague@example.com");
  await f.focus(trigger);

  await f.setPhone(true);
  assert.equal(f.byName("Share"), null, "the phone header has no Share button");
  assert.equal(dialog(), panel, "the same Share panel stays open");
  assert.equal(panel.querySelector('input[type="email"]').value, "colleague@example.com");
  assert.ok(panel.contains(document.activeElement), "focus moves into the Share panel");
  assert.equal(document.activeElement, panel);

  // Back on desktop, focus stays where it is in the panel.
  await f.setPhone(false);
  assert.equal(dialog(), panel);
  assert.equal(document.activeElement, panel);
});

test("desktop to phone leaves focus alone when the Share button did not have it", async (t) => {
  const f = await fixture(t, { phone: false });
  const dialog = () => f.container.querySelector('[role="dialog"][aria-label="Share Page"]');
  await f.click(f.byName("Share"));
  const email = dialog().querySelector('input[type="email"]');
  await f.focus(email);
  await f.setPhone(true);
  assert.equal(document.activeElement, email, "the focused field keeps focus");
});

test("desktop to phone with Share open and its button blurred leaves focus on the page", async (t) => {
  const f = await fixture(t, { phone: false });
  const dialog = () => f.container.querySelector('[role="dialog"][aria-label="Share Page"]');
  const trigger = f.byName("Share");
  await f.focus(trigger);
  await f.click(trigger);
  await act(() => trigger.blur());
  assert.equal(document.activeElement, document.body);
  await f.setPhone(true);
  assert.ok(dialog(), "Share stays open");
  assert.equal(document.activeElement, document.body, "focus does not jump into Share");

  // Focus elsewhere on the page stays there too.
  await f.setPhone(false);
  await f.focus(f.outside);
  await f.setPhone(true);
  assert.equal(document.activeElement, f.outside);
});

test("presence avatar renders a custom persona icon inside a colored agent squircle", async (t) => {
  const f = await fixture(t, { phone: false, agents: 1, icon: "mic" });
  const avatar = f.container.querySelector(".presence-avatar.is-agent-icon");
  assert.ok(avatar, "avatar uses the colored agent icon class");
  assert.equal(avatar.classList.contains("is-agent"), false);
  assert.ok(avatar.querySelector(".agent-icon-mic"), "renders the Lucide mic SVG");
  assert.equal(
    avatar.querySelector(".agent-mark"),
    null,
    "persona icon replaces driver brand mark",
  );
});

test("presence avatar renders a registered agent avatar over persona icons and brand marks", async (t) => {
  const avatarPath = `/api/agent-avatars/av_${"A".repeat(22)}`;
  const f = await fixture(t, { phone: false, agents: 1, icon: "mic", avatar: avatarPath });
  const avatar = f.container.querySelector(".presence-avatar.is-agent-avatar");
  assert.ok(avatar, "avatar uses the agent avatar class");
  const img = avatar.querySelector("img.presence-avatar-img");
  assert.ok(img, "renders the registered avatar image");
  assert.equal(img.getAttribute("src"), avatarPath);
  assert.equal(avatar.querySelector(".agent-icon-mic"), null);
});

test("Copy as Markdown reads on demand, rechecks access and reports clipboard failures", async (t) => {
  const current = session();
  const writes = [],
    messages = [];
  let reads = 0;
  current.markdownProjection = () => {
    reads++;
    return { title: "Trip notes", blocks: [{ id: "a", markdown: "**Bring a map.**" }] };
  };
  const before = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text) => writes.push(text) },
  });
  t.after(() => {
    if (before) Object.defineProperty(navigator, "clipboard", before);
    else delete navigator.clipboard;
  });
  const action = copyMarkdownAction(current, (message) => messages.push(message));
  assert.equal(reads, 0);
  await action.run();
  assert.match(writes[0], /Trip notes[\s\S]*\*\*Bring a map\.\*\*/);
  assert.equal(messages[0], "Markdown copied");
  navigator.clipboard.writeText = async () => {
    throw Error("Clipboard blocked");
  };
  await action.run();
  assert.match(messages[1], /Could not copy/);
  current.accessDenied = true;
  assert.equal(
    copyMarkdownAction(current, () => {}),
    null,
  );
  await action.run();
  assert.equal(reads, 2);
  assert.equal(messages.length, 2);
});

test("the Go to sheet lists who is here and the page actions in their sections", async (t) => {
  const frames = [];
  globalThis.requestAnimationFrame = (run) => frames.push(run);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  t.after(async () => {
    delete globalThis.requestAnimationFrame;
    await act(() => root.unmount());
    container.remove();
  });
  const calls = [];
  const actions = [
    { key: "copy-link", group: "copy", label: "Copy link", run: () => calls.push("copy-link") },
    { key: "move", group: "page", label: "Move to…", detail: "Search beta", run: () => {} },
    { key: "trash", group: "danger", label: "Move to Trash", danger: true, run: () => {} },
  ];
  await act(() =>
    root.render(
      createElement(PageActionsList, {
        session: session({ agents: 2 }),
        actions,
        onClose: () => calls.push("close"),
        onActivity: (count) => calls.push(`activity ${count}`),
      }),
    ),
  );
  assert.deepEqual(
    [...container.querySelector(".go-to-more").children].map((element) =>
      element.matches("h3")
        ? `# ${element.textContent}`
        : (element.getAttribute("role") ?? element.textContent),
    ),
    [
      "Here now2 sessions",
      "# Copy and export",
      "Copy link",
      "# Page",
      "Move to…Search beta",
      "separator",
      "Move to Trash",
    ],
  );
  const [here, copy] = container.querySelectorAll("button");
  await act(() => copy.click());
  // The sheet closes first; the action runs on the next frame, once.
  assert.deepEqual(calls, ["close"]);
  await act(() => here.click());
  assert.equal(frames.length, 1);
  frames[0]();
  assert.deepEqual(calls, ["close", "copy-link"]);
});

test("the activity command opens the phone's activity panel", async (t) => {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  t.after(async () => {
    await act(() => root.unmount());
    container.remove();
  });
  const commands = { current: null };
  await act(() =>
    root.render(
      createElement(PageControls, { phone: true, session: session(), actions: [], commands }),
    ),
  );
  const panel = () => container.querySelector('[role="dialog"][aria-label="Page activity"]');
  await act(() => commands.current.activity(0));
  assert.equal(panel(), null, "nobody here: no panel");
  assert.equal(container.querySelector('[role="menu"]'), null);
  await act(() => commands.current.activity(1));
  assert.ok(panel());
  assert.equal(container.querySelector('[role="menu"]'), null);
});
