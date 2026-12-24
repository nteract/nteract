// Tests can use unwrap/expect freely - panics are acceptable in test code
#![allow(clippy::unwrap_used, clippy::expect_used)]

//! Integration tests for runtimed daemon and client.
//!
//! These tests spawn a real daemon and test client interactions.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use comments_doc::local_path_comments_doc_id;
use notebook_doc::presence::PresenceMessage;
use notebook_protocol::connection::LaunchSpec;
use notebook_sync::connect;
use notebook_sync::ConnectionState;
use notebook_wire::frame_types;
use runtime_doc::RuntimeLifecycle;
use runtimed::client::PoolClient;
use runtimed::daemon::{Daemon, DaemonConfig, TestRecoveryManifestFacts, TestRoomRecoveryFacts};
use runtimed::protocol::{DependencyGuard, NotebookRequest, NotebookResponse};
use runtimed::EnvType;
use runtimed_client::telemetry::{
    HostTelemetryOptions, HostTelemetrySource, TelemetryRegistration,
};
use sha2::{Digest, Sha256};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;
use tokio::time::sleep;

/// Spec for creating a "python" notebook as `actor_label`, with every other
/// field at its default: non-ephemeral, no deps, daemon-chosen notebook id.
/// Tests override individual fields with struct update syntax.
fn create_spec(actor_label: &str) -> connect::CreateNotebookSpec {
    connect::CreateNotebookSpec {
        actor_label: actor_label.to_string(),
        ..connect::CreateNotebookSpec::new("python")
    }
}

/// Write a test .ipynb notebook file with the given cells.
/// Each cell is a tuple of (id, cell_type, source, outputs_json_strings).
fn write_test_ipynb(path: &std::path::Path, cells: &[(&str, &str, &str, Vec<&str>)]) {
    let cells_json: Vec<serde_json::Value> = cells
        .iter()
        .enumerate()
        .map(|(i, (id, cell_type, source, outputs))| {
            let mut cell = serde_json::json!({
                "id": id,
                "cell_type": cell_type,
                "source": source,
                "metadata": {},
            });
            if *cell_type == "code" {
                cell["execution_count"] = serde_json::json!(i + 1);
                let output_values: Vec<serde_json::Value> = outputs
                    .iter()
                    .map(|o| serde_json::from_str(o).unwrap())
                    .collect();
                cell["outputs"] = serde_json::Value::Array(output_values);
            }
            cell
        })
        .collect();

    let notebook = serde_json::json!({
        "nbformat": 4,
        "nbformat_minor": 5,
        "metadata": {
            "kernelspec": {
                "display_name": "Python 3",
                "language": "python",
                "name": "python3"
            }
        },
        "cells": cells_json,
    });

    std::fs::write(path, serde_json::to_string_pretty(&notebook).unwrap()).unwrap();
}

/// Create a test daemon configuration with a unique socket and lock path.
fn test_config(temp_dir: &TempDir) -> DaemonConfig {
    // Windows named pipes must use \\.\pipe\ prefix, not filesystem paths
    #[cfg(windows)]
    let socket_path = {
        let unique = temp_dir
            .path()
            .file_name()
            .unwrap_or_default()
            .to_string_lossy();
        std::path::PathBuf::from(format!(r"\\.\pipe\runtimed-test-{}", unique))
    };
    #[cfg(not(windows))]
    let socket_path = temp_dir.path().join("test-runtimed.sock");

    DaemonConfig {
        socket_path,
        cache_dir: temp_dir.path().join("envs"),
        blob_store_dir: temp_dir.path().join("blobs"),
        execution_store_dir: temp_dir.path().join("executions"),
        notebook_docs_dir: temp_dir.path().join("notebook-docs"),
        // Isolate the trusted-package allowlist per-temp-dir. The default
        // points at the shared `daemon_base_dir().join("trusted-packages.sqlite")`,
        // which means any test that approves deps (via the regular trust
        // dialog OR the `CreateNotebook` auto-seed path) leaks rows across
        // the suite. Tests that assert "this dep is NOT trusted" can then
        // false-pass on a developer machine and false-fail on CI depending
        // on what ran before them.
        trusted_packages_db_path: temp_dir.path().join("trusted-packages.sqlite"),
        notebook_registry_db_path: temp_dir.path().join("notebook-registry.sqlite"),
        uv_pool_size: 0, // Don't create real envs in tests
        conda_pool_size: 0,
        max_age_secs: 3600,
        lock_dir: Some(temp_dir.path().to_path_buf()),
        room_eviction_delay_ms: Some(50), // Fast eviction for tests
        // Integration tests run dozens of daemons in parallel; the
        // preferred-port path's 10-slot budget gets saturated and the
        // sequential `EADDRINUSE` retries push daemon boot past the
        // test's `wait_for_daemon` timeout. Skip straight to OS-assigned.
        use_preferred_blob_port: false,
        // Pin settings.json per-temp-dir so parallel daemons don't contend on
        // the global `~/.config/runt*/settings.json` at boot.
        settings_json_path: Some(temp_dir.path().join("settings.json")),
        runtime_agent_exe: test_runtime_agent_exe(),
        ..Default::default()
    }
}

fn test_runtime_agent_exe() -> Option<std::path::PathBuf> {
    option_env!("CARGO_BIN_EXE_runtimed").map(std::path::PathBuf::from)
}

const UNDEAD_ROOM_4065_STEM: &str =
    "da7e893a89ff5536a4ef83a99531299e092fb557d1371cb72d6c303a8fc9ef32";

struct PreparedUndeadRoomFixture {
    notebook_path: PathBuf,
    journal_path: PathBuf,
    manifest: TestRecoveryManifestFacts,
}

fn undead_room_4065_fixture_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join("undead-room-4065")
}

fn prepare_undead_room_4065_fixture(
    temp_dir: &TempDir,
    config: &DaemonConfig,
) -> PreparedUndeadRoomFixture {
    let fixture_dir = undead_room_4065_fixture_dir();
    std::fs::create_dir_all(&config.notebook_docs_dir).unwrap();

    for extension in ["automerge", "recovery", "recovery.manifest.json"] {
        let file_name = format!("{UNDEAD_ROOM_4065_STEM}.{extension}");
        std::fs::copy(
            fixture_dir.join(&file_name),
            config.notebook_docs_dir.join(&file_name),
        )
        .unwrap();
    }

    let notebook_path = temp_dir.path().join("tinker1.ipynb");
    std::fs::copy(fixture_dir.join("tinker1.ipynb"), &notebook_path).unwrap();
    let canonical_path = std::fs::canonicalize(&notebook_path).unwrap();
    let journal_path = config
        .notebook_docs_dir
        .join(format!("{UNDEAD_ROOM_4065_STEM}.recovery"));
    let manifest = Daemon::test_rewrite_recovery_canonical_path(&journal_path, &canonical_path)
        .expect("fixture recovery journal should be rewritable through recovery types");

    let source_sha = hex::encode(Sha256::digest(std::fs::read(&canonical_path).unwrap()));
    assert_eq!(
        manifest.source_fingerprint_hex, source_sha,
        "fixture notebook bytes must match the recovery manifest fingerprint"
    );
    assert_eq!(manifest.source_phase, "Pending");
    assert_eq!(manifest.source_generation, 0);
    assert_eq!(manifest.peer_change_count, 1);
    assert_eq!(manifest.file_save_sequence, Some(1));
    assert!(
        manifest.full_head_coverage,
        "the incident fixture must model a full file checkpoint baseline"
    );
    assert_eq!(manifest.durable_head_count, manifest.exported_head_count);

    PreparedUndeadRoomFixture {
        notebook_path: canonical_path,
        journal_path,
        manifest,
    }
}

async fn wait_for_room_recovery_facts(
    daemon: &Arc<Daemon>,
    uuid: uuid::Uuid,
    predicate: impl Fn(&TestRoomRecoveryFacts) -> bool,
) -> TestRoomRecoveryFacts {
    let start = std::time::Instant::now();
    while start.elapsed() < SESSION_READY_TIMEOUT {
        if let Some(facts) = daemon.test_room_recovery_facts(uuid).await {
            if predicate(&facts) {
                return facts;
            }
        }
        sleep(Duration::from_millis(20)).await;
    }
    panic!(
        "room {uuid} did not reach expected recovery facts within {:?}: {:?}",
        SESSION_READY_TIMEOUT,
        daemon.test_room_recovery_facts(uuid).await
    );
}

/// Max time we'll wait for a test daemon's socket to accept `ping`.
///
/// Daemon boot is a few hundred ms in isolation but can stretch to
/// many seconds under CPU thrash when the whole suite runs in parallel.
/// Keep the budget generous so the suite isn't flaky under load; a
/// truly hung daemon still surfaces within the `cargo test` timeout.
const DAEMON_READY_TIMEOUT: Duration = Duration::from_secs(20);

/// Max time we'll wait for initial Automerge sync to hit session-ready.
///
/// Same shape as `DAEMON_READY_TIMEOUT`: fine in isolation, slow under
/// parallel load. Callers at heavy steps (`add_cell_after`, multi-client
/// sync) have their own per-step assertions; this one just gates the
/// initial handshake.
const SESSION_READY_TIMEOUT: Duration = Duration::from_secs(15);

/// Wait for the daemon to be ready by polling the client.
async fn wait_for_daemon(client: &PoolClient) -> bool {
    let start = std::time::Instant::now();
    while start.elapsed() < DAEMON_READY_TIMEOUT {
        if client.ping().await.is_ok() {
            return true;
        }
        sleep(Duration::from_millis(50)).await;
    }
    false
}

async fn assert_running_daemon_ready(
    client: &PoolClient,
    daemon_task: &mut tokio::task::JoinHandle<()>,
    context: &str,
) {
    let mut last_ping_error = None;
    let readiness = tokio::time::timeout(DAEMON_READY_TIMEOUT, async {
        loop {
            match client.ping().await {
                Ok(()) => return,
                Err(error) => last_ping_error = Some(error),
            }
            sleep(Duration::from_millis(50)).await;
        }
    });
    let result = tokio::select! {
        result = &mut *daemon_task => {
            panic!("{context} exited before readiness: {result:?}");
        }
        result = readiness => result,
    };
    assert!(
        result.is_ok(),
        "{context} did not become ready within {DAEMON_READY_TIMEOUT:?}; last ping error: {last_ping_error:?}"
    );
}

/// Wait until initial Automerge sync has delivered the daemon-created
/// `cells` map to this client.
///
/// Per architecture rules (see `.claude/rules/architecture.md` § "No
/// Independent `put_object` on Shared Keys"), only the daemon creates
/// the `cells` / `metadata` maps at room creation — client peers receive
/// them via sync. Mutations like `add_cell_after` panic with
/// `InvalidObjId("cells map not found")` if called before that sync
/// frame arrives, which is a flaky race under loaded CI. Poll the
/// client's local Automerge doc until the cells map object is visible.
async fn wait_for_cells_map(handle: &notebook_sync::DocHandle, timeout: Duration) -> bool {
    let start = std::time::Instant::now();
    while start.elapsed() < timeout {
        let has_map = handle
            .with_doc(|doc| {
                use automerge::ReadDoc;
                matches!(
                    doc.get(automerge::ROOT, "cells").ok().flatten(),
                    Some((automerge::Value::Object(automerge::ObjType::Map), _))
                )
            })
            .unwrap_or(false);
        if has_map {
            return true;
        }
        sleep(Duration::from_millis(20)).await;
    }
    false
}

async fn wait_for_session_ready(handle: &notebook_sync::DocHandle, timeout: Duration) -> bool {
    matches!(
        tokio::time::timeout(timeout, handle.await_session_ready()).await,
        Ok(Ok(()))
    )
}

async fn assert_session_ready(handle: &notebook_sync::DocHandle, context: &str) {
    if let Err(err) = handle
        .await_session_ready_timeout(SESSION_READY_TIMEOUT)
        .await
    {
        panic!(
            "{context} did not become session-ready within {:?}: {err}; status={:?}",
            SESSION_READY_TIMEOUT,
            handle.status()
        );
    }
}

async fn stop_daemon_for_replacement(
    pool_client: &PoolClient,
    daemon_handle: &mut tokio::task::JoinHandle<()>,
) {
    pool_client.shutdown().await.ok();
    if tokio::time::timeout(Duration::from_secs(2), &mut *daemon_handle)
        .await
        .is_err()
    {
        daemon_handle.abort();
        let _ = daemon_handle.await;
    }
}

// A task join is not a Windows process-exit boundary: accepted pipe handlers
// and their cancelled overlapped I/O may still own the old named pipe.
async fn stop_daemon_and_transport_for_replacement(
    pool: &PoolClient,
    task: &mut tokio::task::JoinHandle<()>,
    socket: &Path,
) {
    pool.shutdown().await.expect("clean shutdown accepted");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    match tokio::time::timeout_at(deadline, &mut *task).await {
        Ok(result) => result.expect("daemon task completed successfully"),
        Err(error) => {
            task.abort();
            let _ = task.await;
            panic!("daemon task did not stop before replacement: {error}");
        }
    }
    // The task has been joined. A pipe-release failure must not poll it again.
    #[cfg(windows)]
    tokio::time::timeout_at(deadline, windows_restart::wait_for_pipe_release(socket))
        .await
        .expect("old pipe released within shutdown deadline")
        .expect("old pipe released");
    #[cfg(not(windows))]
    let _ = socket;
}

#[cfg(windows)]
#[path = "support/windows_restart.rs"]
mod windows_restart;

fn replacement_config(mut config: DaemonConfig, temp_dir: &TempDir, suffix: &str) -> DaemonConfig {
    // The test binary's global shutdown callback deliberately retains the
    // first in-process daemon. A real restart is a new process and releases
    // these process-local locks, so give the replacement equivalent fresh
    // lock namespaces while preserving the registry, journals, and socket.
    config.lock_dir = Some(temp_dir.path().join(format!("restart-lock-{suffix}")));
    config.file_claims_dir = Some(temp_dir.path().join(format!("restart-claims-{suffix}")));
    config
}

async fn wait_for_cell_count(
    handle: &notebook_sync::DocHandle,
    expected: usize,
    timeout: Duration,
) -> bool {
    let start = std::time::Instant::now();
    while start.elapsed() < timeout {
        if handle.get_cells().len() >= expected {
            return true;
        }
        sleep(Duration::from_millis(20)).await;
    }
    false
}

async fn wait_for_cells_matching<F>(
    handle: &notebook_sync::DocHandle,
    timeout: Duration,
    predicate: F,
) -> bool
where
    F: Fn(&[notebook_doc::CellSnapshot]) -> bool,
{
    let start = std::time::Instant::now();
    while start.elapsed() < timeout {
        let cells = handle.get_cells();
        if predicate(&cells) {
            return true;
        }
        sleep(Duration::from_millis(20)).await;
    }
    false
}

async fn remove_daemon_starter_cell(handle: &notebook_sync::DocHandle) {
    assert!(
        wait_for_cell_count(handle, 1, SESSION_READY_TIMEOUT).await,
        "daemon starter cell did not arrive within {:?}: {:?}",
        SESSION_READY_TIMEOUT,
        handle.get_cells()
    );
    let starter = handle
        .get_cells()
        .into_iter()
        .find(|cell| cell.cell_type == "code" && cell.source.is_empty())
        .expect("fresh notebook should include an empty daemon starter code cell");
    handle.delete_cell(&starter.id).unwrap();
    handle.confirm_sync().await.unwrap();
}

fn assert_daemon_starter_cell(cells: &[notebook_doc::CellSnapshot]) {
    assert_eq!(
        cells.len(),
        1,
        "fresh notebook should have exactly one daemon starter cell"
    );
    assert_eq!(cells[0].cell_type, "code");
    assert!(cells[0].source.is_empty());
}

async fn wait_for_daemon_starter_cell(
    handle: &notebook_sync::DocHandle,
    timeout: Duration,
) -> Option<notebook_doc::CellSnapshot> {
    let start = std::time::Instant::now();
    while start.elapsed() < timeout {
        let cells = handle.get_cells();
        if cells.len() == 1 && cells[0].cell_type == "code" && cells[0].source.is_empty() {
            return cells.into_iter().next();
        }
        sleep(Duration::from_millis(20)).await;
    }
    None
}

async fn wait_for_presence_update_actor_label(
    frame_rx: &mut mpsc::UnboundedReceiver<Vec<u8>>,
    peer_label: &str,
    timeout: Duration,
) -> Option<String> {
    let start = std::time::Instant::now();
    while start.elapsed() < timeout {
        let remaining = timeout.saturating_sub(start.elapsed());
        let frame =
            tokio::time::timeout(remaining.min(Duration::from_millis(250)), frame_rx.recv())
                .await
                .ok()
                .flatten()?;
        if frame.first().copied() != Some(frame_types::PRESENCE) {
            continue;
        }
        let Ok(PresenceMessage::Update {
            peer_label: Some(label),
            actor_label,
            ..
        }) = notebook_doc::presence::decode_message(&frame[1..])
        else {
            continue;
        };
        if label == peer_label {
            return actor_label;
        }
    }
    None
}

#[cfg(unix)]
type RawStream = tokio::net::UnixStream;

#[cfg(windows)]
type RawStream = tokio::net::windows::named_pipe::NamedPipeClient;

#[cfg(unix)]
async fn connect_raw_stream(socket_path: &std::path::Path) -> Result<RawStream, std::io::Error> {
    tokio::net::UnixStream::connect(socket_path).await
}

#[cfg(windows)]
async fn connect_raw_stream(socket_path: &std::path::Path) -> Result<RawStream, std::io::Error> {
    notebook_protocol::connection::connect_named_pipe_client(socket_path, Duration::from_secs(2))
        .await
}

#[tokio::test]
async fn test_daemon_ping_pong() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    // Spawn daemon
    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    // Create client and wait for daemon
    let client = PoolClient::new(socket_path);
    assert!(wait_for_daemon(&client).await);

    // Test ping
    let result = client.ping().await;
    assert!(result.is_ok());

    // Shutdown
    let shutdown_result = client.shutdown().await;
    assert!(shutdown_result.is_ok());

    // Wait for daemon to exit
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_daemon_status() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let client = PoolClient::new(socket_path);
    assert!(wait_for_daemon(&client).await);

    // Get status
    let state = client.status().await.unwrap();
    assert_eq!(state.uv.available, 0);
    assert_eq!(state.conda.available, 0);

    // Shutdown
    client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_daemon_take_empty_pool() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let client = PoolClient::new(socket_path);
    assert!(wait_for_daemon(&client).await);

    // Try to take from empty pool
    let result = client.take(EnvType::Uv).await.unwrap();
    assert!(result.is_none());

    let result = client.take(EnvType::Conda).await.unwrap();
    assert!(result.is_none());

    // Shutdown
    client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_singleton_prevents_second_daemon() {
    let temp_dir = TempDir::new().unwrap();
    let config1 = test_config(&temp_dir);
    let socket_path = config1.socket_path.clone();

    // Start first daemon
    let daemon1 = Daemon::new_for_test(config1).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon1.run().await.ok();
    });

    let client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&client).await);

    // Try to start second daemon with same paths - should fail
    let config2 = DaemonConfig {
        socket_path: socket_path.clone(),
        cache_dir: temp_dir.path().join("envs"),
        blob_store_dir: temp_dir.path().join("blobs"),
        execution_store_dir: temp_dir.path().join("executions"),
        notebook_docs_dir: temp_dir.path().join("notebook-docs"),
        uv_pool_size: 0,
        conda_pool_size: 0,
        max_age_secs: 3600,
        lock_dir: Some(temp_dir.path().to_path_buf()),
        room_eviction_delay_ms: Some(50),
        ..Default::default()
    };

    let result = Daemon::new_for_test(config2);
    assert!(result.is_err());

    // Shutdown first daemon
    client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_client_timeout_when_no_daemon() {
    let temp_dir = TempDir::new().unwrap();
    let socket_path = temp_dir.path().join("nonexistent.sock");

    let client = PoolClient::new(socket_path).with_timeout(Duration::from_millis(100));

    // Should fail to connect
    let result = client.ping().await;
    assert!(result.is_err());
}

#[tokio::test]
async fn test_multiple_client_connections() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let client1 = PoolClient::new(socket_path.clone());
    let client2 = PoolClient::new(socket_path.clone());
    let client3 = PoolClient::new(socket_path.clone());

    assert!(wait_for_daemon(&client1).await);

    // All clients should be able to ping concurrently
    let (r1, r2, r3) = tokio::join!(client1.ping(), client2.ping(), client3.ping());

    assert!(r1.is_ok());
    assert!(r2.is_ok());
    assert!(r3.is_ok());

    // Shutdown
    client1.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_try_get_pooled_env_no_daemon() {
    // Use a temp dir so we don't accidentally connect to a real running daemon
    let temp_dir = TempDir::new().unwrap();
    let socket_path = temp_dir.path().join("nonexistent.sock");

    let client = PoolClient::new(socket_path);
    let result = client.take(EnvType::Uv).await;
    assert!(result.is_err(), "should fail when daemon is not running");
}

