// The modal shell and machine binding shared by the New Project, Move to… and
// Connected agents dialogs. The machine (container-dialog-machine.ts, or the
// one a dialog passes) decides every step; this file only runs its effects
// and renders.
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";

const DialogSurface = lazy(() => import("./DialogSurface.tsx"));

export type DialogMachine<S, E, F> = {
  transition: (state: S, event: E) => { state: S; effects: F[] };
  openingEffects: (state: S) => F[];
};

export type ContainerDialogProps = {
  id: string;
  title: string;
  className?: string;
  role?: "dialog" | "alertdialog";
  describedBy?: string;
  dispatch: (event: { type: "close" }) => void;
  busy?: boolean;
  returnFocus?: () => HTMLElement | null | undefined;
  children?: import("react").ReactNode;
};

/**
 * Run a dialog machine from `initial`. `run(effect, dispatch)` performs one
 * effect; events it dispatches after the dialog unmounts are dropped.
 * `machine` supplies `transition` and `openingEffects`.
 */
export function useContainerDialog<S, E, F>(
  initial: S,
  run: (effect: F, dispatch: (event: E) => void) => void,
  machine: DialogMachine<S, E, F>,
): [S, (event: E) => void] {
  const [state, setState] = useState(initial);
  const current = useRef(state);
  const runner = useRef(run);
  // A dialog's machine is fixed for its lifetime.
  const steps = useRef(machine);
  const mounted = useRef(true);
  runner.current = run;

  const dispatch: (event: E) => void = useCallback((event) => {
    if (!mounted.current) return;
    const { state: next, effects } = steps.current.transition(current.current, event);
    if (next !== current.current) {
      current.current = next;
      setState(next);
    }
    for (const effect of effects) runner.current(effect, dispatch);
  }, []);
  useEffect(() => {
    mounted.current = true;
    for (const effect of steps.current.openingEffects(current.current))
      runner.current(effect, dispatch);
    return () => {
      mounted.current = false;
    };
  }, [dispatch]);
  return [state, dispatch];
}

/**
 * A modal <dialog> that asks the machine before it closes: Escape and the
 * backdrop dispatch `close`, which a write in flight ignores. If the browser
 * closes the dialog anyway (the native `close` event) while `busy`, it opens
 * again so the write's answer, a failure included, stays visible. When the
 * dialog goes away, focus returns to `returnFocus()`, the control that
 * opened it, as SharingControls' `returnFocus` does.
 */
export function ContainerDialog(props: ContainerDialogProps) {
  return (
    <Suspense fallback={null}>
      <DialogSurface {...props} />
    </Suspense>
  );
}
