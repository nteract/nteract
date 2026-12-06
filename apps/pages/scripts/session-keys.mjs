// @ts-check
// Session keyring files for key rotation. Plain Node, no imports beyond
// builtins. An operator edits a local copy of a deployment's keyring with it
// and stores the result as the Worker's secret (DEPLOYMENT.md, "Session key
// rotation").
//
// The keyring is the JSON `NOTEBOOK_CLOUD_APP_SESSION_KEYS` holds (see
// packages/session/src/session-keyring.ts, whose validation this mirrors):
//
//   {"active":"k2","keys":{"k1":"…","k2":"…"},"activated_at":{"k2":"<ISO>"}}
//
// Rotation lifecycle, one pure transition per event:
//
//   single secret ──rotate──▶ keyring(active kN+1, older keys verify only)
//   keyring       ──rotate──▶ keyring(new active, ≤ 4 keys)
//   keyring       ──retire──▶ keyring(older keys removed), only once the
//                             Worker has used the active key for the overlap
//
// The overlap counts from when the Worker starts signing with the active key,
// not from the rotation: the moment the keyring reaches the Worker, which
// `activated_at` stands for. The overlap is the longest a value signed with a
// retiring key stays in use: 7 days for server sessions, 30 days where OAuth
// grants keep email proofs. Every result describes kids and times, never
// secrets.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from "node:fs";
import { pathToFileURL } from "node:url";

export const LEGACY_KID = "k1";
export const MAX_KEYS = 4;
export const MIN_SECRET_BYTES = 32;
const DAY_SECONDS = 24 * 60 * 60;
/** `SERVER_SESSION_ABSOLUTE_SECONDS` in packages/session/src/oidc-session-store.ts. */
export const SESSION_OVERLAP_DAYS = 7;
/** `OAUTH_REFRESH_SECONDS` in shared/oauth-grant.ts, in days. A test keeps
 * them equal, so this file needs no imports beyond builtins. */
export const OAUTH_OVERLAP_DAYS = 30;
/** Where the overlap isn't given, assume OAuth grants hold proofs. */
export const DEFAULT_OVERLAP_DAYS = OAUTH_OVERLAP_DAYS;
/** The on-disk operator format. The running session package parses its keys into an ordered list.
 * @typedef {{ active: string; keys: Record<string, string>; activated_at?: Record<string, string> }} StoredKeyring
 * @typedef {Pick<typeof import("node:fs"), "closeSync" | "existsSync" | "fchmodSync" | "fsyncSync" | "openSync" | "readFileSync" | "renameSync" | "writeSync">} KeyringFs
 * @typedef {{ verb: string; file?: string; "secret-file"?: string; kid?: string; from?: string; "overlap-days"?: string | number; apply?: boolean; force?: boolean }} RawOptions
 */
const KID = /^[A-Za-z0-9_-]{1,32}$/;

/** @param {string} reason */
const invalid = (reason) => new Error("Session keyring is invalid: " + reason);
/** @param {unknown} value
 * @returns {value is Record<string, unknown>} */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** Validates keyring JSON text and returns `{ active, keys, activated_at }`.
 * @param {string} text
 */
export function parseKeyring(text) {
  /** @type {unknown} */
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalid("not JSON");
  }
  return validateKeyring(value);
}

/** @param {unknown} value
 * @returns {StoredKeyring} */
export function validateKeyring(value) {
  if (!isRecord(value)) throw invalid("expected a JSON object");
  for (const field of Object.keys(value))
    if (!["active", "keys", "activated_at"].includes(field))
      throw invalid("only active, keys and activated_at are allowed");
  const { active, keys, activated_at: activatedAt = {} } = value;
  if (!isRecord(keys)) throw invalid("keys must be an object of kid to secret");
  const kids = Object.keys(keys);
  if (kids.length < 1 || kids.length > MAX_KEYS)
    throw invalid(`keys must hold 1 to ${MAX_KEYS} keys`);
  for (const kid of kids) {
    if (!KID.test(kid)) throw invalid("a kid must be 1-32 characters of A-Z, a-z, 0-9, _ or -");
    const secret = keys[kid];
    if (typeof secret !== "string") throw invalid(`key ${kid} is not a string`);
    if (secret !== secret.trim()) throw invalid(`key ${kid} has surrounding whitespace`);
    if (Buffer.byteLength(secret) < MIN_SECRET_BYTES)
      throw invalid(`key ${kid} is shorter than ${MIN_SECRET_BYTES} bytes`);
  }
  if (new Set(Object.values(keys)).size !== kids.length) throw invalid("two kids share a secret");
  if (typeof active !== "string" || !Object.hasOwn(keys, active))
    throw invalid("active must name a kid in keys");
  if (!isRecord(activatedAt)) throw invalid("activated_at must be an object of kid to time");
  for (const [kid, at] of Object.entries(activatedAt))
    if (!Object.hasOwn(keys, kid) || typeof at !== "string" || Number.isNaN(Date.parse(at)))
      throw invalid("activated_at must map kids in keys to ISO times");
  return {
    active,
    keys: { .../** @type {Record<string, string>} */ (keys) },
    ...(Object.keys(activatedAt).length && {
      activated_at: { .../** @type {Record<string, string>} */ (activatedAt) },
    }),
  };
}

