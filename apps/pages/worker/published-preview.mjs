// @ts-check
// An owner's explicitly published envelope. Never derive this from live content.
// One atomic host record contains the snapshot and its last mutation receipt.
// Images are immutable, Page-local uploads; only the selected one is disclosed.
import { HttpError, authenticate, readJson, requireWrite } from "./auth.mjs";
import { pageState } from "./access.mjs";
import { validPageId } from "./registration.mjs";
import { imageAssetKey, readImageBody, inspectImage } from "./image-assets.mjs";
import { validAssetId } from "../shared/image-assets.mjs";
import { PRODUCT_NAME } from "../shared/product.mjs";
import { PREVIEW_LAYOUTS } from "../shared/preview-layouts.mjs";
import { withTimeout } from "./catalog-index.mjs";
import { escapeHtml, renderMetaTags, socialCard, socialCardTags } from "./site-tags.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesEnv} PagesEnv
 * @typedef {import("../types/pages.d.ts").PagesDurableObjectStorage} PagesDurableObjectStorage
 * @typedef {import("../types/pages.d.ts").PagesDurableObjectStub} PagesDurableObjectStub
 * @typedef {import("../types/pages.d.ts").PagesR2Bucket} PagesR2Bucket
 * @typedef {import("./authz.mjs").PageMetadataRecord} PageMetadataRecord
 * @typedef {import("./site-tags.mjs").SocialCardDescriptor} SocialCardDescriptor
 * @typedef {import("./site-tags.mjs").AssetsFetcher} AssetsFetcher
 * @typedef {"caption" | "fill"} PreviewLayout
 * @typedef {{ asset_id: string; name: string }} PreviewCover
 * @typedef {{
 *   title: string;
 *   description: string;
 *   author: string;
 *   asset_id: string;
 *   cover: PreviewCover | null;
 *   layout: PreviewLayout;
 *   mime_type: string;
 *   width: number;
 *   height: number;
 *   owner: string;
 *   lifecycle_revision: number;
 *   published_at: string;
 * }} PublishedPreviewSnapshot
 * @typedef {{
 *   name: "published" | "unpublished";
 *   revision: number;
 *   snapshot: PublishedPreviewSnapshot | null;
 *   receipt?: { nonce: string; fingerprint: string };
 * }} PublicationState
 * @typedef {{
 *   action?: unknown;
 *   nonce?: unknown;
 *   expected_revision?: unknown;
 *   title?: unknown;
 *   description?: unknown;
 *   author?: unknown;
 *   asset_id?: unknown;
 *   cover?: { asset_id?: unknown; name?: unknown } | null;
 *   layout?: unknown;
 * }} PreviewCommand
 * @typedef {{
 *   revision: number;
 *   title: string;
 *   description: string;
 *   author?: string;
 *   asset_id: string;
 *   mime_type: string;
 *   width?: number;
 *   height?: number;
 *   published_at: string;
 * }} PublishedPreviewPublic
 * @typedef {PageMetadataRecord & {
 *   pageId: string;
 *   owner: string;
 *   lifecycleRevision?: number;
 * }} PublicationHostRecord
 * @typedef {{
 *   ctx: { storage: PagesDurableObjectStorage & { sync: () => Promise<void> } };
 *   env: PagesEnv;
 *   pendingLifecycle?: unknown;
 * }} PublicationHost
 * @typedef {{ getByName: (name: string) => PagesDurableObjectStub }} NamedNamespace
 */

export const PREVIEW_KEY = "host/published-preview";
export const PREVIEW_READ = "/internal/published-preview";
export const PREVIEW_MANAGE = "/internal/published-preview/manage";
/** @returns {PublicationState} */
const initial = () => ({ name: "unpublished", revision: 0, snapshot: null });
const unavailable = () => new HttpError(404, "Preview unavailable", "preview_unavailable");
const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
/** @param {unknown} body */
const reply = (body) => Response.json(body, { headers });

/**
 * @param {PublicationHostRecord | null | undefined} record
 * @param {PublicationState | null | undefined} publication
 * @returns {PublishedPreviewSnapshot | null}
 */
export function publishedSnapshot(record, publication) {
  const snapshot = publication?.snapshot;
  return record &&
    pageState(record) === "active" &&
    publication?.name === "published" &&
    snapshot &&
    snapshot.owner === record.owner &&
    snapshot.lifecycle_revision === (record.lifecycleRevision ?? 0)
    ? snapshot
    : null;
}

