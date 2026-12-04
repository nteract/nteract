import assert from "node:assert/strict";
import { test } from "node:test";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import {
  PROFILE_PICTURE_TTL_MS,
  deleteExpiredProfilePictures,
  enrichAccessProfilePictures,
  lookupProfilePictures,
  recordProfilePicture,
  validProfilePictureUrl,
} from "./profile-pictures.ts";

test("validProfilePictureUrl accepts bounded credential-free HTTPS URLs and rejects everything else", () => {
  assert.equal(
    validProfilePictureUrl("https://lh3.googleusercontent.com/a/avatar-1"),
    "https://lh3.googleusercontent.com/a/avatar-1",
  );
  assert.equal(
    validProfilePictureUrl("https://avatars.example/a?s=64"),
    "https://avatars.example/a?s=64",
  );
  for (const invalid of [
    undefined,
    null,
    "",
    42,
    {},
    "not a url",
    "http://avatars.example/a.png",
    "javascript:alert(1)",
    "data:image/png;base64,AAAA",
    "blob:https://avatars.example/one",
    "https://user:pass@avatars.example/a.png",
    "https://user@avatars.example/a.png",
    `https://avatars.example/${"a".repeat(2040)}`,
  ]) {
    assert.equal(validProfilePictureUrl(invalid), null, String(invalid));
  }
});

test("recordProfilePicture upserts, updates, clears on explicit null, and ignores invalid or missing inputs", async (t) => {
  const db = sqliteD1(t).open();

  // Missing DB or empty principal is a clean no-op.
  await recordProfilePicture(undefined, "user:kilo:ada", "https://avatars.example/ada.png");
  await recordProfilePicture(db, "", "https://avatars.example/ada.png");
  assert.deepEqual([...(await lookupProfilePictures(undefined, ["user:kilo:ada"]))], []);
  assert.deepEqual([...(await lookupProfilePictures(db, []))], []);

  // Upsert inserts and updates image_url + updated_at.
  await recordProfilePicture(db, "user:kilo:ada", "https://avatars.example/ada-1.png", 1_000);
  let found = await lookupProfilePictures(db, ["user:kilo:ada", "user:kilo:missing"], 5_000);
  assert.deepEqual([...found], [["user:kilo:ada", "https://avatars.example/ada-1.png"]]);

  await recordProfilePicture(db, "user:kilo:ada", "https://avatars.example/ada-2.png", 2_000);
  found = await lookupProfilePictures(db, ["user:kilo:ada", "user:kilo:ada"], 5_000);
  assert.deepEqual([...found], [["user:kilo:ada", "https://avatars.example/ada-2.png"]]);
  const stored = db.sqlite
    .prepare("SELECT image_url, updated_at FROM pages_profile_pictures WHERE principal = ?")
    .get("user:kilo:ada");
  assert.deepEqual(
    { ...stored },
    { image_url: "https://avatars.example/ada-2.png", updated_at: 2_000 },
  );

  // Omitted (undefined) or invalid non-null URL does not erase an existing picture.
  await recordProfilePicture(db, "user:kilo:ada", undefined, 5_000);
  await recordProfilePicture(db, "user:kilo:ada", "http://insecure.example/ada.png", 5_000);
  found = await lookupProfilePictures(db, ["user:kilo:ada"], 5_000);
  assert.deepEqual([...found], [["user:kilo:ada", "https://avatars.example/ada-2.png"]]);

  // Explicit null clears the cached row.
  await recordProfilePicture(db, "user:kilo:ada", null, 5_000);
  found = await lookupProfilePictures(db, ["user:kilo:ada"], 5_000);
  assert.deepEqual([...found], []);
});

test("lookupProfilePictures chunks batches over 100, re-validates stored URLs, and swallows D1 failures", async (t) => {
  const db = sqliteD1(t).open();

  const principals = [];
  for (let i = 0; i < 125; i++) {
    const principal = `user:kilo:person-${i}`;
    principals.push(principal);
    await recordProfilePicture(db, principal, `https://avatars.example/${i}.png`, 100 + i);
  }
  // Inject a malformed row directly into SQLite to verify read-time validation.
  db.sqlite
    .prepare(
      "INSERT INTO pages_profile_pictures (principal, image_url, updated_at) VALUES (?, ?, ?)",
    )
    .run("user:kilo:bad", "http://evil.example/x.png", 200);

  const found = await lookupProfilePictures(db, [...principals, "user:kilo:bad"], 1_000);
  assert.equal(found.size, 125);
  assert.equal(found.get("user:kilo:person-0"), "https://avatars.example/0.png");
  assert.equal(found.get("user:kilo:person-124"), "https://avatars.example/124.png");
  assert.equal(found.has("user:kilo:bad"), false);

  // Broken D1 never fails writes or reads.
  const brokenDb = {
    prepare() {
      throw new Error("D1 unavailable");
    },
    batch() {
      throw new Error("D1 unavailable");
    },
  };
  await recordProfilePicture(brokenDb, "user:kilo:ada", "https://avatars.example/ada.png");
  assert.equal((await lookupProfilePictures(brokenDb, ["user:kilo:ada"])).size, 0);
});

