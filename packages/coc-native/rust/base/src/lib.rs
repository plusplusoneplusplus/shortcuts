//! Shared foundation for CoC's Rust crates, mirroring what
//! `@plusplusoneplusplus/coc-core` gives the TypeScript packages:
//!
//! - [`js_text`]: JavaScript's white space, trimming and text length.
//! - [`lines`]: plain log lines, and who keeps them.
//! - [`logging`]: a `tracing` layer that writes pino-compatible JSON lines.
//! - [`errors`]: the `ErrorCode` / `WorkflowErrorCode` sets and [`CocError`].
//! - [`cancellation`]: [`CancellationToken`] plus the `throwIfCancelled` helpers.
//! - [`paths`]: home expansion, CoC data-dir resolution and the browser-safe
//!   path-string helpers from `coc-core/platform/path-utils`.
//!
//! - [`workspace`]: Windows/WSL execution contexts and `isWithinDirectory`.
//! - [`exec`]: async `exec` / `exec_file` with `exec-utils.ts` defaults.
//! - [`store_owner`]: which process (Node or `coc-server`) opens each store.
//! - [`service_owner`]: which process answers each Connect service's RPCs.
//! - [`turn_owner`]: which process runs each agent provider's chat turns.
//! - [`claude_proxy`]: the `claude.baseUrl` and `codex.baseUrl` address rules.
//! - [`programs`]: writing a program that is started at once (no ETXTBSY).
//!
//! Nothing here touches N-API; binding crates depend on this one, not the
//! other way round.

pub mod cancellation;
pub mod claude_proxy;
pub mod errors;
pub mod exec;
pub mod js_text;
pub mod lines;
pub mod logging;
pub mod paths;
pub mod programs;
pub mod service_owner;
pub mod store_owner;
pub mod turn_owner;
pub mod workspace;

pub use cancellation::{throw_if_cancelled, CancellationToken};
pub use errors::{CocError, ErrorCode, WorkflowErrorCode};
