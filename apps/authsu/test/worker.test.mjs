// @ts-check
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import net from "node:net";
import test from "node:test";
import { withWorkerd } from "./workerd-harness.mjs";

const VALID_FIRST_RUN_SECRET = "susu_inv_k3Jx9Qp-Zr2_LmN8vB5tYcD1fGhWaXeUoIiS7dTqA0E";
const TEST_HMAC_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";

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
    const noTypeRes = await fetch(`${origin}/api/first-run`, { method: "POST" });
    assert.equal(noTypeRes.status, 415);
    assert.deepEqual(await noTypeRes.json(), {
      error: {
        code: "unsupported_media_type",
        message: "request Content-Type must be application/json",
      },
    });

    const emptyRes = await fetch(`${origin}/api/first-run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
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
      const createdRes = await fetch(`${origin}/api/first-run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      const afterSecs = Math.floor(Date.now() / 1000);
      assert.equal(createdRes.status, 201);
      assert.deepEqual(await createdRes.json(), { status: "invitation_pending" });

      let db = openDb();
      try {
        const row =
          /** @type {{ id: string, label: string, created_at: number, expires_at: number }} */ (
            db
              .prepare(
                "SELECT i.id, i.label, s.created_at, s.expires_at FROM invitations i JOIN secrets s ON s.id = i.id AND s.kind = i.kind WHERE i.type = 'first_run'",
              )
              .get()
          );
        assert.ok(row, "expected promoted first_run invitation row");
        assert.equal(row.id.length, 36);
        assert.equal(row.id[14], "7", `expected UUIDv7 invitation id, got ${row.id}`);
        assert.equal(row.label, "First run: initial administrator");
        const hashPrefix = createHash("sha256")
          .update(VALID_FIRST_RUN_SECRET)
          .digest("hex")
          .slice(0, 32);
        assert.notEqual(
          row.id.replaceAll("-", ""),
          hashPrefix,
          "invitation id must not be derived from secret hash",
        );
        assert.ok(
          row.created_at >= beforeSecs - 2 && row.created_at <= afterSecs + 2,
          `expected created_at near [${beforeSecs}, ${afterSecs}], got ${row.created_at}`,
        );
        assert.equal(row.expires_at - row.created_at, 10 * 365 * 24 * 60 * 60);
      } finally {
        db.close();
      }

      // 2. Repeat POST -> 200 OK (idempotent).
      const pendingRes = await fetch(`${origin}/api/first-run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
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

      const acceptedRes = await fetch(`${origin}/api/first-run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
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

      const blockedRes = await fetch(`${origin}/api/first-run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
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
 * merged by Node's fetch client before reaching workerd. When `continueBody` is
 * given (with `Expect: 100-continue` in `rawRequest`), it is sent only after
 * `100 Continue` so an early rejection (such as 405) cannot race into EPIPE.
 * @param {number} port
 * @param {string} rawRequest
 * @param {string} [continueBody]
 * @returns {Promise<{ status: number, headers: Map<string, string>, body: string }>}
 */
function sendRawHttp(port, rawRequest, continueBody) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(rawRequest);
    });
    let raw = "";
    let continued = false;
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      raw += chunk;
      if (continueBody !== undefined && !continued) {
        const split = raw.indexOf("\r\n\r\n");
        if (split !== -1 && /^HTTP\/1\.\d 100\b/.test(raw.slice(0, split))) {
          continued = true;
          raw = raw.slice(split + 4);
          socket.write(continueBody);
        }
      }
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
    const okRes = await fetch(`${origin}/api/first-run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: smallBody,
    });
    assert.equal(okRes.status, 201);
    assert.deepEqual(await okRes.json(), { status: "invitation_pending" });

    const oversizedBody = "x".repeat((1 << 20) + 1);
    const tooLargeRes = await fetch(`${origin}/api/first-run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: oversizedBody,
    });
    assert.equal(tooLargeRes.status, 413);
    assert.deepEqual(await tooLargeRes.json(), {
      error: { code: "body_too_large", message: "request body is too large" },
    });

    // Use Expect: 100-continue so workerd's immediate 405 + Connection: close
    // never races against a 1 MiB raw socket write (EPIPE on Linux CI).
    const getTooLargeRes = await sendRawHttp(
      port,
      [
        "GET /api/first-run HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        `Content-Length: ${Buffer.byteLength(oversizedBody)}`,
        "Expect: 100-continue",
        "Connection: close",
        "",
        "",
      ].join("\r\n"),
      oversizedBody,
    );
    assert.equal(getTooLargeRes.status, 405);
    assert.deepEqual(JSON.parse(getTooLargeRes.body), {
      error: { code: "method_not_allowed", message: "method not allowed" },
    });
  });
});

/** @param {Buffer} x @param {Buffer} y @param {string} challengeB64 @param {string} name @param {string} email */
function buildFinishPayload(x, y, challengeB64, name, email) {
  const cose = Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
    x,
    Buffer.from([0x22, 0x58, 0x20]),
    y,
  ]);
  const credId = Buffer.from("workerd-cred-1");
  const rpHash = createHash("sha256").update("localhost").digest();
  const flags = Buffer.from([0x01 | 0x04 | 0x40]);
  const signCount = Buffer.alloc(4);
  const aaguid = Buffer.alloc(16);
  const idLen = Buffer.alloc(2);
  idLen.writeUInt16BE(credId.length, 0);
  const authData = Buffer.concat([rpHash, flags, signCount, aaguid, idLen, credId, cose]);
  const attLen =
    authData.length <= 255
      ? Buffer.from([0x58, authData.length])
      : Buffer.from([0x59, authData.length >> 8, authData.length & 0xff]);
  const att = Buffer.concat([
    Buffer.from([0xa3]),
    Buffer.from("\x63fmt\x64none\x67attStmt\xa0\x68authData", "binary"),
    attLen,
    authData,
  ]);
  const clientData = JSON.stringify({
    type: "webauthn.create",
    challenge: challengeB64,
    origin: "http://localhost:3000",
    crossOrigin: false,
  });
  const idB64 = credId.toString("base64url");
  return {
    invitationCode: VALID_FIRST_RUN_SECRET,
    name,
    email,
    orgName: "",
    credential: {
      id: idB64,
      rawId: idB64,
      type: "public-key",
      response: {
        clientDataJSON: Buffer.from(clientData).toString("base64url"),
        attestationObject: att.toString("base64url"),
        transports: ["internal", "usb", "internal"],
      },
      clientExtensionResults: {},
    },
  };
}

test("workerd node:crypto P-256 and Unicode NFC seams work end-to-end", async () => {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  assert.ok(jwk.x && jwk.y);
  const x = Buffer.from(jwk.x, "base64url");
  const y = Buffer.from(jwk.y, "base64url");

  await withWorkerd(
    {
      vars: {
        FIRST_RUN_SECRET: VALID_FIRST_RUN_SECRET,
        AUTH_HMAC_SECRET: TEST_HMAC_SECRET,
      },
    },
    async ({ origin, openDb }) => {
      const frRes = await fetch(`${origin}/api/first-run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      assert.equal(frRes.status, 201);

      // NFD name is rejected by V8 String.prototype.normalize("NFC").
      const nfdRes = await fetch(`${origin}/api/register/begin`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          invitationCode: VALID_FIRST_RUN_SECRET,
          name: "e\u0301mile",
          email: "emile@example.com",
        }),
      });
      assert.equal(nfdRes.status, 400);
      const nfdErr = /** @type {{ error: { code: string } }} */ (await nfdRes.json());
      assert.equal(nfdErr.error.code, "invalid_name");

      // NFC name succeeds and issues a real 73-byte challenge via node:crypto randomBytes.
      const beginRes = await fetch(`${origin}/api/register/begin`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          invitationCode: VALID_FIRST_RUN_SECRET,
          name: "\u00e9mile",
          email: "emile@example.com",
        }),
      });
      assert.equal(beginRes.status, 200);
      const beginBody = /** @type {{ publicKey: { challenge: string } }} */ (await beginRes.json());
      const challengeB64 = beginBody.publicKey.challenge;

      // Off-curve P-256 point is rejected by node:crypto createPublicKey.
      const badY = Buffer.from(y);
      badY[31] ^= 0x01;
      const badKeyRes = await fetch(`${origin}/api/register/finish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          buildFinishPayload(x, badY, challengeB64, "\u00e9mile", "emile@example.com"),
        ),
      });
      assert.equal(badKeyRes.status, 400);
      const badKeyErr = /** @type {{ error: { code: string } }} */ (await badKeyRes.json());
      assert.equal(badKeyErr.error.code, "invalid_credential");

      // Valid P-256 key is accepted and writes the NFC uppercased monogram.
      const okRes = await fetch(`${origin}/api/register/finish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          buildFinishPayload(x, y, challengeB64, "\u00e9mile", "emile@example.com"),
        ),
      });
      assert.equal(okRes.status, 201);
      const okBody = /** @type {{ userId: string, role: string }} */ (await okRes.json());
      assert.equal(okBody.role, "admin");

      const db = openDb();
      try {
        const row = /** @type {{ picture: string, role: string }} */ (
          db.prepare("SELECT picture, role FROM users WHERE id = ?").get(okBody.userId)
        );
        assert.equal(row.role, "admin");
        assert.equal(row.picture, "monogram:vermilion:\u00c9M");
      } finally {
        db.close();
      }
    },
  );
});

