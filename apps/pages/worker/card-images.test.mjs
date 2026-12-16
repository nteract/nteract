import assert from "node:assert/strict";
import { test } from "node:test";
import * as A from "@automerge/automerge";
import zlib from "node:zlib";
import worker, { Page } from "./index.ts";
import { proposeAccessUpdate } from "./access.ts";
import { cardKey, pageCard } from "../model/page-card.ts";
import { PAGE_CARD_KEY } from "./page-card-writer.ts";
import { cardBucket } from "./card-bucket-fixture.mjs";
import { world } from "./projects-fixture.mjs";
import {
  CARD_IMAGE_MAX_BYTES,
  CardImageGuard,
  cardImageKey,
  cardImagePointerKey,
  cardImageRecordOf,
  cardImageView,
  deleteCardObjects,
  inspectCardImage,
  storeCardImage,
} from "./card-images.ts";
import { CARD_IMAGE_MAX_BYTES as SHARED_MAX_BYTES } from "../shared/card-images.ts";

// Real rasters (the image-assets fixtures, encoded by Pillow).
const fixtures = {
  png: "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAFElEQVR4nGP07NrPAAZMEIqBgQEAHAoBlkMvCokAAAAASUVORK5CYII=",
  webp: "UklGRjgAAABXRUJQVlA4ICwAAADwAQCdASoDAAIAAUAmJaACdLoB+AAEyAAA/q4X/yU1/jblq/+QXq3zbGgAAA==",
  jpeg: "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAMDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwBlFFFfQnzx/9k=",
};
const bytes = (kind) => new Uint8Array(Buffer.from(fixtures[kind], "base64"));
/** The image record `card.json` holds, or undefined. */
const recordOf = (assets, pageId) =>
  cardImageRecordOf(assets.objects.get(cardKey(pageId))?.customMetadata);
const TYPES = { png: "image/png", webp: "image/webp", jpeg: "image/jpeg" };
/** The uploader a direct store names: the owner. */
const OWNER = { principal: "user:owner", owner: true };

async function imagesWorld(t) {
  const w = await world(t);
  const assets = cardBucket();
  w.env.PAGES_ASSETS = assets;
  const tokens = {
    owner: w.auth.apiKey(),
    member: w.auth.apiKey({ userId: "member-user" }),
    stranger: w.auth.apiKey({ userId: "stranger-user" }),
    reader: w.auth.apiKey({ scopes: ["cloud:read"] }),
  };
  const settle = async () => {
    while (w.jobs.length) await Promise.allSettled(w.jobs.splice(0));
  };
  const hashOf = async (pageId) => (await pageCard(w.page(pageId).handle.doc())).card_hash;
  /** A Page with the JSON card its host would write on its first flush. */
  const create = async (title = "Plan", markdown = "# Goals\n\nShip card images.") => {
    const created = await w.createPage({ title, markdown });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await settle();
    const pageId = created.body.page_id;
    const card = await pageCard(w.page(pageId).handle.doc());
    await assets.seed(cardKey(pageId), card);
    await w.page(pageId).ctx.storage.put(PAGE_CARD_KEY, { card_hash: card.card_hash });
    return pageId;
  };
  const send = async (who, method, path, { body, type } = {}) => {
    const response = await worker.fetch(
      new Request(`https://pages.invalid${path}`, {
        method,
        headers: {
          authorization: `Bearer ${tokens[who]}`,
          ...(type && { "content-type": type }),
        },
        ...(body !== undefined && { body }),
      }),
      w.env,
    );
    await settle();
    return response;
  };
  const upload = async (who, pageId, { hash, theme = "light", kind = "webp", body, type } = {}) => {
    const response = await send(
      who,
      "PUT",
      `/api/pages/${pageId}/card-image?hash=${hash ?? (await hashOf(pageId))}&theme=${theme}`,
      { body: body ?? bytes(kind), type: type ?? TYPES[kind] },
    );
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: response.status, body: json, headers: response.headers };
  };
  return { w, assets, tokens, settle, hashOf, create, send, upload };
}

async function setRole(w, pageId, principal, role) {
  const host = w.page(pageId);
  const ownerIdentity = { principal: w.owner, canWrite: true, expiresAt: Date.now() + 60_000 };
  const acl = proposeAccessUpdate(host.metadata, ownerIdentity, {
    principal,
    role,
    expected_revision: host.metadata.acl?.revision ?? 0,
  }).acl;
  host.metadata = { ...host.metadata, acl };
  await host.ctx.storage.put("host/document", host.metadata);
}

const discover = (w, principal, pageId) =>
  w.catalogStorage(principal).put(`shared/${pageId}`, {
    page_id: pageId,
    title: "Shared",
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    shared: true,
  });

test("the owner uploads both themes; the card object names the hash once both land", async (t) => {
  const { w, assets, hashOf, create, send, upload } = await imagesWorld(t);
  const pageId = await create();
  const hash = await hashOf(pageId);
  const light = await upload("owner", pageId, { theme: "light", kind: "webp" });
  assert.equal(light.status, 201, JSON.stringify(light.body));
  assert.deepEqual(light.body, { card_hash: null, owner_drew: false, themes: { light: "webp" } });
  const dark = await upload("owner", pageId, { theme: "dark", kind: "png" });
  assert.equal(dark.status, 201, JSON.stringify(dark.body));
  assert.deepEqual(dark.body, {
    card_hash: hash,
    owner_drew: true,
    themes: { light: "webp", dark: "png" },
  });
  assert.ok(assets.objects.has(cardImageKey(pageId, hash, "light", "webp")));
  assert.ok(assets.objects.has(cardImageKey(pageId, hash, "dark", "png")));
  const stored = assets.objects.get(cardImageKey(pageId, hash, "dark", "png"));
  assert.equal(stored.httpMetadata.contentType, "image/png");
  assert.deepEqual(stored.customMetadata, { page_id: pageId, card_hash: hash, theme: "dark" });

  const pointer = await send("owner", "GET", `/api/pages/${pageId}/card-image`);
  assert.equal(pointer.status, 200);
  assert.equal(pointer.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await pointer.json(), { card_hash: hash, owner_drew: true });

  // page_cards names both images beside the JSON card of the same hash.
  const cards = await w.call("owner", "page_cards", { page_ids: [pageId] });
  assert.equal(cards.status, 200, JSON.stringify(cards.body));
  assert.deepEqual(cards.body.cards[pageId].image, {
    card_hash: hash,
    light: `/api/pages/${pageId}/card-image/${hash}-light.webp`,
    dark: `/api/pages/${pageId}/card-image/${hash}-dark.png`,
  });
  assert.equal(
    JSON.stringify(cards.body).includes(`pages/${pageId}/card/`),
    false,
    "no keys leave",
  );
});

