// Scheduled sweep of expired and revoked auth rows in the auth D1 (env.DB).
//
// Request paths clean up only opportunistically: OAuth expiry runs when a
// consent or code is issued, and sign-in rows when a login starts. This sweep
// covers the rest on the cron. Each run has a row and a time budget. A
// persisted cursor names the phase the last run stopped in, so the next run
// starts there and a backlog in one table never starves the others.
//
// Every row deleted here is one that the request paths already refuse:
// expired sign-in rows, expired OAuth rows (with the replay-evidence rule of
// cleanupOAuthStore), rows of grants revoked more than REVOKED_GRANT_GRACE_SECONDS
// ago, and invitation index rows past their expiry.
import { deleteExpiredOidcRows } from "@nteract/session";
import { deleteExpiredAuthsuLoginTransactions } from "./authsu-signin.ts";
import { deleteExpiredKiloHandoffs } from "./kilo-handoff.ts";
import {
  cleanupOAuthTable,
  deleteRevokedGrantRows,
  OAUTH_EXPIRY_TABLES,
  OAUTH_REVOKED_TABLES,
} from "./oauth-store.ts";
import { deleteExpiredProfilePictures } from "./profile-pictures.ts";
import { deleteExpiredProjectInvitations } from "./project-invitations.ts";
import { defineMachine } from "../shared/machine.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesD1Database = import("../types/pages.d.ts").PagesD1Database;
export type ServerSessionEnvironment = import("@nteract/session").ServerSessionEnvironment;
export type BatchD1Database = PagesD1Database & { batch: NonNullable<PagesD1Database["batch"]> };
export type SweepOutcome = "complete" | "row_budget" | "time_budget";
export type CursorOutcome = "written" | "superseded" | "failed";
export type SweepRun = {
  phases: readonly string[];
  batchLimit: number;
  phase?: number;
  settled: number[];
  rowsLeft: number;
  counts: Record<string, number>;
  failed: Record<string, string>;
};
export type AuthSweepState =
  | { name: "idle" }
  | (SweepRun & { name: "deleting"; phase: number; limit: number })
  | {
      name: "persisting";
      outcome: SweepOutcome;
      nextPhase: string;
      counts: Record<string, number>;
      failed: Record<string, string>;
    }
  | {
      name: "done";
      outcome: SweepOutcome;
      nextPhase: string;
      counts: Record<string, number>;
      failed: Record<string, string>;
      cursor: CursorOutcome;
    };
export type AuthSweepEvent =
  | {
      type: "start";
      phases: readonly string[];
      phase: number;
      rowBudget: number;
      batchLimit: number;
    }
  | { type: "deleted"; changes: number }
  | { type: "failed"; error: string }
  | { type: "deadline" }
  | { type: "persisted"; written: boolean }
  | { type: "persistFailed" };
export type AuthSweepEffect =
  | { type: "delete"; phase: string; limit: number }
  | { type: "persist"; nextPhase: string }
  | { type: "report" };
export type AuthSweepPhase = {
  name: string;
  run: (env: PagesEnv, options: { now: number; limit: number }) => Promise<number>;
};
export type AuthMaintenanceLogRecord = {
  event: "pages.auth_maintenance";
  outcome: SweepOutcome;
  rows: number;
  counts: Record<string, number>;
  next_phase: string;
  cursor: CursorOutcome;
  failed: Record<string, string>;
};

/** Revoked grants and their tokens and codes stay this long before deletion. */
export const REVOKED_GRANT_GRACE_SECONDS = 60 * 60;
/** Rows deleted per run, across all phases. */
export const AUTH_SWEEP_ROW_BUDGET = 5000;
/** Rows one statement may delete. */
export const AUTH_SWEEP_BATCH_LIMIT = 500;
/** Wall time per run. Checked between statements; one statement is not interrupted. */
export const AUTH_SWEEP_TIME_BUDGET_MS = 15_000;

const seconds = (ms: number) => Math.floor(ms / 1000);

/**
 * Each phase deletes up to `limit` rows from one table and returns the count.
 */
