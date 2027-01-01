// @ts-check
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { withWorkerd } from "./workerd-harness.mjs";

const VALID_FIRST_RUN_SECRET = "susu_inv_k3Jx9Qp-Zr2_LmN8vB5tYcD1fGhWaXeUoIiS7dTqA0E";
const TEST_HMAC_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";

// Exact test-only PKCS#8 RSA-2048 signing key from the Go oracle:
// ~/code/authsu/internal/syncout/contract_test.go
const ORACLE_CONTRACT_KEY_DER =
  "MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC6lbbip9uVmgRj75gQslm3gzvarRtR" +
  "vhlPPms2PFrWam92j3ys4yCcRxp1_CERC63ySVNywcx-kLSU8k64bv2rx8j3gE7zJd8CXj4k9oPKFsju" +
  "EiHq9rnPTdE_ZAG17MBSOw3YlniBVENw6NVod9ho5YQXhsOlmaQmeTRPnAIWwXHwVPjmXFDJKq2UdZyE" +
  "kXlN3fUE_esC2nAoGAK5z23R1wIVtidTHxjHYAyaQs59qSj1zKNXdduXWRlnZW0CpFRuBoCP2p_aicy4" +
  "9EhkzAhtC-burVKr-XKu8e2-_4cSlAxtbyCDNLV53-_NIYbrq7Y6kuOKPvt9xboUPb0Rm7exAgMBAAEC" +
  "ggEATG5TslkMbCXhMobNBdnpQnExrYxHqp5yg7GP_XGPzFFhQ3HXooKPszS1NCuJ6A-eu6cp1dJpUFc6" +
  "geEYOhjNNPbr7ebTcGrNBY1Ra5bHuZrHyC4JUtSqnK7Fzm_K-5j11zl1nIlW57N6xN-7u8WMErwh9fkw" +
  "X7-mLFRuB0Zi3KrCSAIepMKYiQlLyIKCFasg-BhI-IUV8EFwLhlqVTFPE2UADDdiUKGehItd9-l4hEsL" +
  "VuPHRx2_2bDSfhy-hUqo9lxEuFWaxKSGOj4Je5eQ-XMvnLa5fFfeIG7ZpJrjxv2p2jLfa5-P359CeTvL" +
  "8dM42BaH5YztwY8f7seLNhYYmQKBgQDfCZvvd1JvGrXeKpRkss25LZFBk0uaAH26OBqrF_BOXA26jpSB" +
  "QzU7n_Id6USPhBlterWPietw0D0GxXlyK2lh1nAr-EDjp50pPyjWurkO8tuzovuxr6TvGgLxD9OEfe0A" +
  "Z4DjkTGC8mu4rfzdXe_wsFPWeSz4-9hmVCQFA2mvuwKBgQDWKPSD8TXjBR6xh6-lGUqLIhl2zrCYejIj" +
  "bshMt6yKxSSeimXror9cb_D4LUn-r66EhEWmIcBwKU273cHTRDurgISLlt9prFKgPs2jzrhSNVtZf1Ff" +
  "MnFddFmFZU1OQiwtwywvzNnzMxugTDAmvoIEGhdhyFeIbLX8XVU5D2wxgwKBgQDKNbMLi3nQQz4p2x7I" +
  "oRdE0RxFgJ5lVBao816ySbTTxj-oKMZY3y7vDNb86VUAbLqE-GCNb3RmxlTdw8GUkeksC7eNFbj27Sre" +
  "j2WeMJHBDMvFdHmPIfh90m5iUX_qOiTaXfyL1UI3P0QMnqmHpTf5VlPcOeZdIi-SrqwtY2e5KwKBgBUU" +
  "lPUD4k0FbP8Gnyh-M9M8OQtzzvhDVvob5oV-svI585_TebLXI0UDE9IqCxWRz3jl2EFBI0MnHaq3amPU" +
  "XJdGIEXpRPaO6tcxN2a_a29UJzjJCoZ3XadYU5OI5DIm21hp1MijvnRs_HQr67V0nTGwK8sJQGyCXuuH" +
  "eGMUfI7nAoGBANqYDqC2Gcw48cFNZMna-V3sxqYW1kspK9-eEDJSj7Bq8h-DSJ2LGO9DBcrn0P9l1mdC" +
  "zxRBnHpC3sp77Nn8uePUhZ8VFQDtQiAAsnikd2Qk_iPONSk5h9fLuvlkEjSEOIEFTIgMyYRl3RyUyZRC" +
  "2za5CsmpmJmPl6pC739OKBgO";

