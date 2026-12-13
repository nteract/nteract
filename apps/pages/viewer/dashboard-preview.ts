// A single short-lived, passive read while the pointer rests on an owned
// Page. The regular discovery still starts on click. Its result supersedes
// this read and is the only response the editor can adopt.
import {
  EMPTY,
  startWith,
  endWith,
  shareReplay,
  ignoreElements,
  Observable,
  catchError,
  distinctUntilChanged,
  fromEvent,
  scan,
  merge,
  of,
  switchMap,
  takeUntil,
  timer,
  type SchedulerLike,
} from "rxjs";
import { captureAllowed } from "./card-raster.ts";
import { figurePreview } from "./figure-preview.ts";
import { isPagePreview, type BootPreviewData } from "./boot-preview.ts";
import { previewAnswer } from "./early-session.ts";
import type { ViewSnapshots } from "../shared/view-snapshot.ts";

const LIFE = 2000;
type Target = { id: string; delay: number };
type Candidate = { id: string; preview: Observable<BootPreviewData> };

// null cancels a candidate. Ignore events within a link and synthetic
// pointer exits on touch release (which precede the click).
function target(current: Target | null, event: Event): Target | null {
  if (document.visibilityState !== "visible" || !(event.target instanceof Element)) return null;
  const link = event.target.closest<HTMLElement>("[data-warm-page]");
  const id = link?.dataset.warmPage;
  const pointer = event as PointerEvent;
  switch (event.type) {
    case "pointerover":
      if (pointer.pointerType !== "mouse") return current;
      return id ? { id, delay: 80 } : null;
    case "pointerout":
      if (
        pointer.pointerType !== "mouse" ||
        (pointer.relatedTarget instanceof Node && link?.contains(pointer.relatedTarget))
      )
        return current;
      return null;
    case "pointerdown":
      if (pointer.pointerType !== "touch") return current;
      return id && pointer.isPrimary ? { id, delay: 0 } : null;
    case "focusin":
      if (!event.target.matches(":focus-visible")) return current;
      return id ? { id, delay: 80 } : null;
    case "focusout":
      // On click the old input or link loses focus after pointerdown.
      // Only leaving the candidate itself (e.g. Tab) retires its read.
      return id === current?.id ? null : current;
    default:
      return null;
  }
}

function prepare(id: string, principal: string) {
  return new Observable<BootPreviewData>((subscriber) => {
    const controller = new AbortController();
    let image: HTMLImageElement | undefined;
    void fetch(`/api/pages/${encodeURIComponent(id)}/open-preview`, {
      method: "POST",
      signal: controller.signal,
      priority: "low",
    })
      .then(async (response) => {
        if (!response.ok || response.status === 204 || subscriber.closed)
          return subscriber.complete();
        const body = await response.json();
        const answer = previewAnswer(body);
        if (
          subscriber.closed ||
          body.page_id !== id ||
          !answer.ok ||
          answer.principal !== principal ||
          !isPagePreview(answer.preview)
        )
          return subscriber.complete();
        const preview = answer.preview;
        subscriber.next(preview);
        const pictures = preview.view_snapshots as ViewSnapshots | undefined;
        const view = pictures && Object.keys(pictures)[0];
        const picture = view && figurePreview(id, pictures, view);
        if (picture) {
          image = new Image();
          image.fetchPriority = "low";
          image.src = picture.src;
        }
      })
      .catch(() => subscriber.complete());
    return () => {
      controller.abort();
      image?.removeAttribute("src");
    };
  });
}

// A target is idle, dwelling, or reading. Leaving cancels the dwell
// or releases the read. On click the boot preview subscribes to that
// same read before the dashboard unmounts, even if it hasn't answered.
export function preparedPreviews(
  targets: Observable<Target | null>,
  read: (id: string) => Observable<BootPreviewData>,
  scheduler?: SchedulerLike,
): Observable<Candidate | null> {
  return targets.pipe(
    distinctUntilChanged((a, b) => a?.id === b?.id),
    switchMap((next) => {
      if (!next) return of(null);
      // Browsers may hold timers while deciding whether a touch is a scroll.
      const dwell = next.delay ? timer(next.delay, scheduler) : of(0);
      return dwell.pipe(
        switchMap(() => {
          const preview = read(next.id).pipe(
            catchError(() => EMPTY),
            shareReplay({ bufferSize: 1, refCount: true }),
            // Bound each subscription. A click just before expiry gets
            // its own window for discovery to replace the image.
            takeUntil(timer(LIFE, scheduler)),
          );
          return preview.pipe(ignoreElements(), startWith({ id: next.id, preview }), endWith(null));
        }),
        startWith(null),
      );
    }),
  );
}

export function watchDashboard(principal: string, eligible: (id: string) => boolean) {
  if (!captureAllowed()) return;
  let prepared: Candidate | null = null;
  const targets = merge(
    ...[
      "pointerover",
      "pointerout",
      "focusin",
      "focusout",
      "pointerdown",
      "pointercancel",
      "visibilitychange",
    ].map((name) => fromEvent(document, name)),
    fromEvent(window, "pagehide"),
  ).pipe(scan(target, null));
  const subscription = preparedPreviews(targets, (id) =>
    eligible(id) ? prepare(id, principal) : EMPTY,
  ).subscribe((value) => {
    prepared = value;
  });
  return {
    take(id: string, account: string) {
      const answer = prepared;
      prepared = null;
      return answer?.id === id && principal === account ? answer.preview : undefined;
    },
    stop() {
      subscription.unsubscribe();
      prepared = null;
    },
  };
}
