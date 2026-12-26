import assert from "node:assert/strict";
import { test } from "node:test";
import {
  HISTORY_COMMANDS,
  LIST_COMMANDS,
  MARK_COMMANDS,
  SELECTION_COMMANDS,
  TABLE_ACTIONS,
  TEXT_STYLES,
  STYLE_LABELS,
  commandEnabled,
  insertCommands,
  styleEnabled,
  styleName,
  toggles,
} from "./format-commands.ts";

const names = (commands) => commands.map(([name]) => name);
const every = [
  ...MARK_COMMANDS,
  ...LIST_COMMANDS,
  ...HISTORY_COMMANDS,
  ...SELECTION_COMMANDS,
  ...insertCommands(null),
  ...TABLE_ACTIONS,
];

test("a command has one label and one icon wherever it shows", () => {
  const seen = new Map();
  for (const [name, label, Icon] of every) {
    const first = seen.get(name) ?? [label, Icon];
    seen.set(name, first);
    assert.deepEqual([label, Icon], first, name);
  }
});

test("nothing applies to a read-only editor", () => {
  for (const name of [...new Set(names(every)), "colors"])
    assert.equal(commandEnabled(name, { undo: true, redo: true, link: true }, false), false, name);
  assert.equal(styleEnabled({}, false), false);
});

test("history follows what there is to undo and redo, whatever is selected", () => {
  for (const format of [{}, { atom: "image" }, { nodeSelected: true }, { codeBlock: true }]) {
    assert.equal(commandEnabled("undo", { ...format, undo: true }, true), true);
    assert.equal(commandEnabled("undo", format, true), false);
    assert.equal(commandEnabled("redo", { ...format, redo: true }, true), true);
    assert.equal(commandEnabled("redo", format, true), false);
  }
});

test("Link needs a selection the editor can link", () => {
  assert.equal(commandEnabled("link", {}, true), false);
  assert.equal(commandEnabled("link", { link: true }, true), true);
});

test("a code block takes no marks, colors or links", () => {
  const format = { codeBlock: true, link: true };
  for (const name of ["bold", "italic", "strike", "code", "colors", "link"])
    assert.equal(commandEnabled(name, format, true), false, name);
  for (const name of ["bullet", "ordered", "task", "image", "table"])
    assert.equal(commandEnabled(name, format, true), true, name);
});

test("with a node selected only the image and history apply", () => {
  for (const format of [{ atom: "dataframe" }, { atom: "image" }, { nodeSelected: true }]) {
    const on = [...new Set(names(every)), "colors"].filter((name) =>
      commandEnabled(name, { ...format, link: true, table: true, undo: true }, true),
    );
    assert.deepEqual(on.sort(), ["image", "undo"]);
    assert.equal(styleEnabled(format, true), false);
  }
});

test("inside a table, Insert offers the row and column actions in place of Insert table", () => {
  assert.deepEqual(names(insertCommands({})), ["image", "table", "link"]);
  assert.deepEqual(names(insertCommands({ table: true })), [
    "image",
    ...names(TABLE_ACTIONS),
    "column-key",
    "link",
  ]);
  const label = (keyColumn) =>
    insertCommands({ table: true, keyColumn }).find(([name]) => name === "column-key")[1];
  assert.equal(label(false), "Use column as row key");
  assert.equal(label(true), "Stop using column as row key");
  for (const name of names(TABLE_ACTIONS))
    assert.equal(commandEnabled(name, { table: true }, true), true, name);
  assert.equal(commandEnabled("table", { table: true }, true), false);
  // A cell keeps its paragraph style.
  assert.equal(styleEnabled({ table: true }, true), false);
  assert.equal(styleEnabled({}, true), true);
});

test("marks and lists show as pressed; Link, colors and history act once", () => {
  for (const name of names([...MARK_COMMANDS, ...LIST_COMMANDS]))
    assert.equal(toggles(name), true, name);
  for (const name of ["link", "colors", "undo", "redo"]) assert.equal(toggles(name), false, name);
});

test("every text style has a short label that starts its accessible name", () => {
  for (const [value, label] of TEXT_STYLES) {
    assert.ok(STYLE_LABELS[value], value);
    assert.ok(styleName(value, label).startsWith(STYLE_LABELS[value]), value);
  }
  assert.equal(styleName("h1", "Heading 1"), "H1, Heading 1");
  assert.equal(styleName("quote", "Quote"), "Quote");
});
