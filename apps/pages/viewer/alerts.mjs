// @ts-check
// What the viewer's red banners say, and which of them a screen shows.
//
// A banner is for a failure the person can act on, or one that has lasted
// long enough to matter. A transient failure (isTransientFailure: a restart,
// a gateway error, a lost connection) only changes the Page's save status
// while the session retries. When one outlasts the retries, the banner says
// so in a plain sentence, never with a status code.
import { isTransientFailure } from "./request.mjs";

/**
 * @typedef {"quiet" | "outage" | "failure"} SessionCheckNoticeKind
 * @typedef {{ status?: number; message?: unknown }} SessionRefusalLike
 * @typedef {{ message: string; signIn: boolean }} SessionNotice
 * @typedef {{
 *   problem?: string;
 *   authRequired?: boolean;
 *   authProblem?: string;
 *   accessProblem?: string;
 * }} ScreenBannerPage
 */

/** An open Page could not reach the server for longer than its retries. */
export const SERVER_UNREACHABLE =
  "Pages can't reach the server. Your changes are saved on this device.";
/** An action the person asked for failed because the server was unreachable. */
export const SERVER_UNREACHABLE_ACTION = "Pages can't reach the server. Try again in a moment.";
/** The server refused this tab's session (401) while it was signed in. */
export const SESSION_ENDED = "Your session ended. Sign in again.";

/** The banner sentence for a failed action the person asked for.
 * @param {unknown} error
 * @returns {string} */
export function failureMessage(error) {
  if (isTransientFailure(error)) return SERVER_UNREACHABLE_ACTION;
  if (error instanceof Error) return error.message;
  const record = /** @type {{ message?: unknown } | null | undefined} */ (error);
  return typeof record?.message === "string" ? record.message : String(error);
}

/**
 * What the session-check banner should say after a failed session request,
 * or undefined to leave it as it is. `notice` comes from
 * maintainBrowserSession (session-refresh-machine.mjs decides it): `quiet`
 * says nothing, since the tab keeps its account and the next check may be
 * answered; `outage` is the one outage sentence; `failure` is the error's own
 * sentence. A successful session answer clears the banner.
 * @param {unknown} error
 * @param {{ notice?: SessionCheckNoticeKind }} [options]
 * @returns {string | undefined}
 */
export function sessionCheckBanner(error, { notice = "failure" } = {}) {
  if (notice === "quiet") return undefined;
  if (notice === "outage") return SERVER_UNREACHABLE;
  return failureMessage(error);
}

/**
 * The session-check notice after a session answer, or null to clear it. A
 * refusal (401 or 403, from maintainBrowserSession) of a tab that was signed
 * in says why the account left: the server's message for a 403, which names
 * the rule, or SESSION_ENDED. `signIn` marks it as a sign-in notice. A first
 * check that finds no session is not news.
 * @param {SessionRefusalLike | null | undefined} refusal
 * @param {{ signedIn?: boolean }} [options]
 * @returns {SessionNotice | null}
 */
export function sessionAnswerNotice(refusal, { signedIn = false } = {}) {
  if (!refusal || !signedIn) return null;
  const message =
    refusal.status === 403 && typeof refusal.message === "string" && refusal.message.trim()
      ? refusal.message
      : SESSION_ENDED;
  return { message, signIn: true };
}

/**
 * The banners for one screen. `error` is the last failed action,
 * `sessionNotice` the session check's `{ message, signIn }` or null, and
 * `page` the open Page's `{ problem, authRequired, authProblem,
 * accessProblem }` or null. A Page that asks for sign-in shows its own prompt
 * with its actions, so a sign-in notice and the prompt's message don't
 * repeat it, and a sync problem from before sign-in isn't shown beside it.
 * @param {{
 *   error?: string;
 *   sessionNotice?: SessionNotice | null;
 *   page?: ScreenBannerPage | null;
 * }} [options]
 * @returns {string[]}
 */
export function screenBanners({ error = "", sessionNotice = null, page = null } = {}) {
  const signInPrompt = !!page?.authRequired;
  return bannerMessages(
    [
      error,
      sessionNotice && !(sessionNotice.signIn && signInPrompt) ? sessionNotice.message : "",
      page && !signInPrompt ? page.problem : "",
    ],
    { shown: page ? [signInPrompt ? page.authProblem : "", page.accessProblem] : [] },
  );
}

/**
 * The banners one screen shows, in order: each message once, without empty
 * ones or those another notice on the screen already shows (`shown`).
 * @param {Iterable<unknown>} messages
 * @param {{ shown?: readonly unknown[] }} [options]
 * @returns {string[]}
 */
export function bannerMessages(messages, { shown = [] } = {}) {
  const seen = new Set(
    shown.filter((message) => typeof message === "string").map((message) => message.trim()),
  );
  /** @type {string[]} */
  const banners = [];
  for (const message of messages) {
    if (typeof message !== "string") continue;
    const text = message.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    banners.push(text);
  }
  return banners;
}
