// @ts-check
import * as A from "@automerge/automerge/slim";
import { nativeReadSpans } from "./native-read.mjs";
import { codeTextUnmarked, markerParents } from "./richtext-format.mjs";
import { DATA_LEAVES, nodeType, TEXT_CONTAINERS, markerType } from "./node-registry.mjs";
import { unknownNodeNotice } from "./richtext-notices.mjs";

/**
 * @typedef {import("./native-read.mjs").NativeReadResult} NativeReadResult
 * @typedef {{ type: "block"; value: { type: unknown; parents: unknown[]; attrs: Record<string, unknown>; isEmbed: boolean } }} SurfaceBlockSpan
 */

const MAX_SPANS = 65536;
const MAX_PARENTS = 64;
const MAX_TEXT = 4 * 1024 * 1024;
/**
 * @param {unknown} type
 * @param {unknown[]} [parents]
 * @param {Record<string, unknown>} [attrs]
 * @param {boolean} [isEmbed]
 * @returns {A.Span}
 */
const marker = (type, parents = [], attrs = {}, isEmbed = false) => /** @type {A.Span} */ ({
  type: "block",
  value: { type, parents, attrs, isEmbed },
});
/** @param {string | undefined} type */
const container = (type) => !type || !nodeType(type) || nodeType(type)?.kind === "container";
const unknownWrapper = new A.ImmutableString("pages-preview-unknown");

/** Surface reads are bounded by size, span and depth budgets that the API
 * Markdown projection does not apply.
 * @param {A.Doc<{ richText: string }>} block
 * @returns {NativeReadResult}
 */
export function surfaceRead(block) {
  if (block.richText.length > MAX_TEXT) throw Error("Surface text budget exceeded");
  const input = codeTextUnmarked(A.spans(block, ["richText"]));
  if (input.length > MAX_SPANS) throw Error("Surface span budget exceeded");
  for (const span of input)
    if (span.type === "block" && markerParents(span.value).length > MAX_PARENTS)
      throw Error("Surface depth budget exceeded");
  try {
    return surfaceNodes(input, false);
  } catch (error) {
    if (
      !input.some((span) => {
        if (span.type !== "block") return false;
        const name = markerType(span.value);
        return (
          [name, ...markerParents(span.value)].some((type) => !nodeType(type)) ||
          (name !== null &&
            DATA_LEAVES.has(name) &&
            markerParents(span.value).some((type) => TEXT_CONTAINERS.has(type)))
        );
      })
    )
      throw error;
    return surfaceNodes(input, true);
  }
}

// A refused placement retries once with unknown markers rendered as notices.
// Notices belong to the active text block, not their unplaceable parent hints.
/**
 * @param {readonly A.Span[]} rawInput
 * @param {boolean} all
 * @returns {NativeReadResult}
 */
