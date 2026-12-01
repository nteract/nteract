// @ts-check
import { bindingOf, validSourceId } from "./sources.mjs";
import { standardImports } from "./widget-imports.mjs";
import { ESM_MEDIA_TYPE } from "./anywidget-view.mjs";

// A file binding names a Page source, whatever its format. The viewer
// decides how its bytes reach the view (viewer/anywidget-view.mjs dataShape).
// Each alias is local to a single view's iframe.
/**
 * @param {{ module?: unknown; files?: unknown; imports?: unknown }} spec
 * @returns {{ ok: true; dependencies: import("../types/pages.d.ts").PagesViewDependency[] } | { ok: false; error: string }}
 */
export function compileModuleView(spec) {
  const entrySource = bindingOf(spec.module);
  if (
    Object.keys(spec).some((key) => !["module", "files", "imports"].includes(key)) ||
    !entrySource
  )
    return {
      ok: false,
      error: "A module view needs a module source binding and optional data and imports.",
    };
  const files = spec.files === undefined ? {} : spec.files;
  if (!files || typeof files !== "object" || Array.isArray(files) || Object.keys(files).length > 16)
    return { ok: false, error: "data must map at most 16 import names to Page sources." };
  /** @type {import("../types/pages.d.ts").PagesViewDependency[]} */
  const dependencies = [
    {
      name: "entry",
      role: "module",
      location: "module",
      source: entrySource,
      mediaType: ESM_MEDIA_TYPE,
    },
  ];
  for (const [alias, binding] of Object.entries(files)) {
    const source = bindingOf(binding);
    if (!validSourceId(alias) || !source)
      return {
        ok: false,
        error: "Each file needs a safe alias and a source_id with optional revision.",
      };
    dependencies.push({
      name: "data/" + alias,
      role: "file",
      location: "data." + alias,
      source,
    });
  }
  const imports = spec.imports === undefined ? {} : spec.imports;
  if (
    !imports ||
    typeof imports !== "object" ||
    Array.isArray(imports) ||
    Object.keys(imports).length > 16
  )
    return { ok: false, error: "imports must map at most 16 names to JavaScript sources." };
  for (const [name, binding] of Object.entries(imports)) {
    const source = bindingOf(binding);
    if (
      !/^[a-z][a-z0-9-]{0,63}$/.test(name) ||
      name in Object.prototype ||
      standardImports.includes(name) ||
      !source
    )
      return {
        ok: false,
        error:
          "Each import needs a unique bare name outside the standard libraries and a source binding.",
      };
    dependencies.push({
      name: "import/" + name,
      role: "import",
      location: "imports." + name,
      source,
      mediaType: ESM_MEDIA_TYPE,
    });
  }
  return { ok: true, dependencies };
}
