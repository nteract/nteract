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
const veilTracesRoot = path.join(quintDir, "veil_traces");
const STAMP_FILE = ".cache-key";

const seed = process.env.QUINT_SEED ?? "0x2a";
const maxSteps = Number(process.env.QUINT_MAX_STEPS ?? "40");
const maxSamples = Number(process.env.QUINT_MAX_SAMPLES ?? "500");
const nTraces = Number(process.env.QUINT_N_TRACES ?? String(maxSamples));
const baseTraces = Number(process.env.QUINT_BASE_TRACES ?? "100");
const minPerScenario = Number(process.env.QUINT_MIN_PER_SCENARIO ?? "5");

/**
 * @typedef {{
 *   name: string,
 *   match: (states: Record<string, unknown>[]) => boolean,
 * }} RareScenario
 *
 * @typedef {{
 *   name: string,
 *   relPath: string,
 *   main: string,
 *   veilTracesDir: string,
 *   defaultOutDir: string,
 *   rareScenarios: RareScenario[],
 * }} TraceSpecConfig
 */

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
 * @param {unknown} v
 * @returns {number | undefined}
 */
function asBigIntNum(v) {
  const obj = asObj(v);
  if (typeof obj?.["#bigint"] === "string") {
    return Number(obj["#bigint"]);
  }
  return typeof v === "number" ? v : undefined;
}

/**
 * Look up a key in an ITF `#map` encoding.
 * @param {unknown} mapObj
 * @param {(k: unknown) => boolean} keyPred
 * @returns {unknown}
 */
function itfMapGet(mapObj, keyPred) {
  const map = asObj(mapObj)?.["#map"];
  if (!Array.isArray(map)) return undefined;
  for (const entry of map) {
    if (Array.isArray(entry) && keyPred(entry[0])) {
      return entry[1];
    }
  }
  return undefined;
}

