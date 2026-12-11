import { Elt, Node, Plot } from "wordgard/doc";
import { Correction } from "wordgard/state";
import { Decoration, InputRule, KeyBinding, Widget } from "wordgard/editor";
import { toggleList, listIsActive } from "wordgard/command";
import { history } from "wordgard/history";
import {
  ListItem,
  BulletList,
  OrderedList,
  Paragraph,
  TaskList,
  TaskChecked,
} from "./wordgard-model.ts";
import { ListItemIcon, parseIconParam } from "../model/icon-nodes.ts";
import { listIconMarker } from "./wordgard-icons.ts";

export type ChangeSpec = import("wordgard/doc").ChangeSet.Spec;
export type PlotTag = import("wordgard/doc").Plot.Tag;
export type PosPlot = import("wordgard/doc").Pos.Plot;
export type GardState = import("wordgard/state").GardState;
export type TransactionSpec = import("wordgard/state").Transaction.Spec;
export type Wordgard = import("wordgard/editor").Wordgard;

// Enter intentionally drops the checked mark. Normalize only local transactions
// so new items start unchecked and converting to prose/bullets removes task state.
export const normalizeTaskItems = Correction.onContent(
  [TaskList, BulletList, OrderedList],
  (position) => {
    const changes: ChangeSpec[] = [];
    let at = position.start;
    for (const item of position.node.content) {
      const checked = item.isPlot ? TaskChecked.isInSet(item.tag.marks) : null;
      const listIcon = item.isPlot ? ListItemIcon.isInSet(item.tag.marks) : null;
      if (position.node.type === TaskList.type && !checked)
        changes.push({ from: at, add: TaskChecked.of(false) });
      else if (position.node.type !== TaskList.type && checked)
        changes.push({ from: at, remove: checked });
      if (position.node.type !== BulletList.type && listIcon)
        changes.push({ from: at, remove: listIcon });
      at += item.length;
    }
    return changes.length ? changes : null;
  },
);

export function toggleTaskItem(editor: Wordgard, position: number): boolean {
  if (!editor.editable || editor.state.readOnly) return false;
  const node = editor.state.doc.nodeAt(position);
  const parent = editor.state.doc.resolve(position).parent;
  if (node?.type !== ListItem.type || parent?.node.type !== TaskList.type) return false;
  editor.dispatch({
    changes: { from: position, add: TaskChecked.of(node.mark(TaskChecked) !== true) },
    annotations: history.isolate.of(true),
    userEvent: "input.task.toggle",
  });
  return true;
}

const checkbox: Widget.Type<{ checked: boolean; readOnly: boolean }> = Widget.define({
  eq: (a, b) => a.checked === b.checked && a.readOnly === b.readOnly,
  render(value, editor) {
    const label = document.createElement("label");
    label.className = "wordgard-task-control wordgard-widget";
    const input = label.appendChild(document.createElement("input"));
    input.type = "checkbox";
    input.checked = value.checked;
    // The property doesn't serialize; the attribute draws the same box in a
    // copy of this DOM (the card shell's rasterizer clones it).
    input.toggleAttribute("checked", value.checked);
    input.disabled = value.readOnly;
    input.setAttribute("aria-label", "Task complete");
    input.addEventListener("change", () => {
      // Re-resolve after peer edits; neither a cached position nor widget value
      // is authoritative when this event runs.
      const li = label.closest("li");
      const current = li ? editor.nodeFromDOM(li) : null;
      if (!current || !toggleTaskItem(editor, current.pos)) {
        input.checked = value.checked;
        return;
      }
      const nextInput = editor.nodeDOM(current.pos)?.querySelector('input[type="checkbox"]') as
        | HTMLInputElement
        | null
        | undefined;
      nextInput?.focus();
    });
    return label;
  },
  propagateEvent: false,
});

const taskPresentation = Decoration.Tag.shape.derived(ListItem.type, (state) => {
  const readOnly = state.readOnly;
  return (tag) => {
    const checked = TaskChecked.isInSet(tag.marks);
    if (checked) {
      return Elt.mk("li", { class: "wordgard-task-item", "data-checked": String(checked.value) }, [
        checkbox.of({ checked: Boolean(checked.value), readOnly }),
        Elt.mk("div", { class: "wordgard-task-content" }, [0]),
      ]);
    }
    const listIcon = ListItemIcon.isInSet(tag.marks);
    const parsed = listIcon ? parseIconParam(listIcon.value) : null;
    if (parsed) {
      return Elt.mk(
        "li",
        {
          class: "wordgard-icon-item",
          "data-list-icon": parsed.name,
          ...(parsed.color ? { "data-list-icon-color": parsed.color } : {}),
        },
        [listIconMarker.of(parsed.name), Elt.mk("div", { class: "wordgard-icon-content" }, [0])],
      );
    }
    return Elt.mk("li", [0]);
  };
});

