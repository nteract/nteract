// Card previews for the library grid (Library.tsx PageGrid). Each card asks
// for its Page's card (model/page-card.ts) when it nears the viewport; the
// requests go out in batches of up to 24 through `page_cards`, which checks
// access as list_pages does (worker/page-cards.ts).
//
// Cards that ask wait together for at most 200 ms from the first of them, or
// until 24 wait, whichever comes first (the page-card-batches machine below),
// so a steady scroll still sends requests while it runs. A request takes the
// latest cards to come into view first. A card that leaves the viewport, or
// unmounts, before its request goes out stops waiting and goes back to idle,
// so a request never carries a card that left view before it went out. A
// request then fills toward 24 with the next cards in the grid's order that
// haven't asked yet, so a slow scroll down a phone grid sends one request per
// 24 cards, not one per row.
//
// Each card follows the page-card machine below, keyed by Page ID and the
// row's `content_updated_at`, so a Page edited since the grid asked shows a
// new key and is asked again. The machines live in one Store per mounted
// grid; React reads a card's state from it and keeps none of its own.
// Nothing outlives the mount: a return visit asks again, so there is no
// cross-visit cache to scope by account or age out. A grid that doesn't know
// its account asks nothing, and an answer that names another account
// (`principal`) is ignored and counts as failed.
import { EMPTY, Subject, switchMap, timer } from "rxjs";
import { defineMachine, reject } from "../shared/machine.ts";
import { Store } from "./store.ts";

export type PageCardData = { blocks: unknown[]; [key: string]: unknown };
export type PageCardState =
  | { name: "idle" }
  | { name: "requested" }
  | { name: "shown"; card: PageCardData }
  | { name: "empty" }
  | { name: "failed" }
  | { name: "stale"; card: PageCardData }
  | { name: "revalidating"; card: PageCardData };
export type PageCardEvent =
  | { type: "visible" }
  | { type: "ahead" }
  | { type: "left" }
  | { type: "answered"; card: { blocks?: unknown[]; [key: string]: unknown } }
  | { type: "missing" }
  | { type: "failed" }
  | { type: "recalled"; card: PageCardData }
  | { type: "delivered"; card: { blocks?: unknown[]; [key: string]: unknown } | null };
export type PageCardEffect = { type: "fetch" };
export type PageCardBatchStateName = "quiet" | "gathering" | "due";
export type PageCardBatchState = {
  name: PageCardBatchStateName;
  waiting: number;
  busy: number;
  batch: number;
  slots: number;
  opened: boolean;
};
export type PageCardBatchEvent =
  | { type: "wanted" }
  | { type: "dropped" }
  | { type: "elapsed" }
  | { type: "settled" };
export type PageCardBatchEffect =
  | { type: "arm"; eager: boolean }
  | { type: "disarm" }
  | { type: "send"; take: number };
export type CardRowLike = {
  id: string;
  contentUpdatedAt?: string | null;
  local?: boolean | string | null;
  held?: boolean;
};
export type RecalledCardEntry = { id: string; at?: string | null; card?: PageCardData | null };
export type ReportedCardEntry = { id: string; at: string | null; card: PageCardData | null };
export type CardWant = { key: string; id: string; at: string | null };
export type CardObserver = {
  observe(target: Element): void;
  unobserve(target: Element): void;
  disconnect(): void;
};
export type CardObserverFactory = (
  callback: (entries: readonly { target: Element; isIntersecting: boolean }[]) => void,
  options?: IntersectionObserverInit,
) => CardObserver;
export type PageCardsTool = (
  operation: string,
  args: { page_ids: string[] },
  options?: { signal?: AbortSignal },
) => Promise<unknown>;

/** The most IDs one page_cards request carries (worker/page-cards.ts). */
export const PAGE_CARDS_BATCH = 24;
/** The longest a card that asked waits for others to share its request. */
export const PAGE_CARDS_GATHER_MS = 200;
/** page_cards requests one grid runs at once. */
export const PAGE_CARDS_CONCURRENCY = 2;
/** How far outside the viewport a card starts loading. */
export const PAGE_CARDS_ROOT_MARGIN = "400px 0px";

const card = (state: Record<string, unknown>) => {
  const raw = state.card;
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  if (!record || !Array.isArray(record.blocks)) throw Error("shown needs a card with blocks");
};

