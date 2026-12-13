import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import worker from "./index.ts";
import { authenticate } from "./auth.ts";
import { gatewayFixture, pageId, publicOrigin } from "./gateway-fixture.mjs";
import {
  AGENT_AVATAR_MAX_BYTES,
  AGENT_PROFILE_LIMIT,
  agentPictureKey,
  agentProfileSlug,
  normalizeAgentAvatarPath,
  normalizeAgentSlug,
} from "../shared/agent-avatars.ts";
import { lookupAgentAvatars, lookupAgentProfile, stripAvatarMetadata } from "./agent-profiles.ts";
import { withRegisteredAgentProfile } from "./agent-profiles-store.ts";
import { APP_CLIENT_SECRET, startLocalAuthsu } from "../scripts/fixtures/local-authsu.mjs";

// Minimal valid 1x1 PNG (67 bytes, valid CRC32 chunks).
const ONE_BY_ONE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function makePngWithDimensions(width, height) {
  const bytes = Buffer.from(ONE_BY_ONE_PNG);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  // Recompute IHDR CRC32 (bytes 12..29 -> CRC at 29..33).
  let crc = 0xffffffff;
  for (let i = 12; i < 29; i++) {
    crc ^= bytes[i];
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  bytes.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 29);
  return bytes;
}

// Minimal valid 1x1 static WebP (VP8L lossless).
const ONE_BY_ONE_WEBP = Buffer.from(
  "UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
  "base64",
);

// Minimal valid 1x1 JPEG (rejected for avatars: PNG/WebP only).
const ONE_BY_ONE_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);

