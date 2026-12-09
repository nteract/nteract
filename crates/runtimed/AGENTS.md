# Runtime daemon (runtimed)

Scope: `crates/runtimed/**`, `crates/runt/**`, `crates/runtimed-client/**`, `crates/runtimed-outputs/**`, `crates/runtimed-service/**`, `crates/runtimed-settings-sync/**`, `crates/runtimed-py/**`, `crates/runtime-doc/**`, `crates/comments-doc/**`, `crates/notebook-wire/**`, `crates/notebook-doc/**`, `crates/notebook-protocol/**`, `crates/notebook-sync/**`, `packages/runtimed/**`.

## Core principles

1. **Daemon as source of truth.** The runtimed daemon owns all runtime state. Clients are views, not independent state holders. If the daemon restarts, clients reconnect and resync.

2. **Automerge document as canonical notebook state.** Cell source, metadata, and structure live in the Automerge doc. To execute a cell, write it to the doc first, then request execution by cell_id. Pass code as a request parameter and you've introduced a correctness bug.

3. **On-disk notebook as checkpoint.** The `.ipynb` file is a snapshot. The daemon autosaves on a debounce (2s quiet, 10s max). Explicit save (Cmd+S) also formats cells. Unknown metadata keys are preserved through round-trips.

4. **Local-first editing, synced execution.** Cell mutations happen instantly in the WASM Automerge peer. Execution runs against the synced document. Source edits debounce at 20ms; `flushSync()` fires before execute/save.

5. **Binary separation via blob store.** Cell outputs use inline manifest Maps in the CRDT with `ContentRef` entries pointing to the blob store. MIME types and sizes are readable directly from the CRDT without blob fetch. Binary content always goes to the content-addressed blob store; text content is inlined only when it stays under the inline threshold.

6. **Daemon manages runtime resources.** Clients request kernel launch; they never spawn kernels directly. Environment selection, tool availability, and lifecycle are the daemon's responsibility.

7. **Process-isolated kernel execution.** Every kernel runs in a separate runtime agent subprocess (`runtimed runtime-agent`) connecting back as an Automerge peer. Execution is CRDT-driven. The coordinator writes execution entries (source + sequence number) to `RuntimeStateDoc`; the runtime agent discovers them via sync and executes in order. RPC handles lifecycle (`LaunchKernel`, `RestartKernel`, `ShutdownKernel`), interrupts, environment hot-sync (`SyncEnvironment`), completion/history queries, and ephemeral comm traffic (`SendComm`).

## Lifecycle and output ordering

- Stream output may use bounded, lossy periodic flushes. Ordering boundaries
  may not lose or reorder messages.
- Send `KernelIdle`, `ExecutionDone`, `CellError`, and `KernelDied` over the
  reliable lifecycle channel, separate from the bounded output/work queue.
  Drain lifecycle messages before bounded output work so output pressure cannot
  delay interrupts or queue release.
- Flush pending stdout and stderr through the priority commit path before
  clearing terminal state for display or error output. Send `ExecutionDone`
  through the same path so it follows the final stream manifest.
- IOPub widget replay through `SendCommUpdate` is best-effort and non-blocking.
  A full work queue must not delay later lifecycle messages. RuntimeStateDoc,
  not widget replay, records runtime state.
- Coalesce `update_display_data` by `display_id` away from the IOPub hot path.
  Flush pending display updates after `KernelIdle` and before `ExecutionDone`.

## Crate boundaries

| Crate | Owns | Consumers |
|-------|------|-----------|
| `notebook-wire` | Frame bytes, preamble constants, frame caps, typed-frame enum, session-control status shapes | daemon, WASM, Tauri relay, `notebook-protocol` |
| `notebook-doc` | Automerge schema, cell CRUD, nbformat fallback fields, per-cell accessors, `CellChangeset` diffing, fractional indexing, presence encoding | daemon, WASM, Python bindings |
| `notebook-protocol` | Wire types (`NotebookRequest`, `NotebookResponse`, `NotebookBroadcast`), connection handshake, frame parsing | daemon, `notebook-sync`, Python bindings |
| `notebook-sync` | Sync infrastructure (`DocHandle`), snapshot watch channel, per-cell accessors for Python clients, sync task management | Python bindings (`runtimed-py`) |

**Rule of thumb:** Frame bytes, caps, and connection-local readiness shapes → `notebook-wire`. Document schema or cell operations → `notebook-doc`. New request/response/broadcast type → `notebook-protocol`. Python client sync behavior → `notebook-sync`.

The Tauri app crate (`crates/notebook/`) is glue: it wires Tauri commands to daemon requests and manages the socket relay. It does not own protocol types or document operations.

