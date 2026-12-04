import React, { useEffect, useState, useSyncExternalStore } from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { observeResponses, request } from "./request.ts";
import { BuildMonitor, reloadGate } from "./build-freshness.ts";
import { EDITOR_UNAVAILABLE } from "./editor-loader.ts";
import "./build-update.css";

type ReloadOutcome = import("./reload-gate-machine.ts").ReloadBlockedOutcome;
export type BuildUpdateState = {
  state: import("./build-freshness.ts").BuildState;
  blocking: boolean;
  warning: boolean;
  editorUnavailable: boolean;
  reloading: boolean;
  outcome: ReloadOutcome | null;
  downloaded: Set<string>;
  acknowledged: boolean;
  setDownloaded: import("react").Dispatch<import("react").SetStateAction<Set<string>>>;
  setAcknowledged: import("react").Dispatch<import("react").SetStateAction<boolean>>;
  reload: (options?: { acceptCheckpoints?: boolean; discard?: string[] }) => Promise<void>;
  discardAndReload: () => void;
};
export type BuildUpdateProps = {
  controller: BuildUpdateState;
  principal?: string | null;
  onOpenPage: (pageId: string) => void;
};
export type BuildUpdateActionProps = {
  controller: BuildUpdateState;
  compact?: boolean;
};

// One monitor per tab. It outlives Page sessions: a deploy can land while the
// library is showing, and a raised protocol floor applies to every Page.
export const buildMonitor = new BuildMonitor({
  fetchAdvertisement: () => request("/health", { cache: "no-store" }, { timeoutMs: 10_000 }),
});
observeResponses(buildMonitor.observeHeaders);

