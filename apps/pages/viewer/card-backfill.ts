// The owner's library draws card pictures for Pages that have none
// (docs/adr/pages-card-picture-backfill.md). Agents write Pages their owner
// may never open, so the open-Page capture (card-capture.ts) never draws
// them; their grid card stays the JSON card, whose charts, diagrams, tables
// and images are placeholders.
//
// The library offers a Page when the row says the account owns it and its
// listed JSON card is `rich` with no current picture
// (card-backfill-offers.ts). One Page is worked at a time, CARD_BACKFILL_GAP_MS
// apart, only when the main thread is idle and the tab is visible, and at
// most CARD_BACKFILL_PER_VISIT per visit. A turn opens the Page with a card
// reader (page-reader.ts), mounts its first screen in both themes
// (card-shell.ts), and uploads through the capture's route only when the
// first screen drew whole (the shell's `unfinishedFirstScreen`) and
// something other than a caption drew. Each
// turn's outcome is recorded per account (card-backfill-record.ts).
//
// The Page host decides every upload, as for a capture: the owner only, the
// hash of its loaded document, one upload per theme a minute.
import {
  EMPTY,
  Observable,
  Subject,
  Subscription,
  distinctUntilChanged,
  fromEvent,
  map,
  startWith,
  switchMap,
  timer,
} from "rxjs";
import { defineMachine, reject } from "../shared/machine.ts";
import { captureAllowed } from "./card-raster.ts";
import { whenIdle } from "./card-shrink.ts";
import type { CardBackfillOutcome } from "./card-backfill-record.ts";

export type SchedulerLike = import("rxjs").SchedulerLike;
export type NavigatorCapabilities = import("./card-raster.ts").NavigatorCapabilities;
export type FirstScreenWidget = import("./card-shell.ts").FirstScreenWidget;
export type PageReader = import("./page-reader.ts").PageReader;
/**
 * Opens a Page for one draw: as its owner, once its document's card hash is
 * `cardHash` (openPageReader with `owner` and an `until` on the card hash).
 */
export type OpenCardReader = (options: {
  pageId: string;
  principal: string;
  cardHash: string;
  signal: AbortSignal;
}) => Promise<PageReader>;
export type CardBackfillCandidate = { page_id: string; card_hash: string };
export type CardBackfillStep = "opening" | "drawing" | "uploading";
export type CardBackfillDone = { page_id: string; outcome: CardBackfillOutcome };
export type CardBackfillContext = {
  visible: boolean;
  queue: CardBackfillCandidate[];
  done: CardBackfillDone[];
};
export type CardBackfillState =
  | (CardBackfillContext & { name: "idle" })
  | (CardBackfillContext & { name: "waiting" })
  | (CardBackfillContext & { name: CardBackfillStep; target: CardBackfillCandidate })
  | (CardBackfillContext & { name: "stopped" });
export type CardBackfillEvent =
  | { type: "offered"; candidate: CardBackfillCandidate }
  | { type: "visible" }
  | { type: "hidden" }
  | { type: "elapsed" }
  | { type: "progressed"; page_id: string; step: "drawing" | "uploading" }
  | { type: "finished"; page_id: string; outcome: CardBackfillOutcome }
  | { type: "stop" };
export type CardBackfillEffect =
  | { type: "arm" }
  | { type: "disarm" }
  | { type: "start"; candidate: CardBackfillCandidate }
  | { type: "cancel" }
  | { type: "record"; candidate: CardBackfillCandidate; outcome: CardBackfillOutcome };
/** One turn: `progress(step)` before each later step; resolves with its outcome. */
export type CardBackfillTurn = (
  candidate: CardBackfillCandidate,
  signal: AbortSignal,
  progress: (step: "drawing" | "uploading") => void,
) => Promise<CardBackfillOutcome>;
export type CardBackfillOptions = {
  visible$: Observable<boolean>;
  turn: CardBackfillTurn;
  record: (candidate: CardBackfillCandidate, outcome: CardBackfillOutcome) => void;
  scheduler?: SchedulerLike;
  gapMs?: number;
  perVisit?: number;
  idle?: () => Observable<unknown>;
  onError?: (error: unknown) => void;
};

