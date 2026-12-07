// Grid card images: a raster of a Page's first screen, one per theme, drawn
// by the owner's own browser (viewer/card-capture.ts) and shown in the
// library grid in place of the JSON card (model/page-card.ts) when both
// were built from the same `card_hash`. The owner's library also redraws a
// stored image larger than a capture and uploads it through the same route,
// hash and theme (viewer/card-shrink.ts).
//
// Storage, in the Page assets bucket:
//
// - `pages/<id>/card/<card_hash>-<theme>.<ext>`: the image. `ext` is webp,
//   png or jpg; Safari has no WebP encoder, so its captures are PNG.
// - `pages/<id>/card.json`: the JSON card, whose `customMetadata` also holds
//   the image record: `image_hash`, `image_revision` and each theme's
//   extension (`light`, `dark`). One `get` answers the card and its image.
//   The card writer (page-card-writer.ts) owns the body and the card fields;
//   an upload owns the image fields. Each puts a new version fenced on the
//   etag of the version it read (`onlyIf`), copying the other's part from
//   it, and retries after a refusal, so neither drops the other's write.
//   An upload for a Page with no card yet creates the object with the body
//   `null`, which reads as no card.
// - `pages/<id>/card/latest`: the legacy pointer, an empty object whose
//   `customMetadata` holds the same record. A `card.json` without
//   `image_revision` is the legacy shape: readers fall back to the pointer,
//   and the next card write or upload copies its record into `card.json`.
//   Nothing writes the pointer; purge deletes it.
//
// The record references at most two images, one per theme. An upload for a
// new hash swaps the record, then attempts to delete the old images. Stale
// uploads and failed writes or deletes can leave unreferenced bytes. Purge
// scans at most four prefix-listing pages; it may not collect every orphan.
// Successful-swap cleanup is not fenced and can still race with key reuse.
//
// Who writes. The Page's writers, the owner and its editors, checked by the
// Page host's own policy (`authorizeCardImageUpload`, run inside the Page
// object), never D1. The record keeps each theme's uploader and whether it
// was the owner. For one hash an owner's theme stays: an editor's upload of
// it is refused, while the owner's replaces an editor's. The owner's capture
// reads a picture as stored only when the owner drew both themes, so it
// draws over an editor's. The check runs before the bytes are written; an
// editor's upload racing the owner's for one theme can still leave the
// editor's bytes under the owner's record. The
// host also requires the upload's hash to be the `card_hash` of its loaded
// document, so a capture of an older first screen is refused, and allows one
// upload per theme per minute for each writer. Each admitted upload gets the host's next
// revision, and the record refuses a swap to an older one (storeCardImage).
// The server can't check that the pixels match
// the content: that is the same trust as an image a writer inserts into the
// Page, and only people who can read the Page see it.
//
// Who reads. `GET /api/pages/:id/card-image/<hash>-<theme>.<ext>` decides
// access as page_cards does, on every request, without loading the Page's
// document (handleCardImage), and streams the object with a private,
// immutable cache header: the hash is in the URL. No object URL leaves the
// Worker. `page_cards` names an image only when the record's hash
// is the stored JSON card's and both themes exist.
import { authenticate, HttpError, errorResponse } from "./auth.ts";
import { cardKey } from "../model/page-card.ts";
import { validPageId } from "./registration.ts";
import { setResponseHeaders } from "./response-headers.ts";
import { inspectImage, readImageBody } from "./image-assets.ts";
import { CARD_IMAGE_MAX_BYTES } from "../shared/card-images.ts";
import { timingFor } from "./server-timing.ts";

export { CARD_IMAGE_MAX_BYTES };

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;
export type PagesIdentity = import("../types/pages.d.ts").PagesIdentity;
export type PagesR2Bucket = import("../types/pages.d.ts").PagesR2Bucket;
export type PagesR2Object = import("../types/pages.d.ts").PagesR2Object;
export type CardImageTheme = "light" | "dark";
export type CardImageExt = "webp" | "png" | "jpg";
export type CardR2Object = PagesR2Object & { httpEtag?: string };
export type CardR2Bucket = Omit<PagesR2Bucket, "head" | "get"> & {
  head(key: string): Promise<CardR2Object | null>;
  get(key: string, options?: Record<string, unknown>): Promise<CardR2Object | null>;
};
/** Who uploaded a theme. `principal` is null for an image stored before
 * uploads were recorded; those were all the owner's. */
