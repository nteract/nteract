import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { createZip } from "./zip.ts";

function inspectWithPythonZipfile(archive) {
  const script = `
import io, json, sys, zipfile
raw = sys.stdin.buffer.read()
with zipfile.ZipFile(io.BytesIO(raw), "r") as zf:
    bad = zf.testzip()
    assert bad is None, f"CRC mismatch on {bad}"
    out = {name: zf.read(name).decode("utf-8") for name in zf.namelist()}
print(json.dumps(out))
`;
  const stdout = execFileSync("python3", ["-c", script], { input: Buffer.from(archive) });
  return JSON.parse(stdout.toString("utf8"));
}

test("createZip produces a valid deterministic archive readable by standard zipfile", () => {
  const entries = [
    { path: ".claude-plugin/plugin.json", content: '{"name":"pages"}\n' },
    { path: ".mcp.json", content: '{"mcpServers":{}}\n' },
    { path: "skills/pages/SKILL.md", content: "# Pages — shared documents\n" },
  ];

  const first = createZip(entries);
  const second = createZip(entries);
  assert.deepEqual(first, second);

  const extracted = inspectWithPythonZipfile(first);
  assert.deepEqual(extracted, {
    ".claude-plugin/plugin.json": '{"name":"pages"}\n',
    ".mcp.json": '{"mcpServers":{}}\n',
    "skills/pages/SKILL.md": "# Pages — shared documents\n",
  });
});

test("createZip supports binary Uint8Array entries and empty files", () => {
  const binary = new Uint8Array([0, 1, 2, 254, 255]);
  const archive = createZip([
    { path: "empty.txt", content: "" },
    { path: "dir/bin.dat", content: binary },
  ]);
  const script = `
import io, sys, zipfile
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()), "r") as zf:
    assert zf.testzip() is None
    assert zf.read("empty.txt") == b""
    assert list(zf.read("dir/bin.dat")) == [0, 1, 2, 254, 255]
`;
  execFileSync("python3", ["-c", script], { input: Buffer.from(archive) });
});

test("createZip preserves UTF-8 entry paths", () => {
  const archive = createZip([{ path: "skills/pagés/SKILL.md", content: "héllo\n" }]);
  assert.deepEqual(inspectWithPythonZipfile(archive), {
    "skills/pagés/SKILL.md": "héllo\n",
  });
});

test("createZip rejects unsafe, duplicate, and oversized entries", () => {
  for (const bad of ["", "/abs", "a/../b", "a/./b", "a\\b", "dir/", "a//b", "a\0b"]) {
    assert.throws(() => createZip([{ path: bad, content: "x" }]), /Invalid zip entry path/);
  }
  assert.throws(
    () =>
      createZip([
        { path: "a.txt", content: "1" },
        { path: "a.txt", content: "2" },
      ]),
    /Duplicate zip entry path/,
  );
  const oversized = /** @type {Uint8Array} */ ({ length: 0x1_0000_0000 });
  assert.throws(
    () => createZip([{ path: "huge.bin", content: oversized }]),
    /exceeds 32-bit size limit/,
  );
});
