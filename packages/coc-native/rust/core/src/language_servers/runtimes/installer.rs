//! One-click installs of toolchain servers into `<dataDir>/language-servers/<id>/`:
//! each package manager's fixed argument vector, the folders discovery
//! searches afterwards, and the texts an install reports. Running the
//! process stays with the caller.

use serde::Serialize;

use super::java;
use super::terraform;
use super::toolchain::on_path;
use super::{Probe, RuntimeContext, RuntimeHost};

/// Folder under the CoC data dir that holds installed servers.
pub const MANAGED_SERVERS_DIR: &str = "language-servers";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Npm,
    Go,
    Dotnet,
    Gem,
    /// A release archive CoC downloads itself, run on the host's Java.
    Download,
    /// A release archive CoC downloads itself, holding a server for this
    /// platform that needs nothing else.
    Binary,
}

impl Kind {
    /// The package manager that installs it; `None` for a download.
    fn tool(self) -> Option<&'static str> {
        match self {
            Kind::Npm => Some("npm"),
            Kind::Go => Some("go"),
            Kind::Dotnet => Some("dotnet"),
            Kind::Gem => Some("gem"),
            Kind::Download | Kind::Binary => None,
        }
    }
}

/// Roslyn's language server publishes prereleases only, whose command line
/// may change between them.
const ROSLYN_VERSION: &str = "5.13.0-1.26514.10";

/// Definitions CoC can install and their packages, in preset order.
const INSTALLERS: [(&str, Kind, &[&str]); 10] = [
    // TypeScript 7 has no `tsserver`, which the server drives.
    ("typescript", Kind::Npm, &["typescript-language-server", "typescript@5"]),
    ("python", Kind::Npm, &["pyright"]),
    ("go", Kind::Go, &["golang.org/x/tools/gopls@latest"]),
    ("csharp", Kind::Dotnet, &["roslyn-language-server"]),
    ("java", Kind::Download, &[java::ARCHIVE_URL]),
    ("ruby", Kind::Gem, &["ruby-lsp"]),
    ("php", Kind::Npm, &["intelephense"]),
    ("shell", Kind::Npm, &["bash-language-server"]),
    ("yaml", Kind::Npm, &["yaml-language-server"]),
    ("terraform", Kind::Binary, &["terraform-ls"]),
];

fn spec(definition_id: &str) -> Option<(Kind, &'static [&'static str])> {
    INSTALLERS
        .iter()
        .find(|(id, _, _)| *id == definition_id)
        .map(|(_, kind, packages)| (*kind, *packages))
}

/// The process that installs a server: `env_add` is layered over the
/// caller's environment (`{ ...env, ...envAdd }`).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallCommand {
    pub command: String,
    pub args: Vec<String>,
    pub env_add: Vec<(String, String)>,
}

/// What installing a definition takes.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum InstallPlan {
    Unsupported {
        message: String,
    },
    MissingTool {
        message: String,
    },
    /// Unpack the archive at `url` into `root` with
    /// [`crate::language_servers::archive_install`].
    Download {
        root: String,
        url: &'static str,
        sha256: &'static str,
    },
    #[serde(rename_all = "camelCase")]
    Run {
        root: String,
        bin_dir: String,
        command: InstallCommand,
    },
}

/// The folder a definition's managed install lives in.
pub fn managed_server_root(ctx: &RuntimeContext, data_dir: &str, definition_id: &str) -> String {
    ctx.host_path().join(&[data_dir, MANAGED_SERVERS_DIR, definition_id])
}

/// Folders holding a managed install's executables; empty when CoC cannot
/// install the definition.
pub fn managed_server_dirs(
    ctx: &RuntimeContext,
    data_dir: &str,
    definition_id: &str,
) -> Vec<String> {
    let Some((kind, _)) = spec(definition_id) else {
        return Vec::new();
    };
    let path_api = ctx.host_path();
    let root = managed_server_root(ctx, data_dir, definition_id);
    match kind {
        Kind::Npm => vec![path_api.join(&[&root, "node_modules", ".bin"]), root],
        // Not on a search path: `java` starts the archive's jar itself.
        Kind::Download => Vec::new(),
        Kind::Binary => vec![root],
        _ => vec![path_api.join(&[&root, "bin"])],
    }
}

/// The npm package installed for a definition, when it is npm-distributed.
pub fn managed_npm_package(definition_id: &str) -> Option<&'static str> {
    spec(definition_id).filter(|(kind, _)| *kind == Kind::Npm).map(|(_, packages)| packages[0])
}

/// Ids CoC can install on this host right now.
pub fn installable_definition_ids(
    ctx: &RuntimeContext,
    host: &dyn RuntimeHost,
) -> Probe<Vec<String>> {
    let mut ids = Vec::new();
    for (id, kind, _) in INSTALLERS {
        let installable = match kind {
            Kind::Download => java::find_java(ctx, host)?.is_some(),
            Kind::Binary => binary_release(ctx).is_some(),
            _ => build_install_command(id, "/", ctx, host)?.is_some(),
        };
        if installable {
            ids.push(id.to_owned());
        }
    }
    Ok(ids)
}