export type CardImageUploader = { principal: string | null; owner: boolean };
export type CardImageRecord = {
  card_hash: string | null;
  revision: number;
  themes: Partial<Record<CardImageTheme, CardImageExt>>;
  uploaders: Partial<Record<CardImageTheme, CardImageUploader>>;
};
export type CardImageView = {
  card_hash: string;
  light: string;
  dark: string;
};
export type BucketMeasure = <T>(read: () => Promise<T>) => Promise<T>;

/** The largest side an upload may have. Captures are 640×480
 * (viewer/card-raster.ts); stored 1280×960 images stay readable until the
 * owner's library redraws them at 640×480 (viewer/card-shrink.ts). */
export const CARD_IMAGE_MAX_DIMENSION = 1600;

export const CARD_IMAGE_THEMES: readonly CardImageTheme[] = Object.freeze([
  "light" as const,
  "dark" as const,
]);
/** The shortest gap between two uploads of one theme of one Page. */
export const CARD_IMAGE_UPLOAD_GAP_MS = 60_000;
/** How long a reader's browser keeps an image. The URL names its hash, so a
 * kept copy is never stale; this only bounds how long a removed member's own
 * cache still holds one they already saw. */
export const CARD_IMAGE_MAX_AGE_S = 86_400;

const EXTENSIONS: Readonly<Record<string, CardImageExt>> = Object.freeze({
  "image/webp": "webp" as const,
  "image/png": "png" as const,
  "image/jpeg": "jpg" as const,
});

const MEDIA_TYPES: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(Object.entries(EXTENSIONS).map(([type, ext]) => [ext, type])),
);
const HASH = /^[0-9a-f]{64}$/;
/** One image's file name in its URL. The gateway answers this shape only. */
export const CARD_IMAGE_FILE = /^([0-9a-f]{64})-(light|dark)\.(webp|png|jpg)$/;
/** The Page host's storage key for its last card image revision. */
export const CARD_IMAGE_REVISION_KEY = "host/card-image-revision";
/** How many times a record swap re-reads after its put was refused. */
const RECORD_ATTEMPTS = 3;

export const validCardHash = (value: unknown): value is string =>
  typeof value === "string" && HASH.test(value);

export const validCardTheme = (value: unknown): value is CardImageTheme =>
  typeof value === "string" && (CARD_IMAGE_THEMES as readonly string[]).includes(value);

export const cardImagePrefix = (pageId: string): string => `pages/${pageId}/card/`;

export const cardImagePointerKey = (pageId: string): string => `${cardImagePrefix(pageId)}latest`;

export const cardImageKey = (pageId: string, hash: string, theme: string, ext: string): string =>
  `${cardImagePrefix(pageId)}${hash}-${theme}.${ext}`;

export const cardImageUrl = (pageId: string, hash: string, theme: string, ext: string): string =>
  `/api/pages/${pageId}/card-image/${hash}-${theme}.${ext}`;

/**
 * The upload's media type and extension. Refuses anything but a static
 * WebP, PNG or JPEG (inspectImage reads the container, so SVG, HTML or a
 * renamed file never passes), and anything larger than a card.
 */
export function inspectCardImage(bytes: Uint8Array): {
  mime_type: string;
  width: number;
  height: number;
  ext: CardImageExt;
} {
  if (bytes.byteLength > CARD_IMAGE_MAX_BYTES)
    throw new HttpError(413, "Card images must be 300 KB or smaller", "card_image_too_large");
  let inspected;
  try {
    inspected = inspectImage(bytes);
  } catch (error) {
    if ((error as { status?: number } | null | undefined)?.status === 415)
      throw new HttpError(415, "Use a WebP, PNG or JPEG card image", "invalid_card_image");
    throw error;
  }
  if (inspected.width > CARD_IMAGE_MAX_DIMENSION || inspected.height > CARD_IMAGE_MAX_DIMENSION)
    throw new HttpError(413, "Card image dimensions are too large", "card_image_too_large");
  return { ...inspected, ext: EXTENSIONS[inspected.mime_type] };
}

