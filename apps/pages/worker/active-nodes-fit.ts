// The size rule for the optional active_nodes hint, apart from the module
// that computes it: mcp.ts applies it to the MCP envelope and must not load
// Automerge to do so.

/**
 * Whether a Page host records and reports `active_nodes`. Off unless
 * PAGES_ACTIVE_NODES is `true`: with commits pending, ActiveNodes.read
 * projects each one on historical views of the whole document, which takes
 * seconds on a Page of a hundred paragraphs and holds the Page host for that
 * long. A host reads the flag when it loads its document.
 */
export function activeNodesEnabled(
  env: { PAGES_ACTIVE_NODES?: unknown } | null | undefined,
): boolean {
  const raw = env?.PAGES_ACTIVE_NODES;
  return typeof raw === "string" && raw.trim() === "true";
}

/** Advisory metadata must fit inside the existing envelope budget without
 * turning an otherwise successful content read into a refusal. Entries go
 * first, oldest first. The incomplete flag goes last: a read with no room for
 * it carries no summary at all, which an agent reads as unknown, not idle. */
export function fitActiveNodes(body: Record<string, unknown>, fits: (body: unknown) => boolean) {
  if (Array.isArray(body.active_nodes)) {
    const nodes = body.active_nodes.slice();
    body.active_nodes = nodes;
    while (nodes.length && !fits(body)) {
      nodes.pop();
      body.active_nodes_truncated = true;
    }
    if (!nodes.length) delete body.active_nodes;
  }
  if (body.active_nodes_truncated && !body.active_nodes && !fits(body))
    delete body.active_nodes_truncated;
}
