import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { BRAND_MARK_DARK_HREF, BRAND_MARK_HREF } from "../shared/brand-mark.ts";
import { PRODUCT_NAME } from "../shared/product.ts";
import { brandTabTitle, readDeploymentBrand } from "./brand.ts";

test("readDeploymentBrand returns Pages defaults without a pages-brand meta tag", () => {
  const dom = new JSDOM("<!doctype html><html><head></head><body></body></html>");
  const brand = readDeploymentBrand(dom.window.document);
  assert.deepEqual(brand, {
    name: PRODUCT_NAME,
    mark: BRAND_MARK_HREF,
    markDark: BRAND_MARK_DARK_HREF,
  });
  assert.equal(brandTabTitle("Inbox", brand), "Inbox · Pages");
  assert.equal(brandTabTitle(null, brand), "Pages");
  dom.window.close();
});

test("readDeploymentBrand reads validated overrides and rejects arbitrary mark URLs", () => {
  const dom = new JSDOM(
    `<!doctype html><html><head><meta name="pages-brand" content='${JSON.stringify({
      name: "Quill",
      mark: "/brand-mark.svg?v=12345678",
      markDark: "/brand-mark-dark.svg?v=abcdef01",
    })}'></head><body></body></html>`,
  );
  const brand = readDeploymentBrand(dom.window.document);
  assert.deepEqual(brand, {
    name: "Quill",
    mark: "/brand-mark.svg?v=12345678",
    markDark: "/brand-mark-dark.svg?v=abcdef01",
  });
  assert.equal(brandTabTitle("Roadmap", brand), "Roadmap · Quill");
  assert.equal(brandTabTitle("", brand), "Quill");
  dom.window.close();

  const badDom = new JSDOM(
    `<!doctype html><html><head><meta name="pages-brand" content='${JSON.stringify({
      name: "Kilo",
      mark: "/brand-mark.svg/traversal",
      markDark: "javascript:alert(1)",
    })}'></head><body></body></html>`,
  );
  const safe = readDeploymentBrand(badDom.window.document);
  assert.equal(safe.name, "Kilo");
  assert.equal(safe.mark, BRAND_MARK_HREF, "rejects path-traversal mark href");
  assert.equal(safe.markDark, BRAND_MARK_DARK_HREF, "rejects non-same-origin dark mark href");
  assert.equal(readDeploymentBrand(badDom.window.document), safe, "memoizes per Document");
  badDom.window.close();
});
