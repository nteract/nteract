import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SERVER_SESSION_COOKIE,
  createServerAppSession,
  oidcDatabase,
  randomSecret,
  sealServerSecret,
  secretHash,
  serverSessionContext,
  serverSessionId,
} from "@nteract/session";
import worker from "./index.ts";
import { world } from "./projects-fixture.mjs";
import {
  RENDER_COOKIE,
  RENDER_LINK_LIMITS,
  RENDER_LINK_PREFIX,
  RENDER_LINK_TTL_MS,
  issueRenderLink,
} from "./render-links.ts";
import { imageAssetKey } from "./image-assets.ts";
import { storedUsage } from "./usage-store.ts";
import {
  exchangeAuthorizationCode,
  issueAuthorizationCode,
  revokeOAuthToken,
} from "./oauth-store.ts";
import { newCommentsDoc } from "../model/comments-test-support.mjs";

const origin = "https://pages.invalid";
const namespace = "user:anaconda-fixture";
const png = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAFElEQVR4nGP07NrPAAZMEIqBgQEAHAoBlkMvCokAAAAASUVORK5CYII=",
    "base64",
  ),
);
const assetId = "c".repeat(64);

class Bucket {
  objects = new Map();
  calls = [];
  async head(key) {
    this.calls.push(["head", key]);
    return this.objects.get(key) ?? null;
  }
  async get(key, options) {
    this.calls.push(["get", key]);
    const object = this.objects.get(key);
    const range = options?.range;
    const bytes =
      object && range
        ? object.bytes.slice(range.offset, range.offset + range.length)
        : object?.bytes;
    return object ? { ...object, ...(range && { range }), body: new Blob([bytes]).stream() } : null;
  }
  async list({ prefix = "" } = {}) {
    const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix));
    return { objects: keys.map((key) => ({ key })), truncated: false };
  }
  async put(key, value, options = {}) {
    const bytes =
      value instanceof Uint8Array
        ? value
        : typeof value === "string"
          ? new TextEncoder().encode(value)
          : new Uint8Array(await new Response(value).arrayBuffer());
    const stored = {
      key,
      bytes,
      size: bytes.byteLength,
      httpEtag: '"etag"',
      httpMetadata: options.httpMetadata ?? {},
      customMetadata: options.customMetadata ?? {},
    };
    this.objects.set(key, stored);
    return stored;
  }
  async delete(keys) {
    for (const key of [keys].flat()) this.objects.delete(key);
  }
}

/** Real Catalog and Page hosts (projects-fixture.mjs) with render links on
 * (`renderLinks: null` leaves the flag unset),
 * one Page the owner created, one stored image, and every request the
 * gateway sends a Page host, as sent. */
async function setup(t, { renderLinks = "true" } = {}) {
  const w = await world(t);
  w.env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN = origin;
  if (renderLinks !== null) w.env.PAGES_RENDER_LINKS = renderLinks;
  const bucket = new Bucket();
  w.env.PAGES_ASSETS = bucket;
  const pageId = await createPage(w, "Rendered");
  bucket.objects.set(imageAssetKey(pageId, assetId), {
    key: imageAssetKey(pageId, assetId),
    bytes: png,
    size: png.length,
    httpEtag: '"etag"',
    httpMetadata: { contentType: "image/png" },
  });
  const hops = [];
  const pages = w.env.PAGES;
  w.env.PAGES = {
    getByName(id) {
      const host = pages.getByName(id);
      return {
        fetch(request, init) {
          hops.push(request.clone());
          return host.fetch(request, init);
        },
      };
    },
  };
  return { w, pageId, bucket, hops };
}

async function createPage(w, title) {
  const created = await w.createPage({ title });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  return created.body.page_id;
}

const principals = (w) => ({ owner: w.owner, member: w.member, stranger: "x" });

/** A render link `who` minted on `pageId` with an API key, as the host
 * signs it, `at` the minting time. */
async function mint(w, pageId, who = "owner", { at = Date.now(), viewId } = {}) {
  const { url } = await issueRenderLink(w.page(pageId).ctx.storage, {
    pageId,
    viewId,
    identity: {
      principal: principals(w)[who],
      namespace,
      canWrite: true,
      credentialKind: "api-key",
      expiresAt: at + 60_000,
    },
    origin,
    now: at,
  });
  return url;
}

const tokenOf = (url) => new URL(url).hash.slice("#t=".length);

/** The exchange the render page's script makes, from this origin. */
const exchange = (w, pageId, token, headers = { origin, "sec-fetch-site": "same-origin" }) =>
  worker.fetch(
    new Request(`${origin}/render/${pageId}/session`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ token }),
    }),
    w.env,
  );

/** The render session cookie value the exchange set. */
async function opened(w, pageId, url) {
  const response = await exchange(w, pageId, tokenOf(url));
  assert.equal(response.status, 200, await response.clone().text());
  return response.headers.get("set-cookie").split(";")[0];
}

const read = (w, pageId, cookie, { path = "connect", method = "GET", headers = {} } = {}) =>
  worker.fetch(
    new Request(`${origin}/render/${pageId}/${path}`, {
      method,
      headers: { "sec-fetch-site": "same-origin", ...(cookie && { cookie }), ...headers },
    }),
    w.env,
  );

const body = async (response) => JSON.parse(await response.text());

function assertRenderHeaders(response, cache = "no-store") {
  assert.equal(response.headers.get("cache-control"), cache);
  assert.equal(response.headers.get("x-robots-tag"), "noindex");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("cross-origin-resource-policy"), "same-origin");
}

