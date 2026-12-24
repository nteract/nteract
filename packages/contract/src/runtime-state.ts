/**
 * Runtime state types from the daemon's RuntimeStateDoc.
 *
 * Pure module — no React, no Tauri. Consumers that need a reactive store
 * (e.g. React's useSyncExternalStore) build their own on top of these types.
 */

// ── Types ────────────────────────────────────────────────────────────

/**
 * Observable activity of a running kernel.
 *
 * Mirror of `runtime_doc::KernelActivity`. Only meaningful when the
 * runtime lifecycle is `Running`.
 */
export type KernelActivity = "Unknown" | "Idle" | "Busy";

/**
 * Typed reason accompanying a [`RuntimeLifecycle`] `Error` transition.
 *
 * Mirror of `runtime_doc::KernelErrorReason`. The daemon writes one of
 * these strings to `kernel.error_reason`; readers can use the exported
 * [`KERNEL_ERROR_REASON`] constants instead of bare string literals when
 * gating UI on a specific cause.
 */
export type KernelErrorReasonKey =
  | "environment_prepare_failed"
  | "missing_ipykernel"
  | "dependency_cache_missing_ipykernel"
  | "ipykernel_site_packages_mismatch"
  | "conda_env_yml_missing"
  | "conda_env_build_failed"
  | "host_conda_setup_required"
  | "conda_host_managed";

/**
 * Typed error-reason strings. Mirrors `KernelErrorReason::as_str()` on
 * the Rust side — both ends use the same literal so the CRDT value is
 * unambiguous.
 */
export const KERNEL_ERROR_REASON = {
  ENVIRONMENT_PREPARE_FAILED: "environment_prepare_failed",
  MISSING_IPYKERNEL: "missing_ipykernel",
  DEPENDENCY_CACHE_MISSING_IPYKERNEL: "dependency_cache_missing_ipykernel",
  IPYKERNEL_SITE_PACKAGES_MISMATCH: "ipykernel_site_packages_mismatch",
  /**
   * environment.yml declares a conda env that isn't built on this
   * machine. Daemon sets this instead of silently falling back to a
   * pool env so the UI can render a specific "build your env" banner.
   * `kernel.error_details` carries the declared env name and the
   * remediation command.
   */
  CONDA_ENV_YML_MISSING: "conda_env_yml_missing",
  /**
   * An approved environment.yml build was attempted but failed (e.g.,
   * channel unreachable, dependency solve error). `kernel.error_details`
   * carries the rattler/conda error message.
   */
  CONDA_ENV_BUILD_FAILED: "conda_env_build_failed",
  /**
   * Conda is managed by the hosting desktop application and no project file
   * or non-conda inline metadata exists.
   */
  HOST_CONDA_SETUP_REQUIRED: "host_conda_setup_required",
  /**
   * Inline conda dependency operations were requested while conda is
   * managed by the hosting desktop application.
   */
  CONDA_HOST_MANAGED: "conda_host_managed",
} as const satisfies Record<string, KernelErrorReasonKey>;

/** Structured metadata accompanying host-managed conda error handovers. */
export interface KernelErrorPayload {
  working_directory?: string;
  yml_path?: string;
  env_name?: string;
  prefix?: string;
  channels?: string[];
  dependencies?: string[];
  /** Python version constraint declared by the notebook or environment.yml. */
  python?: string;
  env_source?: string;
}

/**
 * Lifecycle of a runtime, from not-started through running to shutdown.
 *
 * Discriminated union on the `lifecycle` tag, matching Rust's serde
 * tag+content format (`#[serde(tag = "lifecycle", content = "activity")]`).
 * Only `Running` carries an `activity` payload — everything else is a
 * lone tag.
 *
 * Mirror of `runtime_doc::RuntimeLifecycle`.
 */
