import { type MouseEvent, useEffect, useState } from "react";
import { signInHref } from "./browser-session.ts";
import { WaitingScreen } from "./SessionGate.tsx";
import { Button } from "@/components/ui/button";
import { readPageRoute } from "../shared/routes.ts";

export function WelcomeScreen() {
  const routeKind = readPageRoute(location.href).kind;
  // Signing in leaves this page, and it stays on screen until the next one
  // answers. It shows the same wait the pages after it do.
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (!leaving) return;
    // Back can restore this page as it was left.
    const restored = (event: PageTransitionEvent) => event.persisted && setLeaving(false);
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, [leaving]);
  const leave = (event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
      return;
    // After the browser has followed the link, which goes with this screen.
    setTimeout(() => setLeaving(true));
  };
  if (leaving) return <WaitingScreen href={location.href} onReload={() => location.reload()} />;
  return (
    <main className="welcome">
      <h1>
        {["page", "project"].includes(routeKind)
          ? `Sign in to open this ${routeKind === "project" ? "Project" : "Page"}.`
          : "A place to write together."}
      </h1>
      <p>Shared documents that people and agents edit together. Agents connect over MCP.</p>
      {/* Tools that run the script read this view, not the shell's
          <noscript>, so the agent pointers are prose here too. */}
      <p className="welcome-agents">
        Connecting an agent? Read the <a href="/llms.txt">agent guide</a> or{" "}
        <a href="/connect">set up a connection</a>.
      </p>
      <div className="welcome-actions">
        <Button asChild>
          <a href={signInHref(location)} onClick={leave}>
            Sign in
          </a>
        </Button>
        <Button asChild variant="outline">
          <a href="/connect">Connect an agent</a>
        </Button>
      </div>
    </main>
  );
}