const ORACLE_MESSAGES_PATH = "/home/anil/code/authsu/internal/syncout/testdata/messages.json";

/** @param {Buffer} x @param {Buffer} y @param {string} challengeB64 @param {string} name @param {string} email */
function buildFinishPayload(x, y, challengeB64, name, email) {
  const cose = Buffer.concat([
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
    x,
    Buffer.from([0x22, 0x58, 0x20]),
    y,
  ]);
  const credId = Buffer.from("queue-cred-1");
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
        transports: ["internal"],
      },
      clientExtensionResults: {},
    },
  };
}

/** @param {string} jws */
function decodeClaims(jws) {
  const parts = jws.split(".");
  assert.equal(parts.length, 3, "expected compact 3-part JWS");
  return {
    header: JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")),
    claims: JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")),
  };
}

test("scheduled drain matches oracle messages.json wire contract byte-for-byte", async () => {
  if (!existsSync(ORACLE_MESSAGES_PATH)) {
    return;
  }
  const oracle = JSON.parse(readFileSync(ORACLE_MESSAGES_PATH, "utf8"));

  await withWorkerd(
    {
      harness: true,
      vars: {
        API_ORIGIN: "https://auth.susu.dev",
        OAUTH_SIGNING_KEY: ORACLE_CONTRACT_KEY_DER,
      },
    },
    async ({ origin, openDb }) => {
      const db = openDb();
      try {
        db.prepare(
          "INSERT INTO profile_pending (marker, subject_kind, subject_id) VALUES (1, 'user', '11111111-1111-4111-8111-111111111111')",
        ).run();
        db.prepare(
          "INSERT INTO profile_pending (marker, subject_kind, subject_id) VALUES (2, 'agent', '33333333-3333-4333-8333-333333333333')",
        ).run();
        db.prepare(
          "INSERT INTO profile_pending (marker, subject_kind, subject_id) VALUES (3, 'org', '22222222-2222-4222-8222-222222222222')",
        ).run();
      } finally {
        db.close();
      }

      const schedRes = await fetch(`${origin}/__quint/scheduled`, { method: "POST" });
      assert.equal(schedRes.status, 200);
      const schedBody = /** @type {{ results: { ok: boolean, error?: string }[] }} */ (
        await schedRes.json()
      );
      assert.deepEqual(schedBody.results, [{ ok: true }]);

      const queueRes = await fetch(`${origin}/__quint/queue`);
      const queueBody = /** @type {{ messages: { body: string, contentType: string }[] }} */ (
        await queueRes.json()
      );
      assert.equal(queueBody.messages.length, oracle.examples.length);
      for (let i = 0; i < oracle.examples.length; i++) {
        assert.equal(queueBody.messages[i].contentType, "text");
        assert.equal(
          queueBody.messages[i].body,
          oracle.examples[i].jws,
          `JWS mismatch for oracle example ${oracle.examples[i].name}`,
        );
      }

      const checkDb = openDb();
      try {
        const left = /** @type {{ n: number }} */ (
          checkDb.prepare("SELECT count(*) AS n FROM profile_pending").get()
        );
        assert.equal(left.n, 0);
      } finally {
        checkDb.close();
      }
    },
  );
});

