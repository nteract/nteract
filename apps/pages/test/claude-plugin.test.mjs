import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import {
  CLAUDE_PLUGIN_PATH,
  claudePluginArchive,
  claudePluginEnabled,
  claudePluginFilename,
  claudePluginResponse,
} from "../claude-plugin.ts";
import { NONCE_MAX_LENGTH, NONCE_MIN_LENGTH } from "../model/nonce.ts";
import worker from "../worker/gateway.ts";

function unzipEntries(bytes) {
  const script = `
import io, json, sys, zipfile
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()), "r") as zf:
    bad = zf.testzip()
    assert bad is None, f"CRC mismatch on {bad}"
    print(json.dumps({name: zf.read(name).decode("utf-8") for name in zf.namelist()}))
`;
  const stdout = execFileSync("python3", ["-c", script], { input: Buffer.from(bytes) });
  return JSON.parse(stdout.toString("utf8"));
}

const origin = "https://pages-dev.kiloapps.io";

const cimdEnv = {
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
  PAGES_OAUTH_METADATA_EGRESS: "public-https",
};

const authsuEnv = {
  NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "https://draft.quill.pub",
  PAGES_AUTHSU_URL: "https://auth.quill.pub",
};

test("claudePluginEnabled follows CIMD and authsu OAuth availability", () => {
  assert.equal(claudePluginEnabled({ NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin }), false);
  assert.equal(claudePluginEnabled(cimdEnv), true);
  assert.equal(claudePluginEnabled(authsuEnv), true);
});

test("claudePluginArchive bakes deployment origin into manifest, .mcp.json, skill, and README", () => {
  const { filename, bytes } = claudePluginArchive(cimdEnv);
  assert.equal(filename, "pages-pages-dev-kiloapps-io-plugin.zip");

  const entries = unzipEntries(bytes);
  assert.deepEqual(Object.keys(entries), [
    ".claude-plugin/plugin.json",
    ".mcp.json",
    "skills/pages/SKILL.md",
    "README.md",
  ]);

  const manifest = JSON.parse(entries[".claude-plugin/plugin.json"]);
  assert.equal(manifest.name, "pages");
  assert.equal(manifest.homepage, `${origin}/connect`);
  assert.equal("network" in manifest, false);
  assert.equal("mcpServers" in manifest, false);
  assert.equal("userConfig" in manifest, false);

  const mcp = JSON.parse(entries[".mcp.json"]);
  assert.deepEqual(mcp, {
    mcpServers: {
      pages: {
        type: "http",
        url: `${origin}/mcp`,
        oauth: { scopes: "pages:read pages:write" },
      },
    },
  });

  const skill = entries["skills/pages/SKILL.md"];
  assert.ok(skill.includes(`Deployment: ${origin}`));
  assert.ok(skill.includes(`${origin}/llms.txt`));
  assert.ok(skill.includes(`${NONCE_MIN_LENGTH}–${NONCE_MAX_LENGTH} non-control characters`));
  assert.ok(!skill.includes("${user_config."));

  const readme = entries["README.md"];
  assert.ok(readme.includes(`${origin}/mcp`));
  assert.ok(
    readme.includes(`unzip ${filename} -d pages-plugin && claude --plugin-dir ./pages-plugin`),
  );
  const proseWords = readme
    .replace(/```[\s\S]*?```/g, "")
    .trim()
    .split(/\s+/).length;
  assert.ok(proseWords >= 40, `Expected at least 40 prose words in README, got ${proseWords}`);
});

test("claudePluginFilename sanitizes hostnames cleanly", () => {
  assert.equal(claudePluginFilename("https://draft.quill.pub"), "pages-draft-quill-pub-plugin.zip");
  assert.equal(claudePluginFilename("http://127.0.0.1:9894"), "pages-127-0-0-1-9894-plugin.zip");
});

test("claudePluginResponse handles GET, HEAD, disabled deployments, and disallowed methods", async () => {
  const getRes = claudePluginResponse(new Request(origin + CLAUDE_PLUGIN_PATH), cimdEnv);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get("content-type"), "application/zip");
  assert.equal(
    getRes.headers.get("content-disposition"),
    'attachment; filename="pages-pages-dev-kiloapps-io-plugin.zip"',
  );
  const body = new Uint8Array(await getRes.arrayBuffer());
  assert.equal(Number(getRes.headers.get("content-length")), body.byteLength);
  assert.ok(unzipEntries(body)[".mcp.json"]);

  const headRes = claudePluginResponse(
    new Request(origin + CLAUDE_PLUGIN_PATH, { method: "HEAD" }),
    cimdEnv,
  );
  assert.equal(headRes.status, 200);
  assert.equal((await headRes.arrayBuffer()).byteLength, 0);
  assert.equal(Number(headRes.headers.get("content-length")), body.byteLength);

  const disabledRes = claudePluginResponse(new Request(origin + CLAUDE_PLUGIN_PATH), {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN: origin,
  });
  assert.equal(disabledRes.status, 404);

  const postRes = claudePluginResponse(
    new Request(origin + CLAUDE_PLUGIN_PATH, { method: "POST" }),
    cimdEnv,
  );
  assert.equal(postRes.status, 405);
  assert.equal(postRes.headers.get("allow"), "GET, HEAD");
});

test("worker serves /connect/claude-plugin.zip when enabled", async () => {
  const response = await worker.fetch(new Request(origin + CLAUDE_PLUGIN_PATH), cimdEnv);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/zip");
  const entries = unzipEntries(new Uint8Array(await response.arrayBuffer()));
  assert.equal(JSON.parse(entries[".mcp.json"]).mcpServers.pages.url, `${origin}/mcp`);
});
