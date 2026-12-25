import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import { BUILD_FORMATS } from "../model/document-types.ts";
import { BUILD_FEATURES } from "../model/schema-features.ts";
import { nodeAddresses } from "../model/addresses.ts";
import { cbor } from "../shared/cbor.ts";
import { channelStateKey } from "../shared/view-state.ts";
import { hostTreeOf } from "../sync/host-handle.ts";
import { decodeFrame, encodeFrame } from "../sync/wire.ts";
import worker from "./index.ts";
import { createAuthFixture } from "../auth-fixtures.mjs";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { browserSession, SESSION_SECRET } from "./browser-session-fixture.mjs";
import { Page } from "./index.ts";
import {
  RENDER_COOKIE,
  RENDER_CREDENTIAL,
  RENDER_LINK_TTL_MS,
  exchangeRenderLink,
  issueRenderLink,
  screenRenderLink,
  screenRenderSession,
} from "./render-links.ts";
import {
  exchangeAuthorizationCode,
  issueAuthorizationCode,
  revokeOAuthToken,
} from "./oauth-store.ts";
import { secretHash } from "@nteract/session";
import { storedUsage } from "./usage-store.ts";
import { authenticate, withDomainAccess } from "./auth.ts";

const origin = "https://pages.invalid";
const namespace = "user:anaconda-fixture";
const pageId = "44444444-4444-4444-8444-444444444444";

// A Cloudflare WebSocketPair double that delivers binary frames and close
// codes across the pair (project-socket.test.mjs), so the gateway and the
// Page host run their real socket paths.
class Socket extends EventTarget {
  readyState = 1;
  closed = null;
  accept() {}
  send(data) {
    if (this.readyState !== 1) return;
    this.other.dispatchEvent(new MessageEvent("message", { data }));
  }
  close(code = 1000, reason = "") {
    if (this.closed) return;
    this.closed = { code, reason };
    this.other.closed = { code, reason };
    this.readyState = 3;
    this.other.readyState = 3;
    for (const socket of [this, this.other])
      socket.dispatchEvent(Object.assign(new Event("close"), { code, reason }));
  }
}

function installWebSocketPair(t) {
  const PreviousPair = globalThis.WebSocketPair;
  const PreviousResponse = globalThis.Response;
  globalThis.WebSocketPair = class WebSocketPair {
    constructor() {
      const a = new Socket();
      const b = new Socket();
      a.other = b;
      b.other = a;
      return { 0: a, 1: b };
    }
  };
  globalThis.Response = class extends PreviousResponse {
    constructor(body, init) {
      if (init?.status === 101) {
        super(null, { status: 200 });
        Object.defineProperty(this, "status", { value: 101 });
        this.webSocket = init.webSocket;
        return;
      }
      super(body, init);
    }
  };
  t.after(() => {
    globalThis.WebSocketPair = PreviousPair;
    globalThis.Response = PreviousResponse;
  });
}

/** Event loop turns for work that needs no I/O: a frame relayed, a close
 * handled. A wait on signing or D1 uses `until`. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise(setImmediate);
};

/** Turns the event loop until `done()` holds. The bound is on the real
 * clock, which the mocked timers leave alone. */
const until = async (done, what, ms = 10_000) => {
  const deadline = performance.now() + ms;
  while (!done()) {
    assert.ok(performance.now() < deadline, `timed out waiting for ${what}`);
    await new Promise(setImmediate);
  }
};

/** Moves the mocked clock on, then waits for every renewal the move began
 * to answer and for the host to act on the answer. A renewal verifies a
 * signature and may read D1, so it takes real time. */
const advance = async (t, h, ms) => {
  t.mock.timers.tick(ms);
  await until(
    () => h.renewals.answered === h.renewals.started,
    "the render sockets' renewals to answer",
  );
  await settle();
};

const closed = (render, what) => until(() => render.socket.closed, what);

class Storage {
  values = new Map();
  async get(key) {
    return structuredClone(this.values.get(key));
  }
  async put(key, value) {
    if (typeof key === "object") {
      for (const [name, entry] of Object.entries(key))
        this.values.set(name, structuredClone(entry));
      return;
    }
    this.values.set(key, structuredClone(value));
  }
  async delete(key) {
    for (const name of Array.isArray(key) ? key : [key]) this.values.delete(name);
  }
  async list({ prefix = "", limit = Infinity, startAfter } = {}) {
    const keys = [...this.values.keys()]
      .filter((key) => key.startsWith(prefix) && (!startAfter || key > startAfter))
      .sort()
      .slice(0, limit);
    return new Map(keys.map((key) => [key, structuredClone(this.values.get(key))]));
  }
  async sync() {}
}

/**
 * A real Page host behind the real gateway, under mocked timers: the owner
 * created it, the member edits it, render links are on unless
 * `renderLinks` is false, and `hops` lists every path the gateway asks the
 * host for.
 */
