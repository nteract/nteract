// Only the listing can supply IDs. A missing or slow image never delays
// the listing or holds up another thumbnail.
import {
  CARD_STREAM_TYPE,
  FIRST_SCREEN_CARDS,
  FRAME_HEADER,
  LISTING_MAX_BYTES,
  THUMBNAIL_MAX_BYTES,
} from "../shared/card-stream.ts";
import { withTimeout } from "./catalog-index.ts";
import {
  CARD_IMAGE_FILE,
  cardImageKey,
  cardImageUrl,
  type CardImageTheme,
  type CardR2Bucket,
} from "./card-images.ts";
import type { StoredPageCard } from "./page-cards.ts";
import { validPageId } from "./registration.ts";

const DEADLINE_MS = 1200;

function thumbnail(
  row: unknown,
  cards: Record<string, StoredPageCard | null>,
  theme: CardImageTheme,
) {
  if (
    !row ||
    typeof row !== "object" ||
    !("shared" in row) ||
    row.shared !== true ||
    !("page_id" in row) ||
    !validPageId(row.page_id)
  )
    return null;
  const id = row.page_id;
  const card = cards[id];
  const image = card?.image as Record<string, unknown> | undefined;
  const url = image?.[theme];
  if (typeof url !== "string") return null;
  const match = CARD_IMAGE_FILE.exec(url.slice(url.lastIndexOf("/") + 1));
  if (!match) return null;
  const [, hash, variant, ext] = match;
  if (variant !== theme || hash !== card?.card_hash || url !== cardImageUrl(id, hash, theme, ext))
    return null;
  return { id, hash, theme, ext };
}

async function readThumbnail(
  bucket: CardR2Bucket,
  { id, hash, theme, ext }: NonNullable<ReturnType<typeof thumbnail>>,
) {
  const object = await bucket.get(cardImageKey(id, hash, theme, ext));
  const type = ext === "jpg" ? "image/jpeg" : "image/" + ext;
  const meta = object?.customMetadata;
  if (
    !object?.body ||
    !(object.size > 0 && object.size <= THUMBNAIL_MAX_BYTES) ||
    object.httpMetadata?.contentType !== type ||
    meta?.page_id !== id ||
    meta.card_hash !== hash ||
    meta.theme !== theme
  ) {
    await object?.body?.cancel();
    return null;
  }
  const bytes = new Uint8Array(await new Response(object.body).arrayBuffer());
  return bytes.length === object.size ? bytes : null;
}

function frame(slot: number, bytes: Uint8Array | null) {
  const result = new Uint8Array(FRAME_HEADER + (bytes?.length ?? 0));
  new DataView(result.buffer).setUint32(0, bytes?.length ?? 0);
  result[4] = slot;
  if (bytes) result.set(bytes, FRAME_HEADER);
  return result;
}

export async function streamSharedCards(
  bucket: CardR2Bucket,
  rows: unknown[],
  listing: { cards: Record<string, StoredPageCard | null> },
  theme: CardImageTheme,
  headers: Headers,
): Promise<Response | null> {
  const images = rows
    .slice(0, FIRST_SCREEN_CARDS)
    .map((row) => thumbnail(row, listing.cards, theme))
    .filter((image) => image !== null);
  if (!images.length) return null;
  // Compress just the JSON. A compressor over the whole stream may
  // buffer the listing until an image arrives. Rasters are already encoded.
  let first;
  try {
    const json = Response.json([listing, theme, images.map((image) => image.id)]);
    const gzip = json.body!.pipeThrough(new CompressionStream("gzip"));
    const payload = new Uint8Array(await new Response(gzip).arrayBuffer());
    if (payload.length > LISTING_MAX_BYTES) return null;
    first = frame(0, payload);
  } catch {
    return null;
  }
  // At most five 64 KiB payloads can queue behind the listing. R2 gets
  // cannot be cancelled. A disconnected reader stops receiving frames.
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(first);
      await Promise.all(
        images.map(async (image, index) => {
          const bytes = await withTimeout(readThumbnail(bucket, image), DEADLINE_MS).catch(
            () => null,
          );
          if (controller.desiredSize !== null) controller.enqueue(frame(index + 1, bytes));
        }),
      );
      if (controller.desiredSize !== null) controller.close();
    },
  });
  headers.set("content-type", CARD_STREAM_TYPE);
  headers.set("cache-control", "private, no-store");
  return new Response(body, { headers });
}
