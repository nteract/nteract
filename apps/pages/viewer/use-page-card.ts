// One Page's card preview, for a library grid card or a Home preview.
//
// A row the server listed asks for its card once its element nears the
// viewport (page-cards.ts); a row only this browser holds, or a held shared
// slot, has none to ask for. A listed row of the account's own Page offers
// its loaded card images to the shrink pass, and a rich card with no picture
// to the backfill pass; the Page host still decides whether either may upload.
import { useEffect, useMemo, useRef } from "react";
import { IDLE_CARD, cardKeyOf, drawnCard } from "./page-cards.ts";
import { useStore } from "./store.ts";

export type PageCards = import("./page-cards.ts").PageCards;
export type CardShrinkOffers = import("./card-shrink-offers.ts").CardShrinkOffers;
export type CardBackfillOffers = import("./card-backfill-offers.ts").CardBackfillOffers;
export type CardImageRef = import("./PageCardImage.tsx").CardImageRef;
export type PageCardData = import("./PageCardPreview.tsx").PageCardData;
export type PageCardRow = {
  id: string;
  contentUpdatedAt?: string | null;
  local?: boolean | string | null;
  held?: boolean;
  shared?: boolean;
};

/**
 * `row`'s card from `cards`, and the ref for the element whose place on
 * screen decides when to ask. `defer` holds the ask back: a restored shared
 * row waits for list_pages to list it again.
 */
export function usePageCard<E extends Element>({
  row,
  cards,
  shrink,
  backfill,
  defer = false,
}: {
  row: PageCardRow;
  cards: PageCards;
  shrink?: CardShrinkOffers | null;
  backfill?: CardBackfillOffers | null;
  defer?: boolean;
}): {
  element: import("react").RefObject<E | null>;
  card: PageCardData | null;
  onImageLoaded: ((image: CardImageRef, width: number, height: number) => void) | undefined;
} {
  const element: import("react").RefObject<E | null> = useRef(null);
  const key = cardKeyOf(row);
  const listed = !defer && !row.local && !row.held;
  const owned = listed && !row.shared;
  const onImageLoaded = useMemo(
    () =>
      owned && shrink
        ? (image: CardImageRef, width: number, height: number) =>
            shrink.offer(row.id, image, width, height)
        : undefined,
    [owned, shrink, row.id],
  );
  useEffect(
    () => (listed ? cards.observe(element.current, row) : undefined),
    // `row` is read when the key changes; its other fields don't change the ask.
    [cards, key, listed],
  );
  const state = useStore(cards.store, (current) => current.get(key) ?? IDLE_CARD);
  const card = drawnCard(state) as PageCardData | null;
  useEffect(() => {
    if (owned && backfill) backfill.offer(row.id, card);
  }, [owned, backfill, row.id, card]);
  return { element, card, onImageLoaded };
}