test("POST /api/pre-register enforces boundary limits, config independence, and live org offers in workerd", async () => {
  const boundCode = "susu_inv_edv2XbaMr24dSyI95lN8x7nAOloEjPObJbUYchtso2U";
  const recoveryCode = "susu_inv_CgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgo";
  const hashOf = (/** @type {string} */ token) => createHash("sha256").update(token).digest();

  // Intentionally omit AUTH_HMAC_SECRET to prove pre-register needs no challenge config.
  await withWorkerd(
    { vars: { FIRST_RUN_SECRET: VALID_FIRST_RUN_SECRET } },
    async ({ origin, openDb }) => {
      const getRes = await fetch(`${origin}/api/pre-register`, { method: "GET" });
      assert.equal(getRes.status, 405);
      assert.equal(getRes.headers.get("allow"), "POST");

      const plainRes = await fetch(`${origin}/api/pre-register`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: JSON.stringify({ invitationCode: VALID_FIRST_RUN_SECRET }),
      });
      assert.equal(plainRes.status, 415);

      // Unpromoted FIRST_RUN_SECRET -> 403.
      const unpromotedRes = await fetch(`${origin}/api/pre-register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ invitationCode: VALID_FIRST_RUN_SECRET }),
      });
      assert.equal(unpromotedRes.status, 403);
      assert.deepEqual(await unpromotedRes.json(), {
        error: { code: "invalid_invitation", message: "invitation token is not valid" },
      });

      // Promote first-run -> 200 {"org":null} even without AUTH_HMAC_SECRET.
      const frRes = await fetch(`${origin}/api/first-run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      assert.equal(frRes.status, 201);

      const baseBody = JSON.stringify({ invitationCode: VALID_FIRST_RUN_SECRET });
      const atLimitRes = await fetch(`${origin}/api/pre-register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: baseBody.padEnd(1024, " "),
      });
      assert.equal(atLimitRes.status, 200);
      assert.deepEqual(await atLimitRes.json(), { org: null });

      const overLimitRes = await fetch(`${origin}/api/pre-register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: baseBody.padEnd(1025, " "),
      });
      assert.equal(overLimitRes.status, 413);
      assert.deepEqual(await overLimitRes.json(), {
        error: { code: "body_too_large", message: "request body is too large" },
      });

      // Seed bound org invitation + active recovery token sharing susu_inv_ format.
      const orgId = "01930000-0000-7000-8000-000000000001";
      const founderId = "01930000-0000-7000-8000-000000000002";
      const invId = "01930000-0000-7000-8000-000000000010";
      const recoveryId = "01930000-0000-7000-8000-000000000050";
      const nowSecs = Math.floor(Date.now() / 1000);
      let db = openDb();
      try {
        db.prepare(
          "INSERT INTO orgs (id, kind, name, created_by, expires_at, created_at) VALUES (?, 'standard', 'Acme', ?, NULL, ?)",
        ).run(orgId, founderId, nowSecs - 60);
        db.prepare(
          "INSERT INTO users (id, user_handle, role, org_id, org_kind, created_at) VALUES (?, ?, 'admin', ?, 'standard', ?)",
        ).run(founderId, new Uint8Array(16).fill(0x99), orgId, nowSecs - 60);
        db.prepare(
          "INSERT INTO secrets (id, kind, hash, expires_at, created_at) VALUES (?, 'invitation', ?, ?, ?)",
        ).run(invId, hashOf(boundCode), nowSecs + 3600, nowSecs - 60);
        db.prepare(
          "INSERT INTO invitations (id, kind, type, label, num_invites) VALUES (?, 'invitation', 'member', '', 1)",
        ).run(invId);
        db.prepare(
          "INSERT INTO invitation_orgs (invitation_id, org_id, kind, role, created_at) VALUES (?, ?, 'standard', 'admin', ?)",
        ).run(invId, orgId, nowSecs - 60);
        db.prepare(
          "INSERT INTO secrets (id, kind, hash, expires_at, created_at) VALUES (?, 'recovery', ?, ?, ?)",
        ).run(recoveryId, hashOf(recoveryCode), nowSecs + 3600, nowSecs - 60);
        db.prepare(
          "INSERT INTO recovery_tokens (id, kind, target_user_id) VALUES (?, 'recovery', ?)",
        ).run(recoveryId, founderId);
      } finally {
        db.close();
      }

      const boundRes = await fetch(`${origin}/api/pre-register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ invitationCode: boundCode }),
      });
      assert.equal(boundRes.status, 200);
      const boundText = await boundRes.text();
      assert.equal(boundText, JSON.stringify({ org: { name: "Acme", role: "admin" } }));
      assert.ok(!boundText.includes(orgId), "pre-register must not leak org_id");

      db = openDb();
      try {
        db.prepare("UPDATE orgs SET name = 'Acme Renamed' WHERE id = ?").run(orgId);
      } finally {
        db.close();
      }

      const renamedRes = await fetch(`${origin}/api/pre-register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ invitationCode: boundCode }),
      });
      assert.equal(renamedRes.status, 200);
      assert.deepEqual(await renamedRes.json(), {
        org: { name: "Acme Renamed", role: "admin" },
      });

      const recoveryRes = await fetch(`${origin}/api/pre-register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ invitationCode: recoveryCode }),
      });
      assert.equal(recoveryRes.status, 403);
      assert.deepEqual(await recoveryRes.json(), {
        error: { code: "invalid_invitation", message: "invitation token is not valid" },
      });
    },
  );
});
