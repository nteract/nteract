// When the Page editor starts, and the preload for Automerge's WASM, which
// the editor chunk awaits before a Page opens (scripts/browser-wasm.mjs).
// The shell doesn't name the WASM: theme.js adds the preload in <head>, beside
// app.js, on a route whose editor starts at boot. Anywhere else app.js adds it
// when the editor starts. The download overlaps the editor chunk's either way.
//
// The preload must match the chunk's fetch(url): same URL, and crossorigin,
// so the preload is a CORS same-origin-credentials request like fetch(url).
// Otherwise the browser downloads the file twice.

/* global __PAGES_AUTOMERGE_WASM_URL__ */
/** scripts/build.mjs defines the content-hashed URL in theme.js and app.js.
 * Unbundled code (tests) gets the source name. */
export const AUTOMERGE_WASM_URL =
  typeof __PAGES_AUTOMERGE_WASM_URL__ === "string"
    ? __PAGES_AUTOMERGE_WASM_URL__
    : "/automerge.wasm";

/**
 * When the editor starts on `route` (shared/routes.ts):
 *
 * - `boot`: a Page or Project content opens a document, which waits on the
 *   editor, and a live table's own page draws with the editor's grid. It starts beside app.js, at the default priority.
 * - `account`: Home (/), /pages, /projects and /inbox list, but a Page or
 *   Project usually opens next. The editor warms once the session names an
 *   account, with the WASM at low priority, so the first screen's requests and
 *   card images keep the link. A visitor who isn't signed in can't open a Page
 *   from these, so nothing downloads for them.
 * - `open`: anything else waits until a Page opens: /trash, where people
 *   restore or delete, and a missing route, which also covers the Worker's own
 *   pages that load theme.js (/connect, OAuth).
 */
export function editorStart(
  route: { kind?: string } | null | undefined,
): "boot" | "account" | "open" {
  switch (route?.kind) {
    case "page":
    case "project":
    case "table":
      return "boot";
    case "home":
    case "pages":
    case "projects":
    case "inbox":
      return "account";
    default:
      return "open";
  }
}

/**
 * Add the WASM preload to `page`'s head unless it has one. Returns whether
 * it added one. `priority` sets `fetchpriority`; the chunk's fetch(url) still
 * reuses the preload, since priority isn't part of the match.
 */
export function preloadWasm(
  page: Document | null | undefined,
  {
    url = AUTOMERGE_WASM_URL,
    priority = null,
  }: { url?: string; priority?: "low" | "high" | null } = {},
): boolean {
  const head = page?.head;
  if (!head) return false;
  for (const link of head.querySelectorAll('link[rel="preload"]'))
    if (link.getAttribute("href") === url) return false;
  const link = page.createElement("link");
  link.setAttribute("rel", "preload");
  link.setAttribute("as", "fetch");
  link.setAttribute("crossorigin", "anonymous");
  if (priority) link.setAttribute("fetchpriority", priority);
  link.setAttribute("href", url);
  head.append(link);
  return true;
}