function memoryR2() {
  const objects = new Map();
  let version = 0;
  return {
    objects,
    async put(key, value, options = {}) {
      const bytes =
        value instanceof Uint8Array
          ? new Uint8Array(value)
          : new Uint8Array(await new Response(value).arrayBuffer());
      const etag = `etag-${++version}`;
      const record = {
        key,
        bytes,
        size: bytes.byteLength,
        etag,
        httpMetadata: options.httpMetadata ?? {},
        customMetadata: options.customMetadata ?? {},
      };
      objects.set(key, record);
      return record;
    },
    async get(key) {
      const record = objects.get(key);
      if (!record) return null;
      return {
        key: record.key,
        size: record.size,
        etag: record.etag,
        httpMetadata: record.httpMetadata,
        customMetadata: record.customMetadata,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(record.bytes);
            controller.close();
          },
        }),
      };
    },
    async head(key) {
      const record = objects.get(key);
      if (!record) return null;
      return {
        key: record.key,
        size: record.size,
        etag: record.etag,
        httpMetadata: record.httpMetadata,
        customMetadata: record.customMetadata,
      };
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

async function setup(t) {
  const f = await gatewayFixture(t);
  // gatewayFixture's D1 mock implements first() and run() but not all(); add all() via a
  // second sqlite instance or upgrade prepare(). Since gatewayFixture keeps sqlite in closure,
  // wrap a fresh in-memory D1 for agent_profiles tests while reusing auth via a shared DB.
  const sqlite = new DatabaseSync(":memory:");
  t.after(() => sqlite.close());
  const originalDb = f.env.DB;
  const db = {
    prepare(sql) {
      if (sql.includes("pages_agent_profiles") || sql.includes("pages_agent_profiles_schema")) {
        const statement = sqlite.prepare(sql);
        let bindings = [];
        return {
          bind(...values) {
            bindings = values;
            return this;
          },
          async first() {
            return statement.get(...bindings) ?? null;
          },
          async run() {
            statement.run(...bindings);
            return { success: true };
          },
          async all() {
            return { results: statement.all(...bindings), success: true };
          },
        };
      }
      return originalDb.prepare(sql);
    },
    async batch(statements) {
      const results = [];
      for (const stmt of statements) results.push(await stmt.run());
      return results;
    },
  };
  const r2 = memoryR2();
  const env = { ...f.env, DB: db, PAGES_ASSETS: r2 };
  const call = (path, { method = "GET", headers = {}, body } = {}) =>
    worker.fetch(
      new Request(`${publicOrigin}${path}`, {
        method,
        headers,
        ...(body !== undefined && { body }),
      }),
      env,
    );
  const bearer = { authorization: f.bearer };
  const cookie = { cookie: f.cookie, origin: publicOrigin, "sec-fetch-site": "same-origin" };
  const principal = "user:anaconda-fixture:fixture-user";
  return { ...f, principal, env, r2, call, bearer, cookie };
}

test("shared slug and avatar path helpers enforce canonical shapes", () => {
  assert.equal(normalizeAgentSlug("voice-scribe"), "voice-scribe");
  assert.equal(normalizeAgentSlug("Chalkie"), "chalkie");
  assert.equal(normalizeAgentSlug("-bad"), null);
  assert.equal(normalizeAgentSlug("bad-"), null);
  assert.equal(normalizeAgentSlug("has space"), null);
  assert.equal(normalizeAgentSlug("a".repeat(65)), null);

  assert.equal(agentProfileSlug("Voice Scribe"), "voice-scribe");
  assert.equal(agentProfileSlug("  voice_scribe  "), "voice-scribe");
  assert.equal(agentProfileSlug("Chalkie"), "chalkie");
  assert.equal(agentProfileSlug("!!!"), null);

  const validPath = `/api/agent-avatars/av_${"A".repeat(22)}`;
  assert.equal(normalizeAgentAvatarPath(validPath), validPath);
  assert.equal(normalizeAgentAvatarPath("https://evil.example/a.png"), null);
  assert.equal(normalizeAgentAvatarPath("/api/agent-avatars/bad"), null);
  assert.equal(agentPictureKey("user:1", "Voice Scribe"), "user:1\0voice-scribe");
});

test("agent profile CRUD, R2 avatar upload, unauthenticated reads, replace, and delete", async (t) => {
  const f = await setup(t);

  // Unauthenticated /api/agents refuses with 401.
  const unauth = await f.call("/api/agents");
  assert.equal(unauth.status, 401);

  // Empty list initially.
  const empty = await f.call("/api/agents", { headers: f.bearer });
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { agents: [] });

  // Create profile with icon alias normalization.
  const created = await f.call("/api/agents/voice-scribe", {
    method: "PUT",
    headers: { ...f.bearer, "content-type": "application/json" },
    body: JSON.stringify({ display_name: "Voice Scribe", icon: "Microphone" }),
  });
  assert.equal(created.status, 201);
  const createdBody = await created.json();
  assert.equal(createdBody.agent.slug, "voice-scribe");
  assert.equal(createdBody.agent.display_name, "Voice Scribe");
  assert.equal(createdBody.agent.icon, "mic");
  assert.equal(createdBody.agent.avatar_url, null);

  // Upload PNG avatar.
  const uploaded = await f.call("/api/agents/voice-scribe/avatar", {
    method: "PUT",
    headers: { ...f.bearer, "content-type": "image/png" },
    body: ONE_BY_ONE_PNG,
  });
  assert.equal(uploaded.status, 200);
  const uploadedBody = await uploaded.json();
  const firstAvatarUrl = uploadedBody.agent.avatar_url;
  assert.match(firstAvatarUrl, /^\/api\/agent-avatars\/av_[A-Za-z0-9_-]{22}$/);
  assert.equal(f.r2.objects.size, 1);

  // Unauthenticated GET streams bytes with anti-hotlink + sandbox + 24h cache headers.
  const fetched = await f.call(firstAvatarUrl);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.headers.get("content-type"), "image/png");
  assert.equal(fetched.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.equal(fetched.headers.get("x-content-type-options"), "nosniff");
  assert.equal(fetched.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  assert.equal(fetched.headers.get("cache-control"), "public, max-age=86400");
  assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), ONE_BY_ONE_PNG);

  // HEAD uses R2 head() and returns 200 with Content-Length and empty body.
  const headRes = await f.call(firstAvatarUrl, { method: "HEAD" });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("content-length"), String(ONE_BY_ONE_PNG.byteLength));
  assert.equal((await headRes.arrayBuffer()).byteLength, 0);

  // ETag conditional request (including weak ETag) returns 304 without Content-Length.
  const etag = fetched.headers.get("etag");
  const notModified = await f.call(firstAvatarUrl, {
    headers: { "if-none-match": `"other", W/${etag}` },
  });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.headers.has("content-length"), false);

  // Lookup helpers match both slug and display label.
  const resolved = await lookupAgentProfile(f.env.DB, f.principal, "Voice Scribe");
  assert.deepEqual(resolved, {
    slug: "voice-scribe",
    displayName: "Voice Scribe",
    icon: "mic",
    avatarUrl: firstAvatarUrl,
  });
  const batch = await lookupAgentAvatars(f.env.DB, [
    { principal: f.principal, agent: "Voice Scribe" },
  ]);
  assert.equal(batch.get(agentPictureKey(f.principal, "Voice Scribe")), firstAvatarUrl);

  // Replacing with WebP deletes the previous R2 object and invalidates the old URL.
  const replaced = await f.call("/api/agents/voice-scribe/avatar", {
    method: "PUT",
    headers: { ...f.bearer, "content-type": "image/webp" },
    body: ONE_BY_ONE_WEBP,
  });
  assert.equal(replaced.status, 200);
  const secondAvatarUrl = (await replaced.json()).agent.avatar_url;
  assert.notEqual(secondAvatarUrl, firstAvatarUrl);
  assert.equal(f.r2.objects.size, 1);
  assert.equal((await f.call(firstAvatarUrl)).status, 404);
  const secondFetch = await f.call(secondAvatarUrl);
  assert.equal(secondFetch.status, 200);
  assert.equal(secondFetch.headers.get("content-type"), "image/webp");

  // Updating profile metadata preserves avatar_url and supports clearing icon with null.
  const updated = await f.call("/api/agents/voice-scribe", {
    method: "PUT",
    headers: { ...f.cookie, "content-type": "application/json" },
    body: JSON.stringify({ icon: null }),
  });
  assert.equal(updated.status, 200);
  const updatedBody = await updated.json();
  assert.equal(updatedBody.agent.icon, null);
  assert.equal(updatedBody.agent.avatar_url, secondAvatarUrl);

  // Deleting profile removes the R2 object and 404s the avatar URL.
  const removed = await f.call("/api/agents/voice-scribe", {
    method: "DELETE",
    headers: f.bearer,
  });
  assert.equal(removed.status, 200);
  assert.equal(f.r2.objects.size, 0);
  assert.equal((await f.call(secondAvatarUrl)).status, 404);
});

