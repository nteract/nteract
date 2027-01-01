import { Buffer } from "node:buffer";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  createSign,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import type { D1Database, ExecutionContext, ScheduledController } from "@cloudflare/workers-types";
import type { Env } from "./types.d.ts";
import { type JsSyncTask, handle_fetch, handle_scheduled, run_dispatch_task } from "./wasm.ts";

type SqlValue =
  | { type: "null" }
  | { type: "integer"; value: number }
  | { type: "real"; value: number }
  | { type: "text"; value: string }
  | { type: "blob"; value: number[] };

interface Statement {
  query: string;
  args: SqlValue[];
}

interface BatchResult {
  changes: number;
  rows: SqlValue[][];
}

interface LogEvent {
  code: string;
  status: number;
  method: string;
  path: string;
  ray?: string | null;
  detail: string;
}

function unwrapSqlArg(arg: SqlValue): unknown {
  switch (arg.type) {
    case "null":
      return null;
    case "integer":
    case "real":
    case "text":
      return arg.value;
    case "blob":
      return new Uint8Array(arg.value);
  }
}

function wrapSqlValue(value: unknown): SqlValue {
  if (value === null || value === undefined) {
    return { type: "null" };
  }
  if (typeof value === "number") {
    if (Number.isInteger(value) && Number.isSafeInteger(value)) {
      return { type: "integer", value };
    }
    return { type: "real", value };
  }
  if (typeof value === "string") {
    return { type: "text", value };
  }
  if (value instanceof Uint8Array) {
    return { type: "blob", value: Array.from(value) };
  }
  if (value instanceof ArrayBuffer) {
    return { type: "blob", value: Array.from(new Uint8Array(value)) };
  }
  if (Array.isArray(value)) {
    return { type: "blob", value: value.map(Number) };
  }
  return { type: "text", value: String(value) };
}

async function executeBatchJson(db: D1Database, statementsJson: string): Promise<string> {
  const statements = JSON.parse(statementsJson) as Statement[];
  const prepared = statements.map((stmt) =>
    db.prepare(stmt.query).bind(...stmt.args.map(unwrapSqlArg)),
  );
  const raw = await db.batch<Record<string, unknown>>(prepared);
  const results: BatchResult[] = raw.map((res) => ({
    changes: typeof res.meta?.changes === "number" ? res.meta.changes : 0,
    rows: (res.results ?? []).map((row) => Object.values(row).map(wrapSqlValue)),
  }));
  return JSON.stringify(results);
}

function readEnv(env: Env): (name: string) => string | undefined {
  const record = env as unknown as Record<string, unknown>;
  return (name: string): string | undefined => {
    const val = record[name];
    return typeof val === "string" ? val : undefined;
  };
}

function extractRequestMeta(request: Request) {
  const url = new URL(request.url);
  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : "";
  const contentType = request.headers.get("content-type");
  const authorization = request.headers.get("authorization");

  return {
    method: request.method,
    path: url.pathname,
    raw_query: rawQuery,
    origin: request.headers.get("origin"),
    content_types: contentType === null ? [] : [contentType],
    access_control_request_method: request.headers.get("access-control-request-method"),
    access_control_request_headers: request.headers.get("access-control-request-headers"),
    authorization: authorization === null ? [] : [authorization],
    cf_ray: request.headers.get("cf-ray"),
    cf_connecting_ip: request.headers.get("cf-connecting-ip"),
    cf_ipcountry: request.headers.get("cf-ipcountry"),
    user_agent: request.headers.get("user-agent"),
  };
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const RE_FORMAT = /^\p{Cf}$/u;
const RE_SPACE_SEPARATOR = /^\p{Zs}$/u;
const RE_LETTER_OR_DIGIT = /^[\p{L}\p{Nd}]$/u;

function charFlags(ch: string): number {
  let flags = 0;
  if (RE_FORMAT.test(ch)) flags |= 1;
  if (RE_SPACE_SEPARATOR.test(ch)) flags |= 2;
  if (RE_LETTER_OR_DIGIT.test(ch)) flags |= 4;
  return flags;
}

function validateP256Point(x: Uint8Array, y: Uint8Array): void {
  if (x.length !== 32 || y.length !== 32) {
    throw new Error("coordinate must be 32 bytes");
  }
  const key = createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: toBase64Url(x),
      y: toBase64Url(y),
    },
    format: "jwk",
  });
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("not a P-256 EC public key");
  }
}

