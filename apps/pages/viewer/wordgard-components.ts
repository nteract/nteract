// Draws trusted inline components (model/component-catalog.ts) in the document
// itself, with no iframe. Channel values follow pages.state. Tables are fetched as
// the signed-in reader through the Page's source store, so a component's text
// carries no access and a reader who can't read the source sees no value.
//
// One component's life is `componentView$`: waiting until it nears the
// viewport, then drawn or unavailable for each version of its source. A newer
// version replaces the one in flight, and the last drawing stays up until the
// new one is ready.
import { badgeVariants } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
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
import {
  InlineComponent,
  formatComponentParam,
  parseComponentParam,
} from "../model/component-nodes.ts";
import { channelValue } from "../shared/view-state.ts";
import type { PageMentionContext } from "./mention-context.ts";
import { buildMentionShape, drawMentionComponent, mentionView$ } from "./wordgard-mentions.ts";
import {
  componentClipboardExtensions,
  componentShapeClipboardText,
  componentViewClipboardText,
} from "./component-clipboard.ts";
import type { StateDocStream } from "./wordgard-views.ts";
import { CSV_MEDIA_TYPE, PARQUET_MEDIA_TYPE } from "../shared/dataset-assets.ts";
import {
  ComponentDataError,
  badgeValue,
  componentShape,
  formatStat,
  inlineText,
  reduceSteps,
  sparklineLabel,
  sparklinePoints,
  type BadgeShape,
  type ColumnSet,
  type ComponentShape,
  type SparklineShape,
} from "./component-data.ts";
import { SourceUnavailable } from "./page-source-store.ts";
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

const isStaticBadge = ({ name, attrs }: PageComponent): boolean =>
  name === "Badge" && Object.hasOwn(attrs, "text");

function staticBadgeShape(component: PageComponent): BadgeShape | null {
  if (!isStaticBadge(component) || componentProblem(component)) return null;
  const text = inlineText(component.attrs.text);
  return text ? { kind: "badge", text, label: text } : null;
}

/** Structural comparator for channel values so unrelated channel updates don't
 * redraw array-backed `<Sparkline channel />` or object-backed `<Badge channel />`. */
function sameChannelValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
    return true;
  }
  if (
    a &&
    b &&
    typeof a === "object" &&
    typeof b === "object" &&
    !Array.isArray(a) &&
    !Array.isArray(b)
  ) {
    const aKeys = Object.keys(a as Record<string, unknown>);
    const bKeys = Object.keys(b as Record<string, unknown>);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (
        !Object.hasOwn(b, key) ||
        !Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
      )
        return false;
    }
    return true;
  }
  return false;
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
  const staticBadge = staticBadgeShape(component);
  if (staticBadge) {
    return of({ state: "drawn", shape: staticBadge });
  }
  if (Object.hasOwn(attrs, "channel")) {
    const { channel, format } = attrs;
    if (!stateDoc$) return of(unavailable("This preview can't read shared state."));
    return near$.pipe(
      take(1),
      switchMap(() => stateDoc$),
      map((doc) => channelValue(doc, channel)),
      distinctUntilChanged(sameChannelValue),
      map((value): ComponentView => {
        if (name === "Text") {
          const text = inlineText(value);
          return text
            ? { state: "drawn", shape: { kind: "text", text, label: text } }
            : unavailable(`No text for channel ${channel}.`);
        }
        if (name === "Badge") {
          const parsed = badgeValue(value);
          return parsed
            ? {
                state: "drawn",
                shape: {
                  kind: "badge",
                  text: parsed.text,
                  label: parsed.text,
                  ...(parsed.color && { color: parsed.color }),
                },
              }
            : unavailable(`No badge text for channel ${channel}.`);
        }
        if (name === "Sparkline") {
          const points = sparklinePoints(value);
          if (!points) return unavailable(`No numeric series for channel ${channel}.`);
          const type = attrs.type === "bar" ? "bar" : "line";
          return {
            state: "drawn",
            shape: {
              kind: "sparkline",
              type,
              points: reduceSteps(points, type),
              label: sparklineLabel(channel, points),
            },
          };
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
              error instanceof ComponentDataError ||
                (error instanceof SourceUnavailable && error.reason === "problem")
                ? error.message
                : `Couldn't read ${id}.`,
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
  if (low < 0 && high > 0) {
    const zeroY = round(y(0));
    add("line", {
      x1: INSET,
      x2: WIDTH - INSET,
      y1: zeroY,
      y2: zeroY,
      stroke: "currentColor",
      "stroke-opacity": 0.28,
      "stroke-dasharray": "2 2",
      "stroke-width": 0.9,
    });
  }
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

/** Puts `view` in `dom`. Waiting keeps the reserved space, so a drawing that
 * arrives doesn't move the sentence's height. */
export function drawComponent(dom: HTMLElement, component: PageComponent, view: ComponentView) {
  dom.dataset.state = view.state;
  dom.dataset.component = component.name;
  dom.className = "pages-component-figure";
  delete dom.dataset.slot;
  delete dom.dataset.tone;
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
    drawMentionComponent(dom, component, view.shape);
    return;
  }
  const label = view.state === "drawn" ? view.shape.label : view.message;
  if (view.state === "drawn" && (view.shape.kind === "text" || view.shape.kind === "badge")) {
    dom.removeAttribute("role");
    dom.removeAttribute("aria-label");
    dom.removeAttribute("title");
    if (view.shape.kind === "badge") {
      const tone = component.attrs.color ?? view.shape.color;
      dom.dataset.slot = "badge";
      dom.className = cn("pages-component-figure", badgeVariants({ variant: "secondary" }));
      if (tone) dom.dataset.tone = tone;
      dom.title = view.shape.text;
    }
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

type DrawnEntry = {
  view: ComponentView;
  retained: boolean;
};

type DrawnTracker = {
  record(key: string, dom: Node, view: ComponentView, retained?: boolean): void;
  delete(key: string, dom: Node): void;
  viewFor(key: string): ComponentView | null;
};

function createDrawnTracker(): DrawnTracker {
  const byKey = new Map<string, Map<Node, DrawnEntry>>();
  return {
    record(key, dom, view, retained = false) {
      let entries = byKey.get(key);
      if (!entries) {
        entries = new Map();
        byKey.set(key, entries);
      }
      // Reinsert so iteration order tracks recency (newest last).
      entries.delete(dom);
      entries.set(dom, { view, retained });
    },
    delete(key, dom) {
      const entries = byKey.get(key);
      if (!entries) return;
      entries.delete(dom);
      if (!entries.size) byKey.delete(key);
    },
    viewFor(key) {
      const entries = byKey.get(key);
      if (!entries) return null;
      // Prefer the newest live settled emission ("drawn" or "unavailable"),
      // then the newest retained-while-waiting entry, then waiting.
      let liveSettled: ComponentView | null = null;
      let retainedEntry: ComponentView | null = null;
      let waiting: ComponentView | null = null;
      for (const { view, retained } of entries.values()) {
        if (retained) {
          retainedEntry = view;
        } else if (view.state === "drawn" || view.state === "unavailable") {
          liveSettled = view;
        } else {
          waiting = view;
        }
      }
      return liveSettled ?? retainedEntry ?? waiting;
    },
  };
}

function textForComponentParam(
  param: string,
  {
    drawn,
    sources,
    stateDoc$,
    mentions,
  }: {
    drawn: DrawnTracker;
    sources: PageSourceStore | null;
    stateDoc$: StateDocStream | null;
    mentions: PageMentionContext | null;
  },
): string {
  const component = parseComponentParam(param);
  if (!component) return "";
  if (!isKnownComponent(component.name) || componentProblem(component)) return "–";
  if (isMentionComponent(component.name)) {
    return componentShapeClipboardText(buildMentionShape(component, mentions));
  }
  const staticBadge = staticBadgeShape(component);
  if (staticBadge) return componentShapeClipboardText(staticBadge);
  const view = drawn.viewFor(formatComponentParam(component));
  if (view) return componentViewClipboardText(view);
  if (Object.hasOwn(component.attrs, "channel")) return stateDoc$ ? "" : "–";
  return sources ? "" : "–";
}

type WidgetValue = {
  param: string;
  sources: PageSourceStore | null;
  eager: boolean;
  stateDoc$: StateDocStream | null;
  mentions: PageMentionContext | null;
  decoder: () => Promise<Decode>;
  drawn: DrawnTracker;
};
const live: WeakMap<Node, import("rxjs").Subscription> = new WeakMap();
const lastDrawn: WeakMap<Node, ComponentView> = new WeakMap();

const componentWidget: Widget.Type<WidgetValue> = Widget.define({
  eq: (a, b) =>
    a.param === b.param &&
    a.sources === b.sources &&
    a.eager === b.eager &&
    a.stateDoc$ === b.stateDoc$ &&
    a.mentions === b.mentions &&
    a.decoder === b.decoder &&
    a.drawn === b.drawn,
  render({ param, mentions }) {
    const dom = document.createElement("span");
    dom.className = "pages-component-figure";
    const component = parseComponentParam(param);
    if (component) {
      const staticBadge = staticBadgeShape(component);
      drawComponent(
        dom,
        component,
        isMentionComponent(component.name)
          ? { state: "drawn", shape: buildMentionShape(component, mentions) }
          : staticBadge
            ? { state: "drawn", shape: staticBadge }
            : { state: "waiting" },
      );
    }
    return dom;
  },
  connect({ param, sources, eager, stateDoc$, mentions, decoder, drawn }, node) {
    const dom = node as HTMLElement;
    const component = parseComponentParam(param);
    if (!component || live.has(dom)) return;
    const key = formatComponentParam(component);
    // A widget reconnecting with an already-drawn DOM already entered the
    // viewport once: resubscribe immediately so it cannot stay stuck on stale data.
    const alreadyDrawn = dom.dataset.state === "drawn";
    live.set(
      dom,
      componentView$(component, sources, {
        decoder,
        stateDoc$,
        mentions,
        near$:
          eager || alreadyDrawn || isMentionComponent(component.name) || isStaticBadge(component)
            ? of(true)
            : near$(dom, observeNearViewport),
      }).subscribe((view) => {
        // Moving the node reconnects it: keep its drawing while it waits.
        if (view.state === "waiting" && dom.dataset.state === "drawn") {
          const previous = lastDrawn.get(dom);
          if (previous) drawn.record(key, dom, previous, true);
          return;
        }
        if (view.state === "drawn") lastDrawn.set(dom, view);
        else lastDrawn.delete(dom);
        drawn.record(key, dom, view, false);
        drawComponent(dom, component, view);
      }),
    );
  },
  disconnect({ param, drawn }, dom) {
    live.get(dom)?.unsubscribe();
    live.delete(dom);
    const component = parseComponentParam(param);
    drawn.delete(component ? formatComponentParam(component) : param, dom);
  },
});

/** Editor config that draws inline components from Page sources, shared channels, or Page profiles.
 * `eager` reads them at once, for a shell nobody scrolls. */
export const wordgardComponents = ({
  sources = null,
  eager = false,
  stateDoc$ = null,
  mentions = null,
  decoder = loadDecoder,
}: {
  sources?: PageSourceStore | null;
  eager?: boolean;
  stateDoc$?: StateDocStream | null;
  mentions?: PageMentionContext | null;
  decoder?: () => Promise<Decode>;
} = {}) => {
  const drawn = createDrawnTracker();
  return [
    Decoration.Tag.shape.derived(
      InlineComponent,
      () => (tag) => {
        const raw = String(tag.param);
        const component = parseComponentParam(raw);
        const param = component ? formatComponentParam(component) : raw;
        const { color, weight } = component?.attrs ?? {};
        return Elt.mk(
          "span",
          {
            class: "pages-component",
            "data-pages-component": param,
            ...(weight ? { "data-weight": weight } : {}),
            ...(color ? { "data-pages-icon-color": color } : {}),
          },
          [componentWidget.of({ param, sources, eager, stateDoc$, mentions, decoder, drawn })],
        );
      },
      { atom: true },
    ),
    ...componentClipboardExtensions((param) =>
      textForComponentParam(param, { drawn, sources, stateDoc$, mentions }),
    ),
  ];
};
