import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { connect } from "node:tls";
import { createHash } from "node:crypto";
import { proxyBrowserArgs, startEdgeProxy } from "./edge-proxy.mjs";

test("the benchmark trusts only its loopback listener's public key", async (t) => {
  const proxy = await startEdgeProxy("http://127.0.0.1", { http2: true });
  t.after(proxy.close);
  // Read the throwaway certificate directly from this test's local listener.
  const socket = connect({
    host: "127.0.0.1",
    port: Number(new URL(proxy.origin).port),
    servername: "localhost",
    ALPNProtocols: ["h2"],
    rejectUnauthorized: false,
  });
  t.after(() => socket.destroy());
  await once(socket, "secureConnect");
  assert.equal(socket.alpnProtocol, "h2");
  const pin = createHash("sha256").update(socket.getPeerCertificate().pubkey).digest("base64");
  assert.deepEqual(
    proxyBrowserArgs(proxy.spki).filter((arg) => arg.includes("certificate")),
    [`--ignore-certificate-errors-spki-list=${pin}`],
  );
});

test("the plaintext benchmark has no certificate exception", async (t) => {
  const proxy = await startEdgeProxy("http://127.0.0.1");
  t.after(proxy.close);
  assert.equal(
    proxyBrowserArgs(proxy.spki).some((arg) => arg.includes("certificate")),
    false,
  );
});