test("writers upload; viewers, strangers and read-only keys are refused", async (t) => {
  const { w, assets, create, upload } = await imagesWorld(t);
  const pageId = await create();
  await setRole(w, pageId, w.member, "viewer");
  const viewer = await upload("member", pageId);
  assert.equal(viewer.status, 403, JSON.stringify(viewer.body));
  const stranger = await upload("stranger", pageId);
  assert.ok([403, 404].includes(stranger.status), String(stranger.status));
  assert.equal((await upload("reader", pageId)).status, 403);
  assert.equal(
    [...assets.objects.keys()].some((key) => key.includes("/card/")),
    false,
    "a refused upload stores nothing",
  );
  await setRole(w, pageId, w.member, "commenter");
  assert.equal((await upload("member", pageId)).status, 403, "a commenter doesn't write");
  await setRole(w, pageId, w.member, "editor");
  const editor = await upload("member", pageId);
  assert.equal(editor.status, 201, JSON.stringify(editor.body));
  assert.deepEqual(recordOf(assets, pageId).uploaders, {
    light: { principal: w.member, owner: false },
  });
});

test("an editor's picture shows until the owner's capture replaces it; the owner's stays", async (t) => {
  const { w, assets, hashOf, create, send, upload } = await imagesWorld(t);
  const pageId = await create();
  const hash = await hashOf(pageId);
  await setRole(w, pageId, w.member, "editor");
  for (const theme of ["light", "dark"])
    assert.equal((await upload("member", pageId, { theme })).status, 201);
  // Readers see the editor's picture; the owner's tab reads it as not its own.
  const cards = await w.call("owner", "page_cards", { page_ids: [pageId] });
  assert.equal(cards.body.cards[pageId].image.card_hash, hash);
  const pointer = await send("owner", "GET", `/api/pages/${pageId}/card-image`);
  assert.deepEqual(await pointer.json(), { card_hash: hash, owner_drew: false });

  // The owner's gap is its own: the editor's uploads don't hold it back.
  const light = await upload("owner", pageId, { theme: "light", kind: "png" });
  assert.equal(light.status, 201, JSON.stringify(light.body));
  assert.equal(light.body.owner_drew, false, "the dark theme is still the editor's");
  const dark = await upload("owner", pageId, { theme: "dark", kind: "png" });
  assert.deepEqual(dark.body, {
    card_hash: hash,
    owner_drew: true,
    themes: { light: "png", dark: "png" },
  });
  assert.deepEqual(recordOf(assets, pageId).uploaders, {
    light: { principal: w.owner, owner: true },
    dark: { principal: w.owner, owner: true },
  });

  // For the same first screen, the owner's picture stays, bytes and all.
  const before = assets.objects.get(cardImageKey(pageId, hash, "light", "png"));
  w.page(pageId).cardImageGuard = new CardImageGuard(0);
  const kept = await upload("member", pageId, { theme: "light", kind: "png" });
  assert.equal(kept.status, 409, JSON.stringify(kept.body));
  assert.equal(kept.body.code, "card_image_owner_drawn");
  assert.equal(assets.objects.get(cardImageKey(pageId, hash, "light", "png")), before);
  assert.equal(recordOf(assets, pageId).uploaders.light.owner, true);
});

test("the owner's re-encode of an editor's picture keeps the editor as its uploader", async (t) => {
  const { w, assets, hashOf, create, send, upload } = await imagesWorld(t);
  const pageId = await create();
  const hash = await hashOf(pageId);
  await setRole(w, pageId, w.member, "editor");
  for (const theme of ["light", "dark"])
    assert.equal((await upload("member", pageId, { theme, kind: "png" })).status, 201);
  const shrunk = await send(
    "owner",
    "PUT",
    `/api/pages/${pageId}/card-image?hash=${hash}&theme=light&reencode=1`,
    { body: bytes("webp"), type: "image/webp" },
  );
  assert.equal(shrunk.status, 201);
  assert.equal((await shrunk.json()).owner_drew, false, "the owner's capture still draws over it");
  assert.deepEqual(recordOf(assets, pageId).uploaders.light, { principal: w.member, owner: false });
  assert.equal(recordOf(assets, pageId).themes.light, "webp");
});

test("one editor's uploads don't spend another editor's minute", async (t) => {
  const { w, create, upload } = await imagesWorld(t);
  const pageId = await create();
  await setRole(w, pageId, w.member, "editor");
  await setRole(w, pageId, "user:anaconda-fixture:stranger-user", "editor");
  assert.equal((await upload("member", pageId)).status, 201);
  assert.equal((await upload("member", pageId)).status, 429);
  assert.equal((await upload("stranger", pageId)).status, 201);
});

