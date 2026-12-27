/**
 * Holding a comment queue read until something arrives, for a client that
 * has no MCP Events: one call that waits replaces many that poll.
 *
 * A held read is woken by any change to the account's inbox and reads again.
 * One that asked for a single Page keeps waiting through other Pages' changes. The wait lives in the Catalog object's
 * memory. If the object is lost, the call fails and the client reads again with
 * the cursor it has, so nothing is missed.
 */
import { CommentInboxError } from "./user-comment-inbox.ts";

/** The longest wait. It ends inside the tool deadline (tool-deadline.ts) and
 * the MCP SDKs' default request timeout, both 60 seconds. */
export const INBOX_WAIT_MAX_SECONDS = 50;
/** Reads one account may hold at once. Past it a read answers at once. */
export const INBOX_WAITERS_MAX = 16;

/**
 * `wait_seconds` in ms, 0 when absent, or a refusal. Digits as text count as
 * the number: a client whose cached tool list has no `wait_seconds` has no
 * type for it, and may send what it was given as a string.
 */
export function inboxWaitMs(value: unknown): number {
  if (value === undefined || value === null) return 0;
  const seconds = typeof value === "string" && /^\d{1,2}$/.test(value) ? Number(value) : value;
  if (
    typeof seconds !== "number" ||
    !Number.isSafeInteger(seconds) ||
    seconds < 0 ||
    seconds > INBOX_WAIT_MAX_SECONDS
  )
    throw new CommentInboxError(
      `wait_seconds must be a whole number from 0 to ${INBOX_WAIT_MAX_SECONDS}`,
    );
  return seconds * 1000;
}

export class InboxArrivals {
  /** Each held read's wake, with when its time is up (ms). */
  #waiting = new Map<() => void, number>();
  #count = 0;

  /** The inbox changed. */
  arrived() {
    this.#count++;
    for (const wake of [...this.#waiting.keys()]) wake();
  }

  /** `read()` until its answer is `enough` or `ms` have passed; then the last
   * answer. A change that lands while `read` runs is not missed. */
  async until<T>(read: () => Promise<T>, enough: (answer: T) => boolean, ms: number): Promise<T> {
    const deadline = Date.now() + ms;
    for (;;) {
      const seen = this.#count;
      const answer = await read();
      const left = deadline - Date.now();
      if (enough(answer) || left <= 0) return answer;
      if (seen !== this.#count) continue;
      // A read whose caller left may never see its timer; its place ends with
      // its time all the same.
      for (const [wake, until] of this.#waiting)
        if (until <= Date.now()) this.#waiting.delete(wake);
      if (this.#waiting.size >= INBOX_WAITERS_MAX) return answer;
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.#waiting.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, left);
        this.#waiting.set(wake, deadline);
      });
    }
  }
}
