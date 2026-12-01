import assert from "node:assert/strict";
import { test } from "node:test";
import { sqliteD1 } from "../test/sqlite-d1.mjs";
import { authsuProfilePictures, recordAuthsuProfilePicture } from "./authsu-profile-pictures.mjs";

test("profile pictures resolve only requested principals of the configured issuer and namespace", async (t) => {
  const db = sqliteD1(t).open();
  const issuer = "https://auth.example.test";
  const env = {
    DB: db,
    PAGES_AUTHSU_URL: issuer,
    PAGES_AUTHSU_PRINCIPAL_NAMESPACE: "user:fixture",
  };
  const add = (subject) =>
    recordAuthsuProfilePicture(
      db,
      issuer,
      "user:fixture:" + subject,
      issuer + "/" + subject,
      10,
      100,
    );
  await add("first");
  await add("last");
  await add("other");
  const subjects = Array.from({ length: 100 }, (_, i) => "user:fixture:" + i);
  const requested = [
    "user:fixture:first",
    ...subjects,
    "user:fixture:last",
    "user:fixture:first",
    "user:another:first",
  ];
  const calls = db.calls;
  assert.deepEqual(
    await authsuProfilePictures(env, requested),
    new Map([
      ["user:fixture:first", issuer + "/first"],
      ["user:fixture:last", issuer + "/last"],
    ]),
  );
  assert.equal(db.calls - calls, 2);
  assert.equal(
    (
      await authsuProfilePictures(
        { ...env, PAGES_AUTHSU_URL: "https://other.example.test" },
        requested,
      )
    ).size,
    0,
  );
  const afterRead = db.calls;
  assert.equal((await authsuProfilePictures({ DB: db }, requested)).size, 0);
  assert.equal((await authsuProfilePictures(env, ["user:kilo:unrelated"])).size, 0);
  assert.equal(db.calls, afterRead);
});

test("a verified removal fences delayed older tokens, and a cross-origin claim cannot be rendered", async (t) => {
  const db = sqliteD1(t).open();
  const issuer = "https://auth.example.test";
  const env = { DB: db, PAGES_AUTHSU_URL: issuer };
  const person = "user:authsu:person";
  const observe = (url, iat, sentAt) =>
    recordAuthsuProfilePicture(db, issuer, person, url, iat, sentAt);
  const picture = async () => (await authsuProfilePictures(env, [person])).get(person);
  await observe(issuer + "/one", 9, 50);
  await observe(undefined, 10, 100);
  await observe(issuer + "/one", 9, 110);
  await observe(issuer + "/one", 10, 99);
  await observe(issuer + "/one", 10, 100);
  assert.equal(await picture(), undefined);
  await observe(issuer + "/one", 10, 120);
  assert.equal(await picture(), undefined);
  await observe(issuer + "/two", 11, 150);
  assert.equal(await picture(), issuer + "/two");
  await observe("https://elsewhere.test/image", 11, 140);
  assert.equal(await picture(), undefined);
});
