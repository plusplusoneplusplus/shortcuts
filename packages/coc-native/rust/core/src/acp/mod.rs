//! The Agent Client Protocol (ACP v1) client wire layer: newline-delimited
//! JSON-RPC 2.0 over an agent child process's stdio.
//!
//! The connection was ported from coc's agent `acp/acp-connection.ts`
//! and stays pinned to it by `tests/fixtures/acp/golden.json`. The turn
//! logic was ported from `AcpSDKService`, which now drives [`AcpTurn`]
//! through `coc-native`'s `AcpTurn` wrapper.
//!
//! - [`wire`]: line framing, inbound classification and outbound encoding,
//!   sans IO.
//! - [`connection`]: ACP's [`crate::jsonrpc_stdio::Protocol`]: the shared
//!   connection (spawn in its own process group on Unix, no window on
//!   Windows, request ids and their responses, agent→client requests answered
//!   by the caller, close-on-exit with the stderr tail, dispose with a
//!   whole-tree kill) with ACP's framing, classification and close reasons.
//!
//! - [`turn`]: what a `session/update` means to a CoC turn, sans IO.
//! - [`session`]: the JSON a turn sends (handshake, MCP servers, prompt
//!   blocks, permission requests and answers), sans IO.
//! - [`client`]: one cold turn on a fresh agent process ([`AcpTurn`]) and
//!   the availability probe.
//!
//! - [`freehand`]: what Freehand tells outside ACP: its model list, and the
//!   usage and compactions in its session journal.
//!
//! The idle and wall-clock timers and CoC's tool bridge stay in TypeScript.

pub mod client;
pub mod connection;
pub mod freehand;
pub mod session;
pub mod turn;
pub mod wire;

pub use client::{probe, AcpTurn, TurnError, TurnOutput, TurnSink, TurnSpec};

pub use connection::{Acp, AcpConnection, AcpError, AcpEvent, AcpSpawnOptions};
pub use wire::RpcError;
