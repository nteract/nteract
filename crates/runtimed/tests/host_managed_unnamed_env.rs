//! A host builds the environment for an `environment.yml` that declares
//! neither `name:` nor `prefix:`, and the daemon finds it on the next launch.
//!
//! This is its own test binary because it sets `CONDA_ENVS_DIRS` for the whole
//! process.

// Tests can use unwrap/expect freely - panics are acceptable in test code.
#![allow(clippy::unwrap_used, clippy::expect_used)]
#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use notebook_protocol::connection::{
    EnvironmentHostCondaMode, EnvironmentHostProjectFileOrder, LaunchSpec,
};
use notebook_protocol::protocol::NotebookRequest;
use notebook_sync::connect;
use runtime_doc::{KernelErrorReason, RuntimeLifecycle};
use runtimed::client::PoolClient;
use runtimed::daemon::{Daemon, DaemonConfig};
use runtimed_client::environment_host::{EnvironmentHostOptions, EnvironmentHostRegistration};
use tempfile::TempDir;

const TIMEOUT: Duration = Duration::from_secs(20);

fn test_config(temp_dir: &Path) -> DaemonConfig {
    DaemonConfig {
        socket_path: temp_dir.join("test-runtimed.sock"),
        cache_dir: temp_dir.join("envs"),
        blob_store_dir: temp_dir.join("blobs"),
        execution_store_dir: temp_dir.join("executions"),
        notebook_docs_dir: temp_dir.join("notebook-docs"),
        trusted_packages_db_path: temp_dir.join("trusted-packages.sqlite"),
        notebook_registry_db_path: temp_dir.join("notebook-registry.sqlite"),
        uv_pool_size: 0,
        conda_pool_size: 0,
        max_age_secs: 3600,
        lock_dir: Some(temp_dir.to_path_buf()),
        use_preferred_blob_port: false,
        settings_json_path: Some(temp_dir.join("settings.json")),
        runtime_agent_exe: option_env!("CARGO_BIN_EXE_runtimed").map(PathBuf::from),
        ..Default::default()
    }
}

/// Launch, then wait for the kernel to fail with `reason`.
async fn launch_until_error(
    handle: &notebook_sync::DocHandle,
    reason: KernelErrorReason,
) -> runtime_doc::KernelErrorPayload {
    handle
        .send_request(NotebookRequest::LaunchKernel {
            kernel_type: "python".to_string(),
            env_source: LaunchSpec::Auto,
            notebook_path: None,
        })
        .await
        .unwrap();
    let deadline = tokio::time::Instant::now() + TIMEOUT;
    loop {
        let kernel = handle.get_runtime_state().unwrap().kernel;
        if kernel.lifecycle == RuntimeLifecycle::Error
            && kernel.error_reason.as_deref() == Some(reason.as_str())
        {
            return kernel.error_payload.expect("handover carries a payload");
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "expected {reason:?}, last kernel state: {kernel:?}"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[test]
fn relaunch_finds_the_env_built_under_the_requested_name() {
    let temp_dir = TempDir::new().unwrap();
    let envs_dir = temp_dir.path().join("conda-envs");
    std::fs::create_dir_all(&envs_dir).unwrap();
    // Set before the runtime starts any thread that could read it.
    std::env::set_var("CONDA_ENVS_DIRS", &envs_dir);

    tokio::runtime::Runtime::new().unwrap().block_on(async {
        let config = test_config(temp_dir.path());
        let socket_path = config.socket_path.clone();
        let daemon = Daemon::new_for_test(config).unwrap();
        let daemon_handle = tokio::spawn(async move {
            daemon.run().await.ok();
        });
        let client = PoolClient::new(socket_path.clone());
        tokio::time::timeout(TIMEOUT, async {
            while client.ping().await.is_err() {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("daemon starts");

        let lease = EnvironmentHostRegistration::open(
            &socket_path,
            EnvironmentHostOptions {
                conda_mode: EnvironmentHostCondaMode::HostManaged,
                project_file_order: EnvironmentHostProjectFileOrder::CondaFirst,
            },
        )
        .await
        .unwrap()
        .expect("daemon accepts the lease");

        let project = temp_dir.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(
            project.join("environment.yml"),
            "channels:\n  - conda-forge\ndependencies:\n  - numpy\n",
        )
        .unwrap();
        let notebook = project.join("demo.ipynb");
        std::fs::write(
            &notebook,
            r#"{"nbformat":4,"nbformat_minor":5,"metadata":{"kernelspec":{"display_name":"Python 3","language":"python","name":"python3"}},"cells":[]}"#,
        )
        .unwrap();

        let handle = connect::connect_open(socket_path.clone(), notebook, "tester")
            .await
            .unwrap()
            .handle;
        handle.await_session_ready_timeout(TIMEOUT).await.unwrap();
        handle
            .send_request(NotebookRequest::ApproveProjectTrust {
                directory: project.display().to_string(),
            })
            .await
            .unwrap();

        let missing = launch_until_error(&handle, KernelErrorReason::CondaEnvYmlMissing).await;
        let env_name = missing.env_name.expect("the host is told what to build");
        assert_eq!(missing.prefix, None);

        // The host builds it, here without ipykernel so the launch stops at the
        // first check that needs the prefix.
        let prefix = envs_dir.join(&env_name);
        let python = prefix.join("bin").join("python");
        std::fs::create_dir_all(prefix.join("bin")).unwrap();
        std::fs::write(
            &python,
            "#!/bin/sh\necho '{\"purelib\":\"/tmp/site-packages\",\"import_ok\":false,\"error\":\"ModuleNotFoundError: No module named ipykernel\"}'\n",
        )
        .unwrap();
        std::fs::set_permissions(&python, std::fs::Permissions::from_mode(0o755)).unwrap();

        let found = launch_until_error(&handle, KernelErrorReason::MissingIpykernel).await;
        assert_eq!(found.env_name.as_deref(), Some(env_name.as_str()));
        assert_eq!(found.prefix.map(PathBuf::from), Some(prefix));

        drop(handle);
        lease.close().await.unwrap();
        client.shutdown().await.ok();
        let _ = tokio::time::timeout(Duration::from_secs(2), daemon_handle).await;
    });
}
