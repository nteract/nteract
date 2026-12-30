import { startEarlyConnect, startEarlySession } from "./early-session.ts";
import { applyTheme, readThemePreferences } from "./theme.ts";
import { readPageRoute } from "../shared/routes.ts";
import { editorStart, preloadWasm } from "./wasm-preload.ts";
import { enableStartupReload } from "./startup-reload.ts";

// Small synchronous head script; no editor, React or WASM on the first-paint path.
applyTheme(readThemePreferences(window), window);
enableStartupReload(document, () => window.location.reload());
// Where the editor starts at boot it waits for Automerge's WASM: start that
// download now, beside app.js. This blocking script
// is the earliest code that sees the address (the shell is one static file
// for every route, and its CSP admits this exact bootstrap by hash).
if (editorStart(readPageRoute(window.location.href)) === "boot") preloadWasm(window.document);
// Leaves the session request, and on a Page route its connection discovery,
// on window for the viewer to take (early-session.ts). They run while app.js
// and the WASM files download.
startEarlySession(window);
startEarlyConnect(window);
