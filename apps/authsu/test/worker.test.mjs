// @ts-check
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
import test from "node:test";
import { fileURLToPath } from "node:url";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(appDir, "dist");
const schemaSql = readFileSync(path.join(appDir, "migrations/0001_schema.sql"), "utf8");
const VALID_FIRST_RUN_SECRET = "susu_inv_k3Jx9Qp-Zr2_LmN8vB5tYcD1fGhWaXeUoIiS7dTqA0E";

/** @type {string} */
const workerd = createRequire(import.meta.url)("workerd").default;

/** @returns {Promise<number>} */
function pickPort() {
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
 */
async function waitReady(origin, stopped) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const reason = stopped();
    if (reason) throw new Error(`workerd exited before ready: ${reason}`);
    try {
      const res = await fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch {
      // Retry until ready.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for workerd at ${origin}/healthz`);
}

/**
 * Locate the local D1 SQLite database file created by workerd inside `projectDir`.
 * @param {string} projectDir
 * @returns {string}
 */
function findD1SqliteFile(projectDir) {
  const d1Dir = path.join(projectDir, ".cloudflare/state/workerd/v1/d1/D1Database");
  const files = readdirSync(d1Dir).filter(
    (name) => name.endsWith(".sqlite") && name !== "metadata.sqlite",
  );
  assert.equal(files.length, 1, `expected 1 D1 sqlite file in ${d1Dir}, got ${files.join(", ")}`);
  return path.join(d1Dir, files[0]);
}

/**
 * Run a callback against an isolated workerd instance with its own local D1 database.
 * @param {Record<string, string>} vars
 * @param {(ctx: { origin: string, openDb: () => DatabaseSync }) => Promise<void>} fn
 */
async function withWorkerd(vars, fn) {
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
  const configPath = path.join(projectDir, "wrangler.json");
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        name: "authsu",
        main: "index.js",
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
    await waitReady(origin, () => exitReason);
    // Trigger D1 file creation once, then apply the flat schema directly via node:sqlite.
    const unmigrated = await fetch(`${origin}/api/first-run`);
    assert.equal(unmigrated.status, 503);

    const dbPath = findD1SqliteFile(projectDir);
    const openDb = () => {
      const db = new DatabaseSync(dbPath);
      db.exec("PRAGMA foreign_keys = ON;");
      return db;
    };

    const db = openDb();
    try {
      db.exec(schemaSql);
    } finally {
      db.close();
    }

    await fn({ origin, openDb });
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
    rmSync(projectDir, { recursive: true, force: true });
  }
}

test("built Worker boots in workerd with local D1 and handles /healthz, CORS, and unknown routes", async () => {
  await withWorkerd({}, async ({ origin }) => {
    const okRes = await fetch(`${origin}/healthz`);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(okRes.headers.get("cache-control"), "no-store");
    assert.deepEqual(await okRes.json(), { status: "ok" });

    const methodRes = await fetch(`${origin}/healthz`, { method: "POST" });
    assert.equal(methodRes.status, 405);
    assert.equal(methodRes.headers.get("allow"), "GET");
    assert.deepEqual(await methodRes.json(), {
      error: { code: "method_not_allowed", message: "method not allowed" },
    });

    const missingRes = await fetch(`${origin}/does-not-exist`);
    assert.equal(missingRes.status, 404);
    assert.deepEqual(await missingRes.json(), {
      error: { code: "not_found", message: "no such route" },
    });

    const firstRunMethodRes = await fetch(`${origin}/api/first-run`, { method: "POST" });
    assert.equal(firstRunMethodRes.status, 405);
    assert.equal(firstRunMethodRes.headers.get("allow"), "GET");

    const preflightRes = await fetch(`${origin}/api/first-run`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:3000",
        "Access-Control-Request-Method": "GET",
      },
    });
    assert.equal(preflightRes.status, 204);
    assert.equal(preflightRes.headers.get("access-control-allow-origin"), "http://localhost:3000");
    assert.equal(preflightRes.headers.get("access-control-allow-credentials"), "true");
    assert.equal(preflightRes.headers.get("access-control-allow-methods"), "GET");

    // Empty migrated DB with no FIRST_RUN_SECRET -> missing_secret.
    const emptyRes = await fetch(`${origin}/api/first-run`);
    assert.equal(emptyRes.status, 200);
    assert.equal(emptyRes.headers.get("cache-control"), "no-store");
    assert.deepEqual(await emptyRes.json(), { status: "missing_secret" });
  });
});

