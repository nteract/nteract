//! Shared kernel launch pipeline stages used by both manual `LaunchKernel`
//! (`requests/launch_kernel.rs`) and automatic launch (`notebook_sync_server/metadata.rs`).
//!
//! Centralizes environment preparation, `ipykernel` verification, trust-aware
//! error publication, kernel launch environment variable composition, and
//! terminal launch completion so both triggers share identical behavior and
//! cannot drift.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;

use tracing::{error, info, warn};

use notebook_doc::metadata::NotebookMetadataSnapshot;
use notebook_doc::presence;
use notebook_protocol::connection::{EnvSource, PackageManager};
use notebook_protocol::protocol::{FeatureFlags, LaunchedEnvConfig, LocalCondaEnvironment};
use runtime_doc::{KernelActivity, KernelErrorPayload, KernelErrorReason, RuntimeLifecycle};

use crate::daemon::Daemon;
use crate::notebook_sync_server::{
    acquire_prewarmed_env_with_capture, check_and_broadcast_sync_state, get_inline_conda_channels,
    get_inline_conda_deps, get_inline_conda_python, get_inline_uv_deps, get_inline_uv_prerelease,
    get_inline_uv_requires_python, missing_conda_env_yml_decision, prewarmed_acquire_error_details,
    publish_environment_launch_error_with_payload,
    reset_and_publish_environment_launch_error_with_payload, reset_starting_state,
    reset_starting_state_with_outcome, trust_allows_auto_launch_error_publish,
    try_conda_pool_for_inline_deps, try_uv_pool_for_inline_deps, update_kernel_presence_locked,
    KernelLaunchAttempt, KernelLaunchCommitRejection, NotebookRoom, ResetOutcome,
};
use crate::project_file::ProjectFileKind;
use crate::project_trust::TrustedProjectManifest;
use crate::protocol::NotebookResponse;
use crate::requests::guarded::{self, GuardRejection};
use crate::requests::local_environment_selection::EnvironmentApply;
use crate::shell_env_overlay::ShellEnvOverlay;

/// Identifies which entry point drove a kernel launch attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LaunchTrigger {
    /// Explicit user or programmatic `NotebookRequest::LaunchKernel`.
    Manual,
    /// Background auto-launch triggered by room open / metadata sync.
    Auto,
}

/// Inputs for [`prepare_environment`].
pub(crate) struct PrepareEnvContext<'a> {
    pub(crate) trigger: LaunchTrigger,
    pub(crate) daemon: &'a Arc<Daemon>,
    pub(crate) room: &'a NotebookRoom,
    pub(crate) kernel_type: &'a str,
    pub(crate) env_source: &'a EnvSource,
    pub(crate) metadata_snapshot: Option<&'a NotebookMetadataSnapshot>,
    pub(crate) trusted_project: Option<&'a TrustedProjectManifest>,
    pub(crate) notebook_path: Option<&'a Path>,
    /// Pre-extracted PEP 723 dependencies when the caller already scanned cells
    /// (auto-launch). When `None`, `prepare_environment` scans `room.doc` for
    /// `uv:pep723` / `pixi:pep723`.
    pub(crate) precomputed_pep723_deps: Option<&'a [String]>,
}

/// Prepared environment artifacts produced before spawning/restarting a kernel.
pub(crate) struct PreparedEnvironment {
    pub(crate) pooled_env: Option<crate::PooledEnv>,
    pub(crate) inline_deps: Option<Vec<String>>,
    pub(crate) pep723_dependencies: Vec<String>,
    pub(crate) uv_pyproject_offline: bool,
    pub(crate) pixi_toml_frozen: bool,
    pub(crate) feature_flags: FeatureFlags,
}

/// Failure from [`prepare_environment`].
pub(crate) enum PrepareEnvFailure {
    TrustRejected(GuardRejection),
    Error { message: String },
}

impl PrepareEnvFailure {
    pub(crate) fn into_response(self) -> NotebookResponse {
        match self {
            Self::TrustRejected(rejection) => rejection.into_response(),
            Self::Error { message } => NotebookResponse::Error { error: message },
        }
    }
}

/// Build kernel environment variables from the user shell overlay, merging
/// user shell `PATH` with daemon `PATH` so both daemon-managed tools (`uv`)
/// and user shell binaries (`~/.local/bin`, `/opt/homebrew/bin`, etc.) resolve.
pub(crate) fn overlay_env_vars(overlay: &Arc<ShellEnvOverlay>) -> HashMap<String, String> {
    let daemon_path = std::env::var("PATH").unwrap_or_default();
    overlay.build_kernel_env_vars(&daemon_path)
}

/// Merge daemon-required UV/Pixi env vars over a caller-provided base map
/// (such as the inherited shell overlay), giving UV/Pixi precedence.
pub(crate) fn merge_launch_env_vars(
    mut base: HashMap<String, String>,
    uv_pyproject_offline: bool,
    pixi_toml_frozen: bool,
) -> HashMap<String, String> {
    base.extend(crate::uv_project::uv_offline_env_vars(uv_pyproject_offline));
    base.extend(crate::pixi_project::pixi_frozen_env_vars(pixi_toml_frozen));
    base
}

/// Compose final kernel launch environment variables with canonical precedence:
/// shell overlay (if enabled, lowest) -> UV offline vars -> Pixi frozen vars (highest).
pub(crate) fn build_launch_env_vars(
    import_shell_environment: bool,
    overlay: &Arc<ShellEnvOverlay>,
    uv_pyproject_offline: bool,
    pixi_toml_frozen: bool,
) -> HashMap<String, String> {
    let base = if import_shell_environment {
        overlay_env_vars(overlay)
    } else {
        HashMap::new()
    };
    merge_launch_env_vars(base, uv_pyproject_offline, pixi_toml_frozen)
}

/// Resolve the prewarmed package baseline for `LaunchedEnvConfig`, falling back
/// to configured `default_pixi_packages` when Pixi launches on demand without a
/// pooled environment.
pub(crate) async fn resolve_prewarmed_packages(
    daemon: &Daemon,
    env_source: &EnvSource,
    pooled_env: Option<&crate::PooledEnv>,
) -> Option<Vec<String>> {
    if let Some(env) = pooled_env {
        Some(env.prewarmed_packages.clone())
    } else if env_source.package_manager() == Some(PackageManager::Pixi) {
        let pixi_defaults = daemon.default_pixi_packages().await;
        if pixi_defaults.is_empty() {
            None
        } else {
            Some(pixi_defaults)
        }
    } else {
        None
    }
}

async fn resolve_working_directory_for_room(
    room: &NotebookRoom,
    notebook_path: Option<&Path>,
) -> Option<String> {
    if let Some(dir) = notebook_path.and_then(|p| p.parent()) {
        return Some(dir.to_string_lossy().into_owned());
    }
    if let Some(path) = room.file_binding.path().await {
        if let Some(dir) = path.parent() {
            return Some(dir.to_string_lossy().into_owned());
        }
    }
    room.identity
        .working_dir
        .read()
        .await
        .as_ref()
        .map(|p| p.to_string_lossy().into_owned())
}

/// Publish an environment preparation failure with trigger-appropriate trust
/// handling: manual launches reset and publish `Error`; auto-launches reset
/// starting state to `NotStarted` and suppress publishing `Error` when
/// notebook trust blocks launch so the trust gate is not overwritten.
async fn fail_environment_launch(
    trigger: LaunchTrigger,
    room: &NotebookRoom,
    env_source: &EnvSource,
    reason: Option<KernelErrorReason>,
    details: &str,
) -> PrepareEnvFailure {
    fail_environment_launch_with_payload(trigger, room, env_source, reason, details, None).await
}

async fn fail_environment_launch_with_payload(
    trigger: LaunchTrigger,
    room: &NotebookRoom,
    env_source: &EnvSource,
    reason: Option<KernelErrorReason>,
    details: &str,
    payload: Option<&KernelErrorPayload>,
) -> PrepareEnvFailure {
    match trigger {
        LaunchTrigger::Manual => {
            reset_starting_state(room, None).await;
            publish_environment_launch_error_with_payload(
                room,
                env_source.as_str(),
                reason,
                details,
                payload,
            );
        }
        LaunchTrigger::Auto => {
            reset_and_publish_environment_launch_error_with_payload(
                room,
                env_source.as_str(),
                reason,
                details,
                payload,
            )
            .await;
        }
    }
    PrepareEnvFailure::Error {
        message: details.to_string(),
    }
}

/// Whether `env_source` acquires a prewarmed pool environment for a Python kernel.
///
/// `EnvSource::Prewarmed(_)` (UV, Conda, and Pixi), `EnvSource::Pep723(Conda)`
/// (which has no dedicated inline PEP 723 builder and falls back to the Conda
/// pool), and forward-compatible unknown sources pull from daemon pools.
/// Self-preparing sources handled in `prepare_environment`, borrowed local Conda
/// envs, installed kernelspecs, and Deno never pull from pools.
pub(crate) fn should_acquire_pool_env(kernel_type: &str, env_source: &EnvSource) -> bool {
    if kernel_type == "deno" {
        return false;
    }
    match env_source {
        EnvSource::ExistingConda
        | EnvSource::Kernelspec
        | EnvSource::Deno
        | EnvSource::Pyproject
        | EnvSource::PixiToml
        | EnvSource::EnvYml
        | EnvSource::Inline(PackageManager::Uv | PackageManager::Conda | PackageManager::Pixi)
        | EnvSource::Pep723(PackageManager::Uv | PackageManager::Pixi) => false,
        EnvSource::Pep723(PackageManager::Conda)
        | EnvSource::Prewarmed(_)
        | EnvSource::Inline(PackageManager::Unknown(_))
        | EnvSource::Pep723(PackageManager::Unknown(_))
        | EnvSource::Unknown(_) => true,
    }
}

