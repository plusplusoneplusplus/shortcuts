//! GitHub Copilot CLI sessions (`copilot --headless --stdio`).
//!
//! - [`connection`]: the CLI child process and its framed JSON-RPC.
//! - [`turn`]: what one run's `session.event` stream means to CoC, sans IO.
//! - [`request`]: how one request sets up and runs its session, sans IO.
//! - [`session_config`]: a turn's plain fields as its session config, sans IO.
//! - [`tool_records`]: a request's tool calls and the events they report, sans IO.
//! - [`quota`]: quota fractions and compaction context numbers.
//! - [`stored_token`]: the token the CLI stored for its selected account.
//! - [`trusted_folders`]: the CLI config's `trusted_folders` list.

pub mod connection;
pub mod quota;
pub mod request;
pub mod session_config;
pub mod stored_token;
pub mod tool_records;
pub mod trusted_folders;
pub mod turn;

pub use connection::{
    CopilotCallError, CopilotConnection, CopilotEvent, CopilotSpawnOptions, HEADLESS_ARGS,
};

pub use turn::{CopilotTurn, CopilotTurnAction, CopilotTurnResult, TurnState};
