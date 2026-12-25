//! Whether this machine has the Node.js that JavaScript servers and canvas
//! extensions run on.

use super::toolchain::on_path;
use super::{DefinitionView, PreparedRuntime, Probe, RuntimeContext, RuntimeHost};

/// Where people get Node.js.
const HOMEPAGE: &str = "https://nodejs.org";

/// `node_path` is a program here: a path to one, or a name on PATH.
pub(crate) fn has_node(ctx: &RuntimeContext, host: &dyn RuntimeHost) -> Probe<bool> {
    if ctx.platform_path().basename(&ctx.node_path) != ctx.node_path {
        return host.is_executable(&ctx.node_path);
    }
    Ok(on_path(&ctx.node_path, ctx, host)?.is_some())
}

/// What a person reads when `what` can't run without Node.js.
pub fn needs_node(what: &str) -> String {
    format!(
        "{what} needs Node.js, which was not found on this machine. Install it from {HOMEPAGE}, then try again."
    )
}

/// Has `runtime` say that Node.js is what it can't start without, when it runs
/// on Node.js and this machine has none.
pub fn explain_missing_node(
    definition: &DefinitionView,
    runtime: &mut PreparedRuntime,
    ctx: &RuntimeContext,
    host: &dyn RuntimeHost,
) -> Probe<()> {
    // A server that was not found keeps the definition's command.
    let missing =
        matches!(runtime.adapter, "typescript" | "python") && runtime.command == definition.command;
    if (missing || runtime.command == ctx.node_path) && !has_node(ctx, host)? {
        let server = format!("The {} language server", definition.display_name());
        runtime.notes = Some(vec![needs_node(&server)]);
        runtime.recovery_command = install_command(&ctx.platform);
        runtime.command_label.clone_from(&ctx.node_path);
    }
    Ok(())
}

/// The command that installs Node.js, where a machine of `platform` has one.
fn install_command(platform: &str) -> Option<String> {
    match platform {
        "darwin" => Some("brew install node".to_owned()),
        "win32" => Some("winget install OpenJS.NodeJS.LTS".to_owned()),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    use super::*;
    use crate::language_servers::built_in_definitions;
    use crate::language_servers::host::HostFacts;
    use crate::language_servers::runtimes::prepare_runtime;

    fn write(file: &Path) -> String {
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, "").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(file, fs::Permissions::from_mode(0o755)).unwrap();
        }
        file.to_string_lossy().into_owned()
    }

    /// How the preset `id` starts on a machine whose PATH is `dir/bin`.
    fn prepare(dir: &Path, id: &str, facts: &HostFacts) -> PreparedRuntime {
        let preset = built_in_definitions()
            .iter()
            .find(|preset| preset.parse::<String>("id").as_deref() == Some(id))
            .unwrap();
        let mut definition: serde_json::Value = serde_json::to_value(preset).unwrap();
        definition["builtIn"] = true.into();
        let env = [("PATH".to_owned(), dir.join("bin").to_string_lossy().into_owned())];
        let ctx = facts.context(&dir.join("data").to_string_lossy(), None, Some(&env));
        let root = dir.join("repo").to_string_lossy().into_owned();
        let definition: DefinitionView = serde_json::from_value(definition).unwrap();
        let mut runtime = prepare_runtime(&definition, &root, &ctx, facts).unwrap().unwrap();
        explain_missing_node(&definition, &mut runtime, &ctx, facts).unwrap();
        runtime
    }

    #[test]
    fn servers_that_run_on_node_say_when_it_is_missing() {
        let dir = tempfile::tempdir().unwrap();
        let shipped = |file: &str| write(&dir.path().join("node_modules").join(file));
        let bundled = ["typescript-language-server/lib/cli.mjs", "pyright/langserver.index.js"]
            .map(|file| (file.to_owned(), shipped(file)));
        let mut facts = HostFacts { node_path: "node".into(), ..HostFacts::default() };
        for ship in [false, true] {
            if ship {
                facts.bundled = bundled.clone().into();
            }
            for id in ["typescript", "python"] {
                let runtime = prepare(dir.path(), id, &facts);
                assert_eq!(runtime.command_label, "node");
                let notes = runtime.notes.unwrap().join(" ");
                assert!(notes.contains("language server needs Node.js"), "{notes}");
                assert!(notes.contains(HOMEPAGE), "{notes}");
                assert_eq!(runtime.recovery_command.is_some(), !cfg!(target_os = "linux"));
            }
        }
        // One that does not run on Node.js says nothing of it.
        let notes = prepare(dir.path(), "go", &facts).notes.unwrap().join(" ");
        assert!(!notes.contains("Node.js"), "{notes}");

        let name = if cfg!(windows) { "bin/node.exe" } else { "bin/node" };
        let program = write(&dir.path().join(name));
        for node in ["node", &program] {
            facts.node_path = node.to_owned();
            for id in ["typescript", "python"] {
                let runtime = prepare(dir.path(), id, &facts);
                assert_eq!(runtime.command, node);
                assert!(runtime.notes.is_none_or(|notes| notes.is_empty()));
                assert!(runtime.recovery_command.is_none());
            }
        }
        facts.node_path = dir.path().join("gone").to_string_lossy().into_owned();
        assert!(prepare(dir.path(), "python", &facts).notes.is_some());
    }

    #[test]
    fn starts_the_servers_coc_installed() {
        let dir = tempfile::tempdir().unwrap();
        let facts = HostFacts { node_path: "node".into(), ..HostFacts::default() };
        let folder = dir.path().join("data").join("language-servers");
        for (id, file) in [
            ("typescript", ["typescript-language-server", "lib", "cli.mjs"].as_slice()),
            ("python", &["pyright", "langserver.index.js"]),
        ] {
            let mut path = folder.join(id).join("node_modules");
            path.extend(file);
            let server = write(&path);
            let runtime = prepare(dir.path(), id, &facts);
            assert_eq!((runtime.command.as_str(), &runtime.args[0]), ("node", &server));
            assert!(runtime.runtime_label.starts_with("Server: installed by CoC"));
        }
    }
}