/// Pre-flight check that a trusted `pixi.toml` declares `ipykernel`.
///
/// Unlike UV (`uv run --with ipykernel`) and `conda:env_yml` (daemon appends
/// `ipykernel` pre-sync), pixi treats `pixi.toml` as the sole source of truth.
/// Publishes typed `KernelErrorReason::MissingIpykernel` atomically without
/// calling `reset_starting_state` (no runtime agent has spawned yet, and an
/// intermediate `NotStarted` write would race with concurrent retries).
pub(crate) async fn verify_pixi_toml_ipykernel(
    trigger: LaunchTrigger,
    room: &NotebookRoom,
    env_source: &EnvSource,
    trusted_project: Option<&TrustedProjectManifest>,
) -> Result<(), String> {
    if !matches!(env_source, EnvSource::PixiToml) {
        return Ok(());
    }
    let Some(path) = trusted_project
        .filter(|t| *t.kind() == ProjectFileKind::PixiToml)
        .map(|t| t.path())
    else {
        return Ok(());
    };

    let has_ipykernel = match kernel_launch::tools::pixi_info(path).await {
        Ok(info) => info.has_ipykernel(),
        Err(e) => {
            warn!(
                "[notebook-sync] pixi info failed, falling back to line scan: {}",
                e
            );
            crate::project_file::pixi_toml_has_ipykernel(path)
        }
    };
    if has_ipykernel {
        return Ok(());
    }

    warn!(
        "[notebook-sync] pixi.toml at {:?} does not declare ipykernel — cannot launch kernel",
        path
    );
    let details =
        "ipykernel not found in pixi.toml — run `pixi add ipykernel` in your project directory"
            .to_string();
    if room.local_environment_selection.is_preparing() {
        return Err(details);
    }
    if trigger == LaunchTrigger::Auto && !trust_allows_auto_launch_error_publish(room).await {
        reset_starting_state(room, None).await;
        return Err(details);
    }
    let env_source_label = env_source.as_str().to_string();
    if let Some(Err(e)) = room.commit_unless_launch_cancelled(|| {
        room.state.with_doc(|sd| {
            let _ = sd.clear_env_progress();
            sd.set_lifecycle_with_error(
                &RuntimeLifecycle::Error,
                Some(KernelErrorReason::MissingIpykernel),
            )?;
            sd.set_kernel_info("python", "python", &env_source_label)?;
            Ok(())
        })
    }) {
        warn!("[runtime-state] {}", e);
    }
    Err(details)
}

/// Transition to `PreparingEnv`, acquire or prepare the kernel environment,
/// verify `ipykernel` in inline/PEP 723 caches, and register the env path for
/// GC protection before runtime-agent spawn.
pub(crate) async fn prepare_environment(
    ctx: PrepareEnvContext<'_>,
) -> Result<PreparedEnvironment, PrepareEnvFailure> {
    let PrepareEnvContext {
        trigger,
        daemon,
        room,
        kernel_type,
        env_source,
        metadata_snapshot,
        trusted_project,
        notebook_path,
        precomputed_pep723_deps,
    } = ctx;

    // Transition to `PreparingEnv` before any prewarmed pool build, inline
    // cache build, or project sync begins.
    if let Some(Err(e)) = room.commit_unless_launch_cancelled(|| {
        room.state
            .with_doc(|sd| sd.set_lifecycle(&RuntimeLifecycle::PreparingEnv))
    }) {
        warn!("[runtime-state] {}", e);
    }

    if room.is_conda_host_managed()
        && matches!(
            env_source,
            EnvSource::Prewarmed(PackageManager::Conda) | EnvSource::Pep723(PackageManager::Conda)
        )
    {
        let working_directory = resolve_working_directory_for_room(room, notebook_path).await;
        let payload = KernelErrorPayload {
            working_directory,
            env_source: Some(env_source.as_str().to_string()),
            ..Default::default()
        };
        return Err(fail_environment_launch_with_payload(
            trigger,
            room,
            env_source,
            Some(KernelErrorReason::HostCondaSetupRequired),
            "Conda environment setup is managed by Kilo Desktop.",
            Some(&payload),
        )
        .await);
    }

    // Acquire prewarmed pool environment when this source uses daemon pools.
    // All prewarmed sources (UV, Conda, and Pixi) route through
    // `acquire_prewarmed_env_with_capture` so reopen cache-hits reuse claimed
    // envs and `pixi:prewarmed` pulls from the Pixi pool rather than UV.
    let pooled_env = if !should_acquire_pool_env(kernel_type, env_source) {
        if kernel_type == "deno" {
            info!("[notebook-sync] Deno kernel (no pooled env)");
        } else if env_source.prepares_own_env() {
            info!(
                "[notebook-sync] {} prepares its own env, no pool env needed",
                env_source.as_str()
            );
        }
        None
    } else {
        match acquire_prewarmed_env_with_capture(
            env_source.as_str(),
            daemon,
            room,
            metadata_snapshot,
        )
        .await
        {
            Ok(Some(env)) => {
                info!(
                    "[notebook-sync] Acquired {} env: {:?}",
                    env_source.as_str(),
                    env.python_path
                );
                // Protect the acquired env under `runtime_agent_env_path`
                // through the rest of the launch flow (covers reopen cache-hit
                // paths as well as freshly claimed pool envs).
                let mut ep = room.runtime_agent_env_path.write().await;
                *ep = Some(env.venv_path.clone());
                drop(ep);
                Some(env)
            }
            Ok(None) => None,
            Err(acquire_error) => {
                let details = prewarmed_acquire_error_details(env_source.as_str(), &acquire_error);
                error!("[notebook-sync] {}", details);
                fail_environment_launch(
                    trigger,
                    room,
                    env_source,
                    Some(KernelErrorReason::EnvironmentPrepareFailed),
                    &details,
                )
                .await;
                return Err(PrepareEnvFailure::Error {
                    message: match trigger {
                        LaunchTrigger::Manual => acquire_error.to_string(),
                        LaunchTrigger::Auto => details,
                    },
                });
            }
        }
    };

    let progress_handler: Arc<dyn kernel_env::ProgressHandler> = Arc::new(
        crate::inline_env::RuntimeDocProgressHandler::new_for_launch(
            room.state.clone(),
            room.current_launch_cancellation_receiver(),
        ),
    );

    // Fetch feature flags up front so inline cache hits can refresh vendored
    // launcher files when `bootstrap_dx` is active.
    let feature_flags = daemon.feature_flags().await;
    let bootstrap_dx = feature_flags.bootstrap_dx;

    let mut pep723_dependencies = Vec::new();
    let (pooled_env, inline_deps) = match env_source {
        EnvSource::Pep723(PackageManager::Uv) => {
            prepare_uv_pep723_env(
                trigger,
                room,
                env_source,
                precomputed_pep723_deps,
                progress_handler.clone(),
                &mut pep723_dependencies,
            )
            .await?
        }
        EnvSource::Inline(PackageManager::Uv) => {
            prepare_uv_inline_env_for_launch(
                trigger,
                daemon,
                room,
                env_source,
                metadata_snapshot,
                bootstrap_dx,
                progress_handler.clone(),
                pooled_env,
            )
            .await?
        }
        EnvSource::Inline(PackageManager::Conda) => {
            prepare_conda_inline_env_for_launch(
                trigger,
                daemon,
                room,
                env_source,
                metadata_snapshot,
                notebook_path,
                progress_handler.clone(),
                pooled_env,
            )
            .await?
        }
        EnvSource::EnvYml => {
            prepare_conda_env_yml_for_launch(
                trigger,
                room,
                env_source,
                metadata_snapshot,
                trusted_project,
                progress_handler.clone(),
            )
            .await?
        }
        EnvSource::Inline(PackageManager::Pixi) => {
            // pixi exec handles its own env caching — extract deps for -w flags.
            let deps = metadata_snapshot
                .and_then(|s| s.runt.pixi.as_ref())
                .map(|p| p.dependencies.clone())
                .unwrap_or_default();
            let deps = crate::inline_env::inline_deps_with_conda_required_packages(&deps);
            if !deps.is_empty() {
                info!("[notebook-sync] pixi:inline deps for pixi exec: {:?}", deps);
                (None, Some(deps))
            } else {
                (pooled_env, None)
            }
        }
        EnvSource::Pep723(PackageManager::Pixi) => {
            let extracted = if let Some(deps) = precomputed_pep723_deps {
                (!deps.is_empty()).then(|| deps.to_vec())
            } else {
                let cells = room.doc.read().await.get_cells();
                match notebook_doc::pep723::find_pep723_in_cells(&cells) {
                    Ok(Some(meta)) if !meta.dependencies.is_empty() => Some(meta.dependencies),
                    _ => None,
                }
            };
            if let Some(raw_deps) = extracted {
                pep723_dependencies = raw_deps.clone();
                let deps = crate::inline_env::inline_deps_with_conda_required_packages(&raw_deps);
                info!("[notebook-sync] pixi:pep723 deps for pixi exec: {:?}", deps);
                (None, Some(deps))
            } else {
                (pooled_env, None)
            }
        }
        _ => (pooled_env, None),
    };

    let mut uv_pyproject_offline = false;
    let mut pixi_toml_frozen = false;
    if let (EnvSource::Pyproject, Some(trusted)) = (env_source, trusted_project) {
        match crate::uv_project::prepare_uv_pyproject_environment(
            trusted,
            notebook_path,
            bootstrap_dx,
            progress_handler.clone(),
        )
        .await
        {
            Ok(offline) => {
                uv_pyproject_offline = offline;
                if let Err(e) = room.state.with_doc(|sd| sd.clear_env_progress()) {
                    warn!("[runtime-state] {}", e);
                }
            }
            Err(e) => {
                let details = format!("Failed to prepare UV project environment: {e}");
                error!("[notebook-sync] {}", details);
                return Err(fail_environment_launch(
                    trigger,
                    room,
                    env_source,
                    Some(KernelErrorReason::EnvironmentPrepareFailed),
                    &details,
                )
                .await);
            }
        }
    } else if let (EnvSource::PixiToml, Some(trusted)) = (env_source, trusted_project) {
        let outcome =
            crate::pixi_project::prepare_pixi_toml_environment(trusted, progress_handler.clone())
                .await;
        // Always clear `ProjectPreparing` progress so a fallback launch does
        // not leave "preparing pixi" pinned in the UI once the kernel is idle.
        if let Err(e) = room.state.with_doc(|sd| sd.clear_env_progress()) {
            warn!("[runtime-state] {}", e);
        }
        match outcome {
            crate::pixi_project::PixiPrepareOutcome::SkipOrOnline => {}
            crate::pixi_project::PixiPrepareOutcome::Frozen => {
                pixi_toml_frozen = true;
            }
            crate::pixi_project::PixiPrepareOutcome::OfflineUnrecoverable(e) => {
                let details = format!("Failed to prepare pixi:toml environment: {e}");
                error!("[notebook-sync] {}", details);
                return Err(fail_environment_launch(
                    trigger,
                    room,
                    env_source,
                    Some(KernelErrorReason::EnvironmentPrepareFailed),
                    &details,
                )
                .await);
            }
        }
    }

    // Verify `ipykernel` is importable in inline / PEP 723 cached envs before
    // spawning the kernel so stale caches surface typed `MissingIpykernel`.
    verify_prepared_ipykernel(trigger, room, env_source, pooled_env.as_ref()).await?;

    // Protect prepared env directories from GC before any further async work
    // (agent spawn, connect wait).
    if let Some(ref env) = pooled_env {
        let mut ep = room.runtime_agent_env_path.write().await;
        *ep = Some(env.venv_path.clone());
    }

    Ok(PreparedEnvironment {
        pooled_env,
        inline_deps,
        pep723_dependencies,
        uv_pyproject_offline,
        pixi_toml_frozen,
        feature_flags,
    })
}

