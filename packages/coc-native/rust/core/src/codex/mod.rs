//! The `codex app-server` client wire layer: newline-delimited JSON-RPC 2.0
//! over `codex app-server --listen stdio://`.
//!
//! Ported from coc's agent `codex-app-server-client.ts` (its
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
//! - [`compaction_watch`]: the auto-compactions of one turn, from that rollout.
//! - [`file_diffs`]: unified diffs for the files a turn changes.
//! - [`turn`]: one turn's notifications as exec-style events, sans IO.
//! - [`exec_turn`]: those events as the service reads them: reply text, tool
//!   events and `ToolCall` records, checklists and token usage, sans IO.
//! - [`options`]: thread settings, extra folders, turn input and the config of a
//!   text-only request.
//! - [`service`]: model id normalization, the model catalog and rate-limit
//!   quota snapshots.

pub mod client;
pub mod compaction_watch;
pub mod connection;
pub mod exec_turn;
pub mod file_diffs;
pub mod items;
pub mod options;
pub mod rollout;
pub mod rpc;
pub mod service;
pub mod turn;
pub mod wire;

pub use connection::{
    CodexAppServer, CodexAppServerConnection, CodexAppServerEvent, CodexAppServerSpawnOptions,
};
pub use wire::CodexRpcError;