/**
 * `inspected`, when a claimed Content-Type agrees with the bytes.
 */
function matchesContentType<T extends { mime_type: string }>(
  inspected: T,
  contentType: string | null | undefined,
): T {
  const claimed = contentType?.split(";")[0].trim().toLowerCase();
  if (claimed && claimed !== "application/octet-stream" && claimed !== inspected.mime_type)
    throw new HttpError(415, "Image bytes do not match Content-Type", "invalid_card_image");
  return inspected;
}

/**
 * A record `{ card_hash, revision, themes, uploaders }` from its stored fields. A
 * theme whose extension isn't one this build writes counts as missing.
 */
function imageRecord(
  hash: unknown,
  revision: unknown,
  metadata: Record<string, string | undefined>,
): CardImageRecord {
  const themes: Partial<Record<CardImageTheme, CardImageExt>> = {};
  const uploaders: Partial<Record<CardImageTheme, CardImageUploader>> = {};
  for (const theme of CARD_IMAGE_THEMES) {
    const ext = metadata[theme];
    if (!ext || !MEDIA_TYPES[ext]) continue;
    themes[theme] = ext as CardImageExt;
    uploaders[theme] = {
      principal: metadata[`${theme}_by`] || null,
      owner: metadata[`${theme}_role`] !== "writer",
    };
  }
  const number = Number(revision);
  return {
    card_hash: validCardHash(hash) ? hash : null,
    revision: Number.isSafeInteger(number) && number > 0 ? number : 0,
    themes,
    uploaders,
  };
}

/**
 * The legacy pointer's record, or null.
 */
export async function readCardImagePointer(
  bucket: CardR2Bucket,
  pageId: string,
): Promise<CardImageRecord | null> {
  const object = await bucket.head(cardImagePointerKey(pageId));
  if (!object) return null;
  const metadata = object.customMetadata ?? {};
  return imageRecord(metadata.card_hash, metadata.revision, metadata);
}

/**
 * The image record a card object's `customMetadata` holds, or undefined
 * for the legacy shape (no object, or no `image_revision`), whose record is
 * the pointer's.
 */
export function cardImageRecordOf(
  metadata: Record<string, string | undefined> | null | undefined,
): CardImageRecord | undefined {
  if (typeof metadata?.image_revision !== "string") return undefined;
  return imageRecord(metadata.image_hash, metadata.image_revision, metadata);
}

/**
 * The `customMetadata` fields that store `record` (null: none).
 */
export function cardImageMetadata(record: CardImageRecord | null | undefined): {
  image_hash: string;
  image_revision: string;
  light: string;
  dark: string;
  light_by: string;
  dark_by: string;
  light_role: string;
  dark_role: string;
} {
  const role = (theme: CardImageTheme) => {
    const uploader = record?.uploaders?.[theme];
    return uploader ? (uploader.owner ? "owner" : "writer") : "";
  };
  return {
    image_hash: record?.card_hash ?? "",
    image_revision: String(record?.revision ?? 0),
    light: record?.themes?.light ?? "",
    dark: record?.themes?.dark ?? "",
    light_by: record?.uploaders?.light?.principal ?? "",
    dark_by: record?.uploaders?.dark?.principal ?? "",
    light_role: role("light"),
    dark_role: role("dark"),
  };
}

/** Whether the owner uploaded every theme of `record`. */
export function ownerDrew(record: CardImageRecord | null | undefined): boolean {
  return CARD_IMAGE_THEMES.every((theme) => record?.uploaders?.[theme]?.owner === true);
}

/**
 * The image record of a card object whose `customMetadata` is `metadata`
 * (undefined: no object): its own, or the legacy pointer's when it holds
 * none. Only the legacy shape reads the bucket; `measure(read)` wraps that
 * read, for timing.
 */
export async function readCardImageRecord(
  bucket: CardR2Bucket,
  pageId: string,
  metadata: Record<string, string | undefined> | null | undefined,
  measure: BucketMeasure = (read) => read(),
): Promise<CardImageRecord | null> {
  return cardImageRecordOf(metadata) ?? (await measure(() => readCardImagePointer(bucket, pageId)));
}

