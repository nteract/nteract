# pages-harness

Execution, verification, and evaluation harness for nteract Pages MCP servers. Provides isolated local `workerd` hosting, remote Streamable-HTTP and loopback stdio MCP clients, sandboxed Python/SQL REPLs (`pydantic-monty`, Pyodide, DuckDB, Parquet) emitting `OutputManifest[]` envelopes, static and headless Chromium render verifiers, and standalone OAuth 2.1 + agent avatar tooling.

## Architecture

| Layer | Modules | Role |
| --- | --- | --- |
| **1. Client & Host** | `http_mcp`, `local_mcp` (`_local_mcp_bridge.mjs`), `pages_oauth`, `agent_profiles`, `ephemeral_workerd` (+ `ephemeral_celld` compat), `inline_page`, `thread_presence`, `mcp_sources` | Talking to live or isolated local Pages servers |
| **2. Verification** | `view_check`, `render_inspect` | Static `/llms/check-view.mjs` + pooled Chromium DOM/SVG geometry & interactive control probes |
| **3. Execution & Tool Loop** | `monty_repl`, `pyodide_repl` (`_pyodide_worker.mjs`), `full_python_repl`, `repl_output`, `tool_loop` | Sandboxed Python/SQL REPLs, bounded previews, validated image attachments, OpenAI tool loop |
| **4. Evals & Datasets** | `table_eval`, `table_tasks`, `table_adapters`, `records`, `sql_datasets` | Reusable eval runners (`pages-table-eval`) and grounded dataset/record bindings |

## Install & Verify

From the `nteract` monorepo root (requires Python `>= 3.10` and `uv`):

```bash
uv sync --package pages-harness
uv run --no-sync pytest python/pages-harness/tests/ -v
```

Standalone install from Git:

```bash
uv pip install "pages-harness @ git+https://github.com/nteract/nteract.git#subdirectory=python/pages-harness"
```

Optional extras:
- `pages-harness[mcp]` — `mcp` + `anyio` for the loopback stdio `PagesMCP` client (`StreamableHttpPagesMCP` in `http_mcp.py` has zero external dependencies).
- `pages-harness[render]` — `playwright` for `HeadlessRenderVerifier`.

## Configuration

All CLIs default to `https://pages.kiloapps.io` and honor `PAGES_ORIGIN` (or `--origin`) for self-hosted deployments. Inside an `nteract` checkout, `ephemeral_workerd`, `_local_mcp_bridge.mjs`, and `_pyodide_worker.mjs` automatically locate `apps/pages/dist`, `apps/pages/package.json`, native `workerd`, and `packages/pyodide-runtime/node_modules/pyodide/pyodide.mjs`.

| Env var | Purpose |
| --- | --- |
| `PAGES_ORIGIN` | Default Pages origin (fallback: `https://pages.kiloapps.io`) |
| `PAGES_TOKEN` | Explicit Bearer token or API key (otherwise uses `~/.config/pages-harness/oauth.json`, mode `0600`) |
| `PAGES_DIST_DIR` | Override built `apps/pages/dist` directory |
| `PAGES_SDK_PACKAGE` | Override `package.json` providing MCP v2 (`@modelcontextprotocol/client`+`server`) or v1 (`@modelcontextprotocol/sdk`) |
| `WORKERD_BIN` | Explicit path to native `workerd` binary |
| `PYODIDE_MODULE_PATH` | Explicit path to `pyodide/pyodide.mjs` |

## CLI Entrypoints

- **`pages-agents`** — Manage registered Pages agent profiles and static PNG/WebP R2 avatars (`<= 64 KiB`, `<= 256×256`).
- **`pages-table-eval`** — Run table-editing evaluation tasks against a live or ephemeral Pages host.

## License

BSD 3-Clause — see the repository root [`LICENSE`](../../LICENSE).
