/** A write's nonce: 1–128 non-control characters (not whitespace-only), new for
 * each request. The host keeps the write's receipt under the account, the
 * receipt lane and the nonce, so a write with a well-formed nonce is safe to
 * repeat with the same nonce and arguments: a retry returns the receipt. */
export const NONCE_MIN_LENGTH = 1;
export const NONCE_MAX_LENGTH = 128;
// eslint-disable-next-line no-control-regex
const NONCE_CONTROL = /[\u0000-\u001f\u007f]/;
export const NONCE_ERROR_MESSAGE =
  "nonce must be a non-empty string of 1–128 non-control characters, new for each request";

export const validNonce = (nonce: unknown): nonce is string =>
  typeof nonce === "string" &&
  nonce.length >= NONCE_MIN_LENGTH &&
  nonce.length <= NONCE_MAX_LENGTH &&
  nonce.trim().length > 0 &&
  !NONCE_CONTROL.test(nonce);

export const hasNonce = (args: { nonce?: unknown } | null | undefined): boolean =>
  validNonce(args?.nonce);