export const AUTH_SWEEP_PHASES: readonly AuthSweepPhase[] = Object.freeze([
  {
    name: "oidc_login_transactions",
    run: (env, { now, limit }) =>
      deleteExpiredOidcRows(
        env as unknown as ServerSessionEnvironment,
        "oidc_login_transactions",
        seconds(now),
        limit,
      ),
  },
  {
    name: "oidc_server_sessions",
    run: (env, { now, limit }) =>
      deleteExpiredOidcRows(
        env as unknown as ServerSessionEnvironment,
        "oidc_server_sessions",
        seconds(now),
        limit,
      ),
  },
  ...OAUTH_REVOKED_TABLES.map(
    (table): AuthSweepPhase => ({
      name: `revoked:${table}`,
      run: (env, { now, limit }) =>
        deleteRevokedGrantRows(env, table, {
          revokedBefore: Math.max(0, seconds(now) - REVOKED_GRANT_GRACE_SECONDS),
          limit,
        }),
    }),
  ),
  ...OAUTH_EXPIRY_TABLES.map(
    (table): AuthSweepPhase => ({
      name: `expired:${table}`,
      run: (env, { now, limit }) => cleanupOAuthTable(env, table, { now: seconds(now), limit }),
    }),
  ),
  {
    name: "authsu_login_transactions",
    run: (env, { now, limit }) =>
      deleteExpiredAuthsuLoginTransactions(env, { now: seconds(now), limit }),
  },
  {
    name: "kilo_handoffs",
    run: (env, { now, limit }) => deleteExpiredKiloHandoffs(env, { now: seconds(now), limit }),
  },
  {
    name: "pages_project_invitations",
    run: (env, { now, limit }) => deleteExpiredProjectInvitations(env, { now, limit }),
  },
  {
    name: "pages_profile_pictures",
    run: (env, { now, limit }) => deleteExpiredProfilePictures(env, { now, limit }),
  },
]);

/**
 * One sweep run.
 *
 * States:
 * - idle: not started.
 * - deleting: one batch of `phase` (up to `limit` rows) is due or running.
 * - persisting: the cursor write for `nextPhase` is running.
 * - done: terminal. `outcome` is "complete" (every phase settled),
 *   "row_budget" or "time_budget"; `cursor` is "written", "superseded" or
 *   "failed".
 *
 * Phases take turns. Each turn deletes at most one batch, then passes to the
 * next phase that is not settled. A phase settles when a batch comes back
 * short (drained) or fails; a failure is recorded by error name and the other
 * phases carry on. `nextPhase` is where the following run starts, so a table
 * with a standing backlog never starves the others.
 *
 * Events: `start`, `deleted` (the batch's row count), `failed` (the batch's
 * error name), `deadline` (the time budget ran out before the batch started),
 * `persisted` (the fenced cursor write applied or lost to a newer run),
 * `persistFailed`.
 *
 * Effects: `delete` a batch, `persist` the cursor, `report` the finished run.
 */
export const authSweepMachine: import("../shared/machine.ts").Machine<
  AuthSweepState,
  AuthSweepEvent,
  AuthSweepEffect
