//! `MessagingService`'s methods for the Teams channel bridge in Admin: its
//! connection, the attempts to connect, and the chat the channel is bound to.
//! The Node implementation is coc's `server/rpc/messaging-connections.ts` over
//! `server/messaging/teams-messaging-handler.ts`.
//!
//! Node still says which parts of Teams it runs (`teams-connection-parts`),
//! connects (`teams-connection-connect`: its answers go on where they stopped
//! once the channel is there), and starts a sign-in (`teams-connection-sign-in`:
//! it lists the ones that wait), which [`crate::teams_connection`] then makes.

use std::sync::Arc;

use coc_api::json::Struct;
use coc_api::v1::{
    ChannelBinding, GetChannelBindingRequest, GetChannelBindingResponse,
    GetMessagingConnectionAttemptRequest, GetMessagingConnectionAttemptResponse,
    GetMessagingConnectionResponse, ListChannelBindingChatsRequest,
    ListChannelBindingChatsResponse, ListMessagingConnectionAttemptsRequest,
    ListMessagingConnectionAttemptsResponse, MessagingProvider, StartMessagingSignInRequest,
    StartMessagingSignInResponse, UpdateChannelBindingRequest,
    UpdateChannelBindingResponse, UpdateMessagingConnectionRequest,
    UpdateMessagingConnectionResponse,
};
use coc_native_core::executors::normalize_chat_mode;
use coc_native_core::messaging::teams_state::{ChannelBinding as Saved, ChannelIdentity};
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::process_reads::{get_process_summaries, ProcessFilter};
use coc_native_core::sqlite::{self, Database, Row, Value as Column};
use coc_native_core::store::process_ops::get_workspaces_json;
use coc_native_core::store::relay::get_process_owner_row;
use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::messaging_service::{detached, invalid, Answered};
use super::{node_query_failed, Answer, Code, ConnectError, Registry};
use crate::chat_database::ChatDatabase;
use crate::chat_messages::values::text;
use crate::json::{json_struct, struct_json};
use crate::rpc::{self, Upstream};
use crate::teams_answers::bindings::BindingFailure;
use crate::teams_connection::{Refused, TeamsConnection};

pub const TEAMS: i32 = MessagingProvider::Teams as i32;
const CHATS_PER_PAGE: i64 = 100;
const ATTEMPTS_PER_PAGE: i32 = 20;
const NO_HISTORY: &str = "Teams connection history is unavailable";

/// What of Teams runs in Node.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Parts {
    /// Added to the status as it is.
    features: Map<String, Value>,
    own_commands: Option<Value>,
    reactions: Option<Value>,
}

#[derive(Clone)]
pub struct TeamsBridge(Arc<Shared>);

struct Shared {
    connection: TeamsConnection,
    chats: ChatDatabase,
    node: Upstream,
}

fn refused(code: Code, message: impl Into<String>) -> ConnectError {
    ConnectError::new(code, message)
}

fn teams_only(provider: i32) -> Answered<()> {
    if provider == TEAMS {
        return Ok(());
    }
    Err(invalid("only Teams has this"))
}

fn js_struct(value: &Value) -> Option<Struct> {
    Some(json_struct(&Js::from_value(value)))
}

/// Answer the methods that only Teams has.
pub fn register(registry: &mut Registry, bridge: &TeamsBridge) {
    macro_rules! serve {
        ($($method:literal => $handler:ident),+ $(,)?) => {$({
            let bridge = bridge.clone();
            let path = concat!("coc.v1.MessagingService/", $method);
            registry.register_unary(path, move |request| {
                let bridge = bridge.clone();
                let call = detached(async move { bridge.$handler(request).await });
                async move { call.await.map_err(Answer::Error) }
            });
        })+};
    }
    serve! {
        "StartMessagingSignIn" => start_sign_in,
        "ListMessagingConnectionAttempts" => list_attempts,
        "GetMessagingConnectionAttempt" => get_attempt,
        "GetChannelBinding" => get_binding,
        "ListChannelBindingChats" => list_chats,
        "UpdateChannelBinding" => update_binding,
    }
}

impl TeamsBridge {
    pub fn new(connection: TeamsConnection, chats: ChatDatabase, node: Upstream) -> Self {
        Self(Arc::new(Shared { connection, chats, node }))
    }

