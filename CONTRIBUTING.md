# Contributing to nteract

This repository contains nteract notebooks, Pages, and shared runtime and UI
libraries. Start with the workflow for the project you want to change:

| Project | Start here |
|---------|------------|
| Notebooks, daemon, and client libraries | The setup and build commands below |
| Pages | [Pages guide](apps/pages/README.md) and [contributor instructions](apps/pages/AGENTS.md) |
| Sift | [Standalone development and embedding](packages/sift/README.md) |

Pages is a package in the root pnpm workspace, with its own browser editor,
local server, and test suites. The Cargo and pnpm notebook workflows below
apply to notebooks and their shared libraries. The commit and PR conventions apply across the repository.

## 1. Computer setup

- **macOS** - see [docs/runbooks/macos-setup.md](docs/runbooks/macos-setup.md)
- **Linux** - see the Linux development dependencies in [README.md](README.md)

## 2. Build commands

| Task | Command |
|------|---------|
| Full dev launch | `cargo xtask dev` |
| Skip JS/Python dependency install | `cargo xtask dev --skip-install` |
| Skip sidecar build | `cargo xtask dev --skip-build` |
| Debug build only | `cargo xtask build` |
| Rust only (skip frontend) | `cargo xtask build --rust-only` |
| Rebuild WASM targets | `cargo xtask wasm` |
| Check artifact status | `cargo xtask artifacts status` |
| Rebuild missing artifacts | `cargo xtask artifacts ensure` |
| All commands | `cargo xtask help` |

## 3. Development workflow

See the [project structure](README.md#project-structure) for the directory map
and [docs/README.md](docs/README.md) for subsystem documentation.

### Frontend

The Vite dev server with hot reload runs as part of `cargo xtask dev`. To run it standalone:

```bash
cargo xtask vite
```

### Daemon

The runtimed daemon manages kernel processes and notebook document state. To run it independently:

```bash
cargo xtask dev-daemon
```

Check daemon status and logs:

```bash
cargo run -p runt -- daemon status
cargo run -p runt -- daemon logs -f
```

### WASM artifacts

WASM build outputs are gitignored. The frontend and Rust crates that embed them
need these artifacts; `cargo xtask dev` ensures them automatically. To rebuild:

```bash
cargo xtask wasm              # rebuild all WASM targets
cargo xtask wasm runtimed     # rebuild runtimed-wasm only
cargo xtask wasm sift         # rebuild sift-wasm only
cargo xtask wasm sift-csv     # rebuild sift-csv-wasm only; bare `wasm` skips it, `wasm --all` includes it
```

### MCP renderer development

Run `cargo xtask run-mcp` from the worktree used by your MCP client. Before compiling and starting its child, the supervisor prepares assets in order: WASM, affected renderer bundles, widget HTML, then `runt`.

- **Initial vs. incremental checks:** The first build checks every bundle, including hydrated LFS bundles, and records local content receipts under `target/xtask/`. This certifies current source inputs, which an LFS output alone cannot. Later runs compare input and output bytes across imported TypeScript, CSS source directories, build config, and the package lockfile. Unchanged bundles keep their timestamps so Cargo reuses the existing child binary.
- **File watching (opt-in):** Set `NTERACT_DEV_WATCH=1` on the MCP server process. Renderer and widget edits rebuild affected assets and restart the MCP child only when its binary changes; generated outputs do not trigger another reload. Without watching, restart the MCP server or run `up rebuild=true` in owner mode.
- **Mode and daemon boundaries:** Attach mode prepares the child and assets without restarting the shared daemon. Development daemons serve renderer assets from this worktree's disk; installed stable and nightly daemons are outside this workflow.
- **Build failures:** If asset preparation fails while a child binary exists, startup keeps that child running and reports the failure in supervisor status. With watching enabled, a follow-up edit retries the build. A fresh checkout with no usable binary requires a successful build before child tools work.

For asset-only preparation or diagnostics:

```bash
cargo xtask artifacts ensure mcp-widget  # includes sift and renderer dependencies
cargo xtask artifacts status mcp-widget
cargo xtask artifacts verify mcp-widget
```

**Host cache and widget refresh caveats:**

- The widget embeds content hashes of lazy plugin assets, so plugin-only edits also change the widget's advertised resource URI after a rebuild.
- The child refreshes live tool and resource discovery and emits list-change notifications. The checked-in startup tool cache retains the legacy readable widget URI for compatibility; result metadata alone does not update a host's tool catalog.
- MCP cannot force a host to replace a running widget. If a host keeps an old catalog or widget, reconnect or restart its MCP integration (or the host app) to pick up the new URI. Source freshness does not prove host-side invalidation.

### Python bindings

`cargo xtask dev` syncs the Python environment unless `--skip-install` is set.
Python bindings are built separately:

```bash
uv sync
cd crates/runtimed-py && VIRTUAL_ENV=../../.venv uv run --directory ../../python/runtimed maturin develop
```

### Desktop app

```bash
cargo xtask notebook
```

Use this app-only loop when the worktree daemon is already running; otherwise
use `cargo xtask dev`. Both open a GUI and block until you quit.

## 4. Testing

```bash
# Rust unit tests
cargo test

# Daemon-specific tests
cargo test -p runtimed

# JS/TS unit tests (vitest)
pnpm test:run

# Playwright browser E2E
pnpm --filter notebook-ui test:e2e:browser

# Native Tauri E2E
cargo xtask e2e build
cargo xtask e2e test

# Python integration tests
cargo xtask integration
```

## 5. Before opening a PR

### Lint and format

```bash
cargo xtask lint --fix
```

This runs Rust formatting, source control-byte checks, JS/TS checks (`vp check`), Python lint/format (`ruff`), and Python type checks (`ty`). It needs only `uv` and Corepack (or the pinned pnpm), so it works directly in a fresh worktree:

- **JS dependencies:** Installed with the pnpm version pinned in `package.json`. When xtask invokes pnpm through Corepack, it prepends `target/xtask/corepack-shims` to `PATH` so nested `pnpm` calls also resolve to the pinned version.
- **Python tools:** Run from an isolated lint environment in `target/xtask/python-lint-env`. Lint syncs it via `uv sync --no-install-workspace`, installing the `dev` group's third-party packages (`ruff` and `ty` pinned in `pyproject.toml`) without workspace members. It never reads or modifies `.venv` or the environment `UV_PROJECT_ENVIRONMENT` selects, so lint cannot repoint editable packages across worktrees. Tools run via `python -I -m` with no fallback to global executables.
- **Failures and platform support:** Missing `uv` or a failed sync fails the run separately from lint findings. The isolated lint environment covers macOS and Linux (`tool.uv.environments`). On other platforms, `uv sync` installs nothing, so you must prepare the environment `uv` selects for `ruff` and `ty`.

`--fix` applies available formatting and lint fixes. To check without modifying files:

```bash
cargo xtask lint
cargo xtask clippy
```

### Commit message format

[Conventional Commits](https://www.conventionalcommits.org/): `<type>(<optional-scope>)!: <short imperative summary>`
The scope is optional; use `!` only for breaking changes.

Types: `feat`, `fix`, `docs`, `chore`, `refactor`, `test`, `ci`, `build`, `perf`, `revert`

```
feat(execution): add queue drain on kernel restart
fix(sync): handle empty changeset in merge path
docs: update contributing guide
```

### Design invariants

Follow the [repository-wide rules](AGENTS.md#repository-wide-rules),
[frontend invariants](apps/notebook/src/AGENTS.md#invariants), and
[daemon lifecycle ordering](crates/runtimed/AGENTS.md#lifecycle-and-output-ordering)
for the code you change.
