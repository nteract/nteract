# pages-harness

Execution, verification, and evaluation harness for nteract Pages MCP servers. Provides isolated local `workerd` hosting, remote Streamable-HTTP and loopback stdio MCP clients, Python/SQL REPLs (`pydantic-monty`, Pyodide, DuckDB, Parquet, and trusted-code subprocess Python) emitting `OutputManifest[]` envelopes, static and headless Chromium render verifiers, and standalone OAuth 2.1 + agent avatar tooling.

## Architecture

| Layer | Modules | Role |
| --- | --- | --- |
| **1. Client & Host** | `http_mcp`, `local_mcp` (`_local_mcp_bridge.mjs`), `pages_oauth`, `agent_profiles`, `ephemeral_workerd` (+ `ephemeral_celld` compat), `inline_page`, `thread_presence`, `mcp_sources` | Talking to live or isolated local Pages servers |
| **2. Verification** | `view_check`, `render_inspect` | Static `/llms/check-view.mjs` + pooled Chromium DOM/SVG geometry & interactive control probes |
| **3. Execution & Tool Loop** | `monty_repl`, `pyodide_repl` (`_pyodide_worker.mjs`), `full_python_repl`, `repl_output`, `tool_loop` | Python/SQL REPLs (`MontyRepl` capability-restricted interpreter; `PyodideRepl` aligned with `@nteract/pyodide-runtime` on jailed native `workerd` by default or Node when host RPC extensions are attached; `FullPythonRepl` trusted-code subprocess), bounded previews, validated image attachments, OpenAI tool loop |
| **4. Evals & Datasets** | `table_eval`, `table_tasks`, `table_adapters`, `records`, `sql_datasets` | Reusable eval runners (`pages-table-eval`) and grounded dataset/record bindings |

> **Security note on REPL backends:** `MontyRepl` (`pydantic-monty`) restricts host capabilities inside the interpreter. `PyodideRepl(backend="workerd")` (the default under `backend="auto"` when `workerd` and built `packages/pyodide-runtime/dist/session.js` are present and no synchronous `extensions` are passed) runs `@nteract/pyodide-runtime` inside a native `workerd` V8 isolate with `globalOutbound = deny-network` (no network, no host filesystem). `PyodideRepl(backend="node")` runs under Node with default `jsglobals` (MEMFS does not isolate the JS host), and `FullPythonRepl` runs a temporary `python -I` subprocess without OS filesystem or network isolation — run those two inside an external container/sandbox for untrusted code.

## Install & Verify

From the `nteract` monorepo root (requires Python `>= 3.10` and `uv`):

```bash
uv sync --package pages-harness --group dev
uv run --no-sync pytest python/pages-harness/tests/ -v
```

Standalone install from Git:

```bash
uv pip install "pages-harness @ git+https://github.com/nteract/nteract.git#subdirectory=python/pages-harness"
```

Optional extras & runtimes:
- `pages-harness[mcp]` — `mcp` + `anyio` for the loopback stdio `PagesMCP` client (`StreamableHttpPagesMCP` in `http_mcp.py` has zero external dependencies).
- `pages-harness[render]` — `playwright` for `HeadlessRenderVerifier`.
- Node.js (optional for unit tests; tests requiring Node or Pyodide skip cleanly when unavailable) — needed for `_local_mcp_bridge.mjs`, `_pyodide_worker.mjs`, and `/llms/check-view.mjs`.

## CLI Entrypoints & Configuration

Inside an `nteract` checkout, `ephemeral_workerd`, `_local_mcp_bridge.mjs`, and `PyodideRepl` automatically locate `apps/pages/dist`, `apps/pages/package.json`, native `workerd`, and `packages/pyodide-runtime` (`dist/session.js` + `runtime/session.py` + `node_modules/pyodide/pyodide.mjs`).

### `pages-agents` (Hosted or Self-Hosted Pages)
Manages registered Pages agent profiles and static PNG/WebP R2 avatars (`<= 64 KiB`, `<= 256×256`). Defaults to `PAGES_ORIGIN` or `https://pages.kiloapps.io` (override with `--origin`), authenticating via `PAGES_TOKEN` or `~/.config/pages-harness/oauth.json` (`pages-agents list --login`).

### `pages-table-eval` (Local Ephemeral or Loopback Pages)
Runs table-editing evaluation tasks against a fresh ephemeral local `workerd` instance (default) or an explicit loopback `--origin http://localhost:<port>`. Requires `pages-harness[mcp]`, Node.js, a built `apps/pages/dist`, native `workerd`, and a `package.json` providing MCP v2 (`@modelcontextprotocol/client`+`server`) or v1 (`@modelcontextprotocol/sdk`).

| Env var | Purpose |
| --- | --- |
| `PAGES_ORIGIN` | Default Pages origin for `pages-agents` & `pages_oauth` (fallback: `https://pages.kiloapps.io`) |
| `PAGES_TOKEN` | Explicit Bearer token or API key for `pages-agents` |
| `PAGES_DIST_DIR` | Override built `apps/pages/dist` directory |
| `PAGES_SDK_PACKAGE` | Override `package.json` providing MCP v2 or v1 packages |
| `WORKERD_BIN` | Explicit path to native `workerd` binary |
| `PYODIDE_RUNTIME_DIR` | Explicit path to built `packages/pyodide-runtime` directory |
| `PYODIDE_MODULE_PATH` | Explicit path to `pyodide/pyodide.mjs` |

## License

BSD 3-Clause — see [`LICENSE`](LICENSE).
