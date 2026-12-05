import { Subject, type Observable } from "rxjs";
import {
  createNotebookExecutionStore,
  type ExecutionView,
  type ExecutionViewChangeset,
  type NotebookExecutionStore,
} from "../src/execution-store.cjs";
import { parseJsonEvent } from "./napi-observables";
import type { LocalEnvironmentStatus } from "./relay-session";
import type { PackageManager } from "./relay";

export type ConnectionState = "Connected" | "Disconnected";
export type NotebookDocPhase = "Pending" | "Syncing" | "Interactive";
export type RuntimeStatePhase = "Pending" | "Syncing" | "Ready";

export type InitialLoadPhase = "NotNeeded" | "Streaming" | "Ready" | { Failed: { reason: string } };

export interface SessionStatus {
  connection: ConnectionState;
  notebook_doc: NotebookDocPhase;
  runtime_state: RuntimeStatePhase;
  initial_load: InitialLoadPhase;
}

export interface ExecutionTransition {
  execution_id: string;
  kind: "started" | "done" | "error";
  execution_count: number | null;
}

export type RuntimeState = Record<string, unknown>;

export type EnvironmentSelectionTarget =
  | { kind: "automatic"; prefix?: undefined }
  | { kind: "conda"; prefix: string }
  | { kind: "kernelspec"; name: string };

export interface InstalledKernelspec {
  name: string;
  displayName: string;
  language: string;
}

export interface KernelspecInventory {
  kernelspecs: InstalledKernelspec[];
  warnings: string[];
  truncated: boolean;
}

export interface LocalCondaEnvironmentInfo {
  id: string;
  name: string;
  prefix: string;
  pythonPath: string;
  pythonVersion?: string;
}

/** Daemon-session environment intent, separate from the running kernel. */
export interface EnvironmentSelection {
  selectedKernelspec?: InstalledKernelspec;
  appliedKernelspec?: InstalledKernelspec;
  /** Pass back as `expectedRevision` to set or apply. */
  revision: number;
  /** Staged target. Absent means Automatic. */
  selected?: LocalCondaEnvironmentInfo;
  /** Target the running kernel was applied with. Absent means Automatic. */
  applied?: LocalCondaEnvironmentInfo;
  applying: boolean;
  /** The choice still needs to be saved, or a save-only retry is in progress. */
  intentPersistence?: "unsaved" | "saving";
}

export interface RunCellOptions {
  timeoutMs?: number;
  cellType?: "code" | "markdown" | "raw";
  onUpdate?: (progress: CellResult) => void;
}

export interface QueueCellOptions {
  cellType?: "code" | "markdown" | "raw";
}

export interface DependencyEditOptions {
  packageManager?: PackageManager;
}

export interface WaitExecutionOptions {
  cellId?: string;
  timeoutMs?: number;
  onUpdate?: (progress: CellResult) => void;
}

export interface QueuedExecution {
  cellId: string;
  executionId: string;
}

export interface JsOutput {
  outputType: string;
  name?: string;
  text?: string;
  dataJson?: string;
  ename?: string;
  evalue?: string;
  traceback?: string[];
  executionCount?: number;
  blobUrlsJson?: string;
  blobPathsJson?: string;
}

export interface CellResult {
  cellId: string;
  executionId: string;
  executionCount?: number;
  status:
    | "done"
    | "error"
    | "timeout"
    | "kernel_error"
    | "kernel_failed"
    | "closed"
    | "queued"
    | "running"
    | (string & {});
  success: boolean;
  outputs: JsOutput[];
}

export interface SnapshotPair {
  notebookId: string;
  notebookBytes: Uint8Array;
  runtimeStateBytes: Uint8Array;
  commsDocBytes: Uint8Array;
  notebookHeads: string[];
  runtimeStateHeads: string[];
  commsDocHeads: string[];
  blobBaseUrl?: string | null;
  blobStorePath?: string | null;
}

export interface EventSubscription {
  dispose(): void;
}

export interface CellSnapshot {
  id: string;
  cellType: string;
  position: string;
  source: string;
  metadataJson: string;
  executionCount?: string;
}

export interface CreateCellOptions {
  cellType?: "code" | "markdown" | "raw";
  /** Omit to append at the end. 0 prepends; out-of-range values append. */
  index?: number;
  /**
   * Insert after this cell. Cannot be combined with index.
   */
  afterCellId?: string;
}

