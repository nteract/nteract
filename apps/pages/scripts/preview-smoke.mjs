// Published previews retain Page-selected charts across reopening and text edits.
import { localSmokeOrigin, launchSmokeBrowser } from "./smoke-harness.ts";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
const origin = localSmokeOrigin(process.env.PAGES_ORIGIN || "http://localhost:9894");
const output = (process.env.PAGES_SCREENSHOTS || "/tmp/pages-preview-smoke") + "/";
await mkdir(output, { recursive: true });
// A two-row Parquet table: day, surface, events (same data as the card-image fixture).
const parquet =
  "UEFSMRUEFTgVOEwVBBUAEgAACgAAADIwMjYtMTEtMDEKAAAAMjAyNi0xMS0wMhUAFRIVEiwVBBUQFQYVBhw2ACgKMjAyNi0xMS0wMhgKMjAyNi0xMS0wMRERAAAAAgAAAAQBAQMCFQQVJBUkTBUEFQASAAADAAAAbWNwBwAAAGJyb3dzZXIVABUSFRIsFQQVEBUGFQYcNgAoA21jcBgHYnJvd3NlchERAAAAAgAAAAQBAQMCFQQVIBUgTBUEFQASAAAqAAAAAAAAAAcAAAAAAAAAFQAVEhUSLBUEFRAVBhUGHBgIKgAAAAAAAAAYCAcAAAAAAAAAFgAoCCoAAAAAAAAAGAgHAAAAAAAAABERAAAAAgAAAAQBAQMCFQQZTDUAGAZzY2hlbWEVBgAVDCUCGANkYXklAEwcAAAAFQwlAhgHc3VyZmFjZSUATBwAAAAVBCUCGAZldmVudHMAFgQZHBk8JgAcFQwZNQAGEBkYA2RheRUAFgQWxAEWxAEmXCYIHDYAKAoyMDI2LTExLTAyGAoyMDI2LTExLTAxEREAGSwVBBUAFQIAFQAVEBUCADwWKBkGGSYABAAAACYAHBUMGTUABhAZGAdzdXJmYWNlFQAWBBacARacASaMAibMARw2ACgDbWNwGAdicm93c2VyEREAGSwVBBUAFQIAFQAVEBUCADwWFBkGGSYABAAAACYAHBUEGTUABhAZGAZldmVudHMVABYEFswBFswBJqQDJugCHBgIKgAAAAAAAAAYCAcAAAAAAAAAFgAoCCoAAAAAAAAAGAgHAAAAAAAAABERABksFQQVABUCABUAFRAVAgA8KQYZJgAEAAAAFqwEFgQmCBasBAAZHBgMQVJST1c6c2NoZW1hGKwCLy8vLy85Z0FBQUFRQUFBQUFBQUtBQXdBQmdBRkFBZ0FDZ0FBQUFBQkJBQU1BQUFBQ0FBSUFBQUFCQUFJQUFBQUJBQUFBQU1BQUFCOEFBQUFRQUFBQUFRQUFBQ2cvLy8vQUFBQkFoQUFBQUFnQUFBQUJBQUFBQUFBQUFBR0FBQUFaWFpsYm5SekFBQUlBQXdBQ0FBSEFBZ0FBQUFBQUFBQlFBQUFBTmovLy84QUFBRUZFQUFBQUJnQUFBQUVBQUFBQUFBQUFBY0FBQUJ6ZFhKbVlXTmxBTXovLy84UUFCUUFDQUFHQUFjQURBQUFBQkFBRUFBQUFBQUFBUVVRQUFBQUdBQUFBQVFBQUFBQUFBQUFBd0FBQUdSaGVRQUVBQVFBQkFBQUFBQUFBQUE9ABggcGFycXVldC1jcHAtYXJyb3cgdmVyc2lvbiAyNi4wLjAZPBwAABwAABwAAADYAgAAUEFSMQ==";