const INITIAL_CARD_STATE: PageCardState = { name: "idle" };

/**
 * One grid card's preview.
 *
 * States: idle (not asked), requested (in a batch), shown (a card with
 * content), empty (no card, or one with nothing to show; also what a refused
 * or unknown Page answers), failed (the request failed or answered for
 * another account), stale (a card this browser kept from an earlier visit,
 * library-device-cache.ts, not asked yet on this one), revalidating (a kept
 * card in a batch: it stays drawn until the answer replaces it).
 *
 * Events: `visible` (the card neared the viewport), `ahead` (a batch with
 * room took this idle or stale card, the next in the grid), `left` (a card
 * that asked left the viewport before its request went out), `answered` (a
 * card), `missing` (null), `failed`, `recalled` (a kept card for this key).
 *
 * A kept card is only drawn while it is asked for again: `missing` drops
 * it (the Page has no card for this account now), and `failed` keeps it
 * drawn as stale, so it asks again when it scrolls back into view.
 *
 * Effects: `fetch`, which the loader batches. `ahead` has none: the batch
 * that took the card already carries it.
 */
const ASKED = "only a card that asked is in a batch";
const WAITS = "only a card that asked waits to go out";
export const pageCardMachine = defineMachine({
  name: "page-card",
  states: ["idle", "requested", "shown", "empty", "failed", "stale", "revalidating"],
  events: ["visible", "ahead", "left", "answered", "missing", "failed", "recalled", "delivered"],
  initial: INITIAL_CARD_STATE,
  unreachable: [
    ["idle", "left", WAITS],
    ["shown", "left", WAITS],
    ["empty", "left", WAITS],
    ["failed", "left", WAITS],
    ["stale", "left", WAITS],
    ["idle", "answered", ASKED],
    ["idle", "missing", ASKED],
    ["idle", "failed", ASKED],
    ["stale", "answered", ASKED],
    ["stale", "missing", ASKED],
    ["stale", "failed", ASKED],
  ],
  cases: {
    "requested/answered": ["content", "blank"],
    "revalidating/answered": ["content", "blank"],
    "idle/delivered": ["content", "blank", "missing"],
    "stale/delivered": ["content", "blank", "missing"],
    "requested/delivered": ["content", "blank", "missing"],
    "revalidating/delivered": ["content", "blank", "missing"],
    "failed/delivered": ["content", "blank", "missing"],
  },
  validate: {
    states: { shown: card, stale: card, revalidating: card },
    events: {
      answered: (event: Record<string, unknown>) => {
        if (!event.card || typeof event.card !== "object") throw Error("answered needs a card");
      },

      recalled: (event: Record<string, unknown>) => card(event),

      delivered: (event: Record<string, unknown>) => {
        if (
          event.card !== null &&
          (!event.card || typeof event.card !== "object" || Array.isArray(event.card))
        )
          throw Error("delivered needs a card or null");
      },
    },
    effects: { fetch: () => {} },
  },

  transition(
    state: PageCardState,
    event: PageCardEvent,
  ): import("../shared/machine.ts").TransitionResult<PageCardState, PageCardEffect> {
    const asked = state.name === "requested" || state.name === "revalidating";
    switch (event.type) {
      case "visible":
        // A failed card asks again when it scrolls back into view.
        if (state.name === "idle" || state.name === "failed")
          return { state: { name: "requested" }, effects: [{ type: "fetch" }] };
        if (state.name === "stale")
          return {
            state: { name: "revalidating", card: state.card },
            effects: [{ type: "fetch" }],
          };
        return reject(state, `already ${state.name}`);
      case "ahead":
        // Only a card that never asked: a failed one waits until it's seen.
        if (state.name === "idle") return { state: { name: "requested" }, effects: [] };
        if (state.name === "stale")
          return { state: { name: "revalidating", card: state.card }, effects: [] };
        return reject(state, `already ${state.name}`);
      case "left":
        // An asked card only (see unreachable): it asks again when it's seen.
        if (state.name === "revalidating")
          return { state: { name: "stale", card: state.card }, effects: [] };
        if (state.name === "requested") return { state: { name: "idle" }, effects: [] };
        return reject(state, "not waiting to go out");
      case "answered":
        if (!asked) return reject(state, "not waiting for a card");
        if (Array.isArray(event.card.blocks) && event.card.blocks.length > 0) {
          const shownCard = event.card as PageCardData;
          return { state: { name: "shown", card: shownCard }, effects: [] };
        }
        return { state: { name: "empty" }, effects: [] };
      case "missing":
        if (!asked) return reject(state, "not waiting for a card");
        return { state: { name: "empty" }, effects: [] };
      case "failed":
        if (!asked) return reject(state, "not waiting for a card");
        if (state.name === "revalidating")
          return { state: { name: "stale", card: state.card }, effects: [] };
        return { state: { name: "failed" }, effects: [] };
      case "recalled":
        // Only before this visit asked: anything the server said wins.
        if (state.name === "idle")
          return { state: { name: "stale", card: event.card }, effects: [] };
        return reject(state, `already ${state.name}`);
      case "delivered":
        // Server-confirmed cards delivered alongside list_pages.
        if (state.name === "shown" || state.name === "empty")
          return reject(state, `already ${state.name}`);
        if (event.card && Array.isArray(event.card.blocks) && event.card.blocks.length > 0) {
          const shownCard = event.card as PageCardData;
          return { state: { name: "shown", card: shownCard }, effects: [] };
        }
        return { state: { name: "empty" }, effects: [] };
    }
    const unknownEvent = event as { type?: unknown };
    throw new Error(`unknown event ${unknownEvent.type}`);
  },
});

