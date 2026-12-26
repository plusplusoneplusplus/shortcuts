//! `ServerService.GetServer`.
//!
//! From here: the name, the features, the config file and its revision, the
//! usage limit setting, the number of chats, what a wipe would delete
//! (`data_stats`) and the voice status. Node's `server-info` query (coc's
//! `server/rpc/server-info-front.ts`) has what only that process knows: its
//! version, identity, start, methods, dashboard, address and background
//! commands.
//!
//! `data_stats` has the counts of `storage_snapshot::wipe_plan`, backend
//! `sqlite`, and the chat database's path when that file exists. A failure to
//! list the data folder is an error.

use std::path::Path;

use coc_api::v1::{DataStats, GetServerRequest, GetServerResponse, Server, ServerDataStats};
use coc_native_core::forge_skills::node_path::join;
use coc_native_core::ralph::json::Js;
use coc_native_core::remote_servers::identity::short_host_name;
use coc_native_core::shared_helpers;
use coc_native_core::sqlite::process_reads::ProcessFilter;
use coc_native_core::sqlite::Database;
use coc_native_core::storage_snapshot::wipe_plan::{WipePlan, WipeSummary};
use coc_native_core::store::process::count_processes;
use serde_json::json;

use super::project_service::not_open;
use super::{failed, node_query_failed, Answer, Code, ConnectError, Registry, ServiceContext};
use crate::chat_database::ChatDatabase;
use crate::json;
use crate::live_config::{LiveConfig, Snapshot, NOT_OPEN};
use crate::rpc::{self, Upstream};
use crate::voice::Voice;

pub const GET_SERVER: &str = "coc.v1.ServerService/GetServer";
pub fn register(registry: &mut Registry, context: &ServiceContext) {
    let stores = &context.stores;
    let parts = stores.settings.clone().zip(stores.chats.clone());
    let Some((live, chats)) = parts else { return };
    let info = ServerInfo { node: context.node.clone(), live, chats, voice: stores.voice.clone() };
    registry.register_unary(GET_SERVER, move |request| info.clone().get(request));
}

#[derive(Clone)]
struct ServerInfo {
    node: Upstream,
    live: LiveConfig,
    chats: ChatDatabase,
    voice: Option<Voice>,
}

impl ServerInfo {
    async fn get(self, request: GetServerRequest) -> Result<GetServerResponse, Answer> {
        let paths = request.read_mask.unwrap_or_default().paths;
        let wants = |path: &str| paths.iter().any(|named| named == path);
        let what = "asking Node about the server";
        let known = rpc::query(&self.node, "server-info", &json!({}))
            .await
            .map_err(|error| node_query_failed(what, error))?;
        let server: Server = json::decode(known.to_string().as_bytes())
            .map_err(|error| failed(what, error))?;
        let snapshot = self.live.snapshot().ok_or_else(settings_not_open)?;
        let mut server = with_config(server, &snapshot, &coc_base::logging::hostname());
        server.config_file_path = self.live.path().ok_or_else(settings_not_open)?;
        let database = self.chats.get().ok_or_else(not_open)?;
        if wants("data_stats") {
            server.data_stats = Some(data_stats(&self.chats, database.clone()).await?);
        }
        let count = move || count_processes(&database, &ProcessFilter::default());
        let count = tokio::task::spawn_blocking(count).await;
        server.chat_count = count
            .map_err(|error| error.to_string())
            .and_then(|count| count.map_err(|error| error.to_string()))
            .map_err(|error| failed("counting the chats", error))?;
        if let Some(voice) = self.voice.filter(|_| wants("voice")) {
            let config = snapshot.config.prop("voice");
            let status = voice.status_with(server.data_dir.clone(), &config).await?;
            server.voice = Some(status);
        }
        Ok(GetServerResponse { server: Some(server) })
    }
}

