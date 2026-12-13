import { useState } from "react";
import { ArrowUpRight, LogOut, Plug, Unplug, UserRound } from "lucide-react";
import { accountLinks, type AccountLink } from "../shared/account-links.ts";
import { AppearanceControls } from "./AppearanceControls.tsx";
import { LazyDialogBoundary } from "./LazyDialogBoundary.tsx";
import { ProfilePicture } from "./ProfilePicture.tsx";
import { lazyDialog } from "./ShellDialogs.tsx";
import { useDismissibleDisclosure } from "./use-dismissible-disclosure.ts";

export type Owner = {
  principal: string;
  displayName?: string;
  email?: string;
  [key: string]: unknown;
};

export type MenuAccount = Owner & {
  organizations?: string[];
  picture?: string;
  links?: AccountLink[];
};

const LazyConnectedAgents = lazyDialog((module) => module.ConnectedAgents);

/** The account's name as its menu shows it, or null when it has none to
 * show and the menu reads "Your account". */
export function displayAccountName(menuAccount: MenuAccount | null): string | null {
  return menuAccount?.displayName &&
    menuAccount.displayName !== menuAccount.principal &&
    !/@|%40/i.test(menuAccount.displayName)
    ? menuAccount.displayName
    : null;
}

export type AccountMenuProps = {
  account: MenuAccount | null;
  signedIn: boolean;
  controls: boolean;
  onSignOut: () => void;
  onSignedOut: () => void;
};

export function AccountMenu({
  account,
  signedIn,
  controls,
  onSignOut,
  onSignedOut,
}: AccountMenuProps) {
  const accountDisclosure = useDismissibleDisclosure();
  function closeMenu() {
    if (accountDisclosure.current) accountDisclosure.current.open = false;
  }
  // The Connected agents dialog, opened from the account menu.
  const [agentsOpen, setAgentsOpen] = useState(false);
  // The host advertised account controls but its list route answered 404,
  // as an older ingress does: the menu stops offering them.
  const [agentsMissing, setAgentsMissing] = useState(false);

  const shownAccountName = displayAccountName(account);
  const accountName = shownAccountName ?? "Your account";
  const organizationNames = account?.organizations?.join(", ");

  return (
    <>
      {account && (
        <details className="account-actions" ref={accountDisclosure}>
          <summary className="icon-button" aria-label="Account" title="Account">
            <ProfilePicture
              imageUrl={account.picture}
              className="account-avatar"
              fallback={<UserRound size={19} aria-hidden="true" />}
            />
          </summary>
          <div className="menu-popover">
            <p className="account-name" title={organizationNames ? undefined : account.email}>
              {accountName}
              {organizationNames && (
                <span className="account-organizations" title={organizationNames}>
                  {organizationNames}
                </span>
              )}
            </p>
            {accountLinks(account.links).map(({ label, href }) => (
              <a
                key={href}
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                onClick={closeMenu}
              >
                <ArrowUpRight size={16} aria-hidden="true" /> {label}
                <span className="sr-only"> (opens in a new tab)</span>
              </a>
            ))}
            <AppearanceControls />
            <a href="/connect" target="_blank" rel="noopener noreferrer" onClick={closeMenu}>
              <Plug size={16} aria-hidden="true" /> Connect an agent
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
            {controls && !agentsMissing && (
              <button
                onClick={() => {
                  closeMenu();
                  setAgentsOpen(true);
                }}
              >
                <Unplug size={16} aria-hidden="true" /> Connected agents
              </button>
            )}
            <button onClick={onSignOut}>
              <LogOut size={16} aria-hidden="true" /> Sign out
            </button>
          </div>
        </details>
      )}
      {signedIn && agentsOpen && (
        <LazyDialogBoundary label="Connected agents" onClose={() => setAgentsOpen(false)}>
          <LazyConnectedAgents
            returnFocus={() => accountDisclosure.current?.querySelector<HTMLElement>("summary")}
            onClose={() => setAgentsOpen(false)}
            onSignedOut={onSignedOut}
            onUnavailable={() => setAgentsMissing(true)}
          />
        </LazyDialogBoundary>
      )}
    </>
  );
}
