// The Page reader: one Page's document, view replicas and source store, read
// over a sync connection and held only as long as its caller draws from
// them. The card picture backfill uses it (card-backfill.ts,
// docs/adr/pages-card-picture-backfill.md); it knows nothing about cards.
// The render page (render-page.ts) checks its own connect answer and opens
// the socket half, `connectPageReader`, over its render routes.
//
// It is not a Page session (session.ts). It keeps the document in memory
// (a DocStore over a MemoryByteStore), writes nothing to browser storage,
// takes no per-tab replica identity, and never sends a selection, so it
// never appears in the Page's activity list. The host still sees an ordinary
// sync socket: it counts toward the Page's connection limits and its usage
// logs. The reader is read-only; nothing here changes the document.
// It loads with the editor (page-editor.ts), whose Automerge runtime it uses.
//
// `openPageReader` resolves once the connect answer names the account (as
// the Page's owner, when `owner` is set), the socket is admitted, and the
// local document satisfies `until`. A document that doesn't within
// `catchUpMs` rejects with `stale`.
import {
  Observable,
  asyncScheduler,
  concatMap,
  filter,
  firstValueFrom,
  fromEventPattern,
  of,
  race,
  startWith,
  timeout,
} from "rxjs";
import { SyncClient } from "../sync/client.ts";
import { DocStore, MemoryByteStore } from "../sync/doc-store.ts";
import { socketTransport } from "../sync/wire.ts";
import { BACKEND_LIMITS } from "../model/limits.ts";
import { BUILD_FEATURES } from "../model/schema-features.ts";
import {
  derivedDocumentId,
  sourcesDocUuid,
  stateDocUuid,
  tableDocumentId,
  viewDocumentId,
} from "../shared/document-ids.ts";
import { admissionCloseOutcome } from "../shared/admission.ts";
import { HostDocReplica } from "./host-doc-replica.ts";
import { PageSourceStore, sourcesAnswer$ } from "./page-source-store.ts";
import { VIEW_CLOSE_DELAY_MS, ViewReplicas } from "./view-replicas.ts";
import { TableReplicas } from "./table-replicas.ts";
import { connectUrl } from "./early-session.ts";
import { connectionAccess, pageSyncAddress, socketOpened } from "./page-connection.ts";
import { request } from "./request.ts";

export type PageReaderRefusal = "not_owner" | "busy" | "stale" | "unavailable";
export type PageReader = {
  doc: import("@automerge/automerge/slim").Doc<import("../types/pages.d.ts").PageDoc>;
  views: ViewReplicas;
  /** The Page's live tables (table-replicas.ts), for drawing. */
  tables: Pick<TableReplicas<import("./table-replicas.ts").TableHandle>, "hold">;
  sources: PageSourceStore;
  /** What the reader knows about the Page's sources document
   * (page-source-store.ts `sourcesAnswer$`), for views that draw from it. */
  sourcesAnswer$: import("rxjs").Observable<import("./page-source-store.ts").SourcesAnswerState>;
  /** The Page's shared view state document (`pages.state`), or undefined when
   * none exists or hasn't opened yet. */
  stateDoc$: import("rxjs").Observable<
    import("../shared/view-state.ts").ViewStateDocShape | undefined
  >;
  /** Close the sync socket and stop every lookup and retry
   * (host-doc-replica.ts `halt`). The document, the view replicas and the
   * source store keep what they read, so what was drawn from them stays. */
  disconnect: () => void;
  close: () => void;
};

/** How long the reader waits for the document to satisfy `until`. */
export const PAGE_READER_CATCH_UP_MS = 10_000;

/** Errors with `signal`'s reason once it aborts, and emits nothing before. */
const aborted$ = (signal: AbortSignal) =>
  new Observable<never>((subscriber) => {
    const fail = () => subscriber.error(signal.reason);
    if (signal.aborted) return fail();
    signal.addEventListener("abort", fail, { once: true });
    return () => signal.removeEventListener("abort", fail);
  });

/** A reason the reader could not open the Page. */
export class PageReaderRefused extends Error {
  declare reason: PageReaderRefusal;
  constructor(reason: PageReaderRefusal, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PageReaderRefused";
    this.reason = reason;
  }
}

const plainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

type PageReaderDoc = PageReader["doc"];

/** The fields of a connect answer the reader's socket and replicas use,
 * checked by the caller. `documents` names the sources document, when the
 * Page has one. */