    async fn parts(&self) -> Answered<Parts> {
        let asked = rpc::query_as(&self.0.node, "teams-connection-parts", &json!({})).await;
        asked.map_err(|error| node_error("asking which parts of Teams run", error))
    }

    // The connection.

    pub async fn get_connection(self) -> Answered<GetMessagingConnectionResponse> {
        let parts = self.parts().await?;
        let mut status = self.0.connection.shown();
        if let Some(status) = status.as_object_mut() {
            status.extend(parts.features);
        }
        Ok(GetMessagingConnectionResponse {
            status: js_struct(&status),
            ic3_own_commands: parts.own_commands.as_ref().and_then(js_struct),
            reactions: parts.reactions.as_ref().and_then(js_struct),
        })
    }

    pub async fn update_connection(
        self,
        request: UpdateMessagingConnectionRequest,
    ) -> Answered<UpdateMessagingConnectionResponse> {
        let config = request.config.filter(|config| !config.fields.is_empty());
        if config.is_none() && !request.reconnect {
            return Err(invalid("Provide config fields or reconnect"));
        }
        if let Some(config) = config {
            let patch = settings_patch(&struct_json(&config))
                .ok_or_else(|| invalid("Provide a Teams configuration field"))?;
            self.0.connection.change(patch).await.map_err(|failure| match failure {
                Refused::Invalid(message) => invalid(message),
                failure => refused(Code::Internal, failure.message()),
            })?;
        }
        if request.reconnect {
            let nothing = json!({});
            let asked = rpc::query_and_wait(&self.0.node, "teams-connection-connect", &nothing);
            let answer = asked.await.map_err(|error| node_error("connecting Teams", error))?;
            if let Some(error) = answer["error"].as_str() {
                return Err(refused(Code::Internal, error));
            }
        }
        let status = js_struct(&self.0.connection.shown());
        Ok(UpdateMessagingConnectionResponse { status })
    }

    async fn start_sign_in(
        self,
        request: StartMessagingSignInRequest,
    ) -> Answered<StartMessagingSignInResponse> {
        teams_only(request.provider)?;
        let nothing = json!({});
        let asked = rpc::query_and_wait(&self.0.node, "teams-connection-sign-in", &nothing);
        let answer = asked.await.map_err(|error| node_error("starting the sign-in", error))?;
        if let Some(error) = answer["error"].as_str() {
            let code = match answer["kind"].as_str() {
                Some("unavailable") => Code::NotFound,
                Some("invalid") => Code::InvalidArgument,
                _ => Code::Internal,
            };
            return Err(refused(code, error));
        }
        Ok(StartMessagingSignInResponse { sign_in: js_struct(&answer["signIn"]) })
    }

    // The attempts to connect.

    async fn attempts(&self) -> Answered<Vec<Value>> {
        let parts = self.parts().await?;
        if parts.features.get("teamsBridgeObservabilityEnabled") != Some(&Value::Bool(true)) {
            return Err(refused(Code::NotFound, NO_HISTORY));
        }
        match self.0.connection.attempt_history().await {
            Some(Value::Array(attempts)) => Ok(attempts),
            _ => Err(refused(Code::Internal, NO_HISTORY)),
        }
    }

    async fn list_attempts(
        self,
        request: ListMessagingConnectionAttemptsRequest,
    ) -> Answered<ListMessagingConnectionAttemptsResponse> {
        teams_only(request.provider)?;
        let attempts = self.attempts().await?;
        let limit = if request.limit > 0 { request.limit } else { ATTEMPTS_PER_PAGE };
        if limit > 100 {
            return Err(invalid("Invalid Teams history pagination"));
        }
        let (offset, total) = (request.offset.max(0), attempts.len() as i32);
        let page = attempts.iter().skip(offset as usize).take(limit as usize);
        let next = offset.saturating_add(limit);
        Ok(ListMessagingConnectionAttemptsResponse {
            attempts: page.filter_map(|attempt| js_struct(&attempt_summary(attempt))).collect(),
            total,
            next_offset: if next < total { next } else { -1 },
        })
    }

    async fn get_attempt(
        self,
        request: GetMessagingConnectionAttemptRequest,
    ) -> Answered<GetMessagingConnectionAttemptResponse> {
        teams_only(request.provider)?;
        let attempts = self.attempts().await?;
        if request.id.len() != 36 || uuid::Uuid::try_parse(&request.id).is_err() {
            return Err(invalid("Invalid Teams attempt ID"));
        }
        let attempt = attempts.iter().find(|attempt| attempt["id"] == request.id);
        let attempt =
            attempt.ok_or_else(|| refused(Code::NotFound, "Teams attempt not found"))?;
        Ok(GetMessagingConnectionAttemptResponse { attempt: js_struct(&attempt_details(attempt)) })
    }