export type RuntimeLifecycle =
  | { lifecycle: "NotStarted" }
  | { lifecycle: "AwaitingTrust" }
  | { lifecycle: "AwaitingProjectTrust" }
  | { lifecycle: "AwaitingEnvBuild" }
  | { lifecycle: "Resolving" }
  | { lifecycle: "PreparingEnv" }
  | { lifecycle: "Launching" }
  | { lifecycle: "Connecting" }
  | { lifecycle: "Running"; activity: KernelActivity }
  | { lifecycle: "Error" }
  | { lifecycle: "Shutdown" };

export interface KernelState {
  /** Typed lifecycle. The authoritative view of kernel state. */
  lifecycle: RuntimeLifecycle;
  /**
   * Typed reason populated for lifecycle states that carry a specific cause
   * such as `Error` or `AwaitingEnvBuild`.
   * `null` when the kernel map is absent; empty string when scaffolded but
   * unset. Most consumers can treat both as "no reason."
   */
  error_reason: string | null;
  /**
   * Free-form details accompanying an error or user-decision state, shown
   * to the user via the banner/dialog. Carries specifics that don't fit in the typed
   * `error_reason` enum — e.g., the name of a conda env declared in
   * environment.yml that isn't built on this machine, with a suggested
   * remediation command. `null`/empty when absent or unset.
   */
  error_details: string | null;
  /** Structured handover metadata accompanying host-managed conda error states. */
  error_payload?: KernelErrorPayload | null;
  name: string;
  language: string;
  env_source: string;
  /** Daemon-authored borrowed-environment facts; absent on older runtimes. */
  environment_id?: string;
  environment_name?: string;
  python_version?: string;
  /**
   * Runtime-peer liveness heartbeat. Cloud runtime peers stamp this when their
   * room link is alive so viewers can distinguish "never attached" from
   * "previously attached, now stale."
   */
  last_seen: string | null;
}

export interface QueueEntry {
  execution_id: string;
}

export interface QueueState {
  executing: QueueEntry | null;
  queued: QueueEntry[];
}

export interface EnvState {
  in_sync: boolean;
  added: string[];
  removed: string[];
  channels_changed: boolean;
  deno_changed: boolean;
  prewarmed_packages: string[];
  progress: EnvProgressEvent | null;
}

export type EnvProgressEnvType = "conda" | "uv" | "pixi" | (string & {});

export type EnvProgressPhase =
  | { phase: "starting"; env_hash: string }
  | { phase: "cache_hit"; env_path: string }
  | { phase: "lock_file_hit" }
  | { phase: "offline_hit" }
  | { phase: "fetching_repodata"; channels: string[] }
  | { phase: "repodata_complete"; record_count: number; elapsed_ms: number }
  | { phase: "solving"; spec_count: number }
  | { phase: "solve_complete"; package_count: number; elapsed_ms: number }
  | { phase: "installing"; total: number }
  | {
      phase: "download_progress";
      completed: number;
      total: number;
      current_package: string;
      bytes_downloaded: number;
      bytes_total: number | null;
      bytes_per_second: number;
    }
  | {
      phase: "link_progress";
      completed: number;
      total: number;
      current_package: string;
    }
  | { phase: "install_complete"; elapsed_ms: number }
  | { phase: "creating_venv" }
  | { phase: "installing_packages"; packages: string[] }
  | { phase: "project_preparing"; source: string; project_path: string }
  | { phase: "ready"; env_path: string; python_path: string }
  | { phase: "error"; message: string };

export type EnvProgressEvent = EnvProgressPhase & {
  env_type: EnvProgressEnvType;
};

/**
 * Trust status mirrors `runtimed::trust::TrustStatus` serialized with
 * `rename_all = "snake_case"`.
 */
export type TrustStatus = "trusted" | "untrusted" | "no_dependencies";

export interface RelatedChannelRelation {
  declaring_channel: string;
  subdir: string;
  kind: "base" | "overrides";
  target_channel: string;
  ignored_for_priority: boolean;
}