async function setup(t, { renderLinks = true } = {}) {
  installWebSocketPair(t);
  const auth = await createAuthFixture();
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  t.mock.method(globalThis, "fetch", auth.fetch);
  t.mock.method(console, "error", () => {});
  const owner = `user:anaconda-fixture:${auth.subject}`;
  const member = "user:anaconda-fixture:member-user";
  const tokens = { owner: auth.apiKey(), member: auth.apiKey({ userId: "member-user" }) };
  const storage = new Storage();
  const hops = [];
  const sent = [];
  let page;
  const env = {
    ...auth.env,
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    NOTEBOOK_CLOUD_APP_SESSION_SECRET: SESSION_SECRET,
    DB: sqliteD1(t).open(),
    ...(renderLinks && { PAGES_RENDER_LINKS: "true" }),
    CATALOGS: { getByName: () => ({ fetch: async () => Response.json({ ok: true }) }) },
    // Inline sources store their bytes here (set_source with text).
    PAGES_ASSETS: {
      objects: new Map(),
      async head(key) {
        return this.objects.get(key) ?? null;
      },
      async put(key, bytes, options) {
        const object = { key, bytes: bytes.slice(), size: bytes.length, ...options };
        this.objects.set(key, object);
        return object;
      },
      async get(key) {
        const object = this.objects.get(key);
        return object && { ...object, text: async () => new TextDecoder().decode(object.bytes) };
      },
    },
    PAGES: {
      getByName: (id) => ({
        fetch: (request) => {
          hops.push(new URL(request.url).pathname);
          sent.push(request);
          return id === pageId
            ? page.fetch(request)
            : Promise.resolve(Response.json({ error: "Not found" }, { status: 404 }));
        },
      }),
    },
  };
  page = new Page(
    { id: { name: pageId }, storage, blockConcurrencyWhile: (fn) => fn(), waitUntil() {} },
    env,
  );
  t.after(async () => {
    await page.plain?.close();
    page.projectLease?.stop();
  });
  // Counts each render socket renewal as it starts and as it answers, so a
  // test can wait for the ones in flight (`advance`).
  const renewals = { started: 0, answered: 0 };
  const renderSocketTerms = page.renderSocketTerms.bind(page);
  page.renderSocketTerms = (request) => {
    const terms = renderSocketTerms(request);
    return {
      ...terms,
      renew: async () => {
        renewals.started++;
        try {
          return await terms.renew();
        } finally {
          renewals.answered++;
        }
      },
    };
  };
  let nonces = 0;
  const call = async (who, path, body, credential = { authorization: `Bearer ${tokens[who]}` }) => {
    const response = await page.fetch(
      new Request(`${origin}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { ...credential, "x-pages-driver": "ChatGPT" },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      }),
    );
    return { status: response.status, body: await response.json() };
  };
  const tool = (who, operation, args = {}) =>
    call(who, "/internal/tool", {
      operation,
      arguments: { page_id: pageId, nonce: `render-socket-${++nonces}`, ...args },
    });
  const created = await call("owner", "/internal/create", {
    page_id: pageId,
    title: "Rendered",
    markdown: "Some text",
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  // The owner shares from the browser; their API key can't.
  const access = async (args) =>
    call(
      "owner",
      "/internal/access",
      { action: "set_role", nonce: `render-socket-${++nonces}`, ...args },
      await browserSession(env, owner, { origin }),
    );
  const shared = await access({ principal: member, role: "editor", expected_revision: 0 });
  assert.equal(shared.status, 200, JSON.stringify(shared.body));
  return { env, page, storage, owner, member, tokens, hops, sent, call, tool, access, renewals };
}

/** A render link `who` minted on the Page with an API key, signed as the
 * host signs one, `identity` overriding the minter's. */
const mint = (h, who = "member", identity = {}) =>
  issueRenderLink(h.storage, {
    pageId,
    identity: {
      principal: h[who],
      namespace,
      canWrite: true,
      credentialKind: "api-key",
      expiresAt: Date.now() + 60_000,
      ...identity,
    },
    origin,
  }).then(({ url }) => url);

/** The render cookie the gateway sets for a link. */
async function exchange(h, url) {
  const response = await worker.fetch(
    new Request(`${origin}/render/${pageId}/session`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ token: new URL(url).hash.slice("#t=".length) }),
    }),
    h.env,
  );
  assert.equal(response.status, 200, await response.clone().text());
  return response.headers.get("set-cookie").split(";")[0];
}

const renderCookie = async (h, who, identity) => exchange(h, await mint(h, who, identity));

const query = (sender) =>
  `sync=automerge&formats=${BUILD_FORMATS}&schema_features=${BUILD_FEATURES.join(",")}` +
  `&sender=${sender}`;

const freshSender = () => `b-${crypto.randomUUID()}`;

/** The upgrade a render page's script makes, from this origin. */
const renderUpgrade = (h, headers, { page = pageId, sender = freshSender() } = {}) =>
  worker.fetch(
    new Request(
      `${origin}/render/${page}/sync?${query(sender)}&page=${page}` +
        "&activity_epoch=00000000-0000-4000-8000-000000000000",
      { headers: { upgrade: "websocket", origin, "sec-fetch-site": "same-origin", ...headers } },
    ),
    h.env,
  );

/** A signed-in member's socket, with its bearer token. */
const viewerUpgrade = (h, who = "member", sender = freshSender()) =>
  worker.fetch(
    new Request(`${origin}/api/sync?${query(sender)}&page=${pageId}`, {
      headers: { upgrade: "websocket", authorization: `Bearer ${h.tokens[who]}` },
    }),
    h.env,
  );

/** The gateway's sync hop, sent straight to the Page host with a `sender`
 * the gateway would drop: the host's own decision, without the gateway's. */
const hostUpgrade = (h, cookie, sender) =>
  h.page.fetch(
    new Request(`https://pages.internal/internal/render/sync?${query(sender)}`, {
      headers: { upgrade: "websocket", "x-pages-render": cookie.slice(cookie.indexOf("=") + 1) },
    }),
  );

/** A client over one socket: the frames it received, and a sync of one
 * document, from nothing unless `doc` is given. */
function client(socket) {
  const frames = [];
  socket.addEventListener("message", ({ data }) => frames.push(decodeFrame(new Uint8Array(data))));
  let round = 0;
  const sync = async (documentId, doc = A.init(), state = A.initSyncState()) => {
    const id = hostTreeOf(documentId);
    let seen = frames.length;
    for (let pass = 0; pass < 6; pass++) {
      const [next, message] = A.generateSyncMessage(doc, state);
      state = next;
      socket.send(encodeFrame({ t: "sync", doc: id, m: message ?? null, r: ++round }));
      await settle();
      for (const frame of frames.slice(seen))
        if (frame.t === "sync" && frame.doc === id && frame.m)
          [doc, state] = A.receiveSyncMessage(doc, state, frame.m);
      seen = frames.length;
    }
    return { doc, state };
  };
  const of = (documentId, type) =>
    frames.filter((frame) => frame.doc === hostTreeOf(documentId) && (!type || frame.t === type));
  return { socket, frames, sync, of };
}

async function opened(response) {
  assert.equal(response.status, 101, response.status === 101 ? "" : await response.text());
  const socket = response.webSocket;
  await settle();
  assert.equal(socket.closed, null, JSON.stringify(socket.closed));
  return client(socket);
}

const eph = (documentId, sender) =>
  encodeFrame({
    t: "eph",
    doc: hostTreeOf(documentId),
    e: {
      messageId: crypto.randomUUID(),
      origin: { kind: "pages-session", id: sender },
      payload: new Uint8Array(cbor.encode({ kind: "presence", cursor: 1 })),
    },
  });

const documentId = (h) => h.page.metadata.documentId;
const openConnections = (h) =>
  [...h.page.plain.host.connections()].filter((conn) => !conn.trusted && !conn.closed);
const hostHeads = (h) => A.getHeads(h.page.handle.doc());

test("a render cookie opens a socket that syncs the Page through the gateway", async (t) => {
  const h = await setup(t);
  // A host that hibernates sockets, where every identity carries an OIDC
  // session check: the render socket still stays resident, since the
  // hibernated path re-authenticates with that check alone.
  h.page.supportsHibernation = () => true;
  const check = { entries: [{ kid: "k1", id: "session" }], origin };
  h.page.oidcSessionChecks = { get: () => check, set() {} };
  const cookie = await renderCookie(h);
  h.hops.length = 0;
  const render = await opened(await renderUpgrade(h, { cookie: `a=1; ${cookie}` }));
  assert.deepEqual(h.hops, ["/internal/render/sync"]);
  const { doc } = await render.sync(documentId(h));
  assert.deepEqual(A.getHeads(doc), hostHeads(h));
  assert.equal(doc.title, "Rendered");
  // The hop carries the session and the sync parameters, nothing else.
  const hop = h.sent.at(-1);
  const url = new URL(hop.url);
  assert.equal(url.pathname, "/internal/render/sync");
  assert.deepEqual([...new Set(url.searchParams.keys())].sort(), [
    "formats",
    "schema_features",
    "sync",
  ]);
  assert.deepEqual([...hop.headers.keys()].sort(), ["upgrade", "x-pages-render"]);
  // It is never hibernated: the host keeps it as a resident socket.
  assert.equal(h.page.hibernated.size, 0);
  assert.equal(h.page.wires.size, 1);
  const [conn] = [...h.page.plain.host.connections()].filter((conn) => !conn.trusted);
  assert.equal(conn.identity.credentialKind, RENDER_CREDENTIAL);
  assert.equal(conn.ephemeral, false);
  assert.deepEqual([...conn.readableKinds].sort(), ["page", "sources", "state", "table", "view"]);
});

test("a render socket never takes a member's sender, and a member never takes its own", async (t) => {
  const h = await setup(t);
  const memberSender = freshSender();
  const member = await opened(await viewerUpgrade(h, "member", memberSender));
  // Both the member's socket and the render link authenticate with the
  // member's API key, so they share principal and driver.
  const cookie = await renderCookie(h, "member");
  const viaGateway = await opened(await renderUpgrade(h, { cookie }, { sender: memberSender }));
  const direct = await opened(await hostUpgrade(h, cookie, memberSender));
  assert.equal(member.socket.closed, null, "the member's socket stays open");
  const [memberConn] = openConnections(h).filter((conn) => conn.ephemeral !== false);
  const renders = openConnections(h).filter((conn) => conn.ephemeral === false);
  assert.equal(memberConn.senderId, memberSender);
  assert.equal(renders.length, 2);
  for (const conn of renders) {
    assert.equal(conn.principal, memberConn.principal);
    assert.equal(conn.driver, memberConn.driver);
    assert.notEqual(conn.senderId, memberSender);
  }
  // A member socket asking for a render connection's id gets a fresh one and
  // closes nothing. (Each is closed after, within the four sockets one
  // account may hold.)
  for (const held of renders.map((conn) => conn.senderId)) {
    const asking = await opened(await viewerUpgrade(h, "member", held));
    assert.equal(viaGateway.socket.closed, null);
    assert.equal(direct.socket.closed, null);
    const ids = openConnections(h).map((conn) => conn.senderId);
    assert.equal(ids.length, 4);
    assert.equal(ids.filter((id) => id === held).length, 1, "the id stays the render socket's");
    asking.socket.close();
    await settle();
  }
  assert.equal(member.socket.closed, null);
});

test("the render socket refuses another origin, no cookie, the wrong capability and a Page in Trash", async (t) => {
  const h = await setup(t);
  const cookie = await renderCookie(h);
  const refused = async (response, status, code) => {
    assert.equal(response.status, status);
    if (code) assert.equal((await response.json()).code, code);
  };
  h.hops.length = 0;
  for (const headers of [
    { cookie, origin: "https://evil.invalid" },
    { cookie, "sec-fetch-site": "same-site" },
    { cookie, "sec-fetch-site": "cross-site" },
  ])
    await refused(await renderUpgrade(h, headers), 403);
  // No Origin header at all: an upgrade needs one.
  const bare = await worker.fetch(
    new Request(`${origin}/render/${pageId}/sync?${query("s")}`, {
      headers: { upgrade: "websocket", cookie },
    }),
    h.env,
  );
  await refused(bare, 403);
  assert.deepEqual(h.hops, [], "an origin refusal never reaches the host");
  await refused(await renderUpgrade(h, {}), 401, "render_session_invalid");
  await refused(
    await renderUpgrade(h, { authorization: `Bearer ${h.tokens.member}` }),
    401,
    "render_session_invalid",
  );
  // A link token in the cookie never reaches the host.
  const link = new URL(await mint(h)).hash.slice("#t=".length);
  await refused(
    await renderUpgrade(h, { cookie: `${RENDER_COOKIE}=${link}` }),
    401,
    "render_session_invalid",
  );
  assert.deepEqual(h.hops, []);
  // A session for another Page, signed with this Page's own key, opens
  // nothing here.
  const elsewhere = "55555555-5555-4555-8555-555555555555";
  const { url: foreignLink } = await issueRenderLink(h.storage, {
    pageId: elsewhere,
    identity: {
      principal: h.member,
      namespace,
      canWrite: true,
      credentialKind: "api-key",
      expiresAt: Date.now() + 60_000,
    },
    origin,
  });
  const claims = await screenRenderLink(h.storage, new URL(foreignLink).hash.slice(3), {
    pageId: elsewhere,
    now: Date.now(),
  });
  const { session } = await exchangeRenderLink(h.storage, claims, h.owner);
  await refused(
    await renderUpgrade(h, { cookie: `${RENDER_COOKIE}=${session}` }),
    401,
    "render_session_invalid",
  );
  // A plain GET is no upgrade.
  const plain = await worker.fetch(
    new Request(`${origin}/render/${pageId}/sync`, {
      headers: { origin, "sec-fetch-site": "same-origin", cookie },
    }),
    h.env,
  );
  assert.equal(plain.status, 426);
  // A Page in Trash: the owner's render session is refused as trashed, a
  // member's as a reader the Page no longer admits.
  const owned = await renderCookie(h, "owner");
  const revision = (await h.tool("owner", "read_page", { include_content: false })).body.revision;
  const trashed = await h.call("owner", "/internal/trash", {
    page_id: pageId,
    revision,
    nonce: "render-socket-trash",
  });
  assert.equal(trashed.status, 200, JSON.stringify(trashed.body));
  await refused(await renderUpgrade(h, { cookie: owned }), 410, "page_trashed");
  await refused(await renderUpgrade(h, { cookie }), 403);
});

test("with the flag off the render socket answers render_unavailable and asks no host", async (t) => {
  const h = await setup(t, { renderLinks: false });
  h.hops.length = 0;
  const response = await renderUpgrade(h, { cookie: `${RENDER_COOKIE}=prs1.a.b` });
  assert.equal(response.status, 404);
  assert.equal((await response.json()).code, "render_unavailable");
  assert.deepEqual(h.hops, []);
});

test("a render socket reads as its minter: removing the member closes it and refuses the next", async (t) => {
  const h = await setup(t);
  const cookie = await renderCookie(h, "member");
  const ownerBearer = { authorization: `Bearer ${h.tokens.owner}` };
  const render = await opened(await renderUpgrade(h, { cookie, ...ownerBearer }));
  await render.sync(documentId(h));
  const removed = await h.access({ principal: h.member, role: null, expected_revision: 1 });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  await settle();
  if (!render.socket.closed) {
    render.socket.send(encodeFrame({ t: "sync", doc: hostTreeOf(documentId(h)), m: null, r: 99 }));
    await settle();
  }
  assert.ok(render.socket.closed, "the open socket closes");
  const again = await renderUpgrade(h, { cookie, ...ownerBearer });
  assert.ok(
    again.status === 403 || (again.status === 101 && again.webSocket.closed),
    `refused: ${again.status}`,
  );
});

test("a render socket is never served the comments document; a member's socket is", async (t) => {
  const h = await setup(t);
  const live = h.page.handle.doc();
  const [node] = nodeAddresses(live, Object.keys(live.blocks)[0]);
  const commented = await h.tool("member", "manage_page_comment", {
    action: "add",
    node_id: node,
    body: "Looks good",
  });
  assert.equal(commented.status, 200, JSON.stringify(commented.body));
  const connect = await h.call("member", `/api/connect?page=${pageId}`);
  const commentsId = connect.body.commentsDocumentId;
  assert.ok(commentsId);
  const render = await opened(await renderUpgrade(h, { cookie: await renderCookie(h) }));
  const { doc } = await render.sync(commentsId);
  assert.deepEqual(A.getHeads(doc), []);
  assert.ok(render.of(commentsId).length > 0);
  for (const frame of render.of(commentsId)) {
    assert.equal(frame.m, null);
    assert.equal(frame.has, false);
  }
  const member = await opened(await viewerUpgrade(h));
  const synced = await member.sync(commentsId);
  assert.notDeepEqual(A.getHeads(synced.doc), []);
});

test("a render socket takes no part in presence, in or out", async (t) => {
  const h = await setup(t);
  const render = await opened(await renderUpgrade(h, { cookie: await renderCookie(h) }));
  await render.sync(documentId(h));
  const memberSender = crypto.randomUUID();
  const member = await opened(await viewerUpgrade(h, "member", memberSender));
  await member.sync(documentId(h));
  // The member's discovery and the profiles it hears name the member's own
  // socket and no render socket, though the render link's minter is the
  // member too.
  const minted = (profiles) =>
    Object.values(profiles).filter((profile) => profile.principal === h.member);
  const connect = await h.call("member", `/api/connect?page=${pageId}`);
  assert.equal(minted(connect.body.peerProfiles).length, 1);
  const heard = member.frames
    .filter((frame) => frame.t === "eph")
    .map((frame) => cbor.decode(frame.e.payload))
    .filter((message) => message.kind === "identity-profiles");
  assert.ok(heard.length > 0);
  for (const message of heard) assert.equal(minted(message.peerProfiles).length, 1);
  // Presence from the member, and a write, reach the render socket as no
  // ephemeral frame.
  member.socket.send(eph(documentId(h), memberSender));
  await settle();
  const edited = await h.tool("member", "edit_page", {
    revision: (await h.tool("member", "read_page", { include_content: false })).body.revision,
    operations: [{ op: "insert_markdown", markdown: "More text" }],
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  await settle();
  assert.deepEqual(
    render.frames.filter((frame) => frame.t === "eph"),
    [],
  );
  // The render socket's own presence is dropped.
  const before = member.frames.filter((frame) => frame.t === "eph").length;
  render.socket.send(eph(documentId(h), "render-sender"));
  await settle();
  const relayed = member.frames
    .filter((frame) => frame.t === "eph")
    .slice(before)
    .filter((frame) => frame.sender?.kind === "pages-session");
  assert.deepEqual(relayed, []);
});

/** Give the Page a JavaScript source and a Vega-Lite view, and answer the
 * ids of the Page, sources and view documents. */
async function sourcedAndViewed(h) {
  const read = await h.tool("member", "read_page", { include_content: false });
  const edited = await h.tool("member", "edit_page", {
    revision: read.body.revision,
    operations: [
      {
        op: "set_source",
        source_id: "code",
        name: "Code",
        media_type: "text/javascript",
        text: "export function render({ el }) { el.textContent = 'hi'; }\n",
        source_revision: null,
      },
    ],
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const viewed = await h.tool("member", "edit_page", {
    revision: (await h.tool("member", "read_page", { include_content: false })).body.revision,
    operations: [
      {
        op: "set_view",
        view_id: "daily",
        title: "Daily",
        media_type: "application/vnd.vegalite.v6+json",
        spec: { data: { values: [{ a: 1 }] }, mark: "point" },
        data: {},
        view_revision: null,
      },
    ],
  });
  assert.equal(viewed.status, 200, JSON.stringify(viewed.body));
  const { documents } = (await h.call("member", `/api/connect?page=${pageId}`)).body;
  assert.ok(documents.views?.daily, JSON.stringify(documents));
  return { page: documentId(h), sources: documents.sources.id, view: documents.views.daily };
}

const storedHeads = async (h, id) => A.getHeads(await h.page.plain.host.document(hostTreeOf(id)));

test("a render socket writes nothing: every change it sends is dropped unrefused", async (t) => {
  const h = await setup(t);
  const ids = await sourcedAndViewed(h);
  const member = await opened(await viewerUpgrade(h));
  for (const id of Object.values(ids)) await member.sync(id);
  const render = await opened(await renderUpgrade(h, { cookie: await renderCookie(h) }));
  const stripped = h.page.plain.host.stats.stripped;
  for (const [kind, id] of Object.entries(ids)) {
    const synced = await render.sync(id);
    assert.notDeepEqual(A.getHeads(synced.doc), [], `${kind} is read`);
    const before = await storedHeads(h, id);
    const heard = member.of(id, "sync").length;
    const changed = A.change(synced.doc, (draft) => {
      draft.renderWrote = kind;
    });
    await render.sync(id, changed, synced.state);
    assert.deepEqual(await storedHeads(h, id), before, `${kind} is unchanged`);
    assert.deepEqual(
      member
        .of(id, "sync")
        .slice(heard)
        .filter((frame) => frame.m),
      [],
      `the member hears nothing of the ${kind} change`,
    );
    assert.deepEqual(render.of(id, "refused"), [], `the ${kind} change is not refused`);
  }
  assert.ok(h.page.plain.host.stats.stripped > stripped, "the changes were stripped");
  assert.equal(h.page.handle.doc().title, "Rendered");
  assert.equal(render.socket.closed, null);
});

test("a render socket reads pages.state read-only and drops writes to it", async (t) => {
  const h = await setup(t);
  const src = await h.tool("member", "edit_page", {
    revision: (await h.tool("member", "read_page", { include_content: false })).body.revision,
    operations: [
      {
        op: "set_source",
        source_id: "mod",
        name: "Mod",
        media_type: "text/javascript",
        text: "export default { render() {} };\n",
        source_revision: null,
      },
    ],
  });
  assert.equal(src.status, 200, JSON.stringify(src.body));
  const view = await h.tool("member", "edit_page", {
    revision: (await h.tool("member", "read_page", { include_content: false })).body.revision,
    operations: [
      {
        op: "set_view",
        view_id: "region",
        title: "Region",
        module: { source_id: "mod" },
        state: { region: "All" },
        persistence: {
          region: { scope: "channel", name: "region", mode: "read-write" },
        },
        view_revision: null,
      },
    ],
  });
  assert.equal(view.status, 200, JSON.stringify(view.body));
  const stateWrite = await h.tool("member", "edit_page", {
    revision: (await h.tool("member", "read_page", { include_content: false })).body.revision,
    operations: [{ op: "set_view_state", channel: "region", patch: { value: "North" } }],
  });
  assert.equal(stateWrite.status, 200, JSON.stringify(stateWrite.body));

  const { documents } = (await h.call("member", `/api/connect?page=${pageId}`)).body;
  const stateId = documents.state?.id;
  assert.ok(stateId, JSON.stringify(documents));

  const member = await opened(await viewerUpgrade(h));
  await member.sync(stateId);
  const render = await opened(await renderUpgrade(h, { cookie: await renderCookie(h) }));
  const key = channelStateKey("region");
  const synced = await render.sync(stateId);
  assert.notDeepEqual(A.getHeads(synced.doc), [], "pages.state is readable on render sockets");
  assert.equal(String(synced.doc.values[key]), JSON.stringify("North"));

  // Writes to pages.state from a render socket are stripped unrefused.
  const before = await storedHeads(h, stateId);
  const heard = member.of(stateId, "sync").length;
  const stripped = h.page.plain.host.stats.stripped;
  const tampered = A.change(synced.doc, (draft) => {
    draft.values[key] = JSON.stringify("South");
  });
  await render.sync(stateId, tampered, synced.state);
  assert.deepEqual(await storedHeads(h, stateId), before, "pages.state is unchanged");
  assert.deepEqual(
    member
      .of(stateId, "sync")
      .slice(heard)
      .filter((frame) => frame.m),
    [],
    "the member hears nothing of the render socket's state write",
  );
  assert.deepEqual(render.of(stateId, "refused"), []);
  assert.ok(h.page.plain.host.stats.stripped > stripped);
  assert.equal(render.socket.closed, null);
});

test("a render socket's sources change gets one answer whatever actor id it claims", async (t) => {
  const h = await setup(t);
  const ids = await sourcedAndViewed(h);
  // The owner and the member each write the Page from their own socket, so
  // each actor id is claimed by its writer.
  const claim = async (who, actor, title) => {
    const socket = await opened(await viewerUpgrade(h, who));
    const page = await socket.sync(ids.page);
    const written = A.change(A.clone(page.doc, { actor }), (draft) => {
      draft.title = title;
    });
    await socket.sync(ids.page, written, page.state);
    assert.equal(h.page.handle.doc().title, title);
    assert.equal(h.page.plain.host.actor(actor)?.principal, h[who]);
    return socket;
  };
  const ownActor = "ab".repeat(16);
  const otherActor = "12".repeat(16);
  await claim("owner", ownActor, "Owner title");
  const member = await claim("member", otherActor, "Member title");
  await member.sync(ids.sources);
  // The render socket is the owner's: one claimed actor is its minter's own,
  // the other belongs to another principal.
  const render = await opened(await renderUpgrade(h, { cookie: await renderCookie(h, "owner") }));
  const actors = {
    own: ownActor,
    other: otherActor,
    host: h.page.plain.hostActorPrefix + "cd".repeat(8),
    fresh: "ef".repeat(16),
  };
  const answers = {};
  for (const [name, actor] of Object.entries(actors)) {
    const synced = await render.sync(ids.sources);
    const before = await storedHeads(h, ids.sources);
    const heard = member.of(ids.sources, "sync").length;
    const frames = render.frames.length;
    const changed = A.change(A.clone(synced.doc, { actor }), (draft) => {
      draft.renderWrote = name;
    });
    await render.sync(ids.sources, changed, synced.state);
    answers[name] = {
      heads: JSON.stringify(await storedHeads(h, ids.sources)) === JSON.stringify(before),
      heard: member
        .of(ids.sources, "sync")
        .slice(heard)
        .filter((frame) => frame.m).length,
      replies: render.frames
        .slice(frames)
        .map((frame) => frame.t)
        .filter((type, index, all) => all.indexOf(type) === index)
        .sort(),
      open: render.socket.closed === null,
    };
  }
  assert.deepEqual(answers.fresh, {
    heads: true,
    heard: 0,
    replies: ["sync"],
    open: true,
  });
  assert.deepEqual(answers.own, answers.fresh);
  assert.deepEqual(answers.other, answers.fresh);
  assert.deepEqual(answers.host, answers.fresh);
});

test("a render socket renews against its capability and closes at its expiry", async (t) => {
  const usage = [];
  t.mock.method(console, "info", (line) => {
    try {
      const parsed = JSON.parse(line);
      if (parsed.event === "pages.usage.v1") usage.push(parsed);
    } catch {
      /* not a usage line */
    }
  });
  const h = await setup(t);
  const render = await opened(await renderUpgrade(h, { cookie: await renderCookie(h) }));
  // The hop carries no credential authenticate() could read, so a renewal
  // that called it would close the socket. Each tick runs one.
  for (let step = 0; step < Math.floor(RENDER_LINK_TTL_MS / 15_000) - 1; step++) {
    await advance(t, h, 15_000);
    assert.equal(render.socket.closed, null, `open at ${(step + 1) * 15}s`);
  }
  await advance(t, h, 15_000);
  await closed(render, "the close at the capability's expiry");
  assert.ok(render.socket.closed.code >= 4000, JSON.stringify(render.socket.closed));
  // sync.open names the credential, and the usage store keeps it.
  const open = usage.find((line) => line.action === "sync.open" && line.admitted);
  assert.equal(open.credential, RENDER_CREDENTIAL);
  assert.notEqual(storedUsage(open), null, JSON.stringify(open));
  const close = usage.find((line) => line.action === "sync.close");
  assert.equal(close.credential, RENDER_CREDENTIAL);
});

test("a render socket is admitted with the first valid cookie and closes at that cookie's exp", async (t) => {
  const h = await setup(t);
  // S1 is minted first and ends in 30 s; S2 ends in 10 min.
  const first = await renderCookie(h);
  t.mock.timers.tick(RENDER_LINK_TTL_MS - 30_000);
  const second = await renderCookie(h);
  const render = await opened(await renderUpgrade(h, { cookie: `${first}; ${second}` }));
  await advance(t, h, 15_000);
  assert.equal(render.socket.closed, null, "open while S1 is");
  await advance(t, h, 14_999);
  assert.equal(render.socket.closed, null);
  await advance(t, h, 1);
  await closed(render, "the close at S1's exp, though S2 is still valid");
  // S2 on its own still opens a socket.
  await opened(await renderUpgrade(h, { cookie: second }));
});

test("a render socket's renewal verifies its pinned session, whatever else is valid", async (t) => {
  // The expiry timer closes the socket at S1's exp before an asynchronous
  // renewal can run, so this drives the chain itself: identify(), then the
  // terms, then a renewal past S1's exp with S2 valid on the same request.
  const h = await setup(t);
  const first = await renderCookie(h);
  t.mock.timers.tick(RENDER_LINK_TTL_MS - 30_000);
  const second = await renderCookie(h);
  const value = (cookie) => cookie.slice(cookie.indexOf("=") + 1);
  const request = new Request("https://pages.internal/internal/render/sync", {
    headers: { "x-pages-render": `${value(first)},${value(second)}` },
  });
  assert.throws(() => h.page.renderSocketTerms(request), { code: "render_session_invalid" });
  // The host's own admission of the request records the session it took.
  const admitted = await screenRenderSession(h.storage, [value(first)], {
    pageId,
    now: Date.now(),
  });
  assert.equal((await h.page.identify(request)).expiresAt, admitted.exp);
  const terms = h.page.renderSocketTerms(request);
  assert.equal((await terms.renew()).expiresAt, admitted.exp);
  t.mock.timers.tick(30_000);
  await assert.rejects(terms.renew(), { code: "render_session_invalid" });
});

/** The owner's identity from a fresh OAuth access token, and that token. */
async function ownerOAuth(h) {
  const clientId = "https://chatgpt.com/oauth/client.json";
  const redirectUri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const verifier = "v".repeat(43);
  const { code } = await issueAuthorizationCode(h.env, {
    clientId,
    redirectUri,
    resource: `${origin}/mcp`,
    scope: "pages:read offline_access",
    codeChallenge: await secretHash(verifier),
    identity: { principal: h.owner, namespace, displayName: "Fixture" },
  });
  const tokens = await exchangeAuthorizationCode(h.env, {
    code,
    clientId,
    redirectUri,
    resource: `${origin}/mcp`,
    codeVerifier: verifier,
  });
  const identity = await authenticate(
    new Request(`${origin}/mcp`, { headers: { authorization: `Bearer ${tokens.access_token}` } }),
    h.env,
  );
  assert.equal(identity.credentialKind, "oauth");
  return { identity, token: tokens.access_token, clientId };
}

test("a render socket from an OAuth link closes within one renewal of the grant's revocation", async (t) => {
  const h = await setup(t);
  const { identity, token, clientId } = await ownerOAuth(h);
  const { url } = await issueRenderLink(h.storage, { pageId, identity, origin });
  const render = await opened(await renderUpgrade(h, { cookie: await exchange(h, url) }));
  await advance(t, h, 15_000);
  assert.equal(render.socket.closed, null);
  assert.equal(h.renewals.answered, 1, "one renewal passed with the grant active");
  await revokeOAuthToken(h.env, { token, clientId });
  await advance(t, h, 15_000);
  await closed(render, "the close at the next renewal");
  assert.equal(h.renewals.answered, 2, "and the next one closed it");
});

test("a renewal that resolves after the socket closed changes nothing", async (t) => {
  const h = await setup(t);
  const terms = h.page.renderSocketTerms.bind(h.page);
  let release;
  h.page.renderSocketTerms = (request) => {
    const base = terms(request);
    return {
      ...base,
      renew: async () => {
        await new Promise((resolve) => (release = resolve));
        return base.renew();
      },
    };
  };
  const render = await opened(await renderUpgrade(h, { cookie: await renderCookie(h) }));
  const renewed = t.mock.method(h.page.plain, "renew");
  const timeouts = t.mock.method(globalThis, "setTimeout");
  t.mock.timers.tick(15_000);
  await settle();
  assert.ok(release, "a renewal is in flight");
  render.socket.close();
  await settle();
  release();
  await until(() => h.renewals.answered === 1, "the held renewal to answer");
  await settle();
  assert.equal(renewed.mock.callCount(), 0, "the closed connection is not renewed");
  assert.equal(timeouts.mock.callCount(), 0, "and no expiry timer is armed for it");
});

/** A render session minted by a reader with no member row of their own,
 * whose read rests on the Page's company domain grant, which their API key's
 * verified email proves for one more minute. */
async function domainCookie(h) {
  h.env.PAGES_COMPANY_VIEW_DOMAINS = "anaconda.com";
  h.page.metadata = {
    ...h.page.metadata,
    acl: {
      ...h.page.metadata.acl,
      domainView: { domain: "anaconda.com", namespace, role: "viewer" },
    },
  };
  const identity = await withDomainAccess(
    {
      principal: `${namespace}:domain-reader`,
      namespace,
      canWrite: true,
      credentialKind: "api-key",
      verifiedEmail: "reader@anaconda.com",
      verifiedEmailUntil: Date.now() + 60_000,
      expiresAt: Date.now() + 60_000,
    },
    h.env,
  );
  assert.ok(identity.domainAccess, "the minter holds a domain lease");
  const { url } = await issueRenderLink(h.storage, { pageId, identity, origin });
  return exchange(h, url);
}

test("a render socket resting on a domain grant closes at domain_exp", async (t) => {
  const h = await setup(t);
  const opensAt = Date.now();
  const render = await opened(await renderUpgrade(h, { cookie: await domainCookie(h) }));
  await render.sync(documentId(h));
  await advance(t, h, 59_999 - (Date.now() - opensAt));
  assert.equal(render.socket.closed, null, "open before domain_exp");
  await advance(t, h, 1);
  await closed(render, "the close at domain_exp, nine minutes before exp");
});

test("a Page in Trash refuses a grant-only reader's render socket as not found", async (t) => {
  const h = await setup(t);
  const cookie = await domainCookie(h);
  const revision = (await h.tool("owner", "read_page", { include_content: false })).body.revision;
  const trashed = await h.call("owner", "/internal/trash", {
    page_id: pageId,
    revision,
    nonce: "render-socket-trash-domain",
  });
  assert.equal(trashed.status, 200, JSON.stringify(trashed.body));
  const response = await renderUpgrade(h, { cookie });
  assert.equal(response.status, 404);
  assert.equal((await response.json()).code, "page_not_found");
});

/** The upgrade query with only the Page document's format declared. */
const pageOnlyQuery = () =>
  `sync=automerge&formats=${BUILD_FORMATS.split(",")
    .filter((pair) => pair.startsWith("pages.page:"))
    .join(",")}&schema_features=${BUILD_FEATURES.join(",")}`;

/** The refusal code a socket upgrade answered, as JSON or as a close. */
async function refusalCode(response) {
  if (response.status !== 101) return (await response.json()).code;
  await settle();
  return response.webSocket.closed?.reason;
}

test("a render socket needs only the Page format; a member's socket needs every member format", async (t) => {
  const h = await setup(t);
  const render = await opened(
    await worker.fetch(
      new Request(`${origin}/render/${pageId}/sync?${pageOnlyQuery()}`, {
        headers: {
          upgrade: "websocket",
          origin,
          "sec-fetch-site": "same-origin",
          cookie: await renderCookie(h),
        },
      }),
      h.env,
    ),
  );
  const { doc } = await render.sync(documentId(h));
  assert.deepEqual(A.getHeads(doc), hostHeads(h));
  const member = await worker.fetch(
    new Request(`${origin}/api/sync?${pageOnlyQuery()}&page=${pageId}`, {
      headers: { upgrade: "websocket", authorization: `Bearer ${h.tokens.member}` },
    }),
    h.env,
  );
  assert.equal(await refusalCode(member), "schema_unsupported");
});

test("a view document syncs to a render socket", async (t) => {
  const h = await setup(t);
  const { view } = await sourcedAndViewed(h);
  const render = await opened(await renderUpgrade(h, { cookie: await renderCookie(h) }));
  const { doc } = await render.sync(view);
  assert.notDeepEqual(A.getHeads(doc), []);
  assert.deepEqual(A.getHeads(doc), await storedHeads(h, view));
});

test("opening and closing a render socket sends a listening member no frame", async (t) => {
  const h = await setup(t);
  const member = await opened(await viewerUpgrade(h));
  await member.sync(documentId(h));
  await settle();
  const heard = member.frames.length;
  const render = await opened(await renderUpgrade(h, { cookie: await renderCookie(h, "member") }));
  await render.sync(documentId(h));
  render.socket.close();
  await settle();
  assert.ok(render.socket.closed);
  assert.deepEqual(member.frames.slice(heard), []);
});
