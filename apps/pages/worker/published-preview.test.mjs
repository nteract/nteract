import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "./index.ts";
import { world } from "./projects-fixture.mjs";
import { cardBucket } from "./card-bucket-fixture.mjs";
import { imageAssetKey } from "./image-assets.ts";
import { COMMITTED_CARD, brandCardKey, socialCard, socialCardUrl } from "./site-tags.ts";
import { SOCIAL_CARD_VERSION } from "../shared/social-card.ts";
import {
  PREVIEW_KEY,
  publicationTransition,
  publishedSnapshot,
  previewTags,
  PREVIEW_RECORD_FRESH_MS,
  PREVIEW_RECORD_MAX_MS,
  previewRecordAge,
  previewRecordKey,
  projectPreviewImageUrl,
  projectPreviewPointerKey,
  readPublishedProjectPreview,
} from "./published-preview.ts";

const origin = "https://pages.invalid";
const image = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAFElEQVR4nGP07NrPAAZMEIqBgQEAHAoBlkMvCokAAAAASUVORK5CYII=",
    "base64",
  ),
);
const asset = "a".repeat(64);
async function fixture(t) {
  const w = await world(t);
  w.env.PAGES_ASSETS = cardBucket();
  w.env.ASSETS = {
    fetch: async (request) => {
      if (new URL(request.url).pathname === "/index.html")
        return new Response(null, { status: 307, headers: { location: "/" } });
      return new Response("<html><head><title>Pages</title></head><body>app</body></html>", {
        headers: { "content-type": "text/html", etag: "old" },
      });
    },
  };
  const created = await w.createPage({ title: "Secret actual title" });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const id = created.body.page_id;
  await w.env.PAGES_ASSETS.put(imageAssetKey(id, asset), image);
  const token = w.auth.apiKey();
  const send = (path, options = {}) => worker.fetch(new Request(origin + path, options), w.env);
  const manage = (body, credential = token) =>
    send(`/api/link-preview?page=${id}`, {
      ...(body && { method: "POST", body: JSON.stringify(body) }),
      headers: credential
        ? { authorization: `Bearer ${credential}`, "content-type": "application/json" }
        : {},
    });
  const command = (revision = 0) => ({
    action: "publish",
    expected_revision: revision,
    nonce: crypto.randomUUID(),
    title: "Approved title",
    description: "Approved description",
    asset_id: asset,
  });
  return { w, id, send, manage, command };
}

test("private Pages get generic OG; only the owner can publish an independent snapshot", async (t) => {
  const { w, id, send, manage, command } = await fixture(t);
  let html = await (await send(`/p/${id}`)).text();
  assert.match(html, /og:title/);
  assert.doesNotMatch(html, /Secret actual title/);
  assert.equal((await send(`/p/${id}/preview.json`)).status, 404);
  assert.equal((await manage(command(), null)).status, 401);
  assert.equal((await manage(command(), w.auth.apiKey({ userId: "stranger" }))).status, 403);
  assert.equal((await manage(command(), w.auth.apiKey({ scopes: ["cloud:read"] }))).status, 403);
  const result = await manage(command());
  assert.equal(result.status, 200, await result.clone().text());
  const settings = await result.json();
  assert.equal(settings.revision, 1);
  html = await (await send(`/p/${id}`)).text();
  assert.match(html, /Approved title/);
  assert.doesNotMatch(html, /Secret actual title/);
  const slugged = await (await send(`/p/${id}/Unapproved-slug`)).text();
  assert.match(slugged, /Approved title/);
  assert.doesNotMatch(slugged, /Unapproved slug|Secret actual title/);
  const preview = await send(`/p/${id}/preview.json`);
  assert.equal(preview.headers.get("cache-control"), "no-store");
  const body = await preview.json();
  assert.deepEqual(Object.keys(body).sort(), [
    "author",
    "description",
    "image_url",
    "published_at",
    "title",
  ]);
  const png = await send(new URL(body.image_url).pathname + new URL(body.image_url).search);
  assert.equal(png.headers.get("content-type"), "image/png");
  assert.deepEqual(new Uint8Array(await png.arrayBuffer()), image);
  assert.equal((await send(`/api/pages/${id}/assets/${asset}`)).status, 401);
  assert.equal((await send(`/p/${id}/meta.json`)).status, 401);
  const head = await send(`/p/${id}`, { method: "HEAD" });
  assert.equal(await head.text(), "");
  assert.equal(head.headers.has("etag"), false);
});

