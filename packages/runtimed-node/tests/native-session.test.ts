// @vitest-environment node
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  expectTypeOf,
  it,
  onTestFailed,
  vi,
} from "vite-plus/test";
import type { ExecutionViewChangeset, SessionStatus } from "../src/index.cjs";
import { NativeTestDiagnostics } from "./native-test-diagnostics";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../../..", import.meta.url));
const nativeEnabled = process.env.RUNTIMED_NODE_NATIVE_INTEGRATION === "1";
const executionEnabled = process.env.RUNTIMED_NODE_EXECUTION_INTEGRATION === "1";

// Delay runtime sync to exercise response/replica races with a real daemon.
async function runtimeStateProxy(upstreamPath: string, proxyPath: string) {
  const sockets = new Set<net.Socket>();
  let holdRuntime = false;
  let noKernelResponses = 0;
  let queuedWhileHeld = 0;
  let holdNextLaunch = false;
  let launchResponsesWhileHeld = 0;
  const releaseHeld = new Set<() => void>();
  const proxy = net.createServer((client) => {
    const upstream = net.createConnection(upstreamPath);
    sockets.add(client);
    sockets.add(upstream);
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.on("close", () => {
      sockets.delete(client);
      upstream.destroy();
    });
    upstream.on("close", () => {
      sockets.delete(upstream);
      client.destroy();
    });
    // Client connections start with a five-byte protocol preamble, then
    // length-prefixed frames (including the initial JSON handshake).
    let ingress = Buffer.alloc(0);
    let preambleForwarded = false;
    client.on("data", (chunk: Buffer) => {
      ingress = Buffer.concat([ingress, chunk]);
      if (!preambleForwarded) {
        if (ingress.length < 5) return;
        upstream.write(ingress.subarray(0, 5));
        ingress = ingress.subarray(5);
        preambleForwarded = true;
      }
      while (ingress.length >= 4 && ingress.length >= 4 + ingress.readUInt32BE(0)) {
        const frame = ingress.subarray(0, 4 + ingress.readUInt32BE(0));
        ingress = ingress.subarray(frame.length);
        if (
          holdNextLaunch &&
          frame[4] === 1 &&
          JSON.parse(frame.subarray(5).toString()).action === "launch_kernel"
        ) {
          holdNextLaunch = false;
          holdRuntime = true;
        }
        upstream.write(frame);
      }
    });
    let pending = Buffer.alloc(0);
    const held: Buffer[] = [];
    const release = () => {
      for (const delayed of held.splice(0)) client.write(delayed);
    };
    releaseHeld.add(release);
    client.on("close", () => releaseHeld.delete(release));
    upstream.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32BE(0)) {
        const frame = pending.subarray(0, 4 + pending.readUInt32BE(0));
        pending = pending.subarray(frame.length);
        if (holdRuntime && frame[4] === 5) {
          held.push(frame);
          continue;
        }
        if (frame[4] === 2 && JSON.parse(frame.subarray(5).toString()).result === "no_kernel") {
          noKernelResponses += 1;
          holdRuntime = false;
          for (const delayed of held.splice(0)) client.write(delayed);
        }
        if (
          holdRuntime &&
          frame[4] === 2 &&
          JSON.parse(frame.subarray(5).toString()).result === "cell_queued"
        ) {
          queuedWhileHeld += 1;
          setTimeout(() => {
            holdRuntime = false;
            for (const delayed of held.splice(0)) client.write(delayed);
          }, 150);
        }
        if (
          holdRuntime &&
          frame[4] === 2 &&
          ["kernel_launched", "kernel_already_running"].includes(
            JSON.parse(frame.subarray(5).toString()).result,
          )
        ) {
          launchResponsesWhileHeld += 1;
        }
        client.write(frame);
      }
    });
  });
  proxy.listen(proxyPath);
  await once(proxy, "listening");
  return {
    hold: () => {
      holdRuntime = true;
    },
    holdAfterNextLaunch: () => {
      holdNextLaunch = true;
    },
    release: () => {
      holdRuntime = false;
      for (const release of releaseHeld) release();
    },
    launchResponsesWhileHeld: () => launchResponsesWhileHeld,
    noKernelResponses: () => noKernelResponses,
    queuedWhileHeld: () => queuedWhileHeld,
    disconnect: () => {
      for (const socket of sockets) socket.destroy();
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    },
  };
}

