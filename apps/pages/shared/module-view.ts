import type { ModelDefinition } from "@nteract/output-frame";
import {
  ENTRY_ASSET,
  MAX_ASSETS,
  MAX_MODELS,
  validModelId,
  validModelKey,
} from "@nteract/output-frame/schema";
import { bindingOf } from "./sources.ts";
import { standardImports } from "./widget-imports.ts";
import { CSS_MEDIA_TYPE, ESM_MEDIA_TYPE, JSON_MEDIA_TYPE } from "./output-view.ts";
import { MAX_VIEW_DATA, validDataName } from "./views.ts";

export type PagesSourceBinding = import("../types/pages.d.ts").PagesSourceBinding;
export type PagesViewDependency = import("../types/pages.d.ts").PagesViewDependency;

// A JavaScript view: an anywidget module and the model it starts with. Its
// stored spec, as JSON:
//
//   { module, stylesheet?, state?, data?, imports?, models? }
//
// `module`, `stylesheet` and each entry of `imports` bind a source. `state`
// holds initial JSON values and `data` binds sources to model keys, so one
// key is in at most one of them. `models` holds child models by id, each
// { module, stylesheet?, state?, data? }. Older stored views may still use
// `files` in place of `data`; `compileModuleView` and `authoredModule` read
// either so stored documents continue opening without migration.

/** What a data key holds: a file object without `as`, a DataView for "bytes"
 * and a parsed value for "json". */
export const DATA_FORMS = Object.freeze(["bytes", "json"]);
/** The fields of a set_view operation that define a JavaScript view. */
export const MODULE_FIELDS = Object.freeze([
  "module",
  "data",
  "state",
  "imports",
  "stylesheet",
  "models",
]);
const MODEL_FIELDS = ["module", "stylesheet", "state", "data", "files"];
const MAX_IMPORTS = 16;

export type ModuleViewDefinition = Omit<ModelDefinition, "module"> & {
  models?: Record<string, ModelDefinition>;
};
export type ModuleCheck =
  | { ok: true; dependencies: PagesViewDependency[]; definition: ModuleViewDefinition }
  | { ok: false; error: string };

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

const mapModels = (models: unknown, each: (model: Record<string, unknown>) => unknown): unknown =>
  isObject(models)
    ? Object.fromEntries(
        Object.entries(models).map(([id, model]) => [id, isObject(model) ? each(model) : model]),
      )
    : models;

const renamed = (from: string, to: string) => (fields: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [key === from ? to : key, value]),
  );

/** Normalize a stored spec to the fields `set_view` takes (`files` -> `data` for older views). */
export function authoredModule(spec: Record<string, unknown>): Record<string, unknown> {
  const rename = renamed("files", "data");
  const fields = rename(spec);
  return fields.models === undefined
    ? fields
    : { ...fields, models: mapModels(fields.models, rename) };
}

/**
 * Check a stored spec and list every source it binds. A dependency's `name`
 * is what the frame calls it: `entry` or `asset_<n>` for code and styles, one
 * per distinct source, `import/<name>`, and a data name (output-frame
 * data.ts). `definition` names the same assets.
 */
