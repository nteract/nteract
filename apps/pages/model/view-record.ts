import { catalogDigest } from "../shared/widget-imports.ts";
import { isExecutableView } from "../shared/output-view.ts";
// Reading a stored view record (`pages.view`, model/view-doc.ts): the
// rules a host write keeps, shared by the host, which writes views, and the
// viewer, which draws them. It imports no spec checker, so the viewer's
// editor chunk reads views without the chart code.
import { bindingOf } from "../shared/sources.ts";
export { bindingOf };
import {
  MAX_VIEW_DATA,
  MAX_VIEW_TITLE,
  VIEW_REVISION_PATTERN,
  validDataName,
} from "../shared/views.ts";

export type PagesSourceBinding = import("../types/pages.d.ts").PagesSourceBinding;
export type ViewErrorCode = keyof typeof STATUS;
export type ViewRecordDoc = {
  revision?: unknown;
  catalog_revision?: unknown;
  title?: unknown;
  media_type?: unknown;
  data?: unknown;
  spec?: unknown;
  state_since?: unknown;
  producer?: unknown;
};
export type ViewRecord = {
  view_id: string;
  title: string;
  media_type: string;
  revision: string;
  catalog_revision?: string;
  data?: Record<string, PagesSourceBinding>;
  spec: Record<string, unknown>;
  state_since?: Record<string, number>;
  legacyBindings?: "translated" | "conflict";
  producer: { kind: string; at: string; by: Record<string, unknown> };
};

export const STATUS = {
  invalid_view: 400,
  view_not_found: 404,
  stale_view: 409,
  unknown_source: 400,
  unknown_source_revision: 400,
};
const REVISION = new RegExp(VIEW_REVISION_PATTERN);

export function fail(
  code: ViewErrorCode,
  message: string,
  details?: Record<string, unknown>,
): never {
  throw Object.assign(Error(message), {
    status: STATUS[code],
    code,
    ...(details ? { details } : {}),
  });
}

export const isMap = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export const validRevision = (value: unknown): value is string =>
  typeof value === "string" && REVISION.test(value) && Number.isSafeInteger(Number(value));
/**
 * A title a set_view may send; the writer stores it trimmed.
 */
export const validTitle = (title: unknown): title is string =>
  typeof title === "string" && !!title.trim() && title.trim().length <= MAX_VIEW_TITLE;
/**
 * A stored title as the writer stores it (trimmed), or undefined. The raw
 * string is bounded before any trim, so padding can't carry an unbounded
 * string past the check into the reader's result.
 */
const storedTitle = (title: unknown): string | undefined =>
  typeof title === "string" && title.length <= MAX_VIEW_TITLE && title.trim()
    ? title.trim()
    : undefined;

export const validTime = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 64 && !Number.isNaN(Date.parse(value));

/**
 * A stored `data` map as plain bindings, or undefined when one is not a
 * binding a host write stores.
 */
function dataOf(data: unknown): Record<string, PagesSourceBinding> | undefined {
  if (!isMap(data)) return undefined;
  const entries = Object.entries(data);
  if (entries.length > MAX_VIEW_DATA) return undefined;

  const out: [string, PagesSourceBinding][] = [];
  for (const [name, value] of entries) {
    const binding = bindingOf(value);
    if (!binding || !validDataName(name)) return undefined;
    out.push([name, binding]);
  }
  // Built from entries, so no key can reach a prototype.
  return Object.fromEntries(out);
}

// Older module specs called data bindings "files". Only change the freshly
// parsed JSON. A read must never write to Automerge or relax set_view.
// Leave the whole spec intact if a model uses both spellings, so an author
// can inspect both maps and decide which bindings to keep.
function readLegacyBindings(spec: Record<string, unknown>): ViewRecord["legacyBindings"] {
  const models = isMap(spec.models) ? [spec, ...Object.values(spec.models).filter(isMap)] : [spec];
  const old = models.filter((model) => Object.hasOwn(model, "files"));
  if (!old.length) return undefined;
  if (old.some((model) => Object.hasOwn(model, "data"))) return "conflict";
  for (const model of old) {
    model.data = model.files;
    delete model.files;
  }
  return "translated";
}

/**
 * The view a document holds, as an agent reads it with its spec, or
 * undefined for a document with no view yet. A record no host write
 * produces is invalid_view.
 */
export function readView(
  doc: ViewRecordDoc | null | undefined,
  viewId: string,
): ViewRecord | undefined {
  if (!doc || doc.revision === undefined) return undefined;
  const producer = doc.producer;
  const data = dataOf(doc.data);
  const title = storedTitle(doc.title);

  let spec: unknown;
  try {
    spec = JSON.parse(String(doc.spec ?? ""));
  } catch {
    spec = undefined;
  }
  if (
    !validRevision(doc.revision) ||
    (doc.catalog_revision !== undefined &&
      (!isExecutableView(doc.media_type) ||
        typeof doc.catalog_revision !== "string" ||
        !catalogDigest.test(doc.catalog_revision))) ||
    !title ||
    typeof doc.media_type !== "string" ||
    !data ||
    (isExecutableView(doc.media_type) && Object.keys(data).length !== 0) ||
    !isMap(spec) ||
    !isMap(producer) ||
    typeof producer.kind !== "string" ||
    !validTime(producer.at) ||
    !isMap(producer.by)
  )
    fail("invalid_view", "Malformed view record");
  const legacyBindings = isExecutableView(doc.media_type) ? readLegacyBindings(spec) : undefined;
  const rawSince = doc.state_since;
  const state_since =
    isMap(rawSince) &&
    Object.values(rawSince).every((v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 1)
      ? (Object.fromEntries(Object.entries(rawSince)) as Record<string, number>)
      : undefined;
  return {
    view_id: viewId,
    title,
    media_type: doc.media_type,
    revision: doc.revision,
    ...(doc.catalog_revision ? { catalog_revision: doc.catalog_revision } : {}),
    ...(isExecutableView(doc.media_type) ? {} : { data }),
    spec,
    ...(legacyBindings && { legacyBindings }),
    ...(state_since && Object.keys(state_since).length ? { state_since } : {}),
    producer: {
      kind: producer.kind,
      at: producer.at,
      by: JSON.parse(JSON.stringify(producer.by)),
    },
  };
}
