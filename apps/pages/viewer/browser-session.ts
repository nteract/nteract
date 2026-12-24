// The server owns refresh tokens. This browser only renews its same-origin cookie.
//
// Interprets session-refresh-machine.mjs. One session request is in flight at
// a time. `refresh()` and the tab becoming visible ask for an answer that
// starts after they asked: mid-request, they queue one fresh request and every
// waiter gets its answer. The renewal timer joins the request in flight.
import { sessionRefreshMachine } from "./session-refresh-machine.ts";
import { isUnansweredFailure } from "./request.ts";
import { monotonicNow } from "./monotonic.ts";
import { Store } from "./store.ts";

/** Keep the current deep link through the server's same-origin return check. */
export function signInHref({
  pathname,
  search,
  hash,
}: Pick<Location, "pathname" | "search" | "hash">): string {
  const target = pathname + (search + hash).replaceAll("\\", "%5C");
  return "/api/auth/login?return_to=" + encodeURIComponent(target);
}

export type BrowserSessionValue = {
  identity:
    | (Pick<
        import("../types/pages.d.ts").PagesCompactIdentity,
        "principal" | "displayName" | "driver"
      > &
        Record<string, unknown>)
    | null;
  accountMenu?: import("../worker/browser-account.ts").BrowserAccountMenuResult["accountMenu"];
  canWrite?: boolean;
  accountControls?: boolean;
  hasConnectedAgent?: boolean;
  [key: string]: unknown;
};
export type SessionAnswer = { value: BrowserSessionValue } | { error: unknown };
export type DeferredSession = {
  promise: Promise<BrowserSessionValue | undefined>;
  resolve: (value: BrowserSessionValue | undefined) => void;
  reject: (reason?: unknown) => void;
};
export type MaintainBrowserSessionOptions = {
  request: () => BrowserSessionValue | Promise<BrowserSessionValue>;
  onSession: (session: BrowserSessionValue, meta: { refusal?: unknown }) => void;
  onError: (
    error: unknown,
    meta: { notice?: import("./alerts.ts").SessionCheckNoticeKind },
  ) => void;
  now?: () => number;
  document?: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener"> | null;
  setTimeout?: typeof globalThis.setTimeout;
  clearTimeout?: typeof globalThis.clearTimeout;
};

const SIGNED_OUT: Readonly<BrowserSessionValue> = Object.freeze({
  identity: null,
  canWrite: false,
});

function outcomeOf(
  answer: SessionAnswer,
): "signedIn" | "signedOut" | "refused" | "unreachable" | "failed" {
  if (!("error" in answer)) return answer.value?.identity ? "signedIn" : "signedOut";
  const status =
    answer.error !== null && typeof answer.error === "object"
      ? (answer.error as Record<string, unknown>).status
      : undefined;
  if (status === 401 || status === 403) return "refused";
  return isUnansweredFailure(answer.error) ? "unreachable" : "failed";
}

/**
 * Keep this tab's session cookie renewed. `onSession(session, { refusal })`
 * gets each answer; a 401 or 403 arrives as a signed-out session with the
 * server's error as `refusal`, so the viewer can say why the account left.
 * `onError(error, { notice })` gets each other failure, with what the viewer
 * says about it (session-refresh-machine.ts NOTICES): `quiet` while a
 * signed-in tab's checks go unanswered (isUnansweredFailure: a lost
 * connection, a restart or the request deadline), `outage` once a signed-in
 * tab's checks have gone unanswered for OUTAGE_MS, and `failure` for
 * anything else, including every unanswered check of a tab with no account. `now` is
 * the monotonic clock those runs are timed with (monotonic.ts).
 */
export function maintainBrowserSession({
  request,
  onSession,
  onError,
  now = monotonicNow,
  document = globalThis.document,
  setTimeout = globalThis.setTimeout,
  clearTimeout = globalThis.clearTimeout,
}: MaintainBrowserSessionOptions) {
  const store = new Store(sessionRefreshMachine.initial);
  // The waiters for the current answer, kept across a superseded request.

  let round: DeferredSession | undefined;
  // The latest request's answer: { value } or { error }.

  let settled: SessionAnswer | undefined;

  let timer: ReturnType<typeof globalThis.setTimeout> | undefined;

  function dispatch(event: Parameters<typeof sessionRefreshMachine.step>[1]) {
    const result = sessionRefreshMachine.step(store.snapshot(), event);
    if (result.rejected) return;
    store.update(() => result.state);
    for (const effect of result.effects) run(effect);
  }

  function run(effect: ReturnType<typeof sessionRefreshMachine.step>["effects"][number]) {
    switch (effect.type) {
      case "request":
        round ??= deferred();
        start();
        return;
      case "cancelTimer":
        clearTimeout(timer);
        timer = undefined;
        return;
      case "schedule":
        timer = setTimeout(() => ask("renew").catch(() => {}), effect.delayMs as number);
        return;
      case "answer": {
        const waiters = round;
        round = undefined;
        if (settled && "error" in settled) waiters?.reject(settled.error);
        else waiters?.resolve(settled?.value);
        return;
      }
      case "apply":
        if (effect.outcome === "failed" || effect.outcome === "unreachable")
          onError(settled && "error" in settled ? settled.error : undefined, {
            notice: effect.notice as
              | import("./session-refresh-machine.ts").SessionRefreshNotice
              | undefined,
          });
        else if (effect.outcome === "refused")
          onSession(SIGNED_OUT, {
            refusal: settled && "error" in settled ? settled.error : undefined,
          });
        else if (settled && "value" in settled) onSession(settled.value, {});
        return;
    }
    throw new Error("Unknown session refresh effect", { cause: effect satisfies never });
  }

  function start() {
    new Promise<BrowserSessionValue>((resolve) => resolve(request())).then(
      (value) => finish({ value }),
      (error) => finish({ error }),
    );
  }

  function finish(answer: SessionAnswer) {
    settled = answer;
    dispatch({ type: "settled", outcome: outcomeOf(answer), at: now() });
  }

  function ask(reason: "renew" | "visible" | "retry") {
    dispatch({ type: "refresh", reason });
    if (store.snapshot().name === "stopped") return Promise.resolve(undefined);
    return round?.promise ?? Promise.resolve(undefined);
  }

  const resume = () => {
    if (document?.visibilityState === "visible") void ask("visible").catch(() => {});
  };
  document?.addEventListener("visibilitychange", resume);
  return {
    store,
    /** Resolves with a session answer from a request that started after this
     * call, or rejects with its error. */
    refresh: () => ask("retry"),
    stop() {
      dispatch({ type: "stop" });
      document?.removeEventListener("visibilitychange", resume);
    },
  };
}

function deferred(): DeferredSession {
  let resolve: (value: BrowserSessionValue | undefined) => void = () => {};

  let reject: (reason?: unknown) => void = () => {};
  const promise = new Promise<BrowserSessionValue | undefined>(
    (yes, no) => ((resolve = yes), (reject = no)),
  );
  return { promise, resolve, reject };
}
