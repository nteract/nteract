import { checkAnywidgetSpec, widgetDefinitions } from "./schema.ts";
import type { AnywidgetOutput, AnywidgetSpec, ModuleOutput, OutputAsset } from "./types.ts";

/** The most libraries one mount's map may name. */
export const MAX_LIBRARIES = 64;
/** The most catalog modules one mount's integrity map may name: the
 * libraries and the chunks they share. */
export const MAX_LIBRARY_FILES = 256;
// A bare specifier a view imports a library by: an optionally scoped package
// name and optional subpath, or a host-local alias such as "@/components/ui/button".
const LIBRARY_NAME =
  /^(?:@(?:[a-z0-9][a-z0-9._-]*)?\/)?[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/i;
const LIBRARY_PATH = /^\/catalog\/([a-f0-9]{64})\/[\w-]+\.js$/;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
// A sha256 integrity value, as an import map's `integrity` takes it.
const SHA256_INTEGRITY = /^sha256-[A-Za-z0-9+/]{43}=$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/**
 * The catalog revision of `value`, a module URL in the library origin's
 * catalog: `<origin>/catalog/<revision>/<file>.js`, exactly as written, over
 * https or over http on a loopback host. Throws, naming `label`, otherwise.
 */
function catalogRevision(
  value: unknown,
  origin: string | undefined,
  label: string,
): { url: string; revision: string } {
  let url: URL;
  try {
    if (typeof value !== "string") throw Error();
    url = new URL(value);
  } catch {
    throw Error(`${label} needs an absolute URL.`);
  }
  const path = LIBRARY_PATH.exec(url.pathname);
  if (
    url.href !== value ||
    url.origin !== origin ||
    url.username ||
    url.password ||
    !path ||
    url.search ||
    url.hash ||
    !(url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname)))
  )
    throw Error(
      `${label} must be a module in the library catalog: ${origin}/catalog/<revision>/<file>.js over https.`,
    );
  return { url: value, revision: path[1] };
}

/**
 * A view's library map, checked: `libraries`, bare name → absolute URL of
 * the module, and `integrity`, module URL → its sha256 integrity value. One
 * library origin serves the catalog, the embedder's own or the one its
 * deployment names, so every URL is `<origin>/catalog/<revision>/<file>.js`
 * with that `origin` and one revision for both maps, over https, or over http
 * only on a loopback host. At most MAX_LIBRARIES names and MAX_LIBRARY_FILES integrity
 * entries; integrity needs libraries. Returns copies, each undefined when
 * empty.
 */
export function checkLibraries(
  libraries: unknown,
  origin: string | undefined,
  integrity?: unknown,
): {
  libraries: Record<string, string> | undefined;
  integrity: Record<string, string> | undefined;
} {
  if (libraries === undefined && integrity === undefined)
    return { libraries: undefined, integrity: undefined };
  if (!isRecord(libraries)) throw Error("A library map is an object of names to URLs.");
  const entries = Object.entries(libraries);
  if (entries.length > MAX_LIBRARIES)
    throw Error(`A view's library map names at most ${MAX_LIBRARIES} libraries.`);
  let revision: string | undefined;
  const same = (next: string) => {
    if ((revision ??= next) !== next)
      throw Error("A view's libraries come from one catalog revision.");
  };
  const checked: Record<string, string> = {};
  for (const [name, value] of entries) {
    if (!LIBRARY_NAME.test(name) || name.length > 200 || name in Object.prototype)
      throw Error("A library is named by a bare specifier.");
    const entry = catalogRevision(value, origin, `Library ${name}`);
    same(entry.revision);
    checked[name] = entry.url;
  }
  let hashes: Record<string, string> | undefined;
  if (integrity !== undefined) {
    if (!isRecord(integrity) || !entries.length)
      throw Error("Library integrity is an object of library module URLs to sha256 values.");
    const listed = Object.entries(integrity);
    if (listed.length > MAX_LIBRARY_FILES)
      throw Error(`A view's library integrity names at most ${MAX_LIBRARY_FILES} modules.`);
    hashes = {};
    for (const [url, value] of listed) {
      same(catalogRevision(url, origin, "A library integrity entry").revision);
      if (typeof value !== "string" || !SHA256_INTEGRITY.test(value))
        throw Error("A library integrity value is sha256-<base64>.");
      hashes[url] = value;
    }
  }
  return {
    libraries: entries.length ? checked : undefined,
    integrity: hashes && Object.keys(hashes).length ? hashes : undefined,
  };
}

