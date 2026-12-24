import assert from "node:assert/strict";
import { FOCUS_LINK_EVENT } from "../shared/routes.ts";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { EXPANDED_STATE_KEY } from "./expanded-history.ts";
import {
  initialLiveViewMaximizeState,
  liveViewMaximize,
  transitionLiveViewMaximize,
} from "./live-view-maximize.ts";

const PAGE_ID = "11111111-1111-4111-8111-111111111111";

const flushMicrotasks = () =>
  new Promise((resolve) => queueMicrotask(() => queueMicrotask(resolve)));

function makeToggleEvent(win, type, oldState, newState) {
  const event = new win.Event(type);
  Object.defineProperties(event, {
    oldState: { value: oldState },
    newState: { value: newState },
  });
  return event;
}

/**
 * Mounts a minimal live view figure with a controllable Popover API shim so
 * tests can exercise both synchronous `hidePopover()` and Chromium's native
 * light-dismiss timing (where microtasks queued during `beforetoggle` run
 * while `:popover-open` is still `true`, before `toggle` with `closed`).
 */
function createHarness({
  viewId = "sales-chart",
  initialUrl = `https://pages.invalid/p/${PAGE_ID}/Demo`,
  initialAriaLabel = null,
  throwOnShowPopover = false,
} = {}) {
  const dom = new JSDOM(
    `<!doctype html><body>
      <button id="outside" type="button">Outside</button>
      <section class="wordgard-view-embed" data-view-id="${viewId}">
        <figure class="pages-chart">
          <figcaption class="pages-chart-header">
            <div class="wordgard-diagram-actions"></div>
          </figcaption>
          <div class="pages-chart-frame">
            <iframe title="Quarterly sales"></iframe>
          </div>
        </figure>
      </section>
    </body>`,
    { url: initialUrl },
  );
  const { window } = dom;
  const doc = window.document;
  const root = doc.querySelector("figure.pages-chart");
  const actions = doc.querySelector(".wordgard-diagram-actions");
  const stage = doc.querySelector(".pages-chart-frame");
  const iframe = doc.querySelector("iframe");
  const outside = doc.querySelector("#outside");
  if (initialAriaLabel !== null) root.setAttribute("aria-label", initialAriaLabel);

  // Track ResizeObserver lifecycle.
  let activeObservers = 0;
  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.connected = false;
    }
    observe() {
      if (!this.connected) {
        this.connected = true;
        activeObservers++;
      }
    }
    disconnect() {
      if (this.connected) {
        this.connected = false;
        activeObservers--;
      }
    }
  }
  window.ResizeObserver = FakeResizeObserver;

  // Deterministic iframe sizing: 0 when hidden as an unopened popover, 640x360 inline.
  let popoverOpen = false;
  iframe.getBoundingClientRect = () => {
    const hiddenByPopover = root.hasAttribute("popover") && !popoverOpen;
    return hiddenByPopover
      ? { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }
      : { width: 640, height: 360, top: 0, left: 0, right: 640, bottom: 360 };
  };
  Object.defineProperty(stage, "clientWidth", { value: 1280, configurable: true });
  Object.defineProperty(stage, "clientHeight", { value: 720, configurable: true });
  let scrollResets = 0;
  stage.scrollTo = () => {
    scrollResets++;
  };

  // Use JSDOM's native history/location and spy on history.back().
  window.history.replaceState({ pageId: PAGE_ID }, "", initialUrl);
  let backCalls = 0;
  const nativeBack = window.history.back.bind(window.history);
  window.history.back = () => {
    backCalls++;
    return nativeBack();
  };

  // Popover API shim on `root`.
  let pendingToggleTimers = [];
  const queueToggle = (oldState, newState) => {
    const entry = {
      fired: false,
      fire() {
        if (this.fired) return;
        this.fired = true;
        root.dispatchEvent(makeToggleEvent(window, "toggle", oldState, newState));
      },
    };
    pendingToggleTimers.push(entry);
    return entry;
  };

  Object.defineProperty(root, "popover", {
    configurable: true,
    get() {
      return root.getAttribute("popover");
    },
    set(value) {
      if (value == null) root.removeAttribute("popover");
      else root.setAttribute("popover", String(value));
    },
  });

  const nativeRemoveAttribute = root.removeAttribute.bind(root);
  root.removeAttribute = (name) => {
    if (name === "popover" && popoverOpen) {
      popoverOpen = false;
    }
    return nativeRemoveAttribute(name);
  };

  const nativeMatches = root.matches.bind(root);
  root.matches = (selector) => {
    if (selector === ":popover-open") return popoverOpen;
    return nativeMatches(selector);
  };

  let showPopoverCalls = 0;
  let hidePopoverCalls = 0;
  root.showPopover = () => {
    showPopoverCalls++;
    if (throwOnShowPopover) throw new Error("showPopover failed");
    if (!root.hasAttribute("popover")) throw new Error("not a popover");
    root.dispatchEvent(makeToggleEvent(window, "beforetoggle", "closed", "open"));
    popoverOpen = true;
    queueToggle("closed", "open");
  };

  root.hidePopover = () => {
    hidePopoverCalls++;
    if (!popoverOpen) return;
    root.dispatchEvent(makeToggleEvent(window, "beforetoggle", "open", "closed"));
    popoverOpen = false;
    // Focus inside a hidden popover falls back to document.body.
    if (root.contains(doc.activeElement)) doc.body.focus();
    queueToggle("open", "closed");
  };

  /**
   * Simulates Chromium native light dismiss (Escape or outside click):
   * 1. Fires `beforetoggle` ("open" -> "closed") while `:popover-open` is still `true`.
   * 2. Runs a microtask checkpoint immediately (because the JS stack is empty),
   *    while `:popover-open` is STILL `true`.
   * 3. Flips `:popover-open` to `false` and updates focus (to `nextFocus` or `document.body`).
   * 4. Returns a handle to fire the queued `toggle` ("open" -> "closed") task.
   */
  const simulateNativeLightDismiss = async ({ nextFocus = null } = {}) => {
    assert.equal(popoverOpen, true, "popover must be open before light dismiss");
    root.dispatchEvent(makeToggleEvent(window, "beforetoggle", "open", "closed"));
    // Chromium microtask checkpoint while C++ hidePopover is still mid-flight.
    await flushMicrotasks();
    // Now browser finishes hiding the popover.
    popoverOpen = false;
    if (nextFocus) {
      nextFocus.focus();
    } else if (root.contains(doc.activeElement)) {
      doc.body.focus();
    }
    return queueToggle("open", "closed");
  };

  const flushPendingToggles = () => {
    const queued = pendingToggleTimers;
    pendingToggleTimers = [];
    for (const entry of queued) entry.fire();
  };

  const simulateBrowserBack = () => {
    window.history.replaceState({ pageId: PAGE_ID }, "", initialUrl);
    window.dispatchEvent(new window.PopStateEvent("popstate"));
  };

  const controller = liveViewMaximize(root, stage, "Maximize chart");
  actions.appendChild(controller.button);
  controller.button.hidden = false;

  return {
    dom,
    window,
    doc,
    root,
    stage,
    iframe,
    outside,
    controller,
    button: controller.button,
    isPopoverOpen: () => popoverOpen,
    activeObservers: () => activeObservers,
    counts: () => ({ showPopoverCalls, hidePopoverCalls, backCalls, scrollResets }),
    currentUrl: () => window.location.href,
    currentHistoryState: () => window.history.state,
    simulateNativeLightDismiss,
    flushPendingToggles,
    simulateBrowserBack,
    cleanup: () => {
      controller.destroy();
      dom.window.close();
    },
  };
}

