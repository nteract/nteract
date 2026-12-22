import type { ModelDefinition } from "./types.ts";

export const ROOT_MODEL_ID = "root";
/** The asset that holds the root model's module. */
export const ENTRY_ASSET = "entry";
/** The most models one view holds, the root included. */
export const MAX_MODELS = 32;
/** The most assets one view's definitions name. */
export const MAX_ASSETS = 32;

const RESERVED = ["__proto__", "prototype", "constructor"];
const MODEL_ID = /^[A-Za-z0-9_-]{1,128}$/;
const ASSET_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** Whether `id` can name a child model. */
export const validModelId = (id: string): boolean =>
  MODEL_ID.test(id) && id !== ROOT_MODEL_ID && !RESERVED.includes(id);

/** Whether `key` can be a model key. */
export const validModelKey = (key: string): boolean =>
  key.length > 0 && key.length <= 128 && !RESERVED.includes(key);

/** What the definitions of a view are read from. */
export interface ViewDefinition extends Omit<ModelDefinition, "module"> {
  models?: Record<string, ModelDefinition>;
}

/** Every model of a view by id, the root first. */
export const modelDefinitions = (view: ViewDefinition): [string, ModelDefinition][] => [
  [
    ROOT_MODEL_ID,
    {
      module: ENTRY_ASSET,
      ...(view.stylesheet !== undefined && { stylesheet: view.stylesheet }),
      ...(view.state !== undefined && { state: view.state }),
    },
  ],
  ...Object.entries(view.models ?? {}),
];

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw Error(message);
}

/**
 * The names of the JavaScript and CSS assets `view`'s definitions use, each
 * once. Throws for a definition no view may hold.
 */
export function definitionAssets(view: ViewDefinition): {
  modules: string[];
  stylesheets: string[];
} {
  check(view.models === undefined || object(view.models), "models must map ids to definitions.");
  check(
    Object.keys(view.models ?? {}).every(validModelId),
    "Child model ids must be safe names other than root.",
  );
  const definitions = modelDefinitions(view);
  check(definitions.length <= MAX_MODELS, `At most ${MAX_MODELS} models are allowed.`);
  const modules = new Set<string>();
  const stylesheets = new Set<string>();
  for (const [id, definition] of definitions) {
    check(object(definition), `Model ${id} must be an object.`);
    const { module, stylesheet, state } = definition;
    check(typeof module === "string" && ASSET_NAME.test(module), "A module must name an asset.");
    modules.add(module);
    if (stylesheet !== undefined) {
      check(
        typeof stylesheet === "string" && ASSET_NAME.test(stylesheet),
        "A stylesheet must name an asset.",
      );
      stylesheets.add(stylesheet);
    }
    check(state === undefined || object(state), "state must be a JSON object.");
    check(Object.keys(state ?? {}).every(validModelKey), "state holds a key no model may have.");
  }
  check(modules.size + stylesheets.size <= MAX_ASSETS, `At most ${MAX_ASSETS} assets are allowed.`);
  return { modules: [...modules], stylesheets: [...stylesheets] };
}
