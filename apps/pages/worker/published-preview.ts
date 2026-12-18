// An owner's explicitly published envelope. Never derive this from live content.
// One atomic host record contains the snapshot and its last mutation receipt.
// Images are immutable, Page-local uploads; only the selected one is disclosed.
import { HttpError, authenticate, readJson, requireWrite } from "./auth.ts";
import { pageState } from "./access.ts";
import { validPageId } from "./registration.ts";
import { imageAssetKey, previewRecordKey, readImageBody, inspectImage } from "./image-assets.ts";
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

/**
 * What the public image route needs to serve a Page's published image without
 * asking its host. The Page host is the only writer: it writes the record when
 * a preview is published or a fill asks, and deletes it before any publication
 * change is stored. The record is a projection of the host's publication
 * state. Deleting it loses nothing; the next image request fills it again.
 */
export type PreviewRecord = PublishedPreviewPublic & { checked_at: number };
export { previewRecordKey };
/** A Project's content Page, as the public image route last resolved it. */
export type ProjectPreviewPointer = { page_id: string; checked_at: number };

export const projectPreviewPointerKey = (projectId: string): string =>
  `public-previews/project/${projectId}`;

/**
 * How a stored record or pointer is used, by the time since it was checked:
 * - fresh: served as it is.
 * - stale: served, and checked again behind the response.
 * - expired: checked before anything is served.
 * Every withdrawal deletes the record, so these bound only a delete that was
 * lost. The image then stays up until a check succeeds, and no longer than
 * PREVIEW_RECORD_MAX_MS when no check can.
 */
export const PREVIEW_RECORD_FRESH_MS = 60_000;
export const PREVIEW_RECORD_MAX_MS = 24 * 60 * 60_000;

export const previewRecordAge = (checkedAt: number, now: number): "fresh" | "stale" | "expired" => {
  const age = now - checkedAt;
  // A time in the future says nothing about when the record was checked.
  if (!(age >= 0) || age >= PREVIEW_RECORD_MAX_MS) return "expired";
  return age < PREVIEW_RECORD_FRESH_MS ? "fresh" : "stale";
};

