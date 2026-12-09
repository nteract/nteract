// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const capturedInvokes: Array<{ cmd: string; args: unknown }> = [];
const capturedListens: Array<{ event: string; cb: (ev: { payload: unknown }) => void }> = [];
const mockUnlisten = vi.fn();
let reconnectPromiseOverride: Promise<unknown> | null = null;
let unavailablePromiseOverride: Promise<unknown> | null = null;

vi.mock("@tauri-apps/api/core", () => ({
  Channel: class Channel<T = unknown> {
    onmessage: (payload: T) => void;

    constructor(onmessage?: (payload: T) => void) {
      this.onmessage = onmessage ?? (() => {});
    }
  },
  invoke: vi.fn((cmd: string, args?: unknown) => {
    capturedInvokes.push({ cmd, args });
    // Shape-of-return for the commands the tests hit:
    switch (cmd) {
      case "is_daemon_connected":
        return Promise.resolve(true);
      case "reconnect_to_daemon":
        return reconnectPromiseOverride ?? Promise.resolve(undefined);
      case "get_git_info":
        return Promise.resolve({ branch: "main", commit: "abc", description: null });
      case "get_daemon_info":
        return Promise.resolve({
          version: "2.2.0",
          socket_path: "/tmp/sock",
          is_dev_mode: true,
        });
      case "get_blob_port":
        return Promise.resolve(12345);
      case "check_typosquats":
        return Promise.resolve([]);
      case "get_username":
        return Promise.resolve("kyle");
      case "list_font_families":
        return Promise.resolve(["Fraunces", "Georgia"]);
      case "get_daemon_ready_info":
        return Promise.resolve({
          notebook_id: "nb-1",
          relay_generation: 3,
          cell_count: 2,
          needs_trust_approval: false,
          ephemeral: true,
          notebook_path: null,
          runtime: "python",
          comments_doc_id: "comments:local-room:nb-1",
          comments_notebook_ref: { kind: "local_room", room_id: "nb-1" },
        });
      case "get_daemon_unavailable_info":
        return unavailablePromiseOverride ?? Promise.resolve(null);
      case "get_default_save_directory":
        return Promise.resolve("/tmp/notebooks");
      case "clone_notebook_to_ephemeral":
        return Promise.resolve("clone-1");
      case "get_synced_settings":
        return Promise.resolve({ theme: "system", color_theme: "classic" });
      case "rotate_install_id":
        return Promise.resolve("install-2");
      default:
        return Promise.resolve(undefined);
    }
  }),
  isTauri: () => false,
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    listen: vi.fn(async (event: string, cb: (ev: { payload: unknown }) => void) => {
      capturedListens.push({ event, cb });
      return mockUnlisten;
    }),
    setZoom: vi.fn(),
  }),
}));

const mockWindowUnlisten = vi.fn();
let capturedFocusCb: ((ev: { payload: boolean }) => void) | null = null;
let mockWindowTitle = "notebook";
let mockWindowTheme: "light" | "dark" | null = null;

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    title: vi.fn(async () => mockWindowTitle),
    setTitle: vi.fn(async (t: string) => {
      mockWindowTitle = t;
    }),
    setTheme: vi.fn(async (theme: "light" | "dark" | null) => {
      mockWindowTheme = theme;
    }),
    onFocusChanged: vi.fn(async (cb: (ev: { payload: boolean }) => void) => {
      capturedFocusCb = cb;
      return mockWindowUnlisten;
    }),
  }),
}));

const pluginLogCalls: Array<{ level: string; message: string }> = [];

vi.mock("@tauri-apps/plugin-log", () => ({
  attachConsole: vi.fn(async () => () => {}),
  debug: vi.fn(async (message: string) => {
    pluginLogCalls.push({ level: "debug", message });
  }),
  info: vi.fn(async (message: string) => {
    pluginLogCalls.push({ level: "info", message });
  }),
  warn: vi.fn(async (message: string) => {
    pluginLogCalls.push({ level: "warn", message });
  }),
  error: vi.fn(async (message: string) => {
    pluginLogCalls.push({ level: "error", message });
  }),
}));

const capturedDialogCalls: Array<{ kind: "open" | "save"; opts: unknown }> = [];
let openDialogResult: string | string[] | null = null;
let saveDialogResult: string | null = null;

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(async (opts?: unknown) => {
    capturedDialogCalls.push({ kind: "open", opts });
    return openDialogResult;
  }),
  save: vi.fn(async (opts?: unknown) => {
    capturedDialogCalls.push({ kind: "save", opts });
    return saveDialogResult;
  }),
}));

const capturedShellOpens: string[] = [];