test("an unpublished Page link names the deployment's own card until a snapshot replaces it", async (t) => {
  const { w, id, send, manage, command } = await fixture(t);
  const key = brandCardKey("0123456789ab");
  await w.env.PAGES_ASSETS.put(key, image);
  w.env.PAGES_SOCIAL_CARD = key;
  w.env.PAGES_SHARE_DESCRIPTION = "Field notes";
  w.env.PAGES_SOCIAL_CARD_ALT = "Contour lines";
  const card = socialCard(w.env);
  const url = socialCardUrl(origin, card);
  assert.equal(url, `${origin}/social-card.png?v=0123456789ab`);
  assert.equal((await (await manage()).json()).default_image, "/social-card.png?v=0123456789ab");
  for (const path of ["/", `/p/${id}`, `/p/${id}/Some-slug`]) {
    const html = await (await send(path)).text();
    assert.match(html, /property="og:description" content="Field notes"/);
    assert.match(html, /property="og:image:alt" content="Contour lines"/);
    assert.ok(html.includes(`<meta property="og:image" content="${url}">`), path);
    assert.ok(html.includes(`<meta name="twitter:image" content="${url}">`), path);
    assert.ok(!html.includes(SOCIAL_CARD_VERSION), path);
  }
  assert.ok((await (await send(`/p/${id}`)).text()).includes(previewTags(origin, card, id, null)));
  const served = await send(new URL(url).pathname + new URL(url).search);
  assert.equal(served.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.deepEqual(new Uint8Array(await served.arrayBuffer()), image);
  // A published snapshot shows its own image, whichever card the deployment has.
  assert.equal((await manage(command())).status, 200);
  const published = await (await send(`/p/${id}`)).text();
  assert.match(published, new RegExp(`og:image" content="${origin}/p/${id}/preview\\.png\\?v=1"`));
  assert.doesNotMatch(published, /social-card\.png|Field notes|Contour lines/);
  assert.match(published, /property="og:image:alt" content="Approved title"/);
  assert.match(published, /property="og:description" content="Approved description"/);
});

test("snapshot updates are fenced; replay is safe; unpublishing revokes old image URLs", async (t) => {
  const { id, send, manage, command } = await fixture(t);
  const first = command();
  assert.equal((await manage(first)).status, 200);
  assert.equal((await manage(first)).status, 200);
  assert.equal((await manage({ ...first, title: "Different" })).status, 409);
  assert.equal((await manage(command())).status, 409);
  const second = command(1);
  second.title = "New approved title";
  assert.equal((await manage(second)).status, 200);
  // `?v=` names a cache entry. An older one gets the current image.
  for (const v of ["?v=1", "?v=2", ""]) {
    const png = await send(`/p/${id}/preview.png${v}`);
    assert.equal(png.status, 200, v);
    assert.equal(png.headers.get("cache-control"), "public, max-age=300");
    assert.deepEqual(new Uint8Array(await png.arrayBuffer()), image);
  }
  assert.equal(
    (await manage({ action: "unpublish", expected_revision: 2, nonce: crypto.randomUUID() }))
      .status,
    200,
  );
  assert.equal((await send(`/p/${id}/preview.png?v=2`)).status, 404);
  assert.equal((await send(`/p/${id}/preview.json`)).status, 404);
  assert.equal((await manage(second)).status, 409);
});

test("approved authors reach every preview with validated dimensions, and are fenced on retry", async (t) => {
  const { w, id, send, manage, command } = await fixture(t);
  for (const author of [null, 42, "x".repeat(121)])
    assert.equal((await manage({ ...command(), author })).status, 400);
  const publish = { ...command(), author: "  Kyle Kelley  ", description: "" };
  const response = await manage(publish);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).snapshot.author, "Kyle Kelley");
  assert.equal((await manage(publish)).status, 200);
  assert.equal((await manage({ ...publish, author: "Someone else" })).status, 409);
  assert.equal((await (await manage()).json()).snapshot.author, "Kyle Kelley");
  const html = await (await send(`/p/${id}`)).text();
  assert.doesNotMatch(html, /og:site_name/);
  w.env.PAGES_BRAND_NAME = "Field & Lab";
  const branded = await (await send(`/p/${id}`)).text();
  assert.match(branded, /property="og:site_name" content="Field &amp; Lab"/);
  assert.match(html, /<title>Approved title · Pages<\/title>/);
  assert.match(html, /name="description" content="by Kyle Kelley"/);
  assert.match(html, /property="og:description" content="by Kyle Kelley"/);
  assert.match(html, /name="twitter:description" content="by Kyle Kelley"/);
  assert.match(html, /name="twitter:title" content="Approved title"/);
  assert.match(html, /name="twitter:card" content="summary_large_image"/);
  assert.match(html, /property="og:image:width" content="3"/);
  assert.match(html, /property="og:image:height" content="2"/);
  assert.match(html, /property="og:image:type" content="image\/png"/);
  assert.equal((await (await send(`/p/${id}/preview.json`)).json()).author, "Kyle Kelley");
  assert.equal((await manage({ ...command(1), author: '"><script>bad</script>' })).status, 200);
  const escaped = await (await send(`/p/${id}`)).text();
  assert.doesNotMatch(escaped, /<script>/);
  assert.match(escaped, /by &quot;&gt;&lt;script&gt;bad&lt;\/script&gt; · Approved description/);
  assert.equal((await manage({ ...command(2), author: "" })).status, 200);
  assert.doesNotMatch(await (await send(`/p/${id}`)).text(), /Kyle Kelley|by /);
});

