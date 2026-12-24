// @ts-check
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startLocalOutputFrame } from "./local-output-frame.mjs";
const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.PAGES_PORT || 9894);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid PAGES_PORT");
// The loopback name in the public origin. celld listens on 127.0.0.1 under
// either name. A native MCP client also listens on a loopback name for its
// OAuth callback, and Pages refuses a callback on its own hostname: pick the
// name the client does not use.
const host = process.env.PAGES_HOST || "localhost";
if (!["localhost", "127.0.0.1"].includes(host))
  throw new Error("PAGES_HOST must be localhost or 127.0.0.1");
const origin = `http://${host}:${port}`;
// A real local authsu can replace the loopback OIDC fixture. Use the Pages
// origin registered with that issuer (upstream's default is localhost:9894).
const authsuUrl = process.env.PAGES_AUTHSU_URL;
// The build serves its view libraries from this origin. When running on
// localhost without an explicit PAGES_OUTPUT_FRAME_URL, start a local
// loopback output-frame host on 127.0.0.1 so Vega-Lite and module views work
// out of the box.
const localOutputFrame =
  !process.env.PAGES_OUTPUT_FRAME_URL && host === "localhost"
    ? await startLocalOutputFrame(origin)
    : null;
const configuredFrameUrl = process.env.PAGES_OUTPUT_FRAME_URL
  ? new URL(process.env.PAGES_OUTPUT_FRAME_URL).href
  : localOutputFrame?.url;
let secret;
try {
  secret = (await readFile(path.join(app, "dist/.dev.vars"), "utf8")).match(
    /NOTEBOOK_CLOUD_APP_SESSION_SECRET=(.+)/,
  )?.[1];
} catch {}
secret ||= randomBytes(32).toString("hex");
await writeFile(
  path.join(app, "dist/.dev.vars"),
  [
    `NOTEBOOK_CLOUD_APP_SESSION_SECRET=${secret}`,
    "NOTEBOOK_CLOUD_LOCAL_OIDC=true",
    ...(configuredFrameUrl ? [`PAGES_OUTPUT_FRAME_URL=${configuredFrameUrl}`] : []),
    ...(process.env.PAGES_E2E_ONLY === "true" ? ["PAGES_E2E_ONLY=true"] : []),
    `PAGES_CATALOG_INDEX=${process.env.PAGES_CATALOG_INDEX ?? "1"}`,
    // Body-text search (worker/search-gate.ts) is on unless
    // PAGES_SEARCH_INDEX says otherwise: `false` turns it off.
    ...(process.env.PAGES_SEARCH_INDEX
      ? [`PAGES_SEARCH_INDEX=${process.env.PAGES_SEARCH_INDEX}`]
      : []),
    // celld strips outer quotes but preserves the backslashes in nested JSON.
    // Keep this binding on one line without double-encoding the array.
    ...(process.env.PAGES_ACCOUNT_LINKS
      ? [`PAGES_ACCOUNT_LINKS=${JSON.stringify(JSON.parse(process.env.PAGES_ACCOUNT_LINKS))}`]
      : []),
    "NOTEBOOK_CLOUD_OIDC_FLOW=server",
    `NOTEBOOK_CLOUD_PUBLIC_ORIGIN=${origin}`,
    `NOTEBOOK_CLOUD_OIDC_ISSUER=${origin}/dev/oidc`,
    "NOTEBOOK_CLOUD_OIDC_CLIENT_ID=pages-next-local",
    "NOTEBOOK_CLOUD_OIDC_AUDIENCE=pages-next-local",
    "NOTEBOOK_CLOUD_OIDC_PRINCIPAL_NAMESPACE=pages-next-local",
    ...[
      "PAGES_AUTHSU_URL",
      "PAGES_AUTHSU_CLIENT_SECRET",
      "PAGES_AUTHSU_RESOURCE",
      "PAGES_AUTHSU_PRINCIPAL_NAMESPACE",
      "PAGES_SIGNED_OUT_HOME",
      "PAGES_BRAND_NAME",
    ]
      .filter((key) => process.env[key])
      .map((key) => `${key}=${JSON.stringify(process.env[key])}`),
  ].join("\n") + "\n",
  { mode: 0o600 },
);
console.log(
  authsuUrl
    ? `Pages: ${origin}. Signs in with authsu at ${authsuUrl}. State persists under dist/.celld.`
    : `Pages: ${origin}. Local OIDC signs in as dev@localhost. State persists under dist/.celld.\n` +
        `Sign in as someone else: ${origin}/dev/oidc/accounts?next=${encodeURIComponent("/api/auth/login")}\n` +
        "Demo data: pnpm run seed",
);
const child = spawn(
  "celld",
  ["dev", "dist", "--host", "127.0.0.1", "--port", String(port), "--no-watch", "--logs"],
  { cwd: app, stdio: "inherit" },
);
for (const signal of /** @type {const} */ (["SIGINT", "SIGTERM"]))
  process.on(signal, () => child.kill(signal));
child.on("exit", async (code) => {
  await localOutputFrame?.close();
  process.exit(code ?? 1);
});