/**
 * What a reader learns about a record: its hash only when every theme is
 * stored, and the image URLs.
 */
export function cardImageView(
  pageId: string,
  pointer: CardImageRecord | null | undefined,
): CardImageView | null {
  const hash = pointer?.card_hash;
  const complete = !!hash && CARD_IMAGE_THEMES.every((theme) => pointer.themes[theme]);
  if (!complete) return null;
  return {
    card_hash: hash,
    ...Object.fromEntries(
      CARD_IMAGE_THEMES.map((theme) => [
        theme,
        cardImageUrl(pageId, hash, theme, pointer.themes[theme] as CardImageExt),
      ]),
    ),
  } as CardImageView;
}

/**
 * page_cards' bucket reads (page-cards.ts readPageCards): the card
 * object with its metadata, and the image view of its record. A current card
 * object is one read; a legacy one adds the pointer's. `measure(read)` wraps
 * each bucket read, for timing.
 */
export function cardObjectReaders(bucket: CardR2Bucket, measure: BucketMeasure = (read) => read()) {
  return {
    readObject: (key: string): Promise<{ text: string; metadata: Record<string, string> } | null> =>
      measure(async () => {
        const object = await bucket.get(key);
        return object ? { text: await object.text(), metadata: object.customMetadata ?? {} } : null;
      }),

    readImage: async (
      pageId: string,
      metadata: Record<string, string | undefined> | null | undefined,
    ): Promise<CardImageView | null> =>
      cardImageView(pageId, await readCardImageRecord(bucket, pageId, metadata, measure)),
  };
}

/**
 * The card writer's store (page-card-writer.ts) over `card.json`, without
 * its deadlines. `head()` answers the card fields and the image record (a
 * legacy object, or none, takes the legacy pointer's); `put()` writes the
 * card with the record it is given, fenced on `etag`.
 */
export function cardObjectStore(bucket: CardR2Bucket, pageId: string) {
  return {
    head: async () => {
      const object = await bucket.head(cardKey(pageId));
      const metadata = object?.customMetadata;
      return {
        etag: object?.etag ?? null,
        card_hash: metadata?.card_hash || null,
        content_updated_at: metadata?.content_updated_at ?? null,
        image: await readCardImageRecord(bucket, pageId, metadata),
      };
    },

    put: async (
      bundle: { card_hash: string; content_updated_at?: string | null; [key: string]: unknown },
      { etag, image }: { etag?: string | null; image?: CardImageRecord | null },
    ) => {
      const object = await bucket.put(cardKey(pageId), JSON.stringify(bundle), {
        httpMetadata: { contentType: "application/json" },
        customMetadata: {
          card_hash: bundle.card_hash,
          content_updated_at: bundle.content_updated_at ?? "",
          ...cardImageMetadata(image),
        },
        // The fence card image uploads share; head() reads every field back.
        onlyIf: etag ? { etagMatches: etag } : { etagDoesNotMatch: "*" },
      });
      return object ? { etag: object.etag } : null;
    },
  };
}

/**
 * Store one theme's image for `hash` and record it in `card.json`. Returns
 * the record it wrote. Authorization belongs to the caller.
 *
 * The image lands before the record swap. The swap reads `card.json` (body
 * and metadata), then puts the same body and card fields with the new
 * record, fenced on the etag it read; a refused put reads again, up to
 * RECORD_ATTEMPTS times. A card write that lands in between is kept: the
 * retry copies it. A legacy `card.json` (or none) starts from the legacy
 * pointer's record. Once the swap lands, images the previous record named
 * and this one doesn't are deleted. That cleanup is not fenced against a
 * newer upload reusing those keys.
 *
 * The etag orders writes to the bucket, not first screens. `revision` does:
 * the Page host hands out one per admitted upload, in order, from durable
 * storage, and admits only its current `card_hash`, so a later revision is
 * always a later (or the same) first screen. The record keeps the highest
 * revision it has seen, and a swap to another hash with a lower revision is
 * refused as stale (409), without deleting the shared image key. Uploads of
 * the same hash merge whatever their order.
 *
 * A re-upload of the same hash and theme overwrites its key when the
 * extension matches, and the new record keeps that key, so the cleanup never
 * deletes it. With another extension (a PNG redrawn as WebP), the record
 * names the new key and the cleanup deletes the old one.
 */