/** Pure publication transition. Stale writers never restore a withdrawn image.
 * Persistence is one atomic put, followed by the host durability barrier. A
 * lost reply retries that exact record; older nonces fail the revision fence.
 * @param {PublicationState} state
 * @param {PreviewCommand} command
 * @param {PublishedPreviewSnapshot | null} snapshot
 * @returns {PublicationState}
 */
export function publicationTransition(state, command, snapshot) {
  if (command.action !== "publish" && command.action !== "unpublish")
    throw new HttpError(400, "Use publish or unpublish");
  if (typeof command.nonce !== "string" || !/^[a-zA-Z0-9_-]{16,80}$/.test(command.nonce))
    throw new HttpError(400, "A mutation nonce is required");
  const fingerprint = JSON.stringify([
    command.action,
    command.expected_revision,
    command.title,
    command.description,
    command.asset_id,
    command.cover?.asset_id,
    command.cover?.name,
    ...(command.author === undefined ? [] : [command.author]),
    // Named, so a layout can never read as the optional author before it.
    ...(command.layout === undefined ? [] : [{ layout: command.layout }]),
  ]);
  if (state.receipt?.nonce === command.nonce) {
    if (state.receipt.fingerprint !== fingerprint)
      throw new HttpError(409, "This nonce was used for another preview");
    return state;
  }
  if (
    typeof command.expected_revision !== "number" ||
    !Number.isSafeInteger(command.expected_revision) ||
    command.expected_revision !== state.revision
  )
    throw new HttpError(409, "Preview changed. Reload before publishing.", "preview_conflict");
  return {
    name: command.action === "publish" ? "published" : "unpublished",
    revision: state.revision + 1,
    snapshot: command.action === "publish" ? snapshot : null,
    receipt: { nonce: command.nonce, fingerprint },
  };
}

/**
 * @param {PreviewCommand} command
 * @returns {{
 *   title: string;
 *   description: string;
 *   author: string;
 *   asset_id: string;
 *   cover: PreviewCover | null;
 *   layout: PreviewLayout;
 * }}
 */
export function previewFields(command) {
  const { title, description, asset_id } = command;
  if (
    typeof title !== "string" ||
    !title.trim() ||
    title.length > 160 ||
    typeof description !== "string" ||
    description.length > 400 ||
    (command.author !== undefined &&
      (typeof command.author !== "string" || command.author.length > 120)) ||
    typeof asset_id !== "string" ||
    !validAssetId(asset_id)
  )
    throw new HttpError(
      400,
      "Use a title up to 160 characters, an author up to 120, a description up to 400, and a Page image",
    );
  const cover = command.cover;
  if (
    cover != null &&
    (typeof cover.asset_id !== "string" ||
      !validAssetId(cover.asset_id) ||
      typeof cover.name !== "string" ||
      cover.name.length > 1024)
  )
    throw new HttpError(400, "Use a Page image and filename for the cover");
  const layout = command.layout === undefined ? "caption" : command.layout;
  if (
    typeof layout !== "string" ||
    !PREVIEW_LAYOUTS.includes(/** @type {PreviewLayout} */ (layout))
  )
    throw new HttpError(400, "Use caption or fill for the card layout");
  if (layout === "fill" && cover == null)
    throw new HttpError(400, "Only an uploaded cover can fill the card");
  const validatedCover =
    cover == null
      ? null
      : {
          asset_id: /** @type {string} */ (cover.asset_id),
          name: /** @type {string} */ (cover.name),
        };
  return {
    title: title.trim(),
    description: description.trim(),
    author: typeof command.author === "string" ? command.author.trim() : "",
    asset_id,
    cover: validatedCover,
    layout: /** @type {PreviewLayout} */ (layout),
  };
}

/** Called only inside the Page's serial queue. No anonymous caller reaches
 * identify(), invitation claiming, live document reads or the private card.
 * @param {PublicationHost} host
 * @param {Request} request
 * @returns {Promise<Response>}
 */