export type PageReaderAnswer = {
  serverSenderId: string;
  documentId: string;
  documents?: unknown;
};

/**
 * Open `pageId` as `principal`.
 *
 * - `owner`: refuse with `not_owner` unless the account owns the Page.
 * - `until(doc)`: whether the document has caught up; checked on load and
 *   after each change, in order. Defaults to the first synchronized load.
 *
 * Close the result when done; an abort of `signal` closes it too.
 */
export async function openPageReader({
  pageId,
  principal,
  owner = false,
  until = () => true,
  signal,
  href = globalThis.location.href,
  catchUpMs = PAGE_READER_CATCH_UP_MS,
  connect = (url, init) => request(url, init),
}: {
  pageId: string;
  principal: string;
  owner?: boolean;
  until?: (doc: PageReaderDoc) => boolean | Promise<boolean>;
  signal: AbortSignal;
  href?: string;
  catchUpMs?: number;
  connect?: (url: string, init: RequestInit) => Promise<unknown>;
}): Promise<PageReader> {
  const answer = await connect(connectUrl(pageId), { signal });
  signal.throwIfAborted();
  if (!plainObject(answer) || !plainObject(answer.identity))
    throw new PageReaderRefused("unavailable", "The Page connection had no identity");
  const access = connectionAccess(answer.access);
  // The connect answer decides who the account is to the Page, whatever the
  // caller's listing said.
  if (answer.identity.principal !== principal || (owner && access.role !== "owner"))
    throw new PageReaderRefused("not_owner", "This account doesn't own the Page");
  if (typeof answer.serverSenderId !== "string" || typeof answer.documentId !== "string")
    throw new PageReaderRefused("unavailable", "The Page connection named no document");
  return connectPageReader({
    pageId,
    answer: answer as PageReaderAnswer,
    address: (sender) => {
      const address = pageSyncAddress(pageId, href, null, BUILD_FEATURES);
      address.searchParams.set("sender", sender);
      return address;
    },
    until,
    signal,
    catchUpMs,
  });
}

/**
 * The reader's socket and replicas, from a connect answer the caller has
 * already checked. `address(peerId)` is the sync socket's address; `request`
 * is the `fetch` the source store reads asset bytes with (global `fetch`
 * when absent). Resolves and rejects as `openPageReader` does once its
 * answer is checked: `busy` or `unavailable` when the socket doesn't open,
 * `stale` when the document doesn't satisfy `until` within `catchUpMs`.
 * An abort of `signal` rejects every wait at once with its reason, and a
 * load it interrupts opens no socket. `scheduler` runs the reader's
 * timers: the catch-up bound and its replicas' lookups.
 *
 * With `awaitSources`, it also waits until the sources document's answer is
 * no longer `unknown` (page-source-store.ts `sourcesAnswer`): open, settled
 * as none, or unreachable. Discovery that names the document starts its
 * lookup; discovery that names none answers at once. With `awaitState`, it
 * also discovers and waits the same way for `pages.state` when discovery
 * advertises one; without `awaitState`, `pages.state` is not looked up.
 * Nothing but an abort bounds these waits: a lookup that keeps failing ends
 * `failed`, which reads as unreachable, and the caller's own deadline aborts
 * one that runs on.
 */
