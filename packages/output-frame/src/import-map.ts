// The frame's one import map, built at mount (runtime.ts): the view's
// libraries from the mount payload (payload.ts checkLibraries), then each
// name the view binds, its imports and data/ files, as a blob URL. A bound
// name never replaces a library: the view's own code must not stand in for a
// module the page names as a library. `integrity`, the library modules' sha256
// values from the payload, makes the browser refuse a library module whose
// bytes differ.
export function frameImportMap(
  libraries: Record<string, string> | undefined,
  bound: Iterable<readonly [string, string]>,
  integrity?: Record<string, string>,
): { imports: Record<string, string>; integrity?: Record<string, string> } {
  const imports: Record<string, string> = { ...libraries };
  for (const [name, url] of bound) {
    if (Object.hasOwn(imports, name)) throw Error("A bound import shadows a library: " + name);
    imports[name] = url;
  }
  return integrity ? { imports, integrity: { ...integrity } } : { imports };
}
