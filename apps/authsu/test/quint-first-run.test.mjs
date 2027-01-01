// @ts-check
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { availableParallelism } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  formatJson,
  loadTraces,
  replayTrace,
  requirePick,
  summarizeTraces,
  unwrapOption,
} from "./quint-connect/index.mjs";
import {
  assertSecretNotLeaked,
  sha256,
  snapshotDb,
  testUuid,
  tryParseJson,
  wipeAllTables,
  withWorkerd,
} from "./workerd-harness.mjs";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cachedTracesDir = path.join(appDir, "target/quint-traces/first_run");

const EXPECTED_TTL_SECS = 10 * 365 * 24 * 60 * 60;

/**
 * Unique, deterministic canonical `susu_inv_` tokens for each `SecretConfig`
 * variant. Applied via `ctx.setEnv` so `setSecretConfig` never restarts `workerd`
 * and takes effect lazily when `first_run_secret()` runs.
 * @type {Record<string, string | null>}
 */
const SECRET_VALUES = {
  unset: null,
  malformed: "not-a-valid-token",
  tok_a: `susu_inv_${Buffer.alloc(32, 0x0a).toString("base64url")}`,
  tok_b: `susu_inv_${Buffer.alloc(32, 0x0b).toString("base64url")}`,
};

const REQUIRED_ACTIONS = [
  "startFirstRun",
  "finishFirstRunRead",
  "finishFirstRunPromote",
  "finishFirstRunReRead",
  "failFirstRunStep",
  "setSecretConfig",
  "seedOtherInvitation",
  "redeemPromotedFirstRunInvitation",
  "registerUserFromOtherInvitation",
  "sweepInvitationsAfterSetup",
  "wipeDatabase",
];

const REQUIRED_OUTCOMES = [
  "RespCreated",
  "RespOk",
  "RespMisconfigured",
  "RespConflict:ConflictAccepted",
  "RespConflict:ConflictBlocked",
  "RespStoreError:ErrCheckFailed",
  "RespStoreError:ErrInternalRedacted",
];

/**
 * @param {unknown} resp
 * @returns {string | undefined}
 */
function outcomeKey(resp) {
  if (!resp || typeof resp !== "object" || !("tag" in resp)) {
    return undefined;
  }
  const r = /** @type {{ tag: string, value?: unknown }} */ (resp);
  if (r.tag === "RespNone") {
    return undefined;
  }
  if (r.tag === "RespConflict" && r.value && typeof r.value === "object" && "tag" in r.value) {
    return `RespConflict:${String(/** @type {{ tag: string }} */ (r.value).tag)}`;
  }
  if (r.tag === "RespStoreError" && r.value && typeof r.value === "object" && "code" in r.value) {
    const code = /** @type {{ code?: { tag?: string } }} */ (r.value).code;
    if (code?.tag) {
      return `RespStoreError:${code.tag}`;
    }
  }
  return r.tag;
}

/**
 * @typedef {{
 *   hasUsers: boolean,
 *   hasInvitations: boolean,
 *   hasOtherInvitation: boolean,
 *   hasFirstRunInvitation: boolean,
 *   firstRunRows: {
 *     id: string,
 *     type: string,
 *     num_invites: number,
 *     uses: number,
 *     hash: Uint8Array,
 *     created_at: number,
 *     expires_at: number,
 *     revoked_at: number | null,
 *   }[],
 * }} ObservedDbState
 */

/**
 * Prepare the `first_run.qnt` DB projection and mutation statements once per
 * shard's persistent SQLite handle.
 * @param {import("node:sqlite").DatabaseSync} db
 */