#[tokio::test]
async fn test_settings_sync_via_unified_socket() {
    use runtimed::sync_client::SyncClient;

    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    // Wait for daemon to be ready (via pool channel)
    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    // Connect a SyncClient through the unified socket
    let sync_client = SyncClient::connect_with_timeout(socket_path, Duration::from_secs(2))
        .await
        .expect("SyncClient should connect via unified socket");

    // Read settings — verifies the sync handshake completed and we have
    // a valid local replica. Exact values depend on persisted state.
    let settings = sync_client.get_all();
    // Smoke check: theme field is populated (any valid variant)
    let _ = serde_json::to_string(&settings.theme).unwrap();

    // Shutdown
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_settings_sync_accepts_legacy_v3_preamble() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    for version in [1, 3] {
        let mut stream = connect_raw_stream(&socket_path)
            .await
            .expect("should connect");

        let mut preamble = [0u8; 5];
        preamble[..4].copy_from_slice(&[0xC0, 0xDE, 0x01, 0xAC]);
        preamble[4] = version;
        stream.write_all(&preamble).await.unwrap();

        let handshake = br#"{"channel":"settings_sync"}"#;
        let len = (handshake.len() as u32).to_be_bytes();
        stream.write_all(&len).await.unwrap();
        stream.write_all(handshake).await.unwrap();
        stream.flush().await.unwrap();

        let mut frame_len = [0u8; 4];
        tokio::time::timeout(Duration::from_secs(2), stream.read_exact(&mut frame_len))
            .await
            .expect("settings sync server should send initial sync frame")
            .unwrap_or_else(|_| panic!("legacy v{version} settings sync should stay connected"));
        assert!(u32::from_be_bytes(frame_len) > 0);
    }

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_external_settings_json_edit_survives_settings_sync_ack() {
    use runtimed::settings_doc::{PythonEnvType, SyncedSettings};
    use runtimed::sync_client::SyncClient;

    let temp_dir = TempDir::new().unwrap();
    let mut config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();
    let settings_dir = temp_dir.path().canonicalize().unwrap();
    let settings_json_path = settings_dir.join("settings.json");
    config.settings_json_path = Some(settings_json_path.clone());

    let initial = serde_json::to_string_pretty(&SyncedSettings::default()).unwrap();
    std::fs::write(&settings_json_path, initial).unwrap();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let mut sync_client = SyncClient::connect_with_timeout(socket_path, Duration::from_secs(2))
        .await
        .expect("SyncClient should connect via unified socket");
    assert_eq!(sync_client.get_all().default_python_env, PythonEnvType::Uv);

    // `watch_settings_json` is spawned before the socket listener accepts
    // connections, but give the notify watcher time to finish registration
    // before writing the external edit.
    sleep(Duration::from_secs(1)).await;

    let mut external = serde_json::to_value(SyncedSettings::default()).unwrap();
    external["default_python_env"] = serde_json::Value::String("conda".to_string());
    std::fs::write(
        &settings_json_path,
        serde_json::to_string_pretty(&external).unwrap(),
    )
    .unwrap();

    let synced = tokio::time::timeout(Duration::from_secs(15), sync_client.recv_changes())
        .await
        .expect("settings client should receive the external JSON edit")
        .expect("settings sync connection should stay open");
    assert_eq!(synced.default_python_env, PythonEnvType::Conda);

    // `recv_changes` sends any required sync ack before returning. Give the
    // daemon a short window to process that ack; a regression would persist
    // the stale client value back to settings.json here.
    sleep(Duration::from_millis(500)).await;

    let saved_json = std::fs::read_to_string(&settings_json_path).unwrap();
    let saved: SyncedSettings = serde_json::from_str(&saved_json).unwrap();
    assert_eq!(saved.default_python_env, PythonEnvType::Conda);
    assert!(
        !settings_dir.join("settings.automerge").exists(),
        "external settings.json edits must not recreate legacy Automerge settings persistence"
    );

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_settings_json_mirror_write_does_not_feedback_loop() {
    use runtimed::settings_doc::{SyncedSettings, ThemeMode};
    use runtimed::sync_client::SyncClient;

    let temp_dir = TempDir::new().unwrap();
    let mut config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();
    let settings_dir = temp_dir.path().canonicalize().unwrap();
    let settings_json_path = settings_dir.join("settings.json");
    config.settings_json_path = Some(settings_json_path.clone());

    let initial = serde_json::to_string_pretty(&SyncedSettings::default()).unwrap();
    std::fs::write(&settings_json_path, initial).unwrap();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    // Use the desktop's one-shot write contract, including daemon confirmation.
    let mut writer =
        SyncClient::connect_snapshot_with_timeout(socket_path.clone(), Duration::from_secs(2))
            .await
            .expect("writer SyncClient should connect");
    let mut observer = SyncClient::connect_with_timeout(socket_path, Duration::from_secs(2))
        .await
        .expect("observer SyncClient should connect");

    writer
        .put_value("theme", &serde_json::Value::String("dark".into()))
        .await
        .expect("theme update should sync");

    let observed = tokio::time::timeout(Duration::from_secs(5), observer.recv_changes())
        .await
        .expect("observer should receive the writer update")
        .expect("observer sync should remain connected");
    assert_eq!(observed.theme, ThemeMode::Dark);

    // The daemon persists settings.json for the writer's Automerge change.
    // The settings.json watcher will see that filesystem event; it must
    // recognize the mirror already matches the doc and avoid broadcasting
    // another settings change back to peers.
    sleep(Duration::from_secs(1)).await;
    let extra = tokio::time::timeout(Duration::from_millis(300), observer.recv_changes()).await;
    assert!(
        extra.is_err(),
        "daemon-generated settings.json mirror writes must not feedback-loop into another settings broadcast"
    );

    let saved_json = std::fs::read_to_string(&settings_json_path).unwrap();
    let saved: SyncedSettings = serde_json::from_str(&saved_json).unwrap();
    assert_eq!(saved.theme, ThemeMode::Dark);

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_blob_server_health() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let client = PoolClient::new(socket_path);
    assert!(wait_for_daemon(&client).await);

    // Query daemon info over the socket to find the blob port.
    let info = client
        .daemon_info()
        .await
        .expect("daemon info should be available");
    let blob_port = info.blob_port.expect("blob_port should be set");

    // Hit the health endpoint
    let resp = reqwest::get(format!("http://127.0.0.1:{}/health", blob_port))
        .await
        .expect("health request should succeed");
    assert_eq!(resp.status(), 200);
    let body = resp.text().await.unwrap();
    assert_eq!(body, "OK");

    // Hit a non-existent blob — should 404
    let fake_hash = "a".repeat(64);
    let resp = reqwest::get(format!("http://127.0.0.1:{}/blob/{}", blob_port, fake_hash))
        .await
        .expect("blob request should succeed");
    assert_eq!(resp.status(), 404);

    // Shutdown
    client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_local_identity_handshake_and_presence_rewrite() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let result = connect::connect_create(
        socket_path.clone(),
        connect::CreateNotebookSpec {
            ephemeral: true,
            ..create_spec("agent:codex:s1")
        },
    )
    .await
    .expect("client should connect");
    assert_session_ready(&result.handle, "identity client").await;

    let actor_label = result
        .info
        .capabilities
        .actor_label
        .as_deref()
        .expect("daemon should return authenticated actor label");
    assert!(actor_label.starts_with("local:"), "{actor_label}");
    assert!(actor_label.ends_with("/agent:codex:s1"), "{actor_label}");
    assert_eq!(
        result.info.capabilities.connection_scope.as_deref(),
        Some("owner")
    );
    let expected_comments_doc_id = format!("comments:local-room:{}", result.info.notebook_id);
    assert_eq!(
        result.info.capabilities.comments_doc_id.as_deref(),
        Some(expected_comments_doc_id.as_str())
    );
    let expected_comments_notebook_ref = serde_json::json!({
        "kind": "local_room",
        "room_id": result.info.notebook_id
    });
    assert_eq!(
        result.info.capabilities.comments_notebook_ref.as_ref(),
        Some(&expected_comments_notebook_ref)
    );
    assert_eq!(
        notebook_sync::presence::actor_label(&result.handle).as_deref(),
        Some(actor_label)
    );

    let (frame_tx, mut frame_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    let relay = connect::connect_relay_with_operator(
        socket_path.clone(),
        result.info.notebook_id.clone(),
        frame_tx,
        Some("desktop:observer".to_string()),
    )
    .await
    .expect("relay should connect");
    assert!(relay
        .capabilities
        .actor_label
        .as_deref()
        .is_some_and(|label| label.ends_with("/desktop:observer")));
    assert_eq!(
        relay.capabilities.connection_scope.as_deref(),
        Some("owner")
    );
    assert_eq!(
        relay.capabilities.comments_doc_id.as_deref(),
        Some(expected_comments_doc_id.as_str())
    );
    assert_eq!(
        relay.capabilities.comments_notebook_ref.as_ref(),
        Some(&expected_comments_notebook_ref)
    );

    let forged = notebook_doc::presence::encode_custom_update_labeled(
        "client-peer",
        Some("Forged Presence"),
        Some("user:anaconda:evil/agent:claude:s1"),
        &[],
    )
    .expect("presence should encode");
    result
        .handle
        .send_presence(forged)
        .await
        .expect("presence should send");

    let relayed_actor = wait_for_presence_update_actor_label(
        &mut frame_rx,
        "Forged Presence",
        Duration::from_secs(5),
    )
    .await
    .expect("observer should receive rewritten presence");
    assert!(relayed_actor.starts_with("local:"), "{relayed_actor}");
    assert!(
        relayed_actor.ends_with("/agent:claude:s1"),
        "{relayed_actor}"
    );
    assert!(
        !relayed_actor.starts_with("user:anaconda:"),
        "{relayed_actor}"
    );

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_local_identity_rejects_foreign_automerge_actor() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_for_inspect = daemon.clone();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let owner = connect::connect_create(
        socket_path.clone(),
        connect::CreateNotebookSpec {
            ephemeral: true,
            ..create_spec("desktop:owner")
        },
    )
    .await
    .expect("owner should connect");
    assert_session_ready(&owner.handle, "owner client").await;

    let forged = connect::connect(
        socket_path.clone(),
        owner.info.notebook_id.clone(),
        "desktop:forge",
    )
    .await
    .expect("forged client should connect before actor switch")
    .handle;
    assert_session_ready(&forged, "forged client").await;

    forged
        .set_actor("user:anaconda:evil/desktop:forge")
        .expect("test client can switch actor locally");
    forged
        .add_cell_after("forged-cell", "code", None)
        .expect("local forged mutation should apply before sync rejection");

    let confirm = tokio::time::timeout(Duration::from_secs(5), forged.confirm_sync()).await;
    match confirm {
        Ok(Err(_)) => {}
        Ok(Ok(())) => panic!("forged actor sync unexpectedly confirmed"),
        Err(_) => panic!("forged actor sync did not fail before timeout"),
    }

    let room_uuid = uuid::Uuid::parse_str(&owner.info.notebook_id)
        .expect("created test notebook id should be a UUID");
    let room = daemon_for_inspect
        .test_get_room(room_uuid)
        .await
        .expect("room should still exist after rejecting forged actor");
    let cell = room.doc.read().await.get_cell("forged-cell");
    assert!(
        cell.is_none(),
        "daemon room must not apply a cell authored by a foreign principal"
    );

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

fn passive_conda_prefix(root: &Path) -> PathBuf {
    let prefix = root.join("Conda Envs").join("rankings");
    std::fs::create_dir_all(prefix.join("conda-meta")).unwrap();
    std::fs::write(
        prefix.join("conda-meta/python-3.12.7-0.json"),
        r#"{"name":"python","version":"3.12.7"}"#,
    )
    .unwrap();
    let (python, site_packages) = if cfg!(windows) {
        (prefix.join("python.exe"), prefix.join("Lib/site-packages"))
    } else {
        (
            prefix.join("bin/python"),
            prefix.join("lib/python3.12/site-packages"),
        )
    };
    std::fs::create_dir_all(python.parent().unwrap()).unwrap();
    // A deliberately non-executable file proves selection never runs Python.
    std::fs::write(&python, "not an executable").unwrap();
    std::fs::create_dir_all(site_packages.join("ipykernel")).unwrap();
    std::fs::write(site_packages.join("ipykernel/__init__.py"), "").unwrap();
    std::fs::canonicalize(prefix).unwrap()
}

fn write_untrusted_selection_notebook(path: &Path) {
    let notebook = serde_json::json!({
        "nbformat": 4, "nbformat_minor": 5,
        "metadata": {
            "kernelspec": {"name": "python3", "language": "python", "display_name": "Python 3"},
            "runt": {"schema_version": "1", "uv": {"dependencies": ["selection-unapproved-package"]}}
        },
        "cells": []
    });
    std::fs::write(path, serde_json::to_vec(&notebook).unwrap()).unwrap();
}

#[tokio::test]
async fn imported_missing_kernelspec_reports_error_without_managed_fallback() {
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("missing.ipynb");
    let name = format!("missing-{}", uuid::Uuid::new_v4());
    let notebook = serde_json::json!({"nbformat":4,"nbformat_minor":5,"cells":[],"metadata":{"kernelspec":{"name":name,"language":"python","display_name":"Missing"},"runt":{"schema_version":"1","uv":{"dependencies":[]}}}});
    std::fs::write(&path, notebook.to_string()).unwrap();
    let config = test_config(&temp);
    let socket = config.socket_path.clone();
    let daemon = Daemon::new_for_test(config).unwrap();
    let task = tokio::spawn(async move { daemon.run().await.unwrap() });
    assert!(wait_for_daemon(&PoolClient::new(socket.clone())).await);
    let peer = connect::connect_open(socket.clone(), path, "missing-kernelspec")
        .await
        .unwrap();
    assert_session_ready(&peer.handle, "missing-kernelspec").await;
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Ok(state) = peer.handle.get_runtime_state() {
                if state.kernel.lifecycle == runtime_doc::RuntimeLifecycle::Error {
                    assert!(
                        state
                            .kernel
                            .error_details
                            .as_deref()
                            .is_some_and(|e| e.contains(&name) && e.contains("not found")),
                        "{:?}",
                        state.kernel
                    );
                    break;
                }
            }
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("open publishes missing name without launching managed Python");
    let response = peer
        .handle
        .send_request(NotebookRequest::GetEnvironmentSelection {})
        .await
        .unwrap();
    let NotebookResponse::EnvironmentSelection { selection } = response else {
        panic!("{response:?}")
    };
    assert_eq!(selection.selected_kernelspec.as_ref().unwrap().name, name);
    assert!(selection.applied_kernelspec.is_none());
    let heads = peer.handle.confirm_notebook_sync().await.unwrap();
    let response = peer
        .handle
        .send_request_after_heads(
            NotebookRequest::ApplyEnvironmentSelection {
                expected_revision: selection.revision,
                observed_heads: heads.clone(),
            },
            heads,
        )
        .await
        .unwrap();
    assert!(matches!(
        response,
        NotebookResponse::EnvironmentSelectionRejected { .. }
    ));
    let response = peer
        .handle
        .send_request(NotebookRequest::GetEnvironmentSelection {})
        .await
        .unwrap();
    let NotebookResponse::EnvironmentSelection { selection } = response else {
        panic!("{response:?}")
    };
    assert_eq!(selection.selected_kernelspec.as_ref().unwrap().name, name);
    assert!(selection.applied_kernelspec.is_none());
    let response = peer
        .handle
        .send_request(NotebookRequest::SetEnvironmentSelection {
            target: notebook_protocol::protocol::LocalEnvironmentTarget::Automatic,
            expected_revision: selection.revision,
        })
        .await
        .unwrap();
    assert!(
        matches!(response, NotebookResponse::EnvironmentSelection { selection } if selection.selected_kernelspec.is_none())
    );
    drop(peer);
    stop_claiming_daemon(&socket, task).await;
}

#[tokio::test]
#[cfg(unix)]
async fn kernelspec_guard_is_not_a_waitable_child_of_kernel() {
    use std::process::Stdio;
    use tokio::io::AsyncReadExt;
    let mut kernel = tokio::process::Command::new(env!("CARGO_BIN_EXE_runtimed"))
        .args([
            "__kernelspec_exec",
            "/bin/sh",
            "-c",
            "sleep .01 & wait; echo done",
        ])
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let ownership = kernel.stdin.take().unwrap();
    // A bare wait must finish naturally, not because closing the lease killed the group.
    assert!(tokio::time::timeout(Duration::from_secs(5), kernel.wait())
        .await
        .expect("wrapper blocked on its guard")
        .unwrap()
        .success());
    let mut output = String::new();
    kernel
        .stdout
        .take()
        .unwrap()
        .read_to_string(&mut output)
        .await
        .unwrap();
    assert_eq!(output, "done\n");
    drop(ownership);
}

#[tokio::test]
#[ignore = "requires a disposable lumen ipykernel on JUPYTER_PATH and KERNELSPEC_SMOKE_PYTHON"]
#[cfg(unix)]
async fn stalled_kernelspec_last_peer_teardown_exits_agent_and_child() {
    stalled_kernelspec_teardown(false).await;
}

#[tokio::test]
#[ignore = "requires disposable KERNELSPEC_SMOKE_PYTHON and JUPYTER_PATH"]
#[cfg(unix)]
async fn stalled_kernelspec_forced_agent_reap_closes_external_group() {
    stalled_kernelspec_teardown(true).await;
}

#[cfg(unix)]
async fn stalled_kernelspec_teardown(force: bool) {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
    let python = std::env::var("KERNELSPEC_SMOKE_PYTHON").unwrap();
    let prefix = std::path::Path::new(&python)
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    assert_eq!(prefix.file_name().unwrap(), "kernelspec-smoke");
    let spec = tempfile::Builder::new()
        .prefix("stall-")
        .tempdir_in(prefix.join("share/jupyter/kernels"))
        .unwrap();
    let name = spec
        .path()
        .file_name()
        .unwrap()
        .to_str()
        .unwrap()
        .to_ascii_lowercase();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let definition = |argv: serde_json::Value| {
        std::fs::write(spec.path().join("kernel.json"),serde_json::json!({"argv":argv,"display_name":"Cancellation fixture","language":"python"}).to_string()).unwrap()
    };
    // This child reports readiness but never opens a Jupyter socket. EOF is a
    // process-bound observation independent of any daemon lifecycle projection.
    definition(serde_json::json!([python,"-c","import json,os,socket,sys,time; s=socket.create_connection(('127.0.0.1',int(sys.argv[1]))); s.sendall((json.dumps([os.getppid(),sys.argv[2]])+'\\n').encode()); time.sleep(90)",listener.local_addr().unwrap().port().to_string(),"{connection_file}"]));
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("stall.ipynb");
    std::fs::write(&path,serde_json::json!({"nbformat":4,"nbformat_minor":5,"cells":[],"metadata":{"kernelspec":{"name":name,"display_name":"Cancellation fixture","language":"python"}}}).to_string()).unwrap();
    let mut config = test_config(&temp);
    config.room_eviction_delay_ms = Some(0);
    let socket = config.socket_path.clone();
    let daemon = Daemon::new_for_test(config).unwrap();
    let inspect = daemon.clone();
    let task = tokio::spawn(async move { daemon.run().await.unwrap() });
    assert!(wait_for_daemon(&PoolClient::new(socket.clone())).await);
    let peer = connect::connect_open(socket.clone(), path.clone(), "stall-owner")
        .await
        .unwrap();
    assert_session_ready(&peer.handle, "stall-owner").await;
    let refused = wait_for_runtime_state(&peer.handle, |state| {
        state.kernel.lifecycle == runtime_doc::RuntimeLifecycle::Error
    })
    .await;
    assert!(refused
        .kernel
        .error_details
        .as_deref()
        .is_some_and(|details| details.contains("Start it from the Environment menu")));
    let id = uuid::Uuid::parse_str(&peer.info.notebook_id).unwrap();
    // The fixture uses `python -c`, so start it explicitly. Poll the RPC
    // only until the child connects; its Jupyter handshake never completes.
    let (stream, _) = {
        let launch = peer.handle.send_request(NotebookRequest::LaunchKernel {
            kernel_type: "auto".into(),
            env_source: notebook_protocol::connection::LaunchSpec::Auto,
            notebook_path: None,
        });
        tokio::pin!(launch);
        tokio::select! {
            response = &mut launch => panic!("stalled launch completed early: {response:?}"),
            accepted = tokio::time::timeout(Duration::from_secs(12), listener.accept()) => {
                accepted.expect("installed child spawned").unwrap()
            }
        }
    };
    let mut stream = BufReader::new(stream);
    let mut ready = String::new();
    stream.read_line(&mut ready).await.unwrap();
    let (pid, connection_file): (i32, std::path::PathBuf) = serde_json::from_str(&ready).unwrap();
    let agent = nix::unistd::Pid::from_raw(pid);
    assert!(
        connection_file.is_file(),
        "pending launch needs its connection file"
    );
    if force {
        // Same signal and target as the Unix manifest reaper. Stop only this
        // fixture's live agent group; never sweep other manifests on the machine.
        assert_eq!(nix::unistd::getpgid(Some(agent)).unwrap(), agent);
        nix::sys::signal::killpg(agent, nix::sys::signal::Signal::SIGKILL).unwrap();
    }
    drop(peer);
    tokio::time::timeout(Duration::from_secs(15), async {
        assert_eq!(stream.read(&mut [0]).await.unwrap(), 0);
        loop {
            let room = inspect.test_get_room(id).await.unwrap();
            if nix::sys::signal::kill(agent, None) == Err(nix::errno::Errno::ESRCH)
                && room
                    .connections
                    .last_kernel_torn_down_at
                    .load(std::sync::atomic::Ordering::Acquire)
                    != 0
            {
                break;
            }
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("cancelled handshake must release child socket and reap actual runtime agent");
    if !force {
        assert!(
            !connection_file.try_exists().unwrap(),
            "graceful cancellation leaked {}",
            connection_file.display()
        );
    }
    definition(serde_json::json!([
        python,
        "-m",
        "ipykernel_launcher",
        "-f",
        "{connection_file}"
    ]));
    let reopened = connect::connect_open(socket.clone(), path, "after-cancel")
        .await
        .unwrap();
    assert_session_ready(&reopened.handle, "after-cancel").await;
    let launch = reopened
        .handle
        .send_request(NotebookRequest::LaunchKernel {
            kernel_type: "auto".into(),
            env_source: notebook_protocol::connection::LaunchSpec::Auto,
            notebook_path: None,
        })
        .await
        .unwrap();
    assert!(
        matches!(&launch,NotebookResponse::KernelAlreadyRunning{launched_config,..}|NotebookResponse::KernelLaunched{launched_config,..} if launched_config.installed_kernelspec.as_ref().is_some_and(|s|s.name==name)),
        "{launch:?}"
    );
    reopened
        .handle
        .send_request(NotebookRequest::ShutdownKernel {})
        .await
        .unwrap();
    drop(reopened);
    stop_claiming_daemon(&socket, task).await;
}

#[tokio::test]
#[ignore = "requires a disposable lumen ipykernel on JUPYTER_PATH and KERNELSPEC_SMOKE_PYTHON"]
#[cfg(unix)]
async fn installed_wrapper_shutdown_closes_descendants_socket() {
    use tokio::io::AsyncReadExt;
    let python = std::env::var("KERNELSPEC_SMOKE_PYTHON").unwrap();
    let prefix = std::path::Path::new(&python)
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    assert_eq!(prefix.file_name().unwrap(), "kernelspec-smoke");
    let spec = tempfile::Builder::new()
        .prefix("wrapper-")
        .tempdir_in(prefix.join("share/jupyter/kernels"))
        .unwrap();
    let name = spec
        .path()
        .file_name()
        .unwrap()
        .to_str()
        .unwrap()
        .to_ascii_lowercase();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let wrapper = r#""$1" -c 'import socket,sys,time; guard=socket.socket(); guard.bind(("127.0.0.1",int(sys.argv[2]))); guard.listen(); s=socket.create_connection(("127.0.0.1",int(sys.argv[1]))); s.sendall(b"r"); time.sleep(60)' "$2" "$4" &
"$1" -m ipykernel_launcher -f "$3"
wait"#;
    let reservation = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let guard_addr = reservation.local_addr().unwrap();
    drop(reservation);
    std::fs::write(spec.path().join("kernel.json"),serde_json::json!({"argv":["/bin/sh","-c",wrapper,"wrapper",python,listener.local_addr().unwrap().port().to_string(),"{connection_file}",guard_addr.port().to_string()],"display_name":"Wrapper","language":"python"}).to_string()).unwrap();
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("wrapped.ipynb");
    std::fs::write(&path,serde_json::json!({"nbformat":4,"nbformat_minor":5,"cells":[],"metadata":{"kernelspec":{"name":name,"language":"python","display_name":"Wrapper"}}}).to_string()).unwrap();
    let config = test_config(&temp);
    let socket = config.socket_path.clone();
    let daemon = Daemon::new_for_test(config).unwrap();
    let task = tokio::spawn(async move { daemon.run().await.unwrap() });
    assert!(wait_for_daemon(&PoolClient::new(socket.clone())).await);
    let peer = connect::connect_open(socket.clone(), path, "wrapper")
        .await
        .unwrap();
    assert_session_ready(&peer.handle, "wrapper").await;
    let refused = tokio::select! {
        connection = listener.accept() => panic!("Python shell wrapper started automatically: {connection:?}"),
        state = wait_for_runtime_state(&peer.handle, |state| {
            state.kernel.lifecycle == runtime_doc::RuntimeLifecycle::Error
        }) => state,
    };
    assert_eq!(
        refused.kernel.lifecycle,
        runtime_doc::RuntimeLifecycle::Error
    );
    assert_eq!(
        refused.kernel.error_reason.as_deref(),
        Some(runtime_doc::KernelErrorReason::EnvironmentPrepareFailed.as_str()),
    );
    assert!(refused
        .kernel
        .error_details
        .as_deref()
        .is_some_and(|details| details.contains("Start it from the Environment menu")));
    let launch = peer
        .handle
        .send_request(NotebookRequest::LaunchKernel {
            kernel_type: "auto".into(),
            env_source: notebook_protocol::connection::LaunchSpec::Auto,
            notebook_path: None,
        })
        .await
        .unwrap();
    assert!(
        matches!(&launch,NotebookResponse::KernelLaunched{launched_config,..} if launched_config.installed_kernelspec.as_ref().is_some_and(|s|s.name==name)),
        "{launch:?}"
    );
    let (mut descendant, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(descendant.read_u8().await.unwrap(), b'r');
    let heads = peer.handle.confirm_notebook_sync().await.unwrap();
    let NotebookResponse::EnvironmentSelection { selection } = peer
        .handle
        .send_request(NotebookRequest::GetEnvironmentSelection {})
        .await
        .unwrap()
    else {
        panic!("missing selection")
    };
    let restart = peer
        .handle
        .send_request_after_heads(
            NotebookRequest::ApplyEnvironmentSelection {
                expected_revision: selection.revision,
                observed_heads: heads.clone(),
            },
            heads,
        )
        .await
        .unwrap();
    assert!(
        matches!(&restart,NotebookResponse::EnvironmentSelection{selection} if selection.applied_kernelspec.as_ref().is_some_and(|s|s.name==name)),
        "{restart:?}"
    );
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(3), descendant.read(&mut [0]))
            .await
            .expect("old descendant survived immediate restart")
            .unwrap(),
        0
    );
    let (mut descendant, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(descendant.read_u8().await.unwrap(), b'r');
    let shutdown = peer
        .handle
        .send_request(NotebookRequest::ShutdownKernel {})
        .await
        .unwrap();
    assert!(
        matches!(shutdown, NotebookResponse::KernelShuttingDown {}),
        "{shutdown:?}"
    );
    let _rebound = tokio::net::TcpListener::bind(guard_addr)
        .await
        .expect("descendant's fixed port must be free at shutdown acknowledgment");
    let n = tokio::time::timeout(Duration::from_secs(5), descendant.read(&mut [0]))
        .await
        .expect("non-kernel descendant survived daemon shutdown")
        .unwrap();
    assert_eq!(n, 0);
    drop(peer);
    stop_claiming_daemon(&socket, task).await;
}

#[tokio::test]
#[ignore = "requires a disposable lumen ipykernel on JUPYTER_PATH and KERNELSPEC_SMOKE_PYTHON"]
async fn installed_kernelspec_native_smoke() {
    use notebook_protocol::protocol::LocalEnvironmentTarget;
    let expected = std::env::var("KERNELSPEC_SMOKE_PYTHON").expect("disposable interpreter");
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("named.ipynb");
    let shadow_marker = temp.path().join("launcher-shadow-ran");
    std::fs::write(
        temp.path().join("ipykernel_launcher.py"),
        "from pathlib import Path\nPath('launcher-shadow-ran').touch()\n",
    )
    .unwrap();
    std::fs::write(temp.path().join("sibling_helper.py"), "VALUE = 42\n").unwrap();
    let code=format!("import sys, pathlib, sibling_helper\nassert sys.executable == {expected:?}, sys.executable\nassert sibling_helper.VALUE == 42\nlive_token = object()\npathlib.Path('executed').write_text(str(id(live_token)))");
    let busy = r#"import subprocess, time
child = subprocess.Popen([sys.executable, '-c', '''import signal, time, pathlib
def interrupted(*_):
    pathlib.Path("child-interrupted").touch()
    raise SystemExit(0)
signal.signal(signal.SIGINT, interrupted)
pathlib.Path("busy").touch()
time.sleep(15)'''])
try:
    time.sleep(15)
except KeyboardInterrupt:
    pathlib.Path('kernel-interrupted').touch()
finally:
    child.wait(timeout=3)
"#;
    write_test_ipynb(&path, &[("check", "code", &code, vec![]),("busy","code",busy,vec![]),("verify","code","assert str(id(live_token)) == pathlib.Path('executed').read_text()\npathlib.Path('preserved').touch()",vec![])]);
    let mut notebook: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    notebook["metadata"]["kernelspec"]["name"] = "lumen".into();
    notebook["metadata"]["kernelspec"]
        .as_object_mut()
        .unwrap()
        .remove("language");
    let kernelspec_extra = serde_json::json!({"debugger": true});
    let language_info =
        serde_json::json!({"name": "python", "version": "3.12.4", "mimetype": "text/x-python"});
    notebook["metadata"]["kernelspec"]["metadata"] = kernelspec_extra.clone();
    notebook["metadata"]["language_info"] = language_info.clone();
    std::fs::write(&path, notebook.to_string()).unwrap();
    let config = test_config(&temp);
    let socket = config.socket_path.clone();
    let daemon = Daemon::new_for_test(config).unwrap();
    let task = tokio::spawn(async move { daemon.run().await.unwrap() });
    assert!(wait_for_daemon(&PoolClient::new(socket.clone())).await);
    let peer = connect::connect_open(socket.clone(), path.clone(), "named-smoke")
        .await
        .unwrap();
    assert_session_ready(&peer.handle, "named-smoke").await;
    let resp = peer
        .handle
        .send_request(NotebookRequest::LaunchKernel {
            kernel_type: "auto".into(),
            env_source: notebook_protocol::connection::LaunchSpec::Auto,
            notebook_path: None,
        })
        .await
        .unwrap();
    assert!(
        !shadow_marker.exists(),
        "launched the cwd module, not ipykernel"
    );
    assert!(
        matches!(&resp,NotebookResponse::KernelLaunched{launched_config,..}|NotebookResponse::KernelAlreadyRunning{launched_config,..} if launched_config.installed_kernelspec.as_ref().is_some_and(|s|s.name=="lumen")),
        "{resp:?}"
    );
    let response = peer
        .handle
        .send_request(NotebookRequest::GetEnvironmentSelection {})
        .await
        .unwrap();
    let NotebookResponse::EnvironmentSelection { selection } = response else {
        panic!("{response:?}")
    };
    let response = peer
        .handle
        .send_request(NotebookRequest::SetEnvironmentSelection {
            target: LocalEnvironmentTarget::Kernelspec {
                name: "lumen".into(),
            },
            expected_revision: selection.revision,
        })
        .await
        .unwrap();
    let NotebookResponse::EnvironmentSelection { selection } = response else {
        panic!("{response:?}")
    };
    let heads = peer.handle.confirm_notebook_sync().await.unwrap();
    let resp = peer
        .handle
        .send_request_after_heads(
            NotebookRequest::ApplyEnvironmentSelection {
                expected_revision: selection.revision,
                observed_heads: heads.clone(),
            },
            heads,
        )
        .await
        .unwrap();
    assert!(
        matches!(&resp,NotebookResponse::EnvironmentSelection{selection} if selection.applied_kernelspec.is_some()),
        "{resp:?}"
    );
    let resp = peer
        .handle
        .send_request(NotebookRequest::SyncEnvironment { guard: None })
        .await
        .unwrap();
    assert!(
        matches!(&resp,NotebookResponse::SyncEnvironmentFailed{needs_restart:false,error} if error.contains("externally")),
        "{resp:?}"
    );
    let resp = peer
        .handle
        .send_request(NotebookRequest::ExecuteCell {
            cell_id: "check".into(),
            execution_id: None,
        })
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(20), async {
        while !temp.path().join("executed").is_file() {
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("No cell side effect in notebook cwd; response {resp:?}"));
    #[cfg(unix)]
    {
        peer.handle
            .send_request(NotebookRequest::ExecuteCell {
                cell_id: "busy".into(),
                execution_id: None,
            })
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(8), async {
            while !temp.path().join("busy").exists() {
                sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("descendant installed its interrupt handler");
        let response = peer
            .handle
            .send_request(NotebookRequest::InterruptExecution {})
            .await
            .unwrap();
        assert!(
            matches!(response, NotebookResponse::InterruptSent {}),
            "{response:?}"
        );
        tokio::time::timeout(Duration::from_secs(8), async {
            while !(temp.path().join("kernel-interrupted").exists()
                && temp.path().join("child-interrupted").exists())
            {
                sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("both kernel and descendant received SIGINT");
    }
    // Only create/remove a spec in this explicitly disposable fixture prefix.
    let prefix = std::path::Path::new(&expected)
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    assert_eq!(prefix.file_name().unwrap(), "kernelspec-smoke");
    let transient = tempfile::Builder::new()
        .prefix("vanishing-")
        .tempdir_in(prefix.join("share/jupyter/kernels"))
        .unwrap();
    std::fs::write(transient.path().join("kernel.json"),serde_json::json!({"argv":[expected,"-m","ipykernel_launcher","-f","{connection_file}"],"display_name":"Transient","language":"python"}).to_string()).unwrap();
    let NotebookResponse::EnvironmentSelection { selection } = peer
        .handle
        .send_request(NotebookRequest::GetEnvironmentSelection {})
        .await
        .unwrap()
    else {
        panic!("missing selection")
    };
    let NotebookResponse::EnvironmentSelection { selection } = peer
        .handle
        .send_request(NotebookRequest::SetEnvironmentSelection {
            target: LocalEnvironmentTarget::Kernelspec {
                name: transient
                    .path()
                    .file_name()
                    .unwrap()
                    .to_str()
                    .unwrap()
                    .into(),
            },
            expected_revision: selection.revision,
        })
        .await
        .unwrap()
    else {
        panic!("could not stage fixture")
    };
    transient.close().unwrap();
    let heads = peer.handle.confirm_notebook_sync().await.unwrap();
    let rejected = peer
        .handle
        .send_request_after_heads(
            NotebookRequest::ApplyEnvironmentSelection {
                expected_revision: selection.revision,
                observed_heads: heads.clone(),
            },
            heads,
        )
        .await
        .unwrap();
    assert!(
        matches!(&rejected,NotebookResponse::EnvironmentSelectionRejected{error} if error.contains("not found")),
        "{rejected:?}"
    );
    peer.handle
        .send_request(NotebookRequest::ExecuteCell {
            cell_id: "verify".into(),
            execution_id: None,
        })
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(20), async {
        while !temp.path().join("preserved").exists() {
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("kernel namespace and cwd survive failed apply");
    let saved = peer
        .handle
        .send_request(NotebookRequest::SaveNotebook {
            format_cells: false,
            path: None,
        })
        .await
        .unwrap();
    assert!(
        matches!(
            saved,
            NotebookResponse::NotebookSaved { .. }
                | NotebookResponse::NotebookAlreadyCurrent { .. }
        ),
        "{saved:?}"
    );
    let disk: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(disk["metadata"]["kernelspec"]["name"], "lumen");
    assert_eq!(disk["metadata"]["kernelspec"]["metadata"], kernelspec_extra);
    assert_eq!(disk["metadata"]["language_info"], language_info);
    assert_eq!(disk["metadata"]["runt"]["installed_kernelspec"], "lumen");
    assert!(!disk["metadata"].to_string().contains(&expected));
    peer.handle
        .send_request(NotebookRequest::ShutdownKernel {})
        .await
        .unwrap();
    drop(peer);
    let copy = temp.path().join("reopened.ipynb");
    std::fs::copy(path, &copy).unwrap();
    let reopened = connect::connect_open(socket.clone(), copy, "reopened-smoke")
        .await
        .unwrap();
    assert_session_ready(&reopened.handle, "reopened").await;
    let metadata = reopened.handle.get_notebook_metadata().unwrap();
    assert_eq!(
        metadata.kernelspec.unwrap().extras["metadata"],
        kernelspec_extra
    );
    assert_eq!(
        serde_json::to_value(metadata.language_info.unwrap()).unwrap(),
        language_info
    );
    let resp = reopened
        .handle
        .send_request(NotebookRequest::LaunchKernel {
            kernel_type: "auto".into(),
            env_source: notebook_protocol::connection::LaunchSpec::Auto,
            notebook_path: None,
        })
        .await
        .unwrap();
    assert!(
        matches!(&resp,NotebookResponse::KernelLaunched{launched_config,..}|NotebookResponse::KernelAlreadyRunning{launched_config,..} if launched_config.installed_kernelspec.as_ref().is_some_and(|s|s.name=="lumen")),
        "{resp:?}"
    );
    assert!(!shadow_marker.exists());
    reopened
        .handle
        .send_request(NotebookRequest::ShutdownKernel {})
        .await
        .unwrap();
    drop(reopened);
    stop_claiming_daemon(&socket, task).await;
}

#[tokio::test]
async fn test_local_environment_selection_owner_fanout_and_session_reset() {
    use notebook_protocol::protocol::LocalEnvironmentTarget;
    let temp = TempDir::new().unwrap();
    let prefix = passive_conda_prefix(temp.path());
    let notebook_path = temp.path().join("environment-selection.ipynb");
    write_untrusted_selection_notebook(&notebook_path);
    let original_file = std::fs::read(&notebook_path).unwrap();
    let config = test_config(&temp);
    let socket = config.socket_path.clone();
    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_for_inspect = daemon.clone();
    let daemon_handle = tokio::spawn(async move { daemon.run().await.unwrap() });
    let pool = PoolClient::new(socket.clone());
    assert!(wait_for_daemon(&pool).await);

    let owner = connect::connect_open(socket.clone(), notebook_path.clone(), "selection-owner")
        .await
        .unwrap();
    assert_session_ready(&owner.handle, "selection owner").await;
    let metadata = owner.handle.get_notebook_metadata();
    assert!(metadata.is_some_and(|snapshot| snapshot.runt.uv.is_some()));
    assert!(owner.info.capabilities.local_environment_selection);
    let notebook_id = owner.info.notebook_id.clone();
    let heads = owner.handle.confirm_notebook_sync().await.unwrap();
    let (frame_tx, mut frames) = mpsc::unbounded_channel();
    let attached_owner = connect::connect_relay_with_operator(
        socket.clone(),
        notebook_id.clone(),
        frame_tx,
        Some("selection-observer".into()),
    )
    .await
    .unwrap();
    assert_eq!(
        attached_owner.capabilities.connection_scope.as_deref(),
        Some("owner")
    );

    let response = owner
        .handle
        .send_request(NotebookRequest::SetEnvironmentSelection {
            target: LocalEnvironmentTarget::Conda {
                prefix: prefix.clone(),
            },
            expected_revision: 0,
        })
        .await
        .unwrap();
    let NotebookResponse::EnvironmentSelection { selection } = response else {
        panic!("unexpected {response:?}")
    };
    assert_eq!(selection.revision, 1);
    assert_eq!(selection.selected.as_ref().unwrap().prefix, prefix);
    assert!(selection.applied.is_none());
    assert!(!selection.applying);
    let notification = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let frame = frames.recv().await.unwrap();
            if frame.first() == Some(&frame_types::BROADCAST) {
                let value: serde_json::Value = serde_json::from_slice(&frame[1..]).unwrap();
                if value["event"] == "environment_selection_changed" {
                    break value;
                }
            }
        }
    })
    .await
    .expect("attached Owner receives selection projection");
    assert_eq!(notification["selection"]["revision"], 1);
    assert_eq!(
        notification["selection"]["selected"]["prefix"],
        prefix.to_string_lossy().as_ref()
    );
    let observer_state = attached_owner
        .handle
        .send_request(NotebookRequest::GetEnvironmentSelection {})
        .await
        .unwrap();
    assert!(
        matches!(observer_state, NotebookResponse::EnvironmentSelection { selection: ref observed } if observed == &selection)
    );
    let installed = owner
        .handle
        .send_request(NotebookRequest::ListInstalledCondaPackages { refresh: false })
        .await
        .unwrap();
    assert!(
        matches!(
            installed,
            NotebookResponse::EnvironmentSelectionRejected { ref error }
                if error.contains("Start a local Conda environment")
        ),
        "pending selection must not be inspected as installed: {installed:?}"
    );
    let attached_owner_response = attached_owner
        .handle
        .send_request(NotebookRequest::ListInstalledCondaPackages { refresh: false })
        .await
        .unwrap();
    assert!(
        matches!(
            attached_owner_response,
            NotebookResponse::EnvironmentSelectionRejected { ref error }
                if error.contains("Start a local Conda environment")
        ),
        "a second local Owner also cannot inspect packages without a running Conda kernel: {attached_owner_response:?}"
    );
    let stale = attached_owner
        .handle
        .send_request(NotebookRequest::SetEnvironmentSelection {
            target: LocalEnvironmentTarget::Automatic,
            expected_revision: 0,
        })
        .await
        .unwrap();
    assert!(matches!(
        stale,
        NotebookResponse::EnvironmentSelectionRejected { .. }
    ));
    let apply = owner
        .handle
        .send_request(NotebookRequest::ApplyEnvironmentSelection {
            expected_revision: 1,
            observed_heads: heads.clone(),
        })
        .await
        .unwrap();
    assert!(
        matches!(apply, NotebookResponse::GuardRejected { .. }),
        "untrusted apply must reject: {apply:?}"
    );
    assert_eq!(owner.handle.current_heads_hex().unwrap(), heads);
    assert_eq!(std::fs::read(&notebook_path).unwrap(), original_file);
    assert_eq!(
        std::fs::read(prefix.join(if cfg!(windows) {
            "python.exe"
        } else {
            "bin/python"
        }))
        .unwrap(),
        b"not an executable"
    );

    drop(attached_owner);
    drop(owner);
    // Wait for teardown itself rather than assuming the grace period plus
    // filesystem work completes within a fixed delay on every platform.
    let notebook_uuid = uuid::Uuid::parse_str(&notebook_id).unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let room = daemon_for_inspect
                .test_get_room(notebook_uuid)
                .await
                .expect("notebook room remains resident during kernel teardown");
            if room.connections.last_kernel_torn_down_at().is_some() {
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("kernel teardown resets the local environment selection");
    let rejoined = connect::connect(socket.clone(), notebook_id, "selection-rejoined")
        .await
        .unwrap();
    assert_session_ready(&rejoined.handle, "selection rejoined").await;
    let response = rejoined
        .handle
        .send_request(NotebookRequest::GetEnvironmentSelection {})
        .await
        .unwrap();
    let NotebookResponse::EnvironmentSelection { selection: reset } = response else {
        panic!("unexpected {response:?}")
    };
    assert!(reset.revision > selection.revision);
    assert!(reset.selected.is_none());
    assert!(reset.applied.is_none());
    // Ordinary teardown saves normalize JSON formatting; the full notebook
    // content, including all dependency declarations, must remain identical.
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&std::fs::read(&notebook_path).unwrap())
            .unwrap(),
        serde_json::from_slice::<serde_json::Value>(&original_file).unwrap()
    );
    drop(rejoined);
    stop_claiming_daemon(&socket, daemon_handle).await;
}

#[tokio::test]
async fn test_local_environment_selection_viewer_requests_are_denied_over_wire() {
    use notebook_protocol::protocol::LocalEnvironmentTarget;
    let temp = TempDir::new().unwrap();
    let path = temp.path().join("selection-read-only.ipynb");
    write_untrusted_selection_notebook(&path);
    let mut permissions = std::fs::metadata(&path).unwrap().permissions();
    let original_permissions = permissions.clone();
    permissions.set_readonly(true);
    std::fs::set_permissions(&path, permissions).unwrap();
    let config = test_config(&temp);
    let socket = config.socket_path.clone();
    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move { daemon.run().await.unwrap() });
    let pool = PoolClient::new(socket.clone());
    assert!(wait_for_daemon(&pool).await);
    let viewer = connect::connect_open(socket.clone(), path.clone(), "selection-viewer")
        .await
        .unwrap();
    assert_session_ready(&viewer.handle, "selection viewer").await;
    assert_eq!(
        viewer.info.capabilities.connection_scope.as_deref(),
        Some("viewer")
    );
    for request in [
        NotebookRequest::ListCondaEnvironments { refresh: false },
        NotebookRequest::ListInstalledKernelspecs {},
        NotebookRequest::GetEnvironmentSelection {},
        NotebookRequest::SetEnvironmentSelection {
            target: LocalEnvironmentTarget::Automatic,
            expected_revision: 0,
        },
        NotebookRequest::ApplyEnvironmentSelection {
            expected_revision: 0,
            observed_heads: vec![],
        },
    ] {
        let response = viewer.handle.send_request(request).await.unwrap();
        assert!(
            matches!(response, NotebookResponse::Error { ref error } if error.contains("not allowed for viewer")),
            "unexpected {response:?}"
        );
    }
    std::fs::set_permissions(path, original_permissions).unwrap();
    drop(viewer);
    stop_claiming_daemon(&socket, daemon_handle).await;
}

#[tokio::test]
async fn test_notebook_sync_via_unified_socket() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    // Wait for daemon to be ready
    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    // Create first notebook via connect_create — should get daemon starter cell
    let result1 = connect::connect_create(socket_path.clone(), create_spec("test"))
        .await
        .expect("client1 should connect");
    assert_eq!(
        result1.info.cell_count, 1,
        "CreateNotebook handshake should report the daemon starter cell"
    );
    let notebook_id_1 = result1.info.notebook_id.clone();
    let client1 = result1.handle;

    assert!(
        wait_for_session_ready(&client1, SESSION_READY_TIMEOUT).await,
        "client1 should reach session-ready state within 2s"
    );

    let starter = wait_for_daemon_starter_cell(&client1, SESSION_READY_TIMEOUT)
        .await
        .unwrap_or_else(|| {
            panic!(
                "client1 did not receive daemon starter cell within {:?}: {:?}",
                SESSION_READY_TIMEOUT,
                client1.get_cells()
            )
        });
    let starter_id = starter.id.clone();

    // Update the daemon starter from client1
    client1
        .update_source(&starter_id, "print('hello')")
        .unwrap();

    // Connect second client to the same notebook — should see the cell
    let client2 = connect::connect(socket_path.clone(), notebook_id_1, "test")
        .await
        .expect("client2 should connect")
        .handle;

    assert!(
        wait_for_session_ready(&client2, SESSION_READY_TIMEOUT).await,
        "client2 should reach session-ready state within 2s"
    );

    assert!(
        wait_for_cells_matching(&client2, SESSION_READY_TIMEOUT, |cells| {
            cells.len() == 1
                && cells[0].id == starter_id
                && cells[0].source == "print('hello')"
                && cells[0].cell_type == "code"
        })
        .await,
        "client2 should see the updated starter cell from client1 within {:?}: {:?}",
        SESSION_READY_TIMEOUT,
        client2.get_cells()
    );

    // Create a different notebook — should be independent
    let result3 = connect::connect_create(socket_path.clone(), create_spec("test"))
        .await
        .expect("client3 should connect");
    assert_eq!(
        result3.info.cell_count, 1,
        "second CreateNotebook handshake should report its own daemon starter cell"
    );
    let client3 = result3.handle;

    assert!(
        wait_for_session_ready(&client3, SESSION_READY_TIMEOUT).await,
        "client3 should reach session-ready state within 2s"
    );

    let cells = wait_for_daemon_starter_cell(&client3, SESSION_READY_TIMEOUT)
        .await
        .map(|cell| vec![cell])
        .unwrap_or_else(|| {
            panic!(
                "client3 did not receive daemon starter cell within {:?}: {:?}",
                SESSION_READY_TIMEOUT,
                client3.get_cells()
            )
        });
    assert_daemon_starter_cell(&cells);

    // Shutdown
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_strict_sync_receipt_cross_peer_and_restart_without_export() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();
    let daemon = Daemon::new_for_test(config.clone()).unwrap();
    let daemon_for_inspect = daemon.clone();
    let mut daemon_handle = tokio::spawn(async move { daemon.run().await.unwrap() });
    let pool = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool).await);

    let ephemeral = connect::connect_create(
        socket_path.clone(),
        connect::CreateNotebookSpec {
            ephemeral: true,
            ..create_spec("receipt-ephemeral")
        },
    )
    .await
    .unwrap();
    assert_session_ready(&ephemeral.handle, "ephemeral receipt").await;
    ephemeral
        .handle
        .add_cell_with_source("volatile", "markdown", None, "accepted in memory")
        .unwrap();
    assert!(!ephemeral
        .handle
        .confirm_notebook_sync()
        .await
        .unwrap()
        .is_empty());
    // A hosted replica must never issue a local-authority receipt, even when
    // there is no active bridge connection in the daemon's bridge registry.
    daemon_for_inspect
        .test_get_room(uuid::Uuid::parse_str(&ephemeral.info.notebook_id).unwrap())
        .await
        .unwrap()
        .mark_hosted();
    let error = ephemeral.handle.confirm_notebook_sync().await.unwrap_err();
    assert!(error
        .to_string()
        .contains("not supported for hosted bridge rooms"));
    drop(ephemeral);

    let owner = connect::connect_create(socket_path.clone(), create_spec("receipt-owner"))
        .await
        .unwrap();
    let notebook_id = owner.info.notebook_id.clone();
    let peer = connect::connect(socket_path.clone(), notebook_id.clone(), "receipt-peer")
        .await
        .unwrap();
    assert_session_ready(&owner.handle, "receipt owner").await;
    assert_session_ready(&peer.handle, "receipt peer").await;
    owner
        .handle
        .add_cell_with_source("receipt", "code", None, "accepted = True")
        .unwrap();
    let heads = owner.handle.confirm_notebook_sync().await.unwrap();
    let mut changed = peer.handle.subscribe();
    tokio::time::timeout(Duration::from_secs(3), async {
        while !peer.handle.contains_notebook_heads(&heads).unwrap() {
            changed.changed().await.unwrap();
        }
    })
    .await
    .expect("independent peer observes accepted heads");
    assert_eq!(
        peer.handle
            .get_cells()
            .iter()
            .find(|cell| cell.id == "receipt")
            .unwrap()
            .source,
        "accepted = True"
    );

    // Both a descendant and another actor's concurrent edit can advance the
    // authority beyond the frozen frontier without invalidating its receipt.
    peer.handle
        .add_cell_with_source("other-peer", "markdown", None, "also accepted")
        .unwrap();
    owner
        .handle
        .update_source("receipt", "accepted = 2")
        .unwrap();
    peer.handle.confirm_notebook_sync().await.unwrap();
    let latest = owner.handle.confirm_notebook_sync().await.unwrap();
    assert_ne!(heads, latest);
    let response = owner
        .handle
        .send_request_after_heads(NotebookRequest::AcknowledgeNotebookSync {}, heads.clone())
        .await
        .unwrap();
    assert!(
        matches!(response, NotebookResponse::NotebookSyncAcknowledged { heads: accepted } if accepted == heads)
    );

    drop(changed);
    drop(peer);
    drop(owner);
    stop_daemon_and_transport_for_replacement(&pool, &mut daemon_handle, &socket_path).await;

    // No SaveNotebook request or .ipynb file exists: restart must use recovery.
    let daemon = Daemon::new_for_test(replacement_config(config, &temp_dir, "receipt")).unwrap();
    let mut daemon_handle = tokio::spawn(async move { daemon.run().await.unwrap() });
    assert!(wait_for_daemon(&pool).await);
    let recovered = connect::connect(socket_path.clone(), notebook_id, "receipt-recovered")
        .await
        .unwrap();
    assert_session_ready(&recovered.handle, "recovered receipt").await;
    assert!(recovered.handle.contains_notebook_heads(&latest).unwrap());
    assert_eq!(
        recovered
            .handle
            .get_cells()
            .iter()
            .find(|cell| cell.id == "receipt")
            .unwrap()
            .source,
        "accepted = 2"
    );
    drop(recovered);
    stop_daemon_and_transport_for_replacement(&pool, &mut daemon_handle, &socket_path).await;
}

#[tokio::test]
async fn test_notebook_sync_cross_window_propagation() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    // First client creates a notebook; second client joins it
    let result = connect::connect_create(socket_path.clone(), create_spec("test"))
        .await
        .unwrap();
    let notebook_id = result.info.notebook_id.clone();
    let client1 = result.handle;
    let client2 = connect::connect(socket_path.clone(), notebook_id, "test")
        .await
        .unwrap()
        .handle;

    assert!(
        wait_for_session_ready(&client1, SESSION_READY_TIMEOUT).await,
        "client1 should reach session-ready state within 2s"
    );
    assert!(
        wait_for_session_ready(&client2, SESSION_READY_TIMEOUT).await,
        "client2 should reach session-ready state within 2s"
    );

    let mut watcher = client2.subscribe();

    // Client1 adds a cell
    client1.add_cell_after("c1", "code", None).unwrap();
    client1.update_source("c1", "x = 42").unwrap();
    client1.confirm_sync().await.unwrap();

    // Client2 should receive the changes
    let mut final_cells = client2.get_cells();
    for _ in 0..10 {
        if final_cells.iter().any(|c| c.id == "c1") {
            break;
        }
        match tokio::time::timeout(Duration::from_millis(200), watcher.changed()).await {
            Ok(Ok(())) => final_cells = client2.get_cells(),
            _ => break,
        }
    }

    // Verify client2 has the cell
    let cell = final_cells.iter().find(|c| c.id == "c1");
    assert!(cell.is_some(), "client2 should have cell c1");
    let cell = cell.unwrap();
    assert_eq!(cell.source, "x = 42");
    // Live execution_count is resolved from RuntimeStateDoc at save time and
    // by the frontend. NotebookDoc keeps only the persisted history fallback.

    // Shutdown
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_parallel_cell_mutations_same_session_no_disconnect() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let result = connect::connect_create(socket_path.clone(), create_spec("test"))
        .await
        .unwrap();
    let notebook_id = result.info.notebook_id.clone();
    let handle = result.handle;

    assert!(
        wait_for_session_ready(&handle, SESSION_READY_TIMEOUT).await,
        "client should reach session-ready state"
    );
    assert!(
        wait_for_cells_map(&handle, Duration::from_secs(5)).await,
        "client should receive daemon-created cells map"
    );

    let mut joins = Vec::new();
    for index in 0..10 {
        let handle = handle.clone();
        joins.push(tokio::spawn(async move {
            let cell_id = format!("parallel-{index}");
            handle.add_cell_with_source(&cell_id, "code", None, &format!("print({index})"))?;
            handle.confirm_sync().await
        }));
    }

    tokio::time::timeout(Duration::from_secs(20), async {
        for join in joins {
            join.await.unwrap().unwrap();
        }
    })
    .await
    .expect("parallel cell mutations should sync without hanging");

    assert_eq!(
        handle.status().connection,
        notebook_sync::ConnectionState::Connected,
        "original client should stay connected after parallel confirms"
    );

    let fresh = connect::connect(socket_path.clone(), notebook_id, "test")
        .await
        .unwrap()
        .handle;
    assert!(
        wait_for_session_ready(&fresh, SESSION_READY_TIMEOUT).await,
        "fresh client should reach session-ready state"
    );
    assert!(
        wait_for_cells_map(&fresh, Duration::from_secs(5)).await,
        "fresh client should receive cells map"
    );
    assert!(
        wait_for_cell_count(&fresh, 10, Duration::from_secs(5)).await,
        "fresh client should see every parallel-created cell"
    );

    let ids: std::collections::HashSet<_> =
        fresh.get_cells().into_iter().map(|cell| cell.id).collect();
    for index in 0..10 {
        assert!(ids.contains(&format!("parallel-{index}")));
    }

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_untrusted_launch_and_sync_environment_are_daemon_rejected() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let result = connect::connect_create(socket_path.clone(), create_spec("test"))
        .await
        .unwrap();
    let handle = result.handle;

    assert!(
        wait_for_session_ready(&handle, SESSION_READY_TIMEOUT).await,
        "client should reach session-ready state"
    );

    handle.add_uv_dependency("requests").unwrap();
    handle.confirm_sync().await.unwrap();

    let launch = handle
        .send_request(NotebookRequest::LaunchKernel {
            kernel_type: "python".to_string(),
            env_source: LaunchSpec::Auto,
            notebook_path: None,
        })
        .await
        .unwrap();
    assert!(
        matches!(launch, NotebookResponse::GuardRejected { .. }),
        "untrusted LaunchKernel should be rejected by the daemon, got {launch:?}"
    );
    assert_eq!(
        handle.get_runtime_state().unwrap().kernel.lifecycle,
        RuntimeLifecycle::NotStarted,
        "rejected LaunchKernel must not claim or mutate runtime lifecycle"
    );

    let sync = handle
        .send_request(NotebookRequest::SyncEnvironment { guard: None })
        .await
        .unwrap();
    assert!(
        matches!(sync, NotebookResponse::GuardRejected { .. }),
        "untrusted SyncEnvironment should be rejected before NoKernel, got {sync:?}"
    );

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// Poll the synced RuntimeStateDoc until `predicate` holds.
async fn wait_for_runtime_state(
    handle: &notebook_sync::DocHandle,
    predicate: impl Fn(&runtime_doc::RuntimeState) -> bool,
) -> runtime_doc::RuntimeState {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let state = handle.get_runtime_state().unwrap();
        if predicate(&state) || tokio::time::Instant::now() >= deadline {
            return state;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[tokio::test]
async fn test_create_notebook_reports_local_environment_binding_verdict() {
    use notebook_protocol::connection::{LocalEnvironmentBinding, LocalEnvironmentBindingStatus};

    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();
    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });
    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let create = |prefix: std::path::PathBuf, label: &'static str| {
        let socket_path = socket_path.clone();
        async move {
            connect::connect_create(
                socket_path,
                connect::CreateNotebookSpec {
                    ephemeral: true,
                    local_environment: Some(LocalEnvironmentBinding { prefix }),
                    ..create_spec(label)
                },
            )
            .await
            .unwrap()
        }
    };

    // Not a Conda prefix: creation still succeeds, and the reply says why the
    // room fell back to normal selection.
    let missing = temp_dir.path().join("missing-env");
    let rejected = create(missing.clone(), "rejected").await;
    assert!(rejected.info.error.is_none());
    assert!(matches!(
        rejected.info.capabilities.local_environment,
        Some(LocalEnvironmentBindingStatus::Rejected { ref prefix, ref error })
            if prefix == &missing && !error.is_empty()
    ));

    // No binding requested: the field stays absent, as with older daemons.
    let plain = connect::connect_create(
        socket_path.clone(),
        connect::CreateNotebookSpec {
            ephemeral: true,
            ..create_spec("plain")
        },
    )
    .await
    .unwrap();
    assert!(plain.info.capabilities.local_environment.is_none());

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(5), daemon_handle).await;
}

#[tokio::test]
async fn test_launch_kernel_environment_mode_controls_project_priority() {
    use notebook_protocol::connection::CreateNotebookEnvironmentMode;

    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let project_dir = temp_dir.path().join("project");
    std::fs::create_dir_all(&project_dir).unwrap();
    std::fs::write(
        project_dir.join("environment.yml"),
        "name: runtimed-env-mode-missing\nchannels:\n  - https://packages.example.invalid/conda\ndependencies:\n  - python=3.11\n",
    )
    .unwrap();
    let notebook_path = project_dir.join("notebook.ipynb");
    write_test_ipynb(&notebook_path, &[]);

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let launch_with_mode = |mode: CreateNotebookEnvironmentMode, label: &'static str| {
        let socket_path = socket_path.clone();
        let project_dir = project_dir.clone();
        let notebook_path = notebook_path.clone();
        async move {
            let result = connect::connect_create(
                socket_path,
                connect::CreateNotebookSpec {
                    working_dir: Some(project_dir),
                    environment_mode: Some(mode),
                    ..create_spec(label)
                },
            )
            .await
            .unwrap();
            let handle = result.handle;
            assert!(
                wait_for_session_ready(&handle, SESSION_READY_TIMEOUT).await,
                "{label} client should reach session-ready state"
            );

            let response = handle
                .send_request(NotebookRequest::LaunchKernel {
                    kernel_type: "python".to_string(),
                    env_source: LaunchSpec::Auto,
                    notebook_path: Some(notebook_path.display().to_string()),
                })
                .await
                .unwrap();
            (response, handle)
        }
    };

    // Auto keeps project-first priority, and the project folder is not
    // trusted, so the launch parks before conda sees the file.
    let (auto, auto_handle) = launch_with_mode(CreateNotebookEnvironmentMode::Auto, "auto").await;
    // The parked launch is a typed approval refusal, not a generic error, so
    // clients report trust as required without reading RuntimeStateDoc.
    assert!(
        matches!(auto, NotebookResponse::GuardRejected { ref reason } if reason.contains("project folder is not trusted")),
        "auto should stop at the untrusted project folder, got {auto:?}"
    );
    let parked = wait_for_runtime_state(&auto_handle, |s| {
        s.kernel.lifecycle == RuntimeLifecycle::AwaitingProjectTrust
    })
    .await;
    assert_eq!(
        parked.kernel.lifecycle,
        RuntimeLifecycle::AwaitingProjectTrust
    );
    assert!(parked.project_trust.needs_approval);
    assert_eq!(parked.project_trust.kind, "environment_yml");
    assert!(
        parked
            .project_trust
            .summary
            .indexes_and_channels
            .iter()
            .any(|c| c.contains("packages.example.invalid")),
        "dialog summary should flag the custom channel: {:?}",
        parked.project_trust.summary
    );
    assert!(
        parked.project_trust.summary.environment_to_build.is_some(),
        "dialog summary should say an environment will be built"
    );

    let (project, _project_handle) =
        launch_with_mode(CreateNotebookEnvironmentMode::Project, "project").await;
    assert!(
        matches!(project, NotebookResponse::GuardRejected { ref reason } if reason.contains("project folder is not trusted")),
        "project mode should stop at the untrusted project folder, got {project:?}"
    );

    // Notebook mode falls through to the prewarmed UV source. The pool
    // target is 0, so the daemon builds an env on demand; `warm-env` runs
    // this test binary and fails. The manual launch can either run that
    // build itself or join the auto-launch that is already running it, so
    // the build failure is checked in RuntimeStateDoc.
    let (notebook, notebook_handle) =
        launch_with_mode(CreateNotebookEnvironmentMode::Notebook, "notebook").await;
    assert!(
        matches!(
            notebook,
            NotebookResponse::Error { ref error }
                if !error.contains("not trusted")
                    && (error.contains("uv environment build failed")
                        || error.contains("Kernel launch timed out or failed"))
        ),
        "notebook mode should ignore project files and fall through to notebook/prewarmed selection, got {notebook:?}"
    );
    let failed = wait_for_runtime_state(&notebook_handle, |s| {
        s.kernel
            .error_details
            .as_deref()
            .is_some_and(|details| details.contains("uv environment build failed"))
    })
    .await;
    assert!(
        failed
            .kernel
            .error_details
            .as_deref()
            .is_some_and(|details| details.contains("uv environment build failed")),
        "the prewarmed fallback should report the on-demand build failure: {:?}",
        failed.kernel
    );

    // A directory that does not contain the project is refused.
    let elsewhere = temp_dir.path().join("elsewhere");
    std::fs::create_dir_all(&elsewhere).unwrap();
    let refused = auto_handle
        .send_request(NotebookRequest::ApproveProjectTrust {
            directory: elsewhere.display().to_string(),
        })
        .await
        .unwrap();
    assert!(
        matches!(refused, NotebookResponse::Error { .. }),
        "unrelated directory should be refused, got {refused:?}"
    );

    // Trusting the folder releases the parked lifecycle. The test stops
    // here: relaunching would try to build a real conda env.
    let approved = auto_handle
        .send_request(NotebookRequest::ApproveProjectTrust {
            directory: project_dir.display().to_string(),
        })
        .await
        .unwrap();
    assert!(
        matches!(approved, NotebookResponse::Ok {}),
        "trusting the project folder should succeed, got {approved:?}"
    );
    let released = wait_for_runtime_state(&auto_handle, |s| {
        s.project_trust.status == "trusted" && s.kernel.lifecycle == RuntimeLifecycle::NotStarted
    })
    .await;
    assert_eq!(released.project_trust.status, "trusted");
    assert!(!released.project_trust.needs_approval);
    assert_eq!(released.kernel.lifecycle, RuntimeLifecycle::NotStarted);

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_sync_environment_guard_rejects_stale_observed_dependencies() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let result = connect::connect_create(
        socket_path.clone(),
        connect::CreateNotebookSpec {
            package_manager: Some(notebook_protocol::connection::PackageManager::Uv),
            dependencies: vec!["pandas".to_string()],
            ..create_spec("test")
        },
    )
    .await
    .unwrap();
    let handle = result.handle;

    assert!(
        wait_for_session_ready(&handle, SESSION_READY_TIMEOUT).await,
        "client should reach session-ready state"
    );

    let observed_heads: Vec<String> = handle
        .with_doc(|doc| {
            doc.get_heads()
                .iter()
                .map(|head| head.to_string())
                .collect()
        })
        .unwrap();
    handle.add_uv_dependency("requests").unwrap();
    handle.confirm_sync().await.unwrap();

    let response = handle
        .send_request(NotebookRequest::SyncEnvironment {
            guard: Some(DependencyGuard { observed_heads }),
        })
        .await
        .unwrap();
    assert!(
        matches!(response, NotebookResponse::GuardRejected { .. }),
        "stale dependency guard should reject before sync-env logic, got {response:?}"
    );

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_approve_trust_guard_rejects_stale_observed_dependencies() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let result = connect::connect_create(
        socket_path.clone(),
        connect::CreateNotebookSpec {
            package_manager: Some(notebook_protocol::connection::PackageManager::Uv),
            dependencies: vec!["pandas".to_string()],
            ..create_spec("test")
        },
    )
    .await
    .unwrap();
    let handle = result.handle;

    assert!(
        wait_for_session_ready(&handle, SESSION_READY_TIMEOUT).await,
        "client should reach session-ready state"
    );

    let observed_heads: Vec<String> = handle
        .with_doc(|doc| {
            doc.get_heads()
                .iter()
                .map(|head| head.to_string())
                .collect()
        })
        .unwrap();
    handle.add_uv_dependency("requests").unwrap();
    handle.confirm_sync().await.unwrap();

    let response = handle
        .send_request(NotebookRequest::ApproveTrust {
            observed_heads: Some(observed_heads),
            include_pep723: true,
            reviewed_pep723_dependencies: None,
        })
        .await
        .unwrap();
    assert!(
        matches!(response, NotebookResponse::GuardRejected { .. }),
        "stale approve-trust guard should reject, got {response:?}"
    );

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_sync_environment_no_deps_reaches_existing_no_kernel_path() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let result = connect::connect_create(socket_path.clone(), create_spec("test"))
        .await
        .unwrap();
    let handle = result.handle;

    assert!(
        wait_for_session_ready(&handle, SESSION_READY_TIMEOUT).await,
        "client should reach session-ready state"
    );

    let response = handle
        .send_request(NotebookRequest::SyncEnvironment { guard: None })
        .await
        .unwrap();
    assert!(
        matches!(
            response,
            NotebookResponse::SyncEnvironmentFailed {
                ref error,
                needs_restart: false,
            } if error == "No kernel running"
        ),
        "trusted/no-deps SyncEnvironment should reach existing NoKernel path, got {response:?}"
    );

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_parallel_daemon_requests_same_session_no_disconnect() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let result = connect::connect_create(socket_path.clone(), create_spec("test"))
        .await
        .unwrap();
    let handle = result.handle;

    assert!(
        wait_for_session_ready(&handle, SESSION_READY_TIMEOUT).await,
        "client should reach session-ready state"
    );
    assert!(
        wait_for_cells_map(&handle, Duration::from_secs(5)).await,
        "client should receive daemon-created cells map"
    );

    let mut joins = Vec::new();
    for _ in 0..10 {
        let handle = handle.clone();
        joins.push(tokio::spawn(async move {
            handle.send_request(NotebookRequest::GetDocBytes {}).await
        }));
    }

    tokio::time::timeout(Duration::from_secs(20), async {
        for join in joins {
            let response = join.await.unwrap().unwrap();
            assert!(matches!(response, NotebookResponse::DocBytes { .. }));
        }
    })
    .await
    .expect("parallel daemon requests should complete without hanging");

    assert_eq!(
        handle.status().connection,
        notebook_sync::ConnectionState::Connected,
        "client should stay connected after parallel daemon requests"
    );

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_bokeh_session_requests_without_a_session_answer_without_a_kernel() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });
    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let handle = connect::connect_create(socket_path.clone(), create_spec("test"))
        .await
        .unwrap()
        .handle;
    assert_session_ready(&handle, "bokeh client").await;

    // A frozen or unknown session has no tail to catch up on.
    let response = handle
        .send_request(NotebookRequest::GetBokehSessionData {
            session_id: "session-missing".to_string(),
            source_ids: None,
        })
        .await
        .unwrap();
    let NotebookResponse::BokehSessionData { data } = response else {
        panic!("expected a Bokeh data tail, got {response:?}");
    };
    assert_eq!(data.session_id, "session-missing");
    assert!(data.events.is_empty() && data.fold_requested.is_empty());

    let response = handle
        .send_request(NotebookRequest::ApplyBokehSessionPatch {
            request: Box::new(notebook_protocol::protocol::BokehSessionPatchRequest {
                session_id: "session-missing".to_string(),
                transaction_id: "tx-1".to_string(),
                patch: serde_json::json!({"events": [{"kind": "MessageSent"}]}),
                buffers: Vec::new(),
                buffer_refs: Vec::new(),
            }),
        })
        .await
        .unwrap();
    assert!(
        matches!(
            &response,
            NotebookResponse::BokehSessionPatch {
                reply: notebook_protocol::protocol::BokehSessionPatchReply::Error { error, .. },
            } if error.contains("unknown Bokeh session")
        ),
        "{response:?}"
    );
    assert_eq!(handle.status().connection, ConnectionState::Connected);

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// Test that untitled notebook state survives room eviction via Automerge persistence.
///
/// Design: Untitled notebooks (UUID IDs) have no .ipynb on disk — their Automerge
/// doc is persisted so content survives daemon restarts and room evictions.
/// When all clients disconnect, the room is evicted from memory. On reconnect,
/// the daemon reloads the persisted Automerge doc and the cells reappear.
#[tokio::test]
async fn test_untitled_notebook_persists_through_eviction() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    // Phase 1: Two clients connect, add cells, then both disconnect
    let notebook_id;
    {
        let result = connect::connect_create(socket_path.clone(), create_spec("test"))
            .await
            .unwrap();
        notebook_id = result.info.notebook_id.clone();
        let client1 = result.handle;
        let _client2 = connect::connect(socket_path.clone(), notebook_id.clone(), "test")
            .await
            .unwrap()
            .handle;

        assert!(
            wait_for_session_ready(&client1, SESSION_READY_TIMEOUT).await,
            "client1 should reach session-ready state within 2s"
        );
        remove_daemon_starter_cell(&client1).await;

        client1.add_cell_after("c1", "code", None).unwrap();
        client1.update_source("c1", "persisted = True").unwrap();
        client1
            .add_cell_after("c2", "markdown", Some("c1"))
            .unwrap();
        client1.update_source("c2", "# Hello World").unwrap();
        client1.confirm_sync().await.unwrap();

        // Both clients drop here — the room should be evicted from memory
    }

    // Wait deterministically for the daemon to:
    //   1. Evict the room (scheduled `room_eviction_delay_ms` after the last
    //      peer disconnects — 50ms in this test config).
    //   2. Flush the Automerge doc to `notebook-docs/<hash>.automerge` (persist
    //      debouncer: 500ms debounce / 5s max-interval, plus a final flush on
    //      channel close when the evicted room is dropped).
    //
    // Polling for the persisted file alone isn't enough: the debouncer can
    // flush periodically while the room is still resident, and this test is
    // specifically exercising the evict-then-reload-from-disk path. Give
    // eviction a 500ms head start (10x the configured 50ms delay) before we
    // start trusting the file as a sign that reload-from-disk is the only
    // code path the reconnect can hit.
    sleep(Duration::from_millis(500)).await;

    let persist_path = temp_dir
        .path()
        .join("notebook-docs")
        .join(notebook_doc::notebook_doc_filename(&notebook_id));
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        if let Ok(meta) = tokio::fs::metadata(&persist_path).await {
            if meta.len() > 0 {
                break;
            }
        }
        if tokio::time::Instant::now() >= deadline {
            panic!(
                "persisted Automerge doc for untitled notebook did not appear within 10s at {:?}",
                persist_path
            );
        }
        sleep(Duration::from_millis(50)).await;
    }

    // Phase 2: Reconnect — untitled notebook state should be restored from
    // the persisted Automerge doc (there's no .ipynb to load from)
    let client3 = connect::connect(socket_path.clone(), notebook_id, "test")
        .await
        .expect("should reconnect after room eviction")
        .handle;

    assert!(
        wait_for_session_ready(&client3, SESSION_READY_TIMEOUT).await,
        "reconnected client should reach session-ready state within 2s"
    );
    assert!(
        wait_for_cell_count(&client3, 2, SESSION_READY_TIMEOUT).await,
        "reconnected client should receive persisted cells within {:?}",
        SESSION_READY_TIMEOUT
    );

    let cells = client3.get_cells();
    assert_eq!(
        cells.len(),
        2,
        "reconnected client should see persisted cells for untitled notebook, got: {:?}",
        cells
    );
    assert_eq!(cells[0].source, "persisted = True");
    assert_eq!(cells[1].source, "# Hello World");

    // Shutdown
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// Regression test for the eviction/debouncer race (PR follow-up).
///
/// The race: the daemon's eviction task used to remove a room from the
/// `notebook_rooms` HashMap, then run async teardown (kernel shutdown,
/// env cleanup, etc.), and only finally drop the room's `Arc` — which
/// in turn closed the `watch` channel feeding the persist debouncer,
/// triggering its shutdown flush. A fast reconnect in the window
/// between HashMap removal and Arc drop would hit `get_or_create_room`
/// with the room gone, instantiate a fresh one, and load the still-stale
/// `.automerge` from disk — silently dropping the user's edits.
///
/// The fix makes the eviction task send a flush request to the debouncer
/// and await its ack *before* touching the HashMap. This test drives a
/// rapid disconnect/reconnect cycle to cover the happy path end-to-end.
/// The existing `test_untitled_notebook_persists_through_eviction` covers
/// the slower-reconnect case with an explicit file-size wait.
#[tokio::test]
async fn test_eviction_flushes_before_reconnect() {
    let temp_dir = TempDir::new().unwrap();
    let mut config = test_config(&temp_dir);
    // Instant eviction — the fix must guarantee the flush runs before the
    // HashMap removal regardless of the eviction timer.
    config.room_eviction_delay_ms = Some(0);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    // Create an untitled notebook with a few cells, then drop the client to
    // trigger eviction. No autosave path exists for untitled notebooks, so
    // the `.automerge` debouncer is the only thing keeping content durable.
    let notebook_id;
    {
        let result = connect::connect_create(socket_path.clone(), create_spec("test"))
            .await
            .unwrap();
        notebook_id = result.info.notebook_id.clone();
        let client = result.handle;

        assert!(
            wait_for_session_ready(&client, SESSION_READY_TIMEOUT).await,
            "client should reach session-ready state within 2s"
        );
        remove_daemon_starter_cell(&client).await;

        client.add_cell_after("c1", "code", None).unwrap();
        client.update_source("c1", "race_test = 1").unwrap();
        client.add_cell_after("c2", "code", Some("c1")).unwrap();
        client.update_source("c2", "race_test = 2").unwrap();
        client.add_cell_after("c3", "markdown", Some("c2")).unwrap();
        client
            .update_source("c3", "# Race regression guard")
            .unwrap();
        client.confirm_sync().await.unwrap();
    }

    // Reconnect fast — no sleep. The fix's flush-and-ack ensures the room's
    // latest doc bytes are on disk before the HashMap drop, so regardless of
    // whether the reconnect hits the still-evicting room or spawns a fresh
    // one from disk, all three cells must be visible.
    let client2 = connect::connect(socket_path.clone(), notebook_id.clone(), "test")
        .await
        .expect("reconnect should succeed")
        .handle;

    let mut watcher = client2.subscribe();
    let mut cells = client2.get_cells();
    for _ in 0..30 {
        if cells.len() == 3 {
            break;
        }
        match tokio::time::timeout(Duration::from_millis(250), watcher.changed()).await {
            Ok(Ok(())) => cells = client2.get_cells(),
            _ => break,
        }
    }

    assert_eq!(
        cells.len(),
        3,
        "reconnected client must see all 3 cells, got {}: {:?}",
        cells.len(),
        cells
    );
    assert_eq!(cells[0].source, "race_test = 1");
    assert_eq!(cells[1].source, "race_test = 2");
    assert_eq!(cells[2].source, "# Race regression guard");

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// PR 1 contract: after the last peer disconnects and the kernel-teardown
/// task fires, the room must stay resident in `notebook_rooms` and the
/// `path_index` entry must stay intact. A reconnect by `notebook_id` (or
/// by path) finds the same room with the same doc — no reload from disk.
#[tokio::test]
async fn test_kernel_teardown_keeps_room_resident() {
    use std::sync::atomic::Ordering;

    let temp_dir = TempDir::new().unwrap();
    let mut config = test_config(&temp_dir);
    // Instant teardown so the test doesn't have to wait the production
    // grace. The reaper TTL is still measured in seconds, so this only
    // affects the kernel-teardown scheduling.
    config.room_eviction_delay_ms = Some(0);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_for_inspect = daemon.clone();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    // Create an untitled notebook, add cells, then drop the client to
    // trigger the kernel-teardown task.
    let notebook_id;
    {
        let result = connect::connect_create(socket_path.clone(), create_spec("test"))
            .await
            .unwrap();
        notebook_id = result.info.notebook_id.clone();
        let client = result.handle;

        assert!(
            wait_for_session_ready(&client, SESSION_READY_TIMEOUT).await,
            "client should reach session-ready state"
        );
        remove_daemon_starter_cell(&client).await;

        client.add_cell_after("c1", "code", None).unwrap();
        client.update_source("c1", "resident = True").unwrap();
        client.add_cell_after("c2", "markdown", Some("c1")).unwrap();
        client.update_source("c2", "# survives teardown").unwrap();
        client.confirm_sync().await.unwrap();
    }

    // Poll for the room to enter the inactive state: peers == 0 and the
    // kernel-teardown task has stamped `last_kernel_torn_down_at`.
    // Without a kernel running, this happens fast — but we still poll
    // because the teardown task is async.
    let uuid = uuid::Uuid::parse_str(&notebook_id).unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(room) = daemon_for_inspect.test_get_room(uuid).await {
            let no_peers = room.connections.active_peers.load(Ordering::Relaxed) == 0;
            let torn_down = room
                .connections
                .last_kernel_torn_down_at
                .load(Ordering::Relaxed)
                != 0;
            if no_peers && torn_down {
                break;
            }
        }
        if tokio::time::Instant::now() >= deadline {
            panic!("kernel teardown did not stamp last_kernel_torn_down_at within 5s");
        }
        sleep(Duration::from_millis(20)).await;
    }

    // Room must still be in the rooms map.
    assert_eq!(
        daemon_for_inspect.test_room_count().await,
        1,
        "room should remain resident after kernel teardown"
    );

    // ListRooms must report state == inactive (peers == 0, has_kernel == false).
    let rooms = pool_client.list_rooms().await.unwrap();
    assert_eq!(rooms.len(), 1, "list_rooms should still show the room");
    assert_eq!(rooms[0].notebook_id, notebook_id);
    assert_eq!(
        rooms[0].state,
        runtimed::protocol::RoomState::Inactive,
        "room should report inactive after kernel teardown"
    );
    assert_eq!(rooms[0].active_peers, 0);
    assert!(!rooms[0].has_kernel);

    // Reconnect by notebook_id and verify both cells survive without a
    // reload-from-disk fallback.
    let client = connect::connect(socket_path.clone(), notebook_id.clone(), "test")
        .await
        .expect("reconnect should succeed")
        .handle;

    assert!(
        wait_for_session_ready(&client, SESSION_READY_TIMEOUT).await,
        "reconnected client should reach session-ready"
    );
    assert!(
        wait_for_cell_count(&client, 2, SESSION_READY_TIMEOUT).await,
        "reconnected client should see the resident cells"
    );
    let cells = client.get_cells();
    assert_eq!(cells.len(), 2);
    assert_eq!(cells[0].source, "resident = True");
    assert_eq!(cells[1].source, "# survives teardown");

    // Once reconnected, the teardown timestamp must be cleared so the
    // ghost reaper cannot fire on a live room.
    {
        let room = daemon_for_inspect.test_get_room(uuid).await.unwrap();
        assert_eq!(
            room.connections
                .last_kernel_torn_down_at
                .load(Ordering::Relaxed),
            0,
            "reconnect must clear last_kernel_torn_down_at"
        );
        assert_eq!(room.connections.active_peers.load(Ordering::Relaxed), 1);
    }

    drop(client);
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// PR 1 contract: the ghost-room reaper removes a room only after it has
/// been kernel-less and peer-less for longer than the TTL. Drive a sweep
/// manually with a tiny TTL and a stamped timestamp to verify the room
/// (and its path-index entry, if any) come out of the maps.
#[tokio::test]
async fn test_ghost_reaper_removes_after_ttl() {
    use std::sync::atomic::Ordering;

    let temp_dir = TempDir::new().unwrap();
    let mut config = test_config(&temp_dir);
    config.room_eviction_delay_ms = Some(0);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_for_inspect = daemon.clone();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let notebook_id;
    {
        let result = connect::connect_create(socket_path.clone(), create_spec("test"))
            .await
            .unwrap();
        notebook_id = result.info.notebook_id.clone();
        let client = result.handle;
        assert!(wait_for_session_ready(&client, SESSION_READY_TIMEOUT).await);
        client.add_cell_after("c1", "code", None).unwrap();
        client.update_source("c1", "ghost = True").unwrap();
        client.confirm_sync().await.unwrap();
    }

    let uuid = uuid::Uuid::parse_str(&notebook_id).unwrap();

    // Wait for kernel teardown to stamp the timestamp.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(room) = daemon_for_inspect.test_get_room(uuid).await {
            if room
                .connections
                .last_kernel_torn_down_at
                .load(Ordering::Relaxed)
                != 0
                && room.connections.active_peers.load(Ordering::Relaxed) == 0
            {
                break;
            }
        }
        if tokio::time::Instant::now() >= deadline {
            panic!("kernel teardown did not stamp last_kernel_torn_down_at within 5s");
        }
        sleep(Duration::from_millis(20)).await;
    }

    // A fresh stamp should NOT trigger the reaper at production TTL.
    daemon_for_inspect.ghost_room_reaper_sweep(24 * 3600).await;
    assert_eq!(
        daemon_for_inspect.test_room_count().await,
        1,
        "reaper must not remove fresh ghosts"
    );

    // Backdate the timestamp by 25h and sweep again — room must go.
    {
        let room = daemon_for_inspect.test_get_room(uuid).await.unwrap();
        let backdated = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
            .saturating_sub(25 * 3600);
        room.connections
            .last_kernel_torn_down_at
            .store(backdated, Ordering::Relaxed);
    }

    daemon_for_inspect.ghost_room_reaper_sweep(24 * 3600).await;
    assert_eq!(
        daemon_for_inspect.test_room_count().await,
        0,
        "reaper must remove ghosts past the TTL"
    );

    // list_rooms should also show the room is gone now.
    let rooms = pool_client.list_rooms().await.unwrap();
    assert!(
        rooms.is_empty(),
        "list_rooms must drop the swept room: {rooms:?}"
    );

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// PR 1 contract: a reconnect that lands between the kernel-teardown
/// stamp and the next reaper sweep must keep the room alive. The
/// reconnect zeroes `last_kernel_torn_down_at`; a subsequent sweep with
/// a tiny TTL must skip the room because peers > 0 and the timestamp is
/// 0.
#[tokio::test]
async fn test_ghost_reaper_skips_reconnected_room() {
    use std::sync::atomic::Ordering;

    let temp_dir = TempDir::new().unwrap();
    let mut config = test_config(&temp_dir);
    config.room_eviction_delay_ms = Some(0);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_for_inspect = daemon.clone();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let notebook_id;
    {
        let result = connect::connect_create(socket_path.clone(), create_spec("test"))
            .await
            .unwrap();
        notebook_id = result.info.notebook_id.clone();
        let client = result.handle;
        assert!(wait_for_session_ready(&client, SESSION_READY_TIMEOUT).await);
        client.add_cell_after("c1", "code", None).unwrap();
        client.update_source("c1", "alive = True").unwrap();
        client.confirm_sync().await.unwrap();
    }

    let uuid = uuid::Uuid::parse_str(&notebook_id).unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(room) = daemon_for_inspect.test_get_room(uuid).await {
            if room
                .connections
                .last_kernel_torn_down_at
                .load(Ordering::Relaxed)
                != 0
            {
                break;
            }
        }
        if tokio::time::Instant::now() >= deadline {
            panic!("kernel teardown did not stamp last_kernel_torn_down_at within 5s");
        }
        sleep(Duration::from_millis(20)).await;
    }

    // Reconnect — should clear the timestamp.
    let client = connect::connect(socket_path.clone(), notebook_id.clone(), "test")
        .await
        .expect("reconnect should succeed")
        .handle;
    assert!(wait_for_session_ready(&client, SESSION_READY_TIMEOUT).await);

    // Even with TTL=0 the reaper must skip this room — it now has peers
    // and a zeroed timestamp.
    daemon_for_inspect.ghost_room_reaper_sweep(0).await;
    assert_eq!(
        daemon_for_inspect.test_room_count().await,
        1,
        "reaper must not remove a reconnected room"
    );

    drop(client);
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_undead_room_4065_fixture_recovers_and_auto_launches_once() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();
    let fixture = prepare_undead_room_4065_fixture(&temp_dir, &config);

    let daemon = Daemon::new_for_test(config).unwrap();
    daemon
        .test_trust_notebook_file_dependencies(&fixture.notebook_path)
        .expect("fixture dependencies should be trusted in the isolated test store");
    let daemon_for_inspect = daemon.clone();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let owner = connect::connect_open(socket_path.clone(), fixture.notebook_path.clone(), "owner")
        .await
        .expect("incident fixture owner should open");
    let notebook_uuid = uuid::Uuid::parse_str(&owner.info.notebook_id).unwrap();
    assert_eq!(notebook_uuid, fixture.manifest.notebook_id);
    assert_session_ready(&owner.handle, "undead-room owner").await;

    let peer = connect::connect_open(socket_path.clone(), fixture.notebook_path.clone(), "peer")
        .await
        .expect("incident fixture peer should join");
    assert_session_ready(&peer.handle, "undead-room peer").await;
    let peer_status = peer.handle.status();
    assert_eq!(peer_status.connection, ConnectionState::Connected);
    assert!(
        peer_status.session_ready(),
        "peer must stay session-ready after joining recovered room: {peer_status:?}"
    );

    let facts = wait_for_room_recovery_facts(&daemon_for_inspect, notebook_uuid, |facts| {
        facts.initial_load_state.starts_with("Ready")
            && facts.availability == "Interactive"
            && facts.source_phase == "Ready"
            && facts.auto_launch_admissions == 1
    })
    .await;
    assert!(
        !facts.is_degraded,
        "recovered room must not be degraded: {facts:?}"
    );
    assert_eq!(facts.durable_head_count, facts.exported_head_count);

    let promoted = Daemon::test_recovery_manifest_facts(&fixture.journal_path)
        .expect("promoted recovery manifest should be readable");
    assert_eq!(promoted.source_phase, "Ready");
    assert_eq!(promoted.source_generation, 0);
    assert!(promoted.full_head_coverage);

    drop(peer);
    drop(owner);
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_undead_room_4065_fixture_missing_exported_head_degrades() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();
    let fixture = prepare_undead_room_4065_fixture(&temp_dir, &config);
    let corrupted = Daemon::test_drop_recovery_exported_head(&fixture.journal_path)
        .expect("fixture recovery journal should be corruptible through recovery types");
    assert_eq!(corrupted.source_phase, "Pending");
    assert!(!corrupted.full_head_coverage);
    assert!(
        corrupted.exported_head_count < corrupted.durable_head_count,
        "negative control must remove checkpoint coverage"
    );

    let daemon = Daemon::new_for_test(config).unwrap();
    daemon
        .test_trust_notebook_file_dependencies(&fixture.notebook_path)
        .expect("fixture dependencies should be trusted in the isolated test store");
    let daemon_for_inspect = daemon.clone();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let opened = connect::connect_open(socket_path.clone(), fixture.notebook_path.clone(), "owner")
        .await
        .expect("handshake succeeds before the room reports source degradation");
    let notebook_uuid = uuid::Uuid::parse_str(&opened.info.notebook_id).unwrap();
    assert_eq!(notebook_uuid, fixture.manifest.notebook_id);

    match opened
        .handle
        .await_session_ready_timeout(SESSION_READY_TIMEOUT)
        .await
    {
        Err(notebook_sync::error::SyncError::Protocol(message)) => {
            assert!(
                message.contains("source_degraded"),
                "negative control should fail as source_degraded, got {message}"
            );
        }
        Err(notebook_sync::error::SyncError::Disconnected) => {}
        Err(other) => panic!("expected source_degraded protocol failure, got {other:?}"),
        Ok(()) => panic!("negative control should not become session-ready"),
    }

    let facts = wait_for_room_recovery_facts(&daemon_for_inspect, notebook_uuid, |facts| {
        facts.initial_load_state.starts_with("Failed") && facts.availability == "Degraded"
    })
    .await;
    assert!(
        facts.initial_load_state.contains("source_degraded"),
        "negative control must preserve the source_degraded reason: {facts:?}"
    );
    assert_eq!(facts.source_phase, "Pending");
    assert_eq!(facts.exported_head_count, 0);

    drop(opened);
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// A `SourceState` degradation (healthy journal, conflicted source) does
/// not pin a room resident: `requires_durability_repair()` lets the
/// reaper's candidate filter and `remove_if` predicate pass. The reaper
/// then runs steps clean shutdown does not, the persist-debouncer flush
/// and the autosave-debouncer final save, against a Degraded room. The
/// degraded-save guard in `save_notebook_to_disk` must keep that final
/// save from overwriting the user's external edits on the conflicted
/// file: the room is reaped and the on-disk bytes stay byte-identical.
#[tokio::test]
async fn test_ghost_reaper_sweeps_source_conflicted_room_without_touching_disk() {
    use std::sync::atomic::Ordering;

    let temp_dir = TempDir::new().unwrap();
    let mut config = test_config(&temp_dir);
    config.room_eviction_delay_ms = Some(0);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_for_inspect = daemon.clone();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let nb_path = temp_dir.path().join("conflicted.ipynb");
    write_test_ipynb(&nb_path, &[("c1", "code", "x = 1", vec![])]);

    let notebook_id;
    {
        let result = connect::connect_open(socket_path.clone(), nb_path.clone(), "test")
            .await
            .unwrap();
        notebook_id = result.info.notebook_id.clone();
        let client = result.handle;
        assert!(wait_for_session_ready(&client, SESSION_READY_TIMEOUT).await);
    }

    let uuid = uuid::Uuid::parse_str(&notebook_id).unwrap();

    // Wait for kernel teardown to stamp the timestamp so the room is a
    // reaper candidate. Eviction flushes settle before this stamp lands.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(room) = daemon_for_inspect.test_get_room(uuid).await {
            if room
                .connections
                .last_kernel_torn_down_at
                .load(Ordering::Relaxed)
                != 0
                && room.connections.active_peers.load(Ordering::Relaxed) == 0
            {
                break;
            }
        }
        if tokio::time::Instant::now() >= deadline {
            panic!("kernel teardown did not stamp last_kernel_torn_down_at within 5s");
        }
        sleep(Duration::from_millis(20)).await;
    }

    let room = daemon_for_inspect.test_get_room(uuid).await.unwrap();

    // Quiesce the file watcher so the external overwrite below stays a
    // plain on-disk fact instead of racing the injected conflict marker.
    room.file_binding.shutdown_notebook_watcher().await;

    // Leave the live doc ahead of disk. A direct doc mutation schedules no
    // autosave, so the only save that could reach disk after this point is
    // the reaper's own final autosave, the exact write the degraded-save
    // guard must block.
    {
        let mut doc = room.doc.write().await;
        doc.update_source("c1", "unsaved_live_edit = 1").unwrap();
    }

    assert!(
        daemon_for_inspect
            .test_mark_room_source_conflict(
                uuid,
                "source_conflict: external source changed while journal heads were not exported; both versions were preserved",
            )
            .await
    );

    // The user's external edit is the current disk truth.
    let external_bytes =
        br#"{"cells":[],"metadata":{"edited":"externally"},"nbformat":4,"nbformat_minor":5}"#;
    std::fs::write(&nb_path, external_bytes).unwrap();

    let before = std::fs::read(&nb_path).unwrap();
    daemon_for_inspect.ghost_room_reaper_sweep(0).await;
    assert_eq!(
        daemon_for_inspect.test_room_count().await,
        0,
        "a SourceState-degraded room must be reapable"
    );
    let after = std::fs::read(&nb_path).unwrap();
    assert_eq!(
        before, after,
        "reaping a conflicted room must not rewrite the on-disk notebook"
    );

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// PR 1 codex P1: the connection-generation bump on peer connect must
/// preempt an in-flight teardown that snapshotted the previous value.
/// Stage a teardown task with a delay, reconnect a peer before the
/// teardown fires, and assert the generation moves so the teardown
/// would abort. (We can't easily synchronize on "teardown is at the
/// destructive step" from outside the daemon, so the check is
/// structural: generation moved.)
#[tokio::test]
async fn test_peer_reconnect_bumps_generation() {
    use std::sync::atomic::Ordering;

    let temp_dir = TempDir::new().unwrap();
    let mut config = test_config(&temp_dir);
    // Long enough that we can sneak a reconnect in before teardown
    // even gets past its sleep.
    config.room_eviction_delay_ms = Some(5_000);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_for_inspect = daemon.clone();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let notebook_id;
    let gen_before_disconnect;
    {
        let result = connect::connect_create(socket_path.clone(), create_spec("test"))
            .await
            .unwrap();
        notebook_id = result.info.notebook_id.clone();
        let client = result.handle;
        assert!(wait_for_session_ready(&client, SESSION_READY_TIMEOUT).await);
        let uuid = uuid::Uuid::parse_str(&notebook_id).unwrap();
        let room = daemon_for_inspect.test_get_room(uuid).await.unwrap();
        gen_before_disconnect = room.connections.connection_generation();
    }

    // Tiny gap so the disconnect handler runs and schedules teardown.
    sleep(Duration::from_millis(50)).await;

    // Reconnect well before the 5s teardown delay elapses.
    let uuid = uuid::Uuid::parse_str(&notebook_id).unwrap();
    let client = connect::connect(socket_path.clone(), notebook_id.clone(), "test")
        .await
        .expect("reconnect should succeed")
        .handle;
    assert!(wait_for_session_ready(&client, SESSION_READY_TIMEOUT).await);

    let room = daemon_for_inspect.test_get_room(uuid).await.unwrap();
    let gen_after_reconnect = room.connections.connection_generation();
    assert!(
        gen_after_reconnect > gen_before_disconnect,
        "reconnect must bump connection_generation (before={}, after={})",
        gen_before_disconnect,
        gen_after_reconnect
    );
    // Teardown timestamp must also be cleared so the reaper can't fire.
    assert_eq!(
        room.connections
            .last_kernel_torn_down_at
            .load(Ordering::Relaxed),
        0,
        "reconnect must clear last_kernel_torn_down_at"
    );

    drop(client);
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// PR 2 contract: when the count of peer-less rooms exceeds the cap,
/// the reaper evicts the oldest peer-less rooms by
/// `last_kernel_torn_down_at` regardless of TTL. The two
/// most-recently-torn-down rooms must survive a cap=2 sweep over 3
/// idle rooms.
#[tokio::test]
async fn test_resident_room_reaper_lru_cap_evicts_oldest() {
    use std::sync::atomic::Ordering;

    let temp_dir = TempDir::new().unwrap();
    let mut config = test_config(&temp_dir);
    config.room_eviction_delay_ms = Some(0);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_for_inspect = daemon.clone();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    // Create three notebooks; disconnect each so the kernel teardown
    // task stamps `last_kernel_torn_down_at`. The Vec preserves
    // creation order (oldest first).
    let mut notebook_ids: Vec<String> = Vec::new();
    for tag in ["a", "b", "c"] {
        let result = connect::connect_create(socket_path.clone(), create_spec(tag))
            .await
            .unwrap();
        let notebook_id = result.info.notebook_id.clone();
        let client = result.handle;
        assert!(wait_for_session_ready(&client, SESSION_READY_TIMEOUT).await);
        client.confirm_sync().await.unwrap();
        notebook_ids.push(notebook_id);
        // `client` drops here -> peer disconnect.
    }

    // Wait for every room to be peer-less and stamped. Then backdate
    // their timestamps in creation order so `a < b < c` even on a
    // fast machine where the stamps could land in the same second.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let mut ready = 0;
        for id in &notebook_ids {
            let uuid = uuid::Uuid::parse_str(id).unwrap();
            if let Some(room) = daemon_for_inspect.test_get_room(uuid).await {
                let no_peers = room.connections.active_peers.load(Ordering::Relaxed) == 0;
                let stamped = room
                    .connections
                    .last_kernel_torn_down_at
                    .load(Ordering::Relaxed)
                    != 0;
                if no_peers && stamped {
                    ready += 1;
                }
            }
        }
        if ready == notebook_ids.len() {
            break;
        }
        if tokio::time::Instant::now() >= deadline {
            panic!("not all rooms reached peer-less + stamped within 5s");
        }
        sleep(Duration::from_millis(20)).await;
    }

    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    for (offset, id) in notebook_ids.iter().enumerate() {
        let uuid = uuid::Uuid::parse_str(id).unwrap();
        let room = daemon_for_inspect.test_get_room(uuid).await.unwrap();
        // a = oldest (now - 30), b = middle (now - 20), c = newest (now - 10).
        let ts = now_secs - 30 + (offset as u64) * 10;
        room.connections
            .last_kernel_torn_down_at
            .store(ts, Ordering::Relaxed);
    }

    // Sweep with a long TTL (so none have aged out) and cap=2. The
    // overflow layer must drop exactly the oldest room (`a`).
    daemon_for_inspect
        .ghost_room_reaper_sweep_with_cap(24 * 3600, 2)
        .await;

    assert_eq!(
        daemon_for_inspect.test_room_count().await,
        2,
        "cap=2 must leave exactly two rooms resident"
    );
    let uuid_a = uuid::Uuid::parse_str(&notebook_ids[0]).unwrap();
    let uuid_b = uuid::Uuid::parse_str(&notebook_ids[1]).unwrap();
    let uuid_c = uuid::Uuid::parse_str(&notebook_ids[2]).unwrap();
    assert!(
        daemon_for_inspect.test_get_room(uuid_a).await.is_none(),
        "oldest peer-less room must be reaped"
    );
    assert!(
        daemon_for_inspect.test_get_room(uuid_b).await.is_some(),
        "middle peer-less room must survive"
    );
    assert!(
        daemon_for_inspect.test_get_room(uuid_c).await.is_some(),
        "newest peer-less room must survive"
    );

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// PR 2 contract: the `active_peers > 0` check exempts a room even
/// when it has a stale teardown stamp — the brief window during a
/// fast reconnect where the timestamp has not yet been zeroed. To
/// pin that check, force a non-zero stamp on each connected room
/// before sweeping so the timestamp filter doesn't short-circuit;
/// only the active-peers predicate stands between the rooms and the
/// reaper.
#[tokio::test]
async fn test_resident_room_reaper_lru_cap_exempts_active() {
    use std::sync::atomic::Ordering;

    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_for_inspect = daemon.clone();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    // Hold three clients connected so each room has active_peers == 1.
    let mut clients = Vec::new();
    let mut notebook_ids = Vec::new();
    for tag in ["a", "b", "c"] {
        let result = connect::connect_create(socket_path.clone(), create_spec(tag))
            .await
            .unwrap();
        notebook_ids.push(result.info.notebook_id.clone());
        let client = result.handle;
        assert!(wait_for_session_ready(&client, SESSION_READY_TIMEOUT).await);
        clients.push(client);
    }

    assert_eq!(daemon_for_inspect.test_room_count().await, 3);

    // Force a non-zero teardown stamp on every room so the selection
    // pass's timestamp filter doesn't short-circuit. The
    // `active_peers > 0` check is what should keep them resident.
    let now_secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    for (offset, id) in notebook_ids.iter().enumerate() {
        let uuid = uuid::Uuid::parse_str(id).unwrap();
        let room = daemon_for_inspect.test_get_room(uuid).await.unwrap();
        let ts = now_secs - 30 + (offset as u64) * 10;
        room.connections
            .last_kernel_torn_down_at
            .store(ts, Ordering::Relaxed);
    }

    // Sweep with cap=1 and TTL=0. With stamps in place, only the
    // `active_peers > 0` filter stands between these rooms and the
    // reaper. All three must survive.
    daemon_for_inspect
        .ghost_room_reaper_sweep_with_cap(0, 1)
        .await;
    assert_eq!(
        daemon_for_inspect.test_room_count().await,
        3,
        "active rooms must not be reaped regardless of cap"
    );

    drop(clients);
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// PR 2 contract: an outstanding reservation blocks the reaper even
/// when the room is past TTL. Simulates the handshake window where
/// a connection has cloned the room's `Arc` but not yet incremented
/// `active_peers`.
#[tokio::test]
async fn test_resident_room_reaper_skips_reserved_room() {
    use std::sync::atomic::Ordering;

    let temp_dir = TempDir::new().unwrap();
    let mut config = test_config(&temp_dir);
    config.room_eviction_delay_ms = Some(0);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_for_inspect = daemon.clone();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let notebook_id;
    {
        let result = connect::connect_create(socket_path.clone(), create_spec("test"))
            .await
            .unwrap();
        notebook_id = result.info.notebook_id.clone();
        let client = result.handle;
        assert!(wait_for_session_ready(&client, SESSION_READY_TIMEOUT).await);
    }

    let uuid = uuid::Uuid::parse_str(&notebook_id).unwrap();

    // Wait for kernel teardown + stamp.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(room) = daemon_for_inspect.test_get_room(uuid).await {
            if room
                .connections
                .last_kernel_torn_down_at
                .load(Ordering::Relaxed)
                != 0
                && room.connections.active_peers.load(Ordering::Relaxed) == 0
            {
                break;
            }
        }
        if tokio::time::Instant::now() >= deadline {
            panic!("kernel teardown did not stamp within 5s");
        }
        sleep(Duration::from_millis(20)).await;
    }

    // Backdate so the room is past TTL, then bump the reservation
    // counter directly to simulate an in-flight handshake.
    {
        let room = daemon_for_inspect.test_get_room(uuid).await.unwrap();
        let backdated = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
            .saturating_sub(25 * 3600);
        room.connections
            .last_kernel_torn_down_at
            .store(backdated, Ordering::Relaxed);
        room.connections
            .reservations
            .fetch_add(1, Ordering::Relaxed);
    }

    // TTL would normally take the room, but `reservations > 0` blocks
    // the commit-time predicate.
    daemon_for_inspect.ghost_room_reaper_sweep(24 * 3600).await;
    assert_eq!(
        daemon_for_inspect.test_room_count().await,
        1,
        "reaper must skip rooms with outstanding reservations"
    );

    // Drop the reservation; the next sweep removes the room.
    {
        let room = daemon_for_inspect.test_get_room(uuid).await.unwrap();
        room.connections
            .reservations
            .fetch_sub(1, Ordering::Relaxed);
    }
    daemon_for_inspect.ghost_room_reaper_sweep(24 * 3600).await;
    assert_eq!(
        daemon_for_inspect.test_room_count().await,
        0,
        "reaper must remove the room once the reservation drops"
    );

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_notebook_cell_delete_propagation() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    // Client1 creates a notebook with three cells
    let result = connect::connect_create(socket_path.clone(), create_spec("test"))
        .await
        .unwrap();
    let notebook_id = result.info.notebook_id.clone();
    let client1 = result.handle;

    assert!(
        wait_for_session_ready(&client1, SESSION_READY_TIMEOUT).await,
        "client1 should reach session-ready state within 2s"
    );
    remove_daemon_starter_cell(&client1).await;

    client1.add_cell_after("keep-1", "code", None).unwrap();
    client1
        .add_cell_after("to-delete", "code", Some("keep-1"))
        .unwrap();
    client1
        .add_cell_after("keep-2", "code", Some("to-delete"))
        .unwrap();
    client1.update_source("keep-1", "a = 1").unwrap();
    client1.update_source("to-delete", "b = 2").unwrap();
    client1.update_source("keep-2", "c = 3").unwrap();
    client1.confirm_sync().await.unwrap();

    // Client2 joins and verifies all three cells
    let client2 = connect::connect(socket_path.clone(), notebook_id, "test")
        .await
        .unwrap()
        .handle;

    // Wait for sync convergence before asserting
    let mut watcher = client2.subscribe();
    let mut cells = client2.get_cells();
    for _ in 0..10 {
        if cells.len() == 3 {
            break;
        }
        match tokio::time::timeout(Duration::from_millis(200), watcher.changed()).await {
            Ok(Ok(())) => cells = client2.get_cells(),
            _ => break,
        }
    }

    assert_eq!(
        cells.len(),
        3,
        "client2 should see 3 cells after sync convergence"
    );

    // Client1 deletes the middle cell
    client1.delete_cell("to-delete").unwrap();
    client1.confirm_sync().await.unwrap();

    // Client2 receives the deletion
    let mut watcher = client2.subscribe();
    let mut final_cells = client2.get_cells();
    for _ in 0..10 {
        match tokio::time::timeout(Duration::from_millis(200), watcher.changed()).await {
            Ok(Ok(())) => {
                final_cells = client2.get_cells();
                if final_cells.len() == 2 {
                    break;
                }
            }
            _ => break,
        }
    }

    assert_eq!(final_cells.len(), 2, "should have 2 cells after deletion");
    assert!(
        final_cells.iter().any(|c| c.id == "keep-1"),
        "keep-1 should remain"
    );
    assert!(
        final_cells.iter().any(|c| c.id == "keep-2"),
        "keep-2 should remain"
    );
    assert!(
        !final_cells.iter().any(|c| c.id == "to-delete"),
        "to-delete should be gone"
    );

    // Shutdown
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_multiple_notebooks_concurrent_isolation() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    // Create three notebooks concurrently via connect_create
    let (nb_a, nb_b, nb_c) = tokio::join!(
        connect::connect_create(socket_path.clone(), create_spec("test"),),
        connect::connect_create(socket_path.clone(), create_spec("test"),),
        connect::connect_create(socket_path.clone(), create_spec("test"),),
    );
    let nb_a = nb_a.unwrap();
    let nb_b = nb_b.unwrap();
    let nb_c = nb_c.unwrap();
    let id_a = nb_a.info.notebook_id.clone();
    let id_b = nb_b.info.notebook_id.clone();
    let id_c = nb_c.info.notebook_id.clone();
    let nb_a = nb_a.handle;
    let nb_b = nb_b.handle;
    let nb_c = nb_c.handle;

    assert!(
        wait_for_session_ready(&nb_a, SESSION_READY_TIMEOUT).await,
        "alpha notebook should reach session-ready state within {:?}",
        SESSION_READY_TIMEOUT
    );
    assert!(
        wait_for_session_ready(&nb_b, SESSION_READY_TIMEOUT).await,
        "beta notebook should reach session-ready state within {:?}",
        SESSION_READY_TIMEOUT
    );
    assert!(
        wait_for_session_ready(&nb_c, SESSION_READY_TIMEOUT).await,
        "gamma notebook should reach session-ready state within {:?}",
        SESSION_READY_TIMEOUT
    );

    // Add cells to each notebook
    let ((), (), ()) = tokio::join!(
        remove_daemon_starter_cell(&nb_a),
        remove_daemon_starter_cell(&nb_b),
        remove_daemon_starter_cell(&nb_c),
    );
    nb_a.add_cell_after("alpha-1", "code", None).unwrap();
    nb_a.update_source("alpha-1", "print('alpha')").unwrap();

    nb_b.add_cell_after("beta-1", "markdown", None).unwrap();
    nb_b.update_source("beta-1", "# Beta").unwrap();
    nb_b.add_cell_after("beta-2", "code", Some("beta-1"))
        .unwrap();
    nb_b.update_source("beta-2", "x = 99").unwrap();

    nb_c.add_cell_after("gamma-1", "code", None).unwrap();
    nb_c.update_source("gamma-1", "import os").unwrap();
    nb_c.add_cell_after("gamma-2", "code", Some("gamma-1"))
        .unwrap();
    nb_c.add_cell_after("gamma-3", "code", Some("gamma-2"))
        .unwrap();
    let (sync_a, sync_b, sync_c) = tokio::join!(
        nb_a.confirm_sync(),
        nb_b.confirm_sync(),
        nb_c.confirm_sync()
    );
    sync_a.unwrap();
    sync_b.unwrap();
    sync_c.unwrap();

    // Verify each notebook is isolated by connecting fresh clients
    let (fresh_a, fresh_b, fresh_c) = tokio::join!(
        connect::connect(socket_path.clone(), id_a, "test"),
        connect::connect(socket_path.clone(), id_b, "test"),
        connect::connect(socket_path.clone(), id_c, "test"),
    );

    let handle_a = fresh_a.unwrap().handle;
    let handle_b = fresh_b.unwrap().handle;
    let handle_c = fresh_c.unwrap().handle;

    assert!(
        wait_for_session_ready(&handle_a, SESSION_READY_TIMEOUT).await,
        "alpha client should reach session-ready state within {:?}",
        SESSION_READY_TIMEOUT
    );
    assert!(
        wait_for_session_ready(&handle_b, SESSION_READY_TIMEOUT).await,
        "beta client should reach session-ready state within {:?}",
        SESSION_READY_TIMEOUT
    );
    assert!(
        wait_for_session_ready(&handle_c, SESSION_READY_TIMEOUT).await,
        "gamma client should reach session-ready state within {:?}",
        SESSION_READY_TIMEOUT
    );

    // Wait for initial sync to deliver the expected cells before reading.
    // session_ready only guarantees status=Interactive, and the cells map
    // itself can arrive before later cell-entry/source changes under load.
    assert!(
        wait_for_cells_matching(&handle_a, SESSION_READY_TIMEOUT, |cells| {
            cells.len() == 1 && cells[0].id == "alpha-1" && cells[0].source == "print('alpha')"
        })
        .await,
        "alpha sync did not deliver expected cells within {:?}: {:?}",
        SESSION_READY_TIMEOUT,
        handle_a.get_cell_ids()
    );
    assert!(
        wait_for_cells_matching(&handle_b, SESSION_READY_TIMEOUT, |cells| {
            cells.len() == 2
                && cells
                    .iter()
                    .any(|c| c.id == "beta-1" && c.cell_type == "markdown")
                && cells
                    .iter()
                    .any(|c| c.id == "beta-2" && c.source == "x = 99")
        })
        .await,
        "beta sync did not deliver expected cells within {:?}: {:?}",
        SESSION_READY_TIMEOUT,
        handle_b.get_cell_ids()
    );
    assert!(
        wait_for_cells_matching(&handle_c, SESSION_READY_TIMEOUT, |cells| {
            cells.len() == 3
                && cells
                    .iter()
                    .any(|c| c.id == "gamma-1" && c.source == "import os")
        })
        .await,
        "gamma sync did not deliver expected cells within {:?}: {:?}",
        SESSION_READY_TIMEOUT,
        handle_c.get_cell_ids()
    );

    let cells_a = handle_a.get_cells();
    assert_eq!(cells_a.len(), 1, "alpha should have 1 cell");
    assert_eq!(cells_a[0].id, "alpha-1");
    assert_eq!(cells_a[0].source, "print('alpha')");

    let cells_b = handle_b.get_cells();
    assert_eq!(cells_b.len(), 2, "beta should have 2 cells");
    assert!(cells_b
        .iter()
        .any(|c| c.id == "beta-1" && c.cell_type == "markdown"));
    assert!(cells_b
        .iter()
        .any(|c| c.id == "beta-2" && c.source == "x = 99"));

    let cells_c = handle_c.get_cells();
    assert_eq!(cells_c.len(), 3, "gamma should have 3 cells");
    assert!(cells_c
        .iter()
        .any(|c| c.id == "gamma-1" && c.source == "import os"));

    // Shutdown
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// Opening a notebook whose `metadata.runt` does not match the typed schema,
/// without editing it, must not lose metadata on autosave. Trust reads only
/// the typed dependency sections, before and after load.
#[tokio::test]
async fn test_open_preserves_metadata_with_untyped_runt() {
    let cases = [
        (
            "missing_schema_version",
            serde_json::json!({"uv": {"dependencies": ["metadata-loss-pkg"]}}),
            "untrusted",
        ),
        (
            "unknown_field_shape",
            serde_json::json!({
                "schema_version": "1",
                "uv": {"dependencies": ["metadata-loss-pkg"]},
                "deno": "a newer schema's shape",
            }),
            "untrusted",
        ),
        (
            "non_string_schema_version",
            serde_json::json!({
                "schema_version": true,
                "uv": {"dependencies": ["metadata-loss-pkg"]},
            }),
            "untrusted",
        ),
        (
            "unreadable_uv_section",
            serde_json::json!({
                "schema_version": "1",
                "uv": {"dependencies": ["metadata-loss-pkg"], "requires-python": 3},
            }),
            "no_dependencies",
        ),
    ];

    for (case, runt, expected_trust) in cases {
        let temp_dir = TempDir::new().unwrap();
        let config = test_config(&temp_dir);
        let socket_path = config.socket_path.clone();
        let daemon = Daemon::new_for_test(config).unwrap();
        let daemon_handle = tokio::spawn(async move {
            daemon.run().await.ok();
        });
        let pool_client = PoolClient::new(socket_path.clone());
        assert!(wait_for_daemon(&pool_client).await);

        let kernelspec = serde_json::json!({
            "name": "python3",
            "language": "python",
            "display_name": "Python 3",
        });
        let jupytext = serde_json::json!({"paired_paths": [["nb.py", "py:percent"]]});
        let nb_path = temp_dir.path().join(format!("{case}.ipynb"));
        let original = serde_json::json!({
            "nbformat": 4,
            "nbformat_minor": 5,
            "metadata": {"kernelspec": kernelspec, "jupytext": jupytext, "runt": runt},
            "cells": [{
                "id": "c1",
                "cell_type": "code",
                "source": "x = 1",
                "metadata": {},
                "execution_count": null,
                "outputs": [],
            }],
        });
        std::fs::write(&nb_path, serde_json::to_vec_pretty(&original).unwrap()).unwrap();

        let opened = connect::connect_open(socket_path.clone(), nb_path.clone(), "test")
            .await
            .expect("should open notebook");
        let handle = opened.handle;
        assert_session_ready(&handle, case).await;

        let state = wait_for_runtime_state(&handle, |state| state.last_saved.is_some()).await;
        assert!(state.last_saved.is_some(), "{case}: autosave did not run");
        assert_eq!(state.trust.status, expected_trust, "{case}: trust");

        let disk: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&nb_path).unwrap()).unwrap();
        let metadata = &disk["metadata"];
        assert_eq!(metadata["kernelspec"], kernelspec, "{case}: {metadata}");
        assert_eq!(metadata["jupytext"], jupytext, "{case}: {metadata}");
        for (key, value) in runt.as_object().unwrap() {
            assert_eq!(&metadata["runt"][key], value, "{case}: runt.{key}");
        }

        pool_client.shutdown().await.ok();
        let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
    }
}

