/**
 * The live tables open on this tab, each one's feed (table-feed.ts). A Page
 * session holds one of these, and so does a table's own page. A table stays open
 * until its session closes, so scrolling it away or redrawing it loses nothing.
 */
import { asyncScheduler, filter, fromEvent, merge } from "rxjs";
import type { Observable, SchedulerLike, Subscription } from "rxjs";
import { validTableId } from "../shared/tables.ts";
import type { ReadableStore } from "./store.ts";
import { placeTable } from "./table-client.ts";
import { TableFeed, type TableAccess, type TableProjection } from "./table-feed.ts";

export type { TableProjection } from "./table-feed.ts";
export type HeldTable = {
  table$: Observable<TableProjection>;
  access$: ReadableStore<TableAccess>;
  /** Ask the object again now. */
  wake(): void;
};

export class TableReplicas {
  readonly #tables = new Map<string, TableFeed>();
  /** The Page they are shown on, or null for a table's own page. */
  readonly pageId: string | null;
  readonly #feed: (tableId: string) => TableFeed;
  readonly #place: typeof placeTable;
  readonly #waking: Subscription | undefined;

  constructor({
    pageId,
    scheduler = asyncScheduler,
    feed = (tableId) => new TableFeed({ tableId, pageId, scheduler }),
    place = placeTable,
  }: {
    pageId: string | null;
    scheduler?: SchedulerLike;
    feed?: (tableId: string) => TableFeed;
    place?: typeof placeTable;
  }) {
    this.pageId = pageId;
    this.#feed = feed;
    this.#place = place;
    if (typeof document !== "undefined" && typeof window !== "undefined")
      this.#waking = merge(
        fromEvent(document, "visibilitychange").pipe(
          filter(() => document.visibilityState === "visible"),
        ),
        fromEvent(window, "online"),
      ).subscribe(() => {
        // One that is live stays so. The rest needn't wait out their timers.
        for (const feed of this.#tables.values()) if (feed.state !== "live") feed.wake();
      });
  }

  hold(tableId: string): HeldTable | null {
    if (!validTableId(tableId)) return null;
    let feed = this.#tables.get(tableId);
    if (!feed) {
      feed = this.#feed(tableId);
      this.#tables.set(tableId, feed);
      feed.start();
    }
    return feed;
  }

  /** Show a table to the readers of this Page. */
  async place(tableId: string): Promise<void> {
    if (!this.pageId) throw Error("Open the Page to show the table there.");
    await this.#place(tableId, this.pageId);
    this.#tables.get(tableId)?.wake();
  }

  /** Whether the Page has shown this person a table. */
  get any(): boolean {
    return [...this.#tables.values()].some((feed) => feed.state === "live");
  }

  /** The Page was admitted again, so access may differ: ask for every table. */
  connected() {
    for (const feed of this.#tables.values()) feed.wake();
  }

  close() {
    this.#waking?.unsubscribe();
    for (const feed of this.#tables.values()) feed.close();
  }
}