test("older published previews need no author or assumed image dimensions", () => {
  const html = previewTags(origin, COMMITTED_CARD, "id", {
    title: "Older",
    description: "Summary",
    revision: 1,
  });
  assert.match(html, /og:description" content="Summary"/);
  assert.doesNotMatch(html, /undefined|og:site_name|og:image:width|og:image:height|by /);
});

test("unknown, cross-Page, and non-image assets never publish; escaping prevents OG injection", async (t) => {
  const { w, id, manage, command, send } = await fixture(t);
  assert.equal((await manage({ ...command(), asset_id: "b".repeat(64) })).status, 400);
  await w.env.PAGES_ASSETS.put(
    imageAssetKey(id, "b".repeat(64)),
    new TextEncoder().encode("<svg onload='alert(1)'/>"),
  );
  assert.equal((await manage({ ...command(), asset_id: "b".repeat(64) })).status, 415);
  assert.equal((await manage({ ...command(), title: "x".repeat(161) })).status, 400);
  assert.equal((await manage({ ...command(), title: '"><script>alert(1)</script>' })).status, 200);
  const html = await (await send(`/p/${id}`)).text();
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;/);
});

test("trash and restore cannot resurrect a published snapshot", async (t) => {
  const { w, id, manage, command, send } = await fixture(t);
  assert.equal((await manage(command())).status, 200);
  assert.equal((await send(`/p/${id}/preview.png?v=1`)).status, 200);
  const trashed = await w.call("owner", "delete_page", {
    page_id: id,
    nonce: w.key(),
  });
  assert.equal(trashed.status, 200, JSON.stringify(trashed.body));
  assert.equal((await send(`/p/${id}/preview.json`)).status, 404);
  assert.equal((await send(`/p/${id}/preview.png?v=1`)).status, 404);
  const restored = await w.call("owner", "restore_page", { page_id: id, nonce: w.key() });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.equal((await send(`/p/${id}/preview.json`)).status, 404);
  assert.equal((await send(`/p/${id}/preview.png?v=1`)).status, 404);
  assert.equal((await manage()).status, 200);
  assert.equal((await (await manage()).json()).snapshot, null);
  assert.equal((await manage(command(1))).status, 200);
});

test("a trash whose record delete fails still succeeds; the next recheck removes the record", async (t) => {
  const { w, id, manage, command, send } = await fixture(t);
  const bucket = w.env.PAGES_ASSETS;
  const key = previewRecordKey(id);
  assert.equal((await manage(command())).status, 200);
  const remove = bucket.delete;
  bucket.delete = async () => {
    throw Error("object store unavailable");
  };
  const trashed = await w.call("owner", "delete_page", { page_id: id, nonce: w.key() });
  bucket.delete = remove;
  assert.equal(trashed.status, 200, JSON.stringify(trashed.body));
  const left = JSON.parse(bucket.objects.get(key).text);
  await bucket.put(
    key,
    JSON.stringify({ ...left, checked_at: Date.now() - PREVIEW_RECORD_FRESH_MS }),
  );
  assert.equal((await send(`/p/${id}/preview.png?v=1`)).status, 404);
  assert.equal(bucket.objects.has(key), false);
});

test("an uncertain publication barrier never exposes a snapshot; retry keeps its revision", async (t) => {
  const { w, id, manage, command, send } = await fixture(t);
  const storage = w.page(id).ctx.storage;
  const sync = storage.sync.bind(storage);
  let fail = false;
  t.mock.method(storage, "sync", async () => {
    if (fail) throw Error("storage unavailable");
    await sync();
  });
  const put = storage.put.bind(storage);
  t.mock.method(storage, "put", async (key, value) => {
    await put(key, value);
    if (key === PREVIEW_KEY) fail = true;
  });
  const publish = command();
  assert.equal((await manage(publish)).status, 500);
  assert.equal((await send(`/p/${id}/preview.json`)).status, 404);
  fail = false;
  t.mock.method(storage, "put", put);
  const replay = await manage(publish);
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).revision, 1);
  assert.equal((await send(`/p/${id}/preview.json`)).status, 200);
});

