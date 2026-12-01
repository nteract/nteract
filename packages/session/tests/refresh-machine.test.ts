import { describe, expect, it } from "vitest";
import {
  INITIAL_REFRESH_STATE,
  REFRESH_MAX_POLLS,
  REFRESH_POLL_MS,
  renewalStep,
  stepRefresh,
} from "../src/refresh-machine.ts";

const NOW = 1_000;

describe("refresh-machine", () => {
  it("classifies every lease, backoff, and proof-validity boundary", () => {
    expect(
      renewalStep(
        { access_expires_at: NOW + 60, lease: "l1", lease_until: NOW, retry_after: 0 },
        NOW,
      ),
    ).toBe("end_abandoned");
    expect(
      renewalStep(
        { access_expires_at: NOW + 1, lease: null, lease_until: 0, retry_after: NOW + 10 },
        NOW,
      ),
    ).toBe("keep_current");
    expect(
      renewalStep(
        { access_expires_at: NOW, lease: null, lease_until: 0, retry_after: NOW + 10 },
        NOW,
      ),
    ).toBe("unavailable");
    expect(
      renewalStep(
        { access_expires_at: NOW + 1, lease: "l1", lease_until: NOW + 30, retry_after: 0 },
        NOW,
      ),
    ).toBe("keep_current");
    expect(
      renewalStep(
        { access_expires_at: NOW, lease: "l1", lease_until: NOW + 30, retry_after: 0 },
        NOW,
      ),
    ).toBe("wait_for_owner");
    expect(
      renewalStep({ access_expires_at: NOW, lease: null, lease_until: 0, retry_after: NOW }, NOW),
    ).toBe("claim");
  });

  it("drives claim -> refresh -> saved / rejected / transient fallback", () => {
    const claimable = { access_expires_at: NOW, lease: null, lease_until: 0, retry_after: 0 };
    const s1 = stepRefresh(INITIAL_REFRESH_STATE, { type: "start", row: claimable, now: NOW });
    expect(s1).toEqual({ state: { kind: "claiming" }, effects: [{ type: "claim_lease" }] });

    const s2 = stepRefresh(s1.state, { type: "claim_won" });
    expect(s2).toEqual({ state: { kind: "refreshing" }, effects: [{ type: "perform_refresh" }] });

    expect(stepRefresh(s2.state, { type: "refresh_saved" }).state.kind).toBe("done_updated");
    expect(stepRefresh(s2.state, { type: "refresh_rejected" }).state.kind).toBe("done_expired");

    expect(
      stepRefresh(s2.state, {
        type: "refresh_transient_failed",
        currentRow: {
          access_expires_at: NOW + 30,
          lease: null,
          lease_until: 0,
          retry_after: NOW + 15,
        },
        now: NOW,
      }).state.kind,
    ).toBe("done_keep_current");
    expect(
      stepRefresh(s2.state, {
        type: "refresh_transient_failed",
        currentRow: { access_expires_at: NOW, lease: null, lease_until: 0, retry_after: NOW + 15 },
        now: NOW,
      }).state.kind,
    ).toBe("done_unavailable");
  });

  it("handles initial abandoned lease and missed delete", () => {
    const lapsed = { access_expires_at: NOW, lease: "l1", lease_until: NOW - 1, retry_after: 0 };
    const s1 = stepRefresh(INITIAL_REFRESH_STATE, { type: "start", row: lapsed, now: NOW });
    expect(s1).toEqual({
      state: { kind: "ending_abandoned", origin: "initial", polls: 0 },
      effects: [{ type: "end_abandoned" }],
    });
    expect(stepRefresh(s1.state, { type: "abandoned_deleted" }).state.kind).toBe("done_expired");
    expect(
      stepRefresh(s1.state, {
        type: "abandoned_missed",
        generationChanged: true,
        rowAbsent: false,
      }).state.kind,
    ).toBe("done_updated");
    expect(
      stepRefresh(s1.state, {
        type: "abandoned_missed",
        generationChanged: false,
        rowAbsent: false,
      }).state.kind,
    ).toBe("done_unavailable");
  });

  it("bounds owner-wait polling to REFRESH_MAX_POLLS and resolves on generation change or lapsed lease", () => {
    const leased = { access_expires_at: NOW, lease: "l1", lease_until: NOW + 60, retry_after: 0 };
    let transition = stepRefresh(INITIAL_REFRESH_STATE, { type: "start", row: leased, now: NOW });
    expect(transition).toEqual({
      state: { kind: "waiting_poll", polls: 1 },
      effects: [{ type: "schedule_poll", delayMs: REFRESH_POLL_MS }],
    });

    const loaded = stepRefresh(transition.state, { type: "poll_timer_fired" });
    expect(loaded).toEqual({
      state: { kind: "following", polls: 1 },
      effects: [{ type: "load_row" }],
    });
    expect(
      stepRefresh(loaded.state, {
        type: "poll_loaded",
        row: { ...leased, generation: 2 },
        initialGeneration: 1,
        now: NOW,
      }).state.kind,
    ).toBe("done_updated");

    for (let i = 1; i < REFRESH_MAX_POLLS; i++) {
      const fired = stepRefresh(transition.state, { type: "poll_timer_fired" });
      transition = stepRefresh(fired.state, {
        type: "poll_loaded",
        row: { ...leased, generation: 1 },
        initialGeneration: 1,
        now: NOW,
      });
      expect(transition.state.kind).toBe("waiting_poll");
    }
    const lastFired = stepRefresh(transition.state, { type: "poll_timer_fired" });
    const exhausted = stepRefresh(lastFired.state, {
      type: "poll_loaded",
      row: { ...leased, generation: 1 },
      initialGeneration: 1,
      now: NOW,
    });
    expect(exhausted).toEqual({ state: { kind: "done_unavailable" }, effects: [] });

    const lapsed = stepRefresh(loaded.state, {
      type: "poll_loaded",
      row: { ...leased, lease_until: NOW, generation: 1 },
      initialGeneration: 1,
      now: NOW,
    });
    expect(lapsed).toEqual({
      state: { kind: "ending_abandoned", origin: "following", polls: 1 },
      effects: [{ type: "end_abandoned" }],
    });
    expect(stepRefresh(lapsed.state, { type: "abandoned_deleted" }).state.kind).toBe(
      "done_expired",
    );
    // A missed abandoned delete while following immediately finishes if another owner updated/deleted the row.
    expect(
      stepRefresh(lapsed.state, {
        type: "abandoned_missed",
        generationChanged: true,
        rowAbsent: false,
      }).state.kind,
    ).toBe("done_updated");
    expect(
      stepRefresh(lapsed.state, {
        type: "abandoned_missed",
        generationChanged: false,
        rowAbsent: true,
      }).state.kind,
    ).toBe("done_updated");
    // Same generation still present continues polling until cap.
    expect(
      stepRefresh(lapsed.state, {
        type: "abandoned_missed",
        generationChanged: false,
        rowAbsent: false,
      }),
    ).toEqual({
      state: { kind: "waiting_poll", polls: 2 },
      effects: [{ type: "schedule_poll", delayMs: REFRESH_POLL_MS }],
    });
  });

  it("handles claim_lost by following the new owner or accepting a saved generation", () => {
    const claimable = { access_expires_at: NOW, lease: null, lease_until: 0, retry_after: 0 };
    const claiming = stepRefresh(INITIAL_REFRESH_STATE, {
      type: "start",
      row: claimable,
      now: NOW,
    }).state;

    // Owner already advanced generation before we reloaded.
    expect(
      stepRefresh(claiming, {
        type: "claim_lost",
        row: { ...claimable, generation: 2 },
        initialGeneration: 1,
        now: NOW,
      }).state.kind,
    ).toBe("done_updated");

    // Another owner holds the lease on the same generation -> poll.
    expect(
      stepRefresh(claiming, {
        type: "claim_lost",
        row: {
          access_expires_at: NOW,
          lease: "other",
          lease_until: NOW + 30,
          retry_after: 0,
          generation: 1,
        },
        initialGeneration: 1,
        now: NOW,
      }),
    ).toEqual({
      state: { kind: "waiting_poll", polls: 1 },
      effects: [{ type: "schedule_poll", delayMs: REFRESH_POLL_MS }],
    });
  });
});
