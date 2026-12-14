//! The Agent Client Protocol (ACP v1) client wire layer: newline-delimited
//! JSON-RPC 2.0 over an agent child process's stdio.
//!
//! Ported from `coc-agent-sdk`'s `acp/acp-connection.ts`, whose callers
//! (`AcpSDKService`, the Freehand provider) now drive this through
//! `coc-native`'s `AcpConnection` wrapper. Pinned to that TypeScript by
//! `tests/fixtures/acp/golden.json`.
//!
//! - [`wire`]: line framing, inbound classification and outbound encoding,
//!   sans IO.
//! - [`connection`]: the agent process: spawn (own process group on Unix, no
//!   window on Windows), request ids and their responses, agent→client
//!   requests answered by the caller, close-on-exit with the stderr tail, and
//!   dispose with a whole-tree kill.
//!
//! What a turn means (initialize, session/new, prompts, permissions, usage)
//! stays in TypeScript: it is provider policy around caller callbacks.

pub mod connection;
pub mod wire;

pub use connection::{AcpConnection, AcpError, AcpEvent, AcpSpawnOptions};
pub use wire::RpcError;
