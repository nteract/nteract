// @ts-check
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const appDir = path.resolve(path.dirname(scriptPath), "..");
const quintDir = path.join(appDir, "quint");

const SPEC_REL = "quint/first_run.qnt";
const MAIN_MODULE = "first_run";
const VEIL_TRACES_DIR = path.join(quintDir, "veil_traces", "first_run");
const STAMP_FILE = ".cache-key";

const seed = process.env.QUINT_SEED ?? "0x2a";
const maxSteps = Number(process.env.QUINT_MAX_STEPS ?? "40");
const maxSamples = Number(process.env.QUINT_MAX_SAMPLES ?? "500");
const nTraces = Number(process.env.QUINT_N_TRACES ?? String(maxSamples));
const baseTraces = Number(process.env.QUINT_BASE_TRACES ?? "100");
const minPerScenario = Number(process.env.QUINT_MIN_PER_SCENARIO ?? "5");

const rawOutDir = process.env.QUINT_TRACES_OUT;
if (rawOutDir !== undefined && rawOutDir.trim() === "") {
  throw new Error("QUINT_TRACES_OUT must not be empty");
}
const outDir = path.resolve(rawOutDir ?? path.join(appDir, "target/quint-traces/first_run"));
const unsafeOutDirs = new Set([path.parse(outDir).root, appDir, quintDir, VEIL_TRACES_DIR]);
if (unsafeOutDirs.has(outDir)) {
  throw new Error(`Refusing unsafe QUINT_TRACES_OUT directory: ${outDir}`);
}
/**
 * Each entry names an `observation` in `quint/first_run.qnt` (loaded from the
 * committed Veil witnesses in `quint/veil_traces/first_run/` to guarantee >= 1
 * trace) and a predicate used to round out up to `minPerScenario` diverse
 * traces from the seeded `quint run --mbt` pool.
 * @type {{ name: string, match: (states: Record<string, unknown>[]) => boolean }[]}
 */
const RARE_SCENARIOS = [
  {
    name: "obsAlreadyPending200",
    match: (states) => states.some((s) => asObj(s.lastResponse)?.tag === "RespOk"),
  },
  {
    name: "obsSkippedToReRead",
    match: (states) =>
      states.some(
        (s) =>
          s["mbt::actionTaken"] === "finishFirstRunPromote" &&
          asObj(s.lastResponse)?.tag === "RespNone",
      ),
  },
  {
    name: "obsSkippedEmpty503",
    match: (states) =>
      states.some((s) => {
        if (s["mbt::actionTaken"] !== "finishFirstRunReRead") return false;
        const resp = asObj(s.lastResponse);
        const val = asObj(resp?.value);
        return resp?.tag === "RespStoreError" && asObj(val?.code)?.tag === "ErrCheckFailed";
      }),
  },
  {
    name: "obsSkippedOk200",
    match: (states) =>
      states.some(
        (s) =>
          s["mbt::actionTaken"] === "finishFirstRunReRead" &&
          asObj(s.lastResponse)?.tag === "RespOk",
      ),
  },
  {
    name: "obsSkippedAccepted409",
    match: (states) =>
      states.some((s) => {
        if (s["mbt::actionTaken"] !== "finishFirstRunReRead") return false;
        const resp = asObj(s.lastResponse);
        const val = asObj(resp?.value);
        return resp?.tag === "RespConflict" && val?.tag === "ConflictAccepted";
      }),
  },
  {
    name: "obsSkippedBlocked409",
    match: (states) =>
      states.some((s) => {
        if (s["mbt::actionTaken"] !== "finishFirstRunReRead") return false;
        const resp = asObj(s.lastResponse);
        const val = asObj(resp?.value);
        return resp?.tag === "RespConflict" && val?.tag === "ConflictBlocked";
      }),
  },
  {
    name: "obsConcurrentPromoteWaiters",
    match: (states) =>
      states.some((s) => {
        const reqs = asObj(s.requests);
        const map = Array.isArray(reqs?.["#map"]) ? reqs["#map"] : [];
        let waiting = 0;
        for (const entry of map) {
          if (Array.isArray(entry) && asObj(entry[1])?.tag === "PhaseAwaitPromote") {
            waiting += 1;
          }
        }
        return waiting >= 2;
      }),
  },
  {
    name: "obsBothInvitationsExist",
    match: (states) =>
      states.some((s) => {
        const db = asObj(s.db);
        return (
          db?.hasUsers === false &&
          db?.hasFirstRunInvitation === true &&
          db?.hasOtherInvitation === true
        );
      }),
  },
  {
    name: "obsReadBothInvites",
    match: (states) =>
      states.some((s) => {
        if (s["mbt::actionTaken"] !== "finishFirstRunRead") return false;
        const db = asObj(s.db);
        return (
          db?.hasUsers === false &&
          db?.hasFirstRunInvitation === true &&
          db?.hasOtherInvitation === true
        );
      }),
  },
];