function prepareDbStatements(db) {
  return {
    countUsers: db.prepare("SELECT count(*) AS c FROM users"),
    countInvitations: db.prepare("SELECT count(*) AS c FROM invitations"),
    countOtherInvitations: db.prepare(
      "SELECT count(*) AS c FROM invitations WHERE type <> 'first_run'",
    ),
    selectFirstRunRows: db.prepare(
      `SELECT i.id, i.type, i.num_invites, i.uses, s.hash, s.created_at, s.expires_at, s.revoked_at
       FROM invitations i
       JOIN secrets s ON s.id = i.id AND s.kind = i.kind
       WHERE i.type = 'first_run'
       ORDER BY i.id`,
    ),
    insertSecret: db.prepare(
      "INSERT INTO secrets (id, kind, hash, expires_at, created_at) VALUES (?, 'invitation', ?, 2000000000, 1700000000)",
    ),
    insertOtherInvitation: db.prepare(
      "INSERT INTO invitations (id, kind, type, label, num_invites) VALUES (?, 'invitation', 'member', '', 1)",
    ),
    redeemFirstRun: db.prepare(
      "UPDATE invitations SET uses = uses + 1 WHERE type = 'first_run' AND uses < num_invites",
    ),
    insertFirstOrg: db.prepare(
      "INSERT INTO orgs (id, kind, name, created_by, expires_at, created_at) VALUES (?, 'standard', 'First Org', ?, NULL, 1700000000)",
    ),
    insertAdminUser: db.prepare(
      "INSERT INTO users (id, user_handle, role, org_id, org_kind, created_at) VALUES (?, ?, 'admin', ?, 'standard', 1700000000)",
    ),
    registerOther: db.prepare(
      "UPDATE invitations SET uses = uses + 1 WHERE type <> 'first_run' AND uses < num_invites",
    ),
    insertOtherOrg: db.prepare(
      "INSERT INTO orgs (id, kind, name, created_by, expires_at, created_at) VALUES (?, 'standard', 'Other Org', ?, NULL, 1700000000)",
    ),
    insertMemberUser: db.prepare(
      "INSERT INTO users (id, user_handle, role, org_id, org_kind, created_at) VALUES (?, ?, 'member', ?, 'standard', 1700000000)",
    ),
    sweepInvitations: db.prepare("DELETE FROM invitations"),
    sweepInvitationSecrets: db.prepare("DELETE FROM secrets WHERE kind = 'invitation'"),
  };
}

/**
 * Read the actual `first_run.qnt` DB projection from the shard's cached statements.
 * @param {ReturnType<typeof prepareDbStatements>} stmts
 * @returns {ObservedDbState}
 */
function readObservedDb(stmts) {
  const userCount = Number(/** @type {{ c: number }} */ (stmts.countUsers.get()).c);
  const invCount = Number(/** @type {{ c: number }} */ (stmts.countInvitations.get()).c);
  const otherCount = Number(/** @type {{ c: number }} */ (stmts.countOtherInvitations.get()).c);
  const firstRunRows = /** @type {ObservedDbState["firstRunRows"]} */ (
    stmts.selectFirstRunRows.all()
  );
  return {
    hasUsers: userCount > 0,
    hasInvitations: invCount > 0,
    hasOtherInvitation: otherCount > 0,
    hasFirstRunInvitation: firstRunRows.length > 0,
    firstRunRows,
  };
}

/**
 * @param {unknown} secretConfig
 * @returns {string}
 */
function secretKeyFromVariant(secretConfig) {
  assert.ok(secretConfig && typeof secretConfig === "object" && "tag" in secretConfig);
  const v = /** @type {{ tag: string, value?: unknown }} */ (secretConfig);
  switch (v.tag) {
    case "SecretUnset":
      return "unset";
    case "SecretMalformed":
      return "malformed";
    case "SecretValidToken": {
      if (typeof v.value !== "string" || !Object.hasOwn(SECRET_VALUES, v.value)) {
        throw new Error(`Unknown SecretValidToken value: ${String(v.value)}`);
      }
      return v.value;
    }
    default:
      throw new Error(`Unknown SecretConfig variant: ${v.tag}`);
  }
}

/**
 * @param {unknown} methodVariant
 * @returns {string}
 */
function httpMethodFromVariant(methodVariant) {
  assert.ok(methodVariant && typeof methodVariant === "object" && "tag" in methodVariant);
  const v = /** @type {{ tag: string }} */ (methodVariant);
  switch (v.tag) {
    case "MethodGet":
      return "GET";
    case "MethodPost":
      return "POST";
    case "MethodPut":
      return "PUT";
    case "MethodDelete":
      return "DELETE";
    case "MethodHead":
      return "HEAD";
    case "MethodPatch":
      return "PATCH";
    case "MethodOptions":
      return "OPTIONS";
    default:
      throw new Error(`Unknown HttpMethod variant: ${v.tag}`);
  }
}

/**
 * @param {unknown} faultVariant
 * @returns {"unavailable" | "defective"}
 */
