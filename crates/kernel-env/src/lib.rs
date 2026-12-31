//! Python environment management (UV + Conda) with progress reporting.
//!
//! This crate provides the core environment creation, caching, and prewarming
//! logic used by both the notebook app and the runtimed daemon. It includes:
//!
//! - A progress reporting trait for environment lifecycle events
//! - UV virtual environment creation via `uv`
//! - Conda environment creation via `rattler`
//! - Hash-based caching for instant reuse
//! - Prewarming support for fast kernel startup
//!
//! # Progress Reporting
//!
//! All environment operations accept a [`ProgressHandler`] to report phases
//! like fetching repodata, solving, downloading, and linking. Consumers
//! implement this trait to route progress to their UI (Tauri events, daemon
//! broadcast channel, logs, etc.).
//!
//! ```ignore
//! use kernel_env::progress::{LogHandler, ProgressHandler};
//!
//! // Log-only progress
//! let handler = LogHandler;
//! kernel_env::conda::prepare_environment(&deps, &handler).await?;
//! ```

// Allow `expect()` and `unwrap()` in tests
#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used))]

#[cfg(feature = "runtime")]
pub mod channel_review;
#[cfg(feature = "runtime")]
pub mod channels;
#[cfg(feature = "runtime")]
pub mod conda;
#[cfg(feature = "manifest")]
pub mod environment_yml;
pub mod gc;
#[cfg(feature = "runtime")]
pub mod launcher;
#[cfg(feature = "runtime")]
pub mod lock;
#[cfg(feature = "runtime")]
pub mod pixi;
#[cfg(feature = "runtime")]
pub mod platform;
pub mod progress;
#[cfg(feature = "runtime")]
pub use kernel_launch::CommandOutputExt;
#[cfg(feature = "runtime")]
pub mod python;
#[cfg(feature = "runtime")]
pub mod rattler_install;
#[cfg(feature = "runtime")]
pub mod repodata;
#[cfg(feature = "runtime")]
pub mod uv;
pub mod warmup;

// Re-export key types
#[cfg(feature = "runtime")]
pub use conda::{
    conda_base_packages, CondaDependencies, CondaEnvironment, EnvOwnership, CONDA_BASE_PACKAGES,
};
#[cfg(feature = "runtime")]
pub use platform::{
    conda_solve_platform, conda_solve_platform_for, detect_solve_virtual_packages,
    virtual_package_overrides_for_solve,
};
pub use progress::{EnvProgressPhase, LogHandler, ProgressHandler};
#[cfg(feature = "runtime")]
pub use rattler_install::{rattler_installer, rattler_link_options};
#[cfg(feature = "runtime")]
pub use uv::{
    omit_default_pyarrow, uv_base_packages, uv_base_packages_for_strip, UvDependencies,
    UvEnvironment, UV_BASE_PACKAGES,
};

/// Return the subset of `installed` that isn't in `base`, preserving input order.
///
/// Used by the unified env resolution design to derive the user-level dep set
/// from a freshly-claimed pool env's full install list. Pool warmers install
/// `[ipykernel, ipywidgets, …, <user_defaults…>]`; at capture time we strip
/// the known base set so the notebook's metadata carries only the user deps.
///
/// Comparison is exact-match on package name. If a name appears multiple times
/// in `installed`, every occurrence is dropped as long as it's in `base`.
#[cfg(feature = "runtime")]
pub fn strip_base(installed: &[String], base: &[&str]) -> Vec<String> {
    installed
        .iter()
        .filter(|pkg| !base.contains(&pkg.as_str()))
        .cloned()
        .collect()
}

