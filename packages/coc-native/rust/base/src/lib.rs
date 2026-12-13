//! Shared foundation for CoC's Rust crates, mirroring what
//! `@plusplusoneplusplus/coc-core` gives the TypeScript packages:
//!
//! - [`logging`]: a `tracing` layer that writes pino-compatible JSON lines.
//! - [`errors`]: the `ErrorCode` / `WorkflowErrorCode` sets and [`CocError`].
//! - [`cancellation`]: [`CancellationToken`] plus the `throwIfCancelled` helpers.
//! - [`paths`]: home expansion, CoC data-dir resolution and the browser-safe
//!   path-string helpers from `coc-core/platform/path-utils`.
//!
//! Nothing here touches N-API; binding crates depend on this one, not the
//! other way round.

pub mod cancellation;
pub mod errors;
pub mod logging;
pub mod paths;

pub use cancellation::{throw_if_cancelled, CancellationToken};
pub use errors::{CocError, ErrorCode, WorkflowErrorCode};
