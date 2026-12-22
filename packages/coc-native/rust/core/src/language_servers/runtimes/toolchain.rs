//! Discovery for the presets CoC does not bundle: the effective PATH, CoC's
//! managed install, then the folders each toolchain installs into. An npm
//! server found as a Windows `.cmd` shim runs through Node with the
//! package's own entry point, because sessions never spawn through a shell.

use super::find_executable::find_executable_on_path;
use super::installer::{is_cmd_shim, managed_server_dirs};
use super::npath::NodePath;
use super::{truthy, DefinitionView, Probe, Runtime, RuntimeContext, RuntimeHost};
use crate::language_servers::TOOLCHAIN_PRESET_IDS;
use crate::transcripts::json::Json;

/// The folders a toolchain installs into; `None` entries are unset variables.
type DirsFn = fn(&RuntimeContext, &NodePath) -> Vec<Option<String>>;

#[derive(Default)]
struct Spec {
    dirs: Option<DirsFn>,
    install: Option<fn(&str) -> Option<String>>,
    homepage: Option<&'static str>,
    npm_package: Option<&'static str>,
    /// Installed by `dotnet tool install`.
    dotnet_tool: bool,
}

const HOMEBREW_DIRS: [&str; 2] = ["/opt/homebrew/bin", "/usr/local/bin"];

fn npm_global_dirs(ctx: &RuntimeContext, path_api: &NodePath) -> Vec<Option<String>> {
    if ctx.win32() {
        let appdata = ctx.env.appdata.as_deref().filter(|dir| !dir.is_empty());
        return vec![appdata.map(|dir| path_api.join(&[dir, "npm"]))];
    }
    vec![Some(path_api.join(&[&ctx.home_dir, ".npm-global", "bin"]))]
}

fn npm_spec(package: &'static str, install: fn(&str) -> Option<String>) -> Spec {
    Spec {
        dirs: Some(npm_global_dirs),
        install: Some(install),
        npm_package: Some(package),
        ..Spec::default()
    }
}

fn brew(formula: &str, platform: &str) -> Option<String> {
    (platform == "darwin").then(|| format!("brew install {formula}"))
}

fn spec(id: &str) -> Spec {
    match id {
        "go" => Spec {
            dirs: Some(|ctx, p| {
                let gopath = ctx.env.gopath.as_deref().filter(|gopath| !gopath.is_empty());
                vec![
                    ctx.env.gobin.clone(),
                    gopath.map(|gopath| {
                        p.join(&[gopath.split(p.delimiter()).next().unwrap_or(""), "bin"])
                    }),
                    Some(p.join(&[&ctx.home_dir, "go", "bin"])),
                ]
            }),
            install: Some(|_| Some("go install golang.org/x/tools/gopls@latest".to_owned())),
            ..Spec::default()
        },
        "csharp" => Spec {
            dirs: Some(|ctx, p| vec![Some(p.join(&[&ctx.home_dir, ".dotnet", "tools"]))]),
            install: Some(|_| {
                Some("dotnet tool install --global roslyn-language-server --prerelease".to_owned())
            }),
            dotnet_tool: true,
            ..Spec::default()
        },
        "java" => Spec {
            install: Some(|platform| brew("jdtls", platform)),
            homepage: Some("https://github.com/eclipse-jdtls/eclipse.jdt.ls"),
            ..Spec::default()
        },
        "kotlin" => Spec {
            install: Some(|platform| brew("kotlin-language-server", platform)),
            homepage: Some("https://github.com/fwcd/kotlin-language-server"),
            ..Spec::default()
        },
        "swift" => Spec {
            install: Some(|platform| {
                (platform == "darwin").then(|| "xcode-select --install".to_owned())
            }),
            homepage: Some("https://www.swift.org/install/"),
            ..Spec::default()
        },
        "ruby" => Spec {
            dirs: Some(|ctx, p| vec![Some(p.join(&[&ctx.home_dir, ".rbenv", "shims"]))]),
            install: Some(|_| Some("gem install ruby-lsp".to_owned())),
            ..Spec::default()
        },
        "php" => npm_spec("intelephense", |_| Some("npm install -g intelephense".to_owned())),
        "shell" => npm_spec("bash-language-server", |_| {
            Some("npm install -g bash-language-server".to_owned())
        }),
        "yaml" => npm_spec("yaml-language-server", |_| {
            Some("npm install -g yaml-language-server".to_owned())
        }),
        "lua" => Spec {
            install: Some(|platform| brew("lua-language-server", platform)),
            homepage: Some("https://luals.github.io/#install"),
            ..Spec::default()
        },
        "terraform" => Spec {
            install: Some(|platform| brew("hashicorp/tap/terraform-ls", platform)),
            homepage: Some("https://github.com/hashicorp/terraform-ls"),
            ..Spec::default()
        },
        "zig" => Spec {
            install: Some(|platform| brew("zls", platform)),
            homepage: Some("https://github.com/zigtools/zls"),
            ..Spec::default()
        },
        _ => Spec::default(),
    }
}

