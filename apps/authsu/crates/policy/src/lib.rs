//! Zero-dependency policy decisions and state-machine transitions for `authsu`.
//!
//! This crate intentionally has **zero** external dependencies and no `serde`,
//! crypto, or I/O traits so it can be verified directly with Verus
//! (`specs/verus/`) and audited with `cargo tree -p authsu-policy`.

pub mod firstrun;
pub mod outbox;
pub mod registration;
