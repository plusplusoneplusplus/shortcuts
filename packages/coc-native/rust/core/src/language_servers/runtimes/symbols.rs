//! `coc-symbols-lsp`, the symbol index server CoC ships, pointed at this
//! workspace's index with `--database`.

use super::{truthy, DefinitionView, Probe, Runtime, RuntimeContext, RuntimeHost};

/// File name of the index, shared with the build that produced it.
pub const SYMBOL_INDEX_FILE_NAME: &str = "symbol-index.sqlite";

/// Safe command a user may run to produce the missing binary.
pub const SYMBOLS_LSP_BUILD_COMMAND: &str = "npm run build:native -w packages/coc-native";

/// `<dataDir>/repos/<workspaceId>/symbol-index.sqlite`.
pub fn index_database_path(ctx: &RuntimeContext, data_dir: &str, workspace_id: &str) -> String {
    ctx.host_path().join(&[data_dir, "repos", workspace_id, SYMBOL_INDEX_FILE_NAME])
}

pub fn resolve(
    definition: &DefinitionView,
    ctx: &RuntimeContext,
    host: &dyn RuntimeHost,
) -> Probe<Runtime> {
    let Some(binary) = truthy(host.resolve_symbols_binary()?) else {
        return Ok(Runtime {
            command: definition.command.clone(),
            args: definition.args.clone(),
            origin: "unavailable",
            label: "Server: unavailable".to_owned(),
            notes: Some(vec![
                "The bundled symbol index server was not built for this platform.".to_owned()
            ]),
            recovery_command: Some(SYMBOLS_LSP_BUILD_COMMAND.to_owned()),
        });
    };
    // Ours first, so a workspace that repointed `args` still wins: the
    // server takes the last `--database` it is given.
    let mut args = Vec::new();
    let data_dir = ctx.data_dir.as_deref().filter(|d| !d.is_empty());
    let workspace_id = ctx.workspace_id.as_deref().filter(|w| !w.is_empty());
    if let (Some(data_dir), Some(workspace_id)) = (data_dir, workspace_id) {
        args.push("--database".to_owned());
        args.push(index_database_path(ctx, data_dir, workspace_id));
    }
    args.extend(definition.args.iter().cloned());
    Ok(Runtime {
        command: binary,
        args,
        origin: "bundled",
        label: "Server: bundled with CoC".to_owned(),
        notes: None,
        recovery_command: None,
    })
}
