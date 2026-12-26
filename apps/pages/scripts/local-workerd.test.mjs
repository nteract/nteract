import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { localWorkerd, pagesReady } from "./local-workerd.mjs";

const worker = `
export class Counter {
  constructor(ctx) { this.storage = ctx.storage; }
  async fetch() {
    const count = ((await this.storage.get("count")) ?? 0) + 1;
    await this.storage.put("count", count);
    return new Response(String(count));
  }
}
export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname === "/health") return Response.json({ ok: true });
    await env.DB.exec("CREATE TABLE IF NOT EXISTS seen (n INTEGER)");
    await env.DB.prepare("INSERT INTO seen VALUES (1)").run();
    await env.FILES.put("key", "stored");
    return Response.json({
      loopback: await fetch(env.LOOPBACK).then((r) => r.text(), (error) => String(error)),
      count: await (await env.COUNTER.get(env.COUNTER.idFromName("one")).fetch(request)).text(),
      rows: await env.DB.prepare("SELECT count(*) AS n FROM seen").first("n"),
      file: await (await env.FILES.get("key")).text(),
      kept: env.KEPT,
      links: env.LINKS,
    });
  },
};`;

const listen = async (server) => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
};

test("a local host reaches loopback, binds vars verbatim and keeps state across restarts", async (t) => {
  const project = await mkdtemp(path.join(tmpdir(), "pages-local-workerd-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  const loopback = createServer((_request, response) => response.end("loopback"));
  const loopbackPort = await listen(loopback);
  t.after(() => loopback.close());
  const free = createServer();
  const port = await listen(free);
  await new Promise((resolve) => free.close(resolve));

  await writeFile(path.join(project, "index.js"), worker);
  await writeFile(
    path.join(project, "wrangler.json"),
    JSON.stringify({
      name: "probe",
      main: "index.js",
      no_bundle: true,
      compatibility_date: "2026-10-01",
      durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["Counter"] }],
      d1_databases: [{ binding: "DB", database_name: "db", database_id: "db" }],
      r2_buckets: [{ binding: "FILES", bucket_name: "files" }],
      vars: { KEPT: "from the build", LINKS: "replaced" },
    }),
  );
  const links = '[{"from":"a \\"quoted\\" name","to":"b"}]';
  const origin = `http://127.0.0.1:${port}`;
  const answers = [];
  for (let run = 0; run < 2; run++) {
    const { command, args, env } = await localWorkerd({
      project,
      port,
      vars: { LINKS: links, LOOPBACK: `http://127.0.0.1:${loopbackPort}` },
    });
    const host = spawn(command, args, { env, stdio: "ignore" });
    const exited = new Promise((resolve) => host.once("exit", resolve));
    try {
      await pagesReady(origin, {
        log: "no log",
        stopped: () => (host.exitCode === null ? undefined : "workerd exited"),
      });
      answers.push(await (await fetch(origin)).json());
    } finally {
      host.kill("SIGTERM");
      await exited;
    }
  }
  const answer = { loopback: "loopback", file: "stored", kept: "from the build", links };
  assert.deepEqual(answers, [
    { ...answer, count: "1", rows: 1 },
    { ...answer, count: "2", rows: 2 },
  ]);
  assert.ok(!(await readdir(project)).includes("wrangler.local.json"));
});

test("each start compiles the same config, without the previous start's inside it", async (t) => {
  const project = await mkdtemp(path.join(tmpdir(), "pages-local-workerd-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await writeFile(path.join(project, "index.js"), worker);
  await writeFile(
    path.join(project, "wrangler.json"),
    JSON.stringify({
      name: "probe",
      main: "index.js",
      no_bundle: true,
      compatibility_date: "2026-10-01",
    }),
  );
  const configs = [];
  for (let run = 0; run < 3; run++) {
    const { args } = await localWorkerd({ project, port: 1, vars: {} });
    configs.push(await readFile(args[args.indexOf("-b") + 1]));
  }
  assert.deepEqual(
    configs.map((config) => config.length),
    configs.map(() => configs[0].length),
  );
  assert.ok(configs.every((config) => config.equals(configs[0])));
});

test("waiting for a host that exited fails with the reason and its log", async () => {
  await assert.rejects(
    pagesReady("http://127.0.0.1:1", { log: "workerd.log", stopped: () => "workerd exited" }),
    /workerd exited before Pages was ready; see workerd\.log/,
  );
});
