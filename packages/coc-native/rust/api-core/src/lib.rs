//! `coc-api-core`: the decision logic behind CoC's Connect API, proved with
//! [Verus](https://github.com/verus-lang/verus).
//!
//! Every function here is pure: no IO, no async, no clock reads. Each one
//! states what it guarantees in `ensures` clauses, and Verus proves the code
//! meets them for every input. The N-API addon (`rust/napi/src/api_core.rs`)
//! exposes the functions to the Node server, so the code that runs is the code
//! that was proved.
//!
//! Verify with `verus src/lib.rs --crate-type=lib` (CI: `.github/workflows/verus.yml`).
//! A plain `cargo build` erases the specs and proofs.

#![allow(unused_imports)]
// Proved functions take `&Vec` because Verus specs read `Vec` views directly.
#![allow(clippy::ptr_arg)]

pub mod change_feed;
pub mod chat_delivery;
pub mod chat_status;
pub mod field_mask;
pub mod paging;
pub mod path_contain;
pub mod peer_delivery;
pub mod project_order;
pub mod queue_history;
pub mod queue_insert;
pub mod queue_pick;
pub mod queue_timers;
pub mod sandbox_capacity;
pub mod thread_move;
pub mod thread_reports;
pub mod thread_runs;
pub mod thread_start;