test("the body must be a small WebP, PNG or JPEG, and the hash the host's current one", async (t) => {
  const { assets, hashOf, create, upload } = await imagesWorld(t);
  const pageId = await create();
  const svg = new TextEncoder().encode(
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  );
  const refused = [
    [{ body: svg, type: "image/svg+xml" }, 415, "invalid_card_image"],
    [{ body: new Uint8Array(64).fill(7), type: "image/webp" }, 415, "invalid_card_image"],
    [{ body: new TextEncoder().encode("<html></html>"), type: "text/html" }, 415],
    [{ kind: "png", type: "image/webp" }, 415, "invalid_card_image"],
    [{ body: new Uint8Array(CARD_IMAGE_MAX_BYTES + 1), type: "image/webp" }, 413, undefined],
    [{ hash: "abc" }, 400, "invalid_card_image"],
    [{ hash: "A".repeat(64) }, 400, "invalid_card_image"],
    [{ theme: "sepia" }, 400, "invalid_card_image"],
    [{ hash: "0".repeat(64) }, 409, "card_image_stale"],
  ];
  for (const [options, status, code] of refused) {
    const answer = await upload("owner", pageId, options);
    assert.equal(answer.status, status, JSON.stringify({ options: Object.keys(options), answer }));
    if (code) assert.equal(answer.body.code, code);
    assert.equal(answer.headers.get("x-content-type-options"), "nosniff");
  }
  assert.equal(
    [...assets.objects.keys()].some((key) => key.includes("/card/")),
    false,
  );
  // A JPEG passes too, for a browser without a WebP or PNG choice.
  assert.equal((await upload("owner", pageId, { kind: "jpeg" })).status, 201);
  assert.ok(assets.objects.has(cardImageKey(pageId, await hashOf(pageId), "light", "jpg")));
});

test("each theme uploads at most once a minute", async (t) => {
  const { create, upload } = await imagesWorld(t);
  const pageId = await create();
  assert.equal((await upload("owner", pageId, { theme: "light" })).status, 201);
  const again = await upload("owner", pageId, { theme: "light" });
  assert.equal(again.status, 429);
  assert.equal(again.body.code, "card_image_rate_limited");
  assert.ok(Number(again.headers.get("retry-after")) > 0);
  assert.equal((await upload("owner", pageId, { theme: "dark" })).status, 201);
});

