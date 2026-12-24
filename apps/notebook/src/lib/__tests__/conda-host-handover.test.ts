import { describe, expect, it } from "vite-plus/test";
import { KERNEL_ERROR_REASON, type ProjectContext } from "runtimed";
import { buildCondaSetupHandoverRequest, resolveCondaHandoverReason } from "../conda-host-handover";

describe("resolveCondaHandoverReason", () => {
  it("maps host-managed conda error reasons", () => {
    expect(
      resolveCondaHandoverReason({
        hostManaged: true,
        lifecycle: { lifecycle: "Error" },
        errorReason: KERNEL_ERROR_REASON.CONDA_ENV_YML_MISSING,
        envSource: "conda:env_yml",
      }),
    ).toBe("CondaEnvYmlMissing");

    expect(
      resolveCondaHandoverReason({
        hostManaged: true,
        lifecycle: { lifecycle: "Error" },
        errorReason: KERNEL_ERROR_REASON.HOST_CONDA_SETUP_REQUIRED,
        envSource: "conda:prewarmed",
      }),
    ).toBe("HostCondaSetupRequired");

    expect(
      resolveCondaHandoverReason({
        hostManaged: true,
        lifecycle: { lifecycle: "Error" },
        errorReason: KERNEL_ERROR_REASON.CONDA_HOST_MANAGED,
        envSource: "conda:inline",
      }),
    ).toBe("CondaHostManaged");

    expect(
      resolveCondaHandoverReason({
        hostManaged: true,
        lifecycle: { lifecycle: "Error" },
        errorReason: KERNEL_ERROR_REASON.MISSING_IPYKERNEL,
        envSource: "conda:env_yml",
      }),
    ).toBe("MissingIpykernel");
  });

  it("leaves a borrowed environment's missing ipykernel to the user", () => {
    expect(
      resolveCondaHandoverReason({
        hostManaged: true,
        lifecycle: { lifecycle: "Error" },
        errorReason: KERNEL_ERROR_REASON.MISSING_IPYKERNEL,
        envSource: "conda:existing:local",
      }),
    ).toBeNull();
  });

  it("ignores non-conda missing ipykernel errors (e.g. pixi) and standalone mode", () => {
    expect(
      resolveCondaHandoverReason({
        hostManaged: true,
        lifecycle: { lifecycle: "Error" },
        errorReason: KERNEL_ERROR_REASON.MISSING_IPYKERNEL,
        envSource: "pixi:toml",
      }),
    ).toBeNull();

    expect(
      resolveCondaHandoverReason({
        hostManaged: false,
        lifecycle: { lifecycle: "Error" },
        errorReason: KERNEL_ERROR_REASON.CONDA_ENV_YML_MISSING,
        envSource: "conda:env_yml",
      }),
    ).toBeNull();
  });
});

describe("buildCondaSetupHandoverRequest", () => {
  const projectContext: ProjectContext = {
    state: "Detected",
    project_file: {
      kind: "EnvironmentYml",
      absolute_path: "/repo/environment.yml",
      relative_to_notebook: "environment.yml",
    },
    parsed: {
      dependencies: ["pandas"],
      dev_dependencies: [],
      requires_python: null,
      prerelease: null,
      extras: {
        kind: "EnvironmentYml",
        channels: ["defaults"],
        pip: [],
        name: "demo",
        prefix: null,
      },
    },
    observed_at: "2026-12-23T00:00:00Z",
  } as ProjectContext;

  it("sends the detected environment.yml only when the launch failed on it", () => {
    for (const [reason, env_source] of [
      ["HostCondaSetupRequired", "conda:prewarmed"],
      ["CondaHostManaged", "conda:inline"],
    ] as const) {
      expect(
        buildCondaSetupHandoverRequest({
          reason,
          projectContext,
          errorPayload: { working_directory: "/repo", env_source },
        }),
      ).toEqual({ reason, workingDirectory: "/repo" });
    }

    expect(
      buildCondaSetupHandoverRequest({ reason: "CondaEnvYmlMissing", projectContext }),
    ).toMatchObject({ ymlPath: "/repo/environment.yml", envName: "demo" });
  });

  it("prefers error_payload fields and falls back to projectContext/notebookPath", () => {
    expect(
      buildCondaSetupHandoverRequest({
        reason: "CondaEnvYmlMissing",
        errorPayload: {
          working_directory: "/repo",
          yml_path: "/repo/environment.yml",
          env_name: "demo",
          channels: ["conda-forge"],
          dependencies: ["pandas"],
          python: "3.11",
        },
      }),
    ).toEqual({
      reason: "CondaEnvYmlMissing",
      workingDirectory: "/repo",
      ymlPath: "/repo/environment.yml",
      envName: "demo",
      channels: ["conda-forge"],
      dependencies: ["pandas"],
      python: "3.11",
    });

    expect(
      buildCondaSetupHandoverRequest({
        reason: "HostCondaSetupRequired",
        notebookPath: "/workspace/notebooks/explore.ipynb",
      }),
    ).toEqual({
      reason: "HostCondaSetupRequired",
      workingDirectory: "/workspace/notebooks",
    });
  });
});
