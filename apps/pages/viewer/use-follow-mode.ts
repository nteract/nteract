import { useEffect, useState } from "react";

import type React from "react";
import type { FollowModeEvent, FollowModeState } from "./follow-mode-machine.ts";
import type { PresenceParticipant } from "./PageActivity.tsx";
import type * as PageEditor from "./page-editor.ts";
import type { PageSession } from "./session.ts";

type PageEditorModule = typeof PageEditor;

export function useFollowMode(
  editor: { readonly module: PageEditorModule | null },
  session: PageSession | null,
  article: React.RefObject<HTMLElement | null>,
) {
  const [followState, setFollowState] = useState<FollowModeState>({ name: "idle" });
  const followPageId = session?.pageId ?? null;
  useEffect(() => {
    const step = editor.module?.stepFollowMode;
    setFollowState((current) =>
      step ? step(current, { type: "pageChanged" }).state : { name: "idle" },
    );
  }, [followPageId]);

  function dispatchFollow(event: FollowModeEvent) {
    const step = editor.module?.stepFollowMode;
    if (!step) return;
    setFollowState((current) => step(current, event).state);
  }

  function toggleFollow(participant: PresenceParticipant) {
    const mod = editor.module;
    if (!mod?.stepFollowMode) return;
    const outlineItemId = mod.resolveFollowOutlineItem?.(session?.doc, participant) ?? null;
    const next = mod.stepFollowMode(followState, {
      type: "toggle",
      targetKey: participant.key,
      blockId: participant.blockId,
      outlineItemId,
    });
    setFollowState(next.state);
    if (next.effect?.type === "scrollToTarget") {
      mod.scrollToFollowTarget?.(article.current, {
        blockId: next.effect.blockId,
        outlineItemId: next.effect.outlineItemId,
        doc: session?.doc,
      });
    }
  }

  return { followState, dispatchFollow, toggleFollow };
}