function downloadMarkdown({
  pageId,
  title,
  markdown,
}: {
  pageId: string;
  title: string;
  markdown?: string;
}) {
  const url = URL.createObjectURL(new Blob([markdown ?? ""], { type: "text/markdown" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${title.replace(/[^\w .-]+/g, "").trim() || pageId}.md`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// "Pages" is also what people call their documents, so the banner names the
// app as the app.
export const BUILD_UPDATE_MESSAGES = Object.freeze({
  available: "App updated. Reload to use the latest version.",
  required: "App updated. This tab can't edit until you reload.",
});

export function useBuildUpdate({
  session,
  editorUnavailable = false,
}: {
  session?: { pauseEdits?: (reason: string) => void } | null;
  editorUnavailable?: boolean;
}): BuildUpdateState {
  const { state } = useSyncExternalStore(buildMonitor.subscribe, buildMonitor.getSnapshot);
  const [reloading, setReloading] = useState(false);

  const [outcome, setOutcome]: [
    ReloadOutcome | null,
    import("react").Dispatch<import("react").SetStateAction<ReloadOutcome | null>>,
  ] = useState(null as ReloadOutcome | null);

  const [downloaded, setDownloaded]: [
    Set<string>,
    import("react").Dispatch<import("react").SetStateAction<Set<string>>>,
  ] = useState(() => new Set());
  const [acknowledged, setAcknowledged] = useState(false);
  const required = state === "required";
  // A newer build usually explains a missing editor chunk; this tab can't edit
  // until it reloads either way.
  const blocking = required || (editorUnavailable && state !== "current");
  useEffect(() => {
    buildMonitor.start();
  }, []);
  useEffect(() => {
    // This viewer's protocol is retired: keep what it already accepted saving,
    // but take no new edits, on this Page or any Page opened after it.
    if (required) session?.pauseEdits?.("protocol");
  }, [required, session]);
  // Opening another Page changes what Reload covers; ask again on the next click.
  useEffect(() => setOutcome(null), [session]);

  async function reload(options?: { acceptCheckpoints?: boolean; discard?: string[] }) {
    setReloading(true);
    setOutcome(null);
    const result = await reloadGate.reload(options);
    if (!result.ok) {
      setOutcome("cancelled" in result ? null : result);
      setDownloaded(new Set());
      setAcknowledged(false);
      setReloading(false);
    }
  }
  function discardAndReload() {
    void reload({ discard: (outcome?.pages ?? []).map((page) => page.key) });
  }
  const warning = blocking || editorUnavailable;
  return {
    state,
    blocking,
    warning,
    editorUnavailable,
    reloading,
    outcome,
    downloaded,
    acknowledged,
    setDownloaded,
    setAcknowledged,
    reload,
    discardAndReload,
  };
}

/**
 * Compact header control for optional build updates. Keeps routine deploys out
 * of the vertical layout; escalates to the full-bleed strip if reload blocks on
 * unsaved/checkpointed edits or the protocol floor rises.
 */
export function BuildUpdateAction({ controller, compact = false }: BuildUpdateActionProps) {
  const { state, blocking, editorUnavailable, outcome, reloading, reload } = controller;
  if (state !== "update" || blocking || editorUnavailable || outcome) return null;
  const label = reloading ? "Saving edits…" : "Reload to update";
  return (
    <button
      type="button"
      className={
        compact ? "build-update-action build-update-action--compact" : "build-update-action"
      }
      title={BUILD_UPDATE_MESSAGES.available}
      aria-label={compact ? `${label} — ${BUILD_UPDATE_MESSAGES.available}` : undefined}
      disabled={reloading}
      onClick={() => void reload()}
    >
      <span className="build-update-dot" aria-hidden="true" />
      <RefreshCw size={14} aria-hidden="true" />
      {!compact && <span className="build-update-action-label">{label}</span>}
    </button>
  );
}

/**
 * Full-bleed chrome strip for blocking build updates, unavailable editor
 * chunks, and unsaved/checkpointed reload recovery.
 */
export function BuildUpdate({ controller, principal, onOpenPage }: BuildUpdateProps) {
  const {
    state,
    blocking,
    warning,
    editorUnavailable,
    reloading,
    outcome,
    downloaded,
    acknowledged,
    setDownloaded,
    setAcknowledged,
    reload,
    discardAndReload,
  } = controller;
  if (
    (state === "current" && !editorUnavailable) ||
    (!blocking && !editorUnavailable && !outcome)
  ) {
    return null;
  }
  const pages = outcome?.pages ?? [];
  const canDiscard =
    acknowledged || (pages.length > 0 && pages.every((page) => downloaded.has(page.key)));
  const message = blocking
    ? BUILD_UPDATE_MESSAGES.required
    : editorUnavailable
      ? EDITOR_UNAVAILABLE
      : BUILD_UPDATE_MESSAGES.available;
  return (
    <Notice
      variant="strip"
      tone={warning ? "warning" : "info"}
      role={warning ? "alert" : "status"}
      className={warning ? "build-update build-update--required" : "build-update"}
      bodyClassName="build-update-body"
      actions={
        !outcome?.reason ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void reload()}
            disabled={reloading}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {reloading ? "Saving edits…" : "Reload"}
          </Button>
        ) : undefined
      }
    >
      <p className="build-update-message">{message}</p>
      {outcome?.message && (
        <p
          className={
            outcome.reason === "checkpointed" ? "build-update-note" : "build-update-problem"
          }
        >
          {outcome.message}
        </p>
      )}
      {outcome?.reason === "checkpointed" && (
        <div className="build-update-actions">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={reloading}
            onClick={() => void reload({ acceptCheckpoints: true })}
          >
            Reload anyway
          </Button>
          {pages
            .filter((page) => page.account === principal)
            .map((page) => (
              <Button
                type="button"
                variant="outline"
                size="sm"
                key={page.key}
                disabled={reloading}
                onClick={() => onOpenPage(page.pageId)}
              >
                Open {page.title}
              </Button>
            ))}
        </div>
      )}
      {outcome?.reason === "unsaved" && (
        <div className="build-update-actions">
          {pages.map((page) => (
            <Button
              type="button"
              variant="outline"
              size="sm"
              key={page.key}
              onClick={() => {
                downloadMarkdown(page);
                setDownloaded((previous) => new Set(previous).add(page.key));
              }}
            >
              Download edits and comments (Markdown)
              {pages.length > 1 ? ` (${page.title})` : ""}
            </Button>
          ))}
          <label>
            <input
              type="checkbox"
              checked={acknowledged}
              onChange={(event) => setAcknowledged(event.target.checked)}
            />{" "}
            I don't need these edits
          </label>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={reloading || !canDiscard}
            onClick={discardAndReload}
          >
            Discard unsaved edits and reload
          </Button>
        </div>
      )}
    </Notice>
  );
}
