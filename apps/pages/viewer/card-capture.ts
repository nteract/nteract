// The owner's tab draws its Page's grid card images (worker/card-images.ts).
//
// When the `card_hash` of the local document (model/page-card.ts, the same
// code the Page host runs) differs from the stored image's, and the tab is
// visible and has had no edit or input for CARD_CAPTURE_IDLE_MS, the tab renders the
// card shell offscreen (card-shell.ts, loaded on first use with its
// rasterizer) in light and dark and uploads both. A capture that starts
// begins a CARD_CAPTURE_REST_MS rest, so a Page captures at most once per
// rest however much it changes. Only one capture runs at a time; a change to
// the first screen, a hidden tab or leaving the Page cancels it, and so does
// input, which also gives back the rest.
//
// Nothing is uploaded unless the first screen drew whole (card-shell.ts
// `unfinishedFirstScreen`): every widget finished, and every view drew. A
// draw that is declined holds its hash for CARD_CAPTURE_HOLD_MS, then tries
// again. The tab remembers the last declined hash only; the rest bounds the
// draws of any other. So a view that was
// still loading gets its picture later and one that stays broken costs a
// draw per hold, not per rest. The stored picture, or the JSON card, stands
// meanwhile.
//
// The stored image's hash comes from one `GET /api/pages/:id/card-image`
// when the Page opens, then from each upload's answer: no request per edit.
// A picture an editor uploaded counts as none (`owner_drew`), so the
// owner's capture draws over it.
//
// A tab never captures on Save-Data, on a device reporting under 2 GB of
// memory (card-raster.ts captureAllowed), or for anyone but the Page's owner
// with write access. Every timer
// runs through an RxJS scheduler, so tests drive it on virtual time.
import {
  EMPTY,
  Subject,
  Subscription,
  debounceTime,
  defer,
  finalize,
  fromEvent,
  merge,
  switchMap,
  throttleTime,
  timer,
} from "rxjs";
import { defineMachine, reject } from "../shared/machine.ts";
import { captureAllowed } from "./card-raster.ts";

/** The stored image's hash, or null when there is none or an editor drew it. */
export function ownersHash(body: unknown): string | null {
  const answer = body as { card_hash?: unknown; owner_drew?: unknown } | null;
  if (answer?.owner_drew === false) return null;
  return typeof answer?.card_hash === "string" ? answer.card_hash : null;
}

export type PageAutomergeDoc = import("@automerge/automerge/slim").Doc<
  import("../types/pages.d.ts").PageDoc
>;
export type CardCaptureContext = {
  hash: string | null;
  stored: string | null;
  known: boolean;
  visible: boolean;
  resting: boolean;
  declined: string | null;
};
export type CardCaptureState =
  | (CardCaptureContext & { name: "idle" })
  | (CardCaptureContext & { name: "waiting"; hash: string })
  | (CardCaptureContext & { name: "capturing"; target: string })
  | (CardCaptureContext & { name: "stopped" });
export type CardCaptureEvent =
  | { type: "changed"; hash: string | null }
  | { type: "stored"; hash: string | null }
  | { type: "visible" }
  | { type: "hidden" }
  | { type: "input" }
  | { type: "elapsed" }
  | { type: "captured"; target: string; stored: string | null }
  | { type: "failed"; target: string }
  | { type: "declined"; target: string }
  | { type: "rested" }
  | { type: "released" }
  | { type: "stop" };
export type CardCaptureEffect =
  | { type: "arm" }
  | { type: "disarm" }
  | { type: "capture"; hash: string }
  | { type: "cancel" }
  | { type: "rest" }
  | { type: "unrest" }
  | { type: "hold" };
export type CardCaptureSessionLike = {
  pageId: string;
  doc: PageAutomergeDoc | null | undefined;
  access?: { role?: string } | null | undefined;
  canWrite?: boolean;
  hidden?: boolean;
  views?: import("./wordgard-views.ts").ViewReplicasLike | null;
  pageSources?: import("./page-source-store.ts").PageSourceStore | null;
  viewState?: import("./session.ts").PageSession["viewState"];
  subscribe: (listener: () => void) => () => void;
};
export type CardCaptureBrowserLike = {
  document?: Document | null;
  navigator?: import("./card-raster.ts").NavigatorCapabilities;
  addEventListener?: (type: string, listener: (event: PageTransitionEvent) => void) => void;
  removeEventListener?: (type: string, listener: (event: PageTransitionEvent) => void) => void;
};