> = defineMachine({
  name: "auth-sweep",
  states: ["idle", "deleting", "persisting", "done"],
  events: ["start", "deleted", "failed", "deadline", "persisted", "persistFailed"],
  initial: { name: "idle" },
  unreachable: [
    ...["deleted", "failed", "deadline", "persisted", "persistFailed"].map((event) => [
      "idle",
      event,
      "nothing runs before the sweep starts",
    ]),
    ["deleting", "start", "a run starts once"],
    ["deleting", "persisted", "the cursor is written only after deleting stops"],
    ["deleting", "persistFailed", "the cursor is written only after deleting stops"],
    ...["start", "deleted", "failed", "deadline"].map((event) => [
      "persisting",
      event,
      "no batch runs while the cursor is written",
    ]),
    ...["start", "deleted", "failed", "deadline", "persisted", "persistFailed"].map((event) => [
      "done",
      event,
      "a finished run takes no events",
    ]),
  ],
  cases: {
    "idle/start": ["sweep", "no-budget"],
    "deleting/deleted": ["full-batch", "drained", "all-settled", "budget-spent"],
    "deleting/failed": ["others-left", "all-settled"],
    "persisting/persisted": ["written", "superseded"],
  },
  validate: {
    events: {
      start: (event) => {
        names(event.phases);
        if (!(Number(event.phase) >= 0 && Number(event.phase) < event.phases.length))
          throw Error("bad phase");
        if (!Number.isSafeInteger(event.rowBudget)) throw Error("bad rowBudget");
        if (
          !(
            typeof event.batchLimit === "number" &&
            Number.isSafeInteger(event.batchLimit) &&
            event.batchLimit >= 1
          )
        )
          throw Error("bad batchLimit");
      },
      deleted: (event) => {
        if (
          !(
            typeof event.changes === "number" &&
            Number.isSafeInteger(event.changes) &&
            event.changes >= 0
          )
        )
          throw Error("bad changes");
      },
      failed: (event) => {
        if (typeof event.error !== "string") throw Error("an error name is required");
      },
      persisted: (event) => {
        if (typeof event.written !== "boolean") throw Error("written is required");
      },
    },
  },
  transition(state, event) {
    switch (state.name) {
      case "idle": {
        if (event.type !== "start") throw new Error("unreachable");

        const run: SweepRun = {
          phases: event.phases,
          batchLimit: event.batchLimit,
          settled: [],
          rowsLeft: event.rowBudget,
          counts: {},
          failed: {},
        };
        if (event.rowBudget < 1)
          return persist({ ...run, phase: event.phase }, "row_budget", event.phase);
        return turn(run, event.phase);
      }
      case "deleting": {
        if (event.type === "deadline") return persist(state, "time_budget", state.phase);
        if (event.type !== "deleted" && event.type !== "failed") throw new Error("unreachable");
        const name = state.phases[state.phase];
        const run =
          event.type === "deleted"
            ? {
                ...state,
                rowsLeft: state.rowsLeft - event.changes,
                counts: event.changes
                  ? { ...state.counts, [name]: (state.counts[name] ?? 0) + event.changes }
                  : state.counts,
                settled:
                  event.changes < state.limit ? [...state.settled, state.phase] : state.settled,
              }
            : {
                ...state,
                settled: [...state.settled, state.phase],
                failed: { ...state.failed, [name]: event.error },
              };
        if (run.settled.length >= run.phases.length) return persist(run, "complete", 0);
        let phase = state.phase;
        do phase = (phase + 1) % run.phases.length;
        while (run.settled.includes(phase));
        if (run.rowsLeft <= 0) return persist(run, "row_budget", phase);
        return turn(run, phase);
      }
      case "persisting": {
        if (event.type !== "persisted" && event.type !== "persistFailed")
          throw new Error("unreachable");

        const cursor: CursorOutcome =
          event.type === "persistFailed" ? "failed" : event.written ? "written" : "superseded";
        const { outcome, nextPhase, counts, failed } = state;
        return {
          state: { name: "done", outcome, nextPhase, counts, failed, cursor },
          effects: [{ type: "report" }],
        };
      }
      default:
        throw new Error("unreachable");
    }
  },
} as import("../shared/machine.ts").MachineSpec<AuthSweepState, AuthSweepEvent, AuthSweepEffect>);

function names(phases: unknown): asserts phases is string[] {
  if (!Array.isArray(phases) || !phases.length || phases.some((p) => typeof p !== "string"))
    throw Error("phases must be non-empty names");
}

function turn(
  run: SweepRun,
  phase: number,
): import("../shared/machine.ts").TransitionResult<AuthSweepState, AuthSweepEffect> {
  const limit = Math.min(run.batchLimit, run.rowsLeft);
  const { phases, batchLimit, settled, rowsLeft, counts, failed } = run;
  return {
    state: {
      name: "deleting",
      phases,
      batchLimit,
      phase,
      limit,
      settled,
      rowsLeft,
      counts,
      failed,
    },
    effects: [{ type: "delete", phase: phases[phase], limit }],
  };
}

function persist(
  run: SweepRun,
  outcome: SweepOutcome,
  phase: number,
): import("../shared/machine.ts").TransitionResult<AuthSweepState, AuthSweepEffect> {
  const nextPhase = run.phases[phase];
  return {
    state: { name: "persisting", outcome, nextPhase, counts: run.counts, failed: run.failed },
    effects: [{ type: "persist", nextPhase }],
  };
}
// Error names only: D1 messages can quote statement text.

const errorKind = (error: unknown) => (error instanceof Error ? error.name : "unknown");

// The cursor row is fenced by generation, so a stale run cannot rewind a
// newer run's position. celld serializes one script's cron handlers, but a
// manual or overlapping invocation stays safe.

async function cursorDatabase(env: PagesEnv): Promise<BatchD1Database | null> {
  const db = env.DB as PagesD1Database | undefined;
  if (!db?.prepare || !db.batch) return null;
  const batchDb = db as BatchD1Database;
  await batchDb.batch([
    batchDb.prepare(`CREATE TABLE IF NOT EXISTS pages_auth_maintenance (
      id INTEGER PRIMARY KEY CHECK (id = 1), next_phase TEXT NOT NULL,
      generation INTEGER NOT NULL)`),
    batchDb.prepare(
      `INSERT OR IGNORE INTO pages_auth_maintenance (id, next_phase, generation) VALUES (1, '', 0)`,
    ),
  ]);
  return batchDb;
}