test("pure state machine covers every state and event transition cleanly", () => {
  const inline = initialLiveViewMaximizeState;
  assert.equal(inline.name, "inline");

  // inline: ignores close/finalize/toggle events; open requires a frame.
  assert.deepEqual(
    transitionLiveViewMaximize(inline, { type: "open", fromUrl: false, hasFrame: false }),
    {
      state: inline,
      effects: [],
    },
  );
  for (const event of [
    { type: "requestClose" },
    { type: "beforeClose" },
    { type: "finalizeCheck", popoverOpen: false },
    { type: "toggleClosed", popoverOpen: false },
  ]) {
    assert.deepEqual(transitionLiveViewMaximize(inline, event), { state: inline, effects: [] });
  }

  // inline -> open
  const opened = transitionLiveViewMaximize(inline, {
    type: "open",
    fromUrl: false,
    hasFrame: true,
  });
  assert.equal(opened.state.name, "open");
  assert.deepEqual(opened.effects, [
    { type: "stripPopover" },
    { type: "enterExpanded", fromUrl: false },
  ]);

  // open: fromUrl open is a no-op; click open or requestClose hides popover.
  assert.deepEqual(
    transitionLiveViewMaximize(opened.state, { type: "open", fromUrl: true, hasFrame: true }),
    {
      state: opened.state,
      effects: [],
    },
  );
  assert.deepEqual(
    transitionLiveViewMaximize(opened.state, { type: "open", fromUrl: false, hasFrame: false }),
    {
      state: opened.state,
      effects: [{ type: "hidePopover" }],
    },
  );
  assert.deepEqual(transitionLiveViewMaximize(opened.state, { type: "requestClose" }), {
    state: opened.state,
    effects: [{ type: "hidePopover" }],
  });
  // open: stale finalizeCheck and stale toggleClosed(popoverOpen: true) are ignored.
  assert.deepEqual(
    transitionLiveViewMaximize(opened.state, { type: "finalizeCheck", popoverOpen: false }),
    {
      state: opened.state,
      effects: [],
    },
  );
  assert.deepEqual(
    transitionLiveViewMaximize(opened.state, { type: "toggleClosed", popoverOpen: true }),
    {
      state: opened.state,
      effects: [],
    },
  );
  // open: toggleClosed(popoverOpen: false) without prior beforeClose still cleans up fully.
  assert.deepEqual(
    transitionLiveViewMaximize(opened.state, { type: "toggleClosed", popoverOpen: false }),
    {
      state: inline,
      effects: [
        { type: "leaveExpanded", unmounting: false },
        { type: "stripPopover" },
        { type: "restoreFocus" },
      ],
    },
  );

  // open -> closing on beforeClose
  const closing = transitionLiveViewMaximize(opened.state, { type: "beforeClose" });
  assert.equal(closing.state.name, "closing");
  assert.deepEqual(closing.effects, [
    { type: "leaveExpanded", unmounting: false },
    { type: "scheduleFinalizeCheck" },
  ]);

  // closing: Escape timing — microtask sees popoverOpen: true and stays closing!
  assert.deepEqual(
    transitionLiveViewMaximize(closing.state, { type: "finalizeCheck", popoverOpen: true }),
    {
      state: closing.state,
      effects: [],
    },
  );
  assert.deepEqual(
    transitionLiveViewMaximize(closing.state, { type: "toggleClosed", popoverOpen: true }),
    {
      state: closing.state,
      effects: [],
    },
  );
  assert.deepEqual(transitionLiveViewMaximize(closing.state, { type: "beforeClose" }), {
    state: closing.state,
    effects: [],
  });
  assert.deepEqual(transitionLiveViewMaximize(closing.state, { type: "requestClose" }), {
    state: closing.state,
    effects: [],
  });

  // closing -> inline on toggleClosed(popoverOpen: false) or finalizeCheck(popoverOpen: false)
  assert.deepEqual(
    transitionLiveViewMaximize(closing.state, { type: "toggleClosed", popoverOpen: false }),
    {
      state: inline,
      effects: [{ type: "stripPopover" }, { type: "restoreFocus" }],
    },
  );
  assert.deepEqual(
    transitionLiveViewMaximize(closing.state, { type: "finalizeCheck", popoverOpen: false }),
    {
      state: inline,
      effects: [{ type: "stripPopover" }, { type: "restoreFocus" }],
    },
  );

  // closing -> open on rapid reopen
  assert.deepEqual(
    transitionLiveViewMaximize(closing.state, { type: "open", fromUrl: false, hasFrame: true }),
    {
      state: opened.state,
      effects: [{ type: "stripPopover" }, { type: "enterExpanded", fromUrl: false }],
    },
  );
  assert.deepEqual(
    transitionLiveViewMaximize(closing.state, { type: "open", fromUrl: false, hasFrame: false }),
    {
      state: inline,
      effects: [{ type: "stripPopover" }],
    },
  );

  // destroy transitions: open runs leaveExpanded(unmounting: true), closing does not double-clean.
  const destroyedFromOpen = transitionLiveViewMaximize(opened.state, { type: "destroy" });
  assert.equal(destroyedFromOpen.state.name, "destroyed");
  assert.deepEqual(destroyedFromOpen.effects, [
    { type: "leaveExpanded", unmounting: true },
    { type: "hidePopover" },
    { type: "stripPopover" },
  ]);
  const destroyedFromClosing = transitionLiveViewMaximize(closing.state, { type: "destroy" });
  assert.equal(destroyedFromClosing.state.name, "destroyed");
  assert.deepEqual(destroyedFromClosing.effects, [
    { type: "hidePopover" },
    { type: "stripPopover" },
  ]);
  const destroyedFromInline = transitionLiveViewMaximize(inline, { type: "destroy" });
  assert.equal(destroyedFromInline.state.name, "destroyed");
  assert.deepEqual(destroyedFromInline.effects, [{ type: "stripPopover" }]);

  // destroyed ignores every event.
  for (const event of [
    { type: "open", fromUrl: false, hasFrame: true },
    { type: "requestClose" },
    { type: "beforeClose" },
    { type: "finalizeCheck", popoverOpen: false },
    { type: "toggleClosed", popoverOpen: false },
    { type: "destroy" },
  ]) {
    assert.deepEqual(transitionLiveViewMaximize(destroyedFromOpen.state, event), {
      state: destroyedFromOpen.state,
      effects: [],
    });
  }
});