/// Resolve the default Python interpreter: first `python3`, then `python`,
/// searched across `path_var` (the `PATH` environment value).
///
/// Shared so the workstation CLI can probe the same interpreter the
/// `workstation-agent` will pick when `--python-path` is omitted.
pub fn resolve_python_on_path(path_var: Option<&str>) -> Option<std::path::PathBuf> {
    let path_var = path_var?;
    let names: &[&str] = if cfg!(windows) {
        &["python3.exe", "python.exe", "python3", "python"]
    } else {
        &["python3", "python"]
    };
    for name in names {
        for dir in std::env::split_paths(path_var) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            let candidate = dir.join(name);
            if is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(unix)]
fn is_executable_file(path: &std::path::Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    match std::fs::metadata(path) {
        Ok(meta) => meta.is_file() && meta.permissions().mode() & 0o111 != 0,
        Err(_) => false,
    }
}

#[cfg(not(unix))]
fn is_executable_file(path: &std::path::Path) -> bool {
    path.is_file()
}

/// Diagnostic result for checking whether a prepared Python environment can
/// import `ipykernel`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IpykernelDiagnostic {
    Present {
        python_path: std::path::PathBuf,
        purelib: std::path::PathBuf,
    },
    Missing {
        python_path: std::path::PathBuf,
        purelib: std::path::PathBuf,
        import_error: Option<String>,
    },
    SitePackagesMismatch {
        python_path: std::path::PathBuf,
        purelib: std::path::PathBuf,
        import_error: Option<String>,
        candidates: Vec<std::path::PathBuf>,
    },
    InterpreterProbeFailed {
        python_path: std::path::PathBuf,
        message: String,
    },
}

impl IpykernelDiagnostic {
    pub fn is_present(&self) -> bool {
        matches!(self, Self::Present { .. })
    }
}

#[derive(Debug, serde::Deserialize)]
struct IpykernelProbe {
    purelib: String,
    import_ok: bool,
    error: Option<String>,
}

/// Check if a prepared UV venv or Conda env can import `ipykernel`.
///
/// Used by the inline/pep723 launch paths to detect missing `ipykernel` before
/// spawning the kernel. `prepare_environment_in` always adds `ipykernel` to
/// the install set, but cache hits and hand-edited venvs can route around
/// that, and the kernel then fails at spawn with a generic `ModuleNotFoundError`.
/// Gating here surfaces the typed `MissingIpykernel` reason so the UI can
/// render env-specific remediation.
///
/// Resolves site-packages by asking the interpreter itself
/// (`sysconfig.get_paths()['purelib']`) rather than scanning `lib/python*`
/// — `read_dir` order would pick an arbitrary Python-version directory on
/// envs with more than one (stale cache, interpreter upgrade), which can
/// false-negative a working env. The subprocess adds ~50ms; kernel launch
/// is already seconds.
pub fn diagnose_ipykernel(python_path: &std::path::Path) -> IpykernelDiagnostic {
    diagnose_ipykernel_from_probe(python_path, probe_ipykernel(python_path))
}

/// Async, cancellation-safe form of [`diagnose_ipykernel`] for launch paths.
///
/// The interpreter is owned as a process tree and bounded independently of
/// the caller. Dropping this future kills and reaps that tree before returning,
/// so a cancelled launch cannot leave an import probe holding its generation
/// gate or mutating the environment behind a replacement kernel. If the
/// first probe times out, retry once. Each attempt has a 10-second execution
/// budget (plus the existing process-tree cleanup fence on timeout).
#[cfg(feature = "runtime")]
pub async fn diagnose_ipykernel_async(python_path: &std::path::Path) -> IpykernelDiagnostic {
    diagnose_ipykernel_from_probe(python_path, probe_ipykernel_async(python_path).await)
}

fn diagnose_ipykernel_from_probe(
    python_path: &std::path::Path,
    probe: Result<IpykernelProbe, String>,
) -> IpykernelDiagnostic {
    let probe = match probe {
        Ok(probe) => probe,
        Err(message) => {
            return IpykernelDiagnostic::InterpreterProbeFailed {
                python_path: python_path.to_path_buf(),
                message,
            };
        }
    };

    let purelib = std::path::PathBuf::from(probe.purelib);
    if probe.import_ok {
        return IpykernelDiagnostic::Present {
            python_path: python_path.to_path_buf(),
            purelib,
        };
    }

    let candidates = sibling_site_packages_with_ipykernel(&purelib);
    if !candidates.is_empty() {
        return IpykernelDiagnostic::SitePackagesMismatch {
            python_path: python_path.to_path_buf(),
            purelib,
            import_error: probe.error,
            candidates,
        };
    }

    IpykernelDiagnostic::Missing {
        python_path: python_path.to_path_buf(),
        purelib,
        import_error: probe.error,
    }
}

