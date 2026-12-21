//! The `codex app-server` client wire layer: newline-delimited JSON-RPC 2.0
//! over `codex app-server --listen stdio://`.
//!
//! Ported from `coc-agent-sdk`'s `codex-app-server-client.ts` (its
//! `CodexAppServerConnection` and `CodexAppServerClient`); `coc-native`'s
//! `CodexAppServerClient` wraps [`client`]. The connection is pinned to that
//! TypeScript by `tests/fixtures/codex/golden.json`.
//!
//! - [`wire`]: message classification with `readline` + `JSON.parse`
//!   semantics, sans IO.
//! - [`client`]: the app-server client: one process shared by turns, thread
//!   load/resume, turn start, steering, interrupts, idle close.
//! - [`connection`]: Codex's [`crate::jsonrpc_stdio::Protocol`] on the shared
//!   connection: server→client requests refused at once, close reasons
//!   (`Codex app-server exited (exit code 3): <stderr>`).
//! - [`items`]: thread items as CoC tool calls and todo checklists, sans IO.
//! - [`rollout`]: the thread's session rollout JSONL: context meter, model and
//!   auto-compactions.
//! - [`turn`]: one turn's notifications as exec-style events, sans IO.
//!
//! The Codex service's per-turn tool bookkeeping stays in TypeScript.

pub mod client;
pub mod connection;
pub mod items;
pub mod rollout;
pub mod rpc;
pub mod turn;
pub mod wire;

pub use connection::{
    CodexAppServer, CodexAppServerConnection, CodexAppServerEvent, CodexAppServerSpawnOptions,
};
pub use wire::CodexRpcError;
