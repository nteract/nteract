import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { Notice } from "@/components/ui/notice";

const render = (props) =>
  JSDOM.fragment(renderToStaticMarkup(createElement(Notice, props, "Message body")))
    .firstElementChild;

test("Notice defaults role and Design Law attributes per tone and variant", () => {
  for (const [tone, expectedRole] of [
    ["neutral", "status"],
    ["info", "status"],
    ["success", "status"],
    ["warning", "alert"],
    ["error", "alert"],
  ]) {
    const el = render({ tone });
    assert.equal(el.getAttribute("data-slot"), "notice");
    assert.equal(el.getAttribute("data-tone"), tone);
    assert.equal(el.getAttribute("data-variant"), "card");
    assert.equal(el.getAttribute("role"), expectedRole);
    assert.ok(el.querySelector("svg"), `${tone} renders a default severity icon`);
  }

  const strip = render({ tone: "info", variant: "strip", role: "alert", icon: null });
  assert.equal(strip.getAttribute("data-variant"), "strip");
  assert.equal(strip.getAttribute("role"), "alert");
  assert.equal(strip.querySelector("svg"), null, "icon={null} suppresses the icon");
});

test("build-update.css uses shared Notice severity tokens with no hardcoded palette hexes", async () => {
  const css = (await readFile(new URL("./build-update.css", import.meta.url), "utf8")).replace(
    /\/\*[\s\S]*?\*\//g,
    "",
  );
  assert.doesNotMatch(
    css,
    /#[0-9a-f]{3,8}\b/i,
    "build-update.css must rely on @/components/ui/notice tokens instead of hardcoded hexes",
  );
});
