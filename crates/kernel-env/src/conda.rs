//! Conda environment management via rattler.
//!
//! Creates, caches, and prewarms conda environments for Jupyter kernels.
//! Environments are keyed by a SHA-256 hash of (dependencies + channels +
//! python constraint + env_id) and stored under the cache directory.

use anyhow::{anyhow, Context, Result};
use log::{info, warn};
use rattler::default_cache_dir;
use rattler_conda_types::{
    ChannelConfig, MatchSpec, ParseMatchSpecOptions, ParseStrictness, PrefixRecord, Subdir,
    Version, VersionSpec,
};
use rattler_solve::{resolvo, SolverImpl, SolverTask};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::Arc;
use std::time::Instant;

use crate::{
    channels::parse_channels,
    progress::{EnvProgressPhase, ProgressHandler, RattlerReporter},
    CommandOutputExt,
};

/// Conda dependency specification.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CondaDependencies {
    pub dependencies: Vec<String>,
    #[serde(default)]
    pub channels: Vec<String>,
    pub python: Option<String>,
    /// Unique environment ID for per-notebook isolation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env_id: Option<String>,
}

/// A resolved conda environment on disk.
#[derive(Debug, Clone)]
pub struct CondaEnvironment {
    pub env_path: PathBuf,
    pub python_path: PathBuf,
}

/// Get the default cache directory for conda environments.
///
/// Channel-aware; see [`super::uv::default_cache_dir_uv`] for the
/// nightly/stable/dev namespacing rationale.
pub fn default_cache_dir_conda() -> PathBuf {
    runt_workspace::managed_cache_dir("conda-envs")
}

/// Base package set every Conda kernel env is warmed with.
///
/// Used by the daemon's Conda pool warmer (`conda_prewarmed_packages` in
/// runtimed), kernel-env install paths, and the unified env design's capture
/// step (`strip_base`) so the notebook's metadata records only user-level deps.
pub const CONDA_BASE_PACKAGES: &[&str] = &[
    "ipykernel",
    "ipywidgets",
    "anywidget",
    "pip",
    "nbformat",
    "pyarrow>=14",
];

/// Return [`CONDA_BASE_PACKAGES`] as owned package spec strings for install paths.
pub fn conda_base_packages() -> Vec<String> {
    CONDA_BASE_PACKAGES
        .iter()
        .map(|package| (*package).to_string())
        .collect()
}

fn is_conda_base_package(dep: &str) -> bool {
    CONDA_BASE_PACKAGES.contains(&dep)
}

/// Compute the unified env hash for a notebook. Used by the captured-deps
/// reopen path from the unified env resolution design.
///
/// Requires `deps.env_id` to be `Some`. Distinct from [`compute_env_hash`]
/// only in that contract: the existing function tolerates `env_id = None`
/// for cross-notebook sharing, and this one doesn't. Hash output is
/// identical when `env_id` is `Some` — no on-disk migration needed when
/// PR 2 switches callers.
pub fn compute_unified_env_hash(deps: &CondaDependencies, env_id: &str) -> String {
    let mut with_id = deps.clone();
    with_id.env_id = Some(env_id.to_string());
    compute_env_hash(&with_id)
}

/// Compute a stable cache key for the given dependencies.
///
/// The hash includes sorted deps, ordered channels, python constraint,
/// and env_id (for per-notebook isolation).
pub fn compute_env_hash(deps: &CondaDependencies) -> String {
    let mut hasher = Sha256::new();

    let mut sorted_deps = deps.dependencies.clone();
    sorted_deps.sort();
    for dep in &sorted_deps {
        hasher.update(dep.as_bytes());
        hasher.update(b"\n");
    }

    for channel in &deps.channels {
        hasher.update(b"channel:");
        hasher.update(channel.as_bytes());
        hasher.update(b"\n");
    }

    if let Some(ref py) = deps.python {
        hasher.update(b"python:");
        hasher.update(py.as_bytes());
    }

    // Preserve cache identity for existing regular CPython environments. The
    // optional ABI constraint has the same intent as the old GIL selector.
    if crate::python::solve_specs(&build_spec_strings(deps))
        .map(|(_, constraints)| !constraints.is_empty())
        .unwrap_or(true)
    {
        hasher.update(b"python-abi:gil\n");
    }
    if deps
        .channels
        .iter()
        .any(|channel| crate::channels::resolve_channel_alias(channel) != channel)
        || deps.dependencies.iter().any(|dep| {
            dep.split_once("::").is_some_and(|(channel, _)| {
                crate::channels::resolve_channel_alias(channel.trim()) != channel.trim()
            })
        })
    {
        hasher.update(b"anaconda-channel-aliases:v1\n");
    }

    if let Some(ref env_id) = deps.env_id {
        hasher.update(b"env_id:");
        hasher.update(env_id.as_bytes());
    }

    let hash = hasher.finalize();
    hex::encode(hash)[..16].to_string()
}

/// Prepare a conda environment with the given dependencies.
///
/// Uses cached environments when possible (keyed by dependency hash).
/// If the cache doesn't exist, creates a new environment using rattler
/// (repodata fetch → solve → download → install).
///
/// Progress events are emitted via `handler` throughout the lifecycle.
pub async fn prepare_environment(
    deps: &CondaDependencies,
    handler: Arc<dyn ProgressHandler>,
) -> Result<CondaEnvironment> {
    prepare_environment_in(deps, &default_cache_dir_conda(), handler).await
}

/// Like [`prepare_environment`] but with an explicit cache directory.
pub async fn prepare_environment_in(
    deps: &CondaDependencies,
    cache_dir: &Path,
    handler: Arc<dyn ProgressHandler>,
) -> Result<CondaEnvironment> {
    let hash = compute_env_hash(deps);
    let env_path = cache_dir.join(&hash);

    handler.on_progress(
        "conda",
        EnvProgressPhase::Starting {
            env_hash: hash.clone(),
        },
    );

    #[cfg(target_os = "windows")]
    let python_path = env_path.join("python.exe");
    #[cfg(not(target_os = "windows"))]
    let python_path = env_path.join("bin").join("python");

    // Cache hit
    if env_path.exists() && python_path.exists() {
        info!("Using cached conda environment at {:?}", env_path);
        crate::gc::touch_last_used(&env_path).await;
        crate::launcher::vendor_into_venv(&python_path)
            .await
            .context("vendor nteract_kernel_launcher into conda env")?;
        handler.on_progress(
            "conda",
            EnvProgressPhase::CacheHit {
                env_path: env_path.to_string_lossy().to_string(),
            },
        );
        handler.on_progress(
            "conda",
            EnvProgressPhase::Ready {
                env_path: env_path.to_string_lossy().to_string(),
                python_path: python_path.to_string_lossy().to_string(),
            },
        );
        return Ok(CondaEnvironment {
            env_path,
            python_path,
        });
    }

    info!("Creating new conda environment at {:?}", env_path);

    tokio::fs::create_dir_all(cache_dir).await?;

    // Try lock-based rebuild before full re-creation
    if env_path.exists() && !python_path.exists() {
        if let Some(lock) = crate::lock::LockFile::read_from(&env_path).await {
            // Build expected specs to match against the lock
            let expected_specs = build_spec_strings(deps);
            let config = ChannelConfig::default_with_root_dir(cache_dir.to_path_buf());
            let expected_channels =
                parse_channels(&deps.channels, &config, crate::conda_solve_platform()?)?
                    .iter()
                    .map(|channel| channel.name().to_string())
                    .collect::<Vec<_>>();
            let (_, constraints) = crate::python::solve_specs(&expected_specs)?;
            let constraints = constraints
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>();
            if lock.matches(&expected_specs, &expected_channels) && lock.constraints == constraints
            {
                info!("Rebuilding conda env from lock file at {:?}", env_path);
                tokio::fs::remove_dir_all(&env_path).await?;
                tokio::fs::create_dir_all(&env_path).await?;
                match crate::lock::install_from_lock(&env_path, &lock, handler.clone(), "conda")
                    .await
                {
                    Ok(()) => {
                        if python_path.exists() {
                            // Re-persist lock so it survives future rebuilds
                            crate::lock::try_write_lock(&env_path, &lock).await;
                            crate::gc::touch_last_used(&env_path).await;
                            crate::launcher::vendor_into_venv(&python_path)
                                .await
                                .context("vendor nteract_kernel_launcher into conda env")?;
                            handler.on_progress(
                                "conda",
                                EnvProgressPhase::Ready {
                                    env_path: env_path.to_string_lossy().to_string(),
                                    python_path: python_path.to_string_lossy().to_string(),
                                },
                            );
                            return Ok(CondaEnvironment {
                                env_path,
                                python_path,
                            });
                        }
                    }
                    Err(e) => {
                        warn!(
                            "Lock-based rebuild failed: {}, falling back to full solve",
                            e
                        );
                        tokio::fs::remove_dir_all(&env_path).await.ok();
                    }
                }
            }
        }
    }

    // Remove partial environment
    if env_path.exists() {
        tokio::fs::remove_dir_all(&env_path).await?;
    }

    install_conda_env(&env_path, deps, handler.clone()).await?;

    // Verify python exists
    if !python_path.exists() {
        tokio::fs::remove_dir_all(&env_path).await.ok();
        return Err(anyhow!(
            "Python not found at {:?} after conda install",
            python_path
        ));
    }

    crate::gc::touch_last_used(&env_path).await;
    crate::launcher::vendor_into_venv(&python_path)
        .await
        .context("vendor nteract_kernel_launcher into conda env")?;
    handler.on_progress(
        "conda",
        EnvProgressPhase::Ready {
            env_path: env_path.to_string_lossy().to_string(),
            python_path: python_path.to_string_lossy().to_string(),
        },
    );

    Ok(CondaEnvironment {
        env_path,
        python_path,
    })
}

/// Prepare a Conda environment using the unified env hash
/// (`hash(user_deps, env_id)`).
///
/// This is the reopen path from the unified env resolution design: notebooks
/// with captured deps in their metadata route through here and skip the pool
/// entirely. Behavior mirrors [`prepare_environment_in`] (cache hit →
/// lock-based rebuild → full solve), but the cache key is
/// [`compute_unified_env_hash`]. `env_id` is always required so each
/// notebook's env is isolated on disk from other notebooks with the same dep
/// set.
pub async fn prepare_environment_unified(
    deps: &CondaDependencies,
    env_id: &str,
    cache_dir: &Path,
    handler: Arc<dyn ProgressHandler>,
) -> Result<CondaEnvironment> {
    prepare_environment_unified_inner(deps, env_id, cache_dir, handler, false).await
}

