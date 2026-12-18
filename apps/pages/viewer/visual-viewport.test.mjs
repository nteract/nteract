import test from "node:test";
import assert from "node:assert/strict";
import { TestScheduler } from "rxjs/testing";
import {
  CARET_SETTLE_MS,
  KEYBOARD_MIN_HEIGHT,
  caretCovered,
  caretPhase,
  isEditable,
  trackVisualViewport,
  fixedLayoutHeight,
  pageShell,
  viewportInsets,
} from "./visual-viewport.ts";

// iPhone 13: 844px layout viewport. The keyboard and its accessory row cover
// 380px, leaving a 464px visual viewport.
const L = 844;
const docked = { top: 0, bottom: 0, keyboard: 0, height: L };
const follows = (top, bottom, keyboard, height) => ({ top, bottom, keyboard, height });

// Every visual viewport shape a phone produces, and where the bars go while
// reading (nothing editable focused) and while editing.
const shapes = [
  ["no keyboard", { offsetTop: 0, height: L }, docked, docked],
  ["keyboard up", { offsetTop: 0, height: 464 }, follows(0, 380, 380, 464)],
  [
    "keyboard up, Safari panned 120px to show the caret",
    { offsetTop: 120, height: 464 },
    follows(120, 260, 380, 464),
  ],
  [
    "keyboard up, panned to the layout viewport's bottom",
    { offsetTop: 380, height: 464 },
    follows(380, 0, 380, 464),
  ],
  [
    "keyboard up, fractional pan offset",
    { offsetTop: 120.33, height: 464 },
    follows(120, 260, 380, 464),
  ],
  [
    "Safari's toolbars collapsed (visual viewport taller)",
    { offsetTop: 0, height: 914 },
    docked,
    docked,
  ],
  ["Chrome's URL bar showing", { offsetTop: 0, height: L - 56 }, docked, follows(0, 56, 56, 788)],
  [
    "a stale offset after the keyboard closed",
    { offsetTop: 24, height: L - 24 },
    docked,
    follows(24, 0, 24, 820),
  ],
  [
    "a hardware keyboard's shortcut strip",
    { offsetTop: 0, height: L - 54 },
    docked,
    follows(0, 54, 54, 790),
  ],
  ["rubber-band overscroll", { offsetTop: -40, height: L }, docked, docked],
  ["scale drift while unzoomed", { offsetTop: 0, height: L / 1.004, scale: 1.004 }, docked, docked],
  [
    "pinch zoom, no keyboard",
    { offsetTop: 300, height: L / 2, scale: 2 },
    follows(300, 122, 0, 422),
  ],
  [
    "pinch zoom, panned to the top",
    { offsetTop: 0, height: L / 2, scale: 2 },
    follows(0, 422, 0, 422),
  ],
  [
    "pinch zoom with the keyboard up",
    { offsetTop: 100, height: 232, scale: 2 },
    follows(100, 512, 380, 232),
  ],
  [
    "the smallest keyboard",
    { offsetTop: 0, height: L - KEYBOARD_MIN_HEIGHT },
    follows(0, KEYBOARD_MIN_HEIGHT, KEYBOARD_MIN_HEIGHT, L - KEYBOARD_MIN_HEIGHT),
  ],
  [
    "just short of a keyboard",
    { offsetTop: 0, height: L - KEYBOARD_MIN_HEIGHT + 1 },
    docked,
    follows(0, KEYBOARD_MIN_HEIGHT - 1, KEYBOARD_MIN_HEIGHT - 1, L - KEYBOARD_MIN_HEIGHT + 1),
  ],
  ["missing offset", { height: 464 }, docked, docked],
  ["NaN offset", { offsetTop: NaN, height: 464 }, docked, docked],
  ["zero height", { offsetTop: 0, height: 0 }, docked, docked],
  ["zero scale", { offsetTop: 0, height: 464, scale: 0 }, docked, docked],
];

for (const [name, visualViewport, reading, editing = reading] of shapes) {
  test(`insets while reading: ${name}`, () => {
    assert.deepEqual(viewportInsets({ visualViewport, layoutHeight: L }), reading);
  });
  test(`insets while editing: ${name}`, () => {
    assert.deepEqual(viewportInsets({ visualViewport, layoutHeight: L, editing: true }), editing);
  });
}

