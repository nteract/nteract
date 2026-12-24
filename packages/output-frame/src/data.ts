import { fileObject, isFileDescriptor } from "./file-object.ts";
import { ROOT_MODEL_ID, validModelId, validModelKey } from "./schema.ts";
import type { FileObject } from "./types.ts";

// A view's data names. `data/<alias>` is the key `<alias>` on the root model,
// and `models/<id>/data/<alias>` the key on child model `<id>`. The root's
// files are also importable as "data/<alias>".
const DATA_NAME = /^(?:models\/([A-Za-z0-9_-]{1,128})\/)?data\/([A-Za-z_][A-Za-z0-9_-]{0,63})$/;
export const MAX_DATA_NAMES = 32;

/** The model and key a data name stands for, or undefined for another name. */
export function dataTarget(name: unknown): { model: string; key: string } | undefined {
  const match = typeof name === "string" ? DATA_NAME.exec(name) : null;
  if (!match) return undefined;
  const [, id, key] = match;
  if ((id !== undefined && !validModelId(id)) || !validModelKey(key)) return undefined;
  return { model: id ?? ROOT_MODEL_ID, key };
}

// What a rendered view does with a data change:
// - "apply": the key's model has a listener that would see it. The key takes
//   the new value and the listeners fire.
// - "unhandled": no listener would show the new value. The frame leaves the
//   view as it is and tells the parent, which mounts it again.
// - "unknown": the mount declared no such name.
export type DataDecision = "apply" | "unhandled" | "unknown";

export interface DataSessionTarget {
  dataDecision(name: string): DataDecision;
  setData(name: string, value: unknown): boolean;
}

export interface FrameData {
  /** Each declared name's value at mount. */
  initial: Record<string, unknown>;
  replace(name: string, input: unknown): { value: unknown } | undefined;
}

// The frame's handling of one {type: "data", name, input} message for a
// rendered session. Returns the decision. On "unhandled" it sends
// {type: "unhandled-data", name} and changes nothing, so the view and its
// current input stay as they are until the parent mounts it again.
export function receiveDataChange(
  { name, input }: { name?: unknown; input?: unknown },
  {
    session,
    frameData,
    send,
  }: {
    session: DataSessionTarget;
    frameData: FrameData;
    send: (msg: { type: "unhandled-data"; name: string }) => void;
  },
): DataDecision {
  if (typeof name !== "string") return "unknown";
  const decision = session.dataDecision(name);
  if (decision === "unhandled") send({ type: "unhandled-data", name });
  if (decision !== "apply") return decision;
  const next = frameData.replace(name, input);
  if (!next) return "unknown";
  session.setData(name, next.value);
  return decision;
}

// The frame's data inputs for one mount, by the names the mount declared. An
// input is a file, {mimeType, size, port}, whose value is a file object
// (file-object.ts), or {value}: bytes become a DataView and a JSON value is
// used as it is. A file lives under its own lifetime within the mount's:
// replacing its name ends it, so its pending and later calls reject as
// aborted and its port closes.
export function createFrameData(inputs: Record<string, unknown>, lifetime: AbortSignal): FrameData {
  const names = Object.keys(inputs);
  if (names.length > MAX_DATA_NAMES || names.some((name) => !dataTarget(name)))
    throw Error(`A view may bind up to ${MAX_DATA_NAMES} data names.`);
  const lifetimes = new Map<string, AbortController>();
  const open = (name: string, input: unknown): unknown => {
    const own = new AbortController();
    let value: unknown;
    if (input && typeof input === "object" && "value" in input && !isFileDescriptor(input)) {
      const given = input.value;
      value =
        given instanceof Uint8Array
          ? new DataView(given.buffer, given.byteOffset, given.byteLength)
          : given;
    } else {
      const alias = dataTarget(name)?.key ?? name;
      const file: FileObject = fileObject(alias, input, AbortSignal.any([lifetime, own.signal]));
      value = file;
    }
    lifetimes.get(name)?.abort();
    lifetimes.set(name, own);
    return value;
  };
  return {
    initial: Object.fromEntries(names.map((name) => [name, open(name, inputs[name])])),
    // The new value for a declared name, or undefined for any other name.
    replace(name: string, input: unknown) {
      if (lifetime.aborted || !lifetimes.has(name)) return undefined;
      return { value: open(name, input) };
    },
  };
}