test("images are served only to readers, with private immutable caching", async (t) => {
  const { w, hashOf, create, send, upload } = await imagesWorld(t);
  const pageId = await create();
  const hash = await hashOf(pageId);
  await upload("owner", pageId, { theme: "light", kind: "webp" });
  await upload("owner", pageId, { theme: "dark", kind: "webp" });
  const path = `/api/pages/${pageId}/card-image/${hash}-light.webp`;
  const owned = await send("owner", "GET", path);
  assert.equal(owned.status, 200);
  assert.equal(owned.headers.get("content-type"), "image/webp");
  assert.equal(owned.headers.get("cache-control"), "private, max-age=86400, immutable");
  assert.equal(owned.headers.get("x-content-type-options"), "nosniff");
  assert.equal(owned.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.deepEqual(new Uint8Array(await owned.arrayBuffer()), bytes("webp"));
  assert.equal((await send("owner", "HEAD", path)).status, 200);

  const stranger = await send("stranger", "GET", path);
  assert.ok([403, 404].includes(stranger.status), String(stranger.status));
  assert.equal(stranger.headers.get("content-type")?.startsWith("image/"), false);
  // A grant alone isn't enough: the read is page_cards' decision, which also
  // needs the Page in the member's listing (her shared entry).
  await setRole(w, pageId, w.member, "viewer");
  assert.equal((await send("member", "GET", path)).status, 404);
  await discover(w, w.member, pageId);
  assert.equal((await send("member", "GET", path)).status, 200);
  assert.equal((await send("reader", "GET", path)).status, 200, "a read-only key reads");
  await setRole(w, pageId, w.member, null);
  const revoked = await send("member", "GET", path);
  assert.ok([403, 404].includes(revoked.status), String(revoked.status));

  for (const bad of [`${hash}-light.svg`, `${hash}-sepia.webp`, "latest", `../card.json`])
    assert.equal(
      (await send("owner", "GET", `/api/pages/${pageId}/card-image/${bad}`)).status,
      404,
      bad,
    );
  assert.equal(
    (await send("owner", "GET", `/api/pages/${pageId}/card-image/${hash}-dark.png`)).status,
    404,
  );
});

test("sequential first-screen uploads replace the images and remove the old hash", async (t) => {
  const { w, assets, hashOf, create, upload } = await imagesWorld(t);
  const pageId = await create();
  const first = await hashOf(pageId);
  await upload("owner", pageId, { theme: "light" });
  await upload("owner", pageId, { theme: "dark" });
  // The host's document moves on: a new title is a new first screen.
  const host = w.page(pageId);
  const renamed = A.change(host.handle.doc(), (draft) => {
    draft.title = "Renamed plan";
  });
  host.handle = { ...host.handle, doc: () => renamed };
  const second = await hashOf(pageId);
  assert.notEqual(second, first);
  // An upload for the old first screen is stale now.
  w.page(pageId).cardImageGuard = new CardImageGuard(0);
  assert.equal((await upload("owner", pageId, { hash: first, theme: "light" })).status, 409);
  assert.equal((await upload("owner", pageId, { theme: "light", kind: "png" })).status, 201);
  const keys = () => [...assets.objects.keys()].filter((key) => key.includes("/card/")).sort();
  assert.deepEqual(keys(), [cardImageKey(pageId, second, "light", "png")]);
  assert.equal((await upload("owner", pageId, { theme: "dark" })).status, 201);
  assert.deepEqual(keys(), [
    cardImageKey(pageId, second, "dark", "webp"),
    cardImageKey(pageId, second, "light", "png"),
  ]);
  // An accepted upload asked the host's card writer to catch up, so the
  // stored JSON card holds the new hash too and page_cards names the images.
  const answer = await w.call("owner", "page_cards", { page_ids: [pageId] });
  assert.equal(answer.body.cards[pageId].card_hash, second);
  assert.equal(answer.body.cards[pageId].image.card_hash, second);
  // A JSON card behind the images names none: the grid shows the JSON.
  const stored = assets.objects.get(cardKey(pageId));
  await assets.put(
    cardKey(pageId),
    JSON.stringify({ ...answer.body.cards[pageId], card_hash: first }),
    { customMetadata: { ...stored.customMetadata, card_hash: first } },
  );
  assert.equal(recordOf(assets, pageId).card_hash, second, "the record still names the images");
  const behind = await w.call("owner", "page_cards", { page_ids: [pageId] });
  assert.equal(behind.body.cards[pageId].image, undefined);
});

test("a smaller image re-uploaded under the same hash, theme and extension replaces the bytes and keeps the key", async (t) => {
  const { w, assets, hashOf, create, upload } = await imagesWorld(t);
  const pageId = await create();
  const hash = await hashOf(pageId);
  const large = sizedPng(1280, 960);
  const small = sizedPng(640, 480);
  for (const theme of ["light", "dark"])
    assert.equal(
      (await upload("owner", pageId, { theme, body: large, type: "image/png" })).status,
      201,
    );
  const before = recordOf(assets, pageId);
  const key = cardImageKey(pageId, hash, "light", "png");
  // The owner's library shrinks the stored image a minute later.
  w.page(pageId).cardImageGuard = new CardImageGuard(0);
  const deletes = t.mock.method(assets, "delete");
  const again = await upload("owner", pageId, { theme: "light", body: small, type: "image/png" });
  assert.equal(again.status, 201, JSON.stringify(again.body));
  assert.deepEqual(again.body, {
    card_hash: hash,
    owner_drew: true,
    themes: { light: "png", dark: "png" },
  });
  // The record swap and its cleanup leave the object just written alone.
  assert.deepEqual(
    deletes.mock.calls.map((call) => call.arguments[0]),
    [],
  );
  assert.deepEqual(assets.objects.get(key).bytes, small);
  // The revision rule takes the same hash at any revision: the host's next.
  const after = recordOf(assets, pageId);
  assert.equal(after.card_hash, hash);
  assert.ok(after.revision > before.revision, JSON.stringify({ before, after }));
  const cards = await w.call("owner", "page_cards", { page_ids: [pageId] });
  assert.equal(
    cards.body.cards[pageId].image.light,
    `/api/pages/${pageId}/card-image/${hash}-light.png`,
  );
});

test("a PNG shrunk to WebP moves the record to .webp and deletes the .png", async (t) => {
  const { w, assets, hashOf, create, upload } = await imagesWorld(t);
  const pageId = await create();
  const hash = await hashOf(pageId);
  for (const theme of ["light", "dark"])
    assert.equal(
      (await upload("owner", pageId, { theme, body: sizedPng(1280, 960), type: "image/png" }))
        .status,
      201,
    );
  w.page(pageId).cardImageGuard = new CardImageGuard(0);
  const light = await upload("owner", pageId, { theme: "light", kind: "webp" });
  assert.equal(light.status, 201, JSON.stringify(light.body));
  assert.deepEqual(light.body, {
    card_hash: hash,
    owner_drew: true,
    themes: { light: "webp", dark: "png" },
  });
  const keys = () => [...assets.objects.keys()].filter((key) => key.includes("/card/")).sort();
  assert.deepEqual(keys(), [
    cardImageKey(pageId, hash, "dark", "png"),
    cardImageKey(pageId, hash, "light", "webp"),
  ]);
  assert.equal((await upload("owner", pageId, { theme: "dark", kind: "webp" })).status, 201);
  assert.deepEqual(keys(), [
    cardImageKey(pageId, hash, "dark", "webp"),
    cardImageKey(pageId, hash, "light", "webp"),
  ]);
  const cards = await w.call("owner", "page_cards", { page_ids: [pageId] });
  assert.deepEqual(cards.body.cards[pageId].image, {
    card_hash: hash,
    light: `/api/pages/${pageId}/card-image/${hash}-light.webp`,
    dark: `/api/pages/${pageId}/card-image/${hash}-dark.webp`,
  });
});

test("a trashed Page takes no upload, and a purge deletes its card images", async (t) => {
  const { w, assets, create, upload } = await imagesWorld(t);
  const pageId = await create();
  await upload("owner", pageId, { theme: "light" });
  await upload("owner", pageId, { theme: "dark" });
  // An orphan a lost race left behind goes too.
  await assets.put(`pages/${pageId}/card/${"e".repeat(64)}-light.webp`, bytes("webp"));
  const trashed = await w.call("owner", "delete_page", {
    page_id: pageId,
    nonce: w.key(),
  });
  assert.equal(trashed.status, 200, JSON.stringify(trashed.body));
  w.page(pageId).cardImageGuard = new CardImageGuard(0);
  const refused = await upload("owner", pageId, { theme: "light" });
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "page_trashed");
  assert.ok(recordOf(assets, pageId).card_hash, "Trash keeps the images");
  const preview = await w.call("owner", "purge_page", { page_id: pageId, action: "preview" });
  const purged = await w.call("owner", "purge_page", {
    page_id: pageId,
    action: "confirm",
    preview_token: preview.body.preview_token,
    nonce: w.key(),
  });
  assert.equal(purged.status, 200, JSON.stringify(purged.body));
  while (w.jobs.length) await Promise.allSettled(w.jobs.splice(0));
  assert.deepEqual(
    [...assets.objects.keys()].filter((key) => key.startsWith(`pages/${pageId}/`)),
    [],
  );
});

