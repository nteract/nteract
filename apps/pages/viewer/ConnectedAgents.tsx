import { exceptionMessage } from "./error-message.ts";
// Connected agents: the account's agent connections, Disconnect for each,
// and Sign out everywhere. The machine (connected-agents-machine.ts) decides
// every step; this file runs its effects and renders.
import { Button } from "@/components/ui/button";
import { ContainerDialog, useContainerDialog } from "./ContainerDialog.tsx";
import * as machine from "./connected-agents-machine.ts";
import { request } from "./request.ts";

export type ConnectedAgentsProps = {
  onClose: () => void;
  onSignedOut: () => void;
  onUnavailable?: () => void;
  returnFocus?: () => HTMLElement | null | undefined;
};

/**
 * What a connection may do, from its OAuth scope.
 */
export function agentAccess(scope: string = ""): string {
  const scopes = new Set(scope.split(" "));
  const base = scopes.has("pages:write") ? "Read and edit" : "Read only";
  return scopes.has("pages:share") ? `${base}, share` : base;
}

function connectedOn(createdAt: unknown): string {
  const at =
    typeof createdAt === "string" || typeof createdAt === "number" ? new Date(createdAt) : null;
  return at && !Number.isNaN(at.getTime())
    ? `Connected ${at.toLocaleDateString(undefined, { dateStyle: "medium" })}`
    : "Connected earlier";
}

/**
 * Whether a failed request means the host doesn't serve the route: a 404,
 * as JSON from the Worker or as a proxy's page from ingress.
 */
export const routeMissing = (error: unknown): boolean => {
  if (!error || typeof error !== "object") return false;
  const rec = error as Record<string, unknown>;
  return rec.status === 404 || rec.httpStatus === 404;
};

export function ConnectedAgents({
  onClose,
  onSignedOut,
  onUnavailable,
  returnFocus,
}: ConnectedAgentsProps) {
  const [state, dispatch] = useContainerDialog(
    machine.initialAgents(),
    (effect, send) => {
      if (effect.type === "load")
        request("/api/auth/grants").then(
          (body) =>
            send({
              type: "loaded",
              agents: (
                body as { agents?: import("./connected-agents-machine.ts").ConnectedAgentGrant[] }
              ).agents,
            }),
          (error) =>
            send({
              type: "loadFailed",
              message: exceptionMessage(error),
              unavailable: routeMissing(error),
            }),
        );
      else if (effect.type === "revoke")
        request(`/api/auth/grants/${encodeURIComponent(effect.id)}/revoke`, {
          method: "POST",
        }).then(
          () => send({ type: "revoked", id: effect.id }),
          (error) =>
            send({
              type: "revokeFailed",
              id: effect.id,
              message: exceptionMessage(error),
            }),
        );
      else if (effect.type === "signOut")
        request("/api/auth/logout-all", { method: "POST" }).then(
          () => send({ type: "signedOut" }),
          (error) =>
            send({
              type: "signOutFailed",
              message: exceptionMessage(error),
            }),
        );
      else if (effect.type === "finish") onSignedOut();
      else if (effect.type === "unavailable") onUnavailable?.();
      else if (effect.type === "dismiss") onClose();
    },
    machine,
  );
  const busy = machine.agentsBusy(state);
  const { list } = state;
  return (
    <ContainerDialog
      title="Connected agents"
      className="connected-agents-dialog"
      dispatch={dispatch}
      busy={busy}
      returnFocus={returnFocus}
    >
      <div className="container-form">
        <p className="muted container-note">
          These agents can act for you with the permissions you approved through Pages sign-in.
        </p>
        {list.status === "loading" && <p role="status">Loading…</p>}
        {list.status === "unavailable" && (
          <p className="muted">Connected agents aren't available on this server yet.</p>
        )}
        {list.status === "failed" && (
          <div className="connected-agents-failed">
            <p className="error picker-error" role="alert">
              {list.message}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => dispatch({ type: "retry" })}
            >
              Try again
            </Button>
          </div>
        )}
        {list.status === "ready" && list.agents.length === 0 && (
          <p className="muted">No agents are connected.</p>
        )}
        {list.status === "ready" &&
          list.agents.some((agent) => agent.reconnect_recommended === true) && (
            <p className="muted container-note">
              Existing connections keep working until their grants expire. When you're ready,{" "}
              <a href="/connect">reconnect through the new sign-in</a>.
            </p>
          )}
        {list.status === "ready" && list.agents.length > 0 && (
          <ul className="connected-agents" aria-label="Connected agents">
            {list.agents.map((agent) => {
              const name = typeof agent.name === "string" ? agent.name : "";
              const scope = typeof agent.scope === "string" ? agent.scope : "";
              return (
                <li key={agent.id}>
                  <div>
                    <strong>{name}</strong>
                    <span className="muted">
                      {connectedOn(agent.created_at)} · {agentAccess(scope)}
                    </span>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy || state.name !== "browsing"}
                    aria-label={`Disconnect ${name}`}
                    onClick={() => dispatch({ type: "revoke", id: agent.id })}
                  >
                    {state.revoking === agent.id ? "Disconnecting…" : "Disconnect"}
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
        {state.error && (
          <p className="error picker-error" role="alert">
            {state.error}
          </p>
        )}
        {list.status !== "unavailable" && (
          <div className="connected-agents-everywhere">
            {state.name === "browsing" ? (
              <>
                <p className="muted container-note">
                  Sign out of Pages in every browser and disconnect every agent connected through
                  Pages sign-in.
                </p>
                <div className="container-actions">
                  <Button
                    type="button"
                    variant="ghost"
                    className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                    disabled={busy}
                    onClick={() => dispatch({ type: "confirm" })}
                  >
                    Sign out everywhere
                  </Button>
                </div>
              </>
            ) : (
              <>
                <p role="status">
                  Sign out of every browser, this one included, and disconnect every agent connected
                  through Pages sign-in?
                </p>
                <div className="container-actions">
                  <Button
                    type="button"
                    variant="outline"
                    disabled={state.name !== "confirming"}
                    onClick={() => dispatch({ type: "cancel" })}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    variant="destructive"
                    disabled={state.name !== "confirming"}
                    onClick={() => dispatch({ type: "signOut" })}
                  >
                    {state.name === "confirming" ? "Sign out everywhere" : "Signing out…"}
                  </Button>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </ContainerDialog>
  );
}
