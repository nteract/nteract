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
import {
  type JsBatchResults,
  JsRequestMeta,
  type JsSyncTask,
  handle_fetch,
  handle_scheduled,
  run_dispatch_task,
} from "./wasm.ts";

type SqlStatementTuple = [query: string, args: unknown[]];

function pushSqlValue(out: JsBatchResults, value: unknown): void {
  if (value === null || value === undefined) {
    out.pushNull();
    return;
  }
  if (typeof value === "number") {
    if (Number.isInteger(value) && Number.isSafeInteger(value)) {
      out.pushInt(value);
    } else {
      out.pushReal(value);
    }
    return;
  }
  if (typeof value === "string") {
    out.pushText(value);
    return;
  }
  if (value instanceof Uint8Array) {
    out.pushBlob(value);
    return;
  }
  if (value instanceof ArrayBuffer) {
    out.pushBlob(new Uint8Array(value));
    return;
  }
  if (Array.isArray(value)) {
    const bytes = new Uint8Array(value.length);
    for (let i = 0; i < value.length; i++) {
      const n = value[i];
      if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 255) {
        throw new Error(`SQL blob array element out of byte range: ${String(n)}`);
      }
      bytes[i] = n;
    }
    out.pushBlob(bytes);
    return;
  }
  out.pushText(String(value));
}

async function executeBatch(
  db: D1Database,
  statements: SqlStatementTuple[],
  out: JsBatchResults,
): Promise<void> {
  try {
    const prepared = statements.map(([query, args]) => db.prepare(query).bind(...args));
    const raw = await db.batch<Record<string, unknown>>(prepared);
    for (const res of raw) {
      out.pushResult(typeof res.meta?.changes === "number" ? res.meta.changes : 0);
      for (const row of res.results ?? []) {
        out.pushRow();
        for (const value of Object.values(row)) {
          pushSqlValue(out, value);
        }
      }
    }
  } finally {
    out.free();
  }
}

function readEnv(env: Env): (name: string) => string | undefined {
  const record = env as unknown as Record<string, unknown>;
  return (name: string): string | undefined => {
    const val = record[name];
    return typeof val === "string" ? val : undefined;
  };
}

function extractRequestMeta(request: Request): JsRequestMeta {
  const url = new URL(request.url);
  const rawQuery = url.search.startsWith("?") ? url.search.slice(1) : "";
  const contentType = request.headers.get("content-type");
  const authorization = request.headers.get("authorization");

  return new JsRequestMeta(
    request.method,
    url.pathname,
    rawQuery,
    request.headers.get("origin") ?? undefined,
    contentType === null ? [] : [contentType],
    request.headers.get("access-control-request-method") ?? undefined,
    request.headers.get("access-control-request-headers") ?? undefined,
    authorization === null ? [] : [authorization],
    request.headers.get("cf-ray") ?? undefined,
    request.headers.get("cf-connecting-ip") ?? undefined,
    request.headers.get("cf-ipcountry") ?? undefined,
    request.headers.get("user-agent") ?? undefined,
  );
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

function logSyncEvent(code: string, detail: string): void {
  console.error(`event failed: code=${code} err=${detail}`);
}

async function runTask(task: JsSyncTask, env: Env): Promise<void> {
  const report = await run_dispatch_task(
    task,
    (statements: SqlStatementTuple[], out: JsBatchResults) => executeBatch(env.DB, statements, out),
    readEnv(env),
    (body: string) => env.SYNC_QUEUE.send(body, { contentType: "text" }),
    (der: Uint8Array) => prepareRs256Key(der),
    (prepared: PreparedRs256Key, claimsJson: string) => signRs256(prepared, claimsJson),
  );
  try {
    report.forEachLogEvent(logSyncEvent);
  } finally {
    report.free();
  }
}

async function runScheduled(cron: string, env: Env): Promise<void> {
  const report = await handle_scheduled(
    cron,
    (statements: SqlStatementTuple[], out: JsBatchResults) => executeBatch(env.DB, statements, out),
    readEnv(env),
    (body: string) => env.SYNC_QUEUE.send(body, { contentType: "text" }),
    (der: Uint8Array) => prepareRs256Key(der),
    (prepared: PreparedRs256Key, claimsJson: string) => signRs256(prepared, claimsJson),
  );
  try {
    report.forEachLogEvent(logSyncEvent);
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
      extractRequestMeta(request),
      (statements: SqlStatementTuple[], out: JsBatchResults) =>
        executeBatch(env.DB, statements, out),
      readEnv(env),
      (limit: number) => readBodyWithin(request, limit),
      () => Math.floor(Date.now() / 1000),
      (len: number) => new Uint8Array(randomBytes(len)),
      (x: Uint8Array, y: Uint8Array) => validateP256Point(x, y),
      (s: string) => s.normalize("NFC"),
      (ch: string) => charFlags(ch),
    );
    try {
      res.forEachLogEvent(
        (
          code: string,
          status: number,
          method: string,
          path: string,
          ray: string | null,
          detail: string,
        ) => {
          console.error(
            `request failed: code=${code} status=${status} method=${method} path=${path} ray=${ray ?? ""} err=${detail}`,
          );
        },
      );

      const dispatchTasks = res.takeDispatchTasks();
      for (const task of dispatchTasks) {
        ctx.waitUntil(runTask(task, env));
      }

      const headers = new Headers();
      res.forEachHeader((name: string, value: string) => {
        headers.append(name, value);
      });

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
