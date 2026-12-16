import { from, takeUntil, timer } from "rxjs";
import { base64 } from "../shared/base64.ts";
import {
  FIRST_SCREEN_CARDS,
  FRAME_HEADER,
  LISTING_MAX_BYTES,
  THUMBNAIL_MAX_BYTES,
} from "../shared/card-stream.ts";
import { batches, thumbnails, type Thumbnail } from "./thumbnail.ts";
import { Store } from "./store.ts";
import { isResponseObject } from "./response-values.ts";

// An answer or a closed/timed-out stream settles a slot exactly once.
export function settleThumbnail(state: Thumbnail, src: string | null): Thumbnail {
  if (state.name !== "waiting") return state;
  return src ? { name: "ready", theme: state.theme, src } : { name: "fallback" };
}

const invalidStream = () => Error("Invalid card stream");

// Frames may be split anywhere, or arrive together. A reader only belongs
// to this response. Releasing a listing releases all its transient bytes.
async function* frames(reader: ReadableStreamDefaultReader<Uint8Array>) {
  // Fill one header or payload at a time, even when the response is
  // fragmented into many small chunks. Never recopy a partial payload.
  const header = new Uint8Array(FRAME_HEADER);
  let target = header;
  let offset = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    let start = 0;
    while (start < value.length) {
      const count = Math.min(target.length - offset, value.length - start);
      target.set(value.subarray(start, start + count), offset);
      offset += count;
      start += count;
      if (offset < target.length) break;
      offset = 0;
      if (target === header) {
        const size = new DataView(header.buffer).getUint32(0);
        if (size > (header[4] ? THUMBNAIL_MAX_BYTES : LISTING_MAX_BYTES)) throw invalidStream();
        target = new Uint8Array(size);
        if (size) continue;
      }
      yield { slot: header[4], bytes: target };
      target = header;
    }
  }
}

export async function readCardStream(
  response: Response,
  {
    signal,
    caller,
    deadlineMs = 5000,
    scheduler,
  }: {
    signal?: AbortSignal;
    caller?: AbortSignal | null;
    deadlineMs?: number;
    scheduler?: import("rxjs").SchedulerLike;
  } = {},
) {
  const reader = response.body!.getReader();
  const parts = frames(reader);
  const cancel = () => void reader.cancel().catch(() => {});
  signal?.addEventListener("abort", cancel);
  try {
    signal?.throwIfAborted();
    const { value: first } = await parts.next();
    if (!first || first.slot !== 0) throw invalidStream();
    const gzip = new Response(first.bytes).body!.pipeThrough(new DecompressionStream("gzip"), {
      signal,
    });
    const [listing, theme, ids] = await new Response(gzip).json();
    signal?.throwIfAborted();
    if (
      !isResponseObject(listing) ||
      !isResponseObject(listing.cards) ||
      !Array.isArray(listing.pages) ||
      !Array.isArray(ids) ||
      ids.length > FIRST_SCREEN_CARDS ||
      (theme !== "light" && theme !== "dark")
    )
      throw invalidStream();
    const cards = listing.cards;
    const slots = ids.map((id) => {
      const card = cards[id];
      if (!isResponseObject(card) || !isResponseObject(card.image)) return;
      const image = card.image;
      const url = image[theme];
      if (typeof url !== "string") return;
      const ext = /\.(webp|png|jpg)$/.exec(url)?.[1];
      if (!ext) return;
      const store = new Store<Thumbnail>({ name: "waiting", theme });
      thumbnails.set(image, store);
      return { id, url, theme, store, type: ext === "jpg" ? "jpeg" : ext };
    });
    let complete!: () => void;
    const done = new Promise<void>((resolve) => {
      complete = resolve;
    });
    batches.set(listing.pages, { slots, done });
    // The request deadline covers the listing. Its caller still owns the
    // remaining image frames until completion, cancellation or their deadline.
    caller?.addEventListener("abort", cancel);
    function finish() {
      caller?.removeEventListener("abort", cancel);
      for (const slot of slots) slot?.store.update((state) => settleThumbnail(state, null));
      complete();
      cancel();
    }
    from(parts)
      .pipe(takeUntil(timer(deadlineMs, scheduler)))
      .subscribe({
        next({ slot, bytes }) {
          if (caller?.aborted) return;
          const target = slots[slot - 1];
          target?.store.update((state) =>
            settleThumbnail(
              state,
              bytes.length ? `data:image/${target.type};base64,${base64(bytes)}` : null,
            ),
          );
        },
        complete: finish,
        error: finish,
      });
    return listing;
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}
