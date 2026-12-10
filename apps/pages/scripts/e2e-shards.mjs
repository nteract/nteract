// Deterministic duration-weighted sharding for apps/pages/scripts/e2e.mjs.
// Greedy LPT (longest processing time first) packs the heaviest suites into
// different shards so every runner finishes near the same wall-clock time.

const DEFAULT_WEIGHT = 10;
const MAX_SHARDS = 64;
const MAX_JOBS = 8;

/**
 * @param {string} raw
 * @returns {number}
 */
export function parseJobsSpec(raw) {
  const match = /^([1-9]\d*)$/.exec(String(raw ?? "").trim());
  if (!match)
    throw new Error(`Invalid --jobs value "${raw}"; expected an integer from 1 to ${MAX_JOBS}`);
  const jobs = Number(match[1]);
  if (jobs > MAX_JOBS)
    throw new Error(`Invalid --jobs value "${raw}"; expected an integer from 1 to ${MAX_JOBS}`);
  return jobs;
}

/**
 * Order suites longest-weight-first for concurrent execution so heavy suites
 * start immediately and don't leave a long single-suite tail.
 * @template {{ name: string, weight?: number }} T
 * @param {readonly T[]} suites
 * @returns {T[]}
 */
export function orderForConcurrency(suites) {
  return suites
    .map((suite, order) => ({
      suite,
      order,
      weight: typeof suite.weight === "number" && suite.weight > 0 ? suite.weight : DEFAULT_WEIGHT,
    }))
    .sort((a, b) => b.weight - a.weight || a.order - b.order)
    .map(({ suite }) => suite);
}

/**
 * @param {string} raw
 * @returns {{ index: number, total: number }}
 */
export function parseShardSpec(raw) {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(String(raw ?? "").trim());
  if (!match)
    throw new Error(`Invalid --shard value "${raw}"; expected <index>/<total> (e.g. 1/4)`);
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (total > MAX_SHARDS)
    throw new Error(`Invalid --shard value "${raw}"; total must be at most ${MAX_SHARDS}`);
  if (index > total) throw new Error(`Invalid --shard value "${raw}"; index exceeds total`);
  return { index, total };
}

/**
 * @template {{ name: string, weight?: number }} T
 * @param {readonly T[]} suites
 * @param {{ index: number, total: number }} shard
 * @returns {T[]}
 */
export function partitionSuites(suites, { index, total }) {
  if (
    !Number.isInteger(total) ||
    total < 1 ||
    total > MAX_SHARDS ||
    !Number.isInteger(index) ||
    index < 1 ||
    index > total
  ) {
    throw new Error(`Invalid shard ${index}/${total}`);
  }
  if (total === 1) return [...suites];
  const loads = Array.from({ length: total }, () => 0);
  const buckets = Array.from({ length: total }, () => /** @type {number[]} */ ([]));

  const ranked = suites
    .map((suite, order) => ({
      order,
      weight: typeof suite.weight === "number" && suite.weight > 0 ? suite.weight : DEFAULT_WEIGHT,
    }))
    .sort((a, b) => b.weight - a.weight || a.order - b.order);

  for (const item of ranked) {
    let target = 0;
    for (let i = 1; i < total; i++) {
      if (loads[i] < loads[target]) target = i;
    }
    loads[target] += item.weight;
    buckets[target].push(item.order);
  }

  return buckets[index - 1].sort((a, b) => a - b).map((order) => suites[order]);
}