/// Test that opening a .ipynb file via OpenNotebook streams cells to the client.
///
/// This exercises the full streaming load path:
/// 1. Daemon receives OpenNotebook handshake
/// 2. Handshake responds with cell_count=0 (load is deferred)
/// 3. Sync loop calls streaming_load_cells which parses the file,
///    adds cells in batches, and sends sync messages
/// 4. Client receives cells via Automerge sync protocol
#[tokio::test]
async fn test_streaming_load_via_open_notebook() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    // Create a notebook with 7 cells (enough for 3 batches of 3 + partial)
    let nb_path = temp_dir.path().join("streaming_test.ipynb");
    write_test_ipynb(
        &nb_path,
        &[
            (
                "c1",
                "code",
                "x = 1",
                vec![
                    r#"{"output_type":"execute_result","data":{"text/plain":"1"},"metadata":{},"execution_count":1}"#,
                ],
            ),
            ("c2", "markdown", "# Header", vec![]),
            ("c3", "code", "y = 2", vec![]),
            (
                "c4",
                "code",
                "print('hello')",
                vec![r#"{"output_type":"stream","name":"stdout","text":"hello\n"}"#],
            ),
            ("c5", "markdown", "Some text", vec![]),
            (
                "c6",
                "code",
                "z = x + y",
                vec![
                    r#"{"output_type":"execute_result","data":{"text/plain":"3"},"metadata":{},"execution_count":4}"#,
                ],
            ),
            ("c7", "code", "import os", vec![]),
        ],
    );

    // Open via OpenNotebook handshake — triggers streaming load
    let result = connect::connect_open(socket_path.clone(), nb_path.clone(), "test")
        .await
        .expect("should connect and open notebook");
    let handle = result.handle;
    let info = result.info;

    // Handshake reports 0 cells (streaming load is deferred)
    assert_eq!(info.cell_count, 0);
    assert!(info.error.is_none());
    let canonical_path = std::fs::canonicalize(&nb_path).unwrap();
    let expected_comments_doc_id = local_path_comments_doc_id(canonical_path.to_string_lossy());
    assert_eq!(
        info.capabilities.comments_doc_id.as_deref(),
        Some(expected_comments_doc_id.as_str())
    );
    let expected_comments_notebook_ref = serde_json::json!({
        "kind": "local_path",
        "canonical_path": canonical_path.to_string_lossy()
    });
    assert_eq!(
        info.capabilities.comments_notebook_ref.as_ref(),
        Some(&expected_comments_notebook_ref)
    );

    // The control-plane projection waits on the room-owned load rather than
    // depending on this peer's bootstrap progress. It must expose the complete
    // ordered notebook and the causal heads a caller can use as a sync guard.
    let projection = pool_client
        .get_notebook_projection(&info.notebook_id, Duration::from_secs(10))
        .await
        .expect("room projection should settle independently of the peer");
    assert_eq!(
        projection.schema_version,
        runtimed_client::protocol::NOTEBOOK_PROJECTION_SCHEMA_VERSION
    );
    assert_eq!(projection.load_generation, 1);
    assert_eq!(projection.notebook_id, info.notebook_id);
    assert_eq!(projection.notebook_path.as_deref(), canonical_path.to_str());
    assert_eq!(
        projection
            .cells
            .iter()
            .map(|cell| cell.id.as_str())
            .collect::<Vec<_>>(),
        vec!["c1", "c2", "c3", "c4", "c5", "c6", "c7"]
    );
    assert_eq!(projection.cells[0].source_preview, "x = 1");
    assert!(
        !projection.notebook_heads.is_empty(),
        "projection should carry the room's notebook heads"
    );

    assert_session_ready(&handle, "OpenNotebook streaming load").await;
    let mut cells = handle.get_cells();

    assert_eq!(
        cells.len(),
        7,
        "should receive all 7 cells via streaming load after session-ready; status={:?}",
        handle.status()
    );

    // Verify cell ordering
    let ids: Vec<&str> = cells.iter().map(|c| c.id.as_str()).collect();
    assert_eq!(ids, vec!["c1", "c2", "c3", "c4", "c5", "c6", "c7"]);

    // Verify cell types
    assert_eq!(cells[0].cell_type, "code");
    assert_eq!(cells[1].cell_type, "markdown");

    // Verify source content
    assert_eq!(cells[0].source, "x = 1");
    assert_eq!(cells[1].source, "# Header");
    assert_eq!(cells[3].source, "print('hello')");
    assert_eq!(cells[6].source, "import os");

    // Outputs live in RuntimeStateDoc (separate Automerge doc synced via
    // frame type 0x05) and are looked up via `handle.get_cell_outputs`.
    // Poll for convergence — if it arrives, verify hashes.
    let start = std::time::Instant::now();
    let mut c0_outputs: Vec<serde_json::Value> = Vec::new();
    while start.elapsed() < Duration::from_secs(10) {
        sleep(Duration::from_millis(100)).await;
        cells = handle.get_cells();
        if !cells.is_empty() {
            c0_outputs = handle.get_cell_outputs(&cells[0].id).unwrap_or_default();
            if !c0_outputs.is_empty() {
                break;
            }
        }
    }

    // Verify outputs if RuntimeStateDoc sync converged.
    // On slow CI runners, the sync may not complete within the timeout.
    // The output pipeline is verified end-to-end by the fixture integration
    // tests and manual testing — this checks the streaming load path specifically.
    if !c0_outputs.is_empty() {
        let output = &c0_outputs[0];
        assert!(
            output.get("output_type").is_some(),
            "output should be a manifest object with output_type, got: {}",
            output
        );
        let c4_outputs = handle.get_cell_outputs(&cells[3].id).unwrap_or_default();
        assert_eq!(c4_outputs.len(), 1, "c4 should have 1 output");
        assert!(
            c4_outputs[0].get("output_type").is_some(),
            "c4 output should be a manifest object with output_type"
        );
    }

    // Verify execution counts
    assert_eq!(cells[0].execution_count, "1");
    assert_eq!(cells[2].execution_count, "3");

    // Verify c7 (no outputs) has no outputs
    assert!(
        handle
            .get_cell_outputs(&cells[6].id)
            .unwrap_or_default()
            .is_empty(),
        "c7 should have no outputs"
    );

    // Shutdown
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// Test that a second client joining during/after streaming load gets all cells.
#[tokio::test]
async fn test_streaming_load_second_client_joins() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    // Create notebook
    let nb_path = temp_dir.path().join("multi_client.ipynb");
    write_test_ipynb(
        &nb_path,
        &[
            ("a1", "code", "first", vec![]),
            ("a2", "code", "second", vec![]),
            ("a3", "code", "third", vec![]),
        ],
    );

    // First client opens — triggers streaming load
    let result1 = connect::connect_open(socket_path.clone(), nb_path.clone(), "test")
        .await
        .expect("client1 should connect");
    let handle1 = result1.handle;

    assert_session_ready(&handle1, "first OpenNotebook client").await;
    let cells1 = handle1.get_cells();
    assert_eq!(
        cells1.len(),
        3,
        "client1 should have all cells after session-ready; status={:?}",
        handle1.status()
    );

    // Second client opens the same file — should join the existing room
    let result2 = connect::connect_open(socket_path.clone(), nb_path.clone(), "test")
        .await
        .expect("client2 should connect");
    let handle2 = result2.handle;
    let info2 = result2.info;

    // Room already loaded, so handshake may report cells > 0 or 0 depending
    // on whether the room was found with existing cells. Either way, the
    // second client should be fully ready before we trust its local snapshot.
    assert_session_ready(&handle2, "second OpenNotebook client").await;
    let cells2 = handle2.get_cells();

    assert_eq!(
        cells2.len(),
        3,
        "client2 should see all 3 cells after session-ready; status={:?}",
        handle2.status()
    );
    let ids: Vec<&str> = cells2.iter().map(|c| c.id.as_str()).collect();
    assert_eq!(ids, vec!["a1", "a2", "a3"]);
    assert_eq!(cells2[0].source, "first");

    // Both clients see the same notebook_id (canonical path)
    assert_eq!(
        handle1.notebook_id(),
        handle2.notebook_id(),
        "both clients should share the same room"
    );

    // Shutdown
    drop(handle1);
    drop(handle2);
    let _ = info2; // suppress unused warning
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// Same regression surface as the desktop app: the first peer is a relay
/// frontend that owns the NotebookDoc replica, then an MCP-style full peer
/// joins the existing daemon room by UUID.
#[tokio::test]
async fn test_uuid_joiner_receives_existing_cells_after_relay_loader() {
    use automerge::sync;

    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let nb_path = temp_dir.path().join("relay_uuid_join.ipynb");
    write_test_ipynb(
        &nb_path,
        &[
            ("relay-1", "code", "x = 1", vec![]),
            ("relay-2", "markdown", "# loaded by relay", vec![]),
        ],
    );

    let (frame_tx, mut frame_rx) = mpsc::unbounded_channel();
    let relay = connect::connect_open_relay_with_operator(
        socket_path.clone(),
        nb_path.clone(),
        frame_tx,
        Some("desktop".to_string()),
    )
    .await
    .expect("desktop relay loader should connect");
    let notebook_id = relay.info.notebook_id.clone();
    let relay_handle = relay.handle;

    let mut frontend_doc = notebook_doc::NotebookDoc::bootstrap(
        notebook_doc::TextEncoding::Utf16CodeUnit,
        "desktop:test",
    );
    let mut frontend_state = sync::State::new();
    let start = std::time::Instant::now();
    while start.elapsed() < SESSION_READY_TIMEOUT {
        if frontend_doc.cell_count() == 2 {
            break;
        }

        let frame = tokio::time::timeout(Duration::from_secs(5), frame_rx.recv())
            .await
            .expect("relay frontend should receive daemon frame")
            .expect("relay frame stream should stay open");
        let Some((&frame_type, payload)) = frame.split_first() else {
            continue;
        };
        if frame_type != frame_types::AUTOMERGE_SYNC {
            continue;
        }

        let message = sync::Message::decode(payload).expect("valid NotebookDoc sync frame");
        frontend_doc
            .receive_sync_message_recovering(&mut frontend_state, message, "relay-frontend-recv")
            .expect("frontend applies daemon NotebookDoc frame");
        if let Some(reply) = frontend_doc
            .generate_sync_message_recovering(&mut frontend_state, "relay-frontend-reply")
            .expect("frontend generates NotebookDoc reply")
        {
            relay_handle
                .forward_frame(frame_types::AUTOMERGE_SYNC, reply.encode())
                .await
                .expect("frontend reply forwarded to daemon");
        }
    }
    assert_eq!(
        frontend_doc.cell_count(),
        2,
        "relay frontend should receive the file-loaded cells"
    );

    let joiner = connect::connect(socket_path.clone(), notebook_id, "mcp")
        .await
        .expect("MCP UUID joiner should connect")
        .handle;
    assert_session_ready(&joiner, "MCP UUID joiner after relay loader").await;

    let cells = joiner.get_cells();
    assert_eq!(
        cells.len(),
        2,
        "MCP UUID joiner should have existing NotebookDoc cells after relay loader; status={:?}; cells={:?}",
        joiner.status(),
        cells
    );
    assert_eq!(cells[0].id, "relay-1");
    assert_eq!(cells[0].source, "x = 1");
    assert_eq!(cells[1].id, "relay-2");

    drop(relay_handle);
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// Desktop-authored changes travel through the relay/frontend Automerge path,
/// not the file streaming loader. A later MCP UUID joiner must receive those
/// already-admitted NotebookDoc cells.
#[tokio::test]
async fn test_uuid_joiner_receives_frontend_authored_relay_cells() {
    use automerge::sync;

    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let (frame_tx, mut frame_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    let relay =
        connect::connect_create_relay(socket_path.clone(), create_spec("desktop"), frame_tx)
            .await
            .expect("desktop relay create should connect");
    let notebook_id = relay.info.notebook_id.clone();
    let relay_handle = relay.handle;

    let mut frontend_doc = notebook_doc::NotebookDoc::bootstrap(
        notebook_doc::TextEncoding::Utf16CodeUnit,
        "desktop:test",
    );
    let mut frontend_state = sync::State::new();

    for _ in 0..32 {
        if frontend_doc.cell_count() >= 1 {
            break;
        }

        let frame = tokio::time::timeout(Duration::from_secs(5), frame_rx.recv())
            .await
            .expect("relay frontend should receive initial daemon frame")
            .expect("relay frame stream should stay open");
        let Some((&frame_type, payload)) = frame.split_first() else {
            continue;
        };
        if frame_type != frame_types::AUTOMERGE_SYNC {
            continue;
        }

        let message = sync::Message::decode(payload).expect("valid NotebookDoc sync frame");
        frontend_doc
            .receive_sync_message_recovering(&mut frontend_state, message, "relay-create-recv")
            .expect("frontend applies initial NotebookDoc frame");
        if let Some(reply) = frontend_doc
            .generate_sync_message_recovering(&mut frontend_state, "relay-create-reply")
            .expect("frontend generates initial NotebookDoc reply")
        {
            relay_handle
                .forward_frame(frame_types::AUTOMERGE_SYNC, reply.encode())
                .await
                .expect("frontend initial reply forwarded to daemon");
        }
    }
    assert!(
        frontend_doc.cell_count() >= 1,
        "relay frontend should receive the daemon starter cell"
    );

    frontend_doc
        .add_cell(1, "relay-authored", "code")
        .expect("frontend adds a code cell");
    frontend_doc
        .update_source("relay-authored", "created_by = 'frontend relay'")
        .expect("frontend updates source");
    let outbound = frontend_doc
        .generate_sync_message_recovering(&mut frontend_state, "relay-authored-outbound")
        .expect("frontend generates authored changes")
        .expect("frontend has authored changes to send");
    relay_handle
        .forward_frame(frame_types::AUTOMERGE_SYNC, outbound.encode())
        .await
        .expect("frontend-authored changes forwarded to daemon");

    // Let the daemon process the authored changes and, if it emits an ack, keep
    // the relay/frontend sync state moving before the MCP peer joins.
    for _ in 0..16 {
        let Ok(Some(frame)) =
            tokio::time::timeout(Duration::from_millis(250), frame_rx.recv()).await
        else {
            break;
        };
        let Some((&frame_type, payload)) = frame.split_first() else {
            continue;
        };
        if frame_type != frame_types::AUTOMERGE_SYNC {
            continue;
        }

        let message = sync::Message::decode(payload).expect("valid NotebookDoc sync ack");
        frontend_doc
            .receive_sync_message_recovering(&mut frontend_state, message, "relay-authored-ack")
            .expect("frontend applies daemon ack");
        if let Some(reply) = frontend_doc
            .generate_sync_message_recovering(&mut frontend_state, "relay-authored-ack-reply")
            .expect("frontend generates ack reply")
        {
            relay_handle
                .forward_frame(frame_types::AUTOMERGE_SYNC, reply.encode())
                .await
                .expect("frontend ack reply forwarded to daemon");
        }
    }

    let joiner = connect::connect(socket_path.clone(), notebook_id, "mcp")
        .await
        .expect("MCP UUID joiner should connect")
        .handle;
    assert_session_ready(&joiner, "MCP UUID joiner after frontend relay mutation").await;

    let cells = joiner.get_cells();
    assert!(
        cells
            .iter()
            .any(|cell| cell.id == "relay-authored"
                && cell.source == "created_by = 'frontend relay'"),
        "MCP UUID joiner should receive frontend-authored relay cells after session-ready; status={:?}; cells={:?}",
        joiner.status(),
        cells
    );

    drop(relay_handle);
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

struct HostTelemetryTestDaemon {
    temp_dir: TempDir,
    socket_path: PathBuf,
    client: PoolClient,
    task: tokio::task::JoinHandle<()>,
}

impl HostTelemetryTestDaemon {
    async fn start() -> Self {
        // Real transport tests must never enable production telemetry emission.
        assert!(nteract_telemetry::is_telemetry_suppressed());
        let temp_dir = TempDir::new().unwrap();
        let config = test_config(&temp_dir);
        let socket_path = config.socket_path.clone();
        let daemon = Daemon::new_for_test(config).unwrap();
        let test = Self {
            temp_dir,
            client: PoolClient::new(socket_path.clone()),
            socket_path,
            task: tokio::spawn(async move { daemon.run().await.unwrap() }),
        };
        assert!(wait_for_daemon(&test.client).await);
        test
    }

    async fn shutdown(&mut self) {
        stop_daemon_for_replacement(&self.client, &mut self.task).await;
    }
}

impl Drop for HostTelemetryTestDaemon {
    fn drop(&mut self) {
        // Also stop the daemon when an assertion fails before explicit shutdown.
        self.task.abort();
    }
}

async fn reclaim_host_telemetry(
    socket_path: &Path,
    options: HostTelemetryOptions,
) -> TelemetryRegistration {
    // This deadline is shorter than the lease: success must come from Pool
    // connection cleanup, not eventual lease expiration.
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match TelemetryRegistration::open(socket_path, options.clone()).await {
                Ok(Some(owner)) => return owner,
                Err(runtimed::client::ClientError::DaemonError(message))
                    if message == "host/source already has an active owner" =>
                {
                    tokio::task::yield_now().await;
                }
                Ok(None) => panic!("real daemon must support host telemetry"),
                Err(error) => panic!("unexpected registration failure: {error}"),
            }
        }
    })
    .await
    .expect("Pool disconnect cleanup must release the owner before lease expiration")
}

#[tokio::test]
async fn test_host_telemetry_capability_conflict_and_close_ack() {
    let mut test = HostTelemetryTestDaemon::start().await;
    let info = test.client.daemon_info().await.unwrap();
    assert!(info.host_telemetry);
    assert!(!info.host_telemetry_enabled);

    for source in [HostTelemetrySource::App, HostTelemetrySource::Mcp] {
        let options = HostTelemetryOptions::new("integration-editor", source);
        let owner = TelemetryRegistration::open(&test.socket_path, options.clone())
            .await
            .unwrap()
            .expect("real daemon advertises registration support");
        assert!(!owner.emission_enabled());

        for allowed in [false, true, false] {
            owner.update_permission(allowed).await.unwrap();
            let conflict = TelemetryRegistration::open(&test.socket_path, options.clone()).await;
            assert!(matches!(
                conflict,
                Err(runtimed::client::ClientError::DaemonError(ref message))
                    if message == "host/source already has an active owner"
            ));
        }

        owner.close().await.unwrap();
        owner.close().await.unwrap();
        // No retries or Drop: the close ACK itself must release ownership.
        let replacement = TelemetryRegistration::open(&test.socket_path, options)
            .await
            .unwrap()
            .expect("close ACK must allow immediate replacement");
        assert!(owner.update_permission(true).await.is_err());
        replacement.update_permission(false).await.unwrap();
        replacement.close().await.unwrap();
    }

    assert!(!test.temp_dir.path().join("host-telemetry.json").exists());
    test.shutdown().await;
}

#[tokio::test]
async fn test_host_telemetry_drop_releases_pool_owner() {
    let mut test = HostTelemetryTestDaemon::start().await;
    let options = HostTelemetryOptions {
        allowed: true,
        ..HostTelemetryOptions::new("integration-editor", HostTelemetrySource::App)
    };
    let owner = TelemetryRegistration::open(&test.socket_path, options.clone())
        .await
        .unwrap()
        .unwrap();
    assert!(!owner.emission_enabled());
    assert!(matches!(
        TelemetryRegistration::open(&test.socket_path, options.clone()).await,
        Err(runtimed::client::ClientError::DaemonError(ref message))
            if message == "host/source already has an active owner"
    ));

    drop(owner);
    let replacement = reclaim_host_telemetry(&test.socket_path, options).await;
    replacement.update_permission(false).await.unwrap();
    replacement.close().await.unwrap();
    test.shutdown().await;
}

#[tokio::test]
async fn test_host_telemetry_raw_validation_and_parse_error_cleanup() {
    use notebook_protocol::connection::{self, Handshake};
    use runtimed::protocol::{Request, Response};

    let mut test = HostTelemetryTestDaemon::start().await;
    tokio::time::timeout(Duration::from_secs(5), async {
        for host_id in ["unknown", "Bad Host"] {
            let mut stream = connect_raw_stream(&test.socket_path).await.unwrap();
            connection::send_preamble(&mut stream).await.unwrap();
            connection::send_json_frame(&mut stream, &Handshake::Pool)
                .await
                .unwrap();
            connection::send_json_frame(
                &mut stream,
                &Request::RegisterHostTelemetry {
                    host_id: host_id.into(),
                    source: HostTelemetrySource::App,
                    allowed: false,
                },
            )
            .await
            .unwrap();
            assert!(matches!(
                connection::recv_json_frame::<_, Response>(&mut stream)
                    .await
                    .unwrap(),
                Some(Response::Error { message }) if message == "invalid host_id"
            ));
        }

        let mut stream = connect_raw_stream(&test.socket_path).await.unwrap();
        connection::send_preamble(&mut stream).await.unwrap();
        connection::send_json_frame(&mut stream, &Handshake::Pool)
            .await
            .unwrap();
        let options = HostTelemetryOptions::new("integration-editor", HostTelemetrySource::App);
        connection::send_json_frame(
            &mut stream,
            &Request::RegisterHostTelemetry {
                host_id: options.host_id.clone(),
                source: options.source,
                allowed: true,
            },
        )
        .await
        .unwrap();
        assert!(matches!(
            connection::recv_json_frame::<_, Response>(&mut stream)
                .await
                .unwrap(),
            Some(Response::HostTelemetryAck)
        ));

        // An invalid source fails deserialization, exercising the Pool handler's
        // error exit while this socket still owns a registration.
        connection::send_json_frame(
            &mut stream,
            &serde_json::json!({
                "type": "register_host_telemetry",
                "host_id": "integration-editor",
                "source": "daemon",
                "allowed": true,
            }),
        )
        .await
        .unwrap();
        assert!(connection::recv_json_frame::<_, Response>(&mut stream)
            .await
            .unwrap()
            .is_none());

        let replacement = reclaim_host_telemetry(&test.socket_path, options).await;
        replacement.close().await.unwrap();
        test.client.ping().await.unwrap();
    })
    .await
    .expect("invalid Pool requests must terminate promptly without leaking ownership");
    test.shutdown().await;
}

/// An older stable app sends a pool ping during upgrade to check whether a
/// daemon is already running and whether it needs replacement. The pool channel
/// must accept the old preamble version and still return version metadata.
#[tokio::test]
async fn test_pool_ping_from_old_stable_preamble_returns_version_metadata() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&client).await);

    // Connect a raw stream and send a preamble with an older protocol version
    // (simulating a v2.2.0 stable app that ships protocol v2).
    let mut stream = connect_raw_stream(&socket_path)
        .await
        .expect("should connect");

    // Send preamble with protocol version 2 (old stable)
    let mut preamble = [0u8; 5];
    preamble[..4].copy_from_slice(&[0xC0, 0xDE, 0x01, 0xAC]);
    preamble[4] = 2; // old protocol version
    stream.write_all(&preamble).await.unwrap();

    // Send Pool handshake as a length-prefixed JSON frame
    let handshake = br#"{"channel":"pool"}"#;
    let len = (handshake.len() as u32).to_be_bytes();
    stream.write_all(&len).await.unwrap();
    stream.write_all(handshake).await.unwrap();

    // Send a Ping request
    let ping = br#"{"type":"ping"}"#;
    let len = (ping.len() as u32).to_be_bytes();
    stream.write_all(&len).await.unwrap();
    stream.write_all(ping).await.unwrap();
    stream.flush().await.unwrap();

    // Should get a Pong back despite the version mismatch, including the
    // metadata older launchers need to decide whether to upgrade the daemon.
    let mut resp_len = [0u8; 4];
    stream.read_exact(&mut resp_len).await.unwrap();
    let resp_size = u32::from_be_bytes(resp_len) as usize;
    let mut resp_buf = vec![0u8; resp_size];
    stream.read_exact(&mut resp_buf).await.unwrap();

    let resp: serde_json::Value = serde_json::from_slice(&resp_buf).unwrap();
    assert_eq!(
        resp["type"], "pong",
        "pool ping from older client should get a Pong"
    );
    assert_eq!(
        resp["protocol_version"],
        serde_json::json!(notebook_protocol::connection::PROTOCOL_VERSION),
        "pool ping should report the daemon's current protocol version"
    );
    assert!(
        resp["daemon_version"]
            .as_str()
            .is_some_and(|version| !version.is_empty()),
        "pool ping should report a daemon version for upgrade checks"
    );

    client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// Seed a resident room and return its id (plus a keep-alive handle).
