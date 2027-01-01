import { compileModuleView } from "./module-view.ts";
import { isExecutableView } from "./output-view.ts";
import { validTableId } from "./tables.ts";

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

/** The live tables a view reads. None for a view this build can't read. */
export function viewTables(view: ViewRecordLike): string[] {
  try {
    return viewDependencies(view)
      .map(({ source }) => source.source_id)
      .filter(validTableId);
  } catch {
    return [];
  }
}

/**
 * One dependency inventory for admission, reads and renderer subscriptions.
 * Byte-transfer aliases belong to compilation, not the public reference API.
 */
export function viewDependencies(view: ViewRecordLike): ViewDependencyRef[] {
  if (isExecutableView(view.media_type)) {
    const compiled = compileModuleView(view.spec);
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
