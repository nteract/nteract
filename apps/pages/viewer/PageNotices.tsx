import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { SchemaNotice, type SchemaNoticeProps } from "./SchemaNotice.tsx";
import type { LocalCatalogRecord } from "./local-catalog.ts";
import type { PageSession } from "./session.ts";

export type PageNoticesProps = {
  session: PageSession;
  recoveryState: NonNullable<PageSession["recoveryCapture"]>["state"] | null | undefined;
  onDownloadDraft: (record?: LocalCatalogRecord) => void;
  onReloadAccess: () => void;
  onSaveRecoveryCopy: () => void;
  onRestoreCurrent: () => void;
  onShowTrash: () => void;
  onSchemaReload: SchemaNoticeProps["reload"];
};

export function PageNotices({
  session,
  recoveryState,
  onDownloadDraft,
  onReloadAccess,
  onSaveRecoveryCopy,
  onRestoreCurrent,
  onShowTrash,
  onSchemaReload,
}: PageNoticesProps) {
  return (
    <>
      {session.authRequired && (
        <Notice
          variant="strip"
          tone="error"
          role="alert"
          actions={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => session.retryConnection({ retryReceipt: true })}
            >
              Retry connection
            </Button>
          }
        >
          <p>
            {session.authProblem}{" "}
            <a href="/api/auth/login" target="_blank" rel="noopener noreferrer">
              Sign in
            </a>
          </p>
        </Notice>
      )}
      {session.accessProblem && (
        <Notice
          variant="strip"
          tone="warning"
          role="status"
          actions={
            <>
              <Button type="button" variant="outline" size="sm" onClick={() => onDownloadDraft()}>
                Download local draft
              </Button>
              {session.accessReloadRequired && (
                <Button type="button" variant="outline" size="sm" onClick={onReloadAccess}>
                  Reload current Page
                </Button>
              )}
            </>
          }
        >
          <p>{session.accessProblem}</p>
        </Notice>
      )}
      {(session.refusalEvidence || session.recoveryCapture?.state.name !== "idle") &&
        session.recoveryCapture && (
          <Notice
            variant="strip"
            tone="warning"
            role="status"
            actions={
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onSaveRecoveryCopy}
                  disabled={["capturing", "persisting"].includes(
                    session.recoveryCapture.state.name,
                  )}
                >
                  {session.recoveryCapture.state.name === "failed"
                    ? "Retry saving recovery copy"
                    : "Save recovery copy"}
                </Button>
                {recoveryState?.name === "archived" && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onDownloadDraft(recoveryState.record)}
                  >
                    Download recovery copy
                  </Button>
                )}
              </>
            }
          >
            {session.refusalEvidence && (
              <p>
                Sync returned {session.refusalEvidence.code}. This does not identify an offending
                change. Your local copy is unchanged.
              </p>
            )}
            <p>
              A recovery copy keeps this tab&apos;s native Page, comments and available drafts in
              this browser. Asset files and unfinished input composition are not included.
            </p>
            {session.recoveryCapture.state.name === "archived" ? (
              <p>
                Recovery copy saved in this browser, not to the host. Later edits are not included.
              </p>
            ) : session.recoveryCapture.state.name === "failed" ? (
              <p>
                Recovery copy was not confirmed saved. Your active copy is unchanged. Retry keeps
                the same captured copy.
              </p>
            ) : null}
          </Notice>
        )}
      {!!session.trash && (
        <Notice
          variant="strip"
          tone="neutral"
          icon={<Trash2 size={14} />}
          role="status"
          className="trash-notice"
          actions={
            <>
              <Button type="button" variant="outline" size="sm" onClick={onShowTrash}>
                Open Trash
              </Button>
              {session.canRestore && (
                <Button type="button" size="sm" onClick={onRestoreCurrent}>
                  Restore
                </Button>
              )}
            </>
          }
        >
          <p>This Page is in Trash. It is read-only and hidden from collaborators.</p>
        </Notice>
      )}
      {/* Edits the host refuses can only wait in this browser's checkpoint;
          the notice's Reload accepts that. */}
      <SchemaNotice gate={session.schemaGate} reload={onSchemaReload} />
    </>
  );
}
