import React, { useEffect, useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { PAGE_FORMAT_UNSUPPORTED } from "./format-gate.ts";
import {
  UNOPENED_INITIAL,
  trashArguments,
  trashOutcome,
  unopenedAction,
  unopenedPageStep,
} from "./unopened-page.ts";

export type UnopenedPageState = import("./unopened-page.ts").UnopenedPageState;
export type UnopenedPageEvent = import("./unopened-page.ts").UnopenedPageEvent;
export type UnopenedPageProps = {
  pageId: string;
  principal: string;
  request: (url: string) => Promise<{ access?: Record<string, unknown> } | null | undefined>;
  tool: (operation: string, args: Record<string, unknown>) => Promise<unknown>;
  onTrashed: (pageId: string) => void;
  onOpenTrash: () => void;
  onHome: () => void;
};

/**
 * Shown in place of a Page whose host refuses its document format, when no
 * session opened. The owner can move it to Trash from here (unopened-page.ts);
 * anyone else sees the refusal alone. `principal` is the signed-in account
 * the host checks the move against; mount one per Page and account.
 */
export function UnopenedPage({
  pageId,
  principal,
  request,
  tool,
  onTrashed,
  onOpenTrash,
  onHome,
}: UnopenedPageProps) {
  const [state, setState]: [
    UnopenedPageState,
    import("react").Dispatch<import("react").SetStateAction<UnopenedPageState>>,
  ] = useState(UNOPENED_INITIAL as UnopenedPageState);

  const current: import("react").MutableRefObject<UnopenedPageState> = useRef(UNOPENED_INITIAL);
  const alive = useRef(true);
  const check = () =>
    void request(`/api/access?page=${encodeURIComponent(pageId)}`).then(
      (answer) => dispatch({ type: "answered", access: answer?.access }),
      () => dispatch({ type: "unanswered" }),
    );

  const dispatch = (event: UnopenedPageEvent) => {
    if (!alive.current) return;
    const { state: next, effects } = unopenedPageStep(current.current, event);
    current.current = next;
    setState(next);
    for (const effect of effects) {
      if (effect.type === "leave") onTrashed(pageId);
      else if (effect.type === "check") check();
      else if (effect.type === "trash" && "nonce" in effect)
        void tool(
          "delete_page",
          trashArguments({ pageId, principal, nonce: effect.nonce, heads: undefined }),
        ).then(
          (result) => dispatch(trashOutcome(undefined, result)),
          (error) => dispatch(trashOutcome(error)),
        );
    }
  };
  useEffect(() => {
    alive.current = true;
    check();
    return () => {
      alive.current = false;
    };
  }, []);
  const action = unopenedAction(state);
  return (
    <main className="welcome unopened-page" data-state={state.name}>
      <div className="access-notice" role="status">
        <h1>This Page can't be opened</h1>
        <p>{PAGE_FORMAT_UNSUPPORTED}</p>
        {"message" in state && state.message && (
          <p className="error" role="alert">
            {state.message}
          </p>
        )}
        <div className="notice-actions">
          {action === "trash" && (
            <Button
              type="button"
              variant="destructive"
              disabled={state.name === "trashing"}
              onClick={() => dispatch({ type: "trash", nonce: crypto.randomUUID() })}
            >
              <Trash2 size={15} aria-hidden="true" />{" "}
              {state.name === "trashing" ? "Moving to Trash…" : "Move to Trash"}
            </Button>
          )}
          {action === "trashView" && (
            <Button type="button" variant="outline" onClick={onOpenTrash}>
              <Trash2 size={15} aria-hidden="true" /> Open Trash
            </Button>
          )}
          <Button type="button" variant="outline" onClick={onHome}>
            Back to your Pages
          </Button>
        </div>
      </div>
    </main>
  );
}
