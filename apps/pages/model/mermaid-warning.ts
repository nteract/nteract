import { parse } from "pele";
import { isDiagramLanguage } from "../shared/code-languages.ts";
import { nodeAddresses } from "./addresses.ts";
import { readChildren, readKind } from "./native-read.ts";
import { orderedBlockIds } from "./order.ts";
import { surfaceRead } from "./page-surface-read.ts";
import { CodeBlockLanguage } from "./wordgard-doc.ts";

export type PageAutomergeDoc = import("@automerge/automerge/slim").Doc<
  import("../types/pages.d.ts").PageDoc
>;
export type PageDoc = import("../types/pages.d.ts").PageDoc;
export type WordgardNode = import("./native-read.ts").WordgardNode;

export type MermaidSyntaxWarning = {
  code: "mermaid_syntax_error";
  node_id: string | null;
  line?: number;
  column?: number;
  message: string;
  suggested_action: string;
};

/** Skip parsing diagrams larger than this so pathological blocks cannot stall Worker CPU. */
const MAX_MERMAID_SOURCE = 65_536;
/** At most this many Mermaid syntax warnings are emitted for one write. */
const MAX_MERMAID_WARNINGS = 16;
/** Error messages longer than this are trimmed so receipts stay compact. */
const MAX_MESSAGE = 400;

function codeSource(node: WordgardNode): string {
  return readChildren(node)
    .map((child) => (child.isText ? String(child.param) : "\n"))
    .join("");
}

function collectMermaidNodes(node: WordgardNode, out: WordgardNode[]): void {
  if (readKind(node) === "code-block") {
    if (isDiagramLanguage(node.mark(CodeBlockLanguage))) out.push(node);
    return;
  }
  for (const child of readChildren(node)) {
    if (!child.isText) collectMermaidNodes(child, out);
  }
}

function formatParseError(error: unknown): { line?: number; column?: number; message: string } {
  const rawMessage =
    error instanceof Error && error.message
      ? error.message
      : typeof error === "string" && error
        ? error
        : "Invalid Mermaid diagram syntax.";
  const trimmed = rawMessage.trim();
  const message = trimmed.length > MAX_MESSAGE ? `${trimmed.slice(0, MAX_MESSAGE - 1)}…` : trimmed;
  const line =
    error && typeof error === "object" && "line" in error && typeof error.line === "number"
      ? error.line
      : undefined;
  const column =
    error && typeof error === "object" && "column" in error && typeof error.column === "number"
      ? error.column
      : undefined;
  return {
    ...(line !== undefined && line > 0 && { line }),
    ...(column !== undefined && column > 0 && { column }),
    message,
  };
}

/**
 * Top-level node ids created or modified by an `edit_page` batch result, so
 * advisory checks inspect only touched nodes instead of re-parsing untouched
 * diagrams elsewhere on the Page.
 */
export function touchedEditNodeIds(result: unknown): ReadonlySet<string> {
  const ids = new Set<string>();
  if (!result || typeof result !== "object" || !("edits" in result) || !Array.isArray(result.edits))
    return ids;
  for (const edit of result.edits) {
    if (!edit || typeof edit !== "object") continue;
    const record = edit as Record<string, unknown>;
    if (record.op === "move_nodes") continue;
    if (typeof record.node_id === "string") ids.add(record.node_id);
    if (Array.isArray(record.nodes)) {
      for (const id of record.nodes) {
        if (typeof id === "string") ids.add(id);
      }
    }
  }
  return ids;
}

/**
 * Best-effort Mermaid syntax check against the captured, post-edit document
 * using Pele (the same parser Pages renders diagrams with). When
 * `touchedNodeIds` is provided, only top-level nodes whose id is in the set
 * are checked. Never modifies content or rejects an accepted write.
 */
export function mermaidSyntaxWarnings(
  doc:
    | PageAutomergeDoc
    | PageDoc
    | import("@automerge/automerge/slim").Doc<Record<string, unknown>>
    | null
    | undefined,
  touchedNodeIds?: ReadonlySet<string>,
): MermaidSyntaxWarning[] {
  const page = doc as PageAutomergeDoc | PageDoc | null | undefined;
  if (!page?.blocks || (touchedNodeIds && touchedNodeIds.size === 0)) return [];
  const warnings: MermaidSyntaxWarning[] = [];
  try {
    for (const blockId of orderedBlockIds(page)) {
      if (warnings.length >= MAX_MERMAID_WARNINGS) break;
      if (blockId.length > 128) continue;
      const block = page.blocks[blockId];
      if (!block) continue;
      const { nodes } = surfaceRead(block);
      let cachedIds: (string | null)[] | null = null;
      const nodeIdFor = (index: number): string | null => {
        if (cachedIds === null) {
          const ids = nodeAddresses(page, blockId);
          cachedIds = ids.length === nodes.length ? ids : [];
        }
        return cachedIds[index] ?? null;
      };
      for (const [index, node] of nodes.entries()) {
        if (warnings.length >= MAX_MERMAID_WARNINGS) break;
        const nodeId = touchedNodeIds ? nodeIdFor(index) : undefined;
        if (touchedNodeIds && (!nodeId || !touchedNodeIds.has(nodeId))) continue;
        const diagrams: WordgardNode[] = [];
        collectMermaidNodes(node, diagrams);
        if (!diagrams.length) continue;
        const resolvedId = nodeId === undefined ? nodeIdFor(index) : nodeId;
        for (const diagram of diagrams) {
          if (warnings.length >= MAX_MERMAID_WARNINGS) break;
          const source = codeSource(diagram);
          if (!source.trim() || source.length > MAX_MERMAID_SOURCE) continue;
          try {
            parse(source);
          } catch (error) {
            const { line, column, message } = formatParseError(error);
            warnings.push({
              code: "mermaid_syntax_error",
              node_id: resolvedId,
              ...(line !== undefined && { line }),
              ...(column !== undefined && { column }),
              message,
              suggested_action:
                "Fix the Mermaid diagram syntax in this code block so it renders in Pages; the content was preserved.",
            });
          }
        }
      }
    }
  } catch {
    // An advisory warning must not reject an otherwise accepted operation when
    // unfamiliar or malformed content cannot be projected safely.
  }
  return warnings;
}
