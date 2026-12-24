//! `coc.v1.ServerService` reads answered by this front, with
//! `COC_SERVICE_OWNER_SERVER_SERVICE=server`: `ListTokenUsage` and
//! `ListTurnPerformance`, the usage aggregates, read from the chat database
//! (`processes.db`) it owns (`Stores.chats`, `COC_STORE_OWNER_SQLITE=server`).
//! While that store is Node's, or before Node has opened it (`sqlite/open`),
//! both are left to Node. Any database error is answered with `failed`. The
//! reading and the encoding are in `server_stats`.
//!
//! The Node implementation is coc's `server/rpc/server-service.ts` over
//! `server/admin/stats-ops.ts`. `ListTurnPerformance` checks `group_by` first,
//! with Node's `InvalidArgument` text. Every request shape is answered.
//!
//! `WipeData`, and the export and import of all data, are in `data_transfer`,
//! while this process owns the chat database, the settings and the schedules.
//!
//! `RestartServer` asks the serve loop to build first (`serve_loop`). Without
//! one Node's `restart` query notes the runs that the restart cuts off, whose
//! queue and turns it has, and ends that server with the restart code, which
//! this process passes on.
//!
//! Left to Node, and why:
//! - `GetServer`, unless this process holds the live config (`server_info`,
//!   `COC_STORE_OWNER_SETTINGS=server`).
//! - `BatchReads`: split by `batch.rs`, which runs the reads registered here.
//! - The remote server methods, unless this process owns the connections
//!   (`remote_servers`, `COC_STORE_OWNER_REMOTE_SERVERS=server`), with
//!   `TransferCommits`.
//! - `WatchLogs`, unless this process keeps the log lines (`server_logs`,
//!   `COC_STORE_OWNER_LOGS=server`).
//! - The terminal methods, unless this process owns the terminals (`terminals`,
//!   `COC_STORE_OWNER_TERMINALS=server`).
//! - `CreateDevice`, `RenewTunnelAccess` and `CreatePairing` for Dev Tunnels:
//!   see `pairings`, which has the other device methods while this process owns
//!   that store (`COC_STORE_OWNER_PAIRINGS=server`).
//! - The voice methods, unless this process owns voice (`voice`,
//!   `COC_STORE_OWNER_VOICE=server`).
//! - Every other method that changes something, and delegation.

use coc_api::v1::{
    ListTokenUsageRequest, ListTurnPerformanceRequest, RestartServerRequest, RestartServerResponse,
};
use serde_json::json;

use super::server_stats::{self, Answered, TurnQuery};
use super::{failed, node_query_failed, server_info, Answer, Registry, ServiceContext};
use crate::{
    data_transfer, pairings, remote_servers, rpc, serve_loop, server_logs, terminals, voice,
};

pub const SERVICE: &str = "ServerService";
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
    // Without the chat database the usage aggregates are Node's.
    let Some(chats) = context.stores.chats.clone() else { return };
    let of = chats.clone();
    registry.register_encoded(LIST_TOKEN_USAGE, move |codec, request: ListTokenUsageRequest| {
        let database = of.get();
        async move {
            let database = database.ok_or(Answer::Decline)?;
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
                let database = database.ok_or(Answer::Decline)?;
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