test("Escape light dismiss removes popover attribute once toggle(newState: 'closed') fires and restores inline layout + focus", async () => {
  const h = createHarness();
  try {
    h.button.click();
    assert.equal(h.isPopoverOpen(), true);
    assert.equal(h.root.getAttribute("popover"), "auto");
    assert.equal(h.root.getAttribute("role"), "dialog");
    assert.equal(h.root.getAttribute("aria-modal"), "true");
    assert.equal(h.stage.style.getPropertyValue("--live-view-width"), "640px");
    assert.equal(h.root.querySelectorAll(".live-view-zoom").length, 1);
    assert.equal(h.button.getAttribute("aria-expanded"), "true");
    assert.equal(h.activeObservers(), 1);
    assert.equal(h.currentHistoryState()[EXPANDED_STATE_KEY], true);

    // Chromium Escape light dismiss: beforetoggle fires and microtask runs
    // while :popover-open is STILL true, then :popover-open flips to false.
    const toggleTask = await h.simulateNativeLightDismiss();

    // Session UI is torn down on beforetoggle; popover stays until toggle fires.
    assert.equal(h.root.querySelectorAll(".live-view-zoom").length, 0);
    assert.equal(h.root.hasAttribute("role"), false);
    assert.equal(h.root.hasAttribute("aria-modal"), false);
    assert.equal(h.root.hasAttribute("aria-label"), false);
    assert.equal(h.stage.style.getPropertyValue("--live-view-width"), "");
    assert.equal(h.stage.style.getPropertyValue("--live-view-scale"), "");
    assert.equal(h.button.getAttribute("aria-expanded"), "false");
    assert.equal(h.activeObservers(), 0);
    assert.equal(h.isPopoverOpen(), false);
    // Before toggle fires, popover is still present (reproducing the exact bug condition).
    assert.equal(h.root.hasAttribute("popover"), true);

    // Browser delivers queued toggle(newState: "closed").
    toggleTask.fire();

    // Popover attribute MUST be removed so the view is visible inline again!
    assert.equal(h.root.hasAttribute("popover"), false);
    assert.equal(h.iframe.getBoundingClientRect().width, 640);
    assert.equal(h.doc.activeElement, h.button);
    assert.equal(h.counts().backCalls, 1);
    assert.equal(h.counts().scrollResets, 1);
  } finally {
    h.cleanup();
  }
});