function faultFromVariant(faultVariant) {
  assert.ok(faultVariant && typeof faultVariant === "object" && "tag" in faultVariant);
  const v = /** @type {{ tag: string }} */ (faultVariant);
  switch (v.tag) {
    case "FaultUnavailable":
      return "unavailable";
    case "FaultDefective":
      return "defective";
    default:
      throw new Error(`Unknown StoreFault variant: ${v.tag}`);
  }
}

/**
 * @param {ObservedDbState} actual
 * @param {Record<string, unknown>} expectedDb
 */
function assertDbMatches(actual, expectedDb) {
  assert.equal(actual.hasUsers, expectedDb.hasUsers, "db.hasUsers mismatch");
  assert.equal(actual.hasInvitations, expectedDb.hasInvitations, "db.hasInvitations mismatch");
  assert.equal(
    actual.hasOtherInvitation,
    expectedDb.hasOtherInvitation,
    "db.hasOtherInvitation mismatch",
  );
  assert.equal(
    actual.hasFirstRunInvitation,
    expectedDb.hasFirstRunInvitation,
    "db.hasFirstRunInvitation mismatch",
  );

  const expectedFirstRun = unwrapOption(expectedDb.firstRunInvitation, "db.firstRunInvitation");
  if (expectedFirstRun === undefined) {
    assert.equal(actual.firstRunRows.length, 0, "expected no first_run invitation row in D1");
    return;
  }

  assert.equal(
    actual.firstRunRows.length,
    1,
    `expected exactly 1 first_run invitation row, got ${actual.firstRunRows.length}`,
  );
  const inv =
    /** @type {{ token: string, role: { tag: string }, numInvites: bigint, uses: bigint }} */ (
      expectedFirstRun
    );
  const row = actual.firstRunRows[0];
  const expectedType = inv.role.tag === "RoleAdmin" ? "first_run" : undefined;
  assert.ok(expectedType, `unsupported promoted invitation role: ${inv.role.tag}`);
  assert.equal(
    row.type,
    expectedType,
    `promoted invitation type mismatch for role ${inv.role.tag}`,
  );
  assert.equal(row.num_invites, Number(inv.numInvites), "invitations.num_invites mismatch");
  assert.equal(row.uses, Number(inv.uses), "invitations.uses mismatch");
  assert.equal(
    Number(row.expires_at) - Number(row.created_at),
    EXPECTED_TTL_SECS,
    "promoted invitation TTL mismatch",
  );
  assert.equal(row.revoked_at, null, "promoted invitation must not start revoked");

  const expectedSecret = SECRET_VALUES[inv.token];
  assert.ok(expectedSecret, `missing concrete token for ${inv.token}`);
  assert.deepEqual(
    Buffer.from(row.hash),
    Buffer.from(sha256(expectedSecret)),
    `promoted invitation hash does not match sha256(${inv.token})`,
  );
}

/**
 * Compare the live HTTP response against `lastResponse` in `first_run.qnt`.
 * @param {{ status: number, allow: string | null, cacheControl: string | null, bodyText: string, json: unknown }} actual
 * @param {unknown} expectedVariant
 */
