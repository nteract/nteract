// @ts-check
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(appDir, "dist");
const schemaSql = readFileSync(path.join(appDir, "migrations/0001_schema.sql"), "utf8");

/** @type {string} */
const workerd = createRequire(import.meta.url)("workerd").default;

export const HEADER_ENV_OVERRIDE = "x-quint-env";
export const HEADER_DB_FAULT = "x-quint-db-fault";
export const HEADER_REQ_ID = "x-quint-req-id";

/**
 * @param {string} value
 * @returns {Uint8Array}
 */
export function sha256(value) {
  return new Uint8Array(createHash("sha256").update(value, "utf8").digest());
}

/**
 * Deterministic lowercase UUID passing `migrations/0001_schema.sql` CHECKs.
 * @param {number} n
 * @returns {string}
 */
export function testUuid(n) {
  const hex = n.toString(16).padStart(12, "0");
  return `01930000-0000-7000-8000-${hex}`;
}

/** @returns {Promise<number>} */
export function pickPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Failed to allocate ephemeral port")));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

/**
 * @param {string} origin
 * @param {() => string | undefined} stopped
 * @param {() => string} getStderr
 */
export async function waitReady(origin, stopped, getStderr) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const reason = stopped();
    if (reason) throw new Error(`workerd exited before ready: ${reason}`);
    try {
      const res = await fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
      throw new Error(`GET /healthz returned HTTP ${res.status}: ${await res.text()}`);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("GET /healthz returned HTTP")) {
        throw new Error(`${err.message}\nstderr=${getStderr()}`);
      }
      // Retry until ready.
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for workerd at ${origin}/healthz\nstderr=${getStderr()}`);
}

/**
 * Locate the local D1 SQLite database file created by workerd inside `projectDir`.
 * @param {string} projectDir
 * @returns {string}
 */
export function findD1SqliteFile(projectDir) {
  const d1Dir = path.join(projectDir, ".cloudflare/state/workerd/v1/d1/D1Database");
  const files = readdirSync(d1Dir).filter(
    (name) => name.endsWith(".sqlite") && name !== "metadata.sqlite",
  );
  assert.equal(files.length, 1, `expected 1 D1 sqlite file in ${d1Dir}, got ${files.join(", ")}`);
  return path.join(d1Dir, files[0]);
}

/**
 * Build a test-only `workerd` entrypoint that imports the unmodified built
 * Worker (`./index.js` + `./authsu_worker_bg.wasm`), applies per-request env
 * overrides encoded in `HEADER_ENV_OVERRIDE` (base64 UTF-8 JSON; `null` deletes
 * a key), optionally wraps `env.DB.batch()` to simulate store faults, and strips
 * internal test headers before forwarding to `authsu.fetch`.
 *
 * @returns {string}
 */
function buildHarnessSource() {
  return `
import authsu from "./index.js";

const gates = new Map();
const liveEnvOverrides = new Map();
const queueMessages = [];
let lastWaitUntilResults = [];
let queueFailNext = 0;

function makeTestQueue() {
  return {
    async send(body, options) {
      if (queueFailNext > 0) {
        queueFailNext--;
        throw new Error("SYNC_QUEUE unavailable");
      }
      queueMessages.push({ body, contentType: options?.contentType ?? null });
    },
    async sendBatch(messages) {
      for (const msg of messages) {
        await this.send(msg.body, msg);
      }
    },
  };
}

function makeExecContext() {
  const tasks = [];
  return {
    ctx: {
      waitUntil(promise) {
        tasks.push(Promise.resolve(promise));
      },
      passThroughOnException() {},
    },
    async flush() {
      const results = [];
      while (tasks.length > 0) {
        const batch = tasks.splice(0, tasks.length);
        for (const p of batch) {
          try {
            await p;
            results.push({ ok: true });
          } catch (err) {
            results.push({ ok: false, error: err instanceof Error ? err.message : String(err) });
          }
        }
      }
      return results;
    },
  };
}

