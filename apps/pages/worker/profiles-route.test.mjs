import assert from "node:assert/strict";
import { test } from "node:test";
import { serverSessionCookieName } from "@nteract/session";
import { cbor } from "../shared/cbor.ts";
import { newCommentsDoc } from "../model/comments-test-support.mjs";
import worker from "./index.ts";
import { WRITER_PREFIX } from "./host-writers.ts";
import { handleKiloSignIn } from "./kilo-handoff.ts";
import { PROFILE_NAMESPACE, profileSubjectKey, upsertProfile } from "./profiles-store.ts";
import { agentPictureKey } from "../shared/agent-avatars.ts";
import { world } from "./projects-fixture.mjs";

const BINDING = "__Host-pages_kilo_handoff";

function setCookie(response, name) {
  const cookies = response.headers.getSetCookie?.() ?? [];
  for (const header of cookies) {
    const pair = header.split(";")[0];
    if (pair?.startsWith(`${name}=`)) return pair;
  }
  throw new Error(`Missing Set-Cookie ${name}`);
}

async function signInKilo(w, account) {
  const pagesOrigin = w.env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN;
  w.kilo.signIn(account);
  const start = await handleKiloSignIn(
    new Request(new URL("/api/auth/login?return_to=%2Fpages", pagesOrigin)),
    w.env,
  );
  const bindCookie = setCookie(start, BINDING);
  const kiloAnswer = await fetch(start.headers.get("location"), { redirect: "manual" });
  const signedIn = await handleKiloSignIn(
    new Request(kiloAnswer.headers.get("location"), { headers: { cookie: bindCookie } }),
    w.env,
  );
  assert.equal(signedIn.status, 303);
  const cookie = setCookie(signedIn, serverSessionCookieName(w.env));
  return {
    cookie,
    headers: {
      cookie,
      origin: pagesOrigin,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
  };
}

async function setupWorld(t) {
  const w = await world(t, { kilo: {} });
  Object.assign(w.env, {
    NOTEBOOK_CLOUD_LOCAL_OIDC: "true",
    NOTEBOOK_CLOUD_OIDC_FLOW: "server",
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "kilo-profiles-route-fixture-secret-".repeat(2),
  });
  const owner = await signInKilo(w, {
    id: "person:owner",
    email: "owner@example.test",
    name: "Owner Person",
  });
  const pagesOrigin = w.env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN;
  const created = await worker.fetch(
    new Request(new URL("/api/tools", pagesOrigin), {
      method: "POST",
      headers: owner.headers,
      body: JSON.stringify({
        operation: "create_page",
        arguments: { title: "Live Profiles", markdown: "Hello world", nonce: w.key() },
      }),
    }),
    w.env,
  );
  assert.equal(created.status, 200, await created.clone().text());
  const { page_id: pageId } = await created.json();
  return { w, owner, pageId, pagesOrigin };
}

test("POST /api/pages/:id/profiles returns authorized subjects and profiles and omits strangers", async (t) => {
  const { w, owner, pageId, pagesOrigin } = await setupWorld(t);
  const host = w.page(pageId);

  // Seed a visible human comment + verified agent comment on the Page.
  host.commentsUuid = crypto.randomUUID();
  const comments = newCommentsDoc(host.commentsUuid);
  comments.threads["thr-1"] = {
    id: "thr-1",
    state: "open",
    created_at: Date.now(),
    messages: [
      {
        id: "msg-1",
        author: { principal: "user:kilo:ada", display_name: "Old Ada" },
        body: "Human comment",
        created_at: Date.now(),
      },
      {
        id: "msg-2",
        author: {
          principal: "user:kilo:ada",
          display_name: "Old Ada",
          driver: "Kilo",
          actor: { id: "agent:kilo:bot-1" },
        },
        body: "Verified agent reply",
        created_at: Date.now(),
      },
    ],
  };
  host.commentsHandle = { doc: () => comments };

  // Seed a plain/writer/ record with another principal + canonical actor.
  await host.ctx.storage.put(
    `${WRITER_PREFIX}0123456789abcdef`,
    cbor.encode({
      principal: "user:kilo:grace",
      displayName: "Old Grace",
      driver: "Kilo",
      actor: { id: "agent:kilo:bot-2" },
    }),
  );

  // Upsert profiles into D1, including a stranger who is not on this Page.
  await upsertProfile(
    w.env.DB,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: "user:kilo:ada",
      displayName: "Ada Lovelace",
      imageUrl: "https://avatars.example/ada.png",
    },
    1_000,
  );
  await upsertProfile(
    w.env.DB,
    {
      namespace: PROFILE_NAMESPACE.AGENT,
      subjectId: "agent:kilo:bot-1",
      displayName: "Review Bot",
      imageUrl: "https://avatars.example/bot-1.png",
    },
    1_000,
  );
  await upsertProfile(
    w.env.DB,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: "user:kilo:grace",
      displayName: "Grace Hopper",
      imageUrl: null,
    },
    1_000,
  );
  await upsertProfile(
    w.env.DB,
    {
      namespace: PROFILE_NAMESPACE.AGENT,
      subjectId: "agent:kilo:bot-2",
      displayName: "Writer Bot",
      imageUrl: "https://avatars.example/bot-2.png",
    },
    1_000,
  );
  await upsertProfile(
    w.env.DB,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: "user:kilo:stranger",
      displayName: "Secret Stranger",
      imageUrl: "https://avatars.example/stranger.png",
    },
    1_000,
  );

  const adaKey = await profileSubjectKey(PROFILE_NAMESPACE.USER, "user:kilo:ada");
  const bot1Key = await profileSubjectKey(PROFILE_NAMESPACE.AGENT, "agent:kilo:bot-1");
  const graceKey = await profileSubjectKey(PROFILE_NAMESPACE.USER, "user:kilo:grace");
  const bot2Key = await profileSubjectKey(PROFILE_NAMESPACE.AGENT, "agent:kilo:bot-2");
  const strangerKey = await profileSubjectKey(PROFILE_NAMESPACE.USER, "user:kilo:stranger");

  const res = await worker.fetch(
    new Request(new URL(`/api/pages/${pageId}/profiles`, pagesOrigin), {
      method: "POST",
      headers: owner.headers,
      body: JSON.stringify({}),
    }),
    w.env,
  );
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json();

  assert.equal(body.subjects["user:user:kilo:ada"], adaKey);
  assert.equal(body.subjects["agent:agent:kilo:bot-1"], bot1Key);
  assert.equal(body.subjects["user:user:kilo:grace"], undefined);
  assert.equal(body.subjects["agent:agent:kilo:bot-2"], undefined);
  assert.equal(body.subjects["user:user:kilo:stranger"], undefined);

  assert.deepEqual(body.profiles[adaKey], {
    displayName: "Ada Lovelace",
    imageUrl: "https://avatars.example/ada.png",
    version: 1,
  });
  assert.deepEqual(body.profiles[bot1Key], {
    displayName: "Review Bot",
    imageUrl: "https://avatars.example/bot-1.png",
    version: 1,
  });
  assert.equal(body.profiles[graceKey], undefined);
  assert.equal(body.profiles[bot2Key], undefined);
  assert.equal(body.profiles[strangerKey], undefined);

  // Empty body is also accepted.
  const emptyRes = await worker.fetch(
    new Request(new URL(`/api/pages/${pageId}/profiles`, pagesOrigin), {
      method: "POST",
      headers: owner.headers,
    }),
    w.env,
  );
  assert.equal(emptyRes.status, 200);
});

