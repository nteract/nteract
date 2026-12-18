import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CODEX_INSTALLER_PATH, codexInstallCommand } from "../codex-installer.ts";
import { codexMarketplaceJson, codexPluginFiles } from "../codex-plugin.ts";
import worker from "../worker/gateway.ts";

const origin = "https://pages.example";
const env = {
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
  PAGES_OAUTH_METADATA_EGRESS: "public-https",
  PAGES_BRAND_NAME: 'Docs "team" $HOME',
};
const url = origin + CODEX_INSTALLER_PATH;

test("the public installer follows the plugin's discovery gate and HTTP methods", async () => {
  const get = await worker.fetch(new Request(url), env);
  assert.equal(get.status, 200);
  assert.match(get.headers.get("content-type"), /^text\/plain/);
  assert.equal(get.headers.get("x-content-type-options"), "nosniff");
  const head = await worker.fetch(new Request(url, { method: "HEAD" }), env);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.equal((await worker.fetch(new Request(url, { method: "POST" }), env)).status, 405);
  assert.equal(
    (await worker.fetch(new Request(url), { NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin })).status,
    404,
  );
  const authsu = await worker.fetch(new Request(url), {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
    PAGES_AUTHSU_URL: "https://auth.example",
  });
  assert.equal(authsu.status, 200);
});

// Run the actual command and Python. Only network delivery and the Codex CLI
// are stand-ins. Neither the developer's marketplace nor auth store is used.
async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "pages install "));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const catalog = join(home, ".agents/plugins/marketplace.json");
  const folder = join(home, ".codex/plugins/pages");
  const script = await (await worker.fetch(new Request(url), env)).text();
  writeFileSync(join(home, "installer"), script);
  writeFileSync(
    join(home, "curl"),
    `#!/bin/sh
[ "$2" = "${url}" ] || exit 1
cat "$HOME/installer"
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(home, "codex"),
    `#!/bin/sh
echo "$*" >> "$HOME/calls"
case "$*" in
  "plugin add pages@"*) touch "$HOME/installed" ;;
  "mcp list --json")
    printf '%s' "\${LISTING:-[]}"
    exit "\${LIST_RESULT:-0}" ;;
  "mcp get pages --json")
    if [ -e "$HOME/installed" ] && [ -n "$AFTER_INSTALL" ]; then echo "$AFTER_INSTALL"; exit 0; fi
    if [ -n "$CONFIG" ]; then echo "$CONFIG"; exit 0; fi
    if [ ! -e "$HOME/installed" ] && [ -z "$SERVER" ]; then
      echo "Lookup failed" >&2
      exit 1
    fi
    printf '{"enabled":true,"transport":{"url":"%s"}}' "\${SERVER:-${origin}/mcp}" ;;
  "mcp login pages") exit "\${LOGIN_RESULT:-0}" ;;
  *) exit 9 ;;