export async function publicationHost(host, request) {
  const record = /** @type {PublicationHostRecord | undefined} */ (
    await host.ctx.storage.get("host/document")
  );
  if (
    !record ||
    pageState(record) !== "active" ||
    host.pendingLifecycle ||
    (await host.ctx.storage.get("host/creation"))
  )
    throw unavailable();
  const state =
    /** @type {PublicationState | undefined} */ (await host.ctx.storage.get(PREVIEW_KEY)) ??
    initial();
  // A previous mutation may have lost its durability-barrier response.
  // Reads never advertise that cached record until the barrier succeeds.
  await host.ctx.storage.sync();
  if (new URL(request.url).pathname === PREVIEW_READ) {
    const snapshot = publishedSnapshot(record, state);
    if (!snapshot) throw unavailable();
    return reply({
      revision: state.revision,
      title: snapshot.title,
      description: snapshot.description,
      author: snapshot.author ?? "",
      asset_id: snapshot.asset_id,
      mime_type: snapshot.mime_type,
      width: snapshot.width,
      height: snapshot.height,
      published_at: snapshot.published_at,
    });
  }
  const identity = await authenticate(request, host.env);
  if (identity.principal !== record.owner)
    throw new HttpError(403, "Only the Page owner can publish a preview");
  const rawCommand = await readJson(request);
  if (!rawCommand || typeof rawCommand !== "object" || Array.isArray(rawCommand))
    throw new HttpError(400, "Preview command required");
  const command = /** @type {PreviewCommand} */ (rawCommand);
  /** @param {PublicationState} value */
  const view = (value) => {
    const snap = publishedSnapshot(record, value);
    return {
      revision: value.revision,
      snapshot: snap
        ? {
            title: snap.title,
            description: snap.description,
            author: snap.author ?? "",
            asset_id: snap.asset_id,
            cover: snap.cover ?? null,
            layout: snap.layout ?? "caption",
            published_at: snap.published_at,
          }
        : null,
    };
  };
  if (command.action === "read") return reply(view(state));
  requireWrite(identity);
  // Validate the fence/nonce before reading any image bytes.
  let next = publicationTransition(state, command, null);
  if (next !== state && command.action === "publish") {
    const fields = previewFields(command);
    const assets = /** @type {PagesR2Bucket | undefined} */ (host.env.PAGES_ASSETS);
    const object = await assets?.get(imageAssetKey(record.pageId, fields.asset_id));
    if (!object) throw new HttpError(400, "Choose an uploaded image from this Page");
    const bytes = await readImageBody(new Response(object.body));
    const image = inspectImage(bytes);
    // Source covers stay private. Only the composed asset is served publicly.
    if (fields.cover) {
      const cover = await assets?.get(imageAssetKey(record.pageId, fields.cover.asset_id));
      if (!cover) throw new HttpError(400, "Choose an uploaded cover from this Page");
      inspectImage(await readImageBody(new Response(cover.body)));
    }
    next = publicationTransition(state, command, {
      ...fields,
      mime_type: image.mime_type,
      width: image.width,
      height: image.height,
      owner: record.owner,
      lifecycle_revision: record.lifecycleRevision ?? 0,
      published_at: new Date().toISOString(),
    });
  }
  await host.ctx.storage.put(PREVIEW_KEY, next);
  await host.ctx.storage.sync();
  return reply(view(next));
}

/**
 * @param {PagesEnv} env
 * @param {string} pageId
 * @param {number} [timeoutMs]
 * @returns {Promise<PublishedPreviewPublic | null>}
 */
export async function readPublishedPreview(env, pageId, timeoutMs = 2000) {
  if (!validPageId(pageId)) return null;
  const pages = /** @type {NamedNamespace} */ (env.PAGES);
  const response = await withTimeout(
    pages
      .getByName(pageId)
      .fetch(new Request(`https://pages.internal${PREVIEW_READ}`, { method: "POST" })),
    timeoutMs,
    "Preview check timed out",
  );
  if (response.status >= 500) throw new HttpError(503, "Preview temporarily unavailable");
  return response.ok ? /** @type {Promise<PublishedPreviewPublic>} */ (response.json()) : null;
}

/**
 * @param {string} origin
 * @param {string} pageId
 * @param {number | string} revision
 * @returns {string}
 */
export const previewImageUrl = (origin, pageId, revision) =>
  `${origin}/p/${pageId}/preview.png?v=${revision}`;

/**
 * @param {PublishedPreviewPublic | null | undefined} preview
 * @returns {string}
 */
export function previewDescription(preview) {
  if (!preview) return "Open this Page. Sign in to check your access.";
  return [preview.author && `by ${preview.author}`, preview.description]
    .filter(Boolean)
    .join(" · ");
}