export async function storeCardImage(
  bucket: CardR2Bucket,
  {
    pageId,
    hash,
    theme,
    bytes,
    contentType,
    revision = 0,
    uploader,
    reencode = false,
  }: {
    pageId: string;
    hash: string;
    theme: CardImageTheme;
    bytes: Uint8Array;
    contentType?: string | null;
    revision?: number;
    uploader: CardImageUploader;
    /** A smaller copy of the stored image: the theme keeps its uploader. */
    reencode?: boolean;
  },
): Promise<{
  etag: string | undefined;
  card_hash: string;
  revision: number;
  themes: Partial<Record<CardImageTheme, CardImageExt>>;
  uploaders: Partial<Record<CardImageTheme, CardImageUploader>>;
}> {
  const inspected = matchesContentType(inspectCardImage(bytes), contentType);
  const keepsOwner = (previous: CardImageRecord | null) => {
    if (!uploader.owner && previous?.card_hash === hash && previous.uploaders[theme]?.owner)
      throw new HttpError(
        409,
        "The Page owner's card image for this first screen stays",
        "card_image_owner_drawn",
      );
  };
  // Refused before the bytes are written, so an editor doesn't overwrite the
  // owner's image under the key the two share, unless the owner's upload
  // lands between this check and the write (see the module header).
  if (!uploader.owner) {
    const card = await bucket.head(cardKey(pageId));
    keepsOwner(await readCardImageRecord(bucket, pageId, card ? card.customMetadata : undefined));
  }
  const imageKey = cardImageKey(pageId, hash, theme, inspected.ext);
  await bucket.put(imageKey, bytes, {
    httpMetadata: { contentType: inspected.mime_type, cacheControl: "private, no-store" },
    customMetadata: { page_id: pageId, card_hash: hash, theme },
  });
  for (let attempt = 0; attempt < RECORD_ATTEMPTS; attempt++) {
    const card = await bucket.get(cardKey(pageId));
    const metadata = card?.customMetadata ?? {};
    const body = card ? await card.text() : "null";
    const previous = await readCardImageRecord(bucket, pageId, card ? metadata : undefined);
    keepsOwner(previous);
    const same = previous?.card_hash === hash;
    if (previous && !same && previous.revision > revision) {
      // The hash/theme key is shared: a newer accepted upload may already
      // reuse it. This stale record cannot authorize its deletion.
      throw new HttpError(409, "This card image is for an older first screen", "card_image_stale");
    }

    const themes: Partial<Record<CardImageTheme, CardImageExt>> = {
      ...(same && previous ? previous.themes : {}),
      [theme]: inspected.ext,
    };
    const uploaders: Partial<Record<CardImageTheme, CardImageUploader>> = {
      ...(same && previous ? previous.uploaders : {}),
      [theme]: (reencode && same && previous?.uploaders[theme]) || uploader,
    };
    const kept = same && previous ? Math.max(previous.revision, revision) : revision;

    const record: CardImageRecord = { card_hash: hash, revision: kept, themes, uploaders };
    const written = await bucket.put(cardKey(pageId), body, {
      httpMetadata: { contentType: "application/json" },
      customMetadata: { ...metadata, ...cardImageMetadata(record) },
      onlyIf: card ? { etagMatches: card.etag } : { etagDoesNotMatch: "*" },
    });
    if (!written) continue;
    const keep = new Set(
      Object.entries(themes).map(([name, ext]) => cardImageKey(pageId, hash, name, ext)),
    );
    const prevHash = previous?.card_hash;
    const stale = prevHash
      ? Object.entries(previous.themes)
          .map(([name, ext]) => cardImageKey(pageId, prevHash, name, ext))
          .filter((key) => !keep.has(key))
      : [];
    await Promise.allSettled(stale.map((key) => bucket.delete(key)));
    return { etag: written.etag, card_hash: hash, revision: kept, themes, uploaders };
  }
  throw new HttpError(503, "Card image storage is busy; try again", "card_image_busy");
}