export interface SetCellOptions {
  source?: string;
  cellType?: "code" | "markdown" | "raw";
}

/** What trusting a project folder lets uv, pixi, or conda do. Parse-only. */
export interface ProjectTrustSummary {
  dependencies: string[];
  nonRegistrySources: string[];
  indexesAndChannels: string[];
  buildBackend?: string;
  activationScripts: string[];
  outsideDirectory: string[];
  environmentToBuild?: string;
}

/**
 * Project-folder trust for the project file that would drive the environment.
 * When `RuntimeStatus.lifecycle` is `"AwaitingProjectTrust"`, pass `projectDir`
 * (or an ancestor such as `repoRoot`) to `approveProjectTrust()` or
 * `declineProjectTrust()`, then launch the kernel.
 */
export interface ProjectTrustStatus {
  /** Absent until the daemon evaluates the room. */
  status?: "no_project" | "trusted" | "untrusted" | "notebook_env" | (string & {});
  needsApproval: boolean;
  manifestPath?: string;
  kind?: "pyproject_toml" | "pixi_toml" | "environment_yml" | (string & {});
  projectDir?: string;
  repoRoot?: string;
  trustedDir?: string;
  summary: ProjectTrustSummary;
}

export interface RuntimeStatus {
  status: string;
  lifecycle: string;
  activity?: string;
  startingPhase: string;
  name: string;
  language: string;
  /** Active identity fields are empty unless lifecycle is "Running". */
  envSource: string;
  runtimeAgentId: string;
  environmentId: string;
  environmentName: string;
  pythonVersion: string;
  errorReason?: string;
  errorDetails?: string;
  projectTrust: ProjectTrustStatus;
}

export interface DependencyStatus {
  uv?: {
    dependencies: string[];
    requiresPython?: string;
  };
  conda?: {
    dependencies: string[];
    channels: string[];
    python?: string;
  };
  pixi?: {
    dependencies: string[];
    pypiDependencies: string[];
    channels: string[];
    python?: string;
  };
  pep723Dependencies: string[];
  fingerprint?: string;
  trust?: unknown;
  projectTrust: ProjectTrustStatus;
}

export type EnvironmentSyncStatus = "applied" | "restart_required" | "failed";
export type EnvironmentSyncNextAction = "none" | "restart" | "inspect";

/**
 * Daemon verdict for `syncEnvironmentResult()`.
 *
 * - `applied`: the daemon completed its sync request. `syncedPackages` names the
 *   packages it reports installing; an empty list can mean no applicable changes.
 *   `needsRestart` false, `nextAction` `"none"`.
 * - `restart_required`: the daemon cannot hot-apply this change (removals, channel or
 *   package-manager changes, project file updates). Call
 *   `restartKernel()` when discarding in-memory state is acceptable.
 *   `needsRestart` true, `nextAction` `"restart"`.
 * - `failed`: sync did not complete (trust not approved, borrowed environment,
 *   install error). Inspect the error; it does not establish that no side effects
 *   occurred. `needsRestart` false, `nextAction` `"inspect"`.
 *
 * Notebook dependency metadata is the saved spec. It is not proof of the running environment.
 * Sync does not select a package manager or environment. In particular, a new
 * Conda declaration can be outside a running UV kernel's sync scope. Check the
 * requested manager against RuntimeStatus and use explicit environment selection.
 */
export interface EnvironmentSyncResult {
  status: EnvironmentSyncStatus;
  /** Packages the daemon installed into the running kernel. */
  syncedPackages: string[];
  needsRestart: boolean;
  /** Daemon error text; present unless `status` is `"applied"`. */
  error?: string;
  nextAction: EnvironmentSyncNextAction;
}

export interface RestartKernelOptions {
  /**
   * Bound in milliseconds for each client-side wait: the old kernel observed stopped,
   * then a matching kernel observed running. Default 30000. The daemon's launch request
   * (environment preparation) keeps its own deadline.
   */
  timeoutMs?: number;
}

export type KernelRestartOutcome =
  | "running"
  | "trust_required"
  | "launch_rejected"
  | "failed"
  | "stopped"
  | "timed_out";