test("enrichAccessProfilePictures attaches imageUrl to Page and Project access responses only when cached", async (t) => {
  const db = sqliteD1(t).open();

  await recordProfilePicture(db, "user:kilo:owner", "https://avatars.example/owner.png");
  await recordProfilePicture(db, "user:kilo:jesse", "https://avatars.example/jesse.png");

  // Page access response shape (owner object + members array).
  const pageRaw = Response.json({
    access: { canRead: true, canManageAccess: true, revision: 2 },
    owner: { principal: "user:kilo:owner", displayName: "Owner" },
    members: [
      { principal: "user:kilo:jesse", role: "editor", displayName: "Jesse Doe" },
      { principal: "user:kilo:nopicture", role: "viewer", displayName: "No Photo" },
    ],
  });
  const pageEnriched = await (await enrichAccessProfilePictures(db, pageRaw)).json();
  assert.equal(pageEnriched.owner.imageUrl, "https://avatars.example/owner.png");
  assert.equal(pageEnriched.members[0].imageUrl, "https://avatars.example/jesse.png");
  assert.equal("imageUrl" in pageEnriched.members[1], false);

  // Project access response shape (members record + ownerPrincipal).
  const projectRaw = Response.json({
    space_id: "prj_1",
    revision: 3,
    members: {
      "user:kilo:jesse": { role: "editor", displayName: "Jesse Doe" },
      "user:kilo:nopicture": { role: "viewer", displayName: "No Photo" },
    },
  });
  const projectEnriched = await (
    await enrichAccessProfilePictures(db, projectRaw, "user:kilo:owner")
  ).json();
  assert.deepEqual(projectEnriched.owner, {
    principal: "user:kilo:owner",
    imageUrl: "https://avatars.example/owner.png",
  });
  assert.equal(
    projectEnriched.members["user:kilo:jesse"].imageUrl,
    "https://avatars.example/jesse.png",
  );
  assert.equal("imageUrl" in projectEnriched.members["user:kilo:nopicture"], false);

  // Uncached principals leave the body unchanged without adding owner or imageUrl keys.
  const emptyProject = Response.json({
    space_id: "prj_2",
    revision: 0,
    members: { "user:kilo:nopicture": { role: "viewer" } },
  });
  const untouched = await (
    await enrichAccessProfilePictures(db, emptyProject, "user:kilo:other-owner")
  ).json();
  assert.equal("owner" in untouched, false);
  assert.equal("imageUrl" in untouched.members["user:kilo:nopicture"], false);

  // Non-OK response passes through untouched.
  const denied = new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 });
  assert.equal((await enrichAccessProfilePictures(db, denied, "user:kilo:owner")).status, 403);
});

test("cached profile pictures expire after PROFILE_PICTURE_TTL_MS and sweep deletes expired rows using the index", async (t) => {
  const db = sqliteD1(t).open();
  const now = 1_800_000_000_000;
  await recordProfilePicture(
    db,
    "user:kilo:expired",
    "https://avatars.example/old.png",
    now - PROFILE_PICTURE_TTL_MS,
  );
  await recordProfilePicture(
    db,
    "user:kilo:fresh",
    "https://avatars.example/new.png",
    now - PROFILE_PICTURE_TTL_MS + 1,
  );

  // Read-time TTL hides expired rows before the sweep runs.
  const found = await lookupProfilePictures(db, ["user:kilo:expired", "user:kilo:fresh"], now);
  assert.deepEqual([...found], [["user:kilo:fresh", "https://avatars.example/new.png"]]);

  // Sweep removes only expired rows and uses the updated_at index.
  const deleted = await deleteExpiredProfilePictures({ DB: db }, { now, limit: 10 });
  assert.equal(deleted, 1);
  const remaining = db.sqlite
    .prepare("SELECT principal FROM pages_profile_pictures")
    .all()
    .map((r) => r.principal);
  assert.deepEqual(remaining, ["user:kilo:fresh"]);

  const plan = db.sqlite
    .prepare(
      "EXPLAIN QUERY PLAN SELECT principal FROM pages_profile_pictures WHERE updated_at <= ? ORDER BY updated_at LIMIT 10",
    )
    .all(now - PROFILE_PICTURE_TTL_MS)
    .map((row) => row.detail)
    .join(" ");
  assert.match(plan, /pages_profile_pictures_updated_at/);
});
