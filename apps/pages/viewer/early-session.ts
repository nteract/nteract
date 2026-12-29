// The viewer's first session check and, on a Page route, its first connection
// discovery, both started by theme.js in <head> so they overlap the app bundle
// and WASM downloads instead of waiting for them.
//
// Hand-off invariant: theme.js leaves at most one in-flight request in each
// slot, window[EARLY_SESSION] and window[EARLY_CONNECT]. The viewer's first
// session refresh takes the session slot, and its first /api/connect for the
// same Page takes the connect slot. Taking deletes the property, so each is
// used once; every later request fetches. A slot holds the raw Response
// promise, so request() still observes its headers, parses it and applies its
// errors and deadline. A dashboard click follows the same hand-off with
// its own slot, passed directly to the opening session.
//
// The answer must still describe the current cookie when the viewer takes it.
// A slot is dropped, and the viewer fetches, when the tab becomes visible
// (the trigger browser-session.ts uses to notice a sign-in in another tab),
// on a back/forward cache restore, or when it is older than its bound
// (EARLY_SESSION_MAX_AGE_MS, EARLY_CONNECT_MAX_AGE_MS).
import { isProjectDocumentRoute, readPageRoute } from "../shared/routes.ts";

export type EarlyPreviewAnswer =
  | { ok: true; principal: string; preview: Record<string, unknown> }
  | { ok: false; status: number };
export type EarlySlot = {
  key: string;
  response: Promise<Response>;
  controller: AbortController;
  startedAt: number;
  drop: () => void;
  dropped: Set<() => void>;
  release: () => void;
  answer?: Promise<EarlyPreviewAnswer>;
};
export type EarlyWindowLike = {
  location: { href: string };
  fetch: typeof globalThis.fetch;
  document?: {
    visibilityState?: string;
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  };
  addEventListener?: (type: string, listener: (event: PageTransitionEvent) => void) => void;
  removeEventListener?: (type: string, listener: (event: PageTransitionEvent) => void) => void;
};
export type EarlySlotHost = Window | typeof globalThis | Record<string, unknown>;

export const SESSION_URL = "/api/auth/session";
export const EARLY_SESSION = "__pagesEarlySession";
export const EARLY_CONNECT = "__pagesEarlyConnect";

// Measured from the request's start. A cold load takes the slot
// about 1.4 s after theme.js starts it (session start ~0.27 s, WASM done
// ~1.66 s). 5 s covers that on slower links; past it, one more round trip is a
// small share of the load and the answer is old enough to have been overtaken.
export const EARLY_SESSION_MAX_AGE_MS = 5_000;
// The connection discovery is taken later: only once the WASM runtimes are
// up. On Fast 3G with nothing cached that is about 11 s after theme.js starts
// it, and a refetch then costs a full round trip before the socket opens.
// Discovery names the host and the access to expect; it grants nothing. The
// sync socket's admission checks the cookie and access again, so an older
// discovery only risks a refused socket, which reconnects with a fresh one.
export const EARLY_CONNECT_MAX_AGE_MS = 20_000;

// The viewer's own routes. theme.js also loads on /connect and the OAuth
// pages, which never check the session; an unknown path just loses the head
// start.
const VIEWER_ROUTES = new Set(["home", "page", "project", "trash", "inbox"]);

/**
 * The discovery request PageSession.openConnection makes for a Page.
 * `sync=automerge` says this build also speaks plain Automerge sync.
 */
export const connectUrl = (pageId: string): string =>
  `/api/connect?page=${encodeURIComponent(pageId)}&sync=automerge`;

/**
 * The discovery request the head script makes for a Project's content
 * document before the viewer resolves its `document_id`.
 */
export const projectConnectUrl = (projectId: string): string =>
  `/api/connect?project=${encodeURIComponent(projectId)}&sync=automerge`;

const monotonic = () => globalThis.performance.now();

type EarlySlotName = typeof EARLY_SESSION | typeof EARLY_CONNECT;
export type EarlySlots = Partial<Record<EarlySlotName, EarlySlot>>;

/**
 * Put one request in `win[slotName]` with the invalidation listeners.
 * `key` names what a consumer must ask for to adopt it.
 */