/**
 * The card a state draws, or null.
 */
export const drawnCard = (state: PageCardState): PageCardData | null =>
  state.name === "shown" || state.name === "stale" || state.name === "revalidating"
    ? state.card
    : null;

export const IDLE_CARD = pageCardMachine.initial;

const count = (value: unknown, label: string) => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0)
    throw Error(`${label} must be a count`);
};

const limits = (state: Record<string, unknown>) => {
  count(state.waiting, "waiting");
  count(state.busy, "busy");
  if (typeof state.batch !== "number" || !Number.isInteger(state.batch) || state.batch < 1)
    throw Error("batch must be positive");
  if (typeof state.slots !== "number" || !Number.isInteger(state.slots) || state.slots < 1)
    throw Error("slots must be positive");
  const busy = state.busy as number;
  if (busy > state.slots) throw Error("busy can't pass slots");
  if (typeof state.opened !== "boolean") throw Error("opened is a boolean");
};

/**
 * Send requests while a slot is free: full batches only, or with `all`,
 * whatever waits.
 */
function sendWaiting(
  state: PageCardBatchState,
  effects: PageCardBatchEffect[],
  all: boolean,
): PageCardBatchState {
  let next = state;
  while (next.busy < next.slots && (all ? next.waiting > 0 : next.waiting >= next.batch)) {
    const take = Math.min(next.waiting, next.batch);
    effects.push({ type: "send", take });
    next = { ...next, waiting: next.waiting - take, busy: next.busy + 1, opened: true };
  }
  return next;
}

/**
 * Back to quiet once nothing waits; a window still running is cancelled.
 */
function quietWhenEmpty(
  state: PageCardBatchState,
  effects: PageCardBatchEffect[],
): PageCardBatchState {
  if (state.waiting > 0) return state;
  if (state.name === "gathering") effects.push({ type: "disarm" });
  return { ...state, name: "quiet" };
}

const INITIAL_BATCH_STATE: PageCardBatchState = {
  name: "quiet",
  waiting: 0,
  busy: 0,
  batch: PAGE_CARDS_BATCH,
  slots: PAGE_CARDS_CONCURRENCY,
  opened: false,
};

/**
 * When a grid's waiting cards go out.
 *
 * States carry `waiting` (cards that asked and haven't gone out), `busy`
 * (requests running), the limits `batch` (cards per request) and `slots`
 * (requests at once), and `opened`, whether this grid has sent a request.
 * - quiet: nothing waits.
 * - gathering: cards wait and the window, started by the first of them, is
 *   running. A full batch goes out at once if a slot is free.
 * - due: the window ended with every slot busy; the next free slot sends.
 *
 * The first window of a grid that hasn't sent anything is `eager`: it ends
 * as soon as the cards that came into view together have asked (the
 * loader's next task), not after the gather time. The rows in view on the
 * first paint go out at once; later scrolling keeps the gather.
 *
 * Events: `wanted` (a card asked), `dropped` (a waiting card left the
 * viewport), `elapsed` (the window ended), `settled` (a request ended,
 * answered or not).
 *
 * Effects: `arm` (with `eager`) and `disarm` the window, and `send` a
 * request that takes `take` waiting cards. Which cards, and the top-up
 * toward a full batch, are the loader's choice when it sends.
 */
