const FETCH_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 64 * 1024;

/** authsu's endpoints could not be reached, or answered 429 or 5xx. Signing in
 * again may work. */
export class AuthsuUnavailable extends Error {
  constructor(status) {
    super("authsu is temporarily unavailable");
    this.name = "AuthsuUnavailable";
    this.status = status;
  }
}
/** authsu answered with something this module doesn't accept. */
export class AuthsuProtocolError extends Error {
  constructor(message = "authsu returned an invalid response") {
    super(message);
    this.name = "AuthsuProtocolError";
  }
}
export async function readLimited(response) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        try {
          await reader.cancel();
        } catch {}
        throw new AuthsuProtocolError();
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof AuthsuProtocolError) throw error;
    throw new AuthsuUnavailable();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** Cancels an unread response body so its stream does not linger. */
export async function discardBody(response) {
  try {
    await response?.body?.cancel?.();
  } catch {}
}

/** A request to authsu. Redirects are refused: a code, a verifier or a
 * refresh token must stay at the endpoint discovery named. */
export async function authsuFetch(fetcher, url, init = {}) {
  let response;
  try {
    response = await fetcher(url, {
      ...init,
      headers: { Accept: "application/json", ...init.headers },
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new AuthsuUnavailable();
  }
  if (response.status >= 300 && response.status < 400) {
    await discardBody(response);
    throw new AuthsuProtocolError();
  }
  return response;
}
