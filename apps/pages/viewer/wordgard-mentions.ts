// Wordgard rendering for inline `<User />` and `<Agent />` mention chits.
// Kept separate from `wordgard-components.ts` so comments (`CommentRichText`)
// render mention chits without pulling data-component decoders (`@nteract/sift`)
// into their module graph.
import { Observable, distinctUntilChanged, map, of } from "rxjs";
import { Elt } from "wordgard/doc";
import { Decoration, Widget } from "wordgard/editor";
import {
  componentProblem,
  isMentionComponent,
  type PageComponent,
} from "../model/component-catalog.ts";
import { InlineComponent, parseComponentParam } from "../model/component-nodes.ts";
import {
  componentClipboardExtensions,
  componentShapeClipboardText,
} from "./component-clipboard.ts";
import type { MentionShape } from "./component-data.ts";
import type { PageMentionContext } from "./mention-context.ts";

const SVG_NS = "http://www.w3.org/2000/svg";

export type MentionView = { state: "drawn"; shape: MentionShape };

export function buildMentionShape(
  component: PageComponent,
  mentions: PageMentionContext | null,
): MentionShape {
  if (component.name === "Agent") {
    const slug = component.attrs.slug ?? "agent";
    const owner = component.attrs.owner ?? "";
    const resolved = mentions && owner ? mentions.resolveAgent(owner, slug) : null;
    const text = resolved?.displayName || `@${slug}`;
    return {
      kind: "mention",
      mentionKind: "agent",
      text,
      label: resolved ? `Agent ${resolved.displayName}` : `Agent @${slug}`,
      imageUrl: resolved?.avatarUrl ?? null,
      self: false,
      resolved: Boolean(resolved),
    };
  }
  const id = component.attrs.id ?? "";
  const resolved = mentions && id ? mentions.resolveUser(id) : null;
  const displayName = resolved?.displayName?.trim() || null;
  const text = displayName || "@user";
  const self = Boolean(
    mentions?.inComment && id && mentions.viewerPrincipal && mentions.viewerPrincipal === id,
  );
  return {
    kind: "mention",
    mentionKind: "user",
    text,
    label: displayName ? `User ${displayName}` : "Mentioned user",
    imageUrl: resolved?.imageUrl ?? null,
    self,
    resolved: Boolean(displayName),
  };
}

export function mentionView$(
  component: PageComponent,
  mentions: PageMentionContext | null,
): Observable<MentionView> {
  if (!mentions) {
    return of({ state: "drawn", shape: buildMentionShape(component, null) });
  }
  const subjectKey =
    component.name === "Agent"
      ? `agent:${component.attrs.owner ?? ""}:${component.attrs.slug ?? ""}`
      : `user:${component.attrs.id ?? ""}`;
  return new Observable<MentionShape>((subscriber) => {
    const emit = () => {
      const shape = buildMentionShape(component, mentions);
      subscriber.next(shape);
      if (!shape.resolved) mentions.ensureSubject(subjectKey);
    };
    emit();
    return mentions.subscribe(emit);
  }).pipe(
    distinctUntilChanged(
      (a, b) =>
        a.text === b.text &&
        a.imageUrl === b.imageUrl &&
        a.self === b.self &&
        a.resolved === b.resolved,
    ),
    map((shape): MentionView => ({ state: "drawn", shape })),
  );
}

function mentionGlyphSvg(mentionKind: "user" | "agent"): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "pages-mention-glyph");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.4");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  path.setAttribute(
    "d",
    mentionKind === "agent"
      ? "M8 2.2v2M4 5.2h8a1.5 1.5 0 0 1 1.5 1.5v4.6A1.5 1.5 0 0 1 12 12.8H4a1.5 1.5 0 0 1-1.5-1.5V6.7A1.5 1.5 0 0 1 4 5.2ZM6.2 8.8h.01M9.8 8.8h.01"
      : "M8 8a2.6 2.6 0 1 0 0-5.2A2.6 2.6 0 0 0 8 8ZM3.2 13.4a4.8 4.8 0 0 1 9.6 0",
  );
  svg.appendChild(path);
  return svg;
}

