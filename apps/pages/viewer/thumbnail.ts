import { Store } from "./store.ts";

// Key on this answer's image object, never a reusable page ID. The JSON
// card stays pure. Only ListingCache can rebind a fresh authorized reply.
export const thumbnails = new WeakMap<object, Store<Thumbnail>>();
export type Thumbnail =
  | { name: "waiting"; theme: "light" | "dark" }
  | { name: "ready"; theme: "light" | "dark"; src: string }
  | { name: "fallback" };
export const normalImage = new Store<Thumbnail>({ name: "fallback" });

// A refill merges several card maps but preserves the first page's row
// array. Only the accepted first page can publish its batch to ListingCache.
export type StreamSlot = {
  id: string;
  url: string;
  theme: "light" | "dark";
  store: Store<Thumbnail>;
};
export type ThumbnailSlots = readonly (StreamSlot | undefined)[];
export const batches = new WeakMap<
  readonly unknown[],
  { slots: ThumbnailSlots; done: Promise<void> }
>();
// Match the private lifetime of the ordinary versioned image URLs.
export const THUMBNAIL_AGE_MS = 24 * 60 * 60_000;