Local and hosted runtime ingress share the policy in `runtime-doc::policy`.
Preserve that shared validation when refactoring write paths. Proposed internal
API work is described in `docs/memos/runtime-writer-decomposition.md`.

## State ownership

| State | Writer | Notes |
|-------|--------|-------|
| Cell source (`Text` CRDT) | Frontend WASM | Local-first, character-level merge |
| Cell position, type, metadata | Frontend WASM | User-initiated via UI |
| Notebook metadata (deps, runtime) | Frontend WASM | User edits deps, runtime picker |
| Cell outputs (inline manifests) | Local daemon / runtime peer | Kernel IOPub → blob store → inline manifest Maps in RuntimeStateDoc |
| Execution count | Local daemon / runtime peer | Set on `execute_input` from kernel |
| Widget state | Daemon/runtime agent + frontend comm deltas | RuntimeStateDoc holds comm topology; CommsDoc holds mutable comm state. The runtime agent gates state by topology, suppresses echoes, and forwards accepted frontend deltas to the kernel. |
| RuntimeStateDoc (kernel status, queue, executions, env, trust) | Local daemon / room host / runtime peer, policy-scoped | Separate per-notebook Automerge doc synced via frame `0x05`; regular clients read it but do not author it |
| CommsDoc (widget state) | Daemon/runtime agent + frontend comm deltas | Separate per-notebook Automerge doc synced via frame `0x09` |
| Keyed documents (`kind`, `id`, `epoch`) | Runtime agent (producer) + validated editor/owner writes | Small per-kind Automerge docs synced via frame `0x0b`. The room's `KeyedDocHub` routes only kinds registered in `keyed_doc::room_kinds` (none on hosted-bridged rooms). Peers subscribe with their first frame, and refused writes get `DocResync`. The coordinator lists routed kinds to the runtime agent in `RuntimeAgentCapabilities`, and the agent sends `0x0b` only for those kinds. |
| CommentsDoc (notebook comments) | Frontend WASM + daemon | Durable sidecar per-notebook Automerge doc synced via frame `0x0a`. The daemon persists it to disk and validates change actor labels at ingress, stripping writes from scopes without comment authority. |

## RuntimeStateDoc

Each notebook room has a runtime-authoritative **RuntimeStateDoc**, a separate Automerge document (frame type `0x05`). It tracks:

- **Kernel state**: status, starting phase, name, language, env_source
- **Execution queue**: `executing_execution_id` plus ordered `queued_execution_ids`; notebook cells point at executions from `NotebookDoc`
- **Execution lifecycle**: per-execution_id map with status (`queued`/`running`/`done`/`error`), execution_count, success, source, outputs
- **Environment drift**: in_sync flag, added/removed packages
- **Trust state**: status and needs_approval flag

Regular notebook clients read RuntimeStateDoc via sync and do not author it. In
local rooms, the daemon writes runtime state. In hosted/runtime-agent paths,
runtime peers may write policy-allowed lifecycle, queue/progress, output, and
comm-topology updates for accepted work. The room host and local daemon own
environment, trust, path/save, workstation, and schema/root facts. Widget values
live in the paired CommsDoc. The runtime agent gates CommsDoc deltas by
RuntimeStateDoc topology and filters out kernel-authored echoes before
forwarding foreign deltas to the kernel.

## Binary vs text content

Jupyter kernels send binary data as base64-encoded strings on the wire. The daemon **base64-decodes binary MIME types before storing** so the blob store holds actual binary bytes.

**Text MIME types** (`text/*`, `application/json`, `image/svg+xml`, anything `+json`/`+xml`):
- Stored as UTF-8 (or inlined in manifest if < 1KB)
- Resolved via `read_to_string()` / `response.text()`

**Binary MIME types** (`image/png`, `image/jpeg`, `audio/*`, `video/*`, most `application/*`):
- Base64-decoded before storage (blob contains raw bytes)
- Always stored as blobs (never inlined, regardless of size)
- Frontend resolves to `http://` blob URLs
- Python resolver reads raw bytes → `Output.data` is `bytes`

**Exception:** `image/svg+xml` is TEXT. The `+xml` suffix is the tell.

### The `is_binary_mime` contract

One canonical Rust implementation in `notebook-doc::mime` is the single source of truth. All Rust crates use this module. WASM resolves `ContentRef`s to `Inline`/`Url`/`Blob` variants directly. The frontend never classifies MIMEs itself.

| Location | Function |
|----------|----------|
| `crates/notebook-doc/src/mime.rs` | `is_binary_mime()`, `mime_kind()`, `MimeKind` |

Rules:
- `image/*` → binary, **except** `image/svg+xml`
- `audio/*`, `video/*` → always binary
- `application/*` → binary by default, **except**: `json`, `javascript`, `ecmascript`, `xml`, `xhtml+xml`, `mathml+xml`, `sql`, `graphql`, `x-latex`, `x-tex`, and anything ending in `+json` or `+xml`
- `text/*` → always text

