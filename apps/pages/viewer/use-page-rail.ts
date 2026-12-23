// Runs the rail's machine (rail-machine.ts) for the open document: feeds it
// where the document is, whether a side panel is docked and the window's
// room, and runs its effects.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { fromEvent, merge } from "rxjs";
import { MOBILE_EDITOR_QUERY } from "./mobile-query.ts";
import {
  RAIL_BESIDE_QUERY,
  RAIL_QUERY,
  initialRail,
  railRoom,
  railTransition,
  readRailOpen,
  writeRailOpen,
  type RailContext,
  type RailEvent,
  type RailState,
} from "./rail-machine.ts";

export function usePageRail({
  context,
  documentKey,
  docked,
  onClosePanel,
}: {
  context: RailContext;
  documentKey: string | null;
  docked: boolean;
  onClosePanel: () => void;
}): { state: RailState; dispatch: (event: RailEvent) => void } {
  const [state, setState] = useState(() => initialRail({ open: readRailOpen(), docked }));
  // The machine's state as of the last event, so events sent in one turn
  // each start from the one before.
  const current = useRef(state);
  const closePanel = useRef(onClosePanel);
  closePanel.current = onClosePanel;
  const dispatch = useCallback((event: RailEvent) => {
    const result = railTransition(current.current, event);
    if (result.state !== current.current) {
      current.current = result.state;
      setState(result.state);
    }
    for (const effect of result.effects) {
      if (effect.type === "persist") writeRailOpen(effect.open);
      else closePanel.current();
    }
  }, []);
  // Before paint, so a document never shows a frame at the last one's level.
  useLayoutEffect(() => {
    dispatch({ type: "located", context, key: documentKey });
  }, [dispatch, context, documentKey]);
  useLayoutEffect(() => {
    dispatch({ type: "docked", docked });
  }, [dispatch, docked]);
  useLayoutEffect(() => {
    const phone = matchMedia(MOBILE_EDITOR_QUERY);
    const fits = matchMedia(RAIL_QUERY);
    const beside = matchMedia(RAIL_BESIDE_QUERY);
    const measure = () =>
      dispatch({
        type: "room",
        room: railRoom({ phone: phone.matches, fits: fits.matches, beside: beside.matches }),
      });
    measure();
    const subscription = merge(
      fromEvent(phone, "change"),
      fromEvent(fits, "change"),
      fromEvent(beside, "change"),
    ).subscribe(measure);
    return () => subscription.unsubscribe();
  }, [dispatch]);
  return { state, dispatch };
}

/** Tells the shell while the rail lists a Page's Project, so the shell
 * keeps that Project's Pages listed for it. */
export function useRailTreeWanted(
  wanted: boolean,
  report: ((wanted: boolean) => void) | undefined,
) {
  const send = useRef(report);
  send.current = report;
  useEffect(() => {
    if (!wanted) return;
    send.current?.(true);
    return () => send.current?.(false);
  }, [wanted]);
}
