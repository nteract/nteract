// Pure state machine for editing an inline or display LaTeX equation leaf.
//
// States:
//   idle      no equation is open for editing
//   editing   one equation leaf at `pos` is open; `draft` holds the local source
//   conflict  a remote or external edit changed or removed the open equation
//             while `draft` had unsaved local edits
//
// Both the hybrid editor (in-place display card + anchored inline popover) and
// a future inline source-reveal editor share this lifecycle and `entrySide`.
import { validEquation } from "../model/math-nodes.ts";

export type MathEntrySide = "start" | "end";

export type IdleMathEditorState = Readonly<{
  name: "idle";
}>;

export type ActiveMathEditorState = Readonly<{
  name: "editing" | "conflict";
  session: number;
  pos: number | null;
  originalTex: string;
  draft: string;
  display: boolean;
  entrySide: MathEntrySide;
  error: string | null;
  remoteTex: string | null;
}>;

export type MathEditorState = IdleMathEditorState | ActiveMathEditorState;

export type MathEditorEvent =
  | {
      type: "open";
      session: number;
      pos: number;
      tex: string;
      display: boolean;
      entrySide?: MathEntrySide;
    }
  | { type: "input"; draft: string }
  | { type: "setError"; error: string | null }
  | { type: "docChanged"; nextPos: number | null; currentTex: string | null }
  | { type: "readOnly"; readOnly: boolean }
  | { type: "close" };

export type MathCommitDecision =
  | { action: "commit"; pos: number; tex: string; display: boolean }
  | { action: "close" }
  | { action: "invalid"; message: string }
  | { action: "conflict" };

export const initialMathEditor: IdleMathEditorState = Object.freeze({ name: "idle" });

export function isActiveMathEditor(state: MathEditorState): state is ActiveMathEditorState {
  return state.name !== "idle";
}

export function invalidEquationMessage(display: boolean): string {
  return display ? "Enter a LaTeX equation." : "Enter an inline equation on one line.";
}

export function transitionMathEditor(
  state: MathEditorState,
  event: MathEditorEvent | null | undefined,
): MathEditorState {
  if (!event) return state;

  switch (event.type) {
    case "open": {
      const entrySide: MathEntrySide = event.entrySide ?? "end";
      if (
        state.name === "editing" &&
        state.pos === event.pos &&
        state.originalTex === event.tex &&
        state.display === event.display
      ) {
        return state;
      }
      return {
        name: "editing",
        session: event.session,
        pos: event.pos,
        originalTex: event.tex,
        draft: event.tex,
        display: event.display,
        entrySide,
        error: null,
        remoteTex: null,
      };
    }

    case "close":
      return state.name === "idle" ? state : initialMathEditor;

    case "readOnly":
      return event.readOnly && state.name !== "idle" ? initialMathEditor : state;

    case "input": {
      if (state.name === "idle") return state;
      if (state.draft === event.draft && state.error === null) return state;
      return { ...state, draft: event.draft, error: null };
    }

    case "setError": {
      if (state.name === "idle") return state;
      if (state.error === event.error) return state;
      return { ...state, error: event.error };
    }

    case "docChanged": {
      if (state.name === "idle") return state;
      const dirty = state.draft !== state.originalTex;

      if (event.nextPos === null || event.currentTex === null) {
        if (!dirty) return initialMathEditor;
        if (state.name === "conflict" && state.pos === null && state.remoteTex === null) {
          return state;
        }
        return {
          ...state,
          name: "conflict",
          pos: null,
          remoteTex: null,
          error: null,
        };
      }

      if (event.currentTex === state.originalTex) {
        if (state.name === "editing" && state.pos === event.nextPos) return state;
        return {
          ...state,
          name: "editing",
          pos: event.nextPos,
          remoteTex: null,
        };
      }

      if (event.currentTex === state.draft) {
        return {
          ...state,
          name: "editing",
          pos: event.nextPos,
          originalTex: event.currentTex,
          remoteTex: null,
          error: null,
        };
      }

      if (!dirty) {
        return {
          ...state,
          name: "editing",
          pos: event.nextPos,
          originalTex: event.currentTex,
          draft: event.currentTex,
          remoteTex: null,
          error: null,
        };
      }

      if (
        state.name === "conflict" &&
        state.pos === event.nextPos &&
        state.remoteTex === event.currentTex
      ) {
        return state;
      }

      return {
        ...state,
        name: "conflict",
        pos: event.nextPos,
        remoteTex: event.currentTex,
        error: null,
      };
    }

    default:
      return state;
  }
}

export function decideMathCommit(
  state: MathEditorState,
  options: {
    allowEmptyRevert?: boolean;
    forceOverwrite?: boolean;
    syntaxError?: string | null;
    rejectSyntaxError?: boolean;
  } = {},
): MathCommitDecision {
  const {
    allowEmptyRevert = false,
    forceOverwrite = false,
    syntaxError = null,
    rejectSyntaxError = false,
  } = options;
  if (state.name === "idle") return { action: "close" };

  if (state.name === "conflict") {
    if (!forceOverwrite || state.pos === null) return { action: "conflict" };
  }

  if (state.pos === null) return { action: "conflict" };

  if (!state.draft.trim()) {
    return allowEmptyRevert
      ? { action: "close" }
      : { action: "invalid", message: invalidEquationMessage(state.display) };
  }

  if (state.name === "editing" && state.draft === state.originalTex) {
    return { action: "close" };
  }

  if (!validEquation(state.draft, !state.display)) {
    return { action: "invalid", message: invalidEquationMessage(state.display) };
  }

  if (rejectSyntaxError && syntaxError) {
    return { action: "invalid", message: syntaxError };
  }

  return {
    action: "commit",
    pos: state.pos,
    tex: state.draft,
    display: state.display,
  };
}
