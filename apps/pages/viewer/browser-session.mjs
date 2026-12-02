// @ts-check
// The server owns refresh tokens. This browser only renews its same-origin cookie.
//
// Interprets session-refresh-machine.mjs. One session request is in flight at
// a time. `refresh()` and the tab becoming visible ask for an answer that
// starts after they asked: mid-request, they queue one fresh request and every
// waiter gets its answer. The renewal timer joins the request in flight.
import { sessionRefreshMachine } from "./session-refresh-machine.mjs";
import { isUnansweredFailure } from "./request.mjs";
import { monotonicNow } from "./monotonic.mjs";
import { Store } from "./store.mjs";

/**
 * @typedef {{ identity: Record<string, unknown> | null; canWrite?: boolean; [key: string]: unknown }} BrowserSessionValue
 * @typedef {{ value: BrowserSessionValue } | { error: unknown }} SessionAnswer
 * @typedef {{
 *   promise: Promise<BrowserSessionValue | undefined>;
 *   resolve: (value: BrowserSessionValue | undefined) => void;
 *   reject: (reason?: unknown) => void;
 * }} DeferredSession
 * @typedef {{
 *   request: () => BrowserSessionValue | Promise<BrowserSessionValue>;
 *   onSession: (session: BrowserSessionValue, meta: { refusal?: unknown }) => void;
 *   onError: (error: unknown, meta: { notice?: string }) => void;
 *   now?: () => number;
 *   document?: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener"> | null;
 *   setTimeout?: typeof globalThis.setTimeout;
 *   clearTimeout?: typeof globalThis.clearTimeout;
 * }} MaintainBrowserSessionOptions
 */

/** @type {Readonly<BrowserSessionValue>} */
const SIGNED_OUT = Object.freeze({ identity: null, canWrite: false });

/**
 * @param {SessionAnswer} answer
 * @returns {"signedIn" | "signedOut" | "refused" | "unreachable" | "failed"}
 */
function outcomeOf(answer) {
  if (!("error" in answer)) return answer.value?.identity ? "signedIn" : "signedOut";
  const status =
    answer.error !== null && typeof answer.error === "object"
      ? /** @type {Record<string, unknown>} */ (answer.error).status
      : undefined;
  if (status === 401 || status === 403) return "refused";
  return isUnansweredFailure(answer.error) ? "unreachable" : "failed";
}

/**
 * Keep this tab's session cookie renewed. `onSession(session, { refusal })`
 * gets each answer; a 401 or 403 arrives as a signed-out session with the
 * server's error as `refusal`, so the viewer can say why the account left.
 * `onError(error, { notice })` gets each other failure, with what the viewer
 * says about it (session-refresh-machine.mjs NOTICES): `quiet` while a
 * signed-in tab's checks go unanswered (isUnansweredFailure: a lost
 * connection, a restart or the request deadline), `outage` once a signed-in
 * tab's checks have gone unanswered for OUTAGE_MS, and `failure` for
 * anything else, including every unanswered check of a tab with no account. `now` is
 * the monotonic clock those runs are timed with (monotonic.mjs).
 * @param {MaintainBrowserSessionOptions} options
 */
export function maintainBrowserSession({
  request,
  onSession,
  onError,
  now = monotonicNow,
  document = globalThis.document,
  setTimeout = globalThis.setTimeout,
  clearTimeout = globalThis.clearTimeout,
}) {
  const store = new Store(sessionRefreshMachine.initial);
  // The waiters for the current answer, kept across a superseded request.
  /** @type {DeferredSession | undefined} */
  let round;
  // The latest request's answer: { value } or { error }.
  /** @type {SessionAnswer | undefined} */
  let settled;
  /** @type {ReturnType<typeof globalThis.setTimeout> | undefined} */
  let timer;

  /** @param {Parameters<typeof sessionRefreshMachine.step>[1]} event */
  function dispatch(event) {
    const result = sessionRefreshMachine.step(store.snapshot(), event);
    if (result.rejected) return;
    store.update(() => result.state);
    for (const effect of result.effects) run(effect);
  }

  /** @param {ReturnType<typeof sessionRefreshMachine.step>["effects"][number]} effect */
  function run(effect) {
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
        timer = setTimeout(
          () => ask("renew").catch(() => {}),
          /** @type {number} */ (effect.delayMs),
        );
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
            notice: /** @type {string | undefined} */ (effect.notice),
          });
        else if (effect.outcome === "refused")
          onSession(SIGNED_OUT, {
            refusal: settled && "error" in settled ? settled.error : undefined,
          });
        else if (settled && "value" in settled) onSession(settled.value, {});
        return;
    }
    throw new Error(`unknown effect ${effect.type}`);
  }

  function start() {
    new Promise((resolve) => resolve(request())).then(
      (value) => finish({ value }),
      (error) => finish({ error }),
    );
  }

  /** @param {SessionAnswer} answer */
  function finish(answer) {
    settled = answer;
    dispatch({ type: "settled", outcome: outcomeOf(answer), at: now() });
  }

  /** @param {"renew" | "visible" | "retry"} reason */
  function ask(reason) {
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

/** @returns {DeferredSession} */
function deferred() {
  /** @type {(value: BrowserSessionValue | undefined) => void} */
  let resolve = () => {};
  /** @type {(reason?: unknown) => void} */
  let reject = () => {};
  const promise = new Promise((yes, no) => ((resolve = yes), (reject = no)));
  return { promise, resolve, reject };
}