test("avatar validation rejects non-PNG/WebP, oversized, and oversized-dimension uploads", async (t) => {
  const f = await setup(t);
  await f.call("/api/agents/chalkie", {
    method: "PUT",
    headers: { ...f.bearer, "content-type": "application/json" },
    body: JSON.stringify({ display_name: "Chalkie" }),
  });

  // Missing profile returns 404.
  const missing = await f.call("/api/agents/unknown/avatar", {
    method: "PUT",
    headers: f.bearer,
    body: ONE_BY_ONE_PNG,
  });
  assert.equal(missing.status, 404);

  // JPEG rejected (PNG/WebP only).
  const jpeg = await f.call("/api/agents/chalkie/avatar", {
    method: "PUT",
    headers: f.bearer,
    body: ONE_BY_ONE_JPEG,
  });
  assert.equal(jpeg.status, 415);

  // SVG / arbitrary bytes rejected.
  const svg = await f.call("/api/agents/chalkie/avatar", {
    method: "PUT",
    headers: f.bearer,
    body: "<svg xmlns='http://www.w3.org/2000/svg'/>",
  });
  assert.equal(svg.status, 415);

  // > 64 KiB rejected with 413.
  const tooBig = await f.call("/api/agents/chalkie/avatar", {
    method: "PUT",
    headers: f.bearer,
    body: new Uint8Array(AGENT_AVATAR_MAX_BYTES + 1),
  });
  assert.equal(tooBig.status, 413);

  // > 256x256 PNG rejected with 415.
  const tooWide = await f.call("/api/agents/chalkie/avatar", {
    method: "PUT",
    headers: f.bearer,
    body: makePngWithDimensions(257, 64),
  });
  assert.equal(tooWide.status, 415);
  assert.equal(f.r2.objects.size, 0);
});

