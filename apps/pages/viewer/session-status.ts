import type { ViewerSessionState, PauseBreakdown, PauseReason } from "./session-machine.ts";

// Connection retries, session checks and save receipts share this threshold
// before reporting a sustained outage.
export const OUTAGE_MS = 20_000;

/**
 * The pause a state carries, as the access pause and whether sign-in is
 * also required. Only paused, draining and archiving states carry one.
 */
export function pauseOf(state: ViewerSessionState): PauseBreakdown {
  if (
    state.name !== "paused" &&
    state.name !== "draining" &&
    !(state.name === "checkpointing" && state.archive)
  )
    return { access: "none", auth: false };
  const reason = state.reason;
  if (!reason) return { access: "none", auth: false };
  if (reason === "auth") return { access: "none", auth: true };
  return { access: reason, auth: state.auth === true };
}

/**
 * The pause a phase reports, strongest first, or undefined.
 */
export const pauseReason = (state: ViewerSessionState): PauseReason | undefined => {
  const { access, auth } = pauseOf(state);
  if (access !== "none") return access;
  return auth ? "auth" : undefined;
};