/// Backward-compatible boolean wrapper for callers/tests that only need a gate.
pub fn venv_has_ipykernel(python_path: &std::path::Path) -> bool {
    diagnose_ipykernel(python_path).is_present()
}

fn probe_ipykernel(python_path: &std::path::Path) -> Result<IpykernelProbe, String> {
    let output = std::process::Command::new(python_path)
        .args(["-c", IPYKERNEL_PROBE_SCRIPT])
        .output()
        .map_err(|e| e.to_string())?;
    parse_ipykernel_probe_output(output)
}

#[cfg(feature = "runtime")]
async fn probe_ipykernel_async(python_path: &std::path::Path) -> Result<IpykernelProbe, String> {
    const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

    probe_ipykernel_async_with_timeout(python_path, PROBE_TIMEOUT).await
}

#[cfg(feature = "runtime")]
async fn probe_ipykernel_async_with_timeout(
    python_path: &std::path::Path,
    timeout: std::time::Duration,
) -> Result<IpykernelProbe, String> {
    let run_probe = || async move {
        let mut command = tokio::process::Command::new(python_path);
        command.args(["-c", IPYKERNEL_PROBE_SCRIPT]);
        command.output_owned().await
    };
    probe_ipykernel_with_retry(python_path, timeout, run_probe).await
}

/// Own the timeout/retry policy independently from subprocess startup so that
/// a timeout before the OS schedules the interpreter still counts as an attempt.
#[cfg(feature = "runtime")]
async fn probe_ipykernel_with_retry<F, Fut>(
    python_path: &std::path::Path,
    timeout: std::time::Duration,
    mut run_probe: F,
) -> Result<IpykernelProbe, String>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = std::io::Result<std::process::Output>>,
{
    // First imports in a newly linked environment can be slow (e.g. cold
    // Conda site-packages under filesystem pressure). Retry only an actual
    // timeout, once, with the same budget; an import error or invalid output
    // is already a diagnostic and must not be retried. The first timed-out
    // output_owned future is dropped and its process tree fenced before the
    // second attempt starts. Cancelling either attempt still owns the tree.
    let output = match tokio::time::timeout(timeout, run_probe()).await {
        Ok(output) => output,
        Err(_) => {
            log::warn!(
                "interpreter probe at {:?} timed out after {:?}; retrying once",
                python_path,
                timeout,
            );
            tokio::time::timeout(timeout, run_probe())
                .await
                .map_err(|_| {
                    format!("interpreter probe timed out after {timeout:?} on both attempts")
                })?
        }
    }
    .map_err(|e| e.to_string())?;
    parse_ipykernel_probe_output(output)
}

const IPYKERNEL_PROBE_SCRIPT: &str = r#"import json, sysconfig
try:
    import ipykernel  # noqa: F401
    import_ok = True
    error = None
except Exception as exc:
    import_ok = False
    error = f"{type(exc).__name__}: {exc}"
print(json.dumps({
    "purelib": sysconfig.get_paths().get("purelib", ""),
    "import_ok": import_ok,
    "error": error,
}))"#;

fn parse_ipykernel_probe_output(output: std::process::Output) -> Result<IpykernelProbe, String> {
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("interpreter exited with status {}", output.status)
        } else {
            stderr
        });
    }
    let stdout = String::from_utf8(output.stdout).map_err(|e| e.to_string())?;
    let probe: IpykernelProbe =
        serde_json::from_str(stdout.trim()).map_err(|e| format!("parse probe output: {e}"))?;
    if probe.purelib.trim().is_empty() {
        return Err("interpreter returned empty purelib".to_string());
    }
    Ok(probe)
}

