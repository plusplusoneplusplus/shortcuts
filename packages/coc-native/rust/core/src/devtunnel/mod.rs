//! Microsoft Dev Tunnels management for the desktop app's "expose CoC over a
//! Dev Tunnel" feature, by driving the `devtunnel` CLI.
//!
//! The `coc-native/devtunnel` Node bridge executes this module's effects.
//! Parsing and host lifecycle decisions are pinned to
//! the TypeScript it replaced by `tests/fixtures/devtunnel/golden.json`:
//!
//! - [`cli`]: locating the binary, classifying CLI failures, parsing
//!   `devtunnel port list` (JSON or table), and the create / reuse / rebind
//!   reconciliation as a sans-IO step machine ([`cli::reconcile_step`]), so the
//!   caller chooses who runs each command.
//! - [`run`]: running one management command with a timeout and output caps,
//!   never failing: a missing binary, a timeout or a non-zero exit come back
//!   as data.
//! - [`host`]: the long-lived `devtunnel host <id>` child: merged output,
//!   one exit event, and a whole-tree kill.
//! - [`url`]: public-URL extraction and the canonical
//!   `https://<code>-<port>.<cluster>.devtunnels.ms` form.
//! - [`config`]: the `desktop-devtunnel.json` preference, parsed and written
//!   byte-for-byte as before.
//! - [`timing`]: reconnect backoff and the `COC_DEVTUNNEL_*` duration knobs.
//! - [`recovery`]: reconnect episode, backoff and liveness state.
//! - [`manager`]: generation-scoped host lifecycle, deadlines and I/O effects.
//!
//! Regular expressions use `regress`, which implements JavaScript `RegExp`
//! semantics (`\s`, `\b`, `/i` case folding), so each pattern is the
//! TypeScript one verbatim.

pub mod cli;
pub mod config;
pub mod host;
pub(crate) mod js;
pub mod manager;
pub mod recovery;
pub mod run;
pub mod timing;
pub mod url;

pub use js::bounded_detail;
