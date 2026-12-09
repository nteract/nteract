# nteract runtime-peer image

A Linux (amd64) container image combining `runtimed` with a Python environment at `UV_BASE_PACKAGES` parity. Provider-hosted compute (Outerbounds workstations, JupyterHub containers) can launch kernels through the `current_python` policy with **zero manual package installation**.

Design decisions and kernel-launch mechanics live in `docs/adr/remote-workstation-doc-agents.md`, `docs/adr/kernel-env-trust.md`, and `crates/kernel-env/src/uv.rs` (`UV_BASE_PACKAGES` is the single source of truth for the base package set).

## What's inside

| Component | Source | Notes |
|-----------|--------|-------|
| `runtimed` | `cargo build --release -p runtimed` | daemon + `workstation-agent` / `cloud-runtime-agent` |
| `runt`, `nteract-cli` (`nteract` symlink) | `cargo build --release -p runt` | pairing CLI: `workstation connect` / `workstation run` (FR-009) |
| Python 3.12 | `python:3.12-slim-bookworm` | `python3` on `PATH`; pass as `--python-path` |
| `ipykernel`, `ipywidgets`, `anywidget`, `nbformat`, `pyarrow>=14`, `uv>=0.13.5` | pip | `UV_BASE_PACKAGES` parity (`crates/kernel-env/src/uv.rs:73-87`); UV-only, no conda (Clarifications 2026-10-01); `smoke.sh` enforces `pip 26.2.2`, `certifi>=2026.10.19`, and `ca-certificates` TLS floors |
| `runtimed` Python bindings | maturin wheel built in-stage | used by the smoke test; also handy for agents |

`nteract_kernel_launcher` is **not** preinstalled. The runtime agent vendors it at launch time via `PYTHONPATH` from its launcher cache (`crates/runtimed/src/launcher_cache.rs`).

## Build

```bash
git lfs pull   # stable renderer bundles (plotly/vega/leaflet) are LFS-tracked
docker build -t nteract-runtime-peer:dev -f images/runtime-peer/Dockerfile .
```

The builder stage generates and verifies the runtime WASM, Sift, renderer plugins, and MCP output widget:

- `cargo xtask artifacts ensure runtime,sift,renderer,mcp-widget`
- `cargo xtask artifacts verify runtime,sift,renderer,mcp-widget`

`runtimed` embeds the runtime and renderer assets. `runt` also depends on `runt-mcp`, whose release build requires the real `assets/_output.html` widget. Artifact verification checks freshness and rejects the debug widget placeholder.

## Validate

The Release validation PR workflow builds this Dockerfile and runs the smoke test below on a GitHub-hosted Linux runner without publishing an image. Changes to the image recipe or smoke scripts trigger this workflow.

Smoke test tiers:

- **Daemon execution tier:** logs the Python interpreter, binding version, and native-extension checksum. It also enables Python fault traces and requires a clean interpreter exit. A fault after the coroutine returns still fails the smoke test and blocks the staging push.
- **Bounded exit probe:** requires 20 fresh Python processes to ping the running daemon and exit cleanly. The first failed ping or exit stops the smoke test.
- **Launch-shape tier:** uses the standalone daemon launcher cache. It does not add a pooled environment's packages to the image interpreter's import path.

PR CI also runs a separate GDB probe in an unpushed diagnostic derivative:

- The probe verifies that the interpreter, libpython, and native-extension bytes match the ordinary image, and records package and linked-library differences.
- The probe leaves the ordinary image smoke test as the release gate. Diagnostic success cannot erase a smoke failure.
- The PR job fails on a tracing-policy error or first failed debugger sample. The PR job preserves diagnostic logs and the exact native ELF without relaxing container permissions.
- The probe sets a breakpoint to record the caller before a CPython thread exit, then continues to the first signal or normal exit. A stopped process stays stopped while GDB records registers, mappings, stacks, and caller disassembly.

```bash
# Full in-container smoke (contract prechecks + daemon execution + launch shape)
bash scripts/ci/runtime-peer-image-smoke.sh nteract-runtime-peer:dev

# Optional: assert the binary version matches an expected release version
bash scripts/ci/runtime-peer-image-smoke.sh nteract-runtime-peer:dev 2.7.6
```