    // The chat the channel is bound to.

    fn identity(&self) -> Answered<ChannelIdentity> {
        self.0.connection.identity().ok_or_else(|| {
            let message = "Connect Teams before configuring the channel binding";
            refused(Code::FailedPrecondition, message)
        })
    }

    async fn get_binding(self, _: GetChannelBindingRequest) -> Answered<GetChannelBindingResponse> {
        let identity = self.identity()?;
        self.read_binding(&identity).await.map_err(|failure| {
            eprintln!("[teams-messaging] The channel binding was not read: {}", failure.message());
            let message = "The channel binding is unavailable. Select an existing chat.";
            refused(Code::FailedPrecondition, message)
        })
    }

    async fn read_binding(
        &self,
        identity: &ChannelIdentity,
    ) -> Result<GetChannelBindingResponse, BindingFailure> {
        let bindings = self.0.connection.bindings()?;
        let _turn = bindings.exclusive().await;
        let Some(saved) = bindings.lookup(identity)? else {
            return Ok(GetChannelBindingResponse::default());
        };
        let chat = match bindings.resolve(identity).await {
            Ok(found) => found.map(|(_, chat)| chat),
            Err(BindingFailure::Unavailable) => None,
            Err(failure) => return Err(failure),
        };
        if self.0.connection.identity().as_ref() != Some(identity) {
            return Err(BindingFailure::Failed("the Teams connection changed".into()));
        }
        let titles = chat.iter().flat_map(|chat| [chat.prop("customTitle"), chat.prop("title")]);
        let title = titles.into_iter().find_map(|title| match title {
            Js::Str(title) => Some(title.to_string()),
            _ => None,
        });
        let binding = ChannelBinding {
            title: title.unwrap_or_else(|| saved.process_id.clone()),
            repo_id: saved.workspace_id,
            chat_id: saved.process_id,
        };
        Ok(GetChannelBindingResponse { binding: Some(binding), unavailable: chat.is_none() })
    }

    async fn update_binding(
        self,
        request: UpdateChannelBindingRequest,
    ) -> Answered<UpdateChannelBindingResponse> {
        let wanted = request.binding.ok_or_else(|| invalid("Provide a workspace and chat"))?;
        let identity = self.identity()?;
        let unable = |failure: BindingFailure| {
            eprintln!("[teams-messaging] The channel was not bound: {}", failure.message());
            invalid(
                "Unable to bind this channel. Select an available Ask chat in the chosen workspace.",
            )
        };
        let is_current = || self.0.connection.identity().as_ref() == Some(&identity);
        let bindings = self.0.connection.bindings().map_err(|error| unable(error.into()))?;
        let _turn = bindings.exclusive().await;
        if !is_current() {
            return Err(unable(BindingFailure::Unavailable));
        }
        if request.expect_unbound || request.expected.is_some() {
            let expected = request.expected.filter(|_| !request.expect_unbound);
            let expected = expected.map(|expected| (expected.repo_id, expected.chat_id));
            let saved = bindings.lookup(&identity).map_err(unable)?;
            if saved.map(|saved| (saved.workspace_id, saved.process_id)) != expected {
                let message = "The channel binding changed. Reload the page before saving.";
                return Err(refused(Code::FailedPrecondition, message));
            }
        }
        let ChannelBinding { repo_id, chat_id, .. } = wanted;
        let binding = Saved {
            identity: identity.clone(),
            workspace_id: repo_id.clone(),
            process_id: chat_id.clone(),
        };
        bindings.bind(&binding, is_current).await.map_err(unable)?;
        let binding = Some(ChannelBinding { repo_id, chat_id, title: String::new() });
        Ok(UpdateChannelBindingResponse { binding })
    }

    async fn list_chats(
        self,
        request: ListChannelBindingChatsRequest,
    ) -> Answered<ListChannelBindingChatsResponse> {
        if request.repo_id.is_empty() {
            return Err(invalid("Invalid chat pagination"));
        }
        let read = move |database: &Database| {
            bindable_chats(database, &request.repo_id, request.offset.max(0))
        };
        let read = self.0.chats.transaction(read).await.map_err(|error| {
            eprintln!("[teams-messaging] The chats were not listed: {error}");
            refused(Code::Internal, "Unable to list chats.")
        })?;
        read.ok_or_else(|| invalid("Select an available workspace"))
    }
}