test("POST /api/pages/:id/profiles filters unchanged versions and returns bumped versions", async (t) => {
  const { w, owner, pageId, pagesOrigin } = await setupWorld(t);
  const host = w.page(pageId);
  host.commentsUuid = crypto.randomUUID();
  const comments = newCommentsDoc(host.commentsUuid);
  comments.threads["thr-1"] = {
    id: "thr-1",
    state: "open",
    created_at: Date.now(),
    messages: [
      {
        id: "msg-1",
        author: { principal: "user:kilo:ada", display_name: "Ada" },
        body: "First",
        created_at: Date.now(),
      },
      {
        id: "msg-2",
        author: { principal: "user:kilo:bob", display_name: "Bob" },
        body: "Second",
        created_at: Date.now(),
      },
    ],
  };
  host.commentsHandle = { doc: () => comments };

  await upsertProfile(
    w.env.DB,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: "user:kilo:ada",
      displayName: "Ada v1",
      imageUrl: "https://avatars.example/ada-1.png",
    },
    1_000,
  );
  await upsertProfile(
    w.env.DB,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: "user:kilo:bob",
      displayName: "Bob v1",
      imageUrl: "https://avatars.example/bob-1.png",
    },
    1_000,
  );

  const adaKey = await profileSubjectKey(PROFILE_NAMESPACE.USER, "user:kilo:ada");
  const bobKey = await profileSubjectKey(PROFILE_NAMESPACE.USER, "user:kilo:bob");

  // Caller already has v1 of both -> both omitted.
  const unchangedRes = await worker.fetch(
    new Request(new URL(`/api/pages/${pageId}/profiles`, pagesOrigin), {
      method: "POST",
      headers: owner.headers,
      body: JSON.stringify({ known: { [adaKey]: 1, [bobKey]: 1 } }),
    }),
    w.env,
  );
  assert.equal(unchangedRes.status, 200);
  const unchanged = await unchangedRes.json();
  assert.equal(unchanged.profiles[adaKey], undefined);
  assert.equal(unchanged.profiles[bobKey], undefined);

  // Bump Ada to v2 -> only Ada returned.
  await upsertProfile(
    w.env.DB,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: "user:kilo:ada",
      displayName: "Ada v2",
      imageUrl: "https://avatars.example/ada-2.png",
    },
    2_000,
  );

  const bumpedRes = await worker.fetch(
    new Request(new URL(`/api/pages/${pageId}/profiles`, pagesOrigin), {
      method: "POST",
      headers: owner.headers,
      body: JSON.stringify({ known: { [adaKey]: 1, [bobKey]: 1 } }),
    }),
    w.env,
  );
  assert.equal(bumpedRes.status, 200);
  const bumped = await bumpedRes.json();
  assert.deepEqual(bumped.profiles[adaKey], {
    displayName: "Ada v2",
    imageUrl: "https://avatars.example/ada-2.png",
    version: 2,
  });
  assert.equal(bumped.profiles[bobKey], undefined);
});

