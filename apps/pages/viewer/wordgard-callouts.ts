// Editable Callout container rendering, input rule, and tone/icon picker
// widget for Wordgard.
import { Elt, Plot } from "wordgard/doc";
import { unwrapBlock, wrapBlock } from "wordgard/command";
import { Decoration, InputRule, Widget, type Wordgard } from "wordgard/editor";
import { history } from "wordgard/history";
import { GardState } from "wordgard/state";
import { Paragraph } from "wordgard/types";
import {
  CALLOUT_DEFAULT_ICON,
  CALLOUT_TONES,
  Callout,
  CalloutIconMark,
  CalloutToneMark,
  calloutTag,
  resolvedCalloutIcon,
  type CalloutTone,
} from "../model/callout-nodes.ts";
import { buildIconSvg } from "./wordgard-icons.ts";

const TONE_LABELS: Readonly<Record<CalloutTone, string>> = Object.freeze({
  neutral: "Neutral",
  info: "Info",
  success: "Success",
  warning: "Warning",
  destructive: "Destructive",
  accent: "Accent",
});

const QUICK_ICONS = [
  "lightbulb",
  "flame",
  "bookmark",
  "sparkles",
  "shield-alert",
  "clock",
  "flag",
  "check",
] as const;

const INPUT_TONE_ALIASES: Readonly<Record<string, CalloutTone>> = Object.freeze({
  neutral: "neutral",
  info: "info",
  success: "success",
  warn: "warning",
  warning: "warning",
  error: "destructive",
  destructive: "destructive",
  accent: "accent",
});

export function updateCalloutTone(editor: Wordgard, position: number, tone: CalloutTone): boolean {
  if (!editor.editable || editor.state.readOnly) return false;
  const node = editor.state.doc.nodeAt(position);
  if (!node?.isPlot || node.type !== Callout.type) return false;
  const existing = CalloutToneMark.isInSet(node.tag.marks);
  const current = existing?.value ?? "neutral";
  if (current === tone) return false;
  editor.dispatch({
    changes:
      tone === "neutral"
        ? { from: position, remove: existing! }
        : { from: position, add: CalloutToneMark.of(tone) },
    annotations: history.isolate.of(true),
    userEvent: "input.callout.tone",
  });
  return true;
}

export function updateCalloutIcon(
  editor: Wordgard,
  position: number,
  icon: string | null,
): boolean {
  if (!editor.editable || editor.state.readOnly) return false;
  const node = editor.state.doc.nodeAt(position);
  if (!node?.isPlot || node.type !== Callout.type) return false;
  const existing = CalloutIconMark.isInSet(node.tag.marks);
  if ((existing?.value ?? null) === icon) return false;
  editor.dispatch({
    changes:
      icon === null
        ? { from: position, remove: existing! }
        : { from: position, add: CalloutIconMark.of(icon) },
    annotations: history.isolate.of(true),
    userEvent: "input.callout.icon",
  });
  return true;
}

export function toggleCallout(target: { state: GardState }) {
  return unwrapBlock(target, Callout.type) || wrapBlock(target, Callout);
}

export function unwrapCallout(editor: Wordgard, position: number): boolean {
  if (!editor.editable || editor.state.readOnly) return false;
  const node = editor.state.doc.nodeAt(position);
  if (!node?.isPlot || node.type !== Callout.type) return false;
  editor.dispatch({
    changes: [
      { from: position, to: position + 1 },
      { from: position + node.length - 1, to: position + node.length },
    ],
    annotations: history.isolate.of(true),
    userEvent: "input.callout.unwrap",
  });
  return true;
}

let activeMenu: { el: HTMLDivElement; anchor: HTMLButtonElement; close: () => void } | null = null;

function closeActiveMenu() {
  activeMenu?.close();
}

