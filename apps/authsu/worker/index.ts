import { createPublicKey, randomBytes } from "node:crypto";
import type { D1Database, ScheduledController } from "@cloudflare/workers-types";
import type { Env } from "./types.d.ts";
import { handle_fetch, handle_scheduled } from "./wasm.ts";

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

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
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

  scheduled(controller: ScheduledController, _env: Env): void {
    handle_scheduled(controller.cron);
  },
};
