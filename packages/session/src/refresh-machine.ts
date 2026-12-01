import type { ServerSessionRow } from "./oidc-session-store.ts";

/**
 * Pure state machine for the server-side session renewal lifecycle:
 * lease claim, retry delay, abandoned-lease termination, and owner-wait loop.
 *
 * `server-oidc.ts` executes the returned effects at the edge and feeds each
 * outcome back into `stepRefresh`.
 */

export const REFRESH_MAX_POLLS = 50;
export const REFRESH_POLL_MS = 200;

export type RenewalStep =
  | "end_abandoned"
  | "keep_current"
  | "unavailable"
  | "wait_for_owner"
  | "claim";

export type RenewalRowView = Pick<
  ServerSessionRow,
  "access_expires_at" | "lease" | "lease_until" | "retry_after"
>;

/**
 * Classify a due-for-renewal session row at `now` (epoch seconds).
 */
export function renewalStep(row: RenewalRowView, now: number): RenewalStep {
  if (row.lease && row.lease_until <= now) return "end_abandoned";
  const proofValid = row.access_expires_at > now;
  if (row.retry_after > now) return proofValid ? "keep_current" : "unavailable";
  if (row.lease) return proofValid ? "keep_current" : "wait_for_owner";
  return "claim";
}

export type RefreshState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "ending_abandoned";
      readonly origin: "initial" | "following";
      readonly polls: number;
    }
  | { readonly kind: "claiming" }
  | { readonly kind: "following"; readonly polls: number }
  | { readonly kind: "waiting_poll"; readonly polls: number }
  | { readonly kind: "refreshing" }
  | { readonly kind: "done_keep_current" }
  | { readonly kind: "done_expired" }
  | { readonly kind: "done_updated" }
  | { readonly kind: "done_unavailable" };

export type RefreshEvent =
  | { readonly type: "start"; readonly row: RenewalRowView; readonly now: number }
  | { readonly type: "abandoned_deleted" }
  | {
      readonly type: "abandoned_missed";
      readonly generationChanged: boolean;
      readonly rowAbsent: boolean;
    }
  | { readonly type: "claim_won" }
  | {
      readonly type: "claim_lost";
      readonly row: (RenewalRowView & { readonly generation: number }) | null;
      readonly initialGeneration: number;
      readonly now: number;
    }
  | { readonly type: "poll_timer_fired" }
  | {
      readonly type: "poll_loaded";
      readonly row: (RenewalRowView & { readonly generation: number }) | null;
      readonly initialGeneration: number;
      readonly now: number;
    }
  | { readonly type: "refresh_saved" }
  | { readonly type: "refresh_rejected" }
  | {
      readonly type: "refresh_transient_failed";
      readonly currentRow: RenewalRowView | null;
      readonly now: number;
    };

export type RefreshEffect =
  | { readonly type: "end_abandoned" }
  | { readonly type: "claim_lease" }
  | { readonly type: "perform_refresh" }
  | { readonly type: "schedule_poll"; readonly delayMs: number }
  | { readonly type: "load_row" };

export interface RefreshTransition {
  readonly state: RefreshState;
  readonly effects: readonly RefreshEffect[];
}

export const INITIAL_REFRESH_STATE: RefreshState = { kind: "idle" };

function stepObservedRow(
  row: (RenewalRowView & { readonly generation: number }) | null,
  initialGeneration: number,
  now: number,
  polls: number,
): RefreshTransition {
  if (!row || row.generation !== initialGeneration) {
    return { state: { kind: "done_updated" }, effects: [] };
  }
  const decision = renewalStep(row, now);
  if (decision === "keep_current") {
    return { state: { kind: "done_keep_current" }, effects: [] };
  }
  if (decision === "unavailable") {
    return { state: { kind: "done_unavailable" }, effects: [] };
  }
  if (decision === "end_abandoned") {
    return {
      state: { kind: "ending_abandoned", origin: "following", polls },
      effects: [{ type: "end_abandoned" }],
    };
  }
  if (polls >= REFRESH_MAX_POLLS) {
    return { state: { kind: "done_unavailable" }, effects: [] };
  }
  return {
    state: { kind: "waiting_poll", polls: polls + 1 },
    effects: [{ type: "schedule_poll", delayMs: REFRESH_POLL_MS }],
  };
}

export function stepRefresh(state: RefreshState, event: RefreshEvent): RefreshTransition {
  switch (state.kind) {
    case "idle": {
      if (event.type !== "start") return { state, effects: [] };
      const decision = renewalStep(event.row, event.now);
      switch (decision) {
        case "keep_current":
          return { state: { kind: "done_keep_current" }, effects: [] };
        case "unavailable":
          return { state: { kind: "done_unavailable" }, effects: [] };
        case "wait_for_owner":
          return {
            state: { kind: "waiting_poll", polls: 1 },
            effects: [{ type: "schedule_poll", delayMs: REFRESH_POLL_MS }],
          };
        case "end_abandoned":
          return {
            state: { kind: "ending_abandoned", origin: "initial", polls: 0 },
            effects: [{ type: "end_abandoned" }],
          };
        case "claim":
          return { state: { kind: "claiming" }, effects: [{ type: "claim_lease" }] };
      }
    }

    case "ending_abandoned": {
      if (event.type === "abandoned_deleted") {
        return { state: { kind: "done_expired" }, effects: [] };
      }
      if (event.type === "abandoned_missed") {
        if (state.origin === "initial") {
          if (event.rowAbsent || event.generationChanged) {
            return { state: { kind: "done_updated" }, effects: [] };
          }
          return { state: { kind: "done_unavailable" }, effects: [] };
        }
        if (state.polls >= REFRESH_MAX_POLLS) {
          return { state: { kind: "done_unavailable" }, effects: [] };
        }
        return {
          state: { kind: "waiting_poll", polls: state.polls + 1 },
          effects: [{ type: "schedule_poll", delayMs: REFRESH_POLL_MS }],
        };
      }
      return { state, effects: [] };
    }

    case "claiming": {
      if (event.type === "claim_won") {
        return { state: { kind: "refreshing" }, effects: [{ type: "perform_refresh" }] };
      }
      if (event.type === "claim_lost") {
        return stepObservedRow(event.row, event.initialGeneration, event.now, 0);
      }
      return { state, effects: [] };
    }

    case "waiting_poll": {
      if (event.type === "poll_timer_fired") {
        return {
          state: { kind: "following", polls: state.polls },
          effects: [{ type: "load_row" }],
        };
      }
      return { state, effects: [] };
    }

    case "following": {
      if (event.type === "poll_loaded") {
        return stepObservedRow(event.row, event.initialGeneration, event.now, state.polls);
      }
      return { state, effects: [] };
    }

    case "refreshing": {
      if (event.type === "refresh_saved") {
        return { state: { kind: "done_updated" }, effects: [] };
      }
      if (event.type === "refresh_rejected") {
        return { state: { kind: "done_expired" }, effects: [] };
      }
      if (event.type === "refresh_transient_failed") {
        if (event.currentRow && renewalStep(event.currentRow, event.now) === "keep_current") {
          return { state: { kind: "done_keep_current" }, effects: [] };
        }
        return { state: { kind: "done_unavailable" }, effects: [] };
      }
      return { state, effects: [] };
    }

    case "done_keep_current":
    case "done_expired":
    case "done_updated":
    case "done_unavailable":
      return { state, effects: [] };
  }
}
