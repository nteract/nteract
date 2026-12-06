import { ADMISSION_OUTCOMES } from "../shared/admission.ts";
import { PAGE_FAMILY } from "./document-modules.ts";
import { validPageId } from "./registration.ts";

export type AdmissionOutcomeKey = keyof typeof ADMISSION_OUTCOMES;
export type SyncRefusalLike = {
  fatal?: boolean;
  code?: string;
  close?: { reason?: string; code?: number };
};
export type SyncRefusedFields = {
  pageId?: unknown;
  kind?: unknown;
  refusal?: SyncRefusalLike | null;
  credential?: unknown;
  repeats?: number;
  now?: Date;
};
export type RoundsSummary = {
  rounds: number;
  changes: number;
  bytes: number;
  msSum: number;
  msMax: number;
  waitMsSum: number;
  buckets: number[];
};
export type RoundsState =
  | { readonly phase: "empty" }
  | { readonly phase: "collecting"; readonly summary: RoundsSummary }
  | { readonly phase: "closed" };
export type RoundsEvent =
  | { type: "round"; ms: number; waitMs: number; changes: number; bytes: number }
  | { type: "close" };
export type SyncRoundsFields = {
  pageId?: unknown;
  summary: RoundsSummary;
  credential?: unknown;
  now?: Date;
};

// Structured lines for plain Automerge sync, one JSON object each, in the
// style of `admission.denied` and `pages.usage.v1`. They carry the Page id,
// the document kind, codes and counts; never principals, tokens, actor ids,
// messages or document content.
//
//   page.sync_refused  one browser frame the host refused. The first refusal
//                      per connection and reason is logged at once; repeats
//                      are counted and logged once when the socket closes.
//   page.sync_rounds   sync-round latency for one browser connection: the
//                      time from a frame's arrival to its ack, for frames
//                      whose changes were stored. A browser sends a frame per
//                      batch of edits, so rounds are summarised, not logged:
//                      one line per 256 rounds and one when the socket closes.

const SERVICE = "nteract-pages-native";
const REASON = /^[a-z0-9_]{1,64}$/;
// The kinds a Page host serves, from its type modules.
const KINDS = new Set(PAGE_FAMILY.keys());
const CREDENTIALS = new Set(["oidc", "api-key", "oauth", "session"]);

const pageIdOf = (value: unknown): string | undefined =>
  validPageId(value) ? (value as string) : undefined;

const credentialOf = (value: unknown): string =>
  typeof value === "string" && CREDENTIALS.has(value) ? value : "none";

const finite = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;

const clean = <T extends Record<string, unknown>>(record: T): T => {
  for (const key of Object.keys(record)) if (record[key] === undefined) delete record[key];
  return record;
};

/**
 * One `page.sync_refused` record. `code`, `status` and `close` are the
 * client-safe admission outcome a fatal refusal closes the socket with.
 */
export function syncRefusedRecord({
  pageId,
  kind,
  refusal,
  credential,
  repeats = 0,
  now = new Date(),
}: SyncRefusedFields) {
  const fatal = refusal?.fatal === true;
  const closeReason = refusal?.close?.reason;

  const outcome: AdmissionOutcomeKey | undefined = fatal
    ? typeof closeReason === "string" && Object.hasOwn(ADMISSION_OUTCOMES, closeReason)
      ? (closeReason as AdmissionOutcomeKey)
      : "request_rejected"
    : undefined;
  return clean({
    service: SERVICE,
    event: "page.sync_refused",
    page_id: pageIdOf(pageId),
    doc: typeof kind === "string" && KINDS.has(kind) ? kind : "unknown",
    reason: REASON.test(refusal?.code ?? "") ? refusal?.code : "unknown",
    fatal,
    code: outcome,
    status: outcome && ADMISSION_OUTCOMES[outcome].status,
    close: outcome && (refusal?.close?.code ?? ADMISSION_OUTCOMES[outcome].close),
    credential: credentialOf(credential),
    repeats: repeats > 0 ? finite(repeats) : undefined,
    timestamp: now.toISOString(),
  });
}

