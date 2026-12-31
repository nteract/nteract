// @ts-check
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const quintDir = path.join(appDir, "quint");
const veilTracesRoot = path.join(quintDir, "veil_traces");

/**
 * @typedef {{
 *   itf_sha256: string,
 *   spec_sha256: string,
 *   generated_at: string,
 * }} TraceMetadata
 *
 * @typedef {{
 *   spec: string,
 *   main: string,
 *   quint_version: string,
 *   veil_version: string | null,
 *   generated_at: string,
 *   verify: {
 *     passed: boolean,
 *     spec_sha256: string,
 *   },
 *   traces: Record<string, TraceMetadata>,
 * }} SpecMetadata
 */

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let check = false;
  let force = false;
  /** @type {string | null} */
  let observation = null;
  /** @type {string[]} */
  const specs = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--observation") {
      const next = argv[++i];
      if (!next) {
        throw new Error("--observation requires an observation name");
      }
      observation = next;
    } else if (arg.startsWith("--observation=")) {
      const value = arg.slice("--observation=".length);
      if (!value) {
        throw new Error("--observation requires an observation name");
      }
      observation = value;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: node scripts/quint-veil.mjs [options] [spec]",
          "",
          "Options:",
          "  --check                 Validate committed veil_traces/ without invoking Veil",
          "  --force                 Regenerate verify and all observation traces",
          "  --observation <name>    Regenerate only the named observation trace",
        ].join("\n"),
      );
      process.exit(0);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      specs.push(arg);
    }
  }

  if (check && (force || observation !== null)) {
    throw new Error("--check cannot be combined with --force or --observation");
  }
  if (specs.length > 1) {
    throw new Error(`Expected at most one spec filter, got: ${specs.join(", ")}`);
  }

  return { check, force, observation, specFilter: specs[0] ?? null };
}

/**
 * Recursively collect all non-`*_test.qnt` `.qnt` files under `dir`, sorted.
 * @param {string} dir
 * @returns {string[]}
 */
function findSpecFiles(dir) {
  /** @type {string[]} */
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...findSpecFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".qnt") && !entry.name.endsWith("_test.qnt")) {
      files.push(full);
    }
  }
  return files.sort();
}

/**
 * Strip `//` line comments and `/* ... *\/` block comments while preserving newlines.
 * @param {string} src
 * @returns {string}
 */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/\/\/[^\n]*/g, "");
}

/**
 * Extract the last top-level `module <name> {` declaration (matching scripts/quint.mjs).
 * @param {string} filePath
 * @param {string} src
 * @returns {string}
 */
function extractMainModule(filePath, src) {
  /** @type {string[]} */
  const modules = [];
  for (const match of src.matchAll(/^module\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/gm)) {
    modules.push(match[1]);
  }
  if (modules.length === 0) {
    throw new Error(`No top-level Quint module found in ${toPosix(path.relative(appDir, filePath))}`);
  }
  return modules[modules.length - 1];
}

/**
 * Extract all `observation <name> =` declarations; fail on duplicates.
 * @param {string} filePath
 * @param {string} src
 * @returns {string[]}
 */
