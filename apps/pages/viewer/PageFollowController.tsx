// Drives Follow Mode effects and renders the floating FollowBanner while a
// participant is followed. Lives in the lazy editor chunk so app.js never
// imports presence or Automerge modules.
import { useEffect, useMemo, useRef } from "react";
import { filter, fromEvent, merge } from "rxjs";
import { orderedBlockIds } from "../model/order.ts";
import { outlineItemForBlock, pageOutline } from "../model/page-outline.ts";
import { FollowBanner, usePageActivity, type PresenceParticipant } from "./PageActivity.tsx";
import {
  stepFollowMode,
  type FollowModeEvent,
  type FollowModeState,
} from "./follow-mode-machine.ts";
import type { PageOutlineSession } from "./PageOutline.tsx";

export type PageFollowControllerProps = {
  article: import("react").RefObject<Element | null>;
  session: PageOutlineSession;
  followState: FollowModeState;
  onDispatchFollow: (event: FollowModeEvent) => void;
};

const SCROLL_KEYS = new Set(["PageUp", "PageDown", "Home", "End"]);

export function scrollToFollowBlock(
  root: ParentNode | null | undefined,
  blockId: string,
): HTMLElement | null {
  if (!root || !blockId) return null;
  const block = root.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(blockId)}"]`);
  if (!block) return null;
  const target = block.querySelector<HTMLElement>(".remote-caret, .peer-caret") ?? block;
  target.scrollIntoView({ block: "center", behavior: "smooth" });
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

  // Drive presenceUpdated transitions whenever the followed participant moves
  // or departs.
  useEffect(() => {
    if (followState.name !== "following") return;
    const presentKeys = new Set(participants.map((p) => p.key));
    const targetBlockId = followed?.blockId ?? null;
    const next = stepFollowMode(followState, {
      type: "presenceUpdated",
      presentKeys,
      targetBlockId,
    });
    if (next.state !== followState) {
      dispatchRef.current({
        type: "presenceUpdated",
        presentKeys,
        targetBlockId,
      });
    }
    if (next.effect?.type === "scrollToBlock") {
      scrollToFollowBlock(article.current, next.effect.blockId);
    }
  }, [article, followState, participants, followed]);

  // Cancel Follow Mode on intentional user scroll (wheel, touchmove, scroll
  // keys) or Escape.
  useEffect(() => {
    if (followState.name !== "following") return;
    const sub = merge(
      fromEvent(window, "wheel", { passive: true }),
      fromEvent(window, "touchmove", { passive: true }),
      fromEvent<KeyboardEvent>(window, "keydown").pipe(
        filter((event) => event.key === "Escape" || SCROLL_KEYS.has(event.key)),
      ),
    ).subscribe(() => {
      dispatchRef.current({ type: "userScrolled" });
    });
    return () => sub.unsubscribe();
  }, [followState.name]);

  const sectionLabel = useMemo(() => {
    if (!followed?.blockId || !session.doc) return null;
    const items = pageOutline(session.doc);
    const order = orderedBlockIds(session.doc);
    const itemId = outlineItemForBlock(items, order, followed.blockId, { includeVisuals: true });
    if (!itemId) return null;
    const item = items.find((entry) => entry.id === itemId);
    if (!item) return null;
    return item.kind === "heading" ? item.text : item.label;
  }, [followed, session.doc]);

  return (
    <FollowBanner
      participant={followed}
      sectionLabel={sectionLabel}
      onStop={() => dispatchRef.current({ type: "stop" })}
    />
  );
}
