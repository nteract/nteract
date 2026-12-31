/**
 * The live tables open on this tab: each one's feed (table-feed.ts) beside this
 * person's edits to it (table-edits.ts). A Page session holds one of these, and
 * so does a table's own page. A table stays open until its session closes, so
 * scrolling it away or redrawing it loses nothing.
 */
import { asyncScheduler, combineLatest, filter, fromEvent, merge, timer } from "rxjs";
import type { Observable, SchedulerLike, Subscription } from "rxjs";
import { validTableId } from "../shared/tables.ts";
import { reloadGate } from "./build-freshness.ts";
import type { ReadableStore } from "./store.ts";
import { saveTable } from "./table-client.ts";
import { TableEdits, type SaveTable } from "./table-edits.ts";
import { TableFeed, type TableAccess, type TableProjection } from "./table-feed.ts";

export type { TableProjection } from "./table-feed.ts";
export type HeldTable = {
  table$: Observable<TableProjection>;
  access$: ReadableStore<TableAccess>;
  edits: TableEdits;
  /** Ask the object again now, as after sharing the table with this Page. */
  wake(): void;
};

/** How long a saved edit may take to come back on the feed. */
const ECHO_MS = 3_000;

export class TableReplicas {
  readonly #tables = new Map<string, HeldTable & { feed: TableFeed }>();
  readonly #draft: { set(present: boolean): void; stop(): void };
  readonly #pageId: string | null;
  readonly #save: SaveTable;
  readonly #scheduler: SchedulerLike;
  readonly #feed: (tableId: string) => TableFeed;
  readonly #waking: Subscription | undefined;

  constructor(
    {
      pageId,
      save = (edit) => saveTable(edit, pageId),
      scheduler = asyncScheduler,
      feed = (tableId) => new TableFeed({ tableId, pageId, scheduler }),
    }: {
      /** The Page they are shown on, or null for a table's own page. */
      pageId: string | null;
      save?: SaveTable;
      scheduler?: SchedulerLike;
      feed?: (tableId: string) => TableFeed;
    },
    drafts: Pick<typeof reloadGate, "watchDrafts"> = reloadGate,
  ) {
    this.#pageId = pageId;
    this.#save = save;
    this.#scheduler = scheduler;
    this.#feed = feed;
    this.#draft = drafts.watchDrafts();
    if (typeof document !== "undefined" && typeof window !== "undefined")
      this.#waking = merge(
        fromEvent(document, "visibilitychange").pipe(
          filter(() => document.visibilityState === "visible"),
        ),
        fromEvent(window, "online"),
      ).subscribe(() => {
        // One that is live stays so. The rest needn't wait out their timers.
        for (const { feed } of this.#tables.values()) if (feed.state !== "live") feed.wake();
      });
  }

  get pageId(): string | null {
    return this.#pageId;
  }

  hold(tableId: string): HeldTable | null {
    if (!validTableId(tableId)) return null;
    const held = this.#tables.get(tableId);
    if (held) return held;
    const feed = this.#feed(tableId);
    let shown = 0;
    const save: SaveTable = async (edit) => {
      const outcome = await this.#save(edit);
      if (outcome.status === "ok" && outcome.seq > shown)
        timer(ECHO_MS, this.#scheduler).subscribe(() => {
          if (outcome.seq > shown) feed.wake();
        });
      return outcome;
    };
    const edits = new TableEdits({ tableId, save, scheduler: this.#scheduler });
    const entry = {
      table$: feed.table$,
      access$: feed.access$,
      edits,
      feed,
      wake: () => feed.wake(),
    };
    this.#tables.set(tableId, entry);
    feed.table$.subscribe((projection) => {
      // Nothing typed for a deleted table can be saved: it is handed back.
      if (projection.status === "deleted")
        edits.synced({ title: "", columns: [], rows: [], seq: shown });
      if (projection.status !== "ready") return;
      shown = projection.table.seq;
      edits.synced(projection.table);
    });
    // An edit that exists only here holds back a reload onto a new build.
    combineLatest([edits.cells$.state$, edits.typing$.state$, edits.working$.state$]).subscribe(
      () => this.#draft.set(this.unsaved),
    );
    feed.start();
    return entry;
  }

  /** Whether the Page has shown this person a table. */
  get any(): boolean {
    return [...this.#tables.values()].some(({ feed }) => feed.state === "live");
  }

  /** Whether any table holds a value that exists only in this tab. */
  get unsaved(): boolean {
    return [...this.#tables.values()].some(({ edits }) => edits.unsaved);
  }

  /** The Page was admitted again, so access may differ: ask for every table. */
  connected() {
    for (const { feed } of this.#tables.values()) feed.wake();
  }

  close() {
    this.#waking?.unsubscribe();
    this.#draft.stop();
    for (const { edits, feed } of this.#tables.values()) {
      edits.close();
      feed.close();
    }
  }
}
