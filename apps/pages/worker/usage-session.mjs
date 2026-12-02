// @ts-check
import { from, lastValueFrom, takeUntil, tap, timer } from "rxjs";
import { PAGE_FAMILY } from "./document-modules.mjs";
import { flushUsage } from "./usage-store.mjs";
import { logUsage } from "./usage.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesEnv} PagesEnv
 * @typedef {import("../types/pages.d.ts").PagesCompactIdentity} PagesCompactIdentity
 * @typedef {import("rxjs").SchedulerLike} SchedulerLike
 * @typedef {import("./usage.mjs").UsageEventInput} UsageEventInput
 * @typedef {import("./usage-store.mjs").WaitUntilContext} WaitUntilContext
 * @typedef {{ name: "waiting" }
 *   | { name: "open"; nextAt: number }
 *   | { name: "closed" }} UsageSessionState
 * @typedef {"admit" | "tick" | "close"} UsageSessionEventType
 * @typedef {{ type: UsageSessionEventType | string; now: number }} UsageSessionEvent
 * @typedef {{ state: UsageSessionState; visits: number[] }} UsageSessionStepResult
 * @typedef {(fields: UsageEventInput, env?: PagesEnv) => unknown} UsageEmitter
 * @typedef {{
 *   identity: PagesCompactIdentity;
 *   pageId: string;
 *   owner: string;
 *   env: PagesEnv;
 *   ctx?: WaitUntilContext;
 *   now?: () => number;
 *   scheduler?: SchedulerLike;
 *   emit?: UsageEmitter;
 * }} UsageSessionOptions
 */

const DAY = 86_400_000;
export const READER_MS = 30_000;
/**
 * @param {number} at
 * @returns {number}
 */
const dayStart = (at) => Math.floor(at / DAY) * DAY;

/** Qualify after 30 seconds total, then once per UTC day still connected.
 * A closed session is terminal. Clock regressions never emit a second visit.
 * @param {UsageSessionState} state
 * @param {UsageSessionEvent} event
 * @returns {UsageSessionStepResult}
 */
export function usageSessionStep(state, event) {
  if (state.name === "closed") return { state, visits: [] };
  if (state.name === "waiting") {
    if (event.type === "close") return { state: { name: "closed" }, visits: [] };
    if (event.type !== "admit") return { state, visits: [] };
    return {
      state: { name: "open", nextAt: event.now + READER_MS },
      visits: [],
    };
  }
  if (!["tick", "close"].includes(event.type)) return { state, visits: [] };
  /** @type {number[]} */
  const visits = [];
  let nextAt = Math.max(state.nextAt, dayStart(event.now) - 90 * DAY);
  while (nextAt <= event.now) {
    visits.push(nextAt);
    nextAt = dayStart(nextAt) + DAY;
  }
  return {
    state: event.type === "close" ? { name: "closed" } : { ...state, nextAt },
    visits,
  };
}

/** The principal and Page are fixed by authenticated admission, never wire data. */
export class UsageSession {
  /** @type {UsageSessionState} */
  state = { name: "waiting" };
  /** @type {PagesCompactIdentity} */
  identity;
  /** @type {string} */
  pageId;
  /** @type {string} */
  owner;
  /** @type {PagesEnv} */
  env;
  /** @type {WaitUntilContext | undefined} */
  ctx;
  /** @type {() => number} */
  now;
  /** @type {SchedulerLike | undefined} */
  scheduler;
  /** @type {UsageEmitter} */
  emit;

  /** @param {UsageSessionOptions} options */
  constructor({ identity, pageId, owner, env, ctx, now = Date.now, scheduler, emit = logUsage }) {
    this.identity = identity;
    this.pageId = pageId;
    this.owner = owner;
    this.env = env;
    this.ctx = ctx;
    this.now = now;
    this.scheduler = scheduler;
    this.emit = emit;
  }
  /** @param {UsageSessionEventType} type */
  event(type) {
    const result = usageSessionStep(this.state, { type, now: this.now() });
    this.state = result.state;
    if (this.identity.driver !== "Browser") return;
    for (const at of result.visits)
      this.emit(
        {
          action: this.identity.principal === this.owner ? "page.visit" : "page.read",
          identity: this.identity,
          surface: "browser-sync",
          pageId: this.pageId,
          outcome: "ok",
          now: new Date(at),
        },
        this.env,
      );
  }
  /** Run in the resident socket's held request, not the Repo scheduler context.
   * @param {PromiseLike<unknown>} disconnected
   * @returns {Promise<number | undefined>}
   */
  serve(disconnected) {
    return lastValueFrom(
      timer(0, 1_000, this.scheduler).pipe(
        takeUntil(from(disconnected)),
        tap(() => {
          this.event("tick");
          flushUsage(this.env, this.ctx);
        }),
      ),
      { defaultValue: undefined },
    ).finally(() => {
      this.event("close");
      flushUsage(this.env, this.ctx);
    });
  }
}

/** One signal per action and UTC day of an admitted browser session.
 * Weak keys release dedupe state with the connection; daily SQL unions reconnects. */
export class BrowserWrites {
  /** @type {WeakMap<object, { day: string; actions: string[] }>} */
  sessions = new WeakMap();
  /** @type {() => number} */
  now;
  /** @type {UsageEmitter} */
  emit;

  /** @param {{ now?: () => number; emit?: UsageEmitter }} [options] */
  constructor({ now = Date.now, emit = logUsage } = {}) {
    this.now = now;
    this.emit = emit;
  }
  /** A browser write admitted to the document of `kind`; its action is the
   * write action of that kind's type module.
   * @param {object | null | undefined} session
   * @param {PagesCompactIdentity | null | undefined} identity
   * @param {string} kind
   * @param {string} pageId
   * @param {PagesEnv} env
   */
  admitted(session, identity, kind, pageId, env) {
    const action = PAGE_FAMILY.get(kind)?.writeAction;
    if (!session || identity?.driver !== "Browser" || !action) return;
    const now = new Date(this.now());
    const day = now.toISOString().slice(0, 10);
    const previous = this.sessions.get(session);
    const actions = previous?.day === day ? previous.actions : [];
    if (actions.includes(action)) return;
    this.sessions.set(session, { day, actions: [...actions, action] });
    this.emit({ action, surface: "browser-sync", identity, pageId, outcome: "ok", now }, env);
  }
}
