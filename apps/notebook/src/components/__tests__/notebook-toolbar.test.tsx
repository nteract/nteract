/**
 * Tests for NotebookToolbar logic:
 * - Kernel status cascade (which status text gets priority)
 * - Environment manager badge derivation (uv/conda/pixi from envSource)
 * - Start button visibility (hidden when kernel running)
 * - Interrupt button visibility (shown when kernel running, styled when busy)
 * - Kernel start selection logic (python3 preference, daemon mode)
 * - Deno install prompt (only on error with deno runtime)
 */

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vite-plus/test";
import { KERNEL_ERROR_REASON, type EnvProgressState } from "runtimed";
import {
  KERNEL_STATUS,
  type KernelStatus,
  RUNTIME_STATUS,
  type RuntimeLifecycle,
  type RuntimeStatusKey,
} from "../../lib/kernel-status";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { LocalEnvironmentSelector } from "@/components/environment";
import { NotebookConnectionIdentity } from "@/components/notebook";
import { desktopNotebookShellCapabilities } from "../../lib/desktop-shell-capabilities";
import { NotebookToolbar } from "../NotebookToolbar";

function makeEnvProgress(overrides: Partial<EnvProgressState>): EnvProgressState {
  return {
    isActive: false,
    phase: null,
    envType: null,
    error: null,
    statusText: "",
    elapsedMs: null,
    progress: null,
    bytesPerSecond: null,
    currentPackage: null,
    ...overrides,
  };
}

/** Default status key for each compressed bucket, used by tests. */
const STATUS_KEY_FOR: Record<KernelStatus, RuntimeStatusKey> = {
  [KERNEL_STATUS.NOT_STARTED]: RUNTIME_STATUS.NOT_STARTED,
  [KERNEL_STATUS.STARTING]: RUNTIME_STATUS.LAUNCHING,
  [KERNEL_STATUS.IDLE]: RUNTIME_STATUS.RUNNING_IDLE,
  [KERNEL_STATUS.BUSY]: RUNTIME_STATUS.RUNNING_BUSY,
  [KERNEL_STATUS.ERROR]: RUNTIME_STATUS.ERROR,
  [KERNEL_STATUS.SHUTDOWN]: RUNTIME_STATUS.SHUTDOWN,
  [KERNEL_STATUS.AWAITING_TRUST]: RUNTIME_STATUS.AWAITING_TRUST,
  [KERNEL_STATUS.AWAITING_PROJECT_TRUST]: RUNTIME_STATUS.AWAITING_PROJECT_TRUST,
  [KERNEL_STATUS.AWAITING_ENV_BUILD]: RUNTIME_STATUS.AWAITING_ENV_BUILD,
};

function propsForStatus(status: KernelStatus) {
  return {
    kernelStatus: status,
    statusKey: STATUS_KEY_FOR[status],
  };
}

const baseProps = {
  kernelStatus: KERNEL_STATUS.IDLE as KernelStatus,
  statusKey: RUNTIME_STATUS.RUNNING_IDLE as RuntimeStatusKey,
  lifecycle: { lifecycle: "Running", activity: "Idle" } as RuntimeLifecycle,
  errorReason: null as string | null,
  envSource: null as string | null,
  envProgress: null as EnvProgressState | null,
  onStartKernel: vi.fn(),
  onInterruptKernel: vi.fn(),
  onRestartKernel: vi.fn(),
  onRunAllCells: vi.fn(),
  onRestartAndRunAll: vi.fn(),
  onAddCell: vi.fn(),
  onTogglePackages: vi.fn(),
  capabilities: {
    canEditStructure: true,
    canExecute: true,
    canViewPackages: true,
    canManageSharing: false,
    canRequestEdit: false,
    auth: {
      canSignIn: false,
      canUseAuthenticatedIdentity: false,
      needsAttention: false,
    },
  },
};

