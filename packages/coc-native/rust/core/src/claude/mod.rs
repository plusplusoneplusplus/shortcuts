//! Claude Code CLI over its stream-json stdio protocol.
//!
//! The CLI speaks newline-delimited JSON: user messages and
//! `control_request` / `control_response` pairs in both directions.
//! [`connection`] maps that onto the shared JSON-RPC-over-stdio layer.

pub mod connection;
pub mod fork_store;
pub mod options;
pub mod quota;
pub mod run;
pub mod turn;

pub use connection::{
    ClaudeCallError, ClaudeConnection, ClaudeEvent, ClaudeSpawnOptions, STREAM_JSON_ARGS,
};
pub use fork_store::{ForkStore, PendingFork, ResumeOptions, RewindPlan};
pub use quota::{account_info_quota, oauth_usage_quota, rate_limit_quota, QuotaSnapshot};
pub use run::{Ceiling, ClaudeRun, RunStep};
pub use turn::{context_snapshot, ClaudeTurn, ClaudeTurnAction, ClaudeUsage};