/**
 * How `restartKernelResult()` ended.
 *
 * - `running`: this client's RuntimeStateDoc showed the old kernel stop, then a kernel
 *   Running with `launchedEnvSource` and the accepted local environment id, when supplied.
 * - `trust_required`: the daemon refused the launch until an approval is given: notebook
 *   dependencies, or the project folder whose project file would drive the environment.
 *   `error` holds the daemon's reason. Approve with `approveTrust()`, `approveProjectTrust()`,
 *   or `declineProjectTrust()` to use the notebook environment, then restart again.
 * - `launch_rejected`: the daemon refused or failed the launch (`error` explains). Older
 *   daemons report an untrusted project folder here as a generic error.
 * - `failed` / `stopped`: the daemon accepted the launch, then the kernel errored or stopped.
 * - `timed_out`: a client wait expired. The kernel may still come up; `status` is not authoritative.
 *
 * The protocol has no launch generation. If another peer restarts the kernel with the
 * same environment during this call, `running` cannot tell which launch it observed.
 */
export interface KernelRestartResult {
  outcome: KernelRestartOutcome;
  /** Present unless `outcome` is `"running"`. */
  error?: string;
  /** envSource the daemon reported for the accepted launch. */
  launchedEnvSource?: string;
  /**
   * This client's runtime view when the call finished. Observed Running after stop with matching
   * launch source/identity only for `"running"`. A refused launch returns on the daemon's reply,
   * so this view may not yet show the matching state, such as `AwaitingProjectTrust`.
   */
  status: RuntimeStatus;
}

export interface NativeSessionHandle {
  readonly notebookId: string;
  readonly localEnvironment?: LocalEnvironmentStatus | null;
  onRuntimeState?(callback: (json: string) => void): EventSubscription;
  onCellChange?(callback: (json: string) => void): EventSubscription;
  onBroadcast?(callback: (json: string) => void): EventSubscription;
  onSessionStatus?(callback: (json: string) => void): EventSubscription;
  onExecutionTransition?(callback: (json: string) => void): EventSubscription;
  onExecutionViewChange?(callback: (json: string) => void): EventSubscription;
  onExecutionProgress?(
    executionId: string,
    cellId: string | null,
    callback: (json: string) => void,
  ): EventSubscription;
  queueCell(source: string, options?: QueueCellOptions): Promise<QueuedExecution>;
  waitForExecution(
    executionId: string,
    options?: Omit<WaitExecutionOptions, "onUpdate">,
  ): Promise<CellResult>;
  runCell(source: string, options?: RunCellOptions): Promise<CellResult>;
  saveNotebook(path?: string): Promise<void>;
  exportSnapshotPair(): Promise<SnapshotPair>;
  listCells(): Promise<CellSnapshot[]>;
  getCell(cellId: string): Promise<CellSnapshot | null>;
  createCell(source: string, options?: CreateCellOptions): Promise<string>;
  setCell(cellId: string, options: SetCellOptions): Promise<boolean>;
  deleteCell(cellId: string): Promise<boolean>;
  moveCell(cellId: string, options?: { afterCellId: string }): Promise<string>;
  executeCell(cellId: string, options?: { timeoutMs?: number }): Promise<CellResult>;
  showNotebook(): Promise<unknown>;
  interruptKernel(): Promise<void>;
  shutdownKernel(): Promise<void>;
  restartKernel(options?: RestartKernelOptions): Promise<void>;
  restartKernelResult(options?: RestartKernelOptions): Promise<KernelRestartResult>;
  shutdownNotebook(): Promise<boolean>;
  addDependency(pkg: string, options?: DependencyEditOptions): Promise<void>;
  addDependencies(packages: string[], options?: DependencyEditOptions): Promise<void>;
  removeDependency(pkg: string, options?: DependencyEditOptions): Promise<boolean>;
  removeDependencies(packages: string[], options?: DependencyEditOptions): Promise<number>;
  getDependencyStatus(): Promise<DependencyStatus>;
  getRuntimeStatus(): Promise<RuntimeStatus>;
  dependencyFingerprint(): Promise<string | null>;
  approveTrust(observedHeads?: string[]): Promise<void>;
  approveProjectTrust(directory: string): Promise<void>;
  declineProjectTrust(directory: string, remember?: boolean): Promise<void>;
  syncEnvironment(): Promise<void>;
  syncEnvironmentResult(): Promise<EnvironmentSyncResult>;
  getEnvironmentSelection(): Promise<EnvironmentSelection>;
  listInstalledKernelspecs(): Promise<KernelspecInventory>;
  setEnvironmentSelection(
    target: EnvironmentSelectionTarget,
    expectedRevision: number,
  ): Promise<EnvironmentSelection>;
  applyEnvironmentSelection(
    expectedRevision: number,
    observedHeads?: string[],
  ): Promise<EnvironmentSelection>;
  confirmNotebookSync(): Promise<string[]>;
  close(): Promise<void>;
}