export async function connectPageReader({
  pageId,
  answer,
  address,
  request: assetRequest,
  until = () => true,
  awaitSources = false,
  awaitState = false,
  signal,
  catchUpMs = PAGE_READER_CATCH_UP_MS,
  scheduler = asyncScheduler,
}: {
  pageId: string;
  answer: PageReaderAnswer;
  address: (peerId: string) => URL;
  request?: typeof fetch;
  until?: (doc: PageReaderDoc) => boolean | Promise<boolean>;
  awaitSources?: boolean;
  awaitState?: boolean;
  signal: AbortSignal;
  catchUpMs?: number;
  scheduler?: import("rxjs").SchedulerLike;
}): Promise<PageReader> {
  signal.throwIfAborted();
  const peerId = `b-${crypto.randomUUID()}`;
  const backend = await SyncClient.load({
    store: new DocStore(new MemoryByteStore()),
    ...BACKEND_LIMITS,
    peerId,
  });
  if (signal.aborted) {
    backend.shutdown();
    signal.throwIfAborted();
  }
  const sockets: WebSocket[] = [];
  // Whether the socket is up: lookups run only on it, and none starts once
  // it closes.
  let linked = true;
  const lookups: import("./host-doc-replica.ts").HostDocReplicaOptions = {
    find: (id, options) => backend.find(id, options),
    linked: () => linked,
    stored: () => false,
    scheduler,
  };
  const sources = new HostDocReplica({
    ...lookups,
    derive: async () => derivedDocumentId(await sourcesDocUuid(pageId)),
  });
  const viewState = new HostDocReplica({
    ...lookups,
    derive: async () => derivedDocumentId(await stateDocUuid(pageId)),
  });
  const views = new ViewReplicas({
    ...lookups,
    pageId,
    viewDocumentId,
    closeDelay: VIEW_CLOSE_DELAY_MS,
  });
  const tables = new TableReplicas({
    ...lookups,
    find: (id, options) => backend.find(id, options),
    // A reader edits nothing, so nothing here is refused or awaits a receipt.
    forget: async () => {},
    changed: () => {},
    pageId,
    tableDocumentId,
  });
  const store = new PageSourceStore({
    pageId,
    doc$: sources.doc$,
    demand: () => sources.demand(),
    ...(assetRequest && { request: assetRequest }),
  });
  // The reader reads no stored copy, so its sources and state replicas are
  // never `checked` and the link never decides their answer.
  const answer$ = sourcesAnswer$(sources.state$.state$, of(null));
  const stateAnswer$ = sourcesAnswer$(viewState.state$.state$, of(null));
  const disconnect = () => {
    linked = false;
    for (const socket of sockets) socket.close();
    sources.halt();
    viewState.halt();
    views.halt();
    tables.halt();
  };
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", close);
    store.destroy();
    views.close();
    tables.close();
    viewState.close();
    sources.close();
    disconnect();
    backend.shutdown();
  };
  signal.addEventListener("abort", close, { once: true });

  try {
    const socket = new WebSocket(address(peerId));
    socket.binaryType = "arraybuffer";
    sockets.push(socket);
    let refusal: ReturnType<typeof admissionCloseOutcome>;
    socket.addEventListener("close", (event) => {
      refusal ??= admissionCloseOutcome(event);
    });
    try {
      await socketOpened(socket, signal);
    } catch (cause) {
      signal.throwIfAborted();
      throw new PageReaderRefused(
        refusal?.code === "temporarily_unavailable" ? "busy" : "unavailable",
        "The Page's sync connection didn't open",
        { cause },
      );
    }
    signal.throwIfAborted();
    backend.addConnection(socketTransport(socket), { hostId: answer.serverSenderId });
    const handle = await backend.find(answer.documentId, { signal });
    signal.throwIfAborted();
    sources.discovered(answer as Parameters<HostDocReplica["discovered"]>[0]);
    if (awaitState)
      viewState.discovered(
        answer as Parameters<HostDocReplica["discovered"]>[0],
        "state",
        "pages.state",
      );
    views.connected();
    tables.connected();

    const caughtUp = async () => {
      const doc = handle.doc();
      return doc ? await until(doc as PageReaderDoc) : false;
    };
    // The first find synchronized once; later changes may still bring the
    // document up to what the caller waits for. Each change checks, in order.
    const reached = await firstValueFrom(
      race(
        fromEventPattern(
          (listener) => handle.on("change", listener),
          (listener) => handle.off("change", listener),
        ).pipe(
          startWith(null),
          concatMap(() => caughtUp()),
          filter(Boolean),
          timeout({ first: catchUpMs, with: () => of(false), scheduler }),
        ),
        aborted$(signal),
      ),
    );
    if (!reached)
      throw new PageReaderRefused("stale", "The Page didn't reach the state the reader waited for");
    signal.throwIfAborted();
    const doc = handle.doc();
    if (!doc) throw new PageReaderRefused("unavailable", "The Page's document didn't load");
    const waits: Promise<unknown>[] = [];
    if (awaitSources)
      waits.push(
        firstValueFrom(
          race(answer$.pipe(filter((state) => state !== "unknown")), aborted$(signal)),
        ),
      );
    if (awaitState)
      waits.push(
        firstValueFrom(
          race(stateAnswer$.pipe(filter((state) => state !== "unknown")), aborted$(signal)),
        ),
      );
    if (waits.length) await Promise.all(waits);
    signal.throwIfAborted();
    return {
      doc: doc as PageReaderDoc,
      views,
      tables,
      sources: store,
      sourcesAnswer$: answer$,
      stateDoc$: viewState.doc$,
      disconnect,
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
