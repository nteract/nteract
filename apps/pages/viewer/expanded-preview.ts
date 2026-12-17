// The imperative viewers supply a place for Page actions. The matching
// Page's access controls decide whether to mount the action there.
import { BehaviorSubject } from "rxjs";

type ExpandedVisual = { source: Element; container: HTMLElement; close: () => void };
export const expandedVisual = new BehaviorSubject<ExpandedVisual | null>(null);

export function offerExpandedVisual(visual: ExpandedVisual) {
  expandedVisual.next(visual);
  return () => {
    if (expandedVisual.value === visual) expandedVisual.next(null);
  };
}
