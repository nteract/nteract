import * as A from "@automerge/automerge/slim";
import { NOTE_ID } from "./footnote-ref.ts";
import { schemaStampRefusal } from "./schema-features.ts";
import { generateKeyBetween } from "fractional-indexing";

export type BlockShapeRefusal = {
  code: typeof INVALID_BLOCK | typeof UNSUPPORTED_FEATURE;
  message: string;
  block?: string;
};
export type ChangeWrites = { blocks: boolean; touched: Set<string>; root: Set<string> };

// The shape of a stored Page document: root keys (`page_id`, `title`, `blocks`,
// `schema`, `footnote:<uuid>`) and each block in `doc.blocks` (`{ position,
// richText }`, keyed by id). `position` is a raw-string fractional index and
// `richText` is an Automerge text object. Registration checks every block of a
// draft (worker/registration.ts) and validates the spans inside each `richText`
// (`validateRich`). Plain sync admission checks the root fields and blocks a
// peer's changes touch (blockChangeRefusal), not the spans: no marker rule
// applies at admission, since every reader reads any text.

export const PAGE_ROOT_KEYS = Object.freeze(["blocks", "page_id", "schema", "title"]);
export const BLOCK_KEYS = Object.freeze(["position", "richText"]);
export const MAX_POSITION_LENGTH = 512;
/** The refusal code for a change that leaves a Page root field or block out of shape. */
export const INVALID_BLOCK = "invalid_block";
/** The refusal code for a change that stamps a schema feature this host doesn't know. */
export const UNSUPPORTED_FEATURE = "unsupported_feature";

// fractional-indexing's default base-62 digits, after a head letter. Its
// generator checks the head, the integer length and a trailing zero, not
// every character, so a key with another character would sort out of order.
const ORDER_KEY = /^[A-Za-z][0-9A-Za-z]*$/;

/**
 * A fractional index key of at most 512 characters that the generator orders.
 */
function validPositionKey(key: string): boolean {
  if (key.length > MAX_POSITION_LENGTH || !ORDER_KEY.test(key)) return false;
  try {
    generateKeyBetween(key, null);
    return true;
  } catch {
    return false;
  }
}

/**
 * A raw-string fractional `position` and a text `richText`, on a
 * materialized block. Says nothing about other keys.
 */
export const validBlockFields = (block: { position?: unknown; richText?: unknown }): boolean =>
  A.isRawString(block.position) &&
  validPositionKey(String(block.position)) &&
  typeof block.richText === "string";

const refusal = (message: string, block?: string): BlockShapeRefusal => ({
  code: INVALID_BLOCK,
  message,
  ...(block !== undefined && { block }),
});

const POSITION_MESSAGE = `A block's position must be a raw-string fractional index of at most ${MAX_POSITION_LENGTH} characters`;

/**
 * What one decoded change writes: `blocks` when it writes the blocks map or
 * anything in it, `touched`, the block ids it writes (a key of a blocks map,
 * or anything inside a block), and `root`, the top-level fields it writes
 * (`title`, `blocks`, ...). An op names its object; the object's path comes
 * from `objInfo` at the document's heads, or at its own change's heads when
 * the object is hidden behind a concurrent value or deleted. `paths` caches
 * each object's path across changes, so the cost follows the changes, not
 * the number of blocks.
 */
export function changeWrites(
  backend: ReturnType<typeof A.getBackend>,
  { hash, ops }: Pick<A.DecodedChange, "hash" | "ops">,
  paths: Map<string, A.Prop[] | null> = new Map(),
): ChangeWrites {
  const touched: Set<string> = new Set();

  const root: Set<string> = new Set();
  let blocks = false;
  for (const { obj, key } of ops) {
    if (obj === "_root") {
      if (typeof key === "string") root.add(key);
      if (key === "blocks") blocks = true;
      continue;
    }
    let path = paths.get(obj);
    if (path === undefined) {
      path = backend.objInfo(obj).path ?? backend.objInfo(obj, [hash]).path ?? null;
      paths.set(obj, path);
    }
    if (path?.length) root.add(String(path[0]));
    if (path?.[0] !== "blocks") continue;
    blocks = true;
    if (path.length === 1) {
      if (typeof key === "string") touched.add(key);
    } else touched.add(String(path[1]));
  }
  return { blocks, touched, root };
}

/**
 * The block ids that `fresh` writes, by changeWrites over each change.
 */
function touchedBlocks(
  backend: ReturnType<typeof A.getBackend>,
  fresh: readonly Uint8Array[],
): ChangeWrites {
  const root = new Set<string>();
  const touched: Set<string> = new Set();

  const paths: Map<string, A.Prop[] | null> = new Map();
  let blocks = false;
  for (const bytes of fresh) {
    const writes = changeWrites(backend, A.decodeChange(bytes), paths);
    blocks ||= writes.blocks;
    for (const key of writes.root) root.add(key);
    for (const id of writes.touched) touched.add(id);
  }
  return { blocks, touched, root };
}

/**
 * The refusal for block object `obj` stored at `id`, or null.
 */