function openCalloutMenu(
  anchor: HTMLButtonElement,
  editor: Wordgard,
  currentTone: CalloutTone,
  currentIcon: string | null,
) {
  if (activeMenu?.anchor === anchor) {
    closeActiveMenu();
    return;
  }
  closeActiveMenu();

  const initialContainer = anchor.closest('[data-pages-callout="true"]');
  const initialNode = initialContainer ? editor.nodeFromDOM(initialContainer) : null;
  const fallbackPos = initialNode?.node.type === Callout.type ? initialNode.pos : null;

  const resolvePosition = (): number | null => {
    const container = anchor.isConnected ? anchor.closest('[data-pages-callout="true"]') : null;
    const current = container ? editor.nodeFromDOM(container) : null;
    if (current?.node.type === Callout.type) return current.pos;
    if (fallbackPos !== null && editor.state.doc.nodeAt(fallbackPos)?.type === Callout.type)
      return fallbackPos;
    return null;
  };

  const menu = document.createElement("div");
  menu.className = "pages-callout-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "Callout style");

  const toneGroup = document.createElement("div");
  toneGroup.className = "pages-callout-menu-group";
  const toneHeading = document.createElement("div");
  toneHeading.className = "pages-callout-menu-heading";
  toneHeading.textContent = "Tone";
  toneGroup.appendChild(toneHeading);

  const toneGrid = document.createElement("div");
  toneGrid.className = "pages-callout-tone-grid";
  for (const tone of CALLOUT_TONES) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "pages-callout-tone-option";
    item.setAttribute("role", "menuitemradio");
    item.setAttribute("aria-checked", String(tone === currentTone));
    item.setAttribute("data-callout-tone", tone);
    const swatch = document.createElement("span");
    swatch.className = "pages-callout-menu-swatch";
    swatch.appendChild(buildIconSvg(CALLOUT_DEFAULT_ICON[tone]));
    item.appendChild(swatch);
    const label = document.createElement("span");
    label.textContent = TONE_LABELS[tone];
    item.appendChild(label);
    item.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const pos = resolvePosition();
      close();
      if (pos !== null) {
        updateCalloutTone(editor, pos, tone);
        editor.focus();
      }
    });
    toneGrid.appendChild(item);
  }
  toneGroup.appendChild(toneGrid);
  menu.appendChild(toneGroup);

  const iconGroup = document.createElement("div");
  iconGroup.className = "pages-callout-menu-group";
  const iconHeading = document.createElement("div");
  iconHeading.className = "pages-callout-menu-heading";
  iconHeading.textContent = "Icon";
  iconGroup.appendChild(iconHeading);

  const iconGrid = document.createElement("div");
  iconGrid.className = "pages-callout-icon-grid";

  const addIconChoice = (label: string, value: string | null, previewIcon?: string) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = previewIcon ? "pages-callout-icon-option" : "pages-callout-icon-text";
    btn.setAttribute("role", "menuitemradio");
    btn.setAttribute("aria-checked", String(currentIcon === value));
    btn.setAttribute("aria-label", label);
    btn.title = label;
    if (previewIcon) btn.appendChild(buildIconSvg(previewIcon));
    else btn.textContent = label;
    btn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const pos = resolvePosition();
      close();
      if (pos !== null) {
        updateCalloutIcon(editor, pos, value);
        editor.focus();
      }
    });
    iconGrid.appendChild(btn);
  };

  addIconChoice("Default", null);
  addIconChoice("None", "none");
  for (const name of QUICK_ICONS) addIconChoice(name, name, name);
  iconGroup.appendChild(iconGrid);
  menu.appendChild(iconGroup);

  const actions = document.createElement("div");
  actions.className = "pages-callout-menu-footer";
  const unwrapBtn = document.createElement("button");
  unwrapBtn.type = "button";
  unwrapBtn.className = "pages-callout-unwrap";
  unwrapBtn.setAttribute("role", "menuitem");
  unwrapBtn.textContent = "Remove callout";
  unwrapBtn.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    const pos = resolvePosition();
    close();
    if (pos !== null) {
      unwrapCallout(editor, pos);
      editor.focus();
    }
  });
  actions.appendChild(unwrapBtn);
  menu.appendChild(actions);

  document.body.appendChild(menu);

  const rect = anchor.getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  const margin = 8;
  const left = Math.max(margin, Math.min(rect.left, window.innerWidth - menuRect.width - margin));
  const below = rect.bottom + 6;
  const top =
    below + menuRect.height + margin <= window.innerHeight
      ? below
      : Math.max(margin, rect.top - menuRect.height - 6);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;

  anchor.setAttribute("aria-expanded", "true");

  const buttons = () => [...menu.querySelectorAll("button")] as HTMLButtonElement[];

  const onPointerDown = (event: Event) => {
    const target = event.target as Node | null;
    if (target && (menu.contains(target) || anchor.contains(target))) return;
    close();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      if (anchor.isConnected) anchor.focus();
      return;
    }
    if (event.key === "Tab") {
      close();
      return;
    }
    const items = buttons();
    if (!items.length) return;
    const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      event.preventDefault();
      items[(currentIndex + 1 + items.length) % items.length]?.focus();
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      event.preventDefault();
      items[(currentIndex - 1 + items.length) % items.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus();
    }
  };
  const onFocusOut = (event: FocusEvent) => {
    const next = event.relatedTarget as Node | null;
    if (next && (menu.contains(next) || anchor.contains(next))) return;
    if (!next) return;
    close();
  };
  const onViewportChange = () => close();
  const disconnectObserver =
    typeof MutationObserver === "function"
      ? new MutationObserver(() => {
          if (!editor.dom.isConnected) close();
        })
      : null;
  if (disconnectObserver && editor.dom.parentNode) {
    disconnectObserver.observe(document.body, { childList: true, subtree: true });
  }

  const close = () => {
    if (activeMenu?.el === menu) activeMenu = null;
    if (anchor.isConnected) anchor.setAttribute("aria-expanded", "false");
    disconnectObserver?.disconnect();
    menu.removeEventListener("focusout", onFocusOut);
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("resize", onViewportChange);
    window.removeEventListener("scroll", onViewportChange, true);
    menu.remove();
  };

  activeMenu = { el: menu, anchor, close };
  menu.addEventListener("focusout", onFocusOut);
  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("resize", onViewportChange);
  window.addEventListener("scroll", onViewportChange, true);
  buttons()[0]?.focus();
}