test("a record swap refused by its fence reads again and keeps both themes", async () => {
  const assets = cardBucket();
  const pageId = "11111111-1111-4111-8111-111111111111";
  const hash = "a".repeat(64);
  await storeCardImage(assets, {
    uploader: OWNER,
    pageId,
    hash,
    theme: "light",
    bytes: bytes("webp"),
  });
  // Another write to card.json lands between this upload's read and put.
  let raced = false;
  assets.beforePut = async (key) => {
    if (raced || key !== cardKey(pageId)) return;
    raced = true;
    assets.beforePut = null;
    const current = await assets.get(key);
    await assets.put(key, await current.text(), {
      customMetadata: { ...current.customMetadata },
      onlyIf: { etagMatches: current.etag },
    });
  };
  const stored = await storeCardImage(assets, {
    uploader: OWNER,
    pageId,
    hash,
    theme: "dark",
    bytes: bytes("png"),
    contentType: "image/png",
  });
  assert.ok(raced);
  assert.equal(assets.refused, 1);
  assert.deepEqual(stored.themes, { light: "webp", dark: "png" });
  assert.deepEqual(cardImageView(pageId, recordOf(assets, pageId)), {
    card_hash: hash,
    light: `/api/pages/${pageId}/card-image/${hash}-light.webp`,
    dark: `/api/pages/${pageId}/card-image/${hash}-dark.png`,
  });
});

/** The 3×2 PNG fixture with its IHDR claiming `width`×`height` and a valid
 * CRC, so only the dimension check can refuse it. */
