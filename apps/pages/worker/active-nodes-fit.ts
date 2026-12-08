// The size rule for the optional active_nodes hint, apart from the module
// that computes it: mcp.ts applies it to the MCP envelope and must not load
// Automerge to do so.

const OFF_VALUES = new Set(["false", "0", "off", "no"]);

/**
 * Whether a Page host records and reports `active_nodes`. On unless
 * PAGES_ACTIVE_NODES is `false`, `0`, `off` or `no`, in any letter case
 * (the off values of PAGES_SEARCH_INDEX). With it on, a commit costs microseconds,
 * about 0.15 ms for one that edits hundreds of places and, as measured, a
 * few for the largest. A read after a burst of commits resolves node ids once per edited
 * block on the live document: about 4 ms per hundred paragraphs edited, near
 * 40 ms for edits across a thousand, and half a second across ten thousand,
 * all of it holding the Page host. A host reads the flag when it loads its
 * document.
 */
export function activeNodesEnabled(
  env: { PAGES_ACTIVE_NODES?: unknown } | null | undefined,
): boolean {
  const raw = env?.PAGES_ACTIVE_NODES;
  return typeof raw !== "string" || !OFF_VALUES.has(raw.trim().toLowerCase());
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
