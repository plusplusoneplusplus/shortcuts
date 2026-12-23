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
//! Left to Node, and why:
//! - `GetServer`: most of its fields are live Node state.
//! - `BatchReads`: split by `batch.rs`, which runs the reads registered here.
//! - `ListRemoteServers`, `GetRemoteServer`: the list joins the saved servers
//!   with each connection's live state, kept in Node's memory, and starts
//!   Node's background health probes; `GetRemoteServer` connects the tunnel
//!   or SSH forward and asks the remote server for its health now. Only Node
//!   can do either, so asking Node for it would be the whole answer.
//! - `ListTerminals`: the terminal sessions and their PTYs live in Node.
//! - `ListDevices`: paired phones are auth-sdk's pairing store, opened by the
//!   SDK addon in Node, and the call is refused to phones by Node's phone gate.
//! - Every method that changes something, the streams, voice and delegation.

use coc_api::v1::{ListTokenUsageRequest, ListTurnPerformanceRequest};

use super::server_stats::{self, Answered, TurnQuery};
use super::{failed, Answer, Registry, ServiceContext};

pub const SERVICE: &str = "ServerService";
pub const LIST_TOKEN_USAGE: &str = "coc.v1.ServerService/ListTokenUsage";
pub const LIST_TURN_PERFORMANCE: &str = "coc.v1.ServerService/ListTurnPerformance";

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    // Without the chat database every method here is Node's.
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