function sizedPng(width, height) {
  const png = bytes("png").slice();
  const view = new DataView(png.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  view.setUint32(29, zlib.crc32(png.subarray(12, 29)));
  return png;
}

test("inspectCardImage reads each format and refuses an oversized body or side", () => {
  assert.equal(inspectCardImage(bytes("png")).ext, "png");
  assert.equal(inspectCardImage(bytes("webp")).ext, "webp");
  assert.equal(inspectCardImage(bytes("jpeg")).ext, "jpg");
  assert.equal(SHARED_MAX_BYTES, CARD_IMAGE_MAX_BYTES);
  assert.throws(() => inspectCardImage(new Uint8Array(CARD_IMAGE_MAX_BYTES + 1)), {
    status: 413,
    code: "card_image_too_large",
  });
  assert.deepEqual(
    { width: inspectCardImage(sizedPng(1600, 1200)).width, ext: "png" },
    { width: 1600, ext: "png" },
  );
  for (const [width, height] of [
    [1601, 10],
    [10, 1601],
  ])
    assert.throws(() => inspectCardImage(sizedPng(width, height)), {
      status: 413,
      code: "card_image_too_large",
      message: "Card image dimensions are too large",
    });
});

test("a 1601-pixel-wide upload is refused before the host's check", async (t) => {
  const { assets, create, upload } = await imagesWorld(t);
  const pageId = await create();
  const refused = await upload("owner", pageId, { body: sizedPng(1601, 10), type: "image/png" });
  assert.equal(refused.status, 413, JSON.stringify(refused.body));
  assert.equal(refused.body.code, "card_image_too_large");
  // The refusal spent nothing: the next upload is admitted.
  assert.equal((await upload("owner", pageId)).status, 201);
  assert.ok(recordOf(assets, pageId).themes.light);
});

test("reading a card image boots no Page document", async (t) => {
  const { w, hashOf, create, send, upload } = await imagesWorld(t);
  const pageId = await create();
  const hash = await hashOf(pageId);
  await upload("owner", pageId, { theme: "light" });
  await upload("owner", pageId, { theme: "dark" });
  await setRole(w, pageId, w.member, "viewer");
  await discover(w, w.member, pageId);
  // Count what reaches this Page's host from here on.
  const boots = t.mock.method(Page.prototype, "documentReady");
  const reached = [];
  const getByName = w.env.PAGES.getByName;
  w.env.PAGES.getByName = (id) => {
    const target = getByName(id);
    return {
      fetch: (request, init) => {
        if (id === pageId) reached.push(new URL(request.url).pathname);
        return target.fetch(request, init);
      },
    };
  };
  const ofThisPage = () => boots.mock.calls.filter((call) => call.this?.ctx?.id?.name === pageId);
  const path = `/api/pages/${pageId}/card-image/${hash}-light.webp`;
  for (let i = 0; i < 3; i++) assert.equal((await send("owner", "GET", path)).status, 200);
  assert.equal((await send("owner", "GET", `/api/pages/${pageId}/card-image`)).status, 200);
  assert.deepEqual(reached, [], "the owner's reads never reach the Page host");
  assert.equal(ofThisPage().length, 0);
  // A member's read asks the host the shared-Page question only, the check
  // list_pages and page_cards already make. A cold host answers it from its
  // record without booting (page-startup-host.test.mjs); this fixture's host
  // is already booted, so it answers from the loaded document.
  assert.equal((await send("member", "GET", path)).status, 200);
  assert.deepEqual(reached, ["/internal/catalog"]);
  // And a revoked grant fails that check on the very next read.
  await setRole(w, pageId, w.member, null);
  assert.equal((await send("member", "GET", path)).status, 404);
  assert.deepEqual(reached, ["/internal/catalog", "/internal/catalog"]);
  assert.ok(
    !reached.includes("/internal/assets/authorize"),
    "no read goes through the host's full request path",
  );
});

test("a late upload for an older first screen never replaces a newer record", async () => {
  const assets = cardBucket();
  const pageId = "11111111-1111-4111-8111-111111111111";
  const H1 = "1".repeat(64);
  const H2 = "2".repeat(64);
  const store = (hash, theme, revision) =>
    storeCardImage(assets, {
      uploader: OWNER,
      pageId,
      hash,
      theme,
      bytes: bytes("webp"),
      revision,
    });
  // H1 was admitted (revision 1), then the Page moved on and H2 was
  // admitted twice (2, 3) and landed; H1's request reaches the bucket last.
  await store(H2, "light", 2);
  await store(H2, "dark", 3);
  await assert.rejects(store(H1, "light", 1), { status: 409, code: "card_image_stale" });
  const record = recordOf(assets, pageId);
  assert.equal(record.card_hash, H2);
  assert.equal(record.revision, 3);
  assert.ok(assets.objects.has(cardImageKey(pageId, H2, "light", "webp")));
  assert.ok(assets.objects.has(cardImageKey(pageId, H2, "dark", "webp")));
  assert.ok(assets.objects.has(cardImageKey(pageId, H1, "light", "webp")));
  // Same-hash uploads merge in any order and keep the higher revision.
  await store(H2, "light", 2);
  assert.equal(recordOf(assets, pageId).revision, 3);
  // A newer first screen still replaces it.
  await store(H1, "light", 4);
  assert.equal(recordOf(assets, pageId).card_hash, H1);
});

test("a stale upload keeps a shared image key reused by newer accepted uploads", async () => {
  const assets = cardBucket();
  const pageId = "11111111-1111-4111-8111-111111111111";
  const H1 = "1".repeat(64);
  const H2 = "2".repeat(64);
  const store = (hash, theme, revision, image) =>
    storeCardImage(assets, { uploader: OWNER, pageId, hash, theme, revision, bytes: image });
  await store(H2, "light", 2, bytes("webp"));
  await store(H2, "dark", 3, bytes("webp"));

  // Only the old upload's read waits; later reads see the live record.
  const reached = Promise.withResolvers();
  const release = Promise.withResolvers();
  const get = assets.get;
  assets.get = async (key) => {
    const snapshot = await get.call(assets, key);
    if (key === cardKey(pageId)) {
      assets.get = get;
      reached.resolve(snapshot);
      await release.promise;
    }
    return snapshot;
  };
  const older = assert.rejects(store(H1, "light", 1, bytes("png")), {
    status: 409,
    code: "card_image_stale",
  });
  const light = sizedPng(4, 2);
  const dark = bytes("webp");
  const lightKey = cardImageKey(pageId, H1, "light", "png");
  const darkKey = cardImageKey(pageId, H1, "dark", "webp");
  try {
    const snapshot = await reached.promise;
    assert.equal(snapshot.customMetadata.image_hash, H2);
    assert.equal(snapshot.customMetadata.image_revision, "3");
    assert.equal((await store(H1, "light", 4, light)).revision, 4);
    assert.equal((await store(H1, "dark", 5, dark)).revision, 5);
    assert.deepEqual(assets.objects.get(lightKey)?.bytes, light);
    assert.deepEqual(assets.objects.get(darkKey)?.bytes, dark);
  } finally {
    release.resolve();
  }
  await older;
  const record = recordOf(assets, pageId);
  assert.equal(record.revision, 5);
  assert.deepEqual(cardImageView(pageId, record), {
    card_hash: H1,
    light: `/api/pages/${pageId}/card-image/${H1}-light.png`,
    dark: `/api/pages/${pageId}/card-image/${H1}-dark.webp`,
  });
  assert.deepEqual(assets.objects.get(lightKey)?.bytes, light);
  assert.deepEqual(assets.objects.get(darkKey)?.bytes, dark);
});

test("two first screens racing to the record: the older one loses even if its put is retried", async () => {
  const assets = cardBucket();
  const pageId = "11111111-1111-4111-8111-111111111111";
  const H1 = "1".repeat(64);
  const H2 = "2".repeat(64);
  // H1 (revision 1) reads the record first, then waits while H2 (revision 2)
  // swaps it; H1's fenced put is refused, it reads again and sees H2.
  const reached = Promise.withResolvers();
  const release = Promise.withResolvers();
  let first = true;
  assets.beforePut = async (key) => {
    if (key === cardKey(pageId) && first) {
      first = false;
      reached.resolve();
      await release.promise;
    }
  };
  const older = storeCardImage(assets, {
    uploader: OWNER,
    pageId,
    hash: H1,
    theme: "dark",
    bytes: bytes("webp"),
    revision: 1,
  });
  await reached.promise;
  try {
    await storeCardImage(assets, {
      uploader: OWNER,
      pageId,
      hash: H2,
      theme: "light",
      bytes: bytes("webp"),
      revision: 2,
    });
  } finally {
    release.resolve();
  }
  await assert.rejects(older, { status: 409, code: "card_image_stale" });
  assert.equal(assets.refused, 1);
  assert.equal(recordOf(assets, pageId).card_hash, H2);
  assert.deepEqual([...assets.objects.keys()].filter((key) => key.includes("/card/")).sort(), [
    cardImageKey(pageId, H1, "dark", "webp"),
    cardImageKey(pageId, H2, "light", "webp"),
  ]);
  // H1 is not referenced; only the prefix listing can find its orphan.
  await deleteCardObjects(assets, pageId);
  assert.equal(assets.objects.size, 0);
});

test("each admitted upload gets the host's next revision, kept in its storage", async (t) => {
  const { w, assets, create, upload } = await imagesWorld(t);
  const pageId = await create();
  await upload("owner", pageId, { theme: "light" });
  await upload("owner", pageId, { theme: "dark" });
  assert.equal(await w.page(pageId).ctx.storage.get("host/card-image-revision"), 2);
  assert.equal(recordOf(assets, pageId).revision, 2);
});

test("a purge that lands between the host's check and the write deletes what the write stored", async (t) => {
  const { w, assets, create, upload } = await imagesWorld(t);
  const pageId = await create();
  // The upload passes the host's check while the Page is active.
  let purged = null;
  assets.beforePut = async (key) => {
    if (purged || !key.endsWith("-light.webp")) return;
    // The image is about to land: the owner trashes and purges the Page.
    const again = await w.call("owner", "delete_page", {
      page_id: pageId,
      nonce: w.key(),
    });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    const confirm = await w.call("owner", "purge_page", { page_id: pageId, action: "preview" });
    purged = await w.call("owner", "purge_page", {
      page_id: pageId,
      action: "confirm",
      preview_token: confirm.body.preview_token,
      nonce: w.key(),
    });
    while (w.jobs.length) await Promise.allSettled(w.jobs.splice(0));
  };
  const answer = await upload("owner", pageId, { theme: "light" });
  assert.equal(purged?.status, 200, JSON.stringify(purged?.body));
  assert.notEqual(answer.status, 201, JSON.stringify(answer.body));
  assert.deepEqual(
    [...assets.objects.keys()].filter((key) => key.startsWith(`pages/${pageId}/`)),
    [],
    "the cleanup after the write removed the image and the card object it made",
  );
});

test("card image reads authorize through page_cards outside the Catalog queue: allowed, denied, unavailable", async (t) => {
  const { w, tokens, hashOf, create, upload } = await imagesWorld(t);
  const pageId = await create();
  const hash = await hashOf(pageId);
  await upload("owner", pageId, { theme: "light", kind: "webp" });
  await upload("owner", pageId, { theme: "dark", kind: "webp" });
  await setRole(w, pageId, w.member, "viewer");
  // Not `send`: it settles held jobs, and the held queues below never settle.
  const send = (who, method, path) =>
    worker.fetch(
      new Request(`https://pages.invalid${path}`, {
        method,
        headers: { authorization: `Bearer ${tokens[who]}` },
      }),
      w.env,
    );
  await discover(w, w.member, pageId);
  const path = `/api/pages/${pageId}/card-image/${hash}-light.webp`;
  // Every account's queue is held: none of these reads may wait on it.
  const releases = [w.owner, w.member, "user:anaconda-fixture:stranger-user"].map((principal) => {
    let release;
    const held = new Promise((resolve) => (release = resolve));
    w.catalog(principal).queue(() => held);
    return release;
  });
  t.after(() => releases.forEach((release) => release()));
  const read = async (who) => {
    let timer;
    const response = await Promise.race([
      send(who, "GET", path),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(`${who}'s image read waited on a queue`)), 2000);
      }),
    ]).finally(() => clearTimeout(timer));
    await response.body?.cancel();
    return response.status;
  };
  assert.equal(await read("owner"), 200, "allowed");
  assert.equal(await read("member"), 200, "allowed through the shared check");
  assert.ok([403, 404].includes(await read("stranger")), "denied");
  // The Page host doesn't answer the member's shared check: unavailable is
  // never allowed.
  w.faults.set(pageId, "before");
  assert.equal(await read("member"), 404, "unavailable");
  assert.equal(await read("member"), 200, "the next check answers");
});