test("GET /api/first-run transitions through pending, blocked, and accepted against real D1", async () => {
  await withWorkerd({ FIRST_RUN_SECRET: VALID_FIRST_RUN_SECRET }, async ({ origin, openDb }) => {
    // 1. Empty DB + valid FIRST_RUN_SECRET -> invitation_pending.
    const pendingRes = await fetch(`${origin}/api/first-run`);
    assert.equal(pendingRes.status, 200);
    assert.deepEqual(await pendingRes.json(), { status: "invitation_pending" });

    // 2. Non-first-run invitation without users -> 409 first_run_blocked.
    let db = openDb();
    try {
      db.prepare(
        "INSERT INTO secrets (id, kind, hash, expires_at, created_at) VALUES (?, 'invitation', ?, 2000000000, 1700000000)",
      ).run("01930000-0000-7000-8000-000000000001", new Uint8Array(32).fill(1));
      db.prepare(
        "INSERT INTO invitations (id, kind, type, label, num_invites) VALUES (?, 'invitation', 'member', '', 1)",
      ).run("01930000-0000-7000-8000-000000000001");
    } finally {
      db.close();
    }

    const blockedRes = await fetch(`${origin}/api/first-run`);
    assert.equal(blockedRes.status, 409);
    assert.deepEqual(await blockedRes.json(), {
      error: {
        code: "first_run_blocked",
        message: "first-run setup cannot finish with this database: wipe it and redeploy",
      },
    });

    // 3. First-run invitation exists without users -> invitation_pending.
    db = openDb();
    try {
      db.prepare(
        "INSERT INTO secrets (id, kind, hash, expires_at, created_at) VALUES (?, 'invitation', ?, 2000000000, 1700000000)",
      ).run("01930000-0000-7000-8000-000000000002", new Uint8Array(32).fill(2));
      db.prepare(
        "INSERT INTO invitations (id, kind, type, label, num_invites) VALUES (?, 'invitation', 'first_run', '', 1)",
      ).run("01930000-0000-7000-8000-000000000002");
    } finally {
      db.close();
    }

    const firstRunInvRes = await fetch(`${origin}/api/first-run`);
    assert.equal(firstRunInvRes.status, 200);
    assert.deepEqual(await firstRunInvRes.json(), { status: "invitation_pending" });

    // 4. User account exists -> invitation_accepted.
    db = openDb();
    try {
      db.prepare(
        "INSERT INTO orgs (id, kind, name, created_by, expires_at, created_at) VALUES (?, 'standard', 'Test Org', ?, NULL, 1700000000)",
      ).run("01930000-0000-7000-8000-000000000010", "01930000-0000-7000-8000-000000000020");
      db.prepare(
        "INSERT INTO users (id, user_handle, role, org_id, org_kind, created_at) VALUES (?, ?, 'admin', ?, 'standard', 1700000000)",
      ).run(
        "01930000-0000-7000-8000-000000000020",
        new Uint8Array(16).fill(0x42),
        "01930000-0000-7000-8000-000000000010",
      );
    } finally {
      db.close();
    }

    const acceptedRes = await fetch(`${origin}/api/first-run`);
    assert.equal(acceptedRes.status, 200);
    assert.deepEqual(await acceptedRes.json(), { status: "invitation_accepted" });
  });
});

/**
 * Send a raw HTTP/1.1 request over TCP so duplicate wire header lines are not
 * merged by Node's fetch client before reaching workerd.
 * @param {number} port
 * @param {string} rawRequest
 * @returns {Promise<{ status: number, headers: Map<string, string>, body: string }>}
 */
