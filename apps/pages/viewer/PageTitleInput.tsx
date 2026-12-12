import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { focusCreatedPageTitle, titleHandsOffToBody } from "./title-navigation.ts";

import type { PageSession } from "./session.ts";
import type { TitleInputEvent, TitleInputState, TitleSnapshot } from "./title-selection.ts";
import type * as PageEditor from "./page-editor.ts";

type PageEditorModule = typeof PageEditor;
type WithoutSession<E> = E extends unknown ? Omit<E, "session"> : never;
type ShellTitleEvent = WithoutSession<TitleInputEvent>;
type TitleSelection = TitleSnapshot & {
  session: PageSession;
  input: HTMLInputElement;
  direction: HTMLInputElement["selectionDirection"];
};

export type PageTitleInputProps = {
  inputRef: React.RefObject<HTMLInputElement | null>;
  articleRef: React.RefObject<HTMLElement | null>;
  session: PageSession & { readonly doc: NonNullable<PageSession["doc"]> };
  editor: PageEditorModule;
  title: string | undefined;
  focusRequest: PageSession | null;
  currentSession: () => PageSession | null;
  onClearFocus: (request: PageSession) => void;
  onActivate: (id: string) => void;
  onFocusBlock: (id: string) => void;
  onContinue: () => void;
  onError: (error: unknown) => void;
};

export function PageTitleInput({
  inputRef,
  articleRef,
  session,
  editor,
  title,
  focusRequest,
  currentSession,
  onClearFocus,
  onActivate,
  onFocusBlock,
  onContinue,
  onError,
}: PageTitleInputProps) {
  // The title value this tab last showed and its selection as native
  // cursors, so a peer's edit can put the caret back on its side.
  const titleSelection = useRef<TitleSelection | null>(null);
  // The title input's composition state (title-selection.ts). The ref is
  // read by event handlers; the state re-renders the value an IME shows.
  const titleCompositionRef = useRef<TitleInputState | null>(null);
  const [titleComposing, setTitleComposing] = useState<string | null>(null);

  useEffect(() => {
    if (!focusRequest) return;
    const frame = requestAnimationFrame(() => {
      focusCreatedPageTitle(inputRef.current, focusRequest, currentSession());
      onClearFocus(focusRequest);
    });
    return () => cancelAnimationFrame(frame);
  }, [focusRequest, session]);

  // A composition belongs to the Page it began on.
  useEffect(() => {
    titleCompositionRef.current = null;
    setTitleComposing(null);
  }, [session]);

  function composing() {
    const state = titleCompositionRef.current;
    return !!state && !!editor.composingTitle(state, session);
  }

  function titleBase() {
    const seen = titleSelection.current;
    return seen?.session === session ? seen : null;
  }

  // Every title input event goes through one transition (titleInput in
  // title-selection.ts); its effect runs here.
  function titleEvent(event: ShellTitleEvent, input: HTMLInputElement) {
    const { state, effect } = editor.titleInput(
      titleCompositionRef.current ?? editor.TITLE_IDLE,
      "base" in event ? { ...event, session } : event,
    );
    titleCompositionRef.current = state;
    setTitleComposing(
      state.phase === "composing" && editor.composingTitle(state, session) ? state.value : null,
    );
    if (effect?.type !== "commit") return;
    try {
      commitTitle(input, effect.base);
    } catch (error) {
      onError(error);
    }
  }

  // One title keystroke, or a finished composition, read against the
  // revision the input showed and written to the current document. When a
  // peer's change React hadn't shown yet was kept, the input shows the merged
  // title with the caret carried across, so it matches a revision again.
  function commitTitle(input: HTMLInputElement, base: TitleSnapshot | null) {
    if (!session.doc) return;
    const value = input.value;
    const plan = editor.titleChange(session.doc, base, value, input.selectionStart!);
    if (!plan) return;
    session.change((doc) => editor.writeTitle(doc, plan.edits));
    if (session.doc.title !== value) {
      input.value = session.doc.title ?? "";
      input.setSelectionRange(plan.caret, plan.caret);
    }
    rememberTitleSelection(input);
  }

  function rememberTitleSelection(input = inputRef.current) {
    // While an IME composes, the snapshot stays on the revision it began on.
    if (!input || !session || composing()) return;
    const previous = titleSelection.current;
    const snapshot = editor.titleSnapshot(
      session.doc,
      previous?.input === input && previous.session === session ? previous : null,
      input.value,
      input.selectionStart!,
      input.selectionEnd!,
    );
    if (snapshot)
      titleSelection.current = { ...snapshot, input, session, direction: input.selectionDirection };
  }

  // React writes a peer's title into the focused input, which moves the
  // caret to the end. Resolve the selection's cursors in the new document.
  useLayoutEffect(() => {
    const input = inputRef.current,
      seen = titleSelection.current;
    if (!input || title === undefined) return;
    if (
      seen?.input === input &&
      seen.session === session &&
      seen.value !== title &&
      session.doc?.title === title &&
      !composing() &&
      document.activeElement === input
    ) {
      const next = editor.resolveTitleSelection(session.doc, seen.cursors);
      if (next) input.setSelectionRange(next.start, next.end, seen.direction ?? undefined);
    }
    rememberTitleSelection(input);
  }, [title, session]);

  return (
    <input
      ref={inputRef}
      className="document-title"
      aria-label="Page title"
      title={title || "Untitled"}
      placeholder="Untitled"
      // Prose, not a form field: see prose-entry.mjs.
      autoComplete="off"
      autoCorrect="on"
      autoCapitalize="sentences"
      maxLength={editor.TITLE_MAX_LENGTH}
      value={titleComposing ?? title}
      readOnly={!session.canWrite}
      onSelect={(event) => rememberTitleSelection(event.currentTarget)}
      onCompositionStart={(event) =>
        titleEvent(
          {
            type: "compositionstart",
            base: titleBase(),
            value: event.currentTarget.value,
          },
          event.currentTarget,
        )
      }
      onCompositionEnd={(event) => titleEvent({ type: "compositionend" }, event.currentTarget)}
      onBlur={(event) =>
        titleEvent({ type: "blur", value: event.currentTarget.value }, event.currentTarget)
      }
      onChange={(event) =>
        titleEvent(
          {
            type: "input",
            composing: !!(event.nativeEvent as InputEvent).isComposing,
            base: titleBase(),
            value: event.currentTarget.value,
          },
          event.currentTarget,
        )
      }
      onKeyDown={(event) => {
        if (!titleHandsOffToBody(event, session.canWrite)) return;
        event.preventDefault();
        const first = editor.orderedBlockIds(session.doc)[0];
        // Mount and focus the body before the next key: a new Page
        // has no block yet, and keys typed while one renders would
        // land in the title.
        flushSync(() => {
          if (first) {
            onActivate(first);
            onFocusBlock(first);
          } else onContinue();
        });
        const id = first ?? editor.orderedBlockIds(session.doc)[0];
        if (id)
          articleRef.current
            ?.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(id)}"] wg-content`)
            ?.focus();
      }}
    />
  );
}
