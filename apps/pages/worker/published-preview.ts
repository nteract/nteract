// An owner's explicitly published envelope. Never derive this from live content.
// One atomic host record contains the snapshot and its last mutation receipt.
// Images are immutable, Page-local uploads; only the selected one is disclosed.
import { HttpError, authenticate, readJson, requireWrite } from "./auth.ts";
import { pageState } from "./access.ts";
import { validPageId } from "./registration.ts";
import { imageAssetKey, readImageBody, inspectImage } from "./image-assets.ts";
import { validAssetId } from "../shared/image-assets.ts";
import { PRODUCT_NAME } from "../shared/product.ts";
import { publishedLinkDescription } from "../shared/preview-description.ts";
import { PREVIEW_LAYOUTS } from "../shared/preview-layouts.ts";
import { isProjectId } from "../shared/routes.ts";
import { resolveDeploymentBrand } from "./deployment-brand.ts";
import { withTimeout } from "./catalog-index.ts";
import { resolveProjectContent, type ProjectContentEnv } from "./project-content.ts";
import {
  escapeHtml,
  renderMetaTags,
  socialCard,
  socialCardTags,
  socialCardUrl,
} from "./site-tags.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesDurableObjectStorage = import("../types/pages.d.ts").PagesDurableObjectStorage;
export type PagesDurableObjectStub = import("../types/pages.d.ts").PagesDurableObjectStub;
export type PagesR2Bucket = import("../types/pages.d.ts").PagesR2Bucket;
export type PageMetadataRecord = import("./authz.ts").PageMetadataRecord;
export type SocialCardDescriptor = import("./site-tags.ts").SocialCardDescriptor;
export type AssetsFetcher = import("./site-tags.ts").AssetsFetcher;
export type PreviewLayout = import("../shared/preview-layouts.ts").PreviewLayout;
export type PreviewCover = { asset_id: string; name: string };
export type PublishedPreviewSnapshot = {
  title: string;
  description: string;
  author: string;
  asset_id: string;
  cover: PreviewCover | null;
  layout: PreviewLayout;
  mime_type: string;
  width: number;
  height: number;
  owner: string;
  lifecycle_revision: number;
  published_at: string;
};
export type PublicationState = {
  name: "published" | "unpublished";
  revision: number;
  snapshot: PublishedPreviewSnapshot | null;
  receipt?: { nonce: string; fingerprint: string };
};
export type PreviewCommand = {
  action?: unknown;
  nonce?: unknown;
  expected_revision?: unknown;
  title?: unknown;
  description?: unknown;
  author?: unknown;
  asset_id?: unknown;
  cover?: { asset_id?: unknown; name?: unknown } | null;
  layout?: unknown;
};
export type PublishedPreviewPublic = {
  revision: number;
  title: string;
  description: string;
  author?: string;
  asset_id: string;
  mime_type: string;
  width?: number;
  height?: number;
  published_at: string;
};
export type PublicationHostRecord = PageMetadataRecord & {
  pageId: string;
  owner: string;
  lifecycleRevision?: number;
};
export type PublicationHost = {
  ctx: { storage: PagesDurableObjectStorage & { sync: () => Promise<void> } };
  env: PagesEnv;
  pendingLifecycle?: unknown;
};
export type NamedNamespace = { getByName: (name: string) => PagesDurableObjectStub };

export const PREVIEW_KEY = "host/published-preview";
export const PREVIEW_READ = "/internal/published-preview";
export const PREVIEW_MANAGE = "/internal/published-preview/manage";

const initial = (): PublicationState => ({ name: "unpublished", revision: 0, snapshot: null });
const unavailable = () => new HttpError(404, "Preview unavailable", "preview_unavailable");
const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

const reply = (body: unknown) => Response.json(body, { headers });