test("per-account quota enforces 20 profiles and rejects cross-site cookies and verified actors", async (t) => {
  const f = await setup(t);
  for (let i = 0; i < AGENT_PROFILE_LIMIT; i++) {
    const res = await f.call(`/api/agents/bot-${i}`, {
      method: "PUT",
      headers: { ...f.bearer, "content-type": "application/json" },
      body: JSON.stringify({ display_name: `Bot ${i}` }),
    });
    assert.equal(res.status, 201, `bot-${i}`);
  }
  // 21st distinct slug conflicts with 409.
  const over = await f.call("/api/agents/bot-extra", {
    method: "PUT",
    headers: { ...f.bearer, "content-type": "application/json" },
    body: JSON.stringify({ display_name: "Extra" }),
  });
  assert.equal(over.status, 409);
  assert.equal((await over.json()).code, "agent_profile_limit");

  // Updating an existing slug still succeeds at the cap.
  const update = await f.call("/api/agents/bot-0", {
    method: "PUT",
    headers: { ...f.bearer, "content-type": "application/json" },
    body: JSON.stringify({ display_name: "Bot Zero" }),
  });
  assert.equal(update.status, 200);

  // Cross-site cookie mutation is refused.
  const crossSite = await f.call("/api/agents/bot-0", {
    method: "DELETE",
    headers: { cookie: f.cookie, "sec-fetch-site": "cross-site" },
  });
  assert.equal(crossSite.status, 403);
});

test("verified authsu actors cannot manage their owner's agent profiles", async (t) => {
  const authsu = await startLocalAuthsu({
    appOrigin: publicOrigin,
    appClientSecret: APP_CLIENT_SECRET,
  });
  const sqlite = new DatabaseSync(":memory:");
  t.after(async () => {
    await authsu.close();
    sqlite.close();
  });
  const ada = { id: "ada", email: "ada@example.test", name: "Ada" };
  const actorToken = authsu.appToken(ada, {
    scope: "pages:read pages:write",
    agentId: "agent-7",
  });
  const env = {
    DB: {
      prepare(sql) {
        const build = (values = []) => ({
          bind: (...next) => build(next),
          first: async () => sqlite.prepare(sql).get(...values) ?? null,
          all: async () => ({ success: true, results: sqlite.prepare(sql).all(...values) }),
          run: async () => ({
            success: true,
            meta: { changes: Number(sqlite.prepare(sql).run(...values).changes) },
          }),
        });
        return build();
      },
      async batch(statements) {
        const results = [];
        for (const stmt of statements) results.push(await stmt.run());
        return results;
      },
    },
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: publicOrigin,
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "authsu-agent-profile-secret-".repeat(2),
    PAGES_AUTHSU_URL: authsu.origin,
    PAGES_AUTHSU_CLIENT_SECRET: APP_CLIENT_SECRET,
  };
  const actorRes = await worker.fetch(
    new Request(`${publicOrigin}/api/agents`, {
      headers: { authorization: `Bearer ${actorToken.token}` },
    }),
    env,
  );
  assert.equal(actorRes.status, 403);

  // A read-only user-held authsu token can list /api/agents (200) but cannot mutate (403).
  const readOnly = authsu.appToken(ada, { scope: "pages:read" });
  const listRes = await worker.fetch(
    new Request(`${publicOrigin}/api/agents`, {
      headers: { authorization: `Bearer ${readOnly.token}` },
    }),
    env,
  );
  assert.equal(listRes.status, 200);
  const writeRes = await worker.fetch(
    new Request(`${publicOrigin}/api/agents/chalkie`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${readOnly.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ display_name: "Chalkie" }),
    }),
    env,
  );
  assert.equal(writeRes.status, 403);
});