///
/// `NotebookSync` is attach-only, so relay/pipe tests must attach to a room the
/// daemon has already created (via `CreateNotebook`). Hold the returned handle
/// for the room to stay resident while the test attaches the relay and peer.
async fn seed_pipe_room(
    socket_path: &std::path::Path,
) -> (notebook_sync::connect::CreateResult, String) {
    let seed = connect::connect_create(
        socket_path.to_path_buf(),
        connect::CreateNotebookSpec {
            ephemeral: true,
            ..create_spec("test:seed")
        },
    )
    .await
    .expect("seed room create should succeed");
    // No session-ready wait: the relay and peer do their own sync wait; the seed
    // only needs the room to exist so they can attach to it. An untitled
    // ephemeral notebook does not auto-launch a kernel, so this stays light.
    let id = seed.info.notebook_id.clone();
    (seed, id)
}

#[tokio::test]
async fn test_pipe_mode_forwards_sync_frames() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    // Seed a resident room and attach by its id (NotebookSync is attach-only).
    let (_seed, notebook_id) = seed_pipe_room(&socket_path).await;

    // Create a pipe channel
    let (frame_tx, mut frame_rx) = mpsc::unbounded_channel::<Vec<u8>>();

    // Connect pipe client (relay mode — no local doc, no initial sync)
    let _result = connect::connect_relay(socket_path.clone(), notebook_id.clone(), frame_tx)
        .await
        .unwrap();

    // Second client (full peer) adds a cell and updates source
    let client2 = connect::connect(socket_path.clone(), notebook_id.clone(), "test")
        .await
        .unwrap()
        .handle;
    // Initial sync must deliver the daemon's cells map before we can
    // mutate it. Otherwise `add_cell_after` panics with
    // `InvalidObjId("cells map not found")` — a flake under loaded CI.
    assert!(
        wait_for_cells_map(&client2, SESSION_READY_TIMEOUT).await,
        "initial sync did not deliver the cells map within {:?}",
        SESSION_READY_TIMEOUT
    );
    remove_daemon_starter_cell(&client2).await;
    client2.add_cell_after("cell-1", "code", None).unwrap();
    client2
        .update_source("cell-1", "print('hello from pipe test')")
        .unwrap();

    // Wait for sync propagation
    sleep(Duration::from_millis(200)).await;

    // Drain frames from the pipe
    let mut frames = Vec::new();
    while let Ok(Some(frame)) =
        tokio::time::timeout(Duration::from_millis(500), frame_rx.recv()).await
    {
        frames.push(frame);
    }

    assert!(!frames.is_empty(), "pipe should receive at least one frame");

    // Verify at least one frame is an AutomergeSync frame
    let sync_count = frames
        .iter()
        .filter(|f| !f.is_empty() && f[0] == frame_types::AUTOMERGE_SYNC)
        .count();
    assert!(
        sync_count > 0,
        "pipe should contain at least one AUTOMERGE_SYNC frame, got {} frames total",
        frames.len()
    );

    // Shutdown
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_pipe_mode_preserves_initial_session_status_frame() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let (_seed, notebook_id) = seed_pipe_room(&socket_path).await;
    let (frame_tx, mut frame_rx) = mpsc::unbounded_channel::<Vec<u8>>();

    let _result = connect::connect_relay(socket_path.clone(), notebook_id.clone(), frame_tx)
        .await
        .unwrap();

    let first_frame = tokio::time::timeout(Duration::from_secs(2), frame_rx.recv())
        .await
        .expect("relay should receive an initial daemon frame")
        .expect("relay channel should stay open");

    assert!(
        !first_frame.is_empty(),
        "initial relayed frame should include a type byte"
    );
    assert_eq!(
        first_frame[0],
        frame_types::SESSION_CONTROL,
        "relay should preserve the daemon's initial SessionControl frame"
    );

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// "Pipe mode" here is the daemon-side `connect_relay` path used by CLI
/// inspection tools — it intentionally suppresses `Response` so a debug
/// tap does not steal request/response correlation from a real client.
///
/// This is **not** the Tauri desktop relay's `pipe_frame`
/// (`crates/notebook-sync/src/relay_task.rs:328`), which **does** forward
/// `Response` because the frontend's pending-request map needs to see them.
/// Same verb, two different audiences. Punchlist WP-5.
#[tokio::test]
async fn test_pipe_mode_only_pipes_allowed_frame_types() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let (_seed, notebook_id) = seed_pipe_room(&socket_path).await;
    let (frame_tx, mut frame_rx) = mpsc::unbounded_channel::<Vec<u8>>();

    let _result = connect::connect_relay(socket_path.clone(), notebook_id.clone(), frame_tx)
        .await
        .unwrap();

    // Second client adds a cell to trigger sync activity.
    // Note: this only produces AutomergeSync frames — actual Broadcast frames
    // require a kernel launch, which is covered by E2E tests. This test
    // verifies the type-byte filter, not broadcast-specific forwarding.
    let client2 = connect::connect(socket_path.clone(), notebook_id.clone(), "test")
        .await
        .unwrap()
        .handle;
    assert!(
        wait_for_cells_map(&client2, SESSION_READY_TIMEOUT).await,
        "initial sync did not deliver the cells map within {:?}",
        SESSION_READY_TIMEOUT
    );
    client2.add_cell_after("bc-cell", "code", None).unwrap();
    client2.update_source("bc-cell", "x = 1").unwrap();

    sleep(Duration::from_millis(200)).await;

    // Drain all frames
    let mut frames = Vec::new();
    while let Ok(Some(frame)) =
        tokio::time::timeout(Duration::from_millis(500), frame_rx.recv()).await
    {
        frames.push(frame);
    }

    assert!(
        !frames.is_empty(),
        "pipe should receive frames after peer activity"
    );

    // Every piped frame must have a valid type byte from the forwarded set:
    // AutomergeSync, Broadcast, Presence, RuntimeStateSync, CommsDocSync,
    // CommentsDocSync, PoolStateSync, or SessionControl, never Request or Response.
    let allowed_types = [
        frame_types::AUTOMERGE_SYNC,
        frame_types::BROADCAST,
        frame_types::PRESENCE,
        frame_types::RUNTIME_STATE_SYNC,
        frame_types::COMMS_DOC_SYNC,
        frame_types::COMMENTS_DOC_SYNC,
        frame_types::POOL_STATE_SYNC,
        frame_types::SESSION_CONTROL,
    ];
    for (i, frame) in frames.iter().enumerate() {
        assert!(!frame.is_empty(), "frame {} should not be empty", i);
        assert!(
            allowed_types.contains(&frame[0]),
            "frame {} has unexpected type byte 0x{:02x}, only AUTOMERGE_SYNC, BROADCAST, PRESENCE, RUNTIME_STATE_SYNC, COMMS_DOC_SYNC, COMMENTS_DOC_SYNC, POOL_STATE_SYNC, and SESSION_CONTROL are piped",
            i,
            frame[0]
        );
    }

    // Shutdown
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_pipe_mode_does_not_forward_response_frames() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let (_seed, notebook_id) = seed_pipe_room(&socket_path).await;
    let (frame_tx, mut frame_rx) = mpsc::unbounded_channel::<Vec<u8>>();

    let result = connect::connect_relay(socket_path.clone(), notebook_id.clone(), frame_tx)
        .await
        .unwrap();
    let handle = result.handle;

    // Send a request that produces a Response frame
    let response = tokio::time::timeout(
        Duration::from_secs(5),
        handle.send_request(NotebookRequest::GetDocBytes {}),
    )
    .await
    .expect("request should not time out")
    .expect("request should succeed");

    // Verify the response came back normally through the handle
    assert!(
        matches!(response, NotebookResponse::DocBytes { .. }),
        "should receive DocBytes response"
    );

    // Wait briefly for any straggling frames
    sleep(Duration::from_millis(200)).await;

    // Drain all frames from the pipe
    let mut frames = Vec::new();
    while let Ok(Some(frame)) =
        tokio::time::timeout(Duration::from_millis(500), frame_rx.recv()).await
    {
        frames.push(frame);
    }

    // None of the piped frames should be Response frames
    for (i, frame) in frames.iter().enumerate() {
        assert!(
            frame.is_empty() || frame[0] != frame_types::RESPONSE,
            "frame {} is a RESPONSE (0x{:02x}) — responses must not be piped",
            i,
            frame_types::RESPONSE
        );
    }

    // Shutdown
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
/// Note: Automerge sync is intentionally convergent under reordering, so this
/// test cannot distinguish ordered delivery from shuffled delivery by inspecting
/// application state alone. It verifies that frames arrive without duplication
/// or coalescing and that the final state is correct — but a true ordering
/// assertion would require transport-layer sequence numbers, which the pipe
/// protocol doesn't currently carry. Tracked as a known limitation.
async fn test_pipe_mode_preserves_frame_order() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let (_seed, notebook_id) = seed_pipe_room(&socket_path).await;
    let (frame_tx, mut frame_rx) = mpsc::unbounded_channel::<Vec<u8>>();

    let _result = connect::connect_relay(socket_path.clone(), notebook_id.clone(), frame_tx)
        .await
        .unwrap();

    // Second client rapidly adds multiple cells
    let client2 = connect::connect(socket_path.clone(), notebook_id.clone(), "test")
        .await
        .unwrap()
        .handle;
    // Initial sync must deliver the daemon's cells map before we can
    // mutate it. Otherwise `add_cell_after` panics with
    // `InvalidObjId("cells map not found")` — a flake under loaded CI.
    assert!(
        wait_for_cells_map(&client2, SESSION_READY_TIMEOUT).await,
        "initial sync did not deliver the cells map within {:?}",
        SESSION_READY_TIMEOUT
    );
    remove_daemon_starter_cell(&client2).await;
    client2.add_cell_after("cell-1", "code", None).unwrap();
    client2
        .add_cell_after("cell-2", "code", Some("cell-1"))
        .unwrap();
    client2
        .add_cell_after("cell-3", "code", Some("cell-2"))
        .unwrap();
    client2.update_source("cell-1", "a = 1").unwrap();
    client2.update_source("cell-2", "b = 2").unwrap();
    client2.update_source("cell-3", "c = 3").unwrap();

    // Wait for sync propagation
    sleep(Duration::from_millis(200)).await;

    // Collect all frames
    let mut frames = Vec::new();
    while let Ok(Some(frame)) =
        tokio::time::timeout(Duration::from_millis(500), frame_rx.recv()).await
    {
        frames.push(frame);
    }

    // Filter to sync frames only
    let sync_frames: Vec<&Vec<u8>> = frames
        .iter()
        .filter(|f| !f.is_empty() && f[0] == frame_types::AUTOMERGE_SYNC)
        .collect();

    // Should receive multiple sync frames
    // DocHandle mutations coalesce through the changed_tx notification channel,
    // so rapid local mutations may produce fewer sync frames than the number of
    // operations. We just need at least 1 sync frame proving the pipe forwarded it.
    assert!(
        !sync_frames.is_empty(),
        "expected at least 1 sync frame, got 0",
    );

    // All sync frame payloads must be non-trivial (type byte + automerge data)
    for (i, frame) in sync_frames.iter().enumerate() {
        assert!(
            frame.len() > 1,
            "sync frame {} should have payload beyond the type byte",
            i
        );
    }

    // Verify no duplicate frames (coalescing would violate the ordering contract)
    let unique_count = {
        let mut seen = std::collections::HashSet::new();
        sync_frames
            .iter()
            .filter(|f| seen.insert(f.to_vec()))
            .count()
    };
    assert_eq!(
        unique_count,
        sync_frames.len(),
        "pipe should not coalesce or duplicate sync frames"
    );

    // Connect a third full-peer client and verify convergence — this proves
    // the daemon processed all mutations and that the sync traffic the pipe
    // received (in channel order) represents the correct state transitions.
    let client3 = connect::connect(socket_path.clone(), notebook_id.clone(), "test")
        .await
        .unwrap()
        .handle;
    assert!(
        wait_for_session_ready(&client3, SESSION_READY_TIMEOUT).await,
        "third client should reach session-ready state within 2s"
    );
    let cells = client3.get_cells();
    assert_eq!(cells.len(), 3, "third client should see all 3 cells");
    assert_eq!(cells[0].id, "cell-1");
    assert_eq!(cells[1].id, "cell-2");
    assert_eq!(cells[2].id, "cell-3");
    assert_eq!(cells[0].source, "a = 1");
    assert_eq!(cells[1].source, "b = 2");
    assert_eq!(cells[2].source, "c = 3");

    // Shutdown
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// NotebookSync is attach-only: connecting by a UUID that has no resident room
/// and no persisted doc is refused, and must NOT mint a phantom empty room.
/// This is what lets the rejoin trust the daemon instead of guessing with
/// list_rooms, while a recoverable (persisted) untitled notebook still reloads.
#[tokio::test]
async fn test_notebook_sync_refuses_gone_uuid_without_phantom() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    // A UUID the daemon has never seen: not resident, no persisted doc.
    let gone = "00000000-0000-0000-0000-0000000000ff".to_string();
    match connect::connect(socket_path.clone(), gone.clone(), "test").await {
        Err(notebook_sync::SyncError::NotebookUnavailable(ref m))
            if m.contains("no longer available") => {}
        Err(other) => panic!("gone uuid refused with an unexpected error: {other:?}"),
        Ok(_) => {
            panic!("connect to a gone uuid should be refused, but it succeeded (phantom room)")
        }
    }

    // The refusal must not have created a phantom room.
    let rooms = pool_client.list_rooms().await.unwrap();
    assert!(
        !rooms.iter().any(|r| r.notebook_id == gone),
        "refused NotebookSync must not mint a phantom room: {rooms:?}"
    );

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// A NotebookSync notebook_id that is neither a UUID nor an absolute path
/// (a placeholder like "?", a bare filename) is refused. Binding it would
/// resolve against the daemon's cwd and leave a persistent room whose
/// autosave and kernel launches can never succeed.
#[tokio::test]
async fn test_notebook_sync_refuses_relative_notebook_id() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    for notebook_id in ["?", "analysis.ipynb", ""] {
        match connect::connect(socket_path.clone(), notebook_id.to_string(), "test").await {
            Err(notebook_sync::SyncError::NotebookUnavailable(ref m))
                if m.contains("not a notebook UUID or an absolute notebook path") => {}
            Err(other) => {
                panic!("relative id {notebook_id:?} refused with an unexpected error: {other:?}")
            }
            Ok(_) => panic!("relative id {notebook_id:?} should be refused, but it attached"),
        }
    }

    let rooms = pool_client.list_rooms().await.unwrap();
    assert!(
        rooms.is_empty(),
        "refused relative NotebookSync ids must not create rooms: {rooms:?}"
    );

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// A notebook created untitled keeps its UUID when saved. After the daemon is
/// replaced, a client that retained only that UUID must follow the persistent
/// registry binding to the saved path and recover the file-backed room.
#[tokio::test]
async fn test_notebook_sync_uuid_follows_saved_path_across_daemon_restart() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();
    let saved_path = temp_dir.path().join("saved-from-untitled.ipynb");

    let daemon = Daemon::new_for_test(config.clone()).unwrap();
    let mut daemon_handle = tokio::spawn(async move {
        daemon
            .run()
            .await
            .expect("initial saved-path daemon failed");
    });
    let pool_client = PoolClient::new(socket_path.clone());
    assert_running_daemon_ready(
        &pool_client,
        &mut daemon_handle,
        "initial saved-path daemon",
    )
    .await;

    let created = connect::connect_create(socket_path.clone(), create_spec("test"))
        .await
        .expect("untitled notebook should be created");
    let notebook_id = created.info.notebook_id.clone();
    assert_session_ready(&created.handle, "created notebook").await;
    let starter = wait_for_daemon_starter_cell(&created.handle, SESSION_READY_TIMEOUT)
        .await
        .expect("daemon starter cell should arrive");
    created
        .handle
        .update_source(&starter.id, "saved_value = 42")
        .unwrap();
    created.handle.confirm_sync().await.unwrap();

    let save = created
        .handle
        .send_request(NotebookRequest::SaveNotebook {
            format_cells: false,
            path: Some(saved_path.to_string_lossy().into_owned()),
        })
        .await
        .expect("untitled notebook should save");
    assert!(
        matches!(
            save,
            NotebookResponse::NotebookSaved { .. }
                | NotebookResponse::NotebookAlreadyCurrent { .. }
        ),
        "unexpected save response: {save:?}"
    );
    let canonical_saved_path = std::fs::canonicalize(&saved_path).unwrap();
    drop(created);
    stop_daemon_and_transport_for_replacement(&pool_client, &mut daemon_handle, &socket_path).await;

    let restarted =
        Daemon::new_for_test(replacement_config(config, &temp_dir, "saved-path")).unwrap();
    let mut restarted_handle = tokio::spawn(async move {
        restarted
            .run()
            .await
            .expect("replacement saved-path daemon failed");
    });
    let restarted_pool = PoolClient::new(socket_path.clone());
    assert_running_daemon_ready(
        &restarted_pool,
        &mut restarted_handle,
        "replacement saved-path daemon",
    )
    .await;

    let rejoined = connect::connect(socket_path.clone(), notebook_id.clone(), "rejoin")
        .await
        .expect("saved notebook UUID should resolve after daemon restart");
    assert_eq!(rejoined.handle.notebook_id(), notebook_id);
    let rejoined_room = restarted_pool
        .list_rooms()
        .await
        .expect("restarted daemon should list rejoined room")
        .into_iter()
        .find(|room| room.notebook_id == notebook_id)
        .expect("rejoined room should be listed");
    assert_eq!(
        rejoined_room.notebook_path.as_deref(),
        Some(canonical_saved_path.to_string_lossy().as_ref())
    );
    assert_session_ready(&rejoined.handle, "rejoined file-backed notebook").await;
    assert!(
        rejoined
            .handle
            .get_cells()
            .iter()
            .any(|cell| cell.source == "saved_value = 42"),
        "rejoined notebook should retain the saved cell"
    );

    drop(rejoined);
    stop_daemon_and_transport_for_replacement(&restarted_pool, &mut restarted_handle, &socket_path)
        .await;
}

