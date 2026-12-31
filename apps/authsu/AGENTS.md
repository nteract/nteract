# authsu contributor instructions

This directory is a self-contained Rust workspace and pnpm package for the
`authsu` Cloudflare Worker (Rust/WASM with a thin JS wrapper). It is deployed
separately, like `apps/pages`.

## Architecture rules

- **No business logic in `crates/worker` or `worker/`.** Keep logic
  host-testable in the workspace crates under `crates/`. `crates/worker` only
  adapts values across `wasm-bindgen`, and `worker/` only binds Cloudflare
  runtime APIs and frees every returned `wasm-bindgen` handle.
- **Crate layering (downward-only DAG enforced by Cargo):**
  - `crates/policy` (`authsu-policy`): zero external dependencies, `const fn` /
    pure policy decisions and state-machine transitions targeted by Verus
    (`specs/verus/`). Keep it free of `serde`, crypto, and I/O traits.
  - `crates/input` (`authsu-input`): one cohesive home per parse-don't-validate
    inbound type, bearer secret helpers, and `Env`/config readers.
  - `crates/http` (`authsu-http`): pure HTTP framing, CORS, prechecks, and
    redacted `ApiError` responses.
  - `crates/store` (`authsu-store`): all SQL statements, typed `RowDecoder`,
    `BatchExec` async port, `Store`, D1/SQLite error classification, and
    `rusqlite` schema tests (no HTTP deps).
  - `crates/auth` (`authsu-auth`): `RouteTable`, credential/access boundary, and
    `RequestContext`.
  - `crates/app` (`authsu-app`): async feature handlers and `handle_fetch`
    composition root.
  - `crates/worker` (`authsu-worker`): thin `wasm-bindgen` /
    `wasm-bindgen-futures` shim bridging JS Promises into `authsu-app` ports.
- **Separate workspace.** Keep `apps/authsu/Cargo.toml` separate from the root
  `Cargo.toml` so desktop/notebook crates and formal verification toolchains do
  not couple to each other.
- **Pin `wasm-bindgen` explicitly** in `apps/authsu/Cargo.toml` so the crate
  matches the installed `wasm-pack` / `wasm-bindgen` CLI version.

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