function extractObservations(filePath, src) {
  const cleaned = stripComments(src);
  /** @type {string[]} */
  const observations = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const match of cleaned.matchAll(/^\s*observation\s+([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)) {
    const name = match[1];
    if (seen.has(name)) {
      throw new Error(
        `Duplicate observation '${name}' in ${toPosix(path.relative(appDir, filePath))}`,
      );
    }
    seen.add(name);
    observations.push(name);
  }
  return observations;
}

/**
 * @param {string} p
 * @returns {string}
 */
function toPosix(p) {
  return p.split(path.sep).join("/");
}

/**
 * Recursively collect the spec file and all locally imported `.qnt` files,
 * returning SHA-256 over `{ relPath, bytes }` in sorted `relPath` order.
 * @param {string} entryFile
 * @returns {string}
 */
function computeSpecSha256(entryFile) {
  /** @type {Map<string, Buffer>} */
  const collected = new Map();
  /** @type {Set<string>} */
  const visited = new Set();

  /**
   * @param {string} absFile
   */
  function visit(absFile) {
    const resolved = path.resolve(absFile);
    if (visited.has(resolved)) return;
    visited.add(resolved);

    if (!existsSync(resolved)) {
      throw new Error(`Missing Quint file: ${toPosix(path.relative(appDir, resolved))}`);
    }
    const bytes = readFileSync(resolved);
    const relPath = toPosix(path.relative(appDir, resolved));
    collected.set(relPath, bytes);

    const cleaned = stripComments(bytes.toString("utf8"));
    for (const match of cleaned.matchAll(/^\s*import\s+[^\n]*?\bfrom\s+"([^"]+)"/gm)) {
      const target = match[1];
      if (!target.startsWith("./") && !target.startsWith("../")) {
        continue;
      }
      const withExt = target.endsWith(".qnt") ? target : `${target}.qnt`;
      const importedAbs = path.resolve(path.dirname(resolved), withExt);
      if (!existsSync(importedAbs)) {
        throw new Error(
          `Missing local import '${target}' referenced from ${relPath} (expected ${toPosix(path.relative(appDir, importedAbs))})`,
        );
      }
      visit(importedAbs);
    }
  }

  visit(entryFile);

  const hash = createHash("sha256");
  const sortedPaths = [...collected.keys()].sort();
  for (const relPath of sortedPaths) {
    const bytes = /** @type {Buffer} */ (collected.get(relPath));
    hash.update(relPath);
    hash.update("\0");
    hash.update(String(bytes.byteLength));
    hash.update("\0");
    hash.update(bytes);
    hash.update("\n");
  }
  return hash.digest("hex");
}

/**
 * @returns {string}
 */
function readQuintVersion() {
  return execFileSync("quint", ["--version"], { encoding: "utf8" }).trim();
}

/**
 * Read Veil build identifier from `~/.quint/veil/workspace-*\/`.
 * Prefers `.quint-built`; falls back to `lake-manifest.json` `veil` package rev;
 * returns `null` when unavailable.
 * @returns {string | null}
 */
function readVeilVersion() {
  const veilRoot = path.join(os.homedir(), ".quint", "veil");
  if (!existsSync(veilRoot)) return null;

  /** @type {{ name: string, full: string, mtimeMs: number }[]} */
  const workspaces = [];
  for (const entry of readdirSync(veilRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("workspace-")) continue;
    const full = path.join(veilRoot, entry.name);
    workspaces.push({ name: entry.name, full, mtimeMs: statSync(full).mtimeMs });
  }
  if (workspaces.length === 0) return null;

  // Prefer the most recently modified workspace, breaking ties deterministically by name.
  workspaces.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));

  for (const ws of workspaces) {
    const builtPath = path.join(ws.full, ".quint-built");
    if (existsSync(builtPath)) {
      const val = readFileSync(builtPath, "utf8").trim();
      if (val.length > 0) return val;
    }
    const manifestPath = path.join(ws.full, "lake-manifest.json");
    if (existsSync(manifestPath)) {
      try {
        const manifest = /** @type {{ packages?: { name?: string, rev?: string }[] }} */ (
          JSON.parse(readFileSync(manifestPath, "utf8"))
        );
        const veilPkg = manifest.packages?.find((p) => p.name === "veil");
        if (veilPkg?.rev && veilPkg.rev.trim().length > 0) {
          return veilPkg.rev.trim();
        }
      } catch {
        // Ignore malformed manifest and fall through.
      }
    }
  }
  return null;
}

/**
 * Normalize an ITF JSON string by stripping volatile `#meta.timestamp` and
 * `#meta.description` fields. Leaves all other fields intact.
 * @param {string} rawText
 * @returns {string}
 */