fn site_packages_has_ipykernel(site_packages: &std::path::Path) -> bool {
    // Fast path: the importable package directory.
    if site_packages.join("ipykernel").is_dir() {
        return true;
    }
    // Fallback: dist-info metadata directory (covers odd install layouts
    // where the package is packaged differently, e.g. editable installs).
    let Ok(entries) = std::fs::read_dir(site_packages) else {
        return false;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.starts_with("ipykernel-") && name_str.ends_with(".dist-info") {
            return true;
        }
    }
    false
}

fn sibling_site_packages_with_ipykernel(purelib: &std::path::Path) -> Vec<std::path::PathBuf> {
    let Some(python_dir) = purelib.parent() else {
        return Vec::new();
    };
    let Some(lib_dir) = python_dir.parent() else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(lib_dir) else {
        return Vec::new();
    };
    let mut candidates = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path == python_dir || !path.is_dir() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !name.starts_with("python") {
            continue;
        }
        let site_packages = path.join("site-packages");
        if site_packages != purelib && site_packages_has_ipykernel(&site_packages) {
            candidates.push(site_packages);
        }
    }
    candidates.sort();
    candidates
}

#[cfg(all(test, feature = "runtime"))]
mod strip_base_tests {
    use super::*;

    #[test]
    fn captures_legacy_and_patched_uv_base_without_losing_user_constraints() {
        let installed = ["uv", "uv>=0.13.5", "uv==0.13.6", "pandas"].map(str::to_string);
        assert_eq!(
            strip_base(&installed, &uv_base_packages_for_strip()),
            vec!["uv==0.13.6".to_string(), "pandas".to_string()]
        );
    }

    #[test]
    fn strips_uv_base_leaves_user_defaults() {
        let base = uv_base_packages_for_strip();
        let mut installed: Vec<String> = base.iter().map(|s| (*s).to_string()).collect();
        installed.push("pandas".to_string());
        installed.push("numpy".to_string());
        let result = strip_base(&installed, &base);
        assert_eq!(result, vec!["pandas".to_string(), "numpy".to_string()]);
    }

    #[test]
    fn strip_uv_base_keeps_pyarrow_as_user_dep_when_omitted_from_default() {
        let base = uv_base_packages_for_strip();
        let installed = vec![
            "ipykernel".to_string(),
            "pyarrow>=14".to_string(),
            "pandas".to_string(),
        ];
        let result = strip_base(&installed, &base);
        if omit_default_pyarrow() {
            assert!(result.contains(&"pyarrow>=14".to_string()));
        } else {
            assert!(!result.contains(&"pyarrow>=14".to_string()));
        }
        assert!(result.contains(&"pandas".to_string()));
    }

