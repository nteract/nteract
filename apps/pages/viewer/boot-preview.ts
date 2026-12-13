// Interprets boot-preview-machine.ts: the read-only preview a Page route may
// show while the editor loads, for this navigation and the account the host
// authenticated for it.
import { bootPreviewMachine } from "./boot-preview-machine.ts";
import { Store } from "./store.ts";

export type BootPreviewData = import("./boot-preview-machine.ts").BootPreviewData;
export type BootPreviewState = import("./boot-preview-machine.ts").BootPreviewState;
export type BootPreviewEvent = import("./boot-preview-machine.ts").BootPreviewEvent;
export type EarlyConnectPreview = {
  answer: Promise<{ ok?: boolean; principal?: unknown; preview?: unknown } | null | undefined>;
  onInvalidate: (listener: () => void) => () => void;
};

/**
 * Whether a value has the shape model/page-preview.ts produces.
 */
export function isPagePreview(value: unknown): value is BootPreviewData {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.title === "string" &&
    Array.isArray(record.blocks) &&
    record.blocks.every((block) => {
      if (!block || typeof block !== "object") return false;
      const entry = block as Record<string, unknown>;
      return typeof entry.id === "string" && Array.isArray(entry.content);
    })
  );
}

/**
 * The preview the shell may show, or null. Beside the machine's own state it
 * checks the route and account the shell is about to render, so a frame drawn
 * between a change and its event can't show a stale preview.
 */
export function visiblePreview(
  state: BootPreviewState,
  {
    pageId,
    principal,
  }: { pageId: string | null | undefined; principal: string | null | undefined },
): BootPreviewData | null {
  return state.name === "shown" && state.pageId === pageId && state.principal === principal
    ? state.preview
    : null;
}

export class BootPreview {
  store: Store<BootPreviewState> = new Store(bootPreviewMachine.initial);

  #releases: (() => void)[] = [];

  visible(pageId: string, principal: string | undefined) {
    return visiblePreview(this.store.snapshot(), { pageId, principal });
  }

  /**
   * Start the preview of `pageId` from the early discovery request:
   *  `early` is earlyConnectAnswer's `{ answer, onInvalidate }`, or null when
   *  there is none.
   */
  start(pageId: string, early: EarlyConnectPreview | null | undefined) {
    if (!this.dispatch({ type: "start", pageId })) return;
    if (!early) {
      this.dispatch({ type: "refused" });
      return;
    }
    this.#releases.push(early.onInvalidate(() => this.dispatch({ type: "invalidated" })));
    early.answer.then(
      (answer) =>
        this.dispatch(
          answer?.ok && typeof answer.principal === "string" && isPagePreview(answer.preview)
            ? { type: "resolved", pageId, principal: answer.principal, preview: answer.preview }
            : { type: "refused" },
        ),
      () => this.dispatch({ type: "refused" }),
    );
  }

  /**
   * Run one event. Returns whether the machine accepted it.
   */
  dispatch(event: BootPreviewEvent): boolean {
    const result = bootPreviewMachine.step(this.store.snapshot(), event);
    if (result.rejected) return false;
    this.store.update(() => result.state);
    for (const effect of result.effects) {
      if (effect.type !== "release") throw new Error(`unknown effect ${effect.type}`);
      for (const release of this.#releases.splice(0)) release();
    }
    return true;
  }
}
