import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { GardState, GardSelection } from "wordgard/state";
import { Wordgard } from "wordgard/editor";
import { Command, toggleList } from "wordgard/command";
import { bulletList, orderedList } from "wordgard/schema";
import { OrderedList, TaskList, schema } from "./wordgard-model.ts";
import { parseAgentMarkdown } from "../model/markdown-import.ts";
import { ListItemIcon } from "../model/icon-nodes.ts";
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
    'Status: <Icon name="check-circle-2" color="success" /> Live and <Icon name="database" /> SQL.',
    "",
    '- <Icon name="shield-check" color="success" /> Auth verified',
    '- <Icon name="alert-triangle" color="warning" /> Partial Q4',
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

test("converting an icon bullet list to an ordered list or task list strips ListItemIcon locally", () => {
  const doc = parseAgentMarkdown('- <Icon name="shield-check" color="success" /> Auth verified');
  const makeTarget = () => {
    let next = GardState.create({
      doc,
      schema,
      selection: GardSelection.cursor(4),
      config: [bulletList(), orderedList(), ...iconShapes, taskLists()],
    });
    return {
      get state() {
        return next;
      },
      dispatch(spec) {
        next = next.update(spec).state;
      },
    };
  };

  const ordered = makeTarget();
  assert.equal(Command.dispatch(ordered, toggleList, OrderedList.of(1)), true);
  assert.equal(ordered.state.doc.content[0].type, OrderedList);
  assert.equal(ListItemIcon.isInSet(ordered.state.doc.content[0].content[0].tag.marks), null);

  const task = makeTarget();
  assert.equal(Command.dispatch(task, toggleList, TaskList), true);
  assert.equal(task.state.doc.content[0].type, TaskList.type);
  assert.equal(ListItemIcon.isInSet(task.state.doc.content[0].content[0].tag.marks), null);
});