### Resolution by consumer

| Consumer | Binary MIME | Text MIME |
|----------|------------|-----------|
| Frontend (WASM) | `http://` blob URL | Inline string or `response.text()` |
| Python (`output_resolver.rs`) | `fs::read()` → raw `bytes` | `read_to_string()` → string |
| `.ipynb` save | `resolve_binary_as_base64()` | `resolve()` → UTF-8 string |

## Blob store

Content-addressed storage lives under `runt_workspace::daemon_base_dir()/blobs` (stable expands to `~/.cache/runt/blobs/`; source builds normally use the nightly namespace). Entries are sharded by first 2 hex chars. Each blob has a `.meta` sidecar with `{media_type, size, created_at}`.

Blobs are disk-backed and survive daemon restarts. Background mark-and-sweep
removes unreferenced blobs older than the configured grace period (default
30 days). Blobs explicitly marked ephemeral can be deleted when superseded.
See `src/blob_store.rs` and `blob_gc_grace` in `src/daemon.rs`.

Manifests are inline Automerge Maps in RuntimeStateDoc. Each contains `ContentRef` entries per MIME type: `{"inline": "<data>"}` for ≤1KB text, `{"blob": "<hash>", "size": N}` for content >1KB or any binary. MIME types and sizes are readable directly from the CRDT. Reading metadata requires no blob fetch.

HTTP server at `127.0.0.1:<dynamic-port>` serves `GET /blob/{hash}` with correct `Content-Type` and `Cache-Control: immutable`.

## Notebook room lifecycle

- **Autosave:** 2s quiet period, 10s max interval. Daemon writes `RuntimeStateDoc.last_saved`; frontend computes dirty as `local_edit_at > last_saved`.
- **UUID-stable rooms:** Room keys are always UUIDs. Saving an untitled notebook updates `path_index` and writes `RuntimeStateDoc.path`. The UUID never changes.
- **Crash recovery:** Persistent rooms, including untitled notebooks, recover
  NotebookDoc from append-only `.recovery` journals in `notebook-docs/`.
  Legacy `.automerge` files are an untitled migration fallback; explicitly
  ephemeral rooms use volatile durability. Execution results have a separate
  durable store. See `src/notebook_sync_server/room.rs` and
  `build_execution_result` in `src/daemon.rs`.
- **Multi-window:** Multiple windows join the same room as separate Automerge peers.
- **Kernel teardown:** After all peers disconnect, a delayed check (default 30s)
  can shut down the kernel. The room, file binding, autosave, and watchers remain
  resident; a reconnect invalidates the pending teardown.
- **Room reaping:** A separate five-minute sweep removes eligible peerless,
  kernel-less rooms after 24 hours, or earlier under the 32-room soft cap. It
  checks durability before removal. See `src/notebook_sync_server/peer_eviction.rs`
  and the resident-room reaper in `src/daemon.rs`.

## Settings sync

Settings sync via a separate Automerge document on the same Unix socket. `settings.json` is the durable source of truth, and `SettingsDoc` is a live sync projection. External `settings.json` edits are authoritative: the file watcher applies them to the in-memory projection. Any window can write settings, and all others receive changes via CRDT sync.

## Widget state

Widget topology lives in **RuntimeStateDoc** (`doc.comms/` entries without mutable state). Widget values live in **CommsDoc**:

- **Daemon/runtime agent:** Writes kernel-authored comm state from IOPub. State updates coalesce in a 16ms batch writer and use kernel actors so self-echoes can be filtered.
- **Frontend inbound:** `WidgetStore` in `widget-store.ts` has per-model subscriptions. `SyncEngine.commChanges$` merges RuntimeStateDoc topology with CommsDoc state, resolves blobs, and drives the store.
- **Frontend → Kernel:** State updates go through `WidgetUpdateManager` into CommsDoc. The runtime agent diffs foreign CommsDoc state for comm ids that still have RuntimeStateDoc topology, suppresses echoes, and forwards accepted deltas to the kernel. Custom messages and `comm_close` stay on the `SendComm` shell path because they are ephemeral events.

New clients receive widget topology via RuntimeStateDoc sync and widget state via CommsDoc sync. Custom widget messages (buttons, etc.) still use `NotebookBroadcast::Comm` as ephemeral events.

### Reserved comm namespace: `nteract.dx.*`

The `nteract.dx.*` prefix is reserved for nteract's own kernel-side protocols. `comm_open` / `comm_msg` / `comm_close` traffic for this namespace is filtered out of runtime comm topology/state and `NotebookBroadcast::Comm`, so it never reaches `WidgetStore`. v1 has no live `nteract.dx.blob` handler, so reserved messages are dropped with a warning. Kernel-emitted output blobs ride IOPub rich-output buffers (`display_data`, `execute_result`, or `update_display_data`) through `preflight_ref_buffers`.