export const taskListInputRule = InputRule.define({
  expr: /^ ?(?:[-+*] )?\[([ xX])\] $/,
  apply(state, match) {
    if (state.readOnly) return null;
    const { from, to } = match[0];
    if (from.textblockParent?.node.type.hasRole(Node.Role.Code)) return null;
    const trimmed = state.update({ changes: { from: from.pos, to: to.pos } });
    let next = trimmed.state;
    let changes = trimmed.changes;
    if (!listIsActive(TaskList)(next)) {
      const spec = toggleList({ state: next }, TaskList);
      if (!spec) return null;
      const wrapped = next.update(spec);
      changes = changes.compose(wrapped.changes);
      next = wrapped.state;
    }
    const item = next.sel.head.matchingParent((node) => node.type === ListItem.type);
    if (!item || item.parent?.node.type !== TaskList.type) return null;
    const marked = next.update({
      changes: {
        from: item.before,
        add: TaskChecked.of(match[1]?.text.toLowerCase() === "x"),
      },
    });
    return {
      changes: changes.compose(marked.changes),
      selection: marked.state.selection,
      annotations: history.isolate.of(true),
      userEvent: "input.task.create",
    };
  },
});

// A list item’s label is its first paragraph. Checkboxes retain native Tab/Space,
// and other blocks inside the item keep their own keyboard behavior.

function listItemAtCaret(state: GardState): PosPlot | null {
  if (state.readOnly || !state.selection.isCursor) return null;
  const label = state.sel.head.textblockParent;
  if (label?.node.type !== Paragraph.type || !label.isFirst) return null;
  const item = label.parent;
  return item?.node.type === ListItem.type ? item : null;
}

// Extend a trailing list of the same kind if it exists, otherwise open one before the
// item's closing tag. All label text and task markers stay in the document.

function openChildList(item: Plot, after: number, tag: PlotTag): ChangeSpec {
  return item.content.at(-1)?.type === tag.type
    ? { from: after - 2, to: after }
    : { from: after - 1, to: after, insert: [tag] };
}

export function indentListItem({ state }: { state: GardState }): false | TransactionSpec {
  const item = listItemAtCaret(state);
  if (!item?.previousSibling || !item.previousSibling.isPlot || !item.parent) return false;
  const listTag = item.parent.node.type.default;
  if (!listTag) return false;
  return {
    changes: [
      openChildList(item.previousSibling, item.before, listTag),
      { from: item.after, insert: [Plot.End, Plot.End] },
    ],
    scrollIntoView: true,
    userEvent: "input.indent",
  };
}

export function outdentListItem({ state }: { state: GardState }): false | TransactionSpec {
  const item = listItemAtCaret(state);
  const list = item?.parent;
  if (
    !item ||
    !list ||
    list.parent?.node.type !== ListItem.type ||
    list.parent.parent?.node.type !== list.node.type
  )
    return false;
  // Moving an item past its parent's later blocks would reorder native text
  // and detach passage comments. Leave Shift+Tab to the browser there.
  if (!list.isLast) return false;
  // Close the parent before this item. Later siblings become this item's
  // children, preserving the reading order of the outline.

  let before: ChangeSpec = { from: item.before, insert: [Plot.End, Plot.End] };
  if (item.isFirst) {
    // A list may be its parent item's only content. Remove that empty
    // wrapper when promoting its first child.
    before = list.isFirst
      ? { from: list.parent.before, to: item.before }
      : { from: list.before, to: item.before, insert: [Plot.End] };
  }
  const listTag = list.node.type.default;
  if (item.nextSibling && !listTag) return false;
  const after =
    item.nextSibling && listTag
      ? openChildList(item.node, item.after, listTag)
      : { from: item.after, to: list.parent.after };
  return { changes: [before, after], scrollIntoView: true, userEvent: "input.outdent" };
}

export const taskLists = () => [
  normalizeTaskItems,
  taskPresentation,
  taskListInputRule,
  KeyBinding.of({ key: "Tab", run: indentListItem, allowDefault: true }),
  KeyBinding.of({ key: "Shift-Tab", run: outdentListItem, allowDefault: true }),
];