export class Session {
  private readonly _native: NativeSessionHandle;
  private readonly _subscriptions: EventSubscription[] = [];
  readonly executions: NotebookExecutionStore;
  private readonly _runtimeStateSubject = new Subject<RuntimeState>();
  private readonly _executionTransitionsSubject = new Subject<ExecutionTransition>();
  private readonly _executionViewChangesSubject = new Subject<ExecutionViewChangeset>();
  private readonly _cellChangesSubject = new Subject<null>();
  private readonly _broadcastsSubject = new Subject<unknown>();
  private readonly _sessionStatusSubject = new Subject<SessionStatus>();
  readonly runtimeState$: Observable<RuntimeState>;
  readonly executionTransitions$: Observable<ExecutionTransition>;
  readonly executionViewChanges$: Observable<ExecutionViewChangeset>;
  readonly cellChanges$: Observable<null>;
  readonly broadcasts$: Observable<unknown>;
  readonly sessionStatus$: Observable<SessionStatus>;

  constructor(nativeSession: NativeSessionHandle) {
    this._native = nativeSession;
    this.executions = createNotebookExecutionStore();
    this.runtimeState$ = this._runtimeStateSubject.asObservable();
    this.executionTransitions$ = this._executionTransitionsSubject.asObservable();
    this.executionViewChanges$ = this._executionViewChangesSubject.asObservable();
    this.cellChanges$ = this._cellChangesSubject.asObservable();
    this.broadcasts$ = this._broadcastsSubject.asObservable();
    this.sessionStatus$ = this._sessionStatusSubject.asObservable();

    if (typeof nativeSession.onRuntimeState === "function") {
      this._subscriptions.push(
        nativeSession.onRuntimeState((json) =>
          this._runtimeStateSubject.next(parseJsonEvent<RuntimeState>(json)),
        ),
      );
    }
    if (typeof nativeSession.onCellChange === "function") {
      this._subscriptions.push(
        nativeSession.onCellChange((json) =>
          this._cellChangesSubject.next(parseJsonEvent<null>(json)),
        ),
      );
    }
    if (typeof nativeSession.onBroadcast === "function") {
      this._subscriptions.push(
        nativeSession.onBroadcast((json) => this._broadcastsSubject.next(parseJsonEvent(json))),
      );
    }
    if (typeof nativeSession.onSessionStatus === "function") {
      this._subscriptions.push(
        nativeSession.onSessionStatus((json) =>
          this._sessionStatusSubject.next(parseJsonEvent<SessionStatus>(json)),
        ),
      );
    }
    if (typeof nativeSession.onExecutionTransition === "function") {
      this._subscriptions.push(
        nativeSession.onExecutionTransition((json) =>
          this._executionTransitionsSubject.next(parseJsonEvent<ExecutionTransition>(json)),
        ),
      );
    }
    if (typeof nativeSession.onExecutionViewChange === "function") {
      this._subscriptions.push(
        nativeSession.onExecutionViewChange((json) => {
          const changeset = parseJsonEvent<ExecutionViewChangeset>(json);
          this.executions.applyChangeset(changeset);
          this._executionViewChangesSubject.next(changeset);
        }),
      );
    }
  }

  get notebookId(): string {
    return this._native.notebookId;
  }

  /** Daemon verdict on `createNotebook({ localEnvironment })`; null otherwise. */
  get localEnvironment(): LocalEnvironmentStatus | null {
    return this._native.localEnvironment ?? null;
  }

  queueCell(source: string, options?: QueueCellOptions): Promise<QueuedExecution> {
    return this._native.queueCell(source, options);
  }

