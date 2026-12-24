//! Pool daemon server implementation.
//!
//! The daemon manages prewarmed environment pools and handles requests from
//! notebook windows via IPC (Unix domain sockets on Unix, named pipes on Windows).

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Weak};
use std::time::Instant;

use anyhow::Context;
use notify_debouncer_mini::DebounceEventResult;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{Mutex, Notify};
use tracing::{debug, error, info, warn};

#[cfg(unix)]
use tokio::net::UnixListener;

#[cfg(windows)]
use tokio::net::windows::named_pipe::ServerOptions;

use tokio::sync::RwLock;

use crate::async_outcome::{await_result_with_timeout, TimedResult};
use crate::blob_server;
use crate::blob_store::BlobStore;
use crate::notebook_registry::NotebookRegistry;
use crate::notebook_sync_server::{NotebookRooms, RoomRegistry};
use crate::paths::{default_cache_dir, default_socket_path, pool_env_root};
use crate::protocol::{Request, Response};
use crate::settings_doc::{SettingsDoc, SyncedSettings};
use crate::singleton::{DaemonLock, DaemonLockError};
use crate::task_supervisor::{spawn_best_effort, spawn_supervised};
use crate::trusted_packages::{log_store_unavailable, TrustedPackageStore};
use crate::{default_blob_store_dir, is_pool_env_dir, is_within_cache_dir, EnvType, PooledEnv};
use notebook_protocol::connection::{self, Handshake};

fn existing_file_allows_write(path: &Path) -> bool {
    match std::fs::metadata(path) {
        Ok(metadata) if metadata.permissions().readonly() => return false,
        Ok(_) => {}
        Err(_) => return false,
    }
    #[cfg(unix)]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;

        let Ok(path) = CString::new(path.as_os_str().as_bytes()) else {
            return false;
        };
        // SAFETY: `path` is a valid NUL-terminated C string created from the
        // OS path bytes above. `access` does not retain it.
        unsafe { libc::access(path.as_ptr(), libc::W_OK) == 0 }
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn local_connection_scope_for_path(path: Option<&Path>) -> nteract_identity::ConnectionScope {
    match path {
        Some(path) if path.is_file() && !existing_file_allows_write(path) => {
            nteract_identity::ConnectionScope::Viewer
        }
        _ => nteract_identity::ConnectionScope::Owner,
    }
}

fn registry_binding_has_source_file(source_path: &Path) -> bool {
    source_path.is_file()
}

// UUID attach must recognize the authoritative journal even when process exit
// prevented the legacy debounced snapshot from being written. An empty or
// corrupt journal is not evidence that a notebook can be recovered.
async fn has_recoverable_notebook_state(persist_path: &Path, id: uuid::Uuid) -> bool {
    use crate::notebook_sync_server::recovery::{RecoveryJournal, RecoveryLatestOutcome};

    let persist_path = persist_path.to_owned();
    tokio::task::spawn_blocking(move || {
        if persist_path.is_file() {
            return true;
        }
        let journal = RecoveryJournal::new(persist_path.with_extension("recovery"));
        match journal.latest_record() {
            Ok(RecoveryLatestOutcome::Recovered(recovered)) => {
                recovered.record.manifest.notebook_id == id
                    // Saved notebooks must enter through the registry branch,
                    // which checks their source file and cross-daemon claim.
                    && recovered.record.manifest.canonical_path.is_none()
            }
            Ok(RecoveryLatestOutcome::Unavailable { .. }) => false,
            Err(error) => {
                warn!("[runtimed] Cannot inspect recovery journal for {id}: {error}");
                false
            }
        }
    })
    .await
    .unwrap_or_else(|error| {
        warn!("[runtimed] Recovery admission task failed for {id}: {error}");
        false
    })
}

/// Configuration for the pool daemon.
#[derive(Debug, Clone)]
pub struct DaemonConfig {
    /// Socket path for the unified IPC socket.
    pub socket_path: PathBuf,
    /// Cache directory for environments.
    pub cache_dir: PathBuf,
    /// Directory for the content-addressed blob store.
    pub blob_store_dir: PathBuf,
    /// Directory for durable execution result records.
    pub execution_store_dir: PathBuf,
    /// Directory for persisted notebook Automerge documents.
    pub notebook_docs_dir: PathBuf,
    /// SQLite database storing package names the user has approved before.
    pub trusted_packages_db_path: PathBuf,
    /// SQLite database mapping canonical notebook paths to stable notebook ids.
    pub notebook_registry_db_path: PathBuf,
    /// Target number of UV environments to maintain.
    pub uv_pool_size: usize,
    /// Target number of Conda environments to maintain.
    pub conda_pool_size: usize,
    /// Target number of Pixi environments to maintain.
    pub pixi_pool_size: usize,
    /// Maximum age (in seconds) before an environment is considered stale.
    pub max_age_secs: u64,
    /// Optional custom directory for lock files (used in tests).
    pub lock_dir: Option<PathBuf>,
    /// Override for room eviction delay (milliseconds). Used in tests.
    /// If None, uses the user's `keep_alive_secs` setting.
    pub room_eviction_delay_ms: Option<u64>,
    /// Override for idle peer timeout (milliseconds).
    /// If None: 300s production, 30s when `room_eviction_delay_ms` is set.
    pub idle_peer_timeout_ms: Option<u64>,
    /// Maximum age (in seconds) for content-addressed cached environments.
    /// Environments older than this are evicted by the GC loop.
    pub env_cache_max_age_secs: u64,
    /// Maximum number of content-addressed cached environments per cache directory.
    pub env_cache_max_count: usize,
    /// Whether the blob HTTP server should try `runt_workspace::preferred_blob_port()`
    /// and its bump range before falling back to an OS-assigned port.
    ///
    /// `true` (default) keeps the port stable across daemon restarts so
    /// MCP Apps with baked-in CSPs (`http://127.0.0.1:<port>`) keep
    /// working. Set to `false` for integration tests, where dozens of
    /// daemons compete for a 10-port range and sequential `EADDRINUSE`
    /// retries push boot past the test's `wait_for_daemon` timeout, and
    /// for any other context where the stable-port UX isn't load-bearing.
    pub use_preferred_blob_port: bool,
    /// Override for the canonical settings JSON path.
    ///
    /// Global by default, per-test when overridden. Integration tests set this
    /// to avoid write contention under parallel boot.
    pub settings_json_path: Option<PathBuf>,
    /// Override for the runtime agent executable path.
    ///
    /// Production defaults to the current daemon executable. Integration tests
    /// set this so in-process daemon tests do not spawn the test harness binary
    /// when launching runtime agents.
    pub runtime_agent_exe: Option<PathBuf>,
    /// Override for the cross-channel file-claim registry directory.
    ///
    /// `None` uses the shared root (`~/.cache/runt-shared/file-claims`),
    /// which every daemon process must share for the open-time guard to
    /// work. Tests inject a tempdir so they never touch the real shared
    /// registry; `new_for_test` forces one when unset.
    pub file_claims_dir: Option<PathBuf>,
    /// Override for the file-claim idle release grace (milliseconds).
    ///
    /// A clean idle room (no peers, no unexported durable state) keeps its
    /// cross-daemon claim for this long before the reconciler releases it,
    /// so a window reload does not bounce the claim. `None` uses
    /// `FILE_CLAIM_RELEASE_GRACE` (60s). Tests shrink it.
    pub file_claim_release_grace_ms: Option<u64>,
    /// Seconds to wait for a `Handshake::EnvironmentHost` lease before
    /// starting conda pool warming (configured via `--environment-host-grace-secs`
    /// or `RUNTIMED_ENVIRONMENT_HOST_GRACE_SECS`).
    pub environment_host_grace_secs: u64,
}

impl Default for DaemonConfig {
    fn default() -> Self {
        Self {
            socket_path: default_socket_path(),
            cache_dir: default_cache_dir(),
            blob_store_dir: default_blob_store_dir(),
            execution_store_dir: crate::default_execution_store_dir(),
            notebook_docs_dir: crate::default_notebook_docs_dir(),
            trusted_packages_db_path: crate::trusted_packages_db_path(),
            notebook_registry_db_path: crate::notebook_registry_db_path(),
            // These config defaults gate whether each warmer is enabled. The
            // effective target comes from synced settings so the selected
            // Python environment can default to a larger pool.
            uv_pool_size: runtimed_client::settings_doc::DEFAULT_UV_POOL_SIZE as usize,
            conda_pool_size: runtimed_client::settings_doc::DEFAULT_CONDA_POOL_SIZE as usize,
            pixi_pool_size: runtimed_client::settings_doc::DEFAULT_PIXI_POOL_SIZE as usize,
            max_age_secs: 172800, // 2 days
            lock_dir: None,
            room_eviction_delay_ms: None,
            idle_peer_timeout_ms: None,
            env_cache_max_age_secs: 86400, // 1 day
            env_cache_max_count: 10,
            use_preferred_blob_port: true,
            settings_json_path: None,
            runtime_agent_exe: None,
            file_claims_dir: None,
            file_claim_release_grace_ms: None,
            environment_host_grace_secs: 0,
        }
    }
}

impl DaemonConfig {
    /// Resolve the canonical settings JSON path: override when set, otherwise the
    /// channel's global path.
    pub fn resolved_settings_json_path(&self) -> PathBuf {
        self.settings_json_path
            .clone()
            .unwrap_or_else(runt_workspace::settings_json_path)
    }
}

/// Send a handshake-level error response: a `NotebookConnectionInfo` carrying
/// `error` and an empty notebook_id, so the client surfaces it as a failed
/// connect rather than attaching. Used to refuse a `NotebookSync` attach for a
/// gone notebook and to report `OpenNotebook`/`CreateNotebook` handshake errors.
async fn send_error_response<W: AsyncWrite + Unpin>(
    writer: &mut W,
    error: String,
    typed_bootstrap: bool,
) -> anyhow::Result<()> {
    use notebook_protocol::connection::{
        send_json_frame, send_typed_bootstrap_frame, ConnectionBootstrap, NotebookConnectionInfo,
        ProtocolCapabilities,
    };
    let response = NotebookConnectionInfo {
        capabilities: ProtocolCapabilities::v4(Some(crate::daemon_version().to_string())),
        notebook_id: String::new(),
        cell_count: 0,
        needs_trust_approval: false,
        error: Some(error),
        ephemeral: false,
        notebook_path: None,
    };
    if typed_bootstrap {
        send_typed_bootstrap_frame(
            writer,
            &ConnectionBootstrap::notebook_connection_info(response),
        )
        .await?;
    } else {
        send_json_frame(writer, &response).await?;
    }
    Ok(())
}

fn legacy_settings_doc_path(config: &DaemonConfig) -> PathBuf {
    match &config.settings_json_path {
        Some(json_path) => json_path.with_file_name("settings.automerge"),
        None => runt_workspace::daemon_base_dir().join("settings.automerge"),
    }
}

#[cfg(unix)]
fn channel_socket_parent() -> Option<PathBuf> {
    runt_workspace::socket_path_for_channel(runt_workspace::build_channel())
        .parent()
        .map(Path::to_path_buf)
}

#[cfg(unix)]
fn should_force_owner_private_socket_dir(socket_path: &Path) -> bool {
    let Some(parent) = socket_path.parent() else {
        return false;
    };
    channel_socket_parent().is_some_and(|channel_parent| parent == channel_parent)
}

#[cfg(unix)]
fn set_owner_private_dir(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;

    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
}

#[cfg(unix)]
fn set_owner_private_socket(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;

    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
}

#[cfg(unix)]
async fn remove_stale_socket(path: &Path) -> anyhow::Result<()> {
    use std::os::unix::fs::FileTypeExt;

    let metadata = match tokio::fs::symlink_metadata(path).await {
        Ok(metadata) => metadata,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e).with_context(|| format!("inspect socket path {}", path.display())),
    };

    if metadata.file_type().is_socket() {
        tokio::fs::remove_file(path)
            .await
            .with_context(|| format!("remove stale socket {}", path.display()))?;
        return Ok(());
    }

    anyhow::bail!(
        "refusing to remove non-socket path at daemon socket location: {}",
        path.display()
    );
}

#[cfg(unix)]
async fn prepare_unix_socket_path(socket_path: &Path) -> anyhow::Result<()> {
    if let Some(parent) = socket_path.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .with_context(|| format!("create daemon socket directory {}", parent.display()))?;
        if should_force_owner_private_socket_dir(socket_path) {
            set_owner_private_dir(parent).with_context(|| {
                format!(
                    "set owner-only permissions on daemon socket directory {}",
                    parent.display()
                )
            })?;
        }
    }

    remove_stale_socket(socket_path).await?;

    let sync_sock = socket_path.with_file_name("runtimed-sync.sock");
    if sync_sock.exists() {
        info!("[runtimed] Removing obsolete sync socket: {:?}", sync_sock);
        tokio::fs::remove_file(&sync_sock).await.ok();
    }

    Ok(())
}

#[cfg(unix)]
fn bind_private_unix_listener(socket_path: &Path) -> anyhow::Result<UnixListener> {
    let listener = UnixListener::bind(socket_path)?;
    // Restrict socket permissions to owner-only (0600) so other users cannot
    // connect to the per-user daemon. Same-UID clients remain trusted.
    set_owner_private_socket(socket_path)?;
    Ok(listener)
}

/// A prewarmed environment in the pool.
struct PoolEntry {
    env: PooledEnv,
    created_at: Instant,
}

/// Consecutive non-network warm failures after which a pool parks.
const MAX_CONSECUTIVE_WARM_FAILURES: u32 = 5;

/// How often a parked pool still tries one warm on its own.
const PARKED_RETRY_INTERVAL: std::time::Duration = std::time::Duration::from_secs(30 * 60);

/// Retry lifecycle of a pool's warming loop.
///
/// A pool that keeps failing would otherwise rebuild every 5 minutes at
/// most, writing and deleting a whole environment each time. After
/// [`MAX_CONSECUTIVE_WARM_FAILURES`] non-network failures (strikes) it
/// parks: it retries when a launch asks it for an env, when its settings
/// change, or every [`PARKED_RETRY_INTERVAL`]. Network failures keep their
/// short backoff and never park a pool; being offline is not a broken
/// configuration.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum WarmRetry {
    /// No recent failures; warm whenever there is a deficit.
    #[default]
    Healthy,
    /// Retry after the exponential backoff delay. `strikes` counts only
    /// non-network failures.
    BackingOff { failures: u32, strikes: u32 },
    /// Retry after a take, a settings change, or the slow parked interval.
    Parked { failures: u32 },
    /// A take asked a parked pool for another attempt; retry now.
    /// Another failure parks the pool again.
    TakeRequested { failures: u32 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WarmRetryEvent {
    WarmSucceeded,
    WarmFailed { network: bool },
    SettingsChanged,
    TakeWaiting,
}

impl WarmRetry {
    /// Pure transition for the warm retry lifecycle.
    fn next(self, event: WarmRetryEvent) -> Self {
        match event {
            WarmRetryEvent::WarmSucceeded | WarmRetryEvent::SettingsChanged => Self::Healthy,
            WarmRetryEvent::WarmFailed { network } => {
                let failures = self.failures().saturating_add(1);
                let strikes = match self {
                    Self::Healthy => 0,
                    Self::BackingOff { strikes, .. } => strikes,
                    // Already parked: any failure keeps it parked.
                    Self::Parked { .. } | Self::TakeRequested { .. } => {
                        return Self::Parked { failures };
                    }
                } + u32::from(!network);
                if strikes >= MAX_CONSECUTIVE_WARM_FAILURES {
                    Self::Parked { failures }
                } else {
                    Self::BackingOff { failures, strikes }
                }
            }
            WarmRetryEvent::TakeWaiting => match self {
                Self::Parked { failures } => Self::TakeRequested { failures },
                other => other,
            },
        }
    }

    fn failures(self) -> u32 {
        match self {
            Self::Healthy => 0,
            Self::BackingOff { failures, .. }
            | Self::Parked { failures }
            | Self::TakeRequested { failures } => failures,
        }
    }

    /// Time left before a warm may start, given the time since the last
    /// failure (`None` if there was none) and the current backoff delay.
    fn retry_wait(
        self,
        since_last_failure: Option<std::time::Duration>,
        backoff: std::time::Duration,
    ) -> std::time::Duration {
        let wait = match self {
            Self::Healthy | Self::TakeRequested { .. } => return std::time::Duration::ZERO,
            Self::BackingOff { .. } => backoff,
            Self::Parked { .. } => PARKED_RETRY_INTERVAL,
        };
        since_last_failure.map_or(std::time::Duration::ZERO, |elapsed| {
            wait.saturating_sub(elapsed)
        })
    }
}

/// Failure tracking for exponential backoff.
#[derive(Debug, Clone, Default)]
struct FailureState {
    /// Retry lifecycle; owns the consecutive failure count.
    retry: WarmRetry,
    /// Time of last failure.
    last_failure: Option<Instant>,
    /// Last error message (for logging/status).
    last_error: Option<String>,
    /// Failed package name if identified.
    failed_package: Option<String>,
    /// Error classification for the frontend banner.
    error_kind: Option<String>,
    /// Whether the last failure was a network error (for shorter backoff).
    is_network_failure: bool,
}

impl FailureState {
    fn consecutive_failures(&self) -> u32 {
        self.retry.failures()
    }
}

/// Classify whether an error message indicates a network failure.
///
/// Network failures get shorter backoff since kernel-env's offline-first
/// path may succeed without network access. We use specific substrings
/// rather than broad terms to avoid false positives (e.g., a local socket
/// "connection" or a subprocess "timeout" is not a network failure).
fn is_network_error(error_msg: &str) -> bool {
    let lower = error_msg.to_lowercase();
    lower.contains("connection refused")
        || lower.contains("connection reset")
        || lower.contains("connection timed out")
        || lower.contains("request timed out")
        || lower.contains("connect timed out")
        || lower.contains("dns")
        || lower.contains("network is unreachable")
        || lower.contains("network unreachable")
        || lower.contains("failed to fetch")
        || lower.contains("could not resolve")
        || lower.contains("no cached repodata")
}

/// Result of parsing a package installation error.
#[derive(Debug, Clone)]
struct PackageInstallError {
    /// The package that failed (if identifiable).
    failed_package: Option<String>,
    /// Full error message from uv.
    error_message: String,
    /// Error classification: "timeout", "invalid_package", "import_error", "setup_failed".
    error_kind: String,
}

/// Parse UV stderr to identify the failed package.
///
/// UV outputs errors in various formats. This function tries to extract
/// the package name that caused the failure.
#[cfg(test)]
fn parse_uv_error(stderr: &str) -> Option<PackageInstallError> {
    // Pattern 1: "No solution found when resolving dependencies:
    //   ╰─▶ Because foo was not found..."
    // Pattern 2: "error: Package `foo` not found"
    // Pattern 3: "error: Failed to download `foo`"
    // Pattern 4: "No matching distribution found for foo"

    let stderr_lower = stderr.to_lowercase();

    // Look for "package `name`" or "package 'name'" pattern
    let pkg_patterns = [
        (r"package `([^`]+)`", '`'),
        (r"package '([^']+)'", '\''),
        (r"because ([a-z0-9_-]+) was not found", ' '),
        (r"no matching distribution found for ([a-z0-9_-]+)", ' '),
        (r"failed to download `([^`]+)`", '`'),
        (r"failed to download '([^']+)'", '\''),
    ];

    for (pattern, _) in &pkg_patterns {
        if let Ok(re) = regex::Regex::new(pattern) {
            if let Some(caps) = re.captures(&stderr_lower) {
                if let Some(pkg) = caps.get(1) {
                    let package_name = pkg.as_str().to_string();
                    // Skip if it's a core package name we're definitely installing
                    if package_name != "ipykernel"
                        && package_name != "ipywidgets"
                        && package_name != "anywidget"
                    {
                        return Some(PackageInstallError {
                            failed_package: Some(package_name),
                            error_message: stderr.to_string(),
                            error_kind: "invalid_package".to_string(),
                        });
                    }
                }
            }
        }
    }

    // If we couldn't identify the specific package, return a generic error
    if stderr.contains("error") || stderr.contains("failed") || stderr.contains("not found") {
        return Some(PackageInstallError {
            failed_package: None,
            error_message: stderr.to_string(),
            error_kind: "setup_failed".to_string(),
        });
    }

    None
}

/// Spawn background deletion of environment directories.
fn spawn_env_deletions(paths: Vec<PathBuf>) {
    if paths.is_empty() {
        return;
    }
    spawn_best_effort("env-deletions", async move {
        for path in &paths {
            if let Err(e) = tokio::fs::remove_dir_all(path).await {
                warn!("[runtimed] Failed to delete stale env {:?}: {}", path, e);
            }
        }
        info!(
            "[runtimed] Cleaned up {} stale/invalid env directories",
            paths.len()
        );
    });
}

/// Remove a warm attempt's directory. A missing directory is fine: the
/// warm-env subprocess deletes most partial builds itself, and some failures
/// happen before anything is created.
async fn remove_partial_env_dir(path: &Path) {
    match tokio::fs::remove_dir_all(path).await {
        Ok(()) => info!("[runtimed] Removed partial pool env {:?}", path),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => warn!(
            "[runtimed] Failed to remove partial pool env {:?}: {} (orphan sweep will retry)",
            path, e
        ),
    }
}

/// Internal pool state.
struct Pool {
    /// Available environments ready for use.
    available: VecDeque<PoolEntry>,
    /// Stale-but-usable environments that can bridge a cold pool rebuild.
    retired_available: VecDeque<PoolEntry>,
    /// Pool-root paths that were found on disk but whose package marker does
    /// not match the current expected package set. Keep these tracked so
    /// orphan GC does not delete a potentially working env while replacement
    /// warming may fail offline.
    retired_paths: std::collections::HashSet<PathBuf>,
    /// Number currently being created (reservation counter for deficit math).
    warming: usize,
    /// Paths of environments currently being warmed up (for GC protection).
    /// Populated when the env directory is created, removed on `add()` or failure.
    warming_paths: std::collections::HashSet<PathBuf>,
    /// Paths of environments taken from the pool but not yet transferred to a
    /// runtime, cache, or return/delete path.
    leased_paths: std::collections::HashSet<PathBuf>,
    /// Target pool size.
    target: usize,
    /// Maximum age in seconds.
    max_age_secs: u64,
    /// Failure tracking for exponential backoff.
    failure_state: FailureState,
}

const MIN_WARM_BASES: usize = 2;
const POOL_PACKAGE_HASH_FILE: &str = ".runt-pool-packages.sha256";
const POOL_READY_MARKER_FILE: &str = ".runt-pool-ready";
/// How long a peer-less, kernel-less room may sit before the reaper
/// removes it. Set to 24h so a user who returns within the same day
/// reattaches to the same in-memory doc + outputs.
const RESIDENT_ROOM_TTL_SECS: u64 = 24 * 3600;
/// How often the reaper wakes up. Cheap sweep — not on a hot path.
const REAPER_INTERVAL: std::time::Duration = std::time::Duration::from_secs(5 * 60);
/// Soft cap on the number of resident peer-less rooms. When exceeded,
/// the reaper picks the oldest peer-less rooms (by
/// `last_kernel_torn_down_at`) and reaps them regardless of TTL.
/// Active rooms (peers > 0 or kernel still running) are exempt.
const MAX_RESIDENT_PEERLESS_ROOMS: usize = 32;
/// How often the file-claim reconciler aligns the cross-daemon claim
/// registry with each resident room's desired hold state (peers
/// connected or unexported durable state → hold; clean idle → release
/// after the grace window). Must be comfortably shorter than
/// `FILE_CLAIM_RELEASE_GRACE` so the grace window is observed in more
/// than one tick.
const FILE_CLAIM_RECONCILE_INTERVAL: std::time::Duration = std::time::Duration::from_secs(15);
/// How long a clean idle room keeps its file claim before the
/// reconciler hands the path back to other daemon processes. Long
/// enough to survive a window reload, short enough that "close it in
/// the other app first" resolves in about a minute even when nothing
/// sends an explicit ShutdownNotebook.
const FILE_CLAIM_RELEASE_GRACE: std::time::Duration = std::time::Duration::from_secs(60);
/// Renew this daemon's own claim record when it is older than this.
/// Several multiples of the reconcile interval (to skip pointless
/// rewrites) and well inside `FILE_CLAIM_TTL` (30 min) so a held
/// claim can never lapse into staleness between renewals.
const FILE_CLAIM_RENEW_AFTER: std::time::Duration = std::time::Duration::from_secs(5 * 60);

/// Outcome of [`Daemon::gate_file_claim`], the claim gate every
/// path-bound peer entry passes through.
pub(crate) enum FileClaimGate {
    /// This daemon holds the claim (or the registry is unavailable,
    /// which never blocks an open).
    Proceed,
    /// A live claim from another daemon process holds the path; refuse
    /// the handshake with this structured `file_active_elsewhere`
    /// message.
    ActiveElsewhere(String),
}
const POOL_PACKAGE_HASH_VERSION: &str = "v1";
const DEFAULT_DATA_PACKAGES: &[&str] = &["pandas", "polars", "matplotlib", "plotly", "altair"];
/// Extra package names that get auto-approved in the trusted-package
/// allowlist on daemon start, but are NOT installed into prewarmed pool
/// envs. Use this for foundational deps that data-science agents reach
/// for routinely (numpy, scipy) where:
///   - the trust gap would otherwise stall every fresh notebook that
///     declares them, and
///   - installing them eagerly into every pool env would balloon the
///     prewarm cost (scipy in particular pulls BLAS/LAPACK).
///
/// They still land in the env when a notebook declares them as inline
/// deps; this constant just controls trust seeding.
const DEFAULT_TRUSTED_EXTRA_PACKAGES: &[&str] = &["numpy", "scipy"];
/// Public Conda sources that do not require a per-machine approval prompt.
/// Keep arbitrary organization and URL channels behind the normal trust gate.
const DEFAULT_TRUSTED_CONDA_CHANNELS: &[&str] = &[
    "conda-forge",
    "defaults",
    "https://repo.anaconda.com/pkgs/main",
    "https://repo.anaconda.com/pkgs/main/",
    "https://repo.anaconda.com/pkgs/r",
    "https://repo.anaconda.com/pkgs/r/",
    "https://repo.anaconda.com/pkgs/msys2",
    "https://repo.anaconda.com/pkgs/msys2/",
];
const BASE_RUNTIME_PACKAGES: &[&str] = &[
    "ipykernel",
    "ipywidgets",
    "anywidget",
    "pip",
    "nbformat",
    "pyarrow",
];

fn seed_trusted_defaults(store: &TrustedPackageStore) {
    for ecosystem in ["pypi", "conda"] {
        if let Err(e) = store.seed_defaults(ecosystem, BASE_RUNTIME_PACKAGES) {
            warn!("[trusted-packages] Failed to seed base runtime packages ({ecosystem}): {e}");
        }
        if let Err(e) = store.seed_defaults(ecosystem, DEFAULT_DATA_PACKAGES) {
            warn!("[trusted-packages] Failed to seed default data packages ({ecosystem}): {e}");
        }
        if let Err(e) = store.seed_defaults(ecosystem, DEFAULT_TRUSTED_EXTRA_PACKAGES) {
            warn!("[trusted-packages] Failed to seed extra trusted packages ({ecosystem}): {e}");
        }
    }
    if let Err(e) = store.seed_default_channels(DEFAULT_TRUSTED_CONDA_CHANNELS) {
        warn!("[trusted-packages] Failed to seed default Conda channels: {e}");
    }
}

fn has_package_named(packages: &[String], name: &str) -> bool {
    packages
        .iter()
        .filter_map(|pkg| {
            crate::inline_env::extract_conda_package_name(pkg)
                .map(crate::inline_env::normalize_package_name)
        })
        .any(|pkg| pkg == name)
}

fn extend_default_packages(
    packages: &mut Vec<String>,
    extra: &[String],
    install_default_data_packages: bool,
    include_default_pyarrow: bool,
) {
    for pkg in extra {
        packages.push(pkg.clone());
    }
    if install_default_data_packages {
        for pkg in DEFAULT_DATA_PACKAGES {
            if !has_package_named(packages, pkg) {
                packages.push((*pkg).to_string());
            }
        }
    }
    if !has_package_named(packages, "nbformat") {
        packages.push("nbformat".to_string());
    }
    if include_default_pyarrow && !has_package_named(packages, "pyarrow") {
        packages.push(kernel_env::uv::PYARROW_SPEC.to_string());
    }
}

fn base_packages_without_display_overrides(base_packages: Vec<String>) -> Vec<String> {
    base_packages
        .into_iter()
        .filter(|package| {
            crate::inline_env::extract_conda_package_name(package)
                .map(crate::inline_env::normalize_package_name)
                .is_none_or(|name| name != "nbformat" && name != "pyarrow")
        })
        .collect()
}

fn uv_prewarmed_packages(extra: &[String], install_default_data_packages: bool) -> Vec<String> {
    // The launcher package is vendored post-creation. nbformat is part of the
    // managed notebook runtime so rich display formatters work by default.
    // PyArrow is too, except on Windows ARM64 where the default UV set omits
    // it. User defaults can still override either package by name.
    let mut packages = base_packages_without_display_overrides(kernel_env::uv_base_packages());
    extend_default_packages(
        &mut packages,
        extra,
        install_default_data_packages,
        !kernel_env::omit_default_pyarrow(),
    );
    packages
}

fn conda_prewarmed_packages(extra: &[String], install_default_data_packages: bool) -> Vec<String> {
    let mut packages = base_packages_without_display_overrides(kernel_env::conda_base_packages());
    extend_default_packages(&mut packages, extra, install_default_data_packages, true);
    packages
}

fn pixi_prewarmed_packages(extra: &[String], install_default_data_packages: bool) -> Vec<String> {
    let mut packages = vec![
        "ipykernel".to_string(),
        "ipywidgets".to_string(),
        "anywidget".to_string(),
        "pip".to_string(),
    ];
    extend_default_packages(&mut packages, extra, install_default_data_packages, true);
    packages
}

fn effective_pool_target(config_pool_size: usize, synced_pool_size: u64) -> usize {
    if config_pool_size == 0 {
        0
    } else {
        synced_pool_size.min(runtimed_client::settings_doc::MAX_POOL_SIZE) as usize
    }
}

fn expected_pool_package_hash(env_type: EnvType, packages: &[String]) -> String {
    let mut sorted = packages.to_vec();
    sorted.sort();

    let mut hasher = Sha256::new();
    hasher.update(POOL_PACKAGE_HASH_VERSION.as_bytes());
    hasher.update(b"\n");
    hasher.update(env_type.to_string().as_bytes());
    hasher.update(b"\n");
    hasher.update(std::env::consts::OS.as_bytes());
    hasher.update(b"\n");
    hasher.update(std::env::consts::ARCH.as_bytes());
    hasher.update(b"\n");
    for package in sorted {
        hasher.update(package.as_bytes());
        hasher.update(b"\n");
    }
    hex::encode(hasher.finalize())
}

#[cfg(test)]
async fn write_pool_package_hash(
    env_root: &Path,
    env_type: EnvType,
    packages: &[String],
) -> std::io::Result<()> {
    tokio::fs::write(
        env_root.join(POOL_PACKAGE_HASH_FILE),
        expected_pool_package_hash(env_type, packages),
    )
    .await
}

async fn pool_package_hash_matches(
    env_root: &Path,
    env_type: EnvType,
    packages: &[String],
) -> bool {
    let marker_path = env_root.join(POOL_PACKAGE_HASH_FILE);
    match tokio::fs::read_to_string(&marker_path).await {
        Ok(stored) => stored.trim() == expected_pool_package_hash(env_type, packages),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e) => {
            warn!(
                "[runtimed] Failed to read pool package marker {:?}: {}",
                marker_path, e
            );
            false
        }
    }
}

fn pool_env_ready_marker_exists(venv_path: &Path) -> bool {
    venv_path.join(".warmed").exists() || venv_path.join(POOL_READY_MARKER_FILE).exists()
}

fn pool_entry_paths_are_ready(entry: &PoolEntry) -> bool {
    entry.env.venv_path.exists()
        && entry.env.python_path.exists()
        && pool_env_ready_marker_exists(&entry.env.venv_path)
}

/// Settings changes that arrive close together (e.g. a user adding several
/// default packages in the Settings panel, each dispatching its own sync
/// round trip) would otherwise trigger a separate pool eviction + rewarm
/// per signal. Absorb additional wake-ups within `quiet` of the last one
/// before returning so the warming loop collapses them into a single cycle.
/// See #2120.
async fn absorb_rapid_settings_signals(
    rx: &mut tokio::sync::broadcast::Receiver<()>,
    quiet: std::time::Duration,
) {
    while let TimedResult::Completed(()) = await_result_with_timeout(rx.recv(), quiet).await {}
}

impl Pool {
    fn new(target: usize, max_age_secs: u64) -> Self {
        Self {
            available: VecDeque::new(),
            retired_available: VecDeque::new(),
            retired_paths: std::collections::HashSet::new(),
            warming: 0,
            warming_paths: std::collections::HashSet::new(),
            leased_paths: std::collections::HashSet::new(),
            target,
            max_age_secs,
            failure_state: FailureState::default(),
        }
    }

    fn min_available(&self) -> usize {
        self.target.min(MIN_WARM_BASES)
    }

    /// Prune stale environments, returning paths that should be deleted from disk.
    fn prune_stale(&mut self) -> Vec<PathBuf> {
        let max_age = std::time::Duration::from_secs(self.max_age_secs);
        let mut removed_paths = Vec::new();
        let mut healthy = VecDeque::new();
        for entry in self.available.drain(..) {
            if pool_entry_paths_are_ready(&entry) {
                healthy.push_back(entry);
            } else {
                removed_paths.push(entry.env.venv_path.clone());
            }
        }

        let mut healthy_count = healthy.len();
        let mut kept = VecDeque::new();
        for entry in healthy {
            let stale = entry.created_at.elapsed() >= max_age;
            if stale && healthy_count > self.min_available() {
                removed_paths.push(entry.env.venv_path.clone());
                healthy_count -= 1;
            } else {
                kept.push_back(entry);
            }
        }

        self.available = kept;
        if !removed_paths.is_empty() {
            info!(
                "[runtimed] Pruned {} stale/invalid environments",
                removed_paths.len()
            );
        }
        removed_paths
    }

    /// Retire pool entries whose installed package set no longer matches the
    /// current expected list, returning the number retired.
    ///
    /// Compares `PooledEnv::prewarmed_packages` as a sorted list against the
    /// caller-provided expected list. This catches changes to `uv.default_packages`,
    /// `conda.default_packages`, `pixi.default_packages`, and managed runtime
    /// package defaults.
    ///
    /// Retired paths are normalised via [`pool_env_root`] and kept in
    /// `tracked_paths` so orphan GC does not remove a potentially working env
    /// before a replacement has been warmed successfully. A later successful
    /// warm deletes one retired env for the same pool kind.
    ///
    /// Note: envs that are still warming are not affected. Their `prewarmed_packages`
    /// is the snapshot the warming task captured at install time; once they finish,
    /// the next sweep here will retire them if the expected list has drifted again.
    fn retire_mismatched_packages(&mut self, expected: &[String]) -> usize {
        let mut expected_sorted: Vec<String> = expected.to_vec();
        expected_sorted.sort();
        let mut retired = 0;
        let mut kept = VecDeque::new();
        for entry in self.available.drain(..) {
            let mut entry_pkgs = entry.env.prewarmed_packages.clone();
            entry_pkgs.sort();
            if entry_pkgs == expected_sorted {
                kept.push_back(entry);
            } else {
                self.retired_paths
                    .insert(pool_env_root(&entry.env.venv_path));
                self.retired_available.push_back(entry);
                retired += 1;
            }
        }
        self.available = kept;
        retired
    }

    /// Take an environment from the pool.
    fn take(&mut self) -> (Option<PooledEnv>, Vec<PathBuf>) {
        let stale_paths = self.prune_stale();

        // Try to get a valid environment, skipping any with missing paths or readiness marker.
        let mut invalid_paths = Vec::new();
        while let Some(entry) = self.available.pop_front() {
            if pool_entry_paths_are_ready(&entry) {
                self.leased_paths
                    .insert(pool_env_root(&entry.env.venv_path));
                let mut all_paths = stale_paths;
                all_paths.extend(invalid_paths);
                return (Some(entry.env), all_paths);
            }
            warn!(
                "[runtimed] Skipping env with missing path or readiness marker: {:?}",
                entry.env.venv_path
            );
            invalid_paths.push(entry.env.venv_path);
        }

        let mut all_paths = stale_paths;
        all_paths.extend(invalid_paths);
        while let Some(entry) = self.retired_available.pop_front() {
            let root = pool_env_root(&entry.env.venv_path);
            if pool_entry_paths_are_ready(&entry) {
                info!(
                    "[runtimed] Pool empty; falling back to retired environment {:?}",
                    entry.env.venv_path
                );
                self.retired_paths.remove(&root);
                self.leased_paths.insert(root);
                return (Some(entry.env), all_paths);
            }
            warn!(
                "[runtimed] Skipping retired env with missing path or readiness marker: {:?}",
                entry.env.venv_path
            );
            self.retired_paths.remove(&root);
            all_paths.push(entry.env.venv_path);
        }
        (None, all_paths)
    }

    /// Add an environment to the pool (success case).
    fn add(&mut self, env: PooledEnv) {
        self.warming_paths.remove(&pool_env_root(&env.venv_path));
        self.available.push_back(PoolEntry {
            env,
            created_at: Instant::now(),
        });
        self.warming = self.warming.saturating_sub(1);
        // Reset failure state on success
        self.failure_state = FailureState {
            retry: self.failure_state.retry.next(WarmRetryEvent::WarmSucceeded),
            ..FailureState::default()
        };
    }

    fn retired_paths_after_replacement(&mut self) -> Vec<PathBuf> {
        let mut retired = Vec::new();
        if let Some(path) = self.retired_paths.iter().next().cloned() {
            self.retired_paths.remove(&path);
            self.remove_retired_available(&path);
            retired.push(path);
        }

        if self.available.len() >= self.target {
            self.retired_available.clear();
            retired.extend(self.retired_paths.drain());
        }
        retired
    }

    fn retired_paths_if_available_at_target(&mut self) -> Vec<PathBuf> {
        if self.available.len() >= self.target {
            self.retired_available.clear();
            self.retired_paths.drain().collect()
        } else {
            Vec::new()
        }
    }

    #[cfg(test)]
    fn retire_path(&mut self, path: PathBuf) {
        self.retired_paths.insert(pool_env_root(&path));
    }

    fn retire_env_if_fallback_needed(&mut self, env: PooledEnv) -> bool {
        if self.available.len() + self.retired_paths.len() + self.warming < self.target {
            self.retired_paths.insert(pool_env_root(&env.venv_path));
            self.retired_available.push_back(PoolEntry {
                env,
                created_at: Instant::now(),
            });
            true
        } else {
            false
        }
    }

    fn remove_retired_available(&mut self, path: &Path) {
        let root = pool_env_root(path);
        if let Some(index) = self
            .retired_available
            .iter()
            .position(|entry| pool_env_root(&entry.env.venv_path) == root)
        {
            self.retired_available.remove(index);
        }
    }

    /// Mark that warming failed with error details.
    fn warming_failed_with_error(&mut self, error: Option<PackageInstallError>) {
        self.warming = self.warming.saturating_sub(1);
        self.failure_state.last_failure = Some(Instant::now());

        if let Some(err) = error {
            self.failure_state.is_network_failure = is_network_error(&err.error_message);
            self.failure_state.last_error = Some(err.error_message);
            self.failure_state.failed_package = err.failed_package;
            self.failure_state.error_kind = Some(err.error_kind);
        } else {
            self.failure_state.is_network_failure = false;
        }
        self.failure_state.retry = self.failure_state.retry.next(WarmRetryEvent::WarmFailed {
            network: self.failure_state.is_network_failure,
        });
    }

    /// Mark that warming failed for a specific path (unregisters the path and records the error).
    fn warming_failed_for_path(&mut self, path: &Path, error: Option<PackageInstallError>) {
        self.warming_paths.remove(path);
        self.warming_failed_with_error(error);
    }

    /// Reset failure state (called on settings change).
    fn reset_failure_state(&mut self) {
        self.failure_state = FailureState {
            retry: self
                .failure_state
                .retry
                .next(WarmRetryEvent::SettingsChanged),
            ..FailureState::default()
        };
    }

    /// A take is waiting on an empty pool. A parked pool gets one more
    /// attempt; backoff and healthy states are unchanged.
    fn request_retry_for_take(&mut self) {
        self.failure_state.retry = self.failure_state.retry.next(WarmRetryEvent::TakeWaiting);
    }

    fn is_parked(&self) -> bool {
        matches!(self.failure_state.retry, WarmRetry::Parked { .. })
    }

    /// Parked for status reporting, including a take's retry in flight.
    fn reports_parked(&self) -> bool {
        matches!(
            self.failure_state.retry,
            WarmRetry::Parked { .. } | WarmRetry::TakeRequested { .. }
        )
    }

    /// Calculate backoff delay based on consecutive failures.
    ///
    /// Returns Duration::ZERO if no failures, otherwise exponential backoff:
    /// - Network failures: 10s, 20s, 40s, max 60s (shorter — offline-first may succeed)
    /// - Other failures: 30s, 60s, 120s, 240s, max 300s (5 min)
    fn backoff_delay(&self) -> std::time::Duration {
        if self.failure_state.consecutive_failures() == 0 {
            return std::time::Duration::ZERO;
        }

        if self.failure_state.is_network_failure {
            // Network failures get shorter backoff: 10s base, 60s cap.
            // kernel-env's offline-first path may succeed without network.
            let base = std::time::Duration::from_secs(10);
            let max = std::time::Duration::from_secs(60);
            let delay = base
                * 2u32.saturating_pow(
                    self.failure_state
                        .consecutive_failures()
                        .saturating_sub(1)
                        .min(4),
                );
            std::cmp::min(delay, max)
        } else {
            // Exponential backoff: 30s * 2^(failures-1), capped at 300s
            let base_secs = 30u64;
            let exponent = self
                .failure_state
                .consecutive_failures()
                .saturating_sub(1)
                .min(4);
            let multiplier = 2u64.pow(exponent);
            let delay_secs = (base_secs * multiplier).min(300);

            std::time::Duration::from_secs(delay_secs)
        }
    }

    /// Whether a warm may start now: healthy, a take asked for one, or the
    /// backoff (or slow parked) interval has passed.
    fn should_retry(&self) -> bool {
        self.retry_wait().is_zero()
    }

    fn retry_wait(&self) -> std::time::Duration {
        self.failure_state.retry.retry_wait(
            self.failure_state.last_failure.map(|last| last.elapsed()),
            self.backoff_delay(),
        )
    }

    /// Calculate deficit (how many more we need).
    fn deficit(&self) -> usize {
        let current = self.available.len() + self.warming;
        self.target.saturating_sub(current)
    }

    /// Set the target size. Returns true when it changed, so the caller can
    /// wake takes whose decision depends on it (for example a wait that
    /// should become an on-demand build at target 0).
    fn set_target(&mut self, target: usize) -> bool {
        let changed = self.target != target;
        self.target = target;
        changed
    }

    fn target(&self) -> usize {
        self.target
    }

    /// Mark that we're starting to create N environments.
    fn mark_warming(&mut self, count: usize) {
        self.warming += count;
    }

    /// Give back warming slots reserved by [`Pool::mark_warming`] when the
    /// warm attempt decides not to run. Without this, a policy change between
    /// reservation and start (for example a host-managed conda lease arriving
    /// mid-pass) leaves phantom warming that suppresses every later refill.
    fn cancel_warming(&mut self, count: usize) {
        self.warming = self.warming.saturating_sub(count);
    }

    /// Claim one missing slot before starting a replacement in a detached task.
    /// Maintenance or another take may already have claimed the deficit while
    /// the caller was vendoring the acquired environment's launcher.
    fn reserve_replenishment(&mut self) -> bool {
        if self.deficit() == 0 || !self.should_retry() {
            return false;
        }
        self.mark_warming(1);
        true
    }

    /// Register a warming path so GC won't delete it while it's being set up.
    fn register_warming_path(&mut self, path: PathBuf) {
        self.warming_paths.insert(path);
    }

    /// Lease a path that is not a pool member (an on-demand build). Leased
    /// paths are protected from orphan GC but are not counted by `stats()`
    /// or `deficit()`.
    fn lease_path(&mut self, path: &Path) {
        self.leased_paths.insert(pool_env_root(path));
    }

    fn release_lease(&mut self, path: &Path) {
        self.leased_paths.remove(&pool_env_root(path));
    }

    fn tracked_paths(&self) -> std::collections::HashSet<PathBuf> {
        let mut tracked = std::collections::HashSet::new();
        for entry in &self.available {
            tracked.insert(pool_env_root(&entry.env.venv_path));
        }
        tracked.extend(self.retired_paths.iter().cloned());
        tracked.extend(self.warming_paths.iter().cloned());
        tracked.extend(self.leased_paths.iter().cloned());
        tracked
    }

    /// Get current stats.
    fn stats(&self) -> (usize, usize) {
        (self.available.len(), self.warming)
    }

    /// Seconds until the next automatic retry (0 if healthy or imminent).
    fn retry_in_secs(&self) -> u64 {
        self.retry_wait().as_secs()
    }
}

/// Which environment pool a `WarmingGuard` protects.
#[derive(Clone, Copy)]
enum PoolKind {
    Uv,
    Conda,
    Pixi,
}

impl PoolKind {
    fn label(self) -> &'static str {
        match self {
            Self::Uv => "UV",
            Self::Conda => "Conda",
            Self::Pixi => "Pixi",
        }
    }
}

/// RAII guard for pool warming paths. On drop (including panic unwind), rolls
/// back the warming counter and unregisters the path. Call `commit()` on
/// success to suppress the rollback, or `fail_with()` to record a specific
/// error before consuming the guard.
///
/// `fail_with()` also deletes the half-built directory. Callers reach it only
/// after [`Daemon::spawn_warm_env`] returned, so the warm-env process tree
/// has exited or been reaped. Drop does not delete: the subprocess may still
/// be tearing down, and the orphan sweep collects that directory later.
struct WarmingGuard {
    inner: Option<WarmingGuardInner>,
}

struct WarmingGuardInner {
    daemon: Arc<Daemon>,
    path: PathBuf,
    kind: PoolKind,
}

impl WarmingGuard {
    fn new(daemon: Arc<Daemon>, path: PathBuf, kind: PoolKind) -> Self {
        Self {
            inner: Some(WarmingGuardInner { daemon, path, kind }),
        }
    }

    /// Consume the guard on success — suppresses the Drop rollback.
    fn commit(&mut self) {
        self.inner.take();
    }

    /// Delete the partial directory, record a specific error, and consume
    /// the guard. The path stays registered as warming until the delete
    /// finishes, so the orphan sweep never races it. Caller must be in an
    /// async context (this is not used from Drop).
    async fn fail_with(&mut self, error: Option<PackageInstallError>) {
        // Stay armed through the delete: if this future is dropped
        // mid-delete, Drop still rolls back the warming count.
        if let Some(inner) = self.inner.as_ref() {
            remove_partial_env_dir(&inner.path).await;
        }
        if let Some(inner) = self.inner.take() {
            inner.rollback(error).await;
        }
    }
}

impl WarmingGuardInner {
    async fn rollback(self, error: Option<PackageInstallError>) {
        let pool = match self.kind {
            PoolKind::Uv => &self.daemon.uv_pool,
            PoolKind::Conda => &self.daemon.conda_pool,
            PoolKind::Pixi => &self.daemon.pixi_pool,
        };
        let parked_failures = {
            let mut pool = pool.lock().await;
            pool.warming_failed_for_path(&self.path, error);
            pool.is_parked()
                .then(|| pool.failure_state.consecutive_failures())
        };
        if let Some(failures) = parked_failures {
            warn!(
                "[runtimed] {} pool parked after {failures} consecutive warm failures; \
                 it retries when a launch needs it, settings change, or every 30 minutes",
                self.kind.label()
            );
        }
        match self.kind {
            PoolKind::Uv => self.daemon.pool_ready_uv.notify_waiters(),
            PoolKind::Conda => self.daemon.pool_ready_conda.notify_waiters(),
            PoolKind::Pixi => self.daemon.pool_ready_pixi.notify_waiters(),
        }
        self.daemon.update_pool_doc().await;
    }
}

impl Drop for WarmingGuard {
    fn drop(&mut self) {
        if let Some(inner) = self.inner.take() {
            // Panic or early exit without commit/fail_with — roll back
            // asynchronously. If the runtime is shutting down, the spawned
            // task may not execute, but pool accounting is irrelevant then.
            tokio::spawn(async move {
                inner.rollback(None).await;
            });
        }
    }
}

/// RAII guard for a pool lease. Held alongside the `PooledEnv` returned by
/// `Daemon::take_*_env` to keep the daemon's `leased_paths` set populated
/// during the async work between `Pool::take()` and ownership transfer
/// (room's `runtime_agent_env_path`, an inline-cache claim, or an explicit
/// delete). The lease is what protects the env directory from orphan GC
/// during that window.
///
/// Lifecycle:
/// - Success: [`PoolLeaseGuard::release`] removes the entry from
///   `leased_paths`. Caller MUST set the new owner (typically
///   `runtime_agent_env_path`) on the same await chain — once the lease is
///   released, only that field protects the env from orphan GC.
/// - Known failure: [`PoolLeaseGuard::release_and_delete`] removes the
///   env directory and releases the lease. Use when claim/vendor/spawn
///   errors leave the env in an inconsistent state.
/// - Drop without explicit release (panic, early `?` return): the lease
///   is released best-effort via `tokio::spawn`, the directory is **not**
///   deleted. Forgetting to release must not destroy a working env;
///   orphan GC will collect the leaked directory once nothing protects
///   it.
///
/// Separating the guard from the `PooledEnv` keeps both ownerships
/// straightforward — env is moved/cloned freely, lease accounting lives
/// in a small flag-only struct with no panicking accessors.
pub struct PoolLeaseGuard {
    daemon: Weak<Daemon>,
    env_type: EnvType,
    leased_path: PathBuf,
    released: bool,
}

impl PoolLeaseGuard {
    fn new(daemon: &Arc<Daemon>, env_type: EnvType, venv_path: &Path) -> Self {
        Self {
            daemon: Arc::downgrade(daemon),
            env_type,
            leased_path: pool_env_root(venv_path),
            released: false,
        }
    }

    /// Release the lease — caller has transferred ownership of the env
    /// (typically by writing `runtime_agent_env_path` first). The env
    /// directory is left on disk; whoever now owns it is responsible.
    ///
    /// `released` is flipped only after the pool-set update completes so
    /// a cancellation mid-await leaves Drop able to retry. Double-release
    /// is harmless (`HashSet::remove` of an absent key is a no-op).
    pub async fn release(mut self) {
        if let Some(daemon) = self.daemon.upgrade() {
            daemon
                .release_pool_lease(self.env_type, &self.leased_path)
                .await;
        }
        self.released = true;
    }

    /// Delete the env directory and release the lease. Use on known
    /// failure paths (claim/vendor/spawn errors) where the env is in an
    /// inconsistent state and must not be reused.
    ///
    /// Same flag-after-await invariant as [`Self::release`].
    pub async fn release_and_delete(mut self) {
        if let Some(daemon) = self.daemon.upgrade() {
            daemon
                .release_pool_lease(self.env_type, &self.leased_path)
                .await;
        }
        // Always delete the top-level pool dir, not a sub-path — pixi
        // envs are nested under .pixi/envs/default and the orphan sweep
        // operates on `runtimed-pixi-*` roots.
        // An on-demand build can fail before the directory exists.
        if let Err(e) = tokio::fs::remove_dir_all(&self.leased_path)
            .await
            .or_else(|e| match e.kind() {
                std::io::ErrorKind::NotFound => Ok(()),
                _ => Err(e),
            })
        {
            warn!(
                "[runtimed] release_and_delete: failed to remove {:?}: {}",
                self.leased_path, e
            );
        }
        self.released = true;
    }

    /// Path of the leased env directory (the top-level `pool_env_root`).
    pub fn leased_path(&self) -> &Path {
        &self.leased_path
    }
}

impl Drop for PoolLeaseGuard {
    fn drop(&mut self) {
        if self.released {
            return;
        }
        let Some(daemon) = self.daemon.upgrade() else {
            // Daemon already dropped; nothing to release.
            return;
        };
        // Caller forgot to call release / release_and_delete. Schedule
        // a best-effort lease release so the env doesn't stay pinned
        // forever. Do NOT delete the directory: if ownership had silently
        // transferred elsewhere, deleting here would corrupt a live
        // kernel. Orphan GC will collect the directory once nothing
        // protects it.
        warn!(
            "[runtimed] PoolLeaseGuard dropped without explicit release: {:?} \
             (releasing lease, env directory leaked until orphan GC)",
            self.leased_path
        );
        let env_type = self.env_type;
        let path = self.leased_path.clone();
        tokio::spawn(async move {
            daemon.release_pool_lease(env_type, &path).await;
        });
    }
}

/// Infix after the pool prefix that marks an environment built for a single
/// launch while the pool target is 0 (`runtimed-uv-ondemand-{uuid}`).
///
/// The pool prefix keeps kernel-teardown deletion, `pool_env_root`, and the
/// orphan sweep treating the directory like a pool env: a running kernel
/// protects it through `runtime_agent_env_path`, and an unowned one is swept.
/// The infix keeps startup recovery and `Request::Return` from adopting it as
/// a pool member. A UUID never starts with this infix.
const ON_DEMAND_ENV_INFIX: &str = "ondemand-";

fn on_demand_env_dir_name(pool_prefix: &str) -> String {
    format!("{pool_prefix}{ON_DEMAND_ENV_INFIX}{}", uuid::Uuid::new_v4())
}

/// True for a `runtimed-{uv,conda}-ondemand-*` directory name.
fn is_on_demand_env_dir(name: &str) -> bool {
    [crate::POOL_PREFIX_UV, crate::POOL_PREFIX_CONDA]
        .iter()
        .any(|prefix| {
            name.strip_prefix(prefix)
                .is_some_and(|rest| rest.starts_with(ON_DEMAND_ENV_INFIX))
        })
}

/// True when `path` lives inside an on-demand environment directory.
fn is_on_demand_env_path(path: &Path) -> bool {
    pool_env_root(path)
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(is_on_demand_env_dir)
}

/// Why `Daemon::take_uv_env` / `take_conda_env` could not provide an env.
#[derive(Debug, Clone)]
pub enum EnvAcquireError {
    /// The daemon committed shutdown before an env was ready.
    ShuttingDown,
    /// Pool-only take with a pool target of 0 and nothing left in the pool.
    PoolEmpty { env_type: EnvType },
    /// The pool has a nonzero target but no env became ready in time.
    PoolWaitTimedOut { env_type: EnvType, waited_secs: u64 },
    /// Building a dedicated env (pool target 0) failed.
    BuildFailed { env_type: EnvType, reason: String },
}

impl std::fmt::Display for EnvAcquireError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ShuttingDown => write!(f, "daemon is shutting down"),
            Self::PoolEmpty { env_type } => write!(f, "{env_type} pool is empty (target 0)"),
            Self::PoolWaitTimedOut {
                env_type,
                waited_secs,
            } => write!(
                f,
                "no {env_type} pool environment became ready within {waited_secs}s"
            ),
            Self::BuildFailed { env_type, reason } => {
                write!(f, "{env_type} environment build failed: {reason}")
            }
        }
    }
}

impl std::error::Error for EnvAcquireError {}

/// One observation of a pool, taken under its lock, that decides the next
/// step of a `take_*_env` call.
struct TakeSnapshot {
    /// Env returned by `Pool::take()` (already leased when `Some`).
    taken: Option<PooledEnv>,
    target: usize,
    /// Whether this take may build an env when the target is 0.
    build_at_target_zero: bool,
    shutting_down: bool,
    wait_expired: bool,
    /// Set when this take already spent its retry on a parked pool and the
    /// pool parked again: the last warm error.
    parked_error: Option<String>,
}

/// Next step of a `take_*_env` call.
#[derive(Debug)]
enum TakeDecision {
    /// Hand this leased pool env to the caller.
    Pooled(PooledEnv),
    /// The pool is meant to hold envs; wait for warming to produce one.
    WaitForWarm,
    /// The pool target is 0 and the caller allows it; build one env for
    /// this caller only.
    BuildOnDemand,
    /// Stop with this error.
    Unavailable(EnvAcquireError),
}

/// What a UV/Conda take does when the pool target is 0.
enum AtTargetZero {
    /// Report [`EnvAcquireError::PoolEmpty`].
    Miss,
    /// Build one env, reporting phases to the handler when given.
    Build(Option<Arc<dyn kernel_env::ProgressHandler>>),
}

/// Pure transition for `take_*_env`. A ready env always wins, so a pool
/// that still holds an env (for example a retired one after the target
/// dropped to 0) is used before anything is built.
fn decide_take(snapshot: TakeSnapshot, env_type: EnvType, wait_secs: u64) -> TakeDecision {
    if let Some(env) = snapshot.taken {
        return TakeDecision::Pooled(env);
    }
    if snapshot.shutting_down {
        return TakeDecision::Unavailable(EnvAcquireError::ShuttingDown);
    }
    if snapshot.target == 0 {
        return if snapshot.build_at_target_zero {
            TakeDecision::BuildOnDemand
        } else {
            TakeDecision::Unavailable(EnvAcquireError::PoolEmpty { env_type })
        };
    }
    if let Some(reason) = snapshot.parked_error {
        return TakeDecision::Unavailable(EnvAcquireError::BuildFailed { env_type, reason });
    }
    if snapshot.wait_expired {
        return TakeDecision::Unavailable(EnvAcquireError::PoolWaitTimedOut {
            env_type,
            waited_secs: wait_secs,
        });
    }
    TakeDecision::WaitForWarm
}

/// The pool daemon state.
pub struct Daemon {
    pub(crate) config: DaemonConfig,
    uv_pool: Mutex<Pool>,
    conda_pool: Mutex<Pool>,
    pixi_pool: Mutex<Pool>,
    shutdown: Arc<Mutex<bool>>,
    /// Serializes the causal room barrier that precedes a clean shutdown.
    /// This is separate from `shutdown`: background tasks must not observe a
    /// committed shutdown until every resident room is durably recoverable.
    shutdown_preparing: std::sync::atomic::AtomicBool,
    /// Notifier to wake up accept loops on shutdown.
    shutdown_notify: Arc<Notify>,
    /// Singleton lock - kept alive while daemon is running.
    _lock: DaemonLock,
    /// Shared in-memory Automerge settings document for live sync.
    pub(crate) settings: Arc<RwLock<SettingsDoc>>,
    host_telemetry: tokio::sync::OnceCell<crate::host_telemetry::HostTelemetry>,
    /// Broadcast channel to notify sync connections of settings changes.
    settings_changed: tokio::sync::broadcast::Sender<()>,
    /// Global Automerge pool state document (daemon-authoritative, ephemeral).
    pub(crate) pool_doc: Arc<RwLock<notebook_doc::pool_state::PoolDoc>>,
    /// Broadcast channel to notify sync connections of pool doc changes.
    pub(crate) pool_doc_changed: tokio::sync::broadcast::Sender<()>,
    /// Notifiers for pool env readiness (wakes waiters in take_*_env).
    pool_ready_uv: Notify,
    pool_ready_conda: Notify,
    pool_ready_pixi: Notify,
    /// Content-addressed blob store.
    pub(crate) blob_store: Arc<BlobStore>,
    /// Durable terminal execution-result records.
    execution_store: runtimed_client::execution_store::ExecutionStore,
    /// Local package allowlist used to auto-approve familiar dependencies.
    pub(crate) trusted_packages: TrustedPackageStore,
    /// Persistent canonical-path -> stable notebook-id registry.
    pub(crate) notebook_registry: NotebookRegistry,
    /// Cross-channel file-claim registry: leases naming which daemon
    /// process serves each canonical notebook path, shared with every
    /// other channel and worktree daemon. Written on file-backed room
    /// open, refreshed on the reaper interval, released on room
    /// close/eviction. See `runt_workspace::file_claims`.
    pub(crate) file_claims: runt_workspace::file_claims::FileClaimRegistry,
    /// HTTP port for the blob server (set after startup).
    blob_port: Mutex<Option<u16>>,
    /// When the daemon process began. Reported via Ping for diagnostics.
    started_at: chrono::DateTime<chrono::Utc>,
    /// Per-notebook Automerge sync rooms.
    /// Per-notebook Automerge sync rooms plus the canonical-path
    /// secondary index, behind a single tokio mutex inside
    /// `RoomRegistry`. The combined registry makes insert / remove and
    /// path lookup atomic against each other so a peer-connect can't
    /// race a save-as into producing two rooms for the same `.ipynb`.
    pub(crate) notebook_rooms: NotebookRooms,
    /// Set to `true` the first time any client causes a room to be
    /// acquired in `notebook_rooms` (via `get_or_create_room`). Used by
    /// the zero-room sweep-skip guard to distinguish "post-restart, no
    /// client has reconnected yet" (skip, we don't yet know what refs
    /// are needed) from "idle daemon whose user closed every notebook"
    /// (sweep — refs legitimately empty, persisted-doc walk still
    /// gathers anything the user might reopen).
    ///
    /// Flipped at acquisition, not at GC sample time, because rooms can
    /// open and close between 30-minute GC cycles. Sampling in the GC
    /// loop would miss short-lived sessions and pin the daemon back in
    /// the post-restart state forever.
    /// Hosted-bridged rooms: normalized hosted locator
    /// (`https://<host>/n/<id>`) → live bridge handle. The handle keeps the
    /// bridged room resident; requests against a hosted room are routed to
    /// the cloud instead of local kernels (see `requests::handle_notebook_request`).
    pub(crate) hosted_bridges:
        Mutex<HashMap<String, Arc<crate::notebook_sync_server::HostedBridgeHandle>>>,
    rooms_ever_seen: std::sync::atomic::AtomicBool,
    uv_warming_respawns: std::sync::atomic::AtomicU32,
    conda_warming_respawns: std::sync::atomic::AtomicU32,
    pixi_warming_respawns: std::sync::atomic::AtomicU32,
    /// Snapshot of the user's login-shell env captured once at daemon startup.
    /// Cheap to clone; merged into LaunchKernel/RestartKernel env_vars when
    /// `import_shell_environment` is on. Daemon process env stays untouched.
    pub(crate) shell_env_overlay: Arc<crate::shell_env_overlay::ShellEnvOverlay>,
    /// Shared on-demand Conda inventory; no scan is scheduled at startup.
    pub(crate) local_conda_environments: crate::local_conda_environments::LocalCondaEnvironments,
    /// Active `Handshake::EnvironmentHost` leases from hosting desktop apps.
    pub(crate) host_environment: Arc<crate::host_environment::HostEnvironmentRegistry>,
}

#[doc(hidden)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TestRecoveryManifestFacts {
    pub notebook_id: uuid::Uuid,
    pub canonical_path: Option<PathBuf>,
    pub source_phase: String,
    pub source_generation: u64,
    pub durable_head_count: usize,
    pub exported_head_count: usize,
    pub peer_change_count: usize,
    pub file_save_sequence: Option<u64>,
    pub full_head_coverage: bool,
    pub source_fingerprint_hex: String,
}

#[doc(hidden)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TestRoomRecoveryFacts {
    pub initial_load_state: String,
    pub availability: String,
    pub source_phase: String,
    pub source_generation: u64,
    pub durable_head_count: usize,
    pub exported_head_count: usize,
    pub is_degraded: bool,
    pub degraded_reason: Option<String>,
    pub auto_launch_admissions: u64,
}

pub(crate) struct SettingsJsonUpdate<T> {
    pub value: T,
    pub settings: SyncedSettings,
    pub changed: bool,
}

impl Daemon {
    /// Get the daemon's Unix socket path.
    pub fn socket_path(&self) -> &PathBuf {
        &self.config.socket_path
    }

    /// Get the default Python environment type from settings.
    pub async fn default_python_env(&self) -> crate::settings_doc::PythonEnvType {
        self.settings.read().await.get_all().default_python_env
    }

    /// Whether newly launched kernels should redact eligible environment
    /// variable values from textual outputs.
    pub async fn redact_env_values_in_outputs(&self) -> bool {
        self.settings
            .read()
            .await
            .get_all()
            .redact_env_values_in_outputs
    }

    /// Snapshot of the user's login-shell env captured at daemon startup.
    pub fn shell_env_overlay(&self) -> Arc<crate::shell_env_overlay::ShellEnvOverlay> {
        self.shell_env_overlay.clone()
    }

    /// Whether to merge the captured shell-env overlay into kernel launch
    /// env_vars. When off, kernels only see the daemon's own (launchd-minimal)
    /// env plus the uv/pixi vars the daemon already injects.
    pub async fn import_shell_environment(&self) -> bool {
        self.settings
            .read()
            .await
            .get_all()
            .import_shell_environment
    }

    /// Mutate canonical `settings.json` first, then refresh the in-memory
    /// Automerge projection used by settings sync.
    ///
    /// If the file is absent, the current in-memory projection seeds the new
    /// JSON file. Invalid JSON is returned as an error and is never overwritten.
    pub(crate) async fn update_settings_json<T>(
        &self,
        mutator: impl FnOnce(&mut SyncedSettings) -> T,
    ) -> anyhow::Result<SettingsJsonUpdate<T>> {
        let json_path = self.config.resolved_settings_json_path();
        let update = {
            let mut doc = self.settings.write().await;
            let current = match crate::settings_doc::read_synced_settings_json(&json_path) {
                Ok(settings) => settings,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => doc.get_all(),
                Err(error) => return Err(error.into()),
            };

            let mut next = current.clone();
            let value = mutator(&mut next);
            if next == current {
                return Ok(SettingsJsonUpdate {
                    value,
                    settings: next,
                    changed: false,
                });
            }

            crate::settings_doc::write_synced_settings_json(&json_path, &next)?;
            *doc = SettingsDoc::from_synced_settings(&next);

            SettingsJsonUpdate {
                value,
                settings: next,
                changed: true,
            }
        };

        let _ = self.settings_changed.send(());

        Ok(update)
    }

    /// Get the default pixi packages from settings.
    pub async fn default_pixi_packages(&self) -> Vec<String> {
        self.settings.read().await.get_all().pixi.default_packages
    }

    /// Get the full list of UV pool packages (base + user default_packages).
    pub async fn uv_pool_packages(&self) -> Vec<String> {
        let settings = self.settings.read().await;
        let synced = settings.get_all();
        uv_prewarmed_packages(
            &synced.uv.default_packages,
            synced.install_default_data_packages,
        )
    }

    /// Snapshot the user's feature-flag settings.
    pub async fn feature_flags(&self) -> notebook_protocol::protocol::FeatureFlags {
        self.settings.read().await.get_all().feature_flags()
    }

    /// Release a pool lease after ownership has transferred to a runtime,
    /// cache, return path, or explicit delete path.
    pub(crate) async fn release_pool_lease(&self, env_type: EnvType, path: &Path) {
        self.pool_for(env_type).lock().await.release_lease(path);
    }

    #[cfg(test)]
    pub(crate) async fn add_test_pool_env(&self, env: PooledEnv) {
        self.pool_for(env.env_type).lock().await.add(env);
    }

    fn pool_for(&self, env_type: EnvType) -> &Mutex<Pool> {
        match env_type {
            EnvType::Uv => &self.uv_pool,
            EnvType::Conda => &self.conda_pool,
            EnvType::Pixi => &self.pixi_pool,
        }
    }

    fn pool_ready_for(&self, env_type: EnvType) -> &Notify {
        match env_type {
            EnvType::Uv => &self.pool_ready_uv,
            EnvType::Conda => &self.pool_ready_conda,
            EnvType::Pixi => &self.pool_ready_pixi,
        }
    }

    /// Delete `runtimed-{uv,conda,pixi}-*` directories under the cache that
    /// no pool tracks (available, warming, or leased) and no running
    /// kernel claims via `runtime_agent_env_path`. Returns the number of
    /// directories removed.
    ///
    /// Extracted from `env_gc_loop` so the regression test can drive the
    /// sweep without spinning the 30-min loop. The lease-set protection
    /// (via `Pool::tracked_paths`) is the load-bearing invariant under
    /// test: if leased paths ever fall out of `tracked_paths`, this sweep
    /// will delete envs out from under in-flight launches.
    pub(crate) async fn sweep_orphan_pool_envs(
        &self,
        in_use: &std::collections::HashSet<PathBuf>,
    ) -> usize {
        let cache_dir = &self.config.cache_dir;
        if !cache_dir.exists() {
            return 0;
        }
        // Collect pool-tracked paths, normalised to top-level pool dirs so
        // pixi's nested venv_path (runtimed-pixi-{uuid}/.pixi/envs/default)
        // matches the top-level directory that the scan below sees. Also
        // includes warming paths (mid-creation) and leased paths
        // (taken-but-not-yet-attached) to avoid racing with in-flight
        // launches and warmup tasks.
        let mut tracked: std::collections::HashSet<PathBuf> = std::collections::HashSet::new();
        tracked.extend(self.uv_pool.lock().await.tracked_paths());
        tracked.extend(self.conda_pool.lock().await.tracked_paths());
        tracked.extend(self.pixi_pool.lock().await.tracked_paths());

        let mut orphans_deleted = 0;
        let Ok(mut entries) = tokio::fs::read_dir(cache_dir).await else {
            return 0;
        };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let name = entry.file_name().to_string_lossy().to_string();
            if !is_pool_env_dir(&name) {
                continue;
            }
            let path = entry.path();
            if tracked.contains(&path) || in_use.contains(&path) {
                continue;
            }
            if !is_within_cache_dir(&path, cache_dir) {
                warn!(
                    "[runtimed] GC: refusing to delete {:?} (not within cache dir)",
                    path
                );
                continue;
            }
            info!("[runtimed] GC: removing orphaned pool env {:?}", path);
            if let Err(e) = tokio::fs::remove_dir_all(&path).await {
                warn!(
                    "[runtimed] GC: failed to remove orphaned pool env {:?}: {}",
                    path, e
                );
            } else {
                orphans_deleted += 1;
            }
        }
        if orphans_deleted > 0 {
            info!(
                "[runtimed] GC: cleaned up {} orphaned pool environments",
                orphans_deleted
            );
        }
        orphans_deleted
    }

    /// Get the full list of Conda pool packages (base + user default_packages).
    pub async fn conda_pool_packages(&self) -> Vec<String> {
        let settings = self.settings.read().await;
        let synced = settings.get_all();
        conda_prewarmed_packages(
            &synced.conda.default_packages,
            synced.install_default_data_packages,
        )
    }

    /// Test-only convenience that constructs a `Daemon` with an empty shell-env
    /// overlay. Integration tests reach this through the crate's public surface.
    #[doc(hidden)]
    pub fn new_for_test(mut config: DaemonConfig) -> Result<Arc<Self>, DaemonLockError> {
        // Test daemons must never write into the real shared file-claim
        // registry; force a config-scoped (tempdir-scoped) one when the
        // test did not pick its own.
        if config.file_claims_dir.is_none() {
            config.file_claims_dir = Some(config.cache_dir.join("file-claims"));
        }
        Self::new_with_overlay(config, || {
            crate::shell_env_overlay::ShellEnvOverlay::empty()
        })
    }

    /// Create a new daemon with the given configuration.
    ///
    /// Returns an error on lock contention or a failure to access the lock.
    pub fn new(config: DaemonConfig) -> Result<Arc<Self>, DaemonLockError> {
        Self::new_with_overlay(config, crate::shell_env_overlay::ShellEnvOverlay::capture)
    }

    fn new_with_overlay(
        config: DaemonConfig,
        overlay_provider: impl FnOnce() -> crate::shell_env_overlay::ShellEnvOverlay,
    ) -> Result<Arc<Self>, DaemonLockError> {
        // Acquire the singleton lock BEFORE capturing the shell env. Duplicate
        // launchd/double-click starts hit this path, and we don't want them to
        // pay the up-to-3s shell-capture cost or run rc files for side effects
        // before discovering the existing daemon and exiting cleanly.
        let lock = DaemonLock::try_acquire(config.lock_dir.as_ref())?;

        let shell_env_overlay = Arc::new(overlay_provider());
        tracing::info!(
            "Shell env overlay: {} entries captured",
            shell_env_overlay.len()
        );

        // Load or create the in-memory settings document. settings.json is
        // canonical; the legacy Automerge file is read only for one-time
        // migration when JSON is missing.
        let automerge_path = legacy_settings_doc_path(&config);
        let json_path = config.resolved_settings_json_path();
        let settings = SettingsDoc::load_or_create(&automerge_path, Some(&json_path));

        // Pool sizes now come from settings.json (imported via apply_json_changes)
        // or from SettingsDoc defaults if not set in JSON.

        // Write the settings JSON Schema for editor autocomplete
        if let Err(e) = crate::settings_doc::write_settings_schema() {
            tracing::warn!("[settings] Failed to write schema file: {}", e);
        }

        let (settings_changed, _) = tokio::sync::broadcast::channel(16);
        let (pool_doc_changed, _) = tokio::sync::broadcast::channel(16);
        let pool_doc = Arc::new(RwLock::new(notebook_doc::pool_state::PoolDoc::new()));

        let blob_store = Arc::new(BlobStore::new(config.blob_store_dir.clone()));
        let execution_store = runtimed_client::execution_store::ExecutionStore::new(
            config.execution_store_dir.clone(),
        );
        let trusted_packages =
            match TrustedPackageStore::open(config.trusted_packages_db_path.clone()) {
                Ok(store) => {
                    seed_trusted_defaults(&store);
                    store
                }
                Err(error) => TrustedPackageStore::unavailable(error.to_string()),
            };
        log_store_unavailable(&trusted_packages);

        let notebook_registry = NotebookRegistry::open(config.notebook_registry_db_path.clone())
            .unwrap_or_else(|error| NotebookRegistry::unavailable(error.to_string()));
        if let Some(reason) = notebook_registry.unavailable_reason() {
            warn!("[notebook-registry] unavailable; notebook ids will be fresh per run: {reason}");
        }

        let file_claims = match &config.file_claims_dir {
            Some(dir) => runt_workspace::file_claims::FileClaimRegistry::at_dir(dir.clone()),
            None => runt_workspace::file_claims::FileClaimRegistry::shared(),
        };

        let host_environment = Arc::new(crate::host_environment::HostEnvironmentRegistry::new());
        let initial_pool_settings = settings.get_all();
        let initial_uv_pool_size =
            effective_pool_target(config.uv_pool_size, initial_pool_settings.uv_pool_size);
        let initial_conda_pool_size = if config.environment_host_grace_secs > 0 {
            0
        } else {
            effective_pool_target(
                config.conda_pool_size,
                initial_pool_settings.conda_pool_size,
            )
        };
        let initial_pixi_pool_size =
            effective_pool_target(config.pixi_pool_size, initial_pool_settings.pixi_pool_size);

        Ok(Arc::new(Self {
            uv_pool: Mutex::new(Pool::new(initial_uv_pool_size, config.max_age_secs)),
            conda_pool: Mutex::new(Pool::new(initial_conda_pool_size, config.max_age_secs)),
            pixi_pool: Mutex::new(Pool::new(initial_pixi_pool_size, config.max_age_secs)),
            config,
            shutdown: Arc::new(Mutex::new(false)),
            shutdown_preparing: std::sync::atomic::AtomicBool::new(false),
            shutdown_notify: Arc::new(Notify::new()),
            pool_ready_uv: Notify::new(),
            pool_ready_conda: Notify::new(),
            pool_ready_pixi: Notify::new(),
            _lock: lock,
            settings: Arc::new(RwLock::new(settings)),
            host_telemetry: tokio::sync::OnceCell::new(),
            settings_changed,
            pool_doc,
            pool_doc_changed,
            blob_store,
            execution_store,
            trusted_packages,
            notebook_registry,
            file_claims,
            blob_port: Mutex::new(None),
            started_at: chrono::Utc::now(),
            notebook_rooms: Arc::new(RoomRegistry::with_host_environment(Arc::clone(
                &host_environment,
            ))),
            hosted_bridges: Mutex::new(HashMap::new()),
            rooms_ever_seen: std::sync::atomic::AtomicBool::new(false),
            uv_warming_respawns: std::sync::atomic::AtomicU32::new(0),
            conda_warming_respawns: std::sync::atomic::AtomicU32::new(0),
            pixi_warming_respawns: std::sync::atomic::AtomicU32::new(0),
            shell_env_overlay,
            local_conda_environments: Default::default(),
            host_environment,
        }))
    }

    /// True while a hosting desktop app holds a `HostManaged` conda lease.
    pub fn is_conda_host_managed(&self) -> bool {
        self.host_environment.is_conda_host_managed()
    }

    async fn sync_host_managed_on_rooms(&self) {
        for (_, room) in self.notebook_rooms.snapshot().await {
            room.publish_host_managed();
        }
    }

    async fn handle_environment_host_connection<S>(
        self: &Arc<Self>,
        mut stream: S,
        conda_mode: notebook_protocol::connection::EnvironmentHostCondaMode,
        project_file_order: notebook_protocol::connection::EnvironmentHostProjectFileOrder,
    ) -> anyhow::Result<()>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send,
    {
        let guard = self
            .host_environment
            .register(conda_mode, project_file_order);
        info!(
            "[runtimed] EnvironmentHost lease registered (conda_mode={:?}, project_file_order={:?})",
            conda_mode, project_file_order
        );
        if self.is_conda_host_managed() {
            // The warming loop does this too, but not until a build it has
            // already started finishes.
            self.conda_pool.lock().await.set_target(0);
            self.pool_ready_conda.notify_waiters();
        }
        self.sync_host_managed_on_rooms().await;

        let ack = notebook_protocol::connection::EnvironmentHostAck { ok: true };
        if let Err(error) = notebook_protocol::connection::send_json_frame(&mut stream, &ack).await
        {
            drop(guard);
            self.sync_host_managed_on_rooms().await;
            return Err(error);
        }

        // The lease ends on EOF, an error, or any byte. Windows named pipes have
        // no half-close, so the client sends a byte to ask for release and then
        // waits for this side to hang up.
        let mut buf = [0u8; 1];
        tokio::select! {
            _ = self.shutdown_notify.notified() => {}
            _ = tokio::io::AsyncReadExt::read(&mut stream, &mut buf) => {}
        }

        drop(guard);
        info!(
            "[runtimed] EnvironmentHost lease disconnected (conda_mode={:?}, project_file_order={:?})",
            self.host_environment.effective_policy().conda_mode,
            self.host_environment.effective_policy().project_file_order
        );
        self.sync_host_managed_on_rooms().await;
        Ok(())
    }

    /// Trigger a graceful shutdown of the daemon.
    ///
    /// A clean shutdown is not published to background tasks or server loops
    /// until every room passes its causal durability barrier. When a room is
    /// degraded or its journal cannot be flushed, the daemon keeps serving the
    /// resident room so the caller can reconcile it and retry shutdown.
    ///
    /// Used by both signal handlers and the RPC shutdown command.
    pub async fn trigger_shutdown(&self) -> anyhow::Result<()> {
        use std::sync::atomic::Ordering;

        if *self.shutdown.lock().await {
            return Ok(());
        }

        if self
            .shutdown_preparing
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            anyhow::bail!("clean shutdown is already preparing");
        }

        if let Err(error) = self.shutdown_notebook_rooms().await {
            warn!(
                "[runtimed] clean shutdown blocked; daemon remains available for recovery: {}",
                error
            );
            self.shutdown_preparing.store(false, Ordering::Release);
            return Err(error);
        }

        *self.shutdown.lock().await = true;
        self.shutdown_notify.notify_waiters();
        Ok(())
    }

    /// Notifications wake accept loops; the committed flag is the authority.
    /// Register before checking it so shutdown cannot fall between the check
    /// and the wait, or disappear between two accepted connections.
    async fn wait_for_shutdown(&self) {
        loop {
            let notified = self.shutdown_notify.notified();
            let committed = {
                let shutdown = self.shutdown.lock().await;
                *shutdown
            };
            if committed {
                return;
            }
            notified.await;
        }
    }

    /// Establish the same causal journal barrier used by room reaping before
    /// a clean daemon shutdown releases the room. Source publication journals
    /// its complete staged generation before touching the live document, so a
    /// loading room only needs to prove that its currently visible heads are
    /// already contained by that durable union. Once interactive, daemon-side
    /// mutations are captured in one final complete snapshot first.
    async fn await_room_durability_on_shutdown(
        room: &Arc<crate::notebook_sync_server::NotebookRoom>,
    ) -> Result<(), crate::notebook_sync_server::durability::RoomDurabilityError> {
        Self::await_room_durability_on_shutdown_with_source_timeout(
            room,
            std::time::Duration::from_secs(5),
        )
        .await
    }

    async fn await_room_durability_on_shutdown_with_source_timeout(
        room: &Arc<crate::notebook_sync_server::NotebookRoom>,
        source_timeout: std::time::Duration,
    ) -> Result<(), crate::notebook_sync_server::durability::RoomDurabilityError> {
        use crate::notebook_sync_server::durability::DurableMutation;

        if room.is_loading() {
            let settled = room
                .lifecycle
                .wait_for_source_settled(source_timeout)
                .await
                .into_current();
            if settled.is_in_progress() {
                // Leave both source publication and journal commits live. A
                // shutdown retry can claim the causal cut after the room-owned
                // task settles; freezing here would manufacture a false
                // durability failure in an otherwise healthy import.
                return Err(crate::notebook_sync_server::durability::RoomDurabilityError::TimedOut);
            }
        }

        let required_heads = {
            let mut doc = room.doc.write().await;
            crate::notebook_sync_server::durability::run_blocking_durability_boundary(|| {
                let heads = doc.get_heads();
                let required_heads = heads.iter().map(ToString::to_string).collect::<Vec<_>>();
                // Commit synchronously while the live document lock is held,
                // then freeze the journal before releasing that lock. Every
                // later peer/daemon mutation will fail its commit and roll
                // back, so these heads are the shutdown transaction's exact
                // causal cut.
                room.durability.commit_snapshot(
                    &doc.save(),
                    heads.iter().map(|head| head.0).collect::<Vec<_>>(),
                    DurableMutation::Daemon,
                )?;
                room.durability.freeze_commits();
                Ok::<_, crate::notebook_sync_server::durability::RoomDurabilityError>(
                    required_heads,
                )
            })?
        };

        room.durability
            .await_durable(&required_heads, std::time::Duration::from_secs(5))
            .await?;
        Ok(())
    }

    /// Only a failed durability boundary requires resident repair. A source
    /// failure/conflict with a healthy recovery journal is itself durable
    /// recovery evidence and may be reaped or cleanly shut down; reopening
    /// reconstructs the same Degraded lifecycle from disk plus journal.
    fn room_requires_durability_repair(room: &crate::notebook_sync_server::NotebookRoom) -> bool {
        room.durability.status().requires_durability_repair()
    }

    fn mark_room_durability_degraded(
        room: &crate::notebook_sync_server::NotebookRoom,
        reason: String,
        document_heads: Vec<String>,
    ) {
        room.durability.mark_degraded(
            crate::notebook_sync_server::durability::DegradationKind::DurabilityBoundary,
            reason.clone(),
        );
        room.lifecycle
            .mark_degraded(reason.clone(), document_heads, true);
        let _ = room.state.with_doc(|state| {
            state.set_file_source_issue(Some(&runtime_doc::FileSourceIssue::Degraded {
                reason: reason.clone(),
            }))
        });
    }

    async fn await_reaper_durability(
        room: &crate::notebook_sync_server::NotebookRoom,
        required_heads: &[String],
        timeout: std::time::Duration,
    ) -> Result<(), crate::notebook_sync_server::durability::RoomDurabilityError> {
        match room.durability.await_durable(required_heads, timeout).await {
            Ok(_) => Ok(()),
            Err(error) => {
                let reason = format!("reaper durable-head wait failed: {error}");
                Self::mark_room_durability_degraded(room, reason, required_heads.to_vec());
                Err(error)
            }
        }
    }

    /// Stop runtime agents and establish every room's final causal durability
    /// barrier. The registry is drained only after every barrier succeeds. A
    /// failed room remains registered and degraded so shutdown cannot report a
    /// clean commit after discarding unsaved recovery state.
    async fn shutdown_notebook_rooms(&self) -> anyhow::Result<()> {
        let shutdown_rooms = self.notebook_rooms.freeze_publication_and_snapshot().await;
        let mut durability_failures = Vec::new();

        for (notebook_uuid, room) in &shutdown_rooms {
            // Shut down runtime agent via RPC before dropping handle.
            {
                let has_runtime_agent = room.runtime_agent_request_tx.lock().await.is_some();
                if has_runtime_agent {
                    info!(
                        "[runtimed] Shutting down runtime agent for notebook on exit: {}",
                        notebook_uuid
                    );
                    let _ = tokio::time::timeout(
                        std::time::Duration::from_secs(10),
                        crate::notebook_sync_server::send_runtime_agent_request(
                            room,
                            notebook_protocol::protocol::RuntimeAgentRequest::ShutdownKernel,
                        ),
                    )
                    .await;
                }
                // Dropping the Unix handle requests graceful termination. If the
                // runtime stops polling its watcher, the watcher owner kills the group on drop.
                {
                    let mut ra_guard = room.runtime_agent_handle.lock().await;
                    *ra_guard = None;
                }
                {
                    let mut tx = room.runtime_agent_request_tx.lock().await;
                    *tx = None;
                }
            }

            if Self::room_requires_durability_repair(room) {
                room.durability.freeze_commits();
                let reason = room
                    .durability
                    .status()
                    .degraded_reason()
                    .or_else(|| room.lifecycle.availability().status().reason.clone())
                    .unwrap_or_else(|| {
                        "room is degraded and requires explicit durability repair".to_string()
                    });
                let heads = {
                    let mut doc = room.doc.write().await;
                    doc.get_heads()
                        .iter()
                        .map(ToString::to_string)
                        .collect::<Vec<_>>()
                };
                Self::mark_room_durability_degraded(room, reason.clone(), heads);
                warn!(
                    "[runtimed] clean shutdown retained degraded room {}: {}",
                    notebook_uuid, reason
                );
                durability_failures.push(format!("{notebook_uuid}: {reason}"));
                continue;
            }

            if let Err(error) = Self::await_room_durability_on_shutdown(room).await {
                if matches!(
                    error,
                    crate::notebook_sync_server::durability::RoomDurabilityError::TimedOut
                ) && room.is_loading()
                {
                    warn!(
                        "[runtimed] clean shutdown retained active source task for {}; retry after it settles",
                        notebook_uuid
                    );
                    durability_failures.push(format!(
                        "{notebook_uuid}: source publication is still active"
                    ));
                    continue;
                }
                let reason = format!("clean-shutdown durability barrier failed: {error}");
                let heads = {
                    let mut doc = room.doc.write().await;
                    doc.get_heads()
                        .iter()
                        .map(ToString::to_string)
                        .collect::<Vec<_>>()
                };
                Self::mark_room_durability_degraded(room, reason.clone(), heads);
                warn!(
                    "[runtimed] {} for {}; preserving the last complete recovery record",
                    reason, notebook_uuid
                );
                durability_failures.push(format!("{notebook_uuid}: {error}"));
            }
        }

        if !durability_failures.is_empty() {
            for (_, room) in &shutdown_rooms {
                room.durability.thaw_commits();
            }
            self.notebook_rooms.thaw_publication().await;
            anyhow::bail!(
                "clean shutdown retained {} room(s) after durability failure: {}",
                durability_failures.len(),
                durability_failures.join("; ")
            );
        }

        let drained_rooms = self.notebook_rooms.drain().await;
        // Clean shutdown means this process no longer serves any path;
        // release the claims so another daemon can open the files without
        // waiting out the pid-liveness check on a lingering record.
        let claim_owner = self.file_claim_owner();
        for (_, room) in &drained_rooms {
            if let Some(path) = room.file_binding.path().await {
                let _ = self.file_claims.release(&path, &claim_owner);
            }
        }
        Ok(())
    }

    /// Build the `DaemonInfo` response from live daemon state.
    ///
    /// This carries `pid`, `version`, `started_at`, `blob_port`, plus the
    /// dev-mode worktree fields so clients can query the daemon directly over
    /// the socket. Keeping it in its own message (not overloaded onto `Pong`)
    /// means the frequent liveness-check path stays tiny and the one-shot
    /// discovery path carries the full payload.
    async fn build_daemon_info(&self) -> Response {
        let blob_port = *self.blob_port.lock().await;
        let (worktree_path, workspace_description) = if runt_workspace::is_dev_mode() {
            (
                runt_workspace::get_workspace_path().map(|p| p.to_string_lossy().to_string()),
                runt_workspace::get_workspace_name(),
            )
        } else {
            (None, None)
        };
        Response::DaemonInfo {
            host_telemetry: true,
            host_telemetry_enabled: crate::host_telemetry::emission_enabled(),
            protocol_version: notebook_protocol::connection::PROTOCOL_VERSION.into(),
            daemon_api_version: runtimed_client::protocol::DAEMON_API_VERSION,
            daemon_version: crate::daemon_version().to_string(),
            pid: std::process::id(),
            started_at: self.started_at,
            blob_port,
            execution_store_dir: Some(
                self.config
                    .execution_store_dir
                    .to_string_lossy()
                    .to_string(),
            ),
            worktree_path,
            workspace_description,
        }
    }

    async fn build_execution_result(&self, execution_id: String) -> Response {
        if let Some(record) = self.execution_store.read_record(&execution_id).await {
            return Response::ExecutionResult { record };
        }

        let rooms: Vec<_> = self
            .notebook_rooms
            .snapshot()
            .await
            .into_iter()
            .map(|(_, room)| room)
            .collect();

        for room in rooms {
            let Some(exec) = room
                .state
                .read(|state_doc| {
                    state_doc
                        .read_state()
                        .executions
                        .get(&execution_id)
                        .cloned()
                })
                .unwrap_or_default()
            else {
                continue;
            };
            if !matches!(exec.status.as_str(), "done" | "error") {
                continue;
            }

            let notebook_path = room
                .file_binding
                .path()
                .await
                .map(|path| path.to_string_lossy().to_string());
            let record =
                runtimed_client::execution_store::ExecutionRecord::from_notebook_execution_state(
                    &execution_id,
                    room.id.to_string(),
                    notebook_path,
                    &exec,
                );

            if let Err(e) = self.execution_store.write_record(record.clone()).await {
                warn!(
                    "[execution-store] Failed to persist live execution record {}: {}",
                    execution_id, e
                );
            }
            return Response::ExecutionResult { record };
        }

        Response::Error {
            message: format!("Execution not found in durable store: {execution_id}"),
        }
    }

    /// Snapshot tokio runtime metrics for diagnostics.
    ///
    /// Uses only stable APIs (`worker_total_busy_duration`,
    /// `worker_park_count`, `num_alive_tasks`, `global_queue_depth`).
    /// Per-worker steal/poll counts require `tokio_unstable` and are
    /// omitted to avoid a build-time cfg flag.
    fn build_runtime_metrics(&self) -> Response {
        let metrics = tokio::runtime::Handle::current().metrics();
        let n = metrics.num_workers();

        let uptime = chrono::Utc::now()
            .signed_duration_since(self.started_at)
            .to_std()
            .unwrap_or_default();

        let mut worker_busy_us = Vec::with_capacity(n);
        let mut worker_park_count = Vec::with_capacity(n);
        for i in 0..n {
            worker_busy_us.push(metrics.worker_total_busy_duration(i).as_micros() as u64);
            worker_park_count.push(metrics.worker_park_count(i));
        }

        Response::RuntimeMetrics {
            num_workers: n,
            num_alive_tasks: metrics.num_alive_tasks(),
            global_queue_depth: metrics.global_queue_depth(),
            worker_busy_us,
            worker_park_count,
            uptime_us: uptime.as_micros() as u64,
        }
    }

    /// Get the room eviction delay.
    ///
    /// Returns the eviction delay duration.
    ///
    /// Uses the config override if set (for tests), otherwise reads from
    /// the user's `keep_alive_secs` setting. Clamps to valid range (5s to 7 days)
    /// to prevent accidental instant eviction or extreme values.
    pub async fn room_eviction_delay(&self) -> std::time::Duration {
        // Test override for predictable eviction in tests
        if let Some(ms) = self.config.room_eviction_delay_ms {
            return std::time::Duration::from_millis(ms);
        }
        let settings = self.settings.read().await;
        let secs = settings
            .get_u64("keep_alive_secs")
            .unwrap_or(crate::settings_doc::DEFAULT_KEEP_ALIVE_SECS)
            .clamp(
                crate::settings_doc::MIN_KEEP_ALIVE_SECS,
                crate::settings_doc::MAX_KEEP_ALIVE_SECS,
            );
        std::time::Duration::from_secs(secs)
    }

    /// Idle peer timeout — how long a connected peer can go without sending
    /// any inbound frames before the daemon forcibly disconnects it.
    ///
    /// This is a safety net for orphaned connections (e.g. a proxy process that
    /// exited without cleanly closing its socket). In production the MCP child
    /// sends periodic Automerge sync and presence frames, so a healthy peer
    /// never hits this. In test mode the timeout is shorter to keep tests fast.
    pub fn idle_peer_timeout(&self) -> std::time::Duration {
        if let Some(ms) = self.config.idle_peer_timeout_ms {
            return std::time::Duration::from_millis(ms);
        }
        if self.config.room_eviction_delay_ms.is_some() {
            // Tests: 30 seconds
            return std::time::Duration::from_secs(30);
        }
        // Production: 5 minutes
        std::time::Duration::from_secs(300)
    }

    /// Run the daemon server.
    pub async fn run(self: Arc<Self>) -> anyhow::Result<()> {
        // Platform-specific setup
        #[cfg(unix)]
        prepare_unix_socket_path(&self.config.socket_path).await?;

        // Start the blob HTTP server (also serves renderer plugin assets)
        match blob_server::start_blob_server(
            self.blob_store.clone(),
            Some(self.clone()),
            self.config.use_preferred_blob_port,
        )
        .await
        {
            Ok(port) => {
                info!("[runtimed] Blob server started on port {}", port);
                *self.blob_port.lock().await = Some(port);
                Some(port)
            }
            Err(e) => {
                error!("[runtimed] Failed to start blob server: {}", e);
                None
            }
        };

        // Bind the Unix socket early so clients can connect (and ping) while
        // the rest of initialisation finishes.  The accept loop runs later.
        #[cfg(unix)]
        let unix_listener = {
            let listener = bind_private_unix_listener(&self.config.socket_path)?;
            info!("[runtimed] Listening on {:?}", self.config.socket_path);
            listener
        };

        // Reap any orphaned agent process groups from a previous crash
        #[cfg(unix)]
        {
            let reaped = crate::process_groups::reap_orphaned_agents();
            if reaped > 0 {
                info!(
                    "[runtimed] Reaped {} orphaned agent process group(s)",
                    reaped
                );
            }
        }

        // Sweep stale IPC socket files from a previous daemon session.
        // The singleton lock guarantees no live kernels exist at this
        // point, so any `kernel-*-ipc-*` files are leftovers from a
        // crash and can be safely removed.
        #[cfg(unix)]
        {
            let ipc_dir = runtimed_client::ipc_socket_dir();
            if ipc_dir.is_dir() {
                let mut swept = 0usize;
                if let Ok(entries) = std::fs::read_dir(&ipc_dir) {
                    for entry in entries.flatten() {
                        if let Some(name) = entry.file_name().to_str() {
                            if name.starts_with("kernel-")
                                && name.contains("-ipc-")
                                && std::fs::remove_file(entry.path()).is_ok()
                            {
                                swept += 1;
                            }
                        }
                    }
                }
                if swept > 0 {
                    info!(
                        "[runtimed] Swept {} stale IPC socket file(s) from {:?}",
                        swept, ipc_dir
                    );
                }
            }
        }

        // Register global shutdown trigger for notebook_sync_server debouncers.
        {
            let shutdown_daemon = self.clone();
            crate::notebook_sync_server::register_shutdown_trigger(Arc::new(move || {
                let d = shutdown_daemon.clone();
                tokio::spawn(async move { d.trigger_shutdown().await });
            }));
        }

        // Find and reuse existing environments from previous runs
        self.find_existing_environments().await;

        // Seed PoolDoc with initial state (pool sizes, any recovered envs)
        self.update_pool_doc().await;

        // Spawn the warming loops
        let uv_daemon = self.clone();
        let uv_panic_daemon = self.clone();
        spawn_supervised(
            "uv-warming-loop",
            async move { uv_daemon.uv_warming_loop().await },
            move |_| {
                use std::sync::atomic::Ordering;
                if uv_panic_daemon
                    .uv_warming_respawns
                    .compare_exchange(0, 1, Ordering::SeqCst, Ordering::Relaxed)
                    .is_ok()
                {
                    let d = uv_panic_daemon.clone();
                    let d2 = uv_panic_daemon;
                    spawn_supervised(
                        "uv-warming-loop",
                        async move { d.uv_warming_loop().await },
                        move |_| {
                            tokio::spawn(async move { d2.trigger_shutdown().await });
                        },
                    );
                } else {
                    let d = uv_panic_daemon;
                    tokio::spawn(async move { d.trigger_shutdown().await });
                }
            },
        );

        let conda_daemon = self.clone();
        let conda_panic_daemon = self.clone();
        spawn_supervised(
            "conda-warming-loop",
            async move { conda_daemon.conda_warming_loop().await },
            move |_| {
                use std::sync::atomic::Ordering;
                if conda_panic_daemon
                    .conda_warming_respawns
                    .compare_exchange(0, 1, Ordering::SeqCst, Ordering::Relaxed)
                    .is_ok()
                {
                    let d = conda_panic_daemon.clone();
                    let d2 = conda_panic_daemon;
                    spawn_supervised(
                        "conda-warming-loop",
                        async move { d.conda_warming_loop().await },
                        move |_| {
                            tokio::spawn(async move { d2.trigger_shutdown().await });
                        },
                    );
                } else {
                    let d = conda_panic_daemon;
                    tokio::spawn(async move { d.trigger_shutdown().await });
                }
            },
        );

        let pixi_daemon = self.clone();
        let pixi_panic_daemon = self.clone();
        spawn_supervised(
            "pixi-warming-loop",
            async move { pixi_daemon.pixi_warming_loop().await },
            move |_| {
                use std::sync::atomic::Ordering;
                if pixi_panic_daemon
                    .pixi_warming_respawns
                    .compare_exchange(0, 1, Ordering::SeqCst, Ordering::Relaxed)
                    .is_ok()
                {
                    let d = pixi_panic_daemon.clone();
                    let d2 = pixi_panic_daemon;
                    spawn_supervised(
                        "pixi-warming-loop",
                        async move { d.pixi_warming_loop().await },
                        move |_| {
                            tokio::spawn(async move { d2.trigger_shutdown().await });
                        },
                    );
                } else {
                    let d = pixi_panic_daemon;
                    tokio::spawn(async move { d.trigger_shutdown().await });
                }
            },
        );

        // Spawn the environment GC loop
        let gc_daemon = self.clone();
        spawn_best_effort("env-gc-loop", async move {
            gc_daemon.env_gc_loop().await;
        });

        // Spawn the ghost-room reaper: removes notebook rooms that have
        // been kernel-less and peer-less for longer than `GHOST_ROOM_TTL`.
        // Rooms stay resident across kernel teardown so a reconnecting
        // peer finds the doc, outputs, and file binding intact; the
        // reaper draws the line at "no one has touched this in a day."
        let reaper_daemon = self.clone();
        spawn_best_effort("ghost-room-reaper", async move {
            reaper_daemon.ghost_room_reaper_loop().await;
        });

        // Spawn the file-claim reconciler: holds cross-daemon claims for
        // rooms with peers or unexported state, and releases the claim
        // of a clean idle room after a short grace so other daemon
        // processes can take the path without waiting on room eviction.
        let claims_daemon = self.clone();
        spawn_best_effort("file-claim-reconciler", async move {
            claims_daemon.file_claim_reconciler_loop().await;
        });

        // Spawn the settings.json file watcher
        let watcher_daemon = self.clone();
        spawn_best_effort("watch-settings-json", async move {
            watcher_daemon.watch_settings_json().await;
        });

        // Platform-specific accept loop
        #[cfg(unix)]
        {
            self.run_unix_server(unix_listener).await?;
        }

        #[cfg(windows)]
        {
            self.run_windows_server().await?;
        }

        // Shut down hosted bridges before draining rooms so their reservations
        // release and room cleanup proceeds through the normal exit path.
        self.shutdown_hosted_bridges().await;

        // Shut down all runtime agents before exiting.
        //
        // Runtime agents are spawned in their own process group (process_group(0)),
        // so they do NOT receive the SIGINT/SIGTERM that the daemon receives.
        // Managed kernels inherit the agent's PGID. Installed kernels have
        // separate groups whose guards observe EOF when the agent dies.
        //
        // Without explicit shutdown here, agent process groups become orphans.
        // We cannot rely on Drop alone because:
        //   1. The runtime agent handle is behind Arc<Mutex<Option<...>>> inside
        //      Arc<NotebookRoom> — multiple spawned tasks hold Arc clones that
        //      may not all unwind during tokio runtime teardown.
        //   2. A second ctrl-c or SIGKILL skips destructors entirely.
        //
        // To avoid holding the notebook_rooms lock across .await points, first
        // snapshot the map into an owned collection. Keep the rooms registered
        // until their runtime agents stop and their causal journal barriers
        // finish; only then drain the registry as the shutdown commit point.
        let room_shutdown_result = self.shutdown_notebook_rooms().await;

        // Cleanup socket (Unix only - named pipes don't need cleanup)
        #[cfg(unix)]
        tokio::fs::remove_file(&self.config.socket_path).await.ok();

        room_shutdown_result?;
        Ok(())
    }

    /// Resolve a file-backed room identity without making the best-effort path
    /// registry a single point of failure for crash recovery.
    ///
    /// The registry remains the fast-path and binding authority. On a miss (or
    /// when the registry itself is unavailable), inspect the authoritative
    /// recovery journals by canonical path before assigning a new UUID. This
    /// closes the promotion/restart window where the journal commit succeeded
    /// but its later auxiliary registry write did not.
    async fn resolve_file_notebook_id(&self, canonical_path: &Path) -> anyhow::Result<uuid::Uuid> {
        if let Some(notebook_id) = self.notebook_registry.lookup(canonical_path) {
            return Ok(notebook_id);
        }

        let docs_dir = self.config.notebook_docs_dir.clone();
        let discovery_path = canonical_path.to_path_buf();
        let discovery = tokio::task::spawn_blocking(move || {
            crate::notebook_sync_server::recovery::discover_journal_by_canonical_path(
                &docs_dir,
                &discovery_path,
            )
        })
        .await
        .map_err(|error| {
            anyhow::anyhow!(
                "source_degraded: recovery identity scan task failed for {}: {error}",
                canonical_path.display()
            )
        })?
        .map_err(|error| {
            anyhow::anyhow!(
                "source_degraded: could not resolve recovery identity for {}: {error}",
                canonical_path.display()
            )
        })?;

        match discovery {
            crate::notebook_sync_server::recovery::RecoveryJournalDiscovery::Found {
                notebook_id,
                journal_path,
            } => {
                info!(
                    "[notebook-recovery] Restored path binding {} -> {} from {}",
                    canonical_path.display(),
                    notebook_id,
                    journal_path.display()
                );
                self.notebook_registry.record(
                    canonical_path,
                    notebook_id,
                    &chrono::Utc::now().to_rfc3339(),
                );
                Ok(notebook_id)
            }
            crate::notebook_sync_server::recovery::RecoveryJournalDiscovery::NotFound => Ok(self
                .notebook_registry
                .resolve_or_assign(canonical_path, &chrono::Utc::now().to_rfc3339())),
        }
    }

    /// Unix-specific server loop using a pre-bound Unix domain socket.
    #[cfg(unix)]
    async fn run_unix_server(
        self: &Arc<Self>,
        listener: tokio::net::UnixListener,
    ) -> anyhow::Result<()> {
        loop {
            tokio::select! {
                accept_result = listener.accept() => {
                    match accept_result {
                        Ok((stream, _)) => {
                            let daemon = self.clone();
                            spawn_best_effort("unix-connection", async move {
                                if let Err(e) = daemon.route_connection(stream).await {
                                    if !crate::sync_server::is_connection_closed(&e) {
                                        error!("[runtimed] Connection error: {}", e);
                                    }
                                }
                            });
                        }
                        Err(e) => {
                            error!("[runtimed] Accept error: {}", e);
                        }
                    }
                }
                _ = self.wait_for_shutdown() => {
                    info!("[runtimed] Shutting down");
                    break;
                }
            }
        }

        Ok(())
    }

    /// Windows-specific server loop using named pipes.
    #[cfg(windows)]
    async fn run_windows_server(self: &Arc<Self>) -> anyhow::Result<()> {
        let pipe_name = self.config.socket_path.to_string_lossy().to_string();
        info!("[runtimed] Listening on {}", pipe_name);

        // Create the first pipe server instance
        let mut server = ServerOptions::new()
            .first_pipe_instance(true)
            .create(&pipe_name)?;

        loop {
            tokio::select! {
                // Wait for a client to connect
                connect_result = server.connect() => {
                    if let Err(e) = connect_result {
                        error!("[runtimed] Pipe connect error: {}", e);
                        continue;
                    }

                    // The current server instance is now connected - swap it out
                    let connected = server;

                    // Create a new server instance BEFORE spawning the handler
                    // This allows new clients to connect while we handle the current one
                    server = match ServerOptions::new().create(&pipe_name) {
                        Ok(s) => s,
                        Err(e) => {
                            error!("[runtimed] Failed to create new pipe server: {}", e);
                            // Try to recover by creating a new first instance
                            match ServerOptions::new().first_pipe_instance(true).create(&pipe_name) {
                                Ok(s) => s,
                                Err(e) => {
                                    error!("[runtimed] Fatal: cannot create pipe server: {}", e);
                                    break;
                                }
                            }
                        }
                    };

                    // Handle the connection
                    let daemon = self.clone();
                    spawn_best_effort("pipe-connection", async move {
                        if let Err(e) = daemon.route_connection(connected).await {
                            if !crate::sync_server::is_connection_closed(&e) {
                                error!("[runtimed] Connection error: {}", e);
                            }
                        }
                    });
                }
                _ = self.wait_for_shutdown() => {
                    info!("[runtimed] Shutting down");
                    break;
                }
            }
        }

        Ok(())
    }

    /// Watch `settings.json` for external changes and apply them to the in-memory Automerge doc.
    ///
    /// Uses the `notify` crate with a 500ms debouncer. When changes are detected,
    /// reads the file, parses it, and selectively applies any differences to the
    /// Automerge settings document. Self-writes (from `persist_settings`) are
    /// automatically skipped because the file contents match the doc state.
    async fn watch_settings_json(self: Arc<Self>) {
        let json_path = self.config.resolved_settings_json_path();

        // Determine which path to watch: the file itself if it exists,
        // or the parent directory if it doesn't exist yet.
        let watch_path = if json_path.exists() {
            json_path.clone()
        } else if let Some(parent) = json_path.parent() {
            // Watch parent directory; we'll filter for our file in the handler
            if !parent.exists() {
                if let Err(e) = std::fs::create_dir_all(parent) {
                    error!("[settings-watch] Failed to create config dir: {}", e);
                    return;
                }
            }
            parent.to_path_buf()
        } else {
            error!(
                "[settings-watch] Cannot determine watch path for {:?}",
                json_path
            );
            return;
        };

        // Create a tokio mpsc channel to bridge from the notify callback thread
        let (tx, mut rx) = tokio::sync::mpsc::channel::<DebounceEventResult>(16);

        // Create debouncer with 500ms window
        let debouncer_result = notify_debouncer_mini::new_debouncer(
            std::time::Duration::from_millis(500),
            move |res: DebounceEventResult| {
                let _ = tx.blocking_send(res);
            },
        );

        let mut debouncer = match debouncer_result {
            Ok(d) => d,
            Err(e) => {
                error!("[settings-watch] Failed to create file watcher: {}", e);
                return;
            }
        };

        if let Err(e) = debouncer
            .watcher()
            .watch(&watch_path, notify::RecursiveMode::NonRecursive)
        {
            error!("[settings-watch] Failed to watch {:?}: {}", watch_path, e);
            return;
        }

        info!(
            "[settings-watch] Watching {:?} for external changes",
            watch_path
        );

        loop {
            tokio::select! {
                Some(result) = rx.recv() => {
                    match result {
                        Ok(events) => {
                            // Check if any event is for our settings file
                            let relevant = events.iter().any(|e| e.path == json_path);
                            if !relevant {
                                continue;
                            }

                            // Read and parse the file
                            let contents = match tokio::fs::read_to_string(&json_path).await {
                                Ok(c) => c,
                                Err(e) => {
                                    // File may have been deleted or is being written
                                    warn!("[settings-watch] Cannot read settings.json: {}", e);
                                    continue;
                                }
                            };

                            let json: serde_json::Value = match serde_json::from_str(&contents) {
                                Ok(j) => j,
                                Err(e) => {
                                    // Partial write or invalid JSON — try again next event
                                    warn!("[settings-watch] Cannot parse settings.json: {}", e);
                                    continue;
                                }
                            };

                            // Apply changes to the in-memory Automerge doc.
                            // settings.json is canonical, so do not write a
                            // legacy settings.automerge file here.
                            let changed = {
                                let mut doc = self.settings.write().await;
                                doc.apply_json_changes(&json)
                            };

                            if changed {
                                info!("[settings-watch] Applied external settings.json changes");
                                let _ = self.settings_changed.send(());

                                // Reset pool failure states so they retry immediately
                                // with the new settings (user may have fixed a typo)
                                let mut had_errors = false;
                                {
                                    let mut uv_pool = self.uv_pool.lock().await;
                                    if uv_pool.failure_state.consecutive_failures() > 0 {
                                        info!(
                                            "[settings-watch] Resetting UV pool backoff (was {} failures)",
                                            uv_pool.failure_state.consecutive_failures()
                                        );
                                        uv_pool.reset_failure_state();
                                        had_errors = true;
                                    }
                                }
                                {
                                    let mut conda_pool = self.conda_pool.lock().await;
                                    if conda_pool.failure_state.consecutive_failures() > 0 {
                                        info!(
                                            "[settings-watch] Resetting Conda pool backoff (was {} failures)",
                                            conda_pool.failure_state.consecutive_failures()
                                        );
                                        conda_pool.reset_failure_state();
                                        had_errors = true;
                                    }
                                }
                                {
                                    let mut pixi_pool = self.pixi_pool.lock().await;
                                    if pixi_pool.failure_state.consecutive_failures() > 0 {
                                        info!(
                                            "[settings-watch] Resetting Pixi pool backoff (was {} failures)",
                                            pixi_pool.failure_state.consecutive_failures()
                                        );
                                        pixi_pool.reset_failure_state();
                                        had_errors = true;
                                    }
                                }

                                // Broadcast cleared state if we had errors
                                if had_errors {
                                    self.update_pool_doc().await;
                                }
                            }
                        }
                        Err(errs) => {
                            warn!("[settings-watch] Watch error: {:?}", errs);
                        }
                    }
                }
                _ = self.shutdown_notify.notified() => {
                    if *self.shutdown.lock().await {
                        info!("[settings-watch] Shutting down");
                        break;
                    }
                }
            }
        }
    }

    /// Find and reuse existing runtimed environments from previous runs.
    async fn find_existing_environments(&self) {
        let cache_dir = &self.config.cache_dir;

        if !cache_dir.exists() {
            return;
        }

        let mut entries = match tokio::fs::read_dir(cache_dir).await {
            Ok(e) => e,
            Err(_) => return,
        };

        // Build the known prewarmed package lists so reused envs carry metadata.
        // These match the packages installed by create_uv_env/create_conda_env.
        let (uv_prewarmed, conda_prewarmed, pixi_prewarmed) = {
            let settings = self.settings.read().await;
            let synced = settings.get_all();

            let uv_pkgs = uv_prewarmed_packages(
                &synced.uv.default_packages,
                synced.install_default_data_packages,
            );
            let conda_pkgs = conda_prewarmed_packages(
                &synced.conda.default_packages,
                synced.install_default_data_packages,
            );
            let pixi_pkgs = pixi_prewarmed_packages(
                &synced.pixi.default_packages,
                synced.install_default_data_packages,
            );

            (uv_pkgs, conda_pkgs, pixi_pkgs)
        };

        let mut uv_found = 0;
        let mut conda_found = 0;
        let mut pixi_found = 0;
        let mut retired_found = 0;
        let mut orphans: Vec<PathBuf> = Vec::new();

        while let Ok(Some(entry)) = entries.next_entry().await {
            let name = entry.file_name().to_string_lossy().to_string();
            let env_path = entry.path();

            // An on-demand env belonged to one launch of a previous daemon
            // run. Startup reaps that run's kernels, so nothing owns it and
            // it is never adopted into a pool.
            if is_on_demand_env_dir(&name) {
                orphans.push(env_path);
                continue;
            }

            // Check for runtimed-uv-* directories
            if name.starts_with(crate::POOL_PREFIX_UV) {
                #[cfg(target_os = "windows")]
                let python_path = env_path.join("Scripts").join("python.exe");
                #[cfg(not(target_os = "windows"))]
                let python_path = env_path.join("bin").join("python");

                if python_path.exists() && pool_env_ready_marker_exists(&env_path) {
                    let hash_matches =
                        pool_package_hash_matches(&env_path, EnvType::Uv, &uv_prewarmed).await;
                    let mut pool = self.uv_pool.lock().await;
                    if !hash_matches {
                        // A legacy pool can contain an environment-local uv below
                        // our security floor. Never offer it as an offline bridge:
                        // only a matching package fingerprint proves it was built
                        // with the current base requirements.
                        orphans.push(env_path);
                    } else if pool.available.len() < pool.target {
                        pool.available.push_back(PoolEntry {
                            env: PooledEnv {
                                env_type: EnvType::Uv,
                                venv_path: env_path.clone(),
                                python_path,
                                prewarmed_packages: uv_prewarmed.clone(),
                            },
                            created_at: Instant::now(),
                        });
                        uv_found += 1;
                    } else {
                        // Pool is full — this env is an orphan from a previous daemon run
                        orphans.push(env_path);
                    }
                } else {
                    // Invalid env, clean up
                    if let Err(e) = tokio::fs::remove_dir_all(&env_path).await {
                        warn!(
                            "[runtimed] Failed to clean up invalid UV env {:?}: {}",
                            env_path, e
                        );
                    }
                }
            }
            // Check for runtimed-conda-* directories
            else if name.starts_with(crate::POOL_PREFIX_CONDA) {
                #[cfg(target_os = "windows")]
                let python_path = env_path.join("python.exe");
                #[cfg(not(target_os = "windows"))]
                let python_path = env_path.join("bin").join("python");

                if python_path.exists() && pool_env_ready_marker_exists(&env_path) {
                    let hash_matches =
                        pool_package_hash_matches(&env_path, EnvType::Conda, &conda_prewarmed)
                            .await;
                    let mut pool = self.conda_pool.lock().await;
                    if !hash_matches {
                        let env = PooledEnv {
                            env_type: EnvType::Conda,
                            venv_path: env_path.clone(),
                            python_path,
                            prewarmed_packages: vec![],
                        };
                        if pool.retire_env_if_fallback_needed(env) {
                            retired_found += 1;
                        } else {
                            orphans.push(env_path);
                        }
                    } else if pool.available.len() < pool.target {
                        pool.available.push_back(PoolEntry {
                            env: PooledEnv {
                                env_type: EnvType::Conda,
                                venv_path: env_path.clone(),
                                python_path,
                                prewarmed_packages: conda_prewarmed.clone(),
                            },
                            created_at: Instant::now(),
                        });
                        conda_found += 1;
                    } else {
                        orphans.push(env_path);
                    }
                } else {
                    if let Err(e) = tokio::fs::remove_dir_all(&env_path).await {
                        warn!(
                            "[runtimed] Failed to clean up invalid Conda env {:?}: {}",
                            env_path, e
                        );
                    }
                }
            }
            // Check for runtimed-pixi-* directories
            else if name.starts_with(crate::POOL_PREFIX_PIXI) {
                let venv_path = env_path.join(".pixi").join("envs").join("default");
                #[cfg(target_os = "windows")]
                let python_path = venv_path.join("python.exe");
                #[cfg(not(target_os = "windows"))]
                let python_path = venv_path.join("bin").join("python");

                if python_path.exists() && pool_env_ready_marker_exists(&venv_path) {
                    let hash_matches =
                        pool_package_hash_matches(&env_path, EnvType::Pixi, &pixi_prewarmed).await;
                    let mut pool = self.pixi_pool.lock().await;
                    if !hash_matches {
                        let env = PooledEnv {
                            env_type: EnvType::Pixi,
                            venv_path,
                            python_path,
                            prewarmed_packages: vec![],
                        };
                        if pool.retire_env_if_fallback_needed(env) {
                            retired_found += 1;
                        } else {
                            orphans.push(env_path);
                        }
                    } else if pool.available.len() < pool.target {
                        pool.available.push_back(PoolEntry {
                            env: PooledEnv {
                                env_type: EnvType::Pixi,
                                venv_path,
                                python_path,
                                prewarmed_packages: pixi_prewarmed.clone(),
                            },
                            created_at: Instant::now(),
                        });
                        pixi_found += 1;
                    } else {
                        orphans.push(env_path);
                    }
                } else {
                    if let Err(e) = tokio::fs::remove_dir_all(&env_path).await {
                        warn!(
                            "[runtimed] Failed to clean up invalid Pixi env {:?}: {}",
                            env_path, e
                        );
                    }
                }
            }
        }

        if uv_found > 0 || conda_found > 0 || pixi_found > 0 {
            info!(
                "[runtimed] Found {} existing UV, {} Conda, {} Pixi environments",
                uv_found, conda_found, pixi_found
            );
        }
        if retired_found > 0 {
            info!(
                "[runtimed] Retired {} existing pool environment(s) with stale package markers",
                retired_found
            );
        }

        // Clean up orphaned pool envs in a background task so startup
        // isn't blocked when there are hundreds of stale directories.
        if !orphans.is_empty() {
            info!(
                "[runtimed] Scheduling cleanup of {} orphaned pool environments",
                orphans.len()
            );
            spawn_env_deletions(orphans);
        }
    }

    /// Route a connection based on its handshake frame.
    ///
    /// Every connection sends a JSON handshake as its first frame to declare
    /// which channel it wants. The daemon then dispatches to the appropriate
    /// handler.
    async fn route_connection<S>(self: Arc<Self>, mut stream: S) -> anyhow::Result<()>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        // Read preamble + handshake with a timeout so that idle/stalled
        // connections don't hold resources. All clients must send the 5-byte
        // magic preamble (0xC0DE01AC + version byte) before the JSON handshake.
        //
        // The preamble version is validated in tiers:
        //   - Pool channel: any version with valid magic is accepted. Older
        //     stable apps ping the daemon during upgrade; rejecting them would
        //     break the version-check → upgrade_daemon_via_sidecar flow.
        //   - SettingsSync: any historical nonzero version through the current
        //     version is accepted. The channel is raw Automerge document sync,
        //     so keep older app windows from spinning during daemon upgrades.
        //   - All other channels: MIN_PROTOCOL_VERSION..=PROTOCOL_VERSION.
        let (handshake_bytes, client_protocol_version) =
            tokio::time::timeout(std::time::Duration::from_secs(10), async {
                let mut preamble = [0u8; connection::PREAMBLE_LEN];
                tokio::io::AsyncReadExt::read_exact(&mut stream, &mut preamble)
                    .await
                    .map_err(|e| {
                        if e.kind() == std::io::ErrorKind::UnexpectedEof {
                            anyhow::anyhow!("connection closed before preamble")
                        } else {
                            anyhow::anyhow!("preamble read: {}", e)
                        }
                    })?;

                if preamble[..4] != connection::MAGIC {
                    anyhow::bail!(
                        "invalid magic bytes: expected {:02X?}, got {:02X?}",
                        connection::MAGIC,
                        &preamble[..4]
                    );
                }

                let version = preamble[4];
                let bytes = connection::recv_control_frame(&mut stream)
                    .await
                    .context("handshake read error")?
                    .ok_or_else(|| anyhow::anyhow!("connection closed before handshake"))?;
                Ok((bytes, version))
            })
            .await
            .map_err(|_| anyhow::anyhow!("handshake timeout (10s)"))??;
        let handshake: Handshake = serde_json::from_slice(&handshake_bytes)?;

        const SETTINGS_SYNC_MIN_PROTOCOL_VERSION: u8 = 1;
        let protocol_supported = match handshake {
            Handshake::Pool => true,
            Handshake::SettingsSync => (SETTINGS_SYNC_MIN_PROTOCOL_VERSION
                ..=connection::PROTOCOL_VERSION)
                .contains(&client_protocol_version),
            _ => (connection::MIN_PROTOCOL_VERSION..=connection::PROTOCOL_VERSION)
                .contains(&client_protocol_version),
        };

        if !protocol_supported {
            anyhow::bail!(
                "unsupported protocol version for {:?}: got {}, supported range [{}, {}]",
                handshake,
                client_protocol_version,
                if matches!(handshake, Handshake::SettingsSync) {
                    SETTINGS_SYNC_MIN_PROTOCOL_VERSION
                } else {
                    connection::MIN_PROTOCOL_VERSION
                },
                connection::PROTOCOL_VERSION
            );
        }

        match handshake {
            Handshake::Pool => self.handle_pool_connection(stream).await,
            Handshake::SettingsSync => {
                let (reader, writer) = tokio::io::split(stream);
                let changed_tx = self.settings_changed.clone();
                let changed_rx = self.settings_changed.subscribe();
                crate::sync_server::handle_settings_sync_connection(
                    reader,
                    writer,
                    self.settings.clone(),
                    changed_tx,
                    changed_rx,
                    self.config.resolved_settings_json_path(),
                )
                .await
            }
            Handshake::NotebookSync {
                notebook_id,
                protocol,
                typed_bootstrap,
                working_dir,
                initial_metadata,
                operator,
            } => {
                info!(
                    "[runtimed] NotebookSync requested for {} (protocol: {}, working_dir: {:?})",
                    notebook_id,
                    protocol.as_deref().unwrap_or("v4"),
                    working_dir
                );
                let docs_dir = self.config.notebook_docs_dir.clone();
                // For the NotebookSync handshake:
                // - UUID notebook_id → untitled room (path=None)
                // - Absolute path notebook_id → file-backed room (path=Some)
                // - Anything else (relative path, placeholder) → refused
                //
                // When notebook_id is a path, canonicalize and consult the
                // registry's path map before minting a new UUID. Without this,
                // each reconnect creates a fresh UUID and a duplicate room
                // (two file watchers, two autosave debouncers, two writers on
                // the same .ipynb — zombie rooms).
                // Hold the room guard from `find_room_by_path` through the
                // `get_or_create_room_result` call. Dropping it between
                // lookup and create-or-fetch opens a window where the
                // reaper could remove the resumed room and a new room
                // would replace it, losing the in-memory doc and outputs
                // the resident-room cache is meant to preserve.
                let parsed_notebook_id = uuid::Uuid::parse_str(&notebook_id).ok();
                let (room, _room_guard) = if let Some(parsed) = parsed_notebook_id {
                    let persisted_doc_path =
                        docs_dir.join(crate::paths::notebook_doc_filename(&parsed.to_string()));
                    let recovery_path = persisted_doc_path.with_extension("recovery");
                    // NotebookSync by UUID is attach-only (see the notebook crate's
                    // `Attach` intent: "attach to a room the daemon has already
                    // created. No create, no load."). Attach to a resident room, or
                    // reload one still recoverable from its persisted doc, but refuse
                    // when the notebook is truly gone instead of minting a phantom
                    // empty room — so a stale rejoin gets a clear "gone" signal and
                    // the client need not guess with list_rooms (#2088).
                    if let Some(found) = self.notebook_rooms.lookup_uuid(parsed).await {
                        // Resident: attach holding the reservation guard so the
                        // reaper cannot remove it between this check and steady
                        // state (the guard is part of `found`).
                        found
                    } else if let Some(canonical) = self.notebook_registry.lookup_path(parsed) {
                        if !registry_binding_has_source_file(&canonical) {
                            // A registry row is an identity binding, not notebook
                            // content. In particular, do not fall through to the
                            // legacy UUID-keyed `.automerge` mirror for a saved
                            // notebook whose file is gone: that mirror is
                            // unvalidated and may be stale. A recovery journal is
                            // preserved, but finalizing a file-backed generation
                            // still requires the matching source bytes.
                            let message = if recovery_path.is_file() {
                                format!(
                                    "Notebook {parsed} is unavailable because its saved source file is missing; the recovery journal was preserved"
                                )
                            } else {
                                format!(
                                    "Notebook {parsed} is no longer available (not found or evicted)"
                                )
                            };
                            info!(
                                "[runtimed] NotebookSync for {parsed}: registry binding has no source file — refusing"
                            );
                            let (_reader, mut writer) = tokio::io::split(stream);
                            send_error_response(
                                &mut writer,
                                message,
                                typed_bootstrap.unwrap_or(false),
                            )
                            .await?;
                            return Ok(());
                        }
                        // A notebook created untitled keeps its UUID when saved.
                        // After a daemon replacement its transient DocHandle and
                        // UUID-keyed room may be gone, but the persistent registry
                        // still binds that UUID to the file it became. Follow the
                        // reverse binding so UUID-only clients recover the
                        // file-backed room instead of receiving a false eviction.
                        match self.gate_file_claim(&canonical, parsed) {
                            FileClaimGate::Proceed => {}
                            FileClaimGate::ActiveElsewhere(message) => {
                                let (_reader, mut writer) = tokio::io::split(stream);
                                send_error_response(
                                    &mut writer,
                                    message,
                                    typed_bootstrap.unwrap_or(false),
                                )
                                .await?;
                                return Ok(());
                            }
                        }
                        crate::notebook_sync_server::get_or_create_room_result(
                            &self.notebook_rooms,
                            parsed,
                            crate::notebook_sync_server::RoomCreationOptions {
                                path: Some(canonical),
                                initial_load_execution_store_dir: Some(
                                    self.config.execution_store_dir.as_path(),
                                ),
                                docs_dir: &docs_dir,
                                blob_store: self.blob_store.clone(),
                                ephemeral: false,
                                trusted_packages: self.trusted_packages.clone(),
                            },
                        )
                        .await?
                    } else if has_recoverable_notebook_state(&persisted_doc_path, parsed).await {
                        // Journal-first recovery also works before the legacy
                        // debounced snapshot has ever reached disk.
                        crate::notebook_sync_server::get_or_create_room_result(
                            &self.notebook_rooms,
                            parsed,
                            crate::notebook_sync_server::RoomCreationOptions {
                                path: None,
                                initial_load_execution_store_dir: None,
                                docs_dir: &docs_dir,
                                blob_store: self.blob_store.clone(),
                                ephemeral: false, // NotebookSync handshake is always persistent
                                trusted_packages: self.trusted_packages.clone(),
                            },
                        )
                        .await?
                    } else {
                        info!(
                            "[runtimed] NotebookSync for {parsed}: not resident and no persisted doc — refusing (gone)"
                        );
                        let (_reader, mut writer) = tokio::io::split(stream);
                        send_error_response(
                            &mut writer,
                            format!(
                                "Notebook {parsed} is no longer available (not found or evicted)"
                            ),
                            typed_bootstrap.unwrap_or(false),
                        )
                        .await?;
                        return Ok(());
                    }
                } else {
                    let raw = PathBuf::from(&notebook_id);
                    // The handshake carries no client cwd (`working_dir` is
                    // project context for untitled rooms, not a path base), so a
                    // relative id can only resolve against the daemon's own cwd.
                    // Binding one creates a persistent room, registry row, and
                    // recovery journal for a file nobody named, and kernels
                    // launched for it get an unusable working directory.
                    if !raw.is_absolute() {
                        warn!(
                            "[runtimed] NotebookSync refused notebook_id {:?}: not a UUID and not an \
                             absolute path (operator: {:?}, working_dir: {:?}). The caller likely \
                             passed a placeholder or malformed notebook id.",
                            notebook_id, operator, working_dir
                        );
                        let (_reader, mut writer) = tokio::io::split(stream);
                        send_error_response(
                            &mut writer,
                            format!(
                                "Notebook id {notebook_id:?} is not a notebook UUID or an absolute notebook path"
                            ),
                            typed_bootstrap.unwrap_or(false),
                        )
                        .await?;
                        return Ok(());
                    }
                    let canonical = match tokio::fs::canonicalize(&raw).await {
                        Ok(c) => c,
                        Err(e) => {
                            warn!(
                                "[daemon] canonicalize({}) for NotebookSync handshake failed: {}, using raw path",
                                notebook_id, e
                            );
                            raw
                        }
                    };
                    if let Some(found) = crate::notebook_sync_server::find_room_by_path(
                        &self.notebook_rooms,
                        &canonical,
                    )
                    .await
                    {
                        found
                    } else {
                        // Resolve a stable id for this file so reopening it (even
                        // across a daemon restart) lands on the same id, instead
                        // of minting a fresh UUID per run. See NIP-1.
                        let stable_id = match self.resolve_file_notebook_id(&canonical).await {
                            Ok(notebook_id) => notebook_id,
                            Err(error) => {
                                let (_reader, mut writer) = tokio::io::split(stream);
                                send_error_response(
                                    &mut writer,
                                    error.to_string(),
                                    typed_bootstrap.unwrap_or(false),
                                )
                                .await?;
                                return Ok(());
                            }
                        };
                        // Cross-daemon guard before creating the room, so a
                        // refused handshake leaves no fresh room (watchers,
                        // autosave) behind. The post-resolution gate below
                        // covers every branch; this early check only avoids
                        // the wasted room.
                        match self.gate_file_claim(&canonical, stable_id) {
                            FileClaimGate::Proceed => {}
                            FileClaimGate::ActiveElsewhere(message) => {
                                let (_reader, mut writer) = tokio::io::split(stream);
                                send_error_response(
                                    &mut writer,
                                    message,
                                    typed_bootstrap.unwrap_or(false),
                                )
                                .await?;
                                return Ok(());
                            }
                        }
                        crate::notebook_sync_server::get_or_create_room_result(
                            &self.notebook_rooms,
                            stable_id,
                            crate::notebook_sync_server::RoomCreationOptions {
                                path: Some(canonical),
                                initial_load_execution_store_dir: None,
                                docs_dir: &docs_dir,
                                blob_store: self.blob_store.clone(),
                                ephemeral: false,
                                trusted_packages: self.trusted_packages.clone(),
                            },
                        )
                        .await?
                    }
                };
                // File-claim gate for whichever room this handshake landed
                // on. Untitled rooms (no file binding) have nothing to
                // claim. A UUID attach can land on a path-bound room
                // (resident, or reloaded with its canonical path recovered
                // from the journal), so the gate runs here, after room
                // resolution, not only for path-shaped notebook ids. A
                // live foreign claim refuses the attach instead of letting
                // two daemon processes serve the same file.
                if let Some(canonical) = room.file_binding.path().await {
                    match self.gate_file_claim(&canonical, room.id) {
                        FileClaimGate::Proceed => room.file_claim_hold.mark_held(),
                        FileClaimGate::ActiveElsewhere(message) => {
                            let (_reader, mut writer) = tokio::io::split(stream);
                            send_error_response(
                                &mut writer,
                                message,
                                typed_bootstrap.unwrap_or(false),
                            )
                            .await?;
                            return Ok(());
                        }
                    }
                }
                self.mark_rooms_ever_seen();
                let (reader, writer) = tokio::io::split(stream);
                // Get user's default runtime and Python env preference for auto-launch
                let settings = self.settings.read().await.get_all();
                let default_runtime = settings.default_runtime;
                let default_python_env = settings.default_python_env;
                // NotebookSync is attach-only: it only reaches a resident or
                // recoverable room (both already have content) or refuses a gone
                // one above, so it never lands on a pristine room and does no
                // fresh-room seeding. New notebooks and untitled-restore seed via
                // the CreateNotebook handshake.

                // Convert working_dir String to PathBuf
                let working_dir_path = working_dir.map(std::path::PathBuf::from);
                let connection_scope =
                    local_connection_scope_for_path(room.file_binding.path().await.as_deref());
                let connection_identity =
                    crate::notebook_sync_server::RoomConnectionIdentity::local_with_scope(
                        operator,
                        connection_scope,
                    )
                    .await?;
                crate::notebook_sync_server::handle_notebook_sync_connection(
                    reader,
                    writer,
                    crate::notebook_sync_server::PeerConnectionContext {
                        room,
                        rooms: self.notebook_rooms.clone(),
                        notebook_id,
                        daemon: self.clone(),
                        peer_id: uuid::Uuid::new_v4().to_string(),
                        connection_identity,
                        client_protocol_version,
                        default_runtime,
                        default_python_env,
                        working_dir: working_dir_path,
                        // No streaming load for direct NotebookSync handshake.
                        needs_load: None,
                    },
                    initial_metadata,
                    false, // Send ProtocolCapabilities for direct NotebookSync handshake
                    typed_bootstrap.unwrap_or(false),
                    false, // Not a newly-created notebook at path
                )
                .await
            }
            Handshake::OpenNotebook {
                path,
                typed_bootstrap,
                operator,
            } => {
                self.handle_open_notebook(
                    stream,
                    path,
                    typed_bootstrap.unwrap_or(false),
                    operator,
                    client_protocol_version,
                )
                .await
            }
            Handshake::OpenHostedNotebook {
                url,
                typed_bootstrap,
                operator,
            } => {
                self.handle_open_hosted_notebook(
                    stream,
                    url,
                    typed_bootstrap.unwrap_or(false),
                    operator,
                    client_protocol_version,
                )
                .await
            }
            Handshake::CreateNotebook(request) => {
                self.handle_create_notebook(stream, request, client_protocol_version)
                    .await
            }
            Handshake::RuntimeAgent {
                notebook_id,
                runtime_agent_id,
                blob_root: _,
            } => {
                info!(
                    "[runtimed] Runtime agent connecting via socket: notebook={} runtime_agent={}",
                    notebook_id, runtime_agent_id
                );
                let room = match uuid::Uuid::parse_str(&notebook_id) {
                    Ok(uuid) => self.notebook_rooms.peek_uuid(uuid).await,
                    Err(_) => None,
                };
                match room {
                    Some(room) => {
                        let (reader, writer) = tokio::io::split(stream);
                        crate::notebook_sync_server::handle_runtime_agent_sync_connection(
                            reader,
                            writer,
                            room,
                            notebook_id,
                            runtime_agent_id,
                            self.config.execution_store_dir.clone(),
                        )
                        .await;
                        Ok(())
                    }
                    None => {
                        warn!(
                            "[runtimed] Agent connected to unknown room: {}",
                            notebook_id
                        );
                        Ok(())
                    }
                }
            }
            Handshake::EnvironmentHost {
                conda_mode,
                project_file_order,
            } => {
                self.handle_environment_host_connection(stream, conda_mode, project_file_order)
                    .await
            }
        }
    }

    /// Handle an OpenNotebook connection.
    ///
    /// Daemon loads the .ipynb file, derives notebook_id, creates room, populates doc.
    /// If the file doesn't exist, creates a new empty notebook at that path.
    /// Returns NotebookConnectionInfo, then continues as normal notebook sync.
    /// The live hosted bridge serving `room_id`, if the room is
    /// hosted-bridged. Hosted rooms have no local kernels; execution requests
    /// are forwarded across the bridge instead.
    pub(crate) async fn hosted_bridge_for_room(
        &self,
        room_id: uuid::Uuid,
    ) -> Option<Arc<crate::notebook_sync_server::HostedBridgeHandle>> {
        let bridges = self.hosted_bridges.lock().await;
        bridges.values().find(|b| b.room_id == room_id).cloned()
    }

    pub(crate) async fn teardown_hosted_bridge(&self, locator: &str) {
        let handle = {
            let bridges = self.hosted_bridges.lock().await;
            bridges.get(locator).cloned()
        };

        let Some(handle) = handle else {
            debug!(
                "[runtimed] Hosted bridge idle teardown skipped for {}: bridge absent",
                locator
            );
            return;
        };

        let room = self.notebook_rooms.peek_uuid(handle.room_id).await;
        if let Some(room) = &room {
            let active_peers = room
                .connections
                .active_peers
                .load(std::sync::atomic::Ordering::Relaxed);
            let reservations = room.connections.reservations();
            if active_peers > 0 {
                debug!(
                    "[runtimed] Hosted bridge idle teardown skipped for {}: {} active peer(s), {} reservation(s)",
                    locator, active_peers, reservations
                );
                return;
            }
            if reservations > 1 {
                debug!(
                    "[runtimed] Hosted bridge idle teardown skipped for {}: {} reservation(s) including in-flight attach",
                    locator, reservations
                );
                return;
            }
        }

        let removed = {
            let mut bridges = self.hosted_bridges.lock().await;
            // Final atomicity check under the map lock: prepare_hosted_room's
            // fast path takes its connection reservation *before* re-verifying
            // the handle is still mapped (also under this lock), so exactly one
            // of the two observes the other. Reading the room atomics here (no
            // await) makes an attach that reserved after the advisory check
            // above still veto the removal.
            let attach_in_flight = room.as_ref().is_some_and(|room| {
                room.connections
                    .active_peers
                    .load(std::sync::atomic::Ordering::Relaxed)
                    > 0
                    || room.connections.reservations() > 1
            });
            let same_handle = bridges
                .get(locator)
                .is_some_and(|current| Arc::ptr_eq(current, &handle));
            if same_handle && !attach_in_flight {
                bridges.remove(locator)
            } else {
                None
            }
        };

        let Some(handle) = removed else {
            debug!(
                "[runtimed] Hosted bridge idle teardown skipped for {}: bridge changed",
                locator
            );
            return;
        };

        info!("[runtimed] Tearing down hosted bridge for {}", locator);
        handle.shutdown();
    }

    async fn shutdown_hosted_bridges(&self) {
        let bridges: Vec<_> = {
            let mut bridges = self.hosted_bridges.lock().await;
            bridges.drain().collect()
        };

        for (locator, handle) in bridges {
            info!(
                "[runtimed] Shutting down hosted bridge for {} on daemon shutdown",
                locator
            );
            handle.shutdown();
        }
    }

    /// Resolve or create the bridged room + bridge for a hosted locator.
    ///
    /// Errors are user-actionable configuration/connectivity messages meant
    /// for the handshake error response.
    async fn prepare_hosted_room(
        self: &Arc<Self>,
        url: &str,
    ) -> Result<
        (
            Arc<crate::notebook_sync_server::NotebookRoom>,
            Arc<crate::notebook_sync_server::HostedBridgeHandle>,
            crate::notebook_sync_server::ReservationGuard,
        ),
        String,
    > {
        use notebook_cloud_transport::registry;

        let (domain, hosted_id) = registry::parse_hosted_url(url)?;
        let locator = registry::hosted_notebook_url(&domain, &hosted_id);

        // Fast path: bridge already running for this locator.
        let existing = {
            let bridges = self.hosted_bridges.lock().await;
            bridges.get(&locator).cloned()
        };
        if let Some(bridge) = existing {
            if let Some((room, _guard)) = self.notebook_rooms.lookup_uuid(bridge.room_id).await {
                room.mark_hosted();
                let connection_reservation =
                    crate::notebook_sync_server::ReservationGuard::new(room.clone());
                // Re-verify under the map lock now that the reservation is
                // held: an idle teardown that decided before this reservation
                // existed may have removed (and shut down) the bridge. Teardown
                // re-checks reservations under this same lock before removing,
                // so observing the handle still mapped here means no teardown
                // can take it from now on.
                let still_mapped = {
                    let bridges = self.hosted_bridges.lock().await;
                    bridges
                        .get(&locator)
                        .is_some_and(|current| Arc::ptr_eq(current, &bridge))
                };
                if still_mapped {
                    return Ok((room, bridge, connection_reservation));
                }
                // Torn down mid-lookup; fall through and spawn a fresh bridge.
            }
        }

        let registry_file = registry::registry_path();
        let reg = registry::CloudRegistry::load_default()?.ok_or_else(|| {
            format!(
                "No cloud domain registry at {}. Configure hosted domains before opening cloud notebooks.",
                registry_file.display()
            )
        })?;
        let domain_config = reg.domain(&domain)?.ok_or_else(|| {
            format!(
                "Cloud domain {domain} is not configured in {}",
                registry_file.display()
            )
        })?;
        let auth = domain_config.resolve_auth()?;

        // Deterministic local room id per hosted locator, stable across
        // daemon restarts and shared by concurrent opens of the same URL.
        let room_uuid = uuid::Uuid::new_v5(&uuid::Uuid::NAMESPACE_URL, locator.as_bytes());
        let docs_dir = self.config.notebook_docs_dir.clone();
        let (room, guard) = crate::notebook_sync_server::get_or_create_room_result(
            &self.notebook_rooms,
            room_uuid,
            crate::notebook_sync_server::RoomCreationOptions {
                path: None,
                initial_load_execution_store_dir: None,
                docs_dir: &docs_dir,
                blob_store: self.blob_store.clone(),
                ephemeral: true,
                trusted_packages: self.trusted_packages.clone(),
            },
        )
        .await
        .map_err(|e| format!("Failed to create bridged room for {locator}: {e}"))?;
        room.mark_hosted();
        let connection_reservation =
            crate::notebook_sync_server::ReservationGuard::new(room.clone());
        self.mark_rooms_ever_seen();

        let idle_daemon: Weak<Self> = Arc::downgrade(self);
        let idle_locator = locator.clone();
        let bridge_options = crate::notebook_sync_server::HostedBridgeOptions {
            on_idle: Some(Arc::new(move || {
                let daemon = idle_daemon.clone();
                let locator = idle_locator.clone();
                tokio::spawn(async move {
                    if let Some(daemon) = daemon.upgrade() {
                        daemon.teardown_hosted_bridge(&locator).await;
                    }
                });
            })),
            ..Default::default()
        };

        let mut bridges = self.hosted_bridges.lock().await;
        let bridge = match bridges.entry(locator.clone()) {
            std::collections::hash_map::Entry::Occupied(entry) => entry.get().clone(),
            std::collections::hash_map::Entry::Vacant(entry) => {
                let transport = notebook_cloud_transport::CloudWsFrameTransport::new(
                    notebook_cloud_transport::CloudWsConfig {
                        cloud_url: domain_config.base_url.clone(),
                        notebook_id: hosted_id.clone(),
                        scope: "editor".to_string(),
                        auth,
                        workstation: None,
                    },
                );
                let handle = Arc::new(crate::notebook_sync_server::spawn_hosted_bridge(
                    room.clone(),
                    transport,
                    locator.clone(),
                    hosted_id.clone(),
                    guard,
                    bridge_options,
                ));
                entry.insert(handle.clone());
                handle
            }
        };
        Ok((room, bridge, connection_reservation))
    }

    /// Handle an OpenHostedNotebook connection: attach (or reuse) the hosted
    /// bridge for the URL, wait for the cloud principal, then serve the
    /// connection as a normal notebook sync peer of the bridged room.
    async fn handle_open_hosted_notebook<S>(
        self: Arc<Self>,
        stream: S,
        url: String,
        typed_bootstrap: bool,
        operator: Option<String>,
        client_protocol_version: u8,
    ) -> anyhow::Result<()>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        use notebook_protocol::connection::{
            send_json_frame, send_typed_bootstrap_frame, ConnectionBootstrap,
            NotebookConnectionInfo, ProtocolCapabilities,
        };

        let (room, bridge, _connection_reservation) = match self.prepare_hosted_room(&url).await {
            Ok(prepared) => prepared,
            Err(message) => {
                let (_reader, mut writer) = tokio::io::split(stream);
                send_error_response(&mut writer, message, typed_bootstrap).await?;
                return Ok(());
            }
        };
        info!(
            "[runtimed] OpenHostedNotebook attached for {}",
            bridge.locator
        );

        let Some(principal) = bridge
            .wait_for_principal(std::time::Duration::from_secs(30))
            .await
        else {
            let (_reader, mut writer) = tokio::io::split(stream);
            send_error_response(
                &mut writer,
                format!(
                    "Could not attach to hosted room {} (check credentials and connectivity)",
                    bridge.locator
                ),
                typed_bootstrap,
            )
            .await?;
            return Ok(());
        };

        // Local peers on a bridged room author under the cloud principal so
        // the hosted room's actor authorization accepts their changes.
        let connection_identity =
            match crate::notebook_sync_server::RoomConnectionIdentity::hosted_bridged(
                &principal,
                operator,
                nteract_identity::ConnectionScope::Editor,
            ) {
                Ok(identity) => identity,
                Err(e) => {
                    let (_reader, mut writer) = tokio::io::split(stream);
                    send_error_response(
                        &mut writer,
                        format!("Hosted principal {principal} is not usable locally: {e}"),
                        typed_bootstrap,
                    )
                    .await?;
                    return Ok(());
                }
            };

        let settings = self.settings.read().await.get_all();
        let default_runtime = settings.default_runtime;
        let default_python_env = settings.default_python_env;

        let cell_count = { room.doc.read().await.cell_count() };
        let comments_doc_id = room
            .comments
            .read(|doc| doc.comments_doc_id())
            .context("read comments doc id for hosted notebook response")?;

        let (reader, mut writer) = tokio::io::split(stream);
        let response = NotebookConnectionInfo {
            capabilities: ProtocolCapabilities::v4(Some(crate::daemon_version().to_string()))
                .with_identity(
                    connection_identity.actor_label().as_str(),
                    connection_identity.scope().as_str(),
                )
                .with_comments_doc_id(comments_doc_id),
            notebook_id: room.id.to_string(),
            cell_count,
            needs_trust_approval: false,
            error: None,
            ephemeral: true,
            notebook_path: None,
        };
        if typed_bootstrap {
            send_typed_bootstrap_frame(
                &mut writer,
                &ConnectionBootstrap::notebook_connection_info(response),
            )
            .await?;
        } else {
            send_json_frame(&mut writer, &response).await?;
        }

        let notebook_id = room.id.to_string();
        crate::notebook_sync_server::handle_notebook_sync_connection(
            reader,
            writer,
            crate::notebook_sync_server::PeerConnectionContext {
                room,
                rooms: self.notebook_rooms.clone(),
                notebook_id,
                daemon: self.clone(),
                peer_id: uuid::Uuid::new_v4().to_string(),
                connection_identity,
                client_protocol_version,
                default_runtime,
                default_python_env,
                // Hosted rooms have no local project context.
                working_dir: None,
                // No streaming load; content arrives via the bridge.
                needs_load: None,
            },
            None,  // initial_metadata: the cloud room owns metadata
            true,  // Skip ProtocolCapabilities - already sent in NotebookConnectionInfo
            false, // typed_capabilities unused when skipped
            false, // Not a newly-created notebook at a path
        )
        .await
    }

    /// This daemon's identity in the cross-channel file-claim registry.
    /// The socket path is the claim identity (channel alone cannot tell
    /// per-worktree dev daemons apart); the pid carries liveness.
    pub(crate) fn file_claim_owner(&self) -> runt_workspace::file_claims::FileClaimOwner {
        runt_workspace::file_claims::FileClaimOwner {
            channel: runt_workspace::cache_namespace().to_string(),
            socket_path: self.config.socket_path.to_string_lossy().into_owned(),
            pid: std::process::id(),
        }
    }

    /// The idle-grace window before a clean peer-less room's claim is
    /// released. Config override for tests, `FILE_CLAIM_RELEASE_GRACE`
    /// otherwise.
    fn file_claim_release_grace(&self) -> std::time::Duration {
        self.config
            .file_claim_release_grace_ms
            .map(std::time::Duration::from_millis)
            .unwrap_or(FILE_CLAIM_RELEASE_GRACE)
    }

    /// The single file-claim gate for peer entry to a path-bound room.
    ///
    /// Every handshake that attaches a peer to a room serving a canonical
    /// path calls this: OpenNotebook (found room or about-to-create) and
    /// the NotebookSync handshake (UUID attach and path attach alike).
    /// No entry path can bind a path-backed room without either
    /// holding the cross-daemon claim or refusing with the structured
    /// `file_active_elsewhere` error. Same-owner claims refresh and
    /// never refuse; stale claims (dead pid, lapsed refresh) are reaped
    /// by the acquire; registry IO failure never blocks the open.
    fn gate_file_claim(
        &self,
        canonical_path: &std::path::Path,
        notebook_id: uuid::Uuid,
    ) -> FileClaimGate {
        let owner = self.file_claim_owner();
        match self
            .file_claims
            .acquire(canonical_path, &owner, &notebook_id.to_string())
        {
            Ok(runt_workspace::file_claims::ClaimAttempt::Acquired) => FileClaimGate::Proceed,
            Ok(runt_workspace::file_claims::ClaimAttempt::ForeignLive(claim)) => {
                let message = runt_workspace::file_claims::file_active_elsewhere_message(
                    canonical_path,
                    &claim,
                );
                warn!("[runtimed] {}", message);
                FileClaimGate::ActiveElsewhere(message)
            }
            Err(error) => {
                warn!(
                    "[runtimed] file-claim write failed for {:?}; opening without a claim: {}",
                    canonical_path, error
                );
                FileClaimGate::Proceed
            }
        }
    }

    /// Background loop: align the claim registry with each resident
    /// room's desired hold state on `FILE_CLAIM_RECONCILE_INTERVAL`.
    async fn file_claim_reconciler_loop(self: Arc<Self>) {
        let mut tick = tokio::time::interval(FILE_CLAIM_RECONCILE_INTERVAL);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tick.tick().await;
            self.reconcile_file_claims_once().await;
        }
    }

    /// One reconcile pass over every resident file-backed room.
    ///
    /// A room wants its claim while it has connected peers, unexported
    /// durable state (durable heads beyond exported heads, a still-loading
    /// source, or degraded durability), or a post-disconnect teardown that
    /// has not completed (`last_kernel_torn_down_at` unset). The teardown
    /// gate matters: the disconnect teardown performs one final `.ipynb`
    /// save, so releasing the path before it completes would let that late
    /// save race a successor daemon.
    ///
    /// Wanted claims are acquired if missing and renewed while our own
    /// record ages past `FILE_CLAIM_RENEW_AFTER`. A live foreign
    /// claim is never overwritten: the registry states facts, and stealing
    /// another daemon's lease would silently split-brain the file. A clean
    /// idle room releases its claim once the idle-grace window elapses,
    /// handing the path to other daemon processes while the room stays
    /// resident for fast rejoin. Legacy markers are cleaned up along the way.
    ///
    /// `pub` so integration tests can drive the reconciler synchronously
    /// instead of waiting on `FILE_CLAIM_RECONCILE_INTERVAL`.
    pub async fn reconcile_file_claims_once(&self) {
        let owner = self.file_claim_owner();
        let grace = self.file_claim_release_grace();
        for (uuid, room) in self.notebook_rooms.snapshot().await {
            let Some(path) = room.file_binding.path().await else {
                continue;
            };
            let peers = room
                .connections
                .active_peers
                .load(std::sync::atomic::Ordering::Relaxed);
            let durability = room.durability.status();
            let unexported =
                durability.durable_heads != durability.exported_heads || durability.is_degraded();
            // Reconnects zero this stamp (`handle_join`), and the
            // disconnect teardown sets it as its final step, after the
            // last save. `None` therefore means "this daemon may still
            // write the file", so keep the claim.
            let teardown_settled = room.connections.last_kernel_torn_down_at().is_some();
            let wants_claim = peers > 0 || unexported || room.is_loading() || !teardown_settled;

            if wants_claim {
                self.hold_wanted_file_claim(&owner, &path, uuid, &room);
            } else if room.file_claim_hold.note_idle_clean(grace) {
                // Re-read the peer count right before releasing: a peer
                // that connected since the snapshot re-acquired through
                // the gate, and releasing now would undo that.
                if room
                    .connections
                    .active_peers
                    .load(std::sync::atomic::Ordering::Relaxed)
                    > 0
                {
                    room.file_claim_hold.note_wanted();
                    continue;
                }
                crate::notebook_sync_server::cleanup_legacy_autosave_owner_marker_for_path(&path)
                    .await;
                if let Err(error) = self.file_claims.release(&path, &owner) {
                    debug!(
                        "[runtimed] file-claim release failed for {:?}: {}",
                        path, error
                    );
                }
                room.file_claim_hold.mark_released();
                info!(
                    "[runtimed] Released idle file claim for {:?} (room {} stays resident)",
                    path, uuid
                );
            }
        }
    }

    /// Keep a wanted claim held: acquire it when we do not hold one,
    /// renew our own aging record, and warn (once per episode) when a
    /// live foreign claim occupies a path this daemon actively serves.
    fn hold_wanted_file_claim(
        &self,
        owner: &runt_workspace::file_claims::FileClaimOwner,
        path: &std::path::Path,
        uuid: uuid::Uuid,
        room: &crate::notebook_sync_server::NotebookRoom,
    ) {
        let held = room.file_claim_hold.note_wanted();
        if !held {
            match self.file_claims.acquire(path, owner, &uuid.to_string()) {
                Ok(runt_workspace::file_claims::ClaimAttempt::Acquired) => {
                    room.file_claim_hold.mark_held();
                    debug!("[runtimed] Re-acquired file claim for {:?}", path);
                }
                Ok(runt_workspace::file_claims::ClaimAttempt::ForeignLive(claim)) => {
                    if room.file_claim_hold.should_warn_foreign_conflict() {
                        warn!(
                            "[runtimed] Room {} for {:?} is active here, but a live foreign claim \
                             holds the path (socket {}); not stealing it. New opens will be \
                             refused and source reconciliation is the backstop.",
                            uuid, path, claim.socket_path
                        );
                    }
                }
                Err(error) => {
                    debug!(
                        "[runtimed] file-claim acquire failed for {:?}: {}",
                        path, error
                    );
                }
            }
            return;
        }
        // Held: renew only our own record. Absent or stale records are
        // restated (they are our fact to state); a live foreign claim is
        // left alone.
        match self.file_claims.read(path) {
            Some(claim) if claim.socket_path == owner.socket_path => {
                if u128::from(claim.age_ms()) >= FILE_CLAIM_RENEW_AFTER.as_millis() {
                    if let Err(error) = self.file_claims.record(path, owner, &uuid.to_string()) {
                        debug!(
                            "[runtimed] file-claim renew failed for {:?}: {}",
                            path, error
                        );
                    }
                }
            }
            Some(claim) if self.file_claims.is_live(&claim) => {
                if room.file_claim_hold.should_warn_foreign_conflict() {
                    warn!(
                        "[runtimed] Room {} for {:?} holds a claim locally, but the registry \
                         shows a live foreign claim (socket {}); not overwriting it.",
                        uuid, path, claim.socket_path
                    );
                }
            }
            _ => {
                // Our record vanished or a foreign record went stale:
                // restate the fact that this daemon serves the path.
                if let Err(error) = self.file_claims.record(path, owner, &uuid.to_string()) {
                    debug!(
                        "[runtimed] file-claim restate failed for {:?}: {}",
                        path, error
                    );
                }
            }
        }
    }

    async fn handle_open_notebook<S>(
        self: Arc<Self>,
        stream: S,
        path: String,
        typed_bootstrap: bool,
        operator: Option<String>,
        client_protocol_version: u8,
    ) -> anyhow::Result<()>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        use notebook_protocol::connection::{
            send_json_frame, send_typed_bootstrap_frame, ConnectionBootstrap,
            NotebookConnectionInfo, ProtocolCapabilities,
        };

        info!("[runtimed] OpenNotebook requested for {}", path);

        // Diagnostic: flag suspicious path shapes. UUID-shaped paths (no slash,
        // no extension, parses as a UUID) almost certainly indicate a bug
        // upstream — someone is passing a notebook_id string as a path and
        // the daemon would resolve it via current_dir.join(uuid), creating
        // stray `{cwd}/{uuid}.ipynb` files.
        {
            let looks_uuid_shaped = !path.contains('/')
                && !path.contains('\\')
                && !path.ends_with(".ipynb")
                && uuid::Uuid::parse_str(&path).is_ok();
            if looks_uuid_shaped {
                warn!(
                    "[runtimed] OpenNotebook received bare-UUID path {:?} — \
                     this usually means a caller passed a notebook_id as a path. \
                     The daemon will resolve it against cwd, creating a stray file.",
                    path
                );
            }
        }

        if crate::paths::looks_like_untitled_notebook_path(&path) {
            let (_reader, mut writer) = tokio::io::split(stream);
            send_error_response(
                &mut writer,
                format!(
                    "Refusing to open bare UUID '{}' as a file path. \
                     Untitled notebooks must reconnect via notebook_id, not OpenNotebook path.",
                    path
                ),
                typed_bootstrap,
            )
            .await?;
            return Ok(());
        }

        // Check if file exists before canonicalizing (canonicalize fails for non-existent paths)
        let mut path_buf = std::path::PathBuf::from(&path);
        let file_exists = match tokio::fs::metadata(&path_buf).await {
            Ok(meta) if meta.is_dir() => {
                // Directory path — create untitled notebook with this as working dir
                info!(
                    "[runtimed] Path {} is a directory, creating untitled notebook with working_dir",
                    path
                );
                let dir_path = match path_buf.canonicalize() {
                    Ok(p) => p.to_string_lossy().to_string(),
                    Err(_) => path_buf.to_string_lossy().to_string(),
                };
                // Verify directory is writable using a uniquely-named temp file.
                // create_new uses O_EXCL so it can never clobber an existing file.
                let probe = path_buf.join(format!(".runtimed_probe_{}", uuid::Uuid::new_v4()));
                match std::fs::File::create_new(&probe) {
                    Ok(_) => {
                        let _ = std::fs::remove_file(&probe);
                    }
                    Err(e) => {
                        let (_reader, mut writer) = tokio::io::split(stream);
                        send_error_response(
                            &mut writer,
                            format!("Directory '{}' is not writable: {}", path, e),
                            typed_bootstrap,
                        )
                        .await?;
                        return Ok(());
                    }
                }
                let settings = self.settings.read().await.get_all();
                let request = notebook_protocol::connection::CreateNotebookRequest {
                    working_dir: Some(dir_path),
                    typed_bootstrap: Some(typed_bootstrap),
                    operator,
                    ..notebook_protocol::connection::CreateNotebookRequest::new(
                        settings.default_runtime.to_string(),
                    )
                };
                return self
                    .handle_create_notebook(stream, request, client_protocol_version)
                    .await;
            }
            Ok(_) => true,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                // For new files, ensure .ipynb extension
                if path_buf.extension().is_none_or(|ext| ext != "ipynb") {
                    let mut new_path = path_buf.as_os_str().to_owned();
                    new_path.push(".ipynb");
                    path_buf = std::path::PathBuf::from(new_path);
                    info!(
                        "[runtimed] File {} does not exist, will create new notebook at {}",
                        path,
                        path_buf.display()
                    );
                } else {
                    info!(
                        "[runtimed] File {} does not exist, will create new notebook",
                        path
                    );
                }
                false
            }
            Err(e) => {
                // Permission denied, I/O error, etc. - return error to client
                let (_reader, mut writer) = tokio::io::split(stream);
                send_error_response(
                    &mut writer,
                    format!("Cannot access notebook '{}': {}", path, e),
                    typed_bootstrap,
                )
                .await?;
                return Ok(());
            }
        };

        // Derive notebook_id from path
        // For existing files: canonicalize for stable cross-process identity
        // For new files: use absolute path (canonicalize would fail)
        let notebook_id = if file_exists {
            match path_buf.canonicalize() {
                Ok(canonical) => canonical.to_string_lossy().to_string(),
                Err(e) => {
                    // Canonicalize failed even though file exists (permission/symlink issues)
                    let (_reader, mut writer) = tokio::io::split(stream);
                    send_error_response(
                        &mut writer,
                        format!("Cannot resolve notebook path '{}': {}", path, e),
                        typed_bootstrap,
                    )
                    .await?;
                    return Ok(());
                }
            }
        } else {
            std::path::absolute(&path_buf)
                .unwrap_or_else(|_| path_buf.clone())
                .to_string_lossy()
                .to_string()
        };

        let connection_scope =
            local_connection_scope_for_path(file_exists.then(|| Path::new(&notebook_id)));
        let connection_identity =
            crate::notebook_sync_server::RoomConnectionIdentity::local_with_scope(
                operator.clone(),
                connection_scope,
            )
            .await?;

        // Get or create room for this notebook.
        // First check if an existing room already owns this canonical path.
        // The registry's path map gives O(1) lookup without scanning all rooms.
        let docs_dir = self.config.notebook_docs_dir.clone();
        let canonical_path = PathBuf::from(&notebook_id);
        let (room, _room_guard) = if let Some(existing) =
            crate::notebook_sync_server::find_room_by_path(&self.notebook_rooms, &canonical_path)
                .await
        {
            // Same-process reopen: acquire (or refresh) through the gate.
            // Usually this refreshes our own claim and proceeds, but a
            // resident room whose claim was released while idle must
            // re-acquire here, and if another daemon took the path in
            // the meantime, this reopen is refused rather than
            // split-braining the file under a live foreign claim.
            match self.gate_file_claim(&canonical_path, existing.0.id) {
                FileClaimGate::Proceed => {}
                FileClaimGate::ActiveElsewhere(message) => {
                    let (_reader, mut writer) = tokio::io::split(stream);
                    send_error_response(&mut writer, message, typed_bootstrap).await?;
                    return Ok(());
                }
            }
            existing
        } else {
            // Reopening the same file resolves to the same id across daemon
            // restarts instead of minting a fresh UUID per run. See NIP-1.
            let uuid = match self.resolve_file_notebook_id(&canonical_path).await {
                Ok(notebook_id) => notebook_id,
                Err(error) => {
                    let (_reader, mut writer) = tokio::io::split(stream);
                    send_error_response(&mut writer, error.to_string(), typed_bootstrap).await?;
                    return Ok(());
                }
            };
            // Cross-daemon guard: refuse the open while another live daemon
            // process (any channel, any worktree) holds a claim for this
            // path. Gating before room creation keeps a refused open from
            // leaving a fresh room (watchers, autosave) behind.
            match self.gate_file_claim(&canonical_path, uuid) {
                FileClaimGate::Proceed => {}
                FileClaimGate::ActiveElsewhere(message) => {
                    let (_reader, mut writer) = tokio::io::split(stream);
                    send_error_response(&mut writer, message, typed_bootstrap).await?;
                    return Ok(());
                }
            }
            let path = Some(canonical_path.clone());
            crate::notebook_sync_server::get_or_create_room_result(
                &self.notebook_rooms,
                uuid,
                crate::notebook_sync_server::RoomCreationOptions {
                    path,
                    initial_load_execution_store_dir: file_exists
                        .then_some(self.config.execution_store_dir.as_path()),
                    docs_dir: &docs_dir,
                    blob_store: self.blob_store.clone(),
                    ephemeral: false, // OpenNotebook handshake is always persistent
                    trusted_packages: self.trusted_packages.clone(),
                },
            )
            .await?
        };
        // The gate above either held the claim or refused the open;
        // record the hold on whichever room we ended up with so the
        // reconciler starts its lifecycle from "held".
        room.file_claim_hold.mark_held();
        self.mark_rooms_ever_seen();

        // Get settings for sync and auto-launch (needed for both new and existing notebooks)
        let settings = self.settings.read().await.get_all();
        let default_runtime = settings.default_runtime;
        let default_python_env = if self.is_conda_host_managed() {
            crate::settings_doc::PythonEnvType::Conda
        } else {
            settings.default_python_env
        };

        // Check whether this connection needs to stream-load the notebook
        // from disk, or create a new empty notebook.
        // Track if we created a new notebook at this path (for auto-launch logic)
        let mut created_new_at_path = false;
        let (cell_count, needs_load) = if !file_exists {
            // File doesn't exist - create empty notebook in the doc
            let mut create_error = None;
            let count = {
                let mut doc = room.doc.write().await;
                let rollback_actor = doc.get_actor_id();
                let rollback_snapshot = doc.save();
                let baseline_heads = doc.get_heads();
                if doc.is_pristine() {
                    match crate::notebook_sync_server::create_empty_notebook(
                        &mut doc,
                        &default_runtime.to_string(),
                        default_python_env.clone(),
                        Some(&notebook_id),
                        None,
                        &[],
                    ) {
                        Ok(_cell_id) => {
                            info!("[runtimed] Created new notebook at {}", path);
                            created_new_at_path = true;
                        }
                        Err(e) => {
                            error!(
                                "[runtimed] Failed to create new notebook at {}: {}",
                                path, e
                            );
                            create_error = Some(e);
                        }
                    }
                }
                if create_error.is_none() && created_new_at_path {
                    if let Err(error) =
                        crate::notebook_sync_server::durability::commit_daemon_notebook_mutation(
                            &room,
                            &mut doc,
                            &baseline_heads,
                            &rollback_snapshot,
                            &rollback_actor,
                            "new file-backed notebook creation",
                        )
                    {
                        create_error = Some(error);
                        created_new_at_path = false;
                    }
                }
                doc.cell_count()
            }; // doc lock dropped
            if let Some(e) = create_error {
                let (_reader, mut writer) = tokio::io::split(stream);
                send_error_response(
                    &mut writer,
                    format!("Failed to create notebook '{}': {}", path, e),
                    typed_bootstrap,
                )
                .await?;
                return Ok(());
            }
            (count, None) // No streaming load needed
        } else {
            let doc = room.doc.read().await;
            let existing_count = doc.cell_count();
            let load_state = room.initial_load.state();
            let should_observe_load = match &load_state {
                crate::notebook_sync_server::RoomInitialLoadState::Loading { .. }
                | crate::notebook_sync_server::RoomInitialLoadState::Failed { .. } => true,
                crate::notebook_sync_server::RoomInitialLoadState::Ready { .. } => false,
                crate::notebook_sync_server::RoomInitialLoadState::NotNeeded { .. } => {
                    existing_count == 0
                }
            };
            if should_observe_load {
                // Publish Loading only for a pristine legacy/resident room.
                // Loading is already owned by its task, while Failed is
                // sticky and may advance only through the safe retry path
                // below or explicit reconciliation.
                if matches!(
                    load_state,
                    crate::notebook_sync_server::RoomInitialLoadState::NotNeeded { .. }
                ) {
                    room.initial_load.mark_required();
                }
                info!(
                    "[runtimed] Room for {} is observing initial materialization",
                    path
                );
                (existing_count, Some(path_buf.clone()))
            } else {
                info!(
                    "[runtimed] Room for {} has {} cells (joining existing)",
                    path, existing_count,
                );
                (existing_count, None)
            }
        };

        // Start the room-owned source before NotebookConnectionInfo is sent.
        // A concurrent control-plane projection can now observe Loading and
        // wait instead of treating the room's pristine document as complete.
        if let Some(load_path) = needs_load.as_ref() {
            if matches!(
                room.initial_load.state(),
                crate::notebook_sync_server::RoomInitialLoadState::Failed { .. }
            ) {
                // A later open is the production retry trigger for transient
                // read/parse failures. Retry only if no source batch or peer
                // edit has ever made the live Automerge document non-pristine;
                // otherwise explicit watcher/save reconciliation is required.
                let _ = crate::notebook_sync_server::retry_failed_room_initial_load_if_safe(
                    &room,
                    load_path.clone(),
                    self.config.execution_store_dir.clone(),
                )
                .await;
            }
            crate::notebook_sync_server::start_room_initial_load(
                &room,
                load_path.clone(),
                self.config.execution_store_dir.clone(),
            );
        }

        // Get trust state (already verified during room creation).
        // Scope the read guard so it's dropped before the .await on send_json_frame.
        let needs_trust_approval = {
            let trust_state = room.trust_state.read().await;
            !matches!(
                trust_state.status,
                crate::trust::TrustStatus::Trusted | crate::trust::TrustStatus::NoDependencies
            )
        };
        let comments_doc_id = room
            .comments
            .read(|doc| doc.comments_doc_id())
            .context("read comments doc id for open notebook response")?;
        let comments_notebook_ref = room
            .comments
            .read(|doc| doc.notebook_ref())
            .context("read comments notebook ref for open notebook response")?
            .map(serde_json::to_value)
            .transpose()
            .context("serialize comments notebook ref for open notebook response")?;

        // Send NotebookConnectionInfo response. The wire notebook_id is the
        // room's UUID (stable across the life of the room); the local
        // `notebook_id` variable in this handler is the canonical path string
        // used for logging and file-watcher wiring below.
        let (reader, mut writer) = tokio::io::split(stream);
        let response = NotebookConnectionInfo {
            capabilities: ProtocolCapabilities::v4(Some(crate::daemon_version().to_string()))
                .with_identity(
                    connection_identity.actor_label().as_str(),
                    connection_identity.scope().as_str(),
                )
                .with_comments_doc_identity(comments_doc_id, comments_notebook_ref)
                .with_keyed_doc_kinds(room.keyed_docs.advertised_kinds()),
            notebook_id: room.id.to_string(),
            cell_count,
            needs_trust_approval,
            error: None,
            ephemeral: false,
            notebook_path: Some(notebook_id.clone()),
        };
        if typed_bootstrap {
            send_typed_bootstrap_frame(
                &mut writer,
                &ConnectionBootstrap::notebook_connection_info(response),
            )
            .await?;
        } else {
            send_json_frame(&mut writer, &response).await?;
        }

        // working_dir derived from path's parent directory
        let working_dir_path = path_buf.parent().map(|p| p.to_path_buf());

        // Continue with normal notebook sync (handles auto-launch internally).
        // If needs_load is Some, the sync loop will stream cells from disk
        // before entering the steady-state select loop.
        crate::notebook_sync_server::handle_notebook_sync_connection(
            reader,
            writer,
            crate::notebook_sync_server::PeerConnectionContext {
                room,
                rooms: self.notebook_rooms.clone(),
                notebook_id,
                daemon: self.clone(),
                peer_id: uuid::Uuid::new_v4().to_string(),
                connection_identity,
                client_protocol_version,
                default_runtime,
                default_python_env,
                working_dir: working_dir_path,
                needs_load,
            },
            None, // No initial_metadata - doc is already populated
            true, // Skip ProtocolCapabilities - already sent in NotebookConnectionInfo
            false,
            created_new_at_path, // Enable auto-launch for notebooks created at non-existent paths
        )
        .await
    }

    /// Handle a CreateNotebook connection.
    ///
    /// Takes the parsed wire request from the `CreateNotebook` handshake.
    /// Daemon creates a room, seeds fresh notebooks with default metadata and
    /// one starter cell, and generates env_id as notebook_id.
    /// Returns NotebookConnectionInfo, then continues as normal notebook sync.
    async fn handle_create_notebook<S>(
        self: Arc<Self>,
        stream: S,
        request: notebook_protocol::connection::CreateNotebookRequest,
        client_protocol_version: u8,
    ) -> anyhow::Result<()>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        use notebook_protocol::connection::{
            send_json_frame, send_typed_bootstrap_frame, ConnectionBootstrap,
            CreateNotebookRequest, NotebookConnectionInfo, ProtocolCapabilities,
        };

        let CreateNotebookRequest {
            runtime,
            working_dir,
            notebook_id: notebook_id_hint,
            ephemeral,
            package_manager,
            environment_mode,
            dependencies,
            typed_bootstrap,
            operator,
            local_environment,
        } = request;
        let typed_bootstrap = typed_bootstrap.unwrap_or(false);

        info!(
            "[runtimed] CreateNotebook requested (runtime={}, working_dir={:?}, notebook_id_hint={:?}, environment_mode={}, local_environment={:?})",
            runtime,
            working_dir,
            notebook_id_hint,
            environment_mode.unwrap_or_default().as_str(),
            local_environment.as_ref().map(|binding| &binding.prefix)
        );
        let connection_identity =
            crate::notebook_sync_server::RoomConnectionIdentity::local(operator).await?;

        // Get settings for default Python env preference
        let settings = self.settings.read().await.get_all();
        let default_python_env = if self.is_conda_host_managed() {
            crate::settings_doc::PythonEnvType::Conda
        } else {
            settings.default_python_env
        };
        let default_runtime = settings.default_runtime;

        // Use provided notebook_id (session restore) or generate a new UUID
        let notebook_id = notebook_id_hint.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let ephemeral = ephemeral.unwrap_or(false);
        let environment_mode = environment_mode.unwrap_or_default();

        // Create room for this notebook. For CreateNotebook, the notebook_id is
        // always a UUID (new room) or an existing UUID (session restore).
        let docs_dir = self.config.notebook_docs_dir.clone();
        let uuid = uuid::Uuid::parse_str(&notebook_id).unwrap_or_else(|_| uuid::Uuid::new_v4());
        let (room, _room_guard) = crate::notebook_sync_server::get_or_create_room_result(
            &self.notebook_rooms,
            uuid,
            crate::notebook_sync_server::RoomCreationOptions {
                path: None, // CreateNotebook creates untitled rooms with no file path
                initial_load_execution_store_dir: None,
                docs_dir: &docs_dir,
                blob_store: self.blob_store.clone(),
                ephemeral,
                trusted_packages: self.trusted_packages.clone(),
            },
        )
        .await?;
        self.mark_rooms_ever_seen();

        // Populate the room's doc with new-notebook content only when the
        // daemon owns a genuinely fresh document. If a persisted doc was
        // loaded (including one the user intentionally emptied), metadata is
        // already present and we skip seeding.
        let (cell_count, create_error, freshly_created) = {
            let mut doc = room.doc.write().await;
            let rollback_actor = doc.get_actor_id();
            let rollback_snapshot = doc.save();
            let baseline_heads = doc.get_heads();
            let mut err = None;
            let mut fresh = false;
            if !doc.is_pristine() {
                // Room already has content or initialized metadata.
                info!(
                    "[runtimed] Room {} already initialized with {} cells",
                    notebook_id,
                    doc.cell_count()
                );
            } else {
                match crate::notebook_sync_server::create_empty_notebook(
                    &mut doc,
                    &runtime,
                    default_python_env.clone(),
                    Some(&notebook_id),
                    package_manager,
                    &dependencies,
                ) {
                    Ok(_) => {
                        fresh = true;
                    }
                    Err(e) => {
                        err = Some(e);
                    }
                }
            }
            if err.is_none() && fresh {
                if let Err(error) =
                    crate::notebook_sync_server::durability::commit_daemon_notebook_mutation(
                        &room,
                        &mut doc,
                        &baseline_heads,
                        &rollback_snapshot,
                        &rollback_actor,
                        "new notebook creation",
                    )
                {
                    err = Some(error);
                    fresh = false;
                }
            }
            (doc.cell_count(), err, fresh)
        }; // doc lock dropped

        if let Some(e) = create_error {
            // Remove the room to prevent stale state (consistency with OpenNotebook).
            // CreateNotebook rooms have no path, so no path_index cleanup needed —
            // the registry removes both maps under one lock regardless.
            self.notebook_rooms.remove(uuid).await;
            info!(
                "[runtimed] Removed room {} after create failure",
                notebook_id
            );
            let (mut reader, mut writer) = tokio::io::split(stream);
            let response = NotebookConnectionInfo {
                capabilities: ProtocolCapabilities::v4(Some(crate::daemon_version().to_string())),
                notebook_id: String::new(),
                cell_count: 0,
                needs_trust_approval: false,
                error: Some(format!("Failed to create notebook: {}", e)),
                ephemeral: false,
                notebook_path: None,
            };
            if typed_bootstrap {
                send_typed_bootstrap_frame(
                    &mut writer,
                    &ConnectionBootstrap::notebook_connection_info(response),
                )
                .await?;
            } else {
                send_json_frame(&mut writer, &response).await?;
            }
            let _ = tokio::io::copy(&mut reader, &mut tokio::io::sink()).await;
            return Ok(());
        }

        {
            let mut mode = room.identity.environment_mode.write().await;
            *mode = environment_mode;
        }

        // Bind before the handshake reply so auto-launch, which starts once
        // the peer syncs, already sees the verdict. A request without a
        // binding, or with an invalid one, leaves an existing room's
        // binding in place.
        let local_environment_status = match local_environment {
            Some(binding) => {
                crate::requests::bound_environment::bind_on_create(
                    &room,
                    &self.local_conda_environments,
                    binding.prefix,
                )
                .await
            }
            None => None,
        };

        // When the caller explicitly passed deps to CreateNotebook AND we
        // actually populated a fresh doc from those deps, the tool call is
        // the consent event — auto-seed those names into the trusted-package
        // allowlist so the auto-launch path doesn't stall on AwaitingTrust
        // with no human in the loop.
        //
        // Session restores (cell_count > 0 going in) deliberately don't seed:
        // the request's `dependencies` array is ignored when reopening a
        // persisted doc, and approving the doc's restored dep list would let
        // a CreateNotebook handshake silently grant trust to whatever was on
        // disk. Restore goes through the same trust-dialog path as
        // OpenNotebook instead.
        if freshly_created && !dependencies.is_empty() {
            crate::notebook_sync_server::seed_trust_from_doc_metadata(&room, "mcp_create_notebook")
                .await;
        }

        // Re-evaluate trust now that the doc is populated (and possibly
        // post-seed) so `room.trust_state` and the runtime state doc reflect
        // reality before we answer the handshake. Without this, `trust_state`
        // is still whatever room creation initialized it to (empty doc →
        // NoDependencies) and the handshake reply would lie when seeding
        // failed, or when the deps weren't auto-approved (session restore,
        // empty deps from caller).
        crate::notebook_sync_server::check_and_update_trust_state(&room).await;

        // Read the resolved trust state for the handshake reply. Mirrors
        // the OpenNotebook handler so both paths produce the same shape.
        let needs_trust_approval = {
            let trust_state = room.trust_state.read().await;
            !matches!(
                trust_state.status,
                crate::trust::TrustStatus::Trusted | crate::trust::TrustStatus::NoDependencies
            )
        };

        // Send NotebookConnectionInfo response.
        // Always send the room's UUID on the wire, even when the caller
        // provided a notebook_id_hint — room.id is the canonical source.
        let (reader, mut writer) = tokio::io::split(stream);
        let notebook_path = room
            .file_binding
            .path()
            .await
            .map(|p| p.to_string_lossy().to_string());
        let comments_doc_id = room
            .comments
            .read(|doc| doc.comments_doc_id())
            .context("read comments doc id for create notebook response")?;
        let comments_notebook_ref = room
            .comments
            .read(|doc| doc.notebook_ref())
            .context("read comments notebook ref for create notebook response")?
            .map(serde_json::to_value)
            .transpose()
            .context("serialize comments notebook ref for create notebook response")?;
        let response = NotebookConnectionInfo {
            capabilities: ProtocolCapabilities::v4(Some(crate::daemon_version().to_string()))
                .with_identity(
                    connection_identity.actor_label().as_str(),
                    connection_identity.scope().as_str(),
                )
                .with_comments_doc_identity(comments_doc_id, comments_notebook_ref)
                .with_keyed_doc_kinds(room.keyed_docs.advertised_kinds())
                .with_local_environment(local_environment_status),
            notebook_id: room.id.to_string(),
            cell_count,
            needs_trust_approval,
            error: None,
            ephemeral,
            notebook_path,
        };
        if typed_bootstrap {
            send_typed_bootstrap_frame(
                &mut writer,
                &ConnectionBootstrap::notebook_connection_info(response),
            )
            .await?;
        } else {
            send_json_frame(&mut writer, &response).await?;
        }

        // working_dir for untitled notebooks (used for project file detection)
        let working_dir_path = working_dir.map(std::path::PathBuf::from);

        // Use the explicitly requested runtime for auto-launch, not the system default.
        // This ensures create_notebook(runtime="deno") actually launches a Deno kernel.
        let requested_runtime: crate::runtime::Runtime = runtime.parse().unwrap_or(default_runtime);

        // Continue with normal notebook sync
        crate::notebook_sync_server::handle_notebook_sync_connection(
            reader,
            writer,
            crate::notebook_sync_server::PeerConnectionContext {
                room,
                rooms: self.notebook_rooms.clone(),
                notebook_id,
                daemon: self.clone(),
                peer_id: uuid::Uuid::new_v4().to_string(),
                connection_identity,
                client_protocol_version,
                default_runtime: requested_runtime,
                default_python_env,
                working_dir: working_dir_path,
                // No streaming load - doc was just created with empty cell.
                needs_load: None,
            },
            None, // No initial_metadata - doc is already populated
            true, // Skip ProtocolCapabilities - already sent in NotebookConnectionInfo
            false,
            false, // UUID-based new notebook, handled by is_new_notebook check
        )
        .await
    }

    /// Handle a pool channel connection (framed JSON request/response).
    async fn handle_pool_connection<S>(self: Arc<Self>, mut stream: S) -> anyhow::Result<()>
    where
        S: AsyncRead + AsyncWrite + Unpin,
    {
        let coordinator = self
            .host_telemetry
            .get_or_init(|| async {
                crate::host_telemetry::HostTelemetry::start(
                    Arc::downgrade(&self),
                    self.config.resolved_settings_json_path(),
                )
            })
            .await;
        let mut host = coordinator.connection();
        loop {
            let request: Request = match connection::recv_json_frame(&mut stream).await? {
                Some(req) => req,
                None => break, // Connection closed
            };

            let response = match request {
                Request::RegisterHostTelemetry { .. }
                | Request::UpdateHostTelemetryPermission { .. }
                | Request::RenewHostTelemetry
                | Request::CloseHostTelemetry => host.request(request).await,
                request => self.clone().handle_request(request).await,
            };
            connection::send_json_frame(&mut stream, &response).await?;
        }

        Ok(())
    }

    /// Take a UV environment for kernel launching.
    ///
    /// With a nonzero pool target this takes a pool env, waiting for warming
    /// when the pool is empty, and triggers replenishment. With a target of
    /// 0 it builds one env for this caller only; see
    /// [`Daemon::build_on_demand_env`].
    ///
    /// The guard keeps the env in the daemon's per-pool `leased_paths` set
    /// until the caller calls [`PoolLeaseGuard::release`] (success) or
    /// [`PoolLeaseGuard::release_and_delete`] (failure). Dropping the guard
    /// without either releases the lease best-effort and warns.
    pub async fn take_uv_env(
        self: &Arc<Self>,
    ) -> Result<(PooledEnv, PoolLeaseGuard), EnvAcquireError> {
        self.take_prewarmed_env(EnvType::Uv, AtTargetZero::Build(None))
            .await
    }

    /// [`Daemon::take_uv_env`] that reports on-demand build progress.
    pub async fn take_uv_env_with_progress(
        self: &Arc<Self>,
        progress: Arc<dyn kernel_env::ProgressHandler>,
    ) -> Result<(PooledEnv, PoolLeaseGuard), EnvAcquireError> {
        self.take_prewarmed_env(EnvType::Uv, AtTargetZero::Build(Some(progress)))
            .await
    }

    /// Take a UV env only if the pool can supply one. With a target of 0
    /// this returns [`EnvAcquireError::PoolEmpty`] instead of building.
    /// For callers that have a cheaper fallback than an on-demand build
    /// (inline-deps reuse) or that hand the env outside the daemon (the
    /// pool RPC).
    pub async fn take_pooled_uv_env(
        self: &Arc<Self>,
    ) -> Result<(PooledEnv, PoolLeaseGuard), EnvAcquireError> {
        self.take_prewarmed_env(EnvType::Uv, AtTargetZero::Miss)
            .await
    }

    /// Take a Conda environment for kernel launching. See
    /// [`Daemon::take_uv_env`] for pool, on-demand, and lease semantics.
    pub async fn take_conda_env(
        self: &Arc<Self>,
    ) -> Result<(PooledEnv, PoolLeaseGuard), EnvAcquireError> {
        self.take_prewarmed_env(EnvType::Conda, AtTargetZero::Build(None))
            .await
    }

    /// [`Daemon::take_conda_env`] that reports on-demand build progress.
    pub async fn take_conda_env_with_progress(
        self: &Arc<Self>,
        progress: Arc<dyn kernel_env::ProgressHandler>,
    ) -> Result<(PooledEnv, PoolLeaseGuard), EnvAcquireError> {
        self.take_prewarmed_env(EnvType::Conda, AtTargetZero::Build(Some(progress)))
            .await
    }

    /// Pool-only Conda take. See [`Daemon::take_pooled_uv_env`].
    pub async fn take_pooled_conda_env(
        self: &Arc<Self>,
    ) -> Result<(PooledEnv, PoolLeaseGuard), EnvAcquireError> {
        self.take_prewarmed_env(EnvType::Conda, AtTargetZero::Miss)
            .await
    }

    /// Why the daemon may not provide a `env_type` env while a host manages
    /// Conda, or `None` when it may.
    fn host_managed_refusal(&self, env_type: EnvType) -> Option<EnvAcquireError> {
        (env_type == EnvType::Conda && self.is_conda_host_managed()).then(|| {
            EnvAcquireError::BuildFailed {
                env_type,
                reason: "Conda environments are managed by Kilo Desktop".to_string(),
            }
        })
    }

    /// Shared UV/Conda take loop. Each iteration observes the pool once and
    /// acts on [`decide_take`].
    async fn take_prewarmed_env(
        self: &Arc<Self>,
        env_type: EnvType,
        at_target_zero: AtTargetZero,
    ) -> Result<(PooledEnv, PoolLeaseGuard), EnvAcquireError> {
        const POOL_WAIT_SECS: u64 = 120;
        let (label, kind) = match env_type {
            EnvType::Uv => ("UV", PoolKind::Uv),
            EnvType::Conda => ("Conda", PoolKind::Conda),
            EnvType::Pixi => {
                return Err(EnvAcquireError::BuildFailed {
                    env_type,
                    reason: "pixi environments are not built on demand".to_string(),
                })
            }
        };
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(POOL_WAIT_SECS);
        // One take unparks a parked pool for one attempt, not one per wake-up.
        let mut retry_requested = false;

        loop {
            // Checked on every pass: a host lease zeroes the pool target and
            // wakes waiters, which must not turn into an on-demand build.
            if let Some(refusal) = self.host_managed_refusal(env_type) {
                return Err(refusal);
            }
            // Register both wake-ups before observing the pool and the
            // shutdown flag. `notify_waiters` stores no permit, so a
            // notification between the snapshot and the wait below would
            // otherwise be missed until the deadline.
            let pool_ready = self.pool_ready_for(env_type).notified();
            tokio::pin!(pool_ready);
            pool_ready.as_mut().enable();
            let shutdown = self.shutdown_notify.notified();
            tokio::pin!(shutdown);
            shutdown.as_mut().enable();

            let (taken, stale_paths, target, parked_error) = {
                let mut pool = self.pool_for(env_type).lock().await;
                let (taken, stale_paths) = pool.take();
                // Our one retry already ran and failed: stop waiting.
                let parked_error = (retry_requested && pool.is_parked()).then(|| {
                    pool.failure_state
                        .last_error
                        .clone()
                        .unwrap_or_else(|| "pool warming keeps failing".to_string())
                });
                (taken, stale_paths, pool.target(), parked_error)
            };
            spawn_env_deletions(stale_paths);
            let shutting_down = {
                let shutdown = self.shutdown.lock().await;
                *shutdown
            };
            let snapshot = TakeSnapshot {
                taken,
                target,
                build_at_target_zero: matches!(at_target_zero, AtTargetZero::Build(_)),
                shutting_down,
                wait_expired: tokio::time::Instant::now() >= deadline,
                parked_error,
            };

            match decide_take(snapshot, env_type, POOL_WAIT_SECS) {
                TakeDecision::Pooled(e) => {
                    debug!(
                        "[runtimed] Took {label} env for kernel launch: {:?}",
                        e.venv_path
                    );
                    // Backstop: re-vendor the launcher into this env. Pool
                    // entries warmed by a pre-upgrade daemon (or rehydrated
                    // from disk) may be missing the `nteract_kernel_launcher`
                    // package, or may have the pre-0.2.0 single-file module
                    // that vendor now cleans up. Idempotent and cheap. On
                    // failure, warn and continue -- the env is still usable
                    // for non-launcher kernels, and launcher-using kernels
                    // will fail with a clearer error at startup.
                    if let Err(err) = kernel_env::launcher::vendor_into_venv(&e.python_path).await {
                        warn!(
                            "[runtimed] Pool take ({label}): failed to re-vendor launcher into {:?}: {}",
                            e.python_path, err
                        );
                    }
                    let daemon = self.clone();
                    spawn_best_effort("pool-replenish", async move {
                        daemon.replenish_env(kind).await;
                    });
                    let guard = PoolLeaseGuard::new(self, env_type, &e.venv_path);
                    return Ok((e, guard));
                }
                TakeDecision::BuildOnDemand => {
                    let progress = match &at_target_zero {
                        AtTargetZero::Build(progress) => progress.as_deref(),
                        AtTargetZero::Miss => None,
                    };
                    return self.build_on_demand_env(env_type, progress).await;
                }
                TakeDecision::Unavailable(error) => {
                    if matches!(error, EnvAcquireError::PoolEmpty { .. }) {
                        debug!("[runtimed] {label} env unavailable: {error}");
                    } else {
                        warn!("[runtimed] {label} env unavailable: {error}");
                    }
                    return Err(error);
                }
                TakeDecision::WaitForWarm => {}
            }

            let (warming, can_retry, retry_in_secs, should_spawn) = {
                let mut pool = self.pool_for(env_type).lock().await;
                if !retry_requested {
                    pool.request_retry_for_take();
                    retry_requested = true;
                }
                let (_, warming) = pool.stats();
                let can_retry = pool.should_retry();
                let retry_in_secs = pool.retry_in_secs();

                if warming == 0 && can_retry {
                    pool.mark_warming(1);
                    (1, can_retry, retry_in_secs, true)
                } else {
                    (warming, can_retry, retry_in_secs, false)
                }
            }; // pool lock dropped
            if should_spawn {
                let daemon = self.clone();
                spawn_best_effort("pool-retry", async move {
                    match kind {
                        PoolKind::Uv => daemon.create_uv_env().await,
                        PoolKind::Conda => daemon.create_conda_env().await,
                        PoolKind::Pixi => daemon.create_pixi_env().await,
                    }
                });
            }

            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            let wait_for = if warming > 0 {
                remaining
            } else {
                remaining.min(std::time::Duration::from_secs(retry_in_secs.max(1)))
            };

            info!("[runtimed] {label} pool empty, waiting for warming ({warming} in progress, retry ready: {can_retry})...");

            // A timed-out sleep loops back so the next snapshot reports
            // `wait_expired` after one last take attempt.
            tokio::select! {
                _ = tokio::time::sleep(wait_for) => continue,
                _ = &mut pool_ready => continue,
                _ = &mut shutdown => return Err(EnvAcquireError::ShuttingDown),
            }
        }
    }

    /// Build one UV or Conda env for a single caller while the pool target
    /// is 0.
    ///
    /// The env is built by the same warm-env subprocess that fills the pool,
    /// bounded by [`warm_env_timeout`], but it is never added to the pool
    /// and does not trigger replenishment. Each call gets its own
    /// `runtimed-{uv,conda}-ondemand-{uuid}` directory, so concurrent
    /// launches never share an env.
    ///
    /// The directory is leased before the subprocess creates it, so orphan
    /// GC cannot remove it mid-build, and the returned guard has the usual
    /// release / release_and_delete semantics. Failure and shutdown kill and
    /// reap the warm-env process tree, then delete the partial directory.
    /// Dropping the future stops the process tree (SIGTERM to the Unix
    /// process group, so the subprocess kills its installer groups, then
    /// SIGKILL; or the Windows kill-on-close job) and leaves the directory to orphan
    /// GC once the lease is released. On Windows a delete can still fail
    /// while the job tears down; the startup sweep removes what is left.
    async fn build_on_demand_env(
        self: &Arc<Self>,
        env_type: EnvType,
        progress: Option<&dyn kernel_env::ProgressHandler>,
    ) -> Result<(PooledEnv, PoolLeaseGuard), EnvAcquireError> {
        let (prefix, packages, progress_label) = match env_type {
            EnvType::Uv => (crate::POOL_PREFIX_UV, self.uv_pool_packages().await, "uv"),
            EnvType::Conda => (
                crate::POOL_PREFIX_CONDA,
                self.conda_pool_packages().await,
                "conda",
            ),
            EnvType::Pixi => {
                return Err(EnvAcquireError::BuildFailed {
                    env_type,
                    reason: "pixi environments are not built on demand".to_string(),
                })
            }
        };
        let dir_name = on_demand_env_dir_name(prefix);
        let env_path = self.config.cache_dir.join(&dir_name);

        self.pool_for(env_type).lock().await.lease_path(&env_path);
        let guard = PoolLeaseGuard::new(self, env_type, &env_path);

        // Register for the shutdown notification before reading the
        // committed flag so a shutdown between the two is not missed.
        let shutdown = self.shutdown_notify.notified();
        tokio::pin!(shutdown);
        shutdown.as_mut().enable();
        let committed = {
            let flag = self.shutdown.lock().await;
            *flag
        };
        if committed {
            guard.release_and_delete().await;
            return Err(EnvAcquireError::ShuttingDown);
        }
        // Last check before the build starts. The caller decided to build
        // several awaits ago, and a lease may have arrived since.
        if let Some(refusal) = self.host_managed_refusal(env_type) {
            guard.release_and_delete().await;
            return Err(refusal);
        }

        info!(
            "[runtimed] {env_type} pool target is 0; building on-demand environment at {:?}",
            env_path
        );
        if let Some(progress) = progress {
            progress.on_progress(
                progress_label,
                kernel_env::EnvProgressPhase::Starting {
                    env_hash: dir_name.clone(),
                },
            );
        }
        let started = Instant::now();

        // Shutdown is passed in as the cancel signal so the subprocess tree
        // is reaped before the directory is deleted below.
        let outcome = self
            .warm_env_at(env_type, &env_path, &packages, progress, shutdown)
            .await;

        match outcome {
            Ok((venv_path, python_path)) => {
                info!(
                    "[runtimed] On-demand {env_type} environment ready at {:?} in {}s",
                    venv_path,
                    started.elapsed().as_secs()
                );
                if let Some(progress) = progress {
                    progress.on_progress(
                        progress_label,
                        kernel_env::EnvProgressPhase::InstallComplete {
                            elapsed_ms: started.elapsed().as_millis() as u64,
                        },
                    );
                }
                Ok((
                    PooledEnv {
                        env_type,
                        venv_path,
                        python_path,
                        prewarmed_packages: packages,
                    },
                    guard,
                ))
            }
            Err(error) if error.error_kind == WARM_ENV_CANCELLED_KIND => {
                info!("[runtimed] Shutdown during on-demand {env_type} environment build");
                guard.release_and_delete().await;
                Err(EnvAcquireError::ShuttingDown)
            }
            Err(error) => {
                warn!(
                    "[runtimed] On-demand {env_type} environment build failed: {}",
                    error.error_message
                );
                guard.release_and_delete().await;
                Err(EnvAcquireError::BuildFailed {
                    env_type,
                    reason: error.error_message,
                })
            }
        }
    }

    /// Take a Pixi environment from the pool for kernel launching.
    ///
    /// Returns `Some((env, guard))` if an environment is available, `None`
    /// otherwise. See [`Daemon::take_uv_env`] for lease semantics.
    pub async fn take_pixi_env(self: &Arc<Self>) -> Option<(PooledEnv, PoolLeaseGuard)> {
        let (env, stale_paths) = {
            let mut pool = self.pixi_pool.lock().await;
            let (env, stale_paths) = pool.take();
            if env.is_none() {
                // Pixi takes do not wait, so a miss is the request: a parked
                // pool gets one more attempt for the next launch.
                pool.request_retry_for_take();
            }
            (env, stale_paths)
        };
        spawn_env_deletions(stale_paths);
        let Some(e) = env else {
            let daemon = self.clone();
            spawn_best_effort("pixi-replenish", async move {
                daemon.replenish_env(PoolKind::Pixi).await;
            });
            return None;
        };
        debug!(
            "[runtimed] Took Pixi env for kernel launch: {:?}",
            e.venv_path
        );
        // Backstop: re-vendor the launcher into this env. See take_uv_env
        // for rationale. Warn-and-continue on failure.
        if let Err(err) = kernel_env::launcher::vendor_into_venv(&e.python_path).await {
            warn!(
                "[runtimed] Pool take (Pixi): failed to re-vendor launcher into {:?}: {}",
                e.python_path, err
            );
        }
        let daemon = self.clone();
        spawn_best_effort("pixi-replenish", async move {
            daemon.replenish_env(PoolKind::Pixi).await;
        });
        let guard = PoolLeaseGuard::new(self, EnvType::Pixi, &e.venv_path);
        Some((e, guard))
    }

    /// Handle a single request.
    async fn handle_request(self: Arc<Self>, request: Request) -> Response {
        match request {
            Request::Take { env_type } => {
                // The RPC hands the env outside the daemon, so it never
                // builds one on demand: a target of 0 is a miss.
                let taken = match env_type {
                    EnvType::Uv => self.take_pooled_uv_env().await.ok(),
                    EnvType::Conda => self.take_pooled_conda_env().await.ok(),
                    EnvType::Pixi => self.take_pixi_env().await,
                };

                match taken {
                    Some((env, guard)) => {
                        // RPC clients own the env from this point — the
                        // daemon has no handle to track their lifecycle, so
                        // the lease is released here and the orphan sweep
                        // collects the env if the client never calls Return.
                        guard.release().await;
                        self.update_pool_doc().await;
                        Response::Env { env }
                    }
                    None => {
                        debug!("[runtimed] Pool miss for {}", env_type);
                        Response::Empty
                    }
                }
            }

            Request::Return { env } => {
                // Return an environment to the pool (e.g., if notebook closed without using it).
                // Check if the pool is full under the lock, then drop the lock before
                // any async filesystem cleanup. On-demand envs are never pool members.
                let on_demand = is_on_demand_env_path(&env.venv_path);
                let should_delete = {
                    let mut pool = self.pool_for(env.env_type).lock().await;
                    pool.release_lease(&env.venv_path);
                    if !on_demand && pool.available.len() < pool.target {
                        pool.available.push_back(PoolEntry {
                            env: env.clone(),
                            created_at: Instant::now(),
                        });
                        debug!(
                            "[runtimed] Returned {} env: {:?}",
                            env.env_type, env.venv_path
                        );
                        false
                    } else {
                        true
                    }
                }; // pool lock dropped
                if should_delete {
                    tokio::fs::remove_dir_all(&env.venv_path).await.ok();
                }
                self.update_pool_doc().await;
                Response::Returned
            }

            Request::Status => {
                let state = self.pool_doc.read().await.read_state();
                Response::Stats { state }
            }

            Request::Ping => Response::Pong {
                protocol_version: Some(notebook_protocol::connection::PROTOCOL_VERSION.into()),
                daemon_version: Some(crate::daemon_version().to_string()),
            },

            Request::GetDaemonInfo => self.build_daemon_info().await,
            Request::RegisterHostTelemetry { .. }
            | Request::UpdateHostTelemetryPermission { .. }
            | Request::RenewHostTelemetry
            | Request::CloseHostTelemetry => Response::Error {
                message: "host telemetry requires a persistent Pool connection".into(),
            },

            Request::GetExecutionResult { execution_id } => {
                self.build_execution_result(execution_id).await
            }

            Request::GetRuntimeMetrics => self.build_runtime_metrics(),

            Request::Shutdown => match self.trigger_shutdown().await {
                Ok(()) => Response::ShuttingDown,
                Err(error) => Response::Error {
                    message: format!("clean shutdown blocked: {error}"),
                },
            },

            Request::FlushPool => {
                info!("[runtimed] Flushing all pooled environments");

                // Drain pools under locks, then delete directories after locks drop
                let uv_entries: Vec<_> = {
                    let mut pool = self.uv_pool.lock().await;
                    pool.available.drain(..).collect()
                };
                for entry in uv_entries {
                    info!("[runtimed] Removing UV env: {:?}", entry.env.venv_path);
                    tokio::fs::remove_dir_all(&entry.env.venv_path).await.ok();
                }

                let conda_entries: Vec<_> = {
                    let mut pool = self.conda_pool.lock().await;
                    pool.available.drain(..).collect()
                };
                for entry in conda_entries {
                    info!("[runtimed] Removing Conda env: {:?}", entry.env.venv_path);
                    tokio::fs::remove_dir_all(&entry.env.venv_path).await.ok();
                }

                // Warming loops will detect the deficit and rebuild on their next iteration
                self.update_pool_doc().await;
                Response::Flushed
            }

            Request::InspectNotebook { notebook_id } => {
                info!("[runtimed] Inspecting notebook: {}", notebook_id);

                // First try to get from an active room.
                let maybe_room = match uuid::Uuid::parse_str(&notebook_id) {
                    Ok(uuid) => self.notebook_rooms.peek_uuid(uuid).await,
                    Err(_) => None,
                };
                if let Some(room) = maybe_room {
                    // Outputs live in RuntimeStateDoc under execution_id/output_id.
                    // Collect cells + execution_ids under one doc read guard,
                    // drop it, then look up outputs under the state_doc read
                    // guard. Never hold both at once — the tokio-mutex lint
                    // forbids guards across .await.
                    let (cells, eids_by_cell) = {
                        let doc = room.doc.read().await;
                        let cells = doc.get_cells();
                        let eids: std::collections::HashMap<String, String> = cells
                            .iter()
                            .filter_map(|c| doc.get_execution_id(&c.id).map(|e| (c.id.clone(), e)))
                            .collect();
                        (cells, eids)
                    };
                    let outputs_by_cell: std::collections::HashMap<String, Vec<serde_json::Value>> =
                        room.state
                            .read(|state_doc| {
                                eids_by_cell
                                    .into_iter()
                                    .filter_map(|(cell_id, eid)| {
                                        let outputs = state_doc.get_outputs(&eid);
                                        (!outputs.is_empty()).then_some((cell_id, outputs))
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                    let kernel_info = room.kernel_info().await.map(|(kt, es, status)| {
                        crate::protocol::NotebookKernelInfo {
                            kernel_type: kt,
                            env_source: es,
                            status,
                        }
                    });
                    Response::NotebookState {
                        notebook_id,
                        cells,
                        outputs_by_cell,
                        source: "live_room".to_string(),
                        kernel_info,
                    }
                } else {
                    // No active room - try to load from persisted file.
                    // Outputs live in RuntimeStateDoc (not persisted to disk),
                    // so a persisted notebook doc on its own carries no outputs.
                    let filename = crate::paths::notebook_doc_filename(&notebook_id);
                    let persist_path = self.config.notebook_docs_dir.join(filename);
                    if persist_path.exists() {
                        match std::fs::read(&persist_path) {
                            Ok(data) => match notebook_doc::NotebookDoc::load(&data) {
                                Ok(doc) => {
                                    let cells = doc.get_cells();
                                    let outputs_by_cell: std::collections::HashMap<
                                        String,
                                        Vec<serde_json::Value>,
                                    > = std::collections::HashMap::new();
                                    Response::NotebookState {
                                        notebook_id,
                                        cells,
                                        outputs_by_cell,
                                        source: "persisted_file".to_string(),
                                        kernel_info: None,
                                    }
                                }
                                Err(e) => Response::Error {
                                    message: format!("Failed to parse Automerge doc: {}", e),
                                },
                            },
                            Err(e) => Response::Error {
                                message: format!("Failed to read persisted file: {}", e),
                            },
                        }
                    } else {
                        Response::Error {
                            message: format!(
                                "Notebook not found: no active room and no persisted file at {:?}",
                                persist_path
                            ),
                        }
                    }
                }
            }

            Request::GetNotebookProjection { notebook_id } => {
                use crate::notebook_sync_server::{RoomAvailability, RoomSourceState};
                use runtimed_client::protocol::NotebookProjectionFailure;

                info!(
                    "[runtimed] Reading room-owned notebook projection: {}",
                    notebook_id
                );

                let maybe_room = match uuid::Uuid::parse_str(&notebook_id) {
                    Ok(uuid) => self.notebook_rooms.lookup_uuid(uuid).await,
                    Err(_) => None,
                };
                let Some((room, _room_guard)) = maybe_room else {
                    return Response::NotebookProjectionUnavailable {
                        notebook_id,
                        failure: NotebookProjectionFailure::RoomNotFound,
                    };
                };

                let availability = room
                    .lifecycle
                    .wait_for_projection_ready(std::time::Duration::from_secs(120))
                    .await
                    .into_current();
                let generation = match availability {
                    RoomAvailability::ProjectionReady(status)
                    | RoomAvailability::Interactive(status) => status.generation,
                    // A degraded room may still have a journal-restored
                    // document and generation-owned projection. Keep those
                    // readable while mutation and execution remain gated so
                    // callers can inspect and explicitly reconcile a source
                    // conflict instead of losing the only recovery surface.
                    RoomAvailability::Degraded(status)
                        if status.capabilities.read_projection
                            || status.capabilities.read_document =>
                    {
                        status.generation
                    }
                    RoomAvailability::Degraded(status) => {
                        let source = room.lifecycle.source_state();
                        let reason = match &source {
                            RoomSourceState::Failed(source) => source
                                .error
                                .as_ref()
                                .map(|error| error.message.clone())
                                .or(status.reason)
                                .unwrap_or_else(|| "room source degraded".to_string()),
                            _ => status
                                .reason
                                .unwrap_or_else(|| "room source degraded".to_string()),
                        };
                        return Response::NotebookProjectionUnavailable {
                            notebook_id,
                            failure: NotebookProjectionFailure::InitialLoadFailed {
                                generation: source.generation(),
                                reason,
                            },
                        };
                    }
                    RoomAvailability::Attached(status) => {
                        return Response::Error {
                            message: format!(
                                "notebook_not_ready: source generation {} remains attached without a durable projection",
                                status.generation
                            ),
                        };
                    }
                };

                match crate::notebook_sync_server::build_notebook_projection(&room, generation)
                    .await
                {
                    Ok(projection) => Response::NotebookProjection {
                        projection: Box::new(projection),
                    },
                    Err(
                        crate::notebook_sync_server::NotebookProjectionBuildError::NotRetained {
                            generation,
                            document_readable,
                            reason,
                        },
                    ) => Response::NotebookProjectionUnavailable {
                        notebook_id,
                        failure: NotebookProjectionFailure::ProjectionNotRetained {
                            generation,
                            document_readable,
                            reason,
                        },
                    },
                    Err(error) => Response::Error {
                        message: format!("Failed to build notebook projection: {error}"),
                    },
                }
            }

            Request::ListRooms => {
                // Snapshot room references through the registry; the
                // registry releases its lock before this call returns
                // so the per-room async work below doesn't convoy.
                let snapshot: Vec<(String, _)> = self
                    .notebook_rooms
                    .snapshot()
                    .await
                    .into_iter()
                    .map(|(id, room)| (id.to_string(), room))
                    .collect();
                let mut room_infos = Vec::new();
                for (notebook_id, room) in &snapshot {
                    // Get kernel info if available
                    let (kernel_type, env_source, kernel_status) = room
                        .kernel_info()
                        .await
                        .map(|(kt, es, st)| (Some(kt), Some(es), Some(st)))
                        .unwrap_or((None, None, None));

                    let notebook_path = room
                        .file_binding
                        .path()
                        .await
                        .map(|p| p.to_string_lossy().to_string());

                    let active_peers = room
                        .connections
                        .active_peers
                        .load(std::sync::atomic::Ordering::Relaxed);
                    let has_kernel = room.has_kernel().await;
                    let state = if active_peers > 0 {
                        crate::protocol::RoomState::Active
                    } else if has_kernel {
                        crate::protocol::RoomState::Idle
                    } else {
                        crate::protocol::RoomState::Inactive
                    };

                    room_infos.push(crate::protocol::RoomInfo {
                        notebook_id: notebook_id.clone(),
                        active_peers,
                        had_peers: room
                            .connections
                            .had_peers
                            .load(std::sync::atomic::Ordering::Relaxed),
                        has_kernel,
                        kernel_type,
                        env_source,
                        kernel_status,
                        ephemeral: room.file_binding.is_ephemeral(),
                        notebook_path,
                        state,
                    });
                }
                Response::RoomsList { rooms: room_infos }
            }

            Request::ShutdownNotebook { notebook_id } => {
                // Atomically remove the room from both the UUID map and
                // the path index. The registry removes both under one
                // lock, so a concurrent open-by-path can't race in
                // between and find a stale UUID.
                let maybe_room = match uuid::Uuid::parse_str(&notebook_id) {
                    Ok(uuid) => self.notebook_rooms.remove(uuid).await,
                    Err(_) => None,
                };
                if let Some(room) = maybe_room {
                    // Shut down runtime agent via RPC before dropping handle.
                    // RuntimeAgentHandle doesn't own the Child (it's in a background
                    // task), so dropping the handle alone doesn't kill it. This runs
                    // before the autosave shutdown below so the final autosave can
                    // capture any state the kernel teardown produced.
                    {
                        let has_runtime_agent =
                            room.runtime_agent_request_tx.lock().await.is_some();
                        if has_runtime_agent {
                            info!(
                                "[runtimed] Shutting down runtime agent for notebook: {}",
                                notebook_id
                            );
                            let _ = crate::notebook_sync_server::send_runtime_agent_request(
                                &room,
                                notebook_protocol::protocol::RuntimeAgentRequest::ShutdownKernel,
                            )
                            .await;
                        }
                        // Scope each lock independently to avoid cross-lock ordering.
                        {
                            let mut ra_guard = room.runtime_agent_handle.lock().await;
                            *ra_guard = None;
                        }
                        {
                            let mut tx = room.runtime_agent_request_tx.lock().await;
                            *tx = None;
                        }
                    }

                    // Hand the path to other daemon processes only after this
                    // daemon's writers are gone, mirroring the reaper's eviction
                    // ordering: journal barrier for the exact live heads, stop
                    // the autosave task (it owns a room Arc and flushes one
                    // final save), stop the file watchers, clean up any legacy
                    // autosave marker, then release the cross-daemon file claim.
                    // Releasing the claim any earlier could race a late
                    // autosave flush over a successor's writes.
                    //
                    // Unlike the reaper, barrier failure cannot keep the room
                    // resident (it is already out of the registry on an
                    // explicit shutdown), so failures are logged and teardown
                    // continues; the persisted doc and autosave save remain.
                    let (snapshot, required_head_hashes, required_heads) = {
                        let mut doc = room.doc.write().await;
                        let heads = doc.get_heads();
                        let encoded = heads.iter().map(ToString::to_string).collect::<Vec<_>>();
                        let raw = heads.iter().map(|head| head.0).collect::<Vec<_>>();
                        (doc.save(), raw, encoded)
                    };
                    let durability = Arc::clone(&room.durability);
                    let durable_commit = tokio::task::spawn_blocking(move || {
                        durability.commit_snapshot(
                            &snapshot,
                            required_head_hashes,
                            crate::notebook_sync_server::durability::DurableMutation::Daemon,
                        )
                    })
                    .await;
                    match durable_commit {
                        Ok(Ok(_)) => {
                            const DURABLE_TIMEOUT: std::time::Duration =
                                std::time::Duration::from_secs(5);
                            if let Err(error) = Self::await_reaper_durability(
                                &room,
                                &required_heads,
                                DURABLE_TIMEOUT,
                            )
                            .await
                            {
                                warn!(
                                    "[runtimed] ShutdownNotebook durable-head wait failed for {}: {}",
                                    notebook_id, error
                                );
                            }
                        }
                        Ok(Err(error)) => warn!(
                            "[runtimed] ShutdownNotebook journal barrier failed for {}: {}",
                            notebook_id, error
                        ),
                        Err(error) => warn!(
                            "[runtimed] ShutdownNotebook journal task failed for {}: {}",
                            notebook_id, error
                        ),
                    }
                    const AUTOSAVE_SHUTDOWN_TIMEOUT: std::time::Duration =
                        std::time::Duration::from_secs(5);
                    let _ = crate::notebook_sync_server::shutdown_autosave_debouncer(
                        &room,
                        &notebook_id,
                        AUTOSAVE_SHUTDOWN_TIMEOUT,
                    )
                    .await;
                    // Latch eviction between our final save (the autosave
                    // shutdown above) and the claim release below: from here
                    // on, any straggler save on this room Arc (a pending
                    // disconnect-teardown, a lingering peer session) refuses
                    // instead of writing after the handoff.
                    room.mark_evicted();
                    room.file_binding.shutdown_notebook_watcher().await;
                    room.file_binding.shutdown_project_file_watcher().await;
                    if let Some(path) = room.file_binding.path().await {
                        crate::notebook_sync_server::cleanup_legacy_autosave_owner_marker_for_path(
                            &path,
                        )
                        .await;
                        let _ = self.file_claims.release(&path, &self.file_claim_owner());
                    }
                    // Take the persist debouncer so its senders drop and the task
                    // exits with one final mirror flush instead of waiting on the
                    // room Arc to unwind.
                    let _ = room.persistence.take_debouncer();

                    info!("[runtimed] Evicted room for notebook: {}", notebook_id);
                    Response::NotebookShutdown { found: true }
                } else {
                    Response::NotebookShutdown { found: false }
                }
            }

            Request::ActiveEnvPaths => {
                let paths: Vec<PathBuf> =
                    self.collect_active_env_paths().await.into_iter().collect();
                Response::ActiveEnvPaths { paths }
            }
        }
    }

    /// Collect env paths from all running kernels to protect from GC eviction.
    async fn collect_active_env_paths(&self) -> std::collections::HashSet<PathBuf> {
        let snapshot = self.notebook_rooms.snapshot().await;
        let mut paths = std::collections::HashSet::new();
        for (_, room) in &snapshot {
            // Check runtime-agent-backed kernel. Normalise to the top-level
            // pool dir so that GC's top-level scan will match pixi envs
            // whose venv_path is nested (e.g. .pixi/envs/default).
            if let Some(ref env_path) = *room.runtime_agent_env_path.read().await {
                paths.insert(pool_env_root(env_path));
            }
            // Explicit apply can prepare the next environment while the old
            // kernel still runs. Both paths remain live until RPC delivery.
            if let Some(ref env_path) = *room
                .preparing_kernel_env_path
                .lock()
                .unwrap_or_else(|e| e.into_inner())
            {
                paths.insert(pool_env_root(env_path));
            }
        }
        paths
    }

    /// Background GC loop for content-addressed environment caches.
    ///
    /// Runs once after a 60-second startup delay, then every 30 minutes.
    /// Evicts stale cached environments from the global UV, Conda, and inline-env
    /// cache directories based on `env_cache_max_age_secs` and `env_cache_max_count`.
    async fn env_gc_loop(&self) {
        // Wait for warming loops to settle before first GC run
        tokio::time::sleep(std::time::Duration::from_secs(60)).await;

        let max_age = std::time::Duration::from_secs(self.config.env_cache_max_age_secs);
        let max_count = self.config.env_cache_max_count;

        // Directories to GC. These are the global content-addressed caches
        // used by kernel-env and env.yml launches. All share the daemon's
        // channel-namespaced base so nightly GCs nightly envs and stable GCs
        // stable envs.
        let cache_dirs = [
            kernel_env::uv::default_cache_dir_uv(),
            kernel_env::conda::default_cache_dir_conda(),
            crate::inline_env::inline_cache_dir(),
            crate::paths::env_yml_conda_cache_dir(),
        ];

        loop {
            // Collect env paths from all running kernels so GC won't evict them
            let in_use = self.collect_active_env_paths().await;

            let mut total_evicted = 0;
            for dir in &cache_dirs {
                match kernel_env::gc::evict_stale_envs(dir, max_age, max_count, &in_use).await {
                    Ok(deleted) => total_evicted += deleted.len(),
                    Err(e) => {
                        warn!("[runtimed] GC failed for {:?}: {}", dir, e);
                    }
                }
            }
            if total_evicted > 0 {
                info!(
                    "[runtimed] GC cycle complete: evicted {} cached environments",
                    total_evicted
                );
            }

            // Clean up orphaned pool env directories (runtimed-uv-*, runtimed-conda-*,
            // runtimed-pixi-*) that are not tracked by the pool and not in use by
            // running kernels. These can leak when a notebook takes a pool env, mutates
            // it, and then the room is evicted without cleanup.
            self.sweep_orphan_pool_envs(&in_use).await;

            // Clean up stale worktree state directories
            let worktrees_dir = dirs::cache_dir()
                .unwrap_or_else(|| PathBuf::from("/tmp"))
                .join(runt_workspace::cache_namespace())
                .join("worktrees");

            if let Ok(total_cleaned) = Self::cleanup_stale_worktrees(&worktrees_dir).await {
                if total_cleaned > 0 {
                    info!(
                        "[runtimed] Cleaned up {} stale worktree directories",
                        total_cleaned
                    );
                }
            }

            // Clean up orphaned notebook-docs (emergency persist files, legacy untitled docs)
            let notebook_docs_dir = self.config.notebook_docs_dir.clone();
            if notebook_docs_dir.exists() {
                let active_hashes: std::collections::HashSet<String> = self
                    .notebook_rooms
                    .snapshot()
                    .await
                    .into_iter()
                    .map(|(id, _)| crate::paths::notebook_doc_filename(&id.to_string()))
                    .collect();

                // 7 days. The resident-room reaper's 24h TTL handles the
                // common case; this sweep is the long-tail safety net for
                // `.automerge` files left behind by daemon crashes, legacy
                // untitled docs, and the post-reap window where an
                // untitled room's persisted bytes survive on disk so a
                // returning user can resurrect cells.
                let docs_max_age = std::time::Duration::from_secs(7 * 24 * 3600);
                let mut docs_cleaned = 0;
                if let Ok(mut entries) = tokio::fs::read_dir(&notebook_docs_dir).await {
                    while let Ok(Some(entry)) = entries.next_entry().await {
                        let name = entry.file_name().to_string_lossy().to_string();
                        if !name.ends_with(".automerge") {
                            continue;
                        }
                        if active_hashes.contains(&name) {
                            continue;
                        }
                        let is_stale = entry
                            .metadata()
                            .await
                            .ok()
                            .and_then(|m| m.modified().ok())
                            .is_some_and(|t| t.elapsed().unwrap_or_default() > docs_max_age);
                        if is_stale && tokio::fs::remove_file(entry.path()).await.is_ok() {
                            docs_cleaned += 1;
                        }
                    }
                }
                if docs_cleaned > 0 {
                    info!(
                        "[runtimed] GC: cleaned up {} orphaned notebook-doc files",
                        docs_cleaned
                    );
                }
            }

            // Clean up orphaned blobs — mark-and-sweep across all active rooms
            // plus the persisted notebook-docs on disk. Blobs are
            // content-addressed, so the same hash may be referenced by multiple
            // rooms or persisted docs. We must scan ALL sources before
            // deleting anything.
            //
            // Batched: collect refs from rooms in batches of 10, yield between
            // batches to avoid starving other daemon tasks. Deletions are also
            // batched with yields between chunks.
            {
                // Collect (id, Arc<room>) pairs through the registry; the
                // registry releases its lock before this call returns
                // so the async state_doc reads below don't convoy.
                let room_arcs: Vec<(String, _)> = self
                    .notebook_rooms
                    .snapshot()
                    .await
                    .into_iter()
                    .map(|(k, v)| (k.to_string(), v))
                    .collect();

                // Zero-rooms sweep-skip: ambiguous only right after a daemon
                // restart before any client has reconnected. `rooms_ever_seen`
                // flips the first time a room is acquired (see
                // `mark_rooms_ever_seen`), so a user who opens and closes a
                // notebook between GC ticks still arms the flag. Once armed,
                // zero rooms means "user closed everything" and the sweep is
                // safe (the persisted-doc walk below still gathers refs for
                // anything they might reopen). Without this distinction, a
                // daemon that stays open while idle would never GC again.
                let blob_mark_started = chrono::Utc::now();
                let blob_max_age = blob_gc_grace();
                let execution_store_refs = Self::collect_execution_store_refs_for_gc(
                    &self.config.execution_store_dir,
                    blob_max_age,
                )
                .await;
                let rooms_empty = room_arcs.is_empty();
                if Self::should_skip_blob_sweep(
                    rooms_empty,
                    self.rooms_ever_seen
                        .load(std::sync::atomic::Ordering::Relaxed),
                ) {
                    info!(
                        "[runtimed] GC: 0 active rooms and no room has loaded since startup; skipping blob sweep this cycle"
                    );
                } else {
                    let mut mark = Self::collect_blob_refs_for_gc(
                        &room_arcs,
                        &self.config.notebook_docs_dir,
                        &self.blob_store,
                    )
                    .await;
                    mark.extend_with_source(
                        "execution-store",
                        "execution-store",
                        execution_store_refs,
                    );
                    debug!("[runtimed] GC: mark sources: {}", mark.summary());
                    Self::sweep_orphaned_blobs_before(
                        &self.blob_store,
                        mark.hashes(),
                        blob_max_age,
                        blob_mark_started,
                    )
                    .await;
                }
            }

            // Run every 30 minutes (was 6 hours — too slow for sustained
            // workloads that create many ephemeral environments).
            tokio::time::sleep(std::time::Duration::from_secs(30 * 60)).await;
        }
    }

    /// Background reaper for peer-less notebook rooms.
    ///
    /// After `handle_peer_disconnect` runs kernel teardown, the room
    /// stays in the registry so a reconnecting peer finds the same
    /// doc, outputs, and file binding. A room becomes a reap
    /// candidate once it has been kernel-less and peer-less for longer
    /// than `RESIDENT_ROOM_TTL_SECS`, or once the count of peer-less
    /// rooms exceeds `MAX_RESIDENT_PEERLESS_ROOMS` (oldest first).
    /// The reaper then removes the room from both maps and shuts down
    /// its file watcher, project-file watcher, autosave debouncer,
    /// and persist debouncer.
    ///
    /// Reconnect safety: `peer_connection::handle_join` zeroes the
    /// teardown timestamp the moment it bumps `active_peers`, and the
    /// reaper re-checks `active_peers == 0 && reservations == 0`
    /// under the registry lock before removing. A peer that
    /// reconnects between the snapshot pass and the remove pass keeps
    /// its room.
    async fn ghost_room_reaper_loop(self: Arc<Self>) {
        let mut tick = tokio::time::interval(REAPER_INTERVAL);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tick.tick().await;
            // File-claim renewal lives in the claim reconciler loop, not
            // here: claims follow peers and unexported state, so most
            // rooms this sweep sees (idle, clean, day-old) hold no claim
            // to renew. Reaped rooms still release any remaining claim
            // inside the sweep.
            self.ghost_room_reaper_sweep_with_cap(
                RESIDENT_ROOM_TTL_SECS,
                MAX_RESIDENT_PEERLESS_ROOMS,
            )
            .await;
        }
    }

    /// Test helper: look up a resident room by UUID. Returns `None`
    /// if the UUID is unknown or the room has already been removed.
    ///
    /// `pub` so integration tests (separate crate) can drive ghost-room
    /// scenarios by stamping `last_kernel_torn_down_at` directly. Not
    /// intended for production callers.
    #[doc(hidden)]
    pub async fn test_get_room(
        &self,
        uuid: uuid::Uuid,
    ) -> Option<Arc<crate::notebook_sync_server::NotebookRoom>> {
        self.notebook_rooms.peek_uuid(uuid).await
    }

    fn test_manifest_facts(
        manifest: &crate::notebook_sync_server::recovery::RecoveryManifest,
    ) -> TestRecoveryManifestFacts {
        TestRecoveryManifestFacts {
            notebook_id: manifest.notebook_id,
            canonical_path: manifest.canonical_path.clone(),
            source_phase: format!("{:?}", manifest.source_phase),
            source_generation: manifest.source_generation,
            durable_head_count: manifest.durable_heads.len(),
            exported_head_count: manifest.exported_heads.len(),
            peer_change_count: usize::try_from(manifest.peer_change_count).unwrap_or(usize::MAX),
            file_save_sequence: manifest.file_save_sequence,
            full_head_coverage: manifest.file_checkpoint_covers_durable_heads(),
            source_fingerprint_hex: manifest.source_fingerprint.to_hex(),
        }
    }

    /// Test helper: inspect the latest recovery journal record without
    /// exposing the recovery primitive as public API.
    #[doc(hidden)]
    pub fn test_recovery_manifest_facts(
        journal_path: &Path,
    ) -> anyhow::Result<TestRecoveryManifestFacts> {
        let journal = crate::notebook_sync_server::recovery::RecoveryJournal::new(journal_path);
        let recovered = match journal.latest_record()? {
            crate::notebook_sync_server::recovery::RecoveryLatestOutcome::Recovered(recovered) => {
                recovered
            }
            crate::notebook_sync_server::recovery::RecoveryLatestOutcome::Unavailable {
                reason,
            } => {
                anyhow::bail!("recovery journal unavailable: {reason:?}");
            }
        };
        Ok(Self::test_manifest_facts(&recovered.record.manifest))
    }

    /// Test helper: rewrite the canonical path by appending a new recovery
    /// record with the original Automerge snapshot unchanged.
    #[doc(hidden)]
    pub fn test_rewrite_recovery_canonical_path(
        journal_path: &Path,
        canonical_path: &Path,
    ) -> anyhow::Result<TestRecoveryManifestFacts> {
        let journal = crate::notebook_sync_server::recovery::RecoveryJournal::new(journal_path);
        let recovered = match journal.latest_record()? {
            crate::notebook_sync_server::recovery::RecoveryLatestOutcome::Recovered(recovered) => {
                recovered
            }
            crate::notebook_sync_server::recovery::RecoveryLatestOutcome::Unavailable {
                reason,
            } => {
                anyhow::bail!("recovery journal unavailable: {reason:?}");
            }
        };
        let mut manifest = recovered.record.manifest.clone();
        manifest.canonical_path = Some(canonical_path.to_path_buf());
        journal.append(&manifest, &recovered.record.automerge_snapshot)?;
        Ok(Self::test_manifest_facts(&manifest))
    }

    /// Test helper: append a copy of the latest journal record whose file
    /// checkpoint no longer covers every durable head.
    #[doc(hidden)]
    pub fn test_drop_recovery_exported_head(
        journal_path: &Path,
    ) -> anyhow::Result<TestRecoveryManifestFacts> {
        let journal = crate::notebook_sync_server::recovery::RecoveryJournal::new(journal_path);
        let recovered = match journal.latest_record()? {
            crate::notebook_sync_server::recovery::RecoveryLatestOutcome::Recovered(recovered) => {
                recovered
            }
            crate::notebook_sync_server::recovery::RecoveryLatestOutcome::Unavailable {
                reason,
            } => {
                anyhow::bail!("recovery journal unavailable: {reason:?}");
            }
        };
        let mut manifest = recovered.record.manifest.clone();
        anyhow::ensure!(
            !manifest.exported_heads.is_empty(),
            "fixture must have at least one exported head to corrupt"
        );
        manifest.exported_heads.pop();
        journal.append(&manifest, &recovered.record.automerge_snapshot)?;
        Ok(Self::test_manifest_facts(&manifest))
    }

    /// Test helper: approve the dependencies declared in a notebook file
    /// using this daemon's isolated trusted-package store.
    #[doc(hidden)]
    pub fn test_trust_notebook_file_dependencies(
        &self,
        notebook_path: &Path,
    ) -> anyhow::Result<()> {
        let trust = crate::notebook_sync_server::verify_trust_from_file(
            notebook_path,
            &self.trusted_packages,
        );
        self.trusted_packages
            .add_from_info(&trust.info, "integration-test")
    }

    /// Test helper: inspect recovery and launch state for a resident room.
    #[doc(hidden)]
    pub async fn test_room_recovery_facts(
        &self,
        uuid: uuid::Uuid,
    ) -> Option<TestRoomRecoveryFacts> {
        let room = self.notebook_rooms.peek_uuid(uuid).await?;
        let availability = room.lifecycle.availability();
        let durability = room.durability.status();
        Some(TestRoomRecoveryFacts {
            initial_load_state: format!("{:?}", room.initial_load.state()),
            availability: match availability {
                crate::notebook_sync_server::RoomAvailability::Attached(_) => {
                    "Attached".to_string()
                }
                crate::notebook_sync_server::RoomAvailability::ProjectionReady(_) => {
                    "ProjectionReady".to_string()
                }
                crate::notebook_sync_server::RoomAvailability::Interactive(_) => {
                    "Interactive".to_string()
                }
                crate::notebook_sync_server::RoomAvailability::Degraded(_) => {
                    "Degraded".to_string()
                }
            },
            source_phase: format!("{:?}", durability.source_phase),
            source_generation: durability.source_generation,
            durable_head_count: durability.durable_heads.len(),
            exported_head_count: durability.exported_heads.len(),
            is_degraded: durability.is_degraded(),
            degraded_reason: durability.degraded_reason(),
            auto_launch_admissions: room.test_auto_launch_admissions(),
        })
    }

    /// Test helper: count resident rooms. `pub` for the same reason as
    /// `test_get_room`; tests assert on this after kernel teardown to
    /// distinguish "room still resident, just no kernel" from "room was
    /// removed entirely."
    #[doc(hidden)]
    pub async fn test_room_count(&self) -> usize {
        self.notebook_rooms.len().await
    }

    /// Test helper: put a resident room into the state a file-watcher
    /// `SourceConflict` leaves behind, durability degraded as
    /// `SourceState` (the journal itself is healthy) and lifecycle
    /// degraded with the `source_conflict` code. `pub` so integration
    /// tests (separate crate) can drive reaper sweeps against a
    /// conflicted room; the marking internals are `pub(crate)`.
    #[doc(hidden)]
    pub async fn test_mark_room_source_conflict(&self, uuid: uuid::Uuid, reason: &str) -> bool {
        let Some(room) = self.notebook_rooms.peek_uuid(uuid).await else {
            return false;
        };
        let document_heads = room.durability.status().durable_heads;
        room.durability.mark_degraded(
            crate::notebook_sync_server::durability::DegradationKind::SourceState,
            reason.to_string(),
        );
        room.lifecycle
            .mark_source_conflict(reason.to_string(), document_heads);
        true
    }

    /// One sweep at production cap. Convenience wrapper around
    /// `ghost_room_reaper_sweep_with_cap` for tests that only want to
    /// drive the TTL layer.
    pub async fn ghost_room_reaper_sweep(self: &Arc<Self>, ttl_secs: u64) {
        self.ghost_room_reaper_sweep_with_cap(ttl_secs, MAX_RESIDENT_PEERLESS_ROOMS)
            .await
    }

    /// One sweep of the resident-room reaper. Extracted so tests can
    /// drive the reaper synchronously without waiting on
    /// `REAPER_INTERVAL`, and so they can pick a tiny `cap` to
    /// exercise the LRU overflow path. Public so integration tests
    /// (separate crate) can drive a sweep.
    ///
    /// Selection has two layers:
    ///   1. **TTL**: every peer-less room older than `ttl_secs`.
    ///   2. **Count cap**: if peer-less rooms outnumber `cap`, the
    ///      oldest overflow rooms are reaped regardless of TTL.
    pub async fn ghost_room_reaper_sweep_with_cap(self: &Arc<Self>, ttl_secs: u64, cap: usize) {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);

        // Snapshot peer-less rooms (timestamp > 0 means kernel
        // teardown ran; reconnect zeroes it back to None). Live rooms
        // (kernel still running or peers > 0) never make this list.
        // has_kernel is cheap to skip here because we re-check it
        // outside the rooms lock per candidate below.
        let peerless: Vec<(
            uuid::Uuid,
            Arc<crate::notebook_sync_server::NotebookRoom>,
            u64,
            u64,
        )> = self
            .notebook_rooms
            .snapshot()
            .await
            .into_iter()
            .filter_map(|(uuid, room)| {
                let ts = room.connections.last_kernel_torn_down_at()?;
                if room
                    .connections
                    .active_peers
                    .load(std::sync::atomic::Ordering::Relaxed)
                    > 0
                    || room.is_loading()
                    || Self::room_requires_durability_repair(&room)
                {
                    return None;
                }
                let gen_at_sample = room.connections.connection_generation();
                Some((uuid, room, ts, gen_at_sample))
            })
            .collect();

        // TTL layer: aged-out rooms.
        let aged_out: std::collections::HashSet<uuid::Uuid> = peerless
            .iter()
            .filter(|(_, _, ts, _)| now.saturating_sub(*ts) >= ttl_secs)
            .map(|(uuid, _, _, _)| *uuid)
            .collect();

        // Count-cap layer: oldest-first overflow rooms.
        let overflow: std::collections::HashSet<uuid::Uuid> = if peerless.len() > cap {
            let mut by_age: Vec<&uuid::Uuid> =
                peerless.iter().map(|(uuid, _, _, _)| uuid).collect();
            by_age.sort_by_key(|uuid| {
                peerless
                    .iter()
                    .find(|(u, _, _, _)| u == *uuid)
                    .map(|(_, _, ts, _)| *ts)
                    .unwrap_or(u64::MAX)
            });
            let cull = peerless.len() - cap;
            by_age.into_iter().take(cull).copied().collect()
        } else {
            std::collections::HashSet::new()
        };

        let candidates: Vec<(
            uuid::Uuid,
            Arc<crate::notebook_sync_server::NotebookRoom>,
            u64,
        )> = peerless
            .into_iter()
            .filter(|(uuid, _, _, _)| aged_out.contains(uuid) || overflow.contains(uuid))
            .map(|(uuid, room, _, gen_at_sample)| (uuid, room, gen_at_sample))
            .collect();

        for (uuid, room, gen_at_sample) in candidates {
            // Re-verify outside the lock. `has_kernel` touches the
            // runtime-agent mutex; do it before any further work.
            if room.has_kernel().await {
                continue;
            }

            let path = room.file_binding.path().await;
            let notebook_id_label = path
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| uuid.to_string());

            // Step 1: establish a causal journal barrier for the exact live
            // NotebookDoc heads before any eviction cleanup. This also
            // captures daemon-authored changes that were not peer/source
            // transactions. A journal failure degrades the room and leaves it
            // resident for explicit repair.
            let (snapshot, required_head_hashes, required_heads) = {
                let mut doc = room.doc.write().await;
                let heads = doc.get_heads();
                let encoded = heads.iter().map(ToString::to_string).collect::<Vec<_>>();
                let raw = heads.iter().map(|head| head.0).collect::<Vec<_>>();
                (doc.save(), raw, encoded)
            };
            let durability = Arc::clone(&room.durability);
            let durable_commit = tokio::task::spawn_blocking(move || {
                durability.commit_snapshot(
                    &snapshot,
                    required_head_hashes,
                    crate::notebook_sync_server::durability::DurableMutation::Daemon,
                )
            })
            .await;
            let durable_commit = match durable_commit {
                Ok(result) => result,
                Err(error) => Err(
                    crate::notebook_sync_server::durability::RoomDurabilityError::InvalidSnapshot(
                        format!("journal task failed: {error}"),
                    ),
                ),
            };
            if let Err(error) = durable_commit {
                let reason = format!("reaper journal barrier failed: {error}");
                Self::mark_room_durability_degraded(&room, reason.clone(), required_heads);
                warn!(
                    "[runtimed] Resident-room reaper: {} - keeping {} resident",
                    reason, notebook_id_label
                );
                continue;
            }
            const DURABLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
            if let Err(error) =
                Self::await_reaper_durability(&room, &required_heads, DURABLE_TIMEOUT).await
            {
                warn!(
                    "[runtimed] Resident-room reaper: durable-head wait failed for {}: {} - keeping resident",
                    notebook_id_label, error
                );
                continue;
            }

            // Step 2: force-flush the legacy persist debouncer so the
            // `.automerge` mirror is current before we touch
            // anything. Skipped for ephemeral rooms (no debouncer).
            // The flush is non-destructive (the debouncer keeps
            // running), so an abort after this point leaves the room
            // fully functional. Flush failure leaves the room resident
            // and the next sweep retries.
            const FLUSH_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
            if let Some(ack_rx) = room.persistence.request_flush() {
                use crate::async_outcome::{recv_oneshot_with_timeout, TimedOneShot};
                match recv_oneshot_with_timeout(ack_rx, FLUSH_TIMEOUT).await {
                    TimedOneShot::Received(true) | TimedOneShot::SenderDropped => {}
                    TimedOneShot::Received(false) | TimedOneShot::TimedOut => {
                        warn!(
                            "[runtimed] Resident-room reaper: persist flush failed for {} - keeping resident, retrying next sweep",
                            notebook_id_label
                        );
                        continue;
                    }
                }
            }

            // Step 3: atomic commit before any destructive cleanup.
            // Re-check active_peers, reservations, generation, and
            // still-torn-down under the registry lock. A reconnect
            // that races in zeroes the timestamp and bumps the
            // generation; the predicate fails and the room stays
            // resident with its autosave + watchers + debouncer
            // still wired up. No destructive teardown happens on an
            // aborted reap.
            let removed = self
                .notebook_rooms
                .remove_if(uuid, |r| {
                    let no_peers = r
                        .connections
                        .active_peers
                        .load(std::sync::atomic::Ordering::Relaxed)
                        == 0;
                    let no_reservations = r.connections.reservations() == 0;
                    let same_gen = r.connections.connection_generation() == gen_at_sample;
                    let still_stamped = r.connections.last_kernel_torn_down_at().is_some();
                    let source_settled = !r.is_loading();
                    let durability_healthy = !Self::room_requires_durability_repair(r);
                    no_peers
                        && no_reservations
                        && same_gen
                        && still_stamped
                        && source_settled
                        && durability_healthy
                })
                .await;

            let Some(room) = removed else {
                debug!(
                    "[runtimed] Resident-room reaper: {} no longer idle at commit; keeping resident",
                    notebook_id_label
                );
                continue;
            };

            // Commit point. The room is gone from the registry; from
            // here on the cleanup is internal and can take its time
            // without racing the connect side.

            // Step 4: shut down the autosave debouncer. The autosave
            // task owns an `Arc<NotebookRoom>`; the ack guarantees a
            // final save before exit. A timeout here leaks the Arc
            // until the kernel/process dies, but the room is already
            // out of the registry.
            const AUTOSAVE_SHUTDOWN_TIMEOUT: std::time::Duration =
                std::time::Duration::from_secs(5);
            let _ = crate::notebook_sync_server::shutdown_autosave_debouncer(
                &room,
                &notebook_id_label,
                AUTOSAVE_SHUTDOWN_TIMEOUT,
            )
            .await;

            // Latch eviction between the final save above and claim release
            // below, so a straggler save on this room Arc cannot write after
            // the path is handed off.
            room.mark_evicted();

            // Step 5: fire-and-forget watcher shutdowns. Each task
            // owns an `Arc<NotebookRoom>` and releases it on receipt
            // of the oneshot signal.
            room.file_binding.shutdown_notebook_watcher().await;
            room.file_binding.shutdown_project_file_watcher().await;
            if let Some(path) = path.as_ref() {
                crate::notebook_sync_server::cleanup_legacy_autosave_owner_marker_for_path(path)
                    .await;
                let _ = self.file_claims.release(path, &self.file_claim_owner());
            }

            // Step 6: take the persist debouncer out so its senders
            // drop and the task exits via its shutdown arm with one
            // final flush. Without `.take()` the senders only drop
            // when the room Arc itself drops, which the autosave /
            // watcher tasks delay if they haven't released yet.
            let _ = room.persistence.take_debouncer();

            info!(
                "[runtimed] Resident-room reaper removed room {} (path={:?})",
                uuid, path
            );
            drop(room);
        }
    }
}

/// Extract blob hashes from an output manifest JSON value.
///
/// Walks `data` (display_data/execute_result MIME entries), `text` (stream),
/// and `traceback` (error) fields looking for `{"blob": "<hash>"}` refs.
fn collect_blob_hashes(
    manifest: &serde_json::Value,
    hashes: &mut std::collections::HashSet<String>,
) {
    // display_data / execute_result: data.{mime_type}.blob
    if let Some(data) = manifest.get("data").and_then(|d| d.as_object()) {
        for (mime_type, mime_data) in data {
            if mime_type == notebook_doc::mime::ARROW_STREAM_MANIFEST_MIME {
                collect_arrow_manifest_hashes(mime_data, hashes);
            }
            if let Some(hash) = mime_data.get("blob").and_then(|b| b.as_str()) {
                hashes.insert(hash.to_string());
            }
        }
    }
    // stream: text.blob
    if let Some(hash) = manifest
        .get("text")
        .and_then(|t| t.as_object())
        .and_then(|t| t.get("blob"))
        .and_then(|b| b.as_str())
    {
        hashes.insert(hash.to_string());
    }
    // error: traceback.blob
    if let Some(hash) = manifest
        .get("traceback")
        .and_then(|t| t.as_object())
        .and_then(|t| t.get("blob"))
        .and_then(|b| b.as_str())
    {
        hashes.insert(hash.to_string());
    }
}

async fn collect_arrow_manifest_blob_hashes(
    manifest_hash: &str,
    hashes: &mut std::collections::HashSet<String>,
    blob_store: &BlobStore,
) {
    let bytes = match blob_store.get(manifest_hash).await {
        Ok(Some(bytes)) => bytes,
        Ok(None) => return,
        Err(e) => {
            warn!(
                "[runtimed] GC: failed to read Arrow stream manifest blob {}: {}",
                manifest_hash, e
            );
            return;
        }
    };
    let content = match String::from_utf8(bytes) {
        Ok(content) => content,
        Err(e) => {
            warn!(
                "[runtimed] GC: Arrow stream manifest blob {} is not UTF-8 JSON: {}",
                manifest_hash, e
            );
            return;
        }
    };
    let parsed = match serde_json::from_str::<serde_json::Value>(&content) {
        Ok(parsed) => parsed,
        Err(e) => {
            warn!(
                "[runtimed] GC: failed to parse Arrow stream manifest blob {}: {}",
                manifest_hash, e
            );
            return;
        }
    };
    collect_arrow_manifest_hashes(&parsed, hashes);
}

fn arrow_manifest_blob_hash(manifest: &serde_json::Value) -> Option<String> {
    manifest
        .get("data")
        .and_then(|d| d.as_object())
        .and_then(|data| data.get(notebook_doc::mime::ARROW_STREAM_MANIFEST_MIME))
        .and_then(|manifest_ref| manifest_ref.get("blob"))
        .and_then(|blob| blob.as_str())
        .map(str::to_string)
}

fn collect_arrow_manifest_hashes(
    manifest: &serde_json::Value,
    hashes: &mut std::collections::HashSet<String>,
) {
    if let Some(inline) = manifest.get("inline").and_then(|v| v.as_str()) {
        match serde_json::from_str::<serde_json::Value>(inline) {
            Ok(parsed) => {
                collect_arrow_manifest_hashes(&parsed, hashes);
            }
            Err(e) => {
                warn!(
                    "[runtimed] GC: failed to parse inline Arrow stream manifest: {}",
                    e
                );
            }
        }
        return;
    }

    if let Some(chunks) = manifest.get("chunks").and_then(|v| v.as_array()) {
        for chunk in chunks {
            collect_hash_field(chunk, hashes);
        }
    }

    if let Some(coalesced) = manifest.get("coalesced") {
        collect_hash_field(coalesced, hashes);
        if let Some(segments) = coalesced.get("segments").and_then(|v| v.as_array()) {
            for segment in segments {
                collect_hash_field(segment, hashes);
            }
        }
    }
}

fn collect_hash_field(value: &serde_json::Value, hashes: &mut std::collections::HashSet<String>) {
    if let Some(hash) = value.get("hash").and_then(|h| h.as_str()) {
        hashes.insert(hash.to_string());
    } else if let Some(hash) = value.get("blob").and_then(|b| b.as_str()) {
        hashes.insert(hash.to_string());
    }
}

/// Recursively walk a JSON value collecting blob hashes.
///
/// Handles comm state where `blob_store_large_state_values` and `store_widget_buffers`
/// produce `{"blob": "<hash>", "size": N, ...}` refs at arbitrary nesting depths.
fn collect_blob_hashes_recursive(
    value: &serde_json::Value,
    hashes: &mut std::collections::HashSet<String>,
) {
    match value {
        serde_json::Value::Object(obj) => {
            // Check if this object IS a blob ref (has "blob" + "size" keys)
            if let Some(hash) = obj.get("blob").and_then(|b| b.as_str()) {
                if obj.contains_key("size") {
                    hashes.insert(hash.to_string());
                    return;
                }
            }
            // Otherwise recurse into values
            for v in obj.values() {
                collect_blob_hashes_recursive(v, hashes);
            }
        }
        serde_json::Value::Array(arr) => {
            for v in arr {
                collect_blob_hashes_recursive(v, hashes);
            }
        }
        _ => {}
    }
}

/// Mark set for blob GC with per-ref provenance (BS-7).
///
/// The sweep deletes every blob the mark phase did not reach, so a mark-miss
/// is silent data loss with nothing to audit after the fact. This set records
/// which source category contributed each hash and how many unique hashes
/// each category marked. The GC loop logs the per-category counts after every
/// mark walk — a category that should have refs reporting zero is the
/// inventory bug made visible — and `first_marker` answers "what protected
/// this hash" for a specific blob.
///
/// Counts are of first marks: a hash reachable from two sources is attributed
/// to whichever marked it first, so later categories report only their unique
/// contributions.
#[derive(Default)]
pub(crate) struct GcMarkSet {
    hashes: std::collections::HashSet<String>,
    first_marker: std::collections::HashMap<String, String>,
    marks_by_category: std::collections::BTreeMap<&'static str, usize>,
}

impl GcMarkSet {
    /// Fold `hashes` into the set. `category` is a stable label for counting
    /// ("execution-outputs", "persisted-doc", ...); `detail` identifies the
    /// concrete container for per-hash provenance ("room:abc", a file name).
    pub(crate) fn extend_with_source(
        &mut self,
        category: &'static str,
        detail: &str,
        hashes: impl IntoIterator<Item = String>,
    ) {
        for hash in hashes {
            if self.hashes.insert(hash.clone()) {
                *self.marks_by_category.entry(category).or_default() += 1;
                self.first_marker
                    .insert(hash, format!("{category} {detail}"));
            }
        }
    }

    pub(crate) fn hashes(&self) -> &std::collections::HashSet<String> {
        &self.hashes
    }

    /// Per-hash audit accessor. No production caller yet: the GC loop logs
    /// the category summary, and a swept blob is by definition unmarked. This
    /// exists for tests and for a future diagnostics surface that wants to
    /// answer "what protected this hash" for a live blob.
    #[cfg_attr(not(test), expect(dead_code))]
    pub(crate) fn first_marker(&self, hash: &str) -> Option<&str> {
        self.first_marker.get(hash).map(String::as_str)
    }

    /// One-line per-category mark counts for the GC debug log.
    pub(crate) fn summary(&self) -> String {
        if self.marks_by_category.is_empty() {
            return "no refs marked".to_string();
        }
        self.marks_by_category
            .iter()
            .map(|(category, count)| format!("{category}={count}"))
            .collect::<Vec<_>>()
            .join(" ")
    }
}

/// Default grace period before an unreferenced blob is swept (30 days).
///
/// Rationale: after `.ipynb` save switches to external blob refs, a
/// saved-and-closed notebook relies on the blob store surviving until it
/// is re-opened. A week-long vacation shouldn't eat someone's rich outputs.
/// Disk is cheap; data loss isn't.
pub(crate) const BLOB_GC_GRACE_SECS: u64 = 30 * 24 * 3600;

/// Default overall timeout for a `runtimed warm-env` subprocess.
///
/// Covers the full solve + download + install + validate pipeline. On a slow
/// machine or network, conda-forge downloads (win-64 pulls pywin32,
/// vc14_runtime, etc.) can dominate this budget, so the value is intentionally
/// generous and can be raised further via [`WARM_ENV_TIMEOUT_ENV`].
pub(crate) const WARM_ENV_TIMEOUT_SECS: u64 = 900;

/// Error string from `spawn_warm_env` when its cancel signal won.
const WARM_ENV_CANCELLED: &str = "warm-env subprocess cancelled";
/// `PackageInstallError::error_kind` for a cancelled warm-env build.
const WARM_ENV_CANCELLED_KIND: &str = "cancelled";

/// Map a warm-env subprocess progress phase onto a typed launch phase.
/// Phases with no typed counterpart (bootstrap, vendor, validating,
/// warming, channels, specs, creating) return `None`.
fn warm_env_progress_phase(
    env_type: EnvType,
    phase: &str,
    detail: &str,
    packages: &[String],
) -> Option<kernel_env::EnvProgressPhase> {
    use kernel_env::EnvProgressPhase;
    match (env_type, phase) {
        (EnvType::Uv, "venv") => Some(EnvProgressPhase::CreatingVenv),
        (EnvType::Uv, "installing") => Some(EnvProgressPhase::InstallingPackages {
            packages: packages.to_vec(),
        }),
        (EnvType::Conda | EnvType::Pixi, "resolving") => Some(EnvProgressPhase::Solving {
            spec_count: packages.len(),
        }),
        // Conda reports the solved package count as "<n> packages".
        (EnvType::Conda, "installing") => Some(EnvProgressPhase::Installing {
            total: detail
                .split_whitespace()
                .next()
                .and_then(|count| count.parse().ok())
                .unwrap_or(packages.len()),
        }),
        _ => None,
    }
}

/// Environment variable that overrides [`WARM_ENV_TIMEOUT_SECS`].
///
/// Field escape hatch for environments where the download-dominated conda
/// install runs long (issue #4017 — slow/proxied home networks on Windows).
pub(crate) const WARM_ENV_TIMEOUT_ENV: &str = "RUNTIMED_WARM_ENV_TIMEOUT_SECS";

/// Effective warm-env subprocess timeout.
///
/// Reads [`WARM_ENV_TIMEOUT_ENV`] on each call. Invalid or zero values fall
/// back to the compiled default with a warning.
pub(crate) fn warm_env_timeout() -> std::time::Duration {
    match std::env::var(WARM_ENV_TIMEOUT_ENV) {
        Ok(val) => match val.parse::<u64>() {
            Ok(secs) if secs > 0 => std::time::Duration::from_secs(secs),
            _ => {
                warn!(
                    "[runtimed] warm-env: ignoring invalid {}={:?}, using default {}s",
                    WARM_ENV_TIMEOUT_ENV, val, WARM_ENV_TIMEOUT_SECS
                );
                std::time::Duration::from_secs(WARM_ENV_TIMEOUT_SECS)
            }
        },
        Err(_) => std::time::Duration::from_secs(WARM_ENV_TIMEOUT_SECS),
    }
}

/// Take the accumulated warm-env stderr tail, trimmed, if any non-empty text
/// was captured. Consumes the buffer so the message is only attached once.
fn drain_stderr_tail(tail: &std::sync::Arc<std::sync::Mutex<String>>) -> Option<String> {
    let captured = std::mem::take(&mut *tail.lock().ok()?);
    let trimmed = captured.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

/// Environment variable that overrides [`BLOB_GC_GRACE_SECS`].
///
/// Primarily for development and tests that want a short grace period to
/// exercise the sweep path without waiting 30 days.
pub(crate) const BLOB_GC_GRACE_ENV: &str = "RUNTIMED_BLOB_GC_GRACE_SECS";

/// Effective blob GC grace period.
///
/// Reads [`BLOB_GC_GRACE_ENV`] on each call so tests can flip it per scenario.
/// Invalid values fall back to the compiled default with a warning.
pub(crate) fn blob_gc_grace() -> std::time::Duration {
    match std::env::var(BLOB_GC_GRACE_ENV) {
        Ok(val) => match val.parse::<u64>() {
            Ok(secs) => std::time::Duration::from_secs(secs),
            Err(_) => {
                warn!(
                    "[runtimed] GC: ignoring invalid {}={:?}, using default",
                    BLOB_GC_GRACE_ENV, val
                );
                std::time::Duration::from_secs(BLOB_GC_GRACE_SECS)
            }
        },
        Err(_) => std::time::Duration::from_secs(BLOB_GC_GRACE_SECS),
    }
}

/// Walk a persisted notebook-doc `.automerge` file and collect blob refs.
///
/// Loads the saved document and pulls blob refs from `cell.resolved_assets`
/// (markdown image refs) and `cell.attachments` (nbformat attachment payloads).
/// Returns `false` if the file cannot be read or decoded — the caller logs and
/// moves on.
///
/// Note: `RuntimeStateDoc` is not persisted to disk separately. Current
/// schema-v3+ notebook docs store outputs in RuntimeStateDoc while the
/// room is loaded; once evicted, those outputs are discarded. Persisted
/// notebook docs therefore carry no on-disk output refs to mark.
pub(crate) async fn collect_hashes_from_persisted_doc(
    path: &Path,
    hashes: &mut std::collections::HashSet<String>,
) -> bool {
    let bytes = match tokio::fs::read(path).await {
        Ok(b) => b,
        Err(e) => {
            warn!(
                "[runtimed] GC: failed to read persisted notebook doc {:?}: {}",
                path, e
            );
            return false;
        }
    };
    let doc = match notebook_doc::NotebookDoc::load(&bytes) {
        Ok(d) => d,
        Err(e) => {
            warn!(
                "[runtimed] GC: failed to decode persisted notebook doc {:?}: {}",
                path, e
            );
            return false;
        }
    };
    for cell in doc.get_cells() {
        for hash in cell.resolved_assets.values() {
            hashes.insert(hash.clone());
        }
        for bundle in cell.attachments.values() {
            for attachment_ref in bundle.values() {
                hashes.insert(attachment_ref.blob_hash.clone());
            }
        }
    }
    true
}

impl Daemon {
    /// Decide whether the current GC cycle should skip the blob sweep.
    ///
    /// Skip only when the rooms map is empty **and** no room has ever been
    /// loaded in this daemon process. That's the post-restart window where
    /// zero refs mean "we don't know yet" rather than "nothing is needed."
    /// Once any room has been observed, zero rooms thereafter means the user
    /// legitimately closed everything and the sweep must run to eventually
    /// reclaim the blobs whose notebooks are never reopened.
    pub(crate) fn should_skip_blob_sweep(rooms_empty: bool, rooms_ever_seen: bool) -> bool {
        rooms_empty && !rooms_ever_seen
    }

    /// Mark that at least one room has been acquired in this daemon
    /// process. Call from every code path that inserts into or fetches
    /// from `notebook_rooms` (typically right after `get_or_create_room`).
    ///
    /// This arms the zero-room GC skip guard. Flipping on acquisition
    /// (instead of on GC sampling) ensures short-lived sessions that
    /// open and close between 30-minute GC ticks still count.
    fn mark_rooms_ever_seen(&self) {
        self.rooms_ever_seen
            .store(true, std::sync::atomic::Ordering::Relaxed);
    }

    /// Collect every blob hash referenced by active rooms **and** persisted
    /// notebook-doc files the daemon owns.
    ///
    /// Scans RuntimeStateDoc executions, comms, and Bokeh sessions plus
    /// notebook doc resolved assets for each active room, then walks
    /// `notebook_docs_dir/*.automerge` for closed notebooks to protect their
    /// refs through the close/reopen window. Persisted docs already
    /// represented by an active room are skipped — their refs are covered
    /// by the in-memory pass.
    pub(crate) async fn collect_blob_refs_for_gc(
        rooms: &[(String, Arc<crate::notebook_sync_server::NotebookRoom>)],
        notebook_docs_dir: &Path,
        blob_store: &BlobStore,
    ) -> GcMarkSet {
        /// Rooms are scanned in batches so the sweep yields back to other
        /// daemon tasks; keeping the constant local keeps it near the loop.
        const ROOM_BATCH_SIZE: usize = 10;
        /// Reading `.automerge` files is I/O-bound; yield between batches.
        const DOC_BATCH_SIZE: usize = 10;

        let mut mark = GcMarkSet::default();

        // 1. In-memory: active rooms (RuntimeStateDoc + notebook doc).
        // Each ref shape lands in the mark set under its own category so the
        // GC log shows which walks contributed (BS-7).
        for batch in rooms.chunks(ROOM_BATCH_SIZE) {
            for (id, room) in batch {
                let detail = format!("room:{id}");
                let mut execution_output_hashes = std::collections::HashSet::new();
                let mut comm_output_hashes = std::collections::HashSet::new();
                let mut comm_state_hashes = std::collections::HashSet::new();
                let mut arrow_manifest_blob_hashes = Vec::new();
                let _ = room.state.read(|sd| {
                    let state = sd.read_state();
                    for exec in state.executions.values() {
                        for output in &exec.outputs {
                            collect_blob_hashes(output, &mut execution_output_hashes);
                            if let Some(hash) = arrow_manifest_blob_hash(output) {
                                arrow_manifest_blob_hashes.push(hash);
                            }
                        }
                    }
                    for comm in state.comms.values() {
                        for output in &comm.outputs {
                            collect_blob_hashes(output, &mut comm_output_hashes);
                            if let Some(hash) = arrow_manifest_blob_hash(output) {
                                arrow_manifest_blob_hashes.push(hash);
                            }
                        }
                        collect_blob_hashes_recursive(&comm.state, &mut comm_state_hashes);
                    }
                });
                mark.extend_with_source("execution-outputs", &detail, execution_output_hashes);
                mark.extend_with_source("comm-outputs", &detail, comm_output_hashes);
                mark.extend_with_source("comm-state", &detail, comm_state_hashes);

                let mut arrow_child_hashes = std::collections::HashSet::new();
                for hash in arrow_manifest_blob_hashes {
                    collect_arrow_manifest_blob_hashes(&hash, &mut arrow_child_hashes, blob_store)
                        .await;
                }
                mark.extend_with_source("arrow-manifest-children", &detail, arrow_child_hashes);

                mark.extend_with_source("keyed-docs", &detail, room.keyed_docs.blob_roots());

                {
                    let mut resolved_asset_hashes = std::collections::HashSet::new();
                    let mut attachment_hashes = std::collections::HashSet::new();
                    let doc = room.doc.read().await;
                    for cell in doc.get_cells() {
                        for hash in cell.resolved_assets.values() {
                            resolved_asset_hashes.insert(hash.clone());
                        }
                        for bundle in cell.attachments.values() {
                            for attachment_ref in bundle.values() {
                                attachment_hashes.insert(attachment_ref.blob_hash.clone());
                            }
                        }
                    }
                    mark.extend_with_source("resolved-assets", &detail, resolved_asset_hashes);
                    mark.extend_with_source("attachments", &detail, attachment_hashes);
                }
            }
            tokio::task::yield_now().await;
        }

        // 2. On-disk: persisted notebook-doc files for closed notebooks.
        // Skip files that correspond to an active room (their refs were
        // already collected above).
        if notebook_docs_dir.exists() {
            let active_filenames: std::collections::HashSet<String> = rooms
                .iter()
                .map(|(id, _)| crate::paths::notebook_doc_filename(id))
                .collect();

            let mut persisted_paths: Vec<PathBuf> = Vec::new();
            match tokio::fs::read_dir(notebook_docs_dir).await {
                Ok(mut entries) => {
                    while let Ok(Some(entry)) = entries.next_entry().await {
                        let name = entry.file_name().to_string_lossy().to_string();
                        if !name.ends_with(".automerge") {
                            continue;
                        }
                        if active_filenames.contains(&name) {
                            continue;
                        }
                        persisted_paths.push(entry.path());
                    }
                }
                Err(e) => {
                    warn!(
                        "[runtimed] GC: failed to read notebook-docs dir {:?}: {}",
                        notebook_docs_dir, e
                    );
                }
            }

            if !persisted_paths.is_empty() {
                debug!(
                    "[runtimed] GC: walking {} persisted notebook-doc files for blob refs",
                    persisted_paths.len()
                );
                for batch in persisted_paths.chunks(DOC_BATCH_SIZE) {
                    for path in batch {
                        let mut doc_hashes = std::collections::HashSet::new();
                        if collect_hashes_from_persisted_doc(path, &mut doc_hashes).await {
                            let detail = path
                                .file_name()
                                .map(|n| n.to_string_lossy().to_string())
                                .unwrap_or_else(|| path.display().to_string());
                            mark.extend_with_source("persisted-doc", &detail, doc_hashes);
                        }
                    }
                    tokio::task::yield_now().await;
                }
            }
        }

        mark
    }

    /// Prune expired durable execution records, then return blob hashes
    /// referenced by the remaining records.
    pub(crate) async fn collect_execution_store_refs_for_gc(
        execution_store_dir: &Path,
        retention: std::time::Duration,
    ) -> std::collections::HashSet<String> {
        let store = runtimed_client::execution_store::ExecutionStore::new(execution_store_dir);
        let retention_secs = retention.as_secs().min(i64::MAX as u64) as i64;
        let cutoff = chrono::Utc::now() - chrono::Duration::seconds(retention_secs);
        let pruned = store.prune_older_than(cutoff).await;
        if pruned > 0 {
            info!(
                "[runtimed] GC: pruned {} expired durable execution records",
                pruned
            );
        }
        store.referenced_blob_hashes().await
    }

    /// Sweep the blob store, deleting blobs that are not in
    /// `referenced_hashes` and are older than `blob_max_age`.
    #[cfg(test)]
    pub(crate) async fn sweep_orphaned_blobs(
        blob_store: &BlobStore,
        referenced_hashes: &std::collections::HashSet<String>,
        blob_max_age: std::time::Duration,
    ) {
        Self::sweep_orphaned_blobs_before(
            blob_store,
            referenced_hashes,
            blob_max_age,
            chrono::Utc::now(),
        )
        .await;
    }

    async fn sweep_orphaned_blobs_before(
        blob_store: &BlobStore,
        referenced_hashes: &std::collections::HashSet<String>,
        blob_max_age: std::time::Duration,
        mark_started: chrono::DateTime<chrono::Utc>,
    ) {
        // Fix the boundary before marking. Even zero-grace GC must preserve
        // uploads whose references could not yet appear in that mark snapshot.
        let Some(cutoff) = chrono::Duration::from_std(blob_max_age)
            .ok()
            .and_then(|grace| mark_started.checked_sub_signed(grace))
        else {
            return;
        };
        const DELETE_BATCH_SIZE: usize = 50;
        match blob_store.list().await {
            Ok(all_blobs) => {
                let mut blobs_deleted = 0usize;
                let total_blobs = all_blobs.len();
                for chunk in all_blobs.chunks(DELETE_BATCH_SIZE) {
                    for hash in chunk {
                        if referenced_hashes.contains(hash) {
                            continue;
                        }
                        if blob_store
                            .delete_if_older_than(hash, cutoff)
                            .await
                            .unwrap_or(false)
                        {
                            // Per-deletion audit line: when a sweep turns out
                            // to have eaten a live blob, this is the record of
                            // what was deleted and that no mark source
                            // protected it.
                            debug!("[runtimed] GC: swept unreferenced blob {hash}");
                            blobs_deleted += 1;
                        }
                    }
                    tokio::task::yield_now().await;
                }
                if blobs_deleted > 0 {
                    info!(
                        "[runtimed] GC: cleaned up {} orphaned blobs ({} total, {} referenced)",
                        blobs_deleted,
                        total_blobs,
                        referenced_hashes.len()
                    );
                }
            }
            Err(e) => {
                warn!("[runtimed] GC: failed to list blobs: {}", e);
            }
        }
    }

    /// Clean up legacy worktree state directories whose old `daemon.json`
    /// sidecar says the original git worktree path no longer exists.
    async fn cleanup_stale_worktrees(worktrees_dir: &std::path::Path) -> anyhow::Result<usize> {
        if !worktrees_dir.exists() {
            return Ok(0);
        }

        let mut entries = tokio::fs::read_dir(worktrees_dir).await?;
        let mut cleaned = 0;
        let grace_period = std::time::Duration::from_secs(7 * 24 * 3600); // 7 days

        while let Ok(Some(entry)) = entries.next_entry().await {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }

            let daemon_json = path.join("daemon.json");
            if !daemon_json.exists() {
                continue;
            }

            // Check if daemon.json is old enough (grace period)
            let mtime = tokio::fs::metadata(&daemon_json)
                .await
                .and_then(|m| m.modified())
                .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
            let age = std::time::SystemTime::now()
                .duration_since(mtime)
                .unwrap_or_default();
            if age < grace_period {
                continue;
            }

            // Read daemon.json to get the worktree_path
            let contents = match tokio::fs::read_to_string(&daemon_json).await {
                Ok(c) => c,
                Err(_) => continue,
            };
            let info: serde_json::Value = match serde_json::from_str(&contents) {
                Ok(v) => v,
                Err(_) => continue,
            };

            // Check if the original worktree path still exists
            if let Some(wt_path) = info.get("worktree_path").and_then(|v| v.as_str()) {
                if std::path::Path::new(wt_path).exists() {
                    continue; // Worktree still exists, skip
                }
            } else {
                continue; // No worktree_path field, not a dev worktree
            }

            // Worktree path is gone and daemon.json is old — safe to delete
            info!("[runtimed] Removing stale worktree state: {:?}", path);
            if let Err(e) = tokio::fs::remove_dir_all(&path).await {
                warn!(
                    "[runtimed] Failed to remove stale worktree {:?}: {}",
                    path, e
                );
            } else {
                cleaned += 1;
            }
        }

        Ok(cleaned)
    }

    /// UV warming loop - maintains the UV pool.
    async fn uv_warming_loop(self: &Arc<Self>) {
        // Bootstrap uv via rattler if not on PATH (this is cached via OnceCell)
        let uv_path = match kernel_launch::tools::get_uv_path().await {
            Ok(path) => {
                info!("[runtimed] UV warming using uv at: {:?}", path);
                path
            }
            Err(e) => {
                warn!(
                    "[runtimed] Failed to bootstrap uv: {}, UV warming disabled",
                    e
                );
                return;
            }
        };

        info!("[runtimed] Starting UV warming loop");
        let _ = uv_path;
        let mut settings_rx = self.settings_changed.subscribe();
        // Pool inputs from the previous pass. A change is a settings change
        // for this pool and clears its backoff or parked state.
        let mut last_inputs: Option<(usize, Vec<String>)> = None;

        loop {
            if *self.shutdown.lock().await {
                break;
            }

            // Snapshot expected package list and target pool size from settings
            // so we can detect pool-entry drift (issue #1915) without holding
            // the settings lock across the pool lock.
            let (target, expected_packages) = {
                let settings = self.settings.read().await;
                let synced = settings.get_all();
                let target = effective_pool_target(self.config.uv_pool_size, synced.uv_pool_size);
                let pkgs = uv_prewarmed_packages(
                    &synced.uv.default_packages,
                    synced.install_default_data_packages,
                );
                (target, pkgs)
            };
            let inputs = (target, expected_packages.clone());
            let inputs_changed = last_inputs.as_ref().is_some_and(|prev| *prev != inputs);
            last_inputs = Some(inputs);

            let (retired_count, retired_to_delete, deficit, should_retry, parked, backoff_info) = {
                let mut pool = self.uv_pool.lock().await;
                if pool.set_target(target) {
                    self.pool_ready_uv.notify_waiters();
                }
                if inputs_changed && pool.failure_state.consecutive_failures() > 0 {
                    info!(
                        "[runtimed] UV pool settings changed; clearing {} warm failure(s)",
                        pool.failure_state.consecutive_failures()
                    );
                    pool.reset_failure_state();
                }
                let retired = pool.retire_mismatched_packages(&expected_packages);
                let retired_to_delete = pool.retired_paths_if_available_at_target();
                let d = pool.deficit();
                let retry = pool.should_retry();
                let parked = pool.is_parked();
                // A parked pool's slow retry is one warm, not a full refill.
                let d = if parked { d.min(1) } else { d };
                let info = if pool.failure_state.consecutive_failures() > 0 {
                    Some((
                        pool.failure_state.consecutive_failures(),
                        pool.backoff_delay().as_secs(),
                        pool.failure_state.failed_package.clone(),
                        pool.failure_state.is_network_failure,
                    ))
                } else {
                    None
                };

                if d > 0 && retry {
                    pool.mark_warming(d);
                }
                (retired, retired_to_delete, d, retry, parked, info)
            };

            if retired_count > 0 {
                info!(
                    "[runtimed] UV pool: retiring {} env(s) after settings change",
                    retired_count
                );
                // Publish the post-retirement state immediately so clients don't
                // see ghost entries while the pool is in backoff or waiting
                // for the next warm tick.
                self.update_pool_doc().await;
            }
            if !retired_to_delete.is_empty() {
                spawn_env_deletions(retired_to_delete);
            }

            if deficit > 0 {
                if should_retry {
                    self.update_pool_doc().await;
                    info!("[runtimed] Creating {} UV environments", deficit);
                    for _ in 0..deficit {
                        self.create_uv_env().await;
                    }
                } else if parked {
                    debug!(
                        "[runtimed] UV pool parked after repeated warm failures; \
                         waiting for a launch, a settings change, or the 30-minute retry"
                    );
                } else if let Some((failures, backoff_secs, failed_pkg, is_network)) = backoff_info
                {
                    // In backoff period - log why we're waiting
                    if is_network {
                        warn!(
                            "[runtimed] UV pool warming offline — network unavailable, will retry in {}s",
                            backoff_secs
                        );
                    } else if let Some(pkg) = failed_pkg {
                        warn!(
                            "[runtimed] UV pool in backoff: {} consecutive failures installing '{}', \
                             waiting {}s before retry. Check uv.default_packages in settings.",
                            failures, pkg, backoff_secs
                        );
                    } else {
                        warn!(
                            "[runtimed] UV pool in backoff: {} consecutive failures, \
                             waiting {}s before retry",
                            failures, backoff_secs
                        );
                    }
                }
            }

            tokio::select! {
                _ = tokio::time::sleep(std::time::Duration::from_secs(30)) => {}
                _ = settings_rx.recv() => {
                    absorb_rapid_settings_signals(
                        &mut settings_rx,
                        std::time::Duration::from_millis(500),
                    ).await;
                }
            }
        }
    }

    /// Conda warming loop - maintains the Conda pool using rattler.
    async fn conda_warming_loop(self: &Arc<Self>) {
        info!("[runtimed] Starting conda warming loop");
        let grace_secs = self.config.environment_host_grace_secs;
        if grace_secs > 0 && !self.host_environment.has_seen_lease() {
            info!(
                "[runtimed] Delaying conda pool warming up to {}s for EnvironmentHost lease",
                grace_secs
            );
            tokio::select! {
                _ = self.host_environment.wait_for_first_lease() => {
                    info!("[runtimed] EnvironmentHost lease connected during grace window");
                }
                _ = tokio::time::sleep(std::time::Duration::from_secs(grace_secs)) => {
                    info!("[runtimed] EnvironmentHost grace window expired");
                }
                _ = self.shutdown_notify.notified() => {
                    return;
                }
            }
        }

        let mut settings_rx = self.settings_changed.subscribe();
        let mut host_env_rx = self.host_environment.subscribe();
        // Pool inputs from the previous pass. A change is a settings change
        // for this pool and clears its backoff or parked state.
        let mut last_inputs: Option<(usize, Vec<String>)> = None;

        loop {
            if *self.shutdown.lock().await {
                break;
            }

            // Snapshot expected package list and target pool size (issue #1915).
            let host_managed = self.is_conda_host_managed();
            let (target, expected_packages) = {
                let settings = self.settings.read().await;
                let synced = settings.get_all();
                let target = if host_managed {
                    0
                } else {
                    effective_pool_target(self.config.conda_pool_size, synced.conda_pool_size)
                };
                let pkgs = conda_prewarmed_packages(
                    &synced.conda.default_packages,
                    synced.install_default_data_packages,
                );
                (target, pkgs)
            };
            let inputs = (target, expected_packages.clone());
            let inputs_changed = last_inputs.as_ref().is_some_and(|prev| *prev != inputs);
            last_inputs = Some(inputs);

            let (retired_count, retired_to_delete, deficit, should_retry, parked, backoff_info) = {
                let mut pool = self.conda_pool.lock().await;
                if pool.set_target(target) {
                    self.pool_ready_conda.notify_waiters();
                }
                if inputs_changed && pool.failure_state.consecutive_failures() > 0 {
                    info!(
                        "[runtimed] Conda pool settings changed; clearing {} warm failure(s)",
                        pool.failure_state.consecutive_failures()
                    );
                    pool.reset_failure_state();
                }
                let retired = pool.retire_mismatched_packages(&expected_packages);
                let retired_to_delete = pool.retired_paths_if_available_at_target();
                let d = pool.deficit();
                let retry = pool.should_retry();
                let parked = pool.is_parked();
                // A parked pool's slow retry is one warm, not a full refill.
                let d = if parked { d.min(1) } else { d };
                let info = if pool.failure_state.consecutive_failures() > 0 {
                    Some((
                        pool.failure_state.consecutive_failures(),
                        pool.backoff_delay().as_secs(),
                        pool.failure_state.last_error.clone(),
                        pool.failure_state.is_network_failure,
                    ))
                } else {
                    None
                };

                if d > 0 && retry {
                    pool.mark_warming(d);
                }
                (retired, retired_to_delete, d, retry, parked, info)
            };

            if retired_count > 0 {
                info!(
                    "[runtimed] Conda pool: retiring {} env(s) after settings change",
                    retired_count
                );
                self.update_pool_doc().await;
            }
            if !retired_to_delete.is_empty() {
                spawn_env_deletions(retired_to_delete);
            }

            if deficit > 0 {
                if should_retry {
                    self.update_pool_doc().await;
                    info!(
                        "[runtimed] Conda pool deficit: {}, creating {} envs",
                        deficit, deficit
                    );

                    // Create environments one at a time (rattler is already efficient)
                    for _ in 0..deficit {
                        if *self.shutdown.lock().await {
                            break;
                        }
                        self.create_conda_env().await;
                    }
                } else if parked {
                    debug!(
                        "[runtimed] Conda pool parked after repeated warm failures; \
                         waiting for a launch, a settings change, or the 30-minute retry"
                    );
                } else if let Some((failures, backoff_secs, last_error, is_network)) = backoff_info
                {
                    // In backoff period - log why we're waiting
                    if is_network {
                        warn!(
                            "[runtimed] Conda pool warming offline — network unavailable, will retry in {}s",
                            backoff_secs
                        );
                    } else if let Some(err) = last_error {
                        warn!(
                            "[runtimed] Conda pool in backoff: {} consecutive failures ({}), \
                             waiting {}s before retry. Check conda.default_packages in settings.",
                            failures,
                            err.chars().take(80).collect::<String>(),
                            backoff_secs
                        );
                    } else {
                        warn!(
                            "[runtimed] Conda pool in backoff: {} consecutive failures, \
                             waiting {}s before retry",
                            failures, backoff_secs
                        );
                    }
                }
            }

            tokio::select! {
                _ = tokio::time::sleep(std::time::Duration::from_secs(30)) => {}
                _ = settings_rx.recv() => {
                    absorb_rapid_settings_signals(
                        &mut settings_rx,
                        std::time::Duration::from_millis(500),
                    ).await;
                }
                _ = host_env_rx.changed() => {}
                _ = self.shutdown_notify.notified() => break,
            }
        }
    }

    /// Background loop that keeps the pixi environment pool at its target size.
    async fn pixi_warming_loop(self: &Arc<Self>) {
        info!("[runtimed] Starting pixi warming loop");
        let mut settings_rx = self.settings_changed.subscribe();
        // Pool inputs from the previous pass. A change is a settings change
        // for this pool and clears its backoff or parked state.
        let mut last_inputs: Option<(usize, Vec<String>)> = None;

        loop {
            if *self.shutdown.lock().await {
                break;
            }

            // Snapshot expected package list and target pool size (issue #1915).
            let (target, expected_packages) = {
                let settings = self.settings.read().await;
                let synced = settings.get_all();
                let target =
                    effective_pool_target(self.config.pixi_pool_size, synced.pixi_pool_size);
                let pkgs = pixi_prewarmed_packages(
                    &synced.pixi.default_packages,
                    synced.install_default_data_packages,
                );
                (target, pkgs)
            };
            let inputs = (target, expected_packages.clone());
            let inputs_changed = last_inputs.as_ref().is_some_and(|prev| *prev != inputs);
            last_inputs = Some(inputs);

            let (retired_count, retired_to_delete, deficit, should_retry, parked, backoff_info) = {
                let mut pool = self.pixi_pool.lock().await;
                if pool.set_target(target) {
                    self.pool_ready_pixi.notify_waiters();
                }
                if inputs_changed && pool.failure_state.consecutive_failures() > 0 {
                    info!(
                        "[runtimed] Pixi pool settings changed; clearing {} warm failure(s)",
                        pool.failure_state.consecutive_failures()
                    );
                    pool.reset_failure_state();
                }
                let retired = pool.retire_mismatched_packages(&expected_packages);
                let retired_to_delete = pool.retired_paths_if_available_at_target();
                let d = pool.deficit();
                let retry = pool.should_retry();
                let parked = pool.is_parked();
                // A parked pool's slow retry is one warm, not a full refill.
                let d = if parked { d.min(1) } else { d };
                let info = if pool.failure_state.consecutive_failures() > 0 {
                    Some((
                        pool.failure_state.consecutive_failures(),
                        pool.backoff_delay().as_secs(),
                        pool.failure_state.last_error.clone(),
                        pool.failure_state.is_network_failure,
                    ))
                } else {
                    None
                };

                if d > 0 && retry {
                    pool.mark_warming(d);
                }
                (retired, retired_to_delete, d, retry, parked, info)
            };

            if retired_count > 0 {
                info!(
                    "[runtimed] Pixi pool: retiring {} env(s) after settings change",
                    retired_count
                );
                self.update_pool_doc().await;
            }
            if !retired_to_delete.is_empty() {
                spawn_env_deletions(retired_to_delete);
            }

            if deficit > 0 {
                if should_retry {
                    self.update_pool_doc().await;
                    info!(
                        "[runtimed] Pixi pool deficit: {}, creating {} envs",
                        deficit, deficit
                    );
                    for _ in 0..deficit {
                        if *self.shutdown.lock().await {
                            break;
                        }
                        self.create_pixi_env().await;
                    }
                } else if parked {
                    debug!(
                        "[runtimed] Pixi pool parked after repeated warm failures; \
                         waiting for a launch, a settings change, or the 30-minute retry"
                    );
                } else if let Some((failures, backoff_secs, last_error, is_network)) = backoff_info
                {
                    if is_network {
                        warn!(
                            "[runtimed] Pixi pool warming offline — network unavailable, will retry in {}s",
                            backoff_secs
                        );
                    } else if let Some(err) = last_error {
                        warn!(
                            "[runtimed] Pixi pool in backoff: {} consecutive failures ({}), \
                             waiting {}s before retry. Check pixi.default_packages in settings.",
                            failures,
                            err.chars().take(80).collect::<String>(),
                            backoff_secs
                        );
                    } else {
                        warn!(
                            "[runtimed] Pixi pool in backoff: {} consecutive failures, \
                             waiting {}s before retry",
                            failures, backoff_secs
                        );
                    }
                }
            }

            tokio::select! {
                _ = tokio::time::sleep(std::time::Duration::from_secs(30)) => {}
                _ = settings_rx.recv() => {
                    absorb_rapid_settings_signals(
                        &mut settings_rx,
                        std::time::Duration::from_millis(500),
                    ).await;
                }
            }
        }
    }

    /// Create a single Conda environment via subprocess and add it to the pool.
    async fn create_conda_env(self: &Arc<Self>) {
        let conda_install_packages = self.conda_pool_packages().await;
        if self.is_conda_host_managed() {
            // Every caller reserved one warming slot before calling us.
            // Release it so a later standalone pass can refill the pool.
            {
                let mut pool = self.conda_pool.lock().await;
                pool.cancel_warming(1);
            }
            self.update_pool_doc().await;
            return;
        }
        let temp_id = format!("{}{}", crate::POOL_PREFIX_CONDA, uuid::Uuid::new_v4());
        let env_path = self.config.cache_dir.join(&temp_id);

        self.conda_pool
            .lock()
            .await
            .register_warming_path(env_path.clone());
        let mut guard = WarmingGuard::new(self.clone(), env_path.clone(), PoolKind::Conda);

        info!("[runtimed] Creating Conda environment at {:?}", env_path);

        let (venv_path, python_path) = match self
            .warm_env_at(
                EnvType::Conda,
                &env_path,
                &conda_install_packages,
                None,
                std::future::pending(),
            )
            .await
        {
            Ok(paths) => paths,
            Err(error) => {
                guard.fail_with(Some(error)).await;
                return;
            }
        };
        guard.commit();
        let retired_to_delete = {
            let mut pool = self.conda_pool.lock().await;
            pool.add(PooledEnv {
                env_type: EnvType::Conda,
                venv_path,
                python_path,
                prewarmed_packages: conda_install_packages,
            });
            pool.retired_paths_after_replacement()
        };
        if !retired_to_delete.is_empty() {
            spawn_env_deletions(retired_to_delete);
        }
        {
            let pool = self.conda_pool.lock().await;
            info!(
                "[runtimed] Conda environment ready: {:?} (pool: {}/{})",
                env_path,
                pool.stats().0,
                pool.target()
            );
        }
        self.update_pool_doc().await;
    }

    /// Run the warm-env subprocess for a UV or Conda env at `env_path` and
    /// return its validated `(venv_path, python_path)`. Pool warming adds
    /// the result to the pool; on-demand builds hand it to one caller.
    ///
    /// A completed `cancel` kills the subprocess tree and returns an error
    /// with `error_kind` [`WARM_ENV_CANCELLED_KIND`].
    async fn warm_env_at(
        &self,
        env_type: EnvType,
        env_path: &Path,
        packages: &[String],
        progress: Option<&dyn kernel_env::ProgressHandler>,
        cancel: impl std::future::Future<Output = ()>,
    ) -> Result<(PathBuf, PathBuf), PackageInstallError> {
        let (label, channels, default_python_path) = match env_type {
            EnvType::Uv => {
                #[cfg(target_os = "windows")]
                let python = env_path.join("Scripts").join("python.exe");
                #[cfg(not(target_os = "windows"))]
                let python = env_path.join("bin").join("python");
                ("UV", Vec::new(), python)
            }
            EnvType::Conda => {
                #[cfg(target_os = "windows")]
                let python = env_path.join("python.exe");
                #[cfg(not(target_os = "windows"))]
                let python = env_path.join("bin").join("python");
                ("Conda", vec!["conda-forge".to_string()], python)
            }
            EnvType::Pixi => {
                return Err(PackageInstallError {
                    failed_package: None,
                    error_message: "warm_env_at does not build pixi environments".to_string(),
                    error_kind: "setup_failed".to_string(),
                })
            }
        };

        match self
            .spawn_warm_env(env_type, env_path, packages, &channels, progress, cancel)
            .await
        {
            Ok(result) if result.success => {
                Self::validated_warm_env_paths(result, env_path.to_path_buf(), default_python_path)
            }
            Ok(result) => Err(Self::warm_env_failure(result)),
            Err(e) if e == WARM_ENV_CANCELLED => Err(PackageInstallError {
                failed_package: None,
                error_message: e,
                error_kind: WARM_ENV_CANCELLED_KIND.to_string(),
            }),
            Err(e) => {
                error!("[runtimed] {label} warm-env subprocess failed: {}", e);
                // A Conda subprocess timeout is the #4017 signature (slow,
                // download-dominated conda-forge install on Windows). Classify
                // it as "timeout" so onboarding can show the retry-friendly
                // message rather than a generic setup failure.
                let error_kind = if env_type == EnvType::Conda && e.contains("timed out") {
                    "timeout"
                } else {
                    "setup_failed"
                };
                Err(PackageInstallError {
                    failed_package: None,
                    error_message: e,
                    error_kind: error_kind.to_string(),
                })
            }
        }
    }

    /// Replenish only an unclaimed deficit. Reserving under the same lock used
    /// by maintenance keeps both producers from building for the same slot.
    /// This runs in a detached task; taking a ready env never waits for it.
    async fn replenish_env(self: &Arc<Self>, kind: PoolKind) {
        let reserved = {
            let pool = match kind {
                PoolKind::Uv => &self.uv_pool,
                PoolKind::Conda => &self.conda_pool,
                PoolKind::Pixi => &self.pixi_pool,
            };
            let mut pool = pool.lock().await;
            pool.reserve_replenishment()
        };
        if !reserved {
            return;
        }
        match kind {
            PoolKind::Uv => self.create_uv_env().await,
            PoolKind::Conda => self.create_conda_env().await,
            PoolKind::Pixi => self.create_pixi_env().await,
        }
    }

    /// Create a pixi environment via subprocess and add it to the pool.
    async fn create_pixi_env(self: &Arc<Self>) {
        let cache_dir = self.config.cache_dir.clone();
        let env_id = uuid::Uuid::new_v4().to_string();
        let project_dir = cache_dir.join(format!("{}{}", crate::POOL_PREFIX_PIXI, env_id));

        let packages = {
            let settings = self.settings.read().await;
            let synced = settings.get_all();
            pixi_prewarmed_packages(
                &synced.pixi.default_packages,
                synced.install_default_data_packages,
            )
        };

        self.pixi_pool
            .lock()
            .await
            .register_warming_path(project_dir.clone());
        let mut guard = WarmingGuard::new(self.clone(), project_dir.clone(), PoolKind::Pixi);

        info!("[runtimed] Creating Pixi environment at {:?}", project_dir);

        match self
            .spawn_warm_env(
                EnvType::Pixi,
                &project_dir,
                &packages,
                &["conda-forge".to_string()],
                None,
                std::future::pending(),
            )
            .await
        {
            Ok(result) if result.success => {
                let (venv_path, python_path) = match Self::validated_warm_env_paths(
                    result,
                    project_dir.join(".pixi/envs/default"),
                    project_dir.join(".pixi/envs/default/bin/python"),
                ) {
                    Ok(paths) => paths,
                    Err(error) => {
                        guard.fail_with(Some(error)).await;
                        return;
                    }
                };
                guard.commit();
                let retired_to_delete = {
                    let mut pool = self.pixi_pool.lock().await;
                    pool.add(PooledEnv {
                        env_type: EnvType::Pixi,
                        venv_path,
                        python_path,
                        prewarmed_packages: packages,
                    });
                    pool.retired_paths_after_replacement()
                };
                if !retired_to_delete.is_empty() {
                    spawn_env_deletions(retired_to_delete);
                }
                {
                    let pool = self.pixi_pool.lock().await;
                    info!(
                        "[runtimed] Pixi environment ready at {:?} (pool: {}/{})",
                        project_dir,
                        pool.stats().0,
                        pool.target()
                    );
                }
                self.update_pool_doc().await;
            }
            Ok(result) => {
                guard.fail_with(Some(Self::warm_env_failure(result))).await;
            }
            Err(e) => {
                error!("[runtimed] Pixi warm-env subprocess failed: {}", e);
                guard
                    .fail_with(Some(PackageInstallError {
                        failed_package: None,
                        error_message: e,
                        error_kind: "setup_failed".to_string(),
                    }))
                    .await;
            }
        }
    }

    /// Update the PoolDoc with current pool state and notify sync connections.
    ///
    /// Called when pool state changes (new error, error cleared, warming, etc.).
    async fn update_pool_doc(&self) {
        use notebook_doc::pool_state::{PoolState, RuntimePoolState};

        let uv = {
            let pool = self.uv_pool.lock().await;
            let (available, warming) = pool.stats();
            RuntimePoolState {
                available: available as u64,
                warming: warming as u64,
                pool_size: pool.target() as u64,
                error: pool.failure_state.last_error.clone(),
                failed_package: pool.failure_state.failed_package.clone(),
                error_kind: pool.failure_state.error_kind.clone(),
                consecutive_failures: pool.failure_state.consecutive_failures(),
                retry_in_secs: pool.retry_in_secs(),
                parked: pool.reports_parked(),
            }
        };
        let conda = {
            let pool = self.conda_pool.lock().await;
            let (available, warming) = pool.stats();
            RuntimePoolState {
                available: available as u64,
                warming: warming as u64,
                pool_size: pool.target() as u64,
                error: pool.failure_state.last_error.clone(),
                failed_package: pool.failure_state.failed_package.clone(),
                error_kind: pool.failure_state.error_kind.clone(),
                consecutive_failures: pool.failure_state.consecutive_failures(),
                retry_in_secs: pool.retry_in_secs(),
                parked: pool.reports_parked(),
            }
        };

        let pixi = {
            let pool = self.pixi_pool.lock().await;
            let (available, warming) = pool.stats();
            RuntimePoolState {
                available: available as u64,
                warming: warming as u64,
                pool_size: pool.target() as u64,
                error: pool.failure_state.last_error.clone(),
                failed_package: pool.failure_state.failed_package.clone(),
                error_kind: pool.failure_state.error_kind.clone(),
                consecutive_failures: pool.failure_state.consecutive_failures(),
                retry_in_secs: pool.retry_in_secs(),
                parked: pool.reports_parked(),
            }
        };

        let changed = self
            .pool_doc
            .write()
            .await
            .update(&PoolState { uv, conda, pixi });
        if changed {
            let _ = self.pool_doc_changed.send(());
        }

        // Wake any take_*_env() waiters so they can retry after pool state changes
        self.pool_ready_uv.notify_waiters();
        self.pool_ready_conda.notify_waiters();
        self.pool_ready_pixi.notify_waiters();
    }

    fn warm_env_failure(result: crate::warm_env::WarmEnvResult) -> PackageInstallError {
        PackageInstallError {
            failed_package: result.failed_package,
            error_message: result
                .error
                .filter(|message| !message.is_empty())
                .unwrap_or_else(|| "warm-env subprocess reported failure".to_string()),
            error_kind: result
                .error_kind
                .filter(|kind| !kind.is_empty())
                .unwrap_or_else(|| "setup_failed".to_string()),
        }
    }

    fn validated_warm_env_paths(
        result: crate::warm_env::WarmEnvResult,
        default_venv_path: PathBuf,
        default_python_path: PathBuf,
    ) -> Result<(PathBuf, PathBuf), PackageInstallError> {
        let venv_path = result.venv_path.unwrap_or(default_venv_path);
        let python_path = result.python_path.unwrap_or(default_python_path);

        if !venv_path.exists() {
            return Err(PackageInstallError {
                failed_package: None,
                error_message: format!("warm-env returned missing environment path: {venv_path:?}"),
                error_kind: "setup_failed".to_string(),
            });
        }

        if !python_path.exists() {
            return Err(PackageInstallError {
                failed_package: None,
                error_message: format!("warm-env returned missing Python path: {python_path:?}"),
                error_kind: "setup_failed".to_string(),
            });
        }

        Ok((venv_path, python_path))
    }

    /// Spawn a `runtimed warm-env` subprocess and parse its JSON result.
    ///
    /// Config is sent as a single JSON object on the child's stdin.
    /// The child writes newline-delimited JSON events (progress + result) on
    /// stdout. Its stderr (tracing logs, panics, native loader errors) is
    /// captured and mirrored into the daemon log — the daemon is detached on
    /// Windows, so inheriting stderr would drop those diagnostics on the floor
    /// (issue #4017). A [`warm_env_timeout`]-bounded overall timeout kills the
    /// child if it hangs.
    ///
    /// When `cancel` completes first, the whole subprocess tree is killed
    /// and reaped before this returns [`WARM_ENV_CANCELLED`], so the caller
    /// can delete the env directory without racing installer processes.
    /// Progress events the subprocess reports are forwarded to `progress`
    /// when they map onto an [`kernel_env::EnvProgressPhase`].
    async fn spawn_warm_env(
        &self,
        env_type: EnvType,
        env_dir: &Path,
        packages: &[String],
        channels: &[String],
        progress: Option<&dyn kernel_env::ProgressHandler>,
        cancel: impl std::future::Future<Output = ()>,
    ) -> Result<crate::warm_env::WarmEnvResult, String> {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

        let exe = match std::env::current_exe() {
            Ok(e) => e,
            Err(e) => return Err(format!("Failed to get current exe: {e}")),
        };

        let type_str = match env_type {
            EnvType::Uv => "uv",
            EnvType::Conda => "conda",
            EnvType::Pixi => "pixi",
        };

        let config = crate::warm_env::WarmEnvConfig {
            env_type,
            env_dir: env_dir.to_path_buf(),
            packages: packages.to_vec(),
            channels: channels.to_vec(),
        };
        let config_json = serde_json::to_string(&config)
            .map_err(|e| format!("Failed to serialize warm-env config: {e}"))?;

        let mut command = tokio::process::Command::new(&exe);
        command
            .arg("warm-env")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // No kill_on_drop: a direct SIGKILL would orphan the installer
        // groups the subprocess owns. Dropping `leader` sends SIGTERM first
        // so the subprocess can kill them.
        crate::warm_env::configure_process_tree(&mut command);

        let child = command
            .spawn()
            .map_err(|e| format!("Failed to spawn warm-env: {e}"))?;
        let mut leader = crate::warm_env::LeaderChild::new(child)
            .map_err(|error| format!("Failed to own warm-env process tree: {error}"))?;

        // Drain the child's stderr into the daemon log. Retain the tail so a
        // failure result with no `error` field (e.g. the child was killed by a
        // native loader error before it could emit one) can still surface a
        // real message instead of a generic placeholder.
        let stderr_tail = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let mut stderr_task = leader.child_mut().stderr.take().map(|stderr| {
            let type_str = type_str.to_string();
            let stderr_tail = stderr_tail.clone();
            tokio::spawn(async move {
                let mut lines = tokio::io::BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if line.trim().is_empty() {
                        continue;
                    }
                    warn!("[runtimed] warm-env {type_str} stderr: {line}");
                    if let Ok(mut tail) = stderr_tail.lock() {
                        tail.push_str(&line);
                        tail.push('\n');
                        // Keep only the last ~2 KiB so a chatty child cannot
                        // grow this buffer without bound. Snap to a UTF-8 char
                        // boundary so slicing multibyte stderr never panics.
                        if tail.len() > 2048 {
                            let mut start = tail.len() - 2048;
                            while start < tail.len() && !tail.is_char_boundary(start) {
                                start += 1;
                            }
                            *tail = tail[start..].to_string();
                        }
                    }
                }
            })
        });

        // Write config to stdin and close it so the child can proceed.
        {
            let mut stdin = leader
                .child_mut()
                .stdin
                .take()
                .ok_or_else(|| "Failed to open subprocess stdin".to_string())?;
            stdin
                .write_all(config_json.as_bytes())
                .await
                .map_err(|e| format!("Failed to write config to warm-env stdin: {e}"))?;
            // stdin is dropped here, closing the pipe
        }

        let stdout = leader
            .child_mut()
            .stdout
            .take()
            .ok_or_else(|| "Failed to capture subprocess stdout".to_string())?;

        let mut lines = tokio::io::BufReader::new(stdout).lines();
        let mut last_result: Option<crate::warm_env::WarmEnvResult> = None;

        let timeout = warm_env_timeout();
        let operation = tokio::time::timeout(timeout, async {
            while let Ok(Some(line)) = lines.next_line().await {
                match serde_json::from_str::<crate::warm_env::WarmEnvEvent>(&line) {
                    Ok(crate::warm_env::WarmEnvEvent::Progress { phase, detail }) => {
                        debug!("[runtimed] warm-env {type_str}: [{phase}] {detail}");
                        if let Some(progress) = progress {
                            if let Some(mapped) =
                                warm_env_progress_phase(env_type, &phase, &detail, packages)
                            {
                                progress.on_progress(type_str, mapped);
                            }
                        }
                    }
                    Ok(crate::warm_env::WarmEnvEvent::Result(result)) => {
                        last_result = Some(result);
                    }
                    Err(e) => {
                        debug!("[runtimed] warm-env {type_str}: unparseable line: {e}");
                    }
                }
            }

            let status = leader.child_mut().wait().await;
            // Include stderr EOF in the same overall timeout. Descendants can
            // inherit this pipe even after the direct child exits.
            if let Some(task) = stderr_task.as_mut() {
                let _ = task.await;
            }
            status
        });
        // `None` means `cancel` won. The losing future is dropped before the
        // match, releasing its borrows of `leader` for the reap below.
        let operation = tokio::select! {
            outcome = operation => Some(outcome),
            () = cancel => None,
        };

        let status = match operation {
            Some(Ok(status)) => {
                // Only a reaped leader frees its group. A failed wait leaves
                // it unreaped, so stop it like any other abandoned leader.
                if status.is_ok() {
                    leader.disarm();
                } else {
                    leader.stop().await;
                }
                status
            }
            None => {
                if let Some(task) = stderr_task.take() {
                    task.abort();
                    let _ = task.await;
                }
                leader.stop().await;
                return Err(WARM_ENV_CANCELLED.to_string());
            }
            Some(Err(_)) => {
                // Stop the pipe reader before teardown so a descendant that
                // inherited stderr cannot keep this timeout path blocked.
                if let Some(task) = stderr_task.take() {
                    task.abort();
                    let _ = task.await;
                }
                leader.stop().await;
                let tail = drain_stderr_tail(&stderr_tail);
                return Err(format!(
                    "warm-env subprocess timed out after {}s{}",
                    timeout.as_secs(),
                    tail.map(|t| format!("; last stderr: {t}"))
                        .unwrap_or_default()
                ));
            }
        };

        // The task was awaited inside the timeout, but take the completed
        // handle so no detached reader remains on any return path.
        if let Some(task) = stderr_task.take() {
            if !task.is_finished() {
                let _ = task.await;
            }
        }

        if let Some(mut result) = last_result {
            // Treat non-zero exit as failure even if the child emitted a
            // success result (it may have crashed during teardown).
            if let Ok(s) = &status {
                if !s.success() && result.success {
                    return Err(format!(
                        "warm-env {type_str} emitted success but exited with {s}"
                    ));
                }
            }
            // A failure result that carries no usable message (child died
            // before writing one) still deserves the captured stderr tail.
            if !result.success
                && result
                    .error
                    .as_ref()
                    .is_none_or(|message| message.trim().is_empty())
            {
                result.error = drain_stderr_tail(&stderr_tail)
                    .map(|tail| format!("warm-env {type_str} failed; stderr: {tail}"));
            }
            return Ok(result);
        }

        let tail = drain_stderr_tail(&stderr_tail);
        let tail_suffix = tail.map(|t| format!("; stderr: {t}")).unwrap_or_default();
        match status {
            Ok(s) if s.success() => Err(format!(
                "warm-env exited 0 but no result event on stdout{tail_suffix}"
            )),
            Ok(s) => Err(format!("warm-env exited with status {s}{tail_suffix}")),
            Err(e) => Err(format!("Failed to wait on warm-env: {e}{tail_suffix}")),
        }
    }

    /// Create a single UV environment and add it to the pool.
    async fn create_uv_env(self: &Arc<Self>) {
        let temp_id = format!("{}{}", crate::POOL_PREFIX_UV, uuid::Uuid::new_v4());
        let env_path = self.config.cache_dir.join(&temp_id);
        let install_packages = self.uv_pool_packages().await;

        self.uv_pool
            .lock()
            .await
            .register_warming_path(env_path.clone());
        let mut guard = WarmingGuard::new(self.clone(), env_path.clone(), PoolKind::Uv);

        info!("[runtimed] Creating UV environment at {:?}", env_path);

        let (venv_path, python_path) = match self
            .warm_env_at(
                EnvType::Uv,
                &env_path,
                &install_packages,
                None,
                std::future::pending(),
            )
            .await
        {
            Ok(paths) => paths,
            Err(error) => {
                guard.fail_with(Some(error)).await;
                return;
            }
        };
        guard.commit();
        let retired_to_delete = {
            let mut pool = self.uv_pool.lock().await;
            pool.add(PooledEnv {
                env_type: EnvType::Uv,
                venv_path: venv_path.clone(),
                python_path,
                prewarmed_packages: install_packages,
            });
            pool.retired_paths_after_replacement()
        };
        if !retired_to_delete.is_empty() {
            spawn_env_deletions(retired_to_delete);
        }
        {
            let pool = self.uv_pool.lock().await;
            info!(
                "[runtimed] UV environment ready at {:?} (pool: {}/{})",
                venv_path,
                pool.stats().0,
                pool.target()
            );
        }
        self.update_pool_doc().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use tempfile::TempDir;

    #[cfg(unix)]
    #[tokio::test]
    async fn first_automatic_apply_with_usable_uv_pool_succeeds() {
        use crate::notebook_sync_server::{NotebookRoom, RuntimeAgentMessage};
        use notebook_protocol::protocol::{
            NotebookResponse, RuntimeAgentRequest, RuntimeAgentResponse,
        };
        let temp = TempDir::new().unwrap();
        let daemon = Daemon::new_for_test(lease_test_config(&temp)).unwrap();
        let room_id = uuid::Uuid::new_v4();
        let room = Arc::new(NotebookRoom::new_fresh(
            room_id,
            None,
            temp.path(),
            Arc::new(BlobStore::new(temp.path().join("blobs"))),
            false,
        ));
        {
            let mut doc = room.doc.write().await;
            let mut metadata = notebook_doc::metadata::NotebookMetadataSnapshot::default();
            metadata.kernelspec = Some(notebook_doc::metadata::KernelspecSnapshot {
                name: "lumen".into(),
                display_name: "Lumen".into(),
                language: Some("python".into()),
                ..Default::default()
            });
            metadata
                .runt
                .extra
                .insert("installed_kernelspec".into(), "lumen".into());
            doc.set_metadata_snapshot(&metadata).unwrap();
        }
        let observed_heads = room.doc.write().await.get_heads_hex();
        let NotebookResponse::EnvironmentSelection { selection } =
            crate::requests::local_environment_selection::get(&room).await
        else {
            panic!("expected local selection")
        };
        let staged = room
            .local_environment_selection
            .set(None, selection.revision)
            .unwrap();
        assert!(staged.selected_kernelspec.is_none());
        let expected_revision = staged.revision;
        let cache = kernel_env::uv::default_cache_dir_uv();
        std::fs::create_dir_all(&cache).unwrap();
        let pool_dir = TempDir::new_in(&cache).unwrap();
        std::fs::write(pool_dir.path().join(".warmed"), "").unwrap();
        let python_path = pool_dir.path().join("bin/python");
        std::fs::create_dir_all(python_path.parent().unwrap()).unwrap();
        // Only the external Python lookup is doubled; pool claiming, capture,
        // both dependency fences and launch publication are production code.
        std::fs::write(
            &python_path,
            "#!/bin/sh\nprintf '%s/lib/site-packages\\n' \"$(dirname \"$(dirname \"$0\")\")\"\n",
        )
        .unwrap();
        std::fs::set_permissions(&python_path, std::fs::Permissions::from_mode(0o755)).unwrap();
        daemon.uv_pool.lock().await.add(PooledEnv {
            env_type: EnvType::Uv,
            venv_path: pool_dir.path().to_owned(),
            python_path,
            prewarmed_packages: vec![],
        });
        *room.current_runtime_agent_id.write().await = Some("test-agent".into());
        room.expect_runtime_agent("test-agent");
        assert!(room.mark_runtime_agent_connected("test-agent"));
        let (tx, mut messages) = tokio::sync::mpsc::channel(1);
        *room.runtime_agent_request_tx.lock().await = Some(tx);
        let apply = tokio::spawn({
            let room = room.clone();
            let daemon = daemon.clone();
            async move {
                crate::requests::local_environment_selection::apply(
                    &room,
                    &daemon,
                    expected_revision,
                    observed_heads,
                )
                .await
            }
        });
        let message =
            tokio::time::timeout(std::time::Duration::from_secs(5), messages.recv()).await;
        if let Ok(Some(RuntimeAgentMessage::Query(envelope, reply))) = message {
            let RuntimeAgentRequest::RestartKernel { env_source, .. } = envelope.request else {
                panic!("expected restart")
            };
            reply
                .send(RuntimeAgentResponse::KernelRestarted { env_source })
                .unwrap();
        }
        let response = apply.await.unwrap();
        if let Some(claimed) = room.runtime_agent_env_path.read().await.as_ref() {
            if claimed.exists() {
                std::fs::remove_dir_all(claimed).unwrap();
            }
        }
        assert!(
            matches!(response, NotebookResponse::EnvironmentSelection { ref selection } if !selection.applying && selection.applied.is_none()),
            "{response:?}"
        );
        assert!(room
            .doc
            .read()
            .await
            .get_metadata_snapshot()
            .unwrap()
            .runt
            .uv
            .is_some());
        assert!(matches!(
            room.state
                .read(|sd| sd.read_state().kernel.lifecycle)
                .unwrap(),
            runtime_doc::RuntimeLifecycle::Running(_)
        ));
        drop(room);
        let reopened = NotebookRoom::new_fresh(
            room_id,
            None,
            temp.path(),
            Arc::new(BlobStore::new(temp.path().join("blobs"))),
            false,
        );
        let meta = reopened
            .doc
            .read()
            .await
            .get_metadata_snapshot()
            .expect("recover saved Automatic selection");
        assert_eq!(meta.kernelspec.as_ref().unwrap().name, "python3");
        assert!(!meta.runt.extra.contains_key("installed_kernelspec"));
        assert!(crate::kernelspec::imported(Some(&meta), Default::default()).is_none());
    }

    #[tokio::test]
    async fn preparing_apply_protects_both_old_and_next_environment_from_gc() {
        let temp = TempDir::new().unwrap();
        let daemon = Daemon::new_for_test(lease_test_config(&temp)).unwrap();
        let room = Arc::new(crate::notebook_sync_server::NotebookRoom::new_fresh(
            uuid::Uuid::new_v4(),
            None,
            temp.path(),
            Arc::new(BlobStore::new(temp.path().join("blobs"))),
            false,
        ));
        let old = temp.path().join("runtimed-uv-old");
        let next = temp.path().join("runtimed-conda-next");
        *room.preparing_kernel_env_path.lock().unwrap() = Some(old.clone());
        *room.runtime_agent_env_path.write().await = Some(next.clone());
        daemon
            .notebook_rooms
            .insert_or_get(room.id, room.clone(), None)
            .await
            .unwrap();
        let active = daemon.collect_active_env_paths().await;
        assert!(active.contains(&old));
        assert!(active.contains(&next));
        *room.preparing_kernel_env_path.lock().unwrap() = None;
        let active = daemon.collect_active_env_paths().await;
        assert!(!active.contains(&old));
        assert!(active.contains(&next));
    }

    #[test]
    fn lock_failures_do_not_capture_shell_environment() -> anyhow::Result<()> {
        let tmp = TempDir::new()?;
        let dir = tmp.path().to_path_buf();
        let config = DaemonConfig {
            lock_dir: Some(dir.clone()),
            ..Default::default()
        };
        let owner = DaemonLock::try_acquire(Some(&dir))?;
        assert!(matches!(
            Daemon::new_with_overlay(config.clone(), || panic!(
                "duplicate must not run shell rc files"
            )),
            Err(DaemonLockError::Contended { .. })
        ));
        drop(owner);
        // Replace the unlocked file with a directory to force a real open error.
        std::fs::remove_file(dir.join("daemon.lock"))?;
        std::fs::create_dir(dir.join("daemon.lock"))?;
        assert!(matches!(
            Daemon::new_with_overlay(config, || panic!(
                "lock failure must not run shell rc files"
            )),
            Err(DaemonLockError::Io { .. })
        ));
        Ok(())
    }

    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    #[tokio::test]
    async fn uuid_attach_recognizes_journal_without_legacy_snapshot() {
        use crate::notebook_sync_server::recovery::{
            source_fingerprint, RecoveryJournal, RecoveryManifest,
        };
        let temp = TempDir::new().unwrap();
        let id = uuid::Uuid::new_v4();
        let snapshot_path = temp.path().join("untitled.automerge");
        let mut doc = notebook_doc::NotebookDoc::new_with_actor(&id.to_string(), "test");
        doc.add_cell_after("receipt", "code", None).unwrap();
        doc.update_source("receipt", "accepted = 2").unwrap();
        let mut manifest = RecoveryManifest::new(
            1,
            id,
            None,
            notebook_doc::SCHEMA_VERSION,
            source_fingerprint(&[]),
            0,
        );
        manifest.durable_heads = doc.get_heads().iter().map(|head| head.0).collect();
        RecoveryJournal::new(snapshot_path.with_extension("recovery"))
            .append(&manifest, &doc.save())
            .unwrap();
        assert!(!snapshot_path.exists());
        assert!(has_recoverable_notebook_state(&snapshot_path, id).await);
        assert!(!has_recoverable_notebook_state(&snapshot_path, uuid::Uuid::new_v4()).await);
        // A journal with a saved path must not bypass source/claim admission.
        manifest.sequence += 1;
        manifest.canonical_path = Some(temp.path().join("saved.ipynb"));
        RecoveryJournal::new(snapshot_path.with_extension("recovery"))
            .append(&manifest, &doc.save())
            .unwrap();
        assert!(!has_recoverable_notebook_state(&snapshot_path, id).await);
    }

    #[tokio::test]
    async fn uuid_attach_rejects_absent_empty_and_corrupt_journals() {
        let temp = TempDir::new().unwrap();
        let snapshot = temp.path().join("missing.automerge");
        let journal = snapshot.with_extension("recovery");
        let id = uuid::Uuid::new_v4();
        assert!(!has_recoverable_notebook_state(&snapshot, id).await);
        for bytes in [b"".as_slice(), b"corrupt journal".as_slice()] {
            std::fs::write(&journal, bytes).unwrap();
            assert!(!has_recoverable_notebook_state(&snapshot, id).await);
            assert_eq!(std::fs::read(&journal).unwrap(), bytes);
            assert!(!snapshot.exists());
        }
    }

    #[tokio::test]
    async fn uuid_attach_refuses_unreadable_journal_without_mutation() {
        let temp = TempDir::new().unwrap();
        let snapshot = temp.path().join("unreadable.automerge");
        let journal = snapshot.with_extension("recovery");
        std::fs::create_dir(&journal).unwrap();
        assert!(!has_recoverable_notebook_state(&snapshot, uuid::Uuid::new_v4()).await);
        assert!(journal.is_dir());
        assert!(!snapshot.exists());
    }

    #[tokio::test]
    async fn uuid_attach_keeps_legacy_snapshot_admission() {
        let temp = TempDir::new().unwrap();
        let snapshot = temp.path().join("legacy.automerge");
        let id = uuid::Uuid::new_v4();
        let mut doc = notebook_doc::NotebookDoc::new_with_actor(&id.to_string(), "test");
        std::fs::write(&snapshot, doc.save()).unwrap();
        assert!(has_recoverable_notebook_state(&snapshot, id).await);
    }

    #[test]
    fn registry_binding_requires_source_file() {
        let temp_dir = TempDir::new().unwrap();
        let source = temp_dir.path().join("moved.ipynb");
        let recovery = temp_dir.path().join("room.recovery");

        assert!(!registry_binding_has_source_file(&source));

        std::fs::write(&source, b"{}").unwrap();
        assert!(registry_binding_has_source_file(&source));

        std::fs::remove_file(&source).unwrap();
        std::fs::write(&recovery, b"journal").unwrap();
        assert!(!registry_binding_has_source_file(&source));
    }

    #[test]
    fn read_only_file_connections_use_viewer_scope() {
        let temp_dir = TempDir::new().unwrap();
        let path = temp_dir.path().join("read-only.ipynb");
        std::fs::write(&path, b"{}").unwrap();
        let original_permissions = std::fs::metadata(&path).unwrap().permissions();
        let mut permissions = original_permissions.clone();
        permissions.set_readonly(true);
        std::fs::set_permissions(&path, permissions).unwrap();

        assert_eq!(
            local_connection_scope_for_path(Some(&path)),
            nteract_identity::ConnectionScope::Viewer
        );
        assert_eq!(
            local_connection_scope_for_path(None),
            nteract_identity::ConnectionScope::Owner
        );

        std::fs::set_permissions(&path, original_permissions).unwrap();
    }

    #[test]
    fn daemon_defaults_preapprove_official_conda_sources() {
        let tmp = tempfile::TempDir::new().unwrap();
        let store = TrustedPackageStore::open(tmp.path().join("trusted.sqlite")).unwrap();
        seed_trusted_defaults(&store);

        let channels = DEFAULT_TRUSTED_CONDA_CHANNELS
            .iter()
            .map(|channel| (*channel).to_string())
            .collect::<Vec<_>>();
        let mut info = crate::trust::TrustInfo {
            status: crate::trust::TrustStatus::Untrusted,
            uv_dependencies: vec![],
            approved_uv_dependencies: vec![],
            conda_dependencies: vec![],
            approved_conda_dependencies: vec![],
            conda_channels: channels.clone(),
            approved_conda_channels: vec![],
            pixi_dependencies: vec![],
            approved_pixi_dependencies: vec![],
            pixi_pypi_dependencies: vec![],
            approved_pixi_pypi_dependencies: vec![],
            pixi_channels: channels.clone(),
            approved_pixi_channels: vec![],
        };

        store.enrich_info(&mut info).unwrap();
        assert_eq!(info.approved_conda_channels, channels);
        assert_eq!(info.approved_pixi_channels, info.pixi_channels);
    }

    #[test]
    fn test_prewarmed_packages_derive_from_kernel_env_base_constants() {
        let mut expected_uv = vec![
            "ipykernel".to_string(),
            "ipywidgets".to_string(),
            "anywidget".to_string(),
            "uv>=0.13.5".to_string(),
            "nbformat".to_string(),
        ];
        if !kernel_env::omit_default_pyarrow() {
            expected_uv.push(kernel_env::uv::PYARROW_SPEC.to_string());
        }
        assert_eq!(uv_prewarmed_packages(&[], false), expected_uv);
        assert_eq!(
            conda_prewarmed_packages(&[], false),
            kernel_env::conda_base_packages()
        );
    }

    #[test]
    fn test_uv_prewarmed_packages_include_required_display_deps() {
        let packages = uv_prewarmed_packages(&[], true);
        assert!(packages.iter().any(|pkg| pkg == "nbformat"));
        let has_pyarrow = packages
            .iter()
            .any(|pkg| pkg == kernel_env::uv::PYARROW_SPEC);
        if kernel_env::omit_default_pyarrow() {
            assert!(!has_pyarrow);
        } else {
            assert!(has_pyarrow);
        }
        for pkg in DEFAULT_DATA_PACKAGES {
            assert!(packages.iter().any(|candidate| candidate == pkg));
        }
    }

    #[test]
    fn test_prewarmed_packages_can_disable_default_data_packages() {
        let packages = uv_prewarmed_packages(&[], false);
        for pkg in DEFAULT_DATA_PACKAGES {
            assert!(!packages.iter().any(|candidate| candidate == pkg));
        }
        assert!(packages.iter().any(|pkg| pkg == "nbformat"));
        let has_pyarrow = packages
            .iter()
            .any(|pkg| pkg == kernel_env::uv::PYARROW_SPEC);
        if kernel_env::omit_default_pyarrow() {
            assert!(!has_pyarrow);
        } else {
            assert!(has_pyarrow);
        }
    }

    #[test]
    fn test_conda_prewarmed_packages_keep_pyarrow_on_windows_arm64() {
        let packages = conda_prewarmed_packages(&[], false);
        assert!(packages
            .iter()
            .any(|pkg| pkg == kernel_env::uv::PYARROW_SPEC));
    }

    /// `DEFAULT_TRUSTED_EXTRA_PACKAGES` are seeded into the allowlist on
    /// daemon start but must NOT prewarm into pool envs. Scipy in
    /// particular pulls BLAS/LAPACK and pushed CI pool builds past the
    /// 150s readiness budget when it accidentally landed in
    /// `DEFAULT_DATA_PACKAGES`. Lock the split so a future edit doesn't
    /// silently regress prewarm cost.
    #[test]
    fn test_trusted_extras_do_not_appear_in_prewarmed_packages() {
        let with_data = uv_prewarmed_packages(&[], true);
        let without_data = uv_prewarmed_packages(&[], false);
        for pkg in DEFAULT_TRUSTED_EXTRA_PACKAGES {
            assert!(
                !with_data.iter().any(|candidate| candidate == pkg),
                "trust-extra {pkg} leaked into uv prewarm (default_data_packages=true)"
            );
            assert!(
                !without_data.iter().any(|candidate| candidate == pkg),
                "trust-extra {pkg} leaked into uv prewarm (default_data_packages=false)"
            );
        }

        let conda_with = conda_prewarmed_packages(&[], true);
        let conda_without = conda_prewarmed_packages(&[], false);
        for pkg in DEFAULT_TRUSTED_EXTRA_PACKAGES {
            assert!(!conda_with.iter().any(|candidate| candidate == pkg));
            assert!(!conda_without.iter().any(|candidate| candidate == pkg));
        }

        let pixi_with = pixi_prewarmed_packages(&[], true);
        let pixi_without = pixi_prewarmed_packages(&[], false);
        for pkg in DEFAULT_TRUSTED_EXTRA_PACKAGES {
            assert!(!pixi_with.iter().any(|candidate| candidate == pkg));
            assert!(!pixi_without.iter().any(|candidate| candidate == pkg));
        }
    }

    #[test]
    fn test_conda_and_pixi_prewarmed_packages_include_pip() {
        let conda = conda_prewarmed_packages(&[], false);
        let pixi = pixi_prewarmed_packages(&[], false);
        assert!(conda.iter().any(|pkg| pkg == "pip"));
        assert!(pixi.iter().any(|pkg| pkg == "pip"));
    }

    #[test]
    fn test_prewarmed_packages_do_not_duplicate_overrides() {
        let packages = conda_prewarmed_packages(
            &[
                "nbformat==5.10.4".to_string(),
                "conda-forge::pyarrow>=15".to_string(),
                "pandas==2.2.3".to_string(),
            ],
            true,
        );
        let pyarrow_count = packages
            .iter()
            .filter_map(|pkg| crate::inline_env::extract_conda_package_name(pkg))
            .filter(|pkg| crate::inline_env::normalize_package_name(pkg) == "pyarrow")
            .count();
        let nbformat_count = packages
            .iter()
            .filter_map(|pkg| crate::inline_env::extract_conda_package_name(pkg))
            .filter(|pkg| crate::inline_env::normalize_package_name(pkg) == "nbformat")
            .count();
        let pandas_count = packages
            .iter()
            .filter_map(|pkg| crate::inline_env::extract_conda_package_name(pkg))
            .filter(|pkg| crate::inline_env::normalize_package_name(pkg) == "pandas")
            .count();
        assert_eq!(pyarrow_count, 1);
        assert_eq!(nbformat_count, 1);
        assert_eq!(pandas_count, 1);
        assert!(!packages.iter().any(|pkg| pkg == "pyarrow>=14"));
        assert!(!packages.iter().any(|pkg| pkg == "nbformat"));
    }

    #[test]
    fn test_conda_prewarmed_packages_does_not_duplicate_direct_ref_pyarrow() {
        let packages = conda_prewarmed_packages(
            &["pyarrow@https://example.invalid/pyarrow.whl".to_string()],
            true,
        );
        let pyarrow_count = packages
            .iter()
            .filter_map(|pkg| crate::inline_env::extract_conda_package_name(pkg))
            .filter(|pkg| crate::inline_env::normalize_package_name(pkg) == "pyarrow")
            .count();
        assert_eq!(pyarrow_count, 1);
        assert!(!packages.iter().any(|pkg| pkg == "pyarrow>=14"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn bind_private_unix_listener_sets_socket_mode_0600() {
        let tmp = TempDir::new().unwrap();
        let socket = tmp.path().join("runtimed.sock");

        prepare_unix_socket_path(&socket).await.unwrap();
        let listener = bind_private_unix_listener(&socket).unwrap();

        let mode = std::fs::symlink_metadata(&socket)
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);

        drop(listener);
    }

    #[cfg(unix)]
    #[test]
    fn owner_private_socket_dir_sets_mode_0700() {
        let tmp = TempDir::new().unwrap();
        let dir = tmp.path().join("daemon");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();

        set_owner_private_dir(&dir).unwrap();

        let mode = std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn remove_stale_socket_removes_socket_files() {
        let tmp = TempDir::new().unwrap();
        let socket = tmp.path().join("runtimed.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        drop(listener);

        remove_stale_socket(&socket).await.unwrap();

        assert!(!socket.exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn remove_stale_socket_refuses_regular_files() {
        let tmp = TempDir::new().unwrap();
        let socket = tmp.path().join("runtimed.sock");
        std::fs::write(&socket, b"not a socket").unwrap();

        let err = remove_stale_socket(&socket).await.unwrap_err();

        assert!(
            err.to_string().contains("refusing to remove non-socket"),
            "unexpected error: {err:#}"
        );
        assert!(socket.exists());
    }

    fn create_test_env(temp_dir: &TempDir, name: &str) -> PooledEnv {
        create_test_env_in(temp_dir.path(), name)
    }

    fn create_test_env_in(parent: &Path, name: &str) -> PooledEnv {
        let venv_path = parent.join(name);
        std::fs::create_dir_all(&venv_path).unwrap();

        #[cfg(windows)]
        let python_path = venv_path.join("Scripts").join("python.exe");
        #[cfg(not(windows))]
        let python_path = venv_path.join("bin").join("python");

        // Create the python file so it "exists"
        if let Some(parent) = python_path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(&python_path, "").unwrap();

        // Create warmup marker so take() accepts this env.
        std::fs::write(venv_path.join(".warmed"), "").unwrap();

        PooledEnv {
            env_type: EnvType::Uv,
            venv_path,
            python_path,
            prewarmed_packages: vec![],
        }
    }

    #[test]
    fn test_pool_new() {
        let pool = Pool::new(3, 3600);
        assert_eq!(pool.target, 3);
        assert_eq!(pool.max_age_secs, 3600);
        assert_eq!(pool.available.len(), 0);
        assert!(pool.retired_available.is_empty());
        assert_eq!(pool.warming, 0);
        assert!(pool.leased_paths.is_empty());
        assert!(pool.retired_paths.is_empty());
    }

    #[test]
    fn test_pool_add_and_take() {
        let temp_dir = TempDir::new().unwrap();
        let mut pool = Pool::new(3, 3600);

        let env = create_test_env(&temp_dir, "test-env");
        pool.add(env.clone());

        assert_eq!(pool.available.len(), 1);

        let (taken, stale) = pool.take();
        assert!(taken.is_some());
        assert_eq!(taken.unwrap().venv_path, env.venv_path);
        assert_eq!(pool.available.len(), 0);
        assert!(pool.leased_paths.contains(&pool_env_root(&env.venv_path)));
        assert!(stale.is_empty());
    }

    #[test]
    fn test_pool_lease_released_on_commit() {
        let temp_dir = TempDir::new().unwrap();
        let mut pool = Pool::new(3, 3600);
        let env = create_test_env(&temp_dir, "runtimed-uv-leased");
        let root = pool_env_root(&env.venv_path);
        pool.add(env.clone());

        let (taken, stale) = pool.take();
        assert!(taken.is_some());
        assert!(stale.is_empty());
        assert!(pool.leased_paths.contains(&root));

        pool.release_lease(&env.venv_path);
        assert!(pool.leased_paths.is_empty());
    }

    #[test]
    fn test_pool_tracked_paths_include_leases() {
        let temp_dir = TempDir::new().unwrap();
        let mut pool = Pool::new(3, 3600);
        let available_env = create_test_env(&temp_dir, "runtimed-uv-available");
        let leased_env = create_test_env(&temp_dir, "runtimed-uv-leased");
        let warming = temp_dir.path().join("runtimed-uv-warming");
        let retired = temp_dir.path().join("runtimed-uv-retired");

        pool.add(available_env.clone());
        pool.add(leased_env.clone());
        pool.register_warming_path(warming.clone());
        pool.retire_path(retired.clone());

        let (taken, stale) = pool.take();
        assert!(taken.is_some());
        assert!(stale.is_empty());

        let tracked = pool.tracked_paths();
        assert!(tracked.contains(&pool_env_root(&available_env.venv_path)));
        assert!(tracked.contains(&pool_env_root(&leased_env.venv_path)));
        assert!(tracked.contains(&warming));
        assert!(tracked.contains(&retired));
    }

    #[test]
    fn test_pool_take_falls_back_to_retired_env_when_available_empty() {
        let temp_dir = TempDir::new().unwrap();
        let mut pool = Pool::new(2, 3600);

        let mut env = create_test_env(&temp_dir, "runtimed-uv-retired");
        env.prewarmed_packages = vec!["ipykernel".into()];
        let root = pool_env_root(&env.venv_path);
        pool.add(env.clone());

        let expected = vec!["ipykernel".to_string(), "pandas".to_string()];
        assert_eq!(pool.retire_mismatched_packages(&expected), 1);
        assert!(pool.available.is_empty());
        assert!(pool.retired_paths.contains(&root));

        let (taken, stale) = pool.take();
        assert!(stale.is_empty());
        assert_eq!(taken.unwrap().venv_path, env.venv_path);
        assert!(pool.retired_paths.is_empty());
        assert!(pool.retired_available.is_empty());
        assert!(pool.leased_paths.contains(&root));
    }

    /// Build a minimal `DaemonConfig` for in-process tests. Pool sizes
    /// are zero so the warming loop doesn't try to create real envs.
    fn lease_test_config(temp_dir: &TempDir) -> DaemonConfig {
        #[cfg(windows)]
        let socket_path = {
            let unique = temp_dir
                .path()
                .file_name()
                .unwrap_or_default()
                .to_string_lossy();
            std::path::PathBuf::from(format!(r"\\.\pipe\runtimed-lease-test-{}", unique))
        };
        #[cfg(not(windows))]
        let socket_path = temp_dir.path().join("test-lease.sock");

        DaemonConfig {
            socket_path,
            cache_dir: temp_dir.path().join("envs"),
            blob_store_dir: temp_dir.path().join("blobs"),
            execution_store_dir: temp_dir.path().join("executions"),
            notebook_docs_dir: temp_dir.path().join("notebook-docs"),
            // Mirror the integration helper: scope the trust DB per-temp-dir
            // so parallel daemon unit tests can't contaminate each other's
            // allowlists through the shared default path.
            trusted_packages_db_path: temp_dir.path().join("trusted-packages.sqlite"),
            notebook_registry_db_path: temp_dir.path().join("notebook-registry.sqlite"),
            uv_pool_size: 0,
            conda_pool_size: 0,
            pixi_pool_size: 0,
            max_age_secs: 3600,
            lock_dir: Some(temp_dir.path().to_path_buf()),
            room_eviction_delay_ms: Some(50),
            use_preferred_blob_port: false,
            settings_json_path: Some(temp_dir.path().join("settings.json")),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn committed_shutdown_stops_new_accept_loop() {
        let temp_dir = TempDir::new().unwrap();
        let config = lease_test_config(&temp_dir);
        #[cfg(unix)]
        let socket_path = config.socket_path.clone();
        let daemon = Daemon::new_for_test(config).unwrap();
        daemon.trigger_shutdown().await.unwrap();

        #[cfg(unix)]
        let server = daemon.run_unix_server(UnixListener::bind(socket_path).unwrap());
        #[cfg(windows)]
        let server = daemon.run_windows_server();
        tokio::time::timeout(std::time::Duration::from_secs(1), server)
            .await
            .expect("accept loop must observe an already committed shutdown")
            .unwrap();
    }

    #[tokio::test]
    async fn registered_shutdown_wait_observes_later_commit() {
        let temp_dir = TempDir::new().unwrap();
        let daemon = Daemon::new_for_test(lease_test_config(&temp_dir)).unwrap();
        let mut waiting = Box::pin(daemon.wait_for_shutdown());
        assert!(futures::poll!(&mut waiting).is_pending());
        daemon.trigger_shutdown().await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(1), waiting)
            .await
            .expect("registered waiter must observe committed shutdown");
    }

    #[tokio::test]
    async fn shutdown_wait_ignores_preparation_and_uncommitted_wakeup() {
        let temp_dir = TempDir::new().unwrap();
        let daemon = Daemon::new_for_test(lease_test_config(&temp_dir)).unwrap();
        daemon
            .shutdown_preparing
            .store(true, std::sync::atomic::Ordering::Release);
        let mut waiting = Box::pin(daemon.wait_for_shutdown());
        assert!(futures::poll!(&mut waiting).is_pending());
        let error = daemon.trigger_shutdown().await.unwrap_err();
        assert!(error.to_string().contains("already preparing"));
        daemon.shutdown_notify.notify_waiters();
        assert!(futures::poll!(&mut waiting).is_pending());
        daemon
            .shutdown_preparing
            .store(false, std::sync::atomic::Ordering::Release);
        daemon.trigger_shutdown().await.unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(1), waiting)
            .await
            .expect("waiter must remain usable after rejected preparation");
    }

    #[tokio::test]
    async fn shutdown_wait_remains_live_after_durability_refusal() {
        let temp_dir = TempDir::new().unwrap();
        let config = lease_test_config(&temp_dir);
        let room = Arc::new(crate::notebook_sync_server::NotebookRoom::new_fresh(
            uuid::Uuid::new_v4(),
            None,
            &config.notebook_docs_dir,
            Arc::new(BlobStore::new(config.blob_store_dir.clone())),
            true,
        ));
        room.durability.mark_degraded(
            crate::notebook_sync_server::durability::DegradationKind::DurabilityBoundary,
            "injected shutdown refusal",
        );
        let daemon = Daemon::new_for_test(config).unwrap();
        let outcome = daemon
            .notebook_rooms
            .insert_or_get(room.id, room.clone(), None)
            .await
            .unwrap();
        let (_, reservation) = outcome.into_parts();
        drop(reservation);
        let mut waiting = Box::pin(daemon.wait_for_shutdown());
        assert!(futures::poll!(&mut waiting).is_pending());
        daemon.trigger_shutdown().await.unwrap_err();
        assert!(futures::poll!(&mut waiting).is_pending());
        assert!(daemon.notebook_rooms.peek_uuid(room.id).await.is_some());
        assert!(!daemon
            .shutdown_preparing
            .load(std::sync::atomic::Ordering::Acquire));
    }

    async fn write_ready_recovery_with_peer_edit(
        config: &DaemonConfig,
        canonical_path: &Path,
        notebook_id: uuid::Uuid,
    ) -> crate::notebook_sync_server::recovery::RecoveryManifest {
        let source = br#"{"nbformat":4,"nbformat_minor":5,"metadata":{},"cells":[{"id":"disk-cell","cell_type":"code","metadata":{},"execution_count":null,"outputs":[],"source":["disk_value = 1\n"]}]}"#;
        tokio::fs::write(canonical_path, source).await.unwrap();
        let blob_store = Arc::new(BlobStore::new(config.blob_store_dir.clone()));
        let room = crate::notebook_sync_server::NotebookRoom::new_fresh(
            notebook_id,
            Some(canonical_path.to_path_buf()),
            &config.notebook_docs_dir,
            blob_store,
            false,
        );

        let (staged_snapshot, staged_heads, staged_change_hashes) = {
            let mut doc = room.doc.write().await;
            let baseline = doc.get_heads();
            doc.add_cell(0, "disk-cell", "code").unwrap();
            doc.update_source("disk-cell", "disk_value = 1\n").unwrap();
            let staged_change_hashes = doc
                .doc_mut()
                .get_changes(&baseline)
                .iter()
                .map(|change| change.hash().0)
                .collect::<Vec<_>>();
            let staged_heads = doc.get_heads().iter().map(|head| head.0).collect();
            (doc.save(), staged_heads, staged_change_hashes)
        };
        room.durability
            .commit_staged_source(
                &staged_snapshot,
                staged_heads,
                1,
                crate::notebook_sync_server::recovery::source_fingerprint(source),
                staged_change_hashes,
            )
            .unwrap();
        room.durability.commit_source_ready(1).unwrap();

        let peer_changes = {
            let mut doc = room.doc.write().await;
            let baseline = doc.get_heads();
            doc.update_source("disk-cell", "peer_acknowledged = 2")
                .unwrap();
            doc.doc_mut()
                .get_changes(&baseline)
                .into_iter()
                .collect::<Vec<_>>()
        };
        room.durability
            .commit_peer_changes(
                crate::notebook_sync_server::AdmittedNotebookChanges::for_test(peer_changes),
            )
            .unwrap();
        room.durability.manifest()
    }

    async fn reopen_recovered_room(
        daemon: &Arc<Daemon>,
        canonical_path: &Path,
        expected: &crate::notebook_sync_server::recovery::RecoveryManifest,
    ) {
        let resolved_id = daemon
            .resolve_file_notebook_id(canonical_path)
            .await
            .expect("journal identity discovery should succeed");
        assert_eq!(resolved_id, expected.notebook_id);

        let (room, _guard) = crate::notebook_sync_server::get_or_create_room_result(
            &daemon.notebook_rooms,
            resolved_id,
            crate::notebook_sync_server::RoomCreationOptions {
                path: Some(canonical_path.to_path_buf()),
                initial_load_execution_store_dir: Some(&daemon.config.execution_store_dir),
                docs_dir: &daemon.config.notebook_docs_dir,
                blob_store: daemon.blob_store.clone(),
                ephemeral: false,
                trusted_packages: daemon.trusted_packages.clone(),
            },
        )
        .await
        .unwrap();

        assert_eq!(room.id, expected.notebook_id);
        assert_eq!(
            room.durability.manifest().durable_heads,
            expected.durable_heads
        );
        assert_eq!(
            room.doc
                .read()
                .await
                .get_cell_source("disk-cell")
                .as_deref(),
            Some("peer_acknowledged = 2")
        );
    }

    #[tokio::test]
    async fn restart_recovers_acknowledged_peer_heads_after_registry_mapping_is_lost() {
        let temp_dir = TempDir::new().unwrap();
        let config = lease_test_config(&temp_dir);
        let notebook_path = temp_dir.path().join("registry-lost.ipynb");
        tokio::fs::write(&notebook_path, b"{}").await.unwrap();
        let canonical_path = tokio::fs::canonicalize(&notebook_path).await.unwrap();
        let notebook_id = uuid::Uuid::new_v4();

        let first_daemon = Daemon::new_for_test(config.clone()).unwrap();
        first_daemon.notebook_registry.record(
            &canonical_path,
            notebook_id,
            &chrono::Utc::now().to_rfc3339(),
        );
        let expected =
            write_ready_recovery_with_peer_edit(&config, &canonical_path, notebook_id).await;
        first_daemon.notebook_registry.forget(&canonical_path);
        drop(first_daemon);

        let restarted = Daemon::new_for_test(config).unwrap();
        assert_eq!(restarted.notebook_registry.lookup(&canonical_path), None);
        reopen_recovered_room(&restarted, &canonical_path, &expected).await;
        assert_eq!(
            restarted.notebook_registry.lookup(&canonical_path),
            Some(notebook_id),
            "journal discovery should repair the auxiliary path registry"
        );
    }

    #[tokio::test]
    async fn restart_recovers_acknowledged_peer_heads_with_unavailable_registry() {
        let temp_dir = TempDir::new().unwrap();
        let mut config = lease_test_config(&temp_dir);
        let notebook_path = temp_dir.path().join("registry-unavailable.ipynb");
        tokio::fs::write(&notebook_path, b"{}").await.unwrap();
        let canonical_path = tokio::fs::canonicalize(&notebook_path).await.unwrap();
        let notebook_id = uuid::Uuid::new_v4();
        let expected =
            write_ready_recovery_with_peer_edit(&config, &canonical_path, notebook_id).await;

        let blocked_parent = temp_dir.path().join("registry-parent-is-a-file");
        std::fs::write(&blocked_parent, b"not a directory").unwrap();
        config.notebook_registry_db_path = blocked_parent.join("registry.sqlite");
        let restarted = Daemon::new_for_test(config).unwrap();
        assert!(restarted.notebook_registry.unavailable_reason().is_some());
        reopen_recovered_room(&restarted, &canonical_path, &expected).await;
    }

    #[tokio::test]
    async fn resident_room_reaper_waits_for_initial_materialization() {
        let temp_dir = TempDir::new().unwrap();
        let config = lease_test_config(&temp_dir);
        let docs_dir = config.notebook_docs_dir.clone();
        let daemon = Daemon::new_for_test(config).unwrap();
        let uuid = uuid::Uuid::new_v4();
        let room = Arc::new(crate::notebook_sync_server::NotebookRoom::new_fresh(
            uuid,
            None,
            &docs_dir,
            daemon.blob_store.clone(),
            true,
        ));
        room.initial_load.mark_required();
        room.connections
            .last_kernel_torn_down_at
            .store(1, std::sync::atomic::Ordering::Relaxed);
        let outcome = daemon
            .notebook_rooms
            .insert_or_get(uuid, room.clone(), None)
            .await
            .unwrap();
        let (_, reservation) = outcome.into_parts();
        drop(reservation);

        daemon.ghost_room_reaper_sweep_with_cap(0, 0).await;
        assert!(
            daemon.notebook_rooms.peek_uuid(uuid).await.is_some(),
            "peerless room must remain resident while its source is active"
        );

        let start = room.initial_load.begin();
        let crate::notebook_sync_server::RoomInitialLoadStart::Started { generation } = start
        else {
            panic!("pending source should be claimable");
        };
        let projection = Arc::new(
            crate::notebook_sync_server::build_live_notebook_projection_for_generation(
                &room, generation,
            )
            .await
            .unwrap(),
        );
        assert!(room.lifecycle.publish_recovered_projection_ready(
            generation,
            projection,
            Vec::new(),
        ));
        assert!(room.initial_load.complete_ready(generation, 0));

        daemon.ghost_room_reaper_sweep_with_cap(0, 0).await;
        assert!(
            daemon.notebook_rooms.peek_uuid(uuid).await.is_none(),
            "settled peerless room should become eligible for eviction"
        );
    }

    #[tokio::test]
    async fn clean_shutdown_timeout_leaves_active_source_and_journal_commits_live() {
        let temp_dir = TempDir::new().unwrap();
        let config = lease_test_config(&temp_dir);
        let docs_dir = config.notebook_docs_dir.clone();
        let daemon = Daemon::new_for_test(config).unwrap();
        let room = Arc::new(crate::notebook_sync_server::NotebookRoom::new_fresh(
            uuid::Uuid::new_v4(),
            None,
            &docs_dir,
            daemon.blob_store.clone(),
            true,
        ));
        room.initial_load.mark_required();
        let start = room.initial_load.begin();
        assert!(matches!(
            start,
            crate::notebook_sync_server::RoomInitialLoadStart::Started { .. }
        ));

        let error = Daemon::await_room_durability_on_shutdown_with_source_timeout(
            &room,
            std::time::Duration::from_millis(1),
        )
        .await
        .expect_err("an active source generation must block the shutdown cut");
        assert!(matches!(
            error,
            crate::notebook_sync_server::durability::RoomDurabilityError::TimedOut
        ));
        assert!(room.is_loading());
        assert!(!room.durability.status().is_degraded());
        assert!(!matches!(
            room.lifecycle.availability(),
            crate::notebook_sync_server::RoomAvailability::Degraded(_)
        ));

        let (snapshot, heads) = {
            let mut doc = room.doc.write().await;
            let heads = doc.get_heads();
            (doc.save(), heads.into_iter().map(|head| head.0).collect())
        };
        room.durability
            .commit_snapshot(
                &snapshot,
                heads,
                crate::notebook_sync_server::durability::DurableMutation::Daemon,
            )
            .expect("timed-out shutdown must not freeze later journal commits");
    }

    #[tokio::test]
    async fn resident_room_reaper_durable_wait_failure_degrades_and_never_evicts() {
        let temp_dir = TempDir::new().unwrap();
        let config = lease_test_config(&temp_dir);
        let docs_dir = config.notebook_docs_dir.clone();
        let daemon = Daemon::new_for_test(config).unwrap();
        let uuid = uuid::Uuid::new_v4();
        let room = Arc::new(crate::notebook_sync_server::NotebookRoom::new_fresh(
            uuid,
            None,
            &docs_dir,
            daemon.blob_store.clone(),
            true,
        ));
        let required_heads = {
            let mut doc = room.doc.write().await;
            doc.get_heads()
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
        };

        // Model an asynchronous journal failure discovered by the causal
        // head barrier, after candidate selection and snapshot commit.
        room.durability.mark_degraded(
            crate::notebook_sync_server::durability::DegradationKind::DurabilityBoundary,
            "injected durable wait failure",
        );
        Daemon::await_reaper_durability(
            &room,
            &required_heads,
            std::time::Duration::from_millis(10),
        )
        .await
        .expect_err("a degraded journal must fail the reaper barrier");

        assert!(matches!(
            room.lifecycle.availability(),
            crate::notebook_sync_server::RoomAvailability::Degraded(_)
        ));
        assert!(matches!(
            room.state
                .read(|state| state.read_state())
                .unwrap()
                .file_checkpoint
                .source_issue,
            Some(runtime_doc::FileSourceIssue::Degraded { .. })
        ));

        room.connections
            .last_kernel_torn_down_at
            .store(1, std::sync::atomic::Ordering::Relaxed);
        let outcome = daemon
            .notebook_rooms
            .insert_or_get(uuid, room.clone(), None)
            .await
            .unwrap();
        let (_, reservation) = outcome.into_parts();
        drop(reservation);

        daemon.ghost_room_reaper_sweep_with_cap(0, 0).await;
        daemon.ghost_room_reaper_sweep_with_cap(0, 0).await;
        assert!(
            daemon.notebook_rooms.peek_uuid(uuid).await.is_some(),
            "later sweeps must retain a room after its durability barrier fails"
        );
    }

    #[tokio::test]
    async fn resident_room_reaper_allows_durable_lifecycle_only_degradation() {
        let temp_dir = TempDir::new().unwrap();
        let config = lease_test_config(&temp_dir);
        let docs_dir = config.notebook_docs_dir.clone();
        let daemon = Daemon::new_for_test(config).unwrap();
        let uuid = uuid::Uuid::new_v4();
        let room = Arc::new(crate::notebook_sync_server::NotebookRoom::new_fresh(
            uuid,
            None,
            &docs_dir,
            daemon.blob_store.clone(),
            true,
        ));
        let heads = {
            let mut doc = room.doc.write().await;
            doc.get_heads()
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
        };
        room.lifecycle
            .mark_degraded("injected lifecycle degradation".to_string(), heads, true);
        assert!(
            !room.durability.status().is_degraded(),
            "test must isolate the lifecycle-axis guard"
        );
        room.connections
            .last_kernel_torn_down_at
            .store(1, std::sync::atomic::Ordering::Relaxed);
        let outcome = daemon
            .notebook_rooms
            .insert_or_get(uuid, room.clone(), None)
            .await
            .unwrap();
        let (_, reservation) = outcome.into_parts();
        drop(reservation);

        daemon.ghost_room_reaper_sweep_with_cap(0, 0).await;
        assert!(
            daemon.notebook_rooms.peek_uuid(uuid).await.is_none(),
            "a lifecycle-only failure with durable heads can be reconstructed after reaping"
        );
        assert!(!room.durability.status().is_degraded());
    }

    #[tokio::test]
    async fn clean_shutdown_durability_failure_keeps_registry_and_returns_error() {
        let temp_dir = TempDir::new().unwrap();
        let config = lease_test_config(&temp_dir);
        let docs_dir = config.notebook_docs_dir.clone();
        let daemon = Daemon::new_for_test(config).unwrap();
        let uuid = uuid::Uuid::new_v4();
        let notebook_path = temp_dir.path().join("shutdown-failure.ipynb");
        std::fs::write(
            &notebook_path,
            br#"{"cells":[],"metadata":{},"nbformat":4,"nbformat_minor":5}"#,
        )
        .unwrap();
        let room = Arc::new(crate::notebook_sync_server::NotebookRoom::new_fresh(
            uuid,
            Some(notebook_path.clone()),
            &docs_dir,
            daemon.blob_store.clone(),
            false,
        ));
        let journal_path = room
            .durability
            .journal()
            .expect("file-backed room has a recovery journal")
            .path()
            .to_path_buf();
        std::fs::create_dir_all(&journal_path).unwrap();
        let outcome = daemon
            .notebook_rooms
            .insert_or_get(uuid, room.clone(), Some(&notebook_path))
            .await
            .unwrap();
        let (_, reservation) = outcome.into_parts();
        drop(reservation);

        let error = daemon
            .shutdown_notebook_rooms()
            .await
            .expect_err("journal failure must make clean shutdown fail");
        assert!(
            error.to_string().contains("clean shutdown retained 1 room"),
            "unexpected shutdown error: {error:#}"
        );
        assert_eq!(daemon.notebook_rooms.len().await, 1);
        assert!(daemon.notebook_rooms.peek_uuid(uuid).await.is_some());
        assert!(room.durability.status().is_degraded());
        assert!(matches!(
            room.lifecycle.availability(),
            crate::notebook_sync_server::RoomAvailability::Degraded(_)
        ));
        assert!(matches!(
            room.state
                .read(|state| state.read_state())
                .unwrap()
                .file_checkpoint
                .source_issue,
            Some(runtime_doc::FileSourceIssue::Degraded { .. })
        ));

        // A failed shutdown transaction must reopen the publication and
        // commit gates. Otherwise one disk fault permanently bricks every
        // later attach even though the daemon explicitly remains available
        // for reconciliation.
        let second_uuid = uuid::Uuid::new_v4();
        let second_room = Arc::new(crate::notebook_sync_server::NotebookRoom::new_fresh(
            second_uuid,
            None,
            &docs_dir,
            daemon.blob_store.clone(),
            true,
        ));
        let outcome = daemon
            .notebook_rooms
            .insert_or_get(second_uuid, second_room, None)
            .await
            .expect("failed shutdown must thaw room publication");
        let (_, reservation) = outcome.into_parts();
        drop(reservation);
        assert_eq!(daemon.notebook_rooms.len().await, 2);

        // Repairing the injected filesystem fault alone is not an implicit
        // reconciliation decision. A later shutdown still cannot evict the
        // degraded room until its lifecycle and durability state are cleared
        // explicitly.
        std::fs::remove_dir_all(&journal_path).unwrap();
        daemon
            .shutdown_notebook_rooms()
            .await
            .expect_err("a later shutdown must retain the degraded room");
        assert_eq!(
            daemon.notebook_rooms.len().await,
            2,
            "the degraded recovery room and later publication must both remain resident"
        );
    }

    /// A source conflict with a healthy recovery journal is durable recovery
    /// evidence, not a storage failure. Clean shutdown must release the room
    /// instead of pinning the daemon alive until the conflict is reconciled
    /// (issue #4062).
    #[tokio::test]
    async fn clean_shutdown_releases_room_with_healthy_journal_source_conflict() {
        let temp_dir = TempDir::new().unwrap();
        let config = lease_test_config(&temp_dir);
        let docs_dir = config.notebook_docs_dir.clone();
        let daemon = Daemon::new_for_test(config).unwrap();
        let uuid = uuid::Uuid::new_v4();
        let notebook_path = temp_dir.path().join("source-conflict.ipynb");
        std::fs::write(
            &notebook_path,
            br#"{"cells":[],"metadata":{},"nbformat":4,"nbformat_minor":5}"#,
        )
        .unwrap();
        let room = Arc::new(crate::notebook_sync_server::NotebookRoom::new_fresh(
            uuid,
            Some(notebook_path.clone()),
            &docs_dir,
            daemon.blob_store.clone(),
            false,
        ));

        // Journal the exact live heads first so the shutdown barrier lands on
        // the already-durable path with the conflict marker still set. This is
        // the incident shape: an idle conflicted room with nothing left to
        // commit.
        let (snapshot, heads, encoded_heads) = {
            let mut doc = room.doc.write().await;
            let heads = doc.get_heads();
            let encoded = heads.iter().map(ToString::to_string).collect::<Vec<_>>();
            let raw = heads.iter().map(|head| head.0).collect::<Vec<_>>();
            (doc.save(), raw, encoded)
        };
        room.durability
            .commit_snapshot(
                &snapshot,
                heads,
                crate::notebook_sync_server::durability::DurableMutation::Daemon,
            )
            .unwrap();

        let reason = format!(
            "source_conflict: {} changed on disk while journal heads were not exported; both versions were preserved",
            notebook_path.display()
        );
        room.durability.mark_degraded(
            crate::notebook_sync_server::durability::DegradationKind::SourceState,
            reason.clone(),
        );
        room.lifecycle.mark_source_conflict(reason, encoded_heads);
        assert!(room.durability.status().is_degraded());
        assert!(!Daemon::room_requires_durability_repair(&room));

        let outcome = daemon
            .notebook_rooms
            .insert_or_get(uuid, room.clone(), Some(&notebook_path))
            .await
            .unwrap();
        let (_, reservation) = outcome.into_parts();
        drop(reservation);

        daemon
            .shutdown_notebook_rooms()
            .await
            .expect("a healthy-journal source conflict must not block clean shutdown");
        assert_eq!(
            daemon.notebook_rooms.len().await,
            0,
            "the conflicted room must be released with the rest of the registry"
        );
    }

    /// A durability-boundary failure is the case the repair gate exists for:
    /// the room must stay resident and clean shutdown must report it.
    #[tokio::test]
    async fn clean_shutdown_retains_room_with_durability_boundary_failure() {
        let temp_dir = TempDir::new().unwrap();
        let config = lease_test_config(&temp_dir);
        let docs_dir = config.notebook_docs_dir.clone();
        let daemon = Daemon::new_for_test(config).unwrap();
        let uuid = uuid::Uuid::new_v4();
        let room = Arc::new(crate::notebook_sync_server::NotebookRoom::new_fresh(
            uuid,
            None,
            &docs_dir,
            daemon.blob_store.clone(),
            true,
        ));
        room.durability.mark_degraded(
            crate::notebook_sync_server::durability::DegradationKind::DurabilityBoundary,
            "injected journal failure",
        );
        assert!(Daemon::room_requires_durability_repair(&room));

        let outcome = daemon
            .notebook_rooms
            .insert_or_get(uuid, room.clone(), None)
            .await
            .unwrap();
        let (_, reservation) = outcome.into_parts();
        drop(reservation);

        let error = daemon
            .shutdown_notebook_rooms()
            .await
            .expect_err("a failed durability boundary must block clean shutdown");
        assert!(
            error.to_string().contains("clean shutdown retained 1 room"),
            "unexpected shutdown error: {error:#}"
        );
        assert_eq!(daemon.notebook_rooms.len().await, 1);
        assert!(daemon.notebook_rooms.peek_uuid(uuid).await.is_some());
        assert!(room.durability.status().requires_durability_repair());
    }

    /// The other half of the #4062 contract: releasing a healthy-journal
    /// source-conflict room on clean shutdown is only safe because disk plus
    /// journal reconstruct the same Degraded lifecycle on reopen. The
    /// conflict must surface again, not silently clear.
    #[tokio::test]
    async fn reopen_after_clean_shutdown_rehydrates_source_conflict() {
        let temp_dir = TempDir::new().unwrap();
        let config = lease_test_config(&temp_dir);
        let notebook_path = temp_dir.path().join("reopen-conflict.ipynb");
        std::fs::write(&notebook_path, b"{}").unwrap();
        let canonical_path = std::fs::canonicalize(&notebook_path).unwrap();
        let notebook_id = uuid::Uuid::new_v4();

        let daemon = Daemon::new_for_test(config.clone()).unwrap();
        daemon.notebook_registry.record(
            &canonical_path,
            notebook_id,
            &chrono::Utc::now().to_rfc3339(),
        );
        let manifest =
            write_ready_recovery_with_peer_edit(&config, &canonical_path, notebook_id).await;
        assert_ne!(
            manifest.durable_heads, manifest.exported_heads,
            "the journal must hold peer heads that were never exported to disk"
        );

        // External edit while journal heads were not exported: disk no
        // longer matches the journal's staged source fingerprint.
        std::fs::write(
            &canonical_path,
            br#"{"nbformat":4,"nbformat_minor":5,"metadata":{},"cells":[{"id":"disk-cell","cell_type":"code","metadata":{},"execution_count":null,"outputs":[],"source":["external_edit = 3\n"]}]}"#,
        )
        .unwrap();

        // First open surfaces the conflict as a lifecycle degradation over a
        // healthy journal.
        {
            let (room, _guard) = crate::notebook_sync_server::get_or_create_room_result(
                &daemon.notebook_rooms,
                notebook_id,
                crate::notebook_sync_server::RoomCreationOptions {
                    path: Some(canonical_path.clone()),
                    initial_load_execution_store_dir: Some(&daemon.config.execution_store_dir),
                    docs_dir: &daemon.config.notebook_docs_dir,
                    blob_store: daemon.blob_store.clone(),
                    ephemeral: false,
                    trusted_packages: daemon.trusted_packages.clone(),
                },
            )
            .await
            .unwrap();
            assert!(matches!(
                room.lifecycle.availability(),
                crate::notebook_sync_server::RoomAvailability::Degraded(_)
            ));
            assert!(!Daemon::room_requires_durability_repair(&room));
        }

        daemon
            .shutdown_notebook_rooms()
            .await
            .expect("a healthy-journal source conflict must not block clean shutdown");
        assert_eq!(daemon.notebook_rooms.len().await, 0);
        drop(daemon);

        // Re-create the daemon over the same cache dir and reopen: the
        // conflict must be reconstructed from disk plus journal.
        let restarted = Daemon::new_for_test(config).unwrap();
        let resolved = restarted
            .resolve_file_notebook_id(&canonical_path)
            .await
            .expect("journal identity discovery should survive the restart");
        assert_eq!(resolved, notebook_id);
        let (room, _guard) = crate::notebook_sync_server::get_or_create_room_result(
            &restarted.notebook_rooms,
            resolved,
            crate::notebook_sync_server::RoomCreationOptions {
                path: Some(canonical_path.clone()),
                initial_load_execution_store_dir: Some(&restarted.config.execution_store_dir),
                docs_dir: &restarted.config.notebook_docs_dir,
                blob_store: restarted.blob_store.clone(),
                ephemeral: false,
                trusted_packages: restarted.trusted_packages.clone(),
            },
        )
        .await
        .unwrap();

        let crate::notebook_sync_server::RoomAvailability::Degraded(status) =
            room.lifecycle.availability()
        else {
            panic!("reopen must reconstruct the Degraded lifecycle, not clear the conflict");
        };
        let reason = status
            .reason
            .expect("rehydrated degradation must carry its reason");
        assert!(
            reason.contains("source_conflict"),
            "unexpected rehydrated reason: {reason}"
        );
        let error = room
            .lifecycle
            .source_state()
            .status()
            .error
            .clone()
            .expect("rehydrated source axis must carry the structured error");
        assert_eq!(error.code, "source_conflict");
        assert!(
            !room.durability.status().requires_durability_repair(),
            "a rehydrated source conflict must stay reapable and shutdown-releasable"
        );
    }

    #[test]
    fn legacy_settings_doc_path_tracks_settings_json_override() {
        let temp_dir = TempDir::new().unwrap();
        let settings_json = temp_dir.path().join("isolated").join("settings.json");
        let config = DaemonConfig {
            settings_json_path: Some(settings_json.clone()),
            ..Default::default()
        };

        assert_eq!(
            legacy_settings_doc_path(&config),
            settings_json.with_file_name("settings.automerge")
        );
    }

    #[tokio::test]
    async fn host_telemetry_pool_eof_malformed_and_transient_release_owners() {
        let temp_dir = TempDir::new().unwrap();
        let daemon = Daemon::new_for_test(lease_test_config(&temp_dir)).unwrap();
        let request = Request::RegisterHostTelemetry {
            host_id: "test-editor".into(),
            source: runtimed_client::telemetry::HostTelemetrySource::App,
            allowed: false,
        };
        for malformed in [false, true, false] {
            let (mut client, server) = tokio::io::duplex(4096);
            let task = tokio::spawn(daemon.clone().handle_pool_connection(server));
            connection::send_json_frame(&mut client, &Request::GetDaemonInfo)
                .await
                .unwrap();
            assert!(matches!(
                connection::recv_json_frame::<_, Response>(&mut client)
                    .await
                    .unwrap(),
                Some(Response::DaemonInfo {
                    host_telemetry: true,
                    ..
                })
            ));
            connection::send_json_frame(&mut client, &request)
                .await
                .unwrap();
            assert!(matches!(
                connection::recv_json_frame::<_, Response>(&mut client)
                    .await
                    .unwrap(),
                Some(Response::HostTelemetryAck)
            ));
            if malformed {
                connection::send_json_frame(
                    &mut client,
                    &serde_json::json!({"type":"invalid-test-request"}),
                )
                .await
                .unwrap();
            }
            drop(client);
            let result = task.await.unwrap();
            assert_eq!(result.is_err(), malformed);
        }
        assert!(matches!(
            daemon.clone().handle_request(request).await,
            Response::Error { .. }
        ));
    }

    #[tokio::test]
    async fn update_settings_json_persists_refreshes_doc_and_broadcasts() {
        let temp_dir = TempDir::new().unwrap();
        let daemon = Daemon::new_for_test(lease_test_config(&temp_dir)).unwrap();
        let mut settings_rx = daemon.settings_changed.subscribe();

        let outcome = daemon
            .update_settings_json(|settings| {
                settings.theme = crate::settings_doc::ThemeMode::Dark;
                "mutated"
            })
            .await
            .unwrap();

        assert_eq!(outcome.value, "mutated");
        assert!(outcome.changed);
        assert_eq!(outcome.settings.theme, crate::settings_doc::ThemeMode::Dark);

        let saved = crate::settings_doc::read_synced_settings_json(
            &daemon.config.resolved_settings_json_path(),
        )
        .unwrap();
        assert_eq!(saved.theme, crate::settings_doc::ThemeMode::Dark);
        assert_eq!(
            daemon.settings.read().await.get_all().theme,
            crate::settings_doc::ThemeMode::Dark
        );
        tokio::time::timeout(std::time::Duration::from_secs(1), settings_rx.recv())
            .await
            .expect("settings_changed should broadcast")
            .expect("settings_changed channel should stay open");
    }

    #[tokio::test]
    async fn update_settings_json_noop_does_not_broadcast() {
        let temp_dir = TempDir::new().unwrap();
        let daemon = Daemon::new_for_test(lease_test_config(&temp_dir)).unwrap();
        let mut settings_rx = daemon.settings_changed.subscribe();

        let outcome = daemon.update_settings_json(|_| ()).await.unwrap();

        assert!(!outcome.changed);
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(100), settings_rx.recv())
                .await
                .is_err(),
            "no-op settings updates must not broadcast"
        );
    }

    #[tokio::test]
    async fn update_settings_json_invalid_json_is_not_overwritten() {
        let temp_dir = TempDir::new().unwrap();
        let daemon = Daemon::new_for_test(lease_test_config(&temp_dir)).unwrap();
        let settings_json_path = daemon.config.resolved_settings_json_path();
        std::fs::write(&settings_json_path, "{ invalid json").unwrap();

        let result = daemon
            .update_settings_json(|settings| {
                settings.theme = crate::settings_doc::ThemeMode::Dark;
            })
            .await;

        assert!(result.is_err());
        assert_eq!(
            std::fs::read_to_string(&settings_json_path).unwrap(),
            "{ invalid json"
        );
        assert_ne!(
            daemon.settings.read().await.get_all().theme,
            crate::settings_doc::ThemeMode::Dark
        );
    }

    /// Plant a fake pool env on disk under `cache_dir` and register it in
    /// the UV pool's `available` queue so a subsequent `take_uv_env`
    /// returns it.
    fn plant_uv_pool_env(daemon: &Arc<Daemon>, name: &str) -> PathBuf {
        let venv_path = daemon.config.cache_dir.join(name);
        std::fs::create_dir_all(&venv_path).unwrap();
        std::fs::write(venv_path.join(".warmed"), "").unwrap();
        #[cfg(windows)]
        let python_path = venv_path.join("Scripts").join("python.exe");
        #[cfg(not(windows))]
        let python_path = venv_path.join("bin").join("python");
        std::fs::create_dir_all(python_path.parent().unwrap()).unwrap();
        std::fs::write(&python_path, "").unwrap();
        let env = PooledEnv {
            env_type: EnvType::Uv,
            venv_path: venv_path.clone(),
            python_path,
            prewarmed_packages: vec![],
        };
        // Use try_lock + plain blocking_write isn't available; we're
        // already in a tokio test, but this helper is sync. Spin a
        // futures::executor block to push the env in. Simpler: use the
        // pool's std::sync::Mutex... but the Pool is wrapped in a
        // tokio::sync::Mutex. Block on the lock via a current-thread
        // runtime borrow.
        tokio::task::block_in_place(|| {
            tokio::runtime::Handle::current().block_on(async {
                daemon.uv_pool.lock().await.add(env);
            });
        });
        venv_path
    }

    /// Bug-repro test for the orphan GC race that motivated the lease set.
    ///
    /// Without the lease tracking, an env taken via `take_uv_env` lives in
    /// neither `available` nor `runtime_agent_env_path` until the launch
    /// flow records it. A concurrent `sweep_orphan_pool_envs` pass during
    /// that window deletes the env directory out from under the in-flight
    /// launch. The lease set protects taken-but-not-yet-attached envs by
    /// keeping them in `Pool::tracked_paths`.
    ///
    /// This test would FAIL on `main` prior to #2403 and on any future
    /// refactor that drops `leased_paths` from `tracked_paths`.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn leased_env_survives_orphan_sweep() {
        let temp_dir = TempDir::new().unwrap();
        let daemon = Daemon::new_for_test(lease_test_config(&temp_dir)).unwrap();
        let venv_path = plant_uv_pool_env(&daemon, "runtimed-uv-leased-test");

        // Take the env: it leaves `available` and enters `leased_paths`.
        let (env, guard) = daemon
            .take_uv_env()
            .await
            .expect("take_uv_env returned None");
        assert_eq!(env.venv_path, venv_path);
        assert!(
            !daemon
                .uv_pool
                .lock()
                .await
                .available
                .iter()
                .any(|e| e.env.venv_path == venv_path),
            "env should have left available after take"
        );

        // Run the same sweep `env_gc_loop` would. No room records this
        // env as runtime_agent_env_path, so only the lease protects it.
        let in_use = std::collections::HashSet::new();
        let deleted = daemon.sweep_orphan_pool_envs(&in_use).await;
        assert_eq!(
            deleted, 0,
            "leased env must not be swept while the guard is alive"
        );
        assert!(
            venv_path.exists(),
            "leased env directory should still exist on disk"
        );
        // Suppress unused warning — env value isn't read past the
        // existence check above.
        let _ = env;

        // Release the lease via the explicit failure path. The directory
        // is removed and the lease is no longer in `tracked_paths`.
        guard.release_and_delete().await;
        assert!(
            !venv_path.exists(),
            "release_and_delete should remove the env directory"
        );
        assert!(
            !daemon
                .uv_pool
                .lock()
                .await
                .leased_paths
                .contains(&venv_path),
            "lease should be released from leased_paths"
        );
    }

    /// Drop without `transfer_to_runtime` / `release_and_delete` releases
    /// the lease (no longer protects the directory) but does NOT delete
    /// the directory. Forgetting to commit must not destroy a working
    /// env; orphan GC will collect it once nothing protects it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dropped_lease_releases_but_does_not_delete() {
        let temp_dir = TempDir::new().unwrap();
        let daemon = Daemon::new_for_test(lease_test_config(&temp_dir)).unwrap();
        let venv_path = plant_uv_pool_env(&daemon, "runtimed-uv-drop-test");

        {
            let (_env, _guard) = daemon
                .take_uv_env()
                .await
                .expect("take_uv_env returned None");
            assert!(daemon
                .uv_pool
                .lock()
                .await
                .leased_paths
                .contains(&venv_path));
            // Guard drops at end of scope without explicit release.
        }

        // Drop spawns the release; give it a tick to run. Use tokio yield
        // + a short loop so this stays robust without arbitrary sleeps.
        for _ in 0..50 {
            if !daemon
                .uv_pool
                .lock()
                .await
                .leased_paths
                .contains(&venv_path)
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert!(
            !daemon
                .uv_pool
                .lock()
                .await
                .leased_paths
                .contains(&venv_path),
            "Drop must release the lease (best-effort via tokio::spawn)"
        );
        assert!(
            venv_path.exists(),
            "Drop must NOT delete the env directory \
             (forgetting to commit must not destroy a working env)"
        );

        // Now the env is unprotected (no lease, no runtime owner).
        // Orphan sweep collects it.
        let deleted = daemon
            .sweep_orphan_pool_envs(&std::collections::HashSet::new())
            .await;
        assert_eq!(
            deleted, 1,
            "released env should be reclaimed by orphan sweep"
        );
        assert!(!venv_path.exists());
    }

    /// Regression test for the inline-cache claim-failure race that
    /// codex flagged in review of #2408. The inline-deps helpers used
    /// to release the lease right after `claim_pool_env_for_*_inline_cache`,
    /// which is best-effort: if the rename collides or fails, the env
    /// stays at its original `runtimed-{uv,conda,pixi}-*` path. With the
    /// lease released and `runtime_agent_env_path` not yet written, the
    /// orphan sweep would delete the env mid-launch.
    ///
    /// Models the unprotected window directly: take a env, release the
    /// lease without writing `runtime_agent_env_path`, and assert the
    /// sweep deletes it. Then repeat with the path in `in_use` and
    /// assert it survives. This is the invariant the helpers must
    /// uphold (write owner before release).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn released_env_unprotected_unless_runtime_owner_set() {
        let temp_dir = TempDir::new().unwrap();
        let daemon = Daemon::new_for_test(lease_test_config(&temp_dir)).unwrap();
        let venv_path = plant_uv_pool_env(&daemon, "runtimed-uv-released-no-owner");

        // Release the lease without recording any runtime owner, mirroring
        // the bug shape: claim no-op'd, env stayed at the pool path.
        let (_env, guard) = daemon.take_uv_env().await.expect("take");
        guard.release().await;

        // No room owns this path. Sweep finds it as an untracked pool
        // dir and deletes it — exactly the race in PR #2408 review.
        let deleted = daemon
            .sweep_orphan_pool_envs(&std::collections::HashSet::new())
            .await;
        assert_eq!(
            deleted, 1,
            "released env without runtime owner is unprotected"
        );
        assert!(!venv_path.exists(), "sweep removes unprotected pool env");

        // Same env restored. This time mark it as runtime-owned via the
        // `in_use` set the way `env_gc_loop` would. Sweep must skip it.
        let venv_path2 = plant_uv_pool_env(&daemon, "runtimed-uv-released-with-owner");
        let (env2, guard2) = daemon.take_uv_env().await.expect("take");
        let mut in_use = std::collections::HashSet::new();
        in_use.insert(env2.venv_path.clone());
        guard2.release().await;
        let deleted = daemon.sweep_orphan_pool_envs(&in_use).await;
        assert_eq!(deleted, 0, "in_use covers the released-but-owned window");
        assert!(venv_path2.exists());
    }

    /// `release` clears the lease (caller now owns the env) but does
    /// not delete. Caller is expected to have set
    /// `runtime_agent_env_path` so the env stays protected.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn release_clears_lease_keeps_env() {
        let temp_dir = TempDir::new().unwrap();
        let daemon = Daemon::new_for_test(lease_test_config(&temp_dir)).unwrap();
        let venv_path = plant_uv_pool_env(&daemon, "runtimed-uv-release-test");

        let (env, guard) = daemon
            .take_uv_env()
            .await
            .expect("take_uv_env returned None");
        guard.release().await;

        assert_eq!(env.venv_path, venv_path);
        assert!(
            !daemon
                .uv_pool
                .lock()
                .await
                .leased_paths
                .contains(&venv_path),
            "release must clear the lease"
        );
        assert!(
            venv_path.exists(),
            "release must NOT delete the env directory"
        );
    }

    /// Stress test: parallel `take_uv_env` + orphan sweeps must never
    /// race in a way that deletes a leased env. This is the original CI
    /// failure mode that motivated PR #2403.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn concurrent_take_and_sweep_does_not_delete_leased() {
        let temp_dir = TempDir::new().unwrap();
        let daemon = Daemon::new_for_test(lease_test_config(&temp_dir)).unwrap();

        // Plant several envs.
        let envs: Vec<PathBuf> = (0..8)
            .map(|i| plant_uv_pool_env(&daemon, &format!("runtimed-uv-stress-{i}")))
            .collect();

        // Spawn a sweeper that runs continuously.
        let sweeper_daemon = daemon.clone();
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_sig = stop.clone();
        let sweeper = tokio::spawn(async move {
            let mut deleted_total = 0;
            while !stop_sig.load(std::sync::atomic::Ordering::Relaxed) {
                deleted_total += sweeper_daemon
                    .sweep_orphan_pool_envs(&std::collections::HashSet::new())
                    .await;
                tokio::task::yield_now().await;
            }
            deleted_total
        });

        // Take each env, hold the lease for a few yields, then release.
        // Run them in parallel so the sweeper races against active leases.
        let mut takers = Vec::new();
        for _ in 0..envs.len() {
            let d = daemon.clone();
            takers.push(tokio::spawn(async move {
                let (env, guard) = d.take_uv_env().await.expect("env should be takeable");
                let venv_path = env.venv_path.clone();
                // Yield several times to give the sweeper a chance to fire.
                for _ in 0..20 {
                    tokio::task::yield_now().await;
                }
                // The guard is still alive — env must not be deleted.
                assert!(
                    venv_path.exists(),
                    "env {:?} was deleted while leased",
                    venv_path
                );
                guard.release().await;
                venv_path
            }));
        }

        // Wait for all takers to finish. The in-loop assertion above (env
        // still exists while the guard is alive) is the load-bearing
        // check — once each taker calls `release`, the lease clears and
        // the sweeper is free to reclaim the now-unprotected env. We
        // only need to verify each taker survived its lease window.
        for t in takers {
            t.await.unwrap();
        }

        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        let _swept = sweeper.await.unwrap();
    }

    #[test]
    fn test_pool_prune_stale_keeps_minimum_warm_bases() {
        let temp_dir = TempDir::new().unwrap();
        let mut pool = Pool::new(3, 0);

        let env1 = create_test_env(&temp_dir, "env1");
        let env2 = create_test_env(&temp_dir, "env2");
        let env3 = create_test_env(&temp_dir, "env3");
        pool.add(env1);
        pool.add(env2);
        pool.add(env3);

        let stale = pool.prune_stale();
        assert_eq!(pool.available.len(), 2);
        assert_eq!(stale.len(), 1);
    }

    #[test]
    fn test_pool_prune_stale_drops_invalid_even_at_minimum() {
        let temp_dir = TempDir::new().unwrap();
        let mut pool = Pool::new(2, 3600);

        let env1 = create_test_env(&temp_dir, "env1");
        let env2 = create_test_env(&temp_dir, "env2");
        std::fs::remove_file(env2.venv_path.join(".warmed")).unwrap();

        pool.add(env1.clone());
        pool.add(env2.clone());

        let stale = pool.prune_stale();
        assert_eq!(pool.available.len(), 1);
        assert_eq!(
            pool.available.front().unwrap().env.venv_path,
            env1.venv_path
        );
        assert_eq!(stale, vec![env2.venv_path]);
    }

    #[test]
    fn test_pool_take_empty() {
        let mut pool = Pool::new(3, 3600);
        let (taken, stale) = pool.take();
        assert!(taken.is_none());
        assert!(stale.is_empty());
    }

    #[test]
    fn test_pool_take_skips_missing_paths() {
        let temp_dir = TempDir::new().unwrap();
        let mut pool = Pool::new(3, 3600);

        // Add an env with a path that doesn't exist
        let missing_env = PooledEnv {
            env_type: EnvType::Uv,
            venv_path: PathBuf::from("/nonexistent/path"),
            python_path: PathBuf::from("/nonexistent/path/bin/python"),
            prewarmed_packages: vec![],
        };
        pool.available.push_back(PoolEntry {
            env: missing_env,
            created_at: Instant::now(),
        });

        // Add a valid env
        let valid_env = create_test_env(&temp_dir, "valid-env");
        pool.add(valid_env.clone());

        // Take should skip the missing one and return the valid one
        let (taken, stale) = pool.take();
        assert!(taken.is_some());
        assert_eq!(taken.unwrap().venv_path, valid_env.venv_path);
        // The missing env path should be in the stale list for cleanup
        assert!(stale.contains(&PathBuf::from("/nonexistent/path")));
    }

    #[test]
    fn test_pool_deficit() {
        let temp_dir = TempDir::new().unwrap();
        let mut pool = Pool::new(3, 3600);

        // Initially, deficit is 3 (need 3, have 0)
        assert_eq!(pool.deficit(), 3);

        // Add one env directly, deficit is 2
        let env1 = create_test_env(&temp_dir, "env1");
        pool.add(env1);
        // Note: add() decrements warming, but it was 0 so stays 0
        assert_eq!(pool.available.len(), 1);
        assert_eq!(pool.warming, 0);
        assert_eq!(pool.deficit(), 2);

        // Mark that we're warming 1 more, deficit is 1
        pool.mark_warming(1);
        assert_eq!(pool.warming, 1);
        assert_eq!(pool.deficit(), 1); // 1 available + 1 warming = 2, need 1 more

        // Add another (simulating warming completion), deficit is 1
        // add() decrements warming: 1 -> 0
        let env2 = create_test_env(&temp_dir, "env2");
        pool.add(env2);
        assert_eq!(pool.available.len(), 2);
        assert_eq!(pool.warming, 0);
        assert_eq!(pool.deficit(), 1); // 2 available, need 1 more

        // Mark warming for the last one
        pool.mark_warming(1);
        assert_eq!(pool.deficit(), 0); // 2 available + 1 warming = 3 = target

        // Add the last one
        let env3 = create_test_env(&temp_dir, "env3");
        pool.add(env3);
        assert_eq!(pool.available.len(), 3);
        assert_eq!(pool.warming, 0);
        assert_eq!(pool.deficit(), 0); // 3 available = target

        // Taking one should increase deficit
        let _ = pool.take();
        assert_eq!(pool.available.len(), 2);
        assert_eq!(pool.deficit(), 1);
    }

    #[test]
    fn test_pool_warming_failed() {
        let mut pool = Pool::new(3, 3600);

        pool.mark_warming(2);
        assert_eq!(pool.warming, 2);

        pool.warming_failed_with_error(None);
        assert_eq!(pool.warming, 1);

        pool.warming_failed_with_error(None);
        assert_eq!(pool.warming, 0);

        // Should not go negative
        pool.warming_failed_with_error(None);
        assert_eq!(pool.warming, 0);
    }

    #[test]
    fn test_pool_stats() {
        let temp_dir = TempDir::new().unwrap();
        let mut pool = Pool::new(3, 3600);

        let (available, warming) = pool.stats();
        assert_eq!(available, 0);
        assert_eq!(warming, 0);

        let env = create_test_env(&temp_dir, "env1");
        pool.add(env);
        pool.mark_warming(2);

        let (available, warming) = pool.stats();
        assert_eq!(available, 1);
        assert_eq!(warming, 2);
    }

    #[test]
    fn test_daemon_config_default() {
        let config = DaemonConfig::default();
        assert_eq!(
            config.uv_pool_size,
            runtimed_client::settings_doc::DEFAULT_UV_POOL_SIZE as usize
        );
        assert_eq!(
            config.conda_pool_size,
            runtimed_client::settings_doc::DEFAULT_CONDA_POOL_SIZE as usize
        );
        assert_eq!(
            config.pixi_pool_size,
            runtimed_client::settings_doc::DEFAULT_PIXI_POOL_SIZE as usize
        );
        #[cfg(unix)]
        assert!(config
            .socket_path
            .to_string_lossy()
            .contains("runtimed.sock"));
        #[cfg(windows)]
        assert!(config
            .socket_path
            .to_string_lossy()
            .contains(r"\\.\pipe\runtimed"));
        assert!(config.blob_store_dir.to_string_lossy().contains("blobs"));
    }

    #[test]
    fn test_env_type_display() {
        assert_eq!(format!("{}", EnvType::Uv), "uv");
        assert_eq!(format!("{}", EnvType::Conda), "conda");
    }

    // =========================================================================
    // Backoff and error handling tests
    // =========================================================================

    #[test]
    fn test_pool_backoff_exponential() {
        let mut pool = Pool::new(3, 3600);

        // No failures = no backoff
        assert_eq!(pool.backoff_delay(), std::time::Duration::ZERO);
        assert!(pool.should_retry());

        // First failure = 30s backoff
        pool.warming_failed_with_error(None);
        assert_eq!(pool.backoff_delay(), std::time::Duration::from_secs(30));
        assert_eq!(pool.failure_state.consecutive_failures(), 1);

        // Second failure = 60s
        pool.warming_failed_with_error(None);
        assert_eq!(pool.backoff_delay(), std::time::Duration::from_secs(60));
        assert_eq!(pool.failure_state.consecutive_failures(), 2);

        // Third = 120s
        pool.warming_failed_with_error(None);
        assert_eq!(pool.backoff_delay(), std::time::Duration::from_secs(120));

        // Fourth = 240s
        pool.warming_failed_with_error(None);
        assert_eq!(pool.backoff_delay(), std::time::Duration::from_secs(240));

        // Fifth and beyond = max 300s (5 min)
        pool.warming_failed_with_error(None);
        assert_eq!(pool.backoff_delay(), std::time::Duration::from_secs(300));

        // Even more failures should stay at max
        for _ in 0..10 {
            pool.warming_failed_with_error(None);
        }
        assert_eq!(pool.backoff_delay(), std::time::Duration::from_secs(300));
    }

    #[test]
    fn test_pool_reset_on_success() {
        let temp_dir = TempDir::new().unwrap();
        let mut pool = Pool::new(3, 3600);

        // Simulate some failures
        pool.warming_failed_with_error(Some(PackageInstallError {
            failed_package: Some("bad-pkg".to_string()),
            error_message: "not found".to_string(),
            error_kind: "invalid_package".to_string(),
        }));
        pool.warming_failed_with_error(None);
        assert_eq!(pool.failure_state.consecutive_failures(), 2);
        assert!(pool.failure_state.last_error.is_some());

        // Adding an env should reset failure state
        let env = create_test_env(&temp_dir, "env1");
        pool.add(env);
        assert_eq!(pool.failure_state.consecutive_failures(), 0);
        assert!(pool.failure_state.last_error.is_none());
        assert!(pool.failure_state.failed_package.is_none());
    }

    #[test]
    fn test_pool_reset_failure_state() {
        let mut pool = Pool::new(3, 3600);

        pool.warming_failed_with_error(Some(PackageInstallError {
            failed_package: Some("scitkit-learn".to_string()),
            error_message: "Package not found".to_string(),
            error_kind: "invalid_package".to_string(),
        }));
        assert_eq!(pool.failure_state.consecutive_failures(), 1);

        pool.reset_failure_state();
        assert_eq!(pool.failure_state.consecutive_failures(), 0);
        assert!(pool.failure_state.last_error.is_none());
        assert!(pool.failure_state.failed_package.is_none());
        assert!(pool.failure_state.last_failure.is_none());
    }

    #[test]
    fn warm_retry_transition_covers_every_state_and_event() {
        use WarmRetry::*;
        use WarmRetryEvent::*;
        let max = MAX_CONSECUTIVE_WARM_FAILURES;
        let fail = WarmFailed { network: false };
        let offline = WarmFailed { network: true };
        let states = [
            Healthy,
            BackingOff {
                failures: 1,
                strikes: 1,
            },
            BackingOff {
                failures: 9,
                strikes: max - 1,
            },
            Parked { failures: max },
            TakeRequested { failures: max },
        ];
        for state in states {
            assert_eq!(state.next(WarmSucceeded), Healthy, "{state:?}");
            assert_eq!(state.next(SettingsChanged), Healthy, "{state:?}");
        }

        // Ordinary failures strike; the fifth parks.
        assert_eq!(
            Healthy.next(fail),
            BackingOff {
                failures: 1,
                strikes: 1
            }
        );
        assert_eq!(
            BackingOff {
                failures: 1,
                strikes: 1
            }
            .next(fail),
            BackingOff {
                failures: 2,
                strikes: 2
            }
        );
        assert_eq!(
            BackingOff {
                failures: max - 1,
                strikes: max - 1
            }
            .next(fail),
            Parked { failures: max }
        );

        // Network failures count as failures (backoff, status) but never
        // strike, so being offline cannot park a pool.
        assert_eq!(
            Healthy.next(offline),
            BackingOff {
                failures: 1,
                strikes: 0
            }
        );
        let mut state = Healthy;
        for _ in 0..100 {
            state = state.next(offline);
        }
        assert_eq!(
            state,
            BackingOff {
                failures: 100,
                strikes: 0
            }
        );
        assert_eq!(
            BackingOff {
                failures: 9,
                strikes: max - 1
            }
            .next(offline),
            BackingOff {
                failures: 10,
                strikes: max - 1
            }
        );
        assert_eq!(
            BackingOff {
                failures: 10,
                strikes: max - 1
            }
            .next(fail),
            Parked { failures: 11 }
        );

        // Any failure while parked, or during a take's retry, stays parked.
        for event in [fail, offline] {
            assert_eq!(
                Parked { failures: max }.next(event),
                Parked { failures: max + 1 }
            );
            assert_eq!(
                TakeRequested { failures: max }.next(event),
                Parked { failures: max + 1 },
                "a take-requested attempt that fails parks again"
            );
        }

        assert_eq!(Healthy.next(TakeWaiting), Healthy);
        let backing_off = BackingOff {
            failures: 2,
            strikes: 2,
        };
        assert_eq!(
            backing_off.next(TakeWaiting),
            backing_off,
            "takes do not skip an active backoff"
        );
        assert_eq!(
            Parked { failures: max }.next(TakeWaiting),
            TakeRequested { failures: max }
        );
        assert_eq!(
            TakeRequested { failures: max }.next(TakeWaiting),
            TakeRequested { failures: max }
        );
    }

    /// Retry timing is a pure function of elapsed time, so it is tested on a
    /// virtual clock rather than by sleeping.
    #[test]
    fn warm_retry_wait_on_a_virtual_clock() {
        use std::time::Duration;
        let backoff = Duration::from_secs(120);
        let minute = Duration::from_secs(60);
        let backing_off = WarmRetry::BackingOff {
            failures: 3,
            strikes: 3,
        };
        let parked = WarmRetry::Parked { failures: 5 };

        for state in [WarmRetry::Healthy, WarmRetry::TakeRequested { failures: 5 }] {
            assert!(state.retry_wait(Some(Duration::ZERO), backoff).is_zero());
        }
        assert!(backing_off.retry_wait(None, backoff).is_zero());
        assert!(parked.retry_wait(None, backoff).is_zero());

        assert_eq!(backing_off.retry_wait(Some(minute), backoff), minute);
        assert!(backing_off.retry_wait(Some(backoff), backoff).is_zero());

        // Parked ignores the backoff and waits for the slow interval.
        assert_eq!(
            parked.retry_wait(Some(backoff), backoff),
            PARKED_RETRY_INTERVAL - backoff
        );
        assert_eq!(
            parked.retry_wait(Some(PARKED_RETRY_INTERVAL - minute), backoff),
            minute
        );
        assert!(parked
            .retry_wait(Some(PARKED_RETRY_INTERVAL), backoff)
            .is_zero());
    }

    #[test]
    fn pool_parks_after_max_failures_until_take_settings_or_slow_retry() {
        let mut pool = Pool::new(1, 3600);
        for _ in 0..MAX_CONSECUTIVE_WARM_FAILURES - 1 {
            pool.mark_warming(1);
            pool.warming_failed_with_error(None);
            assert!(!pool.is_parked());
        }
        pool.mark_warming(1);
        pool.warming_failed_with_error(None);
        assert!(pool.is_parked());
        assert!(pool.reports_parked());
        assert!(
            !pool.should_retry(),
            "parked pools skip the regular backoff"
        );
        assert!(!pool.reserve_replenishment());
        let retry_in = pool.retry_in_secs();
        assert!(
            retry_in > PARKED_RETRY_INTERVAL.as_secs() - 5
                && retry_in <= PARKED_RETRY_INTERVAL.as_secs(),
            "status reports the slow retry: {retry_in}"
        );
        // Once the slow interval passes, one automatic retry is due.
        pool.failure_state.last_failure =
            Some(Instant::now() - PARKED_RETRY_INTERVAL - std::time::Duration::from_secs(1));
        assert!(pool.should_retry());
        assert!(pool.is_parked());
        pool.failure_state.last_failure = Some(Instant::now());

        pool.request_retry_for_take();
        assert!(pool.should_retry(), "a waiting take gets one attempt");
        assert!(pool.reports_parked());
        assert!(pool.reserve_replenishment());
        pool.warming_failed_with_error(None);
        assert!(pool.is_parked(), "that attempt failing parks again");

        pool.reset_failure_state();
        assert!(!pool.reports_parked());
        assert!(pool.should_retry());
        assert_eq!(pool.failure_state.consecutive_failures(), 0);
    }

    #[test]
    fn pool_offline_failures_never_park() {
        let mut pool = Pool::new(1, 3600);
        for _ in 0..20 {
            pool.mark_warming(1);
            pool.warming_failed_with_error(Some(PackageInstallError {
                failed_package: None,
                error_message: "Failed to fetch repodata: dns error".to_string(),
                error_kind: "setup_failed".to_string(),
            }));
        }
        assert!(!pool.reports_parked());
        assert_eq!(pool.failure_state.consecutive_failures(), 20);
        assert_eq!(pool.backoff_delay(), std::time::Duration::from_secs(60));
    }

    #[test]
    fn test_pool_take_requires_readiness_marker() {
        let temp_dir = TempDir::new().unwrap();
        let mut pool = Pool::new(3, 3600);

        // Create an env with valid paths but no readiness marker.
        let venv_path = temp_dir.path().join("unwarmed-env");
        std::fs::create_dir_all(&venv_path).unwrap();
        #[cfg(windows)]
        let python_path = venv_path.join("Scripts").join("python.exe");
        #[cfg(not(windows))]
        let python_path = venv_path.join("bin").join("python");
        if let Some(parent) = python_path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(&python_path, "").unwrap();

        let unwarmed_env = PooledEnv {
            env_type: EnvType::Uv,
            venv_path,
            python_path,
            prewarmed_packages: vec![],
        };
        pool.add(unwarmed_env);

        // take() should skip the unwarmed env
        let (taken, _stale) = pool.take();
        assert!(taken.is_none());

        // A validated env without the full `.warmed` marker remains leaseable.
        let ready_venv_path = temp_dir.path().join("ready-env");
        std::fs::create_dir_all(&ready_venv_path).unwrap();
        #[cfg(windows)]
        let ready_python_path = ready_venv_path.join("Scripts").join("python.exe");
        #[cfg(not(windows))]
        let ready_python_path = ready_venv_path.join("bin").join("python");
        if let Some(parent) = ready_python_path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(&ready_python_path, "").unwrap();
        std::fs::write(ready_venv_path.join(POOL_READY_MARKER_FILE), "").unwrap();
        let ready_env = PooledEnv {
            env_type: EnvType::Uv,
            venv_path: ready_venv_path.clone(),
            python_path: ready_python_path,
            prewarmed_packages: vec![],
        };
        pool.add(ready_env);

        let (taken, _stale) = pool.take();
        assert!(taken.is_some());
        assert_eq!(taken.unwrap().venv_path, ready_venv_path);

        // Add a properly warmed env
        let warmed_env = create_test_env(&temp_dir, "warmed-env");
        pool.add(warmed_env.clone());

        // take() should return the warmed env
        let (taken, _stale) = pool.take();
        assert!(taken.is_some());
        assert_eq!(taken.unwrap().venv_path, warmed_env.venv_path);
    }

    #[test]
    fn test_parse_uv_error_package_not_found() {
        let stderr = r#"error: No solution found when resolving dependencies:
  ╰─▶ Because scitkit-learn was not found in the package registry and you require scitkit-learn, we can conclude that your requirements are unsatisfiable."#;

        let result = parse_uv_error(stderr);
        assert!(result.is_some());
        let err = result.unwrap();
        assert_eq!(err.failed_package, Some("scitkit-learn".to_string()));
    }

    #[test]
    fn test_parse_uv_error_backtick_format() {
        let stderr = "error: Package `nonexistent-pkg` not found in registry";

        let result = parse_uv_error(stderr);
        assert!(result.is_some());
        let err = result.unwrap();
        assert_eq!(err.failed_package, Some("nonexistent-pkg".to_string()));
    }

    #[test]
    fn test_parse_uv_error_no_matching_distribution() {
        let stderr = "error: No matching distribution found for bad-package-name";

        let result = parse_uv_error(stderr);
        assert!(result.is_some());
        let err = result.unwrap();
        assert_eq!(err.failed_package, Some("bad-package-name".to_string()));
    }

    #[test]
    fn test_parse_uv_error_generic_error() {
        let stderr = "error: Failed to resolve dependencies";

        let result = parse_uv_error(stderr);
        assert!(result.is_some());
        let err = result.unwrap();
        // Generic error without specific package
        assert!(err.failed_package.is_none());
        assert!(err.error_message.contains("error"));
    }

    #[test]
    fn test_parse_uv_error_no_error() {
        let stderr = "Successfully installed packages";

        let result = parse_uv_error(stderr);
        assert!(result.is_none());
    }

    #[test]
    fn test_collect_blob_hashes_display_data() {
        let manifest = serde_json::json!({
            "output_type": "display_data",
            "data": {
                "text/plain": {"blob": "aaa", "size": 10},
                "image/png": {"blob": "bbb", "size": 5000},
                "text/html": {"inline": "<b>hello</b>"}
            }
        });
        let mut hashes = std::collections::HashSet::new();
        collect_blob_hashes(&manifest, &mut hashes);
        assert!(hashes.contains("aaa"));
        assert!(hashes.contains("bbb"));
        assert_eq!(hashes.len(), 2); // inline entry not collected
    }

    #[test]
    fn test_collect_blob_hashes_arrow_stream_manifest_chunks() {
        let arrow_manifest = serde_json::json!({
            "version": 1,
            "chunks": [
                {"hash": "chunk_a", "size": 10, "row_count": 5},
                {"hash": "chunk_b", "size": 11, "row_count": 5}
            ],
            "coalesced": {
                "strategy": "segment_manifest",
                "segments": [
                    {"hash": "segment_a", "offset": 0, "size": 10},
                    {"hash": "segment_b", "offset": 10, "size": 11}
                ]
            },
            "schema": {"hash": "schema-fingerprint-only"}
        });
        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {
                "application/vnd.nteract.arrow-stream-manifest+json": {
                    "inline": arrow_manifest.to_string()
                }
            }
        });
        let mut hashes = std::collections::HashSet::new();
        collect_blob_hashes(&output, &mut hashes);

        assert!(hashes.contains("chunk_a"));
        assert!(hashes.contains("chunk_b"));
        assert!(hashes.contains("segment_a"));
        assert!(hashes.contains("segment_b"));
        assert!(
            !hashes.contains("schema-fingerprint-only"),
            "schema.hash is a fingerprint, not a blob ref"
        );
        assert_eq!(hashes.len(), 4);
    }

    #[test]
    fn test_collect_blob_hashes_arrow_stream_manifest_durable_refs() {
        let arrow_manifest = serde_json::json!({
            "version": 1,
            "chunks": [
                {"blob": "chunk_a", "size": 10, "row_count": 5},
                {"blob": "chunk_b", "size": 11, "row_count": 5}
            ],
            "coalesced": {
                "kind": "segment_manifest",
                "segments": [
                    {"blob": "segment_a", "offset": 0, "size": 10},
                    {"blob": "segment_b", "offset": 10, "size": 11}
                ]
            },
            "schema": {"hash": "schema-fingerprint-only"}
        });
        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {
                "application/vnd.nteract.arrow-stream-manifest+json": {
                    "inline": arrow_manifest.to_string()
                }
            }
        });
        let mut hashes = std::collections::HashSet::new();
        collect_blob_hashes(&output, &mut hashes);

        assert!(hashes.contains("chunk_a"));
        assert!(hashes.contains("chunk_b"));
        assert!(hashes.contains("segment_a"));
        assert!(hashes.contains("segment_b"));
        assert!(
            !hashes.contains("schema-fingerprint-only"),
            "schema.hash remains a fingerprint even when chunk refs are durable-form"
        );
        assert_eq!(hashes.len(), 4);
    }

    #[tokio::test]
    async fn test_collect_blob_hashes_arrow_stream_manifest_blob_ref() {
        let tmp = tempfile::TempDir::new().unwrap();
        let blob_store = BlobStore::new(tmp.path().join("blobs"));
        let arrow_manifest = serde_json::json!({
            "version": 1,
            "chunks": [
                {"hash": "chunk_a", "size": 10, "row_count": 5},
                {"hash": "chunk_b", "size": 11, "row_count": 5}
            ],
            "coalesced": {
                "strategy": "segment_manifest",
                "segments": [
                    {"hash": "segment_a", "offset": 0, "size": 10},
                    {"hash": "segment_b", "offset": 10, "size": 11}
                ]
            },
            "schema": {"hash": "schema-fingerprint-only"}
        });
        let manifest_hash = blob_store
            .put(
                arrow_manifest.to_string().as_bytes(),
                notebook_doc::mime::ARROW_STREAM_MANIFEST_MIME,
            )
            .await
            .unwrap();
        let output = serde_json::json!({
            "output_type": "display_data",
            "data": {
                "application/vnd.nteract.arrow-stream-manifest+json": {
                    "blob": manifest_hash,
                    "size": arrow_manifest.to_string().len()
                }
            }
        });
        let mut hashes = std::collections::HashSet::new();
        collect_blob_hashes(&output, &mut hashes);
        if let Some(hash) = arrow_manifest_blob_hash(&output) {
            collect_arrow_manifest_blob_hashes(&hash, &mut hashes, &blob_store).await;
        }

        assert!(hashes.contains(&manifest_hash));
        assert!(hashes.contains("chunk_a"));
        assert!(hashes.contains("chunk_b"));
        assert!(hashes.contains("segment_a"));
        assert!(hashes.contains("segment_b"));
        assert!(
            !hashes.contains("schema-fingerprint-only"),
            "schema.hash is a fingerprint, not a blob ref"
        );
        assert_eq!(hashes.len(), 5);
    }

    #[test]
    fn test_collect_blob_hashes_stream() {
        let manifest = serde_json::json!({
            "output_type": "stream",
            "name": "stdout",
            "text": {"blob": "ccc", "size": 2000}
        });
        let mut hashes = std::collections::HashSet::new();
        collect_blob_hashes(&manifest, &mut hashes);
        assert!(hashes.contains("ccc"));
        assert_eq!(hashes.len(), 1);
    }

    #[test]
    fn test_collect_blob_hashes_error() {
        let manifest = serde_json::json!({
            "output_type": "error",
            "ename": "ValueError",
            "evalue": "bad",
            "traceback": {"blob": "ddd", "size": 500}
        });
        let mut hashes = std::collections::HashSet::new();
        collect_blob_hashes(&manifest, &mut hashes);
        assert!(hashes.contains("ddd"));
    }

    #[test]
    fn test_collect_blob_hashes_recursive_comm_state() {
        let state = serde_json::json!({
            "_model_name": "VegaWidget",
            "_esm": {"blob": "esm_hash", "size": 50000, "media_type": "text/javascript"},
            "spec": {"blob": "spec_hash", "size": 10000, "media_type": "application/json"},
            "small_value": 42,
            "nested": {
                "buffer": {"blob": "buf_hash", "size": 8000, "media_type": "application/octet-stream"}
            }
        });
        let mut hashes = std::collections::HashSet::new();
        collect_blob_hashes_recursive(&state, &mut hashes);
        assert!(hashes.contains("esm_hash"));
        assert!(hashes.contains("spec_hash"));
        assert!(hashes.contains("buf_hash"));
        assert_eq!(hashes.len(), 3);
    }

    #[test]
    fn test_collect_blob_hashes_recursive_no_false_positives() {
        // An object with a "blob" key but no "size" should NOT be collected
        let value = serde_json::json!({
            "blob": "not_a_ref",
            "other_key": true
        });
        let mut hashes = std::collections::HashSet::new();
        collect_blob_hashes_recursive(&value, &mut hashes);
        assert!(hashes.is_empty());
    }

    // ── Blob GC edge case tests ────────────────────────────────────

    #[test]
    fn test_collect_blob_hashes_empty_manifest() {
        let manifest = serde_json::json!({});
        let mut hashes = std::collections::HashSet::new();
        collect_blob_hashes(&manifest, &mut hashes);
        assert!(hashes.is_empty());
    }

    #[test]
    fn test_collect_blob_hashes_inline_only_no_blobs() {
        // Manifests with only inline content should yield no blob hashes
        let manifest = serde_json::json!({
            "output_type": "display_data",
            "data": {
                "text/plain": {"inline": "hello world"},
                "text/html": {"inline": "<b>hello</b>"}
            }
        });
        let mut hashes = std::collections::HashSet::new();
        collect_blob_hashes(&manifest, &mut hashes);
        assert!(hashes.is_empty());
    }

    #[test]
    fn test_collect_blob_hashes_mixed_inline_and_blob() {
        // Same output with both inline and blob MIME types
        let manifest = serde_json::json!({
            "output_type": "execute_result",
            "data": {
                "text/plain": {"inline": "Figure(...)"},
                "image/png": {"blob": "png_hash", "size": 50000}
            },
            "execution_count": 5
        });
        let mut hashes = std::collections::HashSet::new();
        collect_blob_hashes(&manifest, &mut hashes);
        assert_eq!(hashes.len(), 1);
        assert!(hashes.contains("png_hash"));
    }

    #[test]
    fn test_collect_blob_hashes_null_and_missing_fields() {
        // Manifest with null values and missing expected fields
        let manifest = serde_json::json!({
            "output_type": "display_data",
            "data": null,
            "text": null,
            "traceback": null
        });
        let mut hashes = std::collections::HashSet::new();
        collect_blob_hashes(&manifest, &mut hashes);
        assert!(hashes.is_empty());
    }

    #[test]
    fn test_collect_blob_hashes_stream_inline_text() {
        // Stream with inline text (small output, no blob)
        let manifest = serde_json::json!({
            "output_type": "stream",
            "name": "stdout",
            "text": "just a string, not an object"
        });
        let mut hashes = std::collections::HashSet::new();
        collect_blob_hashes(&manifest, &mut hashes);
        assert!(hashes.is_empty()); // text is a string, not {blob: ...}
    }

    #[test]
    fn test_collect_blob_hashes_multiple_outputs_dedup() {
        // Same blob hash referenced by multiple MIME types
        let manifest = serde_json::json!({
            "output_type": "display_data",
            "data": {
                "image/png": {"blob": "same_hash", "size": 1000},
                "image/jpeg": {"blob": "same_hash", "size": 1000}
            }
        });
        let mut hashes = std::collections::HashSet::new();
        collect_blob_hashes(&manifest, &mut hashes);
        assert_eq!(hashes.len(), 1); // deduplicated by HashSet
        assert!(hashes.contains("same_hash"));
    }

    #[test]
    fn test_collect_blob_hashes_recursive_empty_state() {
        let mut hashes = std::collections::HashSet::new();
        collect_blob_hashes_recursive(&serde_json::json!({}), &mut hashes);
        assert!(hashes.is_empty());

        collect_blob_hashes_recursive(&serde_json::json!(null), &mut hashes);
        assert!(hashes.is_empty());

        collect_blob_hashes_recursive(&serde_json::json!([]), &mut hashes);
        assert!(hashes.is_empty());

        collect_blob_hashes_recursive(&serde_json::json!("just a string"), &mut hashes);
        assert!(hashes.is_empty());
    }

    #[test]
    fn test_collect_blob_hashes_recursive_array_of_blob_refs() {
        // Widget buffer_paths can produce arrays containing blob refs
        let value = serde_json::json!([
            {"blob": "buf1", "size": 100, "media_type": "application/octet-stream"},
            {"blob": "buf2", "size": 200, "media_type": "application/octet-stream"},
            "not a blob ref"
        ]);
        let mut hashes = std::collections::HashSet::new();
        collect_blob_hashes_recursive(&value, &mut hashes);
        assert_eq!(hashes.len(), 2);
        assert!(hashes.contains("buf1"));
        assert!(hashes.contains("buf2"));
    }

    #[test]
    fn test_collect_blob_hashes_recursive_deeply_nested() {
        // 4 levels deep — store_widget_buffers can place refs at arbitrary depth
        let value = serde_json::json!({
            "level1": {
                "level2": {
                    "level3": {
                        "data": {"blob": "deep_hash", "size": 999}
                    }
                }
            }
        });
        let mut hashes = std::collections::HashSet::new();
        collect_blob_hashes_recursive(&value, &mut hashes);
        assert_eq!(hashes.len(), 1);
        assert!(hashes.contains("deep_hash"));
    }

    #[test]
    fn test_collect_blob_hashes_recursive_blob_key_with_size_zero() {
        // size: 0 is technically valid (empty blob)
        let value = serde_json::json!({
            "empty_blob": {"blob": "empty_hash", "size": 0}
        });
        let mut hashes = std::collections::HashSet::new();
        collect_blob_hashes_recursive(&value, &mut hashes);
        assert!(hashes.contains("empty_hash"));
    }

    #[test]
    fn test_collect_blob_hashes_recursive_non_string_blob_value() {
        // blob value is a number (malformed) — should not be collected
        let value = serde_json::json!({
            "weird": {"blob": 12345, "size": 100}
        });
        let mut hashes = std::collections::HashSet::new();
        collect_blob_hashes_recursive(&value, &mut hashes);
        assert!(hashes.is_empty());
    }

    #[test]
    fn test_collect_blob_hashes_recursive_mixed_blob_and_regular_objects() {
        // State with a mix of blob refs and regular data that should not match
        let value = serde_json::json!({
            "_model_name": "PlotWidget",
            "_esm": {"blob": "esm_hash", "size": 80000, "media_type": "text/javascript"},
            "layout": {
                "width": 800,
                "height": 600,
                "title": "My Plot"
            },
            "data": [
                {"x": [1, 2, 3], "y": [4, 5, 6]},
                {"blob": "data_blob", "size": 5000, "media_type": "application/json"}
            ],
            "config": {"responsive": true}
        });
        let mut hashes = std::collections::HashSet::new();
        collect_blob_hashes_recursive(&value, &mut hashes);
        assert_eq!(hashes.len(), 2);
        assert!(hashes.contains("esm_hash"));
        assert!(hashes.contains("data_blob"));
    }

    // =========================================================================
    // Network failure detection tests
    // =========================================================================

    #[test]
    fn test_is_network_error_classification() {
        // Network errors
        assert!(is_network_error("connection refused"));
        assert!(is_network_error("connection reset by peer"));
        assert!(is_network_error("connection timed out"));
        assert!(is_network_error("request timed out"));
        assert!(is_network_error("connect timed out"));
        assert!(is_network_error("DNS resolution failed"));
        assert!(is_network_error("Failed to fetch repodata"));
        assert!(is_network_error("No cached repodata available"));
        assert!(is_network_error("network is unreachable"));
        assert!(is_network_error("could not resolve host"));

        // NOT network errors — these should use normal backoff
        assert!(!is_network_error("package pandas not found"));
        assert!(!is_network_error("invalid version specifier"));
        assert!(!is_network_error("Failed to solve dependencies"));
        assert!(!is_network_error("connection pool exhausted")); // not a network error
        assert!(!is_network_error("subprocess timed out")); // not a network error
    }

    #[test]
    fn test_pool_network_backoff_shorter() {
        let mut pool = Pool::new(3, 3600);
        pool.failure_state.retry = WarmRetry::BackingOff {
            failures: 1,
            strikes: 1,
        };
        pool.failure_state.is_network_failure = true;
        let network_delay = pool.backoff_delay();

        pool.failure_state.is_network_failure = false;
        let normal_delay = pool.backoff_delay();

        assert!(
            network_delay < normal_delay,
            "network backoff {:?} should be shorter than normal {:?}",
            network_delay,
            normal_delay
        );
    }

    #[test]
    fn test_pool_non_network_backoff_unchanged() {
        let mut pool = Pool::new(3, 3600);
        pool.failure_state.retry = WarmRetry::BackingOff {
            failures: 3,
            strikes: 3,
        };
        pool.failure_state.is_network_failure = false;
        let delay = pool.backoff_delay();
        // 30s * 2^2 = 120s
        assert_eq!(delay.as_secs(), 120);
    }

    #[test]
    fn test_pool_network_backoff_progression() {
        let mut pool = Pool::new(3, 3600);
        pool.failure_state.is_network_failure = true;

        // 10s base, doubling, capped at 60s
        let expected = [10, 20, 40, 60, 60];
        for (i, &expected_secs) in expected.iter().enumerate() {
            pool.failure_state.retry = WarmRetry::BackingOff {
                failures: (i + 1) as u32,
                strikes: 0,
            };
            assert_eq!(
                pool.backoff_delay().as_secs(),
                expected_secs,
                "network backoff at {} failures should be {}s",
                i + 1,
                expected_secs
            );
        }
    }

    #[test]
    fn test_warming_paths_registered_and_cleared_on_success() {
        let temp_dir = TempDir::new().unwrap();
        let mut pool = Pool::new(3, 3600);

        // Use a pool-prefixed name so pool_env_root can find it
        let env = create_test_env(&temp_dir, "runtimed-uv-test");
        let root = pool_env_root(&env.venv_path);

        pool.register_warming_path(root.clone());
        assert!(pool.warming_paths.contains(&root));
        assert_eq!(pool.warming_paths.len(), 1);

        pool.mark_warming(1);
        pool.add(env);

        // add() should remove the path from warming_paths
        assert!(pool.warming_paths.is_empty());
        assert_eq!(pool.warming, 0);
    }

    #[tokio::test]
    async fn test_replenishment_reserves_slot_while_creation_is_pending() {
        let temp_dir = TempDir::new().unwrap();
        let pool = Arc::new(Mutex::new(Pool::new(2, 3600)));
        {
            let mut pool = pool.lock().await;
            pool.add(create_test_env(&temp_dir, "runtimed-uv-ready"));
            // The initial warmer is still preparing the second spare.
            pool.mark_warming(1);
            assert!(pool.take().0.is_some());
        }

        let replacement = create_test_env(&temp_dir, "runtimed-uv-replacement");
        let (reserved_tx, reserved_rx) = tokio::sync::oneshot::channel();
        let (finish_tx, finish_rx) = tokio::sync::oneshot::channel();
        let replenisher_pool = pool.clone();
        let replenisher = tokio::spawn(async move {
            assert!(replenisher_pool.lock().await.reserve_replenishment());
            reserved_tx.send(()).unwrap();
            // Hold environment creation pending while other producers run.
            finish_rx.await.unwrap();
            replenisher_pool.lock().await.add(replacement);
        });
        reserved_rx.await.unwrap();

        {
            let mut pool = pool.lock().await;
            assert_eq!(pool.stats(), (0, 2));
            assert_eq!(
                pool.deficit(),
                0,
                "maintenance must not duplicate the build"
            );
            assert!(
                !pool.reserve_replenishment(),
                "another take must not duplicate it"
            );
        }
        finish_tx.send(()).unwrap();
        replenisher.await.unwrap();
        let mut pool = pool.lock().await;
        assert_eq!(
            pool.stats(),
            (1, 1),
            "completion must preserve the initial warmer's reservation"
        );
        pool.add(create_test_env(&temp_dir, "runtimed-uv-initial"));
        assert_eq!(pool.stats(), (2, 0));
    }

    #[test]
    fn test_replenishment_rechecks_deficit_and_backoff() {
        let temp_dir = TempDir::new().unwrap();
        let mut pool = Pool::new(1, 3600);
        pool.add(create_test_env(&temp_dir, "runtimed-uv-ready"));
        assert!(pool.take().0.is_some());
        // Maintenance claims the slot while the take is awaiting launcher vending.
        pool.mark_warming(pool.deficit());
        assert!(!pool.reserve_replenishment());
        pool.warming_failed_with_error(None);
        assert_eq!(pool.deficit(), 1);
        assert!(
            !pool.reserve_replenishment(),
            "takes must respect failure backoff"
        );
        pool.reset_failure_state();
        pool.set_target(0);
        assert!(
            !pool.reserve_replenishment(),
            "disabled pools must stay disabled"
        );
        pool.set_target(1);
        assert!(pool.reserve_replenishment());
    }

    #[tokio::test]
    async fn test_replenishment_failure_and_cancellation_release_only_owned_reservation() {
        for kind in [PoolKind::Uv, PoolKind::Conda, PoolKind::Pixi] {
            let temp_dir = TempDir::new().unwrap();
            let daemon = Daemon::new_for_test(lease_test_config(&temp_dir)).unwrap();
            let pool = match kind {
                PoolKind::Uv => &daemon.uv_pool,
                PoolKind::Conda => &daemon.conda_pool,
                PoolKind::Pixi => &daemon.pixi_pool,
            };
            let first = temp_dir.path().join("first");
            let second = temp_dir.path().join("second");
            for dir in [&first, &second] {
                std::fs::create_dir_all(dir.join("lib")).unwrap();
                std::fs::write(dir.join("lib/partial.py"), "").unwrap();
            }
            {
                let mut pool = pool.lock().await;
                pool.set_target(2);
                assert!(pool.reserve_replenishment());
                pool.register_warming_path(first.clone());
                assert!(pool.reserve_replenishment());
                pool.register_warming_path(second.clone());
            }
            let mut failed = WarmingGuard::new(daemon.clone(), first.clone(), kind);
            failed.fail_with(None).await;
            assert_eq!(pool.lock().await.stats(), (0, 1));
            assert!(!first.exists(), "a failed warm deletes its partial dir");
            let cancelled = WarmingGuard::new(daemon.clone(), second.clone(), kind);
            let (started_tx, started_rx) = tokio::sync::oneshot::channel();
            let task = tokio::spawn(async move {
                let _guard = cancelled;
                started_tx.send(()).unwrap();
                std::future::pending::<()>().await;
            });
            started_rx.await.unwrap();
            task.abort();
            assert!(task.await.unwrap_err().is_cancelled());
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                loop {
                    if pool.lock().await.stats().1 == 0 {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            assert!(pool.lock().await.warming_paths.is_empty());
            assert!(
                second.exists(),
                "a dropped guard leaves the dir to the orphan sweep"
            );
        }
    }

    #[test]
    fn test_warming_paths_cleared_on_failure() {
        let mut pool = Pool::new(3, 3600);
        let path = PathBuf::from("/cache/runtimed-uv-failed");

        pool.register_warming_path(path.clone());
        pool.mark_warming(1);

        assert!(pool.warming_paths.contains(&path));

        pool.warming_failed_for_path(&path, None);

        assert!(pool.warming_paths.is_empty());
        assert_eq!(pool.warming, 0);
        assert_eq!(pool.failure_state.consecutive_failures(), 1);
    }

    #[test]
    fn test_warming_paths_multiple_concurrent() {
        let mut pool = Pool::new(3, 3600);
        let path1 = PathBuf::from("/cache/runtimed-uv-aaa");
        let path2 = PathBuf::from("/cache/runtimed-uv-bbb");
        let path3 = PathBuf::from("/cache/runtimed-conda-ccc");

        pool.register_warming_path(path1.clone());
        pool.register_warming_path(path2.clone());
        pool.register_warming_path(path3.clone());
        pool.mark_warming(3);

        assert_eq!(pool.warming_paths.len(), 3);

        // One fails, two remain
        pool.warming_failed_for_path(&path2, None);
        assert_eq!(pool.warming_paths.len(), 2);
        assert!(!pool.warming_paths.contains(&path2));

        // Another fails
        pool.warming_failed_for_path(&path1, None);
        assert_eq!(pool.warming_paths.len(), 1);
        assert!(pool.warming_paths.contains(&path3));
    }

    // ── Pool retirement on settings change (issue #1915) ─────────────

    #[test]
    fn test_retire_mismatched_packages_removes_stale_entries_from_available() {
        let temp_dir = TempDir::new().unwrap();
        let mut pool = Pool::new(3, 3600);

        let mut e1 = create_test_env(&temp_dir, "runtimed-uv-a");
        e1.prewarmed_packages = vec!["ipykernel".into(), "pandas".into()];
        let mut e2 = create_test_env(&temp_dir, "runtimed-uv-b");
        e2.prewarmed_packages = vec!["ipykernel".into(), "numpy".into()];
        let e2_root = pool_env_root(&e2.venv_path);
        pool.add(e1);
        pool.add(e2);
        assert_eq!(pool.available.len(), 2);

        let expected = vec!["ipykernel".to_string(), "pandas".to_string()];
        let retired = pool.retire_mismatched_packages(&expected);

        assert_eq!(retired, 1);
        assert_eq!(pool.available.len(), 1);
        assert!(pool.retired_paths.contains(&e2_root));
        assert_eq!(
            pool.available.front().unwrap().env.prewarmed_packages,
            vec!["ipykernel".to_string(), "pandas".to_string()]
        );
    }

    #[test]
    fn test_retire_mismatched_packages_ignores_order() {
        let temp_dir = TempDir::new().unwrap();
        let mut pool = Pool::new(3, 3600);

        let mut env = create_test_env(&temp_dir, "runtimed-uv-reorder");
        env.prewarmed_packages = vec!["pandas".into(), "ipykernel".into(), "numpy".into()];
        pool.add(env);

        let expected = vec!["numpy".into(), "ipykernel".into(), "pandas".into()];
        let retired = pool.retire_mismatched_packages(&expected);

        assert_eq!(retired, 0, "sorted equality should ignore order");
        assert_eq!(pool.available.len(), 1);
        assert!(pool.retired_paths.is_empty());
    }

    #[test]
    fn test_retire_mismatched_packages_retires_all_when_all_stale() {
        let temp_dir = TempDir::new().unwrap();
        let mut pool = Pool::new(3, 3600);

        for name in ["runtimed-uv-1", "runtimed-uv-2", "runtimed-uv-3"] {
            let mut env = create_test_env(&temp_dir, name);
            env.prewarmed_packages = vec!["ipykernel".into()];
            pool.add(env);
        }
        assert_eq!(pool.available.len(), 3);

        // Settings added a new default package — every env is now stale.
        let expected = vec!["ipykernel".to_string(), "pandas".to_string()];
        let retired = pool.retire_mismatched_packages(&expected);

        assert_eq!(retired, 3);
        assert!(pool.available.is_empty());
        assert_eq!(pool.retired_paths.len(), 3);
    }

    #[test]
    fn test_retire_mismatched_packages_empty_pool_is_noop() {
        let mut pool = Pool::new(3, 3600);
        let retired = pool.retire_mismatched_packages(&["ipykernel".to_string()]);
        assert_eq!(retired, 0);
        assert!(pool.available.is_empty());
        assert!(pool.retired_paths.is_empty());
    }

    #[test]
    fn test_data_package_toggle_retires_previous_pool_entries() {
        let temp_dir = TempDir::new().unwrap();
        let mut pool = Pool::new(3, 3600);

        let packages_with_data_stack = uv_prewarmed_packages(&[], true);
        let packages_without_data_stack = uv_prewarmed_packages(&[], false);
        assert_ne!(
            packages_with_data_stack, packages_without_data_stack,
            "the data-stack toggle must affect the expected pool package set"
        );

        let mut env = create_test_env(&temp_dir, "runtimed-uv-data-stack");
        let env_root = pool_env_root(&env.venv_path);
        env.prewarmed_packages = packages_with_data_stack;
        pool.add(env);

        let retired = pool.retire_mismatched_packages(&packages_without_data_stack);

        assert_eq!(retired, 1);
        assert!(pool.available.is_empty());
        assert!(pool.retired_paths.contains(&env_root));
    }

    #[test]
    fn test_retire_mismatched_packages_tracks_pool_root_for_nested_venv() {
        // Pixi envs live at `runtimed-pixi-*/.pixi/envs/default`. Retirement
        // must track the pool root so orphan GC protects the whole directory,
        // not just the inner venv.
        let temp_dir = TempDir::new().unwrap();
        let mut pool = Pool::new(3, 3600);

        let pool_root = temp_dir.path().join("runtimed-pixi-abc");
        let nested_venv = pool_root.join(".pixi").join("envs").join("default");
        let python = nested_venv.join("bin").join("python");
        std::fs::create_dir_all(python.parent().unwrap()).unwrap();
        std::fs::write(&python, "").unwrap();
        std::fs::write(nested_venv.join(".warmed"), "").unwrap();

        pool.add(PooledEnv {
            env_type: EnvType::Conda,
            venv_path: nested_venv,
            python_path: python,
            prewarmed_packages: vec!["ipykernel".into()],
        });

        let expected = vec!["ipykernel".to_string(), "pandas".to_string()];
        let retired = pool.retire_mismatched_packages(&expected);

        assert_eq!(retired, 1);
        assert!(
            pool.retired_paths.contains(&pool_root),
            "nested venv should retire by pool root, not inner venv path"
        );
    }

    #[test]
    fn test_retired_paths_after_successful_replacement_returns_one_path_below_target() {
        let temp_dir = TempDir::new().unwrap();
        let mut pool = Pool::new(3, 3600);
        let retired_root = temp_dir.path().join("runtimed-uv-retired");
        pool.retire_path(retired_root.clone());

        let env = create_test_env(&temp_dir, "runtimed-uv-fresh");
        pool.add(env);
        let retired = pool.retired_paths_after_replacement();

        assert_eq!(retired, vec![retired_root]);
        assert!(pool.retired_paths.is_empty());
    }

    #[test]
    fn test_retired_paths_after_successful_replacement_drains_surplus_at_target() {
        let temp_dir = TempDir::new().unwrap();
        let mut pool = Pool::new(1, 3600);
        let retired_a = temp_dir.path().join("runtimed-uv-retired-a");
        let retired_b = temp_dir.path().join("runtimed-uv-retired-b");
        pool.retire_path(retired_a.clone());
        pool.retire_path(retired_b.clone());

        let env = create_test_env(&temp_dir, "runtimed-uv-fresh");
        pool.add(env);
        let retired = pool.retired_paths_after_replacement();

        let retired_set: std::collections::HashSet<_> = retired.into_iter().collect();
        assert_eq!(retired_set.len(), 2);
        assert!(retired_set.contains(&retired_a));
        assert!(retired_set.contains(&retired_b));
        assert!(pool.retired_paths.is_empty());
    }

    #[test]
    fn test_retired_paths_if_available_at_target_drains_target_zero() {
        let temp_dir = TempDir::new().unwrap();
        let mut pool = Pool::new(2, 3600);
        let retired_a = temp_dir.path().join("runtimed-uv-retired-a");
        let retired_b = temp_dir.path().join("runtimed-uv-retired-b");
        pool.retire_path(retired_a.clone());
        pool.retire_path(retired_b.clone());
        pool.set_target(0);

        let retired = pool.retired_paths_if_available_at_target();

        let retired_set: std::collections::HashSet<_> = retired.into_iter().collect();
        assert_eq!(retired_set.len(), 2);
        assert!(retired_set.contains(&retired_a));
        assert!(retired_set.contains(&retired_b));
        assert!(pool.retired_paths.is_empty());
    }

    #[test]
    fn test_warming_failure_keeps_retired_paths_tracked() {
        let temp_dir = TempDir::new().unwrap();
        let mut pool = Pool::new(1, 3600);
        let retired_root = temp_dir.path().join("runtimed-uv-retired");
        pool.retire_path(retired_root.clone());
        pool.mark_warming(1);

        pool.warming_failed_with_error(None);

        assert!(pool.retired_paths.contains(&retired_root));
        assert!(pool.tracked_paths().contains(&retired_root));
    }

    #[test]
    fn test_expected_pool_package_hash_ignores_package_order() {
        let a = vec!["pandas".to_string(), "ipykernel".to_string()];
        let b = vec!["ipykernel".to_string(), "pandas".to_string()];
        assert_eq!(
            expected_pool_package_hash(EnvType::Uv, &a),
            expected_pool_package_hash(EnvType::Uv, &b)
        );
    }

    #[test]
    fn test_expected_pool_package_hash_includes_env_type() {
        let packages = vec!["ipykernel".to_string()];
        assert_ne!(
            expected_pool_package_hash(EnvType::Uv, &packages),
            expected_pool_package_hash(EnvType::Conda, &packages)
        );
    }

    #[test]
    fn test_expected_pool_package_hash_includes_platform() {
        let packages = vec!["ipykernel".to_string()];
        let hash = expected_pool_package_hash(EnvType::Uv, &packages);
        let mut manual = Sha256::new();
        manual.update(POOL_PACKAGE_HASH_VERSION.as_bytes());
        manual.update(b"\n");
        manual.update(EnvType::Uv.to_string().as_bytes());
        manual.update(b"\n");
        manual.update(std::env::consts::OS.as_bytes());
        manual.update(b"\n");
        manual.update(std::env::consts::ARCH.as_bytes());
        manual.update(b"\n");
        manual.update(b"ipykernel\n");

        assert_eq!(hash, hex::encode(manual.finalize()));
    }

    #[test]
    fn test_validated_warm_env_paths_rejects_missing_python() {
        let temp_dir = TempDir::new().unwrap();
        let env_path = temp_dir.path().join("env");
        let python_path = env_path.join("bin").join("python");
        std::fs::create_dir_all(&env_path).unwrap();

        let result = crate::warm_env::WarmEnvResult {
            success: true,
            python_path: Some(python_path.clone()),
            venv_path: Some(env_path.clone()),
            error: None,
            error_kind: None,
            failed_package: None,
        };

        let error = Daemon::validated_warm_env_paths(result, env_path, python_path)
            .expect_err("missing Python path should not be accepted");
        assert_eq!(error.error_kind, "setup_failed");
        assert!(error.error_message.contains("missing Python path"));
    }

    #[test]
    fn test_validated_warm_env_paths_accepts_existing_paths() {
        let temp_dir = TempDir::new().unwrap();
        let env_path = temp_dir.path().join("env");
        let python_path = env_path.join("bin").join("python");
        std::fs::create_dir_all(python_path.parent().unwrap()).unwrap();
        std::fs::write(&python_path, "").unwrap();

        let result = crate::warm_env::WarmEnvResult {
            success: true,
            python_path: Some(python_path.clone()),
            venv_path: Some(env_path.clone()),
            error: None,
            error_kind: None,
            failed_package: None,
        };

        let paths = Daemon::validated_warm_env_paths(result, env_path.clone(), python_path.clone())
            .expect("existing helper paths should be accepted");
        assert_eq!(paths, (env_path, python_path));
    }

    #[tokio::test]
    async fn find_existing_environments_recovers_matching_package_hash() {
        let temp_dir = TempDir::new().unwrap();
        let config = DaemonConfig {
            uv_pool_size: 1,
            ..lease_test_config(&temp_dir)
        };
        std::fs::create_dir_all(&config.cache_dir).unwrap();
        let expected = uv_prewarmed_packages(&[], true);
        let env = create_test_env_in(&config.cache_dir, "runtimed-uv-matching");
        write_pool_package_hash(&env.venv_path, EnvType::Uv, &expected)
            .await
            .unwrap();

        let daemon = Daemon::new_for_test(config).unwrap();
        daemon.find_existing_environments().await;

        let pool = daemon.uv_pool.lock().await;
        assert_eq!(pool.available.len(), 1);
        assert!(pool.retired_paths.is_empty());
    }

    #[tokio::test]
    async fn find_existing_environments_recovers_ready_marker_with_matching_package_hash() {
        let temp_dir = TempDir::new().unwrap();
        let config = DaemonConfig {
            uv_pool_size: 1,
            ..lease_test_config(&temp_dir)
        };
        std::fs::create_dir_all(&config.cache_dir).unwrap();
        let expected = uv_prewarmed_packages(&[], true);
        let env = create_test_env_in(&config.cache_dir, "runtimed-uv-ready-marker");
        std::fs::remove_file(env.venv_path.join(".warmed")).unwrap();
        std::fs::write(env.venv_path.join(POOL_READY_MARKER_FILE), "").unwrap();
        write_pool_package_hash(&env.venv_path, EnvType::Uv, &expected)
            .await
            .unwrap();

        let daemon = Daemon::new_for_test(config).unwrap();
        daemon.find_existing_environments().await;

        let pool = daemon.uv_pool.lock().await;
        assert_eq!(pool.available.len(), 1);
        assert_eq!(pool.available.front().unwrap().env.venv_path, env.venv_path);
        assert!(pool.retired_paths.is_empty());
    }

    #[tokio::test]
    async fn find_existing_environments_uses_synced_pool_target_before_restore() {
        let temp_dir = TempDir::new().unwrap();
        let config = DaemonConfig {
            uv_pool_size: 1,
            ..lease_test_config(&temp_dir)
        };
        std::fs::create_dir_all(&config.cache_dir).unwrap();
        std::fs::write(
            config.resolved_settings_json_path(),
            r#"{
                "default_python_env": "uv",
                "uv_pool_size": 3,
                "conda_pool_size": 0,
                "pixi_pool_size": 0,
                "install_default_data_packages": true
            }"#,
        )
        .unwrap();
        let expected = uv_prewarmed_packages(&[], true);
        for idx in 0..3 {
            let env = create_test_env_in(&config.cache_dir, &format!("runtimed-uv-{idx}"));
            write_pool_package_hash(&env.venv_path, EnvType::Uv, &expected)
                .await
                .unwrap();
        }

        let daemon = Daemon::new_for_test(config).unwrap();
        daemon.find_existing_environments().await;

        let pool = daemon.uv_pool.lock().await;
        assert_eq!(pool.target, 3);
        assert_eq!(pool.available.len(), 3);
        assert!(pool.retired_paths.is_empty());
    }

    #[tokio::test]
    async fn find_existing_environments_recovers_pixi_matching_package_hash() {
        let temp_dir = TempDir::new().unwrap();
        let config = DaemonConfig {
            pixi_pool_size: 1,
            ..lease_test_config(&temp_dir)
        };
        std::fs::create_dir_all(&config.cache_dir).unwrap();
        let project_dir = config.cache_dir.join("runtimed-pixi-matching");
        let venv_path = project_dir.join(".pixi").join("envs").join("default");
        #[cfg(target_os = "windows")]
        let python_path = venv_path.join("python.exe");
        #[cfg(not(target_os = "windows"))]
        let python_path = venv_path.join("bin").join("python");
        std::fs::create_dir_all(python_path.parent().unwrap()).unwrap();
        std::fs::write(&python_path, "").unwrap();
        std::fs::write(venv_path.join(".warmed"), "").unwrap();
        let expected = pixi_prewarmed_packages(&[], true);
        write_pool_package_hash(&project_dir, EnvType::Pixi, &expected)
            .await
            .unwrap();

        let daemon = Daemon::new_for_test(config).unwrap();
        daemon.find_existing_environments().await;

        let pool = daemon.pixi_pool.lock().await;
        assert_eq!(pool.available.len(), 1);
        assert_eq!(pool.available.front().unwrap().env.venv_path, venv_path);
        assert!(pool.retired_paths.is_empty());
    }

    #[tokio::test]
    async fn find_existing_environments_rejects_uv_without_package_hash() {
        let temp_dir = TempDir::new().unwrap();
        let config = DaemonConfig {
            uv_pool_size: 1,
            ..lease_test_config(&temp_dir)
        };
        std::fs::create_dir_all(&config.cache_dir).unwrap();
        let env = create_test_env_in(&config.cache_dir, "runtimed-uv-legacy");
        let root = pool_env_root(&env.venv_path);

        let daemon = Daemon::new_for_test(config).unwrap();
        daemon.find_existing_environments().await;

        let pool = daemon.uv_pool.lock().await;
        assert!(pool.available.is_empty());
        assert!(pool.retired_paths.is_empty());
        assert!(pool.retired_available.is_empty());
        assert!(!pool.tracked_paths().contains(&root));
    }

    #[tokio::test]
    async fn find_existing_environments_never_uses_legacy_uv_as_offline_fallback() {
        let temp_dir = TempDir::new().unwrap();
        let config = DaemonConfig {
            uv_pool_size: 1,
            ..lease_test_config(&temp_dir)
        };
        std::fs::create_dir_all(&config.cache_dir).unwrap();
        std::fs::write(
            config.resolved_settings_json_path(),
            r#"{
                "default_python_env": "uv",
                "uv_pool_size": 1,
                "conda_pool_size": 0,
                "pixi_pool_size": 0
            }"#,
        )
        .unwrap();
        let env_a = create_test_env_in(&config.cache_dir, "runtimed-uv-legacy-a");
        let env_b = create_test_env_in(&config.cache_dir, "runtimed-uv-legacy-b");
        let root_a = pool_env_root(&env_a.venv_path);
        let root_b = pool_env_root(&env_b.venv_path);

        let daemon = Daemon::new_for_test(config).unwrap();
        daemon.find_existing_environments().await;

        let pool = daemon.uv_pool.lock().await;
        assert!(pool.available.is_empty());
        assert!(pool.retired_paths.is_empty());
        assert!(pool.retired_available.is_empty());
        assert!(!pool.tracked_paths().contains(&root_a));
        assert!(!pool.tracked_paths().contains(&root_b));
    }

    #[tokio::test]
    async fn find_existing_environments_rejects_uv_built_before_security_floor() {
        let temp_dir = TempDir::new().unwrap();
        let config = DaemonConfig {
            uv_pool_size: 1,
            ..lease_test_config(&temp_dir)
        };
        std::fs::create_dir_all(&config.cache_dir).unwrap();
        let mut legacy_packages = uv_prewarmed_packages(&[], true);
        let uv = legacy_packages
            .iter_mut()
            .find(|package| package.starts_with("uv>="))
            .expect("current base must enforce a uv floor");
        *uv = "uv".to_string();
        let env = create_test_env_in(&config.cache_dir, "runtimed-uv-pre-security");
        write_pool_package_hash(&env.venv_path, EnvType::Uv, &legacy_packages)
            .await
            .unwrap();

        let daemon = Daemon::new_for_test(config).unwrap();
        daemon.find_existing_environments().await;

        let mut pool = daemon.uv_pool.lock().await;
        assert!(pool.available.is_empty());
        assert!(pool.retired_paths.is_empty());
        assert!(pool.retired_available.is_empty());
        assert!(
            pool.take().0.is_none(),
            "old uv must not be an offline fallback"
        );
    }

    // ── Blob GC correctness (spec 1) ─────────────────────────────────

    use crate::blob_store::BlobStore;

    #[test]
    fn should_skip_blob_sweep_only_when_rooms_empty_and_never_seen() {
        // Post-restart, no client has reconnected: skip — we don't know
        // what's needed yet.
        assert!(Daemon::should_skip_blob_sweep(true, false));

        // Idle daemon whose user closed every notebook: run the sweep.
        // Refs are legitimately empty (persisted-doc walk still runs to
        // pick up refs for anything they might reopen).
        assert!(!Daemon::should_skip_blob_sweep(true, true));

        // Rooms populated: always run. Acquisition sites call
        // `mark_rooms_ever_seen` before the next GC tick, so the
        // `(false, false)` state is transient — but `should_skip_blob_sweep`
        // must still return false for it since rooms are present.
        assert!(!Daemon::should_skip_blob_sweep(false, false));
        assert!(!Daemon::should_skip_blob_sweep(false, true));
    }

    /// Build a persisted notebook-doc `.automerge` file with one markdown
    /// cell that references `blob_hash` via `resolved_assets` and
    /// `attachment_hash` via `attachments`. Mirrors the real shape of a
    /// persisted untitled-notebook doc for GC purposes.
    fn write_persisted_doc_with_blob(
        docs_dir: &Path,
        notebook_id: &str,
        blob_hash: &str,
        attachment_hash: &str,
    ) -> PathBuf {
        use notebook_doc::NotebookDoc;
        let mut doc = NotebookDoc::new_with_actor(notebook_id, "test");
        // Add a markdown cell and mark a resolved asset pointing at blob_hash.
        let cell_id = "cell-gc-test";
        doc.add_cell(0, cell_id, "markdown").unwrap();
        let mut assets = std::collections::HashMap::new();
        assets.insert("image.png".to_string(), blob_hash.to_string());
        doc.set_cell_resolved_assets(cell_id, &assets).unwrap();
        let attachments = std::collections::HashMap::from([(
            "image.png".to_string(),
            std::collections::HashMap::from([(
                "image/png".to_string(),
                notebook_doc::AttachmentRef {
                    blob_hash: attachment_hash.to_string(),
                    encoding: notebook_doc::AttachmentEncoding::Base64,
                },
            )]),
        )]);
        doc.set_cell_attachments(cell_id, &attachments).unwrap();

        let filename = crate::paths::notebook_doc_filename(notebook_id);
        let path = docs_dir.join(filename);
        std::fs::create_dir_all(docs_dir).unwrap();
        std::fs::write(&path, doc.save()).unwrap();
        path
    }

    #[tokio::test]
    async fn blob_gc_grace_respects_env_override() {
        // Scoped env var: set → read → unset to avoid polluting other tests.
        // Tests in the same process share env, so these asserts check
        // behavior at the time of the call, not global state.
        std::env::set_var(BLOB_GC_GRACE_ENV, "7");
        assert_eq!(blob_gc_grace(), std::time::Duration::from_secs(7));

        std::env::set_var(BLOB_GC_GRACE_ENV, "not-a-number");
        assert_eq!(
            blob_gc_grace(),
            std::time::Duration::from_secs(BLOB_GC_GRACE_SECS)
        );

        std::env::remove_var(BLOB_GC_GRACE_ENV);
        assert_eq!(
            blob_gc_grace(),
            std::time::Duration::from_secs(BLOB_GC_GRACE_SECS)
        );
    }

    #[tokio::test]
    async fn blob_gc_default_grace_is_thirty_days() {
        // Guard constant — changing it silently would undo spec 1.
        assert_eq!(BLOB_GC_GRACE_SECS, 30 * 24 * 3600);
    }

    #[tokio::test]
    async fn warm_env_timeout_respects_env_override() {
        std::env::set_var(WARM_ENV_TIMEOUT_ENV, "1234");
        assert_eq!(warm_env_timeout(), std::time::Duration::from_secs(1234));

        // Zero and garbage both fall back to the compiled default.
        std::env::set_var(WARM_ENV_TIMEOUT_ENV, "0");
        assert_eq!(
            warm_env_timeout(),
            std::time::Duration::from_secs(WARM_ENV_TIMEOUT_SECS)
        );

        std::env::set_var(WARM_ENV_TIMEOUT_ENV, "not-a-number");
        assert_eq!(
            warm_env_timeout(),
            std::time::Duration::from_secs(WARM_ENV_TIMEOUT_SECS)
        );

        std::env::remove_var(WARM_ENV_TIMEOUT_ENV);
        assert_eq!(
            warm_env_timeout(),
            std::time::Duration::from_secs(WARM_ENV_TIMEOUT_SECS)
        );
    }

    #[test]
    fn drain_stderr_tail_returns_none_when_empty_or_whitespace() {
        let empty = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        assert_eq!(drain_stderr_tail(&empty), None);

        let whitespace = std::sync::Arc::new(std::sync::Mutex::new("  \n\t ".to_string()));
        assert_eq!(drain_stderr_tail(&whitespace), None);
    }

    #[test]
    fn drain_stderr_tail_trims_and_consumes() {
        let tail = std::sync::Arc::new(std::sync::Mutex::new(
            "\nImportError: DLL load failed\n".to_string(),
        ));
        assert_eq!(
            drain_stderr_tail(&tail).as_deref(),
            Some("ImportError: DLL load failed")
        );
        // Consumed — a second drain yields nothing.
        assert_eq!(drain_stderr_tail(&tail), None);
    }

    #[tokio::test]
    async fn collect_hashes_walks_persisted_doc_resolved_assets() {
        let tmp = tempfile::TempDir::new().unwrap();
        let docs_dir = tmp.path().to_path_buf();
        let path = write_persisted_doc_with_blob(&docs_dir, "untitled-abc", "deadbeef", "feedface");

        let mut hashes = std::collections::HashSet::new();
        let ok = collect_hashes_from_persisted_doc(&path, &mut hashes).await;
        assert!(ok, "expected to decode persisted doc");
        assert!(
            hashes.contains("deadbeef"),
            "resolved_assets blob hash should be collected, got {:?}",
            hashes
        );
        assert!(
            hashes.contains("feedface"),
            "attachment blob hash should be collected, got {:?}",
            hashes
        );
    }

    #[tokio::test]
    async fn collect_hashes_skips_corrupt_persisted_doc() {
        let tmp = tempfile::TempDir::new().unwrap();
        let path = tmp.path().join("corrupt.automerge");
        std::fs::write(&path, b"not an automerge document").unwrap();

        let mut hashes = std::collections::HashSet::new();
        let ok = collect_hashes_from_persisted_doc(&path, &mut hashes).await;
        assert!(!ok, "corrupt doc should return false, not panic");
        assert!(hashes.is_empty());
    }

    #[tokio::test]
    async fn collect_blob_refs_for_gc_reads_persisted_docs() {
        // No active rooms, but a persisted doc on disk carries a blob ref.
        // The mark phase must still surface it.
        let tmp = tempfile::TempDir::new().unwrap();
        let docs_dir = tmp.path().join("notebook-docs");
        write_persisted_doc_with_blob(&docs_dir, "untitled-xyz", "cafebabe", "facefeed");

        let rooms: Vec<(String, Arc<crate::notebook_sync_server::NotebookRoom>)> = vec![];
        let blob_store = BlobStore::new(tmp.path().join("blobs"));
        let mark = Daemon::collect_blob_refs_for_gc(&rooms, &docs_dir, &blob_store).await;
        assert!(
            mark.hashes().contains("cafebabe"),
            "persisted-doc blob ref should be collected, got {:?}",
            mark.hashes()
        );
        assert!(
            mark.hashes().contains("facefeed"),
            "persisted-doc attachment ref should be collected, got {:?}",
            mark.hashes()
        );
        let marker = mark
            .first_marker("cafebabe")
            .expect("marked hash should carry provenance");
        assert!(
            marker.starts_with("persisted-doc "),
            "provenance should attribute the persisted-doc walk, got {marker:?}"
        );
        assert_eq!(mark.summary(), "persisted-doc=2");
    }

    #[tokio::test]
    async fn blob_gc_preserves_blobs_referenced_by_live_bokeh_session_docs() {
        let tmp = tempfile::TempDir::new().unwrap();
        let docs_dir = tmp.path().join("notebook-docs");
        let blob_store = Arc::new(BlobStore::new(tmp.path().join("blobs")));

        let column = blob_store
            .put(br#"[1,2,3]"#, crate::bokeh_session::BOKEH_COLUMN_MEDIA_TYPE)
            .await
            .unwrap();
        let prop = blob_store
            .put(
                br#""long text""#,
                crate::bokeh_session::BOKEH_PROP_MEDIA_TYPE,
            )
            .await
            .unwrap();
        let orphan = blob_store
            .put(br#"[9]"#, crate::bokeh_session::BOKEH_COLUMN_MEDIA_TYPE)
            .await
            .unwrap();

        let mut snapshot = crate::bokeh_session::store::tests::snapshot();
        snapshot.columns.insert(
            "p3".to_string(),
            std::collections::BTreeMap::from([(
                "x".to_string(),
                runtime_doc::BokehColumnRef {
                    blob: column.clone(),
                    size: 7,
                    version: 1,
                },
            )]),
        );
        snapshot.models.get_mut("p2").unwrap().props.insert(
            "title".to_string(),
            runtime_doc::BokehBlobRef {
                blob: prop.clone(),
                size: 11,
                media_type: crate::bokeh_session::BOKEH_PROP_MEDIA_TYPE.to_string(),
            }
            .encode(),
        );
        let doc = runtime_doc::BokehSessionDoc::build(&snapshot, "rt:kernel:gc").unwrap();

        let room = Arc::new(crate::notebook_sync_server::NotebookRoom::new_fresh(
            uuid::Uuid::new_v4(),
            None,
            &docs_dir,
            blob_store.clone(),
            true,
        ));
        // The runtime agent's replica reaches the hub over frame 0x0b.
        let store = crate::bokeh_session::store::BokehSessionStore::default();
        store.insert("session-1", doc, "kernel-gc", "rt:kernel:gc");
        let mut agent_states = crate::keyed_doc::KeyedSyncStates::new();
        let mut hub_states = crate::keyed_doc::KeyedSyncStates::new();
        for _ in 0..8 {
            for frame in crate::keyed_doc::AgentKeyedDoc::generate_frames(&store, &mut agent_states)
            {
                let mut inbound = room
                    .keyed_docs
                    .receive_runtime_frame(&mut hub_states, &frame);
                while let Some(reply) = inbound.pop() {
                    if let Some(back) = store.receive_payload(&reply, &mut agent_states).unwrap() {
                        inbound.extend(
                            room.keyed_docs
                                .receive_runtime_frame(&mut hub_states, &back),
                        );
                    }
                }
            }
        }

        let room_id = room.id.to_string();
        let rooms = vec![(room_id.clone(), room)];
        let mark = Daemon::collect_blob_refs_for_gc(&rooms, &docs_dir, &blob_store).await;
        for hash in [&column, &prop] {
            assert!(
                mark.hashes().contains(hash),
                "live Bokeh blob {hash} was not marked"
            );
            assert_eq!(
                mark.first_marker(hash),
                Some(format!("keyed-docs room:{room_id}").as_str())
            );
        }
        assert!(!mark.hashes().contains(&orphan));

        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
        Daemon::sweep_orphaned_blobs(
            &blob_store,
            mark.hashes(),
            std::time::Duration::from_secs(0),
        )
        .await;
        for hash in [&column, &prop] {
            assert!(
                blob_store.get(hash).await.unwrap().is_some(),
                "{hash} was swept"
            );
        }
        assert!(blob_store.get(&orphan).await.unwrap().is_none());
    }

    #[test]
    fn gc_mark_set_attributes_first_marker_and_counts_unique_contributions() {
        let mut mark = GcMarkSet::default();
        mark.extend_with_source(
            "execution-outputs",
            "room:a",
            ["blob-1".to_string(), "blob-2".to_string()],
        );
        // blob-2 is also reachable from a persisted doc; the first marker
        // wins and the second source counts only its unique contribution.
        mark.extend_with_source(
            "persisted-doc",
            "untitled.automerge",
            ["blob-2".to_string(), "blob-3".to_string()],
        );

        assert_eq!(mark.hashes().len(), 3);
        assert_eq!(
            mark.first_marker("blob-2"),
            Some("execution-outputs room:a")
        );
        assert_eq!(
            mark.first_marker("blob-3"),
            Some("persisted-doc untitled.automerge")
        );
        assert_eq!(mark.summary(), "execution-outputs=2 persisted-doc=1");
        assert_eq!(mark.first_marker("blob-unmarked"), None);
    }

    #[tokio::test]
    async fn build_execution_result_qualifies_room_and_preserves_path() {
        let tmp = TempDir::new().unwrap();
        let config = lease_test_config(&tmp);
        let docs_dir = config.notebook_docs_dir.clone();
        let daemon = Daemon::new_for_test(config).unwrap();
        let id = uuid::Uuid::new_v4();
        let path = tmp.path().join("saved.ipynb");
        std::fs::write(
            &path,
            br#"{"cells":[],"metadata":{},"nbformat":4,"nbformat_minor":5}"#,
        )
        .unwrap();
        let room = Arc::new(crate::notebook_sync_server::NotebookRoom::new_fresh(
            id,
            Some(path.clone()),
            &docs_dir,
            daemon.blob_store.clone(),
            false,
        ));
        room.state
            .with_doc(|state| {
                state.create_execution_with_source("qualified-live", "1 + 1", 0)?;
                state.set_execution_done("qualified-live", true)?;
                Ok(())
            })
            .unwrap();
        let inserted = daemon
            .notebook_rooms
            .insert_or_get(id, room, Some(&path))
            .await
            .unwrap();
        let (_, reservation) = inserted.into_parts();
        drop(reservation);
        let Response::ExecutionResult { record } =
            daemon.build_execution_result("qualified-live".into()).await
        else {
            panic!("expected a durable execution result");
        };
        assert_eq!(record.notebook_id, Some(id.to_string()));
        assert_eq!(record.context_id, path.to_string_lossy());
        assert_eq!(record.notebook_path.as_deref(), path.to_str());
        let persisted = daemon
            .execution_store
            .read_record("qualified-live")
            .await
            .unwrap();
        assert!(persisted.belongs_to_notebook(&id.to_string()));
        assert!(!persisted.belongs_to_notebook(&uuid::Uuid::new_v4().to_string()));
    }

    #[tokio::test]
    async fn execution_store_gc_prunes_expired_records_before_marking_blobs() {
        let tmp = tempfile::TempDir::new().unwrap();
        let store = runtimed_client::execution_store::ExecutionStore::new(tmp.path());
        store
            .write_record(runtimed_client::execution_store::ExecutionRecord {
                schema_version: runtimed_client::execution_store::EXECUTION_RECORD_SCHEMA_VERSION,
                execution_id: "exec-live".to_string(),
                context_kind: "notebook".to_string(),
                context_id: "/tmp/live.ipynb".to_string(),
                notebook_id: None,
                notebook_path: Some("/tmp/live.ipynb".to_string()),
                cell_id: Some("cell-live".to_string()),
                status: "done".to_string(),
                success: Some(true),
                execution_count: Some(1),
                source: Some("display('live')".to_string()),
                seq: Some(0),
                submitted_by_actor_label: None,
                outputs: vec![serde_json::json!({
                    "output_type": "display_data",
                    "data": {"image/png": {"blob": "live-blob", "size": 4}}
                })],
                created_at: chrono::Utc::now(),
                updated_at: chrono::Utc::now(),
            })
            .await
            .unwrap();

        let expired = runtimed_client::execution_store::ExecutionRecord {
            schema_version: runtimed_client::execution_store::EXECUTION_RECORD_SCHEMA_VERSION,
            execution_id: "exec-expired".to_string(),
            context_kind: "notebook".to_string(),
            context_id: "/tmp/expired.ipynb".to_string(),
            notebook_id: None,
            notebook_path: Some("/tmp/expired.ipynb".to_string()),
            cell_id: Some("cell-expired".to_string()),
            status: "done".to_string(),
            success: Some(true),
            execution_count: Some(1),
            source: Some("display('expired')".to_string()),
            seq: Some(0),
            submitted_by_actor_label: None,
            outputs: vec![serde_json::json!({
                "output_type": "display_data",
                "data": {"image/png": {"blob": "expired-blob", "size": 4}}
            })],
            created_at: chrono::Utc::now() - chrono::Duration::days(31),
            updated_at: chrono::Utc::now() - chrono::Duration::days(31),
        };
        tokio::fs::write(
            tmp.path().join("exec-expired.json"),
            serde_json::to_vec_pretty(&expired).unwrap(),
        )
        .await
        .unwrap();

        let refs = Daemon::collect_execution_store_refs_for_gc(
            tmp.path(),
            std::time::Duration::from_secs(BLOB_GC_GRACE_SECS),
        )
        .await;

        assert!(refs.contains("live-blob"), "live record should mark blob");
        assert!(
            !refs.contains("expired-blob"),
            "expired record should be pruned before blob marking"
        );
        assert!(store.read_record("exec-expired").await.is_none());
    }

    #[tokio::test]
    async fn sweep_preserves_referenced_blob() {
        let tmp = tempfile::TempDir::new().unwrap();
        let blob_store = BlobStore::new(tmp.path().join("blobs"));
        let hash = blob_store
            .put(b"referenced-content", "application/octet-stream")
            .await
            .unwrap();

        let mut referenced = std::collections::HashSet::new();
        referenced.insert(hash.clone());

        // Short grace so "older than grace" is easy to trigger if the blob
        // were unreferenced — but since it IS referenced, it should survive.
        Daemon::sweep_orphaned_blobs(&blob_store, &referenced, std::time::Duration::from_secs(0))
            .await;

        assert!(
            blob_store.get(&hash).await.unwrap().is_some(),
            "referenced blob should survive sweep"
        );
    }

    #[tokio::test]
    async fn sweep_deletes_unreferenced_blob_past_grace() {
        let tmp = tempfile::TempDir::new().unwrap();
        let blob_store = BlobStore::new(tmp.path().join("blobs"));
        let hash = blob_store
            .put(b"orphan-content", "application/octet-stream")
            .await
            .unwrap();

        // Let wall-clock advance past the zero-second grace window before
        // sweeping. `num_seconds()` truncates, so we need >1 full second of
        // elapsed time to satisfy `age_secs > 0` when grace is 0.
        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;

        let referenced = std::collections::HashSet::new();
        Daemon::sweep_orphaned_blobs(&blob_store, &referenced, std::time::Duration::from_secs(0))
            .await;

        assert!(
            blob_store.get(&hash).await.unwrap().is_none(),
            "unreferenced blob past grace should be deleted"
        );
    }

    #[tokio::test]
    async fn sweep_preserves_reput_after_mark_even_with_zero_grace() {
        let tmp = tempfile::TempDir::new().unwrap();
        let blob_store = BlobStore::with_ephemeral_cap(tmp.path().join("blobs"), 0);
        let owner = crate::blob_store::EphemeralBlobOwner::default();
        let hash = blob_store
            .put_leased_ephemeral(b"reused", "x/test", &owner.next_lease())
            .await
            .unwrap();
        let marked_at = chrono::Utc::now();
        blob_store
            .put_leased_ephemeral(b"reused", "x/test", &owner.next_lease())
            .await
            .unwrap();
        Daemon::sweep_orphaned_blobs_before(
            &blob_store,
            &std::collections::HashSet::new(),
            std::time::Duration::ZERO,
            marked_at,
        )
        .await;
        assert!(blob_store.get(&hash).await.unwrap().is_some());
        Daemon::sweep_orphaned_blobs_before(
            &blob_store,
            &std::collections::HashSet::new(),
            std::time::Duration::MAX,
            chrono::Utc::now(),
        )
        .await;
        assert!(
            blob_store.get(&hash).await.unwrap().is_some(),
            "unrepresentable grace must fail closed"
        );
    }

    #[tokio::test]
    async fn sweep_preserves_unreferenced_blob_within_grace() {
        let tmp = tempfile::TempDir::new().unwrap();
        let blob_store = BlobStore::new(tmp.path().join("blobs"));
        let hash = blob_store
            .put(b"recent-orphan", "application/octet-stream")
            .await
            .unwrap();

        let referenced = std::collections::HashSet::new();
        // 30-day grace — blob just written is well within it.
        Daemon::sweep_orphaned_blobs(
            &blob_store,
            &referenced,
            std::time::Duration::from_secs(BLOB_GC_GRACE_SECS),
        )
        .await;

        assert!(
            blob_store.get(&hash).await.unwrap().is_some(),
            "unreferenced blob within grace should survive"
        );
    }

    fn take_snapshot(
        taken: Option<PooledEnv>,
        target: usize,
        shutting_down: bool,
        wait_expired: bool,
    ) -> TakeSnapshot {
        TakeSnapshot {
            taken,
            target,
            build_at_target_zero: true,
            shutting_down,
            wait_expired,
            parked_error: None,
        }
    }

    #[test]
    fn decide_take_covers_every_pool_state() {
        let temp_dir = TempDir::new().unwrap();
        let env = create_test_env(&temp_dir, "runtimed-uv-decide");

        // A ready env wins in every state, including target 0 and shutdown.
        for target in [0, 3] {
            for shutting_down in [false, true] {
                for wait_expired in [false, true] {
                    let decision = decide_take(
                        take_snapshot(Some(env.clone()), target, shutting_down, wait_expired),
                        EnvType::Uv,
                        120,
                    );
                    assert!(
                        matches!(decision, TakeDecision::Pooled(ref e) if e.venv_path == env.venv_path),
                        "target={target} shutdown={shutting_down} expired={wait_expired}: {decision:?}"
                    );
                }
            }
        }

        // Shutdown stops an empty take regardless of target or deadline.
        for target in [0, 3] {
            for wait_expired in [false, true] {
                assert!(matches!(
                    decide_take(
                        take_snapshot(None, target, true, wait_expired),
                        EnvType::Uv,
                        120
                    ),
                    TakeDecision::Unavailable(EnvAcquireError::ShuttingDown)
                ));
            }
        }

        // Target 0 builds on demand; the pool wait deadline does not apply.
        for wait_expired in [false, true] {
            assert!(matches!(
                decide_take(
                    take_snapshot(None, 0, false, wait_expired),
                    EnvType::Conda,
                    120
                ),
                TakeDecision::BuildOnDemand
            ));
        }

        // A pool-only take misses at target 0 instead of building.
        assert!(matches!(
            decide_take(
                TakeSnapshot {
                    build_at_target_zero: false,
                    ..take_snapshot(None, 0, false, false)
                },
                EnvType::Uv,
                120
            ),
            TakeDecision::Unavailable(EnvAcquireError::PoolEmpty {
                env_type: EnvType::Uv
            })
        ));
        // ...but still uses an env the pool holds.
        assert!(matches!(
            decide_take(
                TakeSnapshot {
                    build_at_target_zero: false,
                    ..take_snapshot(Some(env.clone()), 0, false, false)
                },
                EnvType::Uv,
                120
            ),
            TakeDecision::Pooled(_)
        ));

        // A nonzero target waits for warming until the deadline.
        assert!(matches!(
            decide_take(take_snapshot(None, 2, false, false), EnvType::Uv, 120),
            TakeDecision::WaitForWarm
        ));
        assert!(matches!(
            decide_take(take_snapshot(None, 2, false, true), EnvType::Conda, 120),
            TakeDecision::Unavailable(EnvAcquireError::PoolWaitTimedOut {
                env_type: EnvType::Conda,
                waited_secs: 120,
            })
        ));

        // A pool that parked again after this take's retry fails the take
        // now instead of waiting out the deadline...
        let parked = |taken| TakeSnapshot {
            parked_error: Some("solve failed".to_string()),
            ..take_snapshot(taken, 2, false, false)
        };
        assert!(matches!(
            decide_take(parked(None), EnvType::Uv, 120),
            TakeDecision::Unavailable(EnvAcquireError::BuildFailed {
                env_type: EnvType::Uv,
                ref reason,
            }) if reason == "solve failed"
        ));
        // ...but a ready env still wins.
        assert!(matches!(
            decide_take(parked(Some(env.clone())), EnvType::Uv, 120),
            TakeDecision::Pooled(_)
        ));
    }

    #[test]
    fn on_demand_env_names_are_unique_pool_prefixed_and_recognised() {
        let uv_a = on_demand_env_dir_name(crate::POOL_PREFIX_UV);
        let uv_b = on_demand_env_dir_name(crate::POOL_PREFIX_UV);
        let conda = on_demand_env_dir_name(crate::POOL_PREFIX_CONDA);
        assert_ne!(uv_a, uv_b, "concurrent builds must never share a directory");
        for name in [&uv_a, &uv_b, &conda] {
            assert!(is_pool_env_dir(name), "{name} must keep the pool prefix");
            assert!(is_on_demand_env_dir(name), "{name}");
        }
        assert!(uv_a.starts_with("runtimed-uv-ondemand-"));
        assert!(conda.starts_with("runtimed-conda-ondemand-"));

        assert!(!is_on_demand_env_dir(&format!(
            "{}{}",
            crate::POOL_PREFIX_UV,
            uuid::Uuid::new_v4()
        )));
        assert!(!is_on_demand_env_dir("runtimed-pixi-ondemand-x"));
        assert!(!is_on_demand_env_dir("abcdef0123456789"));

        let nested = PathBuf::from("/cache")
            .join(&uv_a)
            .join("lib")
            .join("python3.12");
        assert!(is_on_demand_env_path(&nested));
        assert!(!is_on_demand_env_path(Path::new("/cache/runtimed-uv-abc")));
    }

    #[test]
    fn on_demand_leases_are_tracked_but_not_pool_members() {
        let mut pool = Pool::new(0, 3600);
        let a = PathBuf::from("/cache").join(on_demand_env_dir_name(crate::POOL_PREFIX_UV));
        let b = PathBuf::from("/cache").join(on_demand_env_dir_name(crate::POOL_PREFIX_UV));
        pool.lease_path(&a);
        pool.lease_path(&b);

        let tracked = pool.tracked_paths();
        assert!(tracked.contains(&a) && tracked.contains(&b));
        assert_eq!(pool.stats(), (0, 0));
        assert_eq!(pool.deficit(), 0);

        pool.release_lease(&a);
        assert!(!pool.tracked_paths().contains(&a));
        assert!(pool.tracked_paths().contains(&b));
    }

    #[tokio::test]
    async fn find_existing_environments_never_adopts_on_demand_envs() {
        let temp_dir = TempDir::new().unwrap();
        let config = DaemonConfig {
            uv_pool_size: 2,
            ..lease_test_config(&temp_dir)
        };
        std::fs::create_dir_all(&config.cache_dir).unwrap();
        let expected = uv_prewarmed_packages(&[], true);
        let on_demand = create_test_env_in(
            &config.cache_dir,
            &on_demand_env_dir_name(crate::POOL_PREFIX_UV),
        );
        // A completed on-demand build carries the same markers as a pool env.
        write_pool_package_hash(&on_demand.venv_path, EnvType::Uv, &expected)
            .await
            .unwrap();

        let daemon = Daemon::new_for_test(config).unwrap();
        daemon.find_existing_environments().await;

        assert!(daemon.uv_pool.lock().await.available.is_empty());
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
        while on_demand.venv_path.exists() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "orphaned on-demand env should be deleted at startup"
            );
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    }

    #[tokio::test]
    async fn orphan_sweep_keeps_owned_on_demand_envs_and_removes_orphans() {
        let temp_dir = TempDir::new().unwrap();
        let daemon = Daemon::new_for_test(lease_test_config(&temp_dir)).unwrap();
        let cache = daemon.config.cache_dir.clone();
        let running = create_test_env_in(&cache, &on_demand_env_dir_name(crate::POOL_PREFIX_UV));
        let building =
            create_test_env_in(&cache, &on_demand_env_dir_name(crate::POOL_PREFIX_CONDA));
        let orphan = create_test_env_in(&cache, &on_demand_env_dir_name(crate::POOL_PREFIX_UV));

        daemon
            .conda_pool
            .lock()
            .await
            .lease_path(&building.venv_path);
        let in_use = std::collections::HashSet::from([running.venv_path.clone()]);
        let deleted = daemon.sweep_orphan_pool_envs(&in_use).await;

        assert_eq!(deleted, 1);
        assert!(running.venv_path.exists(), "kernel-owned env must survive");
        assert!(building.venv_path.exists(), "leased build must survive");
        assert!(!orphan.venv_path.exists(), "unowned env must be swept");
    }

    #[tokio::test]
    async fn returned_on_demand_env_is_deleted_not_pooled() {
        let temp_dir = TempDir::new().unwrap();
        let config = DaemonConfig {
            uv_pool_size: 2,
            ..lease_test_config(&temp_dir)
        };
        let daemon = Daemon::new_for_test(config).unwrap();
        let env = create_test_env_in(
            &daemon.config.cache_dir,
            &on_demand_env_dir_name(crate::POOL_PREFIX_UV),
        );
        daemon.uv_pool.lock().await.lease_path(&env.venv_path);

        let response = daemon
            .clone()
            .handle_request(Request::Return { env: env.clone() })
            .await;

        assert!(matches!(response, Response::Returned));
        let pool = daemon.uv_pool.lock().await;
        assert!(pool.available.is_empty());
        assert!(pool.tracked_paths().is_empty());
        assert!(!env.venv_path.exists());
    }

    #[tokio::test]
    async fn take_at_target_zero_respects_committed_shutdown() {
        let temp_dir = TempDir::new().unwrap();
        let daemon = Daemon::new_for_test(lease_test_config(&temp_dir)).unwrap();
        *daemon.shutdown.lock().await = true;

        let result = daemon.take_conda_env().await;

        assert!(matches!(result, Err(EnvAcquireError::ShuttingDown)));
        assert!(daemon.conda_pool.lock().await.tracked_paths().is_empty());
    }

    /// Drives the real on-demand path to a build failure. `warm-env` is
    /// spawned from `current_exe()`, which under `cargo test` is this test
    /// binary; it exits without a result event, so the build must fail
    /// with a reason, clean up, and leave the pool untouched.
    #[tokio::test]
    async fn take_at_target_zero_builds_on_demand_and_reports_failure() {
        let temp_dir = TempDir::new().unwrap();
        let daemon = Daemon::new_for_test(lease_test_config(&temp_dir)).unwrap();
        std::fs::create_dir_all(&daemon.config.cache_dir).unwrap();
        assert_eq!(daemon.uv_pool.lock().await.target(), 0);

        let (a, b) = tokio::join!(daemon.take_uv_env(), daemon.take_uv_env());

        for result in [a, b] {
            match result {
                Err(EnvAcquireError::BuildFailed { env_type, reason }) => {
                    assert_eq!(env_type, EnvType::Uv);
                    assert!(!reason.is_empty());
                }
                other => panic!("expected BuildFailed, got {:?}", other.map(|(env, _)| env)),
            }
        }
        let pool = daemon.uv_pool.lock().await;
        assert_eq!(
            pool.stats(),
            (0, 0),
            "on-demand builds never touch the pool"
        );
        assert!(pool.tracked_paths().is_empty(), "leases are released");
        drop(pool);
        let leftovers: Vec<_> = std::fs::read_dir(&daemon.config.cache_dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| is_on_demand_env_dir(&entry.file_name().to_string_lossy()))
            .collect();
        assert!(leftovers.is_empty(), "failed builds are deleted");
    }

    #[tokio::test]
    async fn pooled_take_at_target_zero_misses_without_building() {
        let temp_dir = TempDir::new().unwrap();
        let daemon = Daemon::new_for_test(lease_test_config(&temp_dir)).unwrap();

        let result = daemon.take_pooled_uv_env().await;

        assert!(matches!(
            result,
            Err(EnvAcquireError::PoolEmpty {
                env_type: EnvType::Uv
            })
        ));
        assert!(daemon.uv_pool.lock().await.tracked_paths().is_empty());
    }

    #[tokio::test]
    async fn host_managed_conda_warm_releases_reserved_slot() {
        let temp_dir = TempDir::new().unwrap();
        let daemon = Arc::new(Daemon::new_for_test(lease_test_config(&temp_dir)).unwrap());
        let _lease = daemon.host_environment.register(
            notebook_protocol::connection::EnvironmentHostCondaMode::HostManaged,
            notebook_protocol::connection::EnvironmentHostProjectFileOrder::Default,
        );
        {
            let mut pool = daemon.conda_pool.lock().await;
            pool.mark_warming(1);
            assert_eq!(pool.stats(), (0, 1));
        }

        // The warm pass reserved a slot, then the lease arrived before the
        // build started. The early return must give the slot back so a later
        // standalone pass can still refill the pool.
        daemon.create_conda_env().await;

        let (available, warming) = daemon.conda_pool.lock().await.stats();
        assert_eq!((available, warming), (0, 0));
    }

    /// A take that is already waiting for the pool must notice a new lease
    /// instead of building on demand when the lease zeroes the target.
    #[tokio::test]
    async fn waiting_conda_take_stops_when_a_host_takes_over() {
        let temp_dir = TempDir::new().unwrap();
        let daemon = Daemon::new_for_test(lease_test_config(&temp_dir)).unwrap();
        {
            let mut pool = daemon.conda_pool.lock().await;
            pool.set_target(1);
            pool.mark_warming(1);
        }
        let waiting = tokio::spawn({
            let daemon = daemon.clone();
            async move { daemon.take_conda_env().await.map(|(env, _)| env.venv_path) }
        });
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert!(!waiting.is_finished());

        let _lease = daemon.host_environment.register(
            notebook_protocol::connection::EnvironmentHostCondaMode::HostManaged,
            notebook_protocol::connection::EnvironmentHostProjectFileOrder::Default,
        );
        daemon.conda_pool.lock().await.set_target(0);
        daemon.pool_ready_conda.notify_waiters();

        let result = tokio::time::timeout(std::time::Duration::from_secs(5), waiting)
            .await
            .expect("the take wakes up")
            .unwrap();
        assert!(
            matches!(&result, Err(EnvAcquireError::BuildFailed { reason, .. })
                if reason.contains("managed by")),
            "{result:?}"
        );
    }

    /// The decision to build can predate a lease, so the build itself refuses.
    #[tokio::test]
    async fn on_demand_conda_build_refuses_under_a_host_lease() {
        let temp_dir = TempDir::new().unwrap();
        let daemon = Daemon::new_for_test(lease_test_config(&temp_dir)).unwrap();
        let _lease = daemon.host_environment.register(
            notebook_protocol::connection::EnvironmentHostCondaMode::HostManaged,
            notebook_protocol::connection::EnvironmentHostProjectFileOrder::Default,
        );

        let result = daemon
            .build_on_demand_env(EnvType::Conda, None)
            .await
            .map(|(env, _)| env.venv_path);

        assert!(
            matches!(&result, Err(EnvAcquireError::BuildFailed { reason, .. })
                if reason.contains("managed by")),
            "{result:?}"
        );
        assert!(daemon.conda_pool.lock().await.tracked_paths().is_empty());
    }

    #[test]
    fn build_failure_message_names_the_reason() {
        let error = EnvAcquireError::BuildFailed {
            env_type: EnvType::Conda,
            reason: "solver exploded".to_string(),
        };
        assert_eq!(
            error.to_string(),
            "conda environment build failed: solver exploded"
        );
    }

    #[test]
    fn warm_env_progress_maps_known_phases() {
        use kernel_env::EnvProgressPhase;
        let packages = vec!["ipykernel".to_string(), "pandas".to_string()];
        assert!(matches!(
            warm_env_progress_phase(EnvType::Uv, "venv", "creating", &packages),
            Some(EnvProgressPhase::CreatingVenv)
        ));
        assert!(matches!(
            warm_env_progress_phase(EnvType::Uv, "installing", "2 packages", &packages),
            Some(EnvProgressPhase::InstallingPackages { packages: ref p }) if *p == packages
        ));
        assert!(matches!(
            warm_env_progress_phase(EnvType::Conda, "resolving", "solving", &packages),
            Some(EnvProgressPhase::Solving { spec_count: 2 })
        ));
        assert!(matches!(
            warm_env_progress_phase(EnvType::Conda, "installing", "57 packages", &packages),
            Some(EnvProgressPhase::Installing { total: 57 })
        ));
        assert!(matches!(
            warm_env_progress_phase(EnvType::Conda, "installing", "many", &packages),
            Some(EnvProgressPhase::Installing { total: 2 })
        ));
        for phase in [
            "bootstrap",
            "vendor",
            "validating",
            "warming",
            "channels",
            "specs",
        ] {
            assert!(warm_env_progress_phase(EnvType::Uv, phase, "", &packages).is_none());
            assert!(warm_env_progress_phase(EnvType::Conda, phase, "", &packages).is_none());
        }
    }

    #[test]
    fn set_target_reports_changes() {
        let mut pool = Pool::new(2, 3600);
        assert!(!pool.set_target(2));
        assert!(pool.set_target(0));
        assert!(!pool.set_target(0));
    }

    /// A cancel signal that wins must reap the subprocess and report
    /// cancellation instead of a build failure.
    #[tokio::test]
    async fn spawn_warm_env_reports_cancellation() {
        let temp_dir = TempDir::new().unwrap();
        let daemon = Daemon::new_for_test(lease_test_config(&temp_dir)).unwrap();
        let env_dir = daemon.config.cache_dir.join("runtimed-uv-ondemand-cancel");

        let result = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            daemon.spawn_warm_env(
                EnvType::Uv,
                &env_dir,
                &[],
                &[],
                None,
                std::future::ready(()),
            ),
        )
        .await
        .expect("cancelled warm-env must be reaped promptly");

        assert_eq!(result.err().as_deref(), Some(WARM_ENV_CANCELLED));
    }

    /// A take waiting for warming must notice the target dropping to 0.
    #[tokio::test]
    async fn waiting_take_wakes_when_target_drops_to_zero() {
        let temp_dir = TempDir::new().unwrap();
        let config = DaemonConfig {
            uv_pool_size: 1,
            ..lease_test_config(&temp_dir)
        };
        let daemon = Daemon::new_for_test(config).unwrap();
        // Hold the pool in backoff so the take waits instead of retrying.
        daemon.uv_pool.lock().await.warming_failed_with_error(None);

        let take = tokio::spawn({
            let daemon = daemon.clone();
            async move { daemon.take_pooled_uv_env().await.map(|(env, _)| env) }
        });
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert!(!take.is_finished(), "take should be waiting for warming");

        // Same transition the warming loop applies on a settings change.
        {
            let mut pool = daemon.uv_pool.lock().await;
            if pool.set_target(0) {
                daemon.pool_ready_uv.notify_waiters();
            }
        }

        let result = tokio::time::timeout(std::time::Duration::from_secs(5), take)
            .await
            .expect("take must wake on the target change")
            .unwrap();
        assert!(matches!(
            result,
            Err(EnvAcquireError::PoolEmpty {
                env_type: EnvType::Uv
            })
        ));
    }
}
