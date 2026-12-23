//! CoC's messaging bots, linked into the SDK addon beside the SDKs' own
//! bindings. Each bot owns its lifecycle rules here; the TypeScript in
//! `coc-native` only turns `AbortSignal`s and deadlines into request ids.

#![deny(clippy::all)]
#![cfg_attr(test, allow(dead_code))]

#[cfg(feature = "napi")]
mod action_policy;
#[cfg(feature = "napi")]
mod azure_cli;
#[cfg(feature = "napi")]
mod credentials;
pub mod graph_images;
#[cfg(feature = "napi")]
mod graph_policy;
pub mod graph_request;
#[cfg(feature = "napi")]
mod ic3_client;
#[cfg(feature = "napi")]
mod ic3_policy;
#[cfg(feature = "napi")]
mod mcp_policy;
#[cfg(feature = "napi")]
mod notification_scheduler;
#[cfg(feature = "napi")]
mod request;
#[cfg(feature = "napi")]
mod trouter_rules;
#[cfg(feature = "napi")]
mod whatsapp_bot;

/// Referenced by the host addon so the linker keeps this crate's N-API
/// registrations.
pub fn link() {}