describe.skipIf(!nativeEnabled)("@runtimed/node daemon-backed events", () => {
  let rt: typeof import("../src/index.cjs");
  let binding: typeof import("../src/binding");
  let directory: string;
  let socketPath: string;
  let daemon: ChildProcess | undefined;
  let exited: Promise<unknown> | undefined;
  let diagnostics: NativeTestDiagnostics;

  async function captureSession(
    name: string,
    session: import("../src/index.cjs").Session,
    diagnostic: Pick<NativeTestDiagnostics, "capture">,
  ) {
    await Promise.all([
      diagnostic.capture(`${name}.runtime`, () => session.getRuntimeStatus()),
      diagnostic.capture(`${name}.dependencies`, () => session.getDependencyStatus()),
      diagnostic.capture(`${name}.executions`, async () => session.getExecutionView()),
    ]);
  }

  beforeAll(async () => {
    diagnostics = new NativeTestDiagnostics(process.env.RUNTIMED_NODE_TEST_ARTIFACTS);
    rt = require("../src/index.cjs");
    binding = require("../src/binding.cjs");
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "runt-node-"));
    socketPath = path.join(directory, "daemon.sock");
    diagnostics.record("fixture", { directory, socketPath });
    const target = path.resolve(root, process.env.CARGO_TARGET_DIR ?? "target");
    const binary = path.join(
      target,
      "debug",
      process.platform === "win32" ? "runtimed.exe" : "runtimed",
    );
    if (!fs.existsSync(binary))
      throw new Error("Run cargo build -p runtimed before native session tests.");
    // Pools are 0, so a notebook without dependencies builds a uv env on
    // demand. Keep that build to the kernel packages; these tests never
    // import the default data stack.
    fs.writeFileSync(
      path.join(directory, "settings.json"),
      JSON.stringify({ install_default_data_packages: false }),
    );
    daemon = spawn(
      binary,
      [
        "--dev",
        "run",
        "--socket",
        socketPath,
        "--cache-dir",
        path.join(directory, "envs"),
        "--blob-store-dir",
        path.join(directory, "blobs"),
        "--settings-json",
        path.join(directory, "settings.json"),
        "--uv-pool-size",
        "0",
        "--conda-pool-size",
        "0",
        "--pixi-pool-size",
        "0",
      ],
      {
        cwd: directory,
        env: { ...process.env, RUNTIMED_DEV: "1", RUNTIMED_WORKSPACE_PATH: directory },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    exited = once(daemon, "exit");
    const record = (chunk: Buffer) => diagnostics.daemonOutput(chunk);
    daemon.stdout?.on("data", record);
    daemon.stderr?.on("data", record);
    await diagnostics
      .step("daemon readiness", () =>
        vi.waitFor(
          async () => {
            if (daemon?.exitCode !== null) throw new Error("Daemon exited before readiness");
            expect(await binding.queryDaemonInfo({ socketPath })).toBeTruthy();
          },
          { timeout: 15000 },
        ),
      )
      .catch((error) => {
        console.error(diagnostics.failureSummary("daemon readiness", String(error)));
        throw error;
      });
  }, 20000);

  afterEach(({ task }) => {
    if (task.result?.state === "fail") {
      console.error(diagnostics.failureSummary(task.name, task.result.errors));
    }
  });

  afterAll(async () => {
    if (daemon && exited) {
      daemon.kill("SIGINT");
      await Promise.race([exited, delay(5000, undefined, { ref: false })]);
      if (daemon.exitCode === null && daemon.signalCode === null) {
        daemon.kill("SIGKILL");
        await exited;
      }
    }
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  });

  it("delivers JSON strings through the actual N-API callbacks", async () => {
    const session = await binding.createNotebook({
      socketPath,
      dependencies: [],
      workingDir: directory,
    });
    const events: Record<string, unknown> = {};
    const subscriptions = [
      session.onRuntimeState((json) => {
        events.runtime = json;
      }),
      session.onExecutionViewChange((json) => {
        events.execution = json;
      }),
      session.onCellChange((json) => {
        events.cell = json;
      }),
      session.onSessionStatus((json) => {
        events.status = json;
      }),
    ];
    try {
      await session.createCell("value = 42");
      await expect
        .poll(() => Object.keys(events).sort())
        .toEqual(["cell", "execution", "runtime", "status"]);
      for (const value of Object.values(events)) expect(typeof value).toBe("string");
      expect(JSON.parse(events.cell as string)).toBeNull();
      expect(JSON.parse(events.execution as string)).toHaveProperty("queue");
      expect(JSON.parse(events.runtime as string)).toBeTypeOf("object");
      await expect
        .poll(() => JSON.parse(events.status as string))
        .toMatchObject({
          connection: "Connected",
          notebook_doc: "Interactive",
          runtime_state: "Ready",
          initial_load: "NotNeeded",
        } satisfies SessionStatus);
    } finally {
      for (const subscription of subscriptions) subscription.dispose();
      try {
        await session.shutdownNotebook();
      } finally {
        await session.close();
      }
    }
  });

  it("populates the shared store from native events before publishing them", async () => {
    const native = await binding.createNotebook({
      socketPath,
      dependencies: [],
      workingDir: directory,
    });
    const { Session } = require("../src/session.cjs") as {
      Session: new (native: import("../src/binding").Session) => import("../src/index.cjs").Session;
    };
    // Subscribe in the same JS turn as construction, before native callbacks run.
    const session = new Session(native);
    const observations: [unknown, unknown][] = [];
    const subscription = session.executionViewChanges$.subscribe((changeset) => {
      if (changeset.queue) observations.push([changeset.queue, session.getExecutionView().queue]);
    });
    try {
      await expect.poll(() => session.getExecutionView().queue).not.toBeNull();
      expect(session.getExecutionView().queue).toMatchObject({ queued_execution_ids: [] });
      await expect.poll(() => observations.length).toBeGreaterThan(0);
      for (const [event, snapshot] of observations) expect(snapshot).toEqual(event);
    } finally {
      subscription.unsubscribe();
      try {
        await session.shutdownNotebook();
      } finally {
        await session.close();
      }
    }
  });

  it.skipIf(!executionEnabled).each(["release", "timeout", "close", "disconnect"] as const)(
    "confirms or reports pending restart after delayed runtime frames (%s)",
    async (resolution) => {
      const proxyPath = path.join(directory, `restart-sync-${resolution}.sock`);
      const proxy = await runtimeStateProxy(socketPath, proxyPath);
      const session = await rt.createNotebook({
        socketPath: proxyPath,
        dependencies: ["ipykernel"],
        workingDir: directory,
        packageManager: "uv",
        environmentMode: "notebook",
      });
      const testDiagnostics = diagnostics.forTest(
        `restart delayed runtime confirmation (${resolution})`,
      );
      onTestFailed(() => captureSession("session", session, testDiagnostics));
      try {
        expect((await session.runCell("print('before restart')")).success).toBe(true);
        const before = await session.getRuntimeStatus();
        expect(before.lifecycle).toBe("Running");
        expect(before.envSource).not.toBe("");
        proxy.holdAfterNextLaunch();
        let settled = false;
        const restart = session
          .restartKernelResult({ timeoutMs: resolution === "timeout" ? 1000 : 10000 })
          .finally(() => {
            settled = true;
          });
        // Keep a rejection handled even if a preceding assertion fails and
        // cleanup closes the session while this operation is still pending.
        void restart.catch(() => {});
        // Observe the real launch response while withholding the runtime frame.
        await expect.poll(proxy.launchResponsesWhileHeld, { timeout: 30000 }).toBe(1);
        await delay(50);
        expect(settled).toBe(false);
        const pending = await session.getRuntimeStatus();
        expect(pending.lifecycle).not.toBe("Running");
        for (const field of [
          "envSource",
          "name",
          "language",
          "runtimeAgentId",
          "environmentId",
        ] as const) {
          expect(pending[field]).toBe("");
        }
        if (resolution === "close") {
          await session.close();
          await expect(restart).rejects.toThrow(/closed/);
          return;
        }
        if (resolution === "disconnect") {
          proxy.disconnect();
          await expect(restart).rejects.toThrow(/connection/i);
          return;
        }
        if (resolution === "timeout") {
          const result = await restart;
          expect(result.outcome).toBe("timed_out");
          expect(result.status.lifecycle).not.toBe("Running");
          expect(result.status.envSource).toBe("");
          expect(result.launchedEnvSource).toBe(before.envSource);
          // A timeout says only that confirmation is pending. The daemon
          // already launched successfully; releasing sync must reveal it.
          proxy.release();
          await expect
            .poll(async () => (await session.getRuntimeStatus()).lifecycle)
            .toBe("Running");
          return;
        }
        proxy.release();
        const result = await restart;
        expect(result.outcome).toBe("running");
        expect(result.status.lifecycle).toBe("Running");
        expect(result.status.envSource).toBe(before.envSource);
        expect((await session.getRuntimeStatus()).lifecycle).toBe("Running");
        expect((await session.runCell("print('after restart')")).success).toBe(true);
      } finally {
        proxy.release();
        try {
          if (resolution === "close" || resolution === "disconnect") {
            const cleanup = await rt.openNotebook(session.notebookId, { socketPath });
            try {
              await cleanup.shutdownNotebook();
            } finally {
              await cleanup.close();
            }
          } else {
            await session.shutdownNotebook();
          }
        } finally {
          await session.close();
          await proxy.close();
        }
      }
    },
    120000,
  );

  it.skipIf(!executionEnabled).each([false, true])(
    "recovers execution after another session shuts down the kernel (stale=%s)",
    async (staleSnapshot) => {
      const testDiagnostics = diagnostics.forTest(`kernel recovery (stale=${staleSnapshot})`);
      diagnostics.record("test_started", { name: "kernel recovery", staleSnapshot });
      const proxyPath = path.join(directory, `recovery-${staleSnapshot}.sock`);
      const proxy = await runtimeStateProxy(socketPath, proxyPath);
      const owner = await rt.createNotebook({
        socketPath: proxyPath,
        dependencies: ["ipykernel"],
        workingDir: directory,
        packageManager: "uv",
        environmentMode: "notebook",
      });
      const peer = await rt.openNotebook(owner.notebookId, { socketPath });
      let captured = false;
      const captureFailure = async () => {
        if (captured) return;
        captured = true;
        await Promise.all([
          captureSession("owner", owner, testDiagnostics),
          captureSession("peer", peer, testDiagnostics),
        ]);
      };
      // Vitest timeouts can end a test before its body reaches catch/finally.
      onTestFailed(captureFailure);
      try {
        await testDiagnostics.step("initial environment sync", () => owner.syncEnvironment());
        const cell = await owner.createCell("print('recovered kernel')");
        expect(
          (await testDiagnostics.step("initial execution", () => owner.executeCell(cell))).success,
        ).toBe(true);
        if (staleSnapshot) proxy.hold();
        await testDiagnostics.step("peer shutdown", () => peer.shutdownKernel());
        if (!staleSnapshot) {
          await expect
            .poll(async () => (await owner.getRuntimeStatus()).lifecycle, { timeout: 10000 })
            .toBe("Shutdown");
        }
        const recovered = await testDiagnostics.step("execution after shutdown", () =>
          owner.executeCell(cell),
        );
        expect(recovered.success).toBe(true);
        expect(recovered.executionCount).toBe(1);
        expect(recovered.outputs.some((output) => output.text?.includes("recovered kernel"))).toBe(
          true,
        );
        expect(proxy.noKernelResponses()).toBe(staleSnapshot ? 1 : 0);
        await peer.shutdownKernel();
        await expect.poll(async () => (await owner.getRuntimeStatus()).lifecycle).toBe("Shutdown");
        proxy.hold();
        await testDiagnostics.step("peer restart", () => peer.restartKernel());
        expect(
          (
            await testDiagnostics.step("peer execution after restart", () =>
              peer.runCell("peer_value = 'after peer restart'"),
            )
          ).success,
        ).toBe(true);
        const continued = await testDiagnostics.step("owner execution after peer restart", () =>
          owner.runCell("print(peer_value)"),
        );
        expect(continued.success).toBe(true);
        expect(
          continued.outputs.some((output) => output.text?.includes("after peer restart")),
        ).toBe(true);
        expect(proxy.queuedWhileHeld()).toBe(1);
      } catch (error) {
        testDiagnostics.bodyFailed(error);
        await captureFailure();
        throw error;
      } finally {
        await peer.close();
        try {
          await owner.shutdownNotebook();
        } finally {
          await owner.close();
          await proxy.close();
        }
      }
    },
    120000,
  );

  it.skipIf(!executionEnabled)(
    "tracks real reruns, progress and retained snapshots",
    async () => {
      const testDiagnostics = diagnostics.forTest("reruns, progress and retained snapshots");
      diagnostics.record("test_started", { name: "reruns, progress and retained snapshots" });
      const session = await rt.createNotebook({
        socketPath,
        dependencies: ["ipykernel"],
        workingDir: directory,
        packageManager: "uv",
        environmentMode: "notebook",
      });
      const changesets: ExecutionViewChangeset[] = [];
      let captured = false;
      const captureFailure = async () => {
        if (captured) return;
        captured = true;
        await captureSession("session", session, testDiagnostics);
      };
      onTestFailed(captureFailure);
      const mismatches: string[] = [];
      const subscription = session.executionViewChanges$.subscribe((changeset) => {
        changesets.push(changeset);
        for (const [id, snapshot] of changeset.execution_upserts ?? []) {
          if (session.executions.getExecutionById(id)?.status !== snapshot.status)
            mismatches.push(id);
        }
      });
      try {
        const cell = await session.createCell("value = 40\nprint(value + 2)");
        const first = await testDiagnostics.step("first execution", () =>
          session.executeCell(cell, { timeoutMs: 60000 }),
        );
        expect(first.success).toBe(true);
        await expect
          .poll(() => session.executions.getCellExecutionId(cell))
          .toBe(first.executionId);
        await expect
          .poll(() => session.executions.getExecutionById(first.executionId)?.status)
          .toBe("done");
        const retained = session.getExecutionView();
        expect(Object.isFrozen(retained.executions[first.executionId].output_ids)).toBe(true);
        await session.setCell(cell, { source: "print(value + 3)" });
        const second = await testDiagnostics.step("second execution", () =>
          session.executeCell(cell, { timeoutMs: 60000 }),
        );
        expect(second.success).toBe(true);
        await expect
          .poll(() => session.executions.getCellExecutionId(cell))
          .toBe(second.executionId);
        expect(retained.cell_execution_ids[cell]).toBe(first.executionId);
        const progress: unknown[] = [];
        const streamed = await testDiagnostics.step("streamed execution", () =>
          session.runCell(
            "import time\nprint('start', flush=True)\ntime.sleep(0.2)\nprint(value)",
            {
              timeoutMs: 60000,
              onUpdate: (value) => progress.push(value),
            },
          ),
        );
        expect(streamed.success).toBe(true);
        expect(progress.length).toBeGreaterThan(0);
        for (const update of progress) {
          expect(update).toMatchObject({
            cellId: streamed.cellId,
            executionId: streamed.executionId,
            status: expect.any(String),
          });
        }
        expect(changesets.some((change) => change.execution_upserts?.length)).toBe(true);
        expect(mismatches).toEqual([]);
      } catch (error) {
        testDiagnostics.bodyFailed(error);
        await captureFailure();
        throw error;
      } finally {
        subscription.unsubscribe();
        try {
          await session.shutdownNotebook();
        } finally {
          await session.close();
        }
      }
    },
    120000,
  );
});