test("zoomed in, the bar and menus stay inside the visual viewport", () => {
  for (const editing of [false, true])
    for (const [offsetTop, scale] of [
      [300, 2],
      [0, 2],
      [422, 2],
      [150.5, 1.5],
      [30, 1.1],
    ]) {
      const visualViewport = { offsetTop, height: L / scale, scale };
      const insets = viewportInsets({ visualViewport, layoutHeight: L, editing });
      const shown = { top: offsetTop, bottom: offsetTop + L / scale };
      // The header hangs from --vv-top, the bar sits on L - --vv-bottom, and
      // menus cap their height at --vv-height.
      assert.ok(Math.abs(insets.top - shown.top) <= 0.5, JSON.stringify({ insets, shown }));
      assert.ok(Math.abs(L - insets.bottom - shown.bottom) <= 1, JSON.stringify({ insets, shown }));
      assert.ok(insets.height <= Math.round(L / scale), JSON.stringify({ insets, shown }));
      assert.equal(insets.top + insets.height + insets.bottom, L);
    }
});

test("editable elements are content, text fields and selects", () => {
  const el = (tagName, extra = {}) => ({ tagName, matches: () => false, ...extra });
  const button = { tagName: "INPUT", matches: () => true };
  assert.equal(isEditable(null), false);
  assert.equal(isEditable(el("DIV")), false);
  assert.equal(isEditable(el("BUTTON")), false);
  assert.equal(isEditable(button), false);
  assert.equal(isEditable(el("DIV", { isContentEditable: true })), true);
  assert.equal(isEditable(el("TEXTAREA")), true);
  assert.equal(isEditable(el("SELECT")), true);
  assert.equal(isEditable(el("INPUT")), true);
});

test("insets without a visual viewport or layout height stay at zero", () => {
  assert.deepEqual(viewportInsets({ visualViewport: null, layoutHeight: L }), docked);
  assert.deepEqual(viewportInsets({}), { top: 0, bottom: 0, keyboard: 0, height: 0 });
});

test("panning with the keyboard up moves the edges but not the keyboard height", () => {
  const pans = [0, 60.5, 190, 379.7, 380].map((offsetTop) =>
    viewportInsets({ visualViewport: { offsetTop, height: 464 }, layoutHeight: L }),
  );
  assert.deepEqual(new Set(pans.map((insets) => insets.keyboard)), new Set([380]));
  for (const insets of pans) assert.equal(insets.top + insets.bottom + insets.height, L);
});

class FakeViewport extends EventTarget {
  offsetTop = 0;
  height = L;
}

function fakeRoot() {
  const props = new Map();
  const writes = [];
  return {
    props,
    writes,
    root: {
      clientHeight: L,
      style: {
        setProperty: (name, value) => {
          writes.push(name);
          props.set(name, value);
        },
        removeProperty: (name) => props.delete(name),
      },
    },
  };
}
const frame = () => new Promise((resolve) => setTimeout(resolve, 50));

test("the tracker keeps CSS variables current and cleans up", async () => {
  globalThis.requestAnimationFrame ??= (fn) => setTimeout(() => fn(Date.now()), 0);
  globalThis.cancelAnimationFrame ??= (id) => clearTimeout(id);
  const { props, root } = fakeRoot();
  const viewport = new FakeViewport();
  const stop = trackVisualViewport({ visualViewport: viewport, document: {} }, root);
  assert.equal(props.get("--vv-bottom"), "0px");
  assert.equal(props.get("--vv-keyboard"), "0px");
  viewport.height = 464;
  viewport.offsetTop = 40;
  viewport.dispatchEvent(new Event("resize"));
  await frame();
  assert.equal(props.get("--vv-top"), "40px");
  assert.equal(props.get("--vv-bottom"), "340px");
  assert.equal(props.get("--vv-keyboard"), "380px");
  assert.equal(props.get("--vv-height"), "464px");
  stop();
  for (const name of ["--vv-top", "--vv-bottom", "--vv-keyboard", "--vv-height"])
    assert.equal(props.has(name), false, name);
});

test("without a keyboard, scrolling the visual viewport writes nothing", async () => {
  globalThis.requestAnimationFrame ??= (fn) => setTimeout(() => fn(Date.now()), 0);
  globalThis.cancelAnimationFrame ??= (id) => clearTimeout(id);
  const { props, writes, root } = fakeRoot();
  const viewport = new FakeViewport();
  const stop = trackVisualViewport({ visualViewport: viewport, document: {} }, root);
  const initial = writes.length;
  // Safari's toolbars collapse and come back, then a stale offset arrives.
  for (const [offsetTop, height] of [
    [0, 880],
    [0, 914],
    [0, L],
    [24, L - 24],
    [0, L],
  ]) {
    viewport.offsetTop = offsetTop;
    viewport.height = height;
    viewport.dispatchEvent(new Event("scroll"));
    await frame();
  }
  // The phone shell's height is the visible height, so it alone is rewritten.
  assert.deepEqual(new Set(writes.slice(initial)), new Set(["--page-shell-height"]));
  assert.equal(props.get("--page-shell-top"), "0px");
  assert.equal(props.get("--vv-top"), "0px");
  assert.equal(props.get("--vv-bottom"), "0px");
  stop();
});

