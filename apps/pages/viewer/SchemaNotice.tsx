import React, { useState } from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";

export type SchemaReloadResult = { ok?: boolean; cancelled?: boolean; message?: string };
export type SchemaNoticeProps = {
  gate?: { editable?: boolean } | null;
  reload: () => Promise<SchemaReloadResult | null | undefined>;
};

export const SCHEMA_UNSUPPORTED =
  "This Page uses features this version doesn't support. Reload to update.";

/**
 * Shown while the session's schema gate holds the Page read-only.
 * `reload` asks the tab's reload gate, which saves held Pages first and
 * resolves { ok: false, message } when it can't.
 */
export function SchemaNotice({ gate, reload }: SchemaNoticeProps) {
  const [reloading, setReloading] = useState(false),
    [problem, setProblem] = useState("");
  if (gate?.editable !== false) return null;
  async function onReload() {
    setReloading(true);
    setProblem("");
    const result = await reload();
    if (!result?.ok) {
      setProblem(result?.cancelled ? "" : (result?.message ?? ""));
      setReloading(false);
    }
  }
  return (
    <Notice
      variant="strip"
      tone="warning"
      role="alert"
      className="schema-notice"
      actions={
        <Button type="button" size="sm" onClick={onReload} disabled={reloading}>
          <RefreshCw size={14} aria-hidden="true" />
          {reloading ? "Saving edits…" : "Reload"}
        </Button>
      }
    >
      <p>{SCHEMA_UNSUPPORTED}</p>
      {problem && <p className="build-update-problem">{problem}</p>}
    </Notice>
  );
}
