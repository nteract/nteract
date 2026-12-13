import { lexModuleImports } from "../shared/module-imports.ts";
import type { ResolvedLibraryDecision } from "./library-catalog.ts";

// Bound work on the viewer's main thread. Large bundles, unknown builds and
// dynamic imports use ordinary browser module discovery.
const MAX_SOURCE_BYTES = 64 * 1024;
const MAX_MODULES = 16;
const MAX_HINTS = 8;
const staticChunks: Record<string, string[]> | undefined =
  typeof __PAGES_LIBRARY_CHUNKS__ === "string" ? JSON.parse(__PAGES_LIBRARY_CHUNKS__) : undefined;

type Bindings = Record<string, { bytes: Uint8Array }>;

// Walk only reachable static imports, entry first. A Set's iterator visits
// newly added sources too, and won't revisit a binding through a cycle.
function* staticDependencies(entry: Uint8Array, imports: Bindings) {
  const sources = new Set([entry]);
  let remaining = MAX_SOURCE_BYTES - entry.byteLength;
  const decoder = new TextDecoder();
  for (const bytes of sources) {
    const source = decoder.decode(bytes);
    if (!source.includes("import") && !source.includes("export")) continue;
    for (const { kind, specifier } of lexModuleImports(source).imports ?? []) {
      if (kind !== "static") continue;
      if (!Object.hasOwn(imports, specifier)) {
        yield specifier;
        continue;
      }
      const next = imports[specifier].bytes;
      if (sources.size >= MAX_MODULES || sources.has(next) || next.byteLength > remaining) continue;
      sources.add(next);
      remaining -= next.byteLength;
    }
  }
}

export function modulePreloads(
  entry: Uint8Array,
  catalog: ResolvedLibraryDecision,
  {
    imports = {},
    chunks = staticChunks,
  }: { imports?: Bindings; chunks?: typeof staticChunks } = {},
): string[] | undefined {
  if (!chunks || catalog.kind !== "ready" || entry.byteLength > MAX_SOURCE_BYTES) return;
  const urls = new Set<string>();
  for (const specifier of staticDependencies(entry, imports)) {
    if (!Object.hasOwn(catalog.libraries, specifier)) continue;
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
