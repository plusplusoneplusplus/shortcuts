//! `MessagingService`'s connection methods: WhatsApp's over
//! [`WhatsAppConnection`], and Slack's and Telegram's (`messaging_accounts.rs`).
//! The Node implementation is coc's `server/rpc/messaging-connections.ts`, for
//! WhatsApp over `server/messaging/whatsapp-messaging-handler.ts`. Those of
//! Teams are in `messaging_teams.rs`.

use coc_api::v1::{
    CreateMessagingGroupRequest, CreateMessagingGroupResponse, GetMessagingConnectionRequest,
    GetMessagingConnectionResponse, ListMessagingGroupsRequest, ListMessagingGroupsResponse,
    MessagingGroup, MessagingProvider, UpdateMessagingConnectionRequest,
    UpdateMessagingConnectionResponse,
};

use super::messaging_accounts;
use super::messaging_service::{detached, invalid, Answered};
use super::messaging_teams::{self, TeamsBridge, TEAMS};
use super::{Answer, Code, ConnectError, Registry, ServiceContext};
use crate::account_chats::networks::Network;
use crate::account_chats::AccountChats;
use crate::json::{json_struct, struct_json};
use crate::whatsapp_connection::{group_name, Patch, WhatsAppConnection};

const WHATSAPP: i32 = MessagingProvider::Whatsapp as i32;

/// Each connection is answered by its owner here, and by Node for the rest.
pub fn register(registry: &mut Registry, ServiceContext { node, stores }: &ServiceContext) {
    // `lib.rs` refuses the connection without the database.
    let teams = stores.teams_connection.clone().zip(stores.chats.clone());
    let teams = teams.map(|(teams, chats)| TeamsBridge::new(teams, chats, node.clone()));
    if let Some(teams) = &teams {
        messaging_teams::register(registry, teams);
    }
    let account_of = |accounts: &Option<AccountChats>, provider| {
        Some(accounts.as_ref()?.account(Network::of_provider(provider)?))
    };
    let (whatsapp, accounts) = (stores.whatsapp.clone(), stores.account_chats.clone());
    let bridge = teams.clone();
    registry.register_unary(
        "coc.v1.MessagingService/GetMessagingConnection",
        move |request: GetMessagingConnectionRequest| {
            let whatsapp = whatsapp.clone().filter(|_| request.provider == WHATSAPP);
            let account = account_of(&accounts, request.provider);
            let teams = bridge.clone().filter(|_| request.provider == TEAMS);
            async move {
                if let Some(teams) = teams {
                    return teams.get_connection().await.map_err(Answer::Error);
                }
                if let Some(whatsapp) = whatsapp {
                    let status = Some(json_struct(&whatsapp.status()));
                    return Ok(GetMessagingConnectionResponse { status, ..Default::default() });
                }
                let account = account.ok_or(Answer::Decline)?;
                let answer = detached(messaging_accounts::get_connection(account, request)).await;
                answer.map_err(Answer::Error)
            }
        },
    );
    let (whatsapp, accounts) = (stores.whatsapp.clone(), stores.account_chats.clone());
    registry.register_unary(
        "coc.v1.MessagingService/UpdateMessagingConnection",
        move |request: UpdateMessagingConnectionRequest| {
            let whatsapp = whatsapp.clone().filter(|_| request.provider == WHATSAPP);
            let account = account_of(&accounts, request.provider);
            let teams = teams.clone().filter(|_| request.provider == TEAMS);
            async move {
                let answer = match (whatsapp, teams) {
                    (Some(whatsapp), _) => detached(update(whatsapp, request)).await,
                    (_, Some(teams)) => detached(teams.update_connection(request)).await,
                    _ => {
                        let account = account.ok_or(Answer::Decline)?;
                        detached(messaging_accounts::update_connection(account, request)).await
                    }
                };
                answer.map_err(Answer::Error)
            }
        },
    );
    let Some(whatsapp) = &stores.whatsapp else { return };
    let connection = whatsapp.clone();
    registry.register_unary("coc.v1.MessagingService/ListMessagingGroups", move |request| {
        let call = detached(list_groups(connection.clone(), request));
        async move { call.await.map_err(Answer::Error) }
    });
    let connection = whatsapp.clone();
    registry.register_unary("coc.v1.MessagingService/CreateMessagingGroup", move |request| {
        let call = detached(create_group(connection.clone(), request));
        async move { call.await.map_err(Answer::Error) }
    });
}

/// Logs what went wrong; the client gets `message`.
fn unavailable(doing: &str, failure: impl std::fmt::Display, message: &str) -> ConnectError {
    eprintln!("[whatsapp-messaging] Failed to {doing}: {failure}");
    ConnectError::new(Code::Unavailable, message)
}

async fn update(
    whatsapp: WhatsAppConnection,
    request: UpdateMessagingConnectionRequest,
) -> Answered<UpdateMessagingConnectionResponse> {
    let config = request.config.filter(|config| !config.fields.is_empty());
    if config.is_none() && !request.reconnect {
        return Err(invalid("Provide config fields or reconnect"));
    }
    if let Some(config) = config {
        let patch = Patch::parse(&struct_json(&config))
            .ok_or_else(|| invalid("Invalid WhatsApp configuration"))?;
        if let Err(failure) = whatsapp.update(patch).await {
            let error = unavailable("save settings", failure, "WhatsApp connection failed");
            return Err(if whatsapp.has_error() {
                error
            } else {
                ConnectError::new(Code::Internal, "Could not save WhatsApp configuration")
            });
        }
    }
    if request.reconnect {
        enabled(&whatsapp)?;
        whatsapp
            .connect(request.repair)
            .await
            .map_err(|failure| unavailable("reconnect", failure, "WhatsApp connection failed"))?;
    }
    Ok(UpdateMessagingConnectionResponse { status: Some(json_struct(&whatsapp.status())) })
}

fn enabled(whatsapp: &WhatsAppConnection) -> Answered<()> {
    if whatsapp.is_enabled() {
        return Ok(());
    }
    Err(ConnectError::new(Code::FailedPrecondition, "WhatsApp not enabled"))
}

fn has_groups(provider: i32) -> Answered<()> {
    if provider == WHATSAPP {
        return Ok(());
    }
    Err(invalid("only WhatsApp has groups"))
}

async fn list_groups(
    whatsapp: WhatsAppConnection,
    request: ListMessagingGroupsRequest,
) -> Answered<ListMessagingGroupsResponse> {
    has_groups(request.provider)?;
    enabled(&whatsapp)?;
    let groups = whatsapp.groups().await.map_err(|failure| {
        unavailable("list groups", failure, "WhatsApp channel is unavailable")
    })?;
    let groups = groups.into_iter().map(|group| MessagingGroup { id: group.jid, name: group.name });
    Ok(ListMessagingGroupsResponse { groups: groups.collect() })
}

async fn create_group(
    whatsapp: WhatsAppConnection,
    request: CreateMessagingGroupRequest,
) -> Answered<CreateMessagingGroupResponse> {
    has_groups(request.provider)?;
    let name = group_name(&request.name).ok_or_else(|| invalid("Provide a WhatsApp group name"))?;
    enabled(&whatsapp)?;
    let group = whatsapp.create_group(name).await.map_err(|failure| {
        unavailable("create group", failure, "WhatsApp group creation failed")
    })?;
    let group = Some(MessagingGroup { id: group.jid, name: group.name });
    Ok(CreateMessagingGroupResponse { group })
}
