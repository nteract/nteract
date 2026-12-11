import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { GardState } from "wordgard/state";
import { Wordgard } from "wordgard/editor";
import { parseAgentMarkdown } from "../model/markdown-import.ts";
import { iconShapes } from "./wordgard-icons.ts";
import { taskLists } from "./wordgard-task-lists.ts";

test("Wordgard renders inline Lucide SVGs and swappable list item icon markers", (t) => {
  const dom = new JSDOM("<div id='mount'></div>", {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  const saved = new Map();
  for (const name of [
    "window",
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "SVGElement",
    "Text",
    "Range",
    "Selection",
    "DocumentFragment",
    "MutationObserver",
    "getComputedStyle",
    "requestAnimationFrame",
    "customElements",
    "Event",
    "CustomEvent",
  ]) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value: dom.window[name],
    });
  }
  t.after(() => {
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });

  const md = [
    "Status: :icon[check-circle-2]{color=success} Live and :icon[database] SQL.",
    "",
    "- :icon[shield-check]{color=success} Auth verified",
    "- :icon[alert-triangle]{color=warning} Partial Q4",
    "- Standard bullet",
  ].join("\n");

  const doc = parseAgentMarkdown(md);
  const state = GardState.create({
    doc,
    readOnly: true,
    config: [...iconShapes, taskLists()],
  });
  const mount = document.getElementById("mount");
  const editor = new Wordgard({ state, parent: mount });
  t.after(() => editor.dom.remove());

  const inlineIcons = [...mount.querySelectorAll("span.pages-icon")];
  assert.equal(inlineIcons.length, 2);
  assert.equal(inlineIcons[0].getAttribute("data-pages-icon"), "circle-check");
  assert.equal(inlineIcons[0].getAttribute("data-pages-icon-color"), "success");
  assert.equal(inlineIcons[0].getAttribute("role"), "img");
  assert.ok(inlineIcons[0].querySelector("svg[viewBox='0 0 24 24']"));
  assert.equal(inlineIcons[1].getAttribute("data-pages-icon"), "database");
  assert.equal(inlineIcons[1].getAttribute("data-pages-icon-color"), null);

  const iconItems = [...mount.querySelectorAll("li.wordgard-icon-item")];
  assert.equal(iconItems.length, 2);
  assert.equal(iconItems[0].getAttribute("data-list-icon"), "shield-check:success");
  assert.equal(iconItems[0].getAttribute("data-list-icon-color"), "success");
  assert.ok(iconItems[0].querySelector(".wordgard-icon-marker svg[viewBox='0 0 24 24']"));
  assert.equal(iconItems[1].getAttribute("data-list-icon"), "triangle-alert:warning");
  assert.equal(iconItems[1].getAttribute("data-list-icon-color"), "warning");

  const allItems = [...mount.querySelectorAll("li")];
  assert.equal(allItems.length, 3);
  assert.equal(allItems[2].classList.contains("wordgard-icon-item"), false);
});
