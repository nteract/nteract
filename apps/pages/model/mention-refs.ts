// Pure helpers to collect `<User id="..." />` and `<Agent slug="..." owner="..." />`
// inline mention components from Automerge spans or projected Markdown.
import * as A from "@automerge/automerge/slim";
import { componentProblem, validComponent } from "./component-catalog.ts";
import { commentThreads, type CommentsDoc } from "./comments-doc.ts";
import { markerType } from "./node-registry.ts";
import { orderedBlockIds } from "./order.ts";

export type MentionAgentRef = { owner: string; slug: string };
export type CollectedMentions = {
  users: Set<string>;
  agents: Map<string, MentionAgentRef>;
};

// Match unescaped `<User id="..." />` tags (skipping `\<User` literal escapes).
const USER_TAG_ID = /(?<!\\)<User\b[^>]*\bid="([^"<>|\r\n]+)"[^>]*\/>/g;

function unwrapRawAttrs(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    out[key] = A.isImmutableString(value) || A.isRawString(value) ? value.toString() : value;
  }
  return out;
}

/** Add any `<User />` or `<Agent />` component embeds from `spans` into `out`. */
export function collectSpanMentions(
  spans: readonly A.Span[] | null | undefined,
  out: CollectedMentions = { users: new Set(), agents: new Map() },
): CollectedMentions {
  for (const span of spans ?? []) {
    if (span?.type !== "block" || span.value?.isEmbed !== true) continue;
    if (markerType(span.value) !== "component") continue;
    const component = validComponent(unwrapRawAttrs(span.value.attrs));
    // Raw sync can store an attribute the Markdown path would refuse; a
    // mention that fails authored validation is no mention at all.
    if (!component || componentProblem(component)) continue;
    if (component.name === "User" && component.attrs.id) {
      out.users.add(component.attrs.id);
    } else if (component.name === "Agent" && component.attrs.owner && component.attrs.slug) {
      const key = `${component.attrs.owner}\0${component.attrs.slug}`;
      if (!out.agents.has(key)) {
        out.agents.set(key, { owner: component.attrs.owner, slug: component.attrs.slug });
      }
    }
  }
  return out;
}

/** Collect every `<User />` and `<Agent />` embed across a Page doc's blocks and visible comments. */
export function collectDocumentMentions(
  pageDoc: import("../types/pages.d.ts").PageDoc | null | undefined,
  commentsDoc: CommentsDoc | A.Doc<Record<string, unknown>> | null | undefined,
): CollectedMentions {
  const out: CollectedMentions = { users: new Set(), agents: new Map() };
  if (pageDoc) {
    for (const blockId of orderedBlockIds(pageDoc)) {
      try {
        collectSpanMentions(A.spans(pageDoc, ["blocks", blockId, "richText"]), out);
      } catch {
        // Skip unreadable blocks; reads never repair stored content.
      }
    }
  }
  if (commentsDoc) {
    for (const thread of Object.values(commentThreads(commentsDoc))) {
      for (const message of Object.values(thread.messages)) {
        if (message.deletedAt) continue;
        try {
          collectSpanMentions(A.spans(message, ["richText"]), out);
        } catch {
          // Skip unreadable messages.
        }
      }
    }
  }
  return out;
}

/** Extract unique `<User id="..." />` principals from projected Markdown strings. */
export function collectMarkdownUserMentions(texts: Iterable<string>, max = 50): string[] {
  const seen = new Set<string>();
  for (const text of texts) {
    if (!text || !text.includes("<User")) continue;
    USER_TAG_ID.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = USER_TAG_ID.exec(text)) !== null) {
      seen.add(match[1]);
      if (seen.size >= max) return [...seen];
    }
  }
  return [...seen];
}
