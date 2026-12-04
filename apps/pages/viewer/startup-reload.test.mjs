import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { enableStartupReload } from "./startup-reload.ts";

test("the head script reloads the shell even when its app never loads", () => {
  const { window } = new JSDOM("<!doctype html><body></body>", {
    url: "https://pages.test/p/shared?from=link#comment-1",
  });
  let reloads = 0;
  enableStartupReload(window.document, () => {
    reloads++;
  });
  // The shell is parsed after the head script runs.
  window.document.body.innerHTML =
    '<a href="" data-startup-reload><span>Reload this page</span></a>';
  const click = new window.MouseEvent("click", { bubbles: true, cancelable: true });
  window.document.querySelector("span").dispatchEvent(click);
  assert.equal(click.defaultPrevented, true);
  assert.equal(reloads, 1);
  assert.equal(window.location.href, "https://pages.test/p/shared?from=link#comment-1");

  for (const modifier of ["ctrlKey", "metaKey", "shiftKey", "altKey"]) {
    const event = new window.MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      [modifier]: true,
    });
    let preventedByReload;
    // Run after the delegated handler, recording its behavior before suppressing
    // jsdom's unimplemented native navigation.
    window.document.addEventListener(
      "click",
      (click) => {
        preventedByReload = click.defaultPrevented;
        click.preventDefault();
      },
      { once: true },
    );
    window.document.querySelector("a").dispatchEvent(event);
    assert.equal(preventedByReload, false);
    assert.equal(reloads, 1);
  }
  // The app replaces the shell; its own controls are not intercepted.
  window.document.body.innerHTML = "<button>Open a Page</button>";
  const other = new window.MouseEvent("click", { bubbles: true, cancelable: true });
  window.document.querySelector("button").dispatchEvent(other);
  assert.equal(other.defaultPrevented, false);
  assert.equal(reloads, 1);
  window.close();
});