function normalizeItfText(rawText) {
  const parsed = JSON.parse(rawText);
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const meta = /** @type {Record<string, unknown>} */ (parsed)["#meta"];
    if (meta && typeof meta === "object" && !Array.isArray(meta)) {
      const metaObj = /** @type {Record<string, unknown>} */ (meta);
      delete metaObj.timestamp;
      delete metaObj.description;
    }
  }
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

/**
 * @param {string} text
 * @returns {string}
 */
function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Atomically write text to `destPath` using a temp file in the same directory.
 * @param {string} destPath
 * @param {string} contents
 */
function writeFileAtomic(destPath, contents) {
  mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = path.join(
    path.dirname(destPath),
    `.${path.basename(destPath)}.${process.pid}.${Date.now()}.tmp`,
  );
  writeFileSync(tmpPath, contents, "utf8");
  renameSync(tmpPath, destPath);
}

/**
 * Return `true` if `recorded` and `current` Veil versions both exist and differ.
 * @param {string | null} current
 * @param {string | null} recorded
 * @returns {boolean}
 */
function isVeilVersionMismatch(current, recorded) {
  return current !== null && recorded !== null && current !== recorded;
}

/**
 * Validate and narrow a parsed `metadata.json` object.
 * @param {unknown} raw
 * @returns {SpecMetadata | null}
 */
function parseMetadataObject(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = /** @type {Record<string, unknown>} */ (raw);
  if (typeof obj.spec !== "string") return null;
  if (typeof obj.main !== "string") return null;
  if (typeof obj.quint_version !== "string") return null;
  if (obj.veil_version !== null && typeof obj.veil_version !== "string") return null;
  if (typeof obj.generated_at !== "string") return null;

  const verify = obj.verify;
  if (!verify || typeof verify !== "object" || Array.isArray(verify)) return null;
  const verifyObj = /** @type {Record<string, unknown>} */ (verify);
  if (typeof verifyObj.passed !== "boolean") return null;
  if (typeof verifyObj.spec_sha256 !== "string") return null;

  const traces = obj.traces;
  if (!traces || typeof traces !== "object" || Array.isArray(traces)) return null;
  /** @type {Record<string, TraceMetadata>} */
  const validatedTraces = {};
  for (const [key, val] of Object.entries(/** @type {Record<string, unknown>} */ (traces))) {
    if (!val || typeof val !== "object" || Array.isArray(val)) return null;
    const entry = /** @type {Record<string, unknown>} */ (val);
    if (typeof entry.itf_sha256 !== "string") return null;
    if (typeof entry.spec_sha256 !== "string") return null;
    if (typeof entry.generated_at !== "string") return null;
    validatedTraces[key] = {
      itf_sha256: entry.itf_sha256,
      spec_sha256: entry.spec_sha256,
      generated_at: entry.generated_at,
    };
  }

  return {
    spec: obj.spec,
    main: obj.main,
    quint_version: obj.quint_version,
    veil_version: obj.veil_version,
    generated_at: obj.generated_at,
    verify: {
      passed: verifyObj.passed,
      spec_sha256: verifyObj.spec_sha256,
    },
    traces: validatedTraces,
  };
}

/**
 * @param {string} metadataPath
 * @returns {{ exists: boolean, data: SpecMetadata | null, error: string | null }}
 */
