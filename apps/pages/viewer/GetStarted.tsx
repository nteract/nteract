// What an account with no Pages sees on Home: how Pages is used with an
// agent, and one example Page at a time, drawn large. Library.tsx loads this
// chunk only over an empty listing. Its states are get-started-machine.ts.
import { useEffect, useId, useMemo, useReducer, useRef } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { Database, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { starterContent, starterParts } from "../shared/starter-content.ts";
import {
  readStarterOffers,
  starterTitle,
  starters,
  type StarterId,
} from "../shared/starter-pages.ts";
import {
  agentFlag,
  start,
  tabForKey,
  transition,
  type GetStartedEffect,
  type GetStartedEvent,
  type GetStartedState,
} from "./get-started-machine.ts";
import { TRASH_PATH } from "../shared/routes.ts";
import { follow } from "./IndexViews.tsx";
import "./get-started.css";

type PreviewAgent = import("./starter-preview.ts").PreviewAgent;

/**
 * One starter drawn by the read-only Page renderer. The renderer is part of
 * the editor chunk, which Home is already warming, and takes the editor's
 * stylesheet with it.
 */
function StarterPreview({
  id,
  title,
  markdown,
  agent,
  onDrawn,
  onFailed,
}: {
  id: StarterId;
  /** The title a copy would have. It follows `id` and `markdown`. */
  title: string;
  /** The deployment's own Markdown for this starter, when it set one. */
  markdown?: string;
  agent: PreviewAgent;
  onDrawn: (id: StarterId) => void;
  onFailed: (id: StarterId) => void;
}) {
  const mount = useRef<HTMLDivElement>(null);
  const drawn = useRef<{ paint(agent: PreviewAgent): void } | null>(null);
  const latest = useRef({ agent, onDrawn, onFailed });
  latest.current = { agent, onDrawn, onFailed };

  useEffect(() => {
    const host = mount.current;
    if (!host) return;
    let closed = false;
    let preview: { paint(agent: PreviewAgent): void; close(): void } | undefined;
    Promise.all([import("./page-editor.ts"), import("./wordgard.css")])
      .then(([editor]) => {
        if (closed) return;
        preview = editor.drawStarterPreview(host, {
          title,
          parts: starterParts(id, markdown),
          data: starterContent[id],
          agent: latest.current.agent,
        });
        drawn.current = preview;
        latest.current.onDrawn(id);
      })
      .catch(() => {
        if (!closed) latest.current.onFailed(id);
      });
    return () => {
      closed = true;
      drawn.current = null;
      preview?.close();
    };
  }, [id, markdown]);

  // The flag follows the account without redrawing the Page.
  useEffect(() => {
    drawn.current?.paint(agent);
  }, [agent]);

  return <div ref={mount} className="get-started-preview-page" />;
}

/** The agent mark on the Connect button. Drawn here so the icon module it
 * matches stays in the chunk that already holds it. */
function AgentIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 8V4H8" />
      <rect width="16" height="12" x="4" y="8" rx="2" />
      <path d="M2 14h2M20 14h2M15 13v2M9 13v2" />
    </svg>
  );
}

/** Asks again for what the preview's place shows. The button leaves with the
 * failure, so focus moves to that place. */
function RetryButton({ onRetry }: { onRetry: () => void }) {
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={(event) => {
        event.currentTarget.closest<HTMLElement>(".get-started-preview")?.focus();
        onRetry();
      }}
    >
      Try again
    </Button>
  );
}

type Step = { state: GetStartedState; effects: GetStartedEffect[] };
const step = (current: Step, event: GetStartedEvent): Step => {
  const next = transition(current.state, event);
  // An event that changes nothing keeps the object, so no effect reruns.
  return next.state === current.state && !next.effects.length ? current : next;
};

