import { Store } from "./store.ts";

// Key on this answer's image object, never a reusable page ID. The JSON
// card stays pure and releasing the listing releases the transient bytes.
export const thumbnails = new WeakMap<object, Store<Thumbnail>>();
export type Thumbnail =
  | { name: "waiting"; theme: "light" | "dark" }
  | { name: "ready"; theme: "light" | "dark"; src: string }
  | { name: "fallback" };
export const normalImage = new Store<Thumbnail>({ name: "fallback" });
