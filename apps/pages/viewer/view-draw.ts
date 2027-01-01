// One view embed's drawing: the interpreter for view-draw-machine.mjs. It
// turns the view's projection (view-store.ts) and the Page's sources
// (page-source-store.ts) into plans, loads each plan's tables through the
// source store's resolver, and hands them to `render`. No DOM here: the
// chart chunk (view-chart.ts) supplies `render` and `decode`.
//
// A plan is redrawn when the view's projection changes (a rewritten view
// always has a new revision) or a version one of its data names follows
// changes. A pinned binding (`{ source_id, revision }`) reads the source's
// history state for that revision and ignores later revisions; it still
// redraws when the source is removed.
import { combineLatest, map, of, switchMap } from "rxjs";
import { SourceUnavailable } from "./page-source-store.ts";
import { CSV_UNREADABLE } from "./sift-dataset.ts";
import { versionKey } from "./source-follow.ts";
import { viewDrawMachine } from "./view-draw-machine.ts";

export type ViewProjection = import("./view-store.ts").ViewProjection;
export type ProjectedView = import("./view-store.ts").ProjectedView;
export type SourceVersion = import("./page-source-store.ts").SourceVersion;
export type PageSourceStore = import("./page-source-store.ts").PageSourceStore;
export type SourcesAnswerState = import("./page-source-store.ts").SourcesAnswerState;
export type ViewDrawState = import("./view-draw-machine.ts").ViewDrawState;
export type ViewDrawEvent = import("./view-draw-machine.ts").ViewDrawEvent;
export type ViewDrawEffect = import("./view-draw-machine.ts").ViewDrawEffect;
export type ViewProblem = {
  source_id: string;
  reason: string;
  revision?: string;
  message?: string;
};
export type ViewPlanEntry = { name: string; version: SourceVersion | null };
export type ViewDrawPlan = {
  key: string;
  view: ProjectedView;
  entries: ViewPlanEntry[];
  note: string | null;
  missing: boolean;
};
export type DisposableTable = { dispose?: () => void };
export type ActiveViewLoad = {
  controller: AbortController;
  plan: ViewDrawPlan;
  owned: Record<string, DisposableTable | null | undefined> | null;
  datasets: Record<string, unknown> | null;
};
export type DrawnChart = {
  destroy(): void;
  update?(datasets: Record<string, unknown>): boolean;
};
export type ViewDrawRenderer = {
  draw: (input: {
    view: ProjectedView;
    datasets: Record<string, unknown>;
    note: string | null;
  }) => DrawnChart;
  show: (input: {
    state: ViewDrawState["name"];
    sentence: string | null;
    note: string | null;
    title: string | null;
  }) => void;
};
export type ChartSpecChecker = (
  spec: unknown,
  options: { datasets: string[] },
) => { ok: true; names: string[] } | { ok: false; error: string };

/** What an embed says while its view or its tables load, when they fail
 * to, and when the chart itself can't be drawn. */
export const VIEW_STATUS = Object.freeze({
  waiting: "Loading chart…",
  failed: "This chart's data couldn't be loaded.",
  unreachable: "This chart's data isn't on this device yet. It draws when Pages reconnects.",
  broken: "This chart couldn't be drawn.",
});

const quoted = (ids: readonly string[]): string =>
  ids.length === 1
    ? `"${ids[0]}"`
    : `${ids
        .slice(0, -1)
        .map((id) => `"${id}"`)
        .join(", ")} and "${ids.at(-1)}"`;

/**
 * The one sentence a drawn chart carries when some of its data couldn't be
 * read, or null. `problems` lists `{ source_id, reason, revision? }`: a
 * source the Page doesn't hold (`missing`), a derived source with no current
 * result (`problem`, with its `message`) or a pinned revision its history
 * doesn't hold (`revision`). Removed sources come first.
 */
