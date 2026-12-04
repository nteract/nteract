import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { ListSkeleton } from "./ListSkeleton.tsx";

const render = (props) =>
  JSDOM.fragment(renderToStaticMarkup(createElement(ListSkeleton, props))).firstElementChild;

test("ListSkeleton renders accessible status text and shimmer placeholders across variants", () => {
  for (const [variant, count] of [
    ["list", 4],
    ["grid", 6],
    ["inbox", 3],
  ]) {
    const el = render({ variant, count, className: "library-state" });
    assert.equal(el.getAttribute("role"), "status");
    assert.equal(el.textContent, "Loading…");
    assert.ok(el.classList.contains("library-state"));
    const skeletons = [...el.querySelectorAll('[data-slot="skeleton"]')];
    assert.ok(skeletons.length >= count, `${variant} renders shimmer bars`);
    for (const sk of skeletons) {
      assert.equal(sk.getAttribute("aria-hidden"), "true");
      assert.ok(sk.classList.contains("nb-skeleton"));
      assert.ok(sk.classList.contains("animate-skeleton-shimmer"));
    }
  }
});