export const pageCardBatchMachine = defineMachine({
  name: "page-card-batches",
  states: ["quiet", "gathering", "due"],
  events: ["wanted", "dropped", "elapsed", "settled"],
  initial: INITIAL_BATCH_STATE,
  cases: {
    "quiet/wanted": ["eager", "gather"],
    "gathering/wanted": ["gather", "full"],
    "gathering/dropped": ["gather", "drained"],
    "due/dropped": ["due", "drained"],
    "gathering/elapsed": ["sent", "due"],
    "gathering/settled": ["gather", "full", "stray"],
    "due/settled": ["drained", "more"],
  },
  validate: {
    states: {
      quiet: (state: Record<string, unknown>) => {
        limits(state);
        if (state.waiting !== 0) throw Error("quiet has nothing waiting");
      },

      gathering: (state: Record<string, unknown>) => {
        limits(state);
        if (state.waiting === 0) throw Error("gathering needs a waiting card");
      },

      due: (state: Record<string, unknown>) => {
        limits(state);
        if (state.waiting === 0) throw Error("due needs a waiting card");
        const busy = state.busy as number;
        const slots = state.slots as number;
        if (busy < slots) throw Error("due waits only for a busy slot");
      },
    },
    effects: {
      arm: (effect: Record<string, unknown>) => {
        if (typeof effect.eager !== "boolean") throw Error("arm says whether it is eager");
      },
      disarm: () => {},

      send: (effect: Record<string, unknown>) => {
        if (typeof effect.take !== "number" || !Number.isInteger(effect.take) || effect.take < 1)
          throw Error("send takes a card");
      },
    },
  },

  transition(
    state: PageCardBatchState,
    event: PageCardBatchEvent,
  ): import("../shared/machine.ts").TransitionResult<PageCardBatchState, PageCardBatchEffect> {
    const effects: PageCardBatchEffect[] = [];
    switch (event.type) {
      case "wanted": {
        const waiting = { ...state, waiting: state.waiting + 1 };
        if (state.name === "quiet") {
          effects.push({ type: "arm", eager: !state.opened });
          waiting.name = "gathering";
        }
        // A due card goes out with the next free slot; a gathering one with
        // a full batch or the window's end.
        const sent = sendWaiting(waiting, effects, waiting.name === "due");
        return { state: quietWhenEmpty(sent, effects), effects };
      }
      case "dropped": {
        if (state.waiting === 0) return reject(state, "nothing waits");
        return {
          state: quietWhenEmpty({ ...state, waiting: state.waiting - 1 }, effects),
          effects,
        };
      }
      case "elapsed": {
        // A timer that fired as the window closed.
        if (state.name !== "gathering") return reject(state, "no window is running");
        const sent = sendWaiting({ ...state, name: "due" }, effects, true);
        return { state: sent.waiting ? sent : { ...sent, name: "quiet" }, effects };
      }
      case "settled": {
        if (state.busy === 0) return reject(state, "no request is running");
        const freed = { ...state, busy: state.busy - 1 };
        if (state.name === "quiet") return { state: freed, effects };
        const sent = sendWaiting(freed, effects, state.name === "due");
        return { state: quietWhenEmpty(sent, effects), effects };
      }
    }
    const unknownEvent = event as { type?: unknown };
    throw new Error(`unknown event ${unknownEvent.type}`);
  },
});

/**
 * A grid row's card key: its Page and the content time it was listed with.
 */
export const cardKeyOf = (row: Pick<CardRowLike, "id" | "contentUpdatedAt">): string =>
  `${row.id}\n${row.contentUpdatedAt ?? ""}`;

/**
 * The cards of one mounted grid.
 *
 * - `tool(operation, args, { signal })` calls /api/tools.
 * - `principal` is the account the grid lists for. Without one the grid asks
 *   for nothing; an answer naming another account is ignored.
 * - `observer(callback, options)` builds an IntersectionObserver; without
 *   one, `observe` asks at once.
 * - `scheduler` is the RxJS scheduler that runs the gather window; tests
 *   pass a virtual one.
 */