/** The gap before each Page's turn. The turn then waits for an idle thread. */
export const CARD_BACKFILL_GAP_MS = 5_000;
/** The most Pages one library visit draws. */
export const CARD_BACKFILL_PER_VISIT = 6;

const HASH = /^[0-9a-f]{64}$/;
const STEPS: readonly string[] = ["opening", "drawing", "uploading"];
const OUTCOMES: readonly CardBackfillOutcome[] = [
  "uploaded",
  "empty",
  "refused",
  "waiting",
  "busy",
  "throttled",
  "failed",
  "stale",
];

function assertCandidate(value: unknown) {
  const candidate = value as Record<string, unknown> | null | undefined;
  if (typeof candidate?.page_id !== "string" || candidate.page_id === "")
    throw Error("a candidate needs a page_id");
  if (typeof candidate.card_hash !== "string" || !HASH.test(candidate.card_hash))
    throw Error("a candidate needs a card hash");
}

const assertOutcome = (outcome: unknown) => {
  if (typeof outcome !== "string" || !OUTCOMES.includes(outcome as CardBackfillOutcome))
    throw Error("an outcome is one of the backfill outcomes");
};

const context = (state: Record<string, unknown>) => {
  if (typeof state.visible !== "boolean") throw Error("visible must be a boolean");
  if (!Array.isArray(state.queue)) throw Error("queue must be an array");
  state.queue.forEach(assertCandidate);
  if (!Array.isArray(state.done)) throw Error("done must be an array");
  for (const raw of state.done) {
    const entry = raw as { page_id?: unknown; outcome?: unknown } | null | undefined;
    if (typeof entry?.page_id !== "string") throw Error("a done entry needs a page_id");
    assertOutcome(entry.outcome);
  }
};

const quiet = (state: Record<string, unknown>) => {
  context(state);
  if ("target" in state) throw Error(`${state.name} has no target`);
};

const working = (state: Record<string, unknown>) => {
  context(state);
  if (!state.visible) throw Error(`${state.name} needs a visible tab`);
  assertCandidate(state.target);
};

/**
 * Whether a turn should wait for its gap: a Page waits, the tab shows, and
 * the visit's budget isn't spent. Every finished turn counts, whatever its
 * outcome; a turn cut short by a hidden tab doesn't.
 */
export const wantsTurn = (
  state: Pick<CardBackfillContext, "visible" | "queue" | "done">,
  perVisit: number = CARD_BACKFILL_PER_VISIT,
): boolean => state.visible && state.queue.length > 0 && state.done.length < perVisit;

function offeredBefore(state: CardBackfillState, pageId: string): boolean {
  return (
    ("target" in state && state.target.page_id === pageId) ||
    state.queue.some((candidate) => candidate.page_id === pageId) ||
    state.done.some((entry) => entry.page_id === pageId)
  );
}

function settle(
  state: CardBackfillState,
  effects: CardBackfillEffect[],
  perVisit: number,
): Extract<CardBackfillState, { name: "idle" | "waiting" }> {
  const rest = { visible: state.visible, queue: state.queue, done: state.done };
  if (wantsTurn(rest, perVisit)) {
    if (state.name !== "waiting") effects.push({ type: "arm" });
    return { ...rest, name: "waiting" };
  }
  if (state.name === "waiting") effects.push({ type: "disarm" });
  return { ...rest, name: "idle" };
}