test("POST /api/pages/:id/profiles refuses unauthorized callers and non-members without leaking profiles", async (t) => {
  const { w, owner, pageId, pagesOrigin } = await setupWorld(t);
  await upsertProfile(
    w.env.DB,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: "user:kilo:person:owner",
      displayName: "Owner Name",
      imageUrl: "https://avatars.example/owner.png",
    },
    1_000,
  );

  // Unauthenticated caller -> 401.
  const anon = await worker.fetch(
    new Request(new URL(`/api/pages/${pageId}/profiles`, pagesOrigin), {
      method: "POST",
      headers: { origin: pagesOrigin, "content-type": "application/json" },
      body: "{}",
    }),
    w.env,
  );
  assert.equal(anon.status, 401);

  // Signed-in non-member -> 403 or 404, never leaks owner profile.
  const outsider = await signInKilo(w, {
    id: "person:outsider",
    email: "outsider@example.test",
    name: "Outsider",
  });
  const refused = await worker.fetch(
    new Request(new URL(`/api/pages/${pageId}/profiles`, pagesOrigin), {
      method: "POST",
      headers: outsider.headers,
      body: "{}",
    }),
    w.env,
  );
  assert.ok(
    refused.status === 403 || refused.status === 404,
    `expected 403/404 for non-member, got ${refused.status}`,
  );
  const refusedText = await refused.text();
  assert.ok(!refusedText.includes("Owner Name"));
  assert.ok(!refusedText.includes("https://avatars.example/owner.png"));

  // Cross-origin POST -> 403 CSRF refusal.
  const crossOrigin = await worker.fetch(
    new Request(new URL(`/api/pages/${pageId}/profiles`, pagesOrigin), {
      method: "POST",
      headers: {
        cookie: owner.cookie,
        origin: "https://evil.example",
        "content-type": "application/json",
      },
      body: "{}",
    }),
    w.env,
  );
  assert.equal(crossOrigin.status, 403);

  // Non-POST -> 405.
  const getRes = await worker.fetch(
    new Request(new URL(`/api/pages/${pageId}/profiles`, pagesOrigin), {
      method: "GET",
      headers: owner.headers,
    }),
    w.env,
  );
  assert.equal(getRes.status, 405);
});

