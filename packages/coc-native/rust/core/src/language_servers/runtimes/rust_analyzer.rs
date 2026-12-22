//! rust-analyzer: the toolchain rustup picks for the project, else PATH; and
//! the outermost Cargo workspace as the project root.

use super::find_executable::find_executable_on_path;
use super::native::{self, native_is_executable};
use super::{truthy, DefinitionView, Probe, Runtime, RuntimeContext, RuntimeHost};
use crate::language_servers::normalize_relative_path;
use crate::transcripts::js_trim;

pub const RUSTUP_RESOLUTION_TIMEOUT_MS: u64 = 3_000;
pub const RUST_ANALYZER_INSTALL_GUIDANCE: &str = "Install with: rustup component add rust-analyzer";
pub const RUST_ANALYZER_RECOVERY_COMMAND: &str = "rustup component add rust-analyzer";

pub fn resolve(
    definition: &DefinitionView,
    root_path: &str,
    ctx: &RuntimeContext,
    host: &dyn RuntimeHost,
) -> Probe<Runtime> {
    let rustup = match host.run_rustup_which(root_path, RUSTUP_RESOLUTION_TIMEOUT_MS) {
        Some(answer) => answer?,
        None => native::run_rustup_which(ctx, root_path, RUSTUP_RESOLUTION_TIMEOUT_MS),
    };
    if let Some(rustup) = truthy(rustup) {
        return Ok(Runtime {
            label: rustup_runtime_label(&rustup),
            command: rustup,
            args: definition.args.clone(),
            origin: "rustup",
            notes: Some(Vec::new()),
            recovery_command: None,
        });
    }
    let on_path = match host.resolve_on_path(&definition.command) {
        Some(answer) => answer?,
        None => find_executable_on_path(
            &definition.command,
            ctx.env.path.as_deref(),
            ctx.env.pathext.as_deref(),
            ctx.host_win32(),
            &ctx.cwd,
            &mut |candidate| Ok(native_is_executable(candidate)),
        )?,
    };
    if let Some(command) = truthy(on_path) {
        let proxy = match host.is_rustup_proxy(&command) {
            Some(answer) => answer?,
            None => native::is_rustup_proxy(ctx, &command),
        };
        return Ok(Runtime {
            command,
            args: definition.args.clone(),
            origin: if proxy { "rustup" } else { "path" },
            label: (if proxy { "Server: rustup proxy" } else { "Server: system PATH" }).to_owned(),
            notes: Some(if proxy {
                vec![RUST_ANALYZER_INSTALL_GUIDANCE.to_owned()]
            } else {
                Vec::new()
            }),
            recovery_command: proxy.then(|| RUST_ANALYZER_RECOVERY_COMMAND.to_owned()),
        });
    }
    Ok(Runtime {
        command: definition.command.clone(),
        args: definition.args.clone(),
        origin: "unavailable",
        label: "Server: unavailable".to_owned(),
        notes: Some(vec![RUST_ANALYZER_INSTALL_GUIDANCE.to_owned()]),
        recovery_command: Some(RUST_ANALYZER_RECOVERY_COMMAND.to_owned()),
    })
}

/// The outermost Cargo workspace above the file, else the nearest marker.
pub fn resolve_server_root(
    definition: &DefinitionView,
    workspace_root: &str,
    relative_path: &str,
    ctx: &RuntimeContext,
    host: &dyn RuntimeHost,
) -> Probe<String> {
    let path_api = ctx.host_path();
    let root = path_api.resolve(&[workspace_root]);
    let fallback = generic_server_root(&definition.root_markers, &root, relative_path, ctx, host)?;
    let below = format!("{root}{}", path_api.sep());
    let mut dir =
        path_api.dirname(&path_api.resolve(&[&root, &normalize_relative_path(relative_path)]));
    let mut cargo_workspace = None;
    while dir == root || dir.starts_with(&below) {
        let manifest = path_api.join(&[&dir, "Cargo.toml"]);
        if host.exists(&manifest)? && declares_cargo_workspace(&manifest, host) {
            cargo_workspace = Some(dir.clone());
        }
        let parent = path_api.dirname(&dir);
        if parent == dir {
            break;
        }
        dir = parent;
    }
    Ok(cargo_workspace.unwrap_or(fallback))
}