async function readBodyWithin(request: Request, limit: number): Promise<Uint8Array | null> {
  if (request.body === null) {
    return new Uint8Array(0);
  }
  const reader = request.body.getReader();
  let total = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 0) {
    return new Uint8Array(0);
  }
  if (chunks.length === 1) {
    return chunks[0];
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

interface SyncLogEvent {
  code: string;
  detail: string;
}

interface PreparedRs256Key {
  key: ReturnType<typeof createPrivateKey>;
  kid: string;
}

const MIN_RSA_MODULUS_BITS = 2048;
const MAX_RSA_MODULUS_BITS = 4096;
const RSA_EXPONENT = 65537n;
const KID_DIGEST_BYTES = 8;
const TEXT_ENCODER = new TextEncoder();

function fromBase64Url(input: string): Uint8Array {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + "=".repeat(padLen));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

interface CachedRs256Key {
  derDigest: Buffer;
  prepared: PreparedRs256Key;
}

// Single-entry isolate cache keyed by SHA-256 of the PKCS#8 DER bytes so key
// rotation invalidates automatically without holding a duplicate copy of the
// raw private key bytes in memory.
let cachedRs256Key: CachedRs256Key | null = null;

function prepareRs256Key(pkcs8Der: Uint8Array): PreparedRs256Key {
  const derDigest = createHash("sha256").update(pkcs8Der).digest();
  if (
    cachedRs256Key !== null &&
    cachedRs256Key.derDigest.byteLength === derDigest.byteLength &&
    timingSafeEqual(cachedRs256Key.derDigest, derDigest)
  ) {
    return cachedRs256Key.prepared;
  }

  const key = createPrivateKey({ key: Buffer.from(pkcs8Der), format: "der", type: "pkcs8" });
  if (key.asymmetricKeyType !== "rsa") {
    throw new Error("is not an RSA key");
  }
  const bits = key.asymmetricKeyDetails?.modulusLength;
  if (bits === undefined || bits < MIN_RSA_MODULUS_BITS || bits > MAX_RSA_MODULUS_BITS) {
    throw new Error(`must be ${MIN_RSA_MODULUS_BITS} to ${MAX_RSA_MODULUS_BITS} bits`);
  }
  if (key.asymmetricKeyDetails?.publicExponent !== RSA_EXPONENT) {
    throw new Error(`must have the public exponent ${RSA_EXPONENT.toString()}`);
  }
  // Export only the public key JWK so private RSA scalars (d, p, q, dp, dq, qi)
  // are never materialized in a JS heap object.
  const jwk = createPublicKey(key).export({ format: "jwk" });
  if (typeof jwk.n !== "string" || jwk.n.length === 0) {
    throw new Error("missing RSA modulus");
  }
  const digest = createHash("sha256").update(fromBase64Url(jwk.n)).digest();
  const kid = toBase64Url(new Uint8Array(digest.buffer, digest.byteOffset, KID_DIGEST_BYTES));
  const prepared: PreparedRs256Key = { key, kid };
  cachedRs256Key = { derDigest, prepared };
  return prepared;
}

function signRs256(prepared: PreparedRs256Key, claimsJson: string): string {
  const header = `{"alg":"RS256","kid":"${prepared.kid}","typ":"JWT"}`;
  const signingInput = `${toBase64Url(TEXT_ENCODER.encode(header))}.${toBase64Url(
    TEXT_ENCODER.encode(claimsJson),
  )}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const sig = signer.sign(prepared.key);
  return `${signingInput}.${toBase64Url(new Uint8Array(sig.buffer, sig.byteOffset, sig.byteLength))}`;
}

function logSyncEvents(rawJson: string): void {
  const events = JSON.parse(rawJson) as SyncLogEvent[];
  for (const event of events) {
    console.error(`event failed: code=${event.code} err=${event.detail}`);
  }
}

async function runTask(task: JsSyncTask, env: Env): Promise<void> {
  const report = await run_dispatch_task(
    task,
    (statementsJson: string) => executeBatchJson(env.DB, statementsJson),
    readEnv(env),
    (body: string) => env.SYNC_QUEUE.send(body, { contentType: "text" }),
    (der: Uint8Array) => prepareRs256Key(der),
    (prepared: PreparedRs256Key, claimsJson: string) => signRs256(prepared, claimsJson),
  );
  try {
    logSyncEvents(report.logEventsJson());
  } finally {
    report.free();
  }
}

async function runScheduled(cron: string, env: Env): Promise<void> {
  const report = await handle_scheduled(
    cron,
    (statementsJson: string) => executeBatchJson(env.DB, statementsJson),
    readEnv(env),
    (body: string) => env.SYNC_QUEUE.send(body, { contentType: "text" }),
    (der: Uint8Array) => prepareRs256Key(der),
    (prepared: PreparedRs256Key, claimsJson: string) => signRs256(prepared, claimsJson),
  );
  try {
    logSyncEvents(report.logEventsJson());
    if (report.failed > 0) {
      throw new Error(`some profile changes were not delivered: ${report.failed} failed`);
    }
  } finally {
    report.free();
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const res = await handle_fetch(
      JSON.stringify(extractRequestMeta(request)),
      (statementsJson: string) => executeBatchJson(env.DB, statementsJson),
      readEnv(env),
      (limit: number) => readBodyWithin(request, limit),
      () => Math.floor(Date.now() / 1000),
      (len: number) => new Uint8Array(randomBytes(len)),
      (x: Uint8Array, y: Uint8Array) => validateP256Point(x, y),
      (s: string) => s.normalize("NFC"),
      (ch: string) => charFlags(ch),
    );
    try {
      const logEvents = JSON.parse(res.logEventsJson()) as LogEvent[];
      for (const event of logEvents) {
        console.error(
          `request failed: code=${event.code} status=${event.status} method=${event.method} path=${event.path} ray=${event.ray ?? ""} err=${event.detail}`,
        );
      }

      const dispatchTasks = res.takeDispatchTasks();
      for (const task of dispatchTasks) {
        ctx.waitUntil(runTask(task, env));
      }

      const headers = new Headers();
      for (const [name, value] of JSON.parse(res.headersJson()) as [string, string][]) {
        headers.append(name, value);
      }

      const body = res.body;
      return new Response(body.byteLength > 0 ? body : null, {
        status: res.status,
        headers,
      });
    } finally {
      res.free();
    }
  },

  scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): void {
    ctx.waitUntil(runScheduled(controller.cron, env));
  },
};