export interface CopiedAsset {
  bytes: Uint8Array<ArrayBuffer>;
  mediaType: string;
  assetId?: string;
}

export type WidgetPayload = AnywidgetOutput & { kind?: undefined };
export type ModulePayload = ModuleOutput;

export interface PreparedCommon {
  title?: string;
  imports?: Record<string, CopiedAsset>;
  libraries?: Record<string, string>;
  libraryIntegrity?: Record<string, string>;
}

export interface PreparedModulePayload extends PreparedCommon {
  libraryPreloads?: string[];
  kind: "module";
  assets: { entry: CopiedAsset };
}

export interface PreparedWidgetPayload extends PreparedCommon {
  kind?: undefined;
  spec: AnywidgetSpec;
  assets: Record<string, CopiedAsset>;
}

export type PreparedPayload = PreparedModulePayload | PreparedWidgetPayload;

// Copy exactly the authorized view, never the unseen tail of a shared buffer.
// Only dedicated buffers are transferred; callers retain their data.
// `origin` is the library origin, the one origin a library map may name
// (checkLibraries).
export function preparePayload(
  payload: WidgetPayload | ModulePayload,
  { origin }: { origin?: string } = {},
): PreparedPayload {
  const module = payload.kind === "module";
  const checked = module
    ? { ok: true as const, names: ["entry"] }
    : checkAnywidgetSpec(payload.spec);
  if (!checked.ok) throw Error(checked.error);
  const inputs: Record<string, OutputAsset> = payload.assets ?? {};
  if (
    Object.keys(inputs).length !== checked.names.length ||
    checked.names.some((name) => !Object.hasOwn(inputs, name))
  )
    throw Error("Provide exactly the assets named by the widget spec.");
  let total = 0;
  function copy(input: OutputAsset): CopiedAsset {
    if (!(input?.bytes instanceof Uint8Array) || input.bytes.length > 5 * 1024 * 1024)
      throw Error("Widget assets require Uint8Array bytes, at most 5 MiB each.");
    total += input.bytes.length;
    if (total > 32 * 1024 * 1024) throw Error("Widget assets exceed 32 MiB.");
    return {
      bytes: new Uint8Array(input.bytes),
      mediaType: input.mediaType,
      assetId: input.assetId,
    };
  }
  const assets: Record<string, CopiedAsset> = Object.fromEntries(
    checked.names.map((name) => [name, copy(inputs[name])]),
  );
  const entries = Object.entries(payload.imports ?? {});
  if (entries.length > 16) throw Error("At most 16 widget module imports are supported.");
  const imports: Record<string, CopiedAsset> = Object.fromEntries(
    entries.map(([name, input]) => {
      if (
        !/^[a-z][a-z0-9-]{0,63}$/.test(name) ||
        name in Object.prototype ||
        input?.mediaType !== "text/javascript"
      )
        throw Error("Widget imports require a bare name and text/javascript.");
      return [name, copy(input)];
    }),
  );
  const { libraries, integrity } = checkLibraries(
    payload.libraries,
    origin,
    payload.libraryIntegrity,
  );
  if (module && assets.entry.mediaType !== "text/javascript")
    throw Error("Module entry requires text/javascript.");
  for (const [, definition] of module ? [] : widgetDefinitions(payload.spec)) {
    if (assets[definition._esm].mediaType !== "text/javascript")
      throw Error("_esm requires text/javascript.");
    if (definition._css && assets[definition._css].mediaType !== "text/css")
      throw Error("_css requires text/css.");
  }
  const common: PreparedCommon = {
    title: payload.title,
    ...(entries.length && { imports }),
    ...(libraries && { libraries }),
    ...(integrity && { libraryIntegrity: integrity }),
  };
  if (!module) return { ...common, spec: structuredClone(payload.spec), assets };
  // Hints grant no new URLs. Only the single revision and origin verified
  // by checkLibraries above can be fetched by the frame.
  const hints = payload.libraryPreloads;
  if (hints !== undefined) {
    if (!Array.isArray(hints) || hints.length > MAX_LIBRARY_FILES)
      throw Error("Module preloads must be a bounded list of library URLs.");
    for (const url of hints)
      if (typeof url !== "string" || !integrity || !Object.hasOwn(integrity, url))
        throw Error("A module preload requires a checked library integrity entry.");
  }
  return {
    ...common,
    kind: "module",
    assets: { entry: assets.entry },
    ...(hints?.length && { libraryPreloads: [...new Set(hints)] }),
  };
}
