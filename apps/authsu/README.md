# authsu

A Rust/WASM Cloudflare Worker with a thin JavaScript wrapper, deployed
separately from Pages.

## Layout

- `crates/app` — core host-testable application logic (zero platform bindings
  or runtime I/O, suitable for Verus proofs).
- `crates/worker` — thin `wasm-bindgen` shim adapting values between the JS
  Worker wrapper and `crates/app`.
- `worker/` — thin Cloudflare Worker entrypoint that initializes the compiled
  WASM module synchronously via `initSync` and delegates `fetch` and `scheduled`.
- `specs/` — formal verification specs (`specs/verus/` and `specs/quint/`).
- `migrations/` — D1 migrations (see [MIGRATION.md](MIGRATION.md) for Go-to-Rust cutover).
- `scripts/` — build, size-check, local dev, and SQL oracle scripts (`scripts/oracle/`).
- `test/` — `workerd` smoke tests.

## Commands

Run from `apps/authsu/`:

| Command | Purpose |
| --- | --- |
| `pnpm run build` | Build `authsu-worker` via `wasm-pack`, bundle `worker/index.ts` with esbuild, and write `dist/` |
| `pnpm run build:size` | Check the compiled WASM binary against the size budget |
| `pnpm run typecheck` | Typecheck `worker/`, `scripts/`, and `test/` against the generated `wasm-bindgen` types |
| `pnpm test` | Boot the built Worker in pinned `workerd` and run smoke tests |
| `pnpm run dev` | Run the built Worker locally on `workerd` |
| `pnpm run oracle:sql diff-schema` | Compare `migrations/` against the Go authsu oracle (`$AUTHSU_ORACLE_DIR` or `<repo_root>/../authsu`) |
| `pnpm run quint:veil` | Run Veil verification and regenerate committed witnesses in `quint/veil_traces/` after editing a `.qnt` spec |
| `cargo test --workspace` | Run host unit tests for all Rust crates |
| `cargo clippy --workspace --all-targets -- -D warnings` | Lint all Rust crates |
| `cargo fmt --check` | Check Rust formatting |

Run `pnpm run build` before `pnpm run typecheck` or `pnpm test` on a fresh
checkout so `target/pkg/authsu_worker.d.ts` and `dist/` exist.

## Deployment

`wrangler.jsonc` uses placeholder resource IDs and origins. Set real values
before provisioning or deploying an environment.
