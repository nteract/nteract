// Browser-only list_pages response. A frame is a big-endian uint32 payload
// length, one slot byte, then the payload. Slot 0 is the gzip-compressed JSON
// [listing, theme, page IDs]. Slots 1..5 are those IDs' raw rasters in arrival
// order; an empty payload asks the browser to fall back to the normal URL.
export const CARD_THEME_HEADER = "X-Pages-Card-Theme";
export const CARD_STREAM_TYPE = "application/vnd.nteract.page-cards.v1";
/** One row at the widest library layout. See Library.tsx. */
export const FIRST_SCREEN_CARDS = 5;
export const LISTING_MAX_BYTES = 1024 * 1024;
// Limit the extra transfer on reloads. Larger captures take the normal
// cacheable GET after the gateway checks the object's size.
export const THUMBNAIL_MAX_BYTES = 64 * 1024;
export const FRAME_HEADER = 5;