async function storedJson(
  bucket: PagesR2Bucket,
  key: string,
): Promise<Record<string, unknown> | null> {
  const object = await bucket.get(key);
  if (!object) return null;
  try {
    const value: unknown = JSON.parse(await object.text());
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** The public envelope of a snapshot. It carries no owner or source cover. */
const publicPreview = (
  revision: number,
  snapshot: PublishedPreviewSnapshot,
): PublishedPreviewPublic => ({
  revision,
  title: snapshot.title,
  description: snapshot.description,
  author: snapshot.author ?? "",
  asset_id: snapshot.asset_id,
  mime_type: snapshot.mime_type,
  width: snapshot.width,
  height: snapshot.height,
  published_at: snapshot.published_at,
});

async function readPreviewRecord(
  bucket: PagesR2Bucket,
  pageId: string,
): Promise<PreviewRecord | null> {
  const value = await storedJson(bucket, previewRecordKey(pageId));
  return value &&
    typeof value.asset_id === "string" &&
    validAssetId(value.asset_id) &&
    typeof value.mime_type === "string" &&
    typeof value.revision === "number" &&
    typeof value.title === "string" &&
    typeof value.description === "string" &&
    typeof value.published_at === "string" &&
    typeof value.checked_at === "number"
    ? (value as PreviewRecord)
    : null;
}

const writePreviewRecord = (
  bucket: PagesR2Bucket,
  pageId: string,
  revision: number,
  snapshot: PublishedPreviewSnapshot,
) =>
  bucket.put(
    previewRecordKey(pageId),
    JSON.stringify({
      ...publicPreview(revision, snapshot),
      checked_at: Date.now(),
    } satisfies PreviewRecord),
  );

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
  const url = new URL(request.url);
  const assets = host.env.PAGES_ASSETS as PagesR2Bucket | undefined;
  // A fill is the public image route asking this host to bring the Page's
  // preview record up to date. It runs in the serial queue with every
  // publication change, so a fill never restores a withdrawn image.
  const fill = url.pathname === PREVIEW_READ && url.searchParams.has("fill");
  if (
    !record ||
    pageState(record) !== "active" ||
    host.pendingLifecycle ||
    (await host.ctx.storage.get("host/creation"))
  ) {
    if (fill && record) await assets?.delete(previewRecordKey(record.pageId));
    throw unavailable();
  }
  const state =
    ((await host.ctx.storage.get(PREVIEW_KEY)) as PublicationState | undefined) ?? initial();
  // A previous mutation may have lost its durability-barrier response.
  // Reads never advertise that cached record until the barrier succeeds.
  await host.ctx.storage.sync();
  if (url.pathname === PREVIEW_READ) {
    const snapshot = publishedSnapshot(record, state);
    if (fill) {
      // A failed write leaves the record as it was; the reply still answers.
      if (snapshot && assets)
        await writePreviewRecord(assets, record.pageId, state.revision, snapshot).catch(() => {});
      else await assets?.delete(previewRecordKey(record.pageId));
    }
    if (!snapshot) throw unavailable();
    return reply(publicPreview(state.revision, snapshot));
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
  // The record goes first. If the store below fails, the image route finds no
  // record and asks this host, which still answers from the stored state. If
  // the delete fails, so does the change: an unpublish is not reported done
  // while the record still serves the image.
  if (next !== state) await assets?.delete(previewRecordKey(record.pageId));
  await host.ctx.storage.put(PREVIEW_KEY, next);
  await host.ctx.storage.sync();
  const published = next !== state ? publishedSnapshot(record, next) : null;
  // Best effort: a failed write leaves no record, and the first image request fills it.
  if (published && assets)
    await writePreviewRecord(assets, record.pageId, next.revision, published).catch(() => {});
  return reply(view(next));
}

export async function readPublishedPreview(
  env: PagesEnv,
  pageId: string,
  timeoutMs: number = 2000,
  { fill = false }: { fill?: boolean } = {},
): Promise<PublishedPreviewPublic | null> {
  if (!validPageId(pageId)) return null;
  const pages = env.PAGES as NamedNamespace;
  const response = await withTimeout(
    pages.getByName(pageId).fetch(
      new Request(`https://pages.internal${PREVIEW_READ}${fill ? "?fill" : ""}`, {
        method: "POST",
      }),
    ),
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

/**
 * The Project's content Page, or null when the Project names none. Throws when
 * the lookup fails or runs out of time, so a caller can tell "no such Project"
 * from "could not find out".
 */
async function projectContentPage(
  env: PagesEnv,
  projectId: string,
  timeoutMs: number,
): Promise<string | null> {
  if (!isProjectId(projectId)) return null;
  if (!env.PROJECTS || !env.CATALOGS || !env.PAGES) return null;
  const controller = new AbortController();
  try {
    const target = await withTimeout(
      resolveProjectContent(env as ProjectContentEnv, { project_id: projectId }, controller.signal),
      timeoutMs,
      "Project preview check timed out",
    );
    return typeof target.page_id === "string" && validPageId(target.page_id)
      ? target.page_id
      : null;
  } catch (error) {
    controller.abort();
    if (error instanceof HttpError && error.status === 404) return null;
    throw error;
  }
}

export async function readPublishedProjectPreview(
  env: PagesEnv,
  projectId: string,
  timeoutMs: number = 2000,
): Promise<PublishedProjectPreview | null> {
  const deadline = Date.now() + timeoutMs;
  const pageId = await projectContentPage(env, projectId, timeoutMs).catch(() => null);
  if (!pageId) return null;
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
  preview: PublishedPreviewPublic | null,
  file: string | null | undefined,
  fallback?: (() => Promise<Response> | Response) | undefined,
): Promise<Response> {
  if (!preview && !file && fallback) return fallback();
  const configuredOrigin =
    typeof env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN === "string" ? env.NOTEBOOK_CLOUD_PUBLIC_ORIGIN : "";
  const origin = new URL(configuredOrigin || request.url).origin;
  if (file) {
    if (!preview || file !== "preview.json") return new Response(null, { status: 404, headers });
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

/** Holds work that outlives the response, such as `ctx.waitUntil`. */
export type Background = (work: Promise<unknown>) => void;

const imageHeaders = {
  "cache-control": "public, max-age=300",
  "x-content-type-options": "nosniff",
};
/** The lookup failed or timed out. The image may exist, so the caller should retry. */
const imageUnavailable = () =>
  new Response(null, { status: 503, headers: { ...headers, "retry-after": "1" } });

/**
 * Checks a stale value again. With something to hold the work, the stored
 * value answers now and the check runs behind the response. Otherwise the
 * check runs first and its answer is used; the stored value answers only
 * when the check fails.
 */
const recheck = <T>(
  background: Background | undefined,
  stored: T,
  check: () => Promise<T>,
): T | Promise<T> => {
  if (!background) return check().catch(() => stored);
  background(check().catch(() => {}));
  return stored;
};

/**
 * The Project's content Page for the image route: the stored pointer when
 * there is one, else a lookup that stores it. An old pointer is still used,
 * and resolved again behind the response.
 */
async function projectPreviewPage(
  env: PagesEnv,
  projectId: string,
  background: Background | undefined,
  timeoutMs: number = 2000,
): Promise<string | null> {
  const bucket = env.PAGES_ASSETS as PagesR2Bucket | undefined;
  if (!bucket) return projectContentPage(env, projectId, timeoutMs);
  const key = projectPreviewPointerKey(projectId);
  const resolve = async () => {
    const pageId = await projectContentPage(env, projectId, timeoutMs);
    try {
      if (pageId)
        await bucket.put(
          key,
          JSON.stringify({
            page_id: pageId,
            checked_at: Date.now(),
          } satisfies ProjectPreviewPointer),
        );
      else await bucket.delete(key);
    } catch {
      // The answer stands without the pointer. A pointer left behind is
      // resolved again when it is next read stale, and not used once expired.
    }
    return pageId;
  };
  const stored = await storedJson(bucket, key);
  if (
    !stored ||
    typeof stored.page_id !== "string" ||
    !validPageId(stored.page_id) ||
    typeof stored.checked_at !== "number"
  )
    return resolve();
  const age = previewRecordAge(stored.checked_at, Date.now());
  if (age === "expired") return resolve();
  if (age === "stale") return recheck<string | null>(background, stored.page_id, resolve);
  return stored.page_id;
}

/**
 * A Page's published preview, read from R2 alone when its preview record is
 * there. Without a record the Page host is asked once and writes it. Null
 * means nothing is published. Throws when neither the record nor the host
 * answers in time, so a caller never reports a published preview as missing.
 */
export async function storedPublishedPreview(
  env: PagesEnv,
  pageId: string,
  background?: Background,
  timeoutMs: number = 2000,
): Promise<PublishedPreviewPublic | null> {
  if (!validPageId(pageId)) return null;
  const bucket = env.PAGES_ASSETS as PagesR2Bucket | undefined;
  if (!bucket) return readPublishedPreview(env, pageId, timeoutMs);
  const ask = () => readPublishedPreview(env, pageId, timeoutMs, { fill: true });
  const read = async (): Promise<PublishedPreviewPublic | null> => {
    const stored = await readPreviewRecord(bucket, pageId);
    const age = stored ? previewRecordAge(stored.checked_at, Date.now()) : "expired";
    if (!stored || age === "expired") return ask();
    if (age === "stale") return recheck<PublishedPreviewPublic | null>(background, stored, ask);
    return stored;
  };
  return withTimeout(read(), timeoutMs, "Preview check timed out");
}

/**
 * A Project's published preview: its stored pointer, then the content Page's
 * record. Null and throwing mean what they do for a Page.
 */
export async function storedPublishedProjectPreview(
  env: PagesEnv,
  projectId: string,
  background?: Background,
  timeoutMs: number = 2000,
): Promise<PublishedPreviewPublic | null> {
  const deadline = Date.now() + timeoutMs;
  const pageId = await withTimeout(
    projectPreviewPage(env, projectId, background, timeoutMs),
    timeoutMs,
    "Project preview check timed out",
  );
  if (!pageId) return null;
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new HttpError(503, "Project preview check timed out");
  return storedPublishedPreview(env, pageId, background, remaining);
}

/**
 * A Page's published image. `?v=` only names a cache entry: any value gets
 * the current image.
 */
async function previewImageResponse(
  request: Request,
  env: PagesEnv,
  pageId: string,
  background: Background | undefined,
): Promise<Response> {
  const bucket = env.PAGES_ASSETS as PagesR2Bucket | undefined;
  if (!bucket) return new Response(null, { status: 404, headers });
  let record: PublishedPreviewPublic | null;
  let object: Awaited<ReturnType<PagesR2Bucket["get"]>> = null;
  try {
    record = await storedPublishedPreview(env, pageId, background);
    if (record) object = await bucket.get(imageAssetKey(pageId, record.asset_id));
  } catch {
    // The host or the bucket did not answer. Neither says the image is gone.
    return imageUnavailable();
  }
  if (!record || !object) return new Response(null, { status: 404, headers });
  if (request.method === "HEAD") void object.body?.cancel();
  return new Response(request.method === "HEAD" ? null : object.body, {
    headers: { ...imageHeaders, "content-type": record.mime_type },
  });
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
  background?: Background,
): Promise<Response> {
  if (!["GET", "HEAD"].includes(request.method))
    return new Response(null, { status: 405, headers: { ...headers, allow: "GET, HEAD" } });
  if (file === "preview.png") return previewImageResponse(request, env, pageId, background);
  const preview = await readPublishedPreview(env, pageId).catch(() => null);
  return renderPublicPreviewResponse(request, env, "p", pageId, preview, file, fallback);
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
  background?: Background,
): Promise<Response> {
  if (!["GET", "HEAD"].includes(request.method))
    return new Response(null, { status: 405, headers: { ...headers, allow: "GET, HEAD" } });
  if (file === "preview.png") {
    let pageId: string | null;
    try {
      pageId = await projectPreviewPage(env, projectId, background);
    } catch {
      return imageUnavailable();
    }
    return pageId
      ? previewImageResponse(request, env, pageId, background)
      : new Response(null, { status: 404, headers });
  }
  const resolved = await readPublishedProjectPreview(env, projectId).catch(() => null);
  return renderPublicPreviewResponse(
    request,
    env,
    "project",
    projectId,
    resolved?.preview ?? null,
    file,
    fallback,
  );
}