function assertResponseMatches(actual, expectedVariant) {
  assert.ok(expectedVariant && typeof expectedVariant === "object" && "tag" in expectedVariant);
  const expected = /** @type {{ tag: string, value?: unknown }} */ (expectedVariant);
  const body =
    actual.json && typeof actual.json === "object"
      ? /** @type {{ status?: string, error?: { code?: string, message?: string } }} */ (
          actual.json
        )
      : {};

  switch (expected.tag) {
    case "RespCreated":
      assert.equal(
        actual.status,
        201,
        `expected 201 Created, got ${actual.status} body=${actual.bodyText}`,
      );
      assert.equal(body.status, "invitation_pending", `unexpected 201 body=${actual.bodyText}`);
      assert.equal(actual.cacheControl, "no-store", "expected Cache-Control: no-store");
      return;
    case "RespOk":
      assert.equal(
        actual.status,
        200,
        `expected 200 OK, got ${actual.status} body=${actual.bodyText}`,
      );
      assert.equal(body.status, "invitation_pending", `unexpected 200 body=${actual.bodyText}`);
      assert.equal(actual.cacheControl, "no-store", "expected Cache-Control: no-store");
      return;
    case "RespMisconfigured":
      assert.equal(
        actual.status,
        500,
        `expected 500 missing_secret, got ${actual.status} body=${actual.bodyText}`,
      );
      assert.equal(body.error?.code, "missing_secret", `unexpected 500 body=${actual.bodyText}`);
      assert.equal(actual.cacheControl, "no-store", "expected Cache-Control: no-store");
      return;
    case "RespConflict": {
      const reason = /** @type {{ tag: string }} */ (expected.value);
      const wantCode =
        reason.tag === "ConflictAccepted" ? "invitation_accepted" : "first_run_blocked";
      assert.equal(
        actual.status,
        409,
        `expected 409 ${wantCode}, got ${actual.status} body=${actual.bodyText}`,
      );
      assert.equal(body.error?.code, wantCode, `unexpected 409 body=${actual.bodyText}`);
      assert.equal(actual.cacheControl, "no-store", "expected Cache-Control: no-store");
      return;
    }
    case "RespMethodNotAllowed": {
      const wantAllow = String(expected.value);
      assert.equal(
        actual.status,
        405,
        `expected 405 Allow: ${wantAllow}, got ${actual.status} body=${actual.bodyText}`,
      );
      assert.equal(
        actual.allow,
        wantAllow,
        `expected Allow: ${wantAllow}, got ${String(actual.allow)}`,
      );
      assert.equal(actual.cacheControl, "no-store", "expected Cache-Control: no-store");
      return;
    }
    case "RespStoreError": {
      const payload = /** @type {{ status: { tag: string }, code: { tag: string } }} */ (
        expected.value
      );
      if (payload.status.tag === "Http503" && payload.code.tag === "ErrCheckFailed") {
        assert.equal(
          actual.status,
          503,
          `expected 503, got ${actual.status} body=${actual.bodyText}`,
        );
        assert.equal(
          body.error?.code,
          "first_run_check_failed",
          `unexpected 503 body=${actual.bodyText}`,
        );
        return;
      }
      if (payload.status.tag === "Http500" && payload.code.tag === "ErrInternalRedacted") {
        assert.equal(
          actual.status,
          500,
          `expected 500, got ${actual.status} body=${actual.bodyText}`,
        );
        assert.equal(body.error?.code, "internal", `unexpected 500 defect body=${actual.bodyText}`);
        return;
      }
      throw new Error(`Unexpected RespStoreError payload: ${formatJson(payload)}`);
    }
    default:
      throw new Error(`Unexpected FirstRunResponse variant: ${expected.tag}`);
  }
}

/**
 * @param {Response} res
 * @param {string} secretKey
 */
async function readAndCheckResponse(res, secretKey) {
  const bodyText = await res.text();
  assertSecretNotLeaked(res, bodyText, SECRET_VALUES[secretKey], "FIRST_RUN_SECRET");
  return {
    status: res.status,
    allow: res.headers.get("allow"),
    cacheControl: res.headers.get("cache-control"),
    bodyText,
    json: tryParseJson(bodyText),
  };
}

/**
 * @param {import("./workerd-harness.mjs").WorkerdContext} ctx
 * @returns {import("./quint-connect/index.mjs").TraceDriver}
 */