test("POST /api/pages/:id/profiles rejects malformed bodies with 400", async (t) => {
  const { w, owner, pageId, pagesOrigin } = await setupWorld(t);
  const endpoint = new URL(`/api/pages/${pageId}/profiles`, pagesOrigin);

  const cases = [
    ["invalid JSON", "{not-json"],
    ["non-object JSON", "[]"],
    ["non-object known", JSON.stringify({ known: "bad" })],
    ["invalid key format", JSON.stringify({ known: { "not-32-hex": 1 } })],
    ["negative version", JSON.stringify({ known: { ["a".repeat(32)]: -1 } })],
    ["fractional version", JSON.stringify({ known: { ["a".repeat(32)]: 1.5 } })],
    ["string version", JSON.stringify({ known: { ["a".repeat(32)]: "1" } })],
    [
      "over 200 known entries",
      JSON.stringify({
        known: Object.fromEntries(
          Array.from({ length: 201 }, (_, i) => [i.toString(16).padStart(32, "0"), 1]),
        ),
      }),
    ],
  ];

  for (const [label, body] of cases) {
    const res = await worker.fetch(
      new Request(endpoint, {
        method: "POST",
        headers: owner.headers,
        body,
      }),
      w.env,
    );
    assert.equal(res.status, 400, `${label}: expected 400, got ${res.status}`);
  }
});

test("POST /api/pages/:id/profiles exposes only visible comment authors to a non-owner viewer and omits owner when owner never commented", async (t) => {
  const { w, owner, pageId, pagesOrigin } = await setupWorld(t);
  const host = w.page(pageId);

  // Share the Page to a non-owner viewer.
  const shareRes = await worker.fetch(
    new Request(new URL("/api/tools", pagesOrigin), {
      method: "POST",
      headers: owner.headers,
      body: JSON.stringify({
        operation: "manage_page_access",
        arguments: {
          page_id: pageId,
          action: "set_role",
          principal: "user:kilo:person%3Aviewer",
          role: "viewer",
          expected_revision: 0,
          nonce: w.key(),
        },
      }),
    }),
    w.env,
  );
  assert.equal(shareRes.status, 200, await shareRes.clone().text());

  const viewer = await signInKilo(w, {
    id: "person:viewer",
    email: "viewer@example.test",
    name: "Page Viewer",
  });

  // Seed one visible comment and one deleted comment; owner has never commented.
  host.commentsUuid = crypto.randomUUID();
  const comments = newCommentsDoc(host.commentsUuid);
  comments.threads["thr-1"] = {
    id: "thr-1",
    state: "open",
    created_at: Date.now(),
    messages: [
      {
        id: "msg-visible",
        author: { principal: "user:kilo:ada", display_name: "Ada" },
        body: "Visible comment",
        created_at: Date.now(),
      },
      {
        id: "msg-deleted",
        author: { principal: "user:kilo:ghost", display_name: "Ghost" },
        body: "Deleted comment",
        created_at: Date.now(),
        deletedAt: new Date().toISOString(),
      },
    ],
  };
  host.commentsHandle = { doc: () => comments };

  await upsertProfile(
    w.env.DB,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: "user:kilo:ada",
      displayName: "Ada Lovelace",
      imageUrl: "https://avatars.example/ada.png",
    },
    1_000,
  );
  await upsertProfile(
    w.env.DB,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: host.metadata.owner,
      displayName: "Owner Person",
      imageUrl: "https://avatars.example/owner.png",
    },
    1_000,
  );
  await upsertProfile(
    w.env.DB,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: "user:kilo:ghost",
      displayName: "Ghost",
      imageUrl: null,
    },
    1_000,
  );

  const adaKey = await profileSubjectKey(PROFILE_NAMESPACE.USER, "user:kilo:ada");
  const ownerKey = await profileSubjectKey(PROFILE_NAMESPACE.USER, host.metadata.owner);
  const ghostKey = await profileSubjectKey(PROFILE_NAMESPACE.USER, "user:kilo:ghost");

  const res = await worker.fetch(
    new Request(new URL(`/api/pages/${pageId}/profiles`, pagesOrigin), {
      method: "POST",
      headers: viewer.headers,
      body: JSON.stringify({}),
    }),
    w.env,
  );
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json();

  assert.deepEqual(body.subjects, { "user:user:kilo:ada": adaKey });
  assert.deepEqual(body.profiles, {
    [adaKey]: {
      displayName: "Ada Lovelace",
      imageUrl: "https://avatars.example/ada.png",
      version: 1,
    },
  });
  assert.equal(body.subjects[`user:${host.metadata.owner}`], undefined);
  assert.equal(body.profiles[ownerKey], undefined);
  assert.equal(body.subjects["user:user:kilo:ghost"], undefined);
  assert.equal(body.profiles[ghostKey], undefined);
});

