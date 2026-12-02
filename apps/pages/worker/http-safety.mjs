// @ts-check
/** Shared HTTP/URL safety guards and bounded body readers for Worker routes. */

export { isLoopbackHost } from "../shared/public-origin.mjs";
const CALLBACK_PATH = "/oidc";

/** A same-origin path to land on after sign-in, or `/`. The URL parser decides
 * what the browser would open, so a value it reads as another origin, such as
 * one hiding a second slash behind a tab, is refused. So is one whose
 * normalized path starts with two slashes, as `/a/..//host` does: handed back
 * to a browser, that path is another origin. Auth and callback routes are
 * refused so sign-in never loops back onto them.
 * @param {unknown} value
 * @param {string} origin
 * @returns {string}
 */
export function safeReturnTo(value, origin) {
  if (typeof value !== "string" || !value.startsWith("/") || /[\\\t\r\n]/.test(value)) return "/";
  let url;
  try {
    url = new URL(value, origin);
  } catch {
    return "/";
  }
  if (
    url.origin !== origin ||
    url.pathname.startsWith("//") ||
    url.pathname === CALLBACK_PATH ||
    url.pathname.startsWith("/api/auth/")
  )
    return "/";
  return url.pathname + url.search + url.hash;
}

/** Thrown when a streamed body exceeds its byte limit. */
export class BodyTooLargeError extends Error {
  /**
   * @param {number} limit
   * @param {string} [message]
   */
  constructor(limit, message = `Body exceeds ${limit} bytes`) {
    super(message);
    this.name = "BodyTooLargeError";
    this.limit = limit;
  }
}

/**
 * Read a `ReadableStream` up to `maxBytes` bytes.
 * Throws `BodyTooLargeError` if the stream yields more than `maxBytes`.
 * Cancels the reader on failure and always releases the reader lock.
 *
 * Options:
 * - `signal`: optional `AbortSignal` that interrupts both reads and awaited
 *   cancellation, cleaning up its listener on completion.
 * - `awaitCancel`: when `false`, cancels fire-and-forget instead of awaiting
 *   `reader.cancel()` (required for tee branches such as `request.clone().body`
 *   and upstream streams whose cancel must not block).
 * @param {ReadableStream<Uint8Array> | null | undefined} body
 * @param {number} maxBytes
 * @param {{ signal?: AbortSignal; awaitCancel?: boolean }} [options]
 * @returns {Promise<Uint8Array>}
 */
export async function readBoundedBytes(body, maxBytes, { signal, awaitCancel = true } = {}) {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  /** @type {(() => void) | undefined} */
  let onAbort;
  /** @type {Promise<never> | undefined} */
  const aborted = signal
    ? new Promise((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        else {
          onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
        }
      })
    : undefined;
  // Unobserved once the body finishes reading without aborting.
  aborted?.catch(() => {});
  /** @type {Uint8Array[]} */
  const chunks = [];
  let size = 0;
  try {
    if (signal?.aborted) throw signal.reason;
    for (;;) {
      const read = reader.read();
      if (aborted) read.catch(() => {});
      const { done, value } = await (aborted ? Promise.race([read, aborted]) : read);
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new BodyTooLargeError(maxBytes);
      chunks.push(value);
    }
  } catch (error) {
    const cancel = reader.cancel().catch(() => {});
    if (awaitCancel) {
      await (aborted ? Promise.race([cancel, aborted]).catch(() => {}) : cancel);
    }
    throw error;
  } finally {
    if (onAbort && signal) signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Read a `ReadableStream` up to `maxBytes` bytes and decode it as UTF-8.
 * Pass `fatal: true` to reject invalid UTF-8 sequences with `TypeError`.
 * @param {ReadableStream<Uint8Array> | null | undefined} body
 * @param {number} maxBytes
 * @param {{ signal?: AbortSignal; awaitCancel?: boolean; fatal?: boolean }} [options]
 * @returns {Promise<string>}
 */
export async function readBoundedText(
  body,
  maxBytes,
  { signal, awaitCancel = true, fatal = false } = {},
) {
  const bytes = await readBoundedBytes(body, maxBytes, { signal, awaitCancel });
  return new TextDecoder("utf-8", { fatal }).decode(bytes);
}