/** Store a card and its images as builds before the record moved into
 * card.json did: a legacy card object and a `card/latest` pointer. */
async function seedLegacy(assets, pageId, card, { revision = 1 } = {}) {
  const hash = card.card_hash;
  await assets.seed(cardKey(pageId), card, { legacy: true });
  for (const [theme, kind] of [
    ["light", "webp"],
    ["dark", "png"],
  ])
    await assets.put(cardImageKey(pageId, hash, theme, kind), bytes(kind), {
      httpMetadata: { contentType: TYPES[kind] },
      customMetadata: { page_id: pageId, card_hash: hash, theme },
    });
  await assets.put(cardImagePointerKey(pageId), "", {
    customMetadata: { card_hash: hash, revision: String(revision), light: "webp", dark: "png" },
  });
}

test("a card is one R2 read; a legacy card adds its pointer's and keeps its picture", async (t) => {
  const { w, assets, hashOf, create, send } = await imagesWorld(t);
  const pageId = await create();
  const hash = await hashOf(pageId);
  await seedLegacy(assets, pageId, assets.card(cardKey(pageId)), { revision: 2 });
  const url = (theme, ext) => `/api/pages/${pageId}/card-image/${hash}-${theme}.${ext}`;
  const cards = async () => {
    assets.reads.length = 0;
    assets.heads.length = 0;
    const answer = await w.call("owner", "page_cards", { page_ids: [pageId] });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return { image: answer.body.cards[pageId].image, get: assets.reads, head: assets.heads };
  };
  // The legacy shape: the card object, then the pointer it falls back to.
  assert.deepEqual(await cards(), {
    image: { card_hash: hash, light: url("light", "webp"), dark: url("dark", "png") },
    get: [cardKey(pageId)],
    head: [cardImagePointerKey(pageId)],
  });
  const stored = await send("owner", "GET", `/api/pages/${pageId}/card-image`);
  assert.deepEqual(
    await stored.json(),
    { card_hash: hash, owner_drew: true },
    "the owner's tab sees the picture",
  );
  assert.equal((await send("owner", "GET", url("light", "webp"))).status, 200);

  // An upload starts from the pointer's record and writes it into card.json:
  // the other theme and the higher revision carry over, the card body stays.
  const light = await storeCardImage(assets, {
    uploader: OWNER,
    pageId,
    hash,
    theme: "light",
    bytes: bytes("png"),
    contentType: "image/png",
    revision: 1,
  });
  assert.deepEqual(light.themes, { light: "png", dark: "png" });
  assert.equal(light.revision, 2);
  assert.equal(assets.card(cardKey(pageId)).card_hash, hash);
  assert.equal(assets.objects.has(cardImageKey(pageId, hash, "light", "webp")), false);
  assert.deepEqual(await cards(), {
    image: { card_hash: hash, light: url("light", "png"), dark: url("dark", "png") },
    get: [cardKey(pageId)],
    head: [],
  });
});

test("an upload's record for another card_hash never shows on the card", async (t) => {
  const { w, assets, hashOf, create } = await imagesWorld(t);
  const pageId = await create();
  const hash = await hashOf(pageId);
  const other = "e".repeat(64);
  for (const theme of ["light", "dark"])
    await storeCardImage(assets, {
      uploader: OWNER,
      pageId,
      hash: other,
      theme,
      bytes: bytes("webp"),
      revision: 9,
    });
  assert.equal(recordOf(assets, pageId).card_hash, other);
  const answer = await w.call("owner", "page_cards", { page_ids: [pageId] });
  assert.equal(answer.body.cards[pageId].card_hash, hash);
  assert.equal(answer.body.cards[pageId].image, undefined);
});

