// @ts-check
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Decode a Quint Informal Trace Format (ITF) value into plain JS structures.
 *
 * - `{ "#bigint": "42" }` -> `42n`
 * - `{ "#set": [...] }` -> decoded array
 * - `{ "#map": [[k, v], ...] }` -> `Map`
 * - `{ "#tup": [...] }` -> decoded array
 * - `{ tag, value }` -> `{ tag, value: decodeItf(value) }`
 *
 * @param {unknown} value
 * @returns {unknown}
 */
export function decodeItf(value) {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(decodeItf);
  }
  const obj = /** @type {Record<string, unknown>} */ (value);
  const keys = Object.keys(obj);
  if (keys.length === 1) {
    if (keys[0] === "#bigint" && typeof obj["#bigint"] === "string") {
      return BigInt(obj["#bigint"]);
    }
    if (keys[0] === "#set" && Array.isArray(obj["#set"])) {
      return obj["#set"].map(decodeItf);
    }
    if (keys[0] === "#tup" && Array.isArray(obj["#tup"])) {
      return obj["#tup"].map(decodeItf);
    }
    if (keys[0] === "#map" && Array.isArray(obj["#map"])) {
      const map = new Map();
      for (const pair of obj["#map"]) {
        if (!Array.isArray(pair) || pair.length !== 2) {
          throw new Error(`Malformed ITF #map entry: ${JSON.stringify(pair)}`);
        }
        map.set(decodeItf(pair[0]), decodeItf(pair[1]));
      }
      return map;
    }
  }
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const key of keys) {
    out[key] = decodeItf(obj[key]);
  }
  return out;
}

/**
 * Unwrap an ITF `Option` value (`{ tag: "Some", value }` or `{ tag: "None" }`).
 *
 * @param {unknown} value
 * @param {string} label
 * @returns {unknown | undefined}
 */
export function unwrapOption(value, label) {
  if (!value || typeof value !== "object" || !("tag" in value)) {
    throw new Error(`Expected Option for ${label}, got ${JSON.stringify(value)}`);
  }
  const opt = /** @type {{ tag: string, value?: unknown }} */ (value);
  if (opt.tag === "None") {
    return undefined;
  }
  if (opt.tag === "Some") {
    return opt.value;
  }
  throw new Error(`Unexpected Option tag for ${label}: ${opt.tag}`);
}

/**
 * Require a `Some(...)` pick from `mbt::nondetPicks`.
 *
 * @param {Record<string, unknown>} picks
 * @param {string} name
 * @returns {unknown}
 */
export function requirePick(picks, name) {
  if (!(name in picks)) {
    throw new Error(`Missing mbt::nondetPicks.${name}`);
  }
  const value = unwrapOption(picks[name], `mbt::nondetPicks.${name}`);
  if (value === undefined) {
    throw new Error(`Expected mbt::nondetPicks.${name} to be Some, got None`);
  }
  return value;
}

/**
 * @typedef {{
 *   "#meta"?: Record<string, unknown>,
 *   vars: string[],
 *   states: Record<string, unknown>[],
 * }} ItfTrace
 */

/**
 * @typedef {{
 *   file: string,
 *   trace: ItfTrace,
 * }} LoadedTrace
 */

/**
 * Generate seeded MBT traces from a Quint spec into `outDir`.
 *
 * @param {{
 *   cwd: string,
 *   specPath: string,
 *   main: string,
 *   outDir: string,
 *   seed: string,
 *   maxSteps: number,
 *   maxSamples: number,
 *   nTraces: number,
 * }} opts
 * @returns {LoadedTrace[]}
 */
