import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { formatComponentParam } from "../model/component-nodes.ts";
import { validComponent } from "../model/component-catalog.ts";
import { drawMentionParam } from "./wordgard-mentions.ts";

const param = (attrs) => {
  const component = validComponent(attrs);
  assert.ok(component, JSON.stringify(attrs));
  return formatComponentParam(component);
};

test("a raw-synced invalid mention renders an unavailable placeholder, never the stored text", () => {
  const jsdom = new JSDOM("<!doctype html><body></body>");
  const saved = globalThis.document;
  globalThis.document = jsdom.window.document;
  try {
    for (const attrs of [
      { name: "Agent", owner: "user:kilo:ada", slug: "Bad_Slug!" },
      { name: "Agent", owner: "not-a-principal", slug: "laptop" },
      { name: "User", id: "ada" },
    ]) {
      const dom = drawMentionParam(param(attrs), null);
      assert.equal(dom.textContent, "–", JSON.stringify(attrs));
      assert.equal(dom.dataset.state, "unavailable");
      assert.equal(dom.getAttribute("role"), "img");
      assert.ok(dom.getAttribute("aria-label"));
      assert.equal(dom.querySelector(".pages-mention-label"), null);
      assert.equal(dom.textContent.includes("Bad_Slug"), false);
    }
    // A valid mention still draws its chit.
    const ok = drawMentionParam(
      param({ name: "Agent", owner: "user:kilo:ada", slug: "laptop" }),
      null,
    );
    assert.equal(ok.dataset.state, "drawn");
    assert.equal(ok.querySelector(".pages-mention-label").textContent, "@laptop");
  } finally {
    globalThis.document = saved;
    jsdom.window.close();
  }
});
