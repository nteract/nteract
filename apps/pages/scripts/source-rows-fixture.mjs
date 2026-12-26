// @ts-check
// A synthetic table of evaluation runs with the shape live tables are for: a
// stable key, typed columns and many nulls. scripts/source-rows-smoke.mjs and
// scripts/source-rows-demo.mjs both write it.

const MODELS = ["harbor-7b", "harbor-13b", "lantern-2", "lantern-2-mini", "quarry-xl"];
const SUITES = ["arithmetic", "long-context", "tool-use", "retrieval", "summaries"];
const STATUS = ["done", "done", "done", "running", "queued", "failed"];
const PEOPLE = ["ines", "priya", "sam", "dana"];

/** Every column with its value for run `n`. Most of the later ones are null
 * for runs that never finished, as they are in a real tracker.
 * @type {readonly [string, (n: number, done: boolean) => string | number | boolean | null][]} */
const COLUMNS = [
  ["run_id", (n) => `run-${String(n).padStart(5, "0")}`],
  ["model", (n) => MODELS[n % MODELS.length]],
  ["suite", (n) => SUITES[(n * 7) % SUITES.length]],
  ["status", (n) => STATUS[(n * 5) % STATUS.length]],
  ["score", (n, done) => (done ? Number((0.42 + ((n * 37) % 500) / 1000).toFixed(3)) : null)],
  ["samples", (n, done) => (done ? 200 + ((n * 13) % 800) : null)],
  ["owner", (n) => PEOPLE[n % PEOPLE.length]],
  ["started_on", (n) => new Date(Date.UTC(2026, 8, 1 + (n % 90))).toISOString().slice(0, 10)],
  [
    "finished_at",
    (n, done) => (done ? new Date(Date.UTC(2026, 8, 1 + (n % 90), 9, n % 60)).toISOString() : null),
  ],
  ["reviewed", (n, done) => (done ? n % 3 === 0 : null)],
  [
    "notes",
    (n) => (n % 9 === 0 ? "Reran after the tokenizer fix, compare with the last sweep" : null),
  ],
  ["checkpoint", (n) => (n % 4 === 0 ? `step-${1000 + n * 10}` : null)],
  ["temperature", (n) => (n % 5) / 10],
  ["max_tokens", (n) => 512 * (1 + (n % 4))],
  ["prompt_tokens", (n, done) => (done ? 1000 + ((n * 97) % 90000) : null)],
  ["output_tokens", (n, done) => (done ? 300 + ((n * 61) % 40000) : null)],
  ["cost_usd", (n, done) => (done ? Number((((n * 61) % 4000) / 100).toFixed(2)) : null)],
  ["latency_p50_ms", (n, done) => (done ? 180 + ((n * 11) % 900) : null)],
  ["latency_p95_ms", (n, done) => (done ? 700 + ((n * 23) % 4000) : null)],
  ["baseline_run", (n) => (n % 6 === 0 && n > 6 ? `run-${String(n - 6).padStart(5, "0")}` : null)],
  [
    "delta",
    (n, done) => (done && n % 6 === 0 ? Number((((n * 17) % 90) / 1000).toFixed(3)) : null),
  ],
  ["dataset_version", (n) => `2026-0${1 + (n % 9)}`],
  ["hardware", (n) => (n % 2 ? "h100x8" : "a100x4")],
  [
    "error",
    (n) => (STATUS[(n * 5) % STATUS.length] === "failed" ? "Out of memory at batch 41" : null),
  ],
  ["ticket", (n) => (n % 11 === 0 ? `EVAL-${n}` : null)],
];

/** @param {number} count @param {number} [columns] */
export function evalRows(count, columns = COLUMNS.length) {
  return Array.from({ length: count }, (_, index) => {
    const n = index + 1;
    const done = STATUS[(n * 5) % STATUS.length] === "done";
    return Object.fromEntries(COLUMNS.slice(0, columns).map(([name, at]) => [name, at(n, done)]));
  });
}

/** @param {Record<string, unknown>[]} rows */
export function csvOf(rows) {
  /** @param {unknown} value */
  const cell = (value) => {
    const text = value == null ? "" : String(value);
    return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  const names = Object.keys(rows[0]);
  return [names, ...rows.map((row) => names.map((name) => row[name]))]
    .map((cells) => cells.map(cell).join(","))
    .join("\n");
}

/** Runs by status, as a bar chart over the same source. */
export const STATUS_CHART = Object.freeze({
  data: { name: "runs" },
  mark: { type: "bar", tooltip: true },
  encoding: {
    y: { field: "status", type: "nominal", title: null },
    x: { aggregate: "count", type: "quantitative", title: "Runs" },
  },
});