/**
 * Delete `card.json`, the legacy pointer and the images either record
 * names, plus orphans found in at most four prefix-listing pages when the
 * bucket lists. More may remain.
 */
export async function deleteCardObjects(bucket: CardR2Bucket, pageId: string): Promise<void> {
  const keys = new Set([cardKey(pageId), cardImagePointerKey(pageId)]);
  const records = await Promise.all([
    bucket
      .head(cardKey(pageId))
      .then((object) => cardImageRecordOf(object?.customMetadata))
      .catch(() => null),
    readCardImagePointer(bucket, pageId).catch(() => null),
  ]);
  for (const record of records)
    if (record?.card_hash)
      for (const [theme, ext] of Object.entries(record.themes))
        keys.add(cardImageKey(pageId, record.card_hash, theme, ext));
  if (typeof bucket.list === "function") {
    let cursor: string | undefined;
    // Bound purge work even when uploads have left many unreferenced objects.
    for (let page = 0; page < 4; page++) {
      const listed = await bucket.list({ prefix: cardImagePrefix(pageId), cursor });
      for (const object of listed.objects ?? []) if (object.key !== undefined) keys.add(object.key);
      if (!listed.truncated) break;
      cursor = listed.cursor;
    }
  }
  await Promise.all([...keys].map((key) => bucket.delete(key)));
}

/**
 * The Page host's upload check, run inside the Page object with its own
 * policy. Throws an HttpError to refuse; returns the accepted hash.
 *
 * - `account()` is the host policy's edit check (`policy.account(identity,
 *   true)`): it refuses readers, a read-only credential and a trashed Page.
 * - Any writer passes; the answer says whether it is `owner`. Editors can
 *   already insert any image into the Page.
 * - `currentHash()` is the `card_hash` of the host's loaded document. An
 *   upload for any other hash is stale.
 * - `guard` admits one upload per theme per CARD_IMAGE_UPLOAD_GAP_MS, the
 *   owner's apart from each editor's, so one writer never spends another's.
 */
export async function authorizeCardImageUpload({
  args,
  pageId,
  owner,
  identity,
  account,
  currentHash,
  guard,
  now = Date.now(),
}: {
  args: { page_id?: unknown; hash?: unknown; theme?: unknown } | null | undefined;
  pageId: string;
  owner: string;
  identity: PagesIdentity | null | undefined;
  account: () => void;
  currentHash: () => Promise<string | null> | string | null;
  guard: CardImageGuard;
  now?: number;
}): Promise<{ page_id: string; card_hash: string; principal: string; owner: boolean }> {
  if (args?.page_id !== pageId || !validCardHash(args.hash) || !validCardTheme(args.theme))
    throw new HttpError(400, "Invalid card image request", "invalid_card_image");
  account();
  const principal = identity?.principal;
  if (typeof principal !== "string" || !principal)
    throw new HttpError(403, "Only the Page's writers upload card images", "not_page_writer");
  const isOwner = principal === owner;
  const current = await currentHash();
  if (current !== args.hash)
    throw new HttpError(409, "This card image is for an older first screen", "card_image_stale");
  const slot = isOwner ? args.theme : `${args.theme}/${principal}`;
  const wait = guard.wait(slot, now);
  if (wait > 0)
    throw Object.assign(
      new HttpError(429, "Card images upload at most once a minute", "card_image_rate_limited"),
      { retryAfter: Math.ceil(wait / 1000) },
    );
  guard.accept(slot, now);
  return { page_id: pageId, card_hash: current, principal, owner: isOwner };
}

/** One Page's upload gap, per slot: a theme for the owner, a theme and
 * principal for each editor. It lives in the Page object's memory:
 * a restarted object admits one more upload, and the owner's scheduler
 * already waits two minutes between captures. */
export class CardImageGuard {
  declare gapMs;

  #last: Map<string, number> = new Map();

  constructor(gapMs: number = CARD_IMAGE_UPLOAD_GAP_MS) {
    this.gapMs = gapMs;
  }

