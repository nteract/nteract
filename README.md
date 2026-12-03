# nteract

nteract builds tools for thinking with code, data, and documents. This monorepo
is home to **nteract notebooks**, **Pages**, and the libraries and runtime that
support them. People and AI agents collaborate on live Automerge documents in
both products.

## Products

### nteract notebooks

A local-first notebook environment for writing and running code, exploring data,
and working with rich outputs. The native desktop app and hosted browser app
share notebook UI and document protocols. The `runtimed` daemon manages kernels,
environments, execution, and outputs; desktop, CLI, MCP, and programmatic clients
work with the same live notebook.

[![A nteract notebook with an outline of headings and output previews beside Markdown prose and Python code](https://img.runt.run/2026/06/2.6-outline-v3.png)](https://nteract.io/changelog/2.6)

*Navigate a computational story through its headings and outputs. Screenshot
from the [nteract 2.6 release notes](https://nteract.io/changelog/2.6), which also
include video demos.*

Start with the [desktop installation](#install), [development guide](#development),
or [hosted notebook guide](apps/notebook-cloud/README.md).

### Pages

Pages is a notebook-like space for writing, thinking, and exploring together.
Mix rich text, images, diagrams, editable tables, task lists, and interactive
dataframes in one document. Sketch an idea, explore a dataset, leave a comment
on a passage, and invite an agent to help develop it. Organize related Pages
into Projects and share individual Pages with collaborators. It should be as
fun to explore an idea as it is to write it down.

Pages has its own browser editor, document model, HTTP API, and MCP server.
People edit rich content directly; agents use Markdown and structured operations
on that same content. Pages displays code and diagrams; kernel execution lives
in notebooks.

Start with the [Pages guide](apps/pages/README.md)
for features, local development, and tests, or the
[deployment guide](apps/pages/DEPLOYMENT.md)
for release targets. Its source lives in `apps/pages`.

## What's in here

| Project | Purpose |
|---------|---------|
| nteract notebooks | Desktop and hosted notebooks for code execution and data exploration |
| [Pages](apps/pages/README.md) | Rich collaborative documents for people and agents |
| [Sift](packages/sift/README.md) | Interactive data exploration and table rendering, used in notebooks and Pages and available as a standalone library |
| `runtimed` | Notebook runtime daemon for environment pools, sync, kernel execution, and outputs |
| `nteract` command | CLI for notebooks, workstations, runtime operations, and supervised notebook MCP |
| Client libraries | TypeScript, Node, and Python access to notebook documents and the daemon |
| Elements | Shared UI catalog and interaction fixtures |

<details>
<summary>See Sift's interactive data exploration</summary>

![Sift filtering a Spotify tracks dataset with histograms and category summaries above the table](https://img.runt.run/sift/crossfilter-demo.gif)

*Brush a column's distribution to filter the table and update the other
summaries. Sift powers dataframe exploration in notebooks and Pages; see the
[Sift guide](packages/sift/README.md) for standalone use and embedding.*

</details>

## Install

These instructions install nteract Desktop and its notebook tools. Pages has a
separate [local setup](apps/pages/README.md#run-locally).

Download the latest release from [GitHub Releases](https://github.com/nteract/nteract/releases).

On Linux (x64 or ARM64) and macOS (Apple silicon or Intel), this command installs the
AppImage or signed .app bundle, CLI/daemon, and per-user service
(systemd or launchd):

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.nteract.io | bash
```

On macOS the app goes in `/Applications`. The installer also removes the same
channel's app from `~/Applications`, so only one copy remains. If your account
cannot write to `/Applications`, pass a directory of your own:

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.nteract.io | bash -s -- --applications-dir "$HOME/Applications"
```

macOS users can equally drag the DMG from GitHub Releases. DEB/RPM/APT
installs are not currently supported because `runtimed` is a per-user daemon
managed by the app and CLI, not by system package-manager scripts.

For remote workstations (Outerbounds, JupyterHub) that offer compute to
hosted notebooks, use the headless installer. See
[Remote workstations](docs/runbooks/remote-workstation.md) for details:

```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.nteract.io | bash -s -- --cli
```

Use `nteract` for notebook, workstation, and MCP operations. CLI-only installation does not configure or start a local daemon service. The desktop app bundles the same CLI. Existing `runt`, `runt-nightly`, and `nteract-mcp` commands remain compatible. See the [CLI guide](docs/runbooks/cli.md) for runtime startup, channel selection, and scripting behavior.

### Verify a release

Each release publishes `SHA256SUMS`, with one SHA-256 line for every file the
release workflow uploads when it creates the release, and
`SHA256SUMS.minisig`, a [minisign](https://jedisct1.github.io/minisign/)
signature whose trusted comment reads `nteract release <tag>`. Stable and
nightly releases are signed with separate keys:

| Channel | Key ID | Public key |
|---------|--------|------------|
| Stable | `29BB02E597ACF83E` | `RWQ++KyX5QK7Kad7qdUsSgK1wSX8tyP9oi0E9izCzqYTkppp4Gf0UUF8` |
| Nightly | `9B6C1654AA61CEBC` | `RWS8zmGqVBZsmzkkrdjXigjInaliPhFjek6RO6+jUxxIzOfAJyo+oHhM` |

The same keys are pinned in `NTERACT_STABLE_RELEASE_KEYS` and
`NTERACT_NIGHTLY_RELEASE_KEYS` in
[`scripts/install-linux-release`](scripts/install-linux-release). Compare the
two copies to check a key from a second source.

`SHA256SUMS` does not cover the editor assets attached to a release later
(`notebook-cloud-assets-<channel>.tar.gz` and its `.sha256`). Checksum signing
and build provenance attestations are required release jobs.

The one-line `curl | bash` install requires `SHA256SUMS` and checks every
download against it before installing anything. When `minisign` is on `PATH`,
it also requires `SHA256SUMS.minisig` and verifies the signature against the
channel's keys and the tag (if a stable release was just created and signing
approval is still in flight, retry once `SHA256SUMS.minisig` is published or
install an earlier `--tag`). It does not verify the installer script itself:
you trust the HTTPS transport that delivered it. Pass `--allow-unsigned` only
if you explicitly need to install a historical release or local fixture without
`SHA256SUMS` or `SHA256SUMS.minisig`.

To verify the installer before running it, fetch it with the checksum file
and signature from one release:

```bash
tag=v2.10.2-stable.202611240000   # the release you are installing
base=https://github.com/nteract/nteract/releases/download/$tag
curl -fsSLO "$base/install-linux-release"
curl -fsSLO "$base/SHA256SUMS"
curl -fsSLO "$base/SHA256SUMS.minisig"
minisign -Vm SHA256SUMS -P RWQ++KyX5QK7Kad7qdUsSgK1wSX8tyP9oi0E9izCzqYTkppp4Gf0UUF8
# The trusted comment printed above must read: nteract release <tag>
sha256sum --check --ignore-missing SHA256SUMS   # must list install-linux-release: OK
bash install-linux-release --require-signature
```

For a nightly tag, use the nightly key. `--require-signature`, or
`NTERACT_REQUIRE_SIGNATURE=1` (also `true`), makes the installer fail unless
`SHA256SUMS`, its signature and `minisign` are all present and verify. Other
values of `NTERACT_REQUIRE_SIGNATURE` stop the install. Use
`sha256sum --check --ignore-missing SHA256SUMS` the same way for any file you
download by hand.

The files listed in `SHA256SUMS` also have a GitHub build provenance
attestation. `SHA256SUMS` and `SHA256SUMS.minisig` themselves are not
attested.

```bash
gh attestation verify nteract-stable-linux-x64.AppImage --repo nteract/nteract \
  --signer-workflow nteract/nteract/.github/workflows/release-common.yml
```

## Runtime model

nteract notebooks store content in `NotebookDoc` and live kernel and execution
state in `RuntimeStateDoc`. `CommsDoc` holds widget state and `CommentsDoc` holds
notebook comments. The daemon owns kernel processes, execution queues, output
capture, and the write path for execution results.

Execution requests name a synced `cell_id`; the daemon reads the cell source from the shared document, records queue and status changes in runtime state, and writes outputs through the same model. The desktop app, CLI, MCP server, and agent clients use that path, so programmatic control observes the same notebook state a human is editing.

Pages stores native rich text in its own Automerge document, with a separate
comments document. Its host owns authorization and durable receipts. It has its
own sync and persistence stack. Where the product is going is in
[Pages direction](apps/pages/DIRECTION.md).

## MCP Server

Both products expose MCP tools. Pages serves its own
[HTTP MCP endpoint](apps/pages/REFERENCE.md#http-and-mcp-tools)
for document, Project, and comment operations. The setup below is for notebooks.

Run `nteract mcp` to connect AI assistants to notebooks. Local notebooks use the runtime daemon; direct hosted connections use WebSockets without a local daemon. Agents can run code, read and write cells, manage dependencies, and collaborate with humans on the same live notebook.

### Install the Codex plugin

```
codex plugin marketplace add nteract/agent-plugins
```

Restart Codex, then open the plugin directory, choose the nteract marketplace, and install `nteract`.

The distribution repository also includes a `nightly` plugin entry for pre-release builds.

If tools are missing or notebook calls fail after an app update, follow [Upgrade the Codex plugin](#upgrade-the-codex-plugin).

### Upgrade the Codex plugin

The desktop app and Codex plugin update independently (for example, plugin 0.6.6 and desktop 2.8.6 are compatible). An older plugin can block notebook creation as well as calls using a notebook ID or handle, returning `unsupported_notebook_target` with a misleading child-upgrade message:

```text
This child does not advertise required notebook_handle routing;
upgrade the child before using notebook tools
```

This can mean the **plugin proxy needs updating**, even when the desktop app is current. Save any notebook work, refresh the marketplace, and reinstall your channel (reinstall only after marketplace registration succeeds):

Stable:

```sh
codex plugin marketplace upgrade nteract-plugins &&
codex plugin remove nteract@nteract-plugins &&
codex plugin add nteract@nteract-plugins
```

Nightly:

```sh
codex plugin marketplace upgrade nteract-plugins &&
codex plugin remove nightly@nteract-plugins &&
codex plugin add nightly@nteract-plugins
```

If you registered the marketplace with a pinned `--ref`, replace the registration with `main` before reinstalling:

```sh
codex plugin marketplace remove nteract-plugins &&
codex plugin marketplace add nteract/agent-plugins --ref main
```

Restart Codex and start a fresh session so it loads the updated proxy. Restarting Codex without updating the cached plugin can still launch the old binary, and the MCP `reconnect` tool only restarts the worker behind the proxy rather than upgrading the proxy itself. Verify by checking the plugin version in Codex settings and running a cell containing `1 + 1` (confirming it returns `2`); seeing a skill or server in `codex mcp list` alone does not verify notebook execution. If it still fails, file an issue with the error, plugin version/channel, and `nteract --version`.

#### If the marketplace refresh times out

If `marketplace upgrade` times out (`timed out after 30s` or `fatal: early EOF`), stop before removing the plugin. Retry the refresh; if it still fails, clone shallowly into a new directory outside Codex's deadline and register that local directory (skip `marketplace remove` if you already removed it):

```sh
mkdir -p "$HOME/.local/share/nteract" &&
git clone --depth 1 --single-branch --branch main \
  https://github.com/nteract/agent-plugins.git \
  "$HOME/.local/share/nteract/agent-plugins" &&
codex plugin marketplace remove nteract-plugins &&
codex plugin marketplace add "$HOME/.local/share/nteract/agent-plugins"
```

After registration succeeds, run the `plugin remove` and `plugin add` commands above and restart Codex. Keep the local checkout; pull updates with `git -C "$HOME/.local/share/nteract/agent-plugins" pull --ff-only` before future reinstalls (`marketplace upgrade` refreshes Git sources only).

### Install the Claude Code plugin

```
/plugin marketplace add nteract/agent-plugins
/plugin install nteract@nteract
```

Pin a specific version:

```
/plugin install nteract@nteract --ref v2.3.0
```

The plugin ships the `nteract-mcp` binary for your platform (macOS arm64/x64, Linux x64/arm64, Windows x64), so no separate install is needed. `main` of `nteract/agent-plugins` always points at the latest stable release.

For pre-release builds (updated daily):

```
/plugin install nightly@nteract
```

### Install in Claude Desktop

If you use the nteract desktop app with Claude Desktop, there's a one-click install path. In the menu bar, choose **nteract → Install Extension for Claude...**

![nteract menu showing 'Install Extension for Claude...'](https://img.runt.run/install-claude-extension.png)

The nteract desktop app is required: it builds a `.mcpb` bundle at runtime (manifest, icons, `nteract-mcp` binary) and hands it to Claude Desktop, which prompts you to confirm the install.

## Usage

```bash
# Open a notebook
nteract open path/to/notebook.ipynb

# MCP server for notebook automation
nteract mcp

# Daemon management
nteract daemon status
nteract daemon logs -f
```

List open notebooks with kernel and environment info:

```
$ nteract notebooks
╭──────────────────────────────────────┬────────┬──────────────┬────────┬───────╮
│ NOTEBOOK                             │ KERNEL │ ENV          │ STATUS │ PEERS │
├──────────────────────────────────────┼────────┼──────────────┼────────┼───────┤
│ ~/notebooks/blobstore.ipynb          │ python │ uv:inline    │ idle   │ 1     │
│ d4c441d3-d862-4ab0-afe6-ff9145cc2f3d │ python │ uv:prewarmed │ idle   │ 1     │
╰──────────────────────────────────────┴────────┴──────────────┴────────┴───────╯
```

## Project structure

```
nteract/nteract
├── src/                    # Shared UI code (React components, hooks, utilities)
│   ├── bindings/          # TypeScript types generated from Rust (ts-rs)
│   ├── components/
│   │   ├── ui/            # shadcn primitives (button, dialog, etc.)
│   │   ├── cell/          # Notebook cell components
│   │   ├── outputs/       # Output renderers (stream, error, display data)
│   │   ├── editor/        # CodeMirror editor
│   │   ├── isolated/      # Iframe security isolation (IsolatedFrame, CommBridgeManager)
│   │   └── widgets/       # ipywidgets controls
│   ├── hooks/             # Shared hooks (useSyncedSettings, useTheme)
│   ├── isolated-renderer/ # Code that runs inside isolated iframes
│   ├── lib/               # Shared utilities (cn(), dark-mode, error-boundary)
│   └── styles/            # Global stylesheets
├── apps/                   # App entry points
│   ├── notebook/          # Desktop notebook Tauri app
│   ├── notebook-cloud/    # Hosted notebook worker (celld / Cloudflare)
│   ├── pages/             # Pages: collaborative documents (npm, own lockfile)
│   ├── preview-python/    # Managed Python worker runtime for hosted notebooks
│   ├── operator/          # Fleet operator console
│   ├── elements/          # Elements design system catalog
│   ├── mcp-app/           # MCP widget dev app
│   ├── renderer-test/     # Isolated renderer test harness
│   └── sift-electron-harness/ # Electron verification harness for Sift
├── packages/               # Shared libraries and UI packages
│   ├── contract/          # Generated runtime/wire contract types (@runtimed/contract)
│   ├── identity/          # Shared scopes, actor colors, invite normalization (@nteract/identity)
│   ├── session/           # Browser sign-in sessions and keyring (@nteract/session)
│   ├── local-oidc/        # Loopback OIDC issuer for local dev
│   ├── notebook-host/     # Shared notebook host shell
│   ├── output-frame/      # Isolated output frame contract and host
│   ├── pyodide-runtime/   # Browser Pyodide kernel adapter
│   ├── runtimed/          # TypeScript notebook client and state stores
│   ├── runtimed-node/     # Node bindings for daemon
│   ├── runtimed-wasm/     # JS wrapper for runtimed-wasm bindings
│   ├── sift/              # Standalone data explorer and embeddable table UI
│   └── sift-csv/          # CSV loader for Sift
├── crates/                 # Rust workspace (key crates)
│   ├── runt/              # Shared CLI; nteract-cli and legacy runt entrypoints
│   ├── runtimed/          # Background daemon
│   ├── runtimed-py/       # Python bindings for the daemon
│   ├── runtimed-wasm/     # WASM Automerge bindings for frontend
│   ├── notebook/          # Notebook Tauri app crate
│   ├── notebook-wire/     # Wire frame bytes, preamble, and size caps
│   ├── notebook-doc/      # Automerge document operations
│   ├── notebook-protocol/ # Notebook wire protocol types
│   ├── notebook-sync/     # Notebook sync layer
│   ├── kernel-launch/     # Shared kernel launching API
│   ├── kernel-env/        # Environment progress reporting
│   ├── runt-mcp/          # Rust-native MCP server
│   ├── runt-workspace/    # Workspace detection utilities
│   ├── runtimed-client/   # Shared client library for daemon
│   ├── repr-llm/          # LLM-friendly text summaries of visualizations
│   ├── xtask/             # Build automation tasks
│   └── mcp-supervisor/    # nteract-dev MCP server (proxies runt mcp + dev tools)
├── python/                 # Python workspace (uv)
│   ├── runtimed/          # PyPI: runtimed (Python bindings)
│   ├── nteract/           # PyPI: nteract (thin launcher for `runt mcp`)
│   ├── gremlin/           # Stress-testing agent
│   ├── prewarm/           # Environment prewarm script
│   ├── dx/                # Developer utilities
│   ├── nteract-kernel-launcher/ # Kernel launcher for hosted notebooks
│   └── safari-timeline/   # Safari timeline parser
├── plugins/                # Agent plugin distribution
│   └── nteract/           # Codex plugin package
└── docs/                   # Design, decisions, and operations
```

## Development

Choose the workflow for the project you're changing:

- **Notebooks and runtime:** use the prerequisites and `cargo xtask` commands below.
- **Pages:** use its [setup and tests](apps/pages/README.md#run-locally). It is a package in the root pnpm workspace.
- **Sift:** use its [standalone development guide](packages/sift/README.md#quick-start).

### Prerequisites

| Tool | Version | Install |
|------|---------|---------|
| Node.js | 22.13+ | https://nodejs.org |
| pnpm | 11.9+ | `corepack enable` |
| Rust | 1.99.1 | https://rustup.rs (version managed by `rust-toolchain.toml`) |

**Linux only:** Install GTK/WebKit dev libraries:
```bash
sudo apt-get install -y libgtk-3-dev libwebkit2gtk-4.1-dev libxdo-dev \
  libssl-dev libayatana-appindicator3-dev librsvg2-dev
```

### Quick start

```bash
cargo xtask dev
```

### Development workflows

| Workflow | Command | Use when |
|----------|---------|----------|
| Full dev loop | `cargo xtask dev` | Setup plus the per-worktree daemon and hot-reload app |
| Clean dev restart | `cargo xtask dev --fresh` | Recover from stale Tauri listeners, bootstrap, or daemon state |
| Dev status | `cargo xtask dev status` | Show the exact app identity, PID, executable, Vite URL, and daemon socket |
| Focus dev app | `cargo xtask dev focus` | Activate this worktree's exact macOS app process |
| Reset dev state | `cargo xtask dev reset` | Stop this worktree's app and daemon without affecting installed apps |
| App-only hot reload | `cargo xtask notebook` | Run the app when the per-worktree daemon is already managed separately |
| Standalone Vite | `cargo xtask vite` | Multi-window testing (Vite survives window closes) |
| Attach to Vite | `cargo xtask notebook --attach` | Connect Tauri to already-running Vite |
| Debug build | `cargo xtask build` | Full debug build (frontend + rust) |
| E2E debug build | `cargo xtask e2e build` | Debug build with built-in WebDriver server |
| Rust-only build | `cargo xtask build --rust-only` | Rebuild rust, reuse existing frontend |
| Run bundled | `cargo xtask run notebook.ipynb` | Run standalone binary |
| Lint (check) | `cargo xtask lint` | Check formatting and linting across Rust, JS/TS, Python |
| Lint (fix) | `cargo xtask lint --fix` | Auto-fix formatting and linting |
| Dev daemon | `cargo xtask dev-daemon` | Run per-worktree dev daemon |
| Artifact status | `cargo xtask artifacts status` | Check generated WASM, renderer, and MCP widget artifacts |
| Install nightly (Linux/headless) | `./scripts/install-nightly` | Build + install runtimed + runt + nteract-mcp as the local nightly. Refuses on macOS and when an app bundle is installed. |
| Release .app | `cargo xtask build-app` | Testing app bundle locally |
| Release DMG | `cargo xtask build-dmg` | Distribution (usually CI) |
| Generate icons | `cargo xtask icons [source.png]` | Generate icon variants from source image |

`cargo xtask dev` installs dependencies, ensures generated artifacts, starts the
per-worktree dev daemon, waits for it to be ready, and then launches the notebook
app with hot reload. It stops the daemon it started when the app exits. For repeat
launches, use `cargo xtask dev --skip-install --skip-build`.

On macOS, every worktree gets a cached app wrapper with a distinct name and bundle
identifier, such as `nteract Dev f0f9d9` and
`org.nteract.desktop.dev.f0f9d99b161f`. This keeps unsigned source builds separate
from installed stable and Nightly apps without changing release packaging or
claiming `.ipynb` file associations. Use `cargo xtask dev status` to obtain the
live automation PID. Accessibility scripts should select the System Events process
by that PID instead of asking LaunchServices for an app named `nteract`:

```applescript
set devPid to 12345 -- copy Automation PID from `cargo xtask dev status`
tell application "System Events"
  tell first application process whose unix id is devPid
    -- perform UI automation here
  end tell
end tell
```

Frontend edits continue through Vite hot reload. After changes to Tauri bootstrap
or event-listener setup, use `cargo xtask dev --fresh` to terminate only this
worktree's exact app process, stop its daemon, and relaunch both cleanly. The
equivalent manual sequence is `cargo xtask dev reset` followed by
`cargo xtask dev`.

### Build order

The UI must be built before Rust because `crates/notebook` embeds assets from `apps/notebook/dist/` via Tauri.

### Common commands

```bash
pnpm build                          # Build notebook UI
cargo test                          # Run Rust tests
pnpm test:run                       # Run JS tests
cargo xtask artifacts status         # Check generated artifact readiness
cargo xtask artifacts ensure runtime # Rebuild only runtimed-wasm when needed
cargo fmt                           # Format Rust
vp check --fix                      # Lint + format JS/TS
cargo clippy --all-targets -- -D warnings               # Lint Rust
```

## Library crates

The underlying Rust libraries are published to crates.io:

- [`jupyter-protocol`](https://crates.io/crates/jupyter-protocol): Jupyter messaging protocol
- [`jupyter-zmq-client`](https://crates.io/crates/jupyter-zmq-client): Jupyter kernel interactions over ZeroMQ
- [`nbformat`](https://crates.io/crates/nbformat): Notebook parsing

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for contributor workflows,
[AGENTS.md](AGENTS.md) for agent guidance, and [docs/README.md](docs/README.md)
for the documentation map. Key entry points:

- [Pages contributor guidance](apps/pages/AGENTS.md): document model, editor, host, and tests
- `crates/runtimed/AGENTS.md`: architecture, daemon, state ownership
- `apps/notebook/src/AGENTS.md`: frontend architecture
- `crates/notebook-wire/AGENTS.md`: wire protocol
- `cargo xtask help`: all build commands

## License

BSD-3-Clause