/** @type {RareScenario[]} */
const FIRST_RUN_SCENARIOS = [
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
 * Helper for matching `ActFinishWriteCreated(info)` states in `registration`.
 * @param {Record<string, unknown>} s
 * @returns {{ info: Record<string, unknown>, acct: Record<string, unknown> } | undefined}
 */
function regCreatedStep(s) {
  const act = asObj(s.lastAction);
  const resp = asObj(s.lastResponse);
  if (act?.tag !== "ActFinishWriteCreated" || resp?.tag !== "RespFinishCreated") {
    return undefined;
  }
  const info = asObj(act.value);
  const acct = asObj(resp.value);
  return info && acct ? { info, acct } : undefined;
}

/**
 * Helper for matching `ActFinishWriteConflict(reason)` states in `registration`.
 * @param {Record<string, unknown>} s
 * @param {string} reasonTag
 * @returns {boolean}
 */
function regConflictStep(s, reasonTag) {
  const act = asObj(s.lastAction);
  return act?.tag === "ActFinishWriteConflict" && asObj(act.value)?.tag === reasonTag;
}

/** @type {RareScenario[]} */
const REGISTRATION_SCENARIOS = [
  {
    name: "obsFirstRunRedeemed201",
    match: (states) =>
      states.some((s) => {
        const c = regCreatedStep(s);
        return (
          c !== undefined &&
          asObj(c.info.invType)?.tag === "InvFirstRun" &&
          c.info.hadFutureRevoke === false &&
          asBigIntNum(s.userCount) === 1
        );
      }),
  },
  {
    name: "obsFirstRunAfterExistingUser201",
    match: (states) =>
      states.some((s) => {
        const c = regCreatedStep(s);
        const count = asBigIntNum(s.userCount);
        return (
          c !== undefined &&
          asObj(c.info.invType)?.tag === "InvFirstRun" &&
          c.info.hadFutureRevoke === false &&
          count !== undefined &&
          count >= 2
        );
      }),
  },
  {
    name: "obsAdminPersonalDefaultOrg201",
    match: (states) =>
      states.some((s) => {
        const c = regCreatedStep(s);
        if (
          !c ||
          asObj(c.info.invType)?.tag !== "InvAdmin" ||
          c.info.isPersonalOrg !== true ||
          c.info.hadFutureRevoke !== false
        ) {
          return false;
        }
        const uid = asBigIntNum(c.acct.userId);
        const user = asObj(itfMapGet(asObj(s.db)?.users, (k) => asBigIntNum(k) === uid));
        return asObj(user?.originOrgName)?.tag === "None";
      }),
  },
  {
    name: "obsMemberPersonalCustomOrg201",
    match: (states) =>
      states.some((s) => {
        const c = regCreatedStep(s);
        if (
          !c ||
          asObj(c.info.invType)?.tag !== "InvMember" ||
          c.info.isPersonalOrg !== true ||
          c.info.hadFutureRevoke !== false
        ) {
          return false;
        }
        const uid = asBigIntNum(c.acct.userId);
        const user = asObj(itfMapGet(asObj(s.db)?.users, (k) => asBigIntNum(k) === uid));
        return asObj(user?.originOrgName)?.tag === "Some";
      }),
  },
  {
    name: "obsOrgBoundMemberJoined201",
    match: (states) =>
      states.some((s) => {
        const c = regCreatedStep(s);
        return (
          c !== undefined &&
          c.info.isPersonalOrg === false &&
          c.info.hadFutureRevoke === false &&
          asObj(c.acct.orgRole)?.tag === "OrgMember"
        );
      }),
  },
  {
    name: "obsOrgBoundAdminJoined201",
    match: (states) =>
      states.some((s) => {
        const c = regCreatedStep(s);
        return (
          c !== undefined &&
          c.info.isPersonalOrg === false &&
          c.info.hadFutureRevoke === false &&
          asObj(c.acct.orgRole)?.tag === "OrgAdmin"
        );
      }),
  },
  {
    name: "obsFutureRevokeStillRedeemed201",
    match: (states) =>
      states.some((s) => {
        const c = regCreatedStep(s);
        return c !== undefined && c.info.hadFutureRevoke === true;
      }),
  },
  {
    name: "obsFinishConflictExhausted409",
    match: (states) => states.some((s) => regConflictStep(s, "ConflictExhausted")),
  },
  {
    name: "obsFinishConflictRevoked409",
    match: (states) => states.some((s) => regConflictStep(s, "ConflictRevoked")),
  },
  {
    name: "obsFinishConflictExpired409",
    match: (states) => states.some((s) => regConflictStep(s, "ConflictExpired")),
  },
  {
    name: "obsFinishConflictSwept409",
    match: (states) => states.some((s) => regConflictStep(s, "ConflictSwept")),
  },
  {
    name: "obsFinishConflictKeyCollision409",
    match: (states) => states.some((s) => regConflictStep(s, "ConflictDuplicateKey")),
  },
  {
    name: "obsFinishReadDenied403",
    match: (states) => states.some((s) => asObj(s.lastAction)?.tag === "ActFinishReadDenied"),
  },
  {
    name: "obsFinishExpiredChallenge400",
    match: (states) =>
      states.some((s) => asObj(s.lastAction)?.tag === "ActFinishExpiredChallenge"),
  },
  {
    name: "obsFailWriteUnavailable503",
    match: (states) => states.some((s) => asObj(s.lastAction)?.tag === "ActFailWrite"),
  },
];

/** @type {Record<string, TraceSpecConfig>} */
const SPECS = {
  first_run: {
    name: "first_run",
    relPath: "quint/first_run.qnt",
    main: "first_run",
    veilTracesDir: path.join(veilTracesRoot, "first_run"),
    defaultOutDir: path.join(appDir, "target/quint-traces/first_run"),
    rareScenarios: FIRST_RUN_SCENARIOS,
  },
  registration: {
    name: "registration",
    relPath: "quint/registration.qnt",
    main: "registration",
    veilTracesDir: path.join(veilTracesRoot, "registration"),
    defaultOutDir: path.join(appDir, "target/quint-traces/registration"),
    rareScenarios: REGISTRATION_SCENARIOS,
  },
};

/**
 * @param {string[]} argv
 * @returns {{ specFilter: string | null }}
 */
function parseArgs(argv) {
  /** @type {string[]} */
  const positional = [];
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: node scripts/quint-traces.mjs [spec]",
          "",
          `Specs: ${Object.keys(SPECS).join(", ")}`,
          "",
          "Environment:",
          "  QUINT_TRACES_OUT        Output directory (single spec; defaults to first_run if no spec given)",
          "  QUINT_SEED              RNG seed (default: 0x2a)",
          "  QUINT_MAX_STEPS         Max steps per simulated trace (default: 40)",
          "  QUINT_MAX_SAMPLES       Max simulation samples (default: 500)",
          "  QUINT_N_TRACES          Traces exported from simulation (default: QUINT_MAX_SAMPLES)",
          "  QUINT_BASE_TRACES       Baseline simulated traces always kept (default: 100)",
          "  QUINT_MIN_PER_SCENARIO  Minimum traces per rare scenario (default: 5)",
        ].join("\n"),
      );
      process.exit(0);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length > 1) {
    throw new Error(`Expected at most one spec filter, got: ${positional.join(", ")}`);
  }
  const specFilter = positional[0] ?? null;
  if (specFilter !== null && !(specFilter in SPECS)) {
    throw new Error(
      `Unknown spec '${specFilter}'. Expected one of: ${Object.keys(SPECS).join(", ")}`,
    );
  }
  return { specFilter };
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
 * @param {string} dir
 * @returns {string[]}
 */
function listItfFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".itf.json"))
    .sort();
}

/**
 * Compute a content hash covering everything that affects generated trace bytes.
 * @param {TraceSpecConfig} spec
 * @param {string} quintVersion
 * @returns {string}
 */
function computeCacheKey(spec, quintVersion) {
  const hash = createHash("sha256");
  hash.update(`quint:${quintVersion}\n`);
  hash.update(`spec:${spec.relPath}\n`);
  hash.update(`main:${spec.main}\n`);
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
  const metadataPath = path.join(spec.veilTracesDir, "metadata.json");
  if (existsSync(metadataPath)) {
    hash.update(`\nveil_traces:metadata.json\n`);
    hash.update(readFileSync(metadataPath));
  } else {
    hash.update(`\nveil_traces:metadata.json:missing\n`);
  }
  for (const file of listItfFiles(spec.veilTracesDir)) {
    hash.update(`\nveil_traces:${file}\n`);
    hash.update(readFileSync(path.join(spec.veilTracesDir, file)));
  }
  return hash.digest("hex");
}

/**
 * @param {TraceSpecConfig} spec
 * @param {string} outDir
 * @param {string} quintVersion
 */
function generateTracesForSpec(spec, outDir, quintVersion) {
  const unsafeOutDirs = new Set([
    path.parse(outDir).root,
    appDir,
    quintDir,
    veilTracesRoot,
    ...Object.values(SPECS).map((s) => s.veilTracesDir),
  ]);
  if (unsafeOutDirs.has(outDir)) {
    throw new Error(`Refusing unsafe QUINT_TRACES_OUT directory: ${outDir}`);
  }

  const t0 = Date.now();
  const cacheKey = computeCacheKey(spec, quintVersion);
  const stampPath = path.join(outDir, STAMP_FILE);

  if (existsSync(stampPath) && readFileSync(stampPath, "utf8").trim() === cacheKey) {
    const cached = listItfFiles(outDir);
    if (cached.length > 0) {
      console.log(
        `quint-traces[${spec.name}]: cache hit (${cached.length} traces, seed=${seed}, key=${cacheKey.slice(0, 12)}, ${Date.now() - t0}ms)`,
      );
      return;
    }
  }

  const tempDir = mkdtempSync(path.join(os.tmpdir(), `authsu-quint-gen-${spec.name}-`));
  try {
    /** @type {Set<string>} */
    const selected = new Set();
    /** @type {Map<string, number>} */
    const scenarioCounts = new Map(spec.rareScenarios.map((s) => [s.name, 0]));

    // 0. Validate committed Veil witness metadata and hashes before copying.
    execFileSync(
      process.execPath,
      [path.join(appDir, "scripts", "quint-veil.mjs"), "--check", spec.main],
      {
        cwd: appDir,
        stdio: "inherit",
      },
    );

    // 1. Copy committed Veil witness traces as veil_<obs>.itf.json and count
    //    every matching rare scenario (zero Lean/Veil invocation).
    const committedVeilFiles = listItfFiles(spec.veilTracesDir);
    if (committedVeilFiles.length === 0) {
      throw new Error(
        `quint-traces[${spec.name}]: no committed Veil witness traces found in ${path.relative(appDir, spec.veilTracesDir)}. Run \`pnpm run quint:veil\` first.`,
      );
    }
    let veilCount = 0;
    for (const srcName of committedVeilFiles) {
      const destName = `veil_${srcName}`;
      const srcPath = path.join(spec.veilTracesDir, srcName);
      const destPath = path.join(tempDir, destName);
      copyFileSync(srcPath, destPath);
      const parsed = /** @type {{ states: Record<string, unknown>[] }} */ (
        JSON.parse(readFileSync(destPath, "utf8"))
      );
      const states = Array.isArray(parsed.states) ? parsed.states : [];
      selected.add(destName);
      veilCount += 1;
      for (const s of spec.rareScenarios) {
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
        spec.relPath,
        "--main",
        spec.main,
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
      throw new Error(`quint run (${spec.name}) generated no .itf.json trace files`);
    }

    let sampledCount = 0;
    for (let i = 0; i < generated.length; i++) {
      const name = generated[i];
      const parsed = /** @type {{ states: Record<string, unknown>[] }} */ (
        JSON.parse(readFileSync(path.join(tempDir, name), "utf8"))
      );
      const states = Array.isArray(parsed.states) ? parsed.states : [];

      const matching = spec.rareScenarios.filter((scenario) => scenario.match(states));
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
        `quint-traces[${spec.name}]: scenario(s) had 0 hits across ${ordered.length} traces (seed=${seed}): ${missingScenarios.join(", ")}`,
      );
    }

    // Wipe before copying so stale traces from earlier runs cannot linger.
    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(outDir, { recursive: true });
    for (const name of ordered) {
      copyFileSync(path.join(tempDir, name), path.join(outDir, name));
    }
    console.log(
      `quint-traces[${spec.name}]: generated ${ordered.length} traces (${veilCount} veil + ${sampledCount}/${generated.length} sampled, seed=${seed}, key=${cacheKey.slice(0, 12)}, ${Date.now() - t0}ms)`,
    );
    console.log(`quint-traces[${spec.name}]: scenarios: ${summary}`);
    writeFileSync(stampPath, `${cacheKey}\n`, "utf8");
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

const { specFilter } = parseArgs(process.argv.slice(2));
const rawOutDir = process.env.QUINT_TRACES_OUT;
if (rawOutDir !== undefined && rawOutDir.trim() === "") {
  throw new Error("QUINT_TRACES_OUT must not be empty");
}

const quintVersion = readQuintVersion();

if (specFilter !== null) {
  const spec = SPECS[specFilter];
  const outDir = path.resolve(rawOutDir ?? spec.defaultOutDir);
  generateTracesForSpec(spec, outDir, quintVersion);
} else if (rawOutDir !== undefined) {
  // Backward compatibility: callers that set QUINT_TRACES_OUT without a spec arg target first_run.
  const spec = SPECS.first_run;
  generateTracesForSpec(spec, path.resolve(rawOutDir), quintVersion);
} else {
  for (const spec of Object.values(SPECS)) {
    generateTracesForSpec(spec, spec.defaultOutDir, quintVersion);
  }
}