/** Quiet time after the last change before a capture starts. */
export const CARD_CAPTURE_IDLE_MS = 3_000;
/** The shortest gap between two captures' starts. */
export const CARD_CAPTURE_REST_MS = 120_000;
/** How long a hash whose first screen didn't draw whole waits for another try. */
export const CARD_CAPTURE_HOLD_MS = 600_000;
/** How long the local hash waits for typing to pause before it's rebuilt. */
export const CARD_HASH_DEBOUNCE_MS = 1_000;

const HASH = /^[0-9a-f]{64}$/;

const hashOrNull = (value: unknown, label: string) => {
  if (value !== null && !(typeof value === "string" && HASH.test(value)))
    throw Error(`${label} must be a card hash or null`);
};

const context = (state: Record<string, unknown>) => {
  hashOrNull(state.hash, "hash");
  hashOrNull(state.stored, "stored");
  hashOrNull(state.declined, "declined");
  for (const flag of ["known", "visible", "resting"])
    if (typeof state[flag] !== "boolean") throw Error(`${flag} must be a boolean`);
};

const quiet = (state: Record<string, unknown>) => {
  context(state);
  if ("target" in state) throw Error(`${state.name} has no capture target`);
};

/**
 * Whether a capture should wait for quiet: there is something new to draw
 * and nothing holds it back.
 */
export const wantsCapture = (state: CardCaptureContext): boolean =>
  state.visible &&
  !state.resting &&
  state.known &&
  state.hash !== null &&
  state.hash !== state.stored &&
  state.hash !== state.declined;

/**
 * Settle an idle or waiting state (no capture running) after its context
 * changed. `rearm` restarts a running quiet timer: something changed.
 */
function settle(
  state: CardCaptureContext & { name: "idle" | "waiting"; target?: string },
  effects: CardCaptureEffect[],
  { rearm = false }: { rearm?: boolean } = {},
): Extract<CardCaptureState, { name: "idle" | "waiting" }> {
  const { target: _target, ...rest } = state;
  if (wantsCapture(rest) && rest.hash !== null) {
    if (rest.name !== "waiting" || rearm) effects.push({ type: "arm" });
    return { ...rest, hash: rest.hash, name: "waiting" };
  }
  if (rest.name === "waiting") effects.push({ type: "disarm" });
  return { ...rest, name: "idle" };
}

const INITIAL_CAPTURE_STATE: CardCaptureState = {
  name: "idle",
  hash: null,
  stored: null,
  known: false,
  visible: false,
  resting: false,
  declined: null,
};

/**
 * One Page's capture schedule.
 *
 * Every state carries `hash` (the local card hash, null while the first
 * screen is empty or not built yet), `stored` (the stored image's hash, null
 * when none), `known` (whether `stored` has been learned), `visible` (the
 * tab is visible and its account may capture), `resting` (a capture
 * started less than CARD_CAPTURE_REST_MS ago), and `declined` (the hash
 * whose first screen this tab drew unfinished less than
 * CARD_CAPTURE_HOLD_MS ago, null when none: it isn't captured again until
 * the hold ends).
 *
 * States: idle (nothing to do, or something holds it back), waiting (the
 * quiet timer runs), capturing (`target` is the hash being drawn), stopped
 * (the Page closed; terminal).
 *
 * Events: `changed` (the local hash was rebuilt after a change, `hash`),
 * `stored` (the stored hash, `hash`), `visible`, `hidden`, `input` (the
 * person pointed, typed, wheeled or scrolled), `elapsed` (the
 * quiet timer fired), `captured` (`target` uploaded; `stored` is the
 * server's answer), `failed` (`target` didn't upload), `declined` (`target`
 * drew unfinished, so nothing was uploaded), `rested` (the rest ended),
 * `released` (the hold ended), `stop`.
 *
 * Effects: `arm` and `disarm` the quiet timer, `capture` (`hash`), `cancel`
 * the running capture, `rest` (start the rest timer), `unrest` (drop it),
 * `hold` (start the hold timer).
 */
