//! The one effective MCP server set of a workspace.
//!
//! Ordinary repo: global < the repo's own `.vscode/mcp.json`, by name. Repo
//! group: global < the live members' files < the group root's own file.
//!
//! - A member contributes only what its own policy allows: servers its
//!   `enabledMcpServers` leaves out are skipped, and its `enabledMcpTools`
//!   entry narrows the server's tools. The group's policy can only narrow a
//!   member-sourced list further.
//! - Member stdio servers run in the member root, never the group root.
//! - Members defining the same name are compared by a fingerprint of the full
//!   resolved connection. Equal ones fold into one server; for different ones
//!   the first member in group order wins and the others are reported as
//!   `conflicts`.
//!
//! Configs can hold secrets: they only pass through here, and a fingerprint
//! is never logged or shown.

use base64::Engine as _;
use sha2::{Digest, Sha256};

use super::{items, text};
use crate::forge_skills::node_path;
use crate::ralph::json::Js;

fn cwd() -> String {
    std::env::current_dir().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_default()
}

/// Whether an allow-list (absent or null: everything) has `name`.
fn enabled(list: &Js, name: &str) -> bool {
    match list {
        Js::Arr(names) => names.iter().any(|n| matches!(n, Js::Str(n) if n == name)),
        _ => true,
    }
}

/// A member's stdio server run from the member root. A bare command (`npx`)
/// keeps its `PATH` lookup; only an explicit relative path is resolved.
pub(super) fn anchor(config: &Js, root: &str) -> Js {
    let Js::Str(command) = config.prop("command") else { return config.clone() };
    let base = cwd();
    let own = config.prop("cwd");
    let own = if own.is_nullish() { ".".to_owned() } else { own.js_string() };
    let dir = node_path::resolve(&base, &[root, &own]);
    let relative = !node_path::is_absolute(&command) && command.contains(['\\', '/']);
    let command = if relative { node_path::resolve(&base, &[&dir, &command]) } else { command };
    config.spread(vec![("command", Js::Str(command)), ("cwd", Js::Str(dir))])
}

fn canonical(value: &Js) -> Js {
    match value {
        Js::Arr(items) => Js::Arr(items.iter().map(canonical).collect()),
        Js::Obj(entries) => {
            let mut entries: Vec<(String, Js)> =
                entries.iter().map(|(k, v)| (k.clone(), canonical(v))).collect();
            entries.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
            Js::Obj(entries)
        }
        other => other.clone(),
    }
}

/// Opaque identity of a fully resolved connection, secrets included.
pub(super) fn fingerprint(config: &Js) -> String {
    let kind = config.prop("type");
    let kind = if kind == Js::str("local") || (kind.is_nullish() && config.get("command").is_some())
    {
        Js::str("stdio")
    } else if kind.is_nullish() {
        Js::Undef
    } else {
        kind
    };
    let json = canonical(&config.spread(vec![("type", kind)])).stringify().unwrap_or_default();
    Sha256::digest(json.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The first 16 characters of `value`'s SHA-256, base64url.
pub(super) fn short_hash(value: &Js) -> String {
    let digest = Sha256::digest(value.stringify().unwrap_or_default().as_bytes());
    let mut text = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest);
    text.truncate(16);
    text
}

fn member_ref(member: &Js) -> Js {
    let name = member.prop("name");
    let mut out = Js::obj(vec![("workspaceId", member.prop("workspaceId"))]);
    if name.truthy() {
        out.set("name", name);
    }
    out
}

struct Definition<'a> {
    member: &'a Js,
    config: Js,
    fingerprint: String,
}

/// `{ global, workspace, workspaceRoot, members }` merged by name.
pub(super) fn merge(op: &Js) -> Js {
    let mut result = Js::Obj(Vec::new());
    let root = op.prop("workspaceRoot");
    let own = |config: Js, source: &str| {
        Js::obj(vec![
            ("config", config),
            ("source", Js::str(source)),
            ("executionRoot", root.clone()),
        ])
    };
    for (name, config) in op.prop("global").spread_entries() {
        result.set(&name, own(config, "global"));
    }

    let members = items(op, "members");
    let mut by_name: Vec<(String, Vec<Definition>)> = Vec::new();
    for member in &members {
        let root = text(member, "rootPath");
        for (name, raw) in member.prop("servers").spread_entries() {
            if !enabled(&member.prop("enabledMcpServers"), &name) {
                continue;
            }
            let tools = member.prop("enabledMcpTools").prop(&name);
            let narrowed =
                if tools.is_nullish() { raw } else { raw.spread(vec![("tools", tools)]) };
            let config = anchor(&narrowed, &root);
            let definition = Definition { member, fingerprint: fingerprint(&config), config };
            match by_name.iter_mut().find(|(n, _)| *n == name) {
                Some((_, definitions)) => definitions.push(definition),
                None => by_name.push((name, vec![definition])),
            }
        }
    }
    for (name, definitions) in by_name {
        let Some((first, rest)) = definitions.split_first() else { continue };
        let refs = |same: bool| -> Vec<Js> {
            rest.iter()
                .filter(|d| (d.fingerprint == first.fingerprint) == same)
                .map(|d| member_ref(d.member))
                .collect()
        };
        let root = first.member.prop("rootPath");
        let mut server = Js::obj(vec![
            ("config", first.config.clone()),
            ("source", Js::str("member")),
            ("member", member_ref(first.member).spread(vec![("rootPath", root.clone())])),
            ("executionRoot", root),
        ]);
        for (key, refs) in [("sharedWith", refs(true)), ("conflicts", refs(false))] {
            if !refs.is_empty() {
                server.set(key, Js::Arr(refs));
            }
        }
        result.set(&name, server);
    }

    for (name, config) in op.prop("workspace").spread_entries() {
        result.set(&name, own(config, "workspace"));
    }
    result
}

/// `{ servers, enabledMcpServers, enabledMcpTools }`: the map a chat turn
/// sends. `undefined` when nothing is configured at all. A tool entry
/// replaces the list of a global or workspace server, but only narrows a
/// member-sourced one.
pub(super) fn runtime(op: &Js) -> Js {
    let servers = op.prop("servers").spread_entries();
    if servers.is_empty() {
        return Js::Undef;
    }
    let everything = Js::str("*");
    let mut result = Js::Obj(Vec::new());
    for (name, server) in servers {
        let config = server.prop("config");
        if !enabled(&op.prop("enabledMcpServers"), &name)
            || config.prop("enabled") == Js::Bool(false)
        {
            continue;
        }
        let base = match config.prop("tools") {
            Js::Arr(tools) => tools,
            _ => vec![everything.clone()],
        };
        let tools = match op.prop("enabledMcpTools").prop(&name) {
            Js::Arr(entry)
                if server.prop("source") == Js::str("member") && !base.contains(&everything) =>
            {
                base.into_iter().filter(|tool| entry.contains(tool)).collect()
            }
            Js::Arr(entry) => entry,
            _ => base,
        };
        result.set(&name, config.spread(vec![("tools", Js::Arr(tools))]));
    }
    result
}