/** The keyring a single secret stands for, so rotation can start from it.
 * @param {string} secret
 */
export function seedKeyring(secret) {
  // The Worker reads the secret var as written; a seed that differs from it
  // by whitespace would be a different key.
  if (secret !== secret.trim())
    throw new Error("The single secret has surrounding whitespace; fix the file before rotating");
  return validateKeyring({ active: LEGACY_KID, keys: { [LEGACY_KID]: secret } });
}

/** @param {StoredKeyring} keyring */
function nextKid(keyring) {
  const numbers = Object.keys(keyring.keys)
    .map((kid) => /^k(\d{1,9})$/.exec(kid)?.[1])
    .filter(Boolean)
    .map(Number);
  let next = Math.max(0, ...numbers) + 1;
  while (Object.hasOwn(keyring.keys, "k" + next)) next++;
  return "k" + next;
}

/** A keyring with every secret left out, for plans and receipts.
 * @param {StoredKeyring} keyring
 */
export function describeKeyring(keyring) {
  return {
    active: keyring.active,
    kids: Object.keys(keyring.keys),
    ...(keyring.activated_at && { activated_at: keyring.activated_at }),
  };
}

/** @param {StoredKeyring} keyring
 * @param {string | undefined} from */
const fenced = (keyring, from) => {
  if (from !== undefined && from !== keyring.active)
    throw new Error(`The active key is ${keyring.active}, not ${from}; plan again before applying`);
};

/**
 * Rotate: add a key and make it active. `from` fences the transition to the
 * active kid the operator planned against, so a retried apply after an
 * uncertain result can't add a second key.
 * @param {StoredKeyring} keyring
 * @param {{secret: string; now: number; from?: string | undefined}} options
 */
export function rotateKeyring(keyring, { secret, now, from }) {
  fenced(keyring, from);
  if (Object.keys(keyring.keys).length >= MAX_KEYS)
    throw new Error(`The keyring already holds ${MAX_KEYS} keys; retire one first`);
  const kid = nextKid(keyring);
  const next = validateKeyring({
    active: kid,
    keys: { ...keyring.keys, [kid]: secret },
    activated_at: { ...keyring.activated_at, [kid]: new Date(now).toISOString() },
  });
  return { keyring: next, change: { rotated: { from: keyring.active, to: kid } } };
}

/** The kids `retire` would remove: `kid`, or every key but the active one.
 * @param {StoredKeyring} keyring
 * @param {string} [kid]
 */
export function retiring(keyring, kid) {
  if (kid !== undefined && !Object.hasOwn(keyring.keys, kid))
    throw new Error(`No key ${kid} in the keyring`);
  if (kid === keyring.active) throw new Error("Rotate to a new key before retiring the active one");
  return kid !== undefined ? [kid] : Object.keys(keyring.keys).filter((k) => k !== keyring.active);
}

/**
 * Retire: remove older keys once the Worker has signed with the active key
 * for `overlapDays` since `activatedAt`. `force` skips that wait and signs
 * out whatever the retired keys still protect.
 * @param {StoredKeyring} keyring
 * @param {{kid?: string | undefined; now: number; force?: boolean | undefined; from?: string | undefined; activatedAt?: string | undefined; overlapDays?: number}} options
 */
export function retireKeyring(
  keyring,
  { kid, now, force = false, from, activatedAt, overlapDays = DEFAULT_OVERLAP_DAYS },
) {
  fenced(keyring, from);
  const removed = retiring(keyring, kid);
  if (!removed.length) return { keyring, change: { retired: [], nothing_to_do: true } };
  if (!force) {
    if (!activatedAt)
      throw new Error(
        `No recorded time when the Worker began signing with ${keyring.active}; wait out the overlap and pass --force`,
      );
    const due = Date.parse(activatedAt) + overlapDays * DAY_SECONDS * 1000;
    if (now < due)
      throw new Error(
        `Values signed with ${removed.join(", ")} may stay in use until ${new Date(due).toISOString()}; retire after then`,
      );
  }
  const keys = Object.fromEntries(
    Object.entries(keyring.keys).filter(([k]) => !removed.includes(k)),
  );
  const times = Object.fromEntries(
    Object.entries(keyring.activated_at ?? {}).filter(([k]) => !removed.includes(k)),
  );
  return {
    keyring: validateKeyring({ active: keyring.active, keys, activated_at: times }),
    change: { retired: removed },
  };
}