/** The tags for `/p/<pageId>`. `card` is socialCard(env), shown when there
 * is no published snapshot.
 * @param {string} origin
 * @param {SocialCardDescriptor} card
 * @param {string} pageId
 * @param {PublishedPreviewPublic | null | undefined} preview
 * @returns {string}
 */
export function previewTags(origin, card, pageId, preview) {
  const title = preview?.title ?? PRODUCT_NAME;
  const description = previewDescription(preview);
  const tags = {
    "og:type": "article",
    "og:site_name": PRODUCT_NAME,
    "og:title": title,
    "og:description": description,
    "og:url": `${origin}/p/${pageId}`,
    "twitter:title": title,
    "twitter:description": description,
    // Without a snapshot there is no Page image to show, and the caller may
    // not even be able to read the Page: the deployment's card stands in.
    ...(preview ? snapshotImageTags(origin, pageId, preview, title) : socialCardTags(origin, card)),
  };
  return renderMetaTags(description, tags);
}

/**
 * @param {string} origin
 * @param {string} pageId
 * @param {PublishedPreviewPublic} preview
 * @param {string} title
 */
function snapshotImageTags(origin, pageId, preview, title) {
  const url = previewImageUrl(origin, pageId, preview.revision);
  return {
    "twitter:card": "summary_large_image",
    "og:image": url,
    "og:image:alt": title,
    "og:image:type": preview.mime_type,
    ...(preview.width &&
      preview.height && {
        "og:image:width": preview.width,
        "og:image:height": preview.height,
      }),
    "twitter:image": url,
    "twitter:image:alt": title,
  };
}

/** Public routes expose only the approved snapshot, even to a signed-in owner.
 * A generic shell for missing/private Pages does not confirm their existence.
 * @param {Request} request
 * @param {PagesEnv} env
 * @param {string} pageId
 * @param {string | null | undefined} file
 * @param {(() => Promise<Response> | Response) | undefined} [fallback]
 * @returns {Promise<Response>}
 */
export async function publicPreviewResponse(request, env, pageId, file, fallback) {
  if (!["GET", "HEAD"].includes(request.method))
    return new Response(null, { status: 405, headers: { ...headers, allow: "GET, HEAD" } });
  const preview = await readPublishedPreview(env, pageId).catch(() => null);
  if (!preview && !file && fallback) return fallback();
  const configuredOrigin =
    typeof env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN === "string" ? env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN : "";
  const origin = new URL(configuredOrigin || request.url).origin;
  if (file) {
    if (
      !preview ||
      (file === "preview.png" &&
        new URL(request.url).searchParams.get("v") !== String(preview.revision))
    )
      return new Response(null, { status: 404, headers });
    if (file === "preview.json")
      return new Response(
        request.method === "HEAD"
          ? null
          : JSON.stringify({
              title: preview.title,
              description: preview.description,
              author: preview.author ?? "",
              image_url: previewImageUrl(origin, pageId, preview.revision),
              published_at: preview.published_at,
            }),
        { headers: { ...headers, "content-type": "application/json" } },
      );
    const bucket = /** @type {PagesR2Bucket | undefined} */ (env.PAGES_ASSETS);
    const object = await bucket?.get(imageAssetKey(pageId, preview.asset_id));
    if (!object) return new Response(null, { status: 404, headers });
    return new Response(request.method === "HEAD" ? null : object.body, {
      headers: { ...headers, "content-type": preview.mime_type },
    });
  }
  // Fetch the canonical shell asset. celld redirects /index.html to /;
  // passing that redirect through would send every Page link to the library.
  const assets = /** @type {AssetsFetcher} */ (env.ASSETS);
  const shell = await assets.fetch(new Request(new URL("/", request.url)));
  if (!shell.ok) return shell;
  const html = (await shell.text())
    .replace(
      /<title>[^<]*<\/title>/,
      () =>
        `<title>${preview ? `${escapeHtml(preview.title)} · ` : ""}${escapeHtml(PRODUCT_NAME)}</title>`,
    )
    .replace("</head>", () => `${previewTags(origin, socialCard(env), pageId, preview)}\n</head>`);
  const outputHeaders = new Headers(shell.headers);
  for (const name of ["content-length", "content-encoding", "etag", "last-modified"])
    outputHeaders.delete(name);
  for (const [name, value] of Object.entries(headers)) outputHeaders.set(name, value);
  return new Response(request.method === "HEAD" ? null : html, { headers: outputHeaders });
}