/// True when a built-in toolchain preset still points at its own command.
/// `preset_command` is the preset's command for this id, if any.
pub fn claims(definition: &DefinitionView, preset_command: Option<&str>) -> bool {
    TOOLCHAIN_PRESET_IDS.contains(&definition.id.as_str())
        && definition.is_built_in()
        && preset_command == Some(definition.command.as_str())
}

/// `command` on the effective PATH.
pub(super) fn on_path(
    command: &str,
    ctx: &RuntimeContext,
    host: &dyn RuntimeHost,
) -> Probe<Option<String>> {
    Ok(truthy(match host.resolve_on_path(command) {
        Some(answer) => answer?,
        None => find_executable_on_path(
            command,
            ctx.env.path.as_deref(),
            ctx.env.pathext.as_deref(),
            ctx.win32(),
            &ctx.cwd,
            &mut |candidate| host.is_executable(candidate),
        )?,
    }))
}

pub fn resolve(
    definition: &DefinitionView,
    ctx: &RuntimeContext,
    host: &dyn RuntimeHost,
) -> Probe<Runtime> {
    let spec = spec(&definition.id);
    let path_api = ctx.platform_path();
    let win32 = ctx.win32();
    let pathext = ctx.env.pathext.as_deref();
    let search = |path_value: Option<&str>| {
        find_executable_on_path(
            &definition.command,
            path_value,
            pathext,
            win32,
            &ctx.cwd,
            &mut |c| host.is_executable(c),
        )
    };

    if let Some(found) = on_path(&definition.command, ctx, host)? {
        return finish(definition, &spec, found, "path", "Server: system PATH", ctx, host);
    }

    let managed = match ctx.data_dir.as_deref().filter(|dir| !dir.is_empty()) {
        Some(data_dir) => managed_server_dirs(ctx, data_dir, &definition.id),
        None => Vec::new(),
    };
    if !managed.is_empty() {
        if let Some(found) = search(Some(&managed.join(path_api.delimiter())))? {
            return finish(
                definition,
                &spec,
                found,
                "managed",
                "Server: installed by CoC",
                ctx,
                host,
            );
        }
    }

    let mut dirs: Vec<String> = spec
        .dirs
        .map(|dirs| dirs(ctx, &path_api))
        .unwrap_or_default()
        .into_iter()
        .flatten()
        .collect();
    if ctx.platform == "darwin" {
        dirs.extend(HOMEBREW_DIRS.iter().map(|dir| (*dir).to_owned()));
    }
    dirs.retain(|dir| !dir.is_empty());
    if !dirs.is_empty() {
        if let Some(found) = search(Some(&dirs.join(path_api.delimiter())))? {
            return finish(
                definition,
                &spec,
                found,
                "well-known",
                "Server: toolchain folder",
                ctx,
                host,
            );
        }
    }

    Ok(unavailable(definition, ctx))
}

/// The answer for a server this host does not have, with an install hint.
pub(super) fn unavailable(definition: &DefinitionView, ctx: &RuntimeContext) -> Runtime {
    let spec = spec(&definition.id);
    let recovery_command = spec.install.and_then(|install| install(&ctx.platform));
    let mut notes = vec![format!("{} language server is not installed", definition.display_name())];
    if let Some(command) = &recovery_command {
        notes.push(format!("Install with: {command}"));
    } else if let Some(homepage) = spec.homepage {
        notes.push(format!("Install instructions: {homepage}"));
    }
    Runtime {
        command: definition.command.clone(),
        args: definition.args.clone(),
        origin: "unavailable",
        label: "Server: not installed".to_owned(),
        notes: Some(notes),
        recovery_command,
    }
}

