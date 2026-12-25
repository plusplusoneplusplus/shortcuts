//! `typescript-language-server` and the TypeScript library it drives: the
//! workspace's copy when there is one, then the one packaged with CoC, then
//! the one CoC installed.

use serde::Serialize;

use super::installer::managed_server_root;
use super::npath::NodePath;
use super::{is_plain_object, truthy, DefinitionView, Probe, RuntimeContext, RuntimeHost};
use crate::transcripts::json::Json;

/// Oldest TypeScript the language server is known to drive correctly.
pub const MIN_WORKSPACE_TYPESCRIPT_VERSION: &str = "4.8.0";

pub const TYPESCRIPT_MANIFEST_SPECIFIER: &str = "typescript/package.json";
pub const SERVER_CLI_SPECIFIER: &str = "typescript-language-server/lib/cli.mjs";
const TSSERVER_FILE: &str = "tsserver.js";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeScriptRuntime {
    pub command: String,
    pub args: Vec<String>,
    pub server: &'static str,
    pub typescript: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub typescript_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tsserver_path: Option<String>,
    pub label: String,
    pub notes: Vec<String>,
}

struct Library {
    origin: &'static str,
    version: Option<String>,
    tsserver_path: Option<String>,
}

pub fn resolve(
    definition: &DefinitionView,
    root_path: &str,
    ctx: &RuntimeContext,
    host: &dyn RuntimeHost,
) -> Probe<TypeScriptRuntime> {
    let path_api = ctx.host_path();
    let mut notes = Vec::new();
    let (command, args, server) = resolve_server(definition, root_path, ctx, &path_api, host)?;
    let library = resolve_library(root_path, &path_api, host, &mut notes)?;
    let label = describe_runtime(server, &library);
    Ok(TypeScriptRuntime {
        command,
        args,
        server,
        typescript: library.origin,
        typescript_version: library.version,
        tsserver_path: library.tsserver_path,
        label,
        notes,
    })
}

fn resolve_server(
    definition: &DefinitionView,
    root_path: &str,
    ctx: &RuntimeContext,
    path_api: &NodePath,
    host: &dyn RuntimeHost,
) -> Probe<(String, Vec<String>, &'static str)> {
    let stdio_args = if definition.args.is_empty() {
        vec!["--stdio".to_owned()]
    } else {
        definition.args.clone()
    };
    let relative = path_api.join(&["node_modules", "typescript-language-server", "lib", "cli.mjs"]);
    if let Some(cli) = find_up(root_path, &relative, path_api, &mut |c| host.exists(c))? {
        return Ok((ctx.node_path.clone(), prepend(cli, stdio_args), "workspace"));
    }
    if let Some(cli) = truthy(host.resolve_bundled(SERVER_CLI_SPECIFIER)?) {
        return Ok((ctx.node_path.clone(), prepend(cli, stdio_args), "bundled"));
    }
    if let Some(cli) = managed(&["typescript-language-server", "lib", "cli.mjs"], ctx, host)? {
        return Ok((ctx.node_path.clone(), prepend(cli, stdio_args), "managed"));
    }
    Ok((definition.command.clone(), definition.args.clone(), "path"))
}

/// `file` of the packages CoC installed.
fn managed(file: &[&str], ctx: &RuntimeContext, host: &dyn RuntimeHost) -> Probe<Option<String>> {
    let Some(data_dir) = ctx.data_dir.as_deref().filter(|dir| !dir.is_empty()) else {
        return Ok(None);
    };
    let root = managed_server_root(ctx, data_dir, "typescript");
    let file = ctx.host_path().join(&[&[&root, "node_modules"], file].concat());
    Ok(host.exists(&file)?.then_some(file))
}

fn prepend(first: String, rest: Vec<String>) -> Vec<String> {
    std::iter::once(first).chain(rest).collect()
}

fn resolve_library(
    root_path: &str,
    path_api: &NodePath,
    host: &dyn RuntimeHost,
    notes: &mut Vec<String>,
) -> Probe<Library> {
    let relative = path_api.join(&["node_modules", "typescript", "package.json"]);
    let mut rejected: Option<String> = None;
    if let Some(manifest) = find_up(root_path, &relative, path_api, &mut |c| host.exists(c))? {
        let version = read_version(host.read_json(&manifest)?.as_ref());
        let tsserver = path_api.join(&[&path_api.dirname(&manifest), "lib", TSSERVER_FILE]);
        if !host.exists(&tsserver)? {
            rejected = Some("The workspace TypeScript installation has no tsserver.".to_owned());
        } else if let Some(old) =
            version.as_deref().filter(|v| !is_at_least(v, MIN_WORKSPACE_TYPESCRIPT_VERSION))
        {
            rejected = Some(format!(
                "Workspace TypeScript {old} is older than {MIN_WORKSPACE_TYPESCRIPT_VERSION}."
            ));
        } else {
            return Ok(Library { origin: "workspace", version, tsserver_path: Some(tsserver) });
        }
    }
    if let Some(manifest) = truthy(host.resolve_bundled(TYPESCRIPT_MANIFEST_SPECIFIER)?) {
        let version = read_version(host.read_json(&manifest)?.as_ref());
        let tsserver = path_api.join(&[&path_api.dirname(&manifest), "lib", TSSERVER_FILE]);
        if host.exists(&tsserver)? {
            if let Some(rejected) = &rejected {
                let suffix = version.as_deref().map(|v| format!(" ({v})")).unwrap_or_default();
                notes.push(format!("{rejected} Using the TypeScript packaged with CoC{suffix}."));
            }
            return Ok(Library { origin: "bundled", version, tsserver_path: Some(tsserver) });
        }
    }
    if let Some(rejected) = rejected {
        notes.push(format!("{rejected} The language server will choose its own TypeScript."));
    }
    Ok(Library { origin: "server-default", version: None, tsserver_path: None })
}

