import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
import {
  CLAUDE_PLUGIN_PATH,
  CLAUDE_PLUGIN_VERSION,
  claudePluginArchive,
  claudePluginEnabled,
  claudePluginFilename,
  claudePluginResponse,
} from "../claude-plugin.ts";
import { PAGES_MCP_ICON_DATA_URL } from "../claude-plugin-icon.ts";
import { NONCE_MAX_LENGTH, NONCE_MIN_LENGTH } from "../model/nonce.ts";
import worker from "../worker/gateway.ts";

function unzipEntries(bytes) {
  const script = `
import base64, io, json, struct, sys, zipfile, zlib
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()), "r") as zf:
    bad = zf.testzip()
    assert bad is None, f"CRC mismatch on {bad}"
    out = {}
    for name in zf.namelist():
        raw = zf.read(name)
        if name.endswith(".png"):
            assert raw[:8] == b"\\x89PNG\\r\\n\\x1a\\n", f"invalid PNG header in {name}"
            w, h, _bd, color_type = struct.unpack(">IIBB", raw[16:26])
            assert color_type == 6, f"expected RGBA PNG in {name}, got color_type={color_type}"
            idat = bytearray()
            pos = 8
            while pos < len(raw):
                length, ctype = struct.unpack(">I4s", raw[pos:pos+8])
                chunk = raw[pos+4:pos+8+length]
                crc = struct.unpack(">I", raw[pos+8+length:pos+12+length])[0]
                assert crc == (zlib.crc32(chunk) & 0xffffffff), f"bad PNG CRC in {name}"
                if ctype == b"IDAT":
                    idat.extend(raw[pos+8:pos+8+length])
                pos += 12 + length
            assert pos == len(raw)
            decompressed = zlib.decompress(bytes(idat))
            # Top-left pixel (x=0, y=0) has no left/up neighbors, so all PNG
            # filters decode it directly from bytes 1..4; alpha must be 0.
            assert decompressed[4] == 0, f"expected transparent corner in {name}, got alpha={decompressed[4]}"
            out[name] = {"width": w, "height": h, "bytes": len(raw)}
        else:
            out[name] = raw.decode("utf-8")
    print(json.dumps(out))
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
    "LICENSE",
    "logo.png",
  ]);
  assert.equal(
    entries["LICENSE"],
    readFileSync(new URL("../../../LICENSE", import.meta.url), "utf8"),
    "PLUGIN_LICENSE_TEXT in claude-plugin.ts must match repo-root LICENSE",
  );
  assert.equal(entries["logo.png"].width, 256);
  assert.equal(entries["logo.png"].height, 256);

  // Verify the inline 96x96 MCP icon is also a valid RGBA PNG with transparent corners.
  const mcpPng = Buffer.from(
    PAGES_MCP_ICON_DATA_URL.slice("data:image/png;base64,".length),
    "base64",
  );
  assert.ok(PAGES_MCP_ICON_DATA_URL.length < 10_000);
  execFileSync(
    "python3",
    [
      "-c",
      `
import struct, sys, zlib
raw = sys.stdin.buffer.read()
assert raw[:8] == b"\\x89PNG\\r\\n\\x1a\\n"
w, h, _bd, ct = struct.unpack(">IIBB", raw[16:26])
assert (w, h, ct) == (96, 96, 6)
idat = bytearray()
pos = 8
while pos < len(raw):
    length, ctype = struct.unpack(">I4s", raw[pos:pos+8])
    assert struct.unpack(">I", raw[pos+8+length:pos+12+length])[0] == (zlib.crc32(raw[pos+4:pos+8+length]) & 0xffffffff)
    if ctype == b"IDAT":
        idat.extend(raw[pos+8:pos+8+length])
    pos += 12 + length
assert zlib.decompress(bytes(idat))[4] == 0
`,
    ],
    { input: mcpPng },
  );

  const manifest = JSON.parse(entries[".claude-plugin/plugin.json"]);
  assert.equal(manifest.name, "pages");
  assert.equal(manifest.displayName, "Pages");
  assert.equal(manifest.version, CLAUDE_PLUGIN_VERSION);
  assert.equal(manifest.homepage, `${origin}/connect`);
  assert.equal(manifest.documentationUrl, `${origin}/connect`);
  assert.equal(manifest.icon, "./logo.png");
  assert.equal("supportUrl" in manifest, false);
  assert.equal("privacyPolicyUrl" in manifest, false);
  assert.equal("termsOfServiceUrl" in manifest, false);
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
  assert.ok(skill.includes("Not available to org members"));
  assert.ok(skill.includes(`${NONCE_MIN_LENGTH}–${NONCE_MAX_LENGTH} non-control characters`));
  assert.ok(!skill.includes("${user_config."));

  const readme = entries["README.md"];
  assert.ok(readme.includes(`${origin}/mcp`));
  assert.ok(readme.includes("Not available to org members"));
  assert.ok(
    readme.includes(`unzip ${filename} -d pages-plugin && claude --plugin-dir ./pages-plugin`),
  );
  const proseWords = readme
    .replace(/```[\s\S]*?```/g, "")
    .trim()
    .split(/\s+/).length;
  assert.ok(proseWords >= 40, `Expected at least 40 prose words in README, got ${proseWords}`);
});

test("claudePluginArchive adopts deployment brand name, skips default icon on custom mark, and omits documentationUrl on loopback http", () => {
  const branded = unzipEntries(
    claudePluginArchive({
      ...cimdEnv,
      PAGES_BRAND_NAME: "Quill",
      PAGES_BRAND_MARK_URL: "https://cdn.example.test/quill.svg",
    }).bytes,
  );
  assert.equal("logo.png" in branded, false);
  const brandedManifest = JSON.parse(branded[".claude-plugin/plugin.json"]);
  assert.equal(brandedManifest.displayName, "Quill");
  assert.equal("icon" in brandedManifest, false);

  const loopback = unzipEntries(
    claudePluginArchive({
      NOTEBOOK_CLOUD_PUBLIC_ORIGIN: "http://127.0.0.1:9894",
      PAGES_OAUTH_METADATA_EGRESS: "public-https",
    }).bytes,
  );
  const loopbackManifest = JSON.parse(loopback[".claude-plugin/plugin.json"]);
  assert.equal("documentationUrl" in loopbackManifest, false);
});

test("claudePluginArchive adds Kilo directory legal and support URLs only on Kilo deployments", () => {
  for (const extra of [{}, { PAGES_BRAND_NAME: "Kilo Pages" }]) {
    const kiloEntries = unzipEntries(
      claudePluginArchive({
        ...cimdEnv,
        PAGES_KILO_APP_URL: "https://app.kilo.ai",
        ...extra,
      }).bytes,
    );
    const kiloManifest = JSON.parse(kiloEntries[".claude-plugin/plugin.json"]);
    assert.equal(kiloManifest.supportUrl, "https://kilo.ai/support");
    assert.equal(kiloManifest.privacyPolicyUrl, "https://kilo.ai/privacy");
    assert.equal(kiloManifest.termsOfServiceUrl, "https://kilo.ai/terms");
  }

  for (const nonKiloEnv of [
    authsuEnv,
    { ...cimdEnv, PAGES_TAILSCALE_LOGINS: "true" },
    { ...cimdEnv, NOTEBOOK_CLOUD_OIDC_ISSUER: "https://oidc.example.test" },
  ]) {
    const entries = unzipEntries(claudePluginArchive(nonKiloEnv).bytes);
    const manifest = JSON.parse(entries[".claude-plugin/plugin.json"]);
    assert.equal("supportUrl" in manifest, false);
    assert.equal("privacyPolicyUrl" in manifest, false);
    assert.equal("termsOfServiceUrl" in manifest, false);
  }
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

test("the skill frontmatter survives brand names with YAML syntax", () => {
  for (const name of ["Acme: Docs", "Docs #1 team", 'The "Quill" \\ Docs', "Quill"]) {
    const { files } = claudePluginArchive({ ...cimdEnv, PAGES_BRAND_NAME: name });
    const skill = files.find((file) => file.path === "skills/pages/SKILL.md").content;
    const frontmatter = parseYaml(skill.split("\n---\n")[0].replace(/^---\n/, ""));
    assert.equal(frontmatter.name, "pages");
    assert.ok(frontmatter.description.startsWith(`Work with ${name} — shared documents`));
    assert.ok(
      frontmatter.description.endsWith("a link to a Page on https://pages-dev.kiloapps.io."),
    );
  }
});
