//! Host environment lease registry for `runtimed`.
//!
//! Tracks active `Handshake::EnvironmentHost` connections from a hosting
//! desktop application (such as Kilo Desktop). Leases live only in memory
//! for the lifetime of the socket connection; dropping or closing all
//! connections returns `runtimed` to `Standalone` / `Default`.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use notebook_protocol::connection::{EnvironmentHostCondaMode, EnvironmentHostProjectFileOrder};
use tokio::sync::{watch, Notify};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct EnvironmentHostPolicy {
    pub conda_mode: EnvironmentHostCondaMode,
    pub project_file_order: EnvironmentHostProjectFileOrder,
}

#[derive(Default)]
struct State {
    next_id: u64,
    leases: HashMap<u64, EnvironmentHostPolicy>,
    effective: EnvironmentHostPolicy,
    lease_seen: bool,
}

impl State {
    fn recompute(&mut self) -> bool {
        let mut effective = EnvironmentHostPolicy::default();
        for policy in self.leases.values() {
            if policy.conda_mode == EnvironmentHostCondaMode::HostManaged {
                effective.conda_mode = EnvironmentHostCondaMode::HostManaged;
            }
            if policy.project_file_order == EnvironmentHostProjectFileOrder::CondaFirst {
                effective.project_file_order = EnvironmentHostProjectFileOrder::CondaFirst;
            }
        }
        let changed = self.effective != effective;
        self.effective = effective;
        changed
    }
}

pub struct HostEnvironmentRegistry {
    state: Mutex<State>,
    changed_tx: watch::Sender<EnvironmentHostPolicy>,
    lease_connected_notify: Notify,
}

impl Default for HostEnvironmentRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl HostEnvironmentRegistry {
    pub fn new() -> Self {
        let default_policy = EnvironmentHostPolicy::default();
        let (changed_tx, _) = watch::channel(default_policy);
        Self {
            state: Mutex::new(State::default()),
            changed_tx,
            lease_connected_notify: Notify::new(),
        }
    }

    pub fn register(
        self: &Arc<Self>,
        conda_mode: EnvironmentHostCondaMode,
        project_file_order: EnvironmentHostProjectFileOrder,
    ) -> EnvironmentHostLeaseGuard {
        let policy = EnvironmentHostPolicy {
            conda_mode,
            project_file_order,
        };
        let id = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.next_id += 1;
            let id = state.next_id;
            state.leases.insert(id, policy);
            state.lease_seen = true;
            self.recompute_and_publish(&mut state);
            id
        };
        self.lease_connected_notify.notify_waiters();
        EnvironmentHostLeaseGuard {
            registry: Arc::clone(self),
            id,
        }
    }

    pub fn effective_policy(&self) -> EnvironmentHostPolicy {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .effective
    }

    pub fn is_conda_host_managed(&self) -> bool {
        self.effective_policy().conda_mode == EnvironmentHostCondaMode::HostManaged
    }

    pub fn project_file_order(&self) -> EnvironmentHostProjectFileOrder {
        self.effective_policy().project_file_order
    }

    pub fn has_active_lease(&self) -> bool {
        !self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .leases
            .is_empty()
    }

    pub fn has_seen_lease(&self) -> bool {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .lease_seen
    }

    pub fn subscribe(&self) -> watch::Receiver<EnvironmentHostPolicy> {
        self.changed_tx.subscribe()
    }

    /// Wait until at least one `EnvironmentHost` lease has connected, or returns
    /// immediately if a lease has already connected.
    pub async fn wait_for_first_lease(&self) {
        loop {
            let notified = self.lease_connected_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.has_seen_lease() {
                return;
            }
            notified.await;
        }
    }

    fn unregister(&self, id: u64) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.leases.remove(&id);
        self.recompute_and_publish(&mut state);
    }

    /// Publishes while the caller holds the state lock, so subscribers see
    /// policies in the order they took effect. A late publish could otherwise
    /// leave the channel on an old value and hide the next real change.
    fn recompute_and_publish(&self, state: &mut State) {
        if state.recompute() {
            self.changed_tx.send_replace(state.effective);
        }
    }
}

pub struct EnvironmentHostLeaseGuard {
    registry: Arc<HostEnvironmentRegistry>,
    id: u64,
}

impl Drop for EnvironmentHostLeaseGuard {
    fn drop(&mut self) {
        self.registry.unregister(self.id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn standalone_default_when_no_lease_active() {
        let registry = Arc::new(HostEnvironmentRegistry::new());
        assert!(!registry.is_conda_host_managed());
        assert_eq!(
            registry.project_file_order(),
            EnvironmentHostProjectFileOrder::Default
        );
        assert!(!registry.has_active_lease());
    }

    #[test]
    fn subscribers_end_on_the_effective_policy_after_racing_leases() {
        let registry = Arc::new(HostEnvironmentRegistry::new());
        let changes = registry.subscribe();
        for _ in 0..200 {
            std::thread::scope(|scope| {
                for mode in [
                    EnvironmentHostCondaMode::HostManaged,
                    EnvironmentHostCondaMode::Standalone,
                ] {
                    let registry = &registry;
                    scope.spawn(move || {
                        drop(registry.register(mode, EnvironmentHostProjectFileOrder::Default));
                    });
                }
            });
            assert_eq!(*changes.borrow(), registry.effective_policy());
        }
    }

    #[test]
    fn lease_drop_restores_standalone_defaults() {
        let registry = Arc::new(HostEnvironmentRegistry::new());
        let guard = registry.register(
            EnvironmentHostCondaMode::HostManaged,
            EnvironmentHostProjectFileOrder::CondaFirst,
        );
        assert!(registry.is_conda_host_managed());
        assert_eq!(
            registry.project_file_order(),
            EnvironmentHostProjectFileOrder::CondaFirst
        );
        assert!(registry.has_active_lease());

        drop(guard);
        assert!(!registry.is_conda_host_managed());
        assert_eq!(
            registry.project_file_order(),
            EnvironmentHostProjectFileOrder::Default
        );
        assert!(!registry.has_active_lease());
    }
}
