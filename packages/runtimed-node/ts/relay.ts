import type { NativeRelayBinding } from "./binding-types";
import {
  RelaySession,
  type CommentsNotebookRef,
  type LocalEnvironmentOptions,
  type LocalEnvironmentStatus,
  type RelayFrame,
  type RelayInfo,
} from "./relay-session";

export { RelaySession };
export type {
  CommentsNotebookRef,
  LocalEnvironmentOptions,
  LocalEnvironmentStatus,
  RelayFrame,
  RelayInfo,
};

export type RuntimeKind = "python" | "deno" | (string & {});
export type PackageManager = "uv" | "conda" | "pixi";
export type CreateNotebookEnvironmentMode = "auto" | "project" | "notebook";

export interface CreateRelayOptions {
  runtime?: RuntimeKind;
  workingDir?: string;
  socketPath?: string;
  notebookId?: string;
  peerLabel?: string;
  description?: string;
  ephemeral?: boolean;
  dependencies?: string[];
  packageManager?: PackageManager;
  environmentMode?: CreateNotebookEnvironmentMode;
  /**
   * Existing Conda prefix (absolute, with Python and ipykernel) to use instead
   * of the prewarmed fallback. Inline deps, PEP 723, a captured env, and a
   * trusted project file still win. The daemon never deletes the prefix.
   */
  localEnvironment?: LocalEnvironmentOptions;
}

export interface OpenRelayOptions {
  socketPath?: string;
  peerLabel?: string;
  description?: string;
}

export interface QueryDaemonOptions {
  socketPath?: string;
}

export interface DaemonInfo {
  version: string;
  /** Protocol support only. Missing on older native bindings; treat missing as false. */
  hostTelemetry?: boolean;
  /** Daemon rollout/process emission gate, not user consent or host permission. */
  hostTelemetryEnabled?: boolean;
  protocolVersion: number;
  /** Zero means the daemon predates semantic API version reporting. */
  daemonApiVersion: number;
  /** Shared Rust compatibility diagnostic; absent when supported by this client. */
  compatibilityError?: string;
  socketPath: string;
  isDevMode: boolean;
  blobPort?: number;
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const binding = require("./binding.cjs") as NativeRelayBinding;

export async function createRelay(options?: CreateRelayOptions): Promise<RelaySession> {
  return new RelaySession(await binding.createRelay(options));
}

export async function openRelayPath(
  path: string,
  options?: OpenRelayOptions,
): Promise<RelaySession> {
  return new RelaySession(await binding.openRelayPath(path, options));
}

/** Operator connection: the embedding host must authorize notebookId before calling. */
export async function connectRelay(
  notebookId: string,
  options?: OpenRelayOptions,
): Promise<RelaySession> {
  return new RelaySession(await binding.connectRelay(notebookId, options));
}

/**
 * Return null when metadata is unavailable. A responding incompatible daemon
 * returns metadata with compatibilityError. This probe does not authenticate
 * a process or guarantee compatibility of a later notebook connection.
 */
export async function queryDaemonInfo(options?: QueryDaemonOptions): Promise<DaemonInfo | null> {
  return binding.queryDaemonInfo(options);
}

/** Resolve the daemon endpoint selected by the runtimed environment. */
export const defaultSocketPath: () => string = binding.defaultSocketPath;

/** Resolve a stable or nightly daemon endpoint independently of this package's build channel. */
export const socketPathForChannel: (channel: "stable" | "nightly") => string =
  binding.socketPathForChannel;
