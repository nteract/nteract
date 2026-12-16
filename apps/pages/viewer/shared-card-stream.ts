import { from, takeUntil, timer } from "rxjs";
import { base64 } from "../shared/base64.ts";
import {
  FIRST_SCREEN_CARDS,
  FRAME_HEADER,
  LISTING_MAX_BYTES,
  THUMBNAIL_MAX_BYTES,
} from "../shared/card-stream.ts";
import { thumbnails, type Thumbnail } from "./thumbnail.ts";
import { Store } from "./store.ts";
import { isResponseObject } from "./response-values.ts";

// An answer or a closed/timed-out stream settles a slot exactly once.
export function settleThumbnail(state: Thumbnail, src: string | null): Thumbnail {
  if (state.name !== "waiting") return state;
  return src ? { name: "ready", theme: state.theme, src } : { name: "fallback" };
}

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
        if (size > (header[4] ? THUMBNAIL_MAX_BYTES : LISTING_MAX_BYTES))
          throw Error("Oversized card frame");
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
  deadlineMs = 5000,
  scheduler?: import("rxjs").SchedulerLike,
) {
  const reader = response.body!.getReader();
  const parts = frames(reader);
  try {
    const { value: first } = await parts.next();
    if (!first || first.slot !== 0) throw Error("Missing grid listing");
    const gzip = new Response(first.bytes).body!.pipeThrough(new DecompressionStream("gzip"));
    const [listing, theme, ids] = await new Response(gzip).json();
    if (
      !isResponseObject(listing) ||
      !isResponseObject(listing.cards) ||
      !Array.isArray(ids) ||
      ids.length > FIRST_SCREEN_CARDS ||
      (theme !== "light" && theme !== "dark")
    )
      throw Error("Invalid grid listing");
    const cards = listing.cards;
    const slots = ids.map((id) => {
      const card = cards[id];
      if (!isResponseObject(card) || !isResponseObject(card.image)) return;
      const url = card.image[theme];
      if (typeof url !== "string") return;
      const ext = /\.(webp|png|jpg)$/.exec(url)?.[1];
      if (!ext) return;
      const store = new Store<Thumbnail>({ name: "waiting", theme });
      thumbnails.set(card.image, store);
      return { store, type: ext === "jpg" ? "jpeg" : ext };
    });
    function finish() {
      for (const slot of slots) slot?.store.update((state) => settleThumbnail(state, null));
      void reader.cancel().catch(() => {});
    }
    from(parts)
      .pipe(takeUntil(timer(deadlineMs, scheduler)))
      .subscribe({
        next({ slot, bytes }) {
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
    void reader.cancel().catch(() => {});
    throw error;
  }
}
