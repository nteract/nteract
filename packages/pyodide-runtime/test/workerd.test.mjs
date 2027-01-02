import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateExecutionResult } from "../src/execution-result.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = resolve(root, "../..");
const distDir = resolve(root, "dist");
const packagesDir = resolve(root, ".scratch/packages");
const tracebackMime = "application/vnd.nteract.traceback+json";
const requireWorkerd = process.env.PYODIDE_REQUIRE_WORKERD === "1";

function workerdEnv() {
  return Object.fromEntries(
    ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT"]
      .filter((key) => process.env[key] !== undefined)
      .map((key) => [key, process.env[key]]),
  );
}

function findWorkerd() {
  const explicit = process.env.WORKERD_BIN?.trim();
  if (explicit) {
    if (existsSync(explicit)) return explicit;
    throw new Error(`WORKERD_BIN points to missing file: ${explicit}`);
  }
  const pagesPkg = resolve(repoRoot, "apps/pages/package.json");
  if (existsSync(pagesPkg)) {
    try {
      const mod = createRequire(pagesPkg)("workerd");
      const bin = typeof mod === "string" ? mod : mod?.default;
      if (typeof bin === "string" && existsSync(bin)) return bin;
    } catch {
      // apps/pages dependencies not installed
    }
  }
  try {
    const found = execFileSync("which", ["workerd"], { encoding: "utf8" }).trim();
    if (found && existsSync(found)) return found;
  } catch {
    // not on PATH
  }
  const homeBin = join(process.env.HOME || "", ".local/bin/workerd");
  if (existsSync(homeBin)) return homeBin;
  return null;
}

async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

function sha256(text) {
  return "sha256:" + createHash("sha256").update(text).digest("hex");
}

let workerdBin = null;
let workerdError = null;
try {
  workerdBin = findWorkerd();
} catch (error) {
  workerdError = error;
}
const hasDist = existsSync(join(distDir, "session.js")) && existsSync(packagesDir);

test(
  "bundled @nteract/pyodide-runtime executes IPython, Arrow, Matplotlib and denies outbound network on native workerd",
  {
    timeout: 90000,
    skip:
      workerdError || requireWorkerd
        ? false
        : !workerdBin
          ? "workerd binary not installed"
          : !hasDist
            ? "run pnpm --filter @nteract/pyodide-runtime build first"
            : false,
  },
  async (t) => {
    if (workerdError) throw workerdError;
    assert.ok(workerdBin, "workerd binary not found (set WORKERD_BIN or install apps/pages deps)");
    assert.ok(hasDist, "run pnpm --filter @nteract/pyodide-runtime build first");
    const port = await freePort();
    const scratch = await mkdtemp(join(tmpdir(), "nteract-pyodide-workerd-"));
    const distLink = join(scratch, "dist");
    await symlink(distDir, distLink);
    const wasmFiles = (await readdir(distDir)).filter((name) => name.endsWith(".wasm")).sort();
    const modules = [
      '    (name = "session.js", esModule = embed "dist/session.js")',
      ...wasmFiles.map(
        (name) =>
          `    (name = ${JSON.stringify(name)}, wasm = embed ${JSON.stringify(`dist/${name}`)})`,
      ),
    ];
    const capnp = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .pyodideWorker),
    (name = "packages", disk = (path = ${JSON.stringify(packagesDir)}, writable = false)),
    (name = "deny-network", network = (allow = [])),
  ],
  sockets = [
    (name = "http", address = "127.0.0.1:${port}", http = (), service = "main"),
  ],
);

