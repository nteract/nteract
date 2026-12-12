// Drives Follow Mode effects and renders the floating FollowBanner while a
// participant is followed. Lives in the lazy editor chunk so app.js never
// imports presence or Automerge modules.
import { useEffect, useMemo, useRef } from "react";
import { filter, fromEvent, merge } from "rxjs";
import { orderedBlockIds } from "../model/order.ts";
import { outlineItemForBlock, pageOutline, type PageOutlineDoc } from "../model/page-outline.ts";
import { FollowBanner, usePageActivity, type PresenceParticipant } from "./PageActivity.tsx";
import {
  stepFollowMode,
  type FollowModeEvent,
  type FollowModeState,
} from "./follow-mode-machine.ts";
import { outlineItemElement, type PageOutlineSession } from "./PageOutline.tsx";

export type PageFollowControllerProps = {
  article: import("react").RefObject<Element | null>;
  session: PageOutlineSession & { profiles?: Record<string, unknown> };
  followState: FollowModeState;
  onDispatchFollow: (event: FollowModeEvent) => void;
};

const SCROLL_KEYS = new Set(["PageUp", "PageDown", "Home", "End"]);

export function resolveFollowOutlineItem(
  doc: PageOutlineDoc | null | undefined,
  participant: Pick<PresenceParticipant, "blockId" | "caretOffset">,
): string | null {
  if (!doc || !participant.blockId) return null;
  const items = pageOutline(doc);
  if (items.length === 0) return null;
  const order = orderedBlockIds(doc);
  return outlineItemForBlock(items, order, participant.blockId, {
    includeVisuals: true,
    caretOffset: participant.caretOffset,
  });
}

export function scrollToFollowTarget(
  root: ParentNode | null | undefined,
  {
    blockId,
    outlineItemId,
    doc,
  }: {
    blockId: string | null;
    outlineItemId: string | null;
    doc?: PageOutlineDoc | null;
  },
): HTMLElement | null {
  if (!root) return null;
  if (outlineItemId && doc) {
    const item = pageOutline(doc).find((entry) => entry.id === outlineItemId);
    if (item) {
      const target = outlineItemElement(root, item);
      if (target) {
        target.scrollIntoView({ block: "start", behavior: "smooth" });
        return target;
      }
    }
  }
  if (!blockId) return null;
  const block = root.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(blockId)}"]`);
  if (!block) return null;
  block.scrollIntoView({ block: "center", behavior: "smooth" });
  return block;
}

export function PageFollowController({
  article,
  session,
  followState,
  onDispatchFollow,
}: PageFollowControllerProps) {
  const { participants } = usePageActivity(session, followState.name === "following");
  const dispatchRef = useRef(onDispatchFollow);
  dispatchRef.current = onDispatchFollow;

  const followed: PresenceParticipant | null =
    followState.name === "following"
      ? (participants.find((p) => p.key === followState.targetKey) ?? null)
      : null;

  const outlineItemId = useMemo(() => {
    if (!followed) return null;
    return resolveFollowOutlineItem(session.doc, followed);
  }, [followed, session.doc]);

  // Drive presenceUpdated transitions whenever the followed participant moves
  // or departs. Keeps Follow Mode aligned with visible participants so the
  // floating FollowBanner never disappears while Follow Mode is still active.
  useEffect(() => {
    if (followState.name !== "following") return;
    const presentKeys = new Set(participants.map((p) => p.key));
    const blockId = followed?.blockId ?? null;
    const next = stepFollowMode(followState, {
      type: "presenceUpdated",
      presentKeys,
      blockId,
      outlineItemId,
    });
    if (next.state !== followState) {
      dispatchRef.current({
        type: "presenceUpdated",
        presentKeys,
        blockId,
        outlineItemId,
      });
    }
    if (next.effect?.type === "scrollToTarget") {
      scrollToFollowTarget(article.current, {
        blockId: next.effect.blockId,
        outlineItemId: next.effect.outlineItemId,
        doc: session.doc,
      });
    }
  }, [article, followState, participants, followed, outlineItemId, session.doc]);

  // Cancel Follow Mode on intentional document scroll (ignoring wheel inside
  // the outline rail itself) or Escape.
  useEffect(() => {
    if (followState.name !== "following") return;
    const outsideOutline = (event: Event) =>
      !(event.target instanceof Element && event.target.closest(".page-outline"));
    const sub = merge(
      fromEvent(window, "wheel", { passive: true }).pipe(filter(outsideOutline)),
      fromEvent(window, "touchmove", { passive: true }).pipe(filter(outsideOutline)),
      fromEvent<KeyboardEvent>(window, "keydown").pipe(
        filter((event) => event.key === "Escape" || SCROLL_KEYS.has(event.key)),
      ),
    ).subscribe(() => {
      dispatchRef.current({ type: "userScrolled" });
    });
    return () => sub.unsubscribe();
  }, [followState.name]);

  const sectionLabel = useMemo(() => {
    if (!outlineItemId || !session.doc) return null;
    const item = pageOutline(session.doc).find((entry) => entry.id === outlineItemId);
    if (!item) return null;
    return item.kind === "heading" ? item.text : item.label;
  }, [outlineItemId, session.doc]);

  return (
    <FollowBanner
      participant={followed}
      sectionLabel={sectionLabel}
      onStop={() => dispatchRef.current({ type: "stop" })}
    />
  );
}