test("register/finish emits direct waitUntil sends and scheduled recovers queue failures", async () => {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  assert.ok(jwk.x && jwk.y);
  const x = Buffer.from(jwk.x, "base64url");
  const y = Buffer.from(jwk.y, "base64url");

  await withWorkerd(
    {
      harness: true,
      vars: {
        FIRST_RUN_SECRET: VALID_FIRST_RUN_SECRET,
        AUTH_HMAC_SECRET: TEST_HMAC_SECRET,
        OAUTH_SIGNING_KEY: ORACLE_CONTRACT_KEY_DER,
      },
    },
    async ({ origin, openDb }) => {
      const frRes = await fetch(`${origin}/api/first-run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      assert.equal(frRes.status, 201);

      const beginRes = await fetch(`${origin}/api/register/begin`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          invitationCode: VALID_FIRST_RUN_SECRET,
          name: "Alice",
          email: "alice@example.com",
        }),
      });
      assert.equal(beginRes.status, 200);
      const {
        publicKey: { challenge },
      } = /** @type {{ publicKey: { challenge: string } }} */ (await beginRes.json());

      // Inject queue failures so direct waitUntil delivery fails while HTTP stays 201.
      await fetch(`${origin}/__quint/queue/reset`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ failNext: 2 }),
      });

      const finishRes = await fetch(`${origin}/api/register/finish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildFinishPayload(x, y, challenge, "Alice", "alice@example.com")),
      });
      assert.equal(finishRes.status, 201);
      const { userId } = /** @type {{ userId: string }} */ (await finishRes.json());

      // Flush detached waitUntil tasks: both failed and left markers pending.
      const waitRes = await fetch(`${origin}/__quint/waituntil`, { method: "POST" });
      assert.equal(waitRes.status, 200);
      const waitBody = /** @type {{ results: { ok: boolean, error?: string }[] }} */ (
        await waitRes.json()
      );
      assert.equal(waitBody.results.length, 2);
      assert.deepEqual(
        waitBody.results,
        [{ ok: true }, { ok: true }],
        "direct waitUntil tasks must absorb queue failures cleanly",
      );

      let db = openDb();
      try {
        const pendingCount = /** @type {{ n: number }} */ (
          db.prepare("SELECT count(*) AS n FROM profile_pending").get()
        );
        assert.equal(pendingCount.n, 2, "failed direct sends must leave markers pending");
      } finally {
        db.close();
      }

      // Scheduled drain retries and delivers both user and org with local dev audience.
      const schedRes = await fetch(`${origin}/__quint/scheduled`, { method: "POST" });
      const schedBody = /** @type {{ results: { ok: boolean }[] }} */ (await schedRes.json());
      assert.deepEqual(schedBody.results, [{ ok: true }]);

      const queueRes = await fetch(`${origin}/__quint/queue`);
      const queueBody = /** @type {{ messages: { body: string, contentType: string }[] }} */ (
        await queueRes.json()
      );
      assert.equal(queueBody.messages.length, 2);
      const decoded = queueBody.messages.map((m) => {
        assert.equal(m.contentType, "text");
        return decodeClaims(m.body);
      });
      const kinds = decoded.map((d) => d.claims.kind).sort();
      assert.deepEqual(kinds, ["org", "user"]);
      const userMsg = decoded.find((d) => d.claims.kind === "user");
      assert.ok(userMsg);
      assert.equal(userMsg.claims.id, userId);
      assert.equal(userMsg.claims.typ, "authsu.change");
      assert.equal(userMsg.claims.v, 2);
      assert.equal(userMsg.claims.aud, "http://localhost:9894");
      assert.equal(userMsg.header.alg, "RS256");
      assert.equal(userMsg.header.kid, "lUrNZ_imvj0");

      db = openDb();
      try {
        const pendingCount = /** @type {{ n: number }} */ (
          db.prepare("SELECT count(*) AS n FROM profile_pending").get()
        );
        assert.equal(pendingCount.n, 0, "scheduled drain must clear delivered markers");
      } finally {
        db.close();
      }
    },
  );
});

test("scheduled drain fails loudly when OAUTH_SIGNING_KEY is missing", async () => {
  await withWorkerd(
    {
      harness: true,
      vars: {
        API_ORIGIN: "https://auth.susu.dev",
      },
    },
    async ({ origin, openDb }) => {
      const db = openDb();
      try {
        db.prepare(
          "INSERT INTO profile_pending (marker, subject_kind, subject_id) VALUES (1, 'user', '11111111-1111-4111-8111-111111111111')",
        ).run();
      } finally {
        db.close();
      }

      const schedRes = await fetch(`${origin}/__quint/scheduled`, { method: "POST" });
      const schedBody = /** @type {{ results: { ok: boolean, error?: string }[] }} */ (
        await schedRes.json()
      );
      assert.equal(schedBody.results.length, 1);
      assert.equal(schedBody.results[0].ok, false);
      assert.match(schedBody.results[0].error ?? "", /1 failed/);

      const queueRes = await fetch(`${origin}/__quint/queue`);
      const queueBody = /** @type {{ messages: unknown[] }} */ (await queueRes.json());
      assert.equal(queueBody.messages.length, 0);

      const checkDb = openDb();
      try {
        const pending = /** @type {{ n: number }} */ (
          checkDb.prepare("SELECT count(*) AS n FROM profile_pending").get()
        );
        assert.equal(pending.n, 1);
      } finally {
        checkDb.close();
      }
    },
  );
});