function startEarly(
  win: EarlyWindowLike,
  slotName: EarlySlotName,
  key: string,
  url: string,
  init: RequestInit,
  now: () => number,
  slots: EarlySlots = win as EarlySlots,
): EarlySlot {
  const controller = new AbortController();
  const response = win.fetch(url, { ...init, signal: controller.signal });
  // The consumer handles failures; a request nobody takes must not report an
  // unhandled rejection.
  response.catch(() => {});
  const page = win.document;
  const onVisibility = () => {
    if (page?.visibilityState === "visible") drop();
  };

  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) drop();
  };

  const slot: EarlySlot = {
    key,
    response,
    controller,
    startedAt: now(),
    // Called when the tab drops this request, not when the viewer takes it.
    drop,
    dropped: new Set(),
    release() {
      page?.removeEventListener?.("visibilitychange", onVisibility);
      win.removeEventListener?.("pageshow", onPageShow);
    },
  };
  function drop() {
    if (slots[slotName] !== slot) return;
    delete slots[slotName];
    slot.release();
    controller.abort();
    // A listener may unsubscribe while this runs; call the ones held now.
    const listeners = Array.from(slot.dropped);
    slot.dropped.clear();
    for (const listener of listeners) listener();
  }
  page?.addEventListener?.("visibilitychange", onVisibility);
  win.addEventListener?.("pageshow", onPageShow);
  slots[slotName] = slot;
  return slot;
}

/**
 * Take `win[slotName]`, at most once. Returns undefined when there is none,
 * it was started for another key, or it is too old to describe the current
 * cookie.
 */
function takeEarly(
  win: EarlySlotHost,
  slotName: EarlySlotName,
  key: string,
  now: () => number,
  maxAge: number,
): EarlySlot | undefined {
  const slots = win as EarlySlots;
  const early = slots[slotName];
  if (!early) return undefined;
  delete slots[slotName];
  early.release();
  if (early.key === key && now() - early.startedAt <= maxAge) return early;
  early.controller.abort();
  return undefined;
}

/**
 * Start the session check from the head script, on viewer routes only.
 */
export function startEarlySession(win: EarlyWindowLike, now: () => number = monotonic) {
  if (!VIEWER_ROUTES.has(readPageRoute(win.location.href).kind)) return;
  // Must stay identical to request(SESSION_URL): a GET with default
  // (same-origin) credentials, no headers, and only a signal added.
  startEarly(win, EARLY_SESSION, SESSION_URL, SESSION_URL, {}, now);
}

/**
 * Start the Page or Project's connection discovery from the head script, on a
 * Page route or a Project's document address only. It runs beside the session check, so a document
 * this device has never opened doesn't wait for the session answer before it
 * asks. It also asks for the read-only preview (model/page-preview.ts), which
 * the shell may show while the editor loads (boot-preview.ts); openConnection
 * ignores that field.
 */
export function startEarlyConnect(win: EarlyWindowLike, now: () => number = monotonic) {
  const route = readPageRoute(win.location.href);
  const target =
    route.kind === "page"
      ? { key: route.pageId, url: `${connectUrl(route.pageId)}&preview=1` }
      : isProjectDocumentRoute(route)
        ? { key: route.projectId, url: `${projectConnectUrl(route.projectId)}&preview=1` }
        : null;
  if (!target) return;
  startDiscovery(win, target, now);
}

// A dashboard click has its own slot. A competing navigation (even to the
// same Page), a card reader or an old reconnect must never take its answer.
export function startPageDiscovery(pageId: string, win: EarlyWindowLike = globalThis) {
  const slots: EarlySlots = {};
  const request = startDiscovery(
    win,
    { key: pageId, url: `${connectUrl(pageId)}&preview=1` },
    monotonic,
    slots,
  );
  return { slots, preview: earlyConnectAnswer(pageId, slots), drop: request.drop };
}

function startDiscovery(
  win: EarlyWindowLike,
  target: { key: string; url: string },
  now: () => number,
  slots?: EarlySlots,
) {
  // Otherwise identical to openConnection's request: a GET with default
  // credentials, no headers, and only a signal added.
  const slot = startEarly(win, EARLY_CONNECT, target.key, target.url, {}, now, slots);
  // Tee the body before the session reads it. This reader is registered
  // first, so it clones before openConnection's request() consumes the
  // original.
  slot.answer = slot.response
    .then((response) =>
      response.ok && /json/i.test(response.headers.get("content-type") ?? "")
        ? response
            .clone()
            .json()
            .then((body) => previewAnswer(body, response.status))
        : ({ ok: false, status: response.status } as EarlyPreviewAnswer),
    )
    .catch(() => ({ ok: false, status: 0 }) as EarlyPreviewAnswer);
  return slot;
}

/**
 * The part of a discovery answer the boot preview may use:
 * `{ ok: true, principal, preview }` when the host authenticated a principal
 * that can read the Page and sent a preview, otherwise `{ ok: false, status }`.
 * A Page in Trash is refused here too: its preview would hide the Trash
 * notice the live Page shows.
 */
