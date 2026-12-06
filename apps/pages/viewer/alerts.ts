// What the viewer's banners say, and which of them a screen shows.
//
// A banner is for a failure the person can act on, or one that has lasted
// long enough to matter. A transient failure (isTransientFailure: a restart,
// a gateway error, a lost connection) only changes the Page's save status
// while the session retries. When one outlasts the retries, the banner says
// so in a plain sentence, never with a status code.
import { isTransientFailure } from "./request.ts";

export type SessionCheckNoticeKind = "quiet" | "outage" | "failure";
export type SessionRefusalLike = { status?: number; message?: unknown };
export type SessionNotice = { message: string; signIn: boolean };
export type ScreenBannerPage = {
  problem?: string;
  authRequired?: boolean;
  authProblem?: string;
  accessProblem?: string;
};

/** The signed-in browser could not renew its session. It keeps checking. */
export const SERVER_UNREACHABLE =
  "Pages can’t check your sign-in right now. Trying again automatically.";
/** A Page connection is retrying. Readers see this fallback. */
export const PAGE_RECONNECTING = "Reconnecting… You may not see the latest edits yet.";
export const SAVE_UNCONFIRMED = "Pages can’t confirm that the latest changes have been saved.";

export function hidesSavedIndicator(message: string): boolean {
  return message === PAGE_RECONNECTING || message === SAVE_UNCONFIRMED;
}

export function isConnectionWarning(message: string): boolean {
  return hidesSavedIndicator(message) || message === SERVER_UNREACHABLE;
}

export function reconnectingCopy(canWrite: boolean, canComment: boolean): string {
  if (canWrite) return "Reconnecting… You and others may not see each other’s latest edits yet.";
  if (canComment)
    return "Reconnecting… You may not see the latest edits, and others may not see your comments yet.";
  return PAGE_RECONNECTING;
}

/** An action the person asked for failed because the server was unreachable. */
export const SERVER_UNREACHABLE_ACTION = "Pages can't reach the server. Try again in a moment.";
/** The server refused this tab's session (401) while it was signed in. */
export const SESSION_ENDED = "Your session ended. Sign in again.";

/**
 * The banner sentence for a failed action the person asked for.
 */
export function failureMessage(error: unknown): string {
  if (isTransientFailure(error)) return SERVER_UNREACHABLE_ACTION;
  if (error instanceof Error) return error.message;
  const record = error as { message?: unknown } | null | undefined;
  return typeof record?.message === "string" ? record.message : String(error);
}

/**
 * What the session-check banner should say after a failed session request,
 * or undefined to leave it as it is. `notice` comes from
 * maintainBrowserSession (session-refresh-machine.ts decides it): `quiet`
 * says nothing, since the tab keeps its account and the next check may be
 * answered; `outage` is the one outage sentence; `failure` is the error's own
 * sentence. A successful session answer clears the banner.
 */
export function sessionCheckBanner(
  error: unknown,
  { notice = "failure" }: { notice?: SessionCheckNoticeKind } = {},
): string | undefined {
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
 */
export function sessionAnswerNotice(
  refusal: unknown,
  { signedIn = false }: { signedIn?: boolean } = {},
): SessionNotice | null {
  if (!refusal || !signedIn) return null;
  const message =
    typeof refusal === "object" &&
    "status" in refusal &&
    refusal.status === 403 &&
    "message" in refusal &&
    typeof refusal.message === "string" &&
    refusal.message.trim()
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
 */
export function screenBanners({
  error = "",
  sessionNotice = null,
  page = null,
}: {
  error?: string;
  sessionNotice?: SessionNotice | null;
  page?: ScreenBannerPage | null;
} = {}): string[] {
  const signInPrompt = !!page?.authRequired;
  const pageOutage = !signInPrompt && page?.problem === PAGE_RECONNECTING;
  const redundantSessionNotice = pageOutage && sessionNotice?.message === SERVER_UNREACHABLE;
  return bannerMessages(
    [
      error,
      sessionNotice && !redundantSessionNotice && !(sessionNotice.signIn && signInPrompt)
        ? sessionNotice.message
        : "",
      page && !signInPrompt ? page.problem : "",
    ],
    { shown: page ? [signInPrompt ? page.authProblem : "", page.accessProblem] : [] },
  );
}

/**
 * The banners one screen shows, in order: each message once, without empty
 * ones or those another notice on the screen already shows (`shown`).
 */
export function bannerMessages(
  messages: Iterable<unknown>,
  { shown = [] }: { shown?: readonly unknown[] } = {},
): string[] {
  const seen = new Set(
    shown.filter((message) => typeof message === "string").map((message) => message.trim()),
  );

  const banners: string[] = [];
  for (const message of messages) {
    if (typeof message !== "string") continue;
    const text = message.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    banners.push(text);
  }
  return banners;
}