test("reopening after Escape works cleanly, including rapid reopen before queued toggle fires", async () => {
  const h = createHarness();
  try {
    // 1. Open -> Escape -> toggle(closed) -> Reopen -> Close via (x).
    h.button.click();
    const toggle1 = await h.simulateNativeLightDismiss();
    toggle1.fire();
    assert.equal(h.root.hasAttribute("popover"), false);

    h.button.click();
    assert.equal(h.isPopoverOpen(), true);
    assert.equal(h.root.getAttribute("popover"), "auto");
    assert.equal(h.stage.style.getPropertyValue("--live-view-width"), "640px");
    assert.equal(h.root.querySelectorAll(".live-view-zoom").length, 1);

    // 2. Escape -> rapid reopen BEFORE the queued toggle(closed) fires!
    const staleToggle = await h.simulateNativeLightDismiss();
    assert.equal(h.root.hasAttribute("popover"), true);

    h.button.click();
    assert.equal(h.isPopoverOpen(), true);
    assert.equal(h.root.getAttribute("popover"), "auto");
    assert.equal(h.stage.style.getPropertyValue("--live-view-width"), "640px");
    assert.equal(h.root.querySelectorAll(".live-view-zoom").length, 1);

    // Stale toggle(closed) from the previous close must NOT tear down the new open session.
    staleToggle.fire();
    assert.equal(h.isPopoverOpen(), true);
    assert.equal(h.root.getAttribute("popover"), "auto");
    assert.equal(h.root.getAttribute("role"), "dialog");
    assert.equal(h.root.querySelectorAll(".live-view-zoom").length, 1);

    // Closing the reopened session via (x) still works cleanly.
    h.button.click();
    await flushMicrotasks();
    assert.equal(h.isPopoverOpen(), false);
    assert.equal(h.root.hasAttribute("popover"), false);
    assert.equal(h.root.querySelectorAll(".live-view-zoom").length, 0);
  } finally {
    h.cleanup();
  }
});