export interface RelatedChannelReview {
  review_id: string;
  owner_label: string;
  state: "pending" | "declined";
  declared_channels: string[];
  effective_channels: string[];
  uninspected_channels: string[];
  relations: RelatedChannelRelation[];
}

export interface TrustState {
  related_channel_review?: RelatedChannelReview | null;
  status: TrustStatus;
  needs_approval: boolean;
  pep723_dependencies?: string[];
  approved_uv_dependencies: string[];
  approved_conda_dependencies: string[];
  approved_conda_channels: string[];
  approved_pixi_dependencies: string[];
  approved_pixi_pypi_dependencies: string[];
  approved_pixi_channels: string[];
}

export interface ExecutionState {
  /**
   * "cancelled" is terminal and means the execution never ran: dropped from
   * the queue because an earlier cell errored, an interrupt, or kernel
   * death/restart. `success` stays null on cancelled executions, so
   * `success === false` always means "ran and errored".
   */
  status: "queued" | "running" | "done" | "error" | "cancelled";
  execution_count: number | null;
  success: boolean | null;
  /** Notebook cell that submitted this execution, when available. */
  cell_id?: string | null;
  /** Queue sequence number from RuntimeStateDoc; used as execution recency. */
  seq?: number | null;
  /**
   * Output manifests in emission order, as the WASM runtime-state snapshot
   * exposes them. Each entry is the raw on-the-wire manifest (un-narrowed,
   * with `{inline}`/`{blob}` ContentRefs). Resolved manifests live in the
   * per-output store, not here.
   */
  outputs?: unknown[];
}

/** Snapshot of a comm channel from RuntimeStateDoc. */
export interface CommDocEntry {
  target_name: string;
  model_module: string;
  model_name: string;
  /** Widget state as a native object (stored as native Automerge map). */
  state: Record<string, unknown>;
  /** Output manifest hashes (OutputModel widgets only). */
  outputs: string[];
  /** Insertion order for dependency-correct replay. */
  seq: number;
}

export type BokehSessionStatus = "connected" | "disconnected" | "closed" | "error";

/**
 * Topology, lifecycle and current document identity of one Bokeh session.
 * The state itself lives in the session's BokehSessionDoc (frame `0x0b`).
 */
export interface BokehSessionState {
  output_id: string;
  cell_id: string;
  execution_id: string;
  kernel_id: string;
  status: BokehSessionStatus;
  producer_name: string;
  producer_version: string;
  bokeh_version: string;
  root_ids: string[];
  /** Current document epoch; peers sync only this epoch's document. */
  epoch: number;
  /** Hex heads of the epoch's freshly built document. */
  doc_heads: string[];
  /** Hex heads of the previous epoch's document when it was replaced. */
  previous_heads?: string[];
}

/** A detected status transition for a single execution. */
export interface ExecutionTransition {
  execution_id: string;
  kind: "started" | "done" | "error" | "cancelled";
  execution_count: number | null;
}

/**
 * Kind of project file the daemon walked up and found for the notebook.
 * Mirrors `runtime_doc::ProjectFileKind`.
 */
export type ProjectFileKind = "PyprojectToml" | "PixiToml" | "EnvironmentYml";

/** Pointer to the project file on the daemon's disk. */
export interface ProjectFile {
  kind: ProjectFileKind;
  absolute_path: string;
  relative_to_notebook: string;
}

/**
 * Kind-specific parsed extras. Discriminated by `kind`; matches the
 * Rust `ProjectFileExtras` tagged enum.
 */
export type ProjectFileExtras =
  | { kind: "None" }
  | { kind: "Pixi"; channels: string[]; pypi_dependencies: string[] }
  | {
      kind: "EnvironmentYml";
      channels: string[];
      pip: string[];
      /** Top-level `name:`; absent when the file does not set one. */
      name?: string | null;
      /** Top-level `prefix:`; absent when the file does not set one. */
      prefix?: string | null;
    };