test("publication state/event matrix and lifecycle fence", () => {
  for (const name of ["published", "unpublished"])
    for (const action of ["publish", "unpublish"]) {
      const snapshot = { owner: "owner", lifecycle_revision: 4 };
      const state = publicationTransition(
        { name, revision: 2 },
        { action, expected_revision: 2, nonce: "abcdefghijklmnop" },
        snapshot,
      );
      assert.equal(state.name, action === "publish" ? "published" : "unpublished");
      assert.equal(state.revision, 3);
      assert.equal(publishedSnapshot({ owner: "owner", lifecycleRevision: 5 }, state), null);
    }
  // No snapshot, no Page image: the product icon stands in, never a Page's.
  const generic = previewTags(origin, COMMITTED_CARD, "id", null);
  assert.ok(generic.includes(`og:image" content="${socialCardUrl(origin, COMMITTED_CARD)}"`));
  assert.doesNotMatch(generic, /preview\.png/);
});

test("source covers survive owner reads but never enter the public envelope", async (t) => {
  const { w, id, send, manage, command } = await fixture(t);
  const cover = { asset_id: "c".repeat(64), name: "original-cover.png" };
  const publish = { ...command(), cover };
  assert.equal((await manage(publish)).status, 400, "the cover must belong to this Page");
  await w.env.PAGES_ASSETS.put(imageAssetKey("another-page", cover.asset_id), image);
  assert.equal((await manage(publish)).status, 400, "a cross-Page cover is refused");
  await w.env.PAGES_ASSETS.put(
    imageAssetKey(id, cover.asset_id),
    new TextEncoder().encode("<svg/>"),
  );
  assert.equal((await manage(publish)).status, 415, "the source must be a valid raster");
  await w.env.PAGES_ASSETS.put(imageAssetKey(id, cover.asset_id), image);
  assert.equal((await manage(publish)).status, 200);
  const settings = await (await manage()).json();
  assert.deepEqual(settings.snapshot.cover, cover);
  assert.equal((await manage(publish)).status, 200, "exact replay is idempotent");
  assert.equal((await manage({ ...publish, cover: { ...cover, name: "other.png" } })).status, 409);
  assert.equal((await manage({ ...publish, cover: { ...cover, asset_id: asset } })).status, 409);
  const publicJson = await (await send(`/p/${id}/preview.json`)).text();
  const publicHtml = await (await send(`/p/${id}`)).text();
  for (const text of [publicJson, publicHtml]) {
    assert.ok(!text.includes(cover.asset_id));
    assert.ok(!text.includes(cover.name));
  }
  assert.equal((await send(`/api/pages/${id}/assets/${cover.asset_id}`)).status, 401);
  const edited = { ...command(1), description: "Edited after reopening", cover };
  assert.equal((await manage(edited)).status, 200);
  assert.deepEqual((await (await manage()).json()).snapshot.cover, cover);
  assert.equal((await manage({ ...command(2), cover: null })).status, 200);
  assert.equal((await (await manage()).json()).snapshot.cover, null);
});