function makeFirstRunDriver(ctx) {
  const { db, tables } = ctx;
  const stmts = prepareDbStatements(db);
  let activeSecretKey = "unset";
  let nextId = 1;
  let actualPromotionCount = 0;
  /** @type {Map<string, Promise<Response>>} */
  const inFlight = new Map();

  async function abortInFlight() {
    for (const [rid, promise] of inFlight.entries()) {
      let state = "parked";
      while (state === "parked") {
        const res = await ctx.stepGate(rid, "abort");
        state = res.state;
      }
      await promise.catch(() => {});
    }
    inFlight.clear();
  }

  return {
    async init(state) {
      await abortInFlight();
      wipeAllTables(db, tables);
      nextId = 1;
      actualPromotionCount = 0;
      activeSecretKey = secretKeyFromVariant(state.secretConfig);
      await ctx.setEnv({ FIRST_RUN_SECRET: SECRET_VALUES[activeSecretKey] });
      assertDbMatches(readObservedDb(stmts), /** @type {Record<string, unknown>} */ (state.db));
      assert.equal(actualPromotionCount, Number(state.promotionCount));
    },

    async step({ action, picks, state }) {
      const expectedDb = /** @type {Record<string, unknown>} */ (state.db);
      const expectedDbMutated = Boolean(state.lastDbMutated);
      const expectedResp = /** @type {{ tag: string }} */ (state.lastResponse);

      switch (action) {
        case "startFirstRun": {
          const rid = String(requirePick(picks, "rid"));
          assert.equal(inFlight.has(rid), false, `request ${rid} already active`);
          const promise = ctx.request("/api/first-run", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            reqId: rid,
          });
          inFlight.set(rid, promise);
          const arrived = await ctx.awaitGate(rid);
          assert.equal(arrived.status, "parked", `expected ${rid} to park at batch #1`);
          assertDbMatches(readObservedDb(stmts), expectedDb);
          return;
        }
        case "finishFirstRunRead":
        case "finishFirstRunPromote":
        case "finishFirstRunReRead": {
          const rid = String(requirePick(picks, "rid"));
          const promise = inFlight.get(rid);
          assert.ok(promise, `no in-flight request for ${rid}`);
          const before = snapshotDb(db, tables);
          const stepRes = await ctx.stepGate(rid, "none");
          const after = snapshotDb(db, tables);
          const dbMutated = before !== after;
          assert.equal(
            dbMutated,
            expectedDbMutated,
            `dbMutated mismatch: expected ${expectedDbMutated}, actual ${dbMutated}`,
          );

          if (expectedResp.tag === "RespNone") {
            assert.equal(stepRes.state, "parked", `expected ${rid} to remain parked`);
          } else {
            assert.equal(
              stepRes.state,
              "done",
              `expected ${rid} to finish with ${expectedResp.tag}`,
            );
            inFlight.delete(rid);
            const res = await readAndCheckResponse(await promise, activeSecretKey);
            assertResponseMatches(res, expectedResp);
            if (res.status === 201) {
              actualPromotionCount += 1;
            }
          }
          assert.equal(
            actualPromotionCount,
            Number(state.promotionCount),
            "promotionCount mismatch",
          );
          assertDbMatches(readObservedDb(stmts), expectedDb);
          return;
        }
        case "failFirstRunStep": {
          const rid = String(requirePick(picks, "rid"));
          const fault = faultFromVariant(requirePick(picks, "fault"));
          const promise = inFlight.get(rid);
          assert.ok(promise, `no in-flight request for ${rid}`);
          const before = snapshotDb(db, tables);
          const stepRes = await ctx.stepGate(rid, fault);
          const after = snapshotDb(db, tables);
          assert.equal(before, after, "store error must not mutate D1");
          assert.equal(stepRes.state, "done", `expected faulted ${rid} to finish`);
          inFlight.delete(rid);
          const res = await readAndCheckResponse(await promise, activeSecretKey);
          assertResponseMatches(res, expectedResp);
          assertDbMatches(readObservedDb(stmts), expectedDb);
          return;
        }
        case "nonPostMethodRefused": {
          const method = httpMethodFromVariant(requirePick(picks, "method"));
          assert.notEqual(method, "POST", "nonPostMethodRefused must not pick POST");
          const before = snapshotDb(db, tables);
          const rawRes = await ctx.request("/api/first-run", { method });
          const res = await readAndCheckResponse(rawRes, activeSecretKey);
          const after = snapshotDb(db, tables);
          assert.equal(before, after, "non-POST refusal must not mutate D1");
          assertResponseMatches(res, expectedResp);
          assertDbMatches(readObservedDb(stmts), expectedDb);
          return;
        }
        case "setSecretConfig": {
          activeSecretKey = secretKeyFromVariant(requirePick(picks, "nextSec"));
          await ctx.setEnv({ FIRST_RUN_SECRET: SECRET_VALUES[activeSecretKey] });
          assertDbMatches(readObservedDb(stmts), expectedDb);
          return;
        }
        case "seedOtherInvitation": {
          const id = testUuid(nextId++);
          stmts.insertSecret.run(id, sha256(`other-invite-${id}`));
          stmts.insertOtherInvitation.run(id);
          assertDbMatches(readObservedDb(stmts), expectedDb);
          return;
        }
        case "redeemPromotedFirstRunInvitation": {
          const orgId = testUuid(nextId++);
          const userId = testUuid(nextId++);
          const handle = Buffer.alloc(16, nextId & 0xff);
          handle.writeUInt32BE(nextId, 0);
          const updated = stmts.redeemFirstRun.run();
          assert.equal(updated.changes, 1, "expected 1 redeemable first_run invitation in D1");
          stmts.insertFirstOrg.run(orgId, userId);
          stmts.insertAdminUser.run(userId, handle, orgId);
          assertDbMatches(readObservedDb(stmts), expectedDb);
          return;
        }
        case "registerUserFromOtherInvitation": {
          const orgId = testUuid(nextId++);
          const userId = testUuid(nextId++);
          const handle = Buffer.alloc(16, nextId & 0xff);
          handle.writeUInt32BE(nextId, 0);
          const updated = stmts.registerOther.run();
          assert.equal(updated.changes, 1, "expected 1 redeemable non-first_run invitation in D1");
          stmts.insertOtherOrg.run(orgId, userId);
          stmts.insertMemberUser.run(userId, handle, orgId);
          assertDbMatches(readObservedDb(stmts), expectedDb);
          return;
        }
        case "sweepInvitationsAfterSetup": {
          stmts.sweepInvitations.run();
          stmts.sweepInvitationSecrets.run();
          assertDbMatches(readObservedDb(stmts), expectedDb);
          return;
        }
        case "wipeDatabase": {
          wipeAllTables(db, tables);
          actualPromotionCount = 0;
          assertDbMatches(readObservedDb(stmts), expectedDb);
          return;
        }
        default:
          throw new Error(`Unhandled action from first_run.qnt: ${action}`);
      }
    },
  };
}