export class PageCards {
  declare tool;
  declare principal;
  declare onCards;
  declare createObserver;
  declare gatherMs;
  declare batchSize;
  declare concurrency;
  declare scheduler;
  declare store: Store<Map<string, PageCardState>>;

  #abort = new AbortController();

  #observer: CardObserver | null = null;

  #rows: Map<Element, CardRowLike> = new Map();

  #order: readonly CardRowLike[] = [];
  /**
   * Grid position by Page ID, for the top-up and a request's order.
   */
  #index: Map<string, number> = new Map();
  /**
   * Cards that asked and haven't gone out, by key, in the order they asked.
   */
  #waiting: Map<string, CardWant> = new Map();
  /**
   * When each card that intersects now came into view, by key: a count
   *  of observer reports, so a later report is a larger number.
   */
  #views: Map<string, number> = new Map();
  #viewCount = 0;

  #batches: PageCardBatchState | null = null;

  #window: Subject<{ eager: boolean } | false> = new Subject();

  constructor({
    tool,
    principal = null,
    observer = globalThis.IntersectionObserver
      ? (callback, options) => new globalThis.IntersectionObserver(callback, options)
      : null,
    gatherMs = PAGE_CARDS_GATHER_MS,
    batchSize = PAGE_CARDS_BATCH,
    concurrency = PAGE_CARDS_CONCURRENCY,
    scheduler,
    onCards = () => {},
  }: {
    tool: PageCardsTool;
    principal?: string | null;
    observer?: CardObserverFactory | null;
    gatherMs?: number;
    batchSize?: number;
    concurrency?: number;
    scheduler?: import("rxjs").SchedulerLike;
    onCards?: (entries: ReportedCardEntry[]) => void;
  }) {
    this.tool = tool;
    this.principal = principal;
    this.onCards = onCards;
    this.createObserver = observer;
    this.gatherMs = gatherMs;
    this.batchSize = batchSize;
    this.concurrency = concurrency;
    this.scheduler = scheduler;

    this.store = new Store(new Map());
  }

  /**
   * Start sending; returns the stop function (useConnected). A card that
   *  asks waits at most `gatherMs` for others to share its request, and a
   *  request goes out as soon as `batchSize` wait. Nothing runs on a timer
   *  while no card waits.
   */
  connect(): () => void {
    // A fresh signal per connection: React may connect, stop and connect
    // the same loader again (StrictMode, a fast remount).
    const abort = new AbortController();
    this.#abort = abort;
    this.#batches = {
      ...pageCardBatchMachine.initial,
      batch: this.batchSize,
      slots: this.concurrency,
    };
    const subscription = this.#window
      .pipe(
        switchMap((armed) =>
          armed ? timer(armed.eager ? 0 : this.gatherMs, this.scheduler) : EMPTY,
        ),
      )
      .subscribe(() => this.#dispatch({ type: "elapsed" }));
    // Cards that asked before this connection go out under it, one `wanted`
    // each. A send shrinks the waiting set as this runs, so count it first.
    const asked = this.#waiting.size;
    for (let index = 0; index < asked; index++) this.#dispatch({ type: "wanted" });
    return () => {
      subscription.unsubscribe();
      abort.abort();
      this.#batches = null;
      this.#observer?.disconnect();
      this.#observer = null;
      this.#rows.clear();
      this.#views.clear();
    };
  }

  /**
   * The card state for `key`.
   */
  state(key: string): PageCardState {
    return this.store.snapshot().get(key) ?? IDLE_CARD;
  }

  /**
   * Cards this browser kept for the grid's rows (library-device-cache.ts),
   *  `[{ id, at, card }]`: each draws at once for the row with that Page ID
   *  and content time, and is asked for again when it comes into view. A
   *  card this visit has already asked for keeps what it has. A grid that
   *  doesn't know its account draws none.
   */
  recall(entries: readonly RecalledCardEntry[] | null | undefined) {
    if (!this.principal || !entries?.length) return;

    const steps: [string, PageCardEvent][] = [];
    for (const entry of entries) {
      if (typeof entry?.id === "string" && entry.card?.blocks) {
        steps.push([
          cardKeyOf({ id: entry.id, contentUpdatedAt: entry.at }),
          { type: "recalled", card: entry.card },
        ]);
      }
    }
    this.#steps(steps);
  }