export function publishedSnapshot(
  record: PublicationHostRecord | null | undefined,
  publication: PublicationState | null | undefined,
): PublishedPreviewSnapshot | null {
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

/**
 * Pure publication transition. Stale writers never restore a withdrawn image.
 * Persistence is one atomic put, followed by the host durability barrier. A
 * lost reply retries that exact record; older nonces fail the revision fence.
 */
export function publicationTransition(
  state: PublicationState,
  command: PreviewCommand,
  snapshot: PublishedPreviewSnapshot | null,
): PublicationState {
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

export function previewFields(command: PreviewCommand): {
  title: string;
  description: string;
  author: string;
  asset_id: string;
  cover: PreviewCover | null;
  layout: PreviewLayout;
} {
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
  if (typeof layout !== "string" || !PREVIEW_LAYOUTS.includes(layout as PreviewLayout))
    throw new HttpError(400, "Use fit, fill or caption for the card layout");
  if (layout !== "caption" && cover == null)
    throw new HttpError(400, "A visual-only card needs a cover");
  const validatedCover =
    cover == null
      ? null
      : {
          asset_id: cover.asset_id as string,
          name: cover.name as string,
        };
  return {
    title: title.trim(),
    description: description.trim(),
    author: typeof command.author === "string" ? command.author.trim() : "",
    asset_id,
    cover: validatedCover,
    layout: layout as PreviewLayout,
  };
}

/**
 * Called only inside the Page's serial queue. No anonymous caller reaches
 * identify(), invitation claiming, live document reads or the private card.
 */
export async function publicationHost(host: PublicationHost, request: Request): Promise<Response> {
  const record = (await host.ctx.storage.get("host/document")) as PublicationHostRecord | undefined;
  if (
    !record ||
    pageState(record) !== "active" ||
    host.pendingLifecycle ||
    (await host.ctx.storage.get("host/creation"))
  )
    throw unavailable();
  const state =
    ((await host.ctx.storage.get(PREVIEW_KEY)) as PublicationState | undefined) ?? initial();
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
  const command = rawCommand as PreviewCommand;

  const view = (value: PublicationState) => {
    const snap = publishedSnapshot(record, value);
    return {
      revision: value.revision,
      // A published Page's HTML names its approved image. The editor also
      // needs the deployment default after removal or client navigation.
      default_image: socialCardUrl("", socialCard(host.env)),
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
    const assets = host.env.PAGES_ASSETS as PagesR2Bucket | undefined;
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

export async function readPublishedPreview(
  env: PagesEnv,
  pageId: string,
  timeoutMs: number = 2000,
): Promise<PublishedPreviewPublic | null> {
  if (!validPageId(pageId)) return null;
  const pages = env.PAGES as NamedNamespace;
  const response = await withTimeout(
    pages
      .getByName(pageId)
      .fetch(new Request(`https://pages.internal${PREVIEW_READ}`, { method: "POST" })),
    timeoutMs,
    "Preview check timed out",
  );
  if (response.status >= 500) throw new HttpError(503, "Preview temporarily unavailable");
  return response.ok ? (response.json() as Promise<PublishedPreviewPublic>) : null;
}

export type PublishedProjectPreview = {
  pageId: string;
  preview: PublishedPreviewPublic;
};
export type PreviewRoutePrefix = "p" | "project";

export async function readPublishedProjectPreview(
  env: PagesEnv,
  projectId: string,
  timeoutMs: number = 2000,
): Promise<PublishedProjectPreview | null> {
  if (!isProjectId(projectId)) return null;
  if (!env.PROJECTS || !env.CATALOGS || !env.PAGES) return null;
  const deadline = Date.now() + timeoutMs;
  const controller = new AbortController();
  let target: Record<string, unknown>;
  try {
    target = await withTimeout(
      resolveProjectContent(env as ProjectContentEnv, { project_id: projectId }, controller.signal),
      timeoutMs,
      "Project preview check timed out",
    );
  } catch {
    controller.abort();
    return null;
  }
  const pageId = typeof target.page_id === "string" ? target.page_id : "";
  if (!validPageId(pageId)) return null;
  const remaining = deadline - Date.now();
  if (remaining <= 0) return null;
  const preview = await readPublishedPreview(env, pageId, remaining);
  return preview ? { pageId, preview } : null;
}

const routePreviewImageUrl = (
  origin: string,
  prefix: PreviewRoutePrefix,
  id: string,
  revision: number | string,
): string => `${origin}/${prefix}/${id}/preview.png?v=${revision}`;

export const previewImageUrl = (
  origin: string,
  pageId: string,
  revision: number | string,
): string => routePreviewImageUrl(origin, "p", pageId, revision);

export const projectPreviewImageUrl = (
  origin: string,
  projectId: string,
  revision: number | string,
): string => routePreviewImageUrl(origin, "project", projectId, revision);

export function previewDescription(
  preview: PublishedPreviewPublic | null | undefined,
  fallback = "Open this Page. Sign in to check your access.",
): string {
  if (!preview) return fallback;
  return publishedLinkDescription(preview);
}

/**
 * The tags for `/p/<pageId>` or `/project/<projectId>`. `card` is
 * socialCard(env), shown when there is no published snapshot.
 */
export function previewTags(
  origin: string,
  card: SocialCardDescriptor,
  publicId: string,
  preview: PublishedPreviewPublic | null | undefined,
  brandName: string | null = null,
  routePrefix: PreviewRoutePrefix = "p",
): string {
  const title = preview?.title ?? PRODUCT_NAME;
  const description = previewDescription(preview, card.description);
  const tags = {
    "og:type": "article",
    "og:site_name": brandName ?? (preview ? null : PRODUCT_NAME),
    "og:title": title,
    "og:description": description,
    "og:url": `${origin}/${routePrefix}/${publicId}`,
    "twitter:title": title,
    "twitter:description": description,
    // Without a snapshot there is no Page image to show, and the caller may
    // not even be able to read the Page: the deployment's card stands in.
    ...(preview
      ? snapshotImageTags(origin, routePrefix, publicId, preview, title)
      : socialCardTags(origin, card)),
  };
  return renderMetaTags(description, tags);
}

function snapshotImageTags(
  origin: string,
  routePrefix: PreviewRoutePrefix,
  publicId: string,
  preview: PublishedPreviewPublic,
  title: string,
) {
  const url = routePreviewImageUrl(origin, routePrefix, publicId, preview.revision);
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

async function renderPublicPreviewResponse(
  request: Request,
  env: PagesEnv,
  routePrefix: PreviewRoutePrefix,
  publicId: string,
  assetPageId: string | null,
  preview: PublishedPreviewPublic | null,
  file: string | null | undefined,
  fallback?: (() => Promise<Response> | Response) | undefined,
): Promise<Response> {
  if (!preview && !file && fallback) return fallback();
  const configuredOrigin =
    typeof env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN === "string" ? env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN : "";
  const origin = new URL(configuredOrigin || request.url).origin;
  if (file) {
    if (
      !preview ||
      !assetPageId ||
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
              image_url: routePreviewImageUrl(origin, routePrefix, publicId, preview.revision),
              published_at: preview.published_at,
            }),
        { headers: { ...headers, "content-type": "application/json" } },
      );
    const bucket = env.PAGES_ASSETS as PagesR2Bucket | undefined;
    const object = await bucket?.get(imageAssetKey(assetPageId, preview.asset_id));
    if (!object) return new Response(null, { status: 404, headers });
    return new Response(request.method === "HEAD" ? null : object.body, {
      headers: { ...headers, "content-type": preview.mime_type },
    });
  }
  // Fetch the canonical shell asset. celld redirects /index.html to /;
  // passing that redirect through would send every Page link to the library.
  const assets = env.ASSETS as AssetsFetcher;
  const shell = await assets.fetch(new Request(new URL("/", request.url)));
  if (!shell.ok) return shell;
  const brand = resolveDeploymentBrand({ PAGES_BRAND_NAME: env.PAGES_BRAND_NAME });
  const tags = previewTags(origin, socialCard(env), publicId, preview, brand.name, routePrefix);
  const html = (await shell.text())
    .replace(
      /<title>[^<]*<\/title>/,
      () =>
        `<title>${preview ? `${escapeHtml(preview.title)} · ` : ""}${escapeHtml(PRODUCT_NAME)}</title>`,
    )
    .replace("</head>", () => `${tags}\n</head>`);
  const outputHeaders = new Headers(shell.headers);
  for (const name of ["content-length", "content-encoding", "etag", "last-modified"])
    outputHeaders.delete(name);
  for (const [name, value] of Object.entries(headers)) outputHeaders.set(name, value);
  return new Response(request.method === "HEAD" ? null : html, { headers: outputHeaders });
}

/**
 * Public routes expose only the approved snapshot, even to a signed-in owner.
 * A generic shell for missing/private Pages does not confirm their existence.
 */
export async function publicPreviewResponse(
  request: Request,
  env: PagesEnv,
  pageId: string,
  file: string | null | undefined,
  fallback?: (() => Promise<Response> | Response) | undefined,
): Promise<Response> {
  if (!["GET", "HEAD"].includes(request.method))
    return new Response(null, { status: 405, headers: { ...headers, allow: "GET, HEAD" } });
  const preview = await readPublishedPreview(env, pageId).catch(() => null);
  return renderPublicPreviewResponse(request, env, "p", pageId, pageId, preview, file, fallback);
}

/**
 * Public Project routes resolve projectId -> pageId inside the Worker/DO
 * boundary and emit only `/project/<projectId>` URLs externally.
 */
export async function publicProjectPreviewResponse(
  request: Request,
  env: PagesEnv,
  projectId: string,
  file: string | null | undefined,
  fallback?: (() => Promise<Response> | Response) | undefined,
): Promise<Response> {
  if (!["GET", "HEAD"].includes(request.method))
    return new Response(null, { status: 405, headers: { ...headers, allow: "GET, HEAD" } });
  const resolved = await readPublishedProjectPreview(env, projectId).catch(() => null);
  return renderPublicPreviewResponse(
    request,
    env,
    "project",
    projectId,
    resolved?.pageId ?? null,
    resolved?.preview ?? null,
    file,
    fallback,
  );
}
