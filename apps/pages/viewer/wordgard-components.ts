// Draws trusted inline components (model/component-catalog.ts) in the document
// itself, with no iframe. Channel values follow pages.state. Tables are fetched as
// the signed-in reader through the Page's source store, so a component's text
// carries no access and a reader who can't read the source sees no value.
//
// One component's life is `componentView$`: waiting until it nears the
// viewport, then drawn or unavailable for each version of its source. A newer
// version replaces the one in flight, and the last drawing stays up until the
// new one is ready.
import { Elt } from "wordgard/doc";
import { Decoration, Widget } from "wordgard/editor";
import {
  Observable,
  catchError,
  distinctUntilChanged,
  map,
  of,
  startWith,
  switchMap,
  take,
} from "rxjs";
import {
  componentProblem,
  isKnownComponent,
  isMentionComponent,
  type PageComponent,
} from "../model/component-catalog.ts";
import { InlineComponent, parseComponentParam } from "../model/component-nodes.ts";
import { channelValue } from "../shared/view-state.ts";
import type { PageMentionContext } from "./mention-context.ts";
import type { StateDocStream } from "./wordgard-views.ts";
import { CSV_MEDIA_TYPE, PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.ts";
import {
  ComponentDataError,
  componentShape,
  formatStat,
  inlineText,
  type ColumnSet,
  type ComponentShape,
  type MentionShape,
  type SparklineShape,
} from "./component-data.ts";
import { observeNearViewport, type ViewportObserve } from "./wordgard-dataframes.ts";

type PageSourceStore = import("./page-source-store.ts").PageSourceStore;
type SourceVersion = import("./page-source-store.ts").SourceVersion;
type Decode = import("./page-source-store.ts").TableDecoder<ColumnSet>;
export type ComponentView =
  | { state: "waiting" }
  | { state: "drawn"; shape: ComponentShape }
  | { state: "unavailable"; message: string };

const loadDecoder = (): Promise<Decode> =>
  import("./module-parquet.ts").then((module) => module.parquetColumns);

const unavailable = (message: string): ComponentView => ({ state: "unavailable", message });

const TABLES = new Set([PARQUET_MEDIA_TYPE, CSV_MEDIA_TYPE]);

/** One version's columns, aborted when unsubscribed. Every component and
 * module view on the Page shares the decoded result. */
const columns$ = (
  sources: PageSourceStore,
  version: SourceVersion,
  decoder: () => Promise<Decode>,
) =>
  new Observable<ColumnSet>((subscriber) => {
    const abort = new AbortController();
    decoder()
      .then((decode) => sources.sharedResolver(decode).load(version, { signal: abort.signal }))
      .then(
        ({ table }) => {
          subscriber.next(table);
          subscriber.complete();
        },
        (error) => subscriber.error(error),
      );
    return () => abort.abort();
  });

function buildMentionShape(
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

function mentionView$(
  component: PageComponent,
  mentions: PageMentionContext | null,
): Observable<ComponentView> {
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
    map((shape): ComponentView => ({ state: "drawn", shape })),
  );
}

/** What `component` shows, now and as its source changes. */
export function componentView$(
  component: PageComponent,
  sources: PageSourceStore | null,
  {
    near$ = of(true),
    decoder = loadDecoder,
    stateDoc$ = null,
    mentions = null,
  }: {
    near$?: Observable<unknown>;
    decoder?: () => Promise<Decode>;
    stateDoc$?: StateDocStream | null;
    mentions?: PageMentionContext | null;
  } = {},
): Observable<ComponentView> {
  const { name, attrs } = component;
  if (!isKnownComponent(name))
    return of(unavailable(`${name} was added by a newer version of Pages.`));
  // Drawing without an attribute this build can't read could show a wrong value.
  if (componentProblem(component))
    return of(unavailable(`This ${name} uses options this version of Pages can't read.`));
  if (isMentionComponent(name)) {
    return mentionView$(component, mentions);
  }
  if (Object.hasOwn(attrs, "channel")) {
    const { channel, format } = attrs;
    if (!stateDoc$) return of(unavailable("This preview can't read shared state."));
    return near$.pipe(
      take(1),
      switchMap(() => stateDoc$),
      map((doc) => channelValue(doc, channel)),
      distinctUntilChanged(),
      map((value): ComponentView => {
        if (name === "Text") {
          const text = inlineText(value);
          return text
            ? { state: "drawn", shape: { kind: "text", text, label: text } }
            : unavailable(`No text for channel ${channel}.`);
        }
        if (typeof value !== "number" || !Number.isFinite(value))
          return unavailable(`No numeric value for channel ${channel}.`);
        const text = formatStat(value, format);
        return { state: "drawn", shape: { kind: "stat", text, label: `${text}, ${channel}` } };
      }),
      startWith<ComponentView>({ state: "waiting" }),
    );
  }
  // A shell with no source store never gets one, so it must not look unfinished.
  if (!sources) return of(unavailable("This preview can't read the Page's data."));
  const id = attrs.source;
  return near$.pipe(
    take(1),
    switchMap(() => sources.versions([id])),
    switchMap((versions): Observable<ComponentView> => {
      const version = versions[id];
      if (!version) return of(unavailable(`This Page has no ${id} source.`));
      if (!TABLES.has(version.media_type))
        return of(unavailable(`${name} reads a Parquet or CSV source.`));
      return columns$(sources, version, decoder).pipe(
        map((set): ComponentView => ({ state: "drawn", shape: componentShape(component, set) })),
        catchError((error: unknown) =>
          of(
            unavailable(
              error instanceof ComponentDataError ? error.message : `Couldn't read ${id}.`,
            ),
          ),
        ),
      );
    }),
    startWith<ComponentView>({ state: "waiting" }),
  );
}

const SVG_NS = "http://www.w3.org/2000/svg";
const WIDTH = 80;
const HEIGHT = 16;
const INSET = 2;

/** A sparkline as SVG: one stroke with gaps for missing values and a dot on
 * the latest, or bars from zero. */
export function sparklineSvg({ type, points }: SparklineShape): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${WIDTH} ${HEIGHT}`);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const values = points.filter((value): value is number => value !== null);
  const low = Math.min(...values, ...(type === "bar" ? [0] : []));
  const high = Math.max(...values, ...(type === "bar" ? [0] : []));
  const y = (value: number) =>
    high === low
      ? HEIGHT / 2
      : HEIGHT - INSET - ((value - low) / (high - low)) * (HEIGHT - 2 * INSET);
  const add = (tag: string, attrs: Record<string, string | number>) => {
    const child = svg.appendChild(document.createElementNS(SVG_NS, tag));
    for (const [key, value] of Object.entries(attrs)) child.setAttribute(key, String(value));
  };
  const round = (value: number) => Math.round(value * 100) / 100;
  if (type === "bar") {
    const step = WIDTH / points.length;
    points.forEach((value, index) => {
      if (value === null) return;
      const top = Math.min(y(value), y(0));
      add("rect", {
        x: round(index * step),
        y: round(top),
        width: round(Math.max(step * 0.75, 0.75)),
        height: round(Math.max(Math.abs(y(value) - y(0)), 0.75)),
        fill: "currentColor",
      });
    });
    return svg;
  }
  const x = (index: number) =>
    points.length === 1
      ? WIDTH - INSET
      : INSET + (index / (points.length - 1)) * (WIDTH - 2 * INSET);
  let path = "";
  let open = false;
  let last = 0;
  points.forEach((value, index) => {
    if (value === null) {
      open = false;
      return;
    }
    path += `${open ? "L" : "M"}${round(x(index))} ${round(y(value))}`;
    open = true;
    last = index;
  });
  add("path", {
    d: path,
    fill: "none",
    stroke: "currentColor",
    "stroke-width": 1.4,
    "stroke-linejoin": "round",
    "stroke-linecap": "round",
  });
  add("circle", {
    cx: round(x(last)),
    cy: round(y(points[last] as number)),
    r: 1.9,
    fill: "currentColor",
  });
  return svg;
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

/** Puts `view` in `dom`. Waiting keeps the reserved space, so a drawing that
 * arrives doesn't move the sentence's height. */
export function drawComponent(dom: HTMLElement, component: PageComponent, view: ComponentView) {
  dom.dataset.state = view.state;
  dom.dataset.component = component.name;
  delete dom.dataset.mention;
  delete dom.dataset.self;
  delete dom.dataset.resolved;
  if (view.state === "waiting") {
    dom.replaceChildren();
    dom.setAttribute("role", "img");
    dom.setAttribute("aria-label", `${component.name} loading`);
    dom.removeAttribute("title");
    return;
  }
  if (view.state === "drawn" && view.shape.kind === "mention") {
    const shape = view.shape;
    dom.dataset.mention = shape.mentionKind;
    dom.dataset.resolved = shape.resolved ? "true" : "false";
    if (shape.self) dom.dataset.self = "true";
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
    return;
  }
  const label = view.state === "drawn" ? view.shape.label : view.message;
  if (view.state === "drawn" && view.shape.kind === "text") {
    dom.removeAttribute("role");
    dom.removeAttribute("aria-label");
    dom.removeAttribute("title");
  } else {
    dom.setAttribute("role", "img");
    dom.setAttribute("aria-label", label);
    dom.title = label;
  }
  if (view.state === "unavailable") dom.textContent = "–";
  else if (view.shape.kind !== "sparkline") dom.textContent = view.shape.text;
  else dom.replaceChildren(sparklineSvg(view.shape));
}

const near$ = (dom: Element, observe: ViewportObserve) =>
  new Observable<true>((subscriber) =>
    observe(dom, (near) => {
      if (near) subscriber.next(true);
    }),
  );

type WidgetValue = {
  param: string;
  sources: PageSourceStore | null;
  eager: boolean;
  stateDoc$: StateDocStream | null;
  mentions: PageMentionContext | null;
};
const live: WeakMap<Node, import("rxjs").Subscription> = new WeakMap();

const componentWidget: Widget.Type<WidgetValue> = Widget.define({
  eq: (a, b) =>
    a.param === b.param &&
    a.sources === b.sources &&
    a.eager === b.eager &&
    a.stateDoc$ === b.stateDoc$ &&
    a.mentions === b.mentions,
  render({ param, mentions }) {
    const dom = document.createElement("span");
    dom.className = "pages-component-figure";
    const component = parseComponentParam(param);
    if (component) {
      drawComponent(
        dom,
        component,
        isMentionComponent(component.name)
          ? { state: "drawn", shape: buildMentionShape(component, mentions) }
          : { state: "waiting" },
      );
    }
    return dom;
  },
  connect({ param, sources, eager, stateDoc$, mentions }, node) {
    const dom = node as HTMLElement;
    const component = parseComponentParam(param);
    if (!component || live.has(dom)) return;
    live.set(
      dom,
      componentView$(component, sources, {
        stateDoc$,
        mentions,
        near$:
          eager || isMentionComponent(component.name) ? of(true) : near$(dom, observeNearViewport),
      }).subscribe((view) => {
        // Moving the node reconnects it: keep its drawing while it waits.
        if (view.state === "waiting" && dom.dataset.state === "drawn") return;
        drawComponent(dom, component, view);
      }),
    );
  },
  disconnect(_value, dom) {
    live.get(dom)?.unsubscribe();
    live.delete(dom);
  },
});

/** Editor config that draws inline components from Page sources, shared channels, or Page profiles.
 * `eager` reads them at once, for a shell nobody scrolls. */
export const wordgardComponents = ({
  sources = null,
  eager = false,
  stateDoc$ = null,
  mentions = null,
}: {
  sources?: PageSourceStore | null;
  eager?: boolean;
  stateDoc$?: StateDocStream | null;
  mentions?: PageMentionContext | null;
} = {}) =>
  Decoration.Tag.shape.derived(
    InlineComponent,
    () => (tag) => {
      const param = String(tag.param);
      const { color, weight } = parseComponentParam(param)?.attrs ?? {};
      return Elt.mk(
        "span",
        {
          class: "pages-component",
          "data-pages-component": param,
          ...(weight ? { "data-weight": weight } : {}),
          ...(color ? { "data-pages-icon-color": color } : {}),
        },
        [componentWidget.of({ param, sources, eager, stateDoc$, mentions })],
      );
    },
    { atom: true },
  );
