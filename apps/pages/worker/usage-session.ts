import { from, lastValueFrom, takeUntil, tap, timer } from "rxjs";
import { PAGE_FAMILY } from "./document-modules.ts";
import { flushUsage } from "./usage-store.ts";
import { logUsage } from "./usage.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesCompactIdentity = import("../types/pages.d.ts").PagesCompactIdentity;
export type SchedulerLike = import("rxjs").SchedulerLike;
export type UsageEventInput = import("./usage.ts").UsageEventInput;
export type WaitUntilContext = import("./usage-store.ts").WaitUntilContext;
export type UsageSessionState =
  | { name: "waiting" }
  | { name: "open"; nextAt: number }
  | { name: "closed" };
export type UsageSessionEventType = "admit" | "tick" | "close";
export type UsageSessionEvent = { type: UsageSessionEventType | string; now: number };
export type UsageSessionStepResult = { state: UsageSessionState; visits: number[] };
export type UsageEmitter = (fields: UsageEventInput, env?: PagesEnv) => unknown;
export type UsageSessionOptions = {
  identity: PagesCompactIdentity;
  pageId?: string | null;
  owner?: string;
  env: PagesEnv;
  ctx?: WaitUntilContext;
  now?: () => number;
  scheduler?: SchedulerLike;
  emit?: UsageEmitter;
};

const DAY = 86_400_000;
export const READER_MS = 30_000;

const dayStart = (at: number): number => Math.floor(at / DAY) * DAY;

/**
 * Qualify after 30 seconds total, then once per UTC day still connected.
 * A closed session is terminal. Clock regressions never emit a second visit.
 */
export function usageSessionStep(
  state: UsageSessionState,
  event: UsageSessionEvent,
): UsageSessionStepResult {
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

  const visits: number[] = [];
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
  state: UsageSessionState = { name: "waiting" };

  identity: PagesCompactIdentity;

  pageId: string | null | undefined;

  owner: string | undefined;

  env: PagesEnv;

  ctx: WaitUntilContext | undefined;

  now: () => number;

  scheduler: SchedulerLike | undefined;

  emit: UsageEmitter;

  constructor({
    identity,
    pageId,
    owner,
    env,
    ctx,
    now = Date.now,
    scheduler,
    emit = logUsage,
  }: UsageSessionOptions) {
    this.identity = identity;
    this.pageId = pageId;
    this.owner = owner;
    this.env = env;
    this.ctx = ctx;
    this.now = now;
    this.scheduler = scheduler;
    this.emit = emit;
  }

  event(type: UsageSessionEventType) {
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
  /**
   * Run in the resident socket's held request, not the Repo scheduler context.
   */
  serve(disconnected: PromiseLike<unknown>): Promise<number | undefined> {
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
  sessions: WeakMap<object, { day: string; actions: string[] }> = new WeakMap();

  now: () => number;

  emit: UsageEmitter;

  constructor({
    now = Date.now,
    emit = logUsage,
  }: { now?: () => number; emit?: UsageEmitter } = {}) {
    this.now = now;
    this.emit = emit;
  }
  /**
   * A browser write admitted to the document of `kind`; its action is the
   *  write action of that kind's type module.
   */
  admitted(
    session: object | null | undefined,
    identity: Partial<PagesCompactIdentity> | null | undefined,
    kind: string,
    pageId: string | undefined,
    env: PagesEnv,
  ) {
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
