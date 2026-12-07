// The frame rasterizer's settle step, in jsdom. Drawing itself needs a real
// browser (modern-screenshot draws through an SVG image onto a canvas).
import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import rasterize, { settle } from "./frame-rasterizer.ts";

const frame = (t) => {
  const dom = new JSDOM("<!doctype html><body><main></main></body>");
  t.after(() => dom.window.close());
  return dom.window.document;
};
const elapsed = async (work) => {
  const start = performance.now();
  await work;
  return performance.now() - start;
};

test("a view that does not change settles after the quiet time", async (t) => {
  const doc = frame(t);
  const ms = await elapsed(settle(doc.body, { quietMs: 40, capMs: 2_000 }));
  assert.ok(ms >= 35 && ms < 1_000, `${ms}`);
});

test("each change restarts the quiet time", async (t) => {
  const doc = frame(t);
  const main = doc.querySelector("main");
  let changes = 0;
  const changing = setInterval(() => {
    if (++changes <= 5) main.append(doc.createElement("p"));
  }, 20);
  t.after(() => clearInterval(changing));
  const ms = await elapsed(settle(doc.body, { quietMs: 60, capMs: 2_000 }));
  assert.equal(changes >= 5, true);
  // Five changes 20 ms apart, then 60 ms of quiet.
  assert.ok(ms >= 140 && ms < 1_000, `${ms}`);
});

test("a view that keeps changing settles at the cap", async (t) => {
  const doc = frame(t);
  const main = doc.querySelector("main");
  const changing = setInterval(() => main.setAttribute("data-tick", String(Date.now())), 10);
  t.after(() => clearInterval(changing));
  const ms = await elapsed(settle(doc.body, { quietMs: 50, capMs: 200 }));
  assert.ok(ms >= 190 && ms < 1_000, `${ms}`);
});

test("fonts that never load hold the view no longer than the cap", async (t) => {
  const doc = frame(t);
  Object.defineProperty(doc, "fonts", { value: { ready: new Promise(() => {}) } });
  const ms = await elapsed(settle(doc.body, { quietMs: 20, capMs: 150 }));
  assert.ok(ms >= 140 && ms < 1_000, `${ms}`);
});

test("a root with no size draws nothing and the rasterizer does not throw", async (t) => {
  const doc = frame(t);
  assert.equal(await rasterize(doc.body, { scale: 2 }), null);
});