vi.mock("@tauri-apps/plugin-shell", () => ({
  open: vi.fn(async (url: string) => {
    capturedShellOpens.push(url);
  }),
}));

let updateCheckResult: { version: string } | null = null;
let updateCheckCount = 0;

vi.mock("@tauri-apps/plugin-updater", () => ({
  check: vi.fn(async () => {
    updateCheckCount++;
    return updateCheckResult;
  }),
}));

import { EMPTY } from "rxjs";
import type { NotebookTransport } from "runtimed";
import { createTauriHost } from "../src/tauri";

/** Minimal NotebookTransport double — just enough to satisfy the type. */
const stubTransport: NotebookTransport = {
  connected: true,
  connectionStatus$: EMPTY,
  sendFrame: vi.fn(),
  onFrame: vi.fn(() => () => {}),
  sendRequest: vi.fn(),
  sendTypedRequest: vi.fn(),
  disconnect: vi.fn(),
};

beforeEach(() => {
  capturedInvokes.length = 0;
  capturedListens.length = 0;
  pluginLogCalls.length = 0;
  capturedDialogCalls.length = 0;
  capturedShellOpens.length = 0;
  openDialogResult = null;
  saveDialogResult = null;
  updateCheckResult = null;
  updateCheckCount = 0;
  reconnectPromiseOverride = null;
  unavailablePromiseOverride = null;
  mockUnlisten.mockReset();
  mockWindowUnlisten.mockReset();
  vi.mocked(stubTransport.sendRequest).mockReset();
  capturedFocusCb = null;
  mockWindowTitle = "notebook";
  mockWindowTheme = null;
});

