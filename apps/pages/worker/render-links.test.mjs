import { test } from "node:test";
import assert from "node:assert/strict";
import { Storage } from "./projects-fixture.mjs";
import {
  RENDER_COOKIE,
  RENDER_CREDENTIAL,
  RENDER_LINK_LIMITS,
  RENDER_LINK_PREFIX,
  RENDER_LINK_TTL_MS,
  canIssueRenderLink,
  consumeRenderLink,
  exchangeRenderLink,
  issueRenderLink,
  renderCookieValues,
  renderIdentity,
  renderLinkShaped,
  renderLinksEnabled,
  renderOriginRefusal,
  renderSessionCookie,
  renderVerdict,
  screenRenderLink,
  screenRenderSession,
  verifyRenderLink,
  verifyRenderSession,
} from "./render-links.ts";
import { issueAssetDownload, openDownloadCapability } from "./asset-downloads.ts";
import { issueAssetUpload, openUploadCapability } from "./asset-uploads.ts";

const page = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const origin = "https://pages.invalid";
const now = 1_000_000_000;
/** The Page's owner, a principal other than the claims' minter. */
const owner = "user:owner";
const jti = "A".repeat(22);
const claims = {
  page,
  principal: "user:ns:owner",
  namespace: "user:ns",
  kind: "api-key",
  iat: now,
  exp: now + RENDER_LINK_TTL_MS,
  jti,
};
const grantOf = (active) => async (grant) => active && grant === "grant";
const tokenOf = (url) => new URL(url).hash.slice("#t=".length);
const linkFor = async (storage, identity, at = now, viewId) =>
  issueRenderLink(storage, { pageId: page, viewId, identity, origin, now: at });
const apiKey = {
  principal: "user:ns:owner",
  namespace: "user:ns",
  canWrite: true,
  credentialKind: "api-key",
  expiresAt: now + 60_000,
};
const oauth = { ...apiKey, credentialKind: "oauth", grantId: "grant", expiresAt: now + 60_000 };
const kilo = { ...apiKey, credentialKind: "kilo-token", expiresAt: now + 90_000 };

test("renderVerdict decides the claims a render capability carries", () => {
  assert.equal(renderVerdict(claims, { pageId: page, now }), "valid");
  assert.equal(renderVerdict(claims, { pageId: page, now: claims.exp }), "expired");
  const grant = { ...claims, kind: "oauth", grant: "grant" };
  assert.equal(renderVerdict(grant, { pageId: page, now }), "valid");
  const domain = { ...claims, domain: "example.com", domain_exp: claims.exp };
  assert.equal(renderVerdict(domain, { pageId: page, now }), "valid");
  assert.equal(renderVerdict(claims, { pageId: undefined, now }), "invalid");
  for (const [label, value, pageId = page] of [
    ["not an object", null],
    ["an array", [claims]],
    ["another Page", claims, other],
    ["no principal", { ...claims, principal: "" }],
    ["long principal", { ...claims, principal: "x".repeat(1025) }],
    ["namespace type", { ...claims, namespace: 7 }],
    ["domain without namespace", { ...domain, namespace: undefined }],
    ["domain without expiry", { ...claims, domain: "example.com" }],
    ["domain expiry without domain", { ...claims, domain_exp: claims.exp }],
    ["domain past the link", { ...domain, domain_exp: claims.exp + 1 }],
    ["unsafe domain expiry", { ...domain, domain_exp: 1.5 }],
    ["browser kind", { ...claims, kind: "oidc" }],
    ["capability kind", { ...claims, kind: RENDER_CREDENTIAL }],
    ["OAuth without grant", { ...claims, kind: "oauth" }],
    ["grant without OAuth", { ...claims, grant: "grant" }],
    ["no jti", { ...claims, jti: undefined }],
    ["short jti", { ...claims, jti: "A".repeat(21) }],
    ["jti alphabet", { ...claims, jti: `${"A".repeat(21)}=` }],
    ["unsafe iat", { ...claims, iat: now + 0.5 }],
    ["unsafe exp", { ...claims, exp: Number.MAX_SAFE_INTEGER + 2 }],
    ["exp at iat", { ...claims, exp: now }],
    ["past the TTL", { ...claims, exp: now + RENDER_LINK_TTL_MS + 1 }],
  ])
    assert.equal(renderVerdict(value, { pageId, now }), "invalid", label);
});

