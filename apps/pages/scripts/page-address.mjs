// A Page or Project's address in a browser smoke. Once one is open, the viewer
// adds the slug its title gives (viewer/address-slug.ts) about a second after
// the title is known, so an address a smoke checks may show `/p/<id>` or
// `/p/<id>/<slug>` depending on timing, and `/project/<id>` likewise. Smokes that test something else match
// either; navigation-smoke.mjs checks the slug itself.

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

/** A pattern for Project `projectId`'s full URL at `origin`, with or without a
 * slug.
 * @param {string} origin
 * @param {string} projectId
 */
export const projectAddress = (origin, projectId) =>
  new RegExp(`^${escape(origin)}/project/${escape(projectId)}(?:/[A-Za-z0-9_-]{1,80})?$`);

/** The Page id in a `/p/<id>` or `/p/<id>/<slug>` URL. @param {string | URL} url */
export const pageIdOf = (url) => new URL(url).pathname.split("/")[2];