## Development workflow

| Task | Command |
|------|---------|
| Run dev daemon (per-worktree) | `cargo xtask dev-daemon` |
| Run with debug logs | `RUST_LOG=debug cargo run -p runtimed` |
| Check status | `cargo run -p runt -- daemon status` |
| Ping daemon | `cargo run -p runt -- daemon ping` |
| View logs | `cargo run -p runt -- daemon logs -f` |
| Run tests | `cargo test -p runtimed` |
| Specific test | `cargo test -p runtimed test_daemon_ping_pong` |
| Install nightly from source (Linux) | `./scripts/install-nightly` |

The notebook app automatically connects to or starts the daemon on launch. For development, use `cargo xtask dev-daemon` for per-worktree socket isolation, or the `nteract-dev` MCP server's `up` command.

Source builds default to the nightly channel (affects cache/socket namespaces). Set `RUNT_BUILD_CHANNEL=stable` only when validating the stable flow.

## Security model

`runtimed` is a per-user daemon. Native control IPC and blob HTTP have separate
access boundaries. See [output frame security](../../docs/adr/output-frame-security.md).

- Unix control sockets use mode `0600`; the default socket directory uses
  `0700`. These permissions restrict other OS users; same-UID clients are trusted.
- Windows control IPC uses named pipes. Unix mode bits do not establish the
  Windows pipe's access policy.
- `RUNTIMED_SOCKET_PATH` selects the control endpoint. Only configure it for
  processes intended to control the daemon; knowing its path does not bypass
  OS permissions.
- Blob HTTP binds `127.0.0.1` and is read-only and content-addressed. It has
  wildcard CORS, no read authentication or room filtering, and no listing route.
  Loopback TCP is not a UID boundary; stored data may be sensitive.

## Python bindings (runtimed-py)

```python
import asyncio, runtimed

async def main():
    client = runtimed.Client()
    async with await client.create_notebook() as notebook:
        cell = await notebook.cells.create("print('hello')")
        result = await cell.run()
        print(result.stdout)  # "hello\n"

asyncio.run(main())
```

Install into workspace venv: `cd crates/runtimed-py && VIRTUAL_ENV=../../.venv maturin develop`

`Output.data` typing: binary MIME → `bytes`, JSON → `dict`, text → `str`. Binary images are raw bytes, not base64.

Socket path: respects `RUNTIMED_SOCKET_PATH`. For worktree daemons, export the socket path from `nteract daemon status --json`.

## CLI commands

```bash
nteract daemon status          # Show service + pool statistics
nteract daemon start/stop      # Service lifecycle
nteract daemon logs -f         # Tail logs
nteract daemon ping            # Health check
nteract ps                     # List all kernels
nteract notebooks              # List open notebooks
```

### Cloud workstation attach

Remote machines offer compute to hosted notebook rooms via `runtimed cloud-runtime-agent`. The agent dials out over WebSocket, so no inbound ports are required. See `docs/runbooks/remote-workstation.md` for the operator path and `docs/adr/remote-workstation-doc-agents.md` for design context.

```bash
RUNT_CLOUD_TOKEN=<token> runtimed cloud-runtime-agent \
  --cloud-url https://notebooks.example.com \
  --notebook-id <id>
```

The workstation module lives in `crates/runtimed/src/workstation/`. It handles the cloud agent CLI, launch-on-attach, environment allocation, and reconnect logic.

## Shipped app behavior

The daemon installs as a system service at login:
- **macOS**: launchd plist in `~/Library/LaunchAgents/`
- **Linux**: systemd user service in `~/.config/systemd/user/`
- **Windows**: Startup folder script

Manage with `nteract daemon start/stop/status/logs`. Cross-platform install/uninstall via `crates/runtimed-service/src/lib.rs`.

## Troubleshooting

**Daemon won't start (lock held):** Check the selected endpoint and `lsof ~/.cache/<namespace>/daemon.lock`. A lock file can outlive its owner; the OS releases the advisory lock when the process exits. Do not delete the file to bypass contention: replacing its inode can allow two owners of the same runtime state. Filesystem failures are reported separately from contention.

**Pool not replenishing:** Verify `uv --version` works and inspect the environment
cache reported by `nteract daemon status --json`. New production caches use
`nteract` / `nteract-nightly`; existing legacy caches are reused in place, and
dev-worktree paths retain their legacy layout.

**Python bindings "Failed to parse output":** Usually connecting to wrong daemon (missing blob access). Set `RUNTIMED_SOCKET_PATH` to the correct daemon's socket.
