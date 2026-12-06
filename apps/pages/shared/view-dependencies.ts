import { compileModuleView } from "./module-view.ts";
import { ANYWIDGET_MEDIA_TYPE, MODULE_MEDIA_TYPE } from "./anywidget-view.ts";
import { compileAnywidgetSpec } from "./anywidget-spec.ts";

export type PagesSourceBinding = import("../types/pages.d.ts").PagesSourceBinding;
export type ViewDependencyRef = {
  source: PagesSourceBinding;
  role: string;
  location: string;
  mediaType?: string;
};
export type ViewRecordLike = {
  media_type: string;
  spec?: unknown;
  data?: Record<string, PagesSourceBinding>;
};

/**
 * One dependency inventory for admission, reads and renderer subscriptions.
 * Byte-transfer aliases belong to compilation, not the public reference API.
 */
export function viewDependencies(view: ViewRecordLike): ViewDependencyRef[] {
  if ([ANYWIDGET_MEDIA_TYPE, MODULE_MEDIA_TYPE].includes(view.media_type)) {
    const compiled =
      view.media_type === MODULE_MEDIA_TYPE
        ? compileModuleView(view.spec as { module?: unknown; files?: unknown; imports?: unknown })
        : compileAnywidgetSpec(view.spec);
    if (!compiled.ok) throw Error(compiled.error);
    return compiled.dependencies.map(({ source, role, location, mediaType }) => ({
      source,
      role,
      location,
      ...(mediaType && { mediaType }),
    }));
  }
  return Object.entries(view.data as Record<string, PagesSourceBinding>).map(([name, source]) => ({
    source,
    role: "dataset",
    location: `data.${name}`,
  }));
}
