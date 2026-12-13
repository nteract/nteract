import { lexModuleImports } from "../shared/module-imports.ts";
import type { ResolvedLibraryDecision } from "./library-catalog.ts";

// Bound work on the viewer's main thread. Large bundles, unknown builds and
// dynamic imports use ordinary browser module discovery.
const MAX_ENTRY_BYTES = 64 * 1024;
const MAX_HINTS = 8;
const staticChunks: Record<string, string[]> | undefined =
  typeof __PAGES_LIBRARY_CHUNKS__ === "string" ? JSON.parse(__PAGES_LIBRARY_CHUNKS__) : undefined;

export function modulePreloads(
  entry: Uint8Array,
  catalog: ResolvedLibraryDecision,
  chunks = staticChunks,
): string[] | undefined {
  if (!chunks || catalog.kind !== "ready" || entry.length > MAX_ENTRY_BYTES) return;
  const source = new TextDecoder().decode(entry);
  if (!source.includes("import") && !source.includes("export")) return;
  const urls = new Set<string>();
  for (const { kind, specifier } of lexModuleImports(source).imports ?? []) {
    if (kind !== "static" || !Object.hasOwn(catalog.libraries, specifier)) continue;
    // Match the bytes of the library entry, then resolve its imports in
    // the selected catalog, even when a view uses an older revision.
    const library = catalog.libraries[specifier];
    const integrity = catalog.integrity[library];
    if (!integrity || !Object.hasOwn(chunks, integrity)) continue;
    for (const file of chunks[integrity]) {
      const url = new URL(file, library).href;
      if (Object.hasOwn(catalog.integrity, url)) urls.add(url);
      if (urls.size === MAX_HINTS) return [...urls];
    }
  }
  return urls.size ? [...urls] : undefined;
}