/**
 * One library visit's backfill pass, with the visit's budget `perVisit`.
 *
 * Every state carries `visible`, `queue` (offered Pages not yet worked, in
 * offer order) and `done` (`{ page_id, outcome }` per finished turn).
 *
 * States: idle (nothing to do, the tab is hidden, or the budget is spent),
 * waiting (the gap timer runs), opening, drawing and uploading (`target` is
 * the Page in its turn, at that step), stopped (the library closed;
 * terminal).
 *
 * Events: `offered`, `visible`, `hidden`, `elapsed` (the gap passed and the
 * main thread is idle), `progressed` (the turn reached `step`), `finished`
 * (`outcome`), `stop`.
 *
 * Effects: `arm` and `disarm` the gap timer, `start` a turn, `cancel` the
 * running turn, `record` a finished turn's outcome.
 */
export function cardBackfillMachine(perVisit: number = CARD_BACKFILL_PER_VISIT) {
  return defineMachine({
    name: "card-backfill",
    states: ["idle", "waiting", "opening", "drawing", "uploading", "stopped"],
    events: ["offered", "visible", "hidden", "elapsed", "progressed", "finished", "stop"],
    initial: { name: "idle", visible: false, queue: [], done: [] } as CardBackfillState,
    cases: {
      "idle/offered": ["known", "held", "spent", "wants"],
      "waiting/offered": ["known", "queued"],
      "opening/offered": ["known", "queued"],
      "drawing/offered": ["known", "queued"],
      "uploading/offered": ["known", "queued"],
      "idle/visible": ["already", "holds", "wants"],
      "idle/hidden": ["already", "hides"],
      "opening/progressed": ["mine", "stale", "out of order"],
      "drawing/progressed": ["mine", "stale", "out of order"],
      "uploading/progressed": ["stale", "out of order"],
      "opening/finished": ["mine", "stale"],
      "drawing/finished": ["mine", "stale"],
      "uploading/finished": ["mine", "stale"],
    },
    validate: {
      states: {
        idle: quiet,
        waiting: (state) => {
          quiet(state);
          if (!wantsTurn(state as CardBackfillContext, perVisit))
            throw Error("waiting needs a visible tab, a Page and budget");
        },
        opening: working,
        drawing: working,
        uploading: working,
        stopped: (state) => {
          quiet(state);
          if (state.visible || (state.queue as unknown[]).length)
            throw Error("stopped holds nothing to do");
        },
      },
      events: {
        offered: (event) => assertCandidate(event.candidate),
        progressed: (event) => {
          if (typeof event.page_id !== "string") throw Error("progressed needs a page_id");
          if (event.step !== "drawing" && event.step !== "uploading")
            throw Error("progressed names drawing or uploading");
        },
        finished: (event) => {
          if (typeof event.page_id !== "string") throw Error("finished needs a page_id");
          assertOutcome(event.outcome);
        },
      },
      effects: {
        arm: () => {},
        disarm: () => {},
        start: (effect) => assertCandidate(effect.candidate),
        cancel: () => {},
        record: (effect) => {
          assertCandidate(effect.candidate);
          assertOutcome(effect.outcome);
        },
      },
    },

    transition(
      state: CardBackfillState,
      event: CardBackfillEvent,
    ): import("../shared/machine.ts").TransitionResult<CardBackfillState, CardBackfillEffect> {
      const effects: CardBackfillEffect[] = [];
      if (state.name === "stopped") return reject(state, "stopped");
      switch (event.type) {
        case "offered": {
          if (offeredBefore(state, event.candidate.page_id))
            return reject(state, "offered this visit");
          const queue = [...state.queue, event.candidate];
          if (state.name !== "idle") return { state: { ...state, queue }, effects };
          return { state: settle({ ...state, queue }, effects, perVisit), effects };
        }
        case "visible":
          if (state.visible) return reject(state, "already visible");
          return { state: settle({ ...state, visible: true }, effects, perVisit), effects };
        case "hidden": {
          if (!state.visible) return reject(state, "already hidden");
          if ("target" in state) {
            // The Page goes back to the front, unrecorded: a hidden tab
            // says nothing about whether it can be drawn.
            effects.push({ type: "cancel" });
            const next: CardBackfillState = {
              name: "idle",
              visible: false,
              queue: [state.target, ...state.queue],
              done: state.done,
            };
            return { state: settle(next, effects, perVisit), effects };
          }
          return { state: settle({ ...state, visible: false }, effects, perVisit), effects };
        }
        case "elapsed": {
          if (state.name !== "waiting") return reject(state, "no gap timer is running");
          const [target, ...queue] = state.queue;
          effects.push({ type: "start", candidate: target });
          return { state: { ...state, name: "opening", target, queue }, effects };
        }
        case "progressed": {
          if (!("target" in state) || state.target.page_id !== event.page_id)
            return reject(state, "not this Page's turn");
          const next = STEPS[STEPS.indexOf(state.name) + 1];
          if (next !== event.step) return reject(state, "steps run in order");
          return { state: { ...state, name: event.step }, effects };
        }
        case "finished": {
          if (!("target" in state) || state.target.page_id !== event.page_id)
            return reject(state, "not this Page's turn");
          effects.push({ type: "record", candidate: state.target, outcome: event.outcome });
          const done = [...state.done, { page_id: event.page_id, outcome: event.outcome }];
          return {
            state: settle(
              { name: "idle", visible: state.visible, queue: state.queue, done },
              effects,
              perVisit,
            ),
            effects,
          };
        }
        case "stop": {
          if (state.name === "waiting") effects.push({ type: "disarm" });
          if ("target" in state) effects.push({ type: "cancel" });
          return {
            state: { name: "stopped", visible: false, queue: [], done: state.done },
            effects,
          };
        }
        default: {
          const unknownEvent = event as { type?: unknown };
          throw Error(`unknown event ${unknownEvent.type}`);
        }
      }
    },
  });
}