export function viewNote(problems: readonly ViewProblem[]): string | null {
  const gone = [
    ...new Set(
      problems
        .filter((p) => p.reason !== "revision" && p.reason !== "problem")
        .map((p) => p.source_id),
    ),
  ];
  if (gone.length)
    return gone.length === 1
      ? `This chart's source ${quoted(gone)} isn't on this Page.`
      : `This chart's sources ${quoted(gone)} aren't on this Page.`;
  const derived = problems.find((p) => p.reason === "problem");
  if (derived) return `This chart's source "${derived.source_id}" has no data. ${derived.message}`;
  const pinned = problems.find((p) => p.reason === "revision");
  return pinned
    ? `This chart's source "${pinned.source_id}" has no revision ${pinned.revision} on this Page.`
    : null;
}

/**
 * The plan for drawing `view` (a ready projection's view) over the data
 * names the spec reads (`names`), resolved against `sources` now. `serial`
 * numbers the projection, so a rewritten view always makes a new key. Each
 * entry is `{ name, version }`, `version` null for data the Page can't
 * supply; that data draws as no rows. `missing` says whether a binding
 * names a source the Page's sources document doesn't hold.
 */
export function viewPlan(
  view: ProjectedView,
  names: readonly string[],
  sources: PageSourceStore,
  serial: number,
): ViewDrawPlan {
  const entries: ViewPlanEntry[] = [];

  const problems: ViewProblem[] = [];
  const data = view.data ?? {};
  for (const name of names) {
    const binding = data[name];

    let version: SourceVersion | null = null;
    try {
      version = sources.resolve(binding);
    } catch (error) {
      if (!(error instanceof SourceUnavailable)) throw error;
      problems.push({
        source_id: binding.source_id,
        reason: error.reason,
        ...(binding.revision && { revision: binding.revision }),
        ...(error.reason === "problem" && { message: error.message }),
      });
    }
    entries.push({ name, version });
  }
  const note = viewNote(problems);
  const key = [
    `${view.view_id}#${serial}@${view.revision}`,
    ...entries.map(({ name, version }) => `${name}=${version ? versionKey(version) : "none"}`),
    // A derived source's problem can change while its data stays absent.
    ...(note ? [note] : []),
  ].join("|");
  return {
    key,
    view,
    entries,
    note,
    missing: problems.some((problem) => problem.reason === "missing"),
  };
}

const BROKEN: Readonly<Extract<ViewDrawEvent, { type: "blocked" }>> = Object.freeze({
  type: "blocked",
  sentence: VIEW_STATUS.broken,
});

const PENDING: Readonly<Extract<ViewDrawEvent, { type: "pending" }>> = Object.freeze({
  type: "pending",
});

const UNREACHABLE: Readonly<Extract<ViewDrawEvent, { type: "unreachable" }>> = Object.freeze({
  type: "unreachable",
});

/**
 * Draw the view `view$` projects. Options:
 * - `sources`: the Page's source store.
 * - `decode(bytes, limits)`: the chart's decoder for a source's bytes; what it
 *   resolves with is the dataset the chart reads.
 * - `checkChartSpec(spec, { datasets })`: shared/chart-spec.ts. It runs
 *   before every plan, so a refused spec loads nothing.
 * - `sourcesAnswer$`: what the Page knows about its sources document
 *   (page-source-store.ts `sourcesAnswer`). A plan that names a source the
 *   store doesn't hold draws without it only once the answer is `known`;
 *   while it is `unknown` the embed waits, and while it is `unreachable` it
 *   waits saying it draws when Pages reconnects. Omitted, the store's
 *   contents are the answer.
 * - `render.draw({ view, datasets, note })` mounts a chart and returns
 *   `{ destroy, update? }`; `update(datasets)` gives it new rows in place, and
 *   answers false when it can't; `render.show({ state, sentence, note, title })` shows the
 *   embed's state after each step.
 * Returns `{ destroy, state }`.
 */