export function generateMbtTraces(opts) {
  mkdirSync(opts.outDir, { recursive: true });
  const outPattern = path.join(opts.outDir, "case_{seq}.itf.json");
  execFileSync(
    "quint",
    [
      "run",
      opts.specPath,
      "--main",
      opts.main,
      "--mbt",
      "--seed",
      opts.seed,
      "--max-steps",
      String(opts.maxSteps),
      "--max-samples",
      String(opts.maxSamples),
      "--n-traces",
      String(opts.nTraces),
      "--verbosity",
      "0",
      "--out-itf",
      outPattern,
    ],
    {
      cwd: opts.cwd,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return loadTraces(opts.outDir);
}

/**
 * Load all `*.itf.json` trace files from `dir` in sorted order.
 *
 * @param {string} dir
 * @returns {LoadedTrace[]}
 */
export function loadTraces(dir) {
  const names = readdirSync(dir)
    .filter((name) => name.endsWith(".itf.json"))
    .sort();
  if (names.length === 0) {
    throw new Error(`No .itf.json trace files found in ${dir}`);
  }
  return names.map((name) => {
    const file = path.join(dir, name);
    const parsed = /** @type {ItfTrace} */ (JSON.parse(readFileSync(file, "utf8")));
    if (!Array.isArray(parsed.states) || parsed.states.length === 0) {
      throw new Error(`Trace ${file} has no states`);
    }
    return { file, trace: parsed };
  });
}

/**
 * Load traces from `QUINT_TRACES_DIR` when set, otherwise generate seeded MBT
 * traces into a temporary directory and clean it up after `fn` finishes.
 *
 * @param {{
 *   cwd: string,
 *   specPath: string,
 *   main: string,
 *   seed?: string,
 *   maxSteps?: number,
 *   maxSamples?: number,
 *   nTraces?: number,
 * }} opts
 * @param {(traces: LoadedTrace[]) => Promise<void>} fn
 */
export async function withMbtTraces(opts, fn) {
  const externalTracesDir = process.env.QUINT_TRACES_DIR;
  const tempDir = externalTracesDir
    ? undefined
    : mkdtempSync(path.join(os.tmpdir(), "authsu-quint-traces-"));
  try {
    const traces = externalTracesDir
      ? loadTraces(externalTracesDir)
      : generateMbtTraces({
          cwd: opts.cwd,
          specPath: opts.specPath,
          main: opts.main,
          outDir: /** @type {string} */ (tempDir),
          seed: process.env.QUINT_SEED ?? opts.seed ?? "0x2a",
          maxSteps: Number(process.env.QUINT_MAX_STEPS ?? String(opts.maxSteps ?? 20)),
          maxSamples: Number(process.env.QUINT_MAX_SAMPLES ?? String(opts.maxSamples ?? 50)),
          nTraces: Number(process.env.QUINT_N_TRACES ?? String(opts.nTraces ?? 50)),
        });
    await fn(traces);
  } finally {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

/**
 * Extract the action name and payload/picks from a decoded ITF state.
 * Prefers an explicit `call` variant (`{ tag, value }`) when the spec records
 * one, falling back to simulator `mbt::actionTaken` + `mbt::nondetPicks`.
 *
 * @param {Record<string, unknown>} state
 * @returns {{ action: string, picks: Record<string, unknown>, call?: { tag: string, value?: unknown } }}
 */
function readTransition(state) {
  if (state.call && typeof state.call === "object" && "tag" in state.call) {
    const call = /** @type {{ tag: string, value?: unknown }} */ (state.call);
    const picks =
      call.value && typeof call.value === "object" && !Array.isArray(call.value)
        ? /** @type {Record<string, unknown>} */ (call.value)
        : {};
    return { action: call.tag, picks, call };
  }
  const action = state["mbt::actionTaken"];
  if (typeof action !== "string" || action.length === 0) {
    throw new Error("missing call and mbt::actionTaken in ITF state");
  }
  const rawPicks = state["mbt::nondetPicks"];
  const picks =
    rawPicks && typeof rawPicks === "object" && !Array.isArray(rawPicks)
      ? /** @type {Record<string, unknown>} */ (rawPicks)
      : {};
  return { action, picks };
}

/**
 * @typedef {{
 *   init: (state: Record<string, unknown>) => Promise<void>,
 *   step: (ctx: {
 *     index: number,
 *     action: string,
 *     picks: Record<string, unknown>,
 *     call?: { tag: string, value?: unknown },
 *     state: Record<string, unknown>,
 *     prevState: Record<string, unknown>,
 *   }) => Promise<void>,
 * }} TraceDriver
 */

/**
 * Replay a single ITF trace against `driver`, failing at the first mismatch
 * with the trace file, step index, action, picks, and underlying error.
 *
 * @param {LoadedTrace} loaded
 * @param {TraceDriver} driver
 */
export async function replayTrace(loaded, driver) {
  const { file, trace } = loaded;
  const decodedStates = trace.states.map((s) =>
    /** @type {Record<string, unknown>} */ (decodeItf(s)),
  );

  try {
    await driver.init(decodedStates[0]);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`[${path.basename(file)} step 0 init] ${detail}`, { cause: err });
  }

  for (let i = 1; i < decodedStates.length; i++) {
    const state = decodedStates[i];
    const prevState = decodedStates[i - 1];
    let transition;
    try {
      transition = readTransition(state);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`[${path.basename(file)} step ${i}] ${detail}`, { cause: err });
    }
    const { action, picks, call } = transition;
    try {
      await driver.step({ index: i, action, picks, call, state, prevState });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `[${path.basename(file)} step ${i} ${action} picks=${formatJson(picks)}] ${detail}`,
        { cause: err },
      );
    }
  }
}

/**
 * Count how many traces, steps, and action occurrences were loaded.
 * @param {LoadedTrace[]} traces
 * @returns {{ traceCount: number, stepCount: number, actionCounts: Record<string, number> }}
 */
export function summarizeTraces(traces) {
  /** @type {Record<string, number>} */
  const actionCounts = {};
  let stepCount = 0;
  for (const { trace } of traces) {
    for (let i = 1; i < trace.states.length; i++) {
      const state = /** @type {Record<string, unknown>} */ (decodeItf(trace.states[i]));
      const { action } = readTransition(state);
      actionCounts[action] = (actionCounts[action] ?? 0) + 1;
      stepCount += 1;
    }
  }
  return { traceCount: traces.length, stepCount, actionCounts };
}

/**
 * Format values that may contain `bigint` for error reporting.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function formatJson(value) {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}