/// Force-rebuild a notebook-captured Conda environment at its unified hash.
///
/// A matching lock sidecar is consumed before the existing environment is
/// removed, preserving the normal lock-assisted rebuild path. The target path
/// remains derived exclusively from the captured declaration and `env_id`.
pub async fn rebuild_environment_unified(
    deps: &CondaDependencies,
    env_id: &str,
    cache_dir: &Path,
    handler: Arc<dyn ProgressHandler>,
) -> Result<CondaEnvironment> {
    prepare_environment_unified_inner(deps, env_id, cache_dir, handler, true).await
}

fn unified_cache_is_reusable(force_rebuild: bool, env_exists: bool, python_exists: bool) -> bool {
    !force_rebuild && env_exists && python_exists
}

fn unified_lock_rebuild_is_applicable(
    force_rebuild: bool,
    env_exists: bool,
    python_exists: bool,
) -> bool {
    env_exists && (force_rebuild || !python_exists)
}

async fn prepare_environment_unified_inner(
    deps: &CondaDependencies,
    env_id: &str,
    cache_dir: &Path,
    handler: Arc<dyn ProgressHandler>,
    force_rebuild: bool,
) -> Result<CondaEnvironment> {
    let hash = compute_unified_env_hash(deps, env_id);
    let env_path = cache_dir.join(&hash);

    handler.on_progress(
        "conda",
        EnvProgressPhase::Starting {
            env_hash: hash.clone(),
        },
    );

    #[cfg(target_os = "windows")]
    let python_path = env_path.join("python.exe");
    #[cfg(not(target_os = "windows"))]
    let python_path = env_path.join("bin").join("python");

    // Cache hit
    if unified_cache_is_reusable(force_rebuild, env_path.exists(), python_path.exists()) {
        info!("Using cached unified conda env at {:?}", env_path);
        crate::gc::touch_last_used(&env_path).await;
        crate::launcher::vendor_into_venv(&python_path)
            .await
            .context("vendor nteract_kernel_launcher into conda env")?;
        handler.on_progress(
            "conda",
            EnvProgressPhase::CacheHit {
                env_path: env_path.to_string_lossy().to_string(),
            },
        );
        handler.on_progress(
            "conda",
            EnvProgressPhase::Ready {
                env_path: env_path.to_string_lossy().to_string(),
                python_path: python_path.to_string_lossy().to_string(),
            },
        );
        return Ok(CondaEnvironment {
            env_path,
            python_path,
        });
    }

    info!("Creating new unified conda env at {:?}", env_path);

    tokio::fs::create_dir_all(cache_dir).await?;

    // Try lock-based rebuild before full re-creation. A forced rebuild enters
    // this path even when Python exists because the launch handshake already
    // proved the otherwise-usable environment cannot start a kernel.
    if unified_lock_rebuild_is_applicable(force_rebuild, env_path.exists(), python_path.exists()) {
        if let Some(lock) = crate::lock::LockFile::read_from(&env_path).await {
            let expected_specs = build_spec_strings(deps);
            let config = ChannelConfig::default_with_root_dir(cache_dir.to_path_buf());
            let expected_channels =
                parse_channels(&deps.channels, &config, crate::conda_solve_platform()?)?
                    .iter()
                    .map(|channel| channel.name().to_string())
                    .collect::<Vec<_>>();
            let (_, constraints) = crate::python::solve_specs(&expected_specs)?;
            let constraints = constraints
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>();
            if lock.matches(&expected_specs, &expected_channels) && lock.constraints == constraints
            {
                info!("Rebuilding conda env from lock file at {:?}", env_path);
                tokio::fs::remove_dir_all(&env_path).await?;
                tokio::fs::create_dir_all(&env_path).await?;
                match crate::lock::install_from_lock(&env_path, &lock, handler.clone(), "conda")
                    .await
                {
                    Ok(()) => {
                        if python_path.exists() {
                            crate::lock::try_write_lock(&env_path, &lock).await;
                            crate::gc::touch_last_used(&env_path).await;
                            crate::launcher::vendor_into_venv(&python_path)
                                .await
                                .context("vendor nteract_kernel_launcher into conda env")?;
                            handler.on_progress(
                                "conda",
                                EnvProgressPhase::Ready {
                                    env_path: env_path.to_string_lossy().to_string(),
                                    python_path: python_path.to_string_lossy().to_string(),
                                },
                            );
                            return Ok(CondaEnvironment {
                                env_path,
                                python_path,
                            });
                        }
                    }
                    Err(e) => {
                        warn!(
                            "Lock-based rebuild failed: {}, falling back to full solve",
                            e
                        );
                        tokio::fs::remove_dir_all(&env_path).await.ok();
                    }
                }
            }
        }
    }

    // Remove partial environment
    if env_path.exists() {
        tokio::fs::remove_dir_all(&env_path).await?;
    }

    install_conda_env(&env_path, deps, handler.clone()).await?;

    if !python_path.exists() {
        tokio::fs::remove_dir_all(&env_path).await.ok();
        return Err(anyhow!(
            "Python not found at {:?} after conda install",
            python_path
        ));
    }

    crate::gc::touch_last_used(&env_path).await;
    crate::launcher::vendor_into_venv(&python_path)
        .await
        .context("vendor nteract_kernel_launcher into conda env")?;
    handler.on_progress(
        "conda",
        EnvProgressPhase::Ready {
            env_path: env_path.to_string_lossy().to_string(),
            python_path: python_path.to_string_lossy().to_string(),
        },
    );

    Ok(CondaEnvironment {
        env_path,
        python_path,
    })
}

/// Core rattler solve + install logic, extracted for reuse by prepare and prewarm.
async fn install_conda_env(
    env_path: &Path,
    deps: &CondaDependencies,
    handler: Arc<dyn ProgressHandler>,
) -> Result<()> {
    let cache_dir = env_path
        .parent()
        .unwrap_or_else(|| Path::new("/tmp"))
        .to_path_buf();
    let channel_config = ChannelConfig::default_with_root_dir(cache_dir);

    // Parse channels, including Conda's special `defaults` multichannel.
    let install_platform = crate::conda_solve_platform()?;
    let channels = parse_channels(&deps.channels, &channel_config, install_platform)?;

    let channel_names: Vec<String> = channels.iter().map(|c| c.name().to_string()).collect();

    handler.on_progress(
        "conda",
        EnvProgressPhase::FetchingRepodata {
            channels: channel_names.clone(),
        },
    );

    let spec_strings_for_lock = build_spec_strings(deps);
    let (specs, constraints) = crate::python::solve_specs(&spec_strings_for_lock)?;
    let constraint_strings = constraints.iter().map(ToString::to_string).collect();

    // Rattler cache
    let rattler_cache_dir = default_cache_dir()
        .map_err(|e| anyhow!("could not determine rattler cache directory: {}", e))?;
    rattler_cache::ensure_cache_dir(&rattler_cache_dir)
        .map_err(|e| anyhow!("could not create rattler cache directory: {}", e))?;

    // HTTP client
    let download_client = crate::channels::download_client()?;

    // Virtual packages match the solve platform, not the host. On Windows
    // ARM64 that means x86_64 archspec for the emulated win-64 solve.
    let virtual_packages = crate::detect_solve_virtual_packages()?;

    // Fetch repodata (cache first, refreshed once if the cached solve fails)
    // and solve.
    // Reset per solve so SolveComplete times the solve, not the fetch.
    let mut solve_start = Instant::now();
    let solved = crate::repodata::solve_with_repodata(
        crate::repodata::RepodataQuery {
            channels,
            platforms: vec![install_platform, Subdir::NoArch],
            specs: specs.clone(),
            rattler_cache_dir: &rattler_cache_dir,
            download_client: download_client.clone(),
            handler: handler.clone(),
            env_type: "conda",
        },
        |repo_data| {
            solve_start = Instant::now();
            handler.on_progress(
                "conda",
                EnvProgressPhase::Solving {
                    spec_count: specs.len(),
                },
            );
            resolvo::Solver.solve(SolverTask {
                virtual_packages: virtual_packages.clone(),
                specs: specs.clone(),
                constraints: constraints.clone(),
                ..SolverTask::from_iter(repo_data)
            })
        },
    )
    .await;

    let solver_result = match solved {
        Ok(result) => result,
        Err(crate::repodata::RepodataSolveError::Fetch(e)) => return Err(e),
        Err(crate::repodata::RepodataSolveError::Solve(e)) => {
            let error_msg = format!("Failed to solve dependencies: {}", e);
            handler.on_progress(
                "conda",
                EnvProgressPhase::Error {
                    message: error_msg.clone(),
                },
            );
            return Err(anyhow!(e).context(error_msg));
        }
    };
    let required_packages = solver_result.records;
    let solve_elapsed = solve_start.elapsed();

    info!(
        "Solved: {} packages to install in {:?}",
        required_packages.len(),
        solve_elapsed
    );
    handler.on_progress(
        "conda",
        EnvProgressPhase::SolveComplete {
            package_count: required_packages.len(),
            elapsed_ms: solve_elapsed.as_millis() as u64,
        },
    );

    // Install
    handler.on_progress(
        "conda",
        EnvProgressPhase::Installing {
            total: required_packages.len(),
        },
    );

    let reporter = RattlerReporter::new(handler.clone());
    let install_start = Instant::now();

    // Clone packages before install (which consumes them) so we can write the lock file
    let packages_for_lock = required_packages.clone();

    match crate::rattler_installer()
        .with_download_client(download_client)
        .with_target_platform(install_platform)
        .with_reporter(reporter)
        .install(env_path, required_packages)
        .await
    {
        Ok(_) => {}
        Err(e) => {
            let error_msg = format!("Failed to install packages: {}", e);
            handler.on_progress(
                "conda",
                EnvProgressPhase::Error {
                    message: error_msg.clone(),
                },
            );
            return Err(anyhow!(e).context(error_msg));
        }
    }

    let install_elapsed = install_start.elapsed();
    info!(
        "Conda environment ready at {:?} (install took {:?})",
        env_path, install_elapsed
    );
    handler.on_progress(
        "conda",
        EnvProgressPhase::InstallComplete {
            elapsed_ms: install_elapsed.as_millis() as u64,
        },
    );

    // Write lock file for offline re-creation
    let lock = crate::lock::LockFile::new(
        spec_strings_for_lock,
        channel_names,
        packages_for_lock,
        install_platform,
    )
    .with_constraints(constraint_strings);
    crate::lock::try_write_lock(env_path, &lock).await;

    Ok(())
}