/**
 * The machine with its effects at the edge.
 *
 * - `visible$`: whether the tab is visible.
 * - `turn(candidate, signal, progress)`: one Page's turn; must stop when
 *   `signal` aborts.
 * - `record(candidate, outcome)`: remember a finished turn.
 * - `scheduler`, `gapMs`, `perVisit`, `idle()`: pacing.
 */
export class CardBackfill {
  declare machine: ReturnType<typeof cardBackfillMachine>;
  state: CardBackfillState;
  #gap: Subject<boolean> = new Subject();
  #subscription = new Subscription();
  #abort: AbortController | null = null;
  /** The running or last turn, so a new one starts only after it ends. */
  #running = Promise.resolve();
  declare turn: CardBackfillTurn;
  declare record: CardBackfillOptions["record"];
  declare onError: (error: unknown) => void;

  constructor({
    visible$,
    turn,
    record,
    scheduler,
    gapMs = CARD_BACKFILL_GAP_MS,
    perVisit = CARD_BACKFILL_PER_VISIT,
    idle = () => whenIdle(),
    onError = () => {},
  }: CardBackfillOptions) {
    this.machine = cardBackfillMachine(perVisit);
    this.state = this.machine.initial;
    this.turn = turn;
    this.record = record;
    this.onError = onError;
    this.#subscription.add(
      this.#gap
        .pipe(
          switchMap((armed) =>
            armed ? timer(gapMs, scheduler).pipe(switchMap(() => idle())) : EMPTY,
          ),
        )
        .subscribe(() => this.dispatch({ type: "elapsed" })),
    );
    this.#subscription.add(
      visible$
        .pipe(distinctUntilChanged())
        .subscribe((visible) => this.dispatch({ type: visible ? "visible" : "hidden" })),
    );
  }

  offer(candidate: CardBackfillCandidate) {
    return this.dispatch({ type: "offered", candidate });
  }

  dispatch(event: CardBackfillEvent) {
    const result = this.machine.step(this.state, event);
    if (result.rejected) return result;
    this.state = result.state;
    for (const effect of result.effects) this.#run(effect);
    return result;
  }

  /** Leave the library: cancel a running turn and the gap timer. */
  stop() {
    this.dispatch({ type: "stop" });
    this.#subscription.unsubscribe();
  }

  #run(effect: CardBackfillEffect) {
    switch (effect.type) {
      case "arm":
        return this.#gap.next(true);
      case "disarm":
        return this.#gap.next(false);
      case "cancel":
        this.#abort?.abort();
        this.#abort = null;
        return;
      case "record":
        try {
          this.record(effect.candidate, effect.outcome);
        } catch (error) {
          this.onError(error);
        }
        return;
      case "start": {
        const abort = new AbortController();
        this.#abort = abort;
        const { candidate } = effect;
        const pageId = candidate.page_id;
        this.#running = this.#running.then(async () => {
          if (abort.signal.aborted) return;
          let outcome: CardBackfillOutcome;
          try {
            outcome = await this.turn(candidate, abort.signal, (step) => {
              if (!abort.signal.aborted)
                this.dispatch({ type: "progressed", page_id: pageId, step });
            });
          } catch (error) {
            if (abort.signal.aborted) return;
            this.onError(error);
            outcome = "failed";
          }
          if (abort.signal.aborted) return;
          this.dispatch({ type: "finished", page_id: pageId, outcome });
        });
        return;
      }
    }
  }
}

