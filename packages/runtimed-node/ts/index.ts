/**
 * @runtimed/node — thin wrapper over the N-API binding.
 *
 * The native binding lives in `binding.cjs` + `runtimed-node.<triple>.node`.
 * This file exists so consumers can `require('@runtimed/node')`
 * without thinking about platform suffixes.
 */
import type { NativeBinding } from "./binding-types";
import {
  RelaySession,
  connectRelay,
  createRelay,
  defaultSocketPath,
  openRelayPath,
  queryDaemonInfo,
  socketPathForChannel,
  type CommentsNotebookRef,
  type CreateNotebookEnvironmentMode as CreateNotebookEnvironmentModeType,
  type CreateRelayOptions,
  type DaemonInfo,
  type LocalEnvironmentOptions,
  type LocalEnvironmentStatus,
  type OpenRelayOptions,
  type PackageManager as PackageManagerType,
  type QueryDaemonOptions,
  type RelayFrame,
  type RelayInfo,
  type RuntimeKind,
} from "./relay";
import {
  Session,
  type CellResult,
  type CellSnapshot,
  type ConnectionState,
  type CreateCellOptions,
  type DependencyEditOptions,
  type DependencyStatus,
  type EnvironmentSelection,
  type EnvironmentSelectionTarget,
  type EnvironmentSyncNextAction,
  type EnvironmentSyncResult,
  type EnvironmentSyncStatus,
  type EventSubscription,
  type ExecutionTransition,
  type InitialLoadPhase,
  type InstalledKernelspec,
  type JsOutput,
  type KernelRestartOutcome,
  type KernelRestartResult,
  type KernelspecInventory,
  type LocalCondaEnvironmentInfo,
  type NotebookDocPhase,
  type ProjectTrustStatus,
  type ProjectTrustSummary,
  type QueueCellOptions,
  type QueuedExecution,
  type RestartKernelOptions,
  type RunCellOptions,
  type RuntimeState,
  type RuntimeStatePhase,
  type RuntimeStatus,
  type SessionStatus,
  type SetCellOptions,
  type SnapshotPair,
  type WaitExecutionOptions,
} from "./session";

export type {
  ExecutionQueueProjection,
  ExecutionQueueSnapshot,
  ExecutionSnapshot,
  ExecutionView,
  ExecutionViewChangeset,
  ExecutionViewSnapshot,
  NotebookExecutionStore,
} from "../src/execution-store.cjs";

export type {
  CellResult,
  CellSnapshot,
  CommentsNotebookRef,
  ConnectionState,
  CreateCellOptions,
  CreateRelayOptions,
  DaemonInfo,
  DependencyEditOptions,
  DependencyStatus,
  EnvironmentSelection,
  EnvironmentSelectionTarget,
  EnvironmentSyncNextAction,
  EnvironmentSyncResult,
  EnvironmentSyncStatus,
  EventSubscription,
  ExecutionTransition,
  InitialLoadPhase,
  InstalledKernelspec,
  JsOutput,
  KernelRestartOutcome,
  KernelRestartResult,
  KernelspecInventory,
  LocalCondaEnvironmentInfo,
  LocalEnvironmentOptions,
  LocalEnvironmentStatus,
  NotebookDocPhase,
  OpenRelayOptions,
  ProjectTrustStatus,
  ProjectTrustSummary,
  QueryDaemonOptions,
  QueueCellOptions,
  QueuedExecution,
  RelayFrame,
  RelayInfo,
  RestartKernelOptions,
  RunCellOptions,
  RuntimeKind,
  RuntimeState,
  RuntimeStatePhase,
  RuntimeStatus,
  SessionStatus,
  SetCellOptions,
  SnapshotPair,
  WaitExecutionOptions,
};

export interface OpenTelemetryRegistrationOptions {
  /** Explicit daemon endpoint. This API never starts a daemon. */
  socketPath: string;
  /** Stable product slug, not a user, window, session, or installation identifier. */
  hostId: string;
  source: "app" | "mcp";
  /** Host permission only; daemon consent and emission gates still apply. Defaults to false. */
  allowed?: boolean;
}

/** One host-lifetime owner. Aggregate active windows before granting permission. */
export declare class TelemetryRegistration {
  private constructor();
  /** Await the daemon acknowledgment. Disconnected handles reject, never reconnect. */
  updatePermission(allowed: boolean): Promise<void>;
  /**
   * Await revocation acknowledgment. Idempotent after success; disconnection rejects.
   * Without acknowledgment, remote revocation can take up to the 120-second lease expiry.
   */
  close(): Promise<void>;
}

export type EnvironmentHostCondaMode = "standalone" | "host_managed";
export type EnvironmentHostProjectFileOrder = "default" | "conda_first";

export interface OpenEnvironmentHostRegistrationOptions {
  /** Explicit daemon endpoint. This API never starts a daemon. */
  socketPath: string;
  condaMode: EnvironmentHostCondaMode;
  projectFileOrder: EnvironmentHostProjectFileOrder;
}

export declare class EnvironmentHostRegistration {
  private constructor();
  /** Close the host environment lease and await daemon disconnect acknowledgment. */
  close(): Promise<void>;
}

export interface CreateNotebookOptions {
  runtime?: RuntimeKind;
  workingDir?: string;
  socketPath?: string;
  peerLabel?: string;
  description?: string;
  dependencies?: string[];
  packageManager?: PackageManagerType;
  environmentMode?: CreateNotebookEnvironmentModeType;
  localEnvironment?: LocalEnvironmentOptions;
}

