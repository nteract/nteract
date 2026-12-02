// @ts-check
import { assertSessionKeyring, SessionKeyringError } from "@nteract/session";

/**
 * A 500 for every request, `/health` included, while
 * `NOTEBOOK_CLOUD_APP_SESSION_KEYS` is malformed; null otherwise. Checking at
 * the entry point turns a bad rotation into a failed health check instead of
 * a deployment where some paths sign and others refuse. The log names the
 * problem; `SessionKeyringError` never carries a secret.
 * @param {import("@nteract/session").SessionKeyringEnvironment | import("../types/pages.d.ts").PagesEnv | undefined} env
 * @returns {Response | null}
 */
export function sessionKeysFailure(env) {
  try {
    assertSessionKeyring(
      /** @type {import("@nteract/session").SessionKeyringEnvironment | undefined} */ (env),
    );
    return null;
  } catch (error) {
    if (!(error instanceof SessionKeyringError)) throw error;
    console.error("[pages-native]", {
      service: "nteract-pages-native",
      event: "config.session_keys_invalid",
      reason: error.message,
      timestamp: new Date().toISOString(),
    });
    return Response.json(
      { error: "Pages is misconfigured", code: "server_misconfigured" },
      { status: 500, headers: { "cache-control": "no-store" } },
    );
  }
}