function readMetadata(metadataPath) {
  if (!existsSync(metadataPath)) {
    return { exists: false, data: null, error: "metadata.json is missing" };
  }
  try {
    const raw = JSON.parse(readFileSync(metadataPath, "utf8"));
    const data = parseMetadataObject(raw);
    if (!data) {
      return { exists: true, data: null, error: "metadata.json is malformed or missing required fields" };
    }
    return { exists: true, data, error: null };
  } catch (err) {
    return {
      exists: true,
      data: null,
      error: `metadata.json could not be parsed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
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
 * Serialize `SpecMetadata` with sorted keys inside `traces`.
 * @param {SpecMetadata} meta
 * @returns {string}
 */
function serializeMetadata(meta) {
  /** @type {Record<string, TraceMetadata>} */
  const sortedTraces = {};
  for (const key of Object.keys(meta.traces).sort()) {
    sortedTraces[key] = meta.traces[key];
  }
  /** @type {SpecMetadata} */
  const ordered = {
    spec: meta.spec,
    main: meta.main,
    quint_version: meta.quint_version,
    veil_version: meta.veil_version,
    generated_at: meta.generated_at,
    verify: {
      passed: meta.verify.passed,
      spec_sha256: meta.verify.spec_sha256,
    },
    traces: sortedTraces,
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

/**
 * @typedef {{
 *   specName: string,
 *   absPath: string,
 *   relPath: string,
 *   main: string,
 *   observations: string[],
 *   specSha256: string,
 *   outDir: string,
 *   metadataPath: string,
 * }} SpecInfo
 */

/**
 * Validate a spec's committed `veil_traces/<spec_name>/` artifacts without invoking Veil.
 * @param {SpecInfo} spec
 * @param {string} quintVersion
 * @param {string | null} veilVersion
 * @returns {string[]}
 */
function checkSpec(spec, quintVersion, veilVersion) {
  /** @type {string[]} */
  const errors = [];
  const prefix = `quint/veil_traces/${spec.specName}`;

  const { data: meta, error } = readMetadata(spec.metadataPath);
  if (!meta) {
    errors.push(`${prefix}/metadata.json: ${error}`);
    return errors;
  }

  if (meta.spec !== spec.relPath) {
    errors.push(`${prefix}/metadata.json: spec mismatch (recorded '${meta.spec}', expected '${spec.relPath}')`);
  }
  if (meta.main !== spec.main) {
    errors.push(`${prefix}/metadata.json: main mismatch (recorded '${meta.main}', expected '${spec.main}')`);
  }
  if (meta.quint_version !== quintVersion) {
    errors.push(
      `${prefix}/metadata.json: quint_version mismatch (recorded '${meta.quint_version}', current '${quintVersion}')`,
    );
  }
  if (isVeilVersionMismatch(veilVersion, meta.veil_version)) {
    errors.push(
      `${prefix}/metadata.json: veil_version mismatch (recorded '${meta.veil_version}', current '${veilVersion}')`,
    );
  }
  if (meta.verify.passed !== true) {
    errors.push(`${prefix}/metadata.json: verify.passed is not true`);
  }
  if (meta.verify.spec_sha256 !== spec.specSha256) {
    errors.push(
      `${prefix}/metadata.json: verify.spec_sha256 mismatch (recorded ${meta.verify.spec_sha256.slice(0, 12)}, current ${spec.specSha256.slice(0, 12)})`,
    );
  }

  const declaredFiles = new Set(spec.observations.map((obs) => `${obs}.itf.json`));
  const diskFiles = listItfFiles(spec.outDir);
  const diskFileSet = new Set(diskFiles);
  const traceKeys = Object.keys(meta.traces).sort();

  for (const file of [...declaredFiles].sort()) {
    if (!Object.prototype.hasOwnProperty.call(meta.traces, file)) {
      errors.push(`${prefix}/metadata.json: missing trace entry for declared observation '${file}'`);
    }
    if (!diskFileSet.has(file)) {
      errors.push(`${prefix}/${file}: missing trace file for declared observation`);
    }
  }

  for (const key of traceKeys) {
    if (!declaredFiles.has(key)) {
      errors.push(`${prefix}/metadata.json: extra trace entry '${key}' is not a declared observation`);
    }
  }

  for (const file of diskFiles) {
    if (!declaredFiles.has(file)) {
      errors.push(`${prefix}/${file}: extra .itf.json file on disk is not a declared observation`);
    }
  }

  for (const file of [...declaredFiles].sort()) {
    const entry = meta.traces[file];
    if (!entry) continue;
    if (entry.spec_sha256 !== spec.specSha256) {
      errors.push(
        `${prefix}/metadata.json: trace '${file}' spec_sha256 mismatch (recorded ${entry.spec_sha256.slice(0, 12)}, current ${spec.specSha256.slice(0, 12)})`,
      );
    }
    const filePath = path.join(spec.outDir, file);
    if (!existsSync(filePath)) continue;
    try {
      const normalized = normalizeItfText(readFileSync(filePath, "utf8"));
      const actualSha = sha256Hex(normalized);
      if (actualSha !== entry.itf_sha256) {
        errors.push(
          `${prefix}/${file}: normalized itf_sha256 mismatch (recorded ${entry.itf_sha256.slice(0, 12)}, actual ${actualSha.slice(0, 12)})`,
        );
      }
    } catch (err) {
      errors.push(
        `${prefix}/${file}: failed to parse ITF JSON (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }

  return errors;
}

/**
 * Generate or refresh committed Veil artifacts for a single spec.
 * @param {SpecInfo} spec
 * @param {string} quintVersion
 * @param {string | null} veilVersion
 * @param {{ force: boolean, observation: string | null }} opts
 */
function generateSpec(spec, quintVersion, veilVersion, opts) {
  const { data: existing } = readMetadata(spec.metadataPath);
  const toolingChanged =
    existing !== null &&
    (existing.quint_version !== quintVersion ||
      isVeilVersionMismatch(veilVersion, existing.veil_version));

  const verifyStale =
    opts.force ||
    existing === null ||
    existing.verify.passed !== true ||
    existing.verify.spec_sha256 !== spec.specSha256 ||
    toolingChanged;

  /** @type {Set<string>} */
  const declaredObsSet = new Set(spec.observations);
  /** @type {Set<string>} */
  const declaredFiles = new Set(spec.observations.map((obs) => `${obs}.itf.json`));

  if (opts.observation !== null && !declaredObsSet.has(opts.observation)) {
    throw new Error(
      `Observation '${opts.observation}' is not declared in ${spec.relPath}`,
    );
  }

  /** @type {string[]} */
  const staleObservations = [];
  for (const obs of spec.observations) {
    if (opts.observation !== null) {
      if (obs === opts.observation) {
        staleObservations.push(obs);
      }
      continue;
    }

    const fileName = `${obs}.itf.json`;
    const filePath = path.join(spec.outDir, fileName);
    const entry = existing?.traces[fileName];
    let isStale =
      opts.force ||
      toolingChanged ||
      !entry ||
      !existsSync(filePath) ||
      entry.spec_sha256 !== spec.specSha256;

    if (!isStale && entry) {
      try {
        const normalized = normalizeItfText(readFileSync(filePath, "utf8"));
        if (sha256Hex(normalized) !== entry.itf_sha256) {
          isStale = true;
        }
      } catch {
        isStale = true;
      }
    }

    if (isStale) {
      staleObservations.push(obs);
    }
  }

  const extraTraceKeys =
    opts.observation === null && existing !== null
      ? Object.keys(existing.traces).filter((k) => !declaredFiles.has(k))
      : [];
  const extraDiskFiles =
    opts.observation === null
      ? listItfFiles(spec.outDir).filter((f) => !declaredFiles.has(f))
      : [];

  if (!verifyStale && staleObservations.length === 0 && extraTraceKeys.length === 0 && extraDiskFiles.length === 0) {
    console.log(
      `quint-veil: ${spec.relPath} is up to date (${spec.observations.length} observations, sha=${spec.specSha256.slice(0, 12)})`,
    );
    return;
  }

  /** @type {SpecMetadata} */
  const nextMeta = existing
    ? {
        spec: spec.relPath,
        main: spec.main,
        quint_version: existing.quint_version,
        veil_version: existing.veil_version,
        generated_at: existing.generated_at,
        verify: { ...existing.verify },
        traces: { ...existing.traces },
      }
    : {
        spec: spec.relPath,
        main: spec.main,
        quint_version: quintVersion,
        veil_version: veilVersion,
        generated_at: new Date().toISOString(),
        verify: { passed: false, spec_sha256: "" },
        traces: {},
      };

  let regeneratedSomething = false;

  // 1. Run exhaustive Veil verification if stale. Abort before updating metadata.json on failure.
  if (verifyStale) {
    const tVerify = Date.now();
    console.log(`=== quint verify ${spec.relPath} --main ${spec.main} --backend veil --verbosity 2 ===`);
    execFileSync(
      "quint",
      ["verify", spec.relPath, "--main", spec.main, "--backend", "veil", "--verbosity", "2"],
      { cwd: appDir, stdio: "inherit" },
    );
    console.log(`quint-veil: verified ${spec.relPath} in ${((Date.now() - tVerify) / 1000).toFixed(1)}s`);
    nextMeta.verify = {
      passed: true,
      spec_sha256: spec.specSha256,
    };
    nextMeta.quint_version = quintVersion;
    nextMeta.veil_version = veilVersion;
    regeneratedSomething = true;
  }

  // 2. Synthesize stale observations into temp files, normalize, hash, and atomically write.
  if (staleObservations.length > 0) {
    mkdirSync(spec.outDir, { recursive: true });
    const tempDir = mkdtempSync(path.join(os.tmpdir(), `authsu-quint-veil-${spec.specName}-`));
    try {
      for (let idx = 0; idx < staleObservations.length; idx++) {
        const obs = staleObservations[idx];
        const fileName = `${obs}.itf.json`;
        const tempOut = path.join(tempDir, fileName);
        const tObs = Date.now();
        console.log(
          `quint-veil: [${idx + 1}/${staleObservations.length}] generating ${spec.specName}/${fileName}...`,
        );
        try {
          execFileSync(
            "quint",
            [
              "verify",
              spec.relPath,
              "--main",
              spec.main,
              "--backend",
              "veil",
              "--observation",
              obs,
              "--mbt",
              "--verbosity",
              "0",
              "--out-itf",
              tempOut,
            ],
            { cwd: appDir, stdio: ["ignore", "pipe", "pipe"] },
          );
        } catch (err) {
          const procErr = /** @type {{ stdout?: Buffer | string, stderr?: Buffer | string }} */ (err);
          if (procErr.stdout) process.stderr.write(procErr.stdout);
          if (procErr.stderr) process.stderr.write(procErr.stderr);
          throw err;
        }
        if (!existsSync(tempOut)) {
          throw new Error(`Veil did not emit witness trace for ${spec.relPath} observation '${obs}'`);
        }
        const normalized = normalizeItfText(readFileSync(tempOut, "utf8"));
        const itfSha = sha256Hex(normalized);
        writeFileAtomic(path.join(spec.outDir, fileName), normalized);
        nextMeta.traces[fileName] = {
          itf_sha256: itfSha,
          spec_sha256: spec.specSha256,
          generated_at: new Date().toISOString(),
        };
        const elapsed = ((Date.now() - tObs) / 1000).toFixed(1);
        console.log(`quint-veil: [${idx + 1}/${staleObservations.length}] wrote ${fileName} (sha=${itfSha.slice(0, 12)}, ${elapsed}s)`);
        regeneratedSomething = true;
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
    nextMeta.quint_version = quintVersion;
    nextMeta.veil_version = veilVersion;
  }

  // 3. Prune obsolete files/entries unless running a single --observation.
  if (opts.observation === null) {
    for (const file of extraDiskFiles) {
      rmSync(path.join(spec.outDir, file), { force: true });
      console.log(`quint-veil: pruned obsolete file ${spec.specName}/${file}`);
    }
    for (const key of extraTraceKeys) {
      delete nextMeta.traces[key];
      console.log(`quint-veil: pruned obsolete metadata entry ${spec.specName}/${key}`);
    }
  }

  // 4. Write updated metadata.json; only bump top-level generated_at when verify or a trace changed.
  if (regeneratedSomething || existing === null) {
    nextMeta.generated_at = new Date().toISOString();
  }
  const serialized = serializeMetadata(nextMeta);
  const currentText = existsSync(spec.metadataPath) ? readFileSync(spec.metadataPath, "utf8") : null;
  if (currentText !== serialized) {
    writeFileAtomic(spec.metadataPath, serialized);
  }
}

const opts = parseArgs(process.argv.slice(2));
const specPaths = findSpecFiles(quintDir);
if (specPaths.length === 0) {
  throw new Error(`No non-test .qnt spec files found under ${toPosix(path.relative(appDir, quintDir))}`);
}

/** @type {SpecInfo[]} */
const allSpecs = [];
/** @type {Set<string>} */
const seenNames = new Set();
for (const absPath of specPaths) {
  const relPath = toPosix(path.relative(appDir, absPath));
  const specName = path.basename(absPath, ".qnt");
  if (seenNames.has(specName)) {
    throw new Error(`Duplicate spec name '${specName}' (${relPath})`);
  }
  seenNames.add(specName);
  const src = readFileSync(absPath, "utf8");
  const main = extractMainModule(absPath, src);
  const observations = extractObservations(absPath, src);
  const specSha256 = computeSpecSha256(absPath);
  const outDir = path.join(veilTracesRoot, specName);
  const metadataPath = path.join(outDir, "metadata.json");
  allSpecs.push({
    specName,
    absPath,
    relPath,
    main,
    observations,
    specSha256,
    outDir,
    metadataPath,
  });
}

const selectedSpecs = opts.specFilter
  ? allSpecs.filter(
      (s) =>
        s.specName === opts.specFilter ||
        s.relPath === toPosix(opts.specFilter) ||
        path.basename(s.relPath) === opts.specFilter,
    )
  : allSpecs;

if (selectedSpecs.length === 0) {
  throw new Error(
    `No spec matched '${opts.specFilter}'. Available: ${allSpecs.map((s) => s.specName).join(", ")}`,
  );
}

const quintVersion = readQuintVersion();
const veilVersion = readVeilVersion();

if (opts.check) {
  /** @type {string[]} */
  const allErrors = [];
  for (const spec of selectedSpecs) {
    allErrors.push(...checkSpec(spec, quintVersion, veilVersion));
  }
  if (allErrors.length > 0) {
    console.error("quint-veil --check failed:");
    for (const err of allErrors) {
      console.error(`  - ${err}`);
    }
    console.error("Run `pnpm run quint:veil` from apps/authsu/ to regenerate committed Veil witnesses.");
    process.exit(1);
  }
  const totalObs = selectedSpecs.reduce((sum, s) => sum + s.observations.length, 0);
  console.log(
    `quint-veil --check: OK (${selectedSpecs.length} spec(s), ${totalObs} observations, quint=${quintVersion}, veil=${veilVersion ?? "unavailable"})`,
  );
  process.exit(0);
}

if (opts.observation !== null) {
  const matching = selectedSpecs.filter((s) => s.observations.includes(/** @type {string} */ (opts.observation)));
  if (matching.length === 0) {
    throw new Error(
      `Observation '${opts.observation}' not found in selected spec(s): ${selectedSpecs.map((s) => s.specName).join(", ")}`,
    );
  }
  for (const spec of matching) {
    generateSpec(spec, quintVersion, veilVersion, opts);
  }
} else {
  for (const spec of selectedSpecs) {
    generateSpec(spec, quintVersion, veilVersion, opts);
  }
}
