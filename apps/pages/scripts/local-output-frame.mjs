// @ts-check
// Starts a loopback output-frame HTTP server (output/worker.ts) on
// 127.0.0.1:0 with localFrameCsp(pageOrigin), so local dev and E2E suites
// render interactive Vega-Lite, module, and anywidget views across origins
// without touching the network.
import { createServer } from "node:http";
import { localFrameCsp } from "./local-frame-csp.mjs";

/** @param {string} pageOrigin */
export async function startLocalOutputFrame(pageOrigin) {
  // Imported lazily because scripts/e2e.mjs and scripts/dev.mjs run
  // scripts/build.mjs (which generates .output-dist/frame-html.mjs) after
  // top-level module evaluation.
  const { default: outputWorker } = await import("../output/worker.ts");
  const server = createServer(async (req, res) => {
    const incoming = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (Array.isArray(value)) for (const item of value) incoming.append(name, item);
      else if (value !== undefined) incoming.set(name, value);
    }
    const response = await outputWorker.fetch(
      new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers: incoming }),
    );
    const headers = Object.fromEntries(response.headers);
    if (headers["content-security-policy"])
      headers["content-security-policy"] = localFrameCsp(pageOrigin);
    res.writeHead(response.status, headers);
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing loopback address");
  const { port } = address;
  const origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    url: `${origin}/frame/v2/`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