test("an upload before any card object leaves one that reads as no card", async (t) => {
  const { w, assets, hashOf, create } = await imagesWorld(t);
  const pageId = await create();
  await assets.delete(cardKey(pageId));
  const hash = await hashOf(pageId);
  await storeCardImage(assets, {
    uploader: OWNER,
    pageId,
    hash,
    theme: "light",
    bytes: bytes("webp"),
    revision: 1,
  });
  assert.equal(assets.objects.get(cardKey(pageId)).text, "null");
  assert.equal(recordOf(assets, pageId).card_hash, hash);
  const answer = await w.call("owner", "page_cards", { page_ids: [pageId] });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.cards[pageId], null);
});

test("a shared listing streams just its chosen theme after the authorized rows and stops on revocation", async (t) => {
  const { w, assets, tokens, create, upload, hashOf } = await imagesWorld(t);
  const pageId = await create();
  const hash = await hashOf(pageId);
  await upload("owner", pageId);
  await upload("owner", pageId, { theme: "dark", kind: "png" });
  await setRole(w, pageId, w.member, "viewer");
  await discover(w, w.member, pageId);
  const list = (who, theme) =>
    worker.fetch(
      new Request("https://pages.invalid/api/tools", {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokens[who]}`,
          "content-type": "application/json",
          ...(theme && { "X-Pages-Card-Theme": theme }),
        },
        body: JSON.stringify({ operation: "list_pages", arguments: { include_cards: true } }),
      }),
      w.env,
    );
  for (const [who, theme] of [
    ["owner", "dark"],
    ["member", null],
    ["member", "invalid"],
  ]) {
    const response = await list(who, theme);
    assert.match(response.headers.get("content-type"), /application\/json/);
    assert.equal((await response.json()).cards[pageId].image.card_hash, hash);
  }
  const dark = cardImageKey(pageId, hash, "dark", "png");
  assets.reads.length = 0;
  const gate = Promise.withResolvers();
  assets.beforeGet = (key) => (key === dark ? gate.promise : undefined);
  const response = await list("member", "dark");
  assert.equal(response.headers.get("content-type"), "application/vnd.nteract.page-cards.v1");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const reader = response.body.getReader();
  const header = (await reader.read()).value;
  assert.equal(header[4], 0);
  const [listing, theme, ids] = JSON.parse(zlib.gunzipSync(header.subarray(5)));
  assert.equal(listing.pages[0].title, "Plan");
  assert.equal(listing.pages[0].shared, true);
  assert.equal(theme, "dark");
  assert.deepEqual(ids, [pageId]);
  gate.resolve();
  const image = (await reader.read()).value;
  assert.equal(image[4], 1);
  assert.deepEqual(image.slice(5), bytes("png"));
  assert.equal((await reader.read()).done, true);
  assert.deepEqual(
    assets.reads.filter((key) => key.endsWith(".png") || key.endsWith(".webp")),
    [dark],
  );

  // A missing or misbound raster is never exposed. Its URL remains available
  // for the normal authenticated GET.
  const stored = assets.objects.get(dark);
  stored.customMetadata.page_id = crypto.randomUUID();
  async function assertFallback() {
    const data = new Uint8Array(await (await list("member", "dark")).arrayBuffer());
    const start = 5 + new DataView(data.buffer).getUint32(0);
    assert.deepEqual([...data.subarray(start)], [0, 0, 0, 0, 1]);
  }
  await assertFallback();
  stored.customMetadata.page_id = pageId;
  stored.size = 100 * 1024;
  await assertFallback();
  await setRole(w, pageId, w.member, null);
  assets.reads.length = 0;
  const revoked = await list("member", "dark");
  assert.deepEqual((await revoked.json()).pages, []);
  assert.ok(!assets.reads.includes(dark));
});

test("a cancelled listing releases active and late R2 bodies and skips owned or later rows", async () => {
  const { streamSharedCards } = await import("./shared-card-stream.ts");
  const { cardImageUrl } = await import("./card-images.ts");
  const rows = Array.from({ length: 6 }, (_, i) => ({
    page_id: crypto.randomUUID(),
    shared: i % 2 === 1,
  }));
  const hash = "f".repeat(64);
  const cards = Object.fromEntries(
    rows.map(({ page_id: id }) => [
      id,
      {
        card_hash: hash,
        image: { dark: cardImageUrl(id, hash, "dark", "webp") },
      },
    ]),
  );
  const pending = Promise.withResolvers();
  const reading = Promise.withResolvers();
  const released = [];
  const reads = [];
  const bucket = {
    async get(key) {
      const id = rows.find(
        (row) => key === cardImageKey(row.page_id, hash, "dark", "webp"),
      ).page_id;
      reads.push(id);
      if (id === rows[3].page_id) await pending.promise;
      return {
        size: 10,
        httpMetadata: { contentType: "image/webp" },
        customMetadata: { page_id: id, card_hash: hash, theme: "dark" },
        body: new ReadableStream(
          {
            pull() {
              reading.resolve();
            },
            cancel() {
              released.push(id);
            },
          },
          { highWaterMark: 0 },
        ),
      };
    },
  };
  const response = await streamSharedCards(bucket, rows, { cards }, "dark", new Headers());
  const reader = response.body.getReader();
  assert.equal((await reader.read()).value[4], 0);
  await reading.promise;
  await reader.cancel();
  assert.deepEqual(released, [rows[1].page_id]);
  pending.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(reads, [rows[1].page_id, rows[3].page_id]);
  assert.deepEqual(released, reads);
});