/// What a wipe would delete now, and where the chats are.
async fn data_stats(chats: &ChatDatabase, database: Database) -> Result<ServerDataStats, Answer> {
    let data_dir = chats.data_dir().ok_or_else(not_open)?;
    let data_dir = data_dir.to_string_lossy().into_owned();
    let postgres = database.is_postgres();
    let count = move || {
        let summary = WipePlan::read(&data_dir)?.summary(&database);
        let db_path = join(&[&data_dir, "processes.db"]);
        let db_path = if Path::new(&db_path).exists() { db_path } else { String::new() };
        Ok(ServerDataStats {
            stats: Some(wipe_stats(summary)),
            backend: if postgres { "postgres" } else { "sqlite" }.to_owned(),
            db_path,
        })
    };
    let counted = tokio::task::spawn_blocking(count).await;
    counted
        .map_err(|error| error.to_string())
        .and_then(|counted| counted)
        .map_err(|error| failed("counting what a wipe would delete", error))
}

/// The counts of a wipe as the API says them.
pub(crate) fn wipe_stats(summary: WipeSummary) -> DataStats {
    DataStats {
        processes: summary.processes,
        workspaces: summary.workspaces,
        queues: summary.queues,
        schedules: summary.schedules,
        git_ops: summary.git_ops,
        repo_preferences: summary.repo_preferences,
        preferences: summary.preferences,
        preserved_files: summary.preserved_files,
        errors: summary.errors,
    }
}

fn settings_not_open() -> Answer {
    ConnectError::new(Code::Unavailable, NOT_OPEN).into()
}

/// The fields the live config decides.
fn with_config(server: Server, snapshot: &Snapshot, host: &str) -> Server {
    let config = &snapshot.config;
    let mut features = features(config);
    features.set("batchReadsGzip", Js::Bool(true));
    let retry = config.prop("chat").prop("usageLimitAutoRetry");
    Server {
        name: server_name(config, host),
        usage_limit_auto_retry: retry.is_nullish() || retry.truthy(),
        features: Some(json::json_struct(&features)),
        config_revision: snapshot.revision,
        ..server
    }
}

/// What this server is called: the name in the settings, or the computer's.
pub fn server_name(config: &Js, host: &str) -> String {
    let name = Some(config.prop("serve").prop("serverName")).filter(Js::truthy);
    name.map_or_else(|| short_host_name(host).to_owned(), |name| name.js_string())
}

/// The dashboard's feature flags and what this server can do, like
/// `buildRuntimeFeatures` in coc's `server/config/runtime-config-handler.ts`.
pub fn features(config: &Js) -> Js {
    let text = config.stringify().unwrap_or_default();
    let config_value = serde_json::from_str(&text).unwrap_or_default();
    let mut features = Js::from_value(&shared_helpers::runtime_flags(&config_value));
    let lookup = config.prop("features").prop("gitCommitLookup");
    let lookup = if lookup.is_nullish() { Js::Bool(false) } else { lookup };
    features.set("gitCommitLookupEnabled", lookup);
    features.set("chatHistoryPagingEnabled", Js::Bool(true));
    features
}

#[cfg(test)]
mod tests {
    use super::*;
    use coc_native_core::config_file;

    fn named(file: &str) -> Server {
        let file = config_file::parse(file, "f").unwrap().config;
        with_config(Server::default(), &Snapshot::of(file.as_ref(), 3), "box.local")
    }

    #[test]
    fn the_config_names_the_server_and_its_features() {
        let plain = named("");
        assert_eq!((&*plain.name, plain.config_revision), ("box", 3));
        assert!(plain.usage_limit_auto_retry);
        let features = json::struct_json(&plain.features.unwrap());
        assert_eq!(features.prop("chatHistoryPagingEnabled"), Js::Bool(true));
        assert_eq!(features.prop("batchReadsGzip"), Js::Bool(true));

        let set = named(
            "serve:\n  serverName: Lab\nchat:\n  usageLimitAutoRetry: false\nterminal:\n  enabled: false\n",
        );
        assert_eq!((&*set.name, set.usage_limit_auto_retry), ("Lab", false));
        let features = json::struct_json(&set.features.unwrap());
        assert_eq!(features.prop("terminalEnabled"), Js::Bool(false));
    }
}