test("closing via (x) button removes popover without double-cleaning when toggle fires later", async () => {
  const h = createHarness();
  try {
    h.button.click();
    assert.equal(h.isPopoverOpen(), true);

    // Click (x) button.
    h.button.click();
    await flushMicrotasks();
    assert.equal(h.isPopoverOpen(), false);
    assert.equal(h.root.hasAttribute("popover"), false);
    assert.equal(h.doc.activeElement, h.button);
    assert.equal(h.counts().scrollResets, 1);

    // Move focus elsewhere before the queued toggle event arrives.
    h.outside.focus();
    assert.equal(h.doc.activeElement, h.outside);

    // Queued toggle(closed) arrives after microtask already finalized inline state.
    h.flushPendingToggles();
    assert.equal(h.root.hasAttribute("popover"), false);
    assert.equal(h.doc.activeElement, h.outside, "must not steal focus on late toggle");
    assert.equal(h.counts().scrollResets, 1, "must not run teardown twice");
  } finally {
    h.cleanup();
  }
});

test("outside light dismiss removes popover and keeps focus on the clicked outside control", async () => {
  const h = createHarness();
  try {
    h.button.click();
    const toggleTask = await h.simulateNativeLightDismiss({ nextFocus: h.outside });
    toggleTask.fire();

    assert.equal(h.root.hasAttribute("popover"), false);
    assert.equal(h.doc.activeElement, h.outside);
  } finally {
    h.cleanup();
  }
});

