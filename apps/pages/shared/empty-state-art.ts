export const EMPTY_STATE_ART = [
  "search",
  "trash",
  "project",
  "shared",
  "unread",
  "comments",
] as const;
export type EmptyState = (typeof EMPTY_STATE_ART)[number];

export const emptyArtPath = (state: EmptyState) => `/empty-${state}.webp`;