test("visual-only layouts need a cover and the host restores the published layout", async (t) => {
  const { w, id, send, manage, command } = await fixture(t);
  const cover = { asset_id: "c".repeat(64), name: "card.png" };
  await w.env.PAGES_ASSETS.put(imageAssetKey(id, cover.asset_id), image);
  for (const layout of [null, 1, "", "stretch", "FILL", ["fill"]])
    assert.equal((await manage({ ...command(), cover, layout })).status, 400, String(layout));
  for (const layout of ["fit", "fill"]) {
    const coverless = await manage({ ...command(), layout });
    assert.equal(coverless.status, 400);
    assert.match((await coverless.json()).error, /cover/);
  }
  assert.equal((await manage()).status, 200);
  assert.equal((await (await manage()).json()).revision, 0, "refused layouts publish nothing");

  const fill = { ...command(), cover, layout: "fill" };
  assert.equal((await manage(fill)).status, 200);
  assert.equal((await (await manage()).json()).snapshot.layout, "fill");
  assert.equal((await manage(fill)).status, 200, "exact replay is idempotent");
  assert.equal((await manage({ ...fill, layout: "caption" })).status, 409, "the nonce is fenced");
  const { layout: _fill, author: _author, ...bare } = fill;
  assert.equal(
    (await manage({ ...bare, author: "fill" })).status,
    409,
    "an author named like a layout is a different command",
  );
  const html = await (await send(`/p/${id}`)).text();
  assert.match(html, /property="og:title" content="Approved title"/);
  assert.match(html, /property="og:description" content="Approved description"/);
  assert.match(html, /property="og:image:alt" content="Approved title"/);
  assert.match(html, /property="og:image:width" content="3"/);
  assert.doesNotMatch(await (await send(`/p/${id}/preview.json`)).text(), /layout|fill/);

  assert.equal((await manage({ ...command(1), cover, layout: "caption" })).status, 200);
  assert.equal((await (await manage()).json()).snapshot.layout, "caption");
  const fit = { ...command(2), layout: "fit", cover };
  assert.equal((await manage(fit)).status, 200);
  assert.equal((await (await manage()).json()).snapshot.layout, "fit");
  assert.equal((await manage(fit)).status, 200);
  assert.equal((await manage({ ...fit, layout: "fill" })).status, 409);
  assert.doesNotMatch(await (await send(`/p/${id}/preview.json`)).text(), /layout|cover|fit/);
  assert.equal((await manage({ ...command(3), cover })).status, 200);
  assert.equal(
    (await (await manage()).json()).snapshot.layout,
    "caption",
    "a command without a layout is caption",
  );
  const storage = w.page(id).ctx.storage;
  const stored = await storage.get(PREVIEW_KEY);
  const { layout: _layout, ...older } = stored.snapshot;
  await storage.put(PREVIEW_KEY, { ...stored, snapshot: older });
  assert.equal(
    (await (await manage()).json()).snapshot.layout,
    "caption",
    "a stored preview with no layout reopens as caption",
  );
});