/// Create a prewarmed conda environment with [`CONDA_BASE_PACKAGES`] and any
/// caller-supplied extra packages.
///
/// Returns an environment at `prewarm-{uuid}` that can later be claimed
/// via [`claim_prewarmed_environment`].
pub async fn create_prewarmed_environment(
    extra_packages: &[String],
    handler: Arc<dyn ProgressHandler>,
) -> Result<CondaEnvironment> {
    create_prewarmed_environment_in(&default_cache_dir_conda(), extra_packages, handler).await
}

/// Like [`create_prewarmed_environment`] but with an explicit cache directory.
pub async fn create_prewarmed_environment_in(
    cache_dir: &Path,
    extra_packages: &[String],
    handler: Arc<dyn ProgressHandler>,
) -> Result<CondaEnvironment> {
    let temp_id = format!("prewarm-{}", uuid::Uuid::new_v4());
    let env_path = cache_dir.join(&temp_id);

    #[cfg(target_os = "windows")]
    let python_path = env_path.join("python.exe");
    #[cfg(not(target_os = "windows"))]
    let python_path = env_path.join("bin").join("python");

    info!(
        "[prewarm] Creating prewarmed conda environment at {:?}",
        env_path
    );

    tokio::fs::create_dir_all(cache_dir).await?;

    let mut deps_list = conda_base_packages();
    if !extra_packages.is_empty() {
        info!("[prewarm] Including extra packages: {:?}", extra_packages);
        deps_list.extend(extra_packages.iter().cloned());
    }
    let deps = CondaDependencies {
        dependencies: deps_list,
        channels: vec!["conda-forge".to_string()],
        python: None,
        env_id: None,
    };

    install_conda_env(&env_path, &deps, handler.clone()).await?;

    info!(
        "[prewarm] Prewarmed conda environment created at {:?}",
        env_path
    );

    let env = CondaEnvironment {
        env_path,
        python_path,
    };

    crate::launcher::vendor_into_venv(&env.python_path)
        .await
        .context("vendor nteract_kernel_launcher into prewarmed conda env")?;

    warmup_environment(&env).await?;

    Ok(env)
}

/// Claim a prewarmed environment for a specific notebook.
///
/// Moves the prewarmed environment to the correct cache location based
/// on `(user_defaults, env_id)`, so it will be found by
/// [`prepare_environment_unified`] later. `user_defaults` is the pool
/// env's full install list with [`CONDA_BASE_PACKAGES`] stripped — the
/// user-level deps that belong in the notebook's metadata.
pub async fn claim_prewarmed_environment(
    prewarmed: CondaEnvironment,
    env_id: &str,
    user_defaults: &[String],
) -> Result<CondaEnvironment> {
    claim_prewarmed_environment_in(prewarmed, env_id, user_defaults, &default_cache_dir_conda())
        .await
}

/// Like [`claim_prewarmed_environment`] but with an explicit cache directory.
pub async fn claim_prewarmed_environment_in(
    prewarmed: CondaEnvironment,
    env_id: &str,
    user_defaults: &[String],
    cache_dir: &Path,
) -> Result<CondaEnvironment> {
    let deps = CondaDependencies {
        dependencies: user_defaults.to_vec(),
        channels: vec!["conda-forge".to_string()],
        python: None,
        env_id: None,
    };
    let hash = compute_unified_env_hash(&deps, env_id);
    let dest_path = cache_dir.join(&hash);

    #[cfg(target_os = "windows")]
    let python_path = dest_path.join("python.exe");
    #[cfg(not(target_os = "windows"))]
    let python_path = dest_path.join("bin").join("python");

    if dest_path.exists() {
        info!(
            "[prewarm] Destination already exists, removing prewarmed conda env at {:?}",
            prewarmed.env_path
        );
        tokio::fs::remove_dir_all(&prewarmed.env_path).await.ok();
        crate::launcher::vendor_into_venv(&python_path)
            .await
            .context("vendor nteract_kernel_launcher into claimed conda env")?;
        return Ok(CondaEnvironment {
            env_path: dest_path,
            python_path,
        });
    }

    info!(
        "[prewarm] Claiming prewarmed conda environment: {:?} -> {:?}",
        prewarmed.env_path, dest_path
    );

    match tokio::fs::rename(&prewarmed.env_path, &dest_path).await {
        Ok(()) => {
            info!("[prewarm] Conda environment claimed via rename");
        }
        Err(e) => {
            info!("[prewarm] Rename failed ({}), falling back to copy", e);
            copy_dir_recursive(&prewarmed.env_path, &dest_path).await?;
            tokio::fs::remove_dir_all(&prewarmed.env_path).await.ok();
            info!("[prewarm] Conda environment claimed via copy");
        }
    }

    crate::launcher::vendor_into_venv(&python_path)
        .await
        .context("vendor nteract_kernel_launcher into claimed conda env")?;

    Ok(CondaEnvironment {
        env_path: dest_path,
        python_path,
    })
}

/// Find existing prewarmed conda environments from previous sessions.
///
/// Scans the cache directory for `prewarm-*` directories and validates
/// they have a working Python binary.
pub async fn find_existing_prewarmed_environments() -> Vec<CondaEnvironment> {
    find_existing_prewarmed_environments_in(&default_cache_dir_conda()).await
}

/// Like [`find_existing_prewarmed_environments`] but with an explicit cache directory.
pub async fn find_existing_prewarmed_environments_in(cache_dir: &Path) -> Vec<CondaEnvironment> {
    let mut found = Vec::new();

    let Ok(mut entries) = tokio::fs::read_dir(cache_dir).await else {
        return found;
    };

    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with("prewarm-") {
            continue;
        }

        let env_path = entry.path();

        #[cfg(target_os = "windows")]
        let python_path = env_path.join("python.exe");
        #[cfg(not(target_os = "windows"))]
        let python_path = env_path.join("bin").join("python");

        if !python_path.exists() {
            info!(
                "[prewarm] Skipping invalid conda env (no python): {:?}",
                env_path
            );
            tokio::fs::remove_dir_all(&env_path).await.ok();
            continue;
        }

        info!(
            "[prewarm] Found existing prewarmed conda environment: {:?}",
            env_path
        );
        found.push(CondaEnvironment {
            env_path,
            python_path,
        });
    }

    found
}

/// Warm up a conda environment by importing its kernel modules.
pub async fn warmup_environment(env: &CondaEnvironment) -> Result<()> {
    let warmup_start = Instant::now();
    info!(
        "[prewarm] Warming up conda environment at {:?}",
        env.env_path
    );

    let warmup_script = crate::warmup::build_warmup_command(&[], true);

    let output = tokio::process::Command::new(&env.python_path)
        .args(["-c", &warmup_script])
        .output_owned()
        .await?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        warn!("[prewarm] Warmup failed for {:?}: {}", env.env_path, stderr);
        return Ok(());
    }

    let marker_path = env.env_path.join(".warmed");
    tokio::fs::write(&marker_path, "").await.ok();

    info!(
        "[prewarm] Warmup complete for {:?} in {}ms",
        env.env_path,
        warmup_start.elapsed().as_millis()
    );

    Ok(())
}

/// Check if a conda environment has been warmed up.
pub fn is_environment_warmed(env: &CondaEnvironment) -> bool {
    env.env_path.join(".warmed").exists()
}

/// Who owns a Conda prefix that [`sync_dependencies`] writes into.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnvOwnership {
    /// Built and managed by the daemon: pool, inline and PEP 723 envs, and an
    /// `environment.yml` env on the launch that creates it. Syncs add the full
    /// [`CONDA_BASE_PACKAGES`] set, and the solve is the env's complete
    /// desired state.
    Daemon,
    /// Built and managed by the daemon, receiving an additive hot-sync: adds
    /// the full [`CONDA_BASE_PACKAGES`] set and keeps every already-installed
    /// Conda package so installing a delta never removes earlier inline deps,
    /// prewarmed defaults, or interactively installed packages.
    DaemonAdditive,
    /// Prepared by the user, such as an `environment.yml` `prefix:` or an
    /// existing named env. Syncs add only `ipykernel` and `pyarrow>=14`, keep
    /// every installed Conda package, and leave packages that pip installed
    /// to pip.
    User,
}

/// Base packages a user-managed env gets: the kernel and PyArrow, which
/// dataframe outputs use. The widget packages and `nbformat` stay out of user
/// envs. Each is skipped when pip already owns it.
const USER_ENV_BASE_PACKAGES: &[&str] = &["ipykernel", "pyarrow>=14"];

/// Normalize a distribution name the way PEP 503 does, so Conda and pip
/// spellings compare equal (`tml_renderers` == `tml-renderers`).
fn normalize_dist_name(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut last_dash = false;
    for c in name.chars() {
        if matches!(c, '-' | '_' | '.') {
            if !last_dash {
                out.push('-');
            }
            last_dash = true;
        } else {
            out.extend(c.to_lowercase());
            last_dash = false;
        }
    }
    out
}

/// The `*.dist-info` directory names that Conda records list in their files.
///
/// Conda packages write dist-info too, sometimes under another name:
/// `matplotlib-base` writes `matplotlib-*.dist-info`. A directory is
/// Conda's when a record lists a file inside it.
fn conda_owned_dist_info_dirs(records: &[PrefixRecord]) -> std::collections::HashSet<String> {
    records
        .iter()
        .flat_map(|record| record.files.iter())
        .filter_map(|file| {
            file.components().find_map(|component| {
                let name = component.as_os_str().to_string_lossy();
                name.ends_with(".dist-info").then(|| name.into_owned())
            })
        })
        .collect()
}

/// Normalized names of the distributions in a prefix's site-packages whose
/// `*.dist-info` directory no Conda record owns: what pip installed.
fn pip_owned_dist_names(
    prefix: &Path,
    conda_owned_dirs: &std::collections::HashSet<String>,
) -> std::collections::HashSet<String> {
    let mut site_dirs = vec![prefix.join("Lib").join("site-packages")];
    if let Ok(entries) = std::fs::read_dir(prefix.join("lib")) {
        site_dirs.extend(
            entries
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with("python"))
                .map(|e| e.path().join("site-packages")),
        );
    }

    let mut names = std::collections::HashSet::new();
    for dir in site_dirs {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let file_name = file_name.to_string_lossy();
            if conda_owned_dirs.contains(file_name.as_ref()) {
                continue;
            }
            let Some(stem) = file_name.strip_suffix(".dist-info") else {
                continue;
            };
            // `{name}-{version}.dist-info`; names never contain `-` here
            // because installers escape it to `_`.
            if let Some((name, _version)) = stem.split_once('-') {
                names.insert(normalize_dist_name(name));
            }
        }
    }
    names
}