export const cardCaptureMachine = defineMachine({
  name: "card-capture",
  states: ["idle", "waiting", "capturing", "stopped"],
  events: [
    "changed",
    "stored",
    "visible",
    "hidden",
    "input",
    "elapsed",
    "captured",
    "failed",
    "declined",
    "rested",
    "released",
    "stop",
  ],
  initial: INITIAL_CAPTURE_STATE,
  cases: {
    "idle/changed": ["holds", "wants"],
    "waiting/changed": ["rearm", "settles"],
    "capturing/changed": ["same", "moved"],
    "idle/stored": ["holds", "wants"],
    "waiting/stored": ["wants", "current"],
    "idle/visible": ["holds", "wants"],
    "idle/rested": ["holds", "wants", "unrested"],
    "capturing/captured": ["mine", "stale"],
    "capturing/failed": ["mine", "stale"],
    "capturing/declined": ["mine", "stale"],
    "idle/released": ["holds", "wants", "unheld"],
  },
  validate: {
    states: {
      idle: quiet,

      waiting: (state: Record<string, unknown>) => {
        quiet(state);
        if (!wantsCapture(state as CardCaptureContext))
          throw Error("waiting needs something to capture");
      },

      capturing: (state: Record<string, unknown>) => {
        context(state);
        hashOrNull(state.target, "target");
        if (state.target === null) throw Error("capturing needs a target");
      },
      stopped: quiet,
    },
    events: {
      changed: (event: Record<string, unknown>) => hashOrNull(event.hash, "hash"),

      stored: (event: Record<string, unknown>) => hashOrNull(event.hash, "hash"),

      captured: (event: Record<string, unknown>) => {
        hashOrNull(event.target, "target");
        hashOrNull(event.stored, "stored");
      },

      failed: (event: Record<string, unknown>) => hashOrNull(event.target, "target"),

      declined: (event: Record<string, unknown>) => hashOrNull(event.target, "target"),
    },
    effects: {
      arm: () => {},
      disarm: () => {},

      capture: (effect: Record<string, unknown>) => hashOrNull(effect.hash, "hash"),
      cancel: () => {},
      rest: () => {},
      unrest: () => {},
      hold: () => {},
    },
  },

  transition(
    state: CardCaptureState,
    event: CardCaptureEvent,
  ): import("../shared/machine.ts").TransitionResult<CardCaptureState, CardCaptureEffect> {
    const effects: CardCaptureEffect[] = [];
    if (state.name === "stopped") return reject(state, "stopped");
    switch (event.type) {
      case "changed": {
        if (state.name === "capturing") {
          if (event.hash === state.target)
            return { state: { ...state, hash: event.hash }, effects };
          // The first screen moved on: this capture would be stale.
          effects.push({ type: "cancel" });
          return { state: settle({ ...state, name: "idle", hash: event.hash }, effects), effects };
        }
        return { state: settle({ ...state, hash: event.hash }, effects, { rearm: true }), effects };
      }
      case "stored": {
        const next = { ...state, stored: event.hash, known: true };
        if (next.name === "capturing") return { state: next, effects };
        return { state: settle(next, effects), effects };
      }
      case "visible":
        if (state.name === "capturing") return reject(state, "already visible");
        return { state: settle({ ...state, visible: true }, effects), effects };
      case "hidden": {
        if (state.name === "capturing") {
          effects.push({ type: "cancel" });
          return { state: settle({ ...state, name: "idle", visible: false }, effects), effects };
        }
        return { state: settle({ ...state, visible: false }, effects), effects };
      }
      case "input":
        // Quiet means no input either: a pointer, key, wheel or scroll
        // restarts the wait, and stops a capture before its rasterizing
        // lands in the middle of the interaction. The cancelled capture
        // doesn't count against the rest.
        if (state.name === "waiting") {
          effects.push({ type: "arm" });
          return { state, effects };
        }
        if (state.name === "capturing") {
          effects.push({ type: "cancel" }, { type: "unrest" });
          const next = { ...state, name: "idle", resting: false };
          return {
            state: settle(next as CardCaptureContext & { name: "idle"; target?: string }, effects, {
              rearm: true,
            }),
            effects,
          };
        }
        return reject(state, "nothing waits for quiet");
      case "elapsed":
        // A timer that fired as the state moved on.
        if (state.name !== "waiting") return reject(state, "no quiet timer is running");
        effects.push({ type: "capture", hash: state.hash }, { type: "rest" });
        return {
          state: { ...state, name: "capturing", target: state.hash, resting: true },
          effects,
        };
      case "captured":
      case "failed": {
        if (state.name !== "capturing" || event.target !== state.target)
          return reject(state, "not this capture");

        const next: CardCaptureContext & { name: "idle"; target?: string } =
          event.type === "captured"
            ? { ...state, name: "idle", stored: event.stored, known: true }
            : { ...state, name: "idle" };
        return { state: settle(next, effects), effects };
      }
      case "declined": {
        if (state.name !== "capturing" || event.target !== state.target)
          return reject(state, "not this capture");
        // A changed first screen cancels its capture, so `hash` is `target`
        // here and the state settles idle until the hold ends.
        effects.push({ type: "hold" });
        return {
          state: settle({ ...state, name: "idle", declined: event.target }, effects),
          effects,
        };
      }
      case "released": {
        if (state.declined === null) return reject(state, "nothing is held");
        if (state.name === "capturing") return { state: { ...state, declined: null }, effects };
        return { state: settle({ ...state, declined: null }, effects), effects };
      }
      case "rested": {
        if (!state.resting) return reject(state, "not resting");
        if (state.name === "capturing") return { state: { ...state, resting: false }, effects };
        return { state: settle({ ...state, resting: false }, effects), effects };
      }
      case "stop":
        if (state.name === "waiting") effects.push({ type: "disarm" });
        if (state.name === "capturing") effects.push({ type: "cancel" });
        return {
          state: {
            name: "stopped",
            hash: state.hash,
            stored: state.stored,
            known: state.known,
            visible: false,
            resting: state.resting,
            declined: state.declined,
          },
          effects,
        };
    }
    const unknownEvent = event as { type?: unknown };
    throw new Error(`unknown event ${unknownEvent.type}`);
  },
});