test("Project previews resolve through host mappings without leaking document_id or unpublished existence", async (t) => {
  const { w, send, command } = await fixture(t);
  const project = await w.createProject("Secret Project Title");
  const projectId = project.project_id;
  const pageId = project.document_id;
  const missingProjectId = "prj_00000000-0000-4000-8000-000000000000";
  assert.ok(projectId && pageId);
  assert.equal(await readPublishedProjectPreview(w.env, "not-a-project"), null);
  assert.equal(await readPublishedProjectPreview(w.env, missingProjectId), null);

  // Unpublished and missing Projects produce the exact same generic HTML shell
  // (modulo their own requested projectId in og:url) and 404 no-store files.
  const unpublishedHtml = await (await send(`/project/${projectId}`)).text();
  const missingHtml = await (await send(`/project/${missingProjectId}`)).text();
  assert.equal(
    unpublishedHtml.replaceAll(projectId, "PROJECT_ID"),
    missingHtml.replaceAll(missingProjectId, "PROJECT_ID"),
  );
  assert.doesNotMatch(unpublishedHtml, /Secret Project Title/);
  assert.ok(!unpublishedHtml.includes(pageId), "unpublished HTML must never leak document_id");
  for (const path of [
    `/project/${projectId}/preview.json`,
    `/project/${projectId}/preview.png?v=1`,
    `/project/${missingProjectId}/preview.json`,
    `/project/${missingProjectId}/preview.png?v=1`,
  ]) {
    const res = await send(path);
    assert.equal(res.status, 404, path);
    assert.equal(res.headers.get("cache-control"), "no-store", path);
  }
  assert.equal((await send(`/s/${projectId}/preview.json`)).status, 404);

  // Publish a snapshot on the Project's content Page.
  await w.env.PAGES_ASSETS.put(imageAssetKey(pageId, asset), image);
  const token = w.auth.apiKey();
  const manageProject = (body) =>
    send(`/api/link-preview?page=${pageId}`, {
      ...(body && { method: "POST", body: JSON.stringify(body) }),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    });
  const published = await manageProject({
    ...command(0),
    title: "Project Launch",
    description: "Public summary",
    author: "Kyle Kelley",
  });
  assert.equal(published.status, 200, await published.clone().text());

  const expectedImageUrl = projectPreviewImageUrl(origin, projectId, 1);
  assert.equal(expectedImageUrl, `${origin}/project/${projectId}/preview.png?v=1`);

  for (const route of [`/project/${projectId}`, `/project/${projectId}/Unapproved-slug`]) {
    const html = await (await send(route)).text();
    assert.match(html, /<title>Project Launch · Pages<\/title>/);
    assert.doesNotMatch(html, /Unapproved slug/);
    assert.ok(html.includes(`property="og:url" content="${origin}/project/${projectId}"`), route);
    assert.ok(html.includes(`property="og:image" content="${expectedImageUrl}"`), route);
    assert.ok(html.includes(`name="twitter:image" content="${expectedImageUrl}"`), route);
    assert.doesNotMatch(html, /Secret Project Title/);
    assert.ok(!html.includes(pageId), `${route} HTML must never expose document_id`);
  }
  // Legacy /s/ paths are not Project routes and never serve published Project previews.
  for (const route of [`/s/${projectId}`, `/s/${projectId}/Unapproved-slug`]) {
    const html = await (await send(route)).text();
    assert.doesNotMatch(html, /Project Launch/);
    assert.doesNotMatch(html, /Secret Project Title/);
    assert.ok(!html.includes(pageId), `${route} HTML must never expose document_id`);
  }

  {
    const jsonRoute = `/project/${projectId}/preview.json`;
    const res = await send(jsonRoute);
    assert.equal(res.status, 200, jsonRoute);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const raw = await res.text();
    assert.ok(!raw.includes(pageId), `${jsonRoute} must never expose document_id`);
    const body = JSON.parse(raw);
    assert.equal(body.title, "Project Launch");
    assert.equal(body.description, "Public summary");
    assert.equal(body.author, "Kyle Kelley");
    assert.equal(body.image_url, expectedImageUrl);
  }
  assert.equal((await send(`/s/${projectId}/preview.json`)).status, 404);

  {
    const pngRoute = `/project/${projectId}/preview.png?v=1`;
    const png = await send(pngRoute);
    assert.equal(png.status, 200, pngRoute);
    assert.equal(png.headers.get("content-type"), "image/png");
    assert.equal(png.headers.get("cache-control"), "public, max-age=300");
    assert.deepEqual(new Uint8Array(await png.arrayBuffer()), image);
  }
  const legacyPng = await send(`/s/${projectId}/preview.png?v=1`);
  assert.notEqual(legacyPng.headers.get("content-type"), "image/png");
  assert.equal((await send(`/project/${projectId}/preview.png?v=2`)).status, 200);
  // The image route stored where the Project points, and needs no host after that.
  const pointerKey = projectPreviewPointerKey(projectId);
  assert.equal(JSON.parse(w.env.PAGES_ASSETS.objects.get(pointerKey).text).page_id, pageId);
  const hosts = { PROJECTS: w.env.PROJECTS, CATALOGS: w.env.CATALOGS, PAGES: w.env.PAGES };
  const down = { getByName: () => ({ fetch: async () => new Response(null, { status: 500 }) }) };
  Object.assign(w.env, { PROJECTS: down, CATALOGS: down, PAGES: down });
  assert.equal((await send(`/project/${projectId}/preview.png?v=1`)).status, 200);
  // An old pointer still answers while the hosts do not; past its limit it does not.
  const pointerAt = (age) =>
    w.env.PAGES_ASSETS.put(
      pointerKey,
      JSON.stringify({ page_id: pageId, checked_at: Date.now() - age }),
    );
  const pointer = () => JSON.parse(w.env.PAGES_ASSETS.objects.get(pointerKey).text);
  await pointerAt(PREVIEW_RECORD_FRESH_MS);
  assert.equal((await send(`/project/${projectId}/preview.png?v=1`)).status, 200);
  await pointerAt(PREVIEW_RECORD_MAX_MS);
  assert.equal((await send(`/project/${projectId}/preview.png?v=1`)).status, 503);
  // With the hosts back, an old pointer is resolved again and stored.
  Object.assign(w.env, hosts);
  await pointerAt(PREVIEW_RECORD_FRESH_MS);
  assert.equal((await send(`/project/${projectId}/preview.png?v=1`)).status, 200);
  assert.equal(previewRecordAge(pointer().checked_at, Date.now()), "fresh");
  // A pointer that cannot be stored does not stop the image.
  await w.env.PAGES_ASSETS.delete(pointerKey);
  const store = w.env.PAGES_ASSETS.put;
  w.env.PAGES_ASSETS.put = async () => {
    throw Error("object store unavailable");
  };
  assert.equal((await send(`/project/${projectId}/preview.png?v=1`)).status, 200);
  w.env.PAGES_ASSETS.put = store;
  assert.equal(w.env.PAGES_ASSETS.objects.has(pointerKey), false);
  Object.assign(w.env, { PROJECTS: down, CATALOGS: down, PAGES: down });
  // With no pointer and no answer, the image may still exist: retry, not 404.
  await w.env.PAGES_ASSETS.delete(pointerKey);
  const unavailable = await send(`/project/${projectId}/preview.png?v=1`);
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get("retry-after"), "1");
  assert.equal(unavailable.headers.get("cache-control"), "no-store");
  Object.assign(w.env, hosts);
  const head = await send(`/project/${projectId}`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.equal(head.headers.has("etag"), false);

  // Unpublishing revokes public Project preview routes.
  const unpublishedRes = await manageProject({
    action: "unpublish",
    expected_revision: 1,
    nonce: crypto.randomUUID(),
  });
  assert.equal(unpublishedRes.status, 200);
  assert.equal((await send(`/project/${projectId}/preview.json`)).status, 404);
  assert.equal((await send(`/project/${projectId}/preview.png?v=1`)).status, 404);
  const slugFallback = await (await send(`/project/${projectId}/Slug-fallback`)).text();
  assert.match(slugFallback, /<title>Slug fallback · Pages<\/title>/);
  assert.doesNotMatch(slugFallback, /Project Launch|Secret Project Title/);
  assert.ok(!slugFallback.includes(pageId));

  // Re-publish, then delete the Project: deleted Projects must match missing ones.
  assert.equal((await manageProject(command(2))).status, 200);
  assert.equal((await send(`/project/${projectId}/preview.json`)).status, 200);
  const previewDelete = await w.call("owner", "delete_project", {
    project_id: projectId,
    action: "preview",
  });
  assert.equal(previewDelete.status, 200, JSON.stringify(previewDelete.body));
  const confirmDelete = await w.call("owner", "delete_project", {
    project_id: projectId,
    action: "confirm",
    preview_token: previewDelete.body.preview_token,
    nonce: w.key(),
  });
  assert.equal(confirmDelete.status, 200, JSON.stringify(confirmDelete.body));
  const deletedHtml = await (await send(`/project/${projectId}`)).text();
  assert.equal(
    deletedHtml.replaceAll(projectId, "PROJECT_ID"),
    missingHtml.replaceAll(missingProjectId, "PROJECT_ID"),
  );
  assert.ok(!deletedHtml.includes(pageId));
  assert.equal((await send(`/project/${projectId}/preview.json`)).status, 404);
  assert.equal((await send(`/project/${projectId}/preview.png?v=3`)).status, 404);
  // An old pointer to a Project that is gone is deleted when it is resolved again.
  await pointerAt(PREVIEW_RECORD_FRESH_MS);
  assert.equal((await send(`/project/${projectId}/preview.png?v=3`)).status, 404);
  assert.equal(w.env.PAGES_ASSETS.objects.has(pointerKey), false);
});