  async waitForExecution(
    executionId: string,
    options: WaitExecutionOptions = {},
  ): Promise<CellResult> {
    const { onUpdate, ...nativeOptions } = options ?? {};
    const cellId = nativeOptions.cellId;
    let progressSubscription: EventSubscription | null = null;
    if (typeof onUpdate === "function" && typeof this._native.onExecutionProgress === "function") {
      progressSubscription = this._native.onExecutionProgress(
        executionId,
        cellId ?? null,
        (json) => {
          onUpdate(parseJsonEvent<CellResult>(json));
        },
      );
    }

    try {
      return await this._native.waitForExecution(executionId, nativeOptions);
    } finally {
      progressSubscription?.dispose?.();
    }
  }

  async runCell(source: string, options: RunCellOptions = {}): Promise<CellResult> {
    if (typeof options?.onUpdate !== "function") {
      return this._native.runCell(source, options);
    }
    const queued = await this.queueCell(source, options);
    return this.waitForExecution(queued.executionId, {
      ...options,
      cellId: queued.cellId,
    });
  }

  saveNotebook(path?: string): Promise<void> {
    return this._native.saveNotebook(path);
  }

  exportSnapshotPair(): Promise<SnapshotPair> {
    return this._native.exportSnapshotPair();
  }

  listCells(): Promise<CellSnapshot[]> {
    return this._native.listCells();
  }

  getCell(cellId: string): Promise<CellSnapshot | null> {
    return this._native.getCell(cellId);
  }

  createCell(source: string, options?: CreateCellOptions): Promise<string> {
    return this._native.createCell(source, options);
  }

  setCell(cellId: string, options: SetCellOptions): Promise<boolean> {
    return this._native.setCell(cellId, options);
  }

  deleteCell(cellId: string): Promise<boolean> {
    return this._native.deleteCell(cellId);
  }

  moveCell(cellId: string, afterCellId?: string | null): Promise<string> {
    return this._native.moveCell(cellId, afterCellId == null ? undefined : { afterCellId });
  }

  executeCell(cellId: string, options?: { timeoutMs?: number }): Promise<CellResult> {
    return this._native.executeCell(cellId, options);
  }

  showNotebook(): Promise<unknown> {
    return this._native.showNotebook();
  }

  interruptKernel(): Promise<void> {
    return this._native.interruptKernel();
  }

  shutdownKernel(): Promise<void> {
    return this._native.shutdownKernel();
  }

  /**
   * Restart the kernel; in-memory state is lost. Resolves only after a stopped state followed by a matching kernel
   * observed Running (outcome `"running"` of `restartKernelResult()`); rejects with
   * the outcome's error otherwise. The match uses the accepted environment source
   * and local identity when supplied, not a launch generation; same-target peer
   * restarts cannot be distinguished.
   */
  restartKernel(options?: RestartKernelOptions): Promise<void> {
    return this._native.restartKernel(normalizeRestartOptions(options));
  }

  /** Restart the kernel and return how it ended. Rejects on session close or connection loss. */
  restartKernelResult(options?: RestartKernelOptions): Promise<KernelRestartResult> {
    return this._native.restartKernelResult(normalizeRestartOptions(options));
  }

  async shutdownNotebook(): Promise<boolean> {
    const removed = await this._native.shutdownNotebook();
    if (removed) {
      await this.close();
    }
    return removed;
  }

  addDependency(pkg: string, options?: DependencyEditOptions): Promise<void> {
    return this._native.addDependency(pkg, normalizeDependencyOptions(options));
  }

  addDependencies(packages: string[], options?: DependencyEditOptions): Promise<void> {
    return this._native.addDependencies(
      normalizePackages(packages),
      normalizeDependencyOptions(options),
    );
  }

  removeDependency(pkg: string, options?: DependencyEditOptions): Promise<boolean> {
    return this._native.removeDependency(pkg, normalizeDependencyOptions(options));
  }

  removeDependencies(packages: string[], options?: DependencyEditOptions): Promise<number> {
    return this._native.removeDependencies(
      normalizePackages(packages),
      normalizeDependencyOptions(options),
    );
  }

  getDependencyStatus(): Promise<DependencyStatus> {
    return this._native.getDependencyStatus();
  }

  getRuntimeStatus(): Promise<RuntimeStatus> {
    return this._native.getRuntimeStatus();
  }