/**
 * The machine with its effects at the edge.
 *
 * - `hashes$`: an Observable of the local card hash (null while empty).
 * - `visible$`: an Observable of whether the tab may capture now.
 * - `input$`: an Observable that emits on the person's input.
 * - `readStored()`: resolves with the stored image's hash, or null.
 * - `capture(hash, signal)`: draws and uploads both themes; resolves with
 *   the server's stored hash. It must stop when `signal` aborts. It rejects
 *   with a CardDrawDeclined (card-shell.ts) when the first screen drew
 *   unfinished and nothing was uploaded.
 * - `scheduler`: the RxJS scheduler for every timer.
 */
export class CardCapture {
  declare capture;
  declare onError;

  state: CardCaptureState = cardCaptureMachine.initial;

  #idle: Subject<boolean> = new Subject();

  #rest: Subject<boolean> = new Subject();

  #hold: Subject<void> = new Subject();
  #subscription = new Subscription();

  #abort: AbortController | null = null;
  /**
   * The running or last capture, so a new one starts only after it ends.
   */
  #running: Promise<void> = Promise.resolve();

  constructor({
    hashes$,
    visible$,
    input$ = EMPTY,
    readStored,
    capture,
    scheduler,
    idleMs = CARD_CAPTURE_IDLE_MS,
    restMs = CARD_CAPTURE_REST_MS,
    holdMs = CARD_CAPTURE_HOLD_MS,
    onError = () => {},
  }: {
    hashes$: import("rxjs").Observable<string | null>;
    visible$: import("rxjs").Observable<boolean>;
    input$?: import("rxjs").Observable<unknown>;
    readStored: () => Promise<string | null | undefined> | string | null | undefined;
    capture: (hash: string, signal: AbortSignal) => Promise<string | null | undefined>;
    scheduler?: import("rxjs").SchedulerLike;
    idleMs?: number;
    restMs?: number;
    holdMs?: number;
    onError?: (error: unknown) => void;
  }) {
    this.capture = capture;
    this.onError = onError;
    this.#subscription.add(
      this.#idle
        .pipe(switchMap((armed) => (armed ? timer(idleMs, scheduler) : EMPTY)))
        .subscribe(() => this.dispatch({ type: "elapsed" })),
    );
    this.#subscription.add(
      this.#rest
        .pipe(switchMap((resting) => (resting ? timer(restMs, scheduler) : EMPTY)))
        .subscribe(() => this.dispatch({ type: "rested" })),
    );
    this.#subscription.add(
      this.#hold
        .pipe(switchMap(() => timer(holdMs, scheduler)))
        .subscribe(() => this.dispatch({ type: "released" })),
    );
    this.#subscription.add(hashes$.subscribe((hash) => this.dispatch({ type: "changed", hash })));
    this.#subscription.add(
      visible$.subscribe((visible) => this.dispatch({ type: visible ? "visible" : "hidden" })),
    );
    this.#subscription.add(input$.subscribe(() => this.dispatch({ type: "input" })));
    Promise.resolve()
      .then(readStored)
      .then(
        (hash) =>
          this.dispatch({
            type: "stored",
            hash: typeof hash === "string" && HASH.test(hash) ? hash : null,
          }),
        (error) => this.onError(error),
      );
  }

  dispatch(event: CardCaptureEvent) {
    const result = cardCaptureMachine.step(this.state, event);
    if (result.rejected) return result;
    this.state = result.state;
    for (const effect of result.effects) this.#run(effect);
    return result;
  }

  /** Leave the Page: cancel a running capture and every timer. */
  stop() {
    this.dispatch({ type: "stop" });
    this.#subscription.unsubscribe();
  }

  #run(effect: CardCaptureEffect) {
    switch (effect.type) {
      case "arm":
        return this.#idle.next(true);
      case "disarm":
        return this.#idle.next(false);
      case "rest":
        return this.#rest.next(true);
      case "unrest":
        return this.#rest.next(false);
      case "hold":
        return this.#hold.next();
      case "cancel":
        this.#abort?.abort();
        this.#abort = null;
        return;
      case "capture": {
        const abort = new AbortController();
        this.#abort = abort;
        const target = effect.hash;
        const previous = this.#running;
        this.#running = previous.then(async () => {
          if (abort.signal.aborted) return;
          try {
            const stored = await this.capture(target, abort.signal);
            if (abort.signal.aborted) return;
            this.dispatch({
              type: "captured",
              target,
              stored: typeof stored === "string" && HASH.test(stored) ? stored : null,
            });
          } catch (error) {
            if (abort.signal.aborted) return;
            this.onError(error);
            const declined = (error as { name?: unknown } | null)?.name === "CardDrawDeclined";
            this.dispatch({ type: declined ? "declined" : "failed", target });
          }
        });
        return;
      }
    }
  }
}

