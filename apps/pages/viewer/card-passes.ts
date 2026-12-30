// The library's idle card passes, loaded as one chunk. The shrink pass
// (card-shrink.ts) and the picture backfill (card-backfill.ts) run from the
// same grid and share their pacing, so one import serves both offers modules
// and the build emits no chunk for what they share.
import "./shell-shared.ts";
export { startCardShrink } from "./card-shrink.ts";
export { startCardBackfill } from "./card-backfill.ts";