/// coc-native's `resolveServerRoot` (was `selection.ts`) in the host flavour,
/// probing through the host.
pub(crate) fn generic_server_root(
    root_markers: &[String],
    workspace_root: &str,
    relative_path: &str,
    ctx: &RuntimeContext,
    host: &dyn RuntimeHost,
) -> Probe<String> {
    let path_api = ctx.host_path();
    let root = path_api.resolve(&[workspace_root]);
    let below = format!("{root}{}", path_api.sep());
    let mut dir =
        path_api.dirname(&path_api.resolve(&[&root, &normalize_relative_path(relative_path)]));
    while dir == root || dir.starts_with(&below) {
        for marker in root_markers {
            if host.exists(&path_api.join(&[&dir, marker]))? {
                return Ok(dir);
            }
        }
        let parent = path_api.dirname(&dir);
        if parent == dir {
            break;
        }
        dir = parent;
    }
    Ok(root)
}

/// A manifest with a `[workspace]` table header; unreadable means no.
fn declares_cargo_workspace(file: &str, host: &dyn RuntimeHost) -> bool {
    let Ok(Some(content)) = host.read_file(file) else {
        return false;
    };
    let found = split_lines(&content).any(is_workspace_header);
    found
}

/// `content.split(/\r?\n/)`.
fn split_lines(content: &str) -> impl Iterator<Item = &str> {
    content.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line))
}

/// `/^\s*\[\s*(?:workspace|"workspace"|'workspace')\s*\]\s*(?:#.*)?$/`.
fn is_workspace_header(line: &str) -> bool {
    let rest = js_trim_start(line);
    let Some(rest) = rest.strip_prefix('[') else {
        return false;
    };
    let rest = js_trim_start(rest);
    let Some(rest) = ["workspace", "\"workspace\"", "'workspace'"]
        .iter()
        .find_map(|name| rest.strip_prefix(name))
    else {
        return false;
    };
    let rest = js_trim_start(rest);
    let Some(rest) = rest.strip_prefix(']') else {
        return false;
    };
    let rest = js_trim_start(rest);
    match rest.strip_prefix('#') {
        // `.` matches anything but a line terminator.
        Some(comment) => !comment.contains(['\n', '\r', '\u{2028}', '\u{2029}']),
        None => rest.is_empty(),
    }
}

/// `text` without its leading `\s` (JavaScript whitespace and line terminators).
fn js_trim_start(text: &str) -> &str {
    text.trim_start_matches(|c: char| js_trim(c.encode_utf8(&mut [0; 4])).is_empty())
}

/// `Server: rustup (<channel>)` for a toolchain path, without the path.
fn rustup_runtime_label(resolved: &str) -> String {
    channel(resolved)
        .map_or_else(|| "Server: rustup".to_owned(), |c| format!("Server: rustup ({c})"))
}

/// `/[\\/]toolchains[\\/]([^\\/]+)[\\/]/` then `/^(stable|beta|nightly)(?:-|$)/`.
fn channel(resolved: &str) -> Option<&'static str> {
    let bytes = resolved.as_bytes();
    let is_sep = |b: u8| b == b'/' || b == b'\\';
    let mut search = 0;
    while let Some(found) = resolved[search..].find("toolchains") {
        let at = search + found;
        search = at + 1;
        let end = at + "toolchains".len();
        if at == 0 || !is_sep(bytes[at - 1]) || end >= bytes.len() || !is_sep(bytes[end]) {
            continue;
        }
        let name_start = end + 1;
        let name_len = resolved[name_start..].find(['/', '\\']);
        let Some(name_len) = name_len.filter(|len| *len > 0) else {
            continue;
        };
        let name = &resolved[name_start..name_start + name_len];
        return ["stable", "beta", "nightly"].into_iter().find(|channel| {
            name.strip_prefix(channel).is_some_and(|rest| rest.is_empty() || rest.starts_with('-'))
        });
    }
    None
}