export function compileModuleView(spec: unknown): ModuleCheck {
  const dependencies: PagesViewDependency[] = [];
  const assets = new Map<string, string>();
  let data = 0;

  function check(condition: unknown, message: string): asserts condition {
    if (!condition) throw Error(message);
  }
  const bind = (
    value: unknown,
    role: "module" | "stylesheet",
    location: string,
    mediaType: string,
  ): string => {
    const source = bindingOf(value);
    check(source, `${location} must be {source_id} or {source_id, revision}.`);
    const key = JSON.stringify([role, source]);
    const name = assets.get(key) ?? (location === "module" ? ENTRY_ASSET : `asset_${assets.size}`);
    assets.set(key, name);
    dependencies.push({ name, role, location, source, mediaType });
    return name;
  };
  const model = (value: Record<string, unknown>, id?: string): ModelDefinition => {
    const at = id === undefined ? "" : `models.${id}.`;
    const module = bind(value.module, "module", `${at}module`, ESM_MEDIA_TYPE);
    const stylesheet =
      value.stylesheet === undefined
        ? undefined
        : bind(value.stylesheet, "stylesheet", `${at}stylesheet`, CSS_MEDIA_TYPE);
    const { state } = value;
    check(
      !(value.data !== undefined && value.files !== undefined),
      `${at}data and ${at}files cannot both be set.`,
    );
    const bindings =
      value.data !== undefined ? value.data : value.files !== undefined ? value.files : {};
    check(
      state === undefined || (isObject(state) && Object.keys(state).every(validModelKey)),
      `${at}state must be a JSON object with one entry per model key.`,
    );
    check(isObject(bindings), `${at}data must map model keys to sources.`);
    for (const [key, input] of Object.entries(bindings)) {
      const location = `${at}data.${key.slice(0, 64)}`;
      check(validDataName(key), `${location} isn't a data name: use letters, digits, _ and -.`);
      check(
        !isObject(state) || !Object.hasOwn(state, key),
        `${location} and ${at}state.${key} set the same model key; keep one.`,
      );
      const { as, ...binding } = isObject(input) ? input : {};
      const source = bindingOf(binding);
      check(
        source && (as === undefined || DATA_FORMS.includes(as as string)),
        `${location} must be {source_id, revision?, as?}, with as "bytes" or "json".`,
      );
      check(++data <= MAX_VIEW_DATA, `A view can bind at most ${MAX_VIEW_DATA} data names.`);
      dependencies.push({
        name: `${id === undefined ? "" : `models/${id}/`}data/${key}`,
        role: "file",
        location,
        source,
        ...(as === "json" && { mediaType: JSON_MEDIA_TYPE }),
        ...(as !== undefined && { as: as as "bytes" | "json" }),
      });
    }
    return {
      module,
      ...(stylesheet !== undefined && { stylesheet }),
      ...(isObject(state) && { state }),
    };
  };

  try {
    check(isObject(spec), "A view needs a module.");
    const { imports = {}, models, ...root } = spec;
    const only = (value: Record<string, unknown>, where: string) => {
      const extra = Object.keys(value).find((key) => !MODEL_FIELDS.includes(key));
      check(extra === undefined, `${where} does not take ${String(extra).slice(0, 64)}.`);
    };
    only(root, "A view");
    const { module: _entry, ...definition } = model(root);
    check(
      isObject(imports) && Object.keys(imports).length <= MAX_IMPORTS,
      `imports must map at most ${MAX_IMPORTS} names to JavaScript sources.`,
    );
    for (const [name, binding] of Object.entries(imports)) {
      const source = bindingOf(binding);
      check(
        /^[a-z][a-z0-9-]{0,63}$/.test(name) &&
          !(name in Object.prototype) &&
          !standardImports.includes(name) &&
          source,
        "Each import needs a unique bare name outside the standard libraries and a source binding.",
      );
      dependencies.push({
        name: "import/" + name,
        role: "import",
        location: "imports." + name,
        source,
        mediaType: ESM_MEDIA_TYPE,
      });
    }
    if (models === undefined) return { ok: true, dependencies, definition };
    check(
      isObject(models) && Object.keys(models).length < MAX_MODELS,
      `models must map at most ${MAX_MODELS - 1} ids to {module, data, state, stylesheet}.`,
    );
    const children = Object.entries(models).map(([id, value]) => {
      check(validModelId(id), "A child model's id is letters, digits, _ and -, and not root.");
      check(isObject(value), `models.${id} must be {module, data, state, stylesheet}.`);
      only(value, `models.${id}`);
      return [id, model(value, id)] as const;
    });
    check(
      assets.size <= MAX_ASSETS,
      `A view can bind at most ${MAX_ASSETS} modules and stylesheets.`,
    );
    return {
      ok: true,
      dependencies,
      definition: { ...definition, models: Object.fromEntries(children) },
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
