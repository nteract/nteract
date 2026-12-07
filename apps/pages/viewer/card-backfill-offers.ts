// The library's side of card picture backfill (card-backfill.ts).
//
// A grid card whose row says the account owns the Page offers it once its
// listed JSON card is `rich` and carries no current picture (`image`). This
// module is on the home route. It holds that test and reads this browser's
// record (card-backfill-record.ts), which drops Pages already settled for
// their card hash; only a Page that is still wanted loads the pass. Save-Data
// and low-memory devices offer nothing. One pass runs per connection, so
// leaving the library stops it and the next visit starts a new one.
import { captureAllowed } from "./card-raster.ts";
import {
  readBackfillRecord,
  recordOutcome,
  wantsBackfill,
  writeBackfillRecord,
} from "./card-backfill-record.ts";

export type CardBackfillCandidate = import("./card-backfill.ts").CardBackfillCandidate;
export type CardBackfillOutcome = import("./card-backfill-record.ts").CardBackfillOutcome;
export type CardBackfillStorageHost = import("./card-backfill-record.ts").CardBackfillStorageHost;
export type CardBackfillPass = { offer(candidate: CardBackfillCandidate): unknown; stop(): void };
export type CardBackfillModule = {
  startCardBackfill(options: {
    principal: string;
    record: (candidate: CardBackfillCandidate, outcome: CardBackfillOutcome) => void;
  }): CardBackfillPass;
};
export type CardBackfillVisit = {
  stopped: boolean;
  ready?: Promise<CardBackfillPass | null>;
};
/** What a grid card knows: its listed JSON card. */
export type ListedCard = { card_hash?: unknown; rich?: unknown; image?: unknown };

/**
 * Whether a listed card asks for a picture: rich content, a hash, and no
 * picture for it.
 */
export const wantsPicture = (
  card: ListedCard | null | undefined,
): card is ListedCard & {
  card_hash: string;
} =>
  !!card &&
  card.rich === true &&
  !card.image &&
  typeof card.card_hash === "string" &&
  /^[0-9a-f]{64}$/.test(card.card_hash);

/**
 * - `principal`: the account the library lists for; null offers nothing.
 * - `load()`: imports the card passes (card-passes.ts).
 * - `allowed()`: whether this device draws card images (captureAllowed).
 * - `browser`: where the record is stored.
 * - `now()`: the record's clock.
 */
export class CardBackfillOffers {
  declare principal: string | null;
  declare load: () => Promise<CardBackfillModule>;
  declare allowed: () => boolean;
  declare browser: CardBackfillStorageHost;
  declare now: () => number;

  /** Offers made before the first connection. */
  #early: CardBackfillCandidate[] = [];
  #visit: CardBackfillVisit | null = null;

  constructor({
    principal,
    load = () => import("./card-passes.ts") as Promise<CardBackfillModule>,
    allowed = () => captureAllowed(globalThis.navigator),
    browser = globalThis as CardBackfillStorageHost,
    now = Date.now,
  }: {
    principal: string | null;
    load?: () => Promise<CardBackfillModule>;
    allowed?: () => boolean;
    browser?: CardBackfillStorageHost;
    now?: () => number;
  }) {
    this.principal = principal;
    this.load = load;
    this.allowed = allowed;
    this.browser = browser;
    this.now = now;
  }

  /** Start a visit's pass; returns the stop function (useConnected). */
  connect(): () => void {
    const visit: CardBackfillVisit = { stopped: false };
    this.#visit = visit;
    for (const candidate of this.#early.splice(0)) this.#send(visit, candidate);
    return () => {
      visit.stopped = true;
      visit.ready?.then((pass) => pass?.stop());
      if (this.#visit === visit) this.#visit = null;
    };
  }

  /** A grid card of the account's own Page `pageId` shows its listed `card`. */
  offer(pageId: string, card: ListedCard | null | undefined) {
    if (!this.principal || !wantsPicture(card)) return;
    const candidate = { page_id: pageId, card_hash: card.card_hash };
    if (this.#visit) this.#send(this.#visit, candidate);
    else this.#early.push(candidate);
  }

  #record(candidate: CardBackfillCandidate, outcome: CardBackfillOutcome) {
    const principal = this.principal;
    if (!principal) return;
    const account = readBackfillRecord(this.browser, principal);
    const next = recordOutcome(
      account,
      candidate.page_id,
      candidate.card_hash,
      outcome,
      this.now(),
    );
    if (next !== account) writeBackfillRecord(this.browser, principal, next);
  }

  #send(visit: CardBackfillVisit, candidate: CardBackfillCandidate) {
    const principal = this.principal;
    if (!principal || !this.allowed()) return;
    const account = readBackfillRecord(this.browser, principal);
    if (!wantsBackfill(account, candidate.page_id, candidate.card_hash)) return;
    visit.ready ??= Promise.resolve()
      .then(this.load)
      .then((module) =>
        visit.stopped
          ? null
          : module.startCardBackfill({
              principal,
              record: (target, outcome) => this.#record(target, outcome),
            }),
      )
      .catch(() => {
        // A chunk that didn't load (offline, a deploy) is tried again on
        // the next offer.
        visit.ready = undefined;
        return null;
      });
    visit.ready
      .then((pass) => {
        if (!visit.stopped) pass?.offer(candidate);
      })
      .catch(() => {});
  }
}
