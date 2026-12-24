import { useLayoutEffect, useRef } from "react";
import { ChevronDown, Unplug } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  BRAND_MARK_DARK_HREF,
  BRAND_MARK_DARK_SVG,
  BRAND_MARK_HREF,
} from "../shared/brand-mark.ts";
import { readDeploymentBrand } from "./brand.ts";

/** One object for every render: React writes the HTML again for a new one, which
 * would start the cursors over. */
const CURSORS = { __html: BRAND_MARK_DARK_SVG };

/** The mark over a wait. `still` draws it without the moving cursors. */
function WaitingMark({ still = false }: { still?: boolean }) {
  const brand = readDeploymentBrand();
  // Only the bundled SVG is inline. Deployment marks always stay images.
  return !still && brand.mark === BRAND_MARK_HREF && brand.markDark === BRAND_MARK_DARK_HREF ? (
    <span className="session-cursors" dangerouslySetInnerHTML={CURSORS} />
  ) : (
    <>
      <img
        className="brand-mark session-gate-mark"
        src={brand.mark}
        alt=""
        width={56}
        height={56}
      />
      <img
        className="brand-mark brand-mark-dark session-gate-mark"
        src={brand.markDark}
        alt=""
        width={56}
        height={56}
      />
    </>
  );
}

/** When the waiting screen in index.html began to move, read before React
 * replaces it. Null once the app started without one on screen. */
const shellStart =
  globalThis.document
    ?.querySelector?.("main.session-gate")
    ?.getAnimations?.({ subtree: true })
    .find((animation) => animation.startTime !== null)?.startTime ?? null;

/**
 * One wait, from a click on Sign in until there is something to draw. The page
 * served before the app starts (index.html) holds the same markup, and Kilo's
 * hand-off page copies it, so each replaces the last without a change on
 * screen. Change them together.
 *
 * `onReload` adds the way out that a long wait shows. `continues` keeps
 * index.html's motion, and the time that way out has left, from restarting.
 */
export function WaitingScreen({
  href,
  onReload,
  continues = false,
}: {
  href?: string;
  onReload?: () => void;
  continues?: boolean;
}) {
  const screen = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (!continues || shellStart === null) return;
    for (const animation of screen.current?.getAnimations?.({ subtree: true }) ?? [])
      animation.startTime = shellStart;
  }, [continues]);
  return (
    <main ref={screen} className="welcome session-gate" data-state="pending">
      <div className="session-gate-emblem" aria-hidden="true">
        <WaitingMark />
      </div>
      <p className="session-gate-status" role="status">
        Opening…
      </p>
      {onReload && (
        <p className="session-gate-fallback">
          Taking a while?{" "}
          <a
            href={href}
            onClick={(event) => {
              event.preventDefault();
              onReload();
            }}
          >
            Reload this page
          </a>
          .
        </p>
      )}
    </main>
  );
}

/** A Page or Project on its way with nothing of it to draw yet. */
export const OpeningScreen = () => <WaitingScreen continues />;

export type SessionGateProps = {
  errorMessage: string | null;
  href: string;
  onReload: () => void;
};

/**
 * Shown while the initial session check is pending or has failed
 * (`account === undefined`). Animates the built-in cursors while checking and
 * tilts it slightly with a static disconnect badge on failure, with diagnostic
 * error detail tucked into a native disclosure.
 */
export function SessionGate({ errorMessage, href, onReload }: SessionGateProps) {
  if (errorMessage === null) return <WaitingScreen continues href={href} onReload={onReload} />;
  const detail = errorMessage.trim();

  return (
    <main className="welcome session-gate" data-state="failed">
      <div className="session-gate-emblem" aria-hidden="true">
        <WaitingMark still />
        <span className="session-gate-badge">
          <Unplug size={14} aria-hidden="true" />
        </span>
      </div>
      <div className="session-gate-copy" role="alert">
        <h1>Couldn't check your session</h1>
        <p>We haven’t confirmed who’s signed in yet. Give it another go.</p>
      </div>
      <div className="welcome-actions session-gate-actions">
        <Button type="button" onClick={onReload}>
          Reload this page
        </Button>
      </div>
      {detail && (
        <details className="session-gate-details">
          <summary>
            <ChevronDown size={14} aria-hidden="true" />
            What happened?
          </summary>
          <p>{detail}</p>
        </details>
      )}
    </main>
  );
}