/// The process that installs `definition_id` into `root`, or `None` when
/// there is no installer or its package manager is missing.
pub fn build_install_command(
    definition_id: &str,
    root: &str,
    ctx: &RuntimeContext,
    host: &dyn RuntimeHost,
) -> Probe<Option<InstallCommand>> {
    let Some((kind, packages)) = spec(definition_id) else {
        return Ok(None);
    };
    let Some(tool) = kind.tool() else {
        return Ok(None);
    };
    let Some(tool) = on_path(tool, ctx, host)? else {
        return Ok(None);
    };
    let path_api = ctx.platform_path();
    let bin = path_api.join(&[root, "bin"]);
    let owned = |items: &[&str]| items.iter().map(|item| (*item).to_owned()).collect::<Vec<_>>();
    let shim = ctx.win32() && is_cmd_shim(&tool);
    Ok(match kind {
        Kind::Npm => {
            let mut args =
                owned(&["install", "--prefix", root, "--no-save", "--no-audit", "--no-fund"]);
            args.extend(owned(packages));
            if shim {
                // npm.cmd cannot run without a shell; its own CLI script can.
                let cli = path_api.join(&[
                    &path_api.dirname(&tool),
                    "node_modules",
                    "npm",
                    "bin",
                    "npm-cli.js",
                ]);
                if !host.exists(&cli)? {
                    return Ok(None);
                }
                Some(InstallCommand {
                    command: ctx.node_path.clone(),
                    args: std::iter::once(cli).chain(args).collect(),
                    env_add: Vec::new(),
                })
            } else {
                Some(InstallCommand { command: tool, args, env_add: Vec::new() })
            }
        }
        Kind::Go => Some(InstallCommand {
            command: tool,
            args: owned(&["install", packages[0]]),
            env_add: vec![("GOBIN".to_owned(), bin)],
        }),
        Kind::Dotnet => Some(InstallCommand {
            command: tool,
            args: owned(&[
                "tool",
                "install",
                "--tool-path",
                &bin,
                packages[0],
                "--version",
                ROSLYN_VERSION,
            ]),
            env_add: vec![("DOTNET_CLI_TELEMETRY_OPTOUT".to_owned(), "1".to_owned())],
        }),
        Kind::Gem if shim => None,
        Kind::Download | Kind::Binary => None,
        Kind::Gem => Some(InstallCommand {
            command: tool,
            args: owned(&[
                "install",
                "--install-dir",
                root,
                "--bindir",
                &bin,
                "--no-document",
                packages[0],
            ]),
            env_add: gem_env(root),
        }),
    })
}

/// The URL and SHA-256 of the archive for this machine.
fn binary_release(ctx: &RuntimeContext) -> Option<(&'static str, &'static str)> {
    terraform::release(&ctx.platform, std::env::consts::ARCH)
}

/// Points RubyGems at CoC's own folder: to install into it, and to start the
/// server, whose launcher looks its gem up there and which installs a few
/// helper gems on its first start.
pub(super) fn gem_env(root: &str) -> Vec<(String, String)> {
    vec![("GEM_HOME".to_owned(), root.to_owned())]
}

/// What `installLanguageServer` does before it runs anything.
pub fn plan_install(
    data_dir: &str,
    definition_id: &str,
    ctx: &RuntimeContext,
    host: &dyn RuntimeHost,
) -> Probe<InstallPlan> {
    let Some((kind, _)) = spec(definition_id) else {
        return Ok(InstallPlan::Unsupported {
            message: "CoC cannot install this language server.".to_owned(),
        });
    };
    let root = managed_server_root(ctx, data_dir, definition_id);
    if kind == Kind::Download {
        return Ok(if java::find_java(ctx, host)?.is_some() {
            InstallPlan::Download { root, url: java::ARCHIVE_URL, sha256: java::ARCHIVE_SHA256 }
        } else {
            InstallPlan::MissingTool { message: java::MISSING_JAVA.to_owned() }
        });
    }
    if kind == Kind::Binary {
        return Ok(match binary_release(ctx) {
            Some((url, sha256)) => InstallPlan::Download { root, url, sha256 },
            None => InstallPlan::Unsupported {
                message: "This language server is not published for this machine.".to_owned(),
            },
        });
    }
    let Some(command) = build_install_command(definition_id, &root, ctx, host)? else {
        return Ok(InstallPlan::MissingTool {
            message: format!(
                "Installing needs {}, which was not found on this machine.",
                kind.tool().unwrap_or_default()
            ),
        });
    };
    let bin_dir = ctx.host_path().join(&[&root, "bin"]);
    Ok(InstallPlan::Run { root, bin_dir, command })
}

/// The message for an install that did not exit 0: the head, then the last
/// five lines of its output. `code` is `None` when it timed out or was
/// stopped.
pub fn install_failure_message(code: Option<f64>, output: &str) -> String {
    let trimmed = crate::transcripts::js_trim(output);
    let lines: Vec<&str> =
        trimmed.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)).collect();
    let tail = lines[lines.len().saturating_sub(5)..].join("\n");
    let head = match code {
        None => "Install timed out or was stopped".to_owned(),
        Some(code) => {
            let mut text = String::new();
            crate::transcripts::json::write_js_number(&mut text, code);
            format!("Install exited with code {text}")
        }
    };
    if tail.is_empty() {
        head
    } else {
        format!("{head}:\n{tail}")
    }
}

/// `/\.(cmd|bat)$/i`.
pub(crate) fn is_cmd_shim(file: &str) -> bool {
    let lower = file.to_ascii_lowercase();
    lower.ends_with(".cmd") || lower.ends_with(".bat")
}
