import React from "react";
import { ChevronDown, Unplug } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  BRAND_MARK_DARK_HREF,
  BRAND_MARK_DARK_SVG,
  BRAND_MARK_HREF,
} from "../shared/brand-mark.ts";
import { readDeploymentBrand } from "./brand.ts";

/** The mark over a wait. `still` draws it without the moving cursors. */
function WaitingMark({ still = false }: { still?: boolean }) {
  const brand = readDeploymentBrand();
  // Only the bundled SVG is inline. Deployment marks always stay images.
  return !still && brand.mark === BRAND_MARK_HREF && brand.markDark === BRAND_MARK_DARK_HREF ? (
    <span className="session-cursors" dangerouslySetInnerHTML={{ __html: BRAND_MARK_DARK_SVG }} />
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

/** A Page or Project on its way with nothing of it to draw yet, laid out like
 * the session check so the two waits read as one. */
export function OpeningScreen() {
  return (
    <main className="welcome session-gate" data-state="pending">
      <div className="session-gate-emblem" aria-hidden="true">
        <WaitingMark />
      </div>
      <p className="session-gate-status" role="status">
        Opening…
      </p>
    </main>
  );
}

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
  const failed = errorMessage !== null;
  const detail = errorMessage?.trim() ?? "";

  return (
    <main className="welcome session-gate" data-state={failed ? "failed" : "pending"}>
      <div className="session-gate-emblem" aria-hidden="true">
        <WaitingMark still={failed} />
        {failed && (
          <span className="session-gate-badge">
            <Unplug size={14} aria-hidden="true" />
          </span>
        )}
      </div>
      {failed ? (
        <>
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
        </>
      ) : (
        <>
          <p className="session-gate-status" role="status">
            Checking your session…
          </p>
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
        </>
      )}
    </main>
  );
}
