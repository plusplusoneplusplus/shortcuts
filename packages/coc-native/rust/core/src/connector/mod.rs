//! The pure text logic of the Teams and WhatsApp bot glue in `coc-connector`.
//!
//! - [`commands`]: the shared command grammar (`list repos`, `/ask …`,
//!   `[chatid] …`) and the help text built from the same spec table.
//! - [`whatsapp`]: WhatsApp's outbound turn and question layouts, the
//!   4096-unit chunker and the container bridge's `[global]` prefix.
//!
//! Everything here is synchronous and allocation-light; the transports, timers
//! and callback orchestration around it stay in TypeScript. Answers are pinned
//! to the TypeScript this replaced by `tests/connector.rs`, so lengths, indices
//! and whitespace follow JavaScript string rules (UTF-16 code units,
//! `String.prototype.trim`'s whitespace set), not Rust's.

pub mod commands;
pub(crate) mod js;
pub mod media;
pub mod whatsapp;
