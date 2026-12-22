//! clangd: PATH, then where LLVM installs it on each platform.

use super::find_executable::find_executable_on_path;
use super::native::native_is_executable;
use super::npath::NodePath;
use super::{truthy, DefinitionView, Probe, Runtime, RuntimeContext, RuntimeHost};

pub fn resolve(
    definition: &DefinitionView,
    ctx: &RuntimeContext,
    host: &dyn RuntimeHost,
) -> Probe<Runtime> {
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
        return Ok(runtime(command, definition, "path", "Server: system PATH"));
    }
    if let Some(command) = find_well_known(ctx, host)? {
        return Ok(runtime(command, definition, "well-known", "Server: system installation"));
    }
    let install = install_command(&ctx.platform);
    Ok(Runtime {
        command: definition.command.clone(),
        args: definition.args.clone(),
        origin: "unavailable",
        label: "Server: unavailable".to_owned(),
        notes: Some(vec![format!("Install with: {install}")]),
        recovery_command: Some(install.to_owned()),
    })
}

fn runtime(
    command: String,
    definition: &DefinitionView,
    origin: &'static str,
    label: &str,
) -> Runtime {
    Runtime {
        command,
        args: definition.args.clone(),
        origin,
        label: label.to_owned(),
        notes: None,
        recovery_command: None,
    }
}

/// The command that installs clangd on `platform`.
pub fn install_command(platform: &str) -> &'static str {
    match platform {
        "darwin" => "brew install llvm",
        "win32" => "winget install LLVM.LLVM",
        _ => "apt install clangd",
    }
}

fn find_well_known(ctx: &RuntimeContext, host: &dyn RuntimeHost) -> Probe<Option<String>> {
    let mut candidates: Vec<String> = Vec::new();
    match ctx.platform.as_str() {
        "darwin" => {
            candidates.push("/opt/homebrew/opt/llvm/bin/clangd".to_owned());
            candidates.push("/usr/local/opt/llvm/bin/clangd".to_owned());
        }
        "win32" => {
            let win = NodePath::new(true, &ctx.cwd);
            for program_files in [&ctx.env.program_files, &ctx.env.program_files_x86] {
                if let Some(dir) = program_files.as_deref().filter(|dir| !dir.is_empty()) {
                    candidates.push(win.join(&[dir, "LLVM", "bin", "clangd.exe"]));
                }
            }
        }
        "linux" => {
            let mut versions: Vec<(f64, String)> = host
                .read_dir("/usr/lib")
                .unwrap_or_default()
                .into_iter()
                .filter(|entry| {
                    entry
                        .strip_prefix("llvm-")
                        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
                })
                .map(|entry| (entry[5..].parse::<f64>().unwrap_or(0.0), entry))
                .collect();
            // Stable, newest first, as `Array.prototype.sort` with `b - a`.
            versions.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
            let posix = NodePath::new(false, &ctx.cwd);
            candidates.extend(
                versions
                    .into_iter()
                    .map(|(_, entry)| posix.join(&["/usr/lib", &entry, "bin", "clangd"])),
            );
        }
        _ => {}
    }
    for candidate in candidates {
        if host.is_executable(&candidate)? {
            return Ok(Some(candidate));
        }
    }
    Ok(None)
}
