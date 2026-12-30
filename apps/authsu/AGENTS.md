# authsu contributor instructions

This directory is a self-contained Rust workspace and pnpm package for the
`authsu` Cloudflare Worker (Rust/WASM with a thin JS wrapper). It is deployed
separately, like `apps/pages`.

## Architecture rules

- **No business logic in `crates/worker` or `worker/`.** Keep logic
  host-testable in `crates/app`. `crates/worker` only adapts values across
  `wasm-bindgen`, and `worker/` only binds Cloudflare runtime APIs and frees
  every returned `wasm-bindgen` handle.
- **Keep `crates/app` free of platform bindings and runtime I/O** so it stays
  fast to test on the host and suitable for Verus proofs (`specs/verus/`).
- **Separate workspace.** Keep `apps/authsu/Cargo.toml` separate from the root
  `Cargo.toml` so desktop/notebook crates and formal verification toolchains do
  not couple to each other.
- **Pin `wasm-bindgen` explicitly** in `apps/authsu/Cargo.toml` so the crate
  matches the installed `wasm-pack` / `wasm-bindgen` CLI version.
- **Grow the module/crate structure as needed.** Split crates only when a clear
  dependency boundary or verification boundary calls for it.

## Verification

From `apps/authsu/`:

1. `cargo fmt --check`
2. `cargo clippy --workspace --all-targets -- -D warnings`
3. `cargo test --workspace`
4. `pnpm run build`
5. `pnpm run build:size`
6. `pnpm run typecheck`
7. `pnpm test`

See [README.md](README.md) for layout and deployment notes.
