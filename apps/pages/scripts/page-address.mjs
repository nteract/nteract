// A Page or Project's address in a browser smoke. Once open, the viewer adds
// the slug its title gives (viewer/address-slug.ts), so an address a smoke
// checks may show `/p/<id>` or `/p/<id>/<slug>` (or `/project/<id>` with or
// without `/<slug>`) depending on timing. Smokes that test something else match
// either; navigation-smoke.mjs checks the slug itself.
//
// `/project/<id>` is the Project's listing; its open document is the same
// path with `?doc=1` (shared/routes.ts projectDocumentPath).

/** @param {string} text */
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A pattern for Page `pageId`'s full URL at `origin`, with or without a
 * slug, followed by exactly `fragment` (`#anchor`, or "" for none).
 * @param {string} origin
 * @param {string} pageId
 * @param {string} [fragment]
 */
export const pageAddress = (origin, pageId, fragment = "") =>
  new RegExp(`^${escape(origin)}/p/${escape(pageId)}(?:/[A-Za-z0-9_-]{1,80})?${escape(fragment)}$`);

/** A pattern for the full URL of Project `projectId`'s open document at
 * `origin`, with or without a slug, followed by exactly `fragment`
 * (`#anchor`, or "" for none).
 * @param {string} origin
 * @param {string} projectId
 * @param {string} [fragment]
 */
export const projectAddress = (origin, projectId, fragment = "") =>
  new RegExp(
    `^${escape(origin)}/project/${escape(projectId)}(?:/[A-Za-z0-9_-]{1,80})?\\?doc=1${escape(fragment)}$`,
  );

/** A pattern for the full URL of Project `projectId`'s listing at `origin`,
 * with or without a slug, followed by exactly `search` (`?sort=title`, or ""
 * for none).
 * @param {string} origin
 * @param {string} projectId
 * @param {string} [search]
 */
export const projectListingAddress = (origin, projectId, search = "") =>
  new RegExp(
    `^${escape(origin)}/project/${escape(projectId)}(?:/[A-Za-z0-9_-]{1,80})?${escape(search)}$`,
  );

/** The Page id in a `/p/<id>` or `/p/<id>/<slug>` URL. @param {string | URL} url */
export const pageIdOf = (url) => new URL(url).pathname.split("/")[2];
