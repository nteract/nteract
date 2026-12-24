// Unit tests for @nteract/output-frame/jsx (sucrase JSX transpiler).
import assert from "node:assert/strict";
import { test } from "node:test";
import { transpileJsx, transpileJsxBytes } from "@nteract/output-frame/jsx";

test("transpileJsx leaves plain JS untouched and transpiles JSX with automatic runtime", () => {
  const plain = "export const x = 1 + 2;\n";
  assert.equal(transpileJsx(plain), plain);

  const comparison = "export const less = (a, b) => a < b && b > 0;\n";
  assert.equal(transpileJsx(comparison), comparison);

  const jsx = `export function App({ name }) { return <><div className="hi">{name}</div></>; }`;
  const out = transpileJsx(jsx);
  assert.match(out, /from "react\/jsx-runtime"/);
  assert.match(out, /_jsx\(['"]div['"]/);
  assert.match(out, /_Fragment/);
});

test("transpileJsxBytes skips decode without '<' and enforces the 5 MiB cap", () => {
  const enc = new TextEncoder();
  const plainBytes = enc.encode("export const a = 1;");
  assert.equal(transpileJsxBytes(plainBytes), plainBytes);

  const jsxBytes = enc.encode("export const el = () => <span>ok</span>;");
  const compiled = new TextDecoder().decode(transpileJsxBytes(jsxBytes));
  assert.match(compiled, /from "react\/jsx-runtime"/);
  assert.match(compiled, /_jsx\(['"]span['"]/);

  assert.throws(() => transpileJsx("a".repeat(5 * 1024 * 1024 + 1)), /at most 5 MiB/);
  assert.throws(() => transpileJsx("<" + "a".repeat(5 * 1024 * 1024)), /at most 5 MiB/);
  assert.throws(() => transpileJsxBytes(new Uint8Array(5 * 1024 * 1024 + 1)), /at most 5 MiB/);

  // Newer JS syntax that Sucrase cannot parse falls back to original bytes so
  // the browser's native ESM parser decides.
  const deferBytes = enc.encode(
    'import defer * as lib from "d3"; export const ok = (a, b) => a < b;',
  );
  assert.equal(transpileJsxBytes(deferBytes), deferBytes);
});