/// The package specs a sync solves for.
///
/// `installed_conda` holds the prefix's Conda record names as Conda spells
/// them; specs must use that spelling. `pip_owned` holds names from
/// [`pip_owned_dist_names`]. Names are compared normalized.
fn sync_package_specs(
    deps: &[String],
    ownership: EnvOwnership,
    installed_conda: &std::collections::BTreeSet<String>,
    pip_owned: &std::collections::HashSet<String>,
) -> Vec<String> {
    // Keep the exact interpreter, including its ABI and channel. A version-only
    // pin can switch between regular and free-threaded builds. Requiring a
    // selector metapackage instead breaks channels which don't publish it.
    if ownership == EnvOwnership::Daemon {
        let mut packages = conda_base_packages();
        packages.push("python".into());
        packages.extend(
            deps.iter()
                .filter(|dep| !is_conda_base_package(dep))
                .cloned(),
        );
        return packages;
    }

    if ownership == EnvOwnership::DaemonAdditive {
        let mut packages = vec!["python".to_string()];
        let mut named: std::collections::HashSet<String> =
            std::iter::once("python".to_string()).collect();
        // Requested deps come first so explicit constraints (e.g. `scipy>=1.14`
        // or `pyarrow>=15`) win over bare installed or base names.
        for dep in deps {
            named.insert(normalize_dist_name(&conda_spec_name(dep)));
            packages.push(dep.clone());
        }
        for base in conda_base_packages() {
            let name = normalize_dist_name(&conda_spec_name(&base));
            if named.insert(name) {
                packages.push(base);
            }
        }
        for name in installed_conda {
            if named.insert(normalize_dist_name(name)) {
                packages.push(name.clone());
            }
        }
        return packages;
    }

    let conda_normalized: std::collections::HashSet<String> = installed_conda
        .iter()
        .map(|name| normalize_dist_name(name))
        .collect();
    // pip owns it and Conda does not: a Conda copy would overlay the pip install.
    let left_to_pip = |name: &str| pip_owned.contains(name) && !conda_normalized.contains(name);

    let mut packages = vec!["python".to_string()];
    let mut named: std::collections::HashSet<String> =
        std::iter::once("python".to_string()).collect();
    for dep in deps {
        let name = normalize_dist_name(&conda_spec_name(dep));
        if left_to_pip(&name) {
            continue;
        }
        named.insert(name);
        packages.push(dep.clone());
    }

    // Requested deps come first, so a user's `ipykernel>=6.29` keeps its
    // constraint instead of being replaced by the bare base name.
    for base in USER_ENV_BASE_PACKAGES {
        let name = normalize_dist_name(&conda_spec_name(base));
        if !left_to_pip(&name) && named.insert(name) {
            packages.push((*base).to_string());
        }
    }

    // The installer removes anything outside the solve. Keep every Conda
    // package the user installed by naming it; locking keeps its version.
    for name in installed_conda {
        if named.insert(normalize_dist_name(name)) {
            packages.push(name.clone());
        }
    }
    packages
}

/// The bare package name of a Conda spec such as `numpy=2.5.4`,
/// `conda-forge::numpy>=2`, or `numpy 2.5.4 py312_0`.
fn conda_spec_name(spec: &str) -> String {
    let spec = spec.rsplit_once("::").map_or(spec, |(_, s)| s).trim();
    let end = spec
        .find(['=', '<', '>', '!', '~', ' ', '[', ';'])
        .unwrap_or(spec.len());
    spec[..end].to_string()
}

/// Install additional dependencies into an existing environment.
///
/// Solves and installs new packages into the existing prefix, considering
/// already-installed packages as locked. `ownership` decides which base
/// packages are added and whether installed packages outside the request are
/// kept; see [`EnvOwnership`]. Progress events (solve, download, link,
/// install-complete, ready) flow through `handler` so the frontend banner and
/// logs stay in sync with the real transaction — including the full package
/// count when the solver pulls in transitive deps.
pub async fn sync_dependencies(
    env: &CondaEnvironment,
    deps: &CondaDependencies,
    ownership: EnvOwnership,
    handler: Arc<dyn ProgressHandler>,
) -> Result<()> {
    if deps.dependencies.is_empty() {
        return Ok(());
    }

    let rattler_cache_dir = default_cache_dir()
        .map_err(|e| anyhow!("could not determine rattler cache directory: {}", e))?;
    let download_client = crate::channels::download_client()?;
    sync_dependencies_with_cache(
        env,
        deps,
        ownership,
        &rattler_cache_dir,
        download_client,
        handler,
    )
    .await
}

/// Like [`sync_dependencies`], using a caller-owned repodata cache and client.
/// This supports isolated environments and tests without reading machine auth.
pub async fn sync_dependencies_with_cache(
    env: &CondaEnvironment,
    deps: &CondaDependencies,
    ownership: EnvOwnership,
    rattler_cache_dir: &Path,
    download_client: reqwest_middleware::ClientWithMiddleware,
    handler: Arc<dyn ProgressHandler>,
) -> Result<()> {
    if deps.dependencies.is_empty() {
        return Ok(());
    }

    info!(
        "Syncing {} dependencies to {:?}",
        deps.dependencies.len(),
        env.env_path
    );

    let cache_dir = env
        .env_path
        .parent()
        .unwrap_or_else(|| Path::new("/tmp"))
        .to_path_buf();
    let channel_config = ChannelConfig::default_with_root_dir(cache_dir);

    let install_platform = crate::conda_solve_platform()?;
    let channels = parse_channels(&deps.channels, &channel_config, install_platform)?;

    let installed_packages = PrefixRecord::collect_from_prefix::<PrefixRecord>(&env.env_path)?;
    let installed_python = installed_packages
        .iter()
        .find(|record| record.repodata_record.package_record.name.as_normalized() == "python")
        .context("Cannot sync conda environment without its installed Python record")?;
    let python_record = &installed_python.repodata_record;

    let installed_conda: std::collections::BTreeSet<String> = installed_packages
        .iter()
        .map(|r| {
            r.repodata_record
                .package_record
                .name
                .as_normalized()
                .to_string()
        })
        .collect();
    let pip_owned = match ownership {
        EnvOwnership::Daemon | EnvOwnership::DaemonAdditive => std::collections::HashSet::new(),
        EnvOwnership::User => pip_owned_dist_names(
            &env.env_path,
            &conda_owned_dist_info_dirs(&installed_packages),
        ),
    };
    let packages = sync_package_specs(&deps.dependencies, ownership, &installed_conda, &pip_owned);
    let specs = crate::python::parse_specs(&packages)?;

    let virtual_packages = crate::detect_solve_virtual_packages()?;

    // Collect package names that have explicit version constraints in specs.
    // Exclude these from locked_packages so the solver doesn't favor installed
    // versions that violate the requested constraints (e.g., scikit-learn==1.8.0
    // locked when spec says <1.6).
    let constrained_names: std::collections::HashSet<String> = specs
        .iter()
        .filter(|s| s.version.is_some())
        .filter_map(|s| match &s.name {
            rattler_conda_types::PackageNameMatcher::Exact(name) => {
                Some(name.as_normalized().to_string())
            }
            _ => None,
        })
        .collect();

    let locked_packages: Vec<_> = installed_packages
        .iter()
        .filter(|r| {
            let name = r.repodata_record.package_record.name.as_normalized();
            !constrained_names.contains(name)
        })
        .map(|r| &r.repodata_record)
        .collect();

    // Fetch repodata (cache first, refreshed once if the cached solve fails)
    // and solve.
    let solver_result = crate::repodata::solve_with_repodata(
        crate::repodata::RepodataQuery {
            channels,
            platforms: vec![install_platform, Subdir::NoArch],
            specs: specs.clone(),
            rattler_cache_dir,
            download_client: download_client.clone(),
            handler: handler.clone(),
            env_type: "conda",
        },
        |repo_data| {
            resolvo::Solver.solve(SolverTask {
                virtual_packages: virtual_packages.clone(),
                specs: specs.clone(),
                pinned_packages: vec![python_record],
                locked_packages: locked_packages.clone(),
                ..SolverTask::from_iter(repo_data)
            })
        },
    )
    .await
    .map_err(|e| match e {
        crate::repodata::RepodataSolveError::Fetch(e) => e,
        crate::repodata::RepodataSolveError::Solve(e) => anyhow!(e),
    })?;
    let required_packages = solver_result.records;

    info!("Installing {} packages for sync", required_packages.len());
    // The solver pulls in transitive deps; emit the real count here so the
    // banner doesn't stay pinned at the (usually smaller) user-dep count.
    handler.on_progress(
        "conda",
        EnvProgressPhase::Installing {
            total: required_packages.len(),
        },
    );

    let reporter = RattlerReporter::new(handler.clone());
    let install_start = Instant::now();

    crate::rattler_installer()
        .with_package_cache(rattler::package_cache::PackageCache::new(
            rattler_cache_dir.join(rattler_cache::PACKAGE_CACHE_DIR),
        ))
        .with_download_client(download_client)
        .with_target_platform(install_platform)
        .with_installed_packages(installed_packages)
        .with_reporter(reporter)
        .install(&env.env_path, required_packages)
        .await?;

    handler.on_progress(
        "conda",
        EnvProgressPhase::InstallComplete {
            elapsed_ms: install_start.elapsed().as_millis() as u64,
        },
    );

    info!("Conda dependencies synced successfully");
    Ok(())
}

/// No-op cleanup (cached environments are kept for reuse).
pub async fn cleanup_environment(_env: &CondaEnvironment) -> Result<()> {
    Ok(())
}

/// Recursively copy a directory, preserving symlinks.
async fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<()> {
    tokio::fs::create_dir_all(dst).await?;

    let mut entries = tokio::fs::read_dir(src).await?;
    while let Some(entry) = entries.next_entry().await? {
        let ty = entry.file_type().await?;
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());

        if ty.is_dir() {
            Box::pin(copy_dir_recursive(&src_path, &dst_path)).await?;
        } else if ty.is_symlink() {
            #[cfg(unix)]
            {
                let link_target = tokio::fs::read_link(&src_path).await?;
                tokio::fs::symlink(&link_target, &dst_path).await?;
            }
            #[cfg(windows)]
            tokio::fs::copy(&src_path, &dst_path).await?;
        } else {
            tokio::fs::copy(&src_path, &dst_path).await?;
        }
    }

    Ok(())
}

