import type { CreateRelayOptions, DaemonInfo, OpenRelayOptions, QueryDaemonOptions } from "./relay";
import type { NativeRelaySession } from "./relay-session";
import type { CellResult, NativeSessionHandle } from "./session";
import type {
  CreateNotebookOptions,
  EnvironmentHostRegistration,
  InitializeEnvironmentYmlOptions,
  OpenEnvironmentHostRegistrationOptions,
  OpenNotebookOptions,
  OpenTelemetryRegistrationOptions,
  ParquetRowPage,
  ParquetSummaryResult,
  TelemetryRegistration,
} from "./index";

export interface NativeRelayBinding {
  createRelay(options?: CreateRelayOptions): Promise<NativeRelaySession>;
  openRelayPath(path: string, options?: OpenRelayOptions): Promise<NativeRelaySession>;
  connectRelay(notebookId: string, options?: OpenRelayOptions): Promise<NativeRelaySession>;
  queryDaemonInfo(options?: QueryDaemonOptions): Promise<DaemonInfo | null>;
  defaultSocketPath(): string;
  socketPathForChannel(channel: "stable" | "nightly"): string;
}

export interface NativeBinding extends NativeRelayBinding {
  Session: unknown;
  PackageManager: {
    readonly Uv: "uv";
    readonly Conda: "conda";
    readonly Pixi: "pixi";
  };
  CreateNotebookEnvironmentMode: {
    readonly Auto: "auto";
    readonly Project: "project";
    readonly Notebook: "notebook";
  };
  createNotebook(options?: CreateNotebookOptions): Promise<NativeSessionHandle>;
  openNotebook(notebookId: string, options?: OpenNotebookOptions): Promise<NativeSessionHandle>;
  openNotebookPath(path: string, options?: OpenNotebookOptions): Promise<NativeSessionHandle>;
  openTelemetryRegistration(
    options: OpenTelemetryRegistrationOptions,
  ): Promise<TelemetryRegistration | null>;
  openEnvironmentHostRegistration(
    options: OpenEnvironmentHostRegistrationOptions,
  ): Promise<EnvironmentHostRegistration | null>;
  initializeEnvironmentYml(options: InitializeEnvironmentYmlOptions): Promise<string>;
  getExecutionResult(executionId: string, options?: { socketPath?: string }): Promise<CellResult>;
  blobStorePath(socketPath?: string | null): string | null;
  resolveBlobPath(hash: string, socketPath?: string | null): string | null;
  readParquetFile(filePath: string, offset: number, limit: number): ParquetRowPage;
  readArrowFile(filePath: string, offset: number, limit: number): ParquetRowPage;
  readArrowChunks(filePaths: string[], offset: number, limit: number): ParquetRowPage;
  summarizeParquetFile(filePath: string): ParquetSummaryResult;
  summarizeArrowFile(filePath: string): ParquetSummaryResult;
  summarizeArrowChunks(filePaths: string[]): ParquetSummaryResult;
}
