// @ts-check
/** Every `recordStorage` a Page record may name that this build opens: plain
 * Automerge sync only. The Page host refuses any other mode with
 * "Unsupported Page record storage mode", unless the Page is deleted, and
 * the build receipt records this list as `record_storage`, so a deployment
 * can refuse a release that would fail to open the Pages it already holds. */
export const RECORD_STORAGE_MODES = Object.freeze(["automerge"]);

/** Plain history format and admission capabilities this build implements.
 * The build receipt records them as `plain_storage_formats`. */
export const PLAIN_STORAGE_FORMATS = Object.freeze(["doc-store-v2-host-actor-prefix"]);
