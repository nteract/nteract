import assert from "node:assert/strict";
import test from "node:test";
import { accountLinks } from "./account-links.ts";

test("only two distinct HTTPS destinations with readable labels reach the menu", () => {
  const link = { label: "Settings", href: "https://example.org/" };
  const profile = { label: "Profile", href: "https://example.org/me" };
  assert.deepEqual(accountLinks(null), []);
  assert.deepEqual(
    accountLinks([
      null,
      {},
      { ...link, label: "  " },
      { ...link, label: "x".repeat(41) },
      { ...link, label: "spoof\u202e" },
      ...["javascript:alert(1)", "/login", "http://example.org", "https://a:b@example.org"].map(
        (href) => ({ ...link, href }),
      ),
      { label: " Settings ", href: "https://EXAMPLE.org" },
      { ...link, label: "Duplicate" },
      profile,
      { ...link, href: "https://other.example" },
    ]),
    [link, profile],
  );
});