test("link and session purposes stand in for neither each other nor an asset capability", async () => {
  const storage = new Storage();
  const link = tokenOf((await linkFor(storage, apiKey)).url);
  const linkClaims = await screenRenderLink(storage, link, { pageId: page, now });
  assert.ok(linkClaims);
  const { session } = await exchangeRenderLink(storage, linkClaims, owner, now);
  assert.match(link, /^pr1\./);
  assert.match(session, /^prs1\./);
  const issuer = { ...apiKey, expiresAt: now + RENDER_LINK_TTL_MS };
  const download = new URL(
    (await issueAssetDownload(storage, page, "a".repeat(64), issuer, origin, now)).download_url,
  ).searchParams.get("download");
  const upload = (
    await issueAssetUpload(storage, {
      pageId: page,
      identity: issuer,
      args: { page_id: page },
      origin,
      now,
    })
  ).headers.Authorization.slice("Pages-Upload ".length);
  const at = { pageId: page, now };
  assert.equal(await screenRenderSession(storage, [link], at), null);
  assert.equal(await screenRenderLink(storage, session, at), null);
  for (const token of [download, upload]) {
    assert.equal(await screenRenderLink(storage, token, at), null);
    assert.equal(await screenRenderSession(storage, [token], at), null);
  }
  for (const token of [link, session]) {
    assert.equal(await openDownloadCapability(storage, token), null);
    assert.equal(await openUploadCapability(storage, token), null);
  }
  const { purpose: _link, ...signed } = linkClaims;
  const { purpose, ...carried } = await screenRenderSession(storage, [session], at);
  assert.equal(purpose, "pages-render-session-v1");
  assert.deepEqual(carried, signed);
});

test("a link ends at an OAuth or Kilo lease, never at an API key verification", async () => {
  const storage = new Storage();
  const leased = await linkFor(storage, oauth);
  assert.equal(Date.parse(leased.expires_at), oauth.expiresAt);
  assert.equal(Date.parse((await linkFor(storage, kilo)).expires_at), kilo.expiresAt);
  const key = await linkFor(storage, apiKey);
  assert.equal(Date.parse(key.expires_at), now + RENDER_LINK_TTL_MS);
  const long = { ...oauth, expiresAt: now + RENDER_LINK_TTL_MS * 3 };
  assert.equal(Date.parse((await linkFor(storage, long)).expires_at), now + RENDER_LINK_TTL_MS);
  // A lease with a fraction of a millisecond is floored, not refused.
  const fraction = await linkFor(storage, { ...oauth, expiresAt: now + 60_000.5 });
  assert.equal(Date.parse(fraction.expires_at), now + 60_000);
  assert.equal(
    (await screenRenderLink(storage, tokenOf(fraction.url), { pageId: page, now })).exp,
    now + 60_000,
  );
  const token = tokenOf(leased.url);
  const opened = await verifyRenderLink(storage, token, page, grantOf(true), now);
  assert.equal(opened.grant, "grant");
  assert.equal(opened.kind, "oauth");
  await assert.rejects(verifyRenderLink(storage, token, page, grantOf(false), now), {
    code: "render_link_invalid",
  });
  await assert.rejects(verifyRenderLink(storage, token, other, grantOf(true), now), {
    code: "render_link_invalid",
  });
  await assert.rejects(verifyRenderLink(storage, token, page, grantOf(true), oauth.expiresAt), {
    code: "render_link_invalid",
  });
  await assert.rejects(linkFor(storage, { ...oauth, grantId: undefined }));
  for (const credentialKind of ["oidc", "upload-capability", RENDER_CREDENTIAL])
    await assert.rejects(linkFor(storage, { ...apiKey, credentialKind }), {
      status: 403,
      code: "access_denied",
    });
});

