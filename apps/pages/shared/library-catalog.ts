// The view library catalog this build carries (scripts/library-catalog.mjs).
//
// scripts/build.mjs builds the catalog into public/catalog/<revision>/ and
// defines __PAGES_LIBRARY_CATALOG__ as that revision in both the Worker and
// the viewer bundle, beside the build id (shared/build-identity.ts). A view
// that becomes or stays executable records it as catalog_revision when it is
// saved (model/view-doc.ts setView). The viewer loads a view's pinned
// revision from this origin, and this one when the host doesn't serve the pin
// (viewer/library-catalog.ts).
//
// Unbundled code (unit tests, tsx) has no catalog build. It reports
// UNBUILT_LIBRARY_CATALOG, a well-formed revision that no host serves.

/** A catalog revision: the sha256 of its manifest's text, in hex. */
export const LIBRARY_REVISION = /^[a-f0-9]{64}$/;
export const UNBUILT_LIBRARY_CATALOG = "0".repeat(64);

/* global __PAGES_LIBRARY_CATALOG__ */
export const LIBRARY_CATALOG_REVISION =
  typeof __PAGES_LIBRARY_CATALOG__ === "string" && LIBRARY_REVISION.test(__PAGES_LIBRARY_CATALOG__)
    ? __PAGES_LIBRARY_CATALOG__
    : UNBUILT_LIBRARY_CATALOG;

/** One catalog file's path without its leading slash, as a regular
 * expression source: catalog/<revision>/<name>. Its one group is the
 * extension. */
export const LIBRARY_ROUTE = "catalog/[a-f0-9]{64}/[A-Za-z0-9_-]+[.](js|css|wasm|json|woff2?|ttf)";
/** The path of one catalog file: /catalog/<revision>/<name>. */
export const LIBRARY_PATH = new RegExp(`^/${LIBRARY_ROUTE}$`);

export const libraryPath = (revision: string, name: string) => `/catalog/${revision}/${name}`;

export const LIBRARY_CONTENT_TYPES: Readonly<Record<string, string>> = Object.freeze({
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  wasm: "application/wasm",
  json: "application/json; charset=utf-8",
});