fn finish(
    definition: &DefinitionView,
    spec: &Spec,
    executable: String,
    origin: &'static str,
    label: &str,
    ctx: &RuntimeContext,
    host: &dyn RuntimeHost,
) -> Probe<Runtime> {
    if let (true, Some(package)) = (ctx.win32() && is_cmd_shim(&executable), spec.npm_package) {
        let path_api = ctx.platform_path();
        if let Some(entry) =
            npm_entry_point(&executable, package, &definition.command, &path_api, host)?
        {
            return Ok(Runtime {
                command: ctx.node_path.clone(),
                args: std::iter::once(entry).chain(definition.args.iter().cloned()).collect(),
                origin,
                label: label.to_owned(),
                notes: Some(Vec::new()),
                recovery_command: None,
            });
        }
    }
    let dotnet_shim = ctx.win32() && spec.dotnet_tool && is_cmd_shim(&executable);
    let executable = match dotnet_shim {
        true => dotnet_shim_target(&executable, &ctx.platform_path(), host)?.unwrap_or(executable),
        false => executable,
    };
    Ok(Runtime {
        command: executable,
        args: definition.args.clone(),
        origin,
        label: label.to_owned(),
        notes: Some(Vec::new()),
        recovery_command: None,
    })
}

/// The program behind the `.cmd` a `dotnet tool install` writes on Windows for
/// a tool that is an executable: the shim's one quoted `.exe`, absolute or
/// under `%~dp0`.
fn dotnet_shim_target(
    shim: &str,
    path_api: &NodePath,
    host: &dyn RuntimeHost,
) -> Probe<Option<String>> {
    let Some(script) = host.read_file(shim)? else {
        return Ok(None);
    };
    let program = script
        .split('"')
        .skip(1)
        .step_by(2)
        .find(|quoted| quoted.to_ascii_lowercase().ends_with(".exe"));
    let Some(program) = program else {
        return Ok(None);
    };
    let program = program.trim_start_matches("%~dp0");
    let target = path_api.resolve(&[&path_api.dirname(shim), program]);
    Ok(host.is_executable(&target)?.then_some(target))
}

/// The script an npm shim runs, `<modules>/<pkg>/<bin>`, from the package's
/// own `bin` field. A global install puts the shim beside `node_modules`; a
/// `--prefix` install puts it in `node_modules/.bin`.
pub fn npm_entry_point(
    shim: &str,
    npm_package: &str,
    bin_name: &str,
    path_api: &NodePath,
    host: &dyn RuntimeHost,
) -> Probe<Option<String>> {
    let shim_dir = path_api.dirname(shim);
    let modules = if path_api.basename(&shim_dir) == ".bin" {
        path_api.dirname(&shim_dir)
    } else {
        path_api.join(&[&shim_dir, "node_modules"])
    };
    let mut parts = vec![modules.as_str()];
    parts.extend(npm_package.split('/'));
    let package_dir = path_api.join(&parts);
    let Some(manifest) = truthy(host.read_file(&path_api.join(&[&package_dir, "package.json"]))?)
    else {
        return Ok(None);
    };
    let Some(parsed) = Json::parse(&manifest) else {
        return Ok(None);
    };
    let relative = match parsed.get("bin") {
        Some(Json::Str(bin)) => Some(bin.clone()),
        Some(Json::Obj(_)) => parsed
            .get("bin")
            .and_then(|bin| bin.get(bin_name))
            .and_then(Json::as_str)
            .map(str::to_owned),
        Some(Json::Arr(items)) => array_index(bin_name)
            .and_then(|index| items.get(index))
            .and_then(Json::as_str)
            .map(str::to_owned),
        _ => None,
    };
    Ok(relative
        .filter(|relative| !relative.is_empty())
        .map(|relative| path_api.join(&[&package_dir, &relative])))
}

/// `name` as a canonical array index, the way `array[name]` reads it.
fn array_index(name: &str) -> Option<usize> {
    let index: usize = name.parse().ok()?;
    (index.to_string() == name).then_some(index)
}