/// Walks up from a directory looking for a relative path that exists.
pub(crate) fn find_up(
    from: &str,
    relative: &str,
    path_api: &NodePath,
    exists: &mut dyn FnMut(&str) -> Probe<bool>,
) -> Probe<Option<String>> {
    let mut dir = path_api.resolve(&[from]);
    loop {
        let candidate = path_api.join(&[&dir, relative]);
        if exists(&candidate)? {
            return Ok(Some(candidate));
        }
        let parent = path_api.dirname(&dir);
        if parent == dir {
            return Ok(None);
        }
        dir = parent;
    }
}

/// True when `version` is at least `minimum`, comparing numeric parts only.
pub fn is_at_least(version: &str, minimum: &str) -> bool {
    let left = numeric_parts(version);
    let right = numeric_parts(minimum);
    for index in 0..left.len().max(right.len()) {
        let a = left.get(index).copied().unwrap_or(0.0);
        let b = right.get(index).copied().unwrap_or(0.0);
        if a != b {
            return a > b;
        }
    }
    true
}

fn numeric_parts(version: &str) -> Vec<f64> {
    let core = version.split('-').next().unwrap_or("");
    core.split('.')
        .map(|part| parse_int(part).filter(|value| value.is_finite()).unwrap_or(0.0))
        .collect()
}

/// `Number.parseInt(text, 10)`; `None` for `NaN`.
fn parse_int(text: &str) -> Option<f64> {
    let text = crate::transcripts::js_trim(text);
    let (negative, digits) = match text.as_bytes().first() {
        Some(b'-') => (true, &text[1..]),
        Some(b'+') => (false, &text[1..]),
        _ => (false, text),
    };
    let run: &str = &digits[..digits.bytes().take_while(u8::is_ascii_digit).count()];
    if run.is_empty() {
        return None;
    }
    let value: f64 = run.parse().ok()?;
    Some(if negative { -value } else { value })
}

fn describe_runtime(server: &str, library: &Library) -> String {
    let mut parts = vec![format!("Server: {}", origin_label(server))];
    if library.origin == "server-default" {
        parts.push("TypeScript: chosen by the server".to_owned());
    } else {
        let version = library.version.as_deref().map(|v| format!(" {v}")).unwrap_or_default();
        parts.push(format!("TypeScript{version}: {}", origin_label(library.origin)));
    }
    parts.join(" \u{b7} ")
}

fn origin_label(origin: &str) -> &'static str {
    match origin {
        "workspace" => "workspace",
        "bundled" => "packaged with CoC",
        "managed" => "installed by CoC",
        "path" => "system PATH",
        _ => "server default",
    }
}

fn read_version(manifest: Option<&Json>) -> Option<String> {
    if !is_plain_object(manifest) {
        return None;
    }
    manifest?.get("version").and_then(Json::as_str).filter(|v| !v.is_empty()).map(str::to_owned)
}

/// The `initializationOptions` to set so the server drives `tsserver_path`,
/// or `None` to keep the definition's own value: no resolved path, a value
/// that is not an object, or a configured `tsserver.path`.
pub fn apply_initialization_options(
    options: Option<&Json>,
    tsserver_path: Option<&str>,
) -> Option<Json> {
    let tsserver_path = tsserver_path.filter(|p| !p.is_empty())?;
    if options.is_some() && !is_plain_object(options) {
        return None;
    }
    let base = match options {
        Some(Json::Obj(entries)) => entries.clone(),
        _ => Vec::new(),
    };
    let tsserver = match base.iter().find(|(k, _)| k == "tsserver").map(|(_, v)| v) {
        Some(Json::Obj(entries)) => entries.clone(),
        _ => Vec::new(),
    };
    if matches!(tsserver.iter().find(|(k, _)| k == "path"), Some((_, Json::Str(p))) if !p.is_empty())
    {
        return None;
    }
    let mut tsserver = tsserver;
    set(&mut tsserver, "path", Json::Str(tsserver_path.to_owned()));
    let mut base = base;
    set(&mut base, "tsserver", Json::Obj(tsserver));
    Some(Json::Obj(base))
}

/// Object spread `{ ...entries, [key]: value }`.
pub(crate) fn set(entries: &mut Vec<(String, Json)>, key: &str, value: Json) {
    match entries.iter_mut().find(|(k, _)| k == key) {
        Some(entry) => entry.1 = value,
        None => entries.push((key.to_owned(), value)),
    }
}
