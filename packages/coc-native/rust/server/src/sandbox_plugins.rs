//! The plugins and Global skills that a sandbox of another server came with
//! (coc's `server/sandboxes/sandbox-plugins.ts`), for the settings
//! (`services::extension_service`) and, when no Node server runs
//! ([`crate::own_answers`]), for the chats. Such a sandbox's chats have these and
//! none of this server's own.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex, PoisonError};

use coc_native_core::llm_tools::{Host, HostFuture, ToolError};
use coc_native_core::plugins::spec::GLOBAL_SKILLS_PLUGIN_ID;
use coc_native_core::plugins::state::{is_enabled, read_state};
use coc_native_core::ralph::json::Js;
use coc_native_core::sandboxes::run;
use coc_native_core::transcripts::json::Json;
use serde_json::json;

use crate::credentials::{AccountScope, TokenStoreScope};
use crate::queue_place::SANDBOX_PREFIX;
use crate::services::plugin_store::Plugins;
use crate::services::sandbox_messages::items;
use crate::services::sandbox_service::blocking;
use crate::turn_end::to_value;

type Gate = Arc<tokio::sync::Mutex<()>>;

/// By data folder and sandbox: only one at a time unpacks what it came with.
static PREPARING: LazyLock<Mutex<HashMap<(String, String), Gate>>> = LazyLock::new(Mutex::default);

#[derive(Clone)]
pub struct SandboxPlugins {
    data_dir: String,
}

impl SandboxPlugins {
    pub fn new(data_dir: &str) -> Self {
        Self { data_dir: data_dir.to_owned() }
    }

    /// What the sandbox behind `workspace` came with and is on in `chat`:
    /// `{globalEnabled, globalDisabledSkills, globalSkillsDir, plugins}` with the
    /// `dir`, `manifest` and `hasSkills` of each plugin. `None` when it came with
    /// nothing, and for any other repo.
    pub async fn enabled(&self, workspace: &str, chat: &str) -> Result<Option<Js>, String> {
        let Some(mut found) = self.prepared(workspace).await? else { return Ok(None) };
        let root = Path::new(&self.data_dir).join("plugins");
        let state = blocking(move || Ok(read_state(&root.to_string_lossy()))).await?;
        let enablement = state.get("enablement").unwrap_or(&Json::Null);
        // This server's own choice for all its chats is not the sandbox's.
        let scopes = ["chats", "projects"]
            .map(|scope| (scope.to_owned(), enablement.get(scope).cloned().unwrap_or(Json::Null)));
        let scopes = Json::Obj(scopes.into_iter().collect());
        let on = |id: &str| is_enabled(&scopes, id, Some(workspace), Some(chat));
        let global = found.prop("globalEnabled").truthy() && on(GLOBAL_SKILLS_PLUGIN_ID);
        found.set("globalEnabled", Js::Bool(global));
        let plugins = found.prop("plugins");
        let plugins = items(&plugins).iter().filter(|plugin| on(&plugin.prop("id").js_string()));
        let plugins = plugins.cloned().collect();
        found.set("plugins", Js::Arr(plugins));
        Ok(Some(found))
    }

    /// Everything it came with, unpacked the first time, in the same form.
    pub async fn prepared(&self, workspace: &str) -> Result<Option<Js>, String> {
        if !workspace.starts_with(SANDBOX_PREFIX) {
            return Ok(None);
        }
        let gate = {
            let mut gates = PREPARING.lock().unwrap_or_else(PoisonError::into_inner);
            gates.retain(|_, gate| Arc::strong_count(gate) > 1);
            gates.entry((self.data_dir.clone(), workspace.to_owned())).or_default().clone()
        };
        let _alone = gate.lock().await;
        let args = Js::obj(vec![
            ("dataDir", Js::str(&self.data_dir)),
            ("workspaceId", Js::str(workspace)),
        ]);
        let downloads = Downloads { data_dir: self.data_dir.clone() };
        let prepared = run("plugins.prepare", &args, &Js::obj(vec![]), &downloads).await;
        let prepared = prepared.map_err(|error| error.message)?;
        Ok(Some(prepared).filter(|found| !found.is_nullish()))
    }
}

/// Gets the plugins that were named by their GitHub repo, as the account
/// connected here for it.
struct Downloads {
    data_dir: String,
}

impl Host for Downloads {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
        Box::pin(async move {
            if op != "plugins.download" {
                return Err(ToolError::new(format!("no host operation {op} here")));
            }
            let part = |at: usize| to_value(args.get(at).unwrap_or(&Js::Null));
            let args = json!({ "source": part(0), "dir": part(1) });
            let data_dir = Path::new(&self.data_dir).to_path_buf();
            let runtime = tokio::runtime::Handle::current();
            let done = blocking(move || {
                let token_store = TokenStoreScope::of(&data_dir).map_err(|e| e.to_string())?;
                let shown = |path: &Path| path.to_string_lossy().into_owned();
                let plugins = Plugins {
                    root: shown(&data_dir.join("plugins")),
                    cwd: shown(&std::env::current_dir().unwrap_or_default()),
                    home: shown(&coc_base::paths::home_dir().unwrap_or_default()),
                    scope: AccountScope { data_dir, token_store, context: None },
                };
                plugins.run_here(&runtime, "download", &args).map_err(|error| error.message)
            });
            done.await.map(|_| Js::Undef).map_err(ToolError::new)
        })
    }
}