export function previewAnswer(body: unknown, status: number = 200): EarlyPreviewAnswer {
  const record =
    body !== null && typeof body === "object"
      ? (body as {
          identity?: { principal?: unknown };
          access?: { canRead?: unknown };
          trash?: unknown;
          preview?: unknown;
          page_id?: unknown;
          view_snapshots?: unknown;
          previewHeads?: unknown;
          documentId?: unknown;
        })
      : null;
  const principal = record?.identity?.principal;
  if (
    status < 200 ||
    status >= 300 ||
    typeof principal !== "string" ||
    principal === "" ||
    record?.access?.canRead === false ||
    record?.trash ||
    !record?.preview ||
    typeof record.preview !== "object"
  )
    return { ok: false, status };
  return {
    ok: true,
    principal,
    preview: {
      ...record.preview,
      ...(record.previewHeads ? { heads: record.previewHeads, documentId: record.documentId } : {}),
      // Project discovery is keyed by Project, but its private assets
      // belong to the content Page the host authorized for this caller.
      ...(record.view_snapshots
        ? {
            view_snapshots: record.view_snapshots,
            snapshotPageId: typeof record.page_id === "string" ? record.page_id : undefined,
          }
        : {}),
    },
  };
}

/**
 * The head script's discovery of `pageId` for the boot preview, without
 * taking it: `{ answer, onInvalidate }`, or null when there is none for that
 * Page. `answer` resolves with previewAnswer's result. `onInvalidate(fn)`
 * calls `fn` if the tab drops the request (visibility or a back/forward
 * cache restore) and returns its unsubscribe.
 */
export function earlyConnectAnswer(
  pageId: string,
  win: EarlySlotHost = globalThis,
): {
  answer: Promise<EarlyPreviewAnswer>;
  onInvalidate: (listener: () => void) => () => boolean;
} | null {
  const early = (win as EarlySlots)[EARLY_CONNECT];
  if (early?.key !== pageId || !early.answer) return null;
  return {
    answer: early.answer,
    onInvalidate(listener) {
      early.dropped.add(listener);
      return () => early.dropped.delete(listener);
    },
  };
}

/**
 * Take the head script's session request, at most once.
 */
export function takeEarlySession(
  win: EarlySlotHost = globalThis,
  now: () => number = monotonic,
): EarlySlot | undefined {
  return takeEarly(win, EARLY_SESSION, SESSION_URL, now, EARLY_SESSION_MAX_AGE_MS);
}

/**
 * One session check through `request`. The first call adopts the head
 * script's request when one is still current; a transport failure or 5xx
 * there falls back to a normal request instead of surfacing the early error.
 * Any other status, 401 included, is the answer.
 */
export function requestSession<T>(
  request: (
    url: string,
    options?: RequestInit,
    runtime?: import("./request.ts").RequestRuntimeOptions,
  ) => Promise<T>,
  { win = globalThis, now = monotonic }: { win?: EarlySlotHost; now?: () => number } = {},
): Promise<T> {
  const early = takeEarlySession(win, now);
  if (!early) return request(SESSION_URL);
  return request(
    SESSION_URL,
    {},
    {
      fetch: (url, init) => adopt(early, url, init, (status) => status < 500),
    },
  );
}

/**
 * One connection discovery for `pageId` through `request`. The first call
 * adopts the head script's request for the same Page when it succeeded. Any
 * refusal asks again: a Page this tab created is unknown to the host until its
 * registration lands, which can be after the head script asked.
 */
export function requestConnect<T>(
  pageId: string,
  request: (
    url: string,
    options?: RequestInit,
    runtime?: import("./request.ts").RequestRuntimeOptions,
  ) => Promise<T>,
  {
    win = globalThis,
    now = monotonic,
    earlyKey = pageId,
  }: { win?: EarlySlotHost; now?: () => number; earlyKey?: string | null } = {},
): Promise<T> {
  const url = connectUrl(pageId);
  const early = takeEarly(win, EARLY_CONNECT, earlyKey ?? pageId, now, EARLY_CONNECT_MAX_AGE_MS);
  if (!early) return request(url);
  return request(
    url,
    {},
    {
      fetch: (url, init) => adopt(early, url, init, (status) => status >= 200 && status < 300),
    },
  );
}

/**
 * The early response when `usable(status)`, else the request it stood in for.
 */
async function adopt(
  early: EarlySlot,
  url: RequestInfo | URL,
  init: RequestInit | undefined,
  usable: (status: number) => boolean,
): Promise<Response> {
  const signal = init?.signal;
  // request()'s deadline or caller abort also cancels the early fetch and its body.
  signal?.addEventListener("abort", () => early.controller.abort(signal.reason), { once: true });
  try {
    const response = await early.response;
    if (usable(response.status)) return response;
    void response.body?.cancel().catch(() => {});
  } catch {
    signal?.throwIfAborted();
  }
  // The same fetch request() makes when there is no early request.
  return globalThis.fetch(url, init);
}