describe("NotebookToolbar", () => {
  it("retains the environment indicator and execution controls", () => {
    render(<NotebookToolbar {...baseProps} runtime="python" envSource="conda:env_yml" />);

    const indicator = screen.getByTestId("runtime-environment-indicator");
    expect(indicator).toHaveTextContent("Python");
    expect(indicator).toHaveAttribute("data-env-manager", "conda");
    expect(indicator.tagName).toBe("BUTTON");
    expect(indicator).toHaveAttribute("aria-expanded", "false");
    expect(indicator).toHaveAccessibleName(
      "Python runtime · conda environment - open packages panel",
    );
    expect(screen.getByTestId("kernel-status")).toBeInTheDocument();
    expect(screen.getByTestId("restart-kernel-button")).toBeEnabled();
    expect(screen.getByTestId("run-all-button")).toBeEnabled();
  });

  it("leaves branding to the fixed rail instead of the notebook command row", () => {
    render(<NotebookToolbar {...baseProps} {...propsForStatus(KERNEL_STATUS.IDLE)} />);

    expect(screen.queryByRole("img", { name: "nteract" })).not.toBeInTheDocument();
    const appSource = readFileSync(resolve(process.cwd(), "apps/notebook/src/App.tsx"), "utf8");
    expect(appSource).toMatch(
      /<NotebookDocumentRail\b[\s\S]*?leadingSlot=\{<NotebookBrandMark \/>\}/,
    );
  });

  describe("start button visibility", () => {
    it("hides start button when kernel is idle", () => {
      render(<NotebookToolbar {...baseProps} {...propsForStatus(KERNEL_STATUS.IDLE)} />);
      expect(screen.queryByTestId("start-kernel-button")).not.toBeInTheDocument();
    });

    it("hides start button when kernel is busy", () => {
      render(<NotebookToolbar {...baseProps} {...propsForStatus(KERNEL_STATUS.BUSY)} />);
      expect(screen.queryByTestId("start-kernel-button")).not.toBeInTheDocument();
    });

    it("hides start button when kernel is starting", () => {
      render(<NotebookToolbar {...baseProps} {...propsForStatus(KERNEL_STATUS.STARTING)} />);
      expect(screen.queryByTestId("start-kernel-button")).not.toBeInTheDocument();
    });

    it("shows start button when kernel is not started", () => {
      render(<NotebookToolbar {...baseProps} {...propsForStatus(KERNEL_STATUS.NOT_STARTED)} />);
      expect(screen.getByTestId("start-kernel-button")).toBeInTheDocument();
      expect(screen.getByText("Start kernel")).toBeInTheDocument();
      expect(screen.queryByText("Start Kernel")).not.toBeInTheDocument();
    });

    it("shows start button when kernel is shut down", () => {
      render(<NotebookToolbar {...baseProps} {...propsForStatus(KERNEL_STATUS.SHUTDOWN)} />);
      expect(screen.getByTestId("start-kernel-button")).toBeInTheDocument();
    });

    it("shows start button when kernel has errored", () => {
      render(<NotebookToolbar {...baseProps} {...propsForStatus(KERNEL_STATUS.ERROR)} />);
      expect(screen.getByTestId("start-kernel-button")).toBeInTheDocument();
    });
  });

  describe("interrupt button visibility", () => {
    it("shows interrupt button when kernel is running", () => {
      render(<NotebookToolbar {...baseProps} {...propsForStatus(KERNEL_STATUS.IDLE)} />);
      expect(screen.getByTestId("interrupt-kernel-button")).toBeInTheDocument();
    });

    it("hides interrupt button when kernel is not running", () => {
      render(<NotebookToolbar {...baseProps} {...propsForStatus(KERNEL_STATUS.NOT_STARTED)} />);
      expect(screen.queryByTestId("interrupt-kernel-button")).not.toBeInTheDocument();
    });
  });

  describe("kernel start selection", () => {
    it("calls onStartKernel with empty string in daemon mode (no listKernelspecs)", async () => {
      const onStartKernel = vi.fn();
      render(
        <NotebookToolbar
          {...baseProps}
          {...propsForStatus(KERNEL_STATUS.NOT_STARTED)}
          onStartKernel={onStartKernel}
        />,
      );
      await userEvent.click(screen.getByTestId("start-kernel-button"));
      expect(onStartKernel).toHaveBeenCalledWith("");
    });

    it("prefers python3 from kernelspecs list", async () => {
      const onStartKernel = vi.fn();
      const listKernelspecs = vi.fn().mockResolvedValue([
        { name: "ir", display_name: "R", language: "r" },
        { name: "python3", display_name: "Python 3", language: "python" },
      ]);
      render(
        <NotebookToolbar
          {...baseProps}
          {...propsForStatus(KERNEL_STATUS.NOT_STARTED)}
          onStartKernel={onStartKernel}
          listKernelspecs={listKernelspecs}
        />,
      );
      // Wait for kernelspecs to load
      await vi.waitFor(() => {
        expect(listKernelspecs).toHaveBeenCalled();
      });
      await userEvent.click(screen.getByTestId("start-kernel-button"));
      expect(onStartKernel).toHaveBeenCalledWith("python3");
    });

    it("falls back to first available kernelspec when no python", async () => {
      const onStartKernel = vi.fn();
      const listKernelspecs = vi.fn().mockResolvedValue([
        { name: "ir", display_name: "R", language: "r" },
        { name: "julia", display_name: "Julia", language: "julia" },
      ]);
      render(
        <NotebookToolbar
          {...baseProps}
          {...propsForStatus(KERNEL_STATUS.NOT_STARTED)}
          onStartKernel={onStartKernel}
          listKernelspecs={listKernelspecs}
        />,
      );
      await vi.waitFor(() => {
        expect(listKernelspecs).toHaveBeenCalled();
      });
      await userEvent.click(screen.getByTestId("start-kernel-button"));
      expect(onStartKernel).toHaveBeenCalledWith("ir");
    });
  });

  describe("installed Jupyter kernel", () => {
    const a = { name: "qa-a", display_name: "QA A", language: "python" };
    const b = { name: "ir", display_name: "R 4.4", language: "R" };

    it("keeps the running name while another kernel is staged, then switches with the daemon", async () => {
      const user = userEvent.setup();
      const select = vi.fn();
      const apply = vi.fn();
      function view(running: typeof a, next: typeof a, revision: number) {
        return (
          <>
            <NotebookToolbar
              {...baseProps}
              runtime="python"
              envSource="kernelspec"
              environmentName={running.display_name}
              packagesPanelOpen
            />
            <LocalEnvironmentSelector
              available
              condaAvailable={false}
              blocked={false}
              selection={{
                revision,
                selected: null,
                applied: null,
                applying: false,
                selected_kernelspec: next,
                applied_kernelspec: running,
              }}
              running={{
                id: `kernelspec:${running.name}`,
                name: running.display_name,
                language: running.language,
                pythonVersion: null,
              }}
              kernelspecCatalog={{
                status: "ready",
                inventory: { kernelspecs: [a, b], truncated: false, warnings: [] },
              }}
              inventory={null}
              loadingSelection={false}
              loadingInventory={false}
              mutating={false}
              error={null}
              onLoadInventory={vi.fn()}
              onSelect={select}
              onApply={apply}
              onRetrySelection={vi.fn()}
            />
          </>
        );
      }
      const { rerender } = render(view(a, a, 1));
      const chip = screen.getByTestId("runtime-environment-indicator");
      expect(chip).toHaveAccessibleName("Jupyter kernel · QA A - close packages panel");
      await user.click(screen.getByRole("button", { name: "Change" }));
      await user.click(
        within(screen.getByRole("list", { name: "Installed Jupyter kernels" })).getByRole(
          "button",
          { name: /R 4.4/ },
        ),
      );
      expect(select).toHaveBeenCalledWith({ kind: "kernelspec", name: "ir" });
      rerender(view(a, b, 2));
      expect(screen.getByText(/Next: R 4.4/)).toBeVisible();
      await user.click(screen.getByRole("button", { name: "Apply and restart" }));
      expect(apply).toHaveBeenCalledWith(2);
      expect(chip).toHaveAccessibleName("Jupyter kernel · QA A - close packages panel");
      rerender(view(b, b, 3));
      expect(within(chip).getByText("R 4.4")).toBeVisible();
      expect(chip).toHaveAccessibleName("Jupyter kernel · R 4.4 - close packages panel");
      expect(chip).not.toHaveAttribute("data-env-manager");
    });

    it.each(["Launching", "Error", "Shutdown"] as const)(
      "does not name a previous kernel during %s",
      (phase) => {
        render(
          <NotebookToolbar
            {...baseProps}
            lifecycle={{ lifecycle: phase }}
            runtime="python"
            envSource="kernelspec"
            environmentName="Stale kernel"
          />,
        );
        expect(screen.getByTestId("runtime-environment-indicator")).toHaveAccessibleName(
          "Jupyter kernel - open packages panel",
        );
      },
    );

    it("handles a running installed kernel without metadata or a display name", () => {
      render(<NotebookToolbar {...baseProps} runtime={null} envSource="kernelspec" />);
      const chip = screen.getByTestId("runtime-environment-indicator");
      expect(chip).toHaveAccessibleName("Jupyter kernel - open packages panel");
      expect(chip).not.toHaveAttribute("data-env-manager");
    });
  });

  describe("environment manager badge", () => {
    it("shows uv badge for python runtime with non-conda envSource", () => {
      render(
        <NotebookToolbar
          {...baseProps}
          runtime="python"
          envSource="uv:/some/path"
          {...propsForStatus(KERNEL_STATUS.IDLE)}
        />,
      );
      const indicator = screen.getByTestId("runtime-environment-indicator");
      expect(indicator.dataset.envManager).toBe("uv");
    });

    it("shows conda badge for conda envSource", () => {
      render(
        <NotebookToolbar
          {...baseProps}
          runtime="python"
          envSource="conda:/some/env"
          {...propsForStatus(KERNEL_STATUS.IDLE)}
        />,
      );
      const indicator = screen.getByTestId("runtime-environment-indicator");
      expect(indicator.dataset.envManager).toBe("conda");
    });

    it("shows pixi badge for pixi:toml envSource", () => {
      render(
        <NotebookToolbar
          {...baseProps}
          runtime="python"
          envSource="pixi:toml"
          {...propsForStatus(KERNEL_STATUS.IDLE)}
        />,
      );
      const indicator = screen.getByTestId("runtime-environment-indicator");
      expect(indicator.dataset.envManager).toBe("pixi");
    });

    it("uses envTypeHint when kernel is not idle/busy (e.g. during startup)", () => {
      render(
        <NotebookToolbar
          {...baseProps}
          runtime="python"
          envSource={null}
          envTypeHint="conda"
          {...propsForStatus(KERNEL_STATUS.STARTING)}
        />,
      );
      const indicator = screen.getByTestId("runtime-environment-indicator");
      expect(indicator.dataset.envManager).toBe("conda");
    });

    it("shows no env badge for deno runtime", () => {
      render(
        <NotebookToolbar
          {...baseProps}
          runtime="deno"
          envSource="deno:/something"
          {...propsForStatus(KERNEL_STATUS.IDLE)}
        />,
      );
      const indicator = screen.getByTestId("runtime-environment-indicator");
      expect(indicator.dataset.envManager).toBeUndefined();
    });

    it("hides runtime badge when runtime is null", () => {
      render(<NotebookToolbar {...baseProps} runtime={null} />);
      expect(screen.queryByTestId("runtime-environment-indicator")).not.toBeInTheDocument();
    });
  });

  describe("kernel status display", () => {
    it("shows kernel status text", () => {
      render(<NotebookToolbar {...baseProps} {...propsForStatus(KERNEL_STATUS.IDLE)} />);
      const status = screen.getByTestId("kernel-status");
      expect(status.dataset.kernelStatus).toBe("idle");
      expect(screen.getByText("idle")).toBeInTheDocument();
      expect(screen.queryByText("Idle")).not.toBeInTheDocument();
      expect(screen.getByText("Run all")).toBeInTheDocument();
      expect(screen.queryByText("Run All")).not.toBeInTheDocument();
    });

    it("shows env progress status text when active", () => {
      render(
        <NotebookToolbar
          {...baseProps}
          {...propsForStatus(KERNEL_STATUS.STARTING)}
          envProgress={makeEnvProgress({
            isActive: true,
            statusText: "Installing packages...",
          })}
        />,
      );
      expect(screen.getByText("Installing packages...")).toBeInTheDocument();
    });

    it("shows env error status when env has error", () => {
      render(
        <NotebookToolbar
          {...baseProps}
          {...propsForStatus(KERNEL_STATUS.STARTING)}
          envProgress={makeEnvProgress({
            isActive: false,
            statusText: "Environment error",
            error: "pip install failed",
          })}
        />,
      );
      expect(screen.getByText("Environment error")).toBeInTheDocument();
    });
  });

  describe("deno install prompt", () => {
    it("shows deno install prompt when runtime=deno, status=error, and error message exists", () => {
      render(
        <NotebookToolbar
          {...baseProps}
          runtime="deno"
          {...propsForStatus(KERNEL_STATUS.ERROR)}
          kernelErrorMessage="Deno not found"
        />,
      );
      expect(screen.getByText(/Deno not available/)).toBeInTheDocument();
    });

    it("does not show deno prompt when runtime is python", () => {
      render(
        <NotebookToolbar
          {...baseProps}
          runtime="python"
          {...propsForStatus(KERNEL_STATUS.ERROR)}
          kernelErrorMessage="some error"
        />,
      );
      expect(screen.queryByText(/Deno not available/)).not.toBeInTheDocument();
    });

    it("does not show deno prompt when kernel is not in error", () => {
      render(
        <NotebookToolbar
          {...baseProps}
          runtime="deno"
          {...propsForStatus(KERNEL_STATUS.IDLE)}
          kernelErrorMessage="stale error"
        />,
      );
      expect(screen.queryByText(/Deno not available/)).not.toBeInTheDocument();
    });

    it("does not show deno prompt when no error message", () => {
      render(
        <NotebookToolbar
          {...baseProps}
          runtime="deno"
          {...propsForStatus(KERNEL_STATUS.ERROR)}
          kernelErrorMessage={null}
        />,
      );
      expect(screen.queryByText(/Deno not available/)).not.toBeInTheDocument();
    });
  });

  describe("pixi ipykernel prompt", () => {
    const errorLifecycle: RuntimeLifecycle = { lifecycle: "Error" };
    const idleLifecycle: RuntimeLifecycle = {
      lifecycle: "Running",
      activity: "Idle",
    };

    it("shows pixi prompt when runtime=python, lifecycle=Error, envSource=pixi:, errorReason=missing_ipykernel", () => {
      render(
        <NotebookToolbar
          {...baseProps}
          runtime="python"
          {...propsForStatus(KERNEL_STATUS.ERROR)}
          lifecycle={errorLifecycle}
          errorReason={KERNEL_ERROR_REASON.MISSING_IPYKERNEL}
          envSource="pixi:toml"
        />,
      );
      expect(screen.getByText(/ipykernel not found in pixi.toml/)).toBeInTheDocument();
    });

    it("does not show pixi prompt for generic pixi error (no missing_ipykernel reason)", () => {
      render(
        <NotebookToolbar
          {...baseProps}
          runtime="python"
          {...propsForStatus(KERNEL_STATUS.ERROR)}
          lifecycle={errorLifecycle}
          envSource="pixi:toml"
        />,
      );
      expect(screen.queryByText(/ipykernel not found in pixi.toml/)).not.toBeInTheDocument();
    });

    it("does not show pixi prompt when runtime is deno", () => {
      render(
        <NotebookToolbar
          {...baseProps}
          runtime="deno"
          {...propsForStatus(KERNEL_STATUS.ERROR)}
          lifecycle={errorLifecycle}
          errorReason={KERNEL_ERROR_REASON.MISSING_IPYKERNEL}
          envSource="pixi:toml"
        />,
      );
      expect(screen.queryByText(/ipykernel not found in pixi.toml/)).not.toBeInTheDocument();
    });

    it("does not show pixi prompt when kernel is not in error", () => {
      render(
        <NotebookToolbar
          {...baseProps}
          runtime="python"
          {...propsForStatus(KERNEL_STATUS.IDLE)}
          lifecycle={idleLifecycle}
          errorReason={KERNEL_ERROR_REASON.MISSING_IPYKERNEL}
          envSource="pixi:toml"
        />,
      );
      expect(screen.queryByText(/ipykernel not found in pixi.toml/)).not.toBeInTheDocument();
    });

    it("does not show pixi prompt when envSource is prewarmed uv", () => {
      render(
        <NotebookToolbar
          {...baseProps}
          runtime="python"
          {...propsForStatus(KERNEL_STATUS.ERROR)}
          lifecycle={errorLifecycle}
          errorReason={KERNEL_ERROR_REASON.MISSING_IPYKERNEL}
          envSource="uv:prewarmed"
        />,
      );
      // Prewarmed envs should never reach MissingIpykernel — defensive: render nothing.
      expect(screen.queryByText(/ipykernel not found/)).not.toBeInTheDocument();
      expect(screen.queryByText(/Dependency cache is missing ipykernel/)).not.toBeInTheDocument();
    });
  });

  describe("uv/conda ipykernel prompt", () => {
    const errorLifecycle: RuntimeLifecycle = { lifecycle: "Error" };

    // Inline / PEP 723 / inline conda all share the same "just restart"
    // remediation — the env is a shared content-addressed cache and
    // the daemon no longer deletes it from the launch path (that would
    // race with concurrent installs + corrupt caches of other notebooks
    // with the same dep hash). Users bump the dep hash to rebuild.
    for (const envSource of ["uv:inline", "uv:pep723", "conda:inline"] as const) {
      it(`shows "edit a dep" prompt for envSource=${envSource}`, () => {
        render(
          <NotebookToolbar
            {...baseProps}
            runtime="python"
            kernelStatus={KERNEL_STATUS.ERROR}
            lifecycle={errorLifecycle}
            errorReason={KERNEL_ERROR_REASON.DEPENDENCY_CACHE_MISSING_IPYKERNEL}
            envSource={envSource}
          />,
        );
        expect(screen.getByText(/Dependency cache is missing ipykernel/)).toBeInTheDocument();
        expect(screen.getByText(/Edit any notebook dependency/)).toBeInTheDocument();
        // Restart alone no longer self-heals — banner must not promise it.
        expect(screen.queryByText(/Click Restart to rebuild/)).not.toBeInTheDocument();
      });
    }

    it("does not render any prompt for uv:pyproject (self-heals via uv run --with ipykernel)", () => {
      render(
        <NotebookToolbar
          {...baseProps}
          runtime="python"
          kernelStatus={KERNEL_STATUS.ERROR}
          lifecycle={errorLifecycle}
          errorReason={KERNEL_ERROR_REASON.MISSING_IPYKERNEL}
          envSource="uv:pyproject"
        />,
      );
      expect(screen.queryByText(/ipykernel missing from/)).not.toBeInTheDocument();
      expect(screen.queryByText(/ipykernel not found/)).not.toBeInTheDocument();
    });

    it("does not render any prompt for conda:env_yml (daemon injects ipykernel into deps)", () => {
      render(
        <NotebookToolbar
          {...baseProps}
          runtime="python"
          kernelStatus={KERNEL_STATUS.ERROR}
          lifecycle={errorLifecycle}
          errorReason={KERNEL_ERROR_REASON.MISSING_IPYKERNEL}
          envSource="conda:env_yml"
        />,
      );
      expect(screen.queryByText(/ipykernel missing from/)).not.toBeInTheDocument();
      expect(screen.queryByText(/ipykernel not found/)).not.toBeInTheDocument();
    });

    it("shows conda context and daemon diagnostics for stale inline caches", () => {
      render(
        <NotebookToolbar
          {...baseProps}
          runtime="python"
          kernelStatus={KERNEL_STATUS.ERROR}
          lifecycle={errorLifecycle}
          errorReason={KERNEL_ERROR_REASON.DEPENDENCY_CACHE_MISSING_IPYKERNEL}
          envSource="conda:inline"
          condaPython="3.11"
          condaChannels={["conda-forge"]}
          projectContext={{
            state: "Detected",
            project_file: {
              absolute_path: "/tmp/project/environment.yml",
              relative_to_notebook: "environment.yml",
              kind: "CondaEnvYml",
            },
            parsed: {
              dependencies: ["numpy"],
              dev_dependencies: [],
              requires_python: "3.11",
              prerelease: null,
              extras: { kind: "EnvironmentYml", channels: ["conda-forge"], pip: [] },
            },
            observed_at: "2026-05-01T00:00:00Z",
          }}
          kernelErrorMessage={[
            "ipykernel is not importable from the prepared conda:inline environment.",
            "python: /tmp/env/bin/python",
            "site-packages: /tmp/env/lib/python3.11/site-packages",
          ].join("\n")}
        />,
      );

      expect(screen.getByText("Environment: conda:inline")).toBeInTheDocument();
      expect(screen.getByText("Manager: conda")).toBeInTheDocument();
      expect(screen.getByText("Python: 3.11")).toBeInTheDocument();
      expect(screen.getByText("Channels: conda-forge")).toBeInTheDocument();
      expect(screen.getByText("Project: environment.yml")).toBeInTheDocument();
      expect(screen.getByText(/site-packages: \/tmp\/env/)).toBeInTheDocument();
    });

    it("explains conda site-packages ABI mismatches with diagnostic details", () => {
      render(
        <NotebookToolbar
          {...baseProps}
          runtime="python"
          kernelStatus={KERNEL_STATUS.ERROR}
          lifecycle={errorLifecycle}
          errorReason={KERNEL_ERROR_REASON.IPYKERNEL_SITE_PACKAGES_MISMATCH}
          envSource="conda:inline"
          condaPython="3.14t"
          condaChannels={["conda-forge"]}
          kernelErrorMessage={[
            "ipykernel is installed outside the interpreter's importable site-packages path.",
            "interpreter site-packages: /tmp/env/lib/python3.14t/site-packages",
            "found ipykernel under:",
            "  - /tmp/env/lib/python3.14/site-packages/ipykernel",
          ].join("\n")}
        />,
      );

      expect(
        screen.getByText(/Conda installed ipykernel outside this Python's import path/),
      ).toBeInTheDocument();
      expect(screen.getByText(/Conda\/Python ABI mismatch/)).toBeInTheDocument();
      expect(screen.getByText("Python: 3.14t")).toBeInTheDocument();
      expect(screen.getByText(/python3\.14t\/site-packages/)).toBeInTheDocument();
      expect(screen.queryByText("missing_ipykernel")).not.toBeInTheDocument();
    });
  });

  describe("environment.yml missing conda env prompt", () => {
    const errorLifecycle: RuntimeLifecycle = { lifecycle: "Error" };
    const details =
      "environment.yml declares conda env 'analysis', which is not built on this machine. Run: conda env create -f /tmp/project/environment.yml";

    it("shows the conda env missing banner with daemon details", () => {
      render(
        <NotebookToolbar
          {...baseProps}
          runtime="python"
          kernelStatus={KERNEL_STATUS.ERROR}
          statusKey={RUNTIME_STATUS.ERROR}
          lifecycle={errorLifecycle}
          errorReason={KERNEL_ERROR_REASON.CONDA_ENV_YML_MISSING}
          kernelErrorMessage={details}
        />,
      );

      expect(screen.getByTestId("conda-env-yml-missing-banner")).toBeInTheDocument();
      expect(screen.getByText(details)).toBeInTheDocument();
    });

    it("copies only the conda env create command", async () => {
      const user = userEvent.setup();
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText },
        configurable: true,
      });

      render(
        <NotebookToolbar
          {...baseProps}
          runtime="python"
          kernelStatus={KERNEL_STATUS.ERROR}
          statusKey={RUNTIME_STATUS.ERROR}
          lifecycle={errorLifecycle}
          errorReason={KERNEL_ERROR_REASON.CONDA_ENV_YML_MISSING}
          kernelErrorMessage={details}
        />,
      );

      await user.click(screen.getByTestId("copy-conda-env-command"));
      expect(writeText).toHaveBeenCalledWith("conda env create -f /tmp/project/environment.yml");
      expect(screen.getByText("Copied")).toBeInTheDocument();
    });

    it("does not show the banner outside the typed conda env error", () => {
      render(
        <NotebookToolbar
          {...baseProps}
          runtime="python"
          kernelStatus={KERNEL_STATUS.ERROR}
          statusKey={RUNTIME_STATUS.ERROR}
          lifecycle={errorLifecycle}
          errorReason={null}
          kernelErrorMessage={details}
        />,
      );
      expect(screen.queryByTestId("conda-env-yml-missing-banner")).not.toBeInTheDocument();
    });
  });
});

