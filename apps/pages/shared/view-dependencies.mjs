// @ts-check
import { compileModuleView } from "./module-view.mjs";
import { ANYWIDGET_MEDIA_TYPE, MODULE_MEDIA_TYPE } from "./anywidget-view.mjs";
import { compileAnywidgetSpec } from "./anywidget-spec.mjs";

/**
 * @typedef {import("../types/pages.d.ts").PagesSourceBinding} PagesSourceBinding
 * @typedef {{
 *   source: PagesSourceBinding;
 *   role: string;
 *   location: string;
 *   mediaType?: string;
 * }} ViewDependencyRef
 * @typedef {{
 *   media_type: string;
 *   spec?: unknown;
 *   data?: Record<string, PagesSourceBinding>;
 * }} ViewRecordLike
 */

/** One dependency inventory for admission, reads and renderer subscriptions.
 * Byte-transfer aliases belong to compilation, not the public reference API.
 * @param {ViewRecordLike} view
 * @returns {ViewDependencyRef[]}
 */
export function viewDependencies(view) {
  if ([ANYWIDGET_MEDIA_TYPE, MODULE_MEDIA_TYPE].includes(view.media_type)) {
    const compiled =
      view.media_type === MODULE_MEDIA_TYPE
        ? compileModuleView(
            /** @type {{ module?: unknown; files?: unknown; imports?: unknown }} */ (view.spec),
          )
        : compileAnywidgetSpec(view.spec);
    if (!compiled.ok) throw Error(compiled.error);
    return compiled.dependencies.map(({ source, role, location, mediaType }) => ({
      source,
      role,
      location,
      ...(mediaType && { mediaType }),
    }));
  }
  return Object.entries(/** @type {Record<string, PagesSourceBinding>} */ (view.data)).map(
    ([name, source]) => ({
      source,
      role: "dataset",
      location: `data.${name}`,
    }),
  );
}
