//! GitHub Copilot CLI sessions (`copilot --headless --stdio`).
//!
//! - [`turn`]: what one run's `session.event` stream means to CoC, sans IO.

pub mod turn;

pub use turn::{CopilotTurn, CopilotTurnAction, CopilotTurnResult, TurnState};