function decodeEnvOverrides(encoded) {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

function makeFaultDb(realDb, fault) {
  const message = fault === "defective"
    ? "SQLITE_CONSTRAINT_CHECK: simulated defect"
    : "D1_ERROR: overloaded";
  return {
    prepare(query) {
      return realDb.prepare(query);
    },
    batch() {
      return Promise.reject(new Error(message));
    },
  };
}

function makeGatedDb(realDb, gate) {
  return {
    prepare(query) {
      return realDb.prepare(query);
    },
    async batch(statements) {
      gate.status = "parked";
      if (gate.onSettle) {
        const settlePrev = gate.onSettle;
        gate.onSettle = null;
        settlePrev("parked");
      }
      gate.releaseFault = null;
      while (gate.releaseFault === null) {
        await new Promise((r) => setTimeout(r, 0));
      }
      const fault = gate.releaseFault;
      gate.releaseFault = null;
      if (fault === "abort") {
        throw new Error("QUINT_HARNESS_ABORT");
      }
      if (fault === "defective") {
        throw new Error("SQLITE_CONSTRAINT_CHECK: simulated defect");
      }
      if (fault === "unavailable") {
        throw new Error("D1_ERROR: overloaded");
      }
      return realDb.batch(statements);
    },
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/__quint/env" && request.method === "POST") {
      const overrides = await request.json();
      for (const [key, value] of Object.entries(overrides)) {
        liveEnvOverrides.set(key, value);
      }
      return Response.json({ ok: true });
    }
    if (url.pathname === "/__quint/queue" && request.method === "GET") {
      return Response.json({ messages: queueMessages });
    }
    if (url.pathname === "/__quint/queue/reset" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      queueMessages.length = 0;
      queueFailNext = typeof body.failNext === "number" ? body.failNext : 0;
      return Response.json({ ok: true });
    }
    if (url.pathname === "/__quint/waituntil" && request.method === "POST") {
      return Response.json({ results: lastWaitUntilResults });
    }
    if (url.pathname === "/__quint/scheduled" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const cron = typeof body.cron === "string" ? body.cron : "*/10 * * * *";
      const scheduledEnv = { ...env, SYNC_QUEUE: makeTestQueue() };
      for (const [key, value] of liveEnvOverrides.entries()) {
        if (value === null) {
          delete scheduledEnv[key];
        } else {
          scheduledEnv[key] = value;
        }
      }
      const exec = makeExecContext();
      authsu.scheduled({ cron, scheduledTime: Date.now(), noRetry() {} }, scheduledEnv, exec.ctx);
      const results = await exec.flush();
      return Response.json({ results });
    }
    if (url.pathname === "/__quint/await" && request.method === "POST") {
      const rid = url.searchParams.get("req");
      if (!rid) {
        return new Response("missing req", { status: 400 });
      }
      while (!gates.has(rid)) {
        await new Promise((r) => setTimeout(r, 0));
      }
      const gate = gates.get(rid);
      while (gate.status === "starting") {
        await new Promise((r) => setTimeout(r, 0));
      }
      return Response.json({ status: gate.status });
    }
    if (url.pathname === "/__quint/step" && request.method === "POST") {
      const rid = url.searchParams.get("req");
      const fault = url.searchParams.get("fault") ?? "none";
      const gate = rid ? gates.get(rid) : undefined;
      if (!gate) {
        return Response.json({ error: "no active gate" }, { status: 404 });
      }
      let settled = null;
      gate.onSettle = (s) => { settled = s; };
      gate.status = "running";
      gate.releaseFault = fault;
      while (settled === null) {
        await new Promise((r) => setTimeout(r, 0));
      }
      return Response.json({ state: settled });
    }

    const headers = new Headers(request.headers);
    const encodedEnv = headers.get("${HEADER_ENV_OVERRIDE}");
    const dbFault = headers.get("${HEADER_DB_FAULT}");
    const reqId = headers.get("${HEADER_REQ_ID}");
    headers.delete("${HEADER_ENV_OVERRIDE}");
    headers.delete("${HEADER_DB_FAULT}");
    headers.delete("${HEADER_REQ_ID}");

    let gate;
    let db = dbFault ? makeFaultDb(env.DB, dbFault) : env.DB;
    if (reqId) {
      if (gates.has(reqId)) {
        return Response.json({ error: "reqId already active" }, { status: 409 });
      }
      gate = {
        status: "starting",
        releaseFault: null,
        onSettle: null,
      };
      gates.set(reqId, gate);
      db = makeGatedDb(env.DB, gate);
    }

    const baseEnv = { ...env, DB: db, SYNC_QUEUE: env.SYNC_QUEUE ?? makeTestQueue() };
    let nextEnv = baseEnv;
    if (encodedEnv) {
      const overrides = decodeEnvOverrides(encodedEnv);
      for (const [key, value] of Object.entries(overrides)) {
        if (value === null) {
          delete baseEnv[key];
        } else {
          baseEnv[key] = value;
        }
      }
    } else if (reqId) {
      nextEnv = new Proxy(baseEnv, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && liveEnvOverrides.has(prop)) {
            const val = liveEnvOverrides.get(prop);
            return val === null ? undefined : val;
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    } else {
      for (const [key, value] of liveEnvOverrides.entries()) {
        if (value === null) {
          delete baseEnv[key];
        } else {
          baseEnv[key] = value;
        }
      }
    }

    const cleanRequest = new Request(request, { headers });
    const exec = makeExecContext();
    try {
      const response = await authsu.fetch(cleanRequest, nextEnv, exec.ctx);
      lastWaitUntilResults = await exec.flush();
      return response;
    } finally {
      if (gate && reqId) {
        gate.status = "done";
        if (gate.onSettle) {
          const settle = gate.onSettle;
          gate.onSettle = null;
          settle("done");
        }
        gates.delete(reqId);
      }
    }
  },
};
`;
}

/**
 * @param {Record<string, string | null>} overrides
 * @returns {string}
 */
function encodeEnvOverrides(overrides) {
  return Buffer.from(JSON.stringify(overrides), "utf8").toString("base64");
}

/**
 * @typedef {{
 *   origin: string,
 *   openDb: () => DatabaseSync,
 *   db: DatabaseSync,
 *   tables: string[],
 *   request: (pathname: string, opts?: {
 *     method?: string,
 *     headers?: Record<string, string>,
 *     body?: string | Uint8Array | ArrayBuffer | null,
 *     env?: Record<string, string | null>,
 *     dbFault?: "unavailable" | "defective",
 *     reqId?: string,
 *   }) => Promise<Response>,
 *   setEnv: (overrides: Record<string, string | null>) => Promise<void>,
 *   awaitGate: (reqId: string) => Promise<{ status: "parked" | "done" }>,
 *   stepGate: (reqId: string, fault?: "none" | "unavailable" | "defective" | "abort") => Promise<{ state: "parked" | "done" }>,
 * }} WorkerdContext
 */

/**
 * Boot an isolated `workerd` instance with the built Worker and a migrated
 * local D1 SQLite database. Pass `{ harness: true }` to enable per-request
 * env overrides and D1 fault injection without restarting `workerd`.
 *
 * @param {{ vars?: Record<string, string>, harness?: boolean }} opts
 * @param {(ctx: WorkerdContext) => Promise<void>} fn
 */
export async function withWorkerd(opts, fn) {
  const { vars = {}, harness = false } = opts;
  const projectDir = mkdtempSync(path.join(os.tmpdir(), "authsu-workerd-"));
  const port = await pickPort();
  const origin = `http://127.0.0.1:${port}`;
  let stderr = "";
  /** @type {string | undefined} */
  let exitReason;

  copyFileSync(path.join(distDir, "index.js"), path.join(projectDir, "index.js"));
  copyFileSync(
    path.join(distDir, "authsu_worker_bg.wasm"),
    path.join(projectDir, "authsu_worker_bg.wasm"),
  );

  let main = "index.js";
  if (harness) {
    writeFileSync(path.join(projectDir, "harness.mjs"), buildHarnessSource(), "utf8");
    main = "harness.mjs";
  }

  const configPath = path.join(projectDir, "wrangler.json");
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        name: harness ? "authsu-harness" : "authsu",
        main,
        no_bundle: true,
        compatibility_date: "2026-10-18",
        d1_databases: [
          {
            binding: "DB",
            database_name: "authsu",
            database_id: "authsu-test",
          },
        ],
        vars: {
          API_ORIGIN: `http://localhost:${port}`,
          UI_ORIGIN: "http://localhost:3000",
          ...vars,
        },
      },
      null,
      2,
    ),
  );

  const child = spawn(
    workerd,
    ["serve", "--experimental", configPath, "-s", `http=127.0.0.1:${port}`],
    { cwd: projectDir, stdio: ["ignore", "pipe", "pipe"] },
  );

  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  child.once("exit", (code, signal) => {
    exitReason = `code=${code} signal=${signal} stderr=${stderr}`;
  });

  try {
    await waitReady(
      origin,
      () => exitReason,
      () => stderr,
    );
    // Trigger D1 sqlite file creation once, then apply the flat schema via node:sqlite.
    const unmigrated = await fetch(`${origin}/api/first-run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    assert.equal(unmigrated.status, 503);

    const dbPath = findD1SqliteFile(projectDir);
    const openDb = () => {
      const conn = new DatabaseSync(dbPath);
      conn.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
      return conn;
    };

    const db = openDb();
    try {
      db.exec(schemaSql);
      const tables = listUserTables(db);
      /** @type {WorkerdContext["request"]} */
      const request = (pathname, reqOpts = {}) => {
        /** @type {Record<string, string>} */
        const headers = { ...reqOpts.headers };
        if (reqOpts.env) {
          if (!harness) {
            throw new Error("Per-request env overrides require withWorkerd({ harness: true })");
          }
          headers[HEADER_ENV_OVERRIDE] = encodeEnvOverrides(reqOpts.env);
        }
        if (reqOpts.dbFault) {
          if (!harness) {
            throw new Error(
              "Per-request dbFault injection requires withWorkerd({ harness: true })",
            );
          }
          headers[HEADER_DB_FAULT] = reqOpts.dbFault;
        }
        if (reqOpts.reqId) {
          if (!harness) {
            throw new Error("Gated reqId concurrency requires withWorkerd({ harness: true })");
          }
          headers[HEADER_REQ_ID] = reqOpts.reqId;
        }
        return fetch(`${origin}${pathname}`, {
          method: reqOpts.method ?? "GET",
          headers,
          body: reqOpts.body ?? null,
        });
      };

      /** @type {WorkerdContext["setEnv"]} */
      const setEnv = async (overrides) => {
        if (!harness) {
          throw new Error("setEnv requires withWorkerd({ harness: true })");
        }
        const res = await fetch(`${origin}/__quint/env`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(overrides),
        });
        if (!res.ok) {
          throw new Error(`setEnv failed: ${res.status} ${await res.text()}`);
        }
      };

      /** @type {WorkerdContext["awaitGate"]} */
      const awaitGate = async (reqId) => {
        if (!harness) {
          throw new Error("awaitGate requires withWorkerd({ harness: true })");
        }
        const res = await fetch(`${origin}/__quint/await?req=${encodeURIComponent(reqId)}`, {
          method: "POST",
        });
        if (!res.ok) {
          throw new Error(`awaitGate(${reqId}) failed: ${res.status} ${await res.text()}`);
        }
        return /** @type {Promise<{ status: "parked" | "done" }>} */ (res.json());
      };

      /** @type {WorkerdContext["stepGate"]} */
      const stepGate = async (reqId, fault = "none") => {
        if (!harness) {
          throw new Error("stepGate requires withWorkerd({ harness: true })");
        }
        const res = await fetch(
          `${origin}/__quint/step?req=${encodeURIComponent(reqId)}&fault=${encodeURIComponent(fault)}`,
          { method: "POST" },
        );
        if (!res.ok) {
          throw new Error(`stepGate(${reqId}, ${fault}) failed: ${res.status} ${await res.text()}`);
        }
        return /** @type {Promise<{ state: "parked" | "done" }>} */ (res.json());
      };

      await fn({ origin, openDb, db, tables, request, setEnv, awaitGate, stepGate });
    } finally {
      db.close();
    }
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
    rmSync(projectDir, { recursive: true, force: true });
  }
}

/**
 * @param {DatabaseSync} db
 * @returns {string[]}
 */
export function listUserTables(db) {
  const rows = /** @type {{ name: string }[]} */ (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all()
  );
  return rows.map((r) => r.name);
}

/** @type {WeakMap<DatabaseSync, string[]>} */
const cachedTablesByDb = new WeakMap();

/** @type {WeakMap<DatabaseSync, Map<string, import("node:sqlite").StatementSync>>} */
const cachedSelectAllByDb = new WeakMap();

/**
 * Return cached user tables for a persistent `DatabaseSync` handle.
 * @param {DatabaseSync} db
 * @returns {string[]}
 */
function getCachedUserTables(db) {
  let tables = cachedTablesByDb.get(db);
  if (!tables) {
    tables = listUserTables(db);
    cachedTablesByDb.set(db, tables);
  }
  return tables;
}

/**
 * @param {DatabaseSync} db
 * @param {string} table
 * @returns {import("node:sqlite").StatementSync}
 */
function getSelectAllStmt(db, table) {
  let byTable = cachedSelectAllByDb.get(db);
  if (!byTable) {
    byTable = new Map();
    cachedSelectAllByDb.set(db, byTable);
  }
  let stmt = byTable.get(table);
  if (!stmt) {
    stmt = db.prepare(`SELECT * FROM "${table}"`);
    byTable.set(table, stmt);
  }
  return stmt;
}

/**
 * Clear every user table so a trace starts from an empty migrated D1 schema.
 * Accepts either a persistent `DatabaseSync` handle or an `openDb` factory.
 * @param {DatabaseSync | (() => DatabaseSync)} dbOrOpen
 * @param {string[] | undefined} [tables]
 */
export function wipeAllTables(dbOrOpen, tables) {
  const ownsDb = typeof dbOrOpen === "function";
  const db = ownsDb ? dbOrOpen() : dbOrOpen;
  try {
    const names = tables ?? (ownsDb ? listUserTables(db) : getCachedUserTables(db));
    db.exec("PRAGMA foreign_keys = OFF;");
    db.exec("BEGIN;");
    try {
      for (const table of names) {
        db.exec(`DELETE FROM "${table}";`);
      }
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    } finally {
      db.exec("PRAGMA foreign_keys = ON;");
    }
  } finally {
    if (ownsDb) {
      db.close();
    }
  }
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function serializeRow(value) {
  return JSON.stringify(value, (_k, v) => {
    if (typeof v === "bigint") return v.toString();
    if (v instanceof Uint8Array) return Array.from(v);
    return v;
  });
}

/**
 * Snapshot all user table rows (or a specified subset) so tests can verify
 * whether an HTTP request actually mutated D1. Accepts either a persistent
 * `DatabaseSync` handle (reusing cached table list and prepared statements)
 * or an `openDb` factory.
 *
 * @param {DatabaseSync | (() => DatabaseSync)} dbOrOpen
 * @param {string[] | undefined} [tables]
 * @returns {string}
 */
export function snapshotDb(dbOrOpen, tables) {
  const ownsDb = typeof dbOrOpen === "function";
  const db = ownsDb ? dbOrOpen() : dbOrOpen;
  try {
    const names = tables ?? (ownsDb ? listUserTables(db) : getCachedUserTables(db));
    /** @type {Record<string, string[]>} */
    const snap = {};
    for (const table of names) {
      const stmt = ownsDb ? db.prepare(`SELECT * FROM "${table}"`) : getSelectAllStmt(db, table);
      snap[table] = stmt.all().map(serializeRow).sort();
    }
    return JSON.stringify(snap);
  } finally {
    if (ownsDb) {
      db.close();
    }
  }
}

/**
 * Verify no 8-char sliding window of `secret` appears in response body or headers.
 * @param {Response} res
 * @param {string} bodyText
 * @param {string | null | undefined} secret
 * @param {string} [label]
 */
export function assertSecretNotLeaked(res, bodyText, secret, label = "secret") {
  if (!secret || secret.length < 8) {
    return;
  }
  let combined = bodyText;
  for (const [k, v] of res.headers.entries()) {
    combined += `\n${k}: ${v}`;
  }
  for (let start = 0; start + 8 <= secret.length; start += 4) {
    const slice = secret.slice(start, start + 8);
    assert.ok(!combined.includes(slice), `response leaked ${label} fragment ${slice}`);
  }
}

/**
 * @param {string} bodyText
 * @returns {unknown}
 */
export function tryParseJson(bodyText) {
  try {
    return JSON.parse(bodyText);
  } catch {
    return undefined;
  }
}
