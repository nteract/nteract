import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

/** Follow the same link that the browser shows after a consent decision. */
export async function consentReturn(response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.has("location"), false);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  const document = JSDOM.fragment(await response.text());
  assert.equal(document.querySelector("form"), null);
  const link = document.querySelector('main a[rel~="noreferrer"]');
  assert.ok(link);
  return new URL(link.getAttribute("href"));
}