export function createViewDraw({
  view$,
  sources,
  sourcesAnswer$ = of("known"),
  decode,
  checkChartSpec,
  render,
}: {
  view$: import("rxjs").Observable<ViewProjection>;
  sources: PageSourceStore;
  sourcesAnswer$?: import("rxjs").Observable<SourcesAnswerState>;
  decode: (
    bytes: Uint8Array,
    limits: typeof import("./sift-dataset.ts").DATAFRAME_LIMITS,
  ) => unknown;
  checkChartSpec: ChartSpecChecker;
  render: ViewDrawRenderer;
}) {
  let model = viewDrawMachine.initial;

  let latest: ViewDrawPlan | null = null;

  let chart: { instance: DrawnChart; plan: ViewDrawPlan } | null = null;
  let serial = 0;

  let title: string | null = null;

  const loads: Map<number, ActiveViewLoad> = new Map();

  const show = () => {
    const shown = model.name === "drawn" || model.name === "loading" ? (chart?.plan ?? null) : null;
    render.show({
      state: model.name,
      sentence:
        model.name === "blocked"
          ? model.sentence
          : model.name === "failed"
            ? model.cause === "draw"
              ? VIEW_STATUS.broken
              : model.reason
                ? `${VIEW_STATUS.failed} ${model.reason}`
                : VIEW_STATUS.failed
            : model.name === "unreachable"
              ? VIEW_STATUS.unreachable
              : model.name === "waiting" || (model.name === "loading" && !chart)
                ? VIEW_STATUS.waiting
                : null,
      note: shown?.note ?? null,
      title,
    });
  };

  // Events an effect raises (a chart that threw while mounting) wait until
  // the current step's effects have run.

  const raised: ViewDrawEvent[] = [];
  let stepping = false;

  const step = (event: ViewDrawEvent) => {
    raised.push(event);
    if (stepping) return;
    stepping = true;
    try {
      while (raised.length) {
        const nextEvent = raised.shift();
        if (!nextEvent) continue;
        const result = viewDrawMachine.step(model, nextEvent);
        if (result.rejected) continue;
        model = result.state;
        for (const effect of result.effects) run(effect);
        show();
      }
    } finally {
      stepping = false;
    }
  };

  const free = (
    datasets: Record<string, DisposableTable | null | undefined> | null | undefined,
  ) => {
    for (const table of Object.values(datasets ?? {})) table?.dispose?.();
  };

  /** Tear the drawn chart down. The embed lets go of it first, so a
   * destructor that throws leaves nothing referenced and stops nothing
   * after it. */
  const tearDown = () => {
    const previous = chart;
    chart = null;
    try {
      previous?.instance.destroy();
    } catch {}
  };

  function run(effect: ViewDrawEffect) {
    switch (effect.type) {
      case "load":
        if (latest) return start(effect.generation, latest);
        return;
      case "cancel": {
        const load = loads.get(effect.generation);
        loads.delete(effect.generation);
        load?.controller.abort();
        free(load?.owned);
        return;
      }
      case "release": {
        const load = loads.get(effect.generation);
        loads.delete(effect.generation);
        free(load?.owned);
        return;
      }
      case "draw": {
        const load = loads.get(effect.generation);
        loads.delete(effect.generation);
        if (!load) return;
        try {
          // The same view with other rows: the drawn chart takes them.
          if (
            chart?.plan.view === load.plan.view &&
            chart.plan.note === load.plan.note &&
            chart.instance.update?.(load.datasets ?? {})
          ) {
            chart.plan = load.plan;
            return;
          }
          tearDown();
          const instance = render.draw({
            view: load.plan.view,
            datasets: load.datasets ?? {},
            note: load.plan.note,
          });
          chart = { instance, plan: load.plan };
        } catch {
          step({ type: "drawFailed", generation: effect.generation });
        } finally {
          // The chart copied what it reads when it mounted; a chart that
          // threw keeps nothing.
          free(load.owned);
        }
        return;
      }
      case "clear":
        return tearDown();
    }
    const unknownEffect = effect as { type?: unknown };
    throw new Error(`unknown effect ${unknownEffect.type}`);
  }

  /**
   * Load `plan`'s tables as load `generation`: each source version once,
   *  however many data names read it.
   */
  function start(generation: number, plan: ViewDrawPlan) {
    const controller = new AbortController();
    // `owned` holds each decoded table once, by version, to free;
    // `datasets` names them by data name, to draw.

    const load: ActiveViewLoad = { controller, plan, owned: null, datasets: null };
    loads.set(generation, load);
    let resolver;
    try {
      resolver = sources.resolver(decode);
    } catch {
      // The Page's sources closed: this load can't run.
      queueMicrotask(() => step({ type: "loadFailed", generation }));
      return;
    }

    const byVersion: Map<string, Promise<DisposableTable | null | undefined>> = new Map();
    for (const { version } of plan.entries) {
      if (!version) continue;
      const id = versionKey(version);
      if (byVersion.has(id)) continue;
      const live = sources.columnsOf(version);
      if (live) byVersion.set(id, Promise.resolve(live as DisposableTable));
      else
        byVersion.set(
          id,
          resolver
            .load(version, { signal: controller.signal })
            .then((loaded) => loaded.table as DisposableTable | null | undefined),
        );
    }
    const ids = [...byVersion.keys()];
    Promise.allSettled(byVersion.values()).then((results) => {
      const owned: Record<string, DisposableTable | null | undefined> = Object.fromEntries(
        results.flatMap((result, index) =>
          result.status === "fulfilled"
            ? [[ids[index], result.value] as [string, DisposableTable | null | undefined]]
            : [],
        ),
      );
      if (controller.signal.aborted || loads.get(generation) !== load) return free(owned);
      if (results.some((result) => result.status === "rejected")) {
        // The failed load's record goes with the machine's release.
        load.owned = owned;
        // A CSV the converter refused says why: its plain reason, already
        // bounded (csv-arrow.ts).
        const unreadable = results.find((result) => {
          if (result.status !== "rejected") return false;
          const reason =
            result.reason !== null && typeof result.reason === "object"
              ? (result.reason as { name?: unknown })
              : null;
          return reason?.name === CSV_UNREADABLE;
        });
        const unreadableMessage =
          unreadable?.status === "rejected" &&
          unreadable.reason !== null &&
          typeof unreadable.reason === "object" &&
          typeof (unreadable.reason as { message?: unknown }).message === "string"
            ? (unreadable.reason as { message: string }).message
            : "";
        return step({
          type: "loadFailed",
          generation,
          ...(unreadableMessage && { reason: unreadableMessage.slice(0, 240) }),
        });
      }
      load.owned = owned;
      load.datasets = Object.fromEntries(
        plan.entries.map(({ name, version }) => [name, version ? owned[versionKey(version)] : []]),
      );
      step({ type: "loaded", generation });
    });
  }

  const subscription = view$
    .pipe(
      switchMap((projection) => {
        if (projection.status === "pending") return of({ type: "pending" } as ViewDrawEvent);
        if (projection.status === "unavailable") {
          title = null;
          return of({ type: "blocked", sentence: projection.sentence } as ViewDrawEvent);
        }
        const { view } = projection;
        const number = ++serial;
        title = view.title ?? null;
        // A check or a plan that throws blocks this view with one sentence;
        // the stream lives on, so the view's next revision draws.
        const viewData = view.data ?? {};
        let checked;
        try {
          checked = checkChartSpec(view.spec, { datasets: Object.keys(viewData) });
        } catch {
          return of(BROKEN);
        }
        if (!checked.ok) return of({ type: "blocked", sentence: checked.error } as ViewDrawEvent);
        const ids = [...new Set(checked.names.map((name) => viewData[name].source_id))];
        return combineLatest([sources.versions(ids), sourcesAnswer$]).pipe(
          map(([, answer]) => {
            let plan: ViewDrawPlan;
            try {
              plan = viewPlan(view, checked.names, sources, number);
            } catch {
              return BROKEN;
            }
            if (plan.missing && answer === "unknown") return PENDING;
            if (plan.missing && answer === "unreachable") return UNREACHABLE;
            latest = plan;
            return { type: "plan", key: latest.key } as ViewDrawEvent;
          }),
        );
      }),
    )
    .subscribe(step);
  show();

  return {
    get state(): ViewDrawState {
      return model;
    },
    /**
     * Loads this embed still holds a record of: running, or loaded and not
     *   yet drawn.
     */
    get loads(): number {
      return loads.size;
    },
    destroy() {
      try {
        subscription.unsubscribe();
      } finally {
        step({ type: "destroy" });
      }
    },
  };
}