export default function GetStarted({
  onCopy,
  onBlank,
  fallback,
  disabled,
  account,
  trashed = 0,
  onTrash,
}: {
  /** The library's ordinary empty state, shown when no starter is offered. */
  fallback: ReactNode;
  /** Create a copy of a starter and open it. The app reports a creation
   * that fails; a rejection is reported here. */
  onCopy: (id: StarterId) => Promise<void>;
  /** Start an empty Page. */
  onBlank: () => void;
  /** Another creation is running, so one started here would be refused. */
  disabled?: boolean;
  /** The signed-in account, for the preview's agent caret. */
  account?: { principal?: string; displayName?: string } | null;
  /** How many of the account's Pages are in Trash. */
  trashed?: number;
  /** Go to Trash. */
  onTrash?: () => void;
}) {
  const who = account;
  const [{ state, effects }, send] = useReducer(step, undefined, start);
  const copier = useRef(onCopy);
  copier.current = onCopy;
  const tabs = useRef<HTMLDivElement>(null);
  const base = useId();

  // Run the transition's effects. The preview is not one: it mounts for the
  // selected starter and answers with previewDrawn or previewFailed.
  useEffect(() => {
    const controller = new AbortController();
    for (const effect of effects) {
      if (effect.type === "loadOffers") {
        fetch("/api/starters", { signal: controller.signal })
          .then(async (response) => {
            if (!response.ok) throw new Error("The starters didn't load");
            const starters = readStarterOffers(await response.json());
            if (!controller.signal.aborted) send({ type: "offersLoaded", starters });
          })
          .catch(() => {
            if (!controller.signal.aborted) send({ type: "offersFailed" });
          });
      } else if (effect.type === "createCopy") {
        // The answer is delivered even if this effect list is replaced: the
        // machine ignores it unless a copy is still in flight.
        copier.current(effect.id).then(
          () => send({ type: "copied" }),
          () => send({ type: "copyFailed" }),
        );
      }
    }
    return () => controller.abort();
  }, [effects]);

  const principal = who?.principal ?? null;
  const agent = useMemo(
    () => ({ flag: agentFlag(who?.displayName, principal), principal }),
    [who?.displayName, principal],
  );

  if (state.offers === "loading") return null;
  if (state.offers === "none") return fallback;

  const ids = state.starters.map((starter) => starter.id);
  // Null until the offers are in: the example's place then says so.
  const selected = state.selected;
  const offer = state.starters.find((starter) => starter.id === selected);
  const content = selected && starterContent[selected];
  const title = selected && starterTitle(selected, offer?.markdown !== undefined);
  const tabId = (id: StarterId) => `${base}-tab-${id}`;
  const panelId = `${base}-panel`;
  const copying = state.copy === "copying";
  const waiting =
    state.offers === "retrying" || (state.offers === "ready" && state.preview === "loading");

  function onTabKey(event: KeyboardEvent<HTMLDivElement>) {
    const next = tabForKey(ids, selected, event.key);
    if (!next) return;
    event.preventDefault();
    send({ type: "select", id: next });
    tabs.current?.querySelector<HTMLElement>(`#${CSS.escape(tabId(next))}`)?.focus();
  }

  return (
    <div className="get-started-frame">
      <section className="get-started" aria-labelledby={`${base}-title`}>
        <div className="get-started-intro">
          <h2 id={`${base}-title`}>Get started</h2>
          <p className="get-started-lede">
            Pages are documents you and your agents write together.
          </p>
          <ol className="get-started-steps">
            <li>Connect your agent</li>
            <li>Run it where your work is</li>
            <li>
              Ask it to make a Page
              <span className="get-started-verbs">
                to <b data-verb="visualize">visualize</b>, <b data-verb="explain">explain</b>, or{" "}
                <b data-verb="explore">explore</b> with you.
              </span>
            </li>
          </ol>
          <div className="get-started-actions">
            <Button asChild>
              <a href="/connect">
                <AgentIcon />
                Connect your agent
              </a>
            </Button>
            <Button variant="outline" onClick={onBlank} disabled={disabled || copying}>
              <Plus aria-hidden="true" />
              Blank Page
            </Button>
          </div>
          {trashed > 0 && (
            <p className="get-started-trash">
              <a href={TRASH_PATH} onClick={onTrash && follow(onTrash)}>
                {trashed.toLocaleString("en-US")} in Trash
              </a>
            </p>
          )}
        </div>
        <div className="get-started-examples" data-empty={selected ? undefined : "true"}>
          {selected && (
            <div
              ref={tabs}
              className="get-started-tabs"
              role="tablist"
              aria-label="Example Pages"
              onKeyDown={onTabKey}
            >
              {ids.map((id) => (
                <button
                  type="button"
                  role="tab"
                  key={id}
                  id={tabId(id)}
                  aria-selected={id === selected}
                  aria-controls={panelId}
                  tabIndex={id === selected ? 0 : -1}
                  onClick={() => send({ type: "select", id })}
                >
                  {starters[id].label}
                </button>
              ))}
            </div>
          )}
          <div
            className="get-started-panel"
            role={selected ? "tabpanel" : undefined}
            id={panelId}
            aria-labelledby={selected ? tabId(selected) : undefined}
          >
            {/* The prompt describes the starter's own content, so a deployment
              that wrote its own text shows the Page alone. */}
            {content && offer?.markdown === undefined && (
              <div className="get-started-ask">
                <p>“{content.prompt}”</p>
                <p className="get-started-reads">
                  <Database aria-hidden="true" />
                  Reads {content.reads}
                </p>
              </div>
            )}
            {/* One element for every state, so focus moved here by a retry
              stays through the answer. */}
            <div
              className="get-started-preview"
              role="group"
              aria-label={title ? `Preview of ${title}` : "Example Pages"}
              aria-busy={waiting}
              tabIndex={0}
            >
              {state.offers === "failed" ? (
                <div className="get-started-offers-failed">
                  <p role="alert">The examples didn’t load.</p>
                  <RetryButton onRetry={() => send({ type: "retryOffers" })} />
                </div>
              ) : state.preview === "failed" ? (
                <div className="get-started-preview-failed">
                  <p>
                    <strong>{title}</strong>
                  </p>
                  <p>The preview didn’t load. A copy still opens the whole Page.</p>
                  <RetryButton onRetry={() => send({ type: "retryPreview" })} />
                </div>
              ) : (
                <>
                  {waiting && (
                    <div className="get-started-preview-loading" aria-hidden="true">
                      <i className="nb-skeleton animate-skeleton-shimmer rounded-md" />
                      <i className="nb-skeleton animate-skeleton-shimmer rounded-md" />
                      <i className="nb-skeleton animate-skeleton-shimmer rounded-md" />
                      <i className="nb-skeleton animate-skeleton-shimmer rounded-md" />
                    </div>
                  )}
                  {selected && title && (
                    <StarterPreview
                      key={selected}
                      id={selected}
                      title={title}
                      markdown={offer?.markdown}
                      agent={agent}
                      onDrawn={(id) => send({ type: "previewDrawn", id })}
                      onFailed={(id) => send({ type: "previewFailed", id })}
                    />
                  )}
                </>
              )}
            </div>
          </div>
          {selected && (
            <div className="get-started-copy">
              {state.copy === "failed" && <p role="alert">That copy didn’t open. Try again.</p>}
              {/* A label change on the focused button is often not read out. */}
              <span role="status" className="sr-only">
                {copying ? "Opening a copy…" : ""}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={disabled && !copying}
                aria-busy={copying}
                aria-disabled={copying}
                onClick={() => send({ type: "copy" })}
              >
                {copying ? "Opening a copy…" : "Open a copy of this Page"}
              </Button>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