  /**
   * Server-confirmed cards delivered alongside `list_pages` (`include_cards`):
   * each draws immediately without a `page_cards` round-trip, cancels any
   * waiting batch slot for the same key, and updates the device cache. An
   * answer for another account (or with no known account) is ignored.
   */
  accept(
    rows: readonly { page_id: string; content_updated_at?: string | null; held?: boolean }[],
    cards: Record<string, unknown> | null | undefined,
    principal: string | null | undefined,
  ) {
    if (!this.principal || principal !== this.principal || !cards || typeof cards !== "object")
      return;
    const updates: [string, PageCardEvent][] = [];
    const reported: ReportedCardEntry[] = [];
    let dropped = 0;
    for (const row of rows) {
      if (row.held || !Object.hasOwn(cards, row.page_id)) continue;
      const at = row.content_updated_at ?? null;
      const key = cardKeyOf({ id: row.page_id, contentUpdatedAt: at });
      const found = cards[row.page_id];
      const value =
        found && typeof found === "object" && !Array.isArray(found)
          ? (found as Record<string, unknown>)
          : null;
      updates.push([key, { type: "delivered", card: value }]);
      reported.push({
        id: row.page_id,
        at,
        card: value && Array.isArray(value.blocks) ? (value as PageCardData) : null,
      });
      if (this.#waiting.delete(key)) dropped++;
    }
    if (!updates.length) return;
    this.#steps(updates);
    for (let index = 0; index < dropped; index++) this.#dispatch({ type: "dropped" });
    this.onCards(reported);
  }

  /**
   * The grid's rows in the order it shows them, for topping up batches.
   */
  arrange(rows: readonly CardRowLike[]) {
    this.#order = rows;
    this.#index = new Map(rows.map((row, index) => [row.id, index]));
  }

  /**
   * `row` came into view. Cards reported together share `at`, so they
   *  keep the order they asked in.
   */
  visible(row: CardRowLike, at: number = ++this.#viewCount) {
    if (!this.principal) return;
    const key = cardKeyOf(row);
    this.#views.set(key, at);
    const { effects } = this.#steps([[key, { type: "visible" }]])[0];
    if (!effects.some((effect) => effect.type === "fetch")) return;
    this.#waiting.set(key, { key, id: row.id, at: row.contentUpdatedAt ?? null });
    this.#dispatch({ type: "wanted" });
  }

  /**
   * Watch `element` and ask for `row`'s card when it nears the viewport.
   *  Returns the stop function.
   */
  observe(element: Element | null | undefined, row: CardRowLike): () => void {
    if (!element || !this.principal) return () => {};
    if (!this.createObserver) {
      this.visible(row);
      return () => {};
    }
    this.#observer ??= this.createObserver(
      (entries) => {
        const at = ++this.#viewCount;
        for (const entry of entries) {
          const seen = this.#rows.get(entry.target);
          if (!seen) continue;
          if (entry.isIntersecting) this.visible(seen, at);
          else this.#left(seen);
        }
      },
      { rootMargin: PAGE_CARDS_ROOT_MARGIN },
    );
    this.#rows.set(element, row);
    this.#observer.observe(element);
    return () => {
      this.#rows.delete(element);
      this.#left(row);
      this.#observer?.unobserve(element);
    };
  }

  /**
   * `row` left the viewport, or unmounted. A card still waiting to go out
   *  goes back to idle and asks again when it's seen.
   */
  #left(row: CardRowLike) {
    const key = cardKeyOf(row);
    this.#views.delete(key);
    if (!this.#waiting.delete(key)) return;
    this.#steps([[key, { type: "left" }]]);
    this.#dispatch({ type: "dropped" });
  }

