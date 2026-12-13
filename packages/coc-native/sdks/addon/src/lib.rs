//! CoC's SDK addon: links the auth and messaging SDKs' N-API bindings into one
//! binary. Each SDK crate registers its own `#[napi]` items; nothing is defined
//! here.

/// Referencing each SDK crate keeps the linker from dropping it, and with it
/// the N-API registrations it carries.
#[used]
static LINKED: [fn(); 2] = [auth_node::link, messaging_node::link];
