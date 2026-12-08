// The size rule for the optional active_nodes hint, apart from the module
// that computes it: mcp.ts applies it to the MCP envelope and must not load
// Automerge to do so.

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
