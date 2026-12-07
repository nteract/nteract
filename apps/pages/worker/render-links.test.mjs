import { test } from "node:test";
import assert from "node:assert/strict";
import { Storage } from "./projects-fixture.mjs";
import {
  RENDER_COOKIE,
  RENDER_CREDENTIAL,
  RENDER_LINK_LIMITS,
  RENDER_LINK_PREFIX,
  RENDER_LINK_TTL_MS,
  consumeRenderLink,
  exchangeRenderLink,
  issueRenderLink,
  renderCookieValues,
  renderIdentity,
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
  const { session } = await exchangeRenderLink(storage, linkClaims, now);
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
  for (const identity of [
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
  const consume = (stored) => consumeRenderLink(stored, claims, now);
  assert.deepEqual(consume([]), { verdict: "consumed", expired: [] });
  assert.equal(consume([entry(jti, claims.principal, live)]).verdict, "used");
  assert.equal(consume([entry(jti, "someone", now)]).verdict, "used");
  const { principal, page: pageLimit } = RENDER_LINK_LIMITS;
  assert.equal(consume(ids(principal - 1, claims.principal, live)).verdict, "consumed");
  assert.equal(consume(ids(principal, claims.principal, live)).verdict, "principal_limit");
  assert.equal(consume(ids(pageLimit - 1, "someone", live)).verdict, "consumed");
  assert.equal(consume(ids(pageLimit, "someone", live)).verdict, "page_limit");
  // The minter's own limit comes first.
  assert.equal(
    consume([...ids(principal, claims.principal, live), ...ids(pageLimit, "x", live, 100)]).verdict,
    "principal_limit",
  );
  // An expired id frees its slot and is listed for deletion.
  const full = [...ids(principal - 1, claims.principal, live), entry("old", claims.principal, now)];
  assert.deepEqual(consume(full), {
    verdict: "consumed",
    expired: [RENDER_LINK_PREFIX + "old"],
  });
  const crowded = [...ids(pageLimit - 1, "x", live), entry("old", "x", now - 1)];
  assert.equal(consume(crowded).verdict, "consumed");
  // A value this code did not write counts against the Page and stays.
  const unreadable = [...ids(pageLimit - 1, "x", live), [RENDER_LINK_PREFIX + "odd", "garbage"]];
  assert.deepEqual(consume(unreadable), { verdict: "page_limit", expired: [] });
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
  const exchanged = await exchangeRenderLink(storage, claims, now);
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
  await assert.rejects(exchangeRenderLink(storage, claims, now), {
    status: 409,
    code: "render_link_used",
  });
  for (const [index, principal] of ids(RENDER_LINK_LIMITS.principal, "busy", now + 5).entries())
    storage.values.set(principal[0], principal[1]);
  await assert.rejects(
    exchangeRenderLink(storage, { ...claims, principal: "busy", jti: "B".repeat(22) }, now),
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

test("renderCookieValues keeps every value of the name that can be a token", () => {
  assert.deepEqual(renderCookieValues(null), []);
  assert.deepEqual(renderCookieValues("other=1"), []);
  assert.deepEqual(renderCookieValues(`${RENDER_COOKIE}=prs1.a.b`), ["prs1.a.b"]);
  assert.deepEqual(
    renderCookieValues(`a=1; ${RENDER_COOKIE}=forged; ${RENDER_COOKIE}=prs1.a.b; b=2`),
    ["forged", "prs1.a.b"],
  );
  assert.deepEqual(
    renderCookieValues(
      `${RENDER_COOKIE}=${"x".repeat(4097)}; ${RENDER_COOKIE}=a,b; ${RENDER_COOKIE}=; ${RENDER_COOKIE}=${"y".repeat(4096)}`,
    ),
    ["y".repeat(4096)],
  );
  const many = Array.from({ length: 12 }, (_, index) => `${RENDER_COOKIE}=v${index}`).join("; ");
  assert.deepEqual(
    renderCookieValues(many),
    Array.from({ length: 8 }, (_, index) => `v${index}`),
  );
  assert.deepEqual(renderCookieValues(`x${RENDER_COOKIE}=v`), []);
});

test("renderOriginRefusal admits only this origin's own requests", () => {
  for (const method of ["GET", "HEAD", "POST"])
    for (const origin_ of [null, origin, "https://evil.invalid"])
      for (const site of [null, "same-origin", "same-site", "cross-site", "none"]) {
        const headers = new Headers();
        if (origin_) headers.set("origin", origin_);
        if (site) headers.set("sec-fetch-site", site);
        const request = new Request(`${origin}/render/${page}/connect`, { method, headers });
        const read = method !== "POST";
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