/**
 * @param {unknown} v
 * @returns {Record<string, unknown> | undefined}
 */
function asObj(v) {
  return v && typeof v === "object" && !Array.isArray(v)
    ? /** @type {Record<string, unknown>} */ (v)
    : undefined;
}

/**
 * Recursively collect all `.qnt` files under `dir`, sorted deterministically.
 * @param {string} dir
 * @returns {string[]}
 */
function findQuintFiles(dir) {
  /** @type {string[]} */
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...findQuintFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".qnt")) {
      out.push(full);
    }
  }
  return out.sort();
}

/**
 * @returns {string}
 */
function readQuintVersion() {
  return execFileSync("quint", ["--version"], { encoding: "utf8" }).trim();
}

/**
 * Compute a content hash covering everything that affects generated trace bytes.
 * @param {string} quintVersion
 * @returns {string}
 */
function computeCacheKey(quintVersion) {
  const hash = createHash("sha256");
  hash.update(`quint:${quintVersion}\n`);
  hash.update(`spec:${SPEC_REL}\n`);
  hash.update(`main:${MAIN_MODULE}\n`);
  hash.update(`seed:${seed}\n`);
  hash.update(`maxSteps:${maxSteps}\n`);
  hash.update(`maxSamples:${maxSamples}\n`);
  hash.update(`nTraces:${nTraces}\n`);
  hash.update(`baseTraces:${baseTraces}\n`);
  hash.update(`minPerScenario:${minPerScenario}\n`);
  hash.update(`script:\n`);
  hash.update(readFileSync(scriptPath));
  const veilScriptPath = path.join(appDir, "scripts", "quint-veil.mjs");
  hash.update(`\nquint-veil:\n`);
  hash.update(readFileSync(veilScriptPath));
  for (const file of findQuintFiles(quintDir)) {
    const rel = path.relative(appDir, file);
    hash.update(`\nfile:${rel}\n`);
    hash.update(readFileSync(file));
  }
  const metadataPath = path.join(VEIL_TRACES_DIR, "metadata.json");
  if (existsSync(metadataPath)) {
    hash.update(`\nveil_traces:metadata.json\n`);
    hash.update(readFileSync(metadataPath));
  } else {
    hash.update(`\nveil_traces:metadata.json:missing\n`);
  }
  for (const file of listItfFiles(VEIL_TRACES_DIR)) {
    hash.update(`\nveil_traces:${file}\n`);
    hash.update(readFileSync(path.join(VEIL_TRACES_DIR, file)));
  }
  return hash.digest("hex");
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function listItfFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".itf.json"))
    .sort();
}

const t0 = Date.now();
const quintVersion = readQuintVersion();
const cacheKey = computeCacheKey(quintVersion);
const stampPath = path.join(outDir, STAMP_FILE);

if (existsSync(stampPath) && readFileSync(stampPath, "utf8").trim() === cacheKey) {
  const cached = listItfFiles(outDir);
  if (cached.length > 0) {
    console.log(
      `quint-traces: cache hit (${cached.length} traces, seed=${seed}, key=${cacheKey.slice(0, 12)}, ${Date.now() - t0}ms)`,
    );
    process.exit(0);
  }
}