function surfaceNodes(rawInput, all) {
  /** @type {A.Span[]} */
  const readable = [];
  for (const span of rawInput) {
    const prev = readable.at(-1);
    const leaf = prev?.type === "block" ? prev.value : null;
    if (
      (span.type !== "block" || span.value.isEmbed) &&
      leaf &&
      !leaf.isEmbed &&
      nodeType(leaf.type)?.kind === "leaf" &&
      markerType(leaf) !== "pages-opaque" &&
      !markerParents(leaf).some((p) => TEXT_CONTAINERS.has(p))
    )
      readable.push(
        marker(new A.ImmutableString("paragraph"), Array.isArray(leaf.parents) ? leaf.parents : []),
      );
    if (span.type !== "block") {
      readable.push(span);
      continue;
    }
    const { isEmbed } = span.value,
      parents = markerParents(span.value);
    const name = markerType(span.value) ?? "",
      textOnly = parents.some((p) => TEXT_CONTAINERS.has(p));
    const unknown = !nodeType(name) || (DATA_LEAVES.has(name) && textOnly);
    if (!unknown || !(all || (isEmbed && parents.includes("code-block")))) {
      readable.push(span);
      continue;
    }
    readable.push(
      ...(!isEmbed && !textOnly
        ? [
            marker(
              new A.ImmutableString("paragraph"),
              parents.filter((p) => nodeType(p)).map((p) => new A.ImmutableString(p)),
            ),
          ]
        : []),
      { type: "text", value: unknownNodeNotice(name), marks: {} },
    );
  }
  const input = readable;
  /** @type {A.Span[]} */
  const spans = [];
  /** @type {string[]} */
  let context = [];
  /** @type {SurfaceBlockSpan | null} */
  let following = null;
  for (let index = 0; index < input.length; index++) {
    const span = input[index];
    if (span.type === "block") {
      const raw = span.value,
        name = markerType(raw),
        parents = markerParents(raw);
      const next = input[index + 1];
      if (
        !raw.isEmbed &&
        !(name !== null && DATA_LEAVES.has(name)) &&
        nodeType(name)?.kind === "leaf" &&
        parents.some((p) => TEXT_CONTAINERS.has(p)) &&
        next &&
        (next.type === "text" || next.value.isEmbed)
      )
        throw Error("Unreadable text after a nested leaf");
    }
    if (span.type === "text") {
      if (following) {
        spans.push(/** @type {A.Span} */ (/** @type {unknown} */ (following)));
        context = [...following.value.parents.map(String), String(following.value.type)];
      }
      following = null;
      if (container(context.at(-1))) context = [...context, "paragraph"];
      spans.push(span);
      continue;
    }
    // Mutable marker fields have a defined legacy read spelling: a type
    // stored as a mutable string reads as a paragraph, and parents with one
    // among them as none. A type or parent that is no name at all (a map,
    // nothing) reads as one this build doesn't know, as in the agent read.
    // These copies are projection inputs only; no Automerge bytes or IDs are
    // rewritten.
    const value = span.value;
    /** @param {unknown} raw */
    const legacy = (raw) => typeof raw === "string";
    /** @type {A.ImmutableString} */
    let type =
      value.type instanceof A.ImmutableString
        ? value.type
        : legacy(value.type)
          ? new A.ImmutableString("paragraph")
          : unknownWrapper;
    /** @type {unknown[]} */
    let parents = !Array.isArray(value.parents)
      ? []
      : value.parents.every((p) => p instanceof A.ImmutableString)
        ? value.parents
        : value.parents.some((p) => !legacy(p) && !(p instanceof A.ImmutableString))
          ? value.parents.map((p) => (p instanceof A.ImmutableString ? p : unknownWrapper))
          : [];
    if (
      all &&
      Array.isArray(value.parents) &&
      markerParents(value).some((parent) => !nodeType(parent))
    )
      parents = value.parents
        .filter((parent) => nodeType(parent))
        .map((parent) => new A.ImmutableString(String(parent)));
    if (parents.length > MAX_PARENTS) throw Error("Surface depth budget exceeded");
    const attrs = {
        ...(value.attrs && typeof value.attrs === "object"
          ? /** @type {Record<string, unknown>} */ (value.attrs)
          : {}),
      },
      name = String(type),
      def = nodeType(name);
    let isEmbed = !!value.isEmbed;
    if (isEmbed) {
      if (def && def.kind !== "embed") {
        if (!container(context.at(-1))) throw Error("Unreadable embedded block");
        if (name === "table-cell" || name === "table-header") {
          if (context.at(-1) !== "table-row") {
            if (context.at(-1) !== "table") context = [...context, "table"];
            context = [...context, "table-row"];
          }
          spans.push(marker(name, context, attrs));
          following = /** @type {SurfaceBlockSpan} */ (
            /** @type {unknown} */ (marker("table-cell", context))
          );
          continue;
        }
        const top = context.at(-1);
        if (
          (top !== undefined && ["table", "table-row"].includes(top)) ||
          !(def.kind === "text" || def.kind === "leaf" || name === "code-block")
        )
          throw Error("Unreadable embedded block");
        // An empty standalone block cannot absorb the following inline text.
        spans.push(marker(name, context, attrs));
        following = /** @type {SurfaceBlockSpan} */ (
          /** @type {unknown} */ (marker("paragraph", context))
        );
        continue;
      } else {
        if (context.at(-1) === "code-block" && (name === "hard-break" || !def))
          throw Error("Unreadable code embed");
        if (following) {
          spans.push(/** @type {A.Span} */ (/** @type {unknown} */ (following)));
          context = [...following.value.parents.map(String), String(following.value.type)];
        }
        following = null;
        if (container(context.at(-1))) context = [...context, "paragraph"];
      }
    } else {
      const next = input[index + 1];
      if (
        ((!def || DATA_LEAVES.has(name)) && parents.some((p) => TEXT_CONTAINERS.has(String(p)))) ||
        (DATA_LEAVES.has(name) &&
          markerParents(value).some((p) => TEXT_CONTAINERS.has(p)) &&
          next &&
          (next.type === "text" || next.value.isEmbed))
      )
        throw Error("Unreadable native notice placement");
      if (def?.kind === "embed") {
        const path = parents.map(String);
        const lastPath = path.at(-1);
        if (
          (next && (next.type === "text" || next.value.isEmbed)) ||
          lastPath === undefined ||
          !["paragraph", "heading", "table-cell", "table-header"].includes(lastPath)
        )
          throw Error("Unreadable block-form inline node");
        if (path.length !== context.length || path.some((t, i) => context[i] !== t))
          spans.push(marker(lastPath, path.slice(0, -1)));
        spans.push(marker(name, path, attrs, true));
        context = path;
        following = null;
        continue;
      }
      const path = [...parents.map(String), name];
      for (let i = 0; i < path.length; i++) {
        const parentKind = nodeType(path[i])?.kind;
        const cell = path[i] === "table-cell" || path[i] === "table-header";
        if (
          (i < path.length - 1 && (parentKind === "leaf" || parentKind === "embed")) ||
          (path[i] === "table-row" && path[i - 1] !== "table") ||
          (cell && path[i - 1] !== "table-row") ||
          (i > 0 && path[i - 1] === "table" && path[i] !== "table-row") ||
          (i > 0 && path[i - 1] === "table-row" && !cell)
        )
          throw Error("Unreadable structural parent");
      }
      if (
        parents.some(
          (p) =>
            nodeType(p)?.kind === "text" ||
            (TEXT_CONTAINERS.has(String(p)) && def && !DATA_LEAVES.has(name)),
        )
      )
        throw Error("Unreadable nested block");
      following = null;
      // Surface wrappers have one generic visible identity. Different unknown
      // parent names must not split a group and consume extra card node budget.
      parents = parents.map((parent) => (nodeType(parent) ? parent : unknownWrapper));
      if (!def) type = unknownWrapper;
      context = [...parents.map(String), ...(def?.kind === "leaf" ? [] : [String(type)])];
    }
    spans.push(
      /** @type {A.Span} */ ({
        ...span,
        value: { type, parents, attrs, isEmbed },
      }),
    );
  }
  return nativeReadSpans(spans);
}
