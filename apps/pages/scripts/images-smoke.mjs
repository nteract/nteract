// Local-only OIDC + real celld R2 + Wordgard image qualification.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { request } from "node:http";
import { expect } from "@playwright/test";
import { purgeTrashedFixture } from "./purge-fixture.mjs";
import {
  api,
  createStepLogger,
  launchSmokeBrowser,
  signIn as signInLocal,
  smokeEnv,
  tool,
} from "./smoke-harness.ts";

const { origin, output, keys } = await smokeEnv({ requireOrigin: true, requireKeys: true });
const browser = await launchSmokeBrowser({ isolateNetwork: true });
// POST that observes an early response. celld can answer 413 from the
// headers and close the socket before an oversized body is written, so fetch
// reports EPIPE instead of the status. Ask for 100-continue, stream the body in
// chunks only after the server allows it, and stop writing once any response
// arrives. A reset counts only after a status was received.
// A reader's browser keeps asset bytes it was allowed to load: the URL names
// their SHA-256. Refusals and upload results are never stored.
const SERVED_CACHE = "private, max-age=31536000, immutable";
const UNCACHED = "private, no-store";

function postObservingEarlyResponse(url, headers, body, chunk = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let status = null,
      offset = 0,
      started = false;
    const finish = (text = "") => {
      req.destroy();
      resolve({ status, text });
    };
    const req = request(url, {
      method: "POST",
      headers: { ...headers, "Content-Length": body.length, Expect: "100-continue" },
    });
    const write = () => {
      if (status !== null) return;
      if (offset >= body.length) return void req.end();
      const next = body.subarray(offset, offset + chunk);
      offset += next.length;
      // Yield between chunks so a response can be parsed before the next write.
      if (req.write(next)) setImmediate(write);
      else req.once("drain", write);
    };
    const start = () => {
      if (started) return;
      started = true;
      write();
    };
    req.on("continue", start);
    // Servers may ignore Expect; send the body after a short wait.
    const fallback = setTimeout(start, 1000);
    req.on("response", (response) => {
      clearTimeout(fallback);
      status = response.statusCode;
      const parts = [];
      response.on("data", (part) => parts.push(part));
      response.on("end", () => finish(Buffer.concat(parts).toString()));
      response.on("error", () => finish());
    });
    req.on("error", (error) => {
      clearTimeout(fallback);
      if (status !== null) finish();
      else reject(error);
    });
    req.flushHeaders();
  });
}
const report = { completed: [], errors: [] };
const people = new Map();
const created = [];
let owner, editor, viewer, pageId, assetUrl;
const complete = createStepLogger("Images E2E", report);
const retry = () => ({
  nonce: crypto.randomUUID(),
});
async function access(action) {
  const current = await api(owner, `/api/access?page=${pageId}`);
  assert.equal(current.status, 200, JSON.stringify(current.body));
  const result = await api(owner, `/api/access?page=${pageId}`, {
    ...action,
    expected_revision: current.body.access.revision,
    nonce: crypto.randomUUID(),
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  return result;
}
async function signIn(email, { hasTouch = false } = {}) {
  const page = await signInLocal(browser, origin, email, {
    contextOptions: { hasTouch },
    timeout: 30000,
    onError: (error) => report.errors.push(error.message),
    onPage: (p) => people.set(email, p),
  });
  return page;
}
async function createPage(title) {
  const catalog = (await tool(owner, "list_pages")).body;
  const response = await tool(owner, "create_page", {
    title,
    markdown:
      "A shared image belongs beside the words it explains.\n\nImages stay private with this Page.",
    ...retry(catalog),
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  created.push(response.body.page_id);
  return response.body.page_id;
}
const content = (page) => page.locator("wg-content").first();
const images = (page) => content(page).locator("img");
async function atEnd(page) {
  await content(page).click();
  await page.keyboard.press("ControlOrMeta+End");
}
async function expectImages(page, count) {
  await expect(images(page)).toHaveCount(count, { timeout: 15000 });
  await expect
    .poll(() =>
      images(page).evaluateAll((items) =>
        items.every((img) => img.complete && img.naturalWidth > 0),
      ),
    )
    .toBe(true);
}
async function imageEvent(page, kind, base64, name) {
  await content(page).evaluate(
    (element, { kind, base64, name }) => {
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      const data = new DataTransfer();
      data.items.add(new File([bytes], name, { type: "image/png" }));
      if (kind === "paste") {
        element.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
        );
      } else {
        const rect = element.getBoundingClientRect();
        element.dispatchEvent(
          new DragEvent("drop", {
            dataTransfer: data,
            clientX: rect.left + 20,
            clientY: rect.bottom - 10,
            bubbles: true,
            cancelable: true,
          }),
        );
      }
    },
    { kind, base64, name },
  );
}
try {
  owner = await signIn("dev@localhost");
  editor = await signIn("alice@localhost", { hasTouch: true });
  viewer = await signIn("bob@localhost", { hasTouch: true });
  pageId = await createPage("Private images qualification");
  report.pageId = pageId;
  await access({ action: "invite", email: "alice@localhost", role: "editor" });
  await access({ action: "invite", email: "bob@localhost", role: "viewer" });
  for (const page of [owner, editor, viewer]) {
    await page.goto(`${origin}/p/${pageId}`);
    // Each browser's first open loads the editor and the document cold.
    await expect(content(page)).toContainText("A shared image", { timeout: 20000 });
  }
  const identities = await Promise.all(
    [owner, editor, viewer].map((page) => api(page, "/api/auth/session")),
  );
  assert.equal(new Set(identities.map((result) => result.body.identity.principal)).size, 3);
  await expect(content(editor)).toHaveAttribute("contenteditable", "true");
  await expect(content(viewer)).not.toHaveAttribute("contenteditable", "true");
  complete("Three real local OIDC sessions; owner/editor/viewer Page roles");

  // Browser-generated valid raster fixtures, no external files or image hosts.
  const fixtures = await owner.evaluate(() =>
    ["Shared screenshot", "Pasted screenshot", "Dropped screenshot"].map((label, index) => {
      const canvas = document.createElement("canvas");
      canvas.width = 720;
      canvas.height = 280;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = ["#e4efe8", "#e2eafa", "#f5e9db"][index];
      ctx.fillRect(0, 0, 720, 280);
      ctx.fillStyle = "#243b2e";
      ctx.font = "bold 36px sans-serif";
      ctx.fillText(label, 36, 62);
      ctx.font = "22px sans-serif";
      ctx.fillText("One Page, shared securely across editors", 36, 108);
      ctx.strokeStyle = "#243b2e";
      ctx.strokeRect(36, 150, 180, 72);
      ctx.strokeRect(286, 150, 180, 72);
      ctx.beginPath();
      ctx.moveTo(216, 186);
      ctx.lineTo(286, 186);
      ctx.stroke();
      ctx.fillText("Document", 61, 194);
      ctx.fillText("Image", 342, 194);
      return canvas.toDataURL("image/png").split(",")[1];
    }),
  );
  const fixture = Buffer.from(fixtures[0], "base64");
  const uploadPath = `/api/pages/${pageId}/assets`;
  const uploaded = await fetch(origin + uploadPath, {
    method: "POST",
    headers: { Authorization: `Bearer ${keys.editor}`, "Content-Type": "image/png" },
    body: fixture,
  });
  assert.equal(uploaded.status, 201, await uploaded.clone().text());
  assert.equal(uploaded.headers.get("cache-control"), UNCACHED);
  const asset = await uploaded.json();
  assetUrl = asset.url;
  assert.equal(asset.asset_id, createHash("sha256").update(fixture).digest("hex"));
  assert.equal(asset.url, `${uploadPath}/${asset.asset_id}`);
  assert.equal(asset.mime_type, "image/png");
  assert.equal(asset.size, fixture.length);
  assert.equal(asset.width, 720);
  assert.equal(asset.height, 280);
  const duplicate = await fetch(origin + uploadPath, {
    method: "POST",
    headers: { Authorization: `Bearer ${keys.editor}`, "Content-Type": "image/png" },
    body: fixture,
  });
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.headers.get("cache-control"), UNCACHED);
  assert.deepEqual(await duplicate.json(), asset);
  for (const [body, mime, status] of [
    ['<svg xmlns="http://www.w3.org/2000/svg"></svg>', "image/svg+xml", 415],
    [fixture, "image/jpeg", 415],
    [Buffer.alloc(5 * 1024 * 1024 + 1), "image/png", 413],
  ]) {
    const rejected = await postObservingEarlyResponse(
      origin + uploadPath,
      { Authorization: `Bearer ${keys.owner}`, "Content-Type": mime },
      Buffer.from(body),
    );
    assert.equal(rejected.status, status, rejected.text);
  }
  for (const key of [keys.reader, keys.viewer]) {
    const denied = await fetch(origin + uploadPath, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "image/png" },
      body: fixture,
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.get("cache-control"), UNCACHED);
  }
  const anonymous = await fetch(origin + assetUrl);
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get("cache-control"), UNCACHED);
  for (const page of [owner, editor, viewer]) {
    const response = await page.context().request.get(origin + assetUrl);
    assert.equal(response.status(), 200);
    assert.deepEqual(await response.body(), fixture);
    assert.equal(response.headers()["cache-control"], SERVED_CACHE);
    assert.equal(response.headers()["x-content-type-options"], "nosniff");
    const head = await page.context().request.head(origin + assetUrl);
    assert.equal(head.status(), 200);
    assert.equal(head.headers()["cache-control"], SERVED_CACHE);
  }
  const secondPage = await createPage("Separate private image scope");
  const guessed = assetUrl.replace(pageId, secondPage);
  for (const [page, status] of [
    [owner, 404],
    [viewer, 403],
  ]) {
    const refused = await page.context().request.get(origin + guessed);
    assert.equal(refused.status(), status);
    assert.equal(refused.headers()["cache-control"], UNCACHED);
  }
  complete(
    "Real R2 bytes match SHA-256; read/write scopes, Page roles and Page-scoped hashes enforced",
  );
  complete(
    "A reader's browser may keep served bytes; refusals and upload results are never stored",
  );

  // An image alone in a block's first paragraph, deleted by hand. Its empty
  // paragraph must survive the native round trip with no projection error.
  const firstBlock = content(owner);
  await firstBlock.click();
  await owner.keyboard.press("ControlOrMeta+Home");
  await imageEvent(owner, "paste", fixtures[1], "first-paragraph.png");
  for (const page of [owner, editor, viewer]) await expectImages(page, 1);
  const leading = images(owner).first();
  await leading.click();
  await expect(
    leading.locator("xpath=ancestor::*[contains(@class, 'wg-selected-node')]"),
  ).toHaveCount(1);
  await owner.keyboard.press("ArrowRight");
  await owner.keyboard.press("Enter");
  await expect(firstBlock.locator("p")).toHaveCount(3);
  await leading.click();
  await expect(
    leading.locator("xpath=ancestor::*[contains(@class, 'wg-selected-node')]"),
  ).toHaveCount(1);
  await owner.keyboard.press("Backspace");
  for (const page of [owner, editor, viewer]) await expectImages(page, 0);
  const projectionError = /did not reproduce|is behind its Pages document/;
  await expect(owner.getByText(projectionError)).toHaveCount(0);
  await expect(firstBlock.locator("p")).toHaveCount(3);
  await expect
    .poll(async () => {
      const read = (await tool(owner, "read_page", { page_id: pageId })).body;
      return read.blocks.map((block) => block.markdown).join("\n");
    })
    .not.toContain("![");
  await owner.keyboard.press("ControlOrMeta+z");
  for (const page of [owner, editor, viewer]) await expectImages(page, 1);
  await owner.keyboard.press("ControlOrMeta+Shift+z");
  for (const page of [owner, editor, viewer]) await expectImages(page, 0);
  await expect(owner.getByText(projectionError)).toHaveCount(0);
  for (const page of [owner, editor, viewer])
    await expect(content(page)).toContainText("Images stay private with this Page.");
  complete("Deleting an image alone in a block's first paragraph keeps the Page in sync");

  let resumeUpload;
  const holdUpload = new Promise((resolve) => {
    resumeUpload = resolve;
  });
  let sawUpload;
  const uploadStarted = new Promise((resolve) => {
    sawUpload = resolve;
  });
  await owner.route(
    origin + uploadPath,
    async (route) => {
      sawUpload();
      await holdUpload;
      await route.continue();
    },
    { times: 1 },
  );
  await atEnd(owner);
  // A collapsed caret hides contextual formatting; open the bar for Insert.
  await owner.keyboard.press("Alt+F10");
  const chooser = owner.waitForEvent("filechooser");
  await owner.getByRole("button", { name: "Insert", exact: true }).click();
  await owner.getByRole("menuitem", { name: "Insert image or dataset", exact: true }).click();
  await (
    await chooser
  ).setFiles({ name: "shared-screenshot.png", mimeType: "image/png", buffer: fixture });
  await uploadStarted;
  try {
    // The pending image is drawn inside the editor at the insertion point (the
    // end of the block), not as a status row above the block. The status row
    // and the widget read different snapshots, so both can show this text for
    // a moment; read it from the widget, then wait for the row to go.
    const pending = content(owner).locator(".wordgard-upload-preview");
    await expect(pending).toBeVisible();
    await expect(pending.getByText("Uploading image…", { exact: true })).toBeVisible();
    await expect(owner.locator(".image-upload-status")).toHaveCount(0);
    // The widget can re-render between locating and reading it; poll on a
    // fresh lookup so a detached copy never answers.
    await expect
      .poll(
        () =>
          content(owner).evaluate((root) => {
            const preview = root.querySelector(".wordgard-upload-preview");
            if (!preview) return null;
            const blocks = [...root.querySelectorAll(":scope > *")];
            const last = blocks.filter((b) => !b.contains(preview) && b.textContent.trim()).at(-1);
            return (
              !!last && preview.getBoundingClientRect().top >= last.getBoundingClientRect().top
            );
          }),
        { message: "the pending image sits at the insertion point, after the text before it" },
      )
      .toBe(true);
    await atEnd(editor);
    await editor.keyboard.insertText(" A collaborator writes during the upload.");
    await expect(content(owner)).toContainText("collaborator writes during the upload");
  } finally {
    resumeUpload();
  }
  for (const page of [owner, editor, viewer]) await expectImages(page, 1);
  assert.equal(await images(owner).first().getAttribute("src"), assetUrl);
  await content(owner).focus();
  await owner.keyboard.press("ControlOrMeta+z");
  for (const page of [owner, editor, viewer]) await expectImages(page, 0);
  await expect(content(owner)).toContainText("collaborator writes during the upload");
  await owner.keyboard.press("ControlOrMeta+Shift+z");
  for (const page of [owner, editor, viewer]) await expectImages(page, 1);
  complete("File picker upload tolerates concurrent editing; image undo/redo reaches both peers");

  // Selecting an image and clicking away keep its drawn img. A new img has no
  // height until it decodes, so replacing it would make the Page jump.
  await content(owner).evaluate((root) => {
    window.__removedImages = 0;
    new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.removedNodes)
          if (node.nodeName === "IMG") window.__removedImages++;
    }).observe(root, { childList: true, subtree: true });
  });
  // Sample the image's paragraph height every frame through the click.
  await images(owner).first().scrollIntoViewIfNeeded();
  await images(owner)
    .first()
    .evaluate((img) => {
      const block = img.closest("p");
      const heights = (window.__imageBlockHeights = []);
      const sample = () => {
        heights.push(block.getBoundingClientRect().height);
        if (heights.length < 30) requestAnimationFrame(sample);
      };
      sample();
    });
  await images(owner).first().click();
  await expect(
    images(owner).first().locator("xpath=ancestor::*[contains(@class, 'wg-selected-node')]"),
  ).toHaveCount(1);
  await expect(owner.getByRole("toolbar", { name: "Image actions" })).toBeVisible();
  await expect.poll(() => owner.evaluate(() => window.__imageBlockHeights.length)).toBe(30);
  const blockHeights = await owner.evaluate(() => window.__imageBlockHeights);
  assert.equal(
    Math.min(...blockHeights),
    Math.max(...blockHeights),
    `selecting the image changed its paragraph's height: ${blockHeights.join(", ")}`,
  );
  await expect(owner.getByRole("button", { name: "Bold", exact: true })).toHaveCount(0);
  await expect(owner.getByRole("button", { name: /text style$/ })).toHaveCount(0);
  // Mark and heading keys on a selected image leave the document alone.
  {
    const markdown = async () =>
      (await tool(owner, "read_page", { page_id: pageId })).body.blocks
        .map((block) => block.markdown)
        .join("\n\n");
    const before = await markdown();
    for (const key of ["ControlOrMeta+b", "ControlOrMeta+i", "Control+Shift+1", "Control+Shift+2"])
      await owner.keyboard.press(key);
    await owner.waitForTimeout(1500);
    assert.equal(await markdown(), before, "a mark or heading key changed a selected image");
    await expect(
      images(owner).first().locator("xpath=ancestor::*[contains(@class, 'wg-selected-node')]"),
    ).toHaveCount(1);
  }
  await atEnd(editor);
  await editor.keyboard.insertText(" A peer keeps writing while the image is selected.");
  await expect(content(owner)).toContainText("peer keeps writing while the image is selected");
  await expect(
    images(owner).first().locator("xpath=ancestor::*[contains(@class, 'wg-selected-node')]"),
  ).toHaveCount(1);
  await expect(owner.getByRole("toolbar", { name: "Image actions" })).toBeVisible();
  await content(owner)
    .locator("p")
    .first()
    .click({ position: { x: 20, y: 12 } });
  await expect(owner.getByRole("toolbar", { name: "Text formatting" })).toBeVisible();
  await expect(owner.getByRole("button", { name: "Bold", exact: true })).toBeVisible();
  assert.equal(
    await owner.evaluate(() => window.__removedImages),
    0,
    "selecting or deselecting an image replaced its img",
  );
  complete("Image clicks hide font controls across peer edits; clicking text restores formatting");

  // Expand opens a copy of the image in the viewer; Escape returns to the Page.
  await images(owner).first().hover();
  const expandImage = content(owner).getByRole("button", { name: "Expand image", exact: true });
  await expect(expandImage.first()).toBeVisible();
  await expandImage.first().click();
  const imageViewer = owner.locator("dialog.diagram-viewer");
  await expect(imageViewer.locator(".diagram-viewer-content > img")).toBeVisible();
  assert.equal(
    await imageViewer.locator(".diagram-viewer-content > img").evaluate((img) => img.src),
    await images(owner)
      .first()
      .evaluate((img) => img.currentSrc),
  );
  const useAsPreview = { name: "Use as link preview", exact: true };
  await expect(imageViewer.getByRole("button", useAsPreview)).toBeVisible();
  await owner.screenshot({ path: `${output}/image-expanded.png` });
  const focusedUrl = owner.url();
  assert.equal(new URL(focusedUrl).searchParams.get("image"), asset.asset_id);
  await owner.goBack();
  await expect(imageViewer).toHaveCount(0);
  await owner.goForward();
  await expect(imageViewer.locator("img")).toBeVisible();
  assert.equal(owner.url(), focusedUrl);
  const shared = await owner.context().newPage();
  try {
    await shared.goto(focusedUrl);
    await expect(shared.locator("dialog.diagram-viewer img")).toBeVisible();
    await shared.keyboard.press("Escape");
    await expect(shared.locator("dialog.diagram-viewer")).toHaveCount(0);
    await expect.poll(() => new URL(shared.url()).searchParams.has("image")).toBe(false);
    assert.equal(new URL(shared.url()).pathname, new URL(focusedUrl).pathname);
  } finally {
    await shared.close();
  }

  const stage = imageViewer.locator(".diagram-viewer-stage");
  await stage.click(); // Center of the fitted image.
  await expect(imageViewer).toBeVisible();
  await stage.click({ position: { x: 40, y: 40 } });
  await expect(imageViewer).toHaveCount(0);
  await expect.poll(() => new URL(owner.url()).searchParams.has("image")).toBe(false);
  // While editing, a double-click expands too, and Escape still reaches the viewer.
  await images(owner).first().dblclick();
  await expect(imageViewer.locator(".diagram-viewer-content > img")).toBeVisible();
  await owner.keyboard.press("Escape");
  await expect(imageViewer).toHaveCount(0);
  await images(editor).first().dblclick();
  await expect(editor.locator("dialog.diagram-viewer")).toBeVisible();
  await expect(editor.getByRole("button", useAsPreview)).toHaveCount(0);
  await editor.keyboard.press("Escape");
  // Comment on image opens the composer on that image; the thread quotes it.
  await images(owner).first().hover();
  await content(owner)
    .getByRole("button", { name: "Comment on image", exact: true })
    .first()
    .click();
  const composer = owner.locator("#comment-popover");
  await expect(composer).toBeVisible();
  await expect(owner.locator("[data-comment-draft] .pages-image")).toHaveCount(1);
  const draftImage = owner.locator(".document .pages-image-node[data-comment-draft]");
  await expect(draftImage).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(draftImage).toHaveCSS("border-bottom-width", "0px");
  await expect(draftImage.locator(".pages-image-box")).toHaveCSS("outline-style", "none");
  await composer
    .getByRole("textbox", { name: "Comment on selection", exact: true })
    .fill("Can we crop this tighter?");
  await owner.screenshot({ path: `${output}/image-comment.png` });
  await composer.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(composer).toHaveCount(0);
  await expect
    .poll(async () => {
      const read = (await tool(owner, "read_page", { page_id: pageId, comments: "all" })).body;
      return read.comments?.filter((thread) => thread.selectionContext?.text === "Image").length;
    })
    .toBe(1);
  const count = content(owner).getByRole("button", { name: "Show 1 open comment thread on image" });
  await count.click();
  const snippet = owner.locator(".passage-snippet .pages-image-node.copy-passage-active");
  await expect(snippet).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(snippet).toHaveCSS("border-bottom-width", "0px");
  await owner.getByRole("button", { name: "Comments", exact: true }).click();
  await images(owner).first().click();
  const alignment = owner.getByRole("combobox", { name: "Image alignment" });
  await expect(alignment).toHaveValue("inline");
  const imageNode = content(viewer).locator(".pages-image-node").first();
  for (const align of ["center", "right", "left"]) {
    await alignment.selectOption(align);
    await expect(imageNode).toHaveAttribute("data-image-align", align);
    await expect
      .poll(() =>
        imageNode.evaluate((node, align) => {
          const img = node.querySelector("img").getBoundingClientRect();
          const paragraph = node.closest("p").getBoundingClientRect();
          const left = img.left - paragraph.left,
            right = paragraph.right - img.right;
          return Math.abs(align === "left" ? left : align === "right" ? right : left - right);
        }, align),
      )
      .toBeLessThan(2);
    await expect(count).toHaveCount(1);
  }
  await owner.keyboard.press("ControlOrMeta+z");
  await expect(imageNode).toHaveAttribute("data-image-align", "right");
  await images(owner).first().click();
  await alignment.selectOption("inline");
  await expect(imageNode).not.toHaveAttribute("data-image-align");
  await editor.setViewportSize({ width: 390, height: 844 });
  await images(editor).first().tap();
  const phoneAlign = editor
    .locator(".mobile-bar")
    .getByRole("combobox", { name: "Image alignment" });
  await phoneAlign.selectOption("center");
  await expect(imageNode).toHaveAttribute("data-image-align", "center");
  await editor.screenshot({ path: `${output}/image-alignment-phone.png` });
  await viewer.reload();
  await expect(imageNode).toHaveAttribute("data-image-align", "center");
  await expect(viewer.getByRole("combobox", { name: "Image alignment" })).toHaveCount(0);
  await phoneAlign.selectOption("inline");
  await editor.setViewportSize({ width: 1280, height: 900 });
  await expect(imageNode).not.toHaveAttribute("data-image-align");
  complete(
    "Image threads use an untinted passage and counter; alignment syncs and undoes without detaching the thread",
  );

  await atEnd(editor);
  await imageEvent(editor, "paste", fixtures[1], "pasted-screenshot.png");
  for (const page of [owner, editor, viewer]) await expectImages(page, 2);
  await atEnd(owner);
  await imageEvent(owner, "drop", fixtures[2], "dropped-screenshot.png");
  for (const page of [owner, editor, viewer]) await expectImages(page, 3);
  complete("Screenshot paste and file drop upload through the shared insertion path");

  // A peer deletes the text around a pending upload's insertion point. The
  // inline preview clears with its anchor, and the status row with Cancel
  // takes its place so the running upload stays visible and cancellable.
  let resumeOrphan;
  const holdOrphan = new Promise((resolve) => {
    resumeOrphan = resolve;
  });
  let sawOrphan;
  const orphanStarted = new Promise((resolve) => {
    sawOrphan = resolve;
  });
  await owner.route(
    origin + uploadPath,
    async (route) => {
      sawOrphan();
      await holdOrphan;
      await route.continue();
    },
    { times: 1 },
  );
  await content(owner)
    .locator("p")
    .first()
    .click({ position: { x: 20, y: 12 } });
  await owner.keyboard.press("End");
  await imageEvent(owner, "paste", fixtures[1], "orphaned-screenshot.png");
  await orphanStarted;
  try {
    await expect(content(owner).locator(".wordgard-upload-preview")).toBeVisible();
    await content(editor)
      .locator("p")
      .first()
      .click({ position: { x: 20, y: 12 } });
    await editor.keyboard.press("Home");
    await editor.keyboard.press("Shift+End");
    await editor.keyboard.press("Backspace");
    await expect(content(owner).locator(".wordgard-upload-preview")).toHaveCount(0);
    const status = owner.locator(".image-upload-status");
    await expect(status).toBeVisible();
    await expect(status.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
    await status.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(status).toHaveCount(0);
  } finally {
    resumeOrphan();
  }
  for (const page of [owner, editor, viewer]) await expectImages(page, 3);
  complete("A pending upload whose insertion point is deleted shows its status and Cancel");

  const beforeContinuation = await owner.locator(".page-block").count();
  await owner.getByRole("button", { name: "Continue writing", exact: true }).click();
  const trailing = owner.locator(".document .page-block wg-content").last();
  await expect(trailing).toBeFocused();
  // The empty paragraph goes inside the last block: no new block.
  await expect(owner.locator(".page-block")).toHaveCount(beforeContinuation);
  await owner.getByRole("button", { name: "Continue writing", exact: true }).click();
  await expect(trailing).toBeFocused();
  await expect(owner.locator(".page-block")).toHaveCount(beforeContinuation);
  await owner.keyboard.insertText("Writing continues naturally below the images.");
  for (const page of [owner, editor, viewer])
    await expect(page.locator(".document .page-block wg-content").last()).toContainText(
      "Writing continues naturally below the images.",
    );
  // The caret was at the end of the last block, so the text ends it.
  await expect
    .poll(
      async () => (await tool(owner, "read_page", { page_id: pageId })).body.blocks.at(-1).markdown,
    )
    .toMatch(/\n\nWriting continues naturally below the images\.$/);
  await expect(viewer.getByRole("button", { name: "Continue writing" })).toHaveCount(0);
  complete("Writing continues below images; repeated activation reuses the empty paragraph");

  await expect
    .poll(async () => {
      const read = (await tool(owner, "read_page", { page_id: pageId })).body;
      return (
        read.blocks
          .map((block) => block.markdown)
          .join("\n")
          .match(/!\[/g)?.length || 0
      );
    })
    .toBe(3);
  const read = (await tool(owner, "read_page", { page_id: pageId })).body;
  const markdown = read.blocks.map((block) => block.markdown).join("\n");
  assert.ok(markdown.includes(assetUrl));
  assert.ok(
    !markdown.includes("data:image") && !markdown.includes("blob:") && !markdown.includes("base64"),
  );
  await viewer.reload();
  await expectImages(viewer, 3);
  // Readers get no formatting bar, so no Insert menu at all.
  await expect(viewer.getByRole("button", { name: "Insert", exact: true })).toHaveCount(0);
  let readonlyUploads = 0;
  viewer.on("request", (request) => {
    if (request.url() === origin + uploadPath && request.method() === "POST") readonlyUploads++;
  });
  await imageEvent(viewer, "paste", fixtures[0], "readonly.png");
  await expectImages(viewer, 3);
  assert.equal(readonlyUploads, 0);
  // A reader's click on an image expands it.
  await images(viewer).first().click();
  await expect(viewer.locator("dialog.diagram-viewer .diagram-viewer-content > img")).toBeVisible();
  await expect(viewer.getByRole("button", useAsPreview)).toHaveCount(0);
  await viewer.keyboard.press("Escape");
  await expect(viewer.locator("dialog.diagram-viewer")).toHaveCount(0);
  await expect.poll(() => new URL(viewer.url()).searchParams.has("image")).toBe(false);
  // On a phone the reader can dismiss the image even if the Close button is covered.
  await viewer.setViewportSize({ width: 390, height: 844 });
  await images(viewer).first().tap();
  const phoneViewer = viewer.locator("dialog.diagram-viewer");
  await expect(phoneViewer.locator(".diagram-viewer-content > img")).toBeVisible();
  await viewer.screenshot({ path: `${output}/image-expanded-phone.png` });
  const phoneStage = phoneViewer.locator(".diagram-viewer-stage");
  await phoneStage.tap();
  await expect(phoneViewer).toBeVisible();
  await phoneStage.tap({ position: { x: 195, y: 100 } });
  await expect(phoneViewer).toHaveCount(0);
  await expect.poll(() => new URL(viewer.url()).searchParams.has("image")).toBe(false);
  await owner.screenshot({ path: `${output}/images-wide.png`, fullPage: true });
  await owner.setViewportSize({ width: 390, height: 844 });
  await images(owner).first().scrollIntoViewIfNeeded();
  await owner.screenshot({ path: `${output}/images-mobile.png`, fullPage: true });
  report.mobile = await owner.evaluate(() => ({
    viewport: innerWidth,
    document: document.documentElement.scrollWidth,
    overflow: [...document.querySelectorAll("body *")]
      .filter((node) => {
        const rect = node.getBoundingClientRect();
        return rect.width && rect.right > innerWidth;
      })
      .slice(0, 12)
      .map((node) => ({
        tag: node.tagName,
        class: node.className,
        right: node.getBoundingClientRect().right,
      })),
  }));
  assert.equal(report.mobile.document <= report.mobile.viewport, true);
  assert.equal(
    await images(owner).evaluateAll((items) =>
      items.every((image) => image.getBoundingClientRect().right <= innerWidth),
    ),
    true,
  );
  complete(
    "Markdown contains references only; viewer reload and phone-width layout render private images",
  );
  const variantRead = (await tool(owner, "read_page", { page_id: pageId, comments: "none" })).body;
  const occurrenceEntry = variantRead.outline.entries.find(
    (entry) => entry.summary?.images?.length,
  );
  const occurrence = occurrenceEntry.summary.images[0];
  const darkUpload = await fetch(origin + uploadPath, {
    method: "POST",
    headers: { Authorization: `Bearer ${keys.editor}`, "Content-Type": "image/png" },
    body: Buffer.from(fixtures[2], "base64"),
  });
  const darkAsset = await darkUpload.json();
  const variantEdit = await tool(owner, "edit_page", {
    page_id: pageId,
    revision: variantRead.revision,
    ...retry(variantRead),
    operations: [
      {
        op: "set_image",
        node_id: occurrence.node_id,
        dark_asset_id: darkAsset.asset_id,
      },
    ],
  });
  assert.equal(variantEdit.status, 200, JSON.stringify(variantEdit.body));
  await owner.emulateMedia({ colorScheme: "light" });
  await owner.evaluate(() => {
    localStorage.setItem("nteract.pages.theme", "dark");
    window.dispatchEvent(new StorageEvent("storage", { key: "nteract.pages.theme" }));
  });
  await expect(images(owner).first()).toHaveAttribute("src", darkAsset.url);
  await owner.evaluate(() => {
    localStorage.setItem("nteract.pages.theme", "light");
    window.dispatchEvent(new StorageEvent("storage", { key: "nteract.pages.theme" }));
  });
  await owner.emulateMedia({ colorScheme: "dark" });
  await expect(images(owner).first()).toHaveAttribute("src", occurrence.src);
  complete("Theme variants follow explicit Pages appearance opposite the OS at phone width");

  // Type, paste a screenshot, keep typing: the text after the paste follows
  // the image. Then the same with an upload slow enough to type through.
  const caretPageId = await createPage("Image paste caret");
  const caretPath = `/api/pages/${caretPageId}/assets`;
  const caretMarkdown = async () =>
    (await tool(owner, "read_page", { page_id: caretPageId })).body.blocks
      .map((block) => block.markdown)
      .join("\n\n")
      .replaceAll(/!\[[^\]]*\]\([^)]*\)/g, "[image]");
  await owner.goto(`${origin}/p/${caretPageId}`);
  await expect(content(owner)).toContainText("A shared image");
  await content(owner).click();
  await owner.keyboard.press("ControlOrMeta+End");
  await owner.keyboard.press("Enter");
  await owner.keyboard.type("a");
  await imageEvent(owner, "paste", fixtures[1], "caret-paste.png");
  await expectImages(owner, 1);
  await owner.keyboard.type("b");
  await expect
    .poll(caretMarkdown, { timeout: 15000 })
    .toMatch(/Images stay private with this Page\.\n\na\[image\]b$/);
  let resumeCaret;
  const holdCaret = new Promise((resolve) => {
    resumeCaret = resolve;
  });
  let sawCaret;
  const caretStarted = new Promise((resolve) => {
    sawCaret = resolve;
  });
  await owner.route(
    origin + caretPath,
    async (route) => {
      sawCaret();
      await holdCaret;
      await route.continue();
    },
    { times: 1 },
  );
  await owner.keyboard.press("Enter");
  await owner.keyboard.type("c");
  await imageEvent(owner, "paste", fixtures[2], "caret-slow.png");
  await caretStarted;
  try {
    await expect(content(owner).locator(".wordgard-upload-preview")).toBeVisible();
    await owner.keyboard.type("de");
  } finally {
    resumeCaret();
  }
  await expectImages(owner, 2);
  // The image lands where it was pasted, and the caret stays after "de".
  await owner.keyboard.type("f");
  await expect.poll(caretMarkdown, { timeout: 15000 }).toMatch(/\n\na\[image\]b\n\nc\[image\]def$/);
  // Right after an astral character (a surrogate pair), immediately and with
  // a held upload. The character stays whole and the text follows the image.
  await owner.keyboard.press("Enter");
  await owner.keyboard.insertText("wave 🌊");
  await imageEvent(owner, "paste", fixtures[1], "caret-emoji.png");
  await expectImages(owner, 3);
  await owner.keyboard.type("x");
  await expect.poll(caretMarkdown, { timeout: 15000 }).toMatch(/\n\nwave 🌊\[image\]x$/);
  let resumeEmoji;
  const holdEmoji = new Promise((resolve) => {
    resumeEmoji = resolve;
  });
  let sawEmoji;
  const emojiStarted = new Promise((resolve) => {
    sawEmoji = resolve;
  });
  await owner.route(
    origin + caretPath,
    async (route) => {
      sawEmoji();
      await holdEmoji;
      await route.continue();
    },
    { times: 1 },
  );
  await owner.keyboard.press("Enter");
  await owner.keyboard.insertText("sea 🌊");
  await imageEvent(owner, "paste", fixtures[2], "caret-emoji-slow.png");
  await emojiStarted;
  try {
    await expect(content(owner).locator(".wordgard-upload-preview")).toBeVisible();
    await owner.keyboard.type("yz");
  } finally {
    resumeEmoji();
  }
  await expectImages(owner, 4);
  await owner.keyboard.type("!");
  await expect
    .poll(caretMarkdown, { timeout: 15000 })
    .toMatch(/\n\nwave 🌊\[image\]x\n\nsea 🌊\[image\]yz!$/);
  assert.ok(!(await caretMarkdown()).includes("\uFFFD"), "no split surrogate");
  await owner.screenshot({ path: `${output}/image-paste-caret.png` });
  complete(
    "Typing after an image paste follows the image, through a slow upload and after an emoji",
  );

  // A rule selected as a node has no text to format: no floating toolbar,
  // no text controls, and Ctrl+K doesn't open the link dialog over it.
  {
    const ruleCatalog = (await tool(owner, "list_pages")).body;
    const rulePage = await tool(owner, "create_page", {
      title: "Rule selection",
      markdown: "Above the rule.\n\n---\n\nBelow the rule.",
      ...retry(ruleCatalog),
    });
    assert.equal(rulePage.status, 200, JSON.stringify(rulePage.body));
    created.push(rulePage.body.page_id);
    await owner.goto(`${origin}/p/${rulePage.body.page_id}`);
    await expect(content(owner)).toContainText("Below the rule.");
    // Arrow down from the end of the text above selects the rule as a node.
    await content(owner).getByText("Above the rule.").click();
    await owner.keyboard.press("End");
    await owner.keyboard.press("ArrowDown");
    await expect(content(owner).locator(".wg-selected-node")).toHaveCount(1);
    // The toolbar is unpinned after a load, so this is the floating toolbar:
    // no toolbar of any name shows over the rule.
    await owner.waitForTimeout(300);
    await expect(owner.locator(".rich-toolbar:not([hidden])")).toHaveCount(0);
    await expect(owner.getByRole("button", { name: "Bold", exact: true })).toBeHidden();
    await expect(owner.getByRole("button", { name: /text style$/ })).toBeHidden();
    await owner.keyboard.press("ControlOrMeta+k");
    await owner.waitForTimeout(300);
    await expect(owner.getByRole("dialog")).toHaveCount(0);
    await expect(content(owner).locator("hr")).toHaveCount(1);
    // Pinned, the toolbar names the node and has no text controls.
    await owner.keyboard.press("Alt+F10");
    await expect(owner.getByRole("toolbar", { name: "Block actions" })).toBeVisible();
    await expect(owner.getByRole("button", { name: "Bold", exact: true })).toHaveCount(0);
    await owner.keyboard.press("Alt+F10");
    // Clicking text brings the text controls back.
    await content(owner).getByText("Below the rule.").click();
    await owner.keyboard.press("Home");
    await owner.keyboard.press("Shift+End");
    await expect(owner.getByRole("button", { name: "Bold", exact: true })).toBeVisible();
  }
  complete("A selected rule hides text controls and the floating toolbar; Ctrl+K does nothing");

  await access({
    action: "set_role",
    principal: identities[2].body.identity.principal,
    role: null,
  });
  for (const method of ["GET", "HEAD"]) {
    const denied = await viewer.context().request.fetch(origin + assetUrl, { method });
    assert.equal(denied.status(), 403);
    assert.equal(denied.headers()["cache-control"], UNCACHED);
  }
  const revokedKey = await fetch(origin + assetUrl, {
    headers: { Authorization: `Bearer ${keys.viewer}` },
  });
  assert.equal(revokedKey.status, 403);
  assert.equal(revokedKey.headers.get("cache-control"), UNCACHED);
  complete(
    "Revocation denies fresh cookie/API-key image reads and HEAD after prior successful reads",
  );
  assert.deepEqual(report.errors, []);
} catch (error) {
  report.failure = error.stack || error.message;
  for (const [name, page] of people) {
    report[name] = await page
      .locator("body")
      .innerText()
      .catch(() => null);
    await page
      .screenshot({
        path: `${output}/failure-${name.replaceAll(/[^a-z0-9]/g, "-")}.png`,
        fullPage: true,
      })
      .catch(() => {});
  }
  throw error;
} finally {
  report.cleaned = true;
  for (const id of created.reverse()) {
    try {
      const read = (await tool(owner, "read_page", { page_id: id })).body;
      const catalog = (await tool(owner, "list_pages")).body;
      const deleted = await tool(owner, "delete_page", {
        page_id: id,
        revision: read.revision,
        ...retry(catalog),
      });
      assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
      const invoke = async (operation, args) => {
        const result = await tool(owner, operation, args);
        assert.equal(result.status, 200, JSON.stringify(result.body));
        return result.body;
      };
      await purgeTrashedFixture(invoke, id, async () => retry(await invoke("list_pages")));
      if (id === pageId && assetUrl)
        assert.equal((await owner.context().request.get(origin + assetUrl)).status(), 404);
    } catch (error) {
      report.cleaned = false;
      report.cleanupError = error.message;
    }
  }
  await writeFile(`${output}/report.json`, JSON.stringify(report, null, 2));
  await browser.close();
}
console.log(JSON.stringify(report, null, 2));