describe("connection/identity slot wiring", () => {
  const statusSource = {
    getCurrent: () => "online" as const,
    subscribe: () => ({ unsubscribe: () => {} }),
  };

  it("flows trailingControls into the toolbar identity slot for remote sessions", () => {
    // Real projection output, not hand-rolled capability literals: the
    // runtime_peer scope is what makes the slot render on desktop.
    const capabilities = desktopNotebookShellCapabilities({
      canAcceptCellMutations: true,
      sessionReady: true,
      localActor: "user:anaconda:kyle/desktop:window",
      connectionScope: "runtime_peer",
    });
    const { container } = render(
      <NotebookToolbar
        {...baseProps}
        capabilities={capabilities}
        trailingControls={
          <NotebookConnectionIdentity
            capabilities={capabilities}
            connectionStatus$={statusSource}
            connectionLabel="Daemon connection"
          />
        }
      />,
    );

    const slot = container.querySelector('[data-slot="notebook-connection-identity"]');
    expect(slot).not.toBeNull();
    expect(slot?.getAttribute("title")).toContain("Daemon connection: Connected");
  });

  it("renders no identity chrome for a purely local session", () => {
    const capabilities = desktopNotebookShellCapabilities({
      canAcceptCellMutations: true,
      sessionReady: true,
      localActor: "local:kyle/desktop:window",
      connectionScope: null,
    });
    const { container } = render(
      <NotebookToolbar
        {...baseProps}
        capabilities={capabilities}
        trailingControls={
          <NotebookConnectionIdentity
            capabilities={capabilities}
            connectionStatus$={statusSource}
            connectionLabel="Daemon connection"
          />
        }
      />,
    );

    expect(container.querySelector('[data-slot="notebook-connection-identity"]')).toBeNull();
  });

  it("App.tsx mounts the slot on the daemon-lifecycle source with scoped copy", () => {
    // Source-text pin mirroring the cloud guardrail: deleting the desktop
    // mount, feeding it the IPC transport again, or dropping the scoped
    // connection label must fail here. The slot lives on the rail's
    // trailingSlot (not the toolbar) so both hosts mount identity chrome in
    // the same place; the assertion follows the mount rather than pinning
    // one owner's prop name.
    // vp test runs from the repo root.
    const appSource = readFileSync(resolve(process.cwd(), "apps/notebook/src/App.tsx"), "utf8");
    expect(appSource).toMatch(
      /trailingSlot=\{[\s\S]{0,600}?<NotebookConnectionIdentity[\s\S]{0,200}?capabilities=\{shellCapabilities\}[\s\S]{0,200}?connectionStatus\$=\{desktopConnectionStatus\}[\s\S]{0,200}?connectionLabel=\{hostedNotebookUrl \? "Notebook connection" : "Daemon connection"\}/,
    );
    expect(appSource).toMatch(
      /createDesktopConnectionStatusSource\([\s\S]{0,160}?host\.daemonEvents,[\s\S]{0,80}?host\.daemon\.autoReconnect,[\s\S]{0,80}?hostedBridgeStatus\$/,
    );
    expect(appSource).not.toMatch(/connectionStatus\$=\{host\.transport\.connectionStatus\$\}/);
  });

  it("App.tsx reads rail chrome from the shared rail UI store", () => {
    const appSource = readFileSync(resolve(process.cwd(), "apps/notebook/src/App.tsx"), "utf8");

    expect(appSource).toMatch(/useNotebookRailUiState/);
    expect(appSource).toMatch(
      /const \{ activePanelId: activeRailPanel, collapsed: railCollapsed \} = useNotebookRailUiState\(\)/,
    );
    expect(appSource).toMatch(/openNotebookRailPanel\(panelId\)/);
    expect(appSource).not.toMatch(/\[activeRailPanel, setActiveRailPanel\] = useState/);
    expect(appSource).not.toMatch(/\[railCollapsed, setRailCollapsed\] = useState/);
  });

  it("suppresses duplicate conda handover notices when embedded in Kilo Desktop", () => {
    render(
      <NotebookToolbar
        {...baseProps}
        {...propsForStatus(KERNEL_STATUS.ERROR)}
        lifecycle={{ lifecycle: "Error" }}
        runtime="python"
        errorReason={KERNEL_ERROR_REASON.CONDA_ENV_YML_MISSING}
        kernelErrorMessage="Conda environment missing. Run: conda env create -f /tmp/environment.yml"
        hostManaged
        embeddedInKiloDesktop
      />,
    );

    expect(screen.queryByTestId("conda-env-yml-missing-banner")).not.toBeInTheDocument();
  });

  it("restores CondaEnvYmlMissing and MissingIpykernel notices when condaHandoverDeclined is true", () => {
    const { rerender } = render(
      <NotebookToolbar
        {...baseProps}
        {...propsForStatus(KERNEL_STATUS.ERROR)}
        lifecycle={{ lifecycle: "Error" }}
        runtime="python"
        errorReason={KERNEL_ERROR_REASON.CONDA_ENV_YML_MISSING}
        kernelErrorMessage="Conda environment missing. Run: conda env create -f /tmp/environment.yml"
        hostManaged
        embeddedInKiloDesktop
        condaHandoverDeclined
      />,
    );

    expect(screen.getByTestId("conda-env-yml-missing-banner")).toBeInTheDocument();

    rerender(
      <NotebookToolbar
        {...baseProps}
        {...propsForStatus(KERNEL_STATUS.ERROR)}
        lifecycle={{ lifecycle: "Error" }}
        runtime="python"
        envSource="conda:env_yml"
        errorReason={KERNEL_ERROR_REASON.MISSING_IPYKERNEL}
        kernelErrorMessage="ipykernel is not installed"
        hostManaged
        embeddedInKiloDesktop
        condaHandoverDeclined
      />,
    );

    expect(screen.getByTestId("ipykernel-error-notice")).toBeInTheDocument();
  });

  it("shows factual alternative_files notice outside embedded KD host", () => {
    render(
      <NotebookToolbar
        {...baseProps}
        projectAlternativeFiles={["pyproject.toml", "uv.lock"]}
        projectContext={{
          state: "Detected",
          project_file: {
            kind: "EnvironmentYml",
            absolute_path: "/tmp/project/environment.yml",
            relative_to_notebook: "environment.yml",
          },
          parsed: {
            dependencies: ["python=3.11"],
            dev_dependencies: [],
            requires_python: null,
            prerelease: null,
            extras: {
              kind: "EnvironmentYml",
              channels: ["conda-forge"],
              pip: [],
              name: "demo",
              prefix: null,
            },
          },
          observed_at: "2026-12-14T00:00:00Z",
        }}
      />,
    );

    const notice = screen.getByTestId("conda-alternative-files-notice");
    expect(notice).toHaveTextContent(
      "Using Conda (environment.yml). Also found: pyproject.toml, uv.lock",
    );
    expect(notice.textContent).not.toMatch(/taking precedence/i);
  });
});
