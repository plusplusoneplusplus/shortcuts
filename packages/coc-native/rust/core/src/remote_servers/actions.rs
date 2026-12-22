//! `update_remote_server`: which actions an agent may run on this machine's
//! link to a remote server, and what it is told afterwards.

use super::capacity::connection;
use super::{name_of, text};
use crate::devtunnel::js::number_string;
use crate::ralph::json::Js;

/// `{ action, actions, serverId, server?, last?, now, minIntervalMs }`: the
/// server's name when the action may run now, else why not. `server` is the
/// saved record; `last` is when the previous action on it ran.
pub(super) fn check(op: &Js) -> Result<Js, String> {
    let (action, id, server) = (op.prop("action"), text(op, "serverId"), op.prop("server"));
    let actions = op.prop("actions");
    if !super::items(op, "actions").contains(&action) {
        let supported = actions.js_string().replace(',', ", ");
        return Err(format!("Unknown action \"{}\". Supported: {supported}.", action.js_string()));
    }
    if id == "local" {
        return Err("\"local\" is this machine; actions apply only to remote servers.".into());
    }
    if !server.truthy() {
        return Err(format!("No remote server \"{id}\". Use list_remote_servers for ids."));
    }
    let name = name_of(&server);
    if !matches!(text(&server, "kind").as_str(), "ssh" | "devtunnel") {
        let name = name.js_string();
        return Err(format!(
            "\"{name}\" is reached by URL; CoC has no SSH or Dev Tunnel link to reconnect."
        ));
    }
    // An agent in a loop must not hammer a link.
    let since = op.prop("now").to_number() - op.prop("last").to_number();
    let least = op.prop("minIntervalMs").to_number();
    if since < least {
        let wait = number_string(((least - since) / 1000.0).ceil());
        let name = name.js_string();
        return Err(format!("\"{name}\" had an action moments ago; try again in {wait}s."));
    }
    Ok(name)
}

/// `{ server, name, action, runtime?, health? }`: the connection after the
/// action, and what is wrong when it is not online.
pub(super) fn result(op: &Js) -> Js {
    let (health, runtime) = (op.prop("health"), op.prop("runtime"));
    let known = |value: Js, other: Js| if value.is_nullish() { other } else { value };
    let status = match health.prop("status") {
        Js::Str(status) if status == "checking" => Js::str("connecting"),
        status => known(status, runtime.prop("status")),
    };
    let error = if health.prop("status") == Js::str("online") {
        Js::Undef
    } else {
        super::set(known(health.prop("error"), runtime.prop("lastError")))
    };
    Js::obj(vec![
        ("id", op.prop("server").prop("id")),
        ("name", op.prop("name")),
        ("kind", op.prop("server").prop("kind")),
        ("action", op.prop("action")),
        ("connection", Js::str(connection(&status))),
        ("error", error),
    ])
}
