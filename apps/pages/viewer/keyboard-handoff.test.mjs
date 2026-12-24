import test from "node:test";
import assert from "node:assert/strict";
import { holdKeyboard } from "./keyboard-handoff.ts";

function fakeDocument({ phone, active }) {
  const made = [];
  const doc = {
    activeElement: active,
    defaultView: { matchMedia: () => ({ matches: phone }) },
    createElement: () => {
      const field = {
        style: {},
        attributes: {},
        focused: false,
        removed: false,
        setAttribute(name, value) {
          this.attributes[name] = value;
        },
        focus() {
          this.focused = true;
        },
        remove() {
          this.removed = true;
        },
      };
      made.push(field);
      return field;
    },
    body: { append() {} },
  };
  return { doc, made };
}
const editing = { isContentEditable: true, tagName: "WG-CONTENT" };

test("on a phone with a keyboard up, a stand-in field holds it until released", () => {
  const { doc, made } = fakeDocument({ phone: true, active: editing });
  const release = holdKeyboard(doc);
  assert.equal(made.length, 1);
  assert.equal(made[0].focused, true);
  assert.equal(made[0].attributes["aria-hidden"], undefined, "a focused field isn't hidden");
  assert.ok(made[0].attributes["aria-label"], "it has a name");
  assert.match(made[0].style.cssText, /font-size:16px/, "no zoom on focus");
  assert.equal(made[0].removed, false);
  release();
  assert.equal(made[0].removed, true);
});

test("a tap that means type here raises a keyboard on a phone, and only there", () => {
  const phone = fakeDocument({ phone: true, active: { tagName: "BUTTON" } });
  holdKeyboard(phone.doc, { open: true });
  assert.equal(phone.made[0]?.focused, true);
  const desktop = fakeDocument({ phone: false, active: { tagName: "BUTTON" } });
  holdKeyboard(desktop.doc, { open: true });
  assert.equal(desktop.made.length, 0);
});

test("nothing happens off phones or without a keyboard", () => {
  for (const options of [
    { phone: false, active: editing },
    { phone: true, active: { tagName: "BUTTON" } },
    { phone: true, active: null },
  ]) {
    const { doc, made } = fakeDocument(options);
    holdKeyboard(doc)();
    assert.equal(made.length, 0, JSON.stringify(options));
  }
});
