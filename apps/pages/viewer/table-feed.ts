/**
 * A live table on this tab, kept up to date over a socket: the interpreter for
 * table-feed-machine.ts. The object sends the whole table once and then each
 * change (shared/table-frames.ts). This applies them in order to one snapshot
 * whose untouched rows keep their identity. The tab writes nothing here.
 */
import { BehaviorSubject, asyncScheduler, timer } from "rxjs";
import type { Observable, SchedulerLike, Subscription } from "rxjs";
import { applyChange } from "../shared/table-changes.ts";
import type { TableFrame } from "../shared/table-frames.ts";
import type { TableRow, TableSnapshot } from "../shared/tables.ts";
import { Store } from "./store.ts";
import { tableFeedMachine, type FeedEvent, type FeedState } from "./table-feed-machine.ts";

export type TableProjection =
  | { status: "pending" }
  | { status: "ready"; table: TableSnapshot }
  | { status: "unavailable"; sentence: string }
  | { status: "deleted" };
export type TableAccess = {
  canWrite: boolean;
  /** Whether the table is this person's, so they may delete it. */
  owner: boolean;
  /** Whether they can open the table itself, and not only see it on this Page. */
  canOpen: boolean;
  /** Whether this Page's readers can see the table. */
  placed: boolean;
};
/** The part of a WebSocket the feed uses. */
export type FeedSocket = {
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  close(): void;
};

const NO_ACCESS: TableAccess = Object.freeze({
  canWrite: false,
  owner: false,
  canOpen: false,
  placed: true,
});
const REFUSED = "This table isn't here, or you don't have access to it.";

const openSocket = (path: string): FeedSocket => {
  const url = new URL(path, location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return new WebSocket(url) as unknown as FeedSocket;
};

export class TableFeed {
  readonly #table$ = new BehaviorSubject<TableProjection>({ status: "pending" });
  readonly table$: Observable<TableProjection> = this.#table$.asObservable();
  readonly access$ = new Store<TableAccess>(NO_ACCESS);
  readonly #path: string;
  readonly #pageId: string | null;
  readonly #open: (path: string) => FeedSocket;
  readonly #hidden: () => boolean;
  readonly #scheduler: SchedulerLike;
  #state: FeedState = tableFeedMachine.initial;
  #socket: FeedSocket | undefined;
  #timer: Subscription | undefined;
  /** The table being sent whole, until `ready`. */
  #loading: { title: string; columns: TableSnapshot["columns"]; rows: TableRow[] } | undefined;
  /** What the tab holds. Published once a socket is ready, then on each change. */
  #held: TableSnapshot | undefined;

  constructor({
    tableId,
    pageId = null,
    open = openSocket,
    hidden = () => globalThis.document?.visibilityState === "hidden",
    scheduler = asyncScheduler,
  }: {
    tableId: string;
    pageId?: string | null;
    open?: (path: string) => FeedSocket;
    hidden?: () => boolean;
    scheduler?: SchedulerLike;
  }) {
    this.#path = `/api/tables/${tableId}/live`;
    this.#pageId = pageId;
    this.#open = open;
    this.#hidden = hidden;
    this.#scheduler = scheduler;
  }

  get state(): FeedState["name"] {
    return this.#state.name;
  }
  start() {
    this.#step({ type: "open" });
  }
  wake() {
    this.#step({ type: "wake" });
  }
  close() {
    this.#step({ type: "close" });
  }

  #step(event: FeedEvent) {
    const result = tableFeedMachine.step(this.#state, event);
    if (result.rejected) return;
    this.#timer?.unsubscribe();
    this.#timer = undefined;
    this.#state = result.state;
    for (const effect of result.effects)
      if (effect.type === "connect") this.#connect();
      else if (effect.type === "disconnect") this.#disconnect();
      else
        this.#timer = timer(effect.delay, this.#scheduler).subscribe(() =>
          this.#step({ type: "timer", hidden: this.#hidden() }),
        );
  }

  #disconnect() {
    const socket = this.#socket;
    this.#socket = undefined;
    this.#loading = undefined;
    if (!socket) return;
    socket.onmessage = socket.onclose = null;
    socket.close();
  }

  #connect() {
    this.#disconnect();
    const query = new URLSearchParams({
      ...(this.#pageId && { page: this.#pageId }),
      ...(this.#held && { since: String(this.#held.seq) }),
    });
    const socket = this.#open(`${this.#path}?${query}`);
    this.#socket = socket;
    socket.onclose = () => {
      if (this.#socket === socket) this.#step({ type: "dropped" });
    };
    socket.onmessage = ({ data }) => {
      if (this.#socket === socket) this.#take(JSON.parse(String(data)) as TableFrame);
    };
  }

  /** The table is gone for good, so nothing of it is kept or asked for. */
  #end() {
    this.#held = undefined;
    this.access$.update(() => NO_ACCESS);
    this.#table$.next({ status: "deleted" });
    this.#step({ type: "deleted" });
  }

  #take(frame: TableFrame) {
    switch (frame.t) {
      case "hello":
        this.access$.update((now) => {
          const next = {
            canWrite: frame.can_write,
            owner: frame.owner,
            canOpen: frame.can_open,
            placed: frame.placed,
          };
          const same = (Object.keys(next) as (keyof TableAccess)[]).every(
            (key) => now[key] === next[key],
          );
          return same ? now : next;
        });
        this.#loading = frame.resumed ? undefined : { title: "", columns: [], rows: [] };
        return;
      case "table":
        this.#loading = { title: frame.title, columns: frame.columns, rows: [] };
        return;
      case "rows":
        for (const [id, position, cells] of frame.rows)
          this.#loading?.rows.push({ id, position, cells });
        return;
      case "ready":
        if (this.#loading) this.#held = { ...this.#loading, seq: frame.seq };
        this.#loading = undefined;
        this.#publish();
        this.#step({ type: "ready" });
        return;
      case "missed":
        // One change for every edit since the one this tab named.
        if (this.#held && frame.seq > this.#held.seq)
          this.#held = applyChange(this.#held, frame.seq, frame.change);
        return;
      case "change":
        if (!this.#held || frame.seq <= this.#held.seq) return;
        if (frame.seq !== this.#held.seq + 1) {
          // A change went missing. Ask for what this tab lacks.
          this.wake();
          return;
        }
        this.#held = applyChange(this.#held, frame.seq, frame.change);
        if (this.#state.name === "live") this.#publish();
        return;
      case "deleted":
        this.#end();
        return;
      case "refused":
        if (frame.code === "table_deleted") {
          this.#end();
          return;
        }
        // Anything but a plain no may pass: a lapsed sign-in is renewed by the
        // session, and a busy host answers later.
        if (frame.status === 401 || frame.status === 429 || frame.status >= 500) {
          this.#step({ type: "dropped" });
          return;
        }
        this.#held = undefined;
        this.access$.update(() => NO_ACCESS);
        this.#table$.next({ status: "unavailable", sentence: REFUSED });
        this.#step({ type: "refused" });
    }
  }

  #publish() {
    const shown = this.#table$.value;
    if (this.#held && !(shown.status === "ready" && shown.table === this.#held))
      this.#table$.next({ status: "ready", table: this.#held });
  }
}
