import { AlertCircle, Check, Copy, RotateCw, WifiOff } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { KERNEL_ERROR_REASON, type RuntimeLifecycle } from "runtimed";
import {
  NotebookNotice,
  NotebookNoticeAction,
  NotebookNoticeDetails,
} from "@/components/notebook/NotebookNotice";
import { ansiToPlainText } from "@/components/outputs/ansi-output";

const RUNTIME_PEER_DISCONNECTED_ERROR_PREFIX = "runtime peer disconnected:";

export function isRuntimePeerDisconnectedErrorDetails(
  errorDetails: string | null | undefined,
): boolean {
  return errorDetails?.startsWith(RUNTIME_PEER_DISCONNECTED_ERROR_PREFIX) ?? false;
}

function runtimePeerDisconnectedReason(errorDetails: string | null | undefined): string | null {
  const details = errorDetails ?? "";
  if (!isRuntimePeerDisconnectedErrorDetails(details)) return null;
  const reason = details.slice(RUNTIME_PEER_DISCONNECTED_ERROR_PREFIX.length).trim();
  return reason.length > 0 ? reason : null;
}

/**
 * Decide whether the generic kernel-launch banner should render.
 *
 * Exported as a pure function so unit tests can exercise the gating
 * without mounting App.tsx (which needs a NotebookHost + WASM). The
 * call site in App.tsx composes this with `dismissedLaunchError` for
 * dismissal state.
 *
 * Rules:
 *
 * - Only show in `Error` state with non-empty `errorDetails`.
 * - Skip typed remediation cases such as missing ipykernel,
 *   dependency-cache mismatches, and missing environment.yml builds:
 *   toolbar renders targeted prompts that already consume the error message.
 * - Skip `runtime === "deno"`: toolbar renders the Deno
 *   "auto-install failed" prompt that already consumes it.
 * - Skip room-host peer-loss reconciliation: the kernel is terminalized for
 *   cleanup, but cloud recovery is a disconnected compute state.
 *
 * Everything else — solver/install errors, stderr tails from generic
 * subprocess crashes, env-build rate limits — falls through to this banner.
 */
export function shouldShowKernelLaunchErrorBanner(params: {
  lifecycle: RuntimeLifecycle;
  errorDetails: string | null;
  errorReason: string | null;
  runtime: string | null;
  suppressHostManagedCondaHandover?: boolean;
}): boolean {
  if (params.lifecycle.lifecycle !== "Error") return false;
  if (!params.errorDetails || params.errorDetails.length === 0) return false;
  if (params.errorReason === KERNEL_ERROR_REASON.MISSING_IPYKERNEL) return false;
  if (params.errorReason === KERNEL_ERROR_REASON.DEPENDENCY_CACHE_MISSING_IPYKERNEL) return false;
  if (params.errorReason === KERNEL_ERROR_REASON.IPYKERNEL_SITE_PACKAGES_MISMATCH) return false;
  if (params.errorReason === KERNEL_ERROR_REASON.CONDA_ENV_YML_MISSING) return false;
  if (
    params.suppressHostManagedCondaHandover &&
    (params.errorReason === KERNEL_ERROR_REASON.HOST_CONDA_SETUP_REQUIRED ||
      params.errorReason === KERNEL_ERROR_REASON.CONDA_HOST_MANAGED)
  ) {
    return false;
  }
  if (isRuntimePeerDisconnectedErrorDetails(params.errorDetails)) return false;
  if (params.runtime === "deno") return false;
  return true;
}

export interface KernelLaunchErrorBannerProps {
  /**
   * Stderr tail or other free-form details from the daemon's failed
   * launch. Usually multi-line. Rendered monospace + preserving
   * newlines so stack traces / subprocess errors stay readable.
   */
  errorDetails: string;
  onRetry: () => void;
  onDismiss: () => void;
}

/**
 * Banner surfaced when the daemon reports `RuntimeLifecycle::Error`
 * with launch details that are not owned by a more targeted remediation
 * prompt. Those targeted cases are skipped by
 * `shouldShowKernelLaunchErrorBanner`; this one covers everything else —
 * env solve failures, subprocess crashes, import errors, rate-limited env
 * builds, etc.
 *
 * App.tsx gates visibility on lifecycle + non-targeted remediation
 * cases and resets the dismiss state when `errorDetails` changes, so
 * a new failure after a retry re-shows the banner.
 */
export function KernelLaunchErrorBanner({
  errorDetails,
  onRetry,
  onDismiss,
}: KernelLaunchErrorBannerProps) {
  const [copied, setCopied] = useState(false);
  const plainErrorDetails = useMemo(() => ansiToPlainText(errorDetails), [errorDetails]);
  const hasDiagnosticDetails = plainErrorDetails.trim().length > 0;

  useEffect(() => {
    setCopied(false);
  }, [errorDetails]);

  const copyDetails = useCallback(async () => {
    await navigator.clipboard.writeText(plainErrorDetails);
    setCopied(true);
  }, [plainErrorDetails]);

  return (
    <NotebookNotice
      tone="error"
      icon={<AlertCircle />}
      title="Kernel failed to start"
      onDismiss={onDismiss}
      details={
        hasDiagnosticDetails ? (
          <NotebookNoticeDetails label="Show error details">{errorDetails}</NotebookNoticeDetails>
        ) : null
      }
      actions={
        <>
          {hasDiagnosticDetails ? (
            <NotebookNoticeAction
              onClick={copyDetails}
              icon={copied ? <Check /> : <Copy />}
              data-testid="copy-kernel-launch-error"
            >
              {copied ? "Copied" : "Copy"}
            </NotebookNoticeAction>
          ) : null}
          <NotebookNoticeAction onClick={onRetry} icon={<RotateCw />}>
            Retry
          </NotebookNoticeAction>
        </>
      }
    >
      {hasDiagnosticDetails ? null : "No diagnostic output was captured."}
    </NotebookNotice>
  );
}

export interface ComputeDisconnectedNoticeProps {
  errorDetails: string | null;
  onRetry: () => void;
  onDismiss?: () => void;
}

export function ComputeDisconnectedNotice({
  errorDetails,
  onRetry,
  onDismiss,
}: ComputeDisconnectedNoticeProps) {
  const reason = runtimePeerDisconnectedReason(errorDetails);

  return (
    <NotebookNotice
      tone="warning"
      icon={<WifiOff />}
      title="Compute disconnected"
      onDismiss={onDismiss}
      actions={
        <NotebookNoticeAction onClick={onRetry} icon={<RotateCw />}>
          Retry
        </NotebookNoticeAction>
      }
    >
      Run any cell to wake compute again
      {reason ? `; last disconnect: ${reason}` : ""}.
    </NotebookNotice>
  );
}