test("POST /api/pages/:id/profiles degrades gracefully on D1 outage", async (t) => {
  const { w, owner, pageId, pagesOrigin } = await setupWorld(t);
  const host = w.page(pageId);
  host.commentsUuid = crypto.randomUUID();
  const comments = newCommentsDoc(host.commentsUuid);
  comments.threads["thr-1"] = {
    id: "thr-1",
    state: "open",
    created_at: Date.now(),
    messages: [
      {
        id: "msg-1",
        author: { principal: "user:kilo:ada", display_name: "Ada" },
        body: "Visible comment",
        created_at: Date.now(),
      },
    ],
  };
  host.commentsHandle = { doc: () => comments };

  const realDb = w.env.DB;
  const wrapPrepare = (target) => (sql) => {
    if (sql.includes("pages_profiles")) {
      throw new Error("D1 replica temporarily unavailable");
    }
    return target.prepare(sql);
  };
  const brokenDb = {
    withSession(constraint) {
      const session = realDb.withSession ? realDb.withSession(constraint) : realDb;
      return {
        prepare: wrapPrepare(session),
        batch: (statements) => session.batch(statements),
      };
    },
    prepare: wrapPrepare(realDb),
    batch: (statements) => realDb.batch(statements),
  };
  const brokenEnv = { ...w.env, DB: brokenDb };

  const res = await worker.fetch(
    new Request(new URL(`/api/pages/${pageId}/profiles`, pagesOrigin), {
      method: "POST",
      headers: owner.headers,
      body: JSON.stringify({}),
    }),
    brokenEnv,
  );
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json();
  assert.ok(Object.keys(body.subjects).length >= 1);
  assert.deepEqual(body.profiles, {});
});