    #[test]
    fn strips_conda_base_leaves_user_defaults() {
        let installed: Vec<String> = [
            "ipykernel",
            "ipywidgets",
            "anywidget",
            "pip",
            "nbformat",
            "pyarrow>=14",
            "scipy",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let result = strip_base(&installed, CONDA_BASE_PACKAGES);
        assert_eq!(result, vec!["scipy".to_string()]);
    }

    #[test]
    fn empty_installed_returns_empty() {
        let installed: Vec<String> = vec![];
        let base = uv_base_packages_for_strip();
        assert!(strip_base(&installed, &base).is_empty());
    }

    #[test]
    fn installed_all_base_returns_empty() {
        let base = uv_base_packages_for_strip();
        let installed: Vec<String> = base.iter().map(|s| (*s).to_string()).collect();
        assert!(strip_base(&installed, &base).is_empty());
    }

    #[test]
    fn empty_base_returns_all() {
        let installed: Vec<String> = vec!["pandas".into(), "numpy".into()];
        assert_eq!(strip_base(&installed, &[]), installed);
    }

    #[test]
    fn preserves_order() {
        let installed: Vec<String> = ["pandas", "ipykernel", "numpy", "uv", "matplotlib"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let base = uv_base_packages_for_strip();
        assert_eq!(
            strip_base(&installed, &base),
            vec![
                "pandas".to_string(),
                "numpy".to_string(),
                "matplotlib".to_string()
            ]
        );
    }
}

#[cfg(test)]
mod site_packages_has_ipykernel_tests {
    use super::*;
    use tempfile::TempDir;

    fn make_site_packages_with(files: &[(&str, &str)]) -> TempDir {
        let tmp = TempDir::new().unwrap();
        for (name, kind) in files {
            let path = tmp.path().join(name);
            match *kind {
                "dir" => std::fs::create_dir_all(&path).unwrap(),
                "file" => std::fs::write(&path, "").unwrap(),
                _ => panic!("unknown kind: {kind}"),
            }
        }
        tmp
    }

    #[test]
    fn no_ipykernel_returns_false() {
        let tmp = make_site_packages_with(&[("numpy", "dir"), ("pandas", "dir")]);
        assert!(!site_packages_has_ipykernel(tmp.path()));
    }

    #[test]
    fn ipykernel_package_dir_returns_true() {
        let tmp = make_site_packages_with(&[("ipykernel", "dir"), ("numpy", "dir")]);
        assert!(site_packages_has_ipykernel(tmp.path()));
    }

    #[test]
    fn ipykernel_dist_info_returns_true() {
        let tmp = make_site_packages_with(&[("ipykernel-6.29.5.dist-info", "dir")]);
        assert!(site_packages_has_ipykernel(tmp.path()));
    }

    #[test]
    fn empty_site_packages_returns_false() {
        let tmp = TempDir::new().unwrap();
        assert!(!site_packages_has_ipykernel(tmp.path()));
    }

    #[test]
    fn nonexistent_path_returns_false() {
        assert!(!site_packages_has_ipykernel(std::path::Path::new(
            "/definitely/does/not/exist"
        )));
    }

    #[test]
    fn similar_prefix_without_ipykernel_returns_false() {
        // Defensive: `ipykernel_something` must not trip the dist-info
        // fallback. Only `ipykernel-*.dist-info` counts.
        let tmp = make_site_packages_with(&[
            ("ipykernel_contrib", "dir"),
            ("ipykernelfoo-1.0.dist-info", "dir"),
        ]);
        assert!(!site_packages_has_ipykernel(tmp.path()));
    }

    #[test]
    fn venv_has_ipykernel_returns_false_for_nonexistent_interpreter() {
        // The outer `venv_has_ipykernel` delegates to a subprocess call
        // on the interpreter. Bad paths must surface as `false`, not panic.
        assert!(!venv_has_ipykernel(std::path::Path::new(
            "/definitely/not/a/python/interpreter"
        )));
    }

    #[cfg(all(unix, feature = "runtime"))]
    #[tokio::test]
    async fn cancelling_async_probe_prevents_late_interpreter_mutation() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = TempDir::new().unwrap();
        let interpreter = tmp.path().join("hanging-python");
        let late_mutation = tmp.path().join("late-mutation");
        std::fs::write(
            &interpreter,
            format!(
                "#!/bin/sh\nsleep 0.2\ntouch '{}'\n",
                late_mutation.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&interpreter, std::fs::Permissions::from_mode(0o755)).unwrap();

        let result = tokio::time::timeout(
            std::time::Duration::from_millis(50),
            diagnose_ipykernel_async(&interpreter),
        )
        .await;
        assert!(
            result.is_err(),
            "probe fixture should reach outer cancellation"
        );
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        assert!(
            !late_mutation.exists(),
            "cancelled interpreter survived long enough to mutate state"
        );
    }

    #[cfg(feature = "runtime")]
    #[tokio::test]
    async fn timeout_policy_invokes_exactly_two_attempts() {
        use std::time::Duration;

        // Count invocation before an attempt can be scheduled, rather
        // than relying on a subprocess marker that may never be written
        // if startup itself times out.
        let attempts = std::cell::Cell::new(0);
        let result = tokio::time::timeout(
            Duration::from_secs(10),
            probe_ipykernel_with_retry(
                std::path::Path::new("unused-test-interpreter"),
                Duration::from_millis(1),
                || {
                    attempts.set(attempts.get() + 1);
                    std::future::pending::<std::io::Result<std::process::Output>>()
                },
            ),
        )
        .await
        .expect("retry policy must stop after two deadlines");
        assert_eq!(attempts.get(), 2);
        assert_eq!(
            result.unwrap_err(),
            "interpreter probe timed out after 1ms on both attempts",
        );
    }

    #[cfg(all(unix, feature = "runtime"))]
    mod async_probe_retry_tests {
        use super::*;
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        const PURELIB: &str = "/nteract-probe-test/lib/python3.15/site-packages";
        // A loaded test host can take a noticeable amount of time to schedule
        // even a fresh shell. Keep the test deadline well below the real probe
        // budget but long enough for the fixtures to write their markers.
        const TEST_TIMEOUT: Duration = Duration::from_secs(3);

        fn interpreter(tmp: &TempDir, body: &str) -> std::path::PathBuf {
            let path = tmp.path().join("python");
            std::fs::write(
                &path,
                format!("#!/bin/sh\nprintf 'attempt\\n' >> \"$0.attempts\"\n{body}\n"),
            )
            .unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            path
        }

        fn attempts(tmp: &TempDir) -> usize {
            std::fs::read_to_string(tmp.path().join("python.attempts"))
                .map(|contents| contents.lines().count())
                .unwrap_or(0)
        }

        async fn diagnose(path: &std::path::Path, timeout: Duration) -> IpykernelDiagnostic {
            diagnose_ipykernel_from_probe(
                path,
                probe_ipykernel_async_with_timeout(path, timeout).await,
            )
        }

        #[tokio::test]
        async fn slow_first_import_is_retried_after_process_tree_is_cancelled() {
            let tmp = TempDir::new().unwrap();
            let path = interpreter(
                &tmp,
                &format!(
                    r#"if [ "$(wc -l < "$0.attempts")" -eq 1 ]; then
    echo "$$" > "$0.first-pid"
    sleep 5
    touch "$0.late-mutation"
elif kill -0 "$(cat "$0.first-pid")" 2>/dev/null; then
    echo 'first interpreter still running' >&2
    exit 1
fi
printf '%s\n' '{{"purelib":"{PURELIB}","import_ok":true,"error":null}}'"#
                ),
            );

            let diagnostic = diagnose(&path, TEST_TIMEOUT).await;
            assert_eq!(
                diagnostic,
                IpykernelDiagnostic::Present {
                    python_path: path,
                    purelib: PURELIB.into(),
                },
            );
            assert_eq!(attempts(&tmp), 2);
            tokio::time::sleep(Duration::from_millis(2200)).await;
            assert!(!tmp.path().join("python.late-mutation").exists());
        }

        #[tokio::test]
        async fn two_timeouts_are_bounded_and_report_probe_failure_not_missing() {
            let tmp = TempDir::new().unwrap();
            let path = interpreter(&tmp, "sleep 60");
            let diagnostic =
                tokio::time::timeout(Duration::from_secs(20), diagnose(&path, TEST_TIMEOUT))
                    .await
                    .expect("probe must stop after its two bounded attempts");

            assert_eq!(
                diagnostic,
                IpykernelDiagnostic::InterpreterProbeFailed {
                    python_path: path,
                    message: "interpreter probe timed out after 3s on both attempts".to_string(),
                },
            );
            // Startup itself can time out before the subprocess writes its
            // marker. The final diagnostic and outer deadline establish that
            // both deadlines expired and there was no unbounded retry.
            assert!(attempts(&tmp) <= 2);
        }

        #[tokio::test]
        async fn successful_first_import_is_not_retried() {
            let tmp = TempDir::new().unwrap();
            let path = interpreter(
                &tmp,
                &format!(
                    r#"printf '%s\n' '{{"purelib":"{PURELIB}","import_ok":true,"error":null}}'"#
                ),
            );
            assert!(diagnose(&path, Duration::from_secs(5)).await.is_present());
            assert_eq!(attempts(&tmp), 1);
        }

        #[tokio::test]
        async fn import_failure_is_not_retried_or_misclassified() {
            let tmp = TempDir::new().unwrap();
            let path = interpreter(
                &tmp,
                &format!(
                    r#"printf '%s\n' '{{"purelib":"{PURELIB}","import_ok":false,"error":"ModuleNotFoundError: ipykernel"}}'"#
                ),
            );
            let diagnostic = diagnose(&path, Duration::from_secs(5)).await;
            assert_eq!(attempts(&tmp), 1);
            assert_eq!(
                diagnostic,
                IpykernelDiagnostic::Missing {
                    python_path: path,
                    purelib: PURELIB.into(),
                    import_error: Some("ModuleNotFoundError: ipykernel".to_string()),
                },
            );
        }

        #[tokio::test]
        async fn unsuccessful_output_is_not_retried() {
            for (body, expected) in [
                (
                    "echo 'broken interpreter' >&2; exit 1",
                    "broken interpreter",
                ),
                ("echo 'not json'", "parse probe output:"),
                (
                    "echo 'interpreter probe timed out after 1s' >&2; exit 1",
                    "interpreter probe timed out after 1s",
                ),
            ] {
                let tmp = TempDir::new().unwrap();
                let path = interpreter(&tmp, body);
                let diagnostic = diagnose(&path, Duration::from_secs(5)).await;
                assert_eq!(attempts(&tmp), 1);
                assert!(matches!(
                    diagnostic,
                    IpykernelDiagnostic::InterpreterProbeFailed { message, .. }
                        if message.contains(expected)
                ));
            }
        }

        #[tokio::test]
        async fn nonexistent_interpreter_reports_probe_failure() {
            let tmp = TempDir::new().unwrap();
            let path = tmp.path().join("missing-python");
            let diagnostic = diagnose(&path, Duration::from_secs(5)).await;
            assert!(matches!(
                diagnostic,
                IpykernelDiagnostic::InterpreterProbeFailed { python_path, message }
                    if python_path == path && !message.contains("timed out")
            ));
        }

        #[tokio::test]
        async fn cancelling_the_retry_prevents_late_interpreter_mutation() {
            let tmp = TempDir::new().unwrap();
            let path = interpreter(&tmp, "sleep 5\ntouch \"$0.late-mutation\"");
            let task = tokio::spawn(async move { diagnose(&path, TEST_TIMEOUT).await });

            tokio::time::timeout(Duration::from_secs(10), async {
                while attempts(&tmp) < 2 {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("second attempt must start");
            task.abort();
            assert!(task.await.unwrap_err().is_cancelled());
            tokio::time::sleep(Duration::from_millis(5200)).await;
            assert!(!tmp.path().join("python.late-mutation").exists());
        }
    }

    #[test]
    fn sibling_site_packages_detects_abi_mismatch_candidate() {
        let tmp = TempDir::new().unwrap();
        let purelib = tmp.path().join("lib/python3.14t/site-packages");
        let sibling = tmp.path().join("lib/python3.14/site-packages");
        std::fs::create_dir_all(&purelib).unwrap();
        std::fs::create_dir_all(sibling.join("ipykernel")).unwrap();

        assert_eq!(
            sibling_site_packages_with_ipykernel(&purelib),
            vec![sibling]
        );
    }

    #[test]
    fn sibling_site_packages_ignores_current_purelib() {
        let tmp = TempDir::new().unwrap();
        let purelib = tmp.path().join("lib/python3.14/site-packages");
        std::fs::create_dir_all(purelib.join("ipykernel")).unwrap();

        assert!(sibling_site_packages_with_ipykernel(&purelib).is_empty());
    }
}

#[cfg(test)]
mod resolve_python_on_path_tests {
    use super::*;

    #[test]
    fn prefers_python3_over_python() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path();
        for name in ["python", "python3"] {
            let path = bin.join(name);
            std::fs::write(&path, "#!/bin/sh\n").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
        }
        let path_var = bin.to_string_lossy().into_owned();
        let resolved = resolve_python_on_path(Some(&path_var)).unwrap();
        assert!(resolved
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("python3")));
        assert!(resolve_python_on_path(None).is_none());
    }
}
