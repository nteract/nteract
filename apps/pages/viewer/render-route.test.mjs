import assert from "node:assert/strict";
import { test } from "node:test";
import { takeRenderRoute } from "./render-route.ts";

const PAGE = "11111111-1111-4111-8111-111111111111";
function at(href) {
  const url = new URL(href, "https://pages.example");
  const replaced = [];
  const history = { state: { kept: true }, replaceState: (...args) => replaced.push(args) };
  return { location: url, history, replaced };
}

test("a render path yields its Page and token and drops the fragment, keeping path and query", () => {
  const { location, history, replaced } = at(`/render/${PAGE}?view=v1&theme=dark#t=pr1.abc`);
  assert.deepEqual(takeRenderRoute(location, history), { pageId: PAGE, token: "pr1.abc" });
  assert.deepEqual(replaced, [[{ kept: true }, "", `/render/${PAGE}?view=v1&theme=dark`]]);
  const slash = at(`/render/${PAGE}/`);
  assert.deepEqual(takeRenderRoute(slash.location, slash.history), { pageId: PAGE, token: null });
  assert.deepEqual(slash.replaced, [], "no fragment, no rewrite");
  const other = at(`/render/${PAGE}#heading`);
  assert.deepEqual(takeRenderRoute(other.location, other.history), { pageId: PAGE, token: null });
  assert.equal(other.replaced.length, 1, "any fragment leaves the address");
});

test("other paths are not render routes and keep their address", () => {
  for (const path of [
    `/p/${PAGE}#t=x`,
    `/render/${PAGE}/connect`,
    `/render/${PAGE}/assets/abc`,
    "/render/",
    "/render",
    "/",
  ]) {
    const { location, history, replaced } = at(path);
    assert.equal(takeRenderRoute(location, history), null, path);
    assert.deepEqual(replaced, [], path);
  }
});