const usage =
  "Usage: session-keys.mjs show|rotate|retire --file KEYS_JSON [--secret-file SECRET] [--overlap-days N] [--kid KID] [--from ACTIVE_KID] [--force] [--apply]";

/** @param {readonly string[]} argv */
function options(argv) {
  const [verb = "", ...rest] = argv;
  /** @type {RawOptions} */
  const parsed = { verb };

  for (let index = 0; index < rest.length; index++) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (flag === "--apply") parsed.apply = true;
    else if (flag === "--force") parsed.force = true;
    else if (
      (flag === "--file" ||
        flag === "--secret-file" ||
        flag === "--kid" ||
        flag === "--from" ||
        flag === "--overlap-days") &&
      value
    ) {
      const key = /** @type {"file" | "secret-file" | "kid" | "from" | "overlap-days"} */ (
        flag.slice(2)
      );
      parsed[key] = value;
      index++;
    } else throw new Error(usage);
  }
  if (!["show", "rotate", "retire"].includes(verb) || !parsed.file) throw new Error(usage);
  if (verb !== "retire" && (parsed.kid || parsed.force || parsed["overlap-days"]))
    throw new Error(usage);
  if (verb === "show" && (parsed.apply || parsed.from)) throw new Error(usage);
  const days = parsed["overlap-days"] === undefined ? undefined : Number(parsed["overlap-days"]);
  if (days !== undefined) {
    if (!Number.isSafeInteger(days) || days < SESSION_OVERLAP_DAYS)
      throw new Error(`--overlap-days must be a whole number of at least ${SESSION_OVERLAP_DAYS}`);
  }
  if (parsed.apply && !parsed.from)
    throw new Error("--apply needs --from ACTIVE_KID, the active kid the plan showed");
  return { ...parsed, file: parsed.file, "overlap-days": days };
}

/** Writes `text` to a 0600 temporary file, syncs it, then renames it into place.
 * @param {KeyringFs} fs
 * @param {string} file
 * @param {string} text
 */
function writeAtomic(fs, file, text) {
  const temporary = file + ".next";
  const fd = fs.openSync(temporary, "w", 0o600);
  try {
    // An interrupted run may have left the temporary file with other modes.
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temporary, file);
}

const defaultFs = {
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
};

/**
 * Runs one verb against a keyring file. Without `--apply` it reports the
 * plan and writes nothing. A missing keyring file reads as `k1` from
 * `--secret-file`, the single secret the deployment runs with. Retire takes
 * the time the Worker began signing with the active key from the keyring's
 * `activated_at`.
 * @param {readonly string[]} argv
 * @param {{fs?: KeyringFs; now?: number; random?: () => string}} [options]
 */
export function main(
  argv,
  { fs = defaultFs, now = Date.now(), random = () => randomBytes(48).toString("base64url") } = {},
) {
  const args = options(argv);
  const secretFile = args["secret-file"];
  const present = fs.existsSync(args.file);
  let current;
  if (present) current = parseKeyring(fs.readFileSync(args.file, "utf8"));
  else {
    if (!secretFile || !fs.existsSync(secretFile))
      throw new Error("No keyring file and no single secret to start from");
    current = seedKeyring(fs.readFileSync(secretFile, "utf8"));
  }
  const before = { ...describeKeyring(current), source: present ? "keyring" : "single secret" };
  if (args.verb === "show") return { keyring: before };

  if (args.verb === "rotate") {
    const { keyring, change } = rotateKeyring(current, { secret: random(), now, from: args.from });
    const result = { before, after: describeKeyring(keyring), ...change, applied: false };
    if (!args.apply) return result;
    writeAtomic(fs, args.file, JSON.stringify(keyring, null, 2) + "\n");
    return { ...result, applied: true };
  }

  fenced(current, args.from);
  const removed = retiring(current, args.kid);
  if (!removed.length) return { before, retired: [], nothing_to_do: true, applied: false };
  const activatedAt = current.activated_at?.[current.active];
  const { keyring, change } = retireKeyring(current, {
    kid: args.kid,
    now,
    force: args.force,
    activatedAt,
    overlapDays: args["overlap-days"] ?? DEFAULT_OVERLAP_DAYS,
  });
  const overlapDays = args["overlap-days"] ?? DEFAULT_OVERLAP_DAYS;
  const result = {
    before,
    after: describeKeyring(keyring),
    ...change,
    signing_since: activatedAt ?? null,
    overlap_days: overlapDays,
    ...(activatedAt && {
      retire_after: new Date(
        Date.parse(activatedAt) + overlapDays * DAY_SECONDS * 1000,
      ).toISOString(),
    }),
    applied: false,
  };
  if (!args.apply) return result;
  writeAtomic(fs, args.file, JSON.stringify(keyring, null, 2) + "\n");
  return { ...result, applied: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(main(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