test("a record is fresh for its window only, and a clock that ran back is not trusted", () => {
  assert.equal(previewRecordAge(1000, 1000), "fresh");
  assert.equal(previewRecordAge(1000, 1000 + PREVIEW_RECORD_FRESH_MS - 1), "fresh");
  assert.equal(previewRecordAge(1000, 1000 + PREVIEW_RECORD_FRESH_MS), "stale");
  assert.equal(previewRecordAge(1000, 1000 + PREVIEW_RECORD_MAX_MS - 1), "stale");
  assert.equal(previewRecordAge(1000, 1000 + PREVIEW_RECORD_MAX_MS), "expired");
  assert.equal(previewRecordAge(1000, 999), "expired");
  assert.equal(previewRecordAge(Number.NaN, 1000), "expired");
});

test("the published image is served from stored records; the Page host is asked only to fill or recheck", async (t) => {
  const { w, id, send, manage, command } = await fixture(t);
  const bucket = w.env.PAGES_ASSETS;
  const key = previewRecordKey(id);
  const record = () => bucket.objects.has(key) && JSON.parse(bucket.objects.get(key).text);
  const png = (ctx) => worker.fetch(new Request(`${origin}/p/${id}/preview.png?v=1`), w.env, ctx);

  // Nothing published: no record, and asking writes none.
  assert.equal((await png()).status, 404);
  assert.equal(record(), false);

  // Publishing writes the record, so the first reader needs no host.
  assert.equal((await manage(command())).status, 200);
  // It holds the public envelope and the time it was checked, nothing else.
  const { checked_at: checkedAt, published_at: publishedAt, ...stored } = record();
  assert.equal(previewRecordAge(checkedAt, Date.now()), "fresh");
  assert.ok(Date.parse(publishedAt));
  assert.deepEqual(stored, {
    revision: 1,
    title: "Approved title",
    description: "Approved description",
    author: "",
    asset_id: asset,
    mime_type: "image/png",
    width: 3,
    height: 2,
  });
  const pages = w.env.PAGES;
  let asked = 0;
  const counted = {
    getByName: (name) => {
      asked++;
      return pages.getByName(name);
    },
  };
  const down = { getByName: () => ({ fetch: async () => new Response(null, { status: 500 }) }) };
  w.env.PAGES = down;
  const served = await png();
  assert.equal(served.status, 200);
  assert.deepEqual(new Uint8Array(await served.arrayBuffer()), image);
  const head = await worker.fetch(
    new Request(`${origin}/p/${id}/preview.png?v=1`, { method: "HEAD" }),
    w.env,
  );
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");

  // No record and no answer from the host: the image may exist, so retry.
  await bucket.delete(key);
  const unavailable = await png();
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers.get("retry-after"), "1");
  assert.equal(unavailable.headers.get("cache-control"), "no-store");

  // The host fills a missing record on the next request.
  w.env.PAGES = counted;
  assert.equal((await png()).status, 200);
  assert.equal(asked, 1);
  assert.equal(record().revision, 1);
  assert.equal((await png()).status, 200);
  assert.equal(asked, 1, "a fresh record asks no host");

  // A record without the envelope's text reads as missing, and the host writes it whole.
  await bucket.put(
    key,
    JSON.stringify({
      asset_id: asset,
      mime_type: "image/png",
      revision: 1,
      checked_at: Date.now(),
    }),
  );
  assert.equal((await png()).status, 200);
  assert.equal(asked, 2);
  assert.equal(record().title, "Approved title");
  asked = 1;

  // An old record is served at once and rechecked behind the response.
  await bucket.put(
    key,
    JSON.stringify({ ...record(), checked_at: Date.now() - PREVIEW_RECORD_FRESH_MS }),
  );
  const held = [];
  assert.equal((await png({ waitUntil: (work) => held.push(work) })).status, 200);
  assert.equal(held.length, 1);
  await Promise.all(held);
  assert.equal(asked, 2);
  assert.equal(previewRecordAge(record().checked_at, Date.now()), "fresh");

  // An old record still answers while the host does not, held or not.
  const old = JSON.stringify({ ...record(), checked_at: Date.now() - PREVIEW_RECORD_FRESH_MS });
  await bucket.put(key, old);
  w.env.PAGES = down;
  assert.equal((await png()).status, 200);
  const failed = [];
  assert.equal((await png({ waitUntil: (work) => failed.push(work) })).status, 200);
  await Promise.all(failed);
  assert.equal(bucket.objects.get(key).text, old);
  w.env.PAGES = counted;

  // A recheck that finds the preview withdrawn deletes the record. Here the
  // stored publication is cleared behind the host's back, as a lost delete would leave it.
  await w
    .page(id)
    .ctx.storage.put(PREVIEW_KEY, { name: "unpublished", revision: 2, snapshot: null });
  await bucket.put(
    key,
    JSON.stringify({ ...record(), checked_at: Date.now() - PREVIEW_RECORD_FRESH_MS }),
  );
  const withdrawn = bucket.objects.get(key).text;
  const late = [];
  assert.equal(
    (await png({ waitUntil: (work) => late.push(work) })).status,
    200,
    "the old record answers the request that starts the recheck",
  );
  await Promise.all(late);
  assert.equal(record(), false);
  assert.equal((await png()).status, 404);
  // With nothing to hold the recheck it runs first, and its answer is the reply.
  await bucket.put(key, withdrawn);
  assert.equal((await png()).status, 404);
  assert.equal(record(), false);

  // Past its limit a record is not served until the host answers.
  await w.page(id).ctx.storage.delete(PREVIEW_KEY);
  assert.equal((await manage(command())).status, 200);
  await bucket.put(
    key,
    JSON.stringify({ ...record(), checked_at: Date.now() - PREVIEW_RECORD_MAX_MS }),
  );
  w.env.PAGES = down;
  assert.equal((await png()).status, 503);
  w.env.PAGES = counted;
  assert.equal((await png()).status, 200);
  assert.equal(previewRecordAge(record().checked_at, Date.now()), "fresh");

  // A bucket that does not answer is a retry, not a missing image.
  bucket.beforeGet = () => {
    throw Error("object store unavailable");
  };
  assert.equal((await png()).status, 503);
  bucket.beforeGet = null;

  // An unpublish whose record delete fails is not reported done.
  const remove = bucket.delete.bind(bucket);
  bucket.delete = async () => {
    throw Error("object store unavailable");
  };
  const refused = await manage({
    action: "unpublish",
    expected_revision: 1,
    nonce: crypto.randomUUID(),
  });
  assert.equal(refused.status, 500);
  assert.equal((await send(`/p/${id}/preview.json`)).status, 200);
  bucket.delete = remove;

  // Unpublishing deletes the record before the reply.
  assert.equal(record().revision, 1);
  assert.equal(
    (await manage({ action: "unpublish", expected_revision: 1, nonce: crypto.randomUUID() }))
      .status,
    200,
  );
  assert.equal(record(), false);
  assert.equal((await png()).status, 404);
});