const browser = await launchSmokeBrowser();
const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
page.setDefaultTimeout(20000);
const api = (url, body) =>
  page.evaluate(
    async ({ url, body }) => {
      const r = await fetch(url, {
        method: body ? "POST" : "GET",
        headers: { "content-type": "application/json" },
        ...(body && { body: JSON.stringify(body) }),
      });
      return { status: r.status, body: await r.json() };
    },
    { url, body },
  );
const tool = async (operation, args) => {
  const r = await api("/api/tools", { operation, arguments: args });
  assert.equal(r.status, 200, JSON.stringify(r));
  return r.body;
};
let id, moduleId;
const open = async () => {
  await page.getByRole("button", { name: "Share", exact: true }).click();
  await page.getByRole("button", { name: /Link preview/ }).click();
};
const capture = async (name) => {
  await expect(
    page.getByRole("button", { name: /^(Publish preview|Update preview)$/ }),
  ).toBeEnabled();
  const src = await page
    .locator('img[alt="Exact image that will be published"]')
    .getAttribute("src");
  await writeFile(output + name + ".png", Buffer.from(src.split(",")[1], "base64"));
  return src;
};
try {
  const login = await page.request.get(origin + "/api/auth/login", { maxRedirects: 0 });
  await page.goto(login.headers().location);
  await expect(page.locator(".account-actions")).toBeVisible();
  id = (await tool("create_page", { title: "Events by surface", nonce: crypto.randomUUID() }))
    .page_id;
  const data = await page.evaluate(
    async ({ id, parquet }) => {
      const r = await fetch(`/api/pages/${id}/assets`, {
        method: "POST",
        headers: { "content-type": "application/vnd.apache.parquet" },
        body: Uint8Array.from(atob(parquet), (c) => c.charCodeAt(0)),
      });
      return r.json();
    },
    { id, parquet },
  );
  for (const operation of [
    {
      op: "set_source",
      source_id: "usage",
      name: "usage",
      asset_id: data.asset_id,
      source_revision: null,
    },
    {
      op: "set_view",
      view_id: "surface",
      title: "Events by surface",
      media_type: "application/vnd.vegalite.v6+json",
      spec: {
        data: { name: "usage" },
        mark: "bar",
        encoding: {
          x: { field: "surface", type: "nominal" },
          y: { field: "events", type: "quantitative" },
        },
      },
      data: { usage: { source_id: "usage" } },
      view_revision: null,
    },
    { op: "insert_node", type: "view", attrs: { view_id: "surface" } },
  ]) {
    const current = await tool("read_page", { page_id: id, comments: "none" });
    await tool("edit_page", {
      page_id: id,
      revision: current.revision,
      nonce: crypto.randomUUID(),
      operations: [operation],
    });
  }
  await page.goto(origin + "/p/" + id);
  await expect(page.locator('figure.pages-chart[data-chart-status="rendered"]')).toBeVisible();
  await page.getByRole("button", { name: "Maximize chart" }).click();
  await page.getByRole("button", { name: "Use as link preview" }).click();
  await capture("quick-chart");
  await page.screenshot({ path: output + "quick.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: output + "quick-mobile.png" });
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.getByRole("button", { name: "Change", exact: true }).click();
  await page.getByRole("button", { name: "Page", exact: true }).click();
  await capture("first-screen");
  await page.screenshot({ path: output + "screen.png" });
  await page.getByRole("button", { name: "Close link preview" }).click();
  assert.equal((await api("/api/link-preview?page=" + id)).body.snapshot, null);
  await open();
  await page
    .getByRole("group", { name: "Cover", exact: true })
    .getByRole("button", { name: /Events by surface|Chart/ })
    .first()
    .click();
  const fitChoice = page.getByRole("radio", { name: "Fit whole image" });
  await expect(fitChoice).toBeChecked();
  await page.getByRole("radio", { name: "Title below", exact: true }).check();
  await capture("chart-with-caption");
  await fitChoice.check();
  const selected = await capture("selected");
  // Disabling the focused button can send key presses to the document.
  // Neither Share nor the native dialog should close during publication.

  await page.emulateMedia({ reducedMotion: "no-preference" });
  const burst = page.locator(".preview-confetti");
  const resume = Promise.withResolvers();
  await page.route(
    "**/api/link-preview?*",
    async (route) => {
      await resume.promise;
      await route.continue();
    },
    { times: 1 },
  );
  await page.getByRole("button", { name: "Publish preview", exact: true }).click();
  try {
    await expect(page.getByText("Saving preview…", { exact: true })).toBeVisible();
    await expect(burst).toHaveCount(0);
    // Pause the short burst as soon as the bars appear, even on a slow runner.
    await page.evaluate(() => {
      const observer = new MutationObserver(() => {
        const layer = document.querySelector(".preview-confetti");
        if (!layer?.childElementCount) return;
        observer.disconnect();
        for (const flight of layer.getAnimations({ subtree: true })) {
          flight.pause();
          flight.currentTime = 430;
        }
      });
      observer.observe(document.querySelector(".published-preview"), {
        childList: true,
        subtree: true,
      });
    });
    await page.keyboard.press("Escape");
    await expect(page.locator(".published-preview[open]")).toBeVisible();
  } finally {
    resume.resolve();
  }

  await expect(page.getByText("Preview published.", { exact: true })).toBeVisible();
  await expect(burst.locator("i")).toHaveCount(32);
  await expect(burst).toHaveCSS("pointer-events", "none");
  await page.getByRole("button", { name: "Done", exact: true }).click({ trial: true });
  await page.screenshot({ path: output + "published-confetti.png" });
  // At the end of each arc the whole cursor should have passed the clip edge.
  const cleanExit = await burst.evaluate((node) => {
    const flights = node.getAnimations({ subtree: true });
    for (const flight of flights)
      flight.currentTime = flight.effect.getComputedTiming().endTime - 1;
    const bottom = node.getBoundingClientRect().bottom;
    const exited = Array.from(node.children).every(
      (bar) => getComputedStyle(bar).opacity === "1" && bar.getBoundingClientRect().top >= bottom,
    );
    for (const flight of flights) {
      flight.currentTime = 430;
      flight.play();
    }
    return exited;
  });
  assert.ok(cleanExit, "confetti falls out of view at full opacity");
  await expect(burst.locator("i")).toHaveCount(0);
  const settings = (await api("/api/link-preview?page=" + id)).body;
  assert.equal(settings.snapshot.layout, "fit");
  assert.equal(!!settings.snapshot.cover, true, "saved cover source");
  await page.reload();
  await expect(page.locator('figure.pages-chart[data-chart-status="rendered"]')).toBeVisible();
  await open();
  await expect(page.getByRole("button", { name: "Update preview", exact: true })).toHaveCount(0);
  await page.getByLabel("Author", { exact: true }).fill("Kyle Kelley");
  await expect(page.locator(".preview-link-copy")).toContainText("by Kyle Kelley");
  const afterAuthor = await capture("after-author");
  const sameVisual = await page.evaluate(
    async ({ selected, afterAuthor }) => {
      const pixels = async (src) => {
        const image = new Image();
        image.src = src;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = 1200;
        canvas.height = 630;
        canvas.getContext("2d").drawImage(image, 0, 0);
        return canvas.toDataURL();
      };
      return (await pixels(selected)) === (await pixels(afterAuthor));
    },
    { selected, afterAuthor },
  );
  assert.equal(sameVisual, true, "reopened text edits keep the exact chart pixels");
  await page.screenshot({ path: output + "reopened.png" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: output + "reopened-dark.png" });
  await expect(page.getByRole("button", { name: "Title", exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: /Link details/ }).click();
  await expect(page.getByLabel("Author", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: /Link details/ }).click();
  await page.screenshot({ path: output + "reopened-narrow-dark.png" });
  await page.getByRole("button", { name: "Public now" }).click();
  await expect(page.locator(".preview-link-copy")).not.toContainText("Kyle Kelley");
  await page.getByRole("button", { name: "Draft", exact: true }).click();
  await page.getByRole("button", { name: "Square", exact: true }).click();
  await expect(page.locator(".preview-link-copy")).toContainText("Kyle Kelley");
  await page.screenshot({ path: output + "square.png" });
  await page.getByRole("button", { name: "Wide", exact: true }).click();
  await page.emulateMedia({ colorScheme: "light" });
  await page.screenshot({ path: output + "reopened-narrow.png" });
  await page.getByRole("button", { name: "Update preview", exact: true }).click();
  await expect(page.getByText("Preview published.", { exact: true })).toBeVisible();
  await expect(burst).toHaveCount(0);
  const updated = (await api("/api/link-preview?page=" + id)).body;
  assert.equal(updated.snapshot.cover.asset_id, settings.snapshot.cover.asset_id);
  const anon = await browser.newContext();
  const response = await anon.request.get(
    origin + `/api/pages/${id}/assets/${settings.snapshot.cover.asset_id}`,
  );
  assert.equal(response.status(), 401);
  await anon.close();

  // Capture the chart while its axes use the dark theme, then inspect the
  // prepared PNG. Reopening a light-mode capture in dark mode tests a different case.
  await page.emulateMedia({ colorScheme: "dark" });
  await page.reload();
  await expect(page.locator('figure.pages-chart[data-chart-status="rendered"]')).toBeVisible();
  await open();
  await page
    .getByRole("group", { name: "Cover", exact: true })
    .getByRole("button", { name: /Events by surface|Chart/ })
    .first()
    .click();
  const darkChart = await capture("dark-chart");
  const darkPixels = await page.evaluate(async (src) => {
    const image = new Image();
    image.src = src;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(image, 0, 0);
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    let dark = 0;
    for (let i = 0; i < pixels.length; i += 4)
      if (Math.max(pixels[i], pixels[i + 1], pixels[i + 2]) < 80) dark++;
    return dark;
  }, darkChart);
  assert.ok(darkPixels > 20000, "dark chart retains its backdrop under light axis labels");
  await page.emulateMedia({ colorScheme: "light" });
  // A valid tall Page image would produce a 10,000px capture at scale 2,
  // exceeding the host's source-image limit even though the final card fits.
  for (const [width, height] of [
    [64, 5000],
    [1, 8192],
    [8192, 1],
  ]) {
    const tall = await page.evaluate(
      async ({ id, width, height }) => {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#327d83";
        ctx.fillRect(0, 0, width, height);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
        const response = await fetch(`/api/pages/${id}/assets`, {
          method: "POST",
          headers: { "content-type": "image/png" },
          body: blob,
        });
        if (!response.ok) throw Error(await response.text());
        return response.json();
      },
      { id, width, height },
    );
    const current = await tool("read_page", { page_id: id, comments: "none" });
    await tool("edit_page", {
      page_id: id,
      revision: current.revision,
      nonce: crypto.randomUUID(),
      operations: [
        { op: "insert_image", asset_id: tall.asset_id, alt: `Visual ${width}x${height}` },
      ],
    });
    await page.setViewportSize({ width: 1280, height: 1000 });
    await page.reload();
    const pageImage = page.getByAltText(`Visual ${width}x${height}`, { exact: true });
    await pageImage.evaluate(async (image) => {
      image.loading = "eager";
      await image.decode();
      image.scrollIntoView();
    });
    await expect(pageImage).toBeVisible();
    await open();
    await page
      .getByRole("group", { name: "Cover", exact: true })
      .getByRole("button", { name: `Visual ${width}x${height}`, exact: true })
      .click();
    await capture(`visual-${width}x${height}`);
    await page.getByRole("button", { name: "Update preview", exact: true }).click();
    await expect(page.getByText("Preview published.", { exact: true })).toBeVisible();
    const tallSettings = (await api("/api/link-preview?page=" + id)).body;
    const dimensions = await page.evaluate(
      async ({ id, asset }) => {
        const response = await fetch(`/api/pages/${id}/assets/${asset}`);
        const blob = await response.blob();
        const image = await createImageBitmap(blob);
        const result = { width: image.width, height: image.height, bytes: blob.size };
        image.close();
        return result;
      },
      { id, asset: tallSettings.snapshot.cover.asset_id },
    );
    assert.ok(dimensions.width <= 2048 && dimensions.height <= 2048);
    assert.ok(dimensions.bytes < 5 * 1024 * 1024);
  }
  // An uploaded cover fills the whole card. Its corners are a known colour; a
  // caption card shows its own background there instead.
  const fillColour = [192, 57, 43];
  const coverPng = await page.evaluate(async (rgb) => {
    const canvas = document.createElement("canvas");
    canvas.width = 800;
    canvas.height = 600;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = `rgb(${rgb.join(",")})`;
    ctx.fillRect(0, 0, 800, 600);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(300, 200, 200, 200);
    return canvas.toDataURL("image/png").split(",")[1];
  }, fillColour);
  const cornerOf = (src) =>
    page.evaluate(async (src) => {
      const image = new Image();
      image.src = src;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(image, 0, 0);
      return {
        width: image.naturalWidth,
        height: image.naturalHeight,
        corner: Array.from(ctx.getImageData(4, 4, 1, 1).data.slice(0, 3)),
      };
    }, src);
  const near = (a, b) => a.every((value, i) => Math.abs(value - b[i]) <= 3);
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.reload();
  await open();
  await page.getByLabel("Cover image", { exact: true }).setInputFiles({
    name: "full-card.png",
    mimeType: "image/png",
    buffer: Buffer.from(coverPng, "base64"),
  });
  const fillChoice = page.getByRole("radio", { name: "Fill the card", exact: true });
  const captionChoice = page.getByRole("radio", { name: "Title below", exact: true });
  await expect(fillChoice).toBeChecked();
  const filled = await cornerOf(await capture("fill"));
  assert.ok(near(filled.corner, fillColour), `fill corner ${filled.corner}`);
  await captionChoice.check();
  const captioned = await cornerOf(await capture("fill-as-caption"));
  assert.ok(near(captioned.corner, [247, 248, 245]), `caption corner ${captioned.corner}`);
  // Arrow keys move between the two choices, as in any radio group.
  await captionChoice.focus();
  await page.keyboard.press("ArrowUp");
  await expect(fillChoice).toBeChecked();
  await capture("fill-again");
  await page.setViewportSize({ width: 390, height: 844 });
  await captionChoice.evaluate((input) => input.scrollIntoView({ block: "center" }));
  await page.screenshot({ path: output + "fill-narrow.png" });
  await page.getByRole("button", { name: "Update preview", exact: true }).click();
  await expect(page.getByText("Preview published.", { exact: true })).toBeVisible();
  const fillSettings = (await api("/api/link-preview?page=" + id)).body;
  assert.equal(fillSettings.snapshot.layout, "fill");
  const published = (await api(`/p/${id}/preview.json`)).body;
  const publishedImage = await cornerOf(
    new URL(published.image_url).pathname + new URL(published.image_url).search,
  );
  assert.deepEqual([publishedImage.width, publishedImage.height], [1200, 630]);
  assert.ok(near(publishedImage.corner, fillColour), `published corner ${publishedImage.corner}`);
  const html = await (await page.request.get(origin + "/p/" + id)).text();
  assert.match(html, /property="og:image:width" content="1200"/);
  assert.match(html, /property="og:image:height" content="630"/);
  assert.match(html, /property="og:title" content="Events by surface"/);
  await page.reload();
  await open();
  await expect(fillChoice).toBeChecked();
  await page.getByRole("button", { name: "Remove public preview" }).click();
  await page.getByRole("button", { name: "Remove preview", exact: true }).click();
  await expect(page.getByText("Preview removed.", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "View default" }).click();
  await expect
    .poll(() => page.getByAltText("Site default").evaluate((el) => el.naturalWidth))
    .toBe(1200);
  // A saved executable figure contributes its default image, not the
  // reader's current state or a screenshot of the output frame.
  moduleId = (
    await tool("create_page", {
      title: "Saved figure",
      markdown: "```mermaid\nflowchart LR\nA[Start] --> B[Finish]\n```",
      nonce: crypto.randomUUID(),
    })
  ).page_id;
  for (const operation of [
    {
      op: "set_source",
      source_id: "figure",
      name: "Figure",
      media_type: "text/javascript",
      text: "export function render({el}){el.style.cssText='height:180px;display:grid;place-items:center;background:teal;color:white;font-size:24px'; el.textContent='Saved default'; el.onclick=()=>{el.textContent='Transient edit'}}",
      source_revision: null,
    },
    {
      op: "set_view",
      view_id: "plot",
      title: "Saved plot",
      media_type: "application/vnd.nteract.module-view.v1+json",
      spec: { module: { source_id: "figure" } },
      view_revision: null,
    },
    { op: "insert_node", type: "view", attrs: { view_id: "plot" } },
  ]) {
    const current = await tool("read_page", { page_id: moduleId, comments: "none" });
    await tool("edit_page", {
      page_id: moduleId,
      revision: current.revision,
      nonce: crypto.randomUUID(),
      operations: [operation],
    });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(origin + "/p/" + moduleId);
  const figure = page.locator('.rich-editor [data-view-id="plot"][data-preview-asset]');
  await expect(figure).toBeVisible({ timeout: 20000 });
  await figure.getByRole("button", { name: "Maximize view" }).click();
  await page.getByRole("button", { name: "Use as link preview" }).click();
  await expect(page.getByText("Saved figure without your interactive changes.")).toBeVisible();
  const saved = await capture("saved-figure");
  await page.getByRole("button", { name: "Close link preview" }).click();
  await open();
  await page.locator(".preview-choices button").filter({ hasText: "Figure" }).first().click();
  assert.equal(await capture("saved-from-share"), saved);
  await page.getByRole("button", { name: "Back to sharing" }).click();
  await page.keyboard.press("Escape");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.getByRole("button", { name: "Maximize diagram", exact: true }).click();
  await page.getByRole("button", { name: "Use as link preview" }).click();
  await captionChoice.check();
  const diagram = await capture("dark-diagram-caption");
  const connectorContrast = await page.evaluate(async (src) => {
    const image = new Image();
    image.src = src;
    await image.decode();
    // A vertical slice between Start and Finish crosses just the arrow and its backdrop.
    const ctx = document.createElement("canvas").getContext("2d");
    ctx.drawImage(image, -image.naturalWidth / 2, -170);
    const pixels = ctx.getImageData(0, 0, 1, 100).data;
    const green = pixels.filter((_, index) => index % 4 === 1);
    return Math.max(...green) - Math.min(...green);
  }, diagram);
  assert.ok(connectorContrast > 100, "the connector remains visible on a dark diagram");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.getByRole("button", { name: "Publish preview", exact: true }).click();
  await expect(page.getByText("Preview published.", { exact: true })).toBeVisible();
  await expect(burst).toBeHidden();
  await expect(burst.locator("i")).toHaveCount(0);
  console.log(
    "PASS: retained chart pixels through reopen and republish; private bounded sources, including a tall Page image; an uploaded cover fills the published card.",
  );
} catch (error) {
  await page.screenshot({ path: output + "failure.png", fullPage: true }).catch(() => {});
  throw error;
} finally {
  if (moduleId)
    await tool("delete_page", { page_id: moduleId, nonce: crypto.randomUUID() }).catch(() => {});
  if (id) await tool("delete_page", { page_id: id, nonce: crypto.randomUUID() }).catch(() => {});
  await browser.close();
}
