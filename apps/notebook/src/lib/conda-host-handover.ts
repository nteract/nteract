import type {
  CondaEnvironmentSetupReason,
  CondaEnvironmentSetupRequest,
} from "@nteract/notebook-host";
import {
  KERNEL_ERROR_REASON,
  type KernelErrorPayload,
  type ProjectContext,
  type RuntimeLifecycle,
} from "runtimed";

function dirnameOfPath(filePath: string | null | undefined): string | undefined {
  if (!filePath) return undefined;
  const trimmed = filePath.replace(/[\\/]+$/, "");
  const slashIdx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (slashIdx <= 0) return undefined;
  return trimmed.slice(0, slashIdx);
}

export function resolveCondaHandoverReason(params: {
  hostManaged: boolean;
  lifecycle: RuntimeLifecycle;
  errorReason: string | null;
  envSource: string | null;
  errorPayload?: KernelErrorPayload | null;
}): CondaEnvironmentSetupReason | null {
  if (!params.hostManaged || params.lifecycle.lifecycle !== "Error") {
    return null;
  }

  switch (params.errorReason) {
    case KERNEL_ERROR_REASON.CONDA_ENV_YML_MISSING:
      return "CondaEnvYmlMissing";
    case KERNEL_ERROR_REASON.HOST_CONDA_SETUP_REQUIRED:
      return "HostCondaSetupRequired";
    case KERNEL_ERROR_REASON.CONDA_HOST_MANAGED:
      return "CondaHostManaged";
    case KERNEL_ERROR_REASON.MISSING_IPYKERNEL:
    case KERNEL_ERROR_REASON.DEPENDENCY_CACHE_MISSING_IPYKERNEL:
    case KERNEL_ERROR_REASON.IPYKERNEL_SITE_PACKAGES_MISMATCH: {
      const source = params.errorPayload?.env_source ?? params.envSource ?? "";
      // A borrowed environment belongs to the user, so the host can't repair it.
      if (source.startsWith("conda:existing")) return null;
      const isConda =
        source.startsWith("conda") ||
        Boolean(params.errorPayload?.yml_path) ||
        Boolean(params.errorPayload?.prefix);
      return isConda ? "MissingIpykernel" : null;
    }
    default:
      return null;
  }
}

export function buildCondaSetupHandoverRequest(params: {
  reason: CondaEnvironmentSetupReason;
  errorPayload?: KernelErrorPayload | null;
  projectContext?: ProjectContext | null;
  notebookPath?: string | null;
}): CondaEnvironmentSetupRequest {
  const { reason, errorPayload, projectContext, notebookPath } = params;
  // The project context names environment.yml even when the launch used another
  // source, for example after the user declined the project's environment.
  const failedOnYml =
    reason === "CondaEnvYmlMissing" || errorPayload?.env_source === "conda:env_yml";
  const detectedYml =
    failedOnYml &&
    projectContext?.state === "Detected" &&
    projectContext.project_file.kind === "EnvironmentYml"
      ? projectContext
      : null;

  const ymlPath = errorPayload?.yml_path ?? detectedYml?.project_file.absolute_path;
  const workingDirectory =
    errorPayload?.working_directory ?? dirnameOfPath(ymlPath) ?? dirnameOfPath(notebookPath);

  const ymlExtras =
    detectedYml?.parsed.extras.kind === "EnvironmentYml" ? detectedYml.parsed.extras : null;
  const envName = errorPayload?.env_name ?? ymlExtras?.name ?? undefined;
  const prefix = errorPayload?.prefix ?? ymlExtras?.prefix ?? undefined;
  const channels =
    errorPayload?.channels ?? (ymlExtras?.channels?.length ? ymlExtras.channels : undefined);
  const dependencies =
    errorPayload?.dependencies ??
    (detectedYml?.parsed.dependencies.length ? detectedYml.parsed.dependencies : undefined);
  const python = errorPayload?.python;

  return {
    reason,
    ...(workingDirectory ? { workingDirectory } : {}),
    ...(ymlPath ? { ymlPath } : {}),
    ...(envName ? { envName } : {}),
    ...(prefix ? { prefix } : {}),
    ...(channels ? { channels } : {}),
    ...(dependencies ? { dependencies } : {}),
    ...(python ? { python } : {}),
  };
}
