import assert from "node:assert/strict";
import { test } from "node:test";
import { exchangeKiloCode, exchangeKiloToken } from "./kilo-exchange.ts";

const secret = "s".repeat(32);
const audience = "https://pages.invalid";
const answer = (user) => async () => Response.json({ user, organizations: [] });

const exchangeCode = (user) =>
  exchangeKiloCode(answer(user), {
    appUrl: "https://kilo.invalid",
    secret,
    code: "code",
    audience,
    state: "state",
  });

const exchangeToken = (user) =>
  exchangeKiloToken(answer(user), {
    appUrl: "https://kilo.invalid",
    secret,
    token: "t.t.t",
    audience,
  });

test("Kilo exchange accepts optional HTTPS user.image_url, preserves explicit null, and omits when absent", async () => {
  for (const exchange of [exchangeCode, exchangeToken]) {
    assert.deepEqual(
      await exchange({
        id: "person:1",
        name: "Ada Lovelace",
        image_url: "https://lh3.googleusercontent.com/a/ada",
      }),
      {
        id: "person:1",
        name: "Ada Lovelace",
        imageUrl: "https://lh3.googleusercontent.com/a/ada",
        organizations: [],
        directoryCapabilities: [],
      },
    );

    assert.deepEqual(await exchange({ id: "person:1", name: "Ada Lovelace", image_url: null }), {
      id: "person:1",
      name: "Ada Lovelace",
      imageUrl: null,
      organizations: [],
      directoryCapabilities: [],
    });

    const withoutField = await exchange({ id: "person:1", name: "Ada Lovelace" });
    assert.equal("imageUrl" in withoutField, false);
    assert.deepEqual(withoutField, {
      id: "person:1",
      name: "Ada Lovelace",
      organizations: [],
      directoryCapabilities: [],
    });
  }
});

test("Kilo exchange rejects non-HTTPS, credentialed, malformed, or overlong user.image_url without failing sign-in", async () => {
  const invalidUrls = [
    "",
    "not-a-url",
    "http://avatars.example/ada.png",
    "javascript:alert(1)",
    "data:image/png;base64,AAAA",
    "https://user:pass@avatars.example/ada.png",
    "https://user@avatars.example/ada.png",
    `https://avatars.example/${"a".repeat(2040)}`,
    12345,
    { href: "https://avatars.example/ada.png" },
  ];
  for (const exchange of [exchangeCode, exchangeToken]) {
    for (const image_url of invalidUrls) {
      const account = await exchange({ id: "person:1", name: "Ada Lovelace", image_url });
      assert.equal("imageUrl" in account, false, String(image_url));
      assert.equal(account.id, "person:1");
    }
  }
});

test("Kilo exchange reads optional page_limit (including 0) and ignores invalid values", async () => {
  const exchangeWith = (body) => [
    exchangeKiloCode(async () => Response.json(body), {
      appUrl: "https://kilo.invalid",
      secret,
      code: "code",
      audience,
      state: "state",
    }),
    exchangeKiloToken(async () => Response.json(body), {
      appUrl: "https://kilo.invalid",
      secret,
      token: "t.t.t",
      audience,
    }),
  ];

  for (const limit of [0, 250, 10_000]) {
    for (const pending of exchangeWith({
      user: { id: "person:1", name: "Ada" },
      organizations: [],
      page_limit: limit,
    })) {
      const account = await pending;
      assert.equal(account.pageLimit, limit);
    }
  }

  for (const invalid of [-1, 10_001, 1.5, "500", null, true, {}]) {
    for (const pending of exchangeWith({
      user: { id: "person:1", name: "Ada" },
      organizations: [],
      page_limit: invalid,
    })) {
      const account = await pending;
      assert.equal("pageLimit" in account, false, String(invalid));
      assert.equal(account.id, "person:1");
    }
  }
});