## Run

```bash
# Pair this container with a hosted cloud (credentials via env, never argv)
docker run -it --entrypoint bash nteract-runtime-peer:<tag>
nteract workstation connect https://<cloud-host> --code XXXX-XXXX-XXXX
nteract workstation run --python-path "$(command -v python3)"

# Or directly as the agent entrypoint (token via environment, never argv:
# keep it out of shell history and process lists with an env file;
# --auth-kind defaults to oidc, and also accepts workstation or anaconda-key)
echo "RUNT_CLOUD_TOKEN=<token>" > runt.env   # chmod 600; delete after use
docker run --rm --env-file runt.env nteract-runtime-peer:<tag> \
  cloud-runtime-agent --cloud-url https://notebooks.example.com --notebook-id <id> \
  --python-path /usr/local/bin/python3 --auth-kind oidc
```

Container contract summary:

- Runs as non-root user `runt` (uid 1000) with writable `HOME=/home/runt`. The daemon base dir (launcher cache, blobs, socket) lives there and is the one volume requirement.
- `ENTRYPOINT ["runtimed"]`, no default subcommand.
- Outbound network only; no `EXPOSE`d ports (kernel ports bind loopback in-container).

## Publication

The release train (`.github/workflows/release-common.yml`, jobs `image-runtime-peer-build` and `image-runtime-peer-publish`) publishes to `ghcr.io/nteract/runtime-peer`. It pushes `:<version>`, `:<channel>` (`nightly`/`stable`), and `:latest` (stable only) tags.

- **Build job:** loads the image locally, runs the smoke script, pushes one channel-qualified staging tag (`build-<channel>-<sha>`), and records its digest.
- **Publish job:** runs only after the GitHub release exists and promotes that exact digest with `docker buildx imagetools create`.
- **Concurrency guard:** a stable tag push and the nightly cron can build the same commit concurrently. The channel in the staging tag and the digest handoff keep one channel from publishing the other's image.

Authentication uses the job's `GITHUB_TOKEN` with `packages: write`, which can write only to the repository owner's GHCR namespace. That is why the image lives under `ghcr.io/nteract/` and not another org. The reusable workflow callers (`release-nightly.yml`, `release-stable.yml`) must grant `packages: write` in their ceiling, or GitHub rejects the release at validation time. Every other job in the shared workflow declares `contents: read` so the scope stays with the two image jobs.

First publish creates a private package. An org admin sets it public once in the GHCR package settings; until then, the publish job's anonymous-pull check fails. Confirm the package links to `nteract/nteract` (set from the `org.opencontainers.image.source` label). Pulls need no credentials afterward.

Nightly tags accumulate because GHCR has no retention policy. Pruning old `build-*` and nightly version tags is a follow-up. Local builds work without any registry.

## Known limitations (v1)

- Publication targets linux/amd64 only. Local builds follow the host platform (the Dockerfile is arch-aware via `TARGETARCH`, so an Apple Silicon daemon produces an arm64 image). arm64 publication is a follow-up.
- The runtime base package list is derived from `UV_BASE_PACKAGES` at build time, so it floats within declared ranges (e.g. `pyarrow>=14`). This is deliberate so the image matches daemon-managed environments.
- Build tooling is pinned AND integrity-checked: Node `22.23.4`, `pnpm@11.9.0`, `maturin==1.11.5` (matching the release workflow's maturin-action), and wasm-pack `0.15.0`. The Node and wasm-pack tarballs verify against hard-coded SHA256 digests before extraction.
- BuildKit cache mounts warm steps only within one build (and local rebuilds on the same worker). On a fresh CI runner, compile steps still cold-pay because `--cache-to type=gha` does not export cache-mount contents. Wiring sccache (used by `build-linux` and `build-python-wheels`) into the container build is a follow-up to remove the ~8-10 min of cold Rust compilation per release.
- In-image first-run onboarding (pairing wizard) is a deferred follow-up. Operators pair manually with the bundled CLI per the runbook.
- The smoke test's daemon-execution tier lets the local daemon build a uv environment, which downloads packages from PyPI. There is no *cloud* dependency, but it is not airgapped.