/** Snapshot of the daemon's parse of a detected project file. */
export interface ProjectFileParsed {
  dependencies: string[];
  /**
   * Dev-only dependencies. Populated from pyproject.toml's
   * `[tool.uv].dev-dependencies` and `[dependency-groups].dev`; always
   * empty for pixi and environment.yml (they carry their own sublists in
   * `extras`).
   */
  dev_dependencies: string[];
  requires_python: string | null;
  prerelease: string | null;
  extras: ProjectFileExtras;
}

/**
 * Daemon-observed project-file context for a notebook, discriminated
 * by `state`. Matches the Rust `ProjectContext` tagged enum. Untitled
 * notebooks and fresh peers see `Pending` until the first daemon write
 * arrives via sync.
 */
export type ProjectContext =
  | { state: "Pending" }
  | { state: "NotFound"; observed_at: string }
  | {
      state: "Detected";
      project_file: ProjectFile;
      parsed: ProjectFileParsed;
      observed_at: string;
    }
  | {
      state: "Unreadable";
      path: string;
      reason: string;
      observed_at: string;
    };

/**
 * Room-host-owned snapshot of the workstation selected for this notebook
 * room. The daemon/room host writes this into RuntimeStateDoc so late joiners
 * can see compute attachment state without polling a separate registry.
 */
export type WorkstationAcceleratorReadiness = "ready" | "not_ready" | "unknown";

export interface WorkstationAcceleratorState {
  /** Extensible accelerator class. The initial native detector publishes `gpu`. */
  kind: string;
  vendor?: string | null;
  model?: string | null;
  /** Number of identical devices represented by this entry. */
  count: number;
  /** Physical memory on each device, never a claim about currently free memory. */
  memory_bytes_per_device?: number | null;
  /**
   * `ready` means the workstation runtime verified device access. It does not
   * mean the device is idle, free, or schedulable.
   */
  readiness: WorkstationAcceleratorReadiness;
  diagnostic?: string | null;
}

export interface WorkstationAttachmentState {
  workstation_id: string;
  display_name: string;
  provider: string;
  default_environment_label: string;
  environment_policy: string;
  status: string;
  status_message?: string | null;
  cpu_count?: number | null;
  memory_bytes?: number | null;
  /** Missing/null is unknown (for example an older agent); [] is known none. */
  accelerators?: readonly WorkstationAcceleratorState[] | null;
  working_directory?: string | null;
  updated_at?: string | null;
  runtime_session_id?: string | null;
}

/** Why the file-backed source is not currently healthy. */
export type FileSourceIssue =
  | { kind: "conflict"; reason: string }
  | { kind: "degraded"; reason: string };

/**
 * In-session edits an external rewrite of the `.ipynb` replaced.
 *
 * The daemon always makes the open notebook match a rewritten file (git
 * switch, pull, `nbconvert --inplace`). When the session held edits the file
 * never had, it saves the pre-reload notebook to `snapshot_path` and records
 * one entry. Entries stay until a client dismisses them.
 */
export interface DisplacedEdits {
  /** Stable id for dismissing this entry. */
  id: string;
  /** Self-contained `.ipynb` of the notebook just before the reload. */
  snapshot_path: string;
  /** NotebookDoc heads (hex) the snapshot was rendered from. */
  heads: string[];
  /** RFC 3339 time the external revision was applied. */
  displaced_at: string;
  /** Cells the session changed whose version differs from the file's. */
  cell_ids: string[];
  /** The session changed notebook metadata (for example dependencies) and the file's differs. */
  metadata: boolean;
}

/**
 * Causal `.ipynb` checkpoint projected by the daemon.
 *
 * Empty heads plus a null sequence means no file checkpoint has committed.
 * `source_issue` is independent so a recovery conflict can be surfaced even
 * before any checkpoint exists.
 */
