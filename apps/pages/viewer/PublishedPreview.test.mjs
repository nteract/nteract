import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";

const require = createRequire(import.meta.url);
const bundle = await build({
  entryPoints: [fileURLToPath(new URL("./PublishedPreview.tsx", import.meta.url))],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
  jsx: "automatic",
  plugins: [
    {
      name: "preview-component-test",
      setup(build) {
        build.onResolve({ filter: /^[^./]/ }, ({ path }) => ({
          path: pathToFileURL(require.resolve(path)).href,
          external: true,
        }));
        build.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "empty" }));
        build.onLoad({ filter: /published-preview-image\.ts$/ }, () => ({
          contents:
            "export const previewVisuals = () => []; export const renderPublishedPreview = async (draft, visuals, signal) => ({ blob: await globalThis.renderPreviewForTest(draft, signal) });",
        }));
      },
    },
  ],
});
const { PublishedPreview } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`
);

test("automatically render locally, owner must approve exact image bytes; publishing and removal use the server revision", async (t) => {
  const dom = new JSDOM("<div id='root'></div>", { url: "https://pages.invalid" });
  const saved = new Map();
  const pending = [];
  let holdRenders = false;
  let renderError = null;
  let uploadFails = false;
  let lastDraft = null;
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    renderPreviewForTest: (draft, signal) => {
      lastDraft = draft;
      if (renderError) throw Error(renderError);
      const blob = new Blob(
        [
          draft.file || draft.cover
            ? `cover:${draft.file?.name || draft.cover.name}${draft.description}`
            : "test raster",
        ],
        { type: "image/png" },
      );
      return holdRenders
        ? new Promise((resolve) => pending.push({ draft, signal, resolve: () => resolve(blob) }))
        : blob;
    },
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const calls = [];
  const id = "12345678-1234-4123-8123-123456789abc";
  const asset = "a".repeat(64);
  const coverAsset = "c".repeat(64);
  let server = { revision: 0, snapshot: null };
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith("/assets")) {
      if (uploadFails) return Response.json({ error: "Upload unavailable" }, { status: 500 });
      const bytes = await options.body.text();
      const uploadedAsset = bytes === "cover" ? coverAsset : asset;
      return Response.json({
        asset_id: uploadedAsset,
        url: `/api/pages/${id}/assets/${uploadedAsset}`,
        mime_type: "image/png",
      });
    }
    const command = options.body ? JSON.parse(options.body) : null;
    if (!command) return Response.json(server);
    assert.equal(command.expected_revision, server.revision);
    if (command.action === "publish") {
      assert.equal(command.asset_id, asset);
      assert.equal(command.title, "Text-only Page");
      server = {
        revision: server.revision + 1,
        snapshot: {
          title: command.title,
          description: command.description,
          cover: command.cover,
          layout: command.layout,
          asset_id: asset,
          published_at: "2026-11-14T12:00:00Z",
        },
      };
      return Response.json(server);
    }
    assert.equal(command.action, "unpublish");
    assert.equal(command.expected_revision, 1);
    server = { revision: 2, snapshot: null };
    return Response.json(server);
  });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root"));
  const settle = async (fn = () => {}) =>
    act(async () => {
      fn();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  const button = (text) =>
    [...document.querySelectorAll("button")].find((node) => node.textContent === text);
  try {
    await settle(() =>
      root.render(
        createElement(PublishedPreview, {
          session: { pageId: id, snapshot: () => ({ title: "Text-only Page" }) },
        }),
      ),
    );
    assert.equal(button("Prepare preview"), undefined);
    assert.equal(calls.length, 1);

    const preparedImage = document.querySelector("img[alt='Exact image that will be published']");
    assert.ok(preparedImage);
    assert.equal(
      preparedImage.getAttribute("src"),
      `data:image/png;base64,${Buffer.from("test raster").toString("base64")}`,
      "the viewer CSP allows the exact prepared bytes as a data image",
    );
    assert.equal(calls.length, 1, "preparing is local, not a publication or upload");
    await settle(() => button("Publish preview").click());
    assert.equal(calls.length, 3);
    assert.ok(document.body.textContent.includes("Preview published."));
    assert.equal(document.querySelector(".preview-confetti")?.getAttribute("aria-hidden"), "true");
    assert.equal(
      document.querySelector("img[alt='Currently published preview']").getAttribute("src"),
      `/p/${id}/preview.png?v=1`,
    );
    assert.equal(
      button("Update preview"),
      undefined,
      "publishing again requires preparing a fresh image",
    );
    await settle(() => button("Remove public preview").click());
    assert.equal(calls.length, 3);
    await settle(() => button("Remove preview").click());
    assert.equal(calls.length, 4);
    assert.ok(document.body.textContent.includes("Preview removed."));
    assert.equal(document.querySelector(".preview-confetti"), null);
    assert.equal(document.querySelector("img[alt='Currently published preview']"), null);
    assert.equal(
      document.querySelector("select"),
      null,
      "a cover is optional, not a separate template",
    );
    assert.equal(
      document.querySelector(".preview-layout"),
      null,
      "a text card has no layout choice",
    );
    await settle(() => {
      const input = document.querySelector("input[type='file']");
      Object.defineProperty(input, "files", {
        value: [new File(["cover"], "cover.png", { type: "image/png" })],
      });
      input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    assert.equal(
      document.querySelector("img[alt='Exact image that will be published']").getAttribute("src"),
      `data:image/png;base64,${Buffer.from("cover:cover.png").toString("base64")}`,
    );
    assert.equal(
      calls.length,
      4,
      "choosing a cover previews it locally without uploading or publishing",
    );
    assert.equal(button("Publish preview").disabled, false);
    assert.equal(document.querySelector(".preview-cover-heading small").textContent, "cover.png");
    const layoutInput = (value) =>
      document.querySelector(`.preview-layout input[type='radio'][value='${value}']`);
    assert.equal(document.querySelector(".preview-layout legend").textContent, "Cover layout");
    assert.equal(layoutInput("fill").checked, true, "a new upload starts filling the card");
    assert.equal(layoutInput("fit").closest("label").textContent, "Fit");
    assert.equal(layoutInput("fill").closest("label").textContent, "Fill");
    assert.equal(layoutInput("caption").closest("label").textContent, "Caption");
    assert.equal(lastDraft.layout, "fill");
    await settle(() => layoutInput("caption").click());
    const coverSrc = document.querySelector(".published-preview-image").src;
    const footerBeforeEdit = document.querySelector(".published-preview-footer").textContent;
    const renderIndicator = document.querySelector(".preview-render-indicator");
    const description = document.querySelector("textarea");
    const setDescription = (value) => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set.call(
        description,
        value,
      );
      description.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    };
    holdRenders = true;
    await settle(() => setDescription("First edit"));
    assert.equal(pending.length, 1);
    assert.equal(description.disabled, false, "typing continues during rendering");
    assert.equal(document.querySelector(".published-preview-footer").textContent, footerBeforeEdit);
    assert.equal(document.querySelector(".preview-render-indicator"), renderIndicator);
    assert.equal(renderIndicator.textContent, "Updating preview");
    assert.equal(document.querySelector(".published-preview-image").src, coverSrc);
    assert.equal(
      button("Publish preview").disabled,
      true,
      "the old render cannot be published with new text",
    );
    await settle(() => setDescription(""));
    assert.equal(pending.length, 2);
    assert.equal(pending[0].signal.aborted, true);
    assert.equal(pending[1].draft.description, "");
    await settle(() => pending[1].resolve());
    assert.equal(document.querySelector(".preview-render-indicator"), renderIndicator);
    assert.equal(renderIndicator.textContent, "");
    assert.equal(button("Publish preview").disabled, false);
    assert.equal(document.querySelector(".published-preview-image").src, coverSrc);
    await settle(() => pending[0].resolve());
    assert.equal(
      document.querySelector(".published-preview-image").src,
      coverSrc,
      "late renders cannot restore the removed description",
    );
    assert.equal(document.querySelector(".preview-cover-heading small").textContent, "cover.png");
    assert.equal(calls.length, 4, "text edits stay local");
    holdRenders = false;
    await settle(() => button("Title").click());
    assert.equal(
      document.querySelector("img[alt='Exact image that will be published']").getAttribute("src"),
      `data:image/png;base64,${Buffer.from("test raster").toString("base64")}`,
    );
    assert.equal(calls.length, 4, "removing the cover also stays a local preview");
    await settle(() =>
      document
        .querySelector("input[type=file]")
        .dispatchEvent(new dom.window.Event("change", { bubbles: true })),
    );
    assert.equal(layoutInput("fill").checked, true);
    await settle(() => layoutInput("caption").click());
    assert.equal(layoutInput("caption").checked, true);
    assert.equal(
      lastDraft.layout,
      "caption",
      "the author sees the caption raster before publishing",
    );
    await settle(() => button("Publish preview").click());
    assert.equal(
      calls.length,
      7,
      "publish uploads the source cover, composed card, then the snapshot",
    );
    assert.deepEqual(server.snapshot.cover, { asset_id: coverAsset, name: "cover.png" });
    assert.equal(document.querySelector(".preview-confetti"), null, "republish stays quiet");
    assert.equal(server.snapshot.layout, "caption");
    await settle(() =>
      root.render(
        createElement(PublishedPreview, {
          key: "reopened",
          session: { pageId: id, snapshot: () => ({ title: "Text-only Page" }) },
        }),
      ),
    );
    assert.equal(document.querySelector(".preview-cover-heading small").textContent, "cover.png");
    assert.equal(document.querySelector(".preview-confetti"), null, "reopening stays quiet");
    assert.equal(layoutInput("caption").checked, true, "reopening restores the stored layout");
    await settle(() => button("Title").click());
    assert.equal(button("Saved").getAttribute("aria-pressed"), "false");
    await settle(() => button("Saved").click());
    assert.equal(button("Saved").getAttribute("aria-pressed"), "true");
    assert.equal(button("Update preview"), undefined);
    assert.equal(layoutInput("caption").checked, true);
    const reopenedDescription = document.querySelector("textarea");
    const editReopened = (value) => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value").set.call(
        reopenedDescription,
        value,
      );
      reopenedDescription.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    };
    renderError = "Could not load cover";
    await settle(() => editReopened("Keep this draft"));
    assert.equal(reopenedDescription.disabled, false);
    assert.equal(reopenedDescription.value, "Keep this draft");
    assert.ok(button("Retry preview"));
    assert.equal(button("Reload settings"), undefined);
    renderError = null;
    await settle(() => button("Retry preview").click());
    assert.equal(
      document.querySelector(".published-preview-image").src,
      `data:image/png;base64,${Buffer.from("cover:cover.pngKeep this draft").toString("base64")}`,
    );
    await settle(() => button("Update preview").click());
    assert.equal(
      calls.length,
      10,
      "reopening and editing reuses the saved cover without uploading it again",
    );
    assert.equal(server.snapshot.description, "Keep this draft");
    assert.equal(document.querySelector(".preview-confetti"), null, "updates stay quiet");
    assert.deepEqual(server.snapshot.cover, { asset_id: coverAsset, name: "cover.png" });
    uploadFails = true;
    await settle(() => editReopened("Keep the cover after a failed upload"));
    const failedUploadImage = document.querySelector(".published-preview-image").src;
    await settle(() => button("Update preview").click());
    assert.equal(document.querySelector(".published-preview-image").src, failedUploadImage);
    assert.ok(document.querySelector("[role='alert']").textContent.includes("Upload unavailable"));
    assert.equal(document.querySelector(".preview-confetti"), null);
    assert.equal(button("Update preview").disabled, true);
    assert.ok(button("Reload settings"));
    assert.equal(
      document.querySelector(".preview-card figcaption").textContent.includes("Ready to publish"),
      false,
    );
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});

test("when projectId is set, published image and link use /project/<projectId> while API calls target session.pageId", async (t) => {
  const dom = new JSDOM("<div id='root'></div>", { url: "https://pages.invalid" });
  const saved = new Map();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
    renderPreviewForTest: () => new Blob(["project raster"], { type: "image/png" }),
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  const calls = [];
  const pageId = "12345678-1234-4123-8123-123456789abc";
  const projectId = "prj_3b160b47-6df1-4983-81eb-489ca5a26812";
  const asset = "a".repeat(64);
  let server = { revision: 0, snapshot: null };
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method ?? "GET" });
    if (String(url).endsWith("/assets")) {
      return Response.json({
        asset_id: asset,
        url: `/api/pages/${pageId}/assets/${asset}`,
        mime_type: "image/png",
      });
    }
    const command = options.body ? JSON.parse(options.body) : null;
    if (!command) return Response.json(server);
    server = {
      revision: server.revision + 1,
      snapshot: {
        title: command.title,
        description: command.description,
        cover: command.cover,
        layout: command.layout,
        asset_id: asset,
        published_at: "2026-11-14T12:00:00Z",
      },
    };
    return Response.json(server);
  });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root"));
  const settle = async (fn = () => {}) =>
    act(async () => {
      fn();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  const button = (text) =>
    [...document.querySelectorAll("button")].find((node) => node.textContent === text);
  try {
    await settle(() =>
      root.render(
        createElement(PublishedPreview, {
          session: { pageId, snapshot: () => ({ title: "Project Overview" }) },
          projectId,
        }),
      ),
    );

    await settle(() => button("Publish preview").click());
    assert.ok(document.querySelector(".preview-confetti"), "Projects celebrate first publication");
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url}`),
      [
        `GET /api/link-preview?page=${pageId}`,
        `POST /api/pages/${pageId}/assets`,
        `POST /api/link-preview?page=${pageId}`,
      ],
    );
    const img = document.querySelector("img[alt='Currently published preview']");
    const link = document.querySelector("a[aria-label='Open published image']");
    assert.equal(img?.getAttribute("src"), `/project/${projectId}/preview.png?v=1`);
    assert.equal(link?.getAttribute("href"), `/project/${projectId}/preview.png?v=1`);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
});
