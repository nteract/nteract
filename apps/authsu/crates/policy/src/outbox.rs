//! Pure outbox-dispatcher pass state machine.
//!
//! Models the bounded drain loop and consecutive I/O failure circuit breaker
//! used by the generic queue producer (`quint/producer_queue.qnt`). Free of
//! domain subject types, serialization, crypto, and I/O so it can be verified
//! directly with Verus.

/// Bounds governing one drain pass over an outbox.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PassLimits {
    batch: usize,
    max_io_failures: usize,
}

impl PassLimits {
    /// Construct validated limits. Returns `None` if either bound is `0`.
    #[must_use]
    pub const fn new(batch: usize, max_io_failures: usize) -> Option<Self> {
        if batch == 0 || max_io_failures == 0 {
            return None;
        }
        Some(Self {
            batch,
            max_io_failures,
        })
    }

    /// Maximum number of pending markers examined by one drain pass.
    #[must_use]
    pub const fn batch(self) -> usize {
        self.batch
    }

    /// Consecutive I/O failures that stop a drain pass before the next marker.
    #[must_use]
    pub const fn max_io_failures(self) -> usize {
        self.max_io_failures
    }
}

/// Summary counters for one send or drain pass.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct PassStats {
    /// Markers accepted by the queue and cleared from the outbox.
    pub sent: usize,
    /// Markers accepted by the queue whose conditional clear returned `false`
    /// because a newer change replaced them or a concurrent sender cleared them.
    pub superseded: usize,
    /// Markers that failed validation, preparation, encoding, sending, or
    /// clearing, plus failed outbox reads. All remain pending.
    pub failed: usize,
}

/// Outcome of attempting to deliver one marker.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryOutcome {
    /// Queue accepted the message and conditional clear removed the marker.
    Sent,
    /// Queue accepted the message, but the exact marker was no longer present.
    Superseded,
    /// Stored marker failed validation. It is never sent, stays pending, and
    /// does not count toward the consecutive I/O failure circuit breaker.
    InvalidMarker,
    /// An infrastructure step failed (outbox read/clear, encoder preparation,
    /// encoding/signing, or queue send). The marker stays pending and the
    /// consecutive I/O failure counter increments.
    IoFailure,
}

/// Whether a drain pass may attempt the next marker in the current batch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DrainGate {
    /// Failure streak is below the configured limit.
    Continue,
    /// Failure streak reached the configured limit; stop this pass early.
    CircuitOpen,
}

/// Pure state of one send or drain pass.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct PassState {
    stats: PassStats,
    io_failures: usize,
}

impl PassState {
    /// Initial state before any marker is examined.
    #[must_use]
    pub const fn new() -> Self {
        Self {
            stats: PassStats {
                sent: 0,
                superseded: 0,
                failed: 0,
            },
            io_failures: 0,
        }
    }

    /// Accumulated pass counters.
    #[must_use]
    pub const fn stats(self) -> PassStats {
        self.stats
    }

    /// Consecutive I/O failures observed since the last queue acceptance.
    #[must_use]
    pub const fn io_failures(self) -> usize {
        self.io_failures
    }

    /// Decide whether a drain pass may proceed to another marker.
    #[must_use]
    pub const fn gate(self, limits: PassLimits) -> DrainGate {
        if self.io_failures >= limits.max_io_failures {
            DrainGate::CircuitOpen
        } else {
            DrainGate::Continue
        }
    }

    /// Advance the pass state after one marker delivery attempt.
    #[must_use]
    pub const fn apply(self, outcome: DeliveryOutcome) -> Self {
        match outcome {
            DeliveryOutcome::Sent => Self {
                stats: PassStats {
                    sent: self.stats.sent.saturating_add(1),
                    superseded: self.stats.superseded,
                    failed: self.stats.failed,
                },
                io_failures: 0,
            },
            DeliveryOutcome::Superseded => Self {
                stats: PassStats {
                    sent: self.stats.sent,
                    superseded: self.stats.superseded.saturating_add(1),
                    failed: self.stats.failed,
                },
                io_failures: 0,
            },
            DeliveryOutcome::InvalidMarker => Self {
                stats: PassStats {
                    sent: self.stats.sent,
                    superseded: self.stats.superseded,
                    failed: self.stats.failed.saturating_add(1),
                },
                io_failures: self.io_failures,
            },
            DeliveryOutcome::IoFailure => Self {
                stats: PassStats {
                    sent: self.stats.sent,
                    superseded: self.stats.superseded,
                    failed: self.stats.failed.saturating_add(1),
                },
                io_failures: self.io_failures.saturating_add(1),
            },
        }
    }

