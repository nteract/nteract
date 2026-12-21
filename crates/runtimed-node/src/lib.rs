//! Node.js (napi-rs) bindings for the runtimed daemon client.
//!
//! This crate is the Node/Deno/Bun analog of `runtimed-py`. It exposes a
//! minimal, promise-based API for opening a notebook against a running
//! `runtimed` daemon, creating and executing cells, and reading outputs.
//!
//! Phase 1 surface (intentionally small):
//!   - `defaultSocketPath()` / `socketPathForChannel(channel)`
//!   - `createNotebook({ runtime, workingDir?, socketPath?, dependencies?, packageManager?, environmentMode? }) -> Session`
//!   - `openNotebook(notebookId, { socketPath? }) -> Session`
//!   - `getExecutionResult(executionId, { socketPath? }) -> CellResult`
//!   - `Session.notebookId`
//!   - `Session.runCell(source, { timeoutMs? }) -> CellResult`
//!   - `Session.queueCell(source) -> QueuedExecution`
//!   - `Session.waitForExecution(executionId, { cellId?, timeoutMs? }) -> CellResult`
//!   - `Session.close()`
//!
//! Phase 2 (follow-on) will refactor the body of this crate to reuse a
//! shared `runtimed-session` crate extracted from `runtimed-py`.

#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used))]
#![deny(clippy::all)]

use napi_derive::napi;

mod arrow_ipc;
mod environment_host;
mod error;
mod kernel_restart;
mod parquet;
mod project_files;
mod relay;
mod session;
mod telemetry;

pub use arrow_ipc::{
    read_arrow_chunks, read_arrow_file, summarize_arrow_chunks, summarize_arrow_file,
};
pub use error::NodeError;
pub use parquet::{read_parquet_file, summarize_parquet_file};
pub use project_files::{initialize_environment_yml, InitializeEnvironmentYmlOptions};
pub use relay::{
    connect_relay, create_relay, open_relay_path, query_daemon_info, CreateRelayOptions,
    DaemonInfo, NativeRelaySession, OpenRelayOptions, QueryDaemonOptions, RelayInfo,
};
pub use session::{
    blob_store_path, create_notebook, get_execution_result, list_active_notebooks, open_notebook,
    open_notebook_path, resolve_blob_path, show_notebook, shutdown_notebook, ActiveNotebook,
    CellResult, CondaDependencyStatus, CreateCellOptions, CreateNotebookEnvironmentMode,
    CreateNotebookOptions, DependencyEditOptions, DependencyStatus, DependencyTrustStatus,
    EnvironmentSelection, EnvironmentSelectionTarget, EnvironmentSelectionTargetKind,
    EventSubscription, ExecuteCellOptions, GetExecutionResultOptions, JsCellSnapshot, JsOutput,
    ListActiveNotebooksOptions, LocalCondaEnvironmentInfo, LocalEnvironmentBindingState,
    LocalEnvironmentOptions, LocalEnvironmentStatus, MoveCellOptions, OpenNotebookOptions,
    PackageManager, PixiDependencyStatus, QueueCellOptions, QueuedExecution, RunCellOptions,
    RuntimeStatus, Session, SetCellOptions, ShowNotebookOptions, ShowNotebookResult,
    ShutdownNotebookOptions, SnapshotPair, UvDependencyStatus, WaitExecutionOptions,
};

pub use environment_host::{
    open_environment_host_registration, EnvironmentHostRegistration,
    OpenEnvironmentHostRegistrationOptions,
};
pub use telemetry::{
    open_telemetry_registration, OpenTelemetryRegistrationOptions, TelemetryRegistration,
};

/// Return the default daemon socket path.
///
/// Respects `RUNTIMED_SOCKET_PATH` if set. In dev mode
/// (`RUNTIMED_WORKSPACE_PATH` set) returns the per-worktree socket.
#[napi]
pub fn default_socket_path() -> String {
    runt_workspace::default_socket_path()
        .to_string_lossy()
        .to_string()
}

/// Return the daemon socket path for a specific channel ("stable" or
/// "nightly"). Ignores `RUNTIMED_SOCKET_PATH`.
#[napi]
pub fn socket_path_for_channel(channel: String) -> napi::Result<String> {
    let ch = match channel.as_str() {
        "stable" => runt_workspace::BuildChannel::Stable,
        "nightly" => runt_workspace::BuildChannel::Nightly,
        other => {
            return Err(napi::Error::from_reason(format!(
                "channel must be \"stable\" or \"nightly\", got {other:?}"
            )));
        }
    };
    Ok(runt_workspace::socket_path_for_channel(ch)
        .to_string_lossy()
        .to_string())
}

// Session + openNotebook/createNotebook are registered from session.rs
// via #[napi] so they show up on the generated `index.d.ts`.
