//! Skiff: reusable browser contracts and a standalone native browser helper.
//!
//! Build or install the helper from this directory with `cargo build --release`
//! or `cargo install --path .`. This directory can be copied outside its parent
//! workspace; the manifest has no workspace metadata or sibling dependencies.
//!
//! Rust hosts can depend on `skiff = { path = "/path/to/skiff",
//! default-features = false }` to use the shared contracts without native UI
//! dependencies. The default `native-host` feature also builds the `skiff` binary.
//!
//! Launch `skiff <absolute-profile-directory>` with piped stdin/stdout. The
//! profile must have one owner; its lock is released when the process exits.
//! macOS requires version 14 or later; Windows requires x64 and the WebView2
//! Runtime. Linux currently emits an unavailable response.
//!
//! The helper exchanges newline-delimited JSON. It first emits an availability
//! event; commands carry a numeric `id` and an `op`, and replies echo the `id`.
//! Unsolicited events identify their view with `viewId`. Send
//! `{"id":1,"op":"quit"}` to shut down. Normal frames are capped at 1 MiB;
//! only correlated annotation capture replies may use the 28 MB limit.
//! Diagnostics go to stderr. Cookie DTOs, framing limits and browser lifecycle
//! helpers are exposed in the modules below. Platform commands and windowing
//! remain in the binary's `macos` and `windows` modules.
//!
//! Profiles use `.skiff-profile-lock` for exclusive ownership. Application
//! authorization and destination selection belong to the caller; the helper
//! enforces its native navigation and path checks.
pub mod cookies;
pub mod downloads;
pub mod history;
pub mod transport;