  wait(theme: string, now: number): number {
    const last = this.#last.get(theme);
    return last === undefined ? 0 : Math.max(0, last + this.gapMs - now);
  }

  accept(theme: string, now: number): void {
    this.#last.set(theme, now);
  }
}

/** Codes only the card image routes give. They aren't agent-facing
 * (CLIENT_ERROR_CODES), so these routes write them themselves. */
const CARD_IMAGE_CODES = new Set([
  "invalid_card_image",
  "card_image_too_large",
  "card_image_stale",
  "card_image_rate_limited",
  "card_image_busy",
  "card_image_owner_drawn",
  "not_page_writer",
]);

/**
 * A refusal as these routes answer it: a card image code and its
 * Retry-After stay; anything else is errorResponse's.
 */
export function cardImageRefusal(error: unknown, stage: string = "card-image"): Response {
  const err = error as
    | { code?: string; message?: string; status?: number; retryAfter?: number }
    | null
    | undefined;
  const response =
    typeof err?.code === "string" && CARD_IMAGE_CODES.has(err.code)
      ? Response.json({ error: err.message, code: err.code }, { status: err.status ?? 500 })
      : errorResponse(error, stage);
  if (err?.retryAfter) response.headers.set("Retry-After", String(err.retryAfter));
  return response;
}

// Refusals passed through from the Page host arrive with immutable headers,
// so the result may be a copy.

function cardImageHeaders(response: Response, cache: string = "private, no-store"): Response {
  return setResponseHeaders(response, [
    ["Cache-Control", cache],
    ["X-Content-Type-Options", "nosniff"],
    ["Cross-Origin-Resource-Policy", "same-origin"],
  ]);
}

/**
 * The card image routes, at the Worker edge. Bytes never enter a Durable
 * Object.
 *
 * - `PUT /api/pages/:id/card-image?hash=&theme=[&reencode=1]`: a writer's
 *   upload. `reencode=1` marks a smaller copy of the stored image (the
 *   library's shrink pass): the theme keeps its uploader.
 *   `authorizeUpload({ hash, theme })` is the Page host's check; it answers
 *   `{ revision, principal, owner }` (see storeCardImage). After the write, `recheckUpload()`
 *   asks the host again: a Page purged meanwhile admits no one, and its card
 *   object and images are deleted here.
 * - `GET /api/pages/:id/card-image`: the stored image's hash, for the
 *   owner's scheduler: `{ card_hash, owner_drew }`, the hash null until
 *   both themes exist. An upload answers the same fields.
 * - `GET|HEAD /api/pages/:id/card-image/<hash>-<theme>.<ext>`: the image.
 *
 * Both reads ask `authorizeRead(identity)`, the decision page_cards makes:
 * the caller's own Catalog entry for an owned Page, or its shared entry and
 * the Page host's record-only check (page-startup.ts) for a shared one. A
 * grid of image cards boots no Page document, and a revoked grant fails the
 * host's check on the next fetch. A refusal reads as "not found".
 */
