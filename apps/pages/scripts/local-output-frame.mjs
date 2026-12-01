// Starts a loopback output-frame HTTP server (output/worker.mjs) on
// 127.0.0.1:0 with localFrameCsp(pageOrigin), so local dev and E2E suites
// render interactive Vega-Lite, module, and anywidget views across origins
// without touching the network.
import { createServer } from "node:http";
import outputWorker from "../output/worker.mjs";
import { localFrameCsp } from "./local-frame-csp.mjs";

export async function startLocalOutputFrame(pageOrigin) {
  const server = createServer(async (req, res) => {
    const response = await outputWorker.fetch(
      new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers: req.headers }),
    );
    const headers = Object.fromEntries(response.headers);
    if (headers["content-security-policy"])
      headers["content-security-policy"] = localFrameCsp(pageOrigin);
    res.writeHead(response.status, headers);
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    url: `${origin}/frame/v2/`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