type CalloutBadgeValue = {
  tone: CalloutTone;
  icon: string | null;
  resolvedIcon: string | null;
  readOnly: boolean;
};

const calloutBadgeWidget: Widget.Type<CalloutBadgeValue> = Widget.define({
  eq: (a, b) =>
    a.tone === b.tone &&
    a.icon === b.icon &&
    a.resolvedIcon === b.resolvedIcon &&
    a.readOnly === b.readOnly,
  render(value, editor) {
    if (value.readOnly) {
      const span = document.createElement("span");
      span.className = "pages-callout-badge wordgard-widget";
      span.setAttribute("aria-hidden", "true");
      if (value.resolvedIcon) span.appendChild(buildIconSvg(value.resolvedIcon));
      return span;
    }
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("contenteditable", "false");
    button.setAttribute("aria-haspopup", "menu");
    button.setAttribute("aria-expanded", "false");
    button.setAttribute("aria-label", `Callout style: ${TONE_LABELS[value.tone]}`);
    button.title = "Change callout tone or icon";
    if (value.resolvedIcon) {
      button.className = "pages-callout-badge pages-callout-badge-button wordgard-widget";
      button.appendChild(buildIconSvg(value.resolvedIcon));
    } else {
      button.className = "pages-callout-style-trigger wordgard-widget";
      button.textContent = "Style";
    }
    button.addEventListener("mousedown", (event) => {
      event.preventDefault();
    });
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      openCalloutMenu(button, editor, value.tone, value.icon);
    });
    return button;
  },
  propagateEvent: false,
});

export const calloutShapes = [
  Decoration.Tag.shape.derived(Callout.type, (state) => {
    const readOnly = state.readOnly;
    return (tag) => {
      const tone = CalloutToneMark.isInSet(tag.marks)?.value ?? "neutral";
      const icon = CalloutIconMark.isInSet(tag.marks)?.value ?? null;
      const resolvedIcon = resolvedCalloutIcon(tone, icon);
      const attrs: Record<string, string> = {
        class: "pages-callout",
        "data-pages-callout": "true",
        "data-callout-tone": tone,
        ...(icon ? { "data-callout-icon": icon } : {}),
      };
      const showBadge = !readOnly || resolvedIcon !== null;
      return Elt.mk("div", attrs, [
        ...(showBadge ? [calloutBadgeWidget.of({ tone, icon, resolvedIcon, readOnly })] : []),
        Elt.mk("div", { class: "pages-callout-content", "data-callout-content": "true" }, [0]),
      ]);
    };
  }),
];

/**
 * Keyboard shortcut at paragraph start: `!> ` creates a neutral Callout, and
 * `!>info `, `!>success `, `!>warn ` / `!>warning `, `!>error ` /
 * `!>destructive `, or `!>accent ` creates a toned Callout.
 */
export const calloutInputRule = InputRule.define({
  expr: /^!>(neutral|info|success|warn|warning|error|destructive|accent)? $/,
  apply(state, [whole, toneMatch]) {
    if (state.readOnly) return null;
    const paragraph = whole.from.textblockParent;
    if (
      !paragraph ||
      paragraph.node.type !== Paragraph.type ||
      !paragraph.parent ||
      !state.schema.canContain(paragraph.parent.type, Callout.type)
    )
      return null;
    const rawTone = toneMatch?.text?.toLowerCase();
    const tone = rawTone ? (INPUT_TONE_ALIASES[rawTone] ?? "neutral") : "neutral";
    const tag = calloutTag(tone === "neutral" ? {} : { tone });
    return {
      changes: [
        { from: paragraph.before, insert: [tag] },
        { from: whole.from.pos, to: whole.to.pos },
        { from: paragraph.after, insert: [Plot.End] },
      ],
      scrollIntoView: true,
      userEvent: "input.markdown",
    };
  },
});

export function wordgardCallouts() {
  return [
    GardState.schemaElement.of(Callout),
    GardState.schemaElement.of(CalloutToneMark),
    GardState.schemaElement.of(CalloutIconMark),
    ...calloutShapes,
    calloutInputRule,
  ];
}
