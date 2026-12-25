import { ROW_OPS } from "./keyed-tables-shape.ts";
import { parse } from "pele";
import { isDiagramLanguage } from "../shared/code-languages.ts";
import { addressIndex, nodeAddresses } from "./addresses.ts";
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

/** Skip parsing single diagrams larger than this so pathological blocks cannot stall Worker CPU. */
const MAX_MERMAID_SOURCE = 65_536;
/** Bound total diagrams parsed in one write so large pages cannot burn Worker CPU. */
const MAX_MERMAID_PARSES = 32;
/** Bound cumulative diagram source length parsed in one write. */
const MAX_MERMAID_TOTAL_SOURCE = 262_144;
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
 * Node ids created or modified by an `edit_page` batch result, so advisory
 * checks inspect only touched nodes instead of re-parsing untouched diagrams
 * elsewhere on the Page. Skips `move_nodes` and `delete_node` because neither
 * modifies diagram source.
 */
export function touchedEditNodeIds(result: unknown): ReadonlySet<string> {
  const ids = new Set<string>();
  if (!result || typeof result !== "object" || !("edits" in result) || !Array.isArray(result.edits))
    return ids;
  for (const edit of result.edits) {
    if (!edit || typeof edit !== "object") continue;
    const record = edit as Record<string, unknown>;
    if (record.op === "move_nodes" || record.op === "delete_node") continue;
    // A table cell can't hold a code block.
    if (ROW_OPS.has(record.op)) continue;
    if (typeof record.node_id === "string") ids.add(record.node_id);
    if (Array.isArray(record.nodes)) {
      for (const id of record.nodes) {
        if (typeof id === "string") ids.add(id);
      }
    }
  }
  return ids;
}

type ParseBudget = {
  parses: number;
  bytes: number;
  warnings: MermaidSyntaxWarning[];
};

function budgetExhausted(budget: ParseBudget): boolean {
  return (
    budget.warnings.length >= MAX_MERMAID_WARNINGS ||
    budget.parses >= MAX_MERMAID_PARSES ||
    budget.bytes >= MAX_MERMAID_TOTAL_SOURCE
  );
}

function checkNodeDiagrams(node: WordgardNode, nodeId: string | null, budget: ParseBudget): void {
  const diagrams: WordgardNode[] = [];
  collectMermaidNodes(node, diagrams);
  for (const diagram of diagrams) {
    if (budgetExhausted(budget)) break;
    const source = codeSource(diagram);
    if (!source.trim() || source.length > MAX_MERMAID_SOURCE) continue;
    if (budget.bytes + source.length > MAX_MERMAID_TOTAL_SOURCE) break;
    budget.parses += 1;
    budget.bytes += source.length;
    try {
      parse(source);
    } catch (error) {
      const { line, column, message } = formatParseError(error);
      budget.warnings.push({
        code: "mermaid_syntax_error",
        node_id: nodeId,
        ...(line !== undefined && { line }),
        ...(column !== undefined && { column }),
        message,
        suggested_action:
          "Fix the Mermaid diagram syntax in this code block so it renders in Pages; the content was preserved.",
      });
    }
  }
}

/**
 * Best-effort Mermaid syntax check against the captured, post-edit document
 * using Pele (the same parser Pages renders diagrams with). When
 * `touchedNodeIds` is provided, only blocks and top-level nodes containing
 * those addresses (including nested list-item and table-row addresses) are
 * read and checked. Never modifies content or rejects an accepted write.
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
  const budget: ParseBudget = { parses: 0, bytes: 0, warnings: [] };

  if (touchedNodeIds) {
    // Resolve touched addresses (top-level nodes, list items, table rows) to
    // their containing (blockKey, topLevelIndex) so untouched blocks never pay
    // for `surfaceRead`.
    const targetsByBlock = new Map<string, Map<number, string | null>>();
    try {
      const index = addressIndex(page as PageAutomergeDoc);
      for (const id of touchedNodeIds) {
        const hit = index.find(id);
        if (!hit) continue;
        let topIndex: number | null = null;
        let reportId: string | null = null;
        if (hit.entry.kind === "node") {
          topIndex = hit.entry.index;
          reportId = hit.nodes[topIndex]?.id ?? id;
        } else if (hit.entry.kind === "list-item") {
          topIndex = hit.entry.listIndex;
          reportId = hit.entry.listId ?? id;
        } else if (hit.entry.kind === "table-row") {
          topIndex = hit.entry.tableIndex;
          reportId = hit.entry.tableId ?? id;
        }
        if (topIndex === null) continue;
        let blockTargets = targetsByBlock.get(hit.key);
        if (!blockTargets) {
          blockTargets = new Map();
          targetsByBlock.set(hit.key, blockTargets);
        }
        if (!blockTargets.has(topIndex)) blockTargets.set(topIndex, reportId);
      }
    } catch {
      return [];
    }

    for (const [blockId, nodeTargets] of targetsByBlock) {
      if (budgetExhausted(budget)) break;
      const block = page.blocks[blockId];
      if (!block) continue;
      try {
        const { nodes } = surfaceRead(block);
        for (const [index, reportId] of nodeTargets) {
          if (budgetExhausted(budget)) break;
          const node = nodes[index];
          if (node) checkNodeDiagrams(node, reportId, budget);
        }
      } catch {
        // Isolate malformed or unreadable blocks so later blocks still scan.
      }
    }
    return budget.warnings;
  }

  let blockIds: string[];
  try {
    blockIds = orderedBlockIds(page);
  } catch {
    return [];
  }
  for (const blockId of blockIds) {
    if (budgetExhausted(budget)) break;
    if (blockId.length > 128) continue;
    const block = page.blocks[blockId];
    if (!block) continue;
    try {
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
        if (budgetExhausted(budget)) break;
        const diagrams: WordgardNode[] = [];
        collectMermaidNodes(node, diagrams);
        if (!diagrams.length) continue;
        checkNodeDiagrams(node, nodeIdFor(index), budget);
      }
    } catch {
      // Isolate malformed or unreadable blocks so later blocks still scan.
    }
  }
  return budget.warnings;
}