/// Format a Python version constraint as a conda MatchSpec string.
///
/// Normalize bare pins to wildcard constraints. Separating the package name
/// with whitespace also preserves wildcard/range specs returned by the YAML
/// parser: strict MatchSpec parsing rejects `python=3.12.*`.
fn format_python_spec(constraint: &str) -> String {
    let normalized = normalize_bare_versions(constraint);
    format!("python {}", normalized.as_deref().unwrap_or(constraint))
}

/// Build the list of spec strings that `install_conda_env` would produce,
/// for matching against a lock file.
fn build_spec_strings(deps: &CondaDependencies) -> Vec<String> {
    let mut specs = Vec::new();

    if let Some(ref py) = deps.python {
        specs.push(format_python_spec(py));
    }

    specs.extend(conda_base_packages());

    for dep in &deps.dependencies {
        if !is_conda_base_package(dep) {
            specs.push(dep.clone());
        }
    }

    if deps.python.is_none()
        && !deps.dependencies.iter().any(|dep| {
            MatchSpec::from_str(dep, ParseMatchSpecOptions::strict())
                .ok()
                .is_some_and(|spec| {
                    spec.name
                        .as_exact()
                        .is_some_and(|name| name.as_normalized() == "python")
                })
        })
    {
        specs.push("python>=3.13".to_string());
    }
    specs
}

/// Detect the Python version installed in a conda environment by reading
/// `conda-meta/python-*.json`. Returns `"major.minor.patch"` (e.g. `"3.14.4"`).
///
/// This is cheaper than spawning `python --version` and works even when the
/// environment's Python is broken or missing from PATH.
pub fn detect_installed_python_version(env_path: &std::path::Path) -> Option<String> {
    let meta_dir = env_path.join("conda-meta");
    let entries = std::fs::read_dir(&meta_dir).ok()?;
    for entry in entries.flatten() {
        let fname = entry.file_name();
        let fname = fname.to_string_lossy();
        // conda-meta filenames: python-3.14.4-h0abcdef_0.json
        if let Some(rest) = fname.strip_prefix("python-") {
            if let Some(stem) = rest.strip_suffix(".json") {
                // Extract version: everything before the first '-' after the version
                // e.g. "3.14.4-h0abcdef_0" → "3.14.4"
                let version = stem.split('-').next().unwrap_or(stem);
                if version.contains('.') {
                    return Some(version.to_string());
                }
            }
        }
    }
    None
}

/// The specs in `requested` that `prefix` does not satisfy, in request order.
///
/// Reads `conda-meta/` file names for installed names and versions, and
/// `*.dist-info` directories for packages Conda has no record of. A pip
/// install satisfies a spec by name, whatever its version, matching how
/// [`EnvOwnership::User`] syncs leave those packages to pip.
///
/// Build strings and channels are not compared. Specs that can't be parsed or
/// name no exact package, and prefixes without `conda-meta/`, count as
/// satisfied: this reports what is known to be missing.
pub fn unsatisfied_specs(prefix: &Path, requested: &[String]) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(prefix.join("conda-meta")) else {
        return Vec::new();
    };
    let installed: std::collections::HashMap<String, String> = entries
        .flatten()
        .filter_map(|entry| {
            // `{name}-{version}-{build}.json`. Only the name can contain `-`.
            let file_name = entry.file_name();
            let stem = file_name.to_str()?.strip_suffix(".json")?;
            let mut parts = stem.rsplitn(3, '-');
            let (_build, version, name) = (parts.next()?, parts.next()?, parts.next()?);
            Some((normalize_dist_name(name), version.to_string()))
        })
        .collect();
    let dist_info = pip_owned_dist_names(prefix, &std::collections::HashSet::new());

    requested
        .iter()
        .filter(|requested| {
            // Notebook metadata may hold forms only the lenient parser takes,
            // such as `numpy=1.26.*`.
            let Ok(spec) = crate::channels::parse_match_spec(requested)
                .or_else(|_| MatchSpec::from_str(requested, ParseStrictness::Lenient))
            else {
                return false;
            };
            let Some(name) = spec.name.as_exact() else {
                return false;
            };
            let name = name.as_normalized();
            // Virtual packages (`__glibc`) describe the machine, not the prefix.
            if name.starts_with("__") {
                return false;
            }
            let name = normalize_dist_name(name);
            match installed.get(&name) {
                Some(version) => match (&spec.version, Version::from_str(version)) {
                    (Some(wanted), Ok(version)) => !wanted.matches(&version),
                    _ => false,
                },
                None => !dist_info.contains(&name),
            }
        })
        .cloned()
        .collect()
}

/// Check whether the installed Python version in a conda env matches the
/// requested constraint from environment.yaml (e.g. `"3.12.*"`, `">=3.9,<4"`).
///
/// Delegates to rattler's [`VersionSpec::matches`] for full conda version
/// constraint semantics — exact pins, ranges, wildcards, compound AND/OR
/// specs, compatible-release (`~=`), and glob patterns all work correctly.
///
/// Returns `true` if the constraint is satisfied or if either version can't
/// be determined (fail-open to avoid unnecessary rebuilds). Returns `false`
/// only when the installed version clearly violates the constraint.
///
/// Used by the `conda:env_yml` launch path to detect when an existing named
/// env has a different Python version than what environment.yaml requests,
/// triggering a rebuild instead of syncing into the wrong Python.
pub fn installed_python_matches_constraint(env_path: &std::path::Path, requested: &str) -> bool {
    let installed_str = match detect_installed_python_version(env_path) {
        Some(v) => v,
        None => return true, // Can't detect → fail-open
    };

    let installed = match Version::from_str(&installed_str) {
        Ok(v) => v,
        Err(_) => return true, // Unusual format → fail-open
    };

    // Strip the free-threaded Python `t` selector (e.g. "3.14t" → "3.14").
    // Conda records the installed version as plain "3.14.4" in conda-meta
    // and tracks free-threading via the separate `python-freethreading`
    // package. The `t` suffix is a build selector, not a version component,
    // so we remove it before version matching.
    let stripped = strip_free_threading_selector(requested);
    let constraint = stripped.as_deref().unwrap_or(requested);

    // Bare versions like "3.12" should match any 3.12.x (conda pin
    // semantics). Rattler treats a bare version as ==3.12.0 which is too
    // strict. Append ".*" to each bare-version term so rattler uses
    // starts-with matching. Terms with operators (>=, <, ==) or existing
    // wildcards pass through unchanged. Handles compound specs like
    // "3.10|3.11" by normalizing each OR/AND branch independently.
    let normalized = normalize_bare_versions(constraint);
    let spec_str = normalized.as_deref().unwrap_or(constraint);

    let spec = match VersionSpec::from_str(spec_str, ParseStrictness::Lenient) {
        Ok(s) => s,
        Err(_) => return true, // Unparseable constraint → fail-open
    };

    spec.matches(&installed)
}

/// Strip the free-threaded Python `t` selector from a version constraint.
///
/// Returns `Some(cleaned)` if any `t` suffix was removed, `None` if the
/// string was already clean. Handles both bare versions (`"3.14t"`),
/// wildcard versions (`"3.14t.*"`), and operator-prefixed constraints
/// (`">=3.14t"`).
fn strip_free_threading_selector(constraint: &str) -> Option<String> {
    // Quick check — if there's no `t` at all, nothing to strip.
    if !constraint.contains('t') {
        return None;
    }
    let mut changed = false;
    let mut result = String::with_capacity(constraint.len());
    for (i, clause) in constraint.split(',').enumerate() {
        if i > 0 {
            result.push(',');
        }
        let trimmed = clause.trim();
        // Find where the version digits start (after >=, <=, ==, >, <, =, ~=)
        let version_start = trimmed
            .find(|c: char| c.is_ascii_digit())
            .unwrap_or(trimmed.len());
        let (prefix, version_part) = trimmed.split_at(version_start);
        // Strip trailing `.*` glob, check for `t`, then reattach glob.
        let (core, glob_suffix) = version_part
            .strip_suffix(".*")
            .map_or((version_part, ""), |c| (c, ".*"));
        if core.ends_with('t') && core.len() > 1 && core.as_bytes()[core.len() - 2] != b'.' {
            changed = true;
            result.push_str(prefix);
            result.push_str(&core[..core.len() - 1]);
            result.push_str(glob_suffix);
        } else {
            result.push_str(trimmed);
        }
    }
    if changed {
        Some(result)
    } else {
        None
    }
}

