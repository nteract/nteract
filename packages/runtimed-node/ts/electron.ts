export const ELECTRON_HOST_PROTOCOL_VERSION = 1 as const;

export type ConnectionStatus = "connecting" | "online" | "offline" | "reconnecting";

export type ElectronHostNativeTheme = "light" | "dark" | "system";
export type ElectronHostUpdateStatus =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "ready"
  | "unavailable"
  | "error";

export interface ElectronHostUpdaterState {
  status: ElectronHostUpdateStatus;
  version: string | null;
  error: string | null;
}

export type CondaEnvironmentSetupReason =
  | "CondaEnvYmlMissing"
  | "HostCondaSetupRequired"
  | "MissingIpykernel"
  | "CondaHostManaged";

export interface CondaEnvironmentSetupRequest {
  reason: CondaEnvironmentSetupReason;
  workingDirectory?: string;
  ymlPath?: string;
  /**
   * Name to build the environment under. The daemon looks this name up on the
   * next launch, so an `environment.yml` without `name:` or `prefix:` needs it.
   */
  envName?: string;
  prefix?: string;
  channels?: string[];
  dependencies?: string[];
  /** Python version constraint declared by the notebook or environment.yml. */
  python?: string;
}

export interface CondaEnvironmentSetupResult {
  accepted: boolean;
}

export interface ElectronHostMethodMap {
  "daemon.isConnected": { params: undefined; result: boolean };
  "daemon.reconnect": { params: { force?: boolean }; result: void };
  "daemon.getInfo": { params: undefined; result: unknown | null };
  "daemon.getReadyInfo": { params: undefined; result: unknown | null };
  "relay.prepareSync": { params: { generation?: number }; result: void };
  "relay.notifySyncReady": { params: { generation?: number }; result: void };
  "blobs.getPort": { params: undefined; result: number };
  "deps.checkTyposquats": { params: { packages: string[] }; result: unknown[] };
  "notebook.applyPathChanged": { params: { path: string }; result: void };
  "notebook.getDefaultSaveDirectory": { params: undefined; result: string };
  "notebook.openInNewWindow": { params: { path: string }; result: void };
  "notebook.openHostedInNewWindow": { params: { url: string }; result: void };
  "notebook.cloneToEphemeral": { params: undefined; result: string };
  "window.getTitle": { params: undefined; result: string };
  "window.setTitle": { params: { title: string }; result: void };
  "window.setTheme": { params: { theme: ElectronHostNativeTheme }; result: void };
  "system.getGitInfo": { params: undefined; result: unknown | null };
  "system.getUsername": { params: undefined; result: string };
  "system.getFontFamilies": { params: undefined; result: string[] };
  "dialog.openFile": { params: unknown; result: string | null };
  "dialog.saveFile": { params: unknown; result: string | null };
  "externalLinks.open": { params: { url: string }; result: void };
  "updater.check": { params: undefined; result: ElectronHostUpdaterState };
  "updater.beginUpgrade": { params: undefined; result: void };
  "settings.openWindow": { params: undefined; result: void };
  "settings.getSynced": { params: undefined; result: Record<string, unknown> };
  "settings.setSynced": { params: { key: string; value: unknown }; result: void };
  "settings.rotateInstallId": { params: undefined; result: string };
  "conda.requestEnvironmentSetup": {
    params: CondaEnvironmentSetupRequest;
    result: CondaEnvironmentSetupResult;
  };
}

export type ElectronHostMethod = keyof ElectronHostMethodMap;

export const ELECTRON_HOST_METHODS: readonly ElectronHostMethod[] = Object.freeze([
  "daemon.isConnected",
  "daemon.reconnect",
  "daemon.getInfo",
  "daemon.getReadyInfo",
  "relay.prepareSync",
  "relay.notifySyncReady",
  "blobs.getPort",
  "deps.checkTyposquats",
  "notebook.applyPathChanged",
  "notebook.getDefaultSaveDirectory",
  "notebook.openInNewWindow",
  "notebook.openHostedInNewWindow",
  "notebook.cloneToEphemeral",
  "window.getTitle",
  "window.setTitle",
  "window.setTheme",
  "system.getGitInfo",
  "system.getUsername",
  "system.getFontFamilies",
  "dialog.openFile",
  "dialog.saveFile",
  "externalLinks.open",
  "updater.check",
  "updater.beginUpgrade",
  "settings.openWindow",
  "settings.getSynced",
  "settings.setSynced",
  "settings.rotateInstallId",
  "conda.requestEnvironmentSetup",
]);

export type ElectronHostMethodParams<M extends ElectronHostMethod> =
  ElectronHostMethodMap[M]["params"];
export type ElectronHostMethodResult<M extends ElectronHostMethod> =
  ElectronHostMethodMap[M]["result"];

export type ElectronHostNotification =
  | { method: "log.debug"; params: { message: string } }
  | { method: "log.info"; params: { message: string } }
  | { method: "log.warn"; params: { message: string } }
  | { method: "log.error"; params: { message: string } };