/**
 * Whether a mounted first screen is worth storing: `true`, or the outcome
 * that ends the turn without an upload. A widget still waiting may finish
 * on a later visit; a screen where only captions drew, or nothing drew,
 * adds nothing to the JSON card. The shell declines a first screen with a
 * view or table that failed before it asks (card-shell.ts `unfinishedFirstScreen`);
 * that turn ends `failed`, which a later visit tries again.
 */
export function acceptFirstScreen(
  report: readonly FirstScreenWidget[],
): true | "waiting" | "empty" {
  if (report.some((widget) => widget.state === "waiting")) return "waiting";
  if (!report.some((widget) => widget.state === "drawn" && widget.renderer !== "caption"))
    return "empty";
  return true;
}

/** The outcome an upload's refusal means. */
export function uploadRefusal(status: number): CardBackfillOutcome {
  if (status === 429) return "throttled";
  if (status === 409) return "stale";
  if (status === 401 || status === 403 || status === 404) return "refused";
  return "failed";
}

/**
 * One Page's turn: open it, draw both themes, upload both. `open` is
 * an OpenCardReader, `draw` is renderCardImages.
 */
export async function backfillCard(
  candidate: CardBackfillCandidate,
  {
    principal,
    signal,
    progress,
    fetch,
    open,
    draw,
  }: {
    principal: string;
    signal: AbortSignal;
    progress: (step: "drawing" | "uploading") => void;
    fetch: (input: string, init?: RequestInit) => Promise<Response>;
    open: OpenCardReader;
    draw: typeof import("./card-shell.ts").renderCardImages;
  },
): Promise<CardBackfillOutcome> {
  const { page_id: pageId, card_hash: hash } = candidate;
  let reader: PageReader;
  try {
    reader = await open({ pageId, principal, cardHash: hash, signal });
  } catch (error) {
    signal.throwIfAborted();
    const reason = (error as { reason?: unknown } | null)?.reason;
    if (reason === "not_owner") return "refused";
    if (reason === "busy") return "busy";
    if (reason === "stale") return "stale";
    throw error;
  }
  let images: import("./card-shell.ts").CardImage[];
  try {
    progress("drawing");
    try {
      images = await draw({
        doc: reader.doc,
        pageId,
        signal,
        views: reader.views,
        sources: reader.sources,
        stateDoc$: reader.stateDoc$,
        accept: acceptFirstScreen,
      });
    } catch (error) {
      signal.throwIfAborted();
      const reason = (error as { name?: unknown; reason?: unknown } | null)?.reason;
      if (
        (error as Error)?.name === "CardDrawDeclined" &&
        (reason === "waiting" || reason === "failed" || reason === "empty")
      )
        return reason;
      throw error;
    }
  } finally {
    reader.close();
  }
  progress("uploading");
  // Every theme is tried: the host's gap is per theme, so a refusal of one
  // says nothing about the other, and the listing needs both.
  const refusals: CardBackfillOutcome[] = [];
  for (const { theme, blob } of images) {
    signal.throwIfAborted();
    const upload = await fetch(`/api/pages/${pageId}/card-image?hash=${hash}&theme=${theme}`, {
      method: "PUT",
      headers: { "Content-Type": blob.type },
      body: blob,
      signal,
    });
    if (!upload.ok) refusals.push(uploadRefusal(upload.status));
  }
  return UPLOAD_REFUSAL_ORDER.find((outcome) => refusals.includes(outcome)) ?? "uploaded";
}