/// Normalize bare version terms in a constraint string to wildcard pins.
///
/// Splits on `|` (OR) and `,` (AND) boundaries, and appends `.*` to any
/// term that starts with a digit and doesn't already contain a wildcard or
/// operator. Returns `None` if no normalization was needed.
///
/// Examples:
/// - `"3.12"` → `Some("3.12.*")`
/// - `"3.10|3.11"` → `Some("3.10.*|3.11.*")`
/// - `">=3.9,<4"` → `None` (no bare versions)
fn normalize_bare_versions(constraint: &str) -> Option<String> {
    if constraint.is_empty() {
        return None;
    }
    let mut changed = false;
    let mut result = String::with_capacity(constraint.len() + 4);
    // Split on `|` first (OR), then each branch on `,` (AND).
    for (i, or_branch) in constraint.split('|').enumerate() {
        if i > 0 {
            result.push('|');
        }
        for (j, term) in or_branch.split(',').enumerate() {
            if j > 0 {
                result.push(',');
            }
            let trimmed = term.trim();
            if !trimmed.is_empty()
                && trimmed.as_bytes()[0].is_ascii_digit()
                && !trimmed.contains('*')
            {
                changed = true;
                result.push_str(trimmed);
                result.push_str(".*");
            } else {
                result.push_str(trimmed);
            }
        }
    }
    if changed {
        Some(result)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{BTreeSet, HashSet};

    fn names(items: &[&str]) -> BTreeSet<String> {
        items.iter().map(|s| (*s).to_string()).collect()
    }

    /// The environment.yml case behind the stale-repodata report: Conda
    /// numpy/matplotlib, and pyarrow installed by pip.
    fn user_env_specs(deps: &[&str]) -> Vec<String> {
        let installed_conda = names(&["python", "numpy", "matplotlib", "ipykernel", "polars"]);
        let pip_owned: HashSet<String> = ["pyarrow", "tinker", "torch", "numpy", "matplotlib"]
            .iter()
            .map(|s| (*s).to_string())
            .collect();
        let deps: Vec<String> = deps.iter().map(|s| (*s).to_string()).collect();
        sync_package_specs(&deps, EnvOwnership::User, &installed_conda, &pip_owned)
    }

    #[test]
    fn user_env_sync_adds_only_ipykernel_and_pyarrow_from_the_base_set() {
        let specs = user_env_specs(&["python=3.12", "numpy=2.5.4", "matplotlib=3.11.2"]);
        // pip owns pyarrow in this env, so no Conda pyarrow is requested.
        for base in ["ipywidgets", "anywidget", "nbformat", "pip", "pyarrow>=14"] {
            assert!(!specs.iter().any(|s| s == base), "{base} in {specs:?}");
        }
        assert!(specs.iter().any(|s| s == "ipykernel"));
        assert!(specs.iter().any(|s| s == "numpy=2.5.4"));
    }

    #[test]
    fn user_env_sync_leaves_pip_installed_packages_to_pip() {
        let specs = user_env_specs(&["pyarrow==26.0.1", "numpy=2.5.4"]);
        assert!(!specs.iter().any(|s| s.starts_with("pyarrow")), "{specs:?}");
        // numpy has a Conda record too, so Conda keeps managing it.
        assert!(specs.iter().any(|s| s == "numpy=2.5.4"));
    }

    #[test]
    fn user_env_sync_keeps_every_installed_conda_package() {
        let specs = user_env_specs(&["numpy=2.5.4"]);
        // polars is installed but not requested; the installer would remove it.
        assert!(specs.iter().any(|s| s == "polars"), "{specs:?}");
        // Requested names are not repeated without their constraint.
        assert_eq!(specs.iter().filter(|s| s.starts_with("numpy")).count(), 1);
    }

    #[test]
    fn user_env_sync_keeps_conda_spelling_for_installed_packages() {
        let specs = sync_package_specs(
            &[],
            EnvOwnership::User,
            &names(&["python", "ipython_pygments_lexers", "typing_extensions"]),
            &HashSet::new(),
        );
        assert!(
            specs.iter().any(|s| s == "ipython_pygments_lexers"),
            "{specs:?}"
        );
        assert!(!specs.iter().any(|s| s == "ipython-pygments-lexers"));
        // A dash/underscore variant of a requested name is still one package.
        let specs = sync_package_specs(
            &["typing-extensions>=4".to_string()],
            EnvOwnership::User,
            &names(&["python", "typing_extensions"]),
            &HashSet::new(),
        );
        assert_eq!(specs.iter().filter(|s| s.starts_with("typing")).count(), 1);
    }

    #[test]
    fn daemon_env_sync_keeps_the_full_base_set() {
        let deps = vec!["numpy".to_string(), "pip".to_string()];
        let specs = sync_package_specs(
            &deps,
            EnvOwnership::Daemon,
            &names(&["python", "polars"]),
            &HashSet::new(),
        );
        for base in CONDA_BASE_PACKAGES {
            assert_eq!(specs.iter().filter(|s| s == base).count(), 1, "{base}");
        }
        assert!(specs.iter().any(|s| s == "numpy"));
        // A daemon sync is the env's complete desired state.
        assert!(!specs.iter().any(|s| s == "polars"));
    }

    #[test]
    fn daemon_additive_sync_keeps_installed_packages_and_full_base_set() {
        let deps = vec!["six".to_string(), "scipy>=1.14".to_string()];
        let specs = sync_package_specs(
            &deps,
            EnvOwnership::DaemonAdditive,
            &names(&["python", "scipy", "polars"]),
            &HashSet::new(),
        );
        for base in CONDA_BASE_PACKAGES {
            assert_eq!(specs.iter().filter(|s| s == base).count(), 1, "{base}");
        }
        assert!(specs.iter().any(|s| s == "six"));
        assert!(
            specs.iter().any(|s| s == "polars"),
            "earlier installed pkg kept"
        );
        // Requested version constraint on an already-installed package (including
        // channel-qualified specs) is not shadowed by bare installed names.
        assert_eq!(
            specs
                .iter()
                .filter(|s| s.starts_with("scipy"))
                .collect::<Vec<_>>(),
            vec!["scipy>=1.14"]
        );
        let qualified = sync_package_specs(
            &["conda-forge::scipy>=1.14".to_string()],
            EnvOwnership::DaemonAdditive,
            &names(&["python", "scipy"]),
            &HashSet::new(),
        );
        assert_eq!(
            qualified
                .iter()
                .filter(|s| s.contains("scipy"))
                .collect::<Vec<_>>(),
            vec!["conda-forge::scipy>=1.14"]
        );
    }

    #[test]
    fn daemon_env_sync_passes_every_requested_spec_through() {
        // Duplicate names and a python constraint reach the solver unchanged.
        let deps: Vec<String> = ["numpy", "numpy>=2", "python=3.12"]
            .iter()
            .map(|s| (*s).to_string())
            .collect();
        let specs = sync_package_specs(
            &deps,
            EnvOwnership::Daemon,
            &names(&["python"]),
            &HashSet::new(),
        );
        let mut expected = conda_base_packages();
        expected.push("python".into());
        expected.extend(deps);
        assert_eq!(specs, expected);
    }

    #[test]
    fn user_env_sync_keeps_a_requested_ipykernel_constraint() {
        let specs = user_env_specs(&["ipykernel>=6.29"]);
        assert_eq!(
            specs
                .iter()
                .filter(|s| s.starts_with("ipykernel"))
                .collect::<Vec<_>>(),
            vec!["ipykernel>=6.29"]
        );
    }

    #[test]
    fn user_env_sync_leaves_a_pip_ipykernel_to_pip() {
        let pip_owned: HashSet<String> = ["ipykernel".to_string()].into_iter().collect();
        let specs = sync_package_specs(&[], EnvOwnership::User, &names(&["python"]), &pip_owned);
        assert_eq!(specs, vec!["python".to_string(), "pyarrow>=14".to_string()]);
    }

    #[test]
    fn user_env_sync_adds_pyarrow_when_nothing_provides_it() {
        let specs = sync_package_specs(
            &["numpy".to_string()],
            EnvOwnership::User,
            &names(&["python", "numpy"]),
            &HashSet::new(),
        );
        assert_eq!(specs, vec!["python", "numpy", "ipykernel", "pyarrow>=14"]);
    }

    #[test]
    fn user_env_sync_keeps_a_requested_pyarrow_constraint() {
        let specs = sync_package_specs(
            &["pyarrow=26.0.1".to_string()],
            EnvOwnership::User,
            &names(&["python"]),
            &HashSet::new(),
        );
        let pyarrow: Vec<_> = specs.iter().filter(|s| s.starts_with("pyarrow")).collect();
        assert_eq!(pyarrow, vec!["pyarrow=26.0.1"]);
    }

    #[test]
    fn conda_spec_names_strip_channels_and_constraints() {
        for (spec, name) in [
            ("numpy", "numpy"),
            ("numpy=2.5.4", "numpy"),
            ("numpy>=2,<3", "numpy"),
            ("conda-forge::numpy>=2", "numpy"),
            ("numpy 2.5.4 py312_0", "numpy"),
            ("pyarrow>=14", "pyarrow"),
        ] {
            assert_eq!(conda_spec_name(spec), name);
        }
        assert_eq!(normalize_dist_name("tml_renderers"), "tml-renderers");
        assert_eq!(normalize_dist_name("Tinker.Cookbook"), "tinker-cookbook");
    }

    #[test]
    fn pip_owned_dist_names_reads_unix_and_windows_layouts() {
        let tmp = tempfile::tempdir().unwrap();
        let unix = tmp.path().join("lib/python3.12/site-packages");
        std::fs::create_dir_all(unix.join("pyarrow-26.0.1.dist-info")).unwrap();
        std::fs::create_dir_all(unix.join("tml_renderers-0.4.1.dist-info")).unwrap();
        std::fs::create_dir_all(unix.join("pyarrow")).unwrap();
        let windows = tmp.path().join("Lib/site-packages");
        std::fs::create_dir_all(windows.join("torch-2.15.0.dist-info")).unwrap();

        let found = pip_owned_dist_names(tmp.path(), &HashSet::new());
        let expected: HashSet<String> = ["pyarrow", "tml-renderers", "torch"]
            .iter()
            .map(|s| (*s).to_string())
            .collect();
        assert_eq!(found, expected);
    }

    /// `matplotlib-base` writes `matplotlib-*.dist-info`. That directory is
    /// Conda's, so a requested `matplotlib` stays in the solve.
    #[test]
    fn conda_owned_dist_info_under_another_name_is_not_pip_owned() {
        let tmp = tempfile::tempdir().unwrap();
        let site = tmp.path().join("lib/python3.12/site-packages");
        std::fs::create_dir_all(site.join("matplotlib-3.11.2.dist-info")).unwrap();
        std::fs::create_dir_all(site.join("pyarrow-26.0.1.dist-info")).unwrap();
        let conda_owned: HashSet<String> = ["matplotlib-3.11.2.dist-info".to_string()]
            .into_iter()
            .collect();

        let pip_owned = pip_owned_dist_names(tmp.path(), &conda_owned);
        assert_eq!(pip_owned, ["pyarrow".to_string()].into_iter().collect());

        let specs = sync_package_specs(
            &["matplotlib>=3.10".to_string(), "pyarrow".to_string()],
            EnvOwnership::User,
            &names(&["python", "matplotlib-base"]),
            &pip_owned,
        );
        assert!(specs.iter().any(|s| s == "matplotlib>=3.10"), "{specs:?}");
        assert!(!specs.iter().any(|s| s == "pyarrow"), "{specs:?}");
    }

    /// The pool warmer records its lock with `solve_spec_strings` over the
    /// base package set. A captured env with no user packages rebuilds
    /// with `build_spec_strings`, so the two must match for the lock to be
    /// used.
    #[test]
    fn pool_lock_specs_match_a_captured_env_rebuild() {
        let mut pool_packages = conda_base_packages();
        pool_packages.reverse();
        let lock_specs = crate::python::solve_spec_strings(&pool_packages).unwrap();
        // Channel names as the pool warmer records them: parsed from its
        // `conda-forge` channel list.
        let config = ChannelConfig::default_with_root_dir(PathBuf::from("/tmp"));
        let channel_names = |channels: &[String]| -> Vec<String> {
            parse_channels(channels, &config, crate::conda_solve_platform().unwrap())
                .unwrap()
                .iter()
                .map(|channel| channel.name().to_string())
                .collect()
        };
        let pool_channels = channel_names(&["conda-forge".to_string()]);
        let lock = crate::lock::LockFile::new(
            lock_specs,
            pool_channels,
            vec![],
            crate::conda_solve_platform().unwrap(),
        );
        let captured = CondaDependencies {
            dependencies: vec![],
            channels: vec!["conda-forge".to_string()],
            python: None,
            env_id: Some("env-id".to_string()),
        };
        // Expected values computed the way `prepare_environment_in` does.
        assert!(lock.matches(
            &build_spec_strings(&captured),
            &channel_names(&captured.channels)
        ));
    }

    #[test]
    fn test_compute_env_hash_stable() {
        let deps = CondaDependencies {
            dependencies: vec!["pandas".to_string(), "numpy".to_string()],
            channels: vec!["conda-forge".to_string()],
            python: Some("3.11".to_string()),
            env_id: Some("test-env-id".to_string()),
        };

        let hash1 = compute_env_hash(&deps);
        let hash2 = compute_env_hash(&deps);
        assert_eq!(hash1, hash2);
    }

    #[test]
    fn test_compute_env_hash_order_independent() {
        let deps1 = CondaDependencies {
            dependencies: vec!["pandas".to_string(), "numpy".to_string()],
            channels: vec![],
            python: None,
            env_id: Some("test-env-1".to_string()),
        };

        let deps2 = CondaDependencies {
            dependencies: vec!["numpy".to_string(), "pandas".to_string()],
            channels: vec![],
            python: None,
            env_id: Some("test-env-1".to_string()),
        };

        assert_eq!(compute_env_hash(&deps1), compute_env_hash(&deps2));
    }

    #[test]
    fn existing_gil_environments_keep_their_cache_keys() {
        let mut deps = CondaDependencies {
            dependencies: vec!["numpy".into()],
            channels: vec!["conda-forge".into()],
            python: None,
            env_id: None,
        };
        // Frozen outputs of the previous GIL-selector hash policy.
        assert_eq!(compute_env_hash(&deps), "b3965a5d75ba0dc2");
        deps.python = Some("3.14".into());
        assert_eq!(compute_env_hash(&deps), "1bfe90f8ffbff370");
    }

    #[test]
    fn channel_priority_changes_cache_identity() {
        let mut deps = CondaDependencies {
            dependencies: vec![],
            channels: vec!["main".into(), "main-x".into()],
            python: Some("3.12".into()),
            env_id: None,
        };
        let before = compute_env_hash(&deps);
        deps.channels.reverse();
        assert_ne!(before, compute_env_hash(&deps));
    }

    #[test]
    fn test_compute_env_hash_different_deps() {
        let deps1 = CondaDependencies {
            dependencies: vec!["pandas".to_string()],
            channels: vec![],
            python: None,
            env_id: Some("test-env-1".to_string()),
        };

        let deps2 = CondaDependencies {
            dependencies: vec!["numpy".to_string()],
            channels: vec![],
            python: None,
            env_id: Some("test-env-1".to_string()),
        };

        assert_ne!(compute_env_hash(&deps1), compute_env_hash(&deps2));
    }

    #[test]
    fn test_compute_env_hash_includes_channels() {
        let deps1 = CondaDependencies {
            dependencies: vec!["numpy".to_string()],
            channels: vec!["conda-forge".to_string()],
            python: None,
            env_id: Some("test-env-1".to_string()),
        };

        let deps2 = CondaDependencies {
            dependencies: vec!["numpy".to_string()],
            channels: vec!["defaults".to_string()],
            python: None,
            env_id: Some("test-env-1".to_string()),
        };

        assert_ne!(compute_env_hash(&deps1), compute_env_hash(&deps2));
    }

    #[test]
    fn test_compute_env_hash_different_env_id() {
        let deps1 = CondaDependencies {
            dependencies: vec!["numpy".to_string()],
            channels: vec!["conda-forge".to_string()],
            python: None,
            env_id: Some("notebook-1".to_string()),
        };

        let deps2 = CondaDependencies {
            dependencies: vec!["numpy".to_string()],
            channels: vec!["conda-forge".to_string()],
            python: None,
            env_id: Some("notebook-2".to_string()),
        };

        assert_ne!(compute_env_hash(&deps1), compute_env_hash(&deps2));
    }

    // ── unified env hash (PR 1, spec 2026-04-20) ─────────────────────────

    #[test]
    fn unified_hash_matches_legacy_with_env_id() {
        // Conda's legacy hash already always includes env_id, so the unified
        // hash produces identical output for the same inputs. Sanity-check
        // the bridge so switching callers in PR 2 doesn't invalidate any
        // on-disk env.
        let deps = CondaDependencies {
            dependencies: vec!["numpy".into(), "scipy".into()],
            channels: vec!["conda-forge".into()],
            python: None,
            env_id: Some("abc".into()),
        };
        assert_eq!(
            compute_env_hash(&deps),
            compute_unified_env_hash(&deps, "abc"),
        );
    }

    #[test]
    fn unified_hash_overrides_env_id_in_deps() {
        // If the caller already populated deps.env_id, the unified function
        // uses the explicit env_id argument. This lets us pass in-flight
        // values without reshaping the struct.
        let deps = CondaDependencies {
            dependencies: vec!["numpy".into()],
            channels: vec!["conda-forge".into()],
            python: None,
            env_id: Some("stale".into()),
        };
        let with_explicit = compute_unified_env_hash(&deps, "fresh");
        let mut expected_deps = deps.clone();
        expected_deps.env_id = Some("fresh".into());
        assert_eq!(with_explicit, compute_env_hash(&expected_deps));
    }

    #[test]
    fn unified_hash_isolates_by_env_id() {
        let deps = CondaDependencies {
            dependencies: vec!["numpy".into()],
            channels: vec!["conda-forge".into()],
            python: None,
            env_id: None,
        };
        let h1 = compute_unified_env_hash(&deps, "notebook-1");
        let h2 = compute_unified_env_hash(&deps, "notebook-2");
        assert_ne!(h1, h2);
    }

    #[test]
    fn forced_unified_rebuild_bypasses_cache_and_uses_lock_path_when_available() {
        assert!(unified_cache_is_reusable(false, true, true));
        assert!(!unified_cache_is_reusable(true, true, true));
        assert!(unified_lock_rebuild_is_applicable(true, true, true));
        assert!(!unified_lock_rebuild_is_applicable(true, false, true));
        assert!(!unified_lock_rebuild_is_applicable(true, false, false));
    }

    #[test]
    fn managed_specs_respect_python_pins_in_either_location() {
        for python in [Some("3.12".into()), None] {
            let deps = CondaDependencies {
                dependencies: if python.is_none() {
                    vec!["python=3.12".into()]
                } else {
                    vec![]
                },
                channels: vec!["main".into()],
                python,
                env_id: None,
            };
            let specs = build_spec_strings(&deps);
            let (parsed, _) = crate::python::solve_specs(&specs).unwrap();
            let python = parsed
                .iter()
                .find(|spec| {
                    spec.name
                        .as_exact()
                        .is_some_and(|name| name.as_normalized() == "python")
                })
                .unwrap();
            assert!(python
                .version
                .as_ref()
                .unwrap()
                .matches(&Version::from_str("3.12.9").unwrap()));
            assert!(!specs.contains(&"python>=3.13".to_string()));
            assert!(!specs.contains(&"python-gil".to_string()));
        }
    }

    #[test]
    fn metadata_free_threaded_pin_selects_the_conda_build() {
        let deps = CondaDependencies {
            dependencies: vec![],
            channels: vec!["main".into()],
            python: Some("3.14t".into()),
            env_id: None,
        };
        let (specs, constraints) = crate::python::solve_specs(&build_spec_strings(&deps)).unwrap();
        assert!(constraints.is_empty());
        let python = specs
            .iter()
            .find(|spec| {
                spec.name
                    .as_exact()
                    .is_some_and(|name| name.as_normalized() == "python")
            })
            .unwrap();
        assert!(python
            .version
            .as_ref()
            .unwrap()
            .matches(&Version::from_str("3.14.1").unwrap()));
        assert_eq!(python.build.as_ref().unwrap().to_string(), "*_cp314t");
        // Passing the shorthand straight to conda, as before, matched neither
        // the regular nor the free-threaded package's actual version.
        assert!(!VersionSpec::from_str("3.14t.*", ParseStrictness::Strict)
            .unwrap()
            .matches(&Version::from_str("3.14.1").unwrap()));
    }

    #[test]
    fn gil_policy_changes_cache_identity() {
        let gil_deps = CondaDependencies {
            dependencies: vec!["numpy".into()],
            channels: vec!["conda-forge".into()],
            python: Some("3.14".into()),
            env_id: None,
        };
        let free_threaded_deps = CondaDependencies {
            python: Some("3.14t".into()),
            ..gil_deps.clone()
        };

        assert_ne!(
            compute_env_hash(&gil_deps),
            compute_env_hash(&free_threaded_deps)
        );
    }

    #[test]
    fn unsatisfied_specs_reports_absent_packages_and_violated_versions() {
        let dir = tempfile::tempdir().unwrap();
        let meta = dir.path().join("conda-meta");
        std::fs::create_dir_all(&meta).unwrap();
        for record in [
            "numpy-1.26.4-py312_0.json",
            "scikit-learn-1.5.0-py312h1_1.json",
            "ca-certificates-2026.1.4-hbd8a1cb_0.json",
        ] {
            std::fs::write(meta.join(record), "{}").unwrap();
        }
        // pip installs satisfy a spec by name.
        let site = dir.path().join("lib/python3.12/site-packages");
        std::fs::create_dir_all(site.join("tml_renderers-0.4.0.dist-info")).unwrap();

        let specs = |specs: &[&str]| specs.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(
            unsatisfied_specs(
                dir.path(),
                &specs(&[
                    "numpy",
                    "numpy=1.26",
                    "numpy >=1.20,<2",
                    "conda-forge::scikit-learn",
                    "ca-certificates",
                    "tml-renderers >=9",
                    "__glibc >=2.17",
                ]),
            ),
            Vec::<String>::new()
        );
        assert_eq!(
            unsatisfied_specs(
                dir.path(),
                &specs(&["pandas", "numpy >=2", "scikit", "numpy=1.25.*"])
            ),
            specs(&["pandas", "numpy >=2", "scikit", "numpy=1.25.*"])
        );
    }

    #[test]
    fn unsatisfied_specs_reports_nothing_without_conda_records() {
        let dir = tempfile::tempdir().unwrap();
        assert!(unsatisfied_specs(dir.path(), &["pandas".to_string()]).is_empty());
    }

    #[test]
    fn detect_installed_python_version_reads_conda_meta() {
        let dir = tempfile::tempdir().unwrap();
        let meta = dir.path().join("conda-meta");
        std::fs::create_dir_all(&meta).unwrap();
        std::fs::write(meta.join("python-3.14.4-h2b28147_0.json"), "{}").unwrap();

        let version = detect_installed_python_version(dir.path());
        assert_eq!(version.as_deref(), Some("3.14.4"));
    }

    #[test]
    fn detect_installed_python_version_none_when_missing() {
        let dir = tempfile::tempdir().unwrap();
        let meta = dir.path().join("conda-meta");
        std::fs::create_dir_all(&meta).unwrap();
        // Only numpy, no python
        std::fs::write(meta.join("numpy-2.4.3-py314h2b28147_0.json"), "{}").unwrap();

        let version = detect_installed_python_version(dir.path());
        assert_eq!(version, None);
    }

    #[test]
    fn detect_installed_python_version_free_threaded() {
        // Free-threaded builds have version like 3.14t in the spec
        // but conda-meta uses the real version number (3.14.4)
        let dir = tempfile::tempdir().unwrap();
        let meta = dir.path().join("conda-meta");
        std::fs::create_dir_all(&meta).unwrap();
        std::fs::write(meta.join("python-3.14.4-h2b28147_0_cpython.json"), "{}").unwrap();

        let version = detect_installed_python_version(dir.path());
        assert_eq!(version.as_deref(), Some("3.14.4"));
    }

    #[test]
    fn python_constraint_matches_same_major_minor() {
        let dir = tempfile::tempdir().unwrap();
        let meta = dir.path().join("conda-meta");
        std::fs::create_dir_all(&meta).unwrap();
        std::fs::write(meta.join("python-3.12.7-h2b28147_0.json"), "{}").unwrap();

        // Bare "3.12" → normalized to "3.12.*" (conda pin semantics)
        assert!(installed_python_matches_constraint(dir.path(), "3.12"));
        // Exact patch version
        assert!(installed_python_matches_constraint(dir.path(), "3.12.7"));
        // Range constraint
        assert!(installed_python_matches_constraint(dir.path(), ">=3.12"));
        // Wildcard pin (as rattler emits from environment.yml parsing)
        assert!(installed_python_matches_constraint(dir.path(), "3.12.*"));
        // ==3.12 means exactly 3.12.0 in conda — 3.12.7 does NOT match
        assert!(!installed_python_matches_constraint(dir.path(), "==3.12"));
        // ==3.12.7 is an exact match
        assert!(installed_python_matches_constraint(dir.path(), "==3.12.7"));
    }

    #[test]
    fn python_constraint_rejects_different_major_minor() {
        let dir = tempfile::tempdir().unwrap();
        let meta = dir.path().join("conda-meta");
        std::fs::create_dir_all(&meta).unwrap();
        std::fs::write(meta.join("python-3.14.4-h2b28147_0.json"), "{}").unwrap();

        assert!(!installed_python_matches_constraint(dir.path(), "3.12"));
        assert!(!installed_python_matches_constraint(dir.path(), "3.13"));
    }

    #[test]
    fn python_constraint_range_ge_accepts_higher() {
        let dir = tempfile::tempdir().unwrap();
        let meta = dir.path().join("conda-meta");
        std::fs::create_dir_all(&meta).unwrap();
        std::fs::write(meta.join("python-3.12.4-h2b28147_0.json"), "{}").unwrap();

        // 3.12 >= 3.9 → true
        assert!(installed_python_matches_constraint(dir.path(), ">=3.9"));
        // 3.12 >= 3.12 → true
        assert!(installed_python_matches_constraint(dir.path(), ">=3.12"));
        // 3.12 >= 3.13 → false
        assert!(!installed_python_matches_constraint(dir.path(), ">=3.13"));
    }

    #[test]
    fn python_constraint_range_lt_rejects_higher() {
        let dir = tempfile::tempdir().unwrap();
        let meta = dir.path().join("conda-meta");
        std::fs::create_dir_all(&meta).unwrap();
        std::fs::write(meta.join("python-3.12.4-h2b28147_0.json"), "{}").unwrap();

        // 3.12 < 3.13 → true
        assert!(installed_python_matches_constraint(dir.path(), "<3.13"));
        // 3.12 < 3.12 → false
        assert!(!installed_python_matches_constraint(dir.path(), "<3.12"));
    }

    #[test]
    fn python_constraint_major_only_matches() {
        let dir = tempfile::tempdir().unwrap();
        let meta = dir.path().join("conda-meta");
        std::fs::create_dir_all(&meta).unwrap();
        std::fs::write(meta.join("python-3.12.4-h2b28147_0.json"), "{}").unwrap();

        // Major-only: "3" or "3.*" → any 3.x is fine
        assert!(installed_python_matches_constraint(dir.path(), "3"));
        assert!(installed_python_matches_constraint(dir.path(), "3.*"));
        assert!(!installed_python_matches_constraint(dir.path(), "2"));
    }

    #[test]
    fn python_constraint_comma_range_both_clauses() {
        let dir = tempfile::tempdir().unwrap();
        let meta = dir.path().join("conda-meta");
        std::fs::create_dir_all(&meta).unwrap();
        std::fs::write(meta.join("python-3.11.0-h2b28147_0.json"), "{}").unwrap();

        // ">=3.9,<3.13" → 3.11 >= 3.9 AND 3.11 < 3.13 → true
        assert!(installed_python_matches_constraint(
            dir.path(),
            ">=3.9,<3.13"
        ));
    }

    #[test]
    fn python_constraint_upper_bound_enforced() {
        let dir = tempfile::tempdir().unwrap();
        let meta = dir.path().join("conda-meta");
        std::fs::create_dir_all(&meta).unwrap();
        std::fs::write(meta.join("python-3.14.0-h2b28147_0.json"), "{}").unwrap();

        // ">=3.9,<3.13" → 3.14 >= 3.9 but 3.14 NOT < 3.13 → false
        assert!(!installed_python_matches_constraint(
            dir.path(),
            ">=3.9,<3.13"
        ));
    }

    #[test]
    fn python_constraint_major_only_lt() {
        let dir = tempfile::tempdir().unwrap();
        let meta = dir.path().join("conda-meta");
        std::fs::create_dir_all(&meta).unwrap();
        std::fs::write(meta.join("python-3.11.0-h2b28147_0.json"), "{}").unwrap();

        // ">=3.9,<4" → 3.11 >= 3.9 AND 3 < 4 → true
        assert!(installed_python_matches_constraint(dir.path(), ">=3.9,<4"));
    }

    #[test]
    fn python_constraint_fails_open_when_no_env() {
        let dir = tempfile::tempdir().unwrap();
        // No conda-meta → can't detect → returns true (fail-open)
        assert!(installed_python_matches_constraint(dir.path(), "3.12"));
    }

    #[test]
    fn python_constraint_free_threaded_selector_stripped() {
        let dir = tempfile::tempdir().unwrap();
        let meta = dir.path().join("conda-meta");
        std::fs::create_dir_all(&meta).unwrap();
        // conda-meta records "3.14.4" (no `t` suffix)
        std::fs::write(meta.join("python-3.14.4-h2b28147_0.json"), "{}").unwrap();

        // Free-threaded pins: the `t` selector is stripped before matching
        assert!(installed_python_matches_constraint(dir.path(), "3.14t"));
        assert!(installed_python_matches_constraint(dir.path(), "3.14t.*"));
        assert!(installed_python_matches_constraint(dir.path(), ">=3.14t"));
        assert!(!installed_python_matches_constraint(dir.path(), ">=3.15t"));
    }

    #[test]
    fn strip_free_threading_selector_cases() {
        assert_eq!(strip_free_threading_selector("3.14t"), Some("3.14".into()));
        assert_eq!(
            strip_free_threading_selector("3.14t.*"),
            Some("3.14.*".into())
        );
        assert_eq!(
            strip_free_threading_selector(">=3.14t"),
            Some(">=3.14".into())
        );
        assert_eq!(
            strip_free_threading_selector(">=3.14t,<4"),
            Some(">=3.14,<4".into())
        );
        assert_eq!(strip_free_threading_selector("3.14"), None);
        assert_eq!(strip_free_threading_selector(">=3.9,<4"), None);
    }

    #[test]
    fn python_constraint_or_branches() {
        let dir = tempfile::tempdir().unwrap();
        let meta = dir.path().join("conda-meta");
        std::fs::create_dir_all(&meta).unwrap();
        std::fs::write(meta.join("python-3.11.0-h2b28147_0.json"), "{}").unwrap();

        // OR constraint: "3.10|3.11" → 3.11 matches second branch
        assert!(installed_python_matches_constraint(dir.path(), "3.10|3.11"));
        // Neither branch matches
        assert!(!installed_python_matches_constraint(
            dir.path(),
            "3.12|3.13"
        ));
    }

    #[test]
    fn normalize_bare_versions_cases() {
        assert_eq!(normalize_bare_versions("3.12"), Some("3.12.*".into()));
        assert_eq!(
            normalize_bare_versions("3.10|3.11"),
            Some("3.10.*|3.11.*".into())
        );
        assert_eq!(normalize_bare_versions(">=3.9,<4"), None);
        assert_eq!(normalize_bare_versions("3.12.*"), None);
        assert_eq!(
            normalize_bare_versions("3.10|>=3.11"),
            Some("3.10.*|>=3.11".into())
        );
    }

    #[test]
    fn format_python_spec_bare_version() {
        for pin in ["3.11", "3.11.*", "3.10|3.11"] {
            let spec =
                MatchSpec::from_str(&format_python_spec(pin), ParseMatchSpecOptions::strict())
                    .unwrap();
            assert!(spec
                .version
                .unwrap()
                .matches(&Version::from_str("3.11.9").unwrap()));
        }
    }

    #[test]
    fn format_python_spec_operator_prefixed() {
        for pin in [">=3.9", ">=3.9,<4", "==3.12", "<4"] {
            let spec =
                MatchSpec::from_str(&format_python_spec(pin), ParseMatchSpecOptions::strict())
                    .unwrap();
            assert!(spec
                .version
                .unwrap()
                .matches(&Version::from_str("3.12").unwrap()));
        }
    }
}