  /**
   * Step the batch machine and run its effects. Before `connect` and after
   *  a stop, cards only wait; the next connection sends them.
   */
  #dispatch(event: PageCardBatchEvent) {
    if (!this.#batches) return;
    const result = pageCardBatchMachine.step(this.#batches, event);
    this.#batches = result.state;
    for (const effect of result.effects) {
      if (effect.type === "arm") this.#window.next({ eager: effect.eager });
      else if (effect.type === "disarm") this.#window.next(false);
      else if (effect.type === "send") this.#send(effect.take);
    }
  }

  /**
   * Send `take` waiting cards, topped up, and report when it settles.
   */
  #send(take: number) {
    const signal = this.#abort.signal;
    const batch = this.#fill(this.#pick(take));
    this.#fetch(batch, signal).finally(() => {
      if (!signal.aborted) this.#dispatch({ type: "settled" });
    });
  }

  /**
   * The `take` waiting cards to send now, the latest into view first. One
   *  with no view recorded (it asked before a reconnect) comes after them, in
   *  the order it asked. The request lists them in the grid's order.
   */
  #pick(take: number): CardWant[] {
    const waiting = [...this.#waiting.values()];

    const seen = (want: CardWant) => this.#views.get(want.key) ?? 0;
    // Array sort is stable: cards without a view keep the order they asked in.
    const picked = waiting.sort((a, b) => seen(b) - seen(a)).slice(0, take);
    for (const { key } of picked) this.#waiting.delete(key);
    // Cards the grid hasn't placed keep the order they were picked in.

    const position = (want: CardWant) => this.#index.get(want.id) ?? Infinity;
    return picked.sort((a, b) => (position(a) === position(b) ? 0 : position(a) - position(b)));
  }

  /**
   * `picked`, then the idle cards after the last of them in the grid's
   *  order, until the request is full.
   */
  #fill(picked: CardWant[]): CardWant[] {
    const room = this.batchSize - picked.length;
    if (room <= 0 || !this.#order.length) return picked;
    const seen = new Set(picked.map(({ key }) => key));
    let last = -1;
    for (const { id } of picked) last = Math.max(last, this.#index.get(id) ?? -1);

    const ahead: CardWant[] = [];
    for (let index = last + 1; index < this.#order.length && ahead.length < room; index++) {
      const row = this.#order[index];
      const key = cardKeyOf(row);
      const name = this.state(key).name;
      if (row.local || row.held || seen.has(key) || (name !== "idle" && name !== "stale")) continue;
      seen.add(key);
      ahead.push({ key, id: row.id, at: row.contentUpdatedAt ?? null });
    }
    this.#steps(ahead.map(({ key }) => [key, { type: "ahead" }] as const));
    return [...picked, ...ahead];
  }

  /**
   * Apply events to cards in one store update; returns each step result.
   */
  #steps(pairs: readonly (readonly [string, PageCardEvent])[]) {
    const current = this.store.snapshot();
    const next = new Map(current);
    const results = pairs.map(([key, event]) => {
      const result = pageCardMachine.step(next.get(key) ?? IDLE_CARD, event);
      if (!result.rejected) next.set(key, result.state);
      return result;
    });
    if (results.some((result) => !result.rejected)) this.store.update(() => next);
    return results;
  }

  /**
   * Ask for `batch` under `signal`, the connection that sent it, even if
   *  React reconnects.
   */
  async #fetch(batch: readonly CardWant[], signal: AbortSignal) {
    const ids = [...new Set(batch.map((want) => want.id))];

    let answer: unknown;
    try {
      answer = await this.tool("page_cards", { page_ids: ids }, { signal });
    } catch {
      if (signal.aborted) return;
      this.#steps(batch.map(({ key }) => [key, { type: "failed" }] as const));
      return;
    }
    if (signal.aborted) return;
    const record =
      answer && typeof answer === "object" ? (answer as Record<string, unknown>) : null;
    const own = record?.principal === this.principal;
    const cards =
      own && record?.cards && typeof record.cards === "object"
        ? (record.cards as Record<string, unknown>)
        : null;

    const updates: [string, PageCardEvent][] = batch.map(({ key, id }) => {
      const found = cards?.[id];
      if (!cards) return [key, { type: "failed" }];
      if (found && typeof found === "object")
        return [key, { type: "answered", card: found as Record<string, unknown> }];
      return [key, { type: "missing" }];
    });
    this.#steps(updates);
    // What this account was just shown, for the device cache: each card, or
    // null for one that has none now.
    if (cards)
      this.onCards(
        batch.map(({ id, at = null }) => {
          const found = cards[id];
          return {
            id,
            at,
            card: found && typeof found === "object" ? (found as PageCardData) : null,
          };
        }),
      );
  }
}