test("while iOS pans with the keyboard up, only the edges change", async () => {
  globalThis.requestAnimationFrame ??= (fn) => setTimeout(() => fn(Date.now()), 0);
  globalThis.cancelAnimationFrame ??= (id) => clearTimeout(id);
  const { writes, root } = fakeRoot();
  const viewport = new FakeViewport();
  viewport.height = 464;
  const stop = trackVisualViewport({ visualViewport: viewport, document: {} }, root);
  writes.length = 0;
  for (const offsetTop of [40, 80, 120]) {
    viewport.offsetTop = offsetTop;
    viewport.dispatchEvent(new Event("scroll"));
    await frame();
  }
  assert.deepEqual(new Set(writes), new Set(["--vv-top", "--vv-bottom", "--page-shell-top"]));
  stop();
});

class FakeDocument extends EventTarget {
  activeElement = null;
}

test("focus decides whether a short strip moves the bar", async () => {
  globalThis.requestAnimationFrame ??= (fn) => setTimeout(() => fn(Date.now()), 0);
  globalThis.cancelAnimationFrame ??= (id) => clearTimeout(id);
  const { props, root } = fakeRoot();
  const viewport = new FakeViewport();
  const doc = new FakeDocument();
  // A hardware keyboard's shortcut strip covers 54px.
  viewport.height = L - 54;
  const stop = trackVisualViewport({ visualViewport: viewport, document: doc }, root);
  assert.equal(props.get("--vv-bottom"), "0px");
  doc.activeElement = { tagName: "DIV", isContentEditable: true };
  doc.dispatchEvent(new Event("focusin"));
  await frame();
  assert.equal(props.get("--vv-bottom"), "54px");
  assert.equal(props.get("--vv-keyboard"), "54px");
  assert.equal(props.get("--vv-height"), "790px");
  doc.activeElement = null;
  doc.dispatchEvent(new Event("focusout"));
  await frame();
  assert.equal(props.get("--vv-bottom"), "0px");
  assert.equal(props.get("--vv-height"), `${L}px`);
  stop();
});

test("pinch zoom keeps the bar and menus inside the visual viewport", async () => {
  globalThis.requestAnimationFrame ??= (fn) => setTimeout(() => fn(Date.now()), 0);
  globalThis.cancelAnimationFrame ??= (id) => clearTimeout(id);
  const { props, root } = fakeRoot();
  const viewport = new FakeViewport();
  const stop = trackVisualViewport(
    { visualViewport: viewport, document: new FakeDocument() },
    root,
  );
  Object.assign(viewport, { offsetTop: 300, height: L / 2, scale: 2 });
  viewport.dispatchEvent(new Event("resize"));
  await frame();
  // Visible from 300px to 722px: the header at 300, the bar's bottom at 722.
  assert.equal(props.get("--vv-top"), "300px");
  assert.equal(L - parseInt(props.get("--vv-bottom")), 722);
  assert.equal(props.get("--vv-height"), "422px");
  stop();
});

test("without a visual viewport the height falls back to CSS", () => {
  const { props, root } = fakeRoot();
  const stop = trackVisualViewport({ visualViewport: undefined, document: {} }, root);
  assert.equal(props.has("--vv-height"), false);
  assert.equal(props.get("--vv-bottom"), "0px");
  stop();
});

test("only a keyboard opening makes a settled caret settle again", () => {
  const under = KEYBOARD_MIN_HEIGHT - 1,
    over = KEYBOARD_MIN_HEIGHT;
  for (const [phase, type, keyboard, next] of [
    ["settling", "measured", 0, "settling"],
    ["settling", "measured", over, "settling"],
    ["settling", "settled", under, "keyboard-closed"],
    ["settling", "settled", over, "keyboard-open"],
    ["keyboard-closed", "measured", under, "keyboard-closed"],
    ["keyboard-closed", "measured", over, "settling"],
    ["keyboard-closed", "settled", under, "keyboard-closed"],
    ["keyboard-closed", "settled", over, "keyboard-open"],
    ["keyboard-open", "measured", under, "keyboard-closed"],
    ["keyboard-open", "measured", over, "keyboard-open"],
    ["keyboard-open", "settled", under, "keyboard-closed"],
    ["keyboard-open", "settled", over, "keyboard-open"],
  ])
    assert.equal(
      caretPhase(phase, { type, keyboard }),
      next,
      `${phase} + ${type} at ${keyboard}px`,
    );
});

/** Runs caretCovered in virtual time. `steps` are [ms, visible height];
 * returns the times it emitted. */