test("the link URL is on the public origin with the token only in its fragment", async () => {
  const storage = new Storage();
  const plain = new URL((await linkFor(storage, apiKey)).url);
  assert.equal(plain.origin, origin);
  assert.equal(plain.pathname, `/render/${page}`);
  assert.equal(plain.search, "");
  assert.match(plain.hash, /^#t=pr1\.[\w-]+\.[\w-]+$/);
  const view = new URL((await linkFor(storage, apiKey, now, "chart")).url);
  assert.equal(view.search, "?view=chart");
  assert.equal(view.searchParams.has("t"), false);
});

test("the domain claim follows the minter's lease, and an API key's verified email", async () => {
  const storage = new Storage();
  const domainAccess = { domain: "example.com", namespace: "user:ns", expiresAt: now + 60_000 };
  const issued = async (identity) => {
    const { url } = await linkFor(storage, identity);
    return screenRenderLink(storage, tokenOf(url), { pageId: page, now });
  };
  const leased = await issued({ ...oauth, expiresAt: now + RENDER_LINK_TTL_MS, domainAccess });
  assert.equal(leased.domain, "example.com");
  assert.equal(leased.domain_exp, domainAccess.expiresAt);
  // An API key's domain lease is clamped to its sixty-second verification;
  // the link takes the verified email's own deadline instead.
  const keyed = await issued({
    ...apiKey,
    domainAccess,
    verifiedEmailUntil: now + 5 * 60_000,
  });
  assert.equal(keyed.domain_exp, now + 5 * 60_000);
  const capped = await issued({
    ...apiKey,
    domainAccess,
    verifiedEmailUntil: now + RENDER_LINK_TTL_MS * 2,
  });
  assert.equal(capped.domain_exp, capped.exp);
  // A deadline with a fraction of a millisecond is floored, not dropped.
  const keyedFraction = await issued({
    ...apiKey,
    domainAccess,
    verifiedEmailUntil: now + 60_000.5,
  });
  assert.equal(keyedFraction.domain_exp, now + 60_000);
  const leasedFraction = await issued({
    ...oauth,
    expiresAt: now + RENDER_LINK_TTL_MS,
    domainAccess: { ...domainAccess, expiresAt: now + 30_000.25 },
  });
  assert.equal(leasedFraction.domain_exp, now + 30_000);
  for (const identity of [
    { ...apiKey, domainAccess, verifiedEmailUntil: Infinity },
    { ...apiKey, domainAccess },
    { ...apiKey, domainAccess, verifiedEmailUntil: now },
    { ...oauth, domainAccess: { ...domainAccess, namespace: "user:other" } },
    { ...oauth, domainAccess: { ...domainAccess, expiresAt: undefined } },
    { ...oauth, namespace: undefined, domainAccess },
  ]) {
    const opened = await issued(identity);
    assert.equal(opened.domain, undefined);
    assert.equal(opened.domain_exp, undefined);
  }
  const identity = renderIdentity(leased);
  assert.deepEqual(identity.domainEvidence, {
    domain: "example.com",
    expiresAt: leased.domain_exp,
  });
  assert.equal(identity.canWrite, false);
  assert.equal(identity.credentialKind, RENDER_CREDENTIAL);
  assert.equal(identity.expiresAt, leased.exp);
  assert.equal(identity.upload, undefined);
  assert.ok(Object.isFrozen(identity));
});

const entry = (id, principal, exp) => [RENDER_LINK_PREFIX + id, { principal, exp }];
const ids = (count, principal, exp, from = 0) =>
  Array.from({ length: count }, (_, index) => entry(`id-${from + index}`, principal, exp));

test("consumeRenderLink decides every exchange from the stored ids", () => {
  const live = now + 1;
  const consume = (stored) => consumeRenderLink(stored, claims, owner, now);
  const byOwner = (stored) =>
    consumeRenderLink(stored, { ...claims, principal: owner }, owner, now);
  assert.deepEqual(consume([]), { verdict: "consumed", expired: [] });
  assert.equal(consume([entry(jti, claims.principal, live)]).verdict, "used");
  assert.equal(consume([entry(jti, "someone", now)]).verdict, "used");
  const { principal, page: pageLimit } = RENDER_LINK_LIMITS;
  const shared = pageLimit - principal;
  assert.equal(shared, 448);
  assert.equal(consume(ids(principal - 1, claims.principal, live)).verdict, "consumed");
  assert.equal(consume(ids(principal, claims.principal, live)).verdict, "principal_limit");
  // Everyone but the owner shares 448 ids.
  assert.equal(consume(ids(shared - 1, "someone", live)).verdict, "consumed");
  assert.equal(consume(ids(shared, "someone", live)).verdict, "page_limit");
  // The owner's ids don't count against that share.
  assert.equal(
    consume([...ids(shared - 1, "someone", live), ...ids(principal, owner, live, 1000)]).verdict,
    "consumed",
  );
  // The owner still opens links while everyone else is at the limit, up to its own 64.
  const crowd = ids(shared, "someone", live);
  assert.equal(byOwner(crowd).verdict, "consumed");
  assert.equal(byOwner([...crowd, ...ids(principal - 1, owner, live, 1000)]).verdict, "consumed");
  assert.equal(
    byOwner([...crowd, ...ids(principal, owner, live, 1000)]).verdict,
    "principal_limit",
  );
  // The minter's own limit comes first.
  assert.equal(
    consume([...ids(principal, claims.principal, live), ...ids(shared, "x", live, 100)]).verdict,
    "principal_limit",
  );
  // An expired id frees its slot and is listed for deletion.
  const full = [...ids(principal - 1, claims.principal, live), entry("old", claims.principal, now)];
  assert.deepEqual(consume(full), {
    verdict: "consumed",
    expired: [RENDER_LINK_PREFIX + "old"],
  });
  const crowded = [...ids(shared - 1, "x", live), entry("old", "x", now - 1)];
  assert.equal(consume(crowded).verdict, "consumed");
  // A value this code did not write counts against the shared ids and stays.
  const unreadable = [...ids(shared - 1, "x", live), [RENDER_LINK_PREFIX + "odd", "garbage"]];
  assert.deepEqual(consume(unreadable), { verdict: "page_limit", expired: [] });
  assert.equal(byOwner(unreadable).verdict, "consumed");
});

test("an exchange records the id durably, once, and signs a session with the link's claims", async () => {
  const storage = new Storage();
  const order = [];
  const put = storage.put.bind(storage);
  storage.put = async (key, value) => {
    order.push(["put", key]);
    return put(key, value);
  };
  storage.sync = async () => {
    order.push(["sync"]);
  };
  storage.values.set(RENDER_LINK_PREFIX + "gone", { principal: "x", exp: now - 1 });
  const exchanged = await exchangeRenderLink(storage, claims, owner, now);
  assert.equal(exchanged.expires_at, new Date(claims.exp).toISOString());
  assert.equal(storage.values.has(RENDER_LINK_PREFIX + "gone"), false);
  assert.deepEqual(storage.values.get(RENDER_LINK_PREFIX + jti), {
    principal: claims.principal,
    exp: claims.exp,
  });
  const recorded = order.findIndex(([, key]) => key === RENDER_LINK_PREFIX + jti);
  assert.ok(recorded >= 0 && order[recorded + 1]?.[0] === "sync", JSON.stringify(order));
  const session = await verifyRenderSession(
    storage,
    ["garbage", exchanged.session],
    page,
    grantOf(true),
    now,
  );
  assert.deepEqual(session, { ...claims, purpose: "pages-render-session-v1" });
  await assert.rejects(exchangeRenderLink(storage, claims, owner, now), {
    status: 409,
    code: "render_link_used",
  });
  for (const [index, principal] of ids(RENDER_LINK_LIMITS.principal, "busy", now + 5).entries())
    storage.values.set(principal[0], principal[1]);
  await assert.rejects(
    exchangeRenderLink(storage, { ...claims, principal: "busy", jti: "B".repeat(22) }, owner, now),
    { status: 429, code: "render_link_limit" },
  );
  await assert.rejects(verifyRenderSession(storage, [], page, grantOf(true), now), {
    status: 401,
    code: "render_session_invalid",
  });
  await assert.rejects(
    verifyRenderSession(storage, [exchanged.session], other, grantOf(true), now),
    { code: "render_session_invalid" },
  );
});

test("the session cookie names its Page's render path and the time left", () => {
  assert.equal(
    renderSessionCookie(page, "prs1.a.b", now + 61_500, now),
    `__Secure-pages_render=prs1.a.b; Path=/render/${page}/; Max-Age=61; HttpOnly; Secure; SameSite=Strict`,
  );
  assert.match(renderSessionCookie(page, "t", now, now), /Max-Age=1;/);
  assert.match(renderSessionCookie(page, "t", now - 5_000, now), /Max-Age=1;/);
});

test("renderCookieValues keeps every value of the name that can be a session token", () => {
  assert.deepEqual(renderCookieValues(null), []);
  assert.deepEqual(renderCookieValues("other=1"), []);
  assert.deepEqual(renderCookieValues(`${RENDER_COOKIE}=prs1.a.b`), ["prs1.a.b"]);
  assert.deepEqual(
    renderCookieValues(`a=1; ${RENDER_COOKIE}=prs1.forged; ${RENDER_COOKIE}=prs1.a.b; b=2`),
    ["prs1.forged", "prs1.a.b"],
  );
  // Junk, a link token and anything too long never reach a Page host.
  const long = `prs1.${"y".repeat(4091)}`;
  assert.deepEqual(
    renderCookieValues(
      ["forged", "pr1.a.b", "prs1", "prs1x.a.b", `prs1.${"x".repeat(4092)}`, "prs1.a,b", "", long]
        .map((value) => `${RENDER_COOKIE}=${value}`)
        .join("; "),
    ),
    [long],
  );
  const many = Array.from({ length: 12 }, (_, index) => `${RENDER_COOKIE}=prs1.v${index}`).join(
    "; ",
  );
  assert.deepEqual(
    renderCookieValues(many),
    Array.from({ length: 8 }, (_, index) => `prs1.v${index}`),
  );
  assert.deepEqual(renderCookieValues(`x${RENDER_COOKIE}=prs1.v`), []);
});

test("renderLinkShaped admits a link token's shape and nothing else", () => {
  for (const value of ["pr1.a.b", `pr1.${"a".repeat(4092)}`])
    assert.equal(renderLinkShaped(value), true);
  for (const value of [
    undefined,
    7,
    "",
    "pr1",
    "prs1.a.b",
    "pr10.a.b",
    " pr1.a.b ",
    "pr1.a.b\n",
    "pr1.a\u00e9.b",
    "pr1.a\u2028.b",
    "pr1.a+b/c=",
    `pr1.${"a".repeat(4093)}`,
  ])
    assert.equal(renderLinkShaped(value), false, JSON.stringify(value));
});

test("renderOriginRefusal admits only this origin's own requests", () => {
  // An upgrade is a GET that needs the Origin, as the exchange does.
  for (const method of ["GET", "HEAD", "POST", "UPGRADE"])
    for (const origin_ of [null, origin, "https://evil.invalid"])
      for (const site of [null, "same-origin", "same-site", "cross-site", "none"]) {
        const headers = new Headers();
        if (origin_) headers.set("origin", origin_);
        if (site) headers.set("sec-fetch-site", site);
        if (method === "UPGRADE") headers.set("upgrade", "websocket");
        const request = new Request(`${origin}/render/${page}/connect`, {
          method: method === "UPGRADE" ? "GET" : method,
          headers,
        });
        const read = method === "GET" || method === "HEAD";
        const admitted =
          (origin_ === null || origin_ === origin) &&
          (site === null || site === "same-origin") &&
          (read || origin_ === origin);
        const refusal = renderOriginRefusal(request, origin);
        assert.equal(refusal === null, admitted, `${method} ${origin_} ${site}`);
        if (refusal) {
          assert.equal(refusal.status, 403);
          assert.equal(refusal.reason, "origin_rejected");
        }
      }
});

test("render links are on only for PAGES_RENDER_LINKS=true", () => {
  for (const value of [undefined, null, "", "false", "1", "yes", "TRUE", true])
    assert.equal(renderLinksEnabled({ PAGES_RENDER_LINKS: value }), false, String(value));
  assert.equal(renderLinksEnabled(undefined), false);
  assert.equal(renderLinksEnabled({ PAGES_RENDER_LINKS: "true" }), true);
  assert.equal(renderLinksEnabled({ PAGES_RENDER_LINKS: " true\n" }), true);
});

test("canIssueRenderLink admits only agent credentials", () => {
  for (const credentialKind of ["api-key", "oauth", "kilo-token"])
    assert.equal(canIssueRenderLink({ credentialKind }), true, credentialKind);
  for (const credentialKind of ["oidc", "upload-capability", RENDER_CREDENTIAL, undefined])
    assert.equal(canIssueRenderLink({ credentialKind }), false, String(credentialKind));
});