test("browser Back (popstate) closes the popover, removes popover attribute, and does not trigger an extra history.back()", async () => {
  const h = createHarness();
  try {
    h.button.click();
    assert.match(h.currentUrl(), /\?view=sales-chart$/);
    assert.equal(h.isPopoverOpen(), true);

    h.simulateBrowserBack();
    await flushMicrotasks();
    h.flushPendingToggles();

    assert.equal(h.isPopoverOpen(), false);
    assert.equal(h.root.hasAttribute("popover"), false);
    assert.equal(h.root.querySelectorAll(".live-view-zoom").length, 0);
    assert.equal(h.counts().backCalls, 0);
    assert.doesNotMatch(h.currentUrl(), /\?view=/);
  } finally {
    h.cleanup();
  }
});

test("a link to the view opens it, keeps an open one, and a link elsewhere closes it", async () => {
  const h = createHarness();
  const follow = async (query) => {
    h.window.history.pushState({ pageId: PAGE_ID }, "", `/p/${PAGE_ID}${query}`);
    h.window.dispatchEvent(new h.window.Event(FOCUS_LINK_EVENT));
    await flushMicrotasks();
  };
  try {
    await follow("?view=sales-chart");
    assert.equal(h.isPopoverOpen(), true);
    await follow("?thread=t1&view=sales-chart");
    assert.equal(h.isPopoverOpen(), true, "the same view stays open");
    assert.equal(h.root.querySelectorAll(".live-view-zoom").length, 1);
    await follow("?view=other-chart");
    h.flushPendingToggles();
    assert.equal(h.isPopoverOpen(), false);
    assert.match(h.currentUrl(), /\?view=other-chart$/);
    assert.equal(h.counts().backCalls, 0);
  } finally {
    h.cleanup();
  }
});

test("destroy() while open or closing removes popover synchronously without mutating history or stealing focus", async () => {
  // Destroy while open.
  const h1 = createHarness();
  try {
    h1.button.click();
    h1.outside.focus();
    assert.equal(h1.isPopoverOpen(), true);

    h1.controller.destroy();
    await flushMicrotasks();

    assert.equal(h1.isPopoverOpen(), false);
    assert.equal(h1.root.hasAttribute("popover"), false);
    assert.equal(h1.root.querySelectorAll(".live-view-zoom").length, 0);
    assert.equal(h1.activeObservers(), 0);
    assert.equal(h1.counts().backCalls, 0);
    assert.equal(h1.counts().scrollResets, 1);

    // Subsequent clicks after destroy are ignored.
    h1.button.click();
    assert.equal(h1.root.hasAttribute("popover"), false);
  } finally {
    h1.dom.window.close();
  }

  // Destroy while in closing state (between beforetoggle and toggle).
  const h2 = createHarness();
  try {
    h2.button.click();
    const toggleTask = await h2.simulateNativeLightDismiss({ nextFocus: h2.outside });
    assert.equal(h2.root.hasAttribute("popover"), true);

    h2.controller.destroy();
    toggleTask.fire();
    await flushMicrotasks();

    assert.equal(h2.root.hasAttribute("popover"), false);
    assert.equal(h2.doc.activeElement, h2.outside);
    assert.equal(h2.counts().scrollResets, 1, "teardown must not run a second time on destroy");
  } finally {
    h2.dom.window.close();
  }
});

test("showPopover() failure rolls back popover attribute and expanded DOM cleanly", () => {
  const h = createHarness({ throwOnShowPopover: true });
  try {
    h.button.click();
    assert.equal(h.root.hasAttribute("popover"), false);
    assert.equal(h.root.hasAttribute("role"), false);
    assert.equal(h.root.hasAttribute("aria-modal"), false);
    assert.equal(h.root.querySelectorAll(".live-view-zoom").length, 0);
    assert.equal(h.stage.style.getPropertyValue("--live-view-width"), "");
    assert.equal(h.button.getAttribute("aria-expanded"), "false");
  } finally {
    h.cleanup();
  }
});