function blockObjectRefusal(
  backend: ReturnType<typeof A.getBackend>,
  obj: A.ObjID,
  id: string,
): BlockShapeRefusal | null {
  for (const key of backend.keys(obj))
    if (!BLOCK_KEYS.includes(key))
      return refusal(`A block holds only position and richText, not ${key}`, id);
  const positions = backend.getAll(obj, "position");
  if (
    !positions.length ||
    positions.some(([type, value]) => type !== "str" || !validPositionKey(value))
  )
    return refusal(POSITION_MESSAGE, id);
  const texts = backend.getAll(obj, "richText");
  if (!texts.length || texts.some(([type]) => type !== "text"))
    return refusal("A block's richText must be text", id);
  return null;
}

/** A note is a Page-owned rich text object. Check every live conflict value,
 * just as for blocks, so a later merge cannot expose an ill-typed body. */
export function noteShapeRefusal(backend: ReturnType<typeof A.getBackend>, keys: Iterable<string>) {
  for (const key of keys) {
    if (!key.startsWith("footnote:")) continue;
    if (!NOTE_ID.test(key.slice("footnote:".length))) return refusal("Invalid footnote ID");
    for (const [kind, id] of backend.getAll("_root", key)) {
      if (kind !== "map") return refusal("A footnote must contain richText");
      const fields = backend.keys(id);
      const texts = backend.getAll(id, "richText");
      if (
        fields.length !== 1 ||
        fields[0] !== "richText" ||
        !texts.length ||
        texts.some(([type]) => type !== "text")
      )
        return refusal("A footnote holds one richText text object");
    }
  }
  return null;
}

/**
 * Root-level admission for the keys `fresh` touched: only `blocks`, `title`,
 * `schema`, `page_id`, and valid `footnote:<uuid>` keys may be written;
 * `page_id` is immutable once set; `title` stays Automerge `text`; `schema`
 * stays well-formed, monotonic, and within this host's known features.
 */
function rootShapeRefusal(
  after: A.Doc<unknown>,
  backend: ReturnType<typeof A.getBackend>,
  root: Iterable<string>,
  options?: { before?: A.Doc<unknown>; features?: readonly string[] },
): BlockShapeRefusal | null {
  for (const key of root) {
    if (key.startsWith("footnote:")) continue;
    if (!PAGE_ROOT_KEYS.includes(key))
      return refusal(`A Page holds only title, blocks, schema, page_id, and footnotes, not ${key}`);
    if (key === "page_id") {
      if (options?.before && A.getBackend(options.before).getAll("_root", "page_id").length > 0)
        return refusal("A Page's page_id cannot be changed");
      const ids = backend.getAll("_root", "page_id");
      if (!ids.length || ids.some(([type]) => type !== "text" && type !== "str"))
        return refusal("A Page's page_id must be text");
    } else if (key === "title") {
      // Title writers (`title-selection.ts`, `model/page.ts` `A.updateText`)
      // require an Automerge `text` object; a raw string would break later edits.
      const titles = backend.getAll("_root", "title");
      if (!titles.length || titles.some(([type]) => type !== "text"))
        return refusal("A Page's title must be text");
    } else if (key === "schema") {
      const stamp = schemaStampRefusal(after, {
        before: options?.before,
        known: options?.features,
      });
      if (stamp)
        return {
          code: stamp.kind === "unsupported" ? UNSUPPORTED_FEATURE : INVALID_BLOCK,
          message: stamp.message,
        };
    }
  }
  return null;
}

/**
 * The root and block shape after a peer's `fresh` changes, judged on the root
 * keys and blocks they write. `after` is the admitted document with the changes
 * applied. Returns null, or `{ code, message, block? }`.
 *
 * Every value is judged, not only the one a reader sees: a value that loses a
 * concurrent conflict now can become visible later, when a peer that saw only
 * the winner deletes it, and that peer's change must not be the one refused.
 * So root keys (`page_id`, `title`, `schema`, `footnote:<uuid>`) must stay in
 * shape, `blocks` must hold only maps, and every value stored at a touched
 * block id must be a map whose every `position` is a raw-string fractional
 * index and whose every `richText` is text.
 *
 * A block holds no key other than those two. The spans inside `richText` are
 * not judged: a merge can leave text no marker opens, and every reader reads
 * it (decode in model/wordgard-doc.ts). Deleting and moving blocks are
 * allowed.
 */
export function blockChangeRefusal(
  after: A.Doc<unknown>,
  fresh: readonly Uint8Array[],
  options?: { before?: A.Doc<unknown>; features?: readonly string[] },
): BlockShapeRefusal | null {
  const backend = A.getBackend(after);
  const { blocks, touched, root } = touchedBlocks(backend, fresh);
  const invalidRoot = rootShapeRefusal(after, backend, root, options);
  if (invalidRoot) return invalidRoot;
  const invalidNote = noteShapeRefusal(backend, root);
  if (invalidNote) return invalidNote;
  if (!blocks) return null;
  const maps = backend.getAll("_root", "blocks");
  if (!maps.length || maps.some(([type]) => type !== "map"))
    return refusal("A Page's blocks must be a map");
  for (const id of touched)
    for (const [, blocksObj] of maps)
      for (const [type, obj] of backend.getAll(blocksObj as A.ObjID, id)) {
        if (type !== "map") return refusal("A block must be a map", id);
        const refused = blockObjectRefusal(backend, obj, id);
        if (refused) return refused;
      }
  return null;
}