function caretReveals(steps, until = 3000) {
  const viewport = Object.assign(new EventTarget(), { offsetTop: 0, height: L, scale: 1 });
  const win = {
    visualViewport: viewport,
    document: { documentElement: { clientHeight: L } },
  };
  const scheduler = new TestScheduler(() => {});
  const times = [];
  scheduler.run(() => {
    for (const [at, height] of steps)
      scheduler.schedule(() => {
        const event = height === viewport.height ? "scroll" : "resize";
        viewport.height = height;
        viewport.dispatchEvent(new Event(event));
      }, at);
    const subscription = caretCovered(win, scheduler).subscribe(() => times.push(scheduler.now()));
    scheduler.schedule(() => subscription.unsubscribe(), until);
  });
  return times;
}

test("the caret is revealed once the bar appears and once the keyboard settles", () => {
  assert.deepEqual(caretReveals([]), [CARET_SETTLE_MS], "no keyboard");
  assert.deepEqual(
    caretReveals([[400, 464]]),
    [CARET_SETTLE_MS, 400 + CARET_SETTLE_MS],
    "a keyboard that opens after the bar",
  );
  assert.deepEqual(
    caretReveals([
      [50, 700],
      [100, 464],
      [160, 464],
    ]),
    [160 + CARET_SETTLE_MS],
    "a keyboard that animates and pans while the bar appears",
  );
});

test("scrolling away from the caret with the keyboard open is left alone", () => {
  assert.deepEqual(
    caretReveals([
      [50, 464],
      [1000, 464],
      [1200, 420],
      [1400, 464],
    ]),
    [50 + CARET_SETTLE_MS],
  );
  assert.deepEqual(
    caretReveals([
      [50, 464],
      [1000, L],
      [2000, 464],
    ]),
    [50 + CARET_SETTLE_MS, 2000 + CARET_SETTLE_MS],
    "closing and reopening the keyboard reveals it again",
  );
});

test("the fixed layout height comes from a hidden fixed element, not the root", () => {
  let made = 0;
  let height = 862;
  const doc = {
    createElement: () => {
      made += 1;
      return {
        style: {},
        setAttribute() {},
        getBoundingClientRect: () => ({ height }),
      };
    },
    body: { append() {} },
  };
  // Chrome on iOS: the root stays 772 tall while fixed elements get 862.
  assert.equal(fixedLayoutHeight(doc, 772), 862);
  height = 772;
  assert.equal(fixedLayoutHeight(doc, 772), 772);
  assert.equal(made, 1, "one ruler per document");
  height = 0;
  assert.equal(fixedLayoutHeight(doc, 772), 772, "an unmeasured ruler falls back");
  assert.equal(fixedLayoutHeight(null, 640), 640);
  assert.equal(fixedLayoutHeight({}, 640), 640);
});

test("a bar placed from the fixed layout height sits on the keyboard in Chrome on iOS", () => {
  // Measured on an iPhone: root 772, fixed area 862, visible 444 from the top.
  const insets = viewportInsets({
    visualViewport: { offsetTop: 0, height: 444, scale: 1 },
    layoutHeight: 862,
    editing: true,
  });
  assert.equal(862 - insets.bottom, 444, "bottom: 0 lifted by the inset ends at the visible edge");
});

test("the phone shell is the visible area, and the whole layout when zoomed", () => {
  // Keyboard up: the shell ends at the keyboard.
  assert.deepEqual(
    pageShell({ visualViewport: { offsetTop: 0, height: 422, scale: 1 }, layoutHeight: 772 }),
    { top: 0, height: 422 },
  );
  // Chrome on iOS with its toolbars showing: fixed elements get 862, 772 shows.
  assert.deepEqual(
    pageShell({ visualViewport: { offsetTop: 0, height: 772, scale: 1 }, layoutHeight: 862 }),
    { top: 0, height: 772 },
  );
  // iOS panned the window anyway: the shell follows.
  assert.deepEqual(
    pageShell({ visualViewport: { offsetTop: 31.4, height: 422, scale: 1 }, layoutHeight: 772 }),
    { top: 31, height: 422 },
  );
  // A bounce past the top doesn't pull the shell off screen.
  assert.equal(
    pageShell({ visualViewport: { offsetTop: -28, height: 422, scale: 1 }, layoutHeight: 772 }).top,
    0,
  );
  assert.deepEqual(
    pageShell({ visualViewport: { offsetTop: 200, height: 386, scale: 2 }, layoutHeight: 772 }),
    { top: 0, height: 772 },
  );
  assert.deepEqual(pageShell({ visualViewport: null, layoutHeight: 772 }), { top: 0, height: 772 });
});
