// @ts-check
import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import { withWorkerd } from "./workerd-harness.mjs";

const VALID_FIRST_RUN_SECRET = "susu_inv_k3Jx9Qp-Zr2_LmN8vB5tYcD1fGhWaXeUoIiS7dTqA0E";

test("built Worker boots in workerd with local D1 and handles /healthz, CORS, and unknown routes", async () => {
  await withWorkerd({ vars: {} }, async ({ origin }) => {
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

    const firstRunMethodRes = await fetch(`${origin}/api/first-run`, { method: "GET" });
    assert.equal(firstRunMethodRes.status, 405);
    assert.equal(firstRunMethodRes.headers.get("allow"), "POST");

    const preflightRes = await fetch(`${origin}/api/first-run`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:3000",
        "Access-Control-Request-Method": "POST",
      },
    });
    assert.equal(preflightRes.status, 204);
    assert.equal(preflightRes.headers.get("access-control-allow-origin"), "http://localhost:3000");
    assert.equal(preflightRes.headers.get("access-control-allow-credentials"), "true");
    assert.equal(preflightRes.headers.get("access-control-allow-methods"), "POST");

    // Empty migrated DB with no FIRST_RUN_SECRET -> 500 missing_secret.
    const emptyRes = await fetch(`${origin}/api/first-run`, { method: "POST" });
    assert.equal(emptyRes.status, 500);
    assert.equal(emptyRes.headers.get("cache-control"), "no-store");
    assert.deepEqual(await emptyRes.json(), {
      error: {
        code: "missing_secret",
        message: "FIRST_RUN_SECRET is missing or invalid",
      },
    });
  });
});

test("POST /api/first-run promotes once and transitions through pending, blocked, and accepted", async () => {
  await withWorkerd(
    { vars: { FIRST_RUN_SECRET: VALID_FIRST_RUN_SECRET } },
    async ({ origin, openDb }) => {
      // 1. Empty DB + valid FIRST_RUN_SECRET -> 201 Created, promotes once with real timestamps.
      const beforeSecs = Math.floor(Date.now() / 1000);
      const createdRes = await fetch(`${origin}/api/first-run`, { method: "POST" });
      const afterSecs = Math.floor(Date.now() / 1000);
      assert.equal(createdRes.status, 201);
      assert.deepEqual(await createdRes.json(), { status: "invitation_pending" });

      let db = openDb();
      try {
        const row = /** @type {{ created_at: number, expires_at: number }} */ (
          db
            .prepare(
              "SELECT s.created_at, s.expires_at FROM invitations i JOIN secrets s ON s.id = i.id AND s.kind = i.kind WHERE i.type = 'first_run'",
            )
            .get()
        );
        assert.ok(row, "expected promoted first_run invitation row");
        assert.ok(
          row.created_at >= beforeSecs - 2 && row.created_at <= afterSecs + 2,
          `expected created_at near [${beforeSecs}, ${afterSecs}], got ${row.created_at}`,
        );
        assert.equal(row.expires_at - row.created_at, 10 * 365 * 24 * 60 * 60);
      } finally {
        db.close();
      }

      // 2. Repeat POST -> 200 OK (idempotent).
      const pendingRes = await fetch(`${origin}/api/first-run`, { method: "POST" });
      assert.equal(pendingRes.status, 200);
      assert.deepEqual(await pendingRes.json(), { status: "invitation_pending" });

      // 3. User account exists -> 409 invitation_accepted.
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

      const acceptedRes = await fetch(`${origin}/api/first-run`, { method: "POST" });
      assert.equal(acceptedRes.status, 409);
      assert.deepEqual(await acceptedRes.json(), {
        error: {
          code: "invitation_accepted",
          message: "first-run setup has already completed",
        },
      });
    },
  );

  await withWorkerd(
    { vars: { FIRST_RUN_SECRET: VALID_FIRST_RUN_SECRET } },
    async ({ origin, openDb }) => {
      // Non-first-run invitation without users -> 409 first_run_blocked.
      const db = openDb();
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

      const blockedRes = await fetch(`${origin}/api/first-run`, { method: "POST" });
      assert.equal(blockedRes.status, 409);
      assert.deepEqual(await blockedRes.json(), {
        error: {
          code: "first_run_blocked",
          message: "first-run setup cannot finish with this database: wipe it and redeploy",
        },
      });
    },
  );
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
  await withWorkerd({ vars: {} }, async ({ origin }) => {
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

test("POST /api/first-run enforces the 1 MiB body limit in workerd", async () => {
  await withWorkerd({ vars: { FIRST_RUN_SECRET: VALID_FIRST_RUN_SECRET } }, async ({ origin }) => {
    const port = Number(new URL(origin).port);

    const smallBody = "x".repeat(4096);
    const okRes = await sendRawHttp(
      port,
      [
        "POST /api/first-run HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        `Content-Length: ${Buffer.byteLength(smallBody)}`,
        "Connection: close",
        "",
        smallBody,
      ].join("\r\n"),
    );
    assert.equal(okRes.status, 201);
    assert.deepEqual(JSON.parse(okRes.body), { status: "invitation_pending" });

    const oversizedBody = "x".repeat((1 << 20) + 1);
    const tooLargeRes = await sendRawHttp(
      port,
      [
        "POST /api/first-run HTTP/1.1",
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

    const getTooLargeRes = await sendRawHttp(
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
    assert.equal(getTooLargeRes.status, 405);
    assert.deepEqual(JSON.parse(getTooLargeRes.body), {
      error: { code: "method_not_allowed", message: "method not allowed" },
    });
  });
});
