import { Button } from "@/components/ui/button";
import { readPageRoute } from "../shared/routes.ts";

export function WelcomeScreen() {
  const routeKind = readPageRoute(location.href).kind;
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
          <a
            href={`/api/auth/login?return_to=${encodeURIComponent(location.pathname + location.search + location.hash.replaceAll("\\", "%5C"))}`}
          >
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