fn node_error(what: &str, error: rpc::RpcError) -> ConnectError {
    match node_query_failed(what, error) {
        Answer::Error(error) => error,
        _ => refused(Code::Internal, format!("{what} failed")),
    }
}

/// The settings in `config`; a name of the wrong type is left out, and the
/// connection checks the rest.
fn settings_patch(config: &Js) -> Option<Value> {
    let Ok(Value::Object(mut patch)) = serde_json::from_str(&config.to_json()) else {
        return None;
    };
    patch.retain(|name, value| match name.as_str() {
        "tenantId" | "clientId" | "ic3Region" | "enableTrouter" | "outboundBackend" => true,
        "botName" | "teamName" | "channelName" => value.is_string(),
        "enabled" => value.is_boolean(),
        _ => false,
    });
    (!patch.is_empty()).then_some(Value::Object(patch))
}

/// The fields of `record` named, without those that are not there.
fn fields(record: &Value, names: &[&str]) -> Map<String, Value> {
    let field = |name: &&str| Some((name.to_string(), record.get(*name)?.clone()));
    names.iter().filter_map(field).collect()
}

fn attempt_summary(attempt: &Value) -> Value {
    let names = ["id", "startedAt", "endedAt", "result", "stage", "failureCategory", "degraded"];
    fields(attempt, &names).into()
}

fn attempt_details(attempt: &Value) -> Value {
    let list = |name: &str, names: &[&str]| -> Value {
        let items = attempt[name].as_array().into_iter().flatten();
        items.map(|item| Value::Object(fields(item, names))).collect()
    };
    let mut details = attempt_summary(attempt);
    let more = details.as_object_mut().expect("made as an object");
    more.insert("phases".into(), list("phases", &["stage", "at"]));
    more.insert("events".into(), list("events", &["type", "at", "category"]));
    let names = [
        "totals",
        "pollSuccessCount",
        "lastPollSuccessAt",
        "lastSendSuccessAt",
        "pollDegraded",
        "sendDegraded",
    ];
    more.extend(fields(attempt, &names));
    details
}

/// The chats of a page that the channel can use; `None` for a repo that is not
/// there.
fn bindable_chats(
    database: &Database,
    repo: &str,
    offset: i32,
) -> sqlite::Result<Option<ListChannelBindingChatsResponse>> {
    let workspaces = Js::parse(&get_workspaces_json(database)?);
    let is_there = matches!(&workspaces, Some(Js::Arr(all)) if all.iter().any(|of| text(of, "id") == repo));
    if !is_there {
        return Ok(None);
    }
    let filter = ProcessFilter {
        workspace_id: Some(repo.to_owned()),
        process_type: Some("chat".into()),
        limit: Some(CHATS_PER_PAGE),
        offset: Some(offset.into()),
        ..Default::default()
    };
    let page = get_process_summaries(database, &filter)?;
    let next = i64::from(offset) + page.rows.len() as i64;
    let mut chats = Vec::new();
    for row in &page.rows {
        let Some(id) = column(row, "id") else { continue };
        let owner = get_process_owner_row(database, id)?;
        let usable = owner.is_some_and(|owner| {
            let mode = json!(column(&owner, "mode").unwrap_or_default());
            column(&owner, "owner") == Some(repo)
                && normalize_chat_mode(Some(&mode)) == Some("ask")
                && !matches!(column(&owner, "status"), Some("failed" | "cancelled"))
        });
        if usable {
            let title = column(row, "custom_title").or(column(row, "title")).unwrap_or(id);
            let (repo_id, chat_id) = (repo.to_owned(), id.to_owned());
            chats.push(ChannelBinding { repo_id, chat_id, title: title.to_owned() });
        }
    }
    let more = !page.rows.is_empty() && next < page.total;
    let next_offset = if more { next as i32 } else { -1 };
    Ok(Some(ListChannelBindingChatsResponse { chats, next_offset }))
}

fn column<'r>(row: &'r Row, name: &str) -> Option<&'r str> {
    match row.get(name) {
        Some(Column::Text(text)) => Some(text),
        _ => None,
    }
}