/// UUID recovery must import the saved `.ipynb` when no recovery journal
/// survives. The durable path registry locates content; it never substitutes
/// for loading that content.
#[tokio::test]
async fn test_notebook_sync_uuid_imports_saved_file_without_recovery_journal() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();
    let saved_path = temp_dir.path().join("existing-saved-notebook.ipynb");
    write_test_ipynb(
        &saved_path,
        &[
            ("saved-cell-0", "code", "persisted_value_0 = 0", vec![]),
            ("saved-cell-1", "code", "persisted_value_1 = 1", vec![]),
            ("saved-cell-2", "code", "persisted_value_2 = 2", vec![]),
        ],
    );

    let daemon = Daemon::new_for_test(config.clone()).unwrap();
    let mut daemon_handle = tokio::spawn(async move {
        daemon
            .run()
            .await
            .expect("initial saved-import daemon failed");
    });
    let pool_client = PoolClient::new(socket_path.clone());
    assert_running_daemon_ready(
        &pool_client,
        &mut daemon_handle,
        "initial saved-import daemon",
    )
    .await;

    let opened = connect::connect_open(socket_path.clone(), saved_path.clone(), "open")
        .await
        .expect("saved notebook should open");
    let notebook_id = opened.info.notebook_id.clone();
    assert_session_ready(&opened.handle, "initial saved notebook open").await;
    assert_eq!(opened.handle.get_cells().len(), 3);
    drop(opened);
    stop_daemon_and_transport_for_replacement(&pool_client, &mut daemon_handle, &socket_path).await;

    if config.notebook_docs_dir.exists() {
        std::fs::remove_dir_all(&config.notebook_docs_dir).unwrap();
    }
    std::fs::create_dir_all(&config.notebook_docs_dir).unwrap();

    let restarted =
        Daemon::new_for_test(replacement_config(config, &temp_dir, "no-journal")).unwrap();
    let mut restarted_handle = tokio::spawn(async move {
        restarted
            .run()
            .await
            .expect("replacement saved-import daemon failed");
    });
    let restarted_pool = PoolClient::new(socket_path.clone());
    assert_running_daemon_ready(
        &restarted_pool,
        &mut restarted_handle,
        "replacement saved-import daemon",
    )
    .await;

    let rejoined = connect::connect(socket_path.clone(), notebook_id, "rejoin")
        .await
        .expect("registry-backed UUID should reconnect without a journal");
    assert_session_ready(&rejoined.handle, "registry-only UUID recovery").await;
    let recovered_cells = rejoined.handle.get_cells();
    assert_eq!(recovered_cells.len(), 3);
    assert!(recovered_cells
        .iter()
        .any(|cell| cell.source == "persisted_value_2 = 2"));

    drop(rejoined);
    stop_daemon_and_transport_for_replacement(&restarted_pool, &mut restarted_handle, &socket_path)
        .await;
}