function sendRawHttp(port, rawRequest) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(rawRequest);
    });
    let raw = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      raw += chunk;
    });
    socket.on("error", reject);
    socket.on("end", () => {
      const split = raw.indexOf("\r\n\r\n");
      if (split === -1) {
        reject(new Error(`Malformed HTTP response: ${raw}`));
        return;
      }
      const headLines = raw.slice(0, split).split("\r\n");
      const statusMatch = /^HTTP\/1\.\d (\d{3})/.exec(headLines[0] ?? "");
      if (!statusMatch) {
        reject(new Error(`Malformed status line: ${headLines[0]}`));
        return;
      }
      const headers = new Map();
      for (const line of headLines.slice(1)) {
        const colon = line.indexOf(":");
        if (colon === -1) continue;
        const name = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim();
        headers.set(name, headers.has(name) ? `${headers.get(name)}, ${value}` : value);
      }
      resolve({ status: Number(statusMatch[1]), headers, body: raw.slice(split + 4) });
    });
  });
}

test("duplicate wire headers sent to workerd do not bypass CORS Origin checks", async () => {
  await withWorkerd({}, async ({ origin }) => {
    const port = Number(new URL(origin).port);

    // Two identical allowed Origin lines: workerd combines them with ", ", and the
    // Worker refuses to treat the merged value as a valid allowed origin.
    const dupGet = await sendRawHttp(
      port,
      [
        "GET /healthz HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        "Origin: http://localhost:3000",
        "Origin: http://localhost:3000",
        "Connection: close",
        "",
        "",
      ].join("\r\n"),
    );
    assert.equal(dupGet.status, 200);
    assert.equal(dupGet.headers.get("access-control-allow-origin"), undefined);
    assert.equal(dupGet.headers.get("access-control-allow-credentials"), undefined);
    assert.equal(dupGet.headers.get("vary"), "Origin");

    // Mixed allowed + attacker Origin on a preflight must not receive 204 CORS grant.
    const dupPreflight = await sendRawHttp(
      port,
      [
        "OPTIONS /api/first-run HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        "Origin: http://localhost:3000",
        "Origin: https://evil.example",
        "Access-Control-Request-Method: GET",
        "Connection: close",
        "",
        "",
      ].join("\r\n"),
    );
    assert.equal(dupPreflight.status, 405);
    assert.equal(dupPreflight.headers.get("access-control-allow-origin"), undefined);
    assert.equal(dupPreflight.headers.get("access-control-allow-credentials"), undefined);
  });
});

test("GET /api/first-run enforces the 1 MiB body limit in workerd", async () => {
  await withWorkerd({ FIRST_RUN_SECRET: VALID_FIRST_RUN_SECRET }, async ({ origin }) => {
    const port = Number(new URL(origin).port);

    const smallBody = "x".repeat(4096);
    const okRes = await sendRawHttp(
      port,
      [
        "GET /api/first-run HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        `Content-Length: ${Buffer.byteLength(smallBody)}`,
        "Connection: close",
        "",
        smallBody,
      ].join("\r\n"),
    );
    assert.equal(okRes.status, 200);
    assert.deepEqual(JSON.parse(okRes.body), { status: "invitation_pending" });

    const oversizedBody = "x".repeat((1 << 20) + 1);
    const tooLargeRes = await sendRawHttp(
      port,
      [
        "GET /api/first-run HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        `Content-Length: ${Buffer.byteLength(oversizedBody)}`,
        "Connection: close",
        "",
        oversizedBody,
      ].join("\r\n"),
    );
    assert.equal(tooLargeRes.status, 413);
    assert.deepEqual(JSON.parse(tooLargeRes.body), {
      error: { code: "body_too_large", message: "request body is too large" },
    });

    const postTooLargeRes = await sendRawHttp(
      port,
      [
        "POST /api/first-run HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        "Content-Type: application/json",
        `Content-Length: ${Buffer.byteLength(oversizedBody)}`,
        "Connection: close",
        "",
        oversizedBody,
      ].join("\r\n"),
    );
    assert.equal(postTooLargeRes.status, 405);
    assert.deepEqual(JSON.parse(postTooLargeRes.body), {
      error: { code: "method_not_allowed", message: "method not allowed" },
    });
  });
});
