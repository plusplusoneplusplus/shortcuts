//! `coc.v1.ServerService`, which only this front answers, but for the methods
//! that pair phones: `ListTokenUsage` and `ListTurnPerformance`, the usage
//! aggregates, are read from the chat database. Any database error is answered
//! with `failed`. The reading and the encoding are in `server_stats`.
//!
//! `GetServer` is in `server_info`, the remote servers with `TransferCommits`
//! in `remote_servers`, `WatchLogs` in `server_logs`, the terminals in
//! `terminals` and voice in `voice`.
//!
//! `WipeData`, and the export and import of all data, are in `data_transfer`.
//!
//! `RestartServer` asks the serve loop to build first (`serve_loop`). Without
//! one Node's `restart` query notes the runs that the restart cuts off, whose
//! queue and turns it has, and ends that server with the restart code, which
//! this process passes on.
//!
//! Left to Node:
//! - The device methods, unless this process owns the paired phones
//!   (`pairings`, `COC_STORE_OWNER_PAIRINGS=server`).
//! - `BatchReads` of a caller Node lets in: it is split there. The others are
//!   split by `batch.rs`.

use coc_base::store_owner::StoreId;
use coc_api::v1::{
    ListTokenUsageRequest, ListTurnPerformanceRequest, RestartServerRequest, RestartServerResponse,
};
use serde_json::json;

use super::project_service::not_open;
use super::server_stats::{self, Answered, TurnQuery};
use super::{failed, node_query_failed, server_info, Answer, Registry, ServiceContext};
use crate::{
    data_transfer, pairings, remote_servers, rpc, serve_loop, server_logs, terminals, voice,
};

pub const SERVICE: &str = "ServerService";
/// The start refuses this service without them.
pub const STORES: &[StoreId] = &[StoreId::Sqlite, StoreId::Settings, StoreId::RemoteServers];
pub const LIST_TOKEN_USAGE: &str = "coc.v1.ServerService/ListTokenUsage";
pub const LIST_TURN_PERFORMANCE: &str = "coc.v1.ServerService/ListTurnPerformance";
pub const RESTART_SERVER: &str = "coc.v1.ServerService/RestartServer";

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    server_info::register(registry, context);
    data_transfer::register(registry, context);
    let node = context.node.clone();
    registry.register_unary(RESTART_SERVER, move |_: RestartServerRequest| {
        let node = node.clone();
        async move {
            if !serve_loop::ask_to_update() {
                let asked = rpc::query(&node, "restart", &json!({})).await;
                asked.map_err(|error| node_query_failed("restarting the server", error))?;
            }
            Ok::<_, Answer>(RestartServerResponse {})
        }
    });
    if let Some(pairings) = &context.stores.pairings {
        pairings::register(registry, &context.node, pairings);
    }
    if let Some(voice) = &context.stores.voice {
        voice::register(registry, &context.node, voice, context.stores.transforms.clone());
    }
    if let Some(terminals) = &context.stores.terminals {
        terminals::register(registry, terminals);
    }
    if let Some(servers) = &context.stores.remote_servers {
        remote_servers::register(registry, servers);
    }
    if let Some(logs) = &context.stores.logs {
        server_logs::register(registry, logs);
    }
    let Some(chats) = context.stores.chats.clone() else { return };
    let of = chats.clone();
    registry.register_encoded(LIST_TOKEN_USAGE, move |codec, request: ListTokenUsageRequest| {
        let database = of.get();
        async move {
            let database = database.ok_or_else(not_open)?;
            let ListTokenUsageRequest { days, time_zone } = request;
            let read = move || server_stats::token_usage(&database, days, &time_zone);
            Ok(blocking("reading the token usage", read).await?.encode(codec))
        }
    });
    registry.register_encoded(
        LIST_TURN_PERFORMANCE,
        move |codec, request: ListTurnPerformanceRequest| {
            let database = chats.get();
            async move {
                let database = database.ok_or_else(not_open)?;
                let dims = server_stats::group_by(&request.group_by)?;
                let read = move || {
                    let query = TurnQuery {
                        days: request.days,
                        first_turn_only: request.first_turn_only,
                        chat_id: &request.chat_id,
                    };
                    server_stats::turn_performance(&database, &query, &dims)
                };
                Ok(blocking("reading the turn performance", read).await?.encode(codec))
            }
        },
    );
}

/// A database read off the async threads.
async fn blocking(
    what: &'static str,
    read: impl FnOnce() -> Result<Answered, Answer> + Send + 'static,
) -> Result<Answered, Answer> {
    tokio::task::spawn_blocking(read).await.map_err(|error| failed(what, error))?
}