export interface FileCheckpointState {
  exported_heads: string[];
  save_sequence: number | null;
  source_issue: FileSourceIssue | null;
  /** Older daemons omit this. */
  displaced_edits?: DisplacedEdits[];
}

/**
 * Project-directory trust status. Mirrors the string written by
 * `runtime_doc::ProjectTrustRuntimeState::status`. Empty means the daemon
 * has not evaluated project trust for this room yet.
 */
export type ProjectTrustStatus =
  | ""
  | "no_project"
  | "trusted"
  | "untrusted"
  | "notebook_env"
  | (string & {});

/** Manifest kind that would drive the environment. */
export type ProjectTrustManifestKind =
  | "pyproject_toml"
  | "pixi_toml"
  | "environment_yml"
  | (string & {});

/**
 * Parse-only summary of what trusting a project folder lets uv, pixi, or
 * conda do. Mirrors `runtime_doc::ProjectTrustSummary`.
 */
export interface ProjectTrustSummary {
  /** Declared registry dependencies. */
  dependencies: string[];
  /** Git, path, URL, or archive sources. */
  non_registry_sources: string[];
  /** Package indexes, find-links, and channels. */
  indexes_and_channels: string[];
  /** `[build-system] build-backend`; runs code when uv installs the project. */
  build_backend: string | null;
  /** Scripts the tool runs on activation. */
  activation_scripts: string[];
  /** Sources that point outside the directory being trusted. */
  outside_directory: string[];
  /** Environment the daemon will create on approval, when none exists yet. */
  environment_to_build: string | null;
}

/**
 * Project-directory trust projected by the daemon. Mirrors
 * `runtime_doc::ProjectTrustRuntimeState`. Absent in older
 * RuntimeStateDocs, which read as {@link DEFAULT_PROJECT_TRUST_STATE}.
 */
export interface ProjectTrustState {
  status: ProjectTrustStatus;
  needs_approval: boolean;
  /** Canonical path of the manifest that would drive the environment. */
  manifest_path: string;
  kind: ProjectTrustManifestKind;
  /** Default trust target: the manifest's directory. */
  project_dir: string;
  /** Wider trust target: the enclosing repository root, when it differs. */
  repo_root: string | null;
  /** Directory whose trust row produced `status`, when one matched. */
  trusted_dir: string | null;
  summary: ProjectTrustSummary;
}

export interface RuntimeState {
  /**
   * RuntimeStateDoc identity. Mirrors the NotebookDoc's runtime_state_doc_id
   * pointer when known.
   */
  runtime_state_doc_id: string | null;
  kernel: KernelState;
  queue: QueueState;
  env: EnvState;
  trust: TrustState;
  last_saved: string | null;
  /** Daemon-authored causal file checkpoint and source health. */
  file_checkpoint: FileCheckpointState;
  /**
   * Project-directory trust for the project file that would drive the
   * environment. Older daemons omit it; reads as the default.
   */
  project_trust: ProjectTrustState;
  /**
   * Path to the notebook's `.ipynb` on the daemon's disk. `null` for
   * untitled notebooks; the daemon writes this on save / save-as.
   */
  path: string | null;
  executions: Record<string, ExecutionState>;
  comms: Record<string, CommDocEntry>;
  bokeh_sessions: Record<string, BokehSessionState>;
  /**
   * Daemon-observed project file context. Clients read this instead of
   * walking the filesystem themselves.
   */
  project_context: ProjectContext;
  /**
   * Coexisting env marker files in the same directory when `environment.yml` wins.
   */
  project_alternative_files?: string[];
  /**
   * Room-host-owned active workstation attachment projection.
   */
  workstation: WorkstationAttachmentState | null;
  /**
   * True when conda environments are managed by a hosting desktop app (e.g.
   * Kilo Desktop) via an active `Handshake::EnvironmentHost` lease.
   */
  host_managed?: boolean;
}

