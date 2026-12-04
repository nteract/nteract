import * as A from "@automerge/automerge/slim";
import { prepareReadContent, type ReadContentProjection } from "./read-content.ts";
import type { PageDoc } from "../types/pages.d.ts";

/** One lazily rebuilt content version per room, never a response or a durable
 * snapshot. Every read checks heads as well as the document identity: event
 * delivery is an optimization, not the freshness guarantee. A content change
 * invalidates the whole index because order, heading paths and duplicate
 * heading anchors depend on other blocks. */
export class RoomReadProjection {
  private current?: { doc: PageDoc; heads: string; projection: ReadContentProjection };

  private readonly maxBytes: number;

  constructor(maxBytes = 1024 * 1024) {
    this.maxBytes = maxBytes;
  }

  invalidate() {
    this.current = undefined;
  }

  read(doc: PageDoc): ReadContentProjection {
    const heads = A.getHeads(doc).sort().join(",");
    if (this.current?.doc === doc && this.current.heads === heads) return this.current.projection;
    this.invalidate();
    const projection = prepareReadContent(doc);
    // Cap the retained serialized spans + Markdown representation, including
    // marker attributes. Oversized Pages still read, but retain no projection.
    if (projection.bytes <= this.maxBytes) this.current = { doc, heads, projection };
    return projection;
  }
}