/** Paint a `<User />` or `<Agent />` mention chit into `dom`. */
export function drawMentionComponent(
  dom: HTMLElement,
  component: PageComponent,
  shape: MentionShape,
): void {
  dom.dataset.state = "drawn";
  dom.dataset.component = component.name;
  dom.dataset.mention = shape.mentionKind;
  dom.dataset.resolved = shape.resolved ? "true" : "false";
  if (shape.self) dom.dataset.self = "true";
  else delete dom.dataset.self;
  dom.removeAttribute("role");
  dom.setAttribute("aria-label", shape.label);
  dom.removeAttribute("title");
  dom.replaceChildren();
  if (shape.imageUrl) {
    const img = document.createElement("img");
    img.className = "pages-mention-avatar";
    img.src = shape.imageUrl;
    img.alt = "";
    img.setAttribute("aria-hidden", "true");
    img.addEventListener(
      "error",
      () => {
        img.replaceWith(mentionGlyphSvg(shape.mentionKind));
      },
      { once: true },
    );
    dom.appendChild(img);
  } else {
    dom.appendChild(mentionGlyphSvg(shape.mentionKind));
  }
  const label = document.createElement("span");
  label.className = "pages-mention-label";
  label.textContent = shape.text;
  dom.appendChild(label);
}

/** Paint the `–` placeholder for a mention this build can't read (raw-synced
 * attribute the Markdown path would refuse). Shaped like drawComponent's
 * unavailable state. */
export function drawUnavailableMention(dom: HTMLElement, component: PageComponent): void {
  dom.dataset.state = "unavailable";
  dom.dataset.component = component.name;
  delete dom.dataset.mention;
  delete dom.dataset.resolved;
  delete dom.dataset.self;
  dom.replaceChildren();
  dom.setAttribute("role", "img");
  const label = "This mention uses options this version of Pages can't read.";
  dom.setAttribute("aria-label", label);
  dom.title = label;
  dom.textContent = "–";
}

type MentionWidgetValue = {
  param: string;
  mentions: PageMentionContext | null;
};
const liveMentions: WeakMap<Node, import("rxjs").Subscription> = new WeakMap();

/** Draw one stored mention param into a fresh element: the chit, or the
 * placeholder when raw sync stored an attribute this build can't read. */
export function drawMentionParam(param: string, mentions: PageMentionContext | null): HTMLElement {
  const dom = document.createElement("span");
  dom.className = "pages-component-figure";
  const component = parseComponentParam(param);
  if (component && isMentionComponent(component.name)) {
    if (componentProblem(component)) drawUnavailableMention(dom, component);
    else drawMentionComponent(dom, component, buildMentionShape(component, mentions));
  }
  return dom;
}

const mentionWidget: Widget.Type<MentionWidgetValue> = Widget.define({
  eq: (a, b) => a.param === b.param && a.mentions === b.mentions,
  render({ param, mentions }) {
    return drawMentionParam(param, mentions);
  },
  connect({ param, mentions }, node) {
    const dom = node as HTMLElement;
    const component = parseComponentParam(param);
    if (
      !component ||
      !isMentionComponent(component.name) ||
      componentProblem(component) ||
      liveMentions.has(dom)
    )
      return;
    liveMentions.set(
      dom,
      mentionView$(component, mentions).subscribe((view) => {
        drawMentionComponent(dom, component, view.shape);
      }),
    );
  },
  disconnect(_value, dom) {
    liveMentions.get(dom)?.unsubscribe();
    liveMentions.delete(dom);
  },
});

function mentionClipboardText(param: string, mentions: PageMentionContext | null): string {
  const component = parseComponentParam(param);
  if (!component) return "";
  if (!isMentionComponent(component.name) || componentProblem(component)) return "–";
  return componentShapeClipboardText(buildMentionShape(component, mentions));
}

/** Editor config that draws `<User />` and `<Agent />` mention chits in comments. */
export const wordgardMentionComponents = ({
  mentions = null,
}: { mentions?: PageMentionContext | null } = {}) => [
  Decoration.Tag.shape.derived(
    InlineComponent,
    () => (tag) => {
      const param = String(tag.param);
      return Elt.mk("span", { class: "pages-component", "data-pages-component": param }, [
        mentionWidget.of({ param, mentions }),
      ]);
    },
    { atom: true },
  ),
  ...componentClipboardExtensions((param) => mentionClipboardText(param, mentions)),
];
