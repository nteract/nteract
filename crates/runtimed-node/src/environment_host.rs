//! Host-lifetime environment lease bindings. The Rust client owns the socket and lease.

use std::sync::Arc;

use napi::{bindgen_prelude::PromiseRaw, Env};
use napi_derive::napi;
use notebook_protocol::connection::{EnvironmentHostCondaMode, EnvironmentHostProjectFileOrder};
use runtimed_client::environment_host::{
    EnvironmentHostOptions, EnvironmentHostRegistration as ClientRegistration,
};

use crate::error::to_napi_err;

#[napi(object)]
pub struct OpenEnvironmentHostRegistrationOptions {
    /// Explicit daemon endpoint. Opening a registration never starts a daemon.
    pub socket_path: String,
    /// Conda execution mode: "standalone" or "host_managed".
    #[napi(ts_type = "'standalone' | 'host_managed'")]
    pub conda_mode: String,
    /// Project file detection order: "default" or "conda_first".
    #[napi(ts_type = "'default' | 'conda_first'")]
    pub project_file_order: String,
}

/// One connection-owned environment-host lease. Keep it alive while the host is active.
#[napi]
pub struct EnvironmentHostRegistration {
    inner: Arc<ClientRegistration>,
}

#[napi]
impl EnvironmentHostRegistration {
    /// Close the lease socket and await daemon EOF acknowledgment.
    /// Idempotent after success.
    #[napi(ts_return_type = "Promise<void>")]
    pub fn close<'env>(&self, env: &'env Env) -> napi::Result<PromiseRaw<'env, ()>> {
        let inner = Arc::clone(&self.inner);
        env.spawn_future(async move { inner.close().await.map_err(to_napi_err) })
    }
}

/// Return null if the daemon does not support `Handshake::EnvironmentHost`.
#[napi]
pub async fn open_environment_host_registration(
    options: OpenEnvironmentHostRegistrationOptions,
) -> napi::Result<Option<EnvironmentHostRegistration>> {
    let conda_mode = match options.conda_mode.as_str() {
        "standalone" => EnvironmentHostCondaMode::Standalone,
        "host_managed" => EnvironmentHostCondaMode::HostManaged,
        other => {
            return Err(napi::Error::new(
                napi::Status::InvalidArg,
                format!("condaMode must be \"standalone\" or \"host_managed\", got {other:?}"),
            ));
        }
    };
    let project_file_order = match options.project_file_order.as_str() {
        "default" => EnvironmentHostProjectFileOrder::Default,
        "conda_first" => EnvironmentHostProjectFileOrder::CondaFirst,
        other => {
            return Err(napi::Error::new(
                napi::Status::InvalidArg,
                format!("projectFileOrder must be \"default\" or \"conda_first\", got {other:?}"),
            ));
        }
    };

    ClientRegistration::open(
        options.socket_path,
        EnvironmentHostOptions {
            conda_mode,
            project_file_order,
        },
    )
    .await
    .map(|registration| {
        registration.map(|inner| EnvironmentHostRegistration {
            inner: Arc::new(inner),
        })
    })
    .map_err(to_napi_err)
}