    /// Record a failure reading the outbox itself (before inspecting a marker).
    #[must_use]
    pub const fn record_read_failure(self) -> Self {
        self.apply(DeliveryOutcome::IoFailure)
    }
}

#[cfg(test)]
mod tests {
    use super::{DeliveryOutcome, DrainGate, PassLimits, PassState, PassStats};

    #[test]
    fn pass_limits_reject_zero_bounds() {
        assert_eq!(PassLimits::new(0, 1), None);
        assert_eq!(PassLimits::new(1, 0), None);
        assert_eq!(PassLimits::new(0, 0), None);

        let limits = PassLimits::new(100, 3);
        assert_eq!(limits.map(PassLimits::batch), Some(100));
        assert_eq!(limits.map(PassLimits::max_io_failures), Some(3));
    }

    #[test]
    fn transition_table_matches_spec() {
        let Some(limits) = PassLimits::new(10, 2) else {
            return;
        };

        let s0 = PassState::new();
        assert_eq!(s0.stats(), PassStats::default());
        assert_eq!(s0.io_failures(), 0);
        assert_eq!(s0.gate(limits), DrainGate::Continue);

        // Invalid markers increment `failed` without advancing `io_failures`.
        let s1 = s0.apply(DeliveryOutcome::InvalidMarker);
        assert_eq!(
            s1.stats(),
            PassStats {
                sent: 0,
                superseded: 0,
                failed: 1,
            }
        );
        assert_eq!(s1.io_failures(), 0);
        assert_eq!(s1.gate(limits), DrainGate::Continue);

        // First I/O failure stays below max_io_failures = 2.
        let s2 = s1.apply(DeliveryOutcome::IoFailure);
        assert_eq!(s2.io_failures(), 1);
        assert_eq!(s2.stats().failed, 2);
        assert_eq!(s2.gate(limits), DrainGate::Continue);

        // Superseded proves the queue accepted a message and resets io_failures.
        let s3 = s2.apply(DeliveryOutcome::Superseded);
        assert_eq!(s3.io_failures(), 0);
        assert_eq!(s3.stats().superseded, 1);
        assert_eq!(s3.gate(limits), DrainGate::Continue);

        // Two consecutive I/O failures open the circuit breaker.
        let s4 = s3.apply(DeliveryOutcome::IoFailure).record_read_failure();
        assert_eq!(s4.io_failures(), 2);
        assert_eq!(s4.stats().failed, 4);
        assert_eq!(s4.gate(limits), DrainGate::CircuitOpen);

        // Sent resets the streak and closes the gate again.
        let s5 = s4.apply(DeliveryOutcome::Sent);
        assert_eq!(s5.io_failures(), 0);
        assert_eq!(s5.stats().sent, 1);
        assert_eq!(s5.gate(limits), DrainGate::Continue);
    }

    #[test]
    fn bad_markers_never_trip_single_failure_breaker() {
        let Some(limits) = PassLimits::new(8, 1) else {
            return;
        };

        let mut state = PassState::new();
        for _ in 0..4 {
            assert_eq!(state.gate(limits), DrainGate::Continue);
            state = state.apply(DeliveryOutcome::InvalidMarker);
        }
        assert_eq!(state.io_failures(), 0);
        assert_eq!(state.gate(limits), DrainGate::Continue);
        for _ in 0..4 {
            assert_eq!(state.gate(limits), DrainGate::Continue);
            state = state.apply(DeliveryOutcome::Sent);
        }
        assert_eq!(
            state.stats(),
            PassStats {
                sent: 4,
                superseded: 0,
                failed: 4,
            }
        );
    }

    #[test]
    fn read_failure_increments_failed_and_io_failures() {
        let Some(limits) = PassLimits::new(1, 1) else {
            return;
        };
        let state = PassState::new().record_read_failure();
        assert_eq!(
            state.stats(),
            PassStats {
                sent: 0,
                superseded: 0,
                failed: 1,
            }
        );
        assert_eq!(state.io_failures(), 1);
        assert_eq!(state.gate(limits), DrainGate::CircuitOpen);
    }
}