/// A recovery journal is preserved when the last saved `.ipynb` disappears,
/// but file-backed recovery cannot validate/finalize without the source bytes.
/// UUID attach must refuse clearly instead of exposing a disconnected room.
#[tokio::test]
async fn test_notebook_sync_uuid_refuses_journal_without_source_file() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();
    let saved_path = temp_dir.path().join("journal-only-source.ipynb");
    write_test_ipynb(
        &saved_path,
        &[("saved-cell", "code", "saved_value = 1", vec![])],
    );

    let daemon = Daemon::new_for_test(config.clone()).unwrap();
    let mut daemon_handle = tokio::spawn(async move {
        daemon
            .run()
            .await
            .expect("initial missing-source daemon failed");
    });
    let pool_client = PoolClient::new(socket_path.clone());
    assert_running_daemon_ready(
        &pool_client,
        &mut daemon_handle,
        "initial missing-source daemon",
    )
    .await;

    let opened = connect::connect_open(socket_path.clone(), saved_path.clone(), "open")
        .await
        .expect("saved notebook should open");
    let notebook_id = opened.info.notebook_id.clone();
    assert_session_ready(&opened.handle, "journal-only setup").await;
    let cell = opened
        .handle
        .get_cells()
        .into_iter()
        .find(|cell| cell.id == "saved-cell")
        .expect("saved cell should load");
    opened
        .handle
        .update_source(&cell.id, "journal_only_value = 2")
        .unwrap();
    opened.handle.confirm_sync().await.unwrap();
    drop(opened);
    stop_daemon_and_transport_for_replacement(&pool_client, &mut daemon_handle, &socket_path).await;

    let persist_path = config
        .notebook_docs_dir
        .join(notebook_doc::notebook_doc_filename(&notebook_id));
    let journal_path = persist_path.with_extension("recovery");
    assert!(
        journal_path.is_file(),
        "shutdown should flush the recovery journal"
    );
    std::fs::remove_file(&saved_path).unwrap();

    let restarted =
        Daemon::new_for_test(replacement_config(config, &temp_dir, "journal-only")).unwrap();
    let mut restarted_handle = tokio::spawn(async move {
        restarted
            .run()
            .await
            .expect("replacement missing-source daemon failed");
    });
    let restarted_pool = PoolClient::new(socket_path.clone());
    assert_running_daemon_ready(
        &restarted_pool,
        &mut restarted_handle,
        "replacement missing-source daemon",
    )
    .await;

    match connect::connect(socket_path.clone(), notebook_id.clone(), "rejoin").await {
        Err(notebook_sync::SyncError::NotebookUnavailable(ref message))
            if message.contains("saved source file is missing")
                && message.contains("recovery journal was preserved") => {}
        Err(other) => panic!("journal-only UUID returned an unexpected error: {other:?}"),
        Ok(_) => panic!("journal-only UUID should be refused, but it created a room"),
    }
    assert!(
        journal_path.is_file(),
        "refusal must preserve the recovery journal"
    );
    let rooms = restarted_pool.list_rooms().await.unwrap();
    assert!(
        !rooms.iter().any(|room| room.notebook_id == notebook_id),
        "journal-only refusal must not publish a disconnected room: {rooms:?}"
    );

    stop_daemon_and_transport_for_replacement(&restarted_pool, &mut restarted_handle, &socket_path)
        .await;
}

