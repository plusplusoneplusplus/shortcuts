//! Pyright: the project's copy, the one packaged with CoC, the one CoC
//! installed, or PATH; the
//! project's virtual environment as `python.pythonPath`; and the nearest
//! project marker that stays inside the workspace after following links.

use super::find_executable::find_executable_on_path;
use super::installer::managed_server_root;
use super::native::native_is_executable;
use super::npath::NodePath;
use super::typescript::set;
use super::{is_plain_object, truthy, DefinitionView, Probe, Runtime, RuntimeContext, RuntimeHost};
use crate::language_servers::normalize_relative_path;
use crate::transcripts::json::Json;

pub const PYRIGHT_SERVER_SPECIFIER: &str = "pyright/langserver.index.js";

pub fn resolve(
    definition: &DefinitionView,
    root_path: &str,
    ctx: &RuntimeContext,
    host: &dyn RuntimeHost,
) -> Probe<Runtime> {
    let path_api = ctx.python_path();
    let stdio_args = if definition.args.is_empty() {
        vec!["--stdio".to_owned()]
    } else {
        definition.args.clone()
    };
    let with_server =
        |server: String| std::iter::once(server).chain(stdio_args.iter().cloned()).collect();
    let relative = ["node_modules", "pyright", "langserver.index.js"];
    if let Some(server) = find_up(root_path, &relative, &path_api, host)? {
        return Ok(runtime(
            ctx.node_path.clone(),
            with_server(server),
            "project",
            "Server: project",
        ));
    }
    if let Some(server) = truthy(host.resolve_bundled(PYRIGHT_SERVER_SPECIFIER)?) {
        return Ok(runtime(
            ctx.node_path.clone(),
            with_server(server),
            "bundled",
            "Server: packaged with CoC",
        ));
    }
    if let Some(data_dir) = ctx.data_dir.as_deref().filter(|dir| !dir.is_empty()) {
        let root = managed_server_root(ctx, data_dir, "python");
        let server = path_api.join(&[&[root.as_str()], &relative[..]].concat());
        if host.exists(&server)? {
            return Ok(runtime(
                ctx.node_path.clone(),
                with_server(server),
                "managed",
                "Server: installed by CoC",
            ));
        }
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
        return Ok(runtime(command, definition.args.clone(), "path", "Server: system PATH"));
    }
    Ok(runtime(
        definition.command.clone(),
        definition.args.clone(),
        "unavailable",
        "Server: unavailable",
    ))
}

fn runtime(command: String, args: Vec<String>, origin: &'static str, label: &str) -> Runtime {
    Runtime { command, args, origin, label: label.to_owned(), notes: None, recovery_command: None }
}

/// The `settings` to set so Pyright uses the project's interpreter, or
/// `None` to keep the definition's own: no root, settings or `python` that
/// are not objects, an explicit `python.pythonPath`, or no interpreter.
pub fn apply_settings(
    settings: Option<&Json>,
    root_path: Option<&str>,
    ctx: &RuntimeContext,
    host: &dyn RuntimeHost,
) -> Probe<Option<Json>> {
    let Some(root_path) = root_path.filter(|root| !root.is_empty()) else {
        return Ok(None);
    };
    if settings.is_some() && !is_plain_object(settings) {
        return Ok(None);
    }
    let base = match settings {
        Some(Json::Obj(entries)) => entries.clone(),
        _ => Vec::new(),
    };
    let python_value = base.iter().find(|(k, _)| k == "python").map(|(_, v)| v);
    if python_value.is_some() && !is_plain_object(python_value) {
        return Ok(None);
    }
    let python = match python_value {
        Some(Json::Obj(entries)) => entries.clone(),
        _ => Vec::new(),
    };
    if python.iter().any(|(k, _)| k == "pythonPath") {
        return Ok(None);
    }
    let Some(python_path) = resolve_interpreter(root_path, ctx, host)? else {
        return Ok(None);
    };
    let mut python = python;
    set(&mut python, "pythonPath", Json::Str(python_path));
    let mut base = base;
    set(&mut base, "python", Json::Obj(python));
    Ok(Some(Json::Obj(base)))
}

/// A usable project-local interpreter: `.venv`, then `venv`.
pub fn resolve_interpreter(
    root_path: &str,
    ctx: &RuntimeContext,
    host: &dyn RuntimeHost,
) -> Probe<Option<String>> {
    let path_api = ctx.python_path();
    let interpreter: &[&str] =
        if ctx.win32() { &["Scripts", "python.exe"] } else { &["bin", "python"] };
    for environment in [".venv", "venv"] {
        let mut parts = vec![root_path, environment];
        parts.extend_from_slice(interpreter);
        let candidate = path_api.join(&parts);
        if host.is_executable(&candidate)? {
            return Ok(Some(candidate));
        }
    }
    Ok(None)
}

/// The nearest directory holding a root marker, checked on canonical paths
/// so a link cannot move the project outside its workspace.
pub fn resolve_server_root(
    definition: &DefinitionView,
    workspace_root: &str,
    relative_path: &str,
    ctx: &RuntimeContext,
    host: &dyn RuntimeHost,
) -> Probe<String> {
    let path_api = ctx.python_path();
    let lexical_root = path_api.resolve(&[workspace_root]);
    let lexical_directory = path_api
        .dirname(&path_api.resolve(&[&lexical_root, &normalize_relative_path(relative_path)]));
    if !is_within(&lexical_root, &lexical_directory, &path_api) {
        return Ok(lexical_root);
    }
    let canonical_root = host.realpath(&lexical_root)?.unwrap_or_else(|| lexical_root.clone());
    let canonical_directory =
        host.realpath(&lexical_directory)?.unwrap_or_else(|| lexical_directory.clone());
    if !is_within(&canonical_root, &canonical_directory, &path_api) {
        return Ok(lexical_root);
    }
    let mut current = lexical_directory;
    while is_within(&lexical_root, &current, &path_api) {
        for marker in &definition.root_markers {
            if host.exists(&path_api.join(&[&current, marker]))? {
                return Ok(current);
            }
        }
        let parent = path_api.dirname(&current);
        if parent == current {
            break;
        }
        current = parent;
    }
    Ok(lexical_root)
}

fn find_up(
    from: &str,
    parts: &[&str],
    path_api: &NodePath,
    host: &dyn RuntimeHost,
) -> Probe<Option<String>> {
    let mut dir = path_api.resolve(&[from]);
    loop {
        let mut all = vec![dir.as_str()];
        all.extend_from_slice(parts);
        let candidate = path_api.join(&all);
        if host.exists(&candidate)? {
            return Ok(Some(candidate));
        }
        let parent = path_api.dirname(&dir);
        if parent == dir {
            return Ok(None);
        }
        dir = parent;
    }
}

fn is_within(root: &str, candidate: &str, path_api: &NodePath) -> bool {
    let relative = path_api.relative(root, candidate);
    relative.is_empty()
        || (!path_api.is_absolute(&relative)
            && relative != ".."
            && !relative.starts_with(&format!("..{}", path_api.sep())))
}
