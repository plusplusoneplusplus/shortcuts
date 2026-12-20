//! CoC's SDK addon: links the auth and messaging SDKs' N-API bindings, and CoC's
//! own bots (`../connector`), into one binary. Each crate registers its own
//! `#[napi]` items; nothing is defined here.

/// Referencing each SDK crate keeps the linker from dropping it, and with it
/// the N-API registrations it carries.
#[used]
static LINKED: [fn(); 3] = [auth_node::link, messaging_node::link, coc_connector::link];