/** Upper bounds (ms, inclusive) of the latency buckets; the last is open. */
export const ROUND_BUCKETS_MS = Object.freeze([10, 25, 50, 100, 250, 500, 1000, 2500, 5000]);
export const ROUNDS_PER_RECORD = 256;

// Rounds summary per connection:
//
//   empty       no rounds since the last record
//   collecting  rounds summarised, not yet logged
//   closed      the socket closed; later rounds are dropped
//
// `roundsStep` is the only transition; `emit` is a summary to log, or null.

export const ROUNDS_EMPTY: RoundsState = Object.freeze({ phase: "empty" as const });

const ROUNDS_CLOSED: RoundsState = Object.freeze({ phase: "closed" as const });

const emptySummary = (): RoundsSummary => ({
  rounds: 0,
  changes: 0,
  bytes: 0,
  msSum: 0,
  msMax: 0,
  waitMsSum: 0,
  buckets: Array(ROUND_BUCKETS_MS.length + 1).fill(0),
});

function addRound(
  summary: RoundsSummary,
  { ms, waitMs, changes, bytes }: { ms: number; waitMs: number; changes: number; bytes: number },
): RoundsSummary {
  const latency = finite(ms);
  const bucket = ROUND_BUCKETS_MS.findIndex((bound) => latency <= bound);
  const buckets = [...summary.buckets];
  buckets[bucket === -1 ? ROUND_BUCKETS_MS.length : bucket]++;
  return {
    rounds: summary.rounds + 1,
    changes: summary.changes + finite(changes),
    bytes: summary.bytes + finite(bytes),
    msSum: summary.msSum + latency,
    msMax: Math.max(summary.msMax, latency),
    waitMsSum: summary.waitMsSum + finite(waitMs),
    buckets,
  };
}

/**
 * One transition. Events: `{ type: "round", ms, waitMs, changes, bytes }` and
 * `{ type: "close" }`. Returns `{ state, emit }`.
 */
export function roundsStep(
  state: RoundsState,
  event: RoundsEvent,
  { perRecord = ROUNDS_PER_RECORD }: { perRecord?: number } = {},
): { state: RoundsState; emit: RoundsSummary | null } {
  if (state.phase === "closed") return { state, emit: null };
  if (event.type === "close")
    return {
      state: ROUNDS_CLOSED,
      emit: state.phase === "collecting" ? state.summary : null,
    };
  if (event.type === "round") {
    const summary = addRound(state.phase === "collecting" ? state.summary : emptySummary(), event);
    return summary.rounds >= perRecord
      ? { state: ROUNDS_EMPTY, emit: summary }
      : { state: { phase: "collecting", summary }, emit: null };
  }
  throw new TypeError(
    `No rounds transition for ${(event as { type?: unknown }).type} in ${state.phase}`,
  );
}

/**
 * One `page.sync_rounds` record from a summary. Bucket keys are the
 * inclusive upper bound in ms, and "+Inf".
 */
export function syncRoundsRecord({
  pageId,
  summary,
  credential,
  now = new Date(),
}: SyncRoundsFields) {
  return clean({
    service: SERVICE,
    event: "page.sync_rounds",
    page_id: pageIdOf(pageId),
    credential: credentialOf(credential),
    rounds: summary.rounds,
    changes: summary.changes,
    bytes: summary.bytes,
    latency_ms_sum: summary.msSum,
    latency_ms_max: summary.msMax,
    wait_ms_sum: summary.waitMsSum,
    latency_ms_buckets: Object.fromEntries(
      summary.buckets.map((count, i) => [String(ROUND_BUCKETS_MS[i] ?? "+Inf"), count]),
    ),
    timestamp: now.toISOString(),
  });
}

/**
 * Emit a line. Telemetry must never fail a frame.
 */
function emit<T>(level: "warn" | "info", build: () => T): T | undefined {
  try {
    const record = build();
    console[level](JSON.stringify(record));
    return record;
  } catch {
    return undefined;
  }
}

export const logSyncRefused = (fields: SyncRefusedFields) =>
  emit("warn", () => syncRefusedRecord(fields));

export const logSyncRounds = (fields: SyncRoundsFields) =>
  emit("info", () => syncRoundsRecord(fields));