export async function handleCardImage(
  request: Request,
  env: PagesEnv & { PAGES_ASSETS?: CardR2Bucket },
  {
    pageId,
    file,
    authorizeUpload,
    authorizeRead,
    recheckUpload,
  }: {
    pageId: string;
    file?: string;
    authorizeUpload: (params: { hash: string; theme: CardImageTheme }) => Promise<Response>;
    authorizeRead: (identity: PagesIdentity) => Promise<boolean> | boolean;
    recheckUpload: () => Promise<Response>;
  },
): Promise<Response> {
  try {
    if (!validPageId(pageId)) throw new HttpError(400, "Invalid page_id", "invalid_page_id");
    const upload = file === undefined && request.method === "PUT";
    const pointer = file === undefined && request.method === "GET";
    const image = file !== undefined && ["GET", "HEAD"].includes(request.method);
    if (!upload && !pointer && !image)
      throw new HttpError(405, file === undefined ? "Use GET or PUT" : "Use GET or HEAD");
    const parsed = image ? CARD_IMAGE_FILE.exec(file) : null;
    if (image && !parsed) throw new HttpError(404, "Card image not found");
    const url = new URL(request.url);
    const hash = url.searchParams.get("hash");
    const theme = url.searchParams.get("theme");
    const reencode = url.searchParams.get("reencode") === "1";
    if (upload && (!validCardHash(hash) || !validCardTheme(theme)))
      throw new HttpError(400, "Invalid card hash or theme", "invalid_card_image");
    const identity = await authenticate(request, env);
    // An upload's bytes are read and checked before the host's check, so a
    // malformed body never spends the theme's one upload a minute.

    let bytes: Uint8Array | undefined;
    let revision = 0;
    let uploader: CardImageUploader | undefined;
    if (upload) {
      bytes = await readImageBody(request, {
        maxBytes: CARD_IMAGE_MAX_BYTES,
        tooLarge: "Card images must be 300 KB or smaller",
      });
      matchesContentType(inspectCardImage(bytes), request.headers.get("content-type"));
      const access = await authorizeUpload({
        hash: hash as string,
        theme: theme as CardImageTheme,
      });
      if (!access.ok) return cardImageHeaders(access);
      const accessBody = (await access.json()) as {
        revision?: unknown;
        principal?: unknown;
        owner?: unknown;
      };
      revision = accessBody.revision as number;
      if (!Number.isSafeInteger(revision) || revision < 1)
        throw new Error("The Page host answered no card image revision");
      if (typeof accessBody.principal !== "string" || typeof accessBody.owner !== "boolean")
        throw new Error("The Page host answered no card image uploader");
      uploader = { principal: accessBody.principal, owner: accessBody.owner };
    } else if (!(await timingFor(request).measure("allowed", () => authorizeRead(identity)))) {
      throw new HttpError(404, "Card image not found");
    }
    const bucket = env.PAGES_ASSETS;
    if (!bucket) throw new HttpError(503, "Image storage is unavailable");
    if (upload) {
      const stored = await storeCardImage(bucket, {
        pageId,
        hash: hash as string,
        theme: theme as CardImageTheme,
        bytes: bytes as Uint8Array,
        contentType: request.headers.get("content-type"),
        revision,
        uploader: uploader as CardImageUploader,
        reencode,
      });
      const current = await recheckUpload();
      if (!current.ok) {
        await deleteCardObjects(bucket, pageId).catch(() => {});
        return cardImageHeaders(current);
      }
      return cardImageHeaders(
        Response.json(
          {
            card_hash: cardImageView(pageId, stored)?.card_hash ?? null,
            owner_drew: ownerDrew(stored as CardImageRecord),
            themes: stored.themes,
          },
          { status: 201 },
        ),
      );
    }
    if (pointer) {
      const measure: BucketMeasure = (read) => timingFor(request).measure("r2", read);
      const card = await measure(() => bucket.head(cardKey(pageId)));
      const record = await readCardImageRecord(bucket, pageId, card?.customMetadata, measure);
      const view = cardImageView(pageId, record);
      return cardImageHeaders(
        Response.json({ card_hash: view?.card_hash ?? null, owner_drew: ownerDrew(record) }),
      );
    }
    const [, imageHash, imageTheme, ext] = parsed as RegExpExecArray;
    const key = cardImageKey(pageId, imageHash, imageTheme, ext);
    const object = await timingFor(request).measure("r2", () =>
      request.method === "HEAD" ? bucket.head(key) : bucket.get(key),
    );
    if (!object) throw new HttpError(404, "Card image not found");
    const contentType = object.httpMetadata?.contentType;
    if (contentType !== MEDIA_TYPES[ext] || object.customMetadata?.page_id !== pageId)
      throw new Error("Invalid stored card image");
    return cardImageHeaders(
      new Response(request.method === "HEAD" ? null : object.body, {
        headers: {
          "Content-Type": contentType,
          ...(Number.isSafeInteger(object.size) && { "Content-Length": String(object.size) }),
          "Content-Disposition": "inline",
          ...(object.httpEtag && { ETag: object.httpEtag }),
        },
      }),
      `private, max-age=${CARD_IMAGE_MAX_AGE_S}, immutable`,
    );
  } catch (error) {
    return cardImageHeaders(cardImageRefusal(error));
  }
}