describe("createTauriHost()", () => {
  it("exposes the transport instance unchanged", () => {
    const host = createTauriHost({ transport: stubTransport });
    expect(host.transport).toBe(stubTransport);
    expect(host.name).toBe("tauri");
  });

  it("routes daemon.isConnected to is_daemon_connected", async () => {
    const host = createTauriHost({ transport: stubTransport });
    await expect(host.daemon.isConnected()).resolves.toBe(true);
    expect(capturedInvokes.at(-1)?.cmd).toBe("is_daemon_connected");
  });

  it("routes daemon.reconnect to reconnect_to_daemon", async () => {
    const host = createTauriHost({ transport: stubTransport });
    await host.daemon.reconnect();
    expect(capturedInvokes.at(-1)?.cmd).toBe("reconnect_to_daemon");
    expect(capturedInvokes.at(-1)?.args).toEqual({ force: false });
  });

  it("passes force through daemon.reconnect for stuck relay recovery", async () => {
    const host = createTauriHost({ transport: stubTransport });
    await host.daemon.reconnect({ force: true });
    expect(capturedInvokes.at(-1)).toEqual({
      cmd: "reconnect_to_daemon",
      args: { force: true },
    });
  });

  it("routes daemon.repair to the sidecar-owned repair command", async () => {
    const host = createTauriHost({ transport: stubTransport });
    await host.daemon.repair?.();
    expect(capturedInvokes.at(-1)?.cmd).toBe("repair_daemon");
  });

  it("queues a forced reconnect behind an in-flight non-forced reconnect", async () => {
    const host = createTauriHost({ transport: stubTransport });
    let resolveReconnect!: () => void;
    reconnectPromiseOverride = new Promise((resolve) => {
      resolveReconnect = () => resolve(undefined);
    });

    const nonForced = host.daemon.reconnect();
    await Promise.resolve();
    const forced = host.daemon.reconnect({ force: true });
    await Promise.resolve();

    expect(capturedInvokes.filter((x) => x.cmd === "reconnect_to_daemon")).toEqual([
      {
        cmd: "reconnect_to_daemon",
        args: { force: false },
      },
    ]);

    reconnectPromiseOverride = null;
    resolveReconnect();
    await Promise.all([nonForced, forced]);

    expect(capturedInvokes.filter((x) => x.cmd === "reconnect_to_daemon")).toEqual([
      {
        cmd: "reconnect_to_daemon",
        args: { force: false },
      },
      {
        cmd: "reconnect_to_daemon",
        args: { force: true },
      },
    ]);
  });

  it("routes daemon.getInfo to get_daemon_info and passes the payload through", async () => {
    const host = createTauriHost({ transport: stubTransport });
    const info = await host.daemon.getInfo();
    expect(info).toEqual({
      version: "2.2.0",
      socket_path: "/tmp/sock",
      is_dev_mode: true,
    });
    expect(capturedInvokes.at(-1)?.cmd).toBe("get_daemon_info");
  });

  it("routes daemon.getReadyInfo to get_daemon_ready_info and passes ephemeral + path through", async () => {
    const host = createTauriHost({ transport: stubTransport });
    const info = await host.daemon.getReadyInfo();
    expect(capturedInvokes.at(-1)?.cmd).toBe("get_daemon_ready_info");
    expect(info?.ephemeral).toBe(true);
    expect(info?.notebook_path).toBe(null);
    expect(info?.runtime).toBe("python");
  });

  it("routes blobs.port to get_blob_port", async () => {
    const host = createTauriHost({ transport: stubTransport });
    await expect(host.blobs.port()).resolves.toBe(12345);
    expect(capturedInvokes.at(-1)?.cmd).toBe("get_blob_port");

    const resolver = await host.blobs.resolver();
    expect(resolver.port).toBe(12345);
    expect(resolver.url({ blob: "abc123" })).toBe("http://127.0.0.1:12345/blob/abc123");
  });

  it("routes trust.approve through the notebook transport", async () => {
    const host = createTauriHost({ transport: stubTransport });
    vi.mocked(stubTransport.sendRequest).mockResolvedValueOnce({ result: "ok" });

    await expect(
      host.trust.approve({ observedHeads: ["head-a"], reviewedPep723Dependencies: ["numpy"] }),
    ).resolves.toBeUndefined();

    expect(stubTransport.sendRequest).toHaveBeenCalledWith({
      type: "approve_trust",
      include_pep723: true,
      observed_heads: ["head-a"],
      reviewed_pep723_dependencies: ["numpy"],
    });
  });

  it("surfaces daemon trust approval guard rejections", async () => {
    const host = createTauriHost({ transport: stubTransport });
    vi.mocked(stubTransport.sendRequest).mockResolvedValueOnce({
      result: "guard_rejected",
      reason: "Dependencies changed while the trust dialog was open.",
    });

    await expect(host.trust.approve({ observedHeads: ["stale-head"] })).rejects.toThrow(
      "Dependencies changed while the trust dialog was open.",
    );
  });

  it("routes deps.checkTyposquats to check_typosquats (not trust)", async () => {
    const host = createTauriHost({ transport: stubTransport });
    await host.deps.checkTyposquats(["requestz"]);
    const typosquat = capturedInvokes.find((x) => x.cmd === "check_typosquats");
    expect(typosquat?.args).toEqual({ packages: ["requestz"] });
  });

  it("routes notebook.applyPathChanged to apply_path_changed", async () => {
    const host = createTauriHost({ transport: stubTransport });
    await host.notebook.applyPathChanged("/tmp/nb.ipynb");
    expect(capturedInvokes.map((x) => x.cmd)).toEqual(["apply_path_changed"]);
    expect(capturedInvokes[0].args).toEqual({ path: "/tmp/nb.ipynb" });
  });

  it("routes notebook file/window operations through host commands", async () => {
    const host = createTauriHost({ transport: stubTransport });
    await expect(host.notebook.getDefaultSaveDirectory()).resolves.toBe("/tmp/notebooks");
    await host.notebook.saveAs("/tmp/notebooks/a.ipynb");
    await host.notebook.openInNewWindow("/tmp/notebooks/a.ipynb");
    await host.notebook.openHostedInNewWindow("https://notebooks.example.com/n/cloud-123");
    await expect(host.notebook.cloneToEphemeral()).resolves.toBe("clone-1");

    expect(capturedInvokes.map((x) => x.cmd)).toEqual([
      "get_default_save_directory",
      "save_notebook_as",
      "open_notebook_in_new_window",
      "open_hosted_notebook_in_new_window",
      "clone_notebook_to_ephemeral",
    ]);
    expect(capturedInvokes[1].args).toEqual({ path: "/tmp/notebooks/a.ipynb" });
    expect(capturedInvokes[2].args).toEqual({ path: "/tmp/notebooks/a.ipynb" });
    expect(capturedInvokes[3].args).toEqual({ url: "https://notebooks.example.com/n/cloud-123" });
  });

  it("system methods route to the correct commands", async () => {
    const host = createTauriHost({ transport: stubTransport });
    await expect(host.system.getGitInfo()).resolves.toEqual({
      branch: "main",
      commit: "abc",
      description: null,
    });
    await expect(host.system.getUsername()).resolves.toBe("kyle");
    await expect(host.system.getFontFamilies()).resolves.toEqual(["Fraunces", "Georgia"]);
    expect(capturedInvokes.map((x) => x.cmd)).toEqual([
      "get_git_info",
      "get_username",
      "list_font_families",
    ]);
  });

  it("daemonEvents.onReady subscribes to 'daemon:ready' and returns a working unlisten", async () => {
    const host = createTauriHost({ transport: stubTransport });
    // Reset the unlisten mock after construction — the menu bridge wires up
    // many listeners whose disposers also share mockUnlisten. We only care
    // about the daemon-ready listener this test installed.
    mockUnlisten.mockClear();
    const received: unknown[] = [];
    const unlisten = host.daemonEvents.onReady((p) => received.push(p));
    // Flush the listen() promise so the callback is registered.
    await Promise.resolve();
    // Two listeners share this event: the host-level reconnect-governor
    // listener installed at construction (payload-ignoring) and the one this
    // test installed. A real Tauri event fires every registered callback.
    const entries = capturedListens.filter((x) => x.event === "daemon:ready");
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) entry.cb({ payload: { runtime: "python" } });
    expect(received).toContainEqual({ runtime: "python" });
    unlisten();
    await Promise.resolve();
    expect(mockUnlisten).toHaveBeenCalledTimes(1);
  });

  it("daemonEvents.onReadyLive subscribes without cached backfill", async () => {
    const host = createTauriHost({ transport: stubTransport });
    const received: unknown[] = [];
    host.daemonEvents.onReadyLive((p) => received.push(p));
    await Promise.resolve();
    await Promise.resolve();
    expect(capturedInvokes.map((x) => x.cmd)).not.toContain("get_daemon_ready_info");

    // Fire every daemon:ready listener (the reconnect governor holds one
    // too); only the subscriber this test installed records the payload.
    const entries = capturedListens.filter((x) => x.event === "daemon:ready");
    for (const entry of entries) entry.cb({ payload: { runtime: "python" } });
    expect(received).toEqual([{ runtime: "python" }]);
  });

  it("daemonEvents.onReady also backfills cached payload from get_daemon_ready_info", async () => {
    const host = createTauriHost({ transport: stubTransport });
    const received: unknown[] = [];
    host.daemonEvents.onReady((p) => received.push(p));
    // Let both the listen() promise and the get_daemon_ready_info invoke
    // settle. Two awaits covers the two-step promise chain inside onReady.
    await Promise.resolve();
    await Promise.resolve();
    // Mock returns the canned ready info (ephemeral=true, runtime=python).
    expect(received).toContainEqual({
      notebook_id: "nb-1",
      relay_generation: 3,
      cell_count: 2,
      needs_trust_approval: false,
      ephemeral: true,
      notebook_path: null,
      runtime: "python",
      comments_doc_id: "comments:local-room:nb-1",
      comments_notebook_ref: { kind: "local_room", room_id: "nb-1" },
    });
  });

  it("daemonEvents.onReady drops the cached backfill when unlistened before resolution", async () => {
    const host = createTauriHost({ transport: stubTransport });
    const received: unknown[] = [];
    const unlisten = host.daemonEvents.onReady((p) => received.push(p));
    // Unlisten BEFORE any promises resolve. StrictMode's double-mount
    // dispose exercises exactly this timing.
    unlisten();
    await Promise.resolve();
    await Promise.resolve();
    expect(received).toEqual([]);
  });

  it("daemonEvents.onReady ignores live emissions after unlisten", async () => {
    const host = createTauriHost({ transport: stubTransport });
    const received: unknown[] = [];
    const unlisten = host.daemonEvents.onReady((p) => received.push(p));
    // Let both the cache backfill and listen() promise settle before the
    // interesting part of the test.
    await Promise.resolve();
    await Promise.resolve();
    const entry = capturedListens.find((x) => x.event === "daemon:ready");
    // Reset before testing post-unlisten behavior specifically.
    const countBefore = received.length;
    unlisten();
    // Simulate a late live emission (Tauri-side unlisten hasn't been
    // processed yet). The JS-side wrapper must gate on `cancelled`.
    entry?.cb({ payload: { runtime: "deno" } });
    expect(received.length).toBe(countBefore);
  });

  const refusal = {
    reason: "attachment_failed",
    message: "sync connect (attach): notebook room does not exist",
    guidance: "The requested notebook was not opened.",
  };

  it("onUnavailable backfills the original refusal for a late subscriber", async () => {
    unavailablePromiseOverride = Promise.resolve(refusal);
    const host = createTauriHost({ transport: stubTransport });
    const received: unknown[] = [];
    host.daemonEvents.onUnavailable((payload) => received.push(payload));
    await Promise.resolve();
    await Promise.resolve();
    expect(capturedInvokes.map((x) => x.cmd)).toContain("get_daemon_unavailable_info");
    expect(received).toEqual([refusal]);
  });

  it("onUnavailable stays silent without a cached refusal", async () => {
    const host = createTauriHost({ transport: stubTransport });
    const cb = vi.fn();
    host.daemonEvents.onUnavailable(cb);
    await Promise.resolve();
    await Promise.resolve();
    expect(cb).not.toHaveBeenCalled();
  });

  it("onUnavailable cancels a pending lookup and both listeners on unsubscribe", async () => {
    let resolveLookup!: (payload: unknown) => void;
    unavailablePromiseOverride = new Promise((resolve) => {
      resolveLookup = resolve;
    });
    const host = createTauriHost({ transport: stubTransport });
    const cb = vi.fn();
    const unlisten = host.daemonEvents.onUnavailable(cb);
    // Settle listener registration and unrelated host cleanup while keeping
    // the error lookup pending; all mocked listeners share this disposer.
    await Promise.resolve();
    await Promise.resolve();
    mockUnlisten.mockClear();
    unlisten();
    resolveLookup(refusal);
    await Promise.resolve();
    await Promise.resolve();
    for (const entry of capturedListens.filter((x) => x.event === "daemon:unavailable")) {
      entry.cb({ payload: refusal });
    }
    expect(cb).not.toHaveBeenCalled();
    expect(mockUnlisten).toHaveBeenCalledTimes(2);
  });

  it("onUnavailable discards pending cached failure after a successful ready event", async () => {
    let resolveLookup!: (payload: unknown) => void;
    unavailablePromiseOverride = new Promise((resolve) => {
      resolveLookup = resolve;
    });
    const host = createTauriHost({ transport: stubTransport });
    const received: unknown[] = [];
    host.daemonEvents.onUnavailable((payload) => received.push(payload));
    for (const entry of capturedListens.filter((x) => x.event === "daemon:ready")) {
      entry.cb({ payload: { notebook_id: "room", relay_generation: 2 } });
    }
    resolveLookup(refusal);
    await Promise.resolve();
    await Promise.resolve();
    expect(received).toEqual([]);
    // Only the old lookup is invalidated; a later live refusal still arrives.
    capturedListens.find((x) => x.event === "daemon:unavailable")?.cb({ payload: refusal });
    expect(received).toEqual([refusal]);
  });

  it("onUnavailable does not replace a newer live error with an older cache response", async () => {
    let resolveLookup!: (payload: unknown) => void;
    unavailablePromiseOverride = new Promise((resolve) => {
      resolveLookup = resolve;
    });
    const host = createTauriHost({ transport: stubTransport });
    const received: unknown[] = [];
    host.daemonEvents.onUnavailable((payload) => received.push(payload));
    const newer = { ...refusal, message: "newer refusal" };
    capturedListens.find((x) => x.event === "daemon:unavailable")?.cb({ payload: newer });
    resolveLookup(refusal);
    await Promise.resolve();
    await Promise.resolve();
    expect(received).toEqual([newer]);
  });

  it("relay.notifySyncReady invokes notify_sync_ready (not on daemonEvents)", async () => {
    const host = createTauriHost({ transport: stubTransport });
    await host.relay.notifySyncReady(7);
    expect(capturedInvokes.at(-1)?.cmd).toBe("notify_sync_ready");
    expect(capturedInvokes.at(-1)?.args).toEqual({ generation: 7 });
    // Sanity: subscribe-only namespace shouldn't have the outbound method.
    expect(
      (host.daemonEvents as unknown as { notifySyncReady?: unknown }).notifySyncReady,
    ).toBeUndefined();
  });

  it("relay.prepareSync registers the frame channel before sync ready", async () => {
    const subscribeNotebookFrames = vi.fn(async () => {});
    const host = createTauriHost({
      transport: {
        ...stubTransport,
        subscribeNotebookFrames,
      } as NotebookTransport & {
        subscribeNotebookFrames(generation?: number): Promise<void>;
      },
    });

    await host.relay.prepareSync?.(7);

    expect(subscribeNotebookFrames).toHaveBeenCalledWith(7);
    expect(capturedInvokes.at(-1)?.cmd).not.toBe("notify_sync_ready");
  });

  it("relay.notifySyncReady still notifies Rust when frame channel registration fails", async () => {
    const frameChannelError = new Error("stale generation");
    const subscribeNotebookFrames = vi.fn(async () => {
      throw frameChannelError;
    });
    const host = createTauriHost({
      transport: {
        ...stubTransport,
        subscribeNotebookFrames,
      } as NotebookTransport & {
        subscribeNotebookFrames(generation?: number): Promise<void>;
      },
    });

    await expect(host.relay.notifySyncReady(11)).rejects.toThrow("stale generation");
    expect(subscribeNotebookFrames).toHaveBeenCalledWith(11);
    expect(capturedInvokes.at(-1)?.cmd).toBe("notify_sync_ready");
    expect(capturedInvokes.at(-1)?.args).toEqual({ generation: 11 });
  });

  it("daemon.isConnected returns false when invoke rejects", async () => {
    const mod = await import("@tauri-apps/api/core");
    const rejectOnce = vi.spyOn(mod, "invoke").mockRejectedValueOnce(new Error("boom"));
    const host = createTauriHost({ transport: stubTransport });
    await expect(host.daemon.isConnected()).resolves.toBe(false);
    rejectOnce.mockRestore();
  });

  it("daemonEvents.onDisconnected starts one host-owned reconnect", async () => {
    const host = createTauriHost({ transport: stubTransport });
    let resolveReconnect!: () => void;
    reconnectPromiseOverride = new Promise((resolve) => {
      resolveReconnect = () => resolve(undefined);
    });
    const first = vi.fn();
    const second = vi.fn();

    host.daemonEvents.onDisconnected(first);
    host.daemonEvents.onDisconnected(second);
    await Promise.resolve();

    // Three listeners: the host-level reconnect-governor listener installed
    // at construction plus the two notification-only subscribers. One
    // simulated Tauri event fires every registered callback once.
    const entries = capturedListens.filter((x) => x.event === "daemon:disconnected");
    expect(entries).toHaveLength(3);
    for (const entry of entries) entry.cb({ payload: undefined });

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(capturedInvokes.filter((x) => x.cmd === "reconnect_to_daemon")).toEqual([
      {
        cmd: "reconnect_to_daemon",
        args: { force: true },
      },
    ]);

    resolveReconnect();
    await reconnectPromiseOverride;
  });

  it("latched auto-reconnect suppresses the disconnect redial until a manual reconnect", async () => {
    const host = createTauriHost({ transport: stubTransport });
    await Promise.resolve();

    host.daemon.autoReconnect?.latchFailure("initial load failed");
    expect(host.daemon.autoReconnect?.getState()).toEqual({
      kind: "latched",
      reason: "initial load failed",
    });

    const entries = capturedListens.filter((x) => x.event === "daemon:disconnected");
    for (const entry of entries) entry.cb({ payload: undefined });
    expect(capturedInvokes.filter((x) => x.cmd === "reconnect_to_daemon")).toEqual([]);

    // Manual Retry drops the latch and dials once.
    await host.daemon.reconnect({ force: true });
    expect(host.daemon.autoReconnect?.getState()).toEqual({ kind: "idle" });
    expect(capturedInvokes.filter((x) => x.cmd === "reconnect_to_daemon")).toEqual([
      {
        cmd: "reconnect_to_daemon",
        args: { force: true },
      },
    ]);
  });

  it("autoReconnect.retryNow dials through the governor and no-ops while latched", async () => {
    const host = createTauriHost({ transport: stubTransport });
    await Promise.resolve();

    host.daemon.autoReconnect?.retryNow();
    expect(capturedInvokes.filter((x) => x.cmd === "reconnect_to_daemon")).toEqual([
      {
        cmd: "reconnect_to_daemon",
        args: { force: true },
      },
    ]);

    // Link comes up (governor returns to idle), then the room load fails
    // terminally: retryNow must not bypass the latch, that path is
    // reserved for the manual Retry's reset.
    for (const entry of capturedListens.filter((x) => x.event === "daemon:ready")) {
      entry.cb({ payload: { runtime: "python" } });
    }
    host.daemon.autoReconnect?.latchFailure("initial load failed");
    host.daemon.autoReconnect?.retryNow();
    expect(capturedInvokes.filter((x) => x.cmd === "reconnect_to_daemon")).toHaveLength(1);
  });

  it("exposes a command registry", () => {
    const host = createTauriHost({ transport: stubTransport });
    expect(host.commands).toBeTruthy();
    expect(typeof host.commands.register).toBe("function");
    expect(typeof host.commands.run).toBe("function");
  });

  it("menu bridge subscribes to every known menu:* event", () => {
    createTauriHost({ transport: stubTransport });
    const events = capturedListens.map((x) => x.event);
    // Notebook-scoped commands.
    expect(events).toEqual(
      expect.arrayContaining([
        "menu:save",
        "menu:open",
        "menu:clone",
        "menu:insert-cell",
        "menu:change-cell-type",
        "menu:clear-outputs",
        "menu:clear-all-outputs",
        "menu:run-all",
        "menu:restart-and-run-all",
        "menu:check-for-updates",
      ]),
    );
    // Zoom handled host-side (no command id).
    expect(events).toEqual(
      expect.arrayContaining(["menu:zoom-in", "menu:zoom-out", "menu:zoom-reset"]),
    );
  });

  it("menu bridge routes menu:save to host.commands.run('notebook.save')", async () => {
    const host = createTauriHost({ transport: stubTransport });
    const handler = vi.fn();
    host.commands.register("notebook.save", handler);
    const saveEntry = capturedListens.find((x) => x.event === "menu:save");
    expect(saveEntry).toBeTruthy();
    // Flush the listen() promise before dispatching.
    await Promise.resolve();
    saveEntry?.cb({ payload: undefined });
    // Let the async run() call settle.
    await Promise.resolve();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("window.getTitle / setTitle route to getCurrentWindow", async () => {
    const host = createTauriHost({ transport: stubTransport });
    await expect(host.window.getTitle()).resolves.toBe("notebook");
    await host.window.setTitle("* notebook");
    await expect(host.window.getTitle()).resolves.toBe("* notebook");
  });

  it("window.setTheme routes to getCurrentWindow theme chrome", async () => {
    const host = createTauriHost({ transport: stubTransport });
    await host.window.setTheme("dark");
    expect(mockWindowTheme).toBe("dark");
    await host.window.setTheme(null);
    expect(mockWindowTheme).toBeNull();
  });

  it("window.onFocusChange forwards focused boolean and returns a working unlisten", async () => {
    const host = createTauriHost({ transport: stubTransport });
    const seen: boolean[] = [];
    const unlisten = host.window.onFocusChange((focused) => seen.push(focused));
    // Flush the onFocusChanged() promise so the cb is registered.
    await Promise.resolve();
    expect(capturedFocusCb).toBeTruthy();
    capturedFocusCb?.({ payload: true });
    capturedFocusCb?.({ payload: false });
    expect(seen).toEqual([true, false]);
    unlisten();
    await Promise.resolve();
    expect(mockWindowUnlisten).toHaveBeenCalledTimes(1);
  });

  it("dialog.openFile routes to plugin-dialog.open with the chosen filters", async () => {
    openDialogResult = "/tmp/a.ipynb";
    const host = createTauriHost({ transport: stubTransport });
    const path = await host.dialog.openFile({
      filters: [{ name: "Jupyter Notebook", extensions: ["ipynb"] }],
    });
    expect(path).toBe("/tmp/a.ipynb");
    expect(capturedDialogCalls).toEqual([
      {
        kind: "open",
        opts: {
          multiple: false,
          filters: [{ name: "Jupyter Notebook", extensions: ["ipynb"] }],
          defaultPath: undefined,
        },
      },
    ]);
  });

  it("dialog.openFile returns null when the plugin returns an array (defensive)", async () => {
    openDialogResult = ["/tmp/a.ipynb"];
    const host = createTauriHost({ transport: stubTransport });
    await expect(host.dialog.openFile()).resolves.toBe(null);
  });

  it("dialog.saveFile routes to plugin-dialog.save and surfaces cancellation as null", async () => {
    saveDialogResult = null;
    const host = createTauriHost({ transport: stubTransport });
    await expect(host.dialog.saveFile({ defaultPath: "/tmp/Untitled.ipynb" })).resolves.toBe(null);
    expect(capturedDialogCalls).toEqual([
      {
        kind: "save",
        opts: { filters: undefined, defaultPath: "/tmp/Untitled.ipynb" },
      },
    ]);
  });

  it("externalLinks.open forwards to plugin-shell.open", async () => {
    const host = createTauriHost({ transport: stubTransport });
    await host.externalLinks.open("https://example.com");
    expect(capturedShellOpens).toEqual(["https://example.com"]);
  });

  it("updater.check publishes available state when plugin-updater reports an update", async () => {
    updateCheckResult = { version: "2.3.0" };
    const host = createTauriHost({ transport: stubTransport });
    await expect(host.updater.check()).resolves.toEqual({
      status: "available",
      version: "2.3.0",
      error: null,
    });
    expect(host.updater.getSnapshot()).toEqual({
      status: "available",
      version: "2.3.0",
      error: null,
    });
  });

  it("updater.check publishes idle state when the app is up to date", async () => {
    updateCheckResult = null;
    const host = createTauriHost({ transport: stubTransport });
    await expect(host.updater.check()).resolves.toEqual({
      status: "idle",
      version: null,
      error: null,
    });
    expect(host.updater.getSnapshot()).toEqual({
      status: "idle",
      version: null,
      error: null,
    });
  });

  it("updater.subscribe notifies state changes from manual checks", async () => {
    updateCheckResult = { version: "2.3.0" };
    const host = createTauriHost({ transport: stubTransport });
    const subscriber = vi.fn();
    const unsubscribe = host.updater.subscribe(subscriber);

    await host.updater.check();

    expect(subscriber).toHaveBeenCalled();
    unsubscribe();
  });

  it("updater polling starts on first subscribe and stops on last unsubscribe", async () => {
    vi.useFakeTimers();
    try {
      updateCheckResult = { version: "2.3.0" };
      const host = createTauriHost({ transport: stubTransport });
      const subscriber = vi.fn();
      const unsubscribe = host.updater.subscribe(subscriber);

      await vi.advanceTimersByTimeAsync(4_999);
      expect(updateCheckCount).toBe(0);

      await vi.advanceTimersByTimeAsync(1);
      expect(updateCheckCount).toBe(1);
      expect(host.updater.getSnapshot()).toEqual({
        status: "available",
        version: "2.3.0",
        error: null,
      });

      updateCheckResult = { version: "2.4.0" };
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000 - 5000 - 1);
      expect(updateCheckCount).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(updateCheckCount).toBe(2);
      expect(host.updater.getSnapshot()).toEqual({
        status: "available",
        version: "2.4.0",
        error: null,
      });

      unsubscribe();
      updateCheckResult = { version: "2.5.0" };
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
      expect(updateCheckCount).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("updater.beginUpgrade and settings.openWindow invoke host-owned windows", async () => {
    const host = createTauriHost({ transport: stubTransport });
    await host.updater.beginUpgrade();
    await host.settings.openWindow();
    expect(capturedInvokes.map((x) => x.cmd)).toEqual(["begin_upgrade", "open_settings_window"]);
  });

  it("settings routes synced settings through host IPC and events", async () => {
    const host = createTauriHost({ transport: stubTransport });
    const settings = await host.settings.getSynced();
    await host.settings.setSynced("theme", "dark");
    await expect(host.settings.rotateInstallId()).resolves.toBe("install-2");

    expect(settings).toEqual({ theme: "system", color_theme: "classic" });
    expect(capturedInvokes.map((x) => x.cmd)).toEqual([
      "get_synced_settings",
      "set_synced_setting",
      "rotate_install_id",
    ]);
    expect(capturedInvokes[1].args).toEqual({ key: "theme", value: "dark" });

    const received: unknown[] = [];
    mockUnlisten.mockClear();
    const unlisten = host.settings.onChanged((payload) => received.push(payload));
    await Promise.resolve();
    const entry = capturedListens.find((x) => x.event === "settings:changed");
    entry?.cb({ payload: { theme: "light" } });
    expect(received).toEqual([{ theme: "light" }]);
    unlisten();
    await Promise.resolve();
    expect(mockUnlisten).toHaveBeenCalled();
  });

  it("host.log forwards each level to plugin-log", () => {
    const host = createTauriHost({ transport: stubTransport });
    host.log.debug("hello");
    host.log.info("world");
    host.log.warn("careful");
    host.log.error("oops");
    expect(pluginLogCalls).toEqual([
      { level: "debug", message: "hello" },
      { level: "info", message: "world" },
      { level: "warn", message: "careful" },
      { level: "error", message: "oops" },
    ]);
  });

  it("menu bridge accepts code/markdown/raw payloads on menu:insert-cell and drops the rest", async () => {
    const host = createTauriHost({ transport: stubTransport });
    const handler = vi.fn();
    host.commands.register("notebook.insertCell", handler);
    const entry = capturedListens.find((x) => x.event === "menu:insert-cell");
    await Promise.resolve();

    entry?.cb({ payload: "markdown" });
    entry?.cb({ payload: "code" });
    entry?.cb({ payload: "raw" });
    await Promise.resolve();
    expect(handler).toHaveBeenCalledTimes(3);
    expect(handler).toHaveBeenNthCalledWith(1, { type: "markdown" });
    expect(handler).toHaveBeenNthCalledWith(2, { type: "code" });
    expect(handler).toHaveBeenNthCalledWith(3, { type: "raw" });

    // Unknown payload is dropped rather than silently coerced to "code".
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    entry?.cb({ payload: "gibberish" });
    await Promise.resolve();
    expect(handler).toHaveBeenCalledTimes(3); // still 3 — the 4th was skipped
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("menu bridge accepts code/markdown payloads on menu:change-cell-type and drops the rest", async () => {
    const host = createTauriHost({ transport: stubTransport });
    const handler = vi.fn();
    host.commands.register("notebook.changeCellType", handler);
    const entry = capturedListens.find((x) => x.event === "menu:change-cell-type");
    await Promise.resolve();

    entry?.cb({ payload: "markdown" });
    entry?.cb({ payload: "code" });
    await Promise.resolve();
    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler).toHaveBeenNthCalledWith(1, { type: "markdown" });
    expect(handler).toHaveBeenNthCalledWith(2, { type: "code" });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    entry?.cb({ payload: "raw" });
    await Promise.resolve();
    expect(handler).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});