test("POST /api/pages/:id/profiles resolves mentioned authorized users without leaking unmentioned members, and scopes Agent profiles", async (t) => {
  const { w, owner, pageId, pagesOrigin } = await setupWorld(t);
  const ownerPrincipal = "user:kilo:person%3Aowner";
  const member = "user:kilo:person%3Amember";
  const unmentionedMember = "user:kilo:person%3Aquiet";
  const stranger = "user:kilo:person%3Astranger";

  // Grant direct viewer access to both member and unmentionedMember.
  const viewer = await signInKilo(w, {
    id: "person:member",
    email: "member@example.test",
    name: "Mentioned Member",
  });
  await signInKilo(w, {
    id: "person:quiet",
    email: "quiet@example.test",
    name: "Quiet Member",
  });
  await upsertProfile(
    w.env.DB,
    {
      namespace: PROFILE_NAMESPACE.USER,
      subjectId: stranger,
      displayName: "Stranger Danger",
      imageUrl: "https://avatars.example/stranger.png",
    },
    1_000,
  );
  // Register an agent profile owned by the Page owner via the real HTTP route.
  const putAgent = await worker.fetch(
    new Request(new URL("/api/agents/laptop", pagesOrigin), {
      method: "PUT",
      headers: owner.headers,
      body: JSON.stringify({ display_name: "Laptop Bot", icon: "bot" }),
    }),
    w.env,
  );
  assert.equal(putAgent.status, 201, await putAgent.clone().text());

  const tool = async (headers, operation, args) => {
    const res = await worker.fetch(
      new Request(new URL("/api/tools", pagesOrigin), {
        method: "POST",
        headers,
        body: JSON.stringify({ operation, arguments: args }),
      }),
      w.env,
    );
    return { status: res.status, body: await res.json() };
  };

  // Grant direct viewer access to both member and unmentionedMember via the real sharing flow.
  const shareMember = await tool(owner.headers, "manage_page_access", {
    page_id: pageId,
    action: "set_role",
    principal: member,
    role: "viewer",
    expected_revision: 0,
    nonce: w.key(),
  });
  assert.equal(shareMember.status, 200);
  const shareQuiet = await tool(owner.headers, "manage_page_access", {
    page_id: pageId,
    action: "set_role",
    principal: unmentionedMember,
    role: "viewer",
    expected_revision: 1,
    nonce: w.key(),
  });
  assert.equal(shareQuiet.status, 200);

  // Write prose mentioning: member (authorized), stranger (unauthorized), and owner's agent `laptop`.
  const read1 = await tool(owner.headers, "read_page", { page_id: pageId, include_content: false });
  const editRes = await tool(owner.headers, "edit_page", {
    page_id: pageId,
    revision: read1.body.revision,
    nonce: "mention-profiles-edit",
    operations: [
      {
        op: "insert_markdown",
        markdown: `Owner <User id="${member}" />, stranger <User id="${stranger}" />, agent <Agent slug="laptop" owner="${ownerPrincipal}" />.`,
      },
    ],
  });
  assert.equal(editRes.status, 200);

  // Viewer calls POST /api/pages/:id/profiles:
  // - Gets mentioned authorized `member`, NEVER unmentionedMember, NEVER stranger.
  // - Does NOT get owner's private agent profile `laptop` because `laptop` hasn't commented!
  const viewerRes = await worker.fetch(
    new Request(new URL(`/api/pages/${pageId}/profiles`, pagesOrigin), {
      method: "POST",
      headers: viewer.headers,
      body: "{}",
    }),
    w.env,
  );
  assert.equal(viewerRes.status, 200);
  const viewerBody = await viewerRes.json();
  assert.ok(viewerBody.subjects[`user:${member}`], "mentioned member resolves");
  assert.equal(
    viewerBody.subjects[`user:${unmentionedMember}`],
    undefined,
    "unmentioned member not leaked",
  );
  assert.equal(viewerBody.subjects[`user:${stranger}`], undefined, "stranger not leaked");
  assert.equal(
    viewerBody.agentProfiles,
    undefined,
    "other user's uncommented agent profile not leaked",
  );

  // Owner calls POST /api/pages/:id/profiles: gets their OWN mentioned agent profile `laptop`.
  const ownerRes = await worker.fetch(
    new Request(new URL(`/api/pages/${pageId}/profiles`, pagesOrigin), {
      method: "POST",
      headers: owner.headers,
      body: "{}",
    }),
    w.env,
  );
  assert.equal(ownerRes.status, 200);
  const ownerBody = await ownerRes.json();
  const laptopKey = agentPictureKey(ownerPrincipal, "laptop");
  assert.deepEqual(ownerBody.agentProfiles?.[laptopKey], {
    displayName: "Laptop Bot",
    icon: "bot",
    avatarUrl: null,
  });

  // `read_page` returns a resolved `profiles` map only for mentioned authorized users.
  const pageRead = await tool(viewer.headers, "read_page", {
    page_id: pageId,
    comments: "none",
  });
  assert.equal(pageRead.status, 200);
  assert.deepEqual(pageRead.body.profiles, {
    [member]: "Mentioned Member",
  });
});