/// A UUID-keyed legacy `.automerge` mirror is not authoritative for a saved
/// notebook. With a registry row and source file but no recovery journal, UUID
/// attach must import the current `.ipynb` rather than silently serve the stale
/// mirror as writable state.
#[tokio::test]
async fn test_notebook_sync_uuid_ignores_stale_mirror_without_recovery_journal() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();
    let saved_path = temp_dir.path().join("mirror-source.ipynb");
    write_test_ipynb(
        &saved_path,
        &[("original-file", "code", "original_file = True", vec![])],
    );

    let daemon = Daemon::new_for_test(config.clone()).unwrap();
    let mut daemon_handle = tokio::spawn(async move {
        daemon
            .run()
            .await
            .expect("initial stale-mirror daemon failed");
    });
    let pool_client = PoolClient::new(socket_path.clone());
    assert_running_daemon_ready(
        &pool_client,
        &mut daemon_handle,
        "initial stale-mirror daemon",
    )
    .await;

    let opened = connect::connect_open(socket_path.clone(), saved_path.clone(), "open")
        .await
        .expect("saved notebook should open");
    let notebook_id = opened.info.notebook_id.clone();
    assert_session_ready(&opened.handle, "stale mirror setup").await;
    drop(opened);
    stop_daemon_and_transport_for_replacement(&pool_client, &mut daemon_handle, &socket_path).await;

    std::fs::create_dir_all(&config.notebook_docs_dir).unwrap();
    let persist_path = config
        .notebook_docs_dir
        .join(notebook_doc::notebook_doc_filename(&notebook_id));
    let journal_path = persist_path.with_extension("recovery");
    if journal_path.exists() {
        std::fs::remove_file(&journal_path).unwrap();
    }

    // Fabricate the exact legacy hazard: an id-keyed Automerge mirror whose
    // content disagrees with the current file, with no causal journal capable
    // of validating it.
    let mut stale_doc =
        notebook_doc::NotebookDoc::new_with_actor(&notebook_id, "stale-mirror-writer");
    stale_doc.add_cell(0, "stale-mirror", "code").unwrap();
    stale_doc
        .update_source("stale-mirror", "stale_mirror = True")
        .unwrap();
    std::fs::write(&persist_path, stale_doc.save()).unwrap();
    assert!(persist_path.is_file());
    assert!(!journal_path.exists());

    write_test_ipynb(
        &saved_path,
        &[("current-file", "code", "current_file = True", vec![])],
    );

    let restarted =
        Daemon::new_for_test(replacement_config(config, &temp_dir, "stale-mirror")).unwrap();
    let mut restarted_handle = tokio::spawn(async move {
        restarted
            .run()
            .await
            .expect("replacement stale-mirror daemon failed");
    });
    let restarted_pool = PoolClient::new(socket_path.clone());
    assert_running_daemon_ready(
        &restarted_pool,
        &mut restarted_handle,
        "replacement stale-mirror daemon",
    )
    .await;

    let rejoined = connect::connect(socket_path.clone(), notebook_id, "rejoin")
        .await
        .expect("registry-backed UUID should import the current source file");
    assert_session_ready(&rejoined.handle, "stale mirror UUID recovery").await;
    let recovered_cells = rejoined.handle.get_cells();
    assert!(
        recovered_cells
            .iter()
            .any(|cell| cell.source == "current_file = True"),
        "UUID recovery should materialize the current .ipynb: {recovered_cells:?}"
    );
    assert!(
        recovered_cells
            .iter()
            .all(|cell| cell.source != "stale_mirror = True"),
        "UUID recovery must not silently serve the stale mirror: {recovered_cells:?}"
    );

    drop(rejoined);
    stop_daemon_and_transport_for_replacement(&restarted_pool, &mut restarted_handle, &socket_path)
        .await;
}

/// A durable UUID-to-path binding is not itself recoverable notebook content.
/// If both the source file and recovery journal are gone after replacement,
/// UUID attach must return the typed gone refusal without creating a phantom.
#[tokio::test]
async fn test_notebook_sync_refuses_stale_registry_path_without_phantom() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();
    let notebook_path = temp_dir.path().join("removed-after-open.ipynb");
    write_test_ipynb(
        &notebook_path,
        &[("saved-cell", "code", "still_here = True", vec![])],
    );

    let daemon = Daemon::new_for_test(config.clone()).unwrap();
    let mut daemon_handle = tokio::spawn(async move {
        daemon
            .run()
            .await
            .expect("initial stale-registry daemon failed");
    });
    let pool_client = PoolClient::new(socket_path.clone());
    assert_running_daemon_ready(
        &pool_client,
        &mut daemon_handle,
        "initial stale-registry daemon",
    )
    .await;

    let opened = connect::connect_open(socket_path.clone(), notebook_path.clone(), "open")
        .await
        .expect("saved notebook should open");
    let notebook_id = opened.info.notebook_id.clone();
    assert_session_ready(&opened.handle, "initial stale-registry setup").await;
    drop(opened);
    stop_daemon_and_transport_for_replacement(&pool_client, &mut daemon_handle, &socket_path).await;

    std::fs::remove_file(&notebook_path).unwrap();
    std::fs::create_dir_all(&config.notebook_docs_dir).unwrap();
    let persist_path = config
        .notebook_docs_dir
        .join(notebook_doc::notebook_doc_filename(&notebook_id));
    let journal_path = persist_path.with_extension("recovery");
    if journal_path.exists() {
        std::fs::remove_file(journal_path).unwrap();
    }
    let mut stale_doc =
        notebook_doc::NotebookDoc::new_with_actor(&notebook_id, "stale-registry-mirror");
    stale_doc.add_cell(0, "stale-cell", "code").unwrap();
    stale_doc
        .update_source("stale-cell", "must_not_be_served = True")
        .unwrap();
    std::fs::write(&persist_path, stale_doc.save()).unwrap();
    assert!(persist_path.is_file());

    let restarted =
        Daemon::new_for_test(replacement_config(config, &temp_dir, "stale-registry")).unwrap();
    let mut restarted_handle = tokio::spawn(async move {
        restarted
            .run()
            .await
            .expect("replacement stale-registry daemon failed");
    });
    let restarted_pool = PoolClient::new(socket_path.clone());
    assert_running_daemon_ready(
        &restarted_pool,
        &mut restarted_handle,
        "replacement stale-registry daemon",
    )
    .await;

    match connect::connect(socket_path.clone(), notebook_id.clone(), "rejoin").await {
        Err(notebook_sync::SyncError::NotebookUnavailable(ref message))
            if message.contains("no longer available") => {}
        Err(other) => panic!("stale registry UUID returned an unexpected error: {other:?}"),
        Ok(_) => panic!("stale registry UUID should be refused, but it created a room"),
    }
    let rooms = restarted_pool.list_rooms().await.unwrap();
    assert!(
        !rooms.iter().any(|room| room.notebook_id == notebook_id),
        "stale registry refusal must not create a phantom room: {rooms:?}"
    );

    stop_daemon_and_transport_for_replacement(&restarted_pool, &mut restarted_handle, &socket_path)
        .await;
}

/// UUID attach must derive the same read-only capability as OpenNotebook.
/// Otherwise reconnecting a read-only file by its stable id silently upgrades
/// the peer from Viewer to Owner.
#[tokio::test]
async fn test_notebook_sync_uuid_attach_preserves_read_only_scope() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();
    let notebook_path = temp_dir.path().join("read-only-reattach.ipynb");
    write_test_ipynb(
        &notebook_path,
        &[("saved-cell", "code", "read_only = True", vec![])],
    );

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });
    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let opened = connect::connect_open(socket_path.clone(), notebook_path.clone(), "open")
        .await
        .expect("saved notebook should open");
    let notebook_id = opened.info.notebook_id.clone();
    assert_session_ready(&opened.handle, "read-only UUID setup").await;

    let original_permissions = std::fs::metadata(&notebook_path).unwrap().permissions();
    let mut permissions = original_permissions.clone();
    permissions.set_readonly(true);
    std::fs::set_permissions(&notebook_path, permissions).unwrap();

    let attached = connect::connect(socket_path, notebook_id, "reattach")
        .await
        .expect("read-only notebook should remain readable by UUID");
    let response = attached
        .handle
        .send_request(NotebookRequest::SaveNotebook {
            format_cells: false,
            path: None,
        })
        .await
        .expect("viewer refusal should be a correlated response");
    assert!(
        matches!(
            response,
            NotebookResponse::Error { ref error }
                if error.contains("not allowed for viewer connections")
        ),
        "UUID attach should retain Viewer scope, got {response:?}"
    );

    std::fs::set_permissions(&notebook_path, original_permissions).unwrap();

    drop(attached);
    drop(opened);
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_pool_size_config_honored() {
    let temp_dir = TempDir::new().unwrap();

    // Write settings.json with custom pool sizes
    let settings_path = temp_dir.path().join("settings.json");
    let settings = serde_json::json!({
        "uv_pool_size": 15,
        "conda_pool_size": 10,
        "pixi_pool_size": 5
    });
    std::fs::write(
        &settings_path,
        serde_json::to_string_pretty(&settings).unwrap(),
    )
    .unwrap();

    // Create a custom legacy Automerge path for this test.
    let automerge_path = temp_dir.path().join("settings.amg");

    // Test 1: Verify that from_json() correctly imports pool sizes during initial migration
    let settings_doc = runtimed_client::settings_doc::SettingsDoc::load_or_create(
        &automerge_path,
        Some(&settings_path),
    );

    assert_eq!(
        settings_doc.get_u64("uv_pool_size"),
        Some(15),
        "UV pool size should be imported from settings.json via from_json()"
    );
    assert_eq!(
        settings_doc.get_u64("conda_pool_size"),
        Some(10),
        "Conda pool size should be imported from settings.json via from_json()"
    );
    assert_eq!(
        settings_doc.get_u64("pixi_pool_size"),
        Some(5),
        "Pixi pool size should be imported from settings.json via from_json()"
    );

    // Test 2: Verify that apply_json_changes() correctly updates pool sizes
    let mut settings_doc2 = runtimed_client::settings_doc::SettingsDoc::new();

    // Initially, pool sizes should have dynamic defaults: base 1, selected env 2.
    assert_eq!(
        settings_doc2.get_all().uv_pool_size,
        2,
        "UV pool should start with default value"
    );
    assert_eq!(
        settings_doc2.get_all().conda_pool_size,
        1,
        "Conda pool should start with default value"
    );
    assert_eq!(
        settings_doc2.get_all().pixi_pool_size,
        1,
        "Pixi pool should start with default value"
    );

    // Apply JSON changes with different values
    let new_settings = serde_json::json!({
        "uv_pool_size": 20,
        "conda_pool_size": 12,
        "pixi_pool_size": 8
    });

    let changed = settings_doc2.apply_json_changes(&new_settings);
    assert!(
        changed,
        "apply_json_changes should return true when pool sizes change"
    );

    assert_eq!(
        settings_doc2.get_u64("uv_pool_size"),
        Some(20),
        "UV pool size should be updated via apply_json_changes()"
    );
    assert_eq!(
        settings_doc2.get_u64("conda_pool_size"),
        Some(12),
        "Conda pool size should be updated via apply_json_changes()"
    );
    assert_eq!(
        settings_doc2.get_u64("pixi_pool_size"),
        Some(8),
        "Pixi pool size should be updated via apply_json_changes()"
    );

    // Test 3: Verify that apply_json_changes() doesn't report changes when values are the same
    let changed_again = settings_doc2.apply_json_changes(&new_settings);
    assert!(
        !changed_again,
        "apply_json_changes should return false when values don't change"
    );
}

#[tokio::test]
async fn stream_blob_spill_is_renderable_by_llm_resolver() {
    use runtimed::blob_store::BlobStore;
    use runtimed::output_store::{create_manifest, DEFAULT_INLINE_THRESHOLD};
    use runtimed_outputs::output_resolver::resolve_cell_outputs_for_llm;

    let dir = tempfile::tempdir().unwrap();
    let store = BlobStore::new(dir.path().to_path_buf());

    let big: String = (0..2_000).map(|i| format!("stdout line {i}\n")).collect();

    let raw = serde_json::json!({
        "output_type": "stream",
        "name": "stdout",
        "text": big.clone(),
    });

    let manifest = create_manifest(&raw, &store, DEFAULT_INLINE_THRESHOLD)
        .await
        .unwrap();
    let manifest_json = manifest.to_json();

    let outputs = resolve_cell_outputs_for_llm(
        &[manifest_json],
        runtimed_outputs::output_resolver::ResolveCtx {
            blob_base_url: Some("http://127.0.0.1:1234"),
            blob_store_path: Some(dir.path()),
            ..Default::default()
        },
    )
    .await;

    assert_eq!(outputs.len(), 1);
    let text = outputs[0].text.as_ref().expect("stream text");
    assert!(text.contains("stdout line 0"));
    assert!(text.contains("stdout line 1999"));
    assert!(text.contains("bytes total"));
}

#[tokio::test]
async fn error_blob_spill_is_renderable_by_llm_resolver() {
    use runtimed::blob_store::BlobStore;
    use runtimed::output_store::{create_manifest, DEFAULT_INLINE_THRESHOLD};
    use runtimed_outputs::output_resolver::resolve_cell_outputs_for_llm;

    let dir = tempfile::tempdir().unwrap();
    let store = BlobStore::new(dir.path().to_path_buf());

    let frames: Vec<String> = (0..500)
        .map(|i| format!("  frame {i} \u{2014} file.py:{i}"))
        .collect();

    let raw = serde_json::json!({
        "output_type": "error",
        "ename": "RecursionError",
        "evalue": "maximum recursion depth exceeded",
        "traceback": frames,
    });

    let manifest = create_manifest(&raw, &store, DEFAULT_INLINE_THRESHOLD)
        .await
        .unwrap();
    let manifest_json = manifest.to_json();

    let outputs = resolve_cell_outputs_for_llm(
        &[manifest_json],
        runtimed_outputs::output_resolver::ResolveCtx {
            blob_base_url: Some("http://127.0.0.1:1234"),
            blob_store_path: Some(dir.path()),
            ..Default::default()
        },
    )
    .await;

    assert_eq!(outputs.len(), 1);
    let out = &outputs[0];
    assert_eq!(out.ename.as_deref(), Some("RecursionError"));
    let tb = out.traceback.as_ref().expect("traceback");
    assert!(tb[0].contains("frame 499"));
    assert!(tb[1].contains("500"));
    assert!(tb[1].contains("traceback frames"));
}

/// Test that creating a notebook with an explicit package manager and dependencies
/// seeds the CRDT metadata correctly. When deps are non-empty, the daemon should
/// also generate a trust signature so auto-launch can proceed.
#[tokio::test]
async fn test_create_notebook_with_deps() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    // Create notebook with conda + two deps
    let result = connect::connect_create(
        socket_path.clone(),
        connect::CreateNotebookSpec {
            package_manager: Some(notebook_protocol::connection::PackageManager::Conda),
            dependencies: vec!["pandas".to_string(), "numpy".to_string()],
            ..create_spec("test")
        },
    )
    .await
    .expect("should create notebook with deps");
    let handle = result.handle;

    assert!(
        wait_for_session_ready(&handle, SESSION_READY_TIMEOUT).await,
        "client should reach session-ready state within {:?}",
        SESSION_READY_TIMEOUT
    );

    // Poll for metadata to arrive via Automerge sync
    let mut meta = handle.get_notebook_metadata();
    let start = std::time::Instant::now();
    while meta.is_none() && start.elapsed() < Duration::from_secs(5) {
        sleep(Duration::from_millis(50)).await;
        meta = handle.get_notebook_metadata();
    }
    let meta = meta.expect("metadata should be present after sync");

    // Conda section should have the two deps
    let conda = meta
        .runt
        .conda
        .as_ref()
        .expect("conda section should be present");
    assert_eq!(
        conda.dependencies,
        vec!["pandas".to_string(), "numpy".to_string()],
        "conda deps should match what was passed at creation"
    );

    // UV section should NOT be present (conda was the explicit manager)
    assert!(
        meta.runt.uv.is_none(),
        "uv section should not be present when conda is the explicit manager"
    );

    // Shutdown
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// Test that creating a notebook with an explicit package manager but no deps
/// still seeds the correct manager section in the CRDT.
#[tokio::test]
async fn test_create_notebook_with_explicit_manager_no_deps() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    // Create notebook with pixi manager, no deps
    let result = connect::connect_create(
        socket_path.clone(),
        connect::CreateNotebookSpec {
            package_manager: Some(notebook_protocol::connection::PackageManager::Pixi),
            ..create_spec("test")
        },
    )
    .await
    .expect("should create notebook with pixi manager");
    let handle = result.handle;

    assert!(
        wait_for_session_ready(&handle, SESSION_READY_TIMEOUT).await,
        "client should reach session-ready state within {:?}",
        SESSION_READY_TIMEOUT
    );

    // Poll for metadata to arrive via Automerge sync
    let mut meta = handle.get_notebook_metadata();
    let start = std::time::Instant::now();
    while meta.is_none() && start.elapsed() < Duration::from_secs(5) {
        sleep(Duration::from_millis(50)).await;
        meta = handle.get_notebook_metadata();
    }
    let meta = meta.expect("metadata should be present after sync");

    // Pixi section should be present with empty deps
    let pixi = meta
        .runt
        .pixi
        .as_ref()
        .expect("pixi section should be present");
    assert!(
        pixi.dependencies.is_empty(),
        "pixi deps should be empty when none were provided"
    );

    // Neither uv nor conda should be present
    assert!(
        meta.runt.uv.is_none(),
        "uv section should not be present when pixi is the explicit manager"
    );
    assert!(
        meta.runt.conda.is_none(),
        "conda section should not be present when pixi is the explicit manager"
    );

    // Shutdown
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// Test that creating a notebook with deps but no explicit package manager
/// uses the daemon default (uv in test config).
#[tokio::test]
async fn test_create_notebook_default_manager_with_deps() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    // Create notebook with deps but no explicit package manager
    let result = connect::connect_create(
        socket_path.clone(),
        connect::CreateNotebookSpec {
            dependencies: vec!["requests".to_string()],
            ..create_spec("test")
        },
    )
    .await
    .expect("should create notebook with default manager + deps");
    let handle = result.handle;

    assert!(
        wait_for_session_ready(&handle, SESSION_READY_TIMEOUT).await,
        "client should reach session-ready state within {:?}",
        SESSION_READY_TIMEOUT
    );

    // Poll for metadata to arrive via Automerge sync
    let mut meta = handle.get_notebook_metadata();
    let start = std::time::Instant::now();
    while meta.is_none() && start.elapsed() < Duration::from_secs(5) {
        sleep(Duration::from_millis(50)).await;
        meta = handle.get_notebook_metadata();
    }
    let meta = meta.expect("metadata should be present after sync");

    // UV section should be present (daemon default for python is uv)
    let uv = meta
        .runt
        .uv
        .as_ref()
        .expect("uv section should be present as the daemon default");
    assert_eq!(
        uv.dependencies,
        vec!["requests".to_string()],
        "uv deps should contain the provided dependency"
    );

    // Conda should not be present since we defaulted to uv
    assert!(
        meta.runt.conda.is_none(),
        "conda section should not be present when defaulting to uv"
    );

    // Shutdown
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// `CreateNotebook` with explicit deps auto-seeds the trusted-package
/// allowlist (the tool call is the consent event). The handshake
/// `needs_trust_approval` must reflect the post-seed trust state so
/// clients reading it don't surface a stale "approval required" banner.
#[tokio::test]
async fn test_create_notebook_with_deps_reports_no_trust_approval_needed() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let result = connect::connect_create(
        socket_path.clone(),
        connect::CreateNotebookSpec {
            dependencies: vec!["scipy".to_string()],
            ..create_spec("test")
        },
    )
    .await
    .expect("create with explicit deps should succeed");

    assert!(
        !result.info.needs_trust_approval,
        "CreateNotebook with explicit deps auto-seeds trust; handshake should report no approval needed"
    );

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// `CreateNotebook` with no deps must report `needs_trust_approval: false`
/// (the trust state resolves to `NoDependencies`). Locks the wire shape
/// for the empty-deps path so a refactor of the create-handshake trust
/// re-evaluation can't silently regress to the pre-fix hardcoded `false`
/// that ignored the actual room state.
#[tokio::test]
async fn test_create_notebook_with_no_deps_reports_no_trust_approval_needed() {
    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let result = connect::connect_create(socket_path.clone(), create_spec("test"))
        .await
        .expect("create with no deps should succeed");

    assert!(
        !result.info.needs_trust_approval,
        "no deps → trust=NoDependencies → handshake reports no approval needed"
    );

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

/// `notebook-sync::connect` clients (runt-mcp, runtimed-py, integration tests)
/// get an auto-heartbeat that fires from `sync_task::run`'s biased select. A
/// quiet but live peer must survive past the daemon's idle_peer_timeout solely
/// on that traffic; otherwise headless MCP and Python sessions regress to the
/// original "kicked after 5 minutes of silence" failure that the desktop hook
/// fixes only for the webview.
#[tokio::test(start_paused = true)]
async fn test_auto_heartbeat_keeps_idle_peer_connected() {
    let temp_dir = TempDir::new().unwrap();
    let mut config = test_config(&temp_dir);
    // Sit just above the 15s default heartbeat interval so the second tick
    // lands in time to reset the deadline.
    config.idle_peer_timeout_ms = Some(20_000);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let result = connect::connect_create(socket_path.clone(), create_spec("heartbeat-peer"))
        .await
        .expect("client should connect");
    let client = result.handle;
    assert_session_ready(&client, "heartbeat client").await;

    // Advance virtual time past the 20s daemon timeout. With heartbeats
    // disabled the deadline would have expired by t=20s; with the auto-
    // heartbeat firing every 15s from sync_task's biased select arm, the
    // peer stays Connected at t=35s.
    tokio::time::advance(Duration::from_secs(35)).await;
    tokio::task::yield_now().await;

    assert_eq!(
        client.status().connection,
        notebook_sync::ConnectionState::Connected,
        "auto-heartbeat should keep the peer Connected past idle_peer_timeout"
    );

    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

// ============================================================================
// Cross-channel file claims (issue #4053)
// ============================================================================

/// Start a daemon whose file-claim registry lives at `claims_dir`, with all
/// other state isolated under a fresh tempdir. Returns the tempdir (keep it
/// alive), the daemon socket path, and the running daemon task.
async fn start_claiming_daemon(
    claims_dir: &std::path::Path,
) -> (TempDir, std::path::PathBuf, tokio::task::JoinHandle<()>) {
    let (temp_dir, socket_path, daemon_handle, _daemon) =
        start_claiming_daemon_with(claims_dir, |_| {}).await;
    (temp_dir, socket_path, daemon_handle)
}

/// `start_claiming_daemon` plus a config hook and the daemon handle, for
/// tests that tune the claim grace or drive `reconcile_file_claims_once`
/// synchronously instead of waiting on the reconciler interval.
async fn start_claiming_daemon_with(
    claims_dir: &std::path::Path,
    tweak: impl FnOnce(&mut DaemonConfig),
) -> (
    TempDir,
    std::path::PathBuf,
    tokio::task::JoinHandle<()>,
    std::sync::Arc<Daemon>,
) {
    let temp_dir = TempDir::new().unwrap();
    let mut config = DaemonConfig {
        file_claims_dir: Some(claims_dir.to_path_buf()),
        ..test_config(&temp_dir)
    };
    tweak(&mut config);
    let socket_path = config.socket_path.clone();
    let daemon = Daemon::new_for_test(config).unwrap();
    let run_daemon = daemon.clone();
    let daemon_handle = tokio::spawn(async move {
        run_daemon.run().await.ok();
    });
    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);
    (temp_dir, socket_path, daemon_handle, daemon)
}

/// Gracefully stop a daemon started by `start_claiming_daemon`.
async fn stop_claiming_daemon(socket: &std::path::Path, handle: tokio::task::JoinHandle<()>) {
    PoolClient::new(socket.to_path_buf()).shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), handle).await;
}

fn foreign_claim_owner(socket: &str, pid: u32) -> runt_workspace::file_claims::FileClaimOwner {
    runt_workspace::file_claims::FileClaimOwner {
        channel: "runt".to_string(),
        socket_path: socket.to_string(),
        pid,
    }
}

/// A second daemon process (different socket) with a live claim on the path
/// refuses the open with the structured `file_active_elsewhere` error,
/// delivered verbatim through the handshake error channel MCP clients read.
#[tokio::test]
async fn test_open_notebook_refused_while_foreign_daemon_claim_is_live() {
    let claims_root = TempDir::new().unwrap();
    let claims_dir = claims_root.path().join("file-claims");

    let (dir_a, socket_a, handle_a) = start_claiming_daemon(&claims_dir).await;
    let (_dir_b, socket_b, handle_b) = start_claiming_daemon(&claims_dir).await;

    let nb_path = dir_a.path().join("claimed.ipynb");
    write_test_ipynb(&nb_path, &[("c1", "code", "x = 1", vec![])]);
    let canonical = std::fs::canonicalize(&nb_path).unwrap();

    // Daemon A opens the file and takes the claim.
    let opened = connect::connect_open(socket_a.clone(), nb_path.clone(), "owner")
        .await
        .expect("daemon A should open the notebook");
    let registry = runt_workspace::file_claims::FileClaimRegistry::at_dir(claims_dir.clone());
    let claim = registry
        .read(&canonical)
        .expect("daemon A should have claimed the path");
    assert_eq!(claim.socket_path, socket_a.to_string_lossy());
    assert_eq!(claim.pid, std::process::id());
    assert_eq!(claim.notebook_id, opened.info.notebook_id);

    // Daemon B (same test process, so the pid is live; different socket, so
    // it is a different daemon) must refuse with the exact structured error.
    let refused = connect::connect_open(socket_b.clone(), nb_path.clone(), "intruder").await;
    let expected = format!(
        "file_active_elsewhere: {} is open in {} (socket {}); connect there or close it first",
        canonical.display(),
        runt_workspace::cache_namespace(),
        socket_a.display(),
    );
    match refused {
        Err(notebook_sync::error::SyncError::Protocol(message)) => {
            assert_eq!(message, expected);
        }
        Err(other) => panic!("expected verbatim file_active_elsewhere refusal, got {other:?}"),
        Ok(_) => panic!("expected refusal, but the open succeeded"),
    }

    // Daemon B did not steal the claim.
    assert_eq!(
        registry.read(&canonical).unwrap().socket_path,
        socket_a.to_string_lossy()
    );

    stop_claiming_daemon(&socket_a, handle_a).await;
    stop_claiming_daemon(&socket_b, handle_b).await;
}

/// A claim whose owner pid is dead is stale: the open reaps it and proceeds.
/// This is the crash-safety path, a crashed daemon must not brick the file.
#[tokio::test]
async fn test_open_notebook_reaps_stale_claim_from_dead_pid() {
    let claims_root = TempDir::new().unwrap();
    let claims_dir = claims_root.path().join("file-claims");
    let (dir_a, socket_a, handle_a) = start_claiming_daemon(&claims_dir).await;

    let nb_path = dir_a.path().join("crashed-owner.ipynb");
    write_test_ipynb(&nb_path, &[("c1", "code", "x = 1", vec![])]);
    let canonical = std::fs::canonicalize(&nb_path).unwrap();

    // Fresh claim from a "crashed daemon": recent refresh, but a pid that
    // cannot exist (u32::MAX exceeds every platform's pid range).
    let registry = runt_workspace::file_claims::FileClaimRegistry::at_dir(claims_dir.clone());
    registry
        .record(
            &canonical,
            &foreign_claim_owner("/tmp/crashed-daemon.sock", u32::MAX),
            "room-of-the-dead",
        )
        .unwrap();

    let opened = connect::connect_open(socket_a.clone(), nb_path.clone(), "survivor")
        .await
        .expect("stale dead-pid claim must not brick the path");
    let claim = registry.read(&canonical).unwrap();
    assert_eq!(claim.socket_path, socket_a.to_string_lossy());
    assert_eq!(claim.notebook_id, opened.info.notebook_id);

    stop_claiming_daemon(&socket_a, handle_a).await;
}

/// A claim outside its refresh window is stale even when its pid is alive:
/// the open reaps it and proceeds. This is the pid-reuse safety net.
#[tokio::test]
async fn test_open_notebook_reaps_stale_claim_past_refresh_window() {
    let claims_root = TempDir::new().unwrap();
    let claims_dir = claims_root.path().join("file-claims");
    let (dir_a, socket_a, handle_a) = start_claiming_daemon(&claims_dir).await;

    let nb_path = dir_a.path().join("expired-owner.ipynb");
    write_test_ipynb(&nb_path, &[("c1", "code", "x = 1", vec![])]);
    let canonical = std::fs::canonicalize(&nb_path).unwrap();

    // Live pid (this test process), lapsed refresh: write the record
    // directly so the timestamp predates the TTL window.
    let registry = runt_workspace::file_claims::FileClaimRegistry::at_dir(claims_dir.clone());
    let expired = runt_workspace::file_claims::FileClaim {
        schema_version: runt_workspace::file_claims::FILE_CLAIM_SCHEMA_VERSION,
        channel: "runt".to_string(),
        socket_path: "/tmp/zombie-daemon.sock".to_string(),
        notebook_id: "room-expired".to_string(),
        pid: std::process::id(),
        path: canonical.to_string_lossy().into_owned(),
        refreshed_at_unix_ms: 0,
    };
    std::fs::create_dir_all(&claims_dir).unwrap();
    std::fs::write(
        registry.claim_file(&canonical),
        serde_json::to_vec_pretty(&expired).unwrap(),
    )
    .unwrap();

    connect::connect_open(socket_a.clone(), nb_path.clone(), "survivor")
        .await
        .expect("expired claim must not brick the path");
    assert_eq!(
        registry.read(&canonical).unwrap().socket_path,
        socket_a.to_string_lossy()
    );

    stop_claiming_daemon(&socket_a, handle_a).await;
}

/// The same daemon reopening a path it already serves refreshes its own
/// claim and never refuses.
#[tokio::test]
async fn test_open_notebook_same_daemon_reopen_refreshes_claim() {
    let claims_root = TempDir::new().unwrap();
    let claims_dir = claims_root.path().join("file-claims");
    let (dir_a, socket_a, handle_a) = start_claiming_daemon(&claims_dir).await;

    let nb_path = dir_a.path().join("reopened.ipynb");
    write_test_ipynb(&nb_path, &[("c1", "code", "x = 1", vec![])]);
    let canonical = std::fs::canonicalize(&nb_path).unwrap();

    let first = connect::connect_open(socket_a.clone(), nb_path.clone(), "first")
        .await
        .expect("first open should succeed");
    let registry = runt_workspace::file_claims::FileClaimRegistry::at_dir(claims_dir.clone());
    let first_claim = registry.read(&canonical).unwrap();

    tokio::time::sleep(Duration::from_millis(10)).await;
    let second = connect::connect_open(socket_a.clone(), nb_path.clone(), "second")
        .await
        .expect("same-daemon reopen must never be refused");
    assert_eq!(second.info.notebook_id, first.info.notebook_id);

    let second_claim = registry.read(&canonical).unwrap();
    assert_eq!(second_claim.socket_path, socket_a.to_string_lossy());
    assert!(
        second_claim.refreshed_at_unix_ms > first_claim.refreshed_at_unix_ms,
        "reopen should refresh the claim lease"
    );

    stop_claiming_daemon(&socket_a, handle_a).await;
}

