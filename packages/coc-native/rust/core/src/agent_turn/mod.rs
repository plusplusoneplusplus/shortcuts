//! The shared agent turn engine: the decisions every provider (Copilot,
//! Claude, Codex, ACP agents) makes the same way during one turn.
//!
//! Each part is a plain state machine with no clock or I/O of its own: the
//! caller passes the time in milliseconds and runs the effects. The Node
//! providers drive them through the napi binding with one `setTimeout`; a Rust
//! provider drives them with a tokio sleep.
//!
//! - [`timers`]: wall-clock cap, idle window (with suppression while the agent
//!   is provably blocked) and the turn-end grace period.
//! - [`autopilot`]: stop Autopilot "continue" nudges once a nudged turn made
//!   no progress.
//! - [`stream_errors`]: classify broken-pipe and disposed-connection errors.
//! - [`text_blocks`]: start each later text block of a turn as a new paragraph.

pub mod autopilot;
pub mod stream_errors;
pub mod text_blocks;
pub mod timers;

pub use autopilot::{AutopilotEvent, AutopilotProgress, AutopilotStop};
pub use timers::{TimerKind, TurnTimers, TurnTimersConfig};