async fn prepare_uv_pep723_env(
    trigger: LaunchTrigger,
    room: &NotebookRoom,
    env_source: &EnvSource,
    precomputed_pep723_deps: Option<&[String]>,
    progress_handler: Arc<dyn kernel_env::ProgressHandler>,
    pep723_dependencies: &mut Vec<String>,
) -> Result<(Option<crate::PooledEnv>, Option<Vec<String>>), PrepareEnvFailure> {
    let pep723_deps = if let Some(deps) = precomputed_pep723_deps {
        (!deps.is_empty()).then(|| deps.to_vec())
    } else {
        let cells = room.doc.read().await.get_cells();
        match notebook_doc::pep723::find_pep723_in_cells(&cells) {
            Ok(Some(m)) if !m.dependencies.is_empty() => Some(m.dependencies),
            Ok(_) => None,
            Err(e) => {
                error!(
                    "[notebook-sync] Invalid PEP 723 metadata in notebook: {}",
                    e
                );
                let details = format!("Invalid PEP 723 metadata in notebook: {}", e);
                return Err(fail_environment_launch(
                    trigger,
                    room,
                    env_source,
                    Some(KernelErrorReason::EnvironmentPrepareFailed),
                    &details,
                )
                .await);
            }
        }
    };

    let Some(deps) = pep723_deps else {
        return match trigger {
            LaunchTrigger::Manual => {
                let details = "No PEP 723 dependencies found in notebook cells for requested env_source \"uv:pep723\"";
                Err(fail_environment_launch(
                    trigger,
                    room,
                    env_source,
                    Some(KernelErrorReason::EnvironmentPrepareFailed),
                    details,
                )
                .await)
            }
            LaunchTrigger::Auto => Ok((None, None)),
        };
    };

    *pep723_dependencies = deps.clone();
    if let Err(rejection) = guarded::ensure_trusted_pep723(room, &deps).await {
        reset_starting_state(room, None).await;
        return Err(PrepareEnvFailure::TrustRejected(rejection));
    }

    info!(
        "[notebook-sync] Preparing cached UV env for PEP 723 deps: {:?}",
        deps
    );
    match crate::inline_env::prepare_uv_inline_env(&deps, None, None, progress_handler).await {
        Ok(prepared) => {
            info!(
                "[notebook-sync] Using cached PEP 723 env at {:?}",
                prepared.python_path
            );
            let env = Some(crate::PooledEnv {
                env_type: crate::EnvType::Uv,
                venv_path: prepared.env_path,
                python_path: prepared.python_path,
                prewarmed_packages: vec![],
            });
            Ok((env, Some(deps)))
        }
        Err(e) => {
            let details = format!("Failed to prepare PEP 723 environment: {}", e);
            error!("[notebook-sync] {}", details);
            Err(fail_environment_launch(
                trigger,
                room,
                env_source,
                Some(KernelErrorReason::EnvironmentPrepareFailed),
                &details,
            )
            .await)
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn prepare_uv_inline_env_for_launch(
    trigger: LaunchTrigger,
    daemon: &Arc<Daemon>,
    room: &NotebookRoom,
    env_source: &EnvSource,
    metadata_snapshot: Option<&NotebookMetadataSnapshot>,
    bootstrap_dx: bool,
    progress_handler: Arc<dyn kernel_env::ProgressHandler>,
    pooled_env: Option<crate::PooledEnv>,
) -> Result<(Option<crate::PooledEnv>, Option<Vec<String>>), PrepareEnvFailure> {
    let Some(deps) = metadata_snapshot.and_then(get_inline_uv_deps) else {
        return Ok((pooled_env, None));
    };

    let prerelease = metadata_snapshot.and_then(get_inline_uv_prerelease);
    let requires_python = metadata_snapshot.and_then(get_inline_uv_requires_python);

    // Fast path: check inline env cache first (instant on hit).
    // `check_uv_inline_cache` re-vendors the launcher on hit when
    // `bootstrap_dx` is on so stale caches match the current layout.
    if let Some(cached) = crate::inline_env::check_uv_inline_cache(
        &deps,
        requires_python.as_deref(),
        prerelease.as_deref(),
        bootstrap_dx,
    )
    .await
    {
        info!(
            "[notebook-sync] UV inline cache hit at {:?}",
            cached.python_path
        );
        let env = Some(crate::PooledEnv {
            env_type: crate::EnvType::Uv,
            venv_path: cached.env_path,
            python_path: cached.python_path,
            prewarmed_packages: vec![],
        });
        return Ok((env, Some(deps)));
    }

    // Try pool reuse for bare deps without prerelease.
    if prerelease.is_none() {
        if let Ok((mut pooled, pool_pkgs)) = try_uv_pool_for_inline_deps(
            &deps,
            requires_python.as_deref(),
            daemon,
            room,
            progress_handler.clone(),
        )
        .await
        {
            pooled.prewarmed_packages = pool_pkgs;
            return Ok((Some(pooled), Some(deps)));
        }
    }

    // Pool path unavailable/failed or prerelease requested — full cached build.
    info!(
        "[notebook-sync] Preparing cached UV env for inline deps: {:?} (prerelease: {:?})",
        deps, prerelease
    );
    match crate::inline_env::prepare_uv_inline_env(
        &deps,
        requires_python.as_deref(),
        prerelease.as_deref(),
        progress_handler,
    )
    .await
    {
        Ok(prepared) => {
            let env = Some(crate::PooledEnv {
                env_type: crate::EnvType::Uv,
                venv_path: prepared.env_path,
                python_path: prepared.python_path,
                prewarmed_packages: vec![],
            });
            Ok((env, Some(deps)))
        }
        Err(e) => {
            let details = format!("Failed to prepare inline environment: {}", e);
            error!("[notebook-sync] {}", details);
            Err(fail_environment_launch(
                trigger,
                room,
                env_source,
                Some(KernelErrorReason::EnvironmentPrepareFailed),
                &details,
            )
            .await)
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn prepare_conda_inline_env_for_launch(
    trigger: LaunchTrigger,
    daemon: &Arc<Daemon>,
    room: &NotebookRoom,
    env_source: &EnvSource,
    metadata_snapshot: Option<&NotebookMetadataSnapshot>,
    notebook_path: Option<&Path>,
    progress_handler: Arc<dyn kernel_env::ProgressHandler>,
    pooled_env: Option<crate::PooledEnv>,
) -> Result<(Option<crate::PooledEnv>, Option<Vec<String>>), PrepareEnvFailure> {
    if room.is_conda_host_managed() {
        let working_directory = resolve_working_directory_for_room(room, notebook_path).await;
        let deps = metadata_snapshot.and_then(get_inline_conda_deps);
        let channels = metadata_snapshot.map(get_inline_conda_channels);
        let payload = KernelErrorPayload {
            working_directory,
            channels,
            dependencies: deps,
            python: metadata_snapshot.and_then(get_inline_conda_python),
            env_source: Some(env_source.as_str().to_string()),
            ..Default::default()
        };
        return Err(fail_environment_launch_with_payload(
            trigger,
            room,
            env_source,
            Some(KernelErrorReason::CondaHostManaged),
            "Conda environments and dependencies are managed by Kilo Desktop.",
            Some(&payload),
        )
        .await);
    }

    let Some(deps) = metadata_snapshot.and_then(get_inline_conda_deps) else {
        return Ok((pooled_env, None));
    };

    let channels = metadata_snapshot
        .map(get_inline_conda_channels)
        .unwrap_or_else(|| vec!["conda-forge".to_string()]);
    let python = metadata_snapshot.and_then(get_inline_conda_python);
    let python = python.as_deref();

    if let Some(cached) = crate::inline_env::check_conda_inline_cache(&deps, &channels, python) {
        info!(
            "[notebook-sync] Conda inline cache hit at {:?}",
            cached.python_path
        );
        let env = Some(crate::PooledEnv {
            env_type: crate::EnvType::Conda,
            venv_path: cached.env_path,
            python_path: cached.python_path,
            prewarmed_packages: vec![],
        });
        return Ok((env, Some(deps)));
    }

    // Try pool reuse (only for default conda-forge channel).
    if let Ok((mut pooled, pool_pkgs)) = try_conda_pool_for_inline_deps(
        &deps,
        &channels,
        python,
        daemon,
        room,
        progress_handler.clone(),
    )
    .await
    {
        pooled.prewarmed_packages = pool_pkgs;
        return Ok((Some(pooled), Some(deps)));
    }

    info!(
        "[notebook-sync] Preparing cached Conda env for inline deps: {:?} (channels: {:?})",
        deps, channels
    );
    match crate::inline_env::prepare_conda_inline_env(&deps, &channels, python, progress_handler)
        .await
    {
        Ok(prepared) => {
            let env = Some(crate::PooledEnv {
                env_type: crate::EnvType::Conda,
                venv_path: prepared.env_path,
                python_path: prepared.python_path,
                prewarmed_packages: vec![],
            });
            Ok((env, Some(deps)))
        }
        Err(e) => {
            let details = format!("Failed to prepare conda inline environment: {}", e);
            error!("[notebook-sync] {}", details);
            Err(fail_environment_launch(
                trigger,
                room,
                env_source,
                Some(KernelErrorReason::EnvironmentPrepareFailed),
                &details,
            )
            .await)
        }
    }
}

async fn prepare_conda_env_yml_for_launch(
    trigger: LaunchTrigger,
    room: &NotebookRoom,
    env_source: &EnvSource,
    metadata_snapshot: Option<&NotebookMetadataSnapshot>,
    trusted_project: Option<&TrustedProjectManifest>,
    progress_handler: Arc<dyn kernel_env::ProgressHandler>,
) -> Result<(Option<crate::PooledEnv>, Option<Vec<String>>), PrepareEnvFailure> {
    let Some(trusted_yml) =
        trusted_project.filter(|t| *t.kind() == ProjectFileKind::EnvironmentYml)
    else {
        let details = "conda:env_yml requested but no environment.yml was found";
        warn!("[notebook-sync] {}", details);
        return Err(fail_environment_launch(
            trigger,
            room,
            env_source,
            Some(KernelErrorReason::EnvironmentPrepareFailed),
            details,
        )
        .await);
    };

    let env_config = match crate::project_file::parse_environment_yml(trusted_yml.path()) {
        Ok(config) => config,
        Err(e) => {
            let details = format!("Failed to parse environment.yml: {}", e);
            error!("[notebook-sync] {}", details);
            return Err(fail_environment_launch(
                trigger,
                room,
                env_source,
                Some(KernelErrorReason::EnvironmentPrepareFailed),
                &details,
            )
            .await);
        }
    };

    // The directory is trusted, so a missing env is built here like uv and
    // pixi build theirs. Trust is the consent for the build.
    let detected_yml = trusted_yml.detected();
    if room.is_conda_host_managed() {
        let mut payload_deps = Vec::new();
        if let Some(ref py) = env_config.python {
            if py.starts_with(['=', '<', '>', '!']) {
                payload_deps.push(format!("python{py}"));
            } else {
                payload_deps.push(format!("python={py}"));
            }
        }
        payload_deps.extend(env_config.dependencies.iter().cloned());

        let declared_prefix = env_config.prefix.as_ref().map(|p| {
            if p.is_absolute() {
                p.clone()
            } else {
                detected_yml
                    .path
                    .parent()
                    .map(|dir| dir.join(p))
                    .unwrap_or_else(|| p.clone())
            }
        });
        let existing_prefix = if let Some(ref prefix) = declared_prefix {
            Some(prefix.clone())
        } else if let Some(ref name) = env_config.name {
            crate::project_file::find_named_conda_env(name)
        } else {
            None
        };
        let working_directory = detected_yml
            .path
            .parent()
            .map(|p| p.to_string_lossy().into_owned());
        let yml_path = Some(detected_yml.path.to_string_lossy().into_owned());
        let python_path = existing_prefix
            .as_ref()
            .map(|p| crate::project_file::conda_python_path(p))
            .filter(|p| p.exists());

        let (Some(conda_prefix), Some(python_path)) = (existing_prefix, python_path) else {
            let env_label = env_config
                .name
                .as_deref()
                .or_else(|| {
                    declared_prefix
                        .as_ref()
                        .and_then(|p| p.file_name())
                        .and_then(|n| n.to_str())
                })
                .unwrap_or("environment");
            let details = format!(
                "Conda environment '{}' for {} is not built yet.",
                env_label,
                detected_yml.path.display()
            );
            let payload = KernelErrorPayload {
                working_directory,
                yml_path,
                env_name: env_config.name.clone(),
                prefix: declared_prefix.map(|p| p.to_string_lossy().into_owned()),
                channels: (!env_config.channels.is_empty()).then(|| env_config.channels.clone()),
                dependencies: (!payload_deps.is_empty()).then(|| payload_deps.clone()),
                python: env_config.python.clone(),
                env_source: Some(env_source.as_str().to_string()),
            };
            return Err(fail_environment_launch_with_payload(
                trigger,
                room,
                env_source,
                Some(KernelErrorReason::CondaEnvYmlMissing),
                &details,
                Some(&payload),
            )
            .await);
        };

        if let Some(ref requested) = env_config.python {
            if !kernel_env::conda::installed_python_matches_constraint(&conda_prefix, requested) {
                let installed = kernel_env::conda::detect_installed_python_version(&conda_prefix)
                    .unwrap_or_else(|| "unknown".to_string());
                let details = format!(
                    "Conda env {:?} has Python {} but environment.yml requests python={}.",
                    conda_prefix, installed, requested
                );
                let payload = KernelErrorPayload {
                    working_directory,
                    yml_path,
                    env_name: env_config.name.clone(),
                    prefix: Some(conda_prefix.to_string_lossy().into_owned()),
                    channels: (!env_config.channels.is_empty())
                        .then(|| env_config.channels.clone()),
                    dependencies: (!payload_deps.is_empty()).then(|| payload_deps.clone()),
                    python: env_config.python.clone(),
                    env_source: Some(env_source.as_str().to_string()),
                };
                return Err(fail_environment_launch_with_payload(
                    trigger,
                    room,
                    env_source,
                    Some(KernelErrorReason::CondaEnvYmlMissing),
                    &details,
                    Some(&payload),
                )
                .await);
            }
        }

        let diagnostic = kernel_env::diagnose_ipykernel_async(&python_path).await;
        if !diagnostic.is_present() {
            match diagnostic {
                kernel_env::IpykernelDiagnostic::Missing { .. }
                | kernel_env::IpykernelDiagnostic::SitePackagesMismatch { .. } => {
                    let details = format!(
                        "ipykernel is not installed or importable in Conda environment {:?}",
                        conda_prefix
                    );
                    let payload = KernelErrorPayload {
                        working_directory,
                        yml_path,
                        env_name: env_config.name.clone(),
                        prefix: Some(conda_prefix.to_string_lossy().into_owned()),
                        channels: (!env_config.channels.is_empty())
                            .then(|| env_config.channels.clone()),
                        dependencies: (!payload_deps.is_empty()).then(|| payload_deps.clone()),
                        python: env_config.python.clone(),
                        env_source: Some(env_source.as_str().to_string()),
                    };
                    return Err(fail_environment_launch_with_payload(
                        trigger,
                        room,
                        env_source,
                        Some(KernelErrorReason::MissingIpykernel),
                        &details,
                        Some(&payload),
                    )
                    .await);
                }
                kernel_env::IpykernelDiagnostic::InterpreterProbeFailed { message, .. } => {
                    let details = format!(
                        "Failed to probe Python interpreter at {:?}: {}",
                        python_path, message
                    );
                    let payload = KernelErrorPayload {
                        working_directory,
                        yml_path,
                        env_name: env_config.name.clone(),
                        prefix: Some(conda_prefix.to_string_lossy().into_owned()),
                        channels: (!env_config.channels.is_empty())
                            .then(|| env_config.channels.clone()),
                        dependencies: (!payload_deps.is_empty()).then(|| payload_deps.clone()),
                        python: env_config.python.clone(),
                        env_source: Some(env_source.as_str().to_string()),
                    };
                    return Err(fail_environment_launch_with_payload(
                        trigger,
                        room,
                        env_source,
                        Some(KernelErrorReason::CondaEnvYmlMissing),
                        &details,
                        Some(&payload),
                    )
                    .await);
                }
                kernel_env::IpykernelDiagnostic::Present { .. } => {}
            }
        }

        info!(
            "[notebook-sync] HostManaged conda:env_yml launching directly from existing prefix {:?}",
            conda_prefix
        );
        let env = Some(crate::PooledEnv {
            env_type: crate::EnvType::Conda,
            venv_path: conda_prefix,
            python_path,
            prewarmed_packages: vec![],
        });
        return Ok((env, metadata_snapshot.and_then(get_inline_conda_deps)));
    }

    if let Some(decision) = missing_conda_env_yml_decision(&detected_yml) {
        info!(
            "[notebook-sync] Building conda env '{}' from trusted {:?}",
            decision.label, detected_yml.path
        );
    }

    // Track whether the env is daemon-owned (safe to auto-rebuild) vs.
    // user-managed (prefix: field or pre-existing named env).
    let (conda_prefix, is_daemon_owned_env) = if let Some(ref prefix) = env_config.prefix {
        (prefix.clone(), false)
    } else if let Some(ref name) = env_config.name {
        match crate::project_file::find_named_conda_env(name) {
            Some(found) => (found, false),
            None => (
                crate::project_file::default_conda_envs_dir().join(name),
                true,
            ),
        }
    } else {
        let cache_dir = crate::paths::env_yml_conda_cache_dir();
        let conda_deps_tmp = kernel_env::CondaDependencies {
            dependencies: env_config.dependencies.clone(),
            channels: env_config.channels.clone(),
            python: env_config.python.clone(),
            env_id: None,
        };
        (
            cache_dir.join(kernel_env::conda::compute_env_hash(&conda_deps_tmp)),
            true,
        )
    };

    // Merge env.yml deps with any CRDT notebook deps (additive).
    let mut all_deps = env_config.dependencies.clone();
    if let Some(crdt_deps) = metadata_snapshot.and_then(get_inline_conda_deps) {
        let base_names: HashSet<String> = all_deps
            .iter()
            .map(|d| notebook_doc::metadata::extract_package_name(d).to_lowercase())
            .collect();
        for dep in &crdt_deps {
            let name = notebook_doc::metadata::extract_package_name(dep).to_lowercase();
            if !base_names.contains(&name) {
                all_deps.push(dep.clone());
            }
        }
    }

    // Always include ipykernel and pip so `%pip` installs into this prepared Conda env.
    let base_names: HashSet<String> = all_deps
        .iter()
        .map(|d| notebook_doc::metadata::extract_package_name(d).to_lowercase())
        .collect();
    if !base_names.contains("ipykernel") {
        all_deps.push("ipykernel".to_string());
    }
    if !base_names.contains("pip") {
        all_deps.push("pip".to_string());
    }

    let channels = if env_config.channels.is_empty() {
        vec!["conda-forge".to_string()]
    } else {
        env_config.channels.clone()
    };

    let env_name_display = env_config.name.as_deref().unwrap_or("<unnamed>");
    info!(
        "[notebook-sync] conda:env_yml: env '{}' at {:?} with {} deps",
        env_name_display,
        conda_prefix,
        all_deps.len()
    );

    let conda_deps = kernel_env::CondaDependencies {
        dependencies: all_deps,
        channels,
        python: env_config.python.clone(),
        env_id: None,
    };

    let python_path = crate::project_file::conda_python_path(&conda_prefix);
    let python_version_ok = if python_path.exists() {
        if let Some(ref requested) = env_config.python {
            let matches =
                kernel_env::conda::installed_python_matches_constraint(&conda_prefix, requested);
            if !matches {
                let installed = kernel_env::conda::detect_installed_python_version(&conda_prefix)
                    .unwrap_or_else(|| "unknown".to_string());
                if is_daemon_owned_env {
                    warn!(
                        "[notebook-sync] conda:env_yml Python mismatch: \
                         environment.yaml requests python={} but env has {}; \
                         rebuilding daemon-owned env",
                        requested, installed
                    );
                    if let Err(e) = tokio::fs::remove_dir_all(&conda_prefix).await {
                        warn!(
                            "[notebook-sync] Failed to remove mismatched env {:?}: {}",
                            conda_prefix, e
                        );
                    }
                    false
                } else {
                    let details = format!(
                        "Conda env {:?} has Python {} but environment.yml requests \
                         python={}. This is a user-managed env — rebuild it manually \
                         with: conda env remove -n {} && conda env create -f environment.yml",
                        conda_prefix,
                        installed,
                        requested,
                        env_config.name.as_deref().unwrap_or("<env>"),
                    );
                    warn!("[notebook-sync] {}", details);
                    return Err(
                        fail_environment_launch(trigger, room, env_source, None, &details).await,
                    );
                }
            } else {
                true
            }
        } else {
            true
        }
    } else {
        false
    };

    // Re-check python_path after potential env removal.
    let python_path = crate::project_file::conda_python_path(&conda_prefix);
    if python_path.exists() && python_version_ok {
        if conda_prefix.starts_with(crate::paths::env_yml_conda_cache_dir()) {
            kernel_env::gc::touch_last_used(&conda_prefix).await;
        }
        let conda_env = kernel_env::CondaEnvironment {
            env_path: conda_prefix.clone(),
            python_path: python_path.clone(),
        };
        if let Err(e) = kernel_env::conda::sync_dependencies(
            &conda_env,
            &conda_deps,
            if is_daemon_owned_env {
                kernel_env::EnvOwnership::Daemon
            } else {
                kernel_env::EnvOwnership::User
            },
            progress_handler.clone(),
        )
        .await
        {
            let details = format!("conda:env_yml sync into existing env failed: {}", e);
            error!("[notebook-sync] {}", details);
            return Err(fail_environment_launch(
                trigger,
                room,
                env_source,
                Some(KernelErrorReason::CondaEnvBuildFailed),
                &details,
            )
            .await);
        }
        // Terminal phase so the progress banner clears.
        progress_handler.on_progress(
            "conda",
            kernel_env::EnvProgressPhase::Ready {
                env_path: conda_prefix.to_string_lossy().into_owned(),
                python_path: python_path.to_string_lossy().into_owned(),
            },
        );
        let env = Some(crate::PooledEnv {
            env_type: crate::EnvType::Conda,
            venv_path: conda_prefix,
            python_path,
            prewarmed_packages: vec![],
        });
        return Ok((env, metadata_snapshot.and_then(get_inline_conda_deps)));
    }

    let parent = conda_prefix.parent().unwrap_or_else(|| Path::new("/tmp"));
    if let Err(e) = tokio::fs::create_dir_all(parent).await {
        let details = format!("Failed to create conda envs directory {:?}: {}", parent, e);
        error!("[notebook-sync] {}", details);
        return Err(fail_environment_launch(
            trigger,
            room,
            env_source,
            Some(KernelErrorReason::CondaEnvBuildFailed),
            &details,
        )
        .await);
    }

    match kernel_env::conda::prepare_environment_in(&conda_deps, parent, progress_handler).await {
        Ok(prepared) => {
            let final_prefix = if prepared.env_path != conda_prefix {
                match tokio::fs::rename(&prepared.env_path, &conda_prefix).await {
                    Ok(()) => conda_prefix.clone(),
                    Err(e) => {
                        warn!(
                            "[notebook-sync] Failed to rename {:?} -> {:?}: {}, using hash path",
                            prepared.env_path, conda_prefix, e
                        );
                        prepared.env_path
                    }
                }
            } else {
                prepared.env_path
            };
            let python = crate::project_file::conda_python_path(&final_prefix);
            let env = Some(crate::PooledEnv {
                env_type: crate::EnvType::Conda,
                venv_path: final_prefix,
                python_path: python,
                prewarmed_packages: vec![],
            });
            Ok((env, metadata_snapshot.and_then(get_inline_conda_deps)))
        }
        Err(e) => {
            let details = format!(
                "Failed to create conda env '{}' from environment.yml: {}",
                env_name_display, e
            );
            error!("[notebook-sync] {}", details);
            Err(fail_environment_launch(
                trigger,
                room,
                env_source,
                Some(KernelErrorReason::CondaEnvBuildFailed),
                &details,
            )
            .await)
        }
    }
}

/// Verify `ipykernel` is importable in prepared inline / PEP 723 envs before
/// spawning the kernel.
///
/// Skipped for prewarmed pools (invariant base packages), `pixi:*` (`pixi exec`
/// / gated earlier via `verify_pixi_toml_ipykernel`), `uv:pyproject`
/// (`uv run --with ipykernel`), `conda:env_yml` (appends `ipykernel` pre-sync),
/// and `deno`.
async fn verify_prepared_ipykernel(
    trigger: LaunchTrigger,
    room: &NotebookRoom,
    env_source: &EnvSource,
    pooled_env: Option<&crate::PooledEnv>,
) -> Result<(), PrepareEnvFailure> {
    if !matches!(
        env_source,
        EnvSource::Inline(PackageManager::Uv)
            | EnvSource::Inline(PackageManager::Conda)
            | EnvSource::Pep723(PackageManager::Uv)
    ) {
        return Ok(());
    }
    let Some(env) = pooled_env else {
        return Ok(());
    };

    let diagnostic = kernel_env::diagnose_ipykernel_async(&env.python_path).await;
    if diagnostic.is_present() {
        return Ok(());
    }

    warn!(
        "[notebook-sync] prepared env at {:?} ({}) cannot import ipykernel: {:?}",
        env.venv_path,
        env_source.as_str(),
        diagnostic
    );
    let (reason, details) =
        crate::ipykernel_error::classify_ipykernel_diagnostic(&diagnostic, env_source.as_str());

    if room.local_environment_selection.is_preparing() {
        return Err(PrepareEnvFailure::Error { message: details });
    }

    // Manual launches can run on a restart while an older runtime agent is still
    // attached, so tear down the prior agent before writing `Error`. Auto-launch
    // checks trust before publishing so trust-blocked notebooks are not forced
    // into `Error`.
    if trigger == LaunchTrigger::Manual {
        reset_starting_state(room, None).await;
    } else if !trust_allows_auto_launch_error_publish(room).await {
        reset_starting_state(room, None).await;
        return Err(PrepareEnvFailure::Error { message: details });
    }

    let env_source_label = env_source.as_str().to_string();
    if let Some(Err(e)) = room.commit_unless_launch_cancelled(|| {
        room.state.with_doc(|sd| {
            let _ = sd.clear_env_progress();
            sd.set_lifecycle_with_error_details(
                &RuntimeLifecycle::Error,
                Some(reason),
                Some(&details),
            )?;
            sd.set_kernel_info("python", "python", &env_source_label)?;
            Ok(())
        })
    }) {
        warn!("[runtime-state] {}", e);
    }

    Err(PrepareEnvFailure::Error { message: details })
}

/// Inputs for [`complete_kernel_launch`].
pub(crate) struct CompleteLaunchContext<'a> {
    pub(crate) trigger: LaunchTrigger,
    pub(crate) room: &'a NotebookRoom,
    pub(crate) attempt: KernelLaunchAttempt,
    pub(crate) runtime_agent_id: &'a str,
    pub(crate) kernel_type: &'a str,
    pub(crate) env_source: &'a EnvSource,
    pub(crate) launched_config: &'a LaunchedEnvConfig,
    /// Optional picker-apply lease and local Conda binding (manual Apply path only).
    pub(crate) apply: Option<(&'a EnvironmentApply<'a>, Option<LocalCondaEnvironment>)>,
}

fn clear_preparing_kernel_env_path(room: &NotebookRoom) {
    *room
        .preparing_kernel_env_path
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = None;
}

/// Terminal bookkeeping for a kernel that launched (both manual `LaunchKernel`
/// and background auto-launch).
///
/// Atomically linearizes the launch attempt through `succeed_with_agent`:
/// records the launched config for env-sync drift detection, publishes `Idle`
/// presence, writes `Running(Idle)`, kernel info, local environment identity,
/// prewarmed packages, runtime agent ID, and a clean `env_sync` baseline into
/// `RuntimeStateDoc`, clears `preparing_kernel_env_path`, commits any pending
/// picker `EnvironmentApply` lease (or records the launch on
/// `local_environment_selection` for manual launches and kernelspec-backed
/// auto-launches), and marks the single-flight attempt succeeded so the gate
/// reopens with no cooldown.
///
/// After the commit succeeds, runs `check_and_broadcast_sync_state` so any
/// dependency edits made during launch preparation are detected immediately.
///
/// Returns `Some(NotebookResponse::Error { .. })` when a manual launch fails to
/// finalize (cancellation, superseded runtime agent, or metadata persistence
/// failure), and `None` on success or for auto-launch completions.
pub(crate) async fn complete_kernel_launch(
    ctx: CompleteLaunchContext<'_>,
) -> Option<NotebookResponse> {
    let CompleteLaunchContext {
        trigger,
        room,
        attempt,
        runtime_agent_id,
        kernel_type,
        env_source,
        launched_config,
        apply,
    } = ctx;

    let env_source_label = env_source.as_str();
    let mut persistence = Ok(());
    let commit_result = {
        let (mut doc, mut config, mut presence_state) = tokio::join!(
            async {
                if apply.is_some() {
                    Some(room.doc.write().await)
                } else {
                    None
                }
            },
            room.runtime_agent_launched_config.write(),
            room.broadcasts.presence.write()
        );
        attempt.succeed_with_agent(runtime_agent_id, || {
            *config = Some(launched_config.clone());
            update_kernel_presence_locked(
                &mut presence_state,
                &room.broadcasts.presence_tx,
                presence::KernelStatus::Idle,
                env_source_label,
            );
            if let Err(e) = room.state.with_doc(|sd| {
                sd.set_lifecycle(&RuntimeLifecycle::Running(KernelActivity::Idle))?;
                let name = launched_config
                    .installed_kernelspec
                    .as_ref()
                    .map_or(kernel_type, |s| s.name.as_str());
                sd.set_kernel_info(name, kernel_type, env_source_label)?;
                let identity = launched_config.local_environment.as_ref();
                sd.set_local_environment_identity(
                    identity.map_or("", |e| e.id.as_str()),
                    identity.map_or("", |e| e.name.as_str()),
                    identity.and_then(|e| e.python_version.as_deref()),
                )?;
                sd.set_prewarmed_packages(&launched_config.prewarmed_packages)?;
                sd.set_runtime_agent_id(runtime_agent_id)?;
                sd.set_env_sync(true, &[], &[], false, false)?;
                Ok(())
            }) {
                warn!("[runtime-state] {}", e);
            }
            room.set_active_kernel_launch(
                runtime_agent_id.to_string(),
                kernel_type.to_string(),
                env_source.clone(),
            );
            clear_preparing_kernel_env_path(room);
            if let Some((lease, binding)) = apply {
                if let Some(doc) = doc.as_deref_mut() {
                    persistence = match lease.observed_heads().map(|heads| {
                        guarded::validate_dependencies_unchanged_since_observed(doc, &heads)
                    }) {
                        Some(Err(_)) => Err(anyhow::anyhow!(
                            "Kernel started but notebook metadata changed; selection not saved"
                        )),
                        _ => crate::kernelspec::persist(
                            room,
                            doc,
                            launched_config.installed_kernelspec.as_ref(),
                            kernel_type,
                        ),
                    };
                }
                lease.commit(
                    binding,
                    persistence.is_err().then(|| kernel_type.to_string()),
                );
            } else if trigger == LaunchTrigger::Manual
                || launched_config.installed_kernelspec.is_some()
            {
                room.local_environment_selection
                    .record_launch(launched_config.installed_kernelspec.as_ref());
            }
        })
    };

    match commit_result {
        Ok(()) => {
            check_and_broadcast_sync_state(room).await;
            if trigger == LaunchTrigger::Auto {
                info!(
                    "[notebook-sync] Auto-launch via runtime agent succeeded: {} kernel with {} environment",
                    kernel_type, env_source_label
                );
            }
            persistence.err().map(|e| NotebookResponse::Error {
                error: format!("{e:#}"),
            })
        }
        Err((cancelled_attempt, KernelLaunchCommitRejection::Cancelled)) => {
            // Shutdown won the gate before success was linearized. Keep the
            // token until cleanup finishes so no successor can launch beside
            // the kernel or agent we are stopping.
            let _ = crate::requests::shutdown_kernel::handle(room).await;
            clear_preparing_kernel_env_path(room);
            cancelled_attempt.finish_cancelled();
            match trigger {
                LaunchTrigger::Manual => Some(NotebookResponse::Error {
                    error: "Kernel launch cancelled by ShutdownKernel".to_string(),
                }),
                LaunchTrigger::Auto => None,
            }
        }
        Err((superseded_attempt, KernelLaunchCommitRejection::AgentUnavailable)) => {
            clear_preparing_kernel_env_path(room);
            match trigger {
                LaunchTrigger::Manual => {
                    drop(superseded_attempt);
                    let details = "Kernel launch was superseded by a newer runtime agent";
                    reset_starting_state_with_outcome(
                        room,
                        Some(runtime_agent_id),
                        ResetOutcome::Error {
                            reason: None,
                            details,
                        },
                    )
                    .await;
                    Some(NotebookResponse::Error {
                        error: details.to_string(),
                    })
                }
                LaunchTrigger::Auto => {
                    warn!(
                        "[notebook-sync] Auto-launch succeeded for superseded runtime agent {}; discarding completion",
                        runtime_agent_id
                    );
                    superseded_attempt.release_without_cooldown();
                    None
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn should_acquire_pool_env_routes_all_prewarmed_managers_including_pixi() {
        assert!(should_acquire_pool_env(
            "python",
            &EnvSource::Prewarmed(PackageManager::Uv)
        ));
        assert!(should_acquire_pool_env(
            "python",
            &EnvSource::Prewarmed(PackageManager::Conda)
        ));
        assert!(should_acquire_pool_env(
            "python",
            &EnvSource::Prewarmed(PackageManager::Pixi)
        ));
        assert!(should_acquire_pool_env(
            "python",
            &EnvSource::Pep723(PackageManager::Conda)
        ));
        assert!(should_acquire_pool_env(
            "python",
            &EnvSource::Unknown("conda:future".to_string())
        ));
        assert!(should_acquire_pool_env(
            "python",
            &EnvSource::Unknown("pixi:future".to_string())
        ));

        // Self-preparing, borrowed, kernelspec, and deno never take pool envs.
        assert!(!should_acquire_pool_env(
            "python",
            &EnvSource::Inline(PackageManager::Uv)
        ));
        assert!(!should_acquire_pool_env(
            "python",
            &EnvSource::Inline(PackageManager::Conda)
        ));
        assert!(!should_acquire_pool_env(
            "python",
            &EnvSource::Inline(PackageManager::Pixi)
        ));
        assert!(!should_acquire_pool_env(
            "python",
            &EnvSource::Pep723(PackageManager::Uv)
        ));
        assert!(!should_acquire_pool_env(
            "python",
            &EnvSource::Pep723(PackageManager::Pixi)
        ));
        assert!(!should_acquire_pool_env("python", &EnvSource::Pyproject));
        assert!(!should_acquire_pool_env("python", &EnvSource::PixiToml));
        assert!(!should_acquire_pool_env("python", &EnvSource::EnvYml));
        assert!(!should_acquire_pool_env(
            "python",
            &EnvSource::ExistingConda
        ));
        assert!(!should_acquire_pool_env("python", &EnvSource::Kernelspec));
        assert!(!should_acquire_pool_env("deno", &EnvSource::Deno));
        assert!(!should_acquire_pool_env(
            "deno",
            &EnvSource::Prewarmed(PackageManager::Uv)
        ));
    }

    #[test]
    fn build_launch_env_vars_precedence_uv_and_pixi_override_shell_overlay() {
        let overlay = Arc::new(ShellEnvOverlay::parse_null_separated(
            b"MY_SHELL_VAR=from-shell\0UV_OFFLINE=0\0",
        ));

        let with_shell = build_launch_env_vars(true, &overlay, true, true);
        assert_eq!(
            with_shell.get("MY_SHELL_VAR").map(String::as_str),
            Some("from-shell")
        );
        assert_eq!(
            with_shell.get("UV_OFFLINE").map(String::as_str),
            Some("1"),
            "daemon UV_OFFLINE must override imported shell value"
        );

        let without_shell = build_launch_env_vars(false, &overlay, true, false);
        assert!(!without_shell.contains_key("MY_SHELL_VAR"));
        assert_eq!(
            without_shell.get("UV_OFFLINE").map(String::as_str),
            Some("1")
        );
    }

    #[tokio::test]
    async fn auto_launch_env_failure_suppresses_error_when_trust_blocks_launch() {
        let dir = tempfile::tempdir().unwrap();
        let nb_path = dir.path().join("untrusted_inline.ipynb");
        let room = NotebookRoom::new_fresh(
            uuid::Uuid::new_v4(),
            Some(nb_path),
            dir.path(),
            Arc::new(crate::blob_store::BlobStore::new(dir.path().join("blobs"))),
            false,
        );
        {
            let mut doc = room.doc.write().await;
            let mut metadata = doc.get_metadata_snapshot().unwrap_or_default();
            metadata.add_uv_dependency("not-approved-for-auto-launch-test");
            doc.set_metadata_snapshot(&metadata).unwrap();
        }
        room.state
            .with_doc(|sd| sd.set_lifecycle(&RuntimeLifecycle::PreparingEnv))
            .unwrap();

        let err = fail_environment_launch(
            LaunchTrigger::Auto,
            &room,
            &EnvSource::Inline(PackageManager::Uv),
            Some(KernelErrorReason::EnvironmentPrepareFailed),
            "Failed to prepare inline environment: synthetic error",
        )
        .await;
        assert!(matches!(err, PrepareEnvFailure::Error { .. }));

        // Untrusted inline deps reset starting state to NotStarted and suppress
        // publishing Error so the trust gate is not overwritten.
        let kernel = room.state.read(|sd| sd.read_state().kernel).unwrap();
        assert_eq!(
            kernel.lifecycle,
            RuntimeLifecycle::NotStarted,
            "auto-launch inline/PEP 723 failure must reset to NotStarted and suppress Error when trust blocks launch"
        );
        let trust = room.trust_state.read().await;
        assert_eq!(trust.status, crate::trust::TrustStatus::Untrusted);
    }

    #[tokio::test]
    async fn manual_launch_env_failure_publishes_error_reason_and_details() {
        let dir = tempfile::tempdir().unwrap();
        let room = NotebookRoom::new_fresh(
            uuid::Uuid::new_v4(),
            None,
            dir.path(),
            Arc::new(crate::blob_store::BlobStore::new(dir.path().join("blobs"))),
            false,
        );
        room.state
            .with_doc(|sd| sd.set_lifecycle(&RuntimeLifecycle::PreparingEnv))
            .unwrap();

        let failure = fail_environment_launch(
            LaunchTrigger::Manual,
            &room,
            &EnvSource::Inline(PackageManager::Uv),
            Some(KernelErrorReason::EnvironmentPrepareFailed),
            "Failed to prepare inline environment: boom",
        )
        .await;
        match failure.into_response() {
            NotebookResponse::Error { error } => assert!(error.contains("boom")),
            other => panic!("expected Error response, got {:?}", other),
        }

        let kernel = room.state.read(|sd| sd.read_state().kernel).unwrap();
        assert_eq!(kernel.lifecycle, RuntimeLifecycle::Error);
        assert_eq!(
            kernel.error_reason.as_deref(),
            Some(KernelErrorReason::EnvironmentPrepareFailed.as_str())
        );
        assert_eq!(
            kernel.error_details.as_deref(),
            Some("Failed to prepare inline environment: boom")
        );
    }

    fn test_daemon_config(dir: &tempfile::TempDir) -> crate::daemon::DaemonConfig {
        #[cfg(windows)]
        let socket_path = {
            let unique = dir.path().file_name().unwrap_or_default().to_string_lossy();
            std::path::PathBuf::from(format!(r"\\.\pipe\runtimed-launch-pipeline-{unique}"))
        };
        #[cfg(not(windows))]
        let socket_path = dir.path().join("daemon.sock");

        crate::daemon::DaemonConfig {
            socket_path,
            cache_dir: dir.path().join("envs"),
            blob_store_dir: dir.path().join("daemon-blobs"),
            execution_store_dir: dir.path().join("executions"),
            notebook_docs_dir: dir.path().join("daemon-notebooks"),
            trusted_packages_db_path: dir.path().join("trusted-packages.sqlite"),
            notebook_registry_db_path: dir.path().join("notebook-registry.sqlite"),
            uv_pool_size: 0,
            conda_pool_size: 0,
            pixi_pool_size: 0,
            lock_dir: Some(dir.path().to_path_buf()),
            use_preferred_blob_port: false,
            settings_json_path: Some(dir.path().join("settings.json")),
            ..Default::default()
        }
    }

    async fn plant_pool_env(
        daemon: &Arc<Daemon>,
        env_type: crate::EnvType,
        name: &str,
    ) -> std::path::PathBuf {
        let venv_path = daemon.config.cache_dir.join(name);
        std::fs::create_dir_all(&venv_path).unwrap();
        std::fs::write(venv_path.join(".warmed"), "").unwrap();
        #[cfg(windows)]
        let python_path = venv_path.join("Scripts").join("python.exe");
        #[cfg(not(windows))]
        let python_path = venv_path.join("bin").join("python");
        std::fs::create_dir_all(python_path.parent().unwrap()).unwrap();
        std::fs::write(&python_path, "").unwrap();
        let env = crate::PooledEnv {
            env_type,
            venv_path: venv_path.clone(),
            python_path,
            prewarmed_packages: vec![],
        };
        daemon.add_test_pool_env(env).await;
        venv_path
    }

    #[tokio::test]
    async fn conda_pep723_manual_launch_preserves_conda_pool_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let mut config = test_daemon_config(&dir);
        config.conda_pool_size = 1;
        let daemon = Daemon::new_for_test(config).unwrap();
        let planted_conda =
            plant_pool_env(&daemon, crate::EnvType::Conda, "conda-pep723-pool").await;

        let room = NotebookRoom::new_fresh(
            uuid::Uuid::new_v4(),
            None,
            dir.path(),
            Arc::new(crate::blob_store::BlobStore::new(dir.path().join("blobs"))),
            false,
        );
        let env_source = EnvSource::parse("conda:pep723");
        assert_eq!(env_source, EnvSource::Pep723(PackageManager::Conda));

        let prepared = prepare_environment(PrepareEnvContext {
            trigger: LaunchTrigger::Manual,
            daemon: &daemon,
            room: &room,
            kernel_type: "python",
            env_source: &env_source,
            metadata_snapshot: None,
            trusted_project: None,
            notebook_path: None,
            precomputed_pep723_deps: None,
        })
        .await
        .unwrap_or_else(|_| panic!("conda:pep723 must acquire fallback Conda pool env"));

        let env = prepared
            .pooled_env
            .expect("conda:pep723 must return a pooled Conda environment");
        assert_eq!(env.env_type, crate::EnvType::Conda);
        assert_eq!(env.venv_path, planted_conda);
    }

    #[tokio::test]
    async fn unknown_pixi_source_falls_back_to_uv_pool_when_pixi_pool_empty() {
        let dir = tempfile::tempdir().unwrap();
        let mut config = test_daemon_config(&dir);
        config.uv_pool_size = 1;
        config.pixi_pool_size = 0; // Pixi pool empty / disabled
        let daemon = Daemon::new_for_test(config).unwrap();
        let planted_uv = plant_pool_env(&daemon, crate::EnvType::Uv, "uv-fallback-pool").await;

        let room = NotebookRoom::new_fresh(
            uuid::Uuid::new_v4(),
            None,
            dir.path(),
            Arc::new(crate::blob_store::BlobStore::new(dir.path().join("blobs"))),
            false,
        );

        // Recognized `pixi:prewarmed` with empty Pixi pool returns None (on-demand `pixi exec`)
        // and must NOT consume the UV pool env.
        let pixi_prewarmed = EnvSource::parse("pixi:prewarmed");
        let prewarmed_res = prepare_environment(PrepareEnvContext {
            trigger: LaunchTrigger::Manual,
            daemon: &daemon,
            room: &room,
            kernel_type: "python",
            env_source: &pixi_prewarmed,
            metadata_snapshot: None,
            trusted_project: None,
            notebook_path: None,
            precomputed_pep723_deps: None,
        })
        .await
        .unwrap_or_else(|_| panic!("pixi:prewarmed should succeed with on-demand None"));
        assert!(
            prewarmed_res.pooled_env.is_none(),
            "pixi:prewarmed with empty Pixi pool must stay on-demand and leave UV pool untouched"
        );

        // Unrecognized `pixi:future` cannot use on-demand `pixi exec` and must fall back
        // to the UV pool when the Pixi pool is empty/disabled.
        let unknown_pixi = EnvSource::parse("pixi:future");
        assert_eq!(unknown_pixi, EnvSource::Unknown("pixi:future".to_string()));
        let unknown_res = prepare_environment(PrepareEnvContext {
            trigger: LaunchTrigger::Manual,
            daemon: &daemon,
            room: &room,
            kernel_type: "python",
            env_source: &unknown_pixi,
            metadata_snapshot: None,
            trusted_project: None,
            notebook_path: None,
            precomputed_pep723_deps: None,
        })
        .await
        .unwrap_or_else(|_| panic!("unrecognized pixi:* source must fall back to UV pool"));

        let env = unknown_res
            .pooled_env
            .expect("unrecognized pixi:* source must receive fallback UV env");
        assert_eq!(env.env_type, crate::EnvType::Uv);
        assert_eq!(env.venv_path, planted_uv);
    }

    #[tokio::test]
    async fn auto_launch_completion_writes_prewarmed_packages_clears_preparing_path_and_detects_dep_drift(
    ) {
        assert_prewarmed_auto_launch_detects_dep_drift(PackageManager::Uv).await;
    }

    #[tokio::test]
    async fn prewarmed_pixi_auto_launch_detects_inline_dep_added_during_preparation() {
        assert_prewarmed_auto_launch_detects_dep_drift(PackageManager::Pixi).await;
    }

    #[tokio::test]
    async fn prewarmed_conda_auto_launch_detects_inline_dep_added_during_preparation() {
        assert_prewarmed_auto_launch_detects_dep_drift(PackageManager::Conda).await;
    }

    async fn assert_prewarmed_auto_launch_detects_dep_drift(manager: PackageManager) {
        let dir = tempfile::tempdir().unwrap();
        let room = Arc::new(NotebookRoom::new_fresh(
            uuid::Uuid::new_v4(),
            None,
            dir.path(),
            Arc::new(crate::blob_store::BlobStore::new(dir.path().join("blobs"))),
            false,
        ));
        *room
            .preparing_kernel_env_path
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(dir.path().join("preparing-env"));

        let attempt = match room.try_begin_auto_launch() {
            crate::notebook_sync_server::AutoLaunchAdmission::Admitted(a) => a,
            _ => panic!("auto-launch must be admitted"),
        };

        // Simulate inline deps added to the notebook while the prewarmed
        // auto-launch was in flight.
        {
            let mut doc = room.doc.write().await;
            let mut metadata = doc.get_metadata_snapshot().unwrap_or_default();
            match manager {
                PackageManager::Uv => metadata.add_uv_dependency("polars"),
                PackageManager::Pixi => metadata.add_pixi_dependency("polars"),
                PackageManager::Conda => metadata.add_conda_dependency("polars"),
                PackageManager::Unknown(_) => unreachable!("test requires a known package manager"),
            }
            doc.set_metadata_snapshot(&metadata).unwrap();
        }

        *room.current_runtime_agent_id.write().await = Some("agent-auto-1".to_string());
        room.expect_runtime_agent("agent-auto-1");
        assert!(room.mark_runtime_agent_connected("agent-auto-1"));

        let launched_config = LaunchedEnvConfig {
            prewarmed_packages: vec!["numpy".to_string(), "pandas".to_string()],
            ..Default::default()
        };
        let response = complete_kernel_launch(CompleteLaunchContext {
            trigger: LaunchTrigger::Auto,
            room: &room,
            attempt,
            runtime_agent_id: "agent-auto-1",
            kernel_type: "python",
            env_source: &EnvSource::Prewarmed(manager.clone()),
            launched_config: &launched_config,
            apply: None,
        })
        .await;
        assert!(response.is_none());

        assert!(
            room.preparing_kernel_env_path
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_none(),
            "auto-launch completion must clear preparing_kernel_env_path"
        );

        let state = room.state.read(|sd| sd.read_state()).unwrap();
        assert_eq!(
            state.kernel.lifecycle,
            RuntimeLifecycle::Running(KernelActivity::Idle)
        );
        assert_eq!(
            state.env.prewarmed_packages,
            vec!["numpy".to_string(), "pandas".to_string()],
            "auto-launch completion must publish prewarmed_packages"
        );
        assert!(
            !state.env.in_sync,
            "auto-launch completion must detect inline deps edited during preparation"
        );
        assert_eq!(state.env.added, vec!["polars".to_string()]);

        {
            let mut doc = room.doc.write().await;
            let removed = match manager {
                PackageManager::Uv => doc.remove_uv_dependency("polars"),
                PackageManager::Pixi => doc.remove_pixi_dependency("polars"),
                PackageManager::Conda => doc.remove_conda_dependency("polars"),
                PackageManager::Unknown(_) => unreachable!("test requires a known package manager"),
            };
            assert!(removed.unwrap());
        }
        check_and_broadcast_sync_state(&room).await;

        let env = room.state.read(|sd| sd.read_state().env).unwrap();
        assert!(
            env.in_sync,
            "removing the pending dependency must clear drift"
        );
        assert!(env.added.is_empty());
    }

    #[tokio::test]
    async fn manual_launch_completion_resets_stale_env_sync_when_switching_to_clean_prewarmed_env()
    {
        let dir = tempfile::tempdir().unwrap();
        let room = Arc::new(NotebookRoom::new_fresh(
            uuid::Uuid::new_v4(),
            None,
            dir.path(),
            Arc::new(crate::blob_store::BlobStore::new(dir.path().join("blobs"))),
            false,
        ));
        {
            let mut doc = room.doc.write().await;
            doc.set_metadata_snapshot(&NotebookMetadataSnapshot::default())
                .unwrap();
        }
        // Seed stale drift from a prior drifted inline kernel.
        room.state
            .with_doc(|sd| {
                sd.set_env_sync(
                    false,
                    &["scipy".to_string()],
                    &["numpy".to_string()],
                    true,
                    true,
                )
            })
            .unwrap();
        *room
            .preparing_kernel_env_path
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(dir.path().join("preparing-manual-env"));

        let attempt = match room.try_begin_manual_launch() {
            crate::notebook_sync_server::ManualLaunchAdmission::Admitted(a) => a,
            _ => panic!("manual launch must be admitted"),
        };
        *room.current_runtime_agent_id.write().await = Some("agent-manual-1".to_string());
        room.expect_runtime_agent("agent-manual-1");
        assert!(room.mark_runtime_agent_connected("agent-manual-1"));

        let launched_config = LaunchedEnvConfig {
            prewarmed_packages: vec!["matplotlib".to_string()],
            ..Default::default()
        };
        let response = complete_kernel_launch(CompleteLaunchContext {
            trigger: LaunchTrigger::Manual,
            room: &room,
            attempt,
            runtime_agent_id: "agent-manual-1",
            kernel_type: "python",
            env_source: &EnvSource::Prewarmed(PackageManager::Uv),
            launched_config: &launched_config,
            apply: None,
        })
        .await;
        assert!(response.is_none());

        assert!(room
            .preparing_kernel_env_path
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_none());

        let state = room.state.read(|sd| sd.read_state()).unwrap();
        assert_eq!(
            state.kernel.lifecycle,
            RuntimeLifecycle::Running(KernelActivity::Idle)
        );
        assert!(
            state.env.in_sync,
            "manual launch into a clean prewarmed env must reset stale env_sync drift"
        );
        assert!(state.env.added.is_empty());
        assert!(state.env.removed.is_empty());
        assert!(!state.env.channels_changed);
        assert!(!state.env.deno_changed);
        assert_eq!(state.env.prewarmed_packages, vec!["matplotlib".to_string()]);
    }

    #[tokio::test]
    async fn auto_launch_completion_records_kernelspec_and_local_environment_identity() {
        let dir = tempfile::tempdir().unwrap();
        let room = Arc::new(NotebookRoom::new_fresh(
            uuid::Uuid::new_v4(),
            None,
            dir.path(),
            Arc::new(crate::blob_store::BlobStore::new(dir.path().join("blobs"))),
            false,
        ));

        let attempt = match room.try_begin_auto_launch() {
            crate::notebook_sync_server::AutoLaunchAdmission::Admitted(a) => a,
            _ => panic!("auto-launch must be admitted"),
        };
        *room.current_runtime_agent_id.write().await = Some("agent-auto-2".to_string());
        room.expect_runtime_agent("agent-auto-2");
        assert!(room.mark_runtime_agent_connected("agent-auto-2"));

        let spec = notebook_protocol::protocol::InstalledKernelspec {
            name: "my-custom-py".to_string(),
            display_name: "My Custom Python".to_string(),
            language: "python".to_string(),
        };
        let launched_config = LaunchedEnvConfig {
            installed_kernelspec: Some(spec.clone()),
            local_environment: Some(notebook_protocol::protocol::LocalEnvironmentIdentity {
                id: "conda:env-1".to_string(),
                name: "analysis".to_string(),
                python_version: Some("3.12.4".to_string()),
            }),
            ..Default::default()
        };

        let response = complete_kernel_launch(CompleteLaunchContext {
            trigger: LaunchTrigger::Auto,
            room: &room,
            attempt,
            runtime_agent_id: "agent-auto-2",
            kernel_type: "python",
            env_source: &EnvSource::ExistingConda,
            launched_config: &launched_config,
            apply: None,
        })
        .await;
        assert!(response.is_none());

        let state = room.state.read(|sd| sd.read_state()).unwrap();
        assert_eq!(state.kernel.name, "my-custom-py");
        assert_eq!(state.kernel.environment_id, "conda:env-1");
        assert_eq!(state.kernel.environment_name, "analysis");
        assert_eq!(state.kernel.python_version, "3.12.4");
        assert_eq!(
            room.local_environment_selection
                .snapshot()
                .applied_kernelspec,
            Some(spec)
        );
    }

    #[tokio::test]
    async fn auto_launch_completion_preserves_existing_applied_kernelspec() {
        let dir = tempfile::tempdir().unwrap();
        let room = Arc::new(NotebookRoom::new_fresh(
            uuid::Uuid::new_v4(),
            None,
            dir.path(),
            Arc::new(crate::blob_store::BlobStore::new(dir.path().join("blobs"))),
            false,
        ));

        let existing_spec = notebook_protocol::protocol::InstalledKernelspec {
            name: "my-custom-py".to_string(),
            display_name: "My Custom Python".to_string(),
            language: "python".to_string(),
        };
        room.local_environment_selection
            .record_launch(Some(&existing_spec));
        assert_eq!(
            room.local_environment_selection
                .snapshot()
                .applied_kernelspec,
            Some(existing_spec.clone())
        );

        let attempt = match room.try_begin_auto_launch() {
            crate::notebook_sync_server::AutoLaunchAdmission::Admitted(a) => a,
            _ => panic!("auto-launch must be admitted"),
        };
        *room.current_runtime_agent_id.write().await = Some("agent-auto-prewarmed".to_string());
        room.expect_runtime_agent("agent-auto-prewarmed");
        assert!(room.mark_runtime_agent_connected("agent-auto-prewarmed"));

        let response = complete_kernel_launch(CompleteLaunchContext {
            trigger: LaunchTrigger::Auto,
            room: &room,
            attempt,
            runtime_agent_id: "agent-auto-prewarmed",
            kernel_type: "python",
            env_source: &EnvSource::Prewarmed(PackageManager::Uv),
            launched_config: &LaunchedEnvConfig::default(),
            apply: None,
        })
        .await;
        assert!(response.is_none());
        assert_eq!(
            room.local_environment_selection
                .snapshot()
                .applied_kernelspec,
            Some(existing_spec),
            "auto prewarmed launch with installed_kernelspec: None must not wipe an existing applied_kernelspec"
        );
    }

    #[tokio::test]
    async fn manual_cancelled_completion_shuts_down_agent_clears_preparing_path_and_returns_error()
    {
        let dir = tempfile::tempdir().unwrap();
        let room = Arc::new(NotebookRoom::new_fresh(
            uuid::Uuid::new_v4(),
            None,
            dir.path(),
            Arc::new(crate::blob_store::BlobStore::new(dir.path().join("blobs"))),
            false,
        ));
        *room
            .preparing_kernel_env_path
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(dir.path().join("preparing-cancelled-env"));

        let attempt = match room.try_begin_manual_launch() {
            crate::notebook_sync_server::ManualLaunchAdmission::Admitted(a) => a,
            _ => panic!("manual launch must be admitted"),
        };
        *room.current_runtime_agent_id.write().await = Some("agent-cancelled".to_string());
        let (request_tx, mut request_rx) = tokio::sync::mpsc::channel(1);
        *room.runtime_agent_request_tx.lock().await = Some(request_tx);
        assert_eq!(room.cancel_in_flight_launch(), Some(1));

        let agent_task = tokio::spawn(async move {
            let msg = request_rx
                .recv()
                .await
                .expect("shutdown_kernel must send ShutdownKernel to runtime agent");
            match msg {
                crate::notebook_sync_server::RuntimeAgentMessage::Query(envelope, reply) => {
                    assert!(matches!(
                        envelope.request,
                        notebook_protocol::protocol::RuntimeAgentRequest::ShutdownKernel
                    ));
                    let _ = reply.send(notebook_protocol::protocol::RuntimeAgentResponse::Ok);
                }
                _ => panic!("expected Query(ShutdownKernel)"),
            }
        });

        let response = complete_kernel_launch(CompleteLaunchContext {
            trigger: LaunchTrigger::Manual,
            room: &room,
            attempt,
            runtime_agent_id: "agent-cancelled",
            kernel_type: "python",
            env_source: &EnvSource::Prewarmed(PackageManager::Uv),
            launched_config: &LaunchedEnvConfig::default(),
            apply: None,
        })
        .await;

        agent_task.await.unwrap();
        assert!(matches!(
            response,
            Some(NotebookResponse::Error { error }) if error.contains("cancelled")
        ));
        assert!(
            room.preparing_kernel_env_path
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_none(),
            "cancelled manual launch completion must clear preparing_kernel_env_path"
        );
        assert_eq!(
            room.launch_completion(1),
            Some(crate::notebook_sync_server::KernelLaunchCompletion::Cancelled)
        );
        assert_eq!(
            room.state
                .read(|sd| sd.read_state().kernel.lifecycle)
                .unwrap(),
            RuntimeLifecycle::Shutdown
        );
        match room.try_begin_manual_launch() {
            crate::notebook_sync_server::ManualLaunchAdmission::Admitted(a) => {
                a.release_without_cooldown()
            }
            _ => panic!("finish_cancelled must reopen the launch gate"),
        }
    }

    #[tokio::test]
    async fn superseded_agent_completion_preserves_manual_and_auto_policies() {
        // Manual: drops attempt (Failed), resets starting state to Error, returns Error response.
        let dir = tempfile::tempdir().unwrap();
        let manual_room = Arc::new(NotebookRoom::new_fresh(
            uuid::Uuid::new_v4(),
            None,
            dir.path(),
            Arc::new(crate::blob_store::BlobStore::new(
                dir.path().join("blobs-manual"),
            )),
            false,
        ));
        manual_room
            .state
            .with_doc(|sd| sd.set_lifecycle(&RuntimeLifecycle::Launching))
            .unwrap();
        *manual_room
            .preparing_kernel_env_path
            .lock()
            .unwrap_or_else(|e| e.into_inner()) =
            Some(dir.path().join("preparing-superseded-manual"));
        let manual_attempt = match manual_room.try_begin_manual_launch() {
            crate::notebook_sync_server::ManualLaunchAdmission::Admitted(a) => a,
            _ => panic!("manual launch must be admitted"),
        };
        *manual_room.current_runtime_agent_id.write().await = Some("agent-old".to_string());
        // Never mark agent-old connected so succeed_with_agent rejects with AgentUnavailable.
        let manual_err = complete_kernel_launch(CompleteLaunchContext {
            trigger: LaunchTrigger::Manual,
            room: &manual_room,
            attempt: manual_attempt,
            runtime_agent_id: "agent-old",
            kernel_type: "python",
            env_source: &EnvSource::Prewarmed(PackageManager::Uv),
            launched_config: &LaunchedEnvConfig::default(),
            apply: None,
        })
        .await;
        assert!(matches!(
            manual_err,
            Some(NotebookResponse::Error { error }) if error.contains("superseded")
        ));
        assert!(
            manual_room
                .preparing_kernel_env_path
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_none(),
            "superseded manual launch completion must clear preparing_kernel_env_path"
        );
        for _ in 0..20 {
            if manual_room.launch_completion(1).is_some() {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert_eq!(
            manual_room.launch_completion(1),
            Some(crate::notebook_sync_server::KernelLaunchCompletion::Failed)
        );
        assert_eq!(
            manual_room
                .state
                .read(|sd| sd.read_state().kernel.lifecycle)
                .unwrap(),
            RuntimeLifecycle::Error
        );

        // Auto: logs, releases without cooldown (Released), returns None, does not set Error.
        let auto_room = Arc::new(NotebookRoom::new_fresh(
            uuid::Uuid::new_v4(),
            None,
            dir.path(),
            Arc::new(crate::blob_store::BlobStore::new(
                dir.path().join("blobs-auto"),
            )),
            false,
        ));
        auto_room
            .state
            .with_doc(|sd| sd.set_lifecycle(&RuntimeLifecycle::Running(KernelActivity::Idle)))
            .unwrap();
        *auto_room
            .preparing_kernel_env_path
            .lock()
            .unwrap_or_else(|e| e.into_inner()) =
            Some(dir.path().join("preparing-superseded-auto"));
        let auto_attempt = match auto_room.try_begin_auto_launch() {
            crate::notebook_sync_server::AutoLaunchAdmission::Admitted(a) => a,
            _ => panic!("auto-launch must be admitted"),
        };
        let auto_res = complete_kernel_launch(CompleteLaunchContext {
            trigger: LaunchTrigger::Auto,
            room: &auto_room,
            attempt: auto_attempt,
            runtime_agent_id: "agent-superseded",
            kernel_type: "python",
            env_source: &EnvSource::Prewarmed(PackageManager::Uv),
            launched_config: &LaunchedEnvConfig::default(),
            apply: None,
        })
        .await;
        assert!(auto_res.is_none());
        assert!(
            auto_room
                .preparing_kernel_env_path
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_none(),
            "superseded auto launch completion must clear preparing_kernel_env_path"
        );
        assert_eq!(
            auto_room.launch_completion(1),
            Some(crate::notebook_sync_server::KernelLaunchCompletion::Released)
        );
        assert_eq!(
            auto_room
                .state
                .read(|sd| sd.read_state().kernel.lifecycle)
                .unwrap(),
            RuntimeLifecycle::Running(KernelActivity::Idle)
        );
        match auto_room.try_begin_auto_launch() {
            crate::notebook_sync_server::AutoLaunchAdmission::Admitted(a) => {
                a.release_without_cooldown()
            }
            _ => panic!("superseded auto-launch must release without cooldown"),
        }
    }
}
