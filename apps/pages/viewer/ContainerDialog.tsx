// The modal shell and machine binding shared by the New Project, Move to… and
// Connected agents dialogs. The machine (container-dialog-machine.ts, or the
// one a dialog passes) decides every step; this file only runs its effects
// and renders.
import { Component, lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";

const DialogSurface = lazy(() => import("./DialogSurface.tsx"));

export type DialogMachine<S, E, F> = {
  transition: (state: S, event: E) => { state: S; effects: F[] };
  openingEffects: (state: S) => F[];
};

export type ContainerDialogProps = {
  title: string;
  className?: string;
  role?: "dialog" | "alertdialog";
  description?: import("react").ReactNode;
  dispatch: (event: { type: "close" }) => void;
  busy?: boolean;
  returnFocus?: () => HTMLElement | null | undefined;
  children?: import("react").ReactNode;
};

class DialogChunkBoundary extends Component<
  { title: string; onClose: () => void; children?: import("react").ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <Notice
        tone="warning"
        role="alert"
        className="my-3"
        actions={
          <>
            <Button type="button" variant="outline" size="sm" onClick={this.props.onClose}>
              Dismiss
            </Button>
            <Button type="button" size="sm" onClick={() => location.reload()}>
              Reload
            </Button>
          </>
        }
      >
        <p>
          Couldn&apos;t load the {this.props.title} dialog. Reload the page to pick up the latest
          version.
        </p>
      </Notice>
    );
  }
}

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
 * Lazy-loaded modal shell backed by `@/components/ui/dialog` (`DialogSurface`).
 * Escape, outside clicks, and the close button dispatch `close` unless `busy`,
 * in which case Radix dismissal events are prevented so an in-flight write's
 * outcome stays visible. A chunk load failure stays scoped to this dialog
 * instead of tearing down the viewer. On unmount or close, focus returns to
 * `returnFocus()`.
 */
export function ContainerDialog(props: ContainerDialogProps) {
  return (
    <DialogChunkBoundary
      title={props.title}
      onClose={() => {
        if (!props.busy) props.dispatch({ type: "close" });
      }}
    >
      <Suspense fallback={null}>
        <DialogSurface {...props} />
      </Suspense>
    </DialogChunkBoundary>
  );
}