async function readCursor(
  db: PagesD1Database,
  phases: readonly AuthSweepPhase[],
): Promise<{ phase: number; generation: number }> {
  const row = (await db
    .prepare("SELECT next_phase, generation FROM pages_auth_maintenance WHERE id = 1")
    .first()) as { next_phase?: unknown; generation?: unknown } | null;
  // An unknown name (a renamed or removed phase) starts from the beginning.
  const index = phases.findIndex((phase) => phase.name === row?.next_phase);
  return {
    phase: Math.max(0, index),
    generation: typeof row?.generation === "number" ? row.generation : 0,
  };
}

async function writeCursor(
  db: PagesD1Database,
  nextPhase: string,
  generation: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE pages_auth_maintenance SET next_phase = ?, generation = generation + 1
      WHERE id = 1 AND generation = ?`,
    )
    .bind(nextPhase, generation)
    .run();
  return (result.meta?.changes ?? 0) === 1;
}

/**
 * Runs one bounded sweep: the interpreter for authSweepMachine. Logs counts,
 * phase names and outcome enums only, and resolves with the done state. When
 * a phase or the cursor write failed, it rejects after the log is written, so
 * the cron's retry sees the failure.
 */
export async function runAuthMaintenance(
  env: PagesEnv,
  {
    now = Date.now(),
    clock = Date.now,
    phases = AUTH_SWEEP_PHASES,
    rowBudget = AUTH_SWEEP_ROW_BUDGET,
    batchLimit = AUTH_SWEEP_BATCH_LIMIT,
    timeBudgetMs = AUTH_SWEEP_TIME_BUDGET_MS,
    log = (record) => console.log(JSON.stringify(record)),
  }: {
    now?: number;
    clock?: () => number;
    phases?: readonly AuthSweepPhase[];
    rowBudget?: number;
    batchLimit?: number;
    timeBudgetMs?: number;
    log?: (record: AuthMaintenanceLogRecord) => void;
  } = {},
): Promise<
  | AuthSweepState
  | {
      name: "done";
      outcome: "unavailable";
      counts: Record<string, number>;
      failed: Record<string, string>;
    }
> {
  const db = await cursorDatabase(env);
  if (!db) return { name: "done", outcome: "unavailable", counts: {}, failed: {} };
  const activeDb = db;
  const cursor = await readCursor(activeDb, phases);
  const byName = new Map(phases.map((phase) => [phase.name, phase]));
  const deadline = clock() + timeBudgetMs;

  let state: AuthSweepState = authSweepMachine.initial;

  let pending: AuthSweepEvent[] = [
    {
      type: "start",
      phases: phases.map((phase) => phase.name),
      phase: cursor.phase,
      rowBudget,
      batchLimit,
    },
  ];
  while (pending.length) {
    const nextEvent = pending.shift() as AuthSweepEvent;
    const result = authSweepMachine.step(state, nextEvent);
    state = result.state;
    for (const effect of result.effects) {
      const produced = await perform(effect);
      if (produced) pending.push(produced);
    }
  }
  return state;

  async function perform(effect: AuthSweepEffect): Promise<AuthSweepEvent | null> {
    switch (effect.type) {
      case "delete": {
        if (clock() >= deadline) return { type: "deadline" };
        try {
          const target = byName.get(effect.phase);
          if (!target) throw new Error(`Unknown phase ${effect.phase}`);
          const changes = await target.run(env, { now, limit: effect.limit });
          return { type: "deleted", changes };
        } catch (error) {
          return { type: "failed", error: errorKind(error) };
        }
      }
      case "persist":
        try {
          return {
            type: "persisted",
            written: await writeCursor(activeDb, effect.nextPhase, cursor.generation),
          };
        } catch {
          return { type: "persistFailed" };
        }
      case "report": {
        if (state.name !== "done") return null;
        const rows = Object.values(state.counts).reduce((total, count) => total + count, 0);
        log({
          event: "pages.auth_maintenance",
          outcome: state.outcome,
          rows,
          counts: state.counts,
          next_phase: state.nextPhase,
          cursor: state.cursor,
          failed: state.failed,
        });
        if (Object.keys(state.failed).length || state.cursor === "failed")
          throw new Error("Auth maintenance failed");
        return null;
      }
    }
  }
}