  dependencyFingerprint(): Promise<string | null> {
    return this._native.dependencyFingerprint();
  }

  approveTrust(observedHeads?: string[]): Promise<void> {
    return this._native.approveTrust(observedHeads);
  }

  /**
   * Trust a folder so project files at or below it may drive uv, pixi, or conda
   * on this machine. `directory` must be the project file's folder or an
   * ancestor; the daemon refuses folders that contain the home directory.
   * Trust is local and never written into the notebook. Launch afterwards.
   */
  approveProjectTrust(directory: string): Promise<void> {
    return this._native.approveProjectTrust(directory);
  }

  /**
   * Use the notebook's own environment instead of the project file in
   * `directory`. With `remember`, the choice persists for that folder on this
   * machine; otherwise it lasts for this room. Launch afterwards.
   */
  declineProjectTrust(directory: string, remember?: boolean): Promise<void> {
    return this._native.declineProjectTrust(directory, remember);
  }

  /**
   * Hot-install pending dependency changes into the running kernel. Starts a kernel
   * first only when none is running. Resolves for `applied`; rejects with the daemon's
   * error otherwise.
   */
  syncEnvironment(): Promise<void> {
    return this._native.syncEnvironment();
  }

  /**
   * Same request as `syncEnvironment()`, with the daemon's verdict returned as a value.
   * Never restarts a running kernel. Rejects on session close, connection loss, or an
   * unexpected daemon response; the daemon-side effect is then unknown.
   */
  syncEnvironmentResult(): Promise<EnvironmentSyncResult> {
    return this._native.syncEnvironmentResult();
  }

  getEnvironmentSelection(): Promise<EnvironmentSelection> {
    return this._native.getEnvironmentSelection();
  }

  listInstalledKernelspecs(): Promise<KernelspecInventory> {
    return this._native.listInstalledKernelspecs();
  }

  /** Stage a target without touching the running kernel. */
  setEnvironmentSelection(
    target: EnvironmentSelectionTarget,
    expectedRevision: number,
  ): Promise<EnvironmentSelection> {
    return this._native.setEnvironmentSelection(target, expectedRevision);
  }

  /** Apply the staged target or retry saving it without restart. `observedHeads` defaults to current heads. */
  applyEnvironmentSelection(
    expectedRevision: number,
    observedHeads?: string[],
  ): Promise<EnvironmentSelection> {
    return this._native.applyEnvironmentSelection(expectedRevision, observedHeads);
  }

  /** Stable immutable state; explicitly copy it if mutable ownership is needed. */
  getExecutionView(): ExecutionView {
    return this.executions.getSnapshot();
  }

  /**
   * Return the current NotebookDoc heads after the connected daemon accepts them.
   * Later edits are not covered. Rejects on timeout, close, disconnect, rejection,
   * and unsupported peers (including hosted bridges). Persistent local rooms
   * preserve recovery-journal-before-acceptance; ephemeral rooms promise acceptance
   * only. Does not export an .ipynb or acknowledge runtime, comments, or widgets.
   */
  confirmNotebookSync(): Promise<string[]> {
    return this._native.confirmNotebookSync();
  }

  close(): Promise<void> {
    for (const subscription of this._subscriptions.splice(0)) {
      subscription?.dispose?.();
    }
    this._runtimeStateSubject.complete();
    this._executionTransitionsSubject.complete();
    this._executionViewChangesSubject.complete();
    this._cellChangesSubject.complete();
    this._broadcastsSubject.complete();
    this._sessionStatusSubject.complete();
    return this._native.close();
  }
}

function normalizePackages(packages: string[]): string[] {
  if (!Array.isArray(packages)) {
    throw new TypeError("packages must be an array of dependency specifiers");
  }
  return Array.from(new Set(packages.map((pkg) => String(pkg).trim()).filter(Boolean)));
}

function normalizeDependencyOptions(
  options?: DependencyEditOptions,
): DependencyEditOptions | undefined {
  if (!options?.packageManager) {
    return undefined;
  }
  return { packageManager: options.packageManager };
}

function normalizeRestartOptions(options?: RestartKernelOptions): RestartKernelOptions | undefined {
  if (options?.timeoutMs == null) {
    return undefined;
  }
  return { timeoutMs: options.timeoutMs };
}