/** When themes are refused differently, the outcome the turn records. */
const UPLOAD_REFUSAL_ORDER: readonly CardBackfillOutcome[] = [
  "refused",
  "stale",
  "throttled",
  "failed",
];

/**
 * Start a backfill pass for one visit to the library as `principal`. Returns
 * `{ offer, stop }`. On Save-Data or a low-memory device (captureAllowed),
 * and without a document, it does nothing.
 */
export function startCardBackfill({
  principal,
  record,
  browser = globalThis,
  fetch = globalThis.fetch?.bind(globalThis),
  scheduler,
  gapMs,
  perVisit,
  idle,
  // The reader shares its runtime with the editor, so it loads with it.
  loadReader = () => import("./page-editor.ts"),
  loadShell = () => import("./card-shell.ts"),
}: {
  principal: string;
  record: CardBackfillOptions["record"];
  browser?: { document?: Document; navigator?: NavigatorCapabilities };
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  scheduler?: SchedulerLike;
  gapMs?: number;
  perVisit?: number;
  idle?: () => Observable<unknown>;
  loadReader?: () => Promise<{
    openPageReader: typeof import("./page-reader.ts").openPageReader;
    pageCard: typeof import("../model/page-card.ts").pageCard;
  }>;
  loadShell?: () => Promise<{
    renderCardImages: typeof import("./card-shell.ts").renderCardImages;
    frameSnapshotRasterizer: typeof import("./card-shell.ts").frameSnapshotRasterizer;
  }>;
}): {
  offer: (candidate: CardBackfillCandidate) => unknown;
  stop: () => void;
  readonly state: CardBackfillState | null;
} {
  const document = browser.document;
  const fetchFn = fetch;
  if (!document || !fetchFn || !captureAllowed(browser.navigator))
    return { offer() {}, stop() {}, state: null };
  const visible$ = fromEvent(document, "visibilitychange").pipe(
    startWith(null),
    map(() => document.visibilityState === "visible"),
  );
  const backfill = new CardBackfill({
    visible$,
    scheduler,
    gapMs,
    perVisit,
    idle,
    record,
    turn: async (candidate, signal, progress) => {
      const [{ openPageReader, pageCard }, { renderCardImages, frameSnapshotRasterizer }] =
        await Promise.all([loadReader(), loadShell()]);
      return backfillCard(candidate, {
        principal,
        signal,
        progress,
        fetch: fetchFn,
        open: ({ cardHash, ...options }) =>
          openPageReader({
            ...options,
            owner: true,
            awaitState: true,
            until: async (doc) => (await pageCard(doc as never)).card_hash === cardHash,
          }),
        draw: (options) =>
          renderCardImages({ ...options, snapshotRasterizer: frameSnapshotRasterizer }),
      });
    },
    onError: (error) => {
      if (globalThis.process?.env?.NODE_TEST_CONTEXT) return;
      const err = error as { message?: unknown } | null | undefined;
      console.info(`Pages card picture: ${err?.message ?? error}`);
    },
  });
  return {
    offer: (candidate) => backfill.offer(candidate),
    stop: () => backfill.stop(),
    get state() {
      return backfill.state;
    },
  };
}