export interface OpenNotebookOptions {
  socketPath?: string;
  peerLabel?: string;
  description?: string;
}

export interface InitializeEnvironmentYmlOptions {
  /** Existing absolute directory the local host is authorized to write. */
  directory: string;
  /** Optional name containing only letters, numbers, '.', '_' and '-'. */
  name?: string;
  /** Conda match specs. Pip subsections are not supported by this initializer. */
  dependencies: string[];
  /** Python version constraint, e.g. "3.12" or ">=3.11,<3.13". */
  python?: string;
  /** At least one channel, in priority order. No channels are inferred. */
  channels: string[];
}

export interface ParquetColumnInfo {
  name: string;
  dataType: string;
  nullCount: number;
  statsJson: string;
}

export interface ParquetRowPage {
  columns: string[];
  rows: string[][];
  totalRows: number;
  offset: number;
}

export interface ParquetSummaryResult {
  numRows: number;
  numBytes: number;
  columns: ParquetColumnInfo[];
}

export type TableRowPage = ParquetRowPage;
export type TableSummaryResult = ParquetSummaryResult;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const binding = require("./binding.cjs") as NativeBinding;

// Forward native exports that are not wrapped or re-exported below, including
// optional exports or test-double fields.
const OVERRIDDEN_EXPORTS = new Set([
  "Session",
  "NativeSession",
  "createNotebook",
  "openNotebook",
  "openNotebookPath",
  "RelaySession",
  "createRelay",
  "openRelayPath",
  "connectRelay",
  "queryDaemonInfo",
  "defaultSocketPath",
  "socketPathForChannel",
]);
for (const [key, value] of Object.entries(binding)) {
  if (!OVERRIDDEN_EXPORTS.has(key)) {
    (exports as Record<string, unknown>)[key] = value;
  }
}

export const PackageManager: {
  readonly Uv: "uv";
  readonly Conda: "conda";
  readonly Pixi: "pixi";
} = binding.PackageManager;
export type PackageManager = PackageManagerType;

export const CreateNotebookEnvironmentMode: {
  readonly Auto: "auto";
  readonly Project: "project";
  readonly Notebook: "notebook";
} = binding.CreateNotebookEnvironmentMode;
export type CreateNotebookEnvironmentMode = CreateNotebookEnvironmentModeType;

/**
 * Return null if host telemetry is unsupported or the capability probe is unavailable.
 * Permission defaults to denied.
 * Keep the handle alive while active and await close() when finished. Garbage collection
 * terminates its socket without awaiting revocation. The handle never reconnects.
 * Older native binaries omit this export; feature-detect it when supporting those binaries.
 */
export const openTelemetryRegistration: (
  options: OpenTelemetryRegistrationOptions,
) => Promise<TelemetryRegistration | null> = binding.openTelemetryRegistration;

/**
 * Open a persistent in-memory `Handshake::EnvironmentHost` lease on `runtimed`.
 * Dropping or closing the handle ends the lease so standalone `runtimed` falls back
 * to `"standalone"` / `"default"`. Returns null if unsupported by the daemon.
 */
export const openEnvironmentHostRegistration: (
  options: OpenEnvironmentHostRegistrationOptions,
) => Promise<EnvironmentHostRegistration | null> = binding.openEnvironmentHostRegistration;

/**
 * Explicitly create environment.yml using the local host's filesystem authority.
 * Returns its filesystem-canonical absolute path. Rejects existing files/symlinks.
 * Checks for environment.yaml first; hosts must coordinate other writers of it.
 * Does not install packages, approve trust, contact a daemon or change a kernel.
 */
export const initializeEnvironmentYml: (
  options: InitializeEnvironmentYmlOptions,
) => Promise<string> = binding.initializeEnvironmentYml;

export const getExecutionResult: (
  executionId: string,
  options?: { socketPath?: string },
) => Promise<CellResult> = binding.getExecutionResult;

export const blobStorePath: (socketPath?: string | null) => string | null = binding.blobStorePath;
export const resolveBlobPath: (hash: string, socketPath?: string | null) => string | null =
  binding.resolveBlobPath;

export const readParquetFile: (filePath: string, offset: number, limit: number) => ParquetRowPage =
  binding.readParquetFile;
export const readArrowFile: (filePath: string, offset: number, limit: number) => ParquetRowPage =
  binding.readArrowFile;
export const readArrowChunks: (
  filePaths: string[],
  offset: number,
  limit: number,
) => ParquetRowPage = binding.readArrowChunks;
export const summarizeParquetFile: (filePath: string) => ParquetSummaryResult =
  binding.summarizeParquetFile;
export const summarizeArrowFile: (filePath: string) => ParquetSummaryResult =
  binding.summarizeArrowFile;
export const summarizeArrowChunks: (filePaths: string[]) => ParquetSummaryResult =
  binding.summarizeArrowChunks;

export async function createNotebook(options?: CreateNotebookOptions): Promise<Session> {
  return new Session(await binding.createNotebook(options));
}

export async function openNotebook(
  notebookId: string,
  options?: OpenNotebookOptions,
): Promise<Session> {
  return new Session(await binding.openNotebook(notebookId, options));
}

export async function openNotebookPath(
  path: string,
  options?: OpenNotebookOptions,
): Promise<Session> {
  return new Session(await binding.openNotebookPath(path, options));
}

export const NativeSession: unknown = binding.Session;

export {
  RelaySession,
  Session,
  connectRelay,
  createRelay,
  defaultSocketPath,
  openRelayPath,
  queryDaemonInfo,
  socketPathForChannel,
};