const pyodideWorker :Workerd.Worker = (
  modules = [
${modules.join(",\n")}
  ],
  bindings = [
    (name = "PACKAGES", service = "packages"),
    (name = "UNSAFE_EVAL", unsafeEval = void),
  ],
  globalOutbound = "deny-network",
  compatibilityDate = "2026-09-21",
  compatibilityFlags = ["python_workers"],
);
`;
    const cfgPath = join(scratch, "pyodide.capnp");
    await writeFile(cfgPath, capnp, "utf8");

    let stderr = "";
    const child = spawn(workerdBin, ["serve", "--experimental", cfgPath], {
      stdio: ["ignore", "pipe", "pipe"],
      env: workerdEnv(),
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });

    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await Promise.race([
          new Promise((done) => child.once("exit", done)),
          new Promise((done) => setTimeout(done, 3000)),
        ]);
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          await new Promise((done) => child.once("exit", done));
        }
      }
      await rm(scratch, { recursive: true, force: true });
    });

    let ready;
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`workerd exited early (${child.exitCode}):\n${stderr}`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/ready`, {
          signal: AbortSignal.timeout(30000),
        });
        if (res.ok) {
          ready = await res.json();
          break;
        }
      } catch {
        // still starting
      }
      await new Promise((done) => setTimeout(done, 200));
    }
    assert.ok(ready, `workerd did not become ready:\n${stderr}`);
    assert.equal(typeof ready.instanceId, "string");
    assert.ok(ready.linearMemory > 0);
    assert.ok(Array.isArray(ready.included) && ready.included.length > 0);

    const run = async (source, id) => {
      const cellId = `cell-${id}`;
      const res = await fetch(`http://127.0.0.1:${port}/execute`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ source, execution_id: id, cell_id: cellId }),
        signal: AbortSignal.timeout(30000),
      });
      assert.equal(res.status, 200, await res.clone().text());
      return validateExecutionResult(await res.json(), id, {
        cellId,
        sourceHash: sha256(source),
      });
    };

    const first = await run(
      "import pandas as pd\nx = 41\nprint('hello workerd')\npd.DataFrame({'v': [1, 2]})",
      "exec-1",
    );
    assert.equal(first.success, true);
    assert.equal(first.outputs[0].output_type, "stream");
    assert.equal(first.outputs[0].text, "hello workerd\n");
    assert.ok(first.outputs.at(-1).data["application/vnd.apache.arrow.stream"]);
    assert.match(first.outputs.at(-1).data["text/html"], /<table/);

    const persisted = await run("x + 1", "exec-2");
    assert.equal(persisted.success, true);
    assert.equal(persisted.outputs[0].data["text/plain"], "42");

    const plot = await run("import matplotlib.pyplot as plt\nplt.plot([1, 2], [3, 4]);", "exec-3");
    assert.equal(plot.success, true);
    assert.ok(plot.outputs.some((o) => o.data?.["image/png"]?.startsWith("iVBOR")));

    const err = await run("1 / 0", "exec-4");
    assert.equal(err.success, false);
    assert.equal(err.outputs[0].data[tracebackMime].ename, "ZeroDivisionError");

    const recovered = await run("x + 2", "exec-5");
    assert.equal(recovered.success, true);
    assert.equal(recovered.outputs[0].data["text/plain"], "43");

    const denied = await run("import js\nawait js.fetch('https://example.com')", "exec-6");
    assert.equal(denied.success, false);
    assert.ok(denied.outputs.some((o) => o.data?.[tracebackMime] || o.output_type === "error"));

    const shellDenied = await run("!echo nope", "exec-7");
    assert.equal(shellDenied.success, false);
    assert.ok(
      shellDenied.outputs.some((o) => o.data?.[tracebackMime] || o.output_type === "error"),
    );

    const streamSource = "print('line-1')\nprint('line-2')\nx + 3";
    const streamRes = await fetch(`http://127.0.0.1:${port}/execute`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        source: streamSource,
        execution_id: "exec-8",
        cell_id: "cell-exec-8",
        stream: true,
      }),
      signal: AbortSignal.timeout(30000),
    });
    assert.equal(streamRes.status, 200);
    const events = (await streamRes.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.ok(events.some((ev) => ev.type === "stream" && ev.text.includes("line-1")));
    const finalEvent = events.at(-1);
    assert.equal(finalEvent?.type, "result");
    const validatedStream = validateExecutionResult(finalEvent.result, "exec-8", {
      cellId: "cell-exec-8",
      sourceHash: sha256(streamSource),
    });
    assert.equal(validatedStream.success, true);
    assert.equal(validatedStream.outputs.at(-1).data["text/plain"], "44");
  },
);