// The real binding talks to a controlled pool endpoint so old/new daemon
// metadata goes through Rust deserialization and the shared compatibility policy.
describe.skipIf(!nativeEnabled)("@runtimed/node daemon compatibility probe", () => {
  const compatible = {
    type: "daemon_info",
    // Keep this supported fixture aligned with notebook-wire and
    // runtimed-client/src/protocol.rs when their compatibility versions change.
    protocol_version: 4,
    daemon_api_version: 3,
    daemon_version: "0.0.0+different-build",
    pid: 123,
    started_at: "2026-01-01T00:00:00Z",
    blob_port: 12345,
  };

  async function probe(response: Record<string, unknown>) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rnp-"));
    const socketPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\rnp-${randomUUID()}`
        : path.join(directory, "probe.sock");
    const requests: unknown[] = [];
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      let bytes = Buffer.alloc(0);
      let preambleRead = false;
      socket.on("data", (chunk) => {
        bytes = Buffer.concat([bytes, chunk]);
        if (!preambleRead) {
          if (bytes.length < 5) return;
          bytes = bytes.subarray(5);
          preambleRead = true;
        }
        while (bytes.length >= 4) {
          const length = bytes.readUInt32BE();
          if (bytes.length < length + 4) return;
          requests.push(JSON.parse(bytes.subarray(4, length + 4).toString()));
          bytes = bytes.subarray(length + 4);
          if (requests.length === 2) {
            const payload = Buffer.from(JSON.stringify(response));
            const header = Buffer.alloc(4);
            header.writeUInt32BE(payload.length);
            socket.end(Buffer.concat([header, payload]));
          }
        }
      });
    });
    try {
      server.listen(socketPath);
      await once(server, "listening");
      const api: typeof import("../src/relay.cjs") = require("../src/relay.cjs");
      const result = await api.queryDaemonInfo({ socketPath });
      expect(requests).toEqual([{ channel: "pool" }, { type: "get_daemon_info" }]);
      return { result, socketPath };
    } finally {
      for (const socket of sockets) socket.destroy();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }

  it("preserves reported versions and accepts a different artifact build", async () => {
    const rootApi: typeof import("../src/index.cjs") = require("../src/index.cjs");
    const relayApi: typeof import("../src/relay.cjs") = require("../src/relay.cjs");
    expect(rootApi.queryDaemonInfo).toBe(relayApi.queryDaemonInfo);
    expectTypeOf<typeof rootApi.queryDaemonInfo>().toEqualTypeOf<typeof relayApi.queryDaemonInfo>();
    expectTypeOf<import("../src/relay.cjs").DaemonInfo>().toEqualTypeOf<
      import("../src/binding").DaemonInfo
    >();
    const { result, socketPath } = await probe(compatible);
    expect(result).toMatchObject({
      version: compatible.daemon_version,
      protocolVersion: 4,
      daemonApiVersion: 3,
      socketPath,
      isDevMode: false,
      blobPort: 12345,
    });
    expect(result?.compatibilityError).toBeUndefined();
  });

  it.each([
    ["older wire", { protocol_version: 0 }, /wire protocol 0/],
    ["newer wire", { protocol_version: 99 }, /wire protocol 99/],
    ["missing semantic API", { daemon_api_version: undefined }, /daemon API 0 is older/],
    [
      "before PEP 723 trust",
      { daemon_api_version: 1 },
      /daemon API 1 is older than required API 3/,
    ],
    [
      "before project directory trust",
      { daemon_api_version: 2 },
      /daemon API 2 is older than required API 3/,
    ],
    ["newer semantic API", { daemon_api_version: 99 }, /daemon API 99 is newer/],
  ])("reports %s without hiding the responding daemon", async (_name, overrides, diagnostic) => {
    const { result } = await probe({ ...compatible, ...overrides });
    expect(result).not.toBeNull();
    expect(result?.compatibilityError).toMatch(diagnostic);
    expect(result?.daemonApiVersion).toBe(
      "daemon_api_version" in overrides
        ? (overrides.daemon_api_version ?? 0)
        : compatible.daemon_api_version,
    );
  });

  it("returns null for unavailable metadata", async () => {
    const { result, socketPath } = await probe({ type: "error", message: "Unknown request" });
    expect(result).toBeNull();
    const api: typeof import("../src/relay.cjs") = require("../src/relay.cjs");
    await expect(api.queryDaemonInfo({ socketPath })).resolves.toBeNull();
  });
});