async function setRole(w, pageId, role, revision) {
  const result = await w.call("owner", "manage_page_access", {
    page_id: pageId,
    action: "set_role",
    principal: w.member,
    role,
    expected_revision: revision,
    nonce: w.key(),
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
}

test("the exchange sets one Page's render cookie once and never answers the token", async (t) => {
  const { w, pageId, hops } = await setup(t);
  const url = await mint(w, pageId);
  const response = await exchange(w, pageId, tokenOf(url));
  assert.equal(response.status, 200, await response.clone().text());
  assertRenderHeaders(response);
  const cookie = response.headers.get("set-cookie");
  const [pair, ...attributes] = cookie.split("; ");
  assert.ok(pair.startsWith(`${RENDER_COOKIE}=prs1.`));
  const maxAge = Number(attributes[1].slice("Max-Age=".length));
  assert.ok(maxAge > RENDER_LINK_TTL_MS / 1000 - 5 && maxAge <= RENDER_LINK_TTL_MS / 1000);
  assert.deepEqual(attributes, [
    `Path=/render/${pageId}/`,
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "Secure",
    "SameSite=Strict",
  ]);
  const answer = await body(response);
  assert.deepEqual(Object.keys(answer).sort(), ["expires_at", "page_id"]);
  assert.equal(answer.page_id, pageId);
  // The host hop carries the link in its own header and nothing a browser sent.
  const hop = hops.at(-1);
  assert.equal(new URL(hop.url).pathname, "/internal/render/session");
  assert.deepEqual([...hop.headers.keys()].sort(), ["content-type", "x-pages-render-link"]);
  const again = await exchange(w, pageId, tokenOf(url));
  assert.equal(again.status, 409);
  assert.equal((await body(again)).code, "render_link_used");
  assertRenderHeaders(again);
  assert.equal(again.headers.get("set-cookie"), null);
});

test("the exchange refuses a foreign, expired or malformed link and another origin", async (t) => {
  const { w, pageId, hops } = await setup(t);
  const otherId = await createPage(w, "Other");
  const refused = async (response, status, code) => {
    assert.equal(response.status, status);
    if (code) assert.equal((await body(response)).code, code);
    assert.equal(response.headers.get("set-cookie"), null);
    assertRenderHeaders(response);
  };
  await refused(
    await exchange(w, otherId, tokenOf(await mint(w, pageId))),
    401,
    "render_link_invalid",
  );
  const stale = await mint(w, pageId, "owner", { at: Date.now() - RENDER_LINK_TTL_MS - 1 });
  await refused(await exchange(w, pageId, tokenOf(stale)), 401, "render_link_invalid");
  await refused(await exchange(w, pageId, "pr1.forged.token"), 401, "render_link_invalid");
  const fresh = tokenOf(await mint(w, pageId));
  // A string that can't be a link token is a bad link, and no host is asked:
  // padded, with a newline or a character a header can't carry, too long,
  // or a session token.
  hops.length = 0;
  for (const token of [
    ` ${fresh} `,
    `${fresh}\n`,
    `pr1.\u00e9.x`,
    `pr1.\u2603.x`,
    `pr1.${"a".repeat(4096)}`,
    "",
    "prs1.a.b",
  ])
    await refused(await exchange(w, pageId, token), 401, "render_link_invalid");
  assert.deepEqual(hops, [], "a malformed token never reaches the host");
  hops.length = 0;
  for (const headers of [
    {},
    { "sec-fetch-site": "same-origin" },
    { origin: "https://evil.invalid", "sec-fetch-site": "same-origin" },
    { origin, "sec-fetch-site": "same-site" },
    { origin, "sec-fetch-site": "cross-site" },
  ])
    await refused(await exchange(w, pageId, fresh, headers), 403);
  assert.deepEqual(hops, [], "an origin refusal never reaches the host");
  for (const payload of ["", "[]", JSON.stringify({ token: fresh, extra: 1 }), "x".repeat(9000)]) {
    const response = await worker.fetch(
      new Request(`${origin}/render/${pageId}/session`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: payload,
      }),
      w.env,
    );
    await refused(response, 400, "invalid_arguments");
  }
  const get = await read(w, pageId, null, { path: "session", headers: { origin } });
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");
  // The unspent link still opens.
  assert.equal((await exchange(w, pageId, fresh)).status, 200);
});

test("with the flag off every render route answers render_unavailable and no host is asked", async (t) => {
  for (const renderLinks of [null, "false"]) {
    const { w, pageId, hops } = await setup(t, { renderLinks });
    const url = await mint(w, pageId);
    hops.length = 0;
    const responses = [
      await exchange(w, pageId, tokenOf(url)),
      await read(w, pageId, `${RENDER_COOKIE}=prs1.a.b`),
      await read(w, pageId, `${RENDER_COOKIE}=prs1.a.b`, { path: `assets/${assetId}` }),
    ];
    for (const response of responses) {
      assert.equal(response.status, 404);
      assert.equal((await body(response)).code, "render_unavailable");
      assertRenderHeaders(response);
    }
    assert.deepEqual(hops, []);
    // A Page host on such a deployment refuses the hop itself.
    const direct = await w.page(pageId).fetch(
      new Request("https://pages.internal/internal/render/session", {
        method: "POST",
        headers: { "content-type": "application/json", "x-pages-render-link": tokenOf(url) },
        body: JSON.stringify({ page_id: pageId }),
      }),
    );
    assert.equal(direct.status, 404);
    assert.equal((await direct.json()).code, "render_unavailable");
    // The render page's own address is the app shell's, untouched here.
    const shelled = [];
    w.env.ASSETS = {
      fetch: async (request) => {
        shelled.push(new URL(request.url).pathname);
        return new Response("<!doctype html><title>Pages</title>", {
          headers: { "content-type": "text/html" },
        });
      },
    };
    const shell = await worker.fetch(new Request(`${origin}/render/${pageId}`), w.env);
    assert.equal(shell.status, 200);
    assert.ok(shelled.length > 0);
  }
});

test("a minter holds at most 64 live links; an expired one frees its slot", async (t) => {
  const { w, pageId } = await setup(t);
  const storage = w.page(pageId).ctx.storage;
  const now = Date.now();
  for (let index = 0; index < RENDER_LINK_LIMITS.principal; index++)
    await storage.put(`${RENDER_LINK_PREFIX}seed-${index}`, {
      principal: w.owner,
      exp: index === 0 ? now + 30_000 : now + RENDER_LINK_TTL_MS,
    });
  t.mock.timers.enable({ apis: ["Date"], now });
  const url = await mint(w, pageId);
  const limited = await exchange(w, pageId, tokenOf(url));
  assert.equal(limited.status, 429);
  assert.equal((await body(limited)).code, "render_link_limit");
  // Another principal's links are not this one's.
  await setRole(w, pageId, "viewer", 0);
  assert.equal((await exchange(w, pageId, tokenOf(await mint(w, pageId, "member")))).status, 200);
  t.mock.timers.setTime(now + 31_000);
  assert.equal((await exchange(w, pageId, tokenOf(url))).status, 200);
  assert.equal(await storage.get(`${RENDER_LINK_PREFIX}seed-0`), undefined);
});

test("readers share 448 live links and the owner's 64 stay reserved", async (t) => {
  const { w, pageId } = await setup(t);
  await setRole(w, pageId, "viewer", 0);
  const storage = w.page(pageId).ctx.storage;
  const shared = RENDER_LINK_LIMITS.page - RENDER_LINK_LIMITS.principal;
  for (let index = 0; index < shared; index++)
    await storage.put(`${RENDER_LINK_PREFIX}crowd-${index}`, {
      principal: `reader-${index % 8}`,
      exp: Date.now() + RENDER_LINK_TTL_MS,
    });
  const member = await exchange(w, pageId, tokenOf(await mint(w, pageId, "member")));
  assert.equal(member.status, 429);
  assert.equal((await body(member)).code, "render_link_limit");
  assert.equal((await exchange(w, pageId, tokenOf(await mint(w, pageId)))).status, 200);
});

test("two exchanges of one link sent together open it once", async (t) => {
  const { w, pageId } = await setup(t);
  const token = tokenOf(await mint(w, pageId));
  const responses = await Promise.all([exchange(w, pageId, token), exchange(w, pageId, token)]);
  const statuses = responses.map((response) => response.status).sort();
  assert.deepEqual(statuses, [200, 409]);
  const used = responses.find((response) => response.status === 409);
  assert.equal((await body(used)).code, "render_link_used");
  assert.equal(responses.filter((response) => response.headers.get("set-cookie")).length, 1);
});

test("the viewer's routes ignore render headers a client sends", async (t) => {
  const { w, pageId } = await setup(t);
  const url = await mint(w, pageId);
  const cookie = await opened(w, pageId, url);
  const session = cookie.slice(`${RENDER_COOKIE}=`.length);
  const link = tokenOf(await mint(w, pageId));
  for (const path of [`/api/connect?page=${pageId}`, `/api/sync?page=${pageId}`]) {
    const response = await worker.fetch(
      new Request(`${origin}${path}`, {
        headers: {
          "x-pages-render": session,
          "x-pages-render-link": link,
          "sec-fetch-site": "same-origin",
        },
      }),
      w.env,
    );
    assert.equal(response.status, 401, `${path} ${await response.clone().text()}`);
  }
  // Straight to the Page host, the headers are no credential either.
  const direct = await w.page(pageId).fetch(
    new Request(`${origin}/api/connect?page=${pageId}`, {
      headers: { "x-pages-render": session, "x-pages-render-link": link },
    }),
  );
  assert.equal(direct.status, 401);
});

test("a Page in Trash refuses the exchange and its reads; a purge forgets its link ids", async (t) => {
  const { w, pageId } = await setup(t);
  const cookie = await opened(w, pageId, await mint(w, pageId));
  const url = await mint(w, pageId);
  const trashed = await w.call("owner", "delete_page", { page_id: pageId, nonce: w.key() });
  assert.equal(trashed.status, 200, JSON.stringify(trashed.body));
  const refused = await exchange(w, pageId, tokenOf(url));
  assert.equal(refused.status, 410);
  assert.equal((await body(refused)).code, "page_trashed");
  assert.equal((await read(w, pageId, cookie)).status, 410);
  assert.equal((await read(w, pageId, cookie, { path: `assets/${assetId}` })).status, 410);
  const storage = w.page(pageId).ctx.storage;
  const linkIds = async () => [...(await storage.list({ prefix: RENDER_LINK_PREFIX })).keys()];
  assert.equal((await linkIds()).length, 1);
  const preview = await w.call("owner", "purge_page", { page_id: pageId, action: "preview" });
  const purged = await w.call("owner", "purge_page", {
    page_id: pageId,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: w.key(),
  });
  assert.equal(purged.status, 200, JSON.stringify(purged.body));
  while (w.jobs.length) await Promise.allSettled(w.jobs.splice(0));
  assert.deepEqual(await linkIds(), []);
});

test("connect answers the minter's read-only view without comments, presence or a name", async (t) => {
  const { w, pageId, hops } = await setup(t);
  // The Page holds a comments document, as a Page with a discussion does.
  const page = w.page(pageId);
  const comments = newCommentsDoc();
  page.commentsUuid ??= crypto.randomUUID();
  page.commentsHandle = { doc: () => comments, update: async () => {}, broadcast() {} };
  const cookie = await opened(w, pageId, await mint(w, pageId));
  hops.length = 0;
  const response = await read(w, pageId, cookie);
  assert.equal(response.status, 200, await response.clone().text());
  assertRenderHeaders(response);
  const answer = await body(response);
  // Nothing about the minter: no identity, role or grant.
  assert.deepEqual(Object.keys(answer).sort(), [
    "access",
    "canWrite",
    "documentId",
    "documents",
    "page_id",
    "recordStorage",
    "serverSenderId",
  ]);
  assert.equal(answer.page_id, pageId);
  assert.equal(answer.canWrite, false);
  assert.deepEqual(answer.access, { canRead: true, canWrite: false, canComment: false });
  assert.equal(answer.documents.page.id, answer.documentId);
  assert.equal(Object.hasOwn(answer.documents, "comments"), false);
  assert.equal(Object.hasOwn(answer.documents, "state"), false);
  // The viewer's own connect, for the same owner, names its comments.
  const viewer = await w.page(pageId).fetch(
    new Request(`${origin}/api/connect?page=${pageId}`, {
      headers: { authorization: `Bearer ${w.token("owner")}` },
    }),
  );
  const full = await viewer.json();
  assert.equal(viewer.status, 200, JSON.stringify(full));
  assert.ok(full.peerProfiles);
  assert.ok(full.commentsDocumentId);
  assert.ok(full.documents.comments);
  // The host hop carries the cookie's value in its own header and nothing else.
  assert.equal(hops.length, 1);
  assert.deepEqual([...hops[0].headers.keys()].sort(), ["content-type", "x-pages-render"]);
});

test("connect advertises documents.state once pages.state exists and keeps comments excluded", async (t) => {
  const { w, pageId } = await setup(t);
  const page = w.page(pageId);
  const comments = newCommentsDoc();
  page.commentsUuid ??= crypto.randomUUID();
  page.commentsHandle = { doc: () => comments, update: async () => {}, broadcast() {} };

  const source = await w.call("owner", "edit_page", {
    page_id: pageId,
    revision: await pageRevision(w, pageId),
    nonce: w.key(),
    operations: [
      {
        op: "set_source",
        source_id: "code",
        name: "Code",
        media_type: "text/javascript",
        text: "export default { render() {} };\n",
        source_revision: null,
      },
    ],
  });
  assert.equal(source.status, 200, JSON.stringify(source.body));
  const view = await w.call("owner", "edit_page", {
    page_id: pageId,
    revision: await pageRevision(w, pageId),
    nonce: w.key(),
    operations: [
      {
        op: "set_view",
        view_id: "v1",
        title: "Region View",
        module: { source_id: "code" },
        state: { region: "All" },
        persistence: {
          region: { scope: "channel", name: "region", mode: "read-write" },
        },
        view_revision: null,
      },
    ],
  });
  assert.equal(view.status, 200, JSON.stringify(view.body));
  const stateWrite = await w.call("owner", "edit_page", {
    page_id: pageId,
    revision: await pageRevision(w, pageId),
    nonce: w.key(),
    operations: [{ op: "set_view_state", channel: "region", patch: { value: "North" } }],
  });
  assert.equal(stateWrite.status, 200, JSON.stringify(stateWrite.body));

  const cookie = await opened(w, pageId, await mint(w, pageId));
  const response = await read(w, pageId, cookie);
  assert.equal(response.status, 200, await response.clone().text());
  const answer = await body(response);
  assert.equal(answer.canWrite, false);
  assert.equal(Object.hasOwn(answer.documents, "comments"), false);
  assert.equal(answer.documents.state?.type, "pages.state");
  assert.equal(answer.documents.state?.format, 1);
  assert.ok(typeof answer.documents.state?.id === "string" && answer.documents.state.id.length > 0);
  // Matches the viewer's own connect descriptor for pages.state.
  const viewer = await w.page(pageId).fetch(
    new Request(`${origin}/api/connect?page=${pageId}`, {
      headers: { authorization: `Bearer ${w.token("owner")}` },
    }),
  );
  const full = await viewer.json();
  assert.deepEqual(answer.documents.state, full.documents.state);
});

test("a render cookie reads as its minter, whatever other credential the request carries", async (t) => {
  const { w, pageId } = await setup(t);
  await setRole(w, pageId, "viewer", 0);
  const before = structuredClone(w.page(pageId).metadata.acl.members[w.member]);
  const member = await opened(w, pageId, await mint(w, pageId, "member"));
  const ownerBearer = { authorization: `Bearer ${w.token("owner")}` };
  const both = await read(w, pageId, `other=1; ${member}`, { headers: ownerBearer });
  assert.equal(both.status, 200, await both.clone().text());
  assert.deepEqual(w.page(pageId).metadata.acl.members[w.member], before, "no name recorded");
  // The member's own viewer connect records one.
  const own = await w.page(pageId).fetch(
    new Request(`${origin}/api/connect?page=${pageId}`, {
      headers: { authorization: `Bearer ${w.token("member")}` },
    }),
  );
  assert.equal(own.status, 200);
  assert.notDeepEqual(w.page(pageId).metadata.acl.members[w.member], before);
  // The owner's bearer alone opens no render route.
  const bearer = await read(w, pageId, null, { headers: ownerBearer });
  assert.equal(bearer.status, 401);
  assert.equal((await body(bearer)).code, "render_session_invalid");
  // A sibling's cookie of the same name doesn't hide the real one.
  const shadowed = await read(w, pageId, `${RENDER_COOKIE}=prs1.forged.value; ${member}`);
  assert.equal(shadowed.status, 200);
  // A link is not a session.
  const link = tokenOf(await mint(w, pageId, "member"));
  const misused = await read(w, pageId, `${RENDER_COOKIE}=${link}`);
  assert.equal(misused.status, 401);
  assert.equal((await body(misused)).code, "render_session_invalid");
  // One Page's session opens nothing on another.
  const otherId = await createPage(w, "Other");
  const foreign = await read(w, otherId, member);
  assert.equal(foreign.status, 401);
  assert.equal((await body(foreign)).code, "render_session_invalid");
  // Removing the minter ends the render at the next read, though the request
  // also carries the owner's bearer: the cookie is the only credential read.
  await setRole(w, pageId, null, 1);
  const removed = await read(w, pageId, member, { headers: ownerBearer });
  assert.equal(removed.status, 403);
  const asset = await read(w, pageId, member, {
    path: `assets/${assetId}`,
    headers: ownerBearer,
  });
  assert.equal(asset.status, 403);
});

test("a render session ends at its expiry", async (t) => {
  const { w, pageId } = await setup(t);
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const cookie = await opened(w, pageId, await mint(w, pageId));
  assert.equal((await read(w, pageId, cookie)).status, 200);
  t.mock.timers.setTime(now + RENDER_LINK_TTL_MS);
  const expired = await read(w, pageId, cookie);
  assert.equal(expired.status, 401);
  assert.equal((await body(expired)).code, "render_session_invalid");
});

test("render assets serve bytes, HEAD and ranges with the cookie, and nothing without it", async (t) => {
  const { w, pageId, bucket } = await setup(t);
  const cookie = await opened(w, pageId, await mint(w, pageId));
  const path = `assets/${assetId}`;
  const get = await read(w, pageId, cookie, { path });
  assert.equal(get.status, 200, await get.clone().text());
  assertRenderHeaders(get, "private, no-store");
  assert.equal(get.headers.get("content-disposition"), "inline");
  assert.deepEqual(new Uint8Array(await get.arrayBuffer()), png);
  const head = await read(w, pageId, cookie, { path, method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.equal(head.headers.get("content-length"), String(png.length));
  const ranged = await read(w, pageId, cookie, {
    path,
    headers: { Range: "bytes=2-5", "If-Range": head.headers.get("etag") },
  });
  assert.equal(ranged.status, 206);
  assert.deepEqual(new Uint8Array(await ranged.arrayBuffer()), png.slice(2, 6));
  const stale = await read(w, pageId, cookie, {
    path,
    headers: { Range: "bytes=2-5", "If-Range": '"old"' },
  });
  assert.equal(stale.status, 200);
  bucket.calls.length = 0;
  const anonymous = await read(w, pageId, null, { path });
  assert.equal(anonymous.status, 401);
  assert.equal((await body(anonymous)).code, "render_session_invalid");
  assertRenderHeaders(anonymous);
  for (const headers of [
    { origin: "https://evil.invalid" },
    { "sec-fetch-site": "same-site" },
    { "sec-fetch-site": "cross-site" },
  ])
    assert.equal((await read(w, pageId, cookie, { path, headers })).status, 403);
  const post = await read(w, pageId, cookie, { path, method: "POST", headers: { origin } });
  assert.equal(post.status, 405);
  assert.deepEqual(bucket.calls, []);
});

// read_page with render ------------------------------------------------------

/** A browser session for `principal`, as the server sign-in flow stores it
 * (link-previews.test.mjs). */
async function browserSession(w, principal) {
  Object.assign(w.env, {
    NOTEBOOK_CLOUD_OIDC_FLOW: "server",
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: "render-link-session-fixture-".repeat(2),
  });
  const env = w.env;
  await oidcDatabase(env);
  const now = Math.floor(Date.now() / 1000);
  const token = randomSecret();
  const id = await serverSessionId(env, token);
  const context = serverSessionContext(env, origin);
  const session = await createServerAppSession(
    env,
    {
      principal,
      metadata: {
        provider: "oidc",
        principalNamespace: namespace,
        displayName: "Session Reader",
        email: "reader@example.invalid",
        emailVerified: true,
      },
    },
    id,
    now + 3600,
    now,
  );
  await env.DB.prepare(
    "INSERT INTO oidc_server_sessions (id,context,session_json,sealed,access_expires_at,idle_expires_at,absolute_expires_at) VALUES (?,?,?,?,?,?,?)",
  )
    .bind(
      id,
      context,
      JSON.stringify(session),
      await sealServerSecret(env, {}, `session:${id}:${context}`),
      now + 3600,
      now + 7200,
      now + 86400,
    )
    .run();
  return `${SERVER_SESSION_COOKIE}=${token}`;
}

/** A Pages OAuth access token for the owner, as a connected MCP client
 * holds it, and its client id for revocation. */
async function oauthToken(w) {
  const clientId = "https://chatgpt.com/oauth/client.json";
  const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const verifier = "v".repeat(43);
  const { code } = await issueAuthorizationCode(w.env, {
    clientId,
    redirectUri,
    resource: `${origin}/mcp`,
    scope: "pages:read pages:write offline_access",
    codeChallenge: await secretHash(verifier),
    identity: { principal: w.owner, namespace, displayName: "Fixture" },
  });
  const tokens = await exchangeAuthorizationCode(w.env, {
    code,
    clientId,
    redirectUri,
    resource: `${origin}/mcp`,
    codeVerifier: verifier,
  });
  return { token: tokens.access_token, clientId };
}

const mcpAs = async (w, authorization, name, args) => {
  const response = await worker.fetch(
    new Request(`${origin}/mcp`, {
      method: "POST",
      headers: {
        authorization,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    w.env,
  );
  return (await response.json()).result;
};

/** One Vega-Lite set_view operation with inline data, ready for edit_page. */
const inlineChart = (view_id = "chart", value = 1, view_revision = null) => ({
  op: "set_view",
  view_id,
  title: `Chart ${value}`,
  media_type: "application/vnd.vegalite.v6+json",
  spec: { data: { values: [{ a: value }] }, mark: "bar" },
  data: {},
  view_revision,
});

const pageRevision = async (w, pageId) => {
  const read_ = await w.call("owner", "read_page", { page_id: pageId, include_content: false });
  assert.equal(read_.status, 200, JSON.stringify(read_.body));
  return read_.body.revision;
};

test("edit_page set_view answers a preview link over /mcp and /api/tools, replays safely, and ordinary reads carry no preview", async (t) => {
  const { w, pageId } = await setup(t);
  const lines = [];
  const info = console.info;
  t.mock.method(console, "info", (line) => {
    lines.push(line);
    info(line);
  });
  const revision = await pageRevision(w, pageId);
  const createArgs = {
    page_id: pageId,
    revision,
    nonce: w.key(),
    operations: [inlineChart("chart", 1, null)],
  };
  const viaMcp = await w.mcp("owner", "edit_page", createArgs);
  assert.equal(viaMcp.isError, false, JSON.stringify(viaMcp));
  assert.equal(viaMcp.body.view_revision, "1");
  const updateArgs = {
    page_id: pageId,
    revision,
    nonce: w.key(),
    operations: [inlineChart("chart", 2, "1")],
  };
  const viaApi = await w.call("owner", "edit_page", updateArgs);
  assert.equal(viaApi.status, 200, JSON.stringify(viaApi.body));
  assert.equal(viaApi.body.view_revision, "2");
  for (const answer of [viaMcp.body, viaApi.body]) {
    assert.equal(answer.page_id, pageId);
    assert.equal(answer.url, `${origin}/p/${pageId}`);
    assert.equal(Object.hasOwn(answer, "hint"), false);
    assert.deepEqual(Object.keys(answer.preview).sort(), ["expires_at", "hint", "url"]);
    assert.equal(
      answer.preview.hint,
      "Open this one-time link in your own browser to check what the saved view drew.",
    );
    const url = new URL(answer.preview.url);
    assert.equal(url.origin, origin);
    assert.equal(url.pathname, `/render/${pageId}`);
    assert.equal(url.search, "?view=chart");
    assert.match(url.hash, /^#t=pr1\./);
    assert.ok(Date.parse(answer.preview.expires_at) <= Date.now() + RENDER_LINK_TTL_MS);
    assert.equal(
      answer.preview.url.split("pr1.").length,
      2,
      "the token appears once, in the fragment",
    );
  }
  // Minting stores nothing; each link opens once.
  assert.deepEqual(
    [...(await w.page(pageId).ctx.storage.list({ prefix: RENDER_LINK_PREFIX }))],
    [],
  );
  assert.equal((await exchange(w, pageId, tokenOf(viaMcp.body.preview.url))).status, 200);
  assert.equal((await exchange(w, pageId, tokenOf(viaApi.body.preview.url))).status, 200);
  // Retrying the same write after spending its preview link replays the edit
  // without bumping view_revision and mints a fresh unspent preview URL.
  const replayed = await w.mcp("owner", "edit_page", createArgs);
  assert.equal(replayed.isError, false, JSON.stringify(replayed));
  assert.equal(replayed.body.view_revision, "1");
  assert.notEqual(replayed.body.preview.url, viaMcp.body.preview.url);
  assert.equal((await exchange(w, pageId, tokenOf(replayed.body.preview.url))).status, 200);
  const usage = lines
    .filter((line) => typeof line === "string" && line.includes("pages.usage.v1"))
    .map((line) => JSON.parse(line));
  const links = usage.filter((line) => line.action === "render.link");
  const opens = usage.filter((line) => line.action === "render.open");
  assert.deepEqual(links.map((line) => line.surface).sort(), ["http-tools", "mcp", "mcp"]);
  assert.equal(opens.length, 3);
  // Both are rows the usage store keeps.
  for (const line of [...links, ...opens]) {
    assert.equal(line.outcome, "ok", JSON.stringify(line));
    assert.notEqual(storedUsage(line), null, JSON.stringify(line));
  }
  // Ordinary reads (including view reads) carry no previews.
  for (const args of [
    { page_id: pageId },
    { page_id: pageId, include_content: false },
    { page_id: pageId, views: true },
    { page_id: pageId, view_id: "chart" },
  ]) {
    const read_ = await w.mcp("owner", "read_page", args);
    assert.equal(read_.isError, false, JSON.stringify(read_));
    assert.equal(Object.hasOwn(read_.body, "preview"), false, JSON.stringify(args));
  }
});

test("read_page with render: link answers a whole-Page link over /mcp and /api/tools, and a view link names its view", async (t) => {
  const { w, pageId } = await setup(t);
  const lines = [];
  const info = console.info;
  t.mock.method(console, "info", (line) => {
    lines.push(line);
    info(line);
  });
  const saved = await w.call("owner", "edit_page", {
    page_id: pageId,
    revision: await pageRevision(w, pageId),
    nonce: w.key(),
    operations: [inlineChart()],
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const viaMcp = await w.mcp("owner", "read_page", { page_id: pageId, render: "link" });
  assert.equal(viaMcp.isError, false, JSON.stringify(viaMcp));
  const viaApi = await w.call("owner", "read_page", { page_id: pageId, render: "link" });
  assert.equal(viaApi.status, 200, JSON.stringify(viaApi.body));
  for (const answer of [viaMcp.body, viaApi.body]) {
    assert.deepEqual(Object.keys(answer).sort(), ["expires_at", "hint", "kind", "page_id", "url"]);
    assert.equal(answer.kind, "render_link");
    assert.equal(answer.page_id, pageId);
    assert.equal(
      answer.hint,
      "Open this one-time link in your own browser to check what the saved Page draws.",
    );
    // The whole Page: the Page holds a saved view, and the address names none.
    const url = new URL(answer.url);
    assert.equal(url.origin, origin);
    assert.equal(url.pathname, `/render/${pageId}`);
    assert.equal(url.search, "");
    assert.equal(url.searchParams.has("view"), false);
    assert.match(url.hash, /^#t=pr1\./);
    assert.ok(Date.parse(answer.expires_at) <= Date.now() + RENDER_LINK_TTL_MS);
    assert.equal(answer.url.split("pr1.").length, 2, "the token appears once, in the fragment");
  }
  // Minting stores nothing; each link opens once.
  assert.deepEqual(
    [...(await w.page(pageId).ctx.storage.list({ prefix: RENDER_LINK_PREFIX }))],
    [],
  );
  assert.equal((await exchange(w, pageId, tokenOf(viaMcp.body.url))).status, 200);
  assert.equal((await exchange(w, pageId, tokenOf(viaApi.body.url))).status, 200);
  const usage = lines
    .filter((line) => typeof line === "string" && line.includes("pages.usage.v1"))
    .map((line) => JSON.parse(line));
  const links = usage.filter(
    (line) => line.action === "render.link" && line.operation === "read_page",
  );
  assert.deepEqual(links.map((line) => line.surface).sort(), ["http-tools", "mcp"]);
  for (const line of links) {
    const stored = storedUsage(line);
    assert.notEqual(stored, null, JSON.stringify(line));
    // Neither the logged line nor the stored row carries the token or the URL.
    for (const record of [line, stored])
      assert.doesNotMatch(JSON.stringify(record), /pr1\.|\/render\//);
  }
  // A view link names the view in its query, with the view's hint.
  const view = await w.call("owner", "read_page", {
    page_id: pageId,
    view_id: "chart",
    render: "link",
  });
  assert.equal(view.status, 200, JSON.stringify(view.body));
  assert.equal(new URL(view.body.url).search, "?view=chart");
  assert.equal(
    view.body.hint,
    "Open this one-time link in your own browser to check what the saved view drew.",
  );
  const renderLinks = () =>
    lines.filter(
      (line) =>
        typeof line === "string" &&
        line.includes("pages.usage.v1") &&
        JSON.parse(line).action === "render.link",
    ).length;
  // The set_view preview, the two whole-Page links and the view link.
  const minted = renderLinks();
  assert.equal(minted, 4);
  for (const [view_id, status, code] of [
    ["missing", 404, "view_not_found"],
    ["not a view id!", 400, "invalid_view"],
  ]) {
    const refused = await w.call("owner", "read_page", {
      page_id: pageId,
      view_id,
      render: "link",
    });
    assert.equal(refused.status, status, view_id);
    assert.equal(refused.body.code, code, view_id);
    assert.equal(refused.body.url, undefined);
  }
  // Refused render calls and ordinary reads record no render.link.
  for (const args of [
    { page_id: pageId, render: "image" },
    { page_id: pageId, render: "link", comments: "none" },
    { page_id: pageId },
    { page_id: pageId, include_content: false },
    { page_id: pageId, views: true },
    { page_id: pageId, view_id: "chart" },
  ]) {
    await w.call("owner", "read_page", args);
    await w.mcp("owner", "read_page", args);
  }
  await w.call("stranger", "read_page", { page_id: pageId, render: "link" });
  assert.equal(renderLinks(), minted);
});

test("read_page refuses a render it can't make, and arguments render doesn't take", async (t) => {
  const { w, pageId } = await setup(t);
  const project = await w.createProject("Rendered project");
  for (const [args, status, code] of [
    [{ page_id: pageId, render: "image" }, 404, "render_unavailable"],
    [{ page_id: pageId, render: "pdf" }, 400, "invalid_arguments"],
    [{ project_id: project.project_id, render: "link" }, 400, "invalid_arguments"],
    [{ page_id: pageId, render: "link", include_content: false }, 400, "invalid_read_selector"],
    [{ page_id: pageId, render: "link", comments: "none" }, 400, "invalid_read_selector"],
  ]) {
    const api = await w.call("owner", "read_page", args);
    assert.equal(api.status, status, JSON.stringify(args));
    assert.equal(api.body.code, code, JSON.stringify(args));
    const mcp = await w.mcp("owner", "read_page", args);
    assert.equal(mcp.isError, true);
    assert.equal(mcp.body.code, code, JSON.stringify(args));
  }
  const image = await w.call("owner", "read_page", { page_id: pageId, render: "image" });
  assert.match(image.body.error, /render: "link"/);
  // A principal without access gets the usual refusal, and no link. Read
  // access runs before the view lookup, so a view_id the Page holds and one
  // it doesn't answer the same.
  const saved = await w.call("owner", "edit_page", {
    page_id: pageId,
    revision: await pageRevision(w, pageId),
    nonce: w.key(),
    operations: [inlineChart()],
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const strangerRefusal = await w.call("stranger", "read_page", {
    page_id: pageId,
    render: "link",
  });
  assert.equal(strangerRefusal.status, 403, JSON.stringify(strangerRefusal.body));
  for (const view_id of [undefined, "missing", "chart"]) {
    const stranger = await w.call("stranger", "read_page", {
      page_id: pageId,
      render: "link",
      ...(view_id && { view_id }),
    });
    assert.equal(stranger.status, strangerRefusal.status, String(view_id));
    assert.equal(stranger.body.code, strangerRefusal.body.code, String(view_id));
    assert.equal(stranger.body.url, undefined);
  }
  // A reader with the viewer role is an agent that can read the Page, so it
  // can mint a link.
  await setRole(w, pageId, "viewer", 0);
  const viewer = await w.call("member", "read_page", { page_id: pageId, render: "link" });
  assert.equal(viewer.status, 200, JSON.stringify(viewer.body));
  assert.equal(viewer.body.kind, "render_link");
  assert.equal((await exchange(w, pageId, tokenOf(viewer.body.url))).status, 200);
  // A Page in Trash makes none.
  await w.call("owner", "delete_page", { page_id: pageId, nonce: w.key() });
  const trashed = await w.call("owner", "read_page", { page_id: pageId, render: "link" });
  assert.equal(trashed.status, 410, JSON.stringify(trashed.body));
  assert.equal(trashed.body.code, "page_trashed");
  assert.equal(trashed.body.url, undefined);
});

test("with the flag off read_page refuses render with render_unavailable and asks no host", async (t) => {
  for (const renderLinks of [null, "false"]) {
    const { w, pageId, hops } = await setup(t, { renderLinks });
    const project = await w.createProject("Rendered project");
    hops.length = 0;
    for (const [who, args] of [
      ["owner", { page_id: pageId, render: "link" }],
      ["owner", { page_id: pageId, view_id: "chart", render: "link" }],
      ["owner", { page_id: pageId, render: "image" }],
      ["owner", { project_id: project.project_id, render: "link" }],
      ["owner", { page_id: pageId, render: "link", include_content: false }],
      ["stranger", { page_id: pageId, render: "link" }],
    ]) {
      const api = await w.call(who, "read_page", args);
      assert.equal(api.status, 404, JSON.stringify(args));
      assert.equal(api.body.code, "render_unavailable", JSON.stringify(args));
      assert.equal((await w.mcp(who, "read_page", args)).body.code, "render_unavailable");
    }
    assert.deepEqual(hops, []);
    // The argument check every tool call gets runs before the flag.
    const unknown = await w.call("owner", "read_page", {
      page_id: pageId,
      render: "link",
      bogus: 1,
    });
    assert.equal(unknown.status, 400, JSON.stringify(unknown.body));
    assert.equal(unknown.body.code, "invalid_arguments");
  }
});

test("a browser session can't make a render link with read_page", async (t) => {
  const { w, pageId } = await setup(t);
  const cookie = await browserSession(w, w.owner);
  const response = await worker.fetch(
    new Request(`${origin}/api/tools`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({
        operation: "read_page",
        arguments: { page_id: pageId, render: "link" },
      }),
    }),
    w.env,
  );
  const answer = await body(response);
  assert.equal(response.status, 403, JSON.stringify(answer));
  assert.equal(answer.code, "access_denied");
  assert.match(answer.error, /browser session/);
  assert.equal(answer.url, undefined);
});

test("the Page host checks the flag and the credential itself, before the view", async (t) => {
  const { w, pageId } = await setup(t);
  const page = w.page(pageId);
  const agent = {
    principal: w.owner,
    namespace,
    canWrite: true,
    credentialKind: "api-key",
    expiresAt: Date.now() + 60_000,
  };
  const refusal = async (identity, args) => {
    try {
      await page.renderLink(identity, { page_id: pageId, render: "link", ...args });
    } catch (error) {
      return { status: error.status, code: error.code };
    }
    assert.fail("renderLink minted a link");
  };
  // The host answers an eligible agent on its own, so the refusals below are
  // the host's checks and not a broken fixture.
  const minted = await page.renderLink(agent, { page_id: pageId, render: "link" });
  assert.equal(minted.kind, "render_link");
  // An ineligible credential is refused before the view is looked up: an
  // unknown view_id answers 403, not 404 view_not_found.
  for (const credentialKind of ["oidc", "upload-capability", "render-capability", undefined])
    assert.deepEqual(
      await refusal({ ...agent, credentialKind }, { view_id: "missing" }),
      { status: 403, code: "access_denied" },
      String(credentialKind),
    );
  // The flag off at the host alone, as when it changes between the gateway's
  // check and the host's.
  const env = page.env;
  page.env = { ...env, PAGES_RENDER_LINKS: "false" };
  t.after(() => (page.env = env));
  assert.deepEqual(await refusal(agent, {}), { status: 404, code: "render_unavailable" });
});

test("refused set_view writes carry no preview", async (t) => {
  const { w, pageId } = await setup(t);
  const revision = await pageRevision(w, pageId);
  // A principal without access gets the usual refusal, and no preview.
  const stranger = await w.call("stranger", "edit_page", {
    page_id: pageId,
    revision,
    nonce: w.key(),
    operations: [inlineChart()],
  });
  assert.equal(stranger.status, 403, JSON.stringify(stranger.body));
  assert.equal(Object.hasOwn(stranger.body, "preview"), false);
  // A malformed view is refused with no preview.
  const badView = await w.call("owner", "edit_page", {
    page_id: pageId,
    revision,
    nonce: w.key(),
    operations: [inlineChart("Bad View")],
  });
  assert.equal(badView.status, 400, JSON.stringify(badView.body));
  assert.equal(Object.hasOwn(badView.body, "preview"), false);
  // A Page in Trash refuses edits and returns no preview.
  await w.call("owner", "delete_page", { page_id: pageId, nonce: w.key() });
  const trashed = await w.call("owner", "edit_page", {
    page_id: pageId,
    revision,
    nonce: w.key(),
    operations: [inlineChart()],
  });
  assert.equal(trashed.status >= 400, true, JSON.stringify(trashed.body));
  assert.equal(Object.hasOwn(trashed.body, "preview"), false);
});

test("with the flag off set_view succeeds without preview and logs no render.link", async (t) => {
  for (const renderLinks of [null, "false"]) {
    const { w, pageId } = await setup(t, { renderLinks });
    const lines = [];
    t.mock.method(console, "info", (line) => lines.push(line));
    const revision = await pageRevision(w, pageId);
    const saved = await w.mcp("owner", "edit_page", {
      page_id: pageId,
      revision,
      nonce: w.key(),
      operations: [inlineChart()],
    });
    assert.equal(saved.isError, false, JSON.stringify(saved));
    assert.equal(saved.body.view_revision, "1");
    assert.equal(Object.hasOwn(saved.body, "preview"), false);
    assert.equal(Object.hasOwn(saved.body, "hint"), false);
    const links = lines
      .filter((line) => typeof line === "string" && line.includes("pages.usage.v1"))
      .map((line) => JSON.parse(line))
      .filter((line) => line.action === "render.link");
    assert.deepEqual(links, []);
  }
});

test("a browser session saves a view without a preview link", async (t) => {
  const { w, pageId } = await setup(t);
  const cookie = await browserSession(w, w.owner);
  const revision = await pageRevision(w, pageId);
  const response = await worker.fetch(
    new Request(`${origin}/api/tools`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({
        operation: "edit_page",
        arguments: {
          page_id: pageId,
          revision,
          nonce: w.key(),
          operations: [inlineChart()],
        },
      }),
    }),
    w.env,
  );
  const answer = await body(response);
  assert.equal(response.status, 200, JSON.stringify(answer));
  assert.equal(answer.view_revision, "1");
  assert.equal(Object.hasOwn(answer, "preview"), false);
  // Nor does its cookie open a render route.
  const read_ = await read(w, pageId, cookie);
  assert.equal(read_.status, 401);
  assert.equal((await body(read_)).code, "render_session_invalid");
});

test("an OAuth preview link ends when its grant is revoked", async (t) => {
  const { w, pageId } = await setup(t);
  const { token, clientId } = await oauthToken(w);
  const revision = await pageRevision(w, pageId);
  const saved = await mcpAs(w, `Bearer ${token}`, "edit_page", {
    page_id: pageId,
    revision,
    nonce: w.key(),
    operations: [inlineChart("chart", 1, null)],
  });
  assert.notEqual(saved.isError, true, JSON.stringify(saved));
  const link = saved.structuredContent.preview;
  const cookie = await opened(w, pageId, link.url);
  assert.equal((await read(w, pageId, cookie)).status, 200);
  const updated = await mcpAs(w, `Bearer ${token}`, "edit_page", {
    page_id: pageId,
    revision,
    nonce: w.key(),
    operations: [inlineChart("chart", 2, "1")],
  });
  assert.notEqual(updated.isError, true, JSON.stringify(updated));
  // A whole-Page link from read_page holds the same grant.
  const pageLink = await mcpAs(w, `Bearer ${token}`, "read_page", {
    page_id: pageId,
    render: "link",
  });
  assert.notEqual(pageLink.isError, true, JSON.stringify(pageLink));
  assert.equal(pageLink.structuredContent.kind, "render_link");
  const pageCookie = await opened(w, pageId, pageLink.structuredContent.url);
  assert.equal((await read(w, pageId, pageCookie)).status, 200);
  const unopened = await mcpAs(w, `Bearer ${token}`, "read_page", {
    page_id: pageId,
    render: "link",
  });
  assert.notEqual(unopened.isError, true, JSON.stringify(unopened));
  await revokeOAuthToken(w.env, { token, clientId });
  for (const ended of [cookie, pageCookie]) {
    const revoked = await read(w, pageId, ended);
    assert.equal(revoked.status, 401);
    assert.equal((await body(revoked)).code, "render_session_invalid");
  }
  const unopenedExchange = await exchange(w, pageId, tokenOf(unopened.structuredContent.url));
  assert.equal(unopenedExchange.status, 401);
  assert.equal((await body(unopenedExchange)).code, "render_link_invalid");
  const exchanged = await exchange(w, pageId, tokenOf(updated.structuredContent.preview.url));
  assert.equal(exchanged.status, 401);
  assert.equal((await body(exchanged)).code, "render_link_invalid");
});
