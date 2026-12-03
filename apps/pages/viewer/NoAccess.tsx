import React, { useEffect, useId, useRef } from "react";
import { NO_ACCESS_HEADING, noAccessMessage } from "./no-access.ts";

export type NoAccessProps = {
  kind: "page" | "project";
  accountName: string | null;
  onHome: import("react").MouseEventHandler<HTMLAnchorElement>;
};

/**
 * Shown in place of a Page or Project this account can't read
 * (no-access.ts). Its one action goes to the library. Focus moves to the
 * heading when it mounts, and the message is the heading's description, so a
 * screen reader announces both once; mount one per refusal.
 */
export function NoAccess({ kind, accountName, onHome }: NoAccessProps) {
  const heading: import("react").RefObject<HTMLHeadingElement | null> = useRef(null);
  const message = useId();
  useEffect(() => heading.current?.focus({ preventScroll: true }), []);
  return (
    <main className="welcome no-access" data-kind={kind}>
      <div className="access-notice retired-notice">
        <h1 ref={heading} tabIndex={-1} aria-describedby={message}>
          {NO_ACCESS_HEADING}
        </h1>
        <p id={message}>{noAccessMessage(kind, accountName)}</p>
        <div className="notice-actions">
          <a className="primary" href="/" onClick={onHome}>
            Go to your Pages
          </a>
        </div>
      </div>
    </main>
  );
}
