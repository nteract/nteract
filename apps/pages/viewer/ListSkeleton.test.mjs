import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { ListSkeleton } from "./ListSkeleton.tsx";

const render = (props) =>
  JSDOM.fragment(renderToStaticMarkup(createElement(ListSkeleton, props))).firstElementChild;

test("ListSkeleton renders accessible full-width shimmer placeholders matching stylesheet classes", async () => {
  const css = await readFile(new URL("./style.css", import.meta.url), "utf8");
  assert.match(css, /\.index-grid\s*\{/, "grid skeleton targets real .index-grid rule");

  for (const [variant, count] of [
    ["list", 4],
    ["grid", 6],
    ["inbox", 3],
  ]) {
    const el = render({ variant, count, className: "index-status library-state" });
    assert.equal(el.getAttribute("role"), "status");
    assert.equal(el.textContent, "Loading…");
    assert.ok(el.classList.contains("library-state"));
    const inner = el.children[1];
    assert.ok(
      inner?.classList.contains("w-full"),
      `${variant} container spans full width inside flex wrappers`,
    );
    if (variant === "grid") {
      assert.ok(inner.classList.contains("index-grid"), "grid variant uses .index-grid");
    }
    const skeletons = [...el.querySelectorAll('[data-slot="skeleton"]')];
    assert.ok(skeletons.length >= count, `${variant} renders shimmer bars`);
    for (const sk of skeletons) {
      assert.equal(sk.getAttribute("aria-hidden"), "true");
      assert.ok(sk.classList.contains("nb-skeleton"));
      assert.ok(sk.classList.contains("animate-skeleton-shimmer"));
    }
  }

  const zero = render({ variant: "list", count: 0 });
  assert.equal(zero.querySelectorAll('[data-slot="skeleton"]').length, 0);
  const infinite = render({ variant: "list", count: Number.POSITIVE_INFINITY });
  assert.equal(infinite.querySelectorAll('[data-slot="skeleton"]').length, 0);
});