const tempDir = mkdtempSync(path.join(os.tmpdir(), "authsu-quint-gen-"));
try {
  /** @type {Set<string>} */
  const selected = new Set();
  /** @type {Map<string, number>} */
  const scenarioCounts = new Map(RARE_SCENARIOS.map((s) => [s.name, 0]));

  // 0. Validate committed Veil witness metadata and hashes before copying.
  execFileSync(
    process.execPath,
    [path.join(appDir, "scripts", "quint-veil.mjs"), "--check", MAIN_MODULE],
    {
      cwd: appDir,
      stdio: "inherit",
    },
  );

  // 1. Copy committed Veil witness traces as veil_<obs>.itf.json and count
  //    every matching rare scenario (zero Lean/Veil invocation).
  const committedVeilFiles = listItfFiles(VEIL_TRACES_DIR);
  if (committedVeilFiles.length === 0) {
    throw new Error(
      `quint-traces: no committed Veil witness traces found in ${path.relative(appDir, VEIL_TRACES_DIR)}. Run \`pnpm run quint:veil\` first.`,
    );
  }
  let veilCount = 0;
  for (const srcName of committedVeilFiles) {
    const destName = `veil_${srcName}`;
    const srcPath = path.join(VEIL_TRACES_DIR, srcName);
    const destPath = path.join(tempDir, destName);
    copyFileSync(srcPath, destPath);
    const parsed = /** @type {{ states: Record<string, unknown>[] }} */ (
      JSON.parse(readFileSync(destPath, "utf8"))
    );
    const states = Array.isArray(parsed.states) ? parsed.states : [];
    selected.add(destName);
    veilCount += 1;
    for (const s of RARE_SCENARIOS) {
      if (s.match(states)) {
        scenarioCounts.set(s.name, (scenarioCounts.get(s.name) ?? 0) + 1);
      }
    }
  }

  // 2. Generate seeded random MBT traces and round out baseTraces + rare
  //    scenarios up to minPerScenario for broad interleaving diversity.
  execFileSync(
    "quint",
    [
      "run",
      SPEC_REL,
      "--main",
      MAIN_MODULE,
      "--mbt",
      "--seed",
      seed,
      "--max-steps",
      String(maxSteps),
      "--max-samples",
      String(maxSamples),
      "--n-traces",
      String(nTraces),
      "--verbosity",
      "0",
      "--out-itf",
      path.join(tempDir, "case_{seq}.itf.json"),
    ],
    {
      cwd: appDir,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  const generated = listItfFiles(tempDir).filter((name) => name.startsWith("case_"));
  if (generated.length === 0) {
    throw new Error("quint run generated no .itf.json trace files");
  }

  let sampledCount = 0;
  for (let i = 0; i < generated.length; i++) {
    const name = generated[i];
    const parsed = /** @type {{ states: Record<string, unknown>[] }} */ (
      JSON.parse(readFileSync(path.join(tempDir, name), "utf8"))
    );
    const states = Array.isArray(parsed.states) ? parsed.states : [];

    const matching = RARE_SCENARIOS.filter((scenario) => scenario.match(states));
    const needed =
      i < baseTraces ||
      matching.some((scenario) => (scenarioCounts.get(scenario.name) ?? 0) < minPerScenario);
    if (needed) {
      selected.add(name);
      sampledCount += 1;
      for (const scenario of matching) {
        scenarioCounts.set(scenario.name, (scenarioCounts.get(scenario.name) ?? 0) + 1);
      }
    }
  }

  const ordered = [...selected].sort();
  const summary = [...scenarioCounts.entries()]
    .map(([name, count]) => `${name}=${count}`)
    .join(", ");
  const missingScenarios = [...scenarioCounts.entries()]
    .filter(([, count]) => count === 0)
    .map(([name]) => name);
  // Validate before wiping outDir so a bad run cannot destroy a previously cached set.
  if (missingScenarios.length > 0) {
    throw new Error(
      `quint-traces: scenario(s) had 0 hits across ${ordered.length} traces (seed=${seed}): ${missingScenarios.join(", ")}`,
    );
  }

  // Wipe before copying so stale traces from earlier runs cannot linger.
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  for (const name of ordered) {
    copyFileSync(path.join(tempDir, name), path.join(outDir, name));
  }
  console.log(
    `quint-traces: generated ${ordered.length} traces (${veilCount} veil + ${sampledCount}/${generated.length} sampled, seed=${seed}, key=${cacheKey.slice(0, 12)}, ${Date.now() - t0}ms)`,
  );
  console.log(`quint-traces: scenarios: ${summary}`);
  writeFileSync(stampPath, `${cacheKey}\n`, "utf8");
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