export interface ElectronHostEventMap {
  "daemon.ready": unknown;
  "daemon.progress": unknown;
  "daemon.disconnected": undefined;
  "daemon.unavailable": unknown;
  "transport.status": ConnectionStatus;
  "window.focusChanged": boolean;
  "updater.changed": ElectronHostUpdaterState;
  "settings.changed": Record<string, unknown>;
  command: { id: string; payload: unknown };
}

export interface ElectronMainPort {
  postMessage(message: unknown): void;
  on(event: "message", listener: (event: { data: unknown }) => void): this;
  on(event: "close", listener: () => void): this;
  off(event: "message", listener: (event: { data: unknown }) => void): this;
  off(event: "close", listener: () => void): this;
  start(): void;
  close(): void;
}

/** Structural RelaySession surface; accepts @runtimed/node/relay sessions and test doubles. */
export interface ElectronRelaySession {
  send(frame: Uint8Array | ArrayBuffer): Promise<void>;
  onFrame(listener: (frame: Uint8Array) => void): () => void;
  onClose(listener: () => void): () => void;
  close(): Promise<void>;
}

export interface ElectronNotebookHostHandler {
  invoke<M extends ElectronHostMethod>(
    method: M,
    params: ElectronHostMethodParams<M>,
  ): Promise<ElectronHostMethodResult<M>> | ElectronHostMethodResult<M>;
  notify?(notification: ElectronHostNotification): void;
}

export interface ElectronNotebookHostServer {
  emit<E extends keyof ElectronHostEventMap>(event: E, payload: ElectronHostEventMap[E]): void;
  close(): Promise<void>;
}

const HOST_METHODS = new Set<string>(ELECTRON_HOST_METHODS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isElectronHostMethod(value: unknown): value is ElectronHostMethod {
  return typeof value === "string" && HOST_METHODS.has(value);
}

function normalizeFrame(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Array.isArray(value) && value.every((part) => Number.isInteger(part))) {
    return new Uint8Array(value);
  }
  return null;
}

function isHostNotification(value: unknown): value is ElectronHostNotification {
  if (!isRecord(value) || !isRecord(value.params) || typeof value.params.message !== "string") {
    return false;
  }
  return ["log.debug", "log.info", "log.warn", "log.error"].includes(String(value.method));
}

/**
 * Attach an authorized RelaySession and an allowlisted host handler to one
 * MessagePortMain. This opens no listener and never exposes the daemon socket.
 */
export function serveElectronNotebookHost(options: {
  port: ElectronMainPort;
  relay: ElectronRelaySession;
  handler: ElectronNotebookHostHandler;
}): ElectronNotebookHostServer {
  let closed = false;
  let relayClosed = false;

  const emitEvent = <E extends keyof ElectronHostEventMap>(
    event: E,
    payload: ElectronHostEventMap[E],
  ): void => {
    if (!closed) options.port.postMessage({ type: "nteract:host-event", event, payload });
  };

  const sendResponse = (
    id: string,
    response: { ok: true; value: unknown } | { ok: false; error: string },
  ): void => {
    if (!closed) options.port.postMessage({ type: "nteract:host-response", id, ...response });
  };

  const server: ElectronNotebookHostServer = {
    emit: emitEvent,
    async close() {
      if (closed) return;
      closed = true;
      options.port.off("message", onPortMessage);
      options.port.off("close", onPortClose);
      unlistenFrame();
      unlistenClose();
      options.port.close();
      await options.relay.close();
    },
  };

  const closeBestEffort = () => {
    void server.close().catch(() => {});
  };

  const onPortMessage = (event: { data: unknown }) => {
    if (closed || !isRecord(event.data)) return;
    const message = event.data;

    if (message.type === "nteract:frame") {
      const frame = normalizeFrame(message.frame);
      if (frame) {
        void options.relay.send(frame).catch(() => {
          emitEvent("transport.status", "offline");
          closeBestEffort();
        });
      }
      return;
    }

    if (message.type === "nteract:host-notification") {
      if (isHostNotification(message.notification)) options.handler.notify?.(message.notification);
      return;
    }

    if (
      message.type !== "nteract:host-request" ||
      typeof message.id !== "string" ||
      !isElectronHostMethod(message.method)
    ) {
      return;
    }

    const requestId = message.id;
    const method = message.method;
    void Promise.resolve(
      options.handler.invoke(method, message.params as ElectronHostMethodParams<typeof method>),
    ).then(
      (value) => sendResponse(requestId, { ok: true, value }),
      (error: unknown) =>
        sendResponse(requestId, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }),
    );
  };

  const onPortClose = () => {
    closeBestEffort();
  };

  const unlistenFrame = options.relay.onFrame((frame) => {
    if (!closed) options.port.postMessage({ type: "nteract:frame", frame: Uint8Array.from(frame) });
  });
  const unlistenClose = options.relay.onClose(() => {
    relayClosed = true;
    emitEvent("transport.status", "offline");
    // Keep the capability port alive: Electron hosts may replace the native
    // relay when the renderer invokes daemon.reconnect over this same port.
  });

  options.port.on("message", onPortMessage);
  options.port.on("close", onPortClose);
  options.port.start();
  emitEvent("transport.status", relayClosed ? "offline" : "online");
  return server;
}