test("POST /api/first-run (Quint: quint/first_run.qnt)", async (t) => {
  const externalTracesDir = process.env.QUINT_TRACES_DIR;
  if (!externalTracesDir) {
    execFileSync(process.execPath, [path.join(appDir, "scripts/quint-traces.mjs")], {
      cwd: appDir,
      stdio: "inherit",
    });
  }
  const traces = loadTraces(externalTracesDir ?? cachedTracesDir);
  assert.ok(traces.length > 0, "expected at least one Quint ITF trace");
  const seed = process.env.QUINT_SEED ?? "0x2a";
  const summary = summarizeTraces(traces);
  const shardCount = Math.min(
    traces.length,
    Math.max(1, Number(process.env.QUINT_SHARDS ?? Math.min(availableParallelism(), 4))),
  );
  /** @type {import("./quint-connect/index.mjs").LoadedTrace[][]} */
  const shards = Array.from({ length: shardCount }, () => []);
  for (let i = 0; i < traces.length; i++) {
    shards[i % shardCount].push(traces[i]);
  }
  const observedResponses = new Set();

  await Promise.all(
    shards.map(async (shard) => {
      const shardResponses = new Set();
      await withWorkerd({ harness: true }, async (ctx) => {
        const driver = makeFirstRunDriver(ctx);
        /** @type {import("./quint-connect/index.mjs").TraceDriver} */
        const recordingDriver = {
          init: (state) => driver.init(state),
          async step(stepCtx) {
            await driver.step(stepCtx);
            const key = outcomeKey(stepCtx.state.lastResponse);
            if (key) {
              shardResponses.add(key);
            }
          },
        };
        for (const loaded of shard) {
          try {
            await replayTrace(loaded, recordingDriver);
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            throw new Error(`[seed=${seed}] ${detail}`, { cause: err });
          }
        }
        // Release any request left parked at the end of the final trace.
        await driver.init(
          /** @type {Record<string, unknown>} */ ({
            db: {
              hasUsers: false,
              hasInvitations: false,
              hasOtherInvitation: false,
              hasFirstRunInvitation: false,
              firstRunInvitation: { tag: "None" },
            },
            secretConfig: { tag: "SecretUnset" },
            promotionCount: 0n,
          }),
        );
      });
      for (const outcome of shardResponses) {
        observedResponses.add(outcome);
      }
    }),
  );

  for (const action of REQUIRED_ACTIONS) {
    assert.ok(
      (summary.actionCounts[action] ?? 0) > 0,
      `expected Quint MBT traces to cover action ${action}`,
    );
  }
  for (const outcome of REQUIRED_OUTCOMES) {
    assert.ok(
      observedResponses.has(outcome),
      `expected Quint MBT traces to cover response ${outcome}`,
    );
  }

  const actions = Object.entries(summary.actionCounts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, count]) => `${name}=${count}`)
    .join(", ");
  const outcomes = [...observedResponses].sort().join(", ");
  t.diagnostic(
    `replayed ${summary.traceCount} traces (${summary.stepCount} steps, seed=${seed}, shards=${shardCount})`,
  );
  t.diagnostic(`actions: ${actions}`);
  t.diagnostic(`outcomes: ${outcomes}`);
});