esac
`,
    { mode: 0o755 },
  );
  function run(extra = {}) {
    return spawnSync("bash", ["-c", codexInstallCommand(origin)], {
      cwd: home,
      encoding: "utf8",
      timeout: 15000,
      env: {
        HOME: home,
        CODEX_HOME: join(home, ".codex"),
        PATH: home + ":" + process.env.PATH,
        ...extra,
      },
    });
  }
  function existing(content) {
    mkdirSync(join(home, ".agents/plugins"), { recursive: true });
    writeFileSync(catalog, content);
  }
  return { home, catalog, folder, run, existing };
}

const read = (file) => readFileSync(file, "utf8");

test("one paste installs every ZIP file and retries a cancelled sign-in without duplicate entries", async (t) => {
  const { home, catalog, folder, run } = await fixture(t);
  assert.equal(run({ LOGIN_RESULT: "7" }).status, 7);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(read(catalog)), JSON.parse(codexMarketplaceJson()));
  for (const { path, content } of codexPluginFiles(env)) {
    assert.equal(read(join(folder, path)), content);
  }
  assert.match(
    read(join(home, "calls")),
    /plugin add pages@personal\nmcp get pages --json\nmcp login pages/,
  );
});

test("only a successful server listing can confirm absence after a failed lookup", async (t) => {
  const { home, catalog, folder, run } = await fixture(t);
  for (const extra of [
    { LIST_RESULT: "1" },
    { LISTING: "malformed" },
    { LISTING: "{}" },
    { LISTING: "[{}]" },
    { LISTING: '[{"name":"pages","enabled":false}]' },
  ]) {
    assert.notEqual(run(extra).status, 0);
    assert.equal(existsSync(catalog), false);
    assert.equal(existsSync(folder), false);
  }
  assert.doesNotMatch(read(join(home, "calls")), /plugin add|mcp login/);
  assert.equal(run({ LISTING: '[{"name":"other"}]' }).status, 0);
});

test("merge into a named marketplace and preserve its metadata, policies and other entries", async (t) => {
  const { home, catalog, run, existing } = await fixture(t);
  const custom = {
    name: "my-tools",
    interface: { displayName: "My tools" },
    plugins: [{ name: "notes", source: { source: "local", path: "./notes" } }],
  };
  existing(JSON.stringify(custom));
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(read(join(home, "calls")), /plugin add pages@my-tools/);
  const merged = JSON.parse(read(catalog));
  assert.deepEqual(merged, {
    ...custom,
    plugins: [...custom.plugins, JSON.parse(codexMarketplaceJson("entry"))],
  });
  merged.plugins[1].policy.authentication = "ON_USE";
  const unchanged = JSON.stringify(merged);
  existing(unchanged);
  assert.equal(run().status, 0);
  assert.equal(read(catalog), unchanged);
});

test("stop before sign-in on invalid or conflicting setup without overwriting local files", async (t) => {
  const { home, catalog, folder, run, existing } = await fixture(t);
  for (const content of [
    "{",
    '{"name":"one","name":"two","plugins":[]}',
    JSON.stringify({
      name: "custom",
      plugins: Array(2).fill(JSON.parse(codexMarketplaceJson("entry"))),
    }),
    '{"name":"custom","plugins":{}}',
    '{"name":"custom","plugins":[{"name":"pages","source":{"source":"local","path":"./other"}}]}',
  ]) {
    existing(content);
    assert.notEqual(run().status, 0);
    assert.equal(read(catalog), content);
    assert.equal(existsSync(folder), false);
  }
  existing(codexMarketplaceJson());
  assert.notEqual(run({ SERVER: "https://other.example/mcp" }).status, 0);
  assert.equal(existsSync(folder), false);
  assert.doesNotMatch(read(join(home, "calls")), /plugin add|mcp login/);
});

test("leave symlinked marketplace files and plugin directories untouched", async (t) => {
  for (const target of ["catalog", "folder"]) {
    const { home, catalog, folder, run } = await fixture(t);
    const original = join(home, "original");
    if (target === "catalog") {
      mkdirSync(join(home, ".agents/plugins"), { recursive: true });
      writeFileSync(original, '{"name":"custom","plugins":[]}');
      symlinkSync(original, catalog);
    } else {
      mkdirSync(join(home, ".codex/plugins"), { recursive: true });
      mkdirSync(original);
      symlinkSync(original, folder);
    }
    const result = run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /symlink/);
    if (target === "catalog") assert.equal(read(catalog), '{"name":"custom","plugins":[]}');
    else assert.equal(existsSync(catalog), false);
    assert.doesNotMatch(read(join(home, "calls")), /plugin add|mcp login/);
  }
});

test("refresh the same deployment with a recoverable backup, never replace a different one", async (t) => {
  const { folder, run } = await fixture(t);
  assert.equal(run().status, 0);
  const readme = join(folder, "README.md");
  writeFileSync(readme, "Older version");
  const update = run();
  assert.equal(update.status, 0, update.stderr);
  const backup = update.stdout.match(/Previous Pages plugin saved in (.*)/)[1];
  assert.equal(read(join(backup, "README.md")), "Older version");
  assert.match(read(readme), /One-command install/);
  const manifest = join(folder, "plugin.json");
  const original = read(manifest);
  writeFileSync(manifest, '{"name":"other"}');
  assert.notEqual(run().status, 0);
  assert.equal(read(manifest), '{"name":"other"}');
  writeFileSync(manifest, original);
  const mcp = join(folder, "mcp.json");
  const other = read(mcp).replace(origin, "https://other.example");
  writeFileSync(mcp, other);
  assert.notEqual(run().status, 0);
  assert.equal(read(mcp), other);
});

test("a failed download is a failed command and leaves the marketplace alone", async (t) => {
  const { home, catalog, folder, run } = await fixture(t);
  writeFileSync(join(home, "curl"), "#!/bin/sh\nexit 22\n");
  assert.equal(run().status, 22);
  writeFileSync(join(home, "curl"), "#!/bin/sh\nexit 0\n");
  const empty = run();
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /empty installer/);
  assert.equal(existsSync(catalog), false);
  assert.equal(existsSync(folder), false);
});

test("refuse disabled servers or custom credentials before writing or logging in", async (t) => {
  const { home, run, folder, catalog } = await fixture(t);
  for (const extra of [
    { enabled: false },
    { http_headers_helper: ["helper"] },
    { bearer_token_env_var: "TOKEN" },
    { http_headers: { "X-Api-Key": "private-marker" } },
    { env_http_headers: { Authorization: "TOKEN" } },
  ]) {
    const { enabled = true, ...headers } = extra;
    const result = run({
      CONFIG: JSON.stringify({ enabled, transport: { url: origin + "/mcp", ...headers } }),
    });
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stderr + result.stdout, /private-marker/);
    assert.equal(existsSync(catalog), false);
    assert.equal(existsSync(folder), false);
  }
  assert.doesNotMatch(read(join(home, "calls")), /plugin add|mcp login/);
});

test("verify the effective server again after installation before starting OAuth", async (t) => {
  for (const transport of [null, { url: "https://wrong.example/mcp" }]) {
    const { home, run } = await fixture(t);
    const result = run({ AFTER_INSTALL: JSON.stringify({ enabled: true, transport }) });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Check .*mcp_servers.pages/);
    assert.match(read(join(home, "calls")), /plugin add/);
    assert.doesNotMatch(read(join(home, "calls")), /mcp login/);
  }
});