test("concurrent avatar uploads use CAS so the loser cleans up its R2 object and returns 409", async (t) => {
  const f = await setup(t);
  await f.call("/api/agents/racer", {
    method: "PUT",
    headers: { ...f.bearer, "content-type": "application/json" },
    body: JSON.stringify({ display_name: "Racer" }),
  });
  let releaseFirst;
  const firstInPut = new Promise((resolve) => {
    const origPut = f.r2.put.bind(f.r2);
    let calls = 0;
    f.r2.put = async (...args) => {
      calls++;
      const res = await origPut(...args);
      if (calls === 1) {
        resolve();
        await new Promise((done) => {
          releaseFirst = done;
        });
      }
      return res;
    };
  });
  const firstReq = f.call("/api/agents/racer/avatar", {
    method: "PUT",
    headers: { ...f.bearer, "content-type": "image/png" },
    body: ONE_BY_ONE_PNG,
  });
  await firstInPut;
  const secondRes = await f.call("/api/agents/racer/avatar", {
    method: "PUT",
    headers: { ...f.bearer, "content-type": "image/webp" },
    body: ONE_BY_ONE_WEBP,
  });
  assert.equal(secondRes.status, 200);
  releaseFirst();
  const firstRes = await firstReq;
  assert.equal(firstRes.status, 409);
  assert.equal((await firstRes.json()).code, "avatar_conflict");
  // Only the winning avatar remains in R2; the losing upload was cleaned up.
  assert.equal(f.r2.objects.size, 1);
});