/** Input that means someone is using the tab. Pointer moves don't count. */
const INPUT_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart", "scroll"];
/** At most one `input` event per this many ms reaches the machine. */
const INPUT_THROTTLE_MS = 250;

/**
 * Capture `session`'s card images while this tab shows the Page to its
 * owner. Returns the stop function. `session` is a PageSession: its `doc`,
 * `pageId`, `access`, `canWrite`, `hidden` and `subscribe`, and the `views`
 * and `pageSources` the shell draws charts from.
 *
 * Until the session first shows the owner's write access, this only watches
 * for it: a reader's or editor's tab never hashes, reads the stored image's
 * hash or loads the shell.
 */
export function captureCards(
  session: CardCaptureSessionLike,
  {
    browser = globalThis,
    fetch = globalThis.fetch?.bind(globalThis),
    scheduler,
    loadShell = () => import("./card-shell.ts"),
    loadModel = () => import("../model/page-card.ts"),
  }: {
    browser?: CardCaptureBrowserLike;
    fetch?: typeof globalThis.fetch;
    scheduler?: import("rxjs").SchedulerLike;
    loadShell?: () => Promise<{
      renderCardImages: typeof import("./card-shell.ts").renderCardImages;
    }>;
    loadModel?: () => Promise<{ pageCard: typeof import("../model/page-card.ts").pageCard }>;
  } = {},
): () => void {
  const document = browser.document;
  if (!document || !fetch || !captureAllowed(browser.navigator)) return () => {};
  const pageId = session.pageId;
  const eligible = () =>
    session.access?.role === "owner" && session.canWrite !== false && !session.hidden;

  const docs: Subject<PageAutomergeDoc> = new Subject();

  const visible: Subject<boolean> = new Subject();
  const subscription = new Subscription();

  let capture: CardCapture | null = null;

  let lastDoc: PageAutomergeDoc | null = null;

  let lastVisible: boolean | null = null;

  let model: { pageCard: typeof import("../model/page-card.ts").pageCard } | undefined;

  const hashOf = async (doc: PageAutomergeDoc): Promise<string | null> => {
    model ??= await loadModel();
    const card = await model.pageCard(doc);
    return card.blocks.length ? card.card_hash : null;
  };
  const start = () => {
    const hashes: Subject<string | null> = new Subject();
    subscription.add(
      docs
        .pipe(
          debounceTime(CARD_HASH_DEBOUNCE_MS, scheduler),
          switchMap((doc) => hashOf(doc).catch(() => null)),
        )
        .subscribe((hash) => hashes.next(hash)),
    );
    const input$ = merge(
      ...INPUT_EVENTS.map((type) => fromEvent(document, type, { capture: true, passive: true })),
    ).pipe(throttleTime(INPUT_THROTTLE_MS, scheduler));
    return new CardCapture({
      hashes$: hashes,
      visible$: visible,
      input$,
      scheduler,
      readStored: async () => {
        const response = await fetch(`/api/pages/${pageId}/card-image`);
        if (!response.ok) throw Error(`card image state answered ${response.status}`);
        return ownersHash(await response.json());
      },
      capture: async (hash, signal) => {
        const shell = await loadShell();
        const doc = session.doc;
        if (!doc || signal.aborted) throw Error("The Page closed");
        // The document may have moved on since the hash was built; draw only
        // the first screen that hash names.
        if ((await hashOf(doc)) !== hash) throw Error("The first screen changed");
        const viewState = session.viewState;
        const images = await shell.renderCardImages({
          doc,
          pageId,
          signal,
          views: session.views ?? null,
          sources: session.pageSources ?? null,
          stateDoc$: viewState
            ? defer(() =>
                (viewState.ackedDoc$ ?? viewState.doc$).pipe(finalize(viewState.demand())),
              )
            : null,
        });

        let stored: string | null = null;
        for (const image of images) {
          signal.throwIfAborted();
          const response = await fetch(
            `/api/pages/${pageId}/card-image?hash=${hash}&theme=${image.theme}`,
            {
              method: "PUT",
              headers: { "Content-Type": image.blob.type },
              body: image.blob,
              signal,
            },
          );
          if (!response.ok) throw Error(`card image upload answered ${response.status}`);
          stored = ownersHash(await response.json());
        }
        return stored;
      },
      onError: (error) => {
        if (globalThis.process?.env?.NODE_TEST_CONTEXT) return;
        const record =
          error && typeof error === "object" && "message" in error
            ? (error as { message?: unknown })
            : null;
        console.info(`Pages card image: ${record?.message ?? error}`);
      },
    });
  };
  const report = () => {
    if (!capture) {
      if (!eligible()) return;
      capture = start();
    }
    const doc = session.doc;
    if (doc && doc !== lastDoc) {
      lastDoc = doc;
      docs.next(doc);
    }
    const now = document.visibilityState === "visible" && eligible();
    if (now !== lastVisible) {
      lastVisible = now;
      visible.next(now);
    }
  };
  const unsubscribe = session.subscribe(report);
  subscription.add(fromEvent(document, "visibilitychange").subscribe(report));
  // A Page kept in the back/forward cache comes back with its capture: its
  // tab is hidden meanwhile, which already holds or cancels the capture.

  const leave = (event: PageTransitionEvent) => {
    if (!event?.persisted) capture?.stop();
  };
  browser.addEventListener?.("pagehide", leave);
  report();
  return () => {
    browser.removeEventListener?.("pagehide", leave);
    unsubscribe();
    subscription.unsubscribe();
    capture?.stop();
  };
}
