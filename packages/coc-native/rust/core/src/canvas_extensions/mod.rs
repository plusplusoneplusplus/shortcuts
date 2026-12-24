//! Storage and planning for coc's canvas extensions
//! (`packages/coc/src/server/canvas-extensions`): where an owner's session
//! state and generated packages live (`paths`, `session_workspace`), the
//! extension folder scan (`discovery`), saved instance record checks
//! and lookup (`instances`), generated package staging and publication records
//! (`generated`), publishing, replacing and deleting packages with their
//! records (`publication`), the `session.mcp.list` answer (`mcp`), and the
//! host of one running extension (`host`). The extension itself is
//! JavaScript in a Node child process. The registry of running hosts, the owner
//! queue and running the extension during a publication are the server's: coc's,
//! or coc-server's `canvas_extensions`.
//!
//! Failures are `canvas::fsx::Failure`s: the JavaScript error class, Node
//! `code` and message the TypeScript threw.
//!
//! `rust/core/tests/fixtures/canvas_extensions/golden.json` pins the
//! TypeScript this replaced.

pub mod discovery;
pub mod generated;
pub mod host;
pub mod instances;
pub mod mcp;
pub mod paths;
pub mod publication;
pub mod session_workspace;

pub use crate::canvas::fsx::Failure;

/// A conversation that owns extension state.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Owner {
    pub workspace_id: String,
    pub process_id: String,
}

/// Lowercase hex of the UTF-8 bytes, like `Buffer.from(s).toString('hex')`.
pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
