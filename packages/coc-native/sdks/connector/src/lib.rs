//! CoC's messaging bots, linked into the SDK addon beside the SDKs' own
//! bindings. Each bot owns its lifecycle rules here; the TypeScript in
//! `coc-native` only turns `AbortSignal`s and deadlines into request ids.

#![deny(clippy::all)]
#![cfg_attr(test, allow(dead_code))]

mod action_policy;
mod azure_cli;
mod credentials;
mod graph_images;
mod graph_policy;
mod graph_request;
mod ic3_client;
mod ic3_policy;
mod mcp_policy;
mod notification_scheduler;
mod request;
mod trouter_rules;
mod whatsapp_bot;

/// Referenced by the host addon so the linker keeps this crate's N-API
/// registrations.
pub fn link() {}