/// Evicting the room via ShutdownNotebook releases the cache-scoped
/// cross-daemon claim, so a second daemon can open and save the path without
/// any coordination files appearing beside the notebook.
#[tokio::test]
async fn test_notebook_shutdown_releases_claim_for_other_daemons() {
    let claims_root = TempDir::new().unwrap();
    let claims_dir = claims_root.path().join("file-claims");
    let (dir_a, socket_a, handle_a) = start_claiming_daemon(&claims_dir).await;
    let (_dir_b, socket_b, handle_b) = start_claiming_daemon(&claims_dir).await;

    let nb_path = dir_a.path().join("handed-off.ipynb");
    write_test_ipynb(&nb_path, &[("c1", "code", "x = 1", vec![])]);
    let canonical = std::fs::canonicalize(&nb_path).unwrap();
    let marker_path = canonical.with_file_name("handed-off.ipynb.runtlock");

    let opened = connect::connect_open(socket_a.clone(), nb_path.clone(), "owner")
        .await
        .expect("daemon A should open the notebook");
    let notebook_id = opened.info.notebook_id.clone();

    // An explicit save must not stamp coordination state next to user data.
    let save = opened
        .handle
        .send_request(NotebookRequest::SaveNotebook {
            format_cells: false,
            path: None,
        })
        .await
        .expect("save on the owning daemon should succeed");
    assert!(
        matches!(
            save,
            NotebookResponse::NotebookSaved { .. }
                | NotebookResponse::NotebookAlreadyCurrent { .. }
        ),
        "unexpected save response: {save:?}"
    );
    assert!(
        !marker_path.exists(),
        "save must not create an autosave owner marker beside the notebook"
    );
    drop(opened);

    let registry = runt_workspace::file_claims::FileClaimRegistry::at_dir(claims_dir.clone());
    assert!(registry.read(&canonical).is_some());

    // Close the room on daemon A; the shared claim must be released with it.
    let pool_client_a = PoolClient::new(socket_a.clone());
    assert!(pool_client_a
        .shutdown_notebook(&notebook_id)
        .await
        .expect("shutdown_notebook request should succeed"));
    assert!(
        registry.read(&canonical).is_none(),
        "room eviction must release the file claim"
    );
    assert!(
        !marker_path.exists(),
        "room eviction must leave the notebook directory free of lock sidecars"
    );

    // Daemon B can now open the path and save to it.
    let successor = connect::connect_open(socket_b.clone(), nb_path.clone(), "successor")
        .await
        .expect("released claim should allow the other daemon to open");
    assert_eq!(
        registry.read(&canonical).unwrap().socket_path,
        socket_b.to_string_lossy()
    );
    let successor_save = successor
        .handle
        .send_request(NotebookRequest::SaveNotebook {
            format_cells: false,
            path: None,
        })
        .await
        .expect("successor daemon must be able to save after the handoff");
    assert!(
        matches!(
            successor_save,
            NotebookResponse::NotebookSaved { .. }
                | NotebookResponse::NotebookAlreadyCurrent { .. }
        ),
        "unexpected successor save response: {successor_save:?}"
    );
    drop(successor);

    stop_claiming_daemon(&socket_a, handle_a).await;
    stop_claiming_daemon(&socket_b, handle_b).await;
}

/// The NotebookSync handshake with a path-shaped notebook_id passes the
/// same claim gate as OpenNotebook: it acquires the claim when the path
/// is free and is refused (without stealing) while a live foreign daemon
/// claim holds it. Before the gate covered this entry, a path-shaped
/// reconnect created a file-backed room around the guard, and the claim
/// refresh then overwrote the foreign daemon's live claim.
#[tokio::test]
async fn test_notebook_sync_path_handshake_passes_claim_gate() {
    let claims_root = TempDir::new().unwrap();
    let claims_dir = claims_root.path().join("file-claims");
    let (dir_a, socket_a, handle_a) = start_claiming_daemon(&claims_dir).await;
    let (_dir_b, socket_b, handle_b) = start_claiming_daemon(&claims_dir).await;

    let nb_path = dir_a.path().join("sync-attach.ipynb");
    write_test_ipynb(&nb_path, &[("c1", "code", "x = 1", vec![])]);
    let canonical = std::fs::canonicalize(&nb_path).unwrap();
    let registry = runt_workspace::file_claims::FileClaimRegistry::at_dir(claims_dir.clone());

    // Free path: the path-shaped NotebookSync attach takes the claim.
    let attached = connect::connect(
        socket_a.clone(),
        canonical.to_string_lossy().into_owned(),
        "sync-owner",
    )
    .await
    .expect("path-shaped NotebookSync attach should succeed on a free path");
    let claim = registry
        .read(&canonical)
        .expect("path-shaped NotebookSync attach must record a claim");
    assert_eq!(claim.socket_path, socket_a.to_string_lossy());

    // Claimed path: daemon B's path-shaped attach is refused with the
    // structured error and leaves daemon A's claim intact.
    let refused = connect::connect(
        socket_b.clone(),
        canonical.to_string_lossy().into_owned(),
        "sync-intruder",
    )
    .await;
    match refused {
        Err(error) => assert!(
            error.to_string().contains("file_active_elsewhere"),
            "expected structured file_active_elsewhere refusal, got {error}"
        ),
        Ok(_) => panic!("expected refusal, but the attach succeeded"),
    }
    assert_eq!(
        registry.read(&canonical).unwrap().socket_path,
        socket_a.to_string_lossy()
    );

    drop(attached);
    stop_claiming_daemon(&socket_a, handle_a).await;
    stop_claiming_daemon(&socket_b, handle_b).await;
}

/// The claim reconciler renews only this daemon's own registry records.
/// A live foreign claim that appears on a path this daemon actively
/// serves is warned about, never overwritten.
#[tokio::test]
async fn test_claim_reconciler_never_overwrites_live_foreign_claim() {
    let claims_root = TempDir::new().unwrap();
    let claims_dir = claims_root.path().join("file-claims");
    let (dir_a, socket_a, handle_a, daemon_a) =
        start_claiming_daemon_with(&claims_dir, |_| {}).await;

    let nb_path = dir_a.path().join("not-stolen.ipynb");
    write_test_ipynb(&nb_path, &[("c1", "code", "x = 1", vec![])]);
    let canonical = std::fs::canonicalize(&nb_path).unwrap();

    // Keep the connection alive: the room has an active peer, so the
    // reconciler definitely wants the claim.
    let opened = connect::connect_open(socket_a.clone(), nb_path.clone(), "owner")
        .await
        .expect("daemon A should open the notebook");

    // A foreign daemon's live record lands on the path (live pid: this
    // test process). Whatever wrote it, the reconciler must treat the
    // registry as fact and not clobber it.
    let registry = runt_workspace::file_claims::FileClaimRegistry::at_dir(claims_dir.clone());
    registry
        .record(
            &canonical,
            &foreign_claim_owner("/tmp/foreign-live.sock", std::process::id()),
            "room-foreign",
        )
        .unwrap();

    for _ in 0..3 {
        daemon_a.reconcile_file_claims_once().await;
    }
    assert_eq!(
        registry.read(&canonical).unwrap().socket_path,
        "/tmp/foreign-live.sock",
        "reconciler must never overwrite a live foreign claim"
    );

    drop(opened);
    stop_claiming_daemon(&socket_a, handle_a).await;
}

/// Claims follow activity, not room residency: a clean idle room releases its
/// cache-scoped claim after the grace window, another daemon can then take the
/// path, and reconnecting
/// through the first daemon's still-resident room is refused with the
/// structured error while the foreign claim is live.
#[tokio::test]
async fn test_idle_clean_room_releases_claim_and_hands_off() {
    let claims_root = TempDir::new().unwrap();
    let claims_dir = claims_root.path().join("file-claims");
    let (dir_a, socket_a, handle_a, daemon_a) = start_claiming_daemon_with(&claims_dir, |config| {
        config.file_claim_release_grace_ms = Some(50);
    })
    .await;
    let (_dir_b, socket_b, handle_b) = start_claiming_daemon(&claims_dir).await;

    let nb_path = dir_a.path().join("idle-handoff.ipynb");
    write_test_ipynb(&nb_path, &[("c1", "code", "x = 1", vec![])]);
    let canonical = std::fs::canonicalize(&nb_path).unwrap();
    let marker_path = canonical.with_file_name("idle-handoff.ipynb.runtlock");
    let registry = runt_workspace::file_claims::FileClaimRegistry::at_dir(claims_dir.clone());

    let opened = connect::connect_open(socket_a.clone(), nb_path.clone(), "owner")
        .await
        .expect("daemon A should open the notebook");
    assert!(registry.read(&canonical).is_some());
    drop(opened);

    // Poll the reconciler until the claim releases. Peer-disconnect
    // accounting, the disconnect teardown (which stamps the room as
    // settled after its final save), and the idle grace are all
    // asynchronous; each pass re-evaluates the room.
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    loop {
        daemon_a.reconcile_file_claims_once().await;
        if registry.read(&canonical).is_none() {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "idle clean room must release its claim after the grace window"
        );
        sleep(Duration::from_millis(25)).await;
    }
    assert!(
        !marker_path.exists(),
        "idle release must leave the notebook directory free of lock sidecars"
    );

    // Daemon B takes the freed path.
    let successor = connect::connect_open(socket_b.clone(), nb_path.clone(), "successor")
        .await
        .expect("released claim should allow the other daemon to open");
    assert_eq!(
        registry.read(&canonical).unwrap().socket_path,
        socket_b.to_string_lossy()
    );

    // Daemon A's room is still resident, but residency no longer grants
    // the path: reopening through A re-acquires via the gate and is
    // refused while B's claim is live.
    let refused = connect::connect_open(socket_a.clone(), nb_path.clone(), "stale-owner").await;
    match refused {
        Err(notebook_sync::error::SyncError::Protocol(message)) => assert!(
            message.contains("file_active_elsewhere"),
            "expected structured refusal, got {message}"
        ),
        Err(other) => panic!("expected file_active_elsewhere refusal, got {other:?}"),
        Ok(_) => panic!("expected refusal, but the reopen succeeded"),
    }
    assert_eq!(
        registry.read(&canonical).unwrap().socket_path,
        socket_b.to_string_lossy(),
        "refused reopen must not clobber the successor's claim"
    );

    drop(successor);
    stop_claiming_daemon(&socket_a, handle_a).await;
    stop_claiming_daemon(&socket_b, handle_b).await;
}

/// After an idle release, a reconnect through the same daemon re-acquires
/// the claim (no foreign claim in the way), and a room with a connected
/// peer never releases its claim no matter how many grace windows pass.
#[tokio::test]
async fn test_released_claim_reacquired_on_reconnect_and_held_under_peers() {
    let claims_root = TempDir::new().unwrap();
    let claims_dir = claims_root.path().join("file-claims");
    let (dir_a, socket_a, handle_a, daemon_a) = start_claiming_daemon_with(&claims_dir, |config| {
        config.file_claim_release_grace_ms = Some(50);
    })
    .await;

    let nb_path = dir_a.path().join("rejoin.ipynb");
    write_test_ipynb(&nb_path, &[("c1", "code", "x = 1", vec![])]);
    let canonical = std::fs::canonicalize(&nb_path).unwrap();
    let registry = runt_workspace::file_claims::FileClaimRegistry::at_dir(claims_dir.clone());

    let opened = connect::connect_open(socket_a.clone(), nb_path.clone(), "owner")
        .await
        .expect("daemon A should open the notebook");
    drop(opened);

    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    loop {
        daemon_a.reconcile_file_claims_once().await;
        if registry.read(&canonical).is_none() {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "idle clean room must release its claim after the grace window"
        );
        sleep(Duration::from_millis(25)).await;
    }

    // Reconnect through the same daemon: the gate re-acquires the claim
    // for the still-resident room.
    let rejoined = connect::connect_open(socket_a.clone(), nb_path.clone(), "rejoiner")
        .await
        .expect("reconnect must re-acquire a released claim");
    let claim = registry
        .read(&canonical)
        .expect("reconnect must write the claim back");
    assert_eq!(claim.socket_path, socket_a.to_string_lossy());

    // With the peer connected, grace windows elapse without releasing.
    for _ in 0..4 {
        sleep(Duration::from_millis(60)).await;
        daemon_a.reconcile_file_claims_once().await;
        assert!(
            registry.read(&canonical).is_some(),
            "a room with connected peers must keep its claim"
        );
    }

    drop(rejoined);
    stop_claiming_daemon(&socket_a, handle_a).await;
}

// ============================================================================
// EnvironmentHost lease & HostManaged conda handover
// ============================================================================

#[tokio::test]
async fn test_environment_host_lease_and_conda_first_precedence() {
    use notebook_protocol::connection::{
        EnvironmentHostCondaMode, EnvironmentHostProjectFileOrder,
    };
    use runtime_doc::{ProjectContext, ProjectFileKind};
    use runtimed_client::environment_host::{EnvironmentHostOptions, EnvironmentHostRegistration};

    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let project_dir = temp_dir.path().join("project");
    std::fs::create_dir_all(&project_dir).unwrap();
    std::fs::write(
        project_dir.join("pyproject.toml"),
        "[project]\nname = \"demo\"\ndependencies = [\"numpy\"]\n",
    )
    .unwrap();
    std::fs::write(project_dir.join("uv.lock"), "version = 1\n").unwrap();
    std::fs::write(
        project_dir.join("environment.yml"),
        "name: demo-conda\nchannels:\n  - conda-forge\ndependencies:\n  - python=3.11\n",
    )
    .unwrap();
    let nb_path = project_dir.join("analysis.ipynb");
    write_test_ipynb(&nb_path, &[("c1", "code", "1 + 1", vec![])]);

    let opened = connect::connect_open(socket_path.clone(), nb_path.clone(), "tester")
        .await
        .expect("open should succeed");
    let handle = opened.handle;
    assert!(wait_for_session_ready(&handle, SESSION_READY_TIMEOUT).await);

    // Without a lease, Default order picks pyproject.toml and host_managed is false.
    let initial = wait_for_runtime_state(&handle, |s| {
        matches!(
            s.project_context,
            ProjectContext::Detected {
                ref project_file,
                ..
            } if project_file.kind == ProjectFileKind::PyprojectToml
        )
    })
    .await;
    assert!(!initial.host_managed);
    match &initial.project_context {
        ProjectContext::Detected { project_file, .. } => {
            assert_eq!(project_file.kind, ProjectFileKind::PyprojectToml);
        }
        other => panic!("expected Detected, got {other:?}"),
    }
    assert!(initial.project_alternative_files.is_empty());

    // Open HostManaged + CondaFirst lease: host_managed flips true and environment.yml wins.
    let lease = EnvironmentHostRegistration::open(
        &socket_path,
        EnvironmentHostOptions {
            conda_mode: EnvironmentHostCondaMode::HostManaged,
            project_file_order: EnvironmentHostProjectFileOrder::CondaFirst,
        },
    )
    .await
    .unwrap()
    .expect("daemon must accept EnvironmentHost lease");

    let managed = wait_for_runtime_state(&handle, |s| {
        s.host_managed
            && matches!(
                s.project_context,
                ProjectContext::Detected {
                    ref project_file,
                    ..
                } if project_file.kind == ProjectFileKind::EnvironmentYml
            )
    })
    .await;
    assert!(managed.host_managed);
    match &managed.project_context {
        ProjectContext::Detected { project_file, .. } => {
            assert_eq!(project_file.kind, ProjectFileKind::EnvironmentYml);
        }
        other => panic!("expected Detected EnvironmentYml, got {other:?}"),
    }
    assert_eq!(
        managed.project_alternative_files,
        vec!["pyproject.toml".to_string(), "uv.lock".to_string()]
    );

    // Closing the lease restores Standalone / Default.
    lease.close().await.unwrap();
    let restored = wait_for_runtime_state(&handle, |s| {
        !s.host_managed
            && matches!(
                s.project_context,
                ProjectContext::Detected {
                    ref project_file,
                    ..
                } if project_file.kind == ProjectFileKind::PyprojectToml
            )
    })
    .await;
    assert!(!restored.host_managed);
    assert!(restored.project_alternative_files.is_empty());

    drop(handle);
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_host_managed_conda_handover_states_and_refusals() {
    use notebook_protocol::connection::{
        EnvironmentHostCondaMode, EnvironmentHostProjectFileOrder,
    };
    use runtime_doc::KernelErrorReason;
    use runtimed_client::environment_host::{EnvironmentHostOptions, EnvironmentHostRegistration};

    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let lease = EnvironmentHostRegistration::open(
        &socket_path,
        EnvironmentHostOptions {
            conda_mode: EnvironmentHostCondaMode::HostManaged,
            project_file_order: EnvironmentHostProjectFileOrder::CondaFirst,
        },
    )
    .await
    .unwrap()
    .expect("daemon must accept EnvironmentHost lease");

    // 1. Plain notebook with no project file and no inline metadata -> HostCondaSetupRequired.
    let plain_dir = temp_dir.path().join("plain-workspace");
    std::fs::create_dir_all(&plain_dir).unwrap();
    let plain_nb = plain_dir.join("plain.ipynb");
    write_test_ipynb(&plain_nb, &[("c1", "code", "x = 1", vec![])]);

    let opened_plain = connect::connect_open(socket_path.clone(), plain_nb, "tester")
        .await
        .unwrap();
    let plain_handle = opened_plain.handle;
    assert!(wait_for_session_ready(&plain_handle, SESSION_READY_TIMEOUT).await);

    let _ = plain_handle
        .send_request(NotebookRequest::LaunchKernel {
            kernel_type: "python".to_string(),
            env_source: LaunchSpec::Auto,
            notebook_path: None,
        })
        .await
        .unwrap();

    let plain_state = wait_for_runtime_state(&plain_handle, |s| {
        s.kernel.lifecycle == RuntimeLifecycle::Error
            && s.kernel.error_reason.as_deref()
                == Some(KernelErrorReason::HostCondaSetupRequired.as_str())
    })
    .await;
    assert_eq!(
        plain_state.kernel.error_reason.as_deref(),
        Some(KernelErrorReason::HostCondaSetupRequired.as_str())
    );
    let plain_payload = plain_state
        .kernel
        .error_payload
        .expect("HostCondaSetupRequired must carry structured payload");
    assert_eq!(
        plain_payload
            .working_directory
            .as_deref()
            .map(|p| std::fs::canonicalize(p).unwrap()),
        Some(std::fs::canonicalize(&plain_dir).unwrap())
    );
    drop(plain_handle);

    // An untitled notebook has no file, so its working directory is the target.
    let untitled = connect::connect_create(
        socket_path.clone(),
        connect::CreateNotebookSpec {
            working_dir: Some(plain_dir.clone()),
            ..create_spec("tester")
        },
    )
    .await
    .unwrap()
    .handle;
    assert!(wait_for_session_ready(&untitled, SESSION_READY_TIMEOUT).await);
    let _ = untitled
        .send_request(NotebookRequest::LaunchKernel {
            kernel_type: "python".to_string(),
            env_source: LaunchSpec::Auto,
            notebook_path: None,
        })
        .await
        .unwrap();
    let untitled_state =
        wait_for_runtime_state(&untitled, |s| s.kernel.error_payload.is_some()).await;
    assert_eq!(
        untitled_state
            .kernel
            .error_payload
            .and_then(|payload| payload.working_directory)
            .map(|p| std::fs::canonicalize(p).unwrap()),
        Some(std::fs::canonicalize(&plain_dir).unwrap())
    );
    drop(untitled);

    // 2. Notebook with inline conda deps -> CondaHostManaged (and never invokes rattler).
    let inline_dir = temp_dir.path().join("inline-conda");
    std::fs::create_dir_all(&inline_dir).unwrap();
    let inline_nb = inline_dir.join("inline.ipynb");
    let inline_json = serde_json::json!({
        "nbformat": 4,
        "nbformat_minor": 5,
        "metadata": {
            "kernelspec": { "display_name": "Python 3", "language": "python", "name": "python3" },
            "runt": {
                "schema_version": "1",
                "conda": { "dependencies": ["numpy"], "channels": ["conda-forge"], "python": "3.11" }
            }
        },
        "cells": []
    });
    std::fs::write(
        &inline_nb,
        serde_json::to_string_pretty(&inline_json).unwrap(),
    )
    .unwrap();

    let opened_inline = connect::connect_open(socket_path.clone(), inline_nb, "tester")
        .await
        .unwrap();
    let inline_handle = opened_inline.handle;
    assert!(wait_for_session_ready(&inline_handle, SESSION_READY_TIMEOUT).await);
    let _ = inline_handle
        .send_request(NotebookRequest::ApproveTrust {
            observed_heads: None,
            include_pep723: false,
            reviewed_pep723_dependencies: None,
        })
        .await
        .unwrap();

    let _ = inline_handle
        .send_request(NotebookRequest::LaunchKernel {
            kernel_type: "python".to_string(),
            env_source: LaunchSpec::Auto,
            notebook_path: None,
        })
        .await
        .unwrap();

    let inline_state = wait_for_runtime_state(&inline_handle, |s| {
        s.kernel.lifecycle == RuntimeLifecycle::Error
            && s.kernel.error_reason.as_deref()
                == Some(KernelErrorReason::CondaHostManaged.as_str())
    })
    .await;
    assert_eq!(
        inline_state.kernel.error_reason.as_deref(),
        Some(KernelErrorReason::CondaHostManaged.as_str())
    );
    let inline_payload = inline_state.kernel.error_payload.unwrap();
    assert_eq!(inline_payload.dependencies, Some(vec!["numpy".to_string()]));
    assert_eq!(
        inline_payload.channels,
        Some(vec!["conda-forge".to_string()])
    );
    assert_eq!(inline_payload.python.as_deref(), Some("3.11"));
    drop(inline_handle);

    // 3. environment.yml with missing prefix -> CondaEnvYmlMissing with structured payload.
    let yml_missing_dir = temp_dir.path().join("yml-missing");
    std::fs::create_dir_all(&yml_missing_dir).unwrap();
    let missing_prefix = yml_missing_dir.join("missing-prefix");
    std::fs::write(
        yml_missing_dir.join("environment.yml"),
        format!(
            "name: missing-env\nprefix: {}\nchannels:\n  - conda-forge\ndependencies:\n  - python=3.11\n  - pandas\n",
            missing_prefix.display()
        ),
    )
    .unwrap();
    let yml_nb = yml_missing_dir.join("env.ipynb");
    write_test_ipynb(&yml_nb, &[("c1", "code", "import pandas", vec![])]);

    let opened_yml = connect::connect_open(socket_path.clone(), yml_nb, "tester")
        .await
        .unwrap();
    let yml_handle = opened_yml.handle;
    assert!(wait_for_session_ready(&yml_handle, SESSION_READY_TIMEOUT).await);
    let _ = yml_handle
        .send_request(NotebookRequest::ApproveProjectTrust {
            directory: yml_missing_dir.display().to_string(),
        })
        .await
        .unwrap();
    let _ = yml_handle
        .send_request(NotebookRequest::LaunchKernel {
            kernel_type: "python".to_string(),
            env_source: LaunchSpec::Auto,
            notebook_path: None,
        })
        .await
        .unwrap();

    let yml_state = wait_for_runtime_state(&yml_handle, |s| {
        s.kernel.lifecycle == RuntimeLifecycle::Error
            && s.kernel.error_reason.as_deref()
                == Some(KernelErrorReason::CondaEnvYmlMissing.as_str())
    })
    .await;
    let yml_payload = yml_state
        .kernel
        .error_payload
        .expect("CondaEnvYmlMissing must carry structured payload");
    assert_eq!(yml_payload.env_name.as_deref(), Some("missing-env"));
    assert!(yml_payload.yml_path.is_some());
    assert!(yml_payload.prefix.is_some());
    assert_eq!(yml_payload.channels, Some(vec!["conda-forge".to_string()]));
    assert_eq!(
        yml_payload.dependencies,
        Some(vec!["python 3.11.*".to_string(), "pandas".to_string()])
    );
    drop(yml_handle);

    // 4. environment.yml prefix exists on disk without ipykernel -> MissingIpykernel.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        let ipy_dir = temp_dir.path().join("yml-no-ipykernel");
        let fake_prefix = ipy_dir.join("conda-prefix");
        std::fs::create_dir_all(fake_prefix.join("bin")).unwrap();
        let fake_python = fake_prefix.join("bin").join("python");
        std::fs::write(
            &fake_python,
            "#!/bin/sh\necho '{\"purelib\":\"/tmp/site-packages\",\"import_ok\":false,\"error\":\"ModuleNotFoundError: No module named ipykernel\"}'\n",
        )
        .unwrap();
        let mut perms = std::fs::metadata(&fake_python).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&fake_python, perms).unwrap();

        std::fs::write(
            ipy_dir.join("environment.yml"),
            format!(
                "name: no-ipy\nprefix: {}\nchannels:\n  - conda-forge\ndependencies:\n  - numpy\n",
                fake_prefix.display()
            ),
        )
        .unwrap();
        let ipy_nb = ipy_dir.join("no_ipy.ipynb");
        write_test_ipynb(&ipy_nb, &[("c1", "code", "1 + 1", vec![])]);

        let opened_ipy = connect::connect_open(socket_path.clone(), ipy_nb, "tester")
            .await
            .unwrap();
        let ipy_handle = opened_ipy.handle;
        assert!(wait_for_session_ready(&ipy_handle, SESSION_READY_TIMEOUT).await);
        let _ = ipy_handle
            .send_request(NotebookRequest::ApproveProjectTrust {
                directory: ipy_dir.display().to_string(),
            })
            .await
            .unwrap();
        let _ = ipy_handle
            .send_request(NotebookRequest::LaunchKernel {
                kernel_type: "python".to_string(),
                env_source: LaunchSpec::Auto,
                notebook_path: None,
            })
            .await
            .unwrap();

        let ipy_state = wait_for_runtime_state(&ipy_handle, |s| {
            s.kernel.lifecycle == RuntimeLifecycle::Error
                && s.kernel.error_reason.as_deref()
                    == Some(KernelErrorReason::MissingIpykernel.as_str())
        })
        .await;
        let ipy_payload = ipy_state
            .kernel
            .error_payload
            .expect("MissingIpykernel must carry structured payload");
        assert_eq!(ipy_payload.env_source.as_deref(), Some("conda:env_yml"));
        assert!(ipy_payload.yml_path.is_some());
        assert_eq!(
            ipy_payload
                .prefix
                .as_deref()
                .map(|p| std::fs::canonicalize(p).unwrap()),
            Some(std::fs::canonicalize(&fake_prefix).unwrap())
        );
        drop(ipy_handle);
    }

    // 5. environment.yml env exists but its Python violates the pin -> the
    //    host must rebuild, so hand over with CondaEnvYmlMissing instead of a
    //    dead-end prepare failure the notebook cannot fix.
    #[cfg(unix)]
    {
        let mismatch_dir = temp_dir.path().join("yml-python-mismatch");
        let mismatch_prefix = mismatch_dir.join("conda-prefix");
        std::fs::create_dir_all(mismatch_prefix.join("bin")).unwrap();
        std::fs::create_dir_all(mismatch_prefix.join("conda-meta")).unwrap();
        std::fs::write(mismatch_prefix.join("bin").join("python"), "#!/bin/sh\n").unwrap();
        std::fs::write(
            mismatch_prefix
                .join("conda-meta")
                .join("python-3.12.1-h0_0.json"),
            "{}",
        )
        .unwrap();
        std::fs::write(
            mismatch_dir.join("environment.yml"),
            format!(
                "name: mismatch\nprefix: {}\nchannels:\n  - conda-forge\ndependencies:\n  - python=3.11\n",
                mismatch_prefix.display()
            ),
        )
        .unwrap();
        let mismatch_nb = mismatch_dir.join("mismatch.ipynb");
        write_test_ipynb(&mismatch_nb, &[("c1", "code", "1 + 1", vec![])]);

        let opened_mismatch = connect::connect_open(socket_path.clone(), mismatch_nb, "tester")
            .await
            .unwrap();
        let mismatch_handle = opened_mismatch.handle;
        assert!(wait_for_session_ready(&mismatch_handle, SESSION_READY_TIMEOUT).await);
        let _ = mismatch_handle
            .send_request(NotebookRequest::ApproveProjectTrust {
                directory: mismatch_dir.display().to_string(),
            })
            .await
            .unwrap();
        let _ = mismatch_handle
            .send_request(NotebookRequest::LaunchKernel {
                kernel_type: "python".to_string(),
                env_source: LaunchSpec::Auto,
                notebook_path: None,
            })
            .await
            .unwrap();

        let mismatch_state = wait_for_runtime_state(&mismatch_handle, |s| {
            s.kernel.lifecycle == RuntimeLifecycle::Error
                && s.kernel.error_reason.as_deref()
                    == Some(KernelErrorReason::CondaEnvYmlMissing.as_str())
        })
        .await;
        let mismatch_payload = mismatch_state
            .kernel
            .error_payload
            .expect("python mismatch must carry structured payload");
        assert_eq!(
            mismatch_payload
                .prefix
                .as_deref()
                .map(|p| std::fs::canonicalize(p).unwrap()),
            Some(std::fs::canonicalize(&mismatch_prefix).unwrap())
        );
        assert_eq!(mismatch_payload.python.as_deref(), Some("3.11.*"));
        drop(mismatch_handle);
    }

    lease.close().await.unwrap();
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_environment_host_grace_window_delays_conda_pool_warming() {
    use notebook_protocol::connection::{
        EnvironmentHostCondaMode, EnvironmentHostProjectFileOrder,
    };
    use runtimed_client::environment_host::{EnvironmentHostOptions, EnvironmentHostRegistration};

    let temp_dir = TempDir::new().unwrap();
    let mut config = test_config(&temp_dir);
    config.conda_pool_size = 1;
    // Long enough that a slow daemon start still leaves the window open.
    config.environment_host_grace_secs = 60;
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    // Connect a HostManaged lease inside the grace window.
    let lease = EnvironmentHostRegistration::open(
        &socket_path,
        EnvironmentHostOptions {
            conda_mode: EnvironmentHostCondaMode::HostManaged,
            project_file_order: EnvironmentHostProjectFileOrder::CondaFirst,
        },
    )
    .await
    .unwrap()
    .expect("daemon must accept EnvironmentHost lease");

    // Pool status must keep conda target/available at 0 even though conda_pool_size was 1.
    let pool_state = pool_client.status().await.unwrap();
    assert_eq!(pool_state.conda.pool_size, 0);
    assert_eq!(pool_state.conda.available, 0);
    assert_eq!(pool_state.conda.warming, 0);

    lease.close().await.unwrap();
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}

#[tokio::test]
async fn test_host_managed_auto_scoped_uv_does_not_route_to_conda() {
    use notebook_protocol::connection::{
        EnvironmentHostCondaMode, EnvironmentHostProjectFileOrder, PackageManager,
    };
    use runtime_doc::KernelErrorReason;
    use runtimed_client::environment_host::{EnvironmentHostOptions, EnvironmentHostRegistration};

    let temp_dir = TempDir::new().unwrap();
    let config = test_config(&temp_dir);
    let socket_path = config.socket_path.clone();

    let daemon = Daemon::new_for_test(config).unwrap();
    let daemon_handle = tokio::spawn(async move {
        daemon.run().await.ok();
    });

    let pool_client = PoolClient::new(socket_path.clone());
    assert!(wait_for_daemon(&pool_client).await);

    let lease = EnvironmentHostRegistration::open(
        &socket_path,
        EnvironmentHostOptions {
            conda_mode: EnvironmentHostCondaMode::HostManaged,
            project_file_order: EnvironmentHostProjectFileOrder::CondaFirst,
        },
    )
    .await
    .unwrap()
    .expect("daemon must accept EnvironmentHost lease");

    let plain_dir = temp_dir.path().join("uv-scoped");
    std::fs::create_dir_all(&plain_dir).unwrap();
    let nb_path = plain_dir.join("uv.ipynb");
    write_test_ipynb(&nb_path, &[("c1", "code", "1 + 1", vec![])]);

    let opened = connect::connect_open(socket_path.clone(), nb_path, "tester")
        .await
        .unwrap();
    let handle = opened.handle;
    assert!(wait_for_session_ready(&handle, SESSION_READY_TIMEOUT).await);

    let _ = handle
        .send_request(NotebookRequest::LaunchKernel {
            kernel_type: "python".to_string(),
            env_source: LaunchSpec::AutoScoped(PackageManager::Uv),
            notebook_path: None,
        })
        .await
        .unwrap();

    let state = wait_for_runtime_state(&handle, |s| {
        matches!(
            s.kernel.lifecycle,
            RuntimeLifecycle::Running(_) | RuntimeLifecycle::Error
        )
    })
    .await;
    assert_ne!(
        state.kernel.error_reason.as_deref(),
        Some(KernelErrorReason::HostCondaSetupRequired.as_str())
    );
    assert_ne!(state.kernel.env_source, "conda:prewarmed");

    drop(handle);
    lease.close().await.unwrap();
    pool_client.shutdown().await.ok();
    let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
}