// ── Defaults ─────────────────────────────────────────────────────────

export const DEFAULT_PROJECT_TRUST_STATE: ProjectTrustState = {
  status: "",
  needs_approval: false,
  manifest_path: "",
  kind: "",
  project_dir: "",
  repo_root: null,
  trusted_dir: null,
  summary: {
    dependencies: [],
    non_registry_sources: [],
    indexes_and_channels: [],
    build_backend: null,
    activation_scripts: [],
    outside_directory: [],
    environment_to_build: null,
  },
};

export const DEFAULT_RUNTIME_STATE: RuntimeState = {
  runtime_state_doc_id: null,
  kernel: {
    lifecycle: { lifecycle: "NotStarted" },
    error_reason: "",
    error_details: "",
    error_payload: null,
    name: "",
    language: "",
    env_source: "",
    last_seen: null,
  },
  queue: {
    executing: null,
    queued: [],
  },
  env: {
    in_sync: true,
    added: [],
    removed: [],
    channels_changed: false,
    deno_changed: false,
    prewarmed_packages: [],
    progress: null,
  },
  trust: {
    status: "no_dependencies",
    needs_approval: false,
    pep723_dependencies: [],
    approved_uv_dependencies: [],
    approved_conda_dependencies: [],
    approved_conda_channels: [],
    approved_pixi_dependencies: [],
    approved_pixi_pypi_dependencies: [],
    approved_pixi_channels: [],
  },
  last_saved: null,
  file_checkpoint: {
    exported_heads: [],
    save_sequence: null,
    source_issue: null,
    displaced_edits: [],
  },
  project_trust: DEFAULT_PROJECT_TRUST_STATE,
  path: null,
  executions: {},
  comms: {},
  bokeh_sessions: {},
  project_context: { state: "Pending" },
  project_alternative_files: [],
  workstation: null,
  host_managed: false,
};

// ── Utilities ────────────────────────────────────────────────────────

/**
 * Diff two executions maps to detect status transitions.
 *
 * Returns transitions for:
 * - New entry or "queued"→"running" → "started"
 * - "running"→"done" → "done"
 * - "running"→"error" or "queued"→"error" (kernel death) → "error"
 *
 * Slow joiners see the final state — no missed transitions. If a sync
 * batches multiple changes (queued→done in one round), we emit the
 * terminal event only.
 */
export function diffExecutions(
  prev: Record<string, ExecutionState>,
  curr: Record<string, ExecutionState>,
): ExecutionTransition[] {
  const transitions: ExecutionTransition[] = [];

  for (const [eid, entry] of Object.entries(curr)) {
    const prevEntry = prev[eid];
    const prevStatus = prevEntry?.status;
    const currStatus = entry.status;

    // Same status — check if execution_count arrived (kernel sends
    // execute_input after the status transitions to "running").
    if (prevStatus === currStatus) {
      if (
        currStatus === "running" &&
        entry.execution_count != null &&
        prevEntry?.execution_count == null
      ) {
        transitions.push({
          execution_id: eid,
          kind: "started",
          execution_count: entry.execution_count,
        });
      }
      continue;
    }

    // Terminal states: done, error, or cancelled
    if (currStatus === "done") {
      transitions.push({
        execution_id: eid,
        kind: "done",
        execution_count: entry.execution_count,
      });
    } else if (currStatus === "error") {
      transitions.push({
        execution_id: eid,
        kind: "error",
        execution_count: entry.execution_count,
      });
    } else if (currStatus === "cancelled") {
      transitions.push({
        execution_id: eid,
        kind: "cancelled",
        execution_count: entry.execution_count,
      });
    } else if (currStatus === "running" && prevStatus !== "done" && prevStatus !== "error") {
      // Started (queued→running or new→running)
      transitions.push({
        execution_id: eid,
        kind: "started",
        execution_count: entry.execution_count,
      });
    }
  }

  return transitions;
}