test("authenticate resolves registered agentAvatar and fallback icon, and comment-author-pictures admits only visible agent authors", async (t) => {
  const f = await setup(t);
  await f.call("/api/agents/voice-scribe", {
    method: "PUT",
    headers: { ...f.bearer, "content-type": "application/json" },
    body: JSON.stringify({ display_name: "Voice Scribe", icon: "mic" }),
  });
  const upload = await f.call("/api/agents/voice-scribe/avatar", {
    method: "PUT",
    headers: { ...f.bearer, "content-type": "image/png" },
    body: ONE_BY_ONE_PNG,
  });
  const avatarUrl = (await upload.json()).agent.avatar_url;

  await f.call("/api/agents/silent-bot", {
    method: "PUT",
    headers: { ...f.bearer, "content-type": "application/json" },
    body: JSON.stringify({ display_name: "Silent Bot" }),
  });
  await f.call("/api/agents/silent-bot/avatar", {
    method: "PUT",
    headers: { ...f.bearer, "content-type": "image/png" },
    body: ONE_BY_ONE_PNG,
  });

  // authenticate() never performs agent-profile D1 lookups; admitted presence
  // paths enrich the identity with withRegisteredAgentProfile().
  const rawIdentity = await authenticate(
    new Request(`${publicOrigin}/internal/tool`, {
      method: "POST",
      headers: { ...f.bearer, "x-pages-agent": "Voice Scribe" },
    }),
    f.env,
  );
  assert.equal(rawIdentity.agentAvatar, undefined);
  const resolved = await withRegisteredAgentProfile(rawIdentity, f.env.DB);
  assert.equal(resolved.agentAvatar, avatarUrl);
  assert.equal(resolved.agentIcon, "mic");

  // Explicit X-Pages-Agent-Icon wins for agentIcon while keeping registered agentAvatar.
  const rawOverridden = await authenticate(
    new Request(`${publicOrigin}/internal/tool`, {
      method: "POST",
      headers: {
        ...f.bearer,
        "x-pages-agent": "Voice Scribe",
        "x-pages-agent-icon": "audio-lines",
      },
    }),
    f.env,
  );
  const overridden = await withRegisteredAgentProfile(rawOverridden, f.env.DB);
  assert.equal(overridden.agentAvatar, avatarUrl);
  assert.equal(overridden.agentIcon, "audio-lines");

  // Browser cookie sessions and verified actors never resolve agentAvatar.
  const browser = await withRegisteredAgentProfile(
    await authenticate(
      new Request(`${publicOrigin}/api/pages`, {
        headers: { ...f.cookie, "x-pages-agent": "Voice Scribe" },
      }),
      f.env,
    ),
    f.env.DB,
  );
  assert.equal(browser.agentAvatar, undefined);

  // Read-only lookup on a fresh DB never runs DDL/batch migrations.
  const freshSqlite = new DatabaseSync(":memory:");
  t.after(() => freshSqlite.close());
  let batchCalls = 0;
  const freshDb = {
    prepare: (sql) => ({
      bind: (...values) => ({
        first: async () => freshSqlite.prepare(sql).get(...values) ?? null,
      }),
    }),
    batch: async () => {
      batchCalls++;
      return [];
    },
  };
  assert.equal(await lookupAgentProfile(freshDb, f.principal, "Voice Scribe"), null);
  assert.equal(batchCalls, 0);

  // PNG tEXt / EXIF ancillary chunks are stripped before R2 storage.
  const textPayload = Buffer.from("Author\0secret-gps-note");
  const textChunk = Buffer.alloc(12 + textPayload.length);
  textChunk.writeUInt32BE(textPayload.length, 0);
  textChunk.write("tEXt", 4, "ascii");
  textPayload.copy(textChunk, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < 8 + textPayload.length; i++) {
    crc ^= textChunk[i];
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  textChunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 8 + textPayload.length);
  const iendOffset = ONE_BY_ONE_PNG.length - 12;
  const pngWithText = Buffer.concat([
    ONE_BY_ONE_PNG.subarray(0, iendOffset),
    textChunk,
    ONE_BY_ONE_PNG.subarray(iendOffset),
  ]);
  const stripped = stripAvatarMetadata(pngWithText, "image/png");
  assert.equal(Buffer.from(stripped).includes("secret-gps-note"), false);
  assert.deepEqual(Buffer.from(stripped), ONE_BY_ONE_PNG);

  // Attach a persisted comment from Voice Scribe on the fixture Page, then resolve via comment-author-pictures.
  f.page.formatRefusal = () => null;
  f.page.loadComments = async () => {};
  f.page.commentsView = () => ({
    threads: {
      "thread-1": {
        messages: {
          "msg-1": {
            author: {
              principal: f.principal,
              displayName: "Fixture Person",
              driver: "pages-harness",
              agent: { name: "Voice Scribe" },
            },
          },
          "msg-deleted": {
            deletedAt: "2026-01-01T00:00:00.000Z",
            author: {
              principal: f.principal,
              displayName: "Fixture Person",
              driver: "pages-harness",
              agent: { name: "Silent Bot" },
            },
          },
        },
      },
    },
  });

  const picsRes = await f.call(`/api/pages/${pageId}/comment-author-pictures`, {
    method: "POST",
    headers: { ...f.cookie, "content-type": "application/json" },
    body: JSON.stringify({
      agents: [
        { principal: f.principal, agent: "Voice Scribe" },
        { principal: f.principal, agent: "Silent Bot" },
      ],
    }),
  });
  assert.equal(picsRes.status, 200);
  const picsBody = await picsRes.json();
  assert.deepEqual(picsBody.agentPictures, {
    [agentPictureKey(f.principal, "Voice Scribe")]: avatarUrl,
  });
});
